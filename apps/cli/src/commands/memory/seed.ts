import fs from 'node:fs';
import path from 'node:path';
import type { RefinedMemory } from '@soa/contracts';
import {
  buildNoteLiveOrFallback,
  EVIDENCE_TEST,
  FIXED_REGEX_LINE,
  FIXTURES_ROOT,
  liveModelFromEnv,
  loadScenario,
  loadStaleSet,
  STALE_SET_FILE,
  SUMMARIES_DIR,
  VALIDATORS_FILE,
} from '@soa/memory-agent';
import { MockLlmProvider } from '@soa/mocks';
import { renderStageProgress } from '../../components/stage-progress.js';
import { dim } from './colors.js';
import type { MemoryContext } from './context.js';
import { renderStatusTable, shorten, statusSummary } from './shared.js';

export const SCENARIO_FILE = path.join(FIXTURES_ROOT, 'scenarios/username-regex.json');

/** Stale-set notes added by seed, chosen to give a mix of statuses. */
export const SEED_CASES = [
  'code-rewritten-v2',
  'test-now-fails-v4',
  'test-deleted-v5',
  'no-evidence-tests-v1',
  'nothing-to-check-v1',
];

/** The card the mock model "writes" for the scenario, so seed needs no network or HF_TOKEN. */
function cannedCardLlm(taskId: string): MockLlmProvider {
  const llm = new MockLlmProvider();
  llm.registerCanned(`Task id: ${taskId}`, {
    content: JSON.stringify({
      task: 'Reject usernames with a trailing newline',
      problem: "UsernameValidator accepted 'alice\\n'",
      cause: 'The regex ended with $, which matches before a trailing newline',
      files: [VALIDATORS_FILE],
      fix: 'Anchor the regex with \\Z instead of $',
      fix_snippet: FIXED_REGEX_LINE,
      evidence: 'The trailing-newline regression test passes',
      evidence_tests: [EVIDENCE_TEST],
      keywords: ['username', 'validator', 'regex', 'newline'],
      tags: ['auth'],
    }),
    tokensIn: 0,
    tokensOut: 0,
  });
  return llm;
}

export interface SeededMemory {
  memory: RefinedMemory;
  source: string;
}

export interface SeedResult {
  created: SeededMemory[];
  /** Notes in the replayed scenario summary. */
  summaryNotes: number;
  scenarioStored: boolean;
  /** Model tokens used to write the scenario card. */
  tokens: number;
  /** Who wrote the scenario card, e.g. "Qwen2.5-Coder-7B (live)" or CANNED_CARD. */
  writtenBy: string;
  /** Set when the live model was asked for but could not be used. */
  offlineReason?: string;
}

/** Where seed records who wrote each card: { [memory_id]: label }. */
export const WRITTEN_BY_FILE = 'memory/written-by.json';
export const CANNED_CARD = 'canned card (offline)';
export const STALE_SET_AUTHOR = 'stale-set fixture (hand-written)';
export const OFFLINE_TOAST = 'model offline · used canned card';

/**
 * Clears store/memory and adds the scenario note plus the SEED_CASES stale-set notes.
 * With HF_TOKEN and SOA_LIVE_LLM=1 the real small model writes the scenario card; on any
 * error or timeout the canned card is used instead.
 */
export async function seedMemories(ctx: MemoryContext): Promise<SeedResult> {
  fs.rmSync(path.join(ctx.storeDir, 'memory'), { recursive: true, force: true });

  const summary = await loadScenario(SCENARIO_FILE);
  const agent = ctx.agent();
  const created: SeededMemory[] = [];
  const writtenBy: Record<string, string> = {};

  // Same steps as MemoryAgent.consolidateWithResult, with the live-or-canned card writer.
  await ctx.store.write(`${SUMMARIES_DIR}/${summary.taskId}.json`, summary);
  const live = ctx.options.liveModel === undefined ? liveModelFromEnv() : ctx.options.liveModel;
  let card: Awaited<ReturnType<typeof buildNoteLiveOrFallback>> | undefined;
  if (summary.notes.length > 0) {
    card = await buildNoteLiveOrFallback(
      summary,
      live,
      { provider: cannedCardLlm(summary.taskId), model: 'mock-model', label: CANNED_CARD },
      ctx.options.liveModelTimeoutMs,
    );
    const memory = await agent.storeNote(card.note, {
      repo: summary.repo,
      commit: summary.baseCommit,
      sourceTaskId: summary.taskId,
    });
    created.push({ memory, source: 'scenario username-regex' });
    writtenBy[memory.memory_id] = card.writtenBy;
  }

  const cases = await loadStaleSet(STALE_SET_FILE);
  for (const id of SEED_CASES) {
    const c = cases.find((x) => x.id === id);
    if (!c) throw new Error(`Seed case "${id}" is missing from ${STALE_SET_FILE}`);
    const memory = await agent.storeNote(c.note, {
      repo: c.repo,
      commit: c.commit,
      sourceTaskId: `stale-set__${c.id}`,
    });
    created.push({ memory, source: `stale-set ${c.id}` });
    writtenBy[memory.memory_id] = STALE_SET_AUTHOR;
  }
  await ctx.store.write(WRITTEN_BY_FILE, writtenBy);

  return {
    created,
    summaryNotes: summary.notes.length,
    scenarioStored: card !== undefined,
    tokens: card ? card.tokensIn + card.tokensOut : 0,
    writtenBy: card?.writtenBy ?? CANNED_CARD,
    ...(card?.offlineReason !== undefined ? { offlineReason: card.offlineReason } : {}),
  };
}

export async function seedCommand(ctx: MemoryContext): Promise<string> {
  const { created, summaryNotes, scenarioStored, tokens, writtenBy, offlineReason } =
    await seedMemories(ctx);

  const progress = renderStageProgress([
    { name: 'Clear store/memory', status: 'success' },
    {
      name: 'Replay scenario',
      status: scenarioStored ? 'success' : 'failed',
      detail: `${summaryNotes} summary notes from username-regex.json`,
    },
    {
      name: 'Consolidate',
      status: scenarioStored ? 'success' : 'failed',
      detail: `written by ${writtenBy}, ${tokens} tokens`,
    },
    {
      name: 'Add stale-set notes',
      status: 'success',
      detail: `${SEED_CASES.length} notes, each verified at its commit`,
    },
  ]);

  const rows = created.map(({ memory, source }) => [
    memory.memory_id,
    shorten(source, 34),
    memory.verified_at_commit,
    memory.verification.status,
  ]);
  const table = renderStatusTable(
    ['ID', 'Source', 'Checked at', 'Status'],
    rows,
    3,
    created.map((c) => c.memory.verification.status),
    `Seeded ${created.length} memories`,
  );

  return [
    progress,
    '',
    table,
    statusSummary(created.map((c) => c.memory)),
    ...(offlineReason !== undefined ? [`${OFFLINE_TOAST} (${offlineReason})`] : []),
    ctx.runnerLine(),
    dim(`Store: ${path.join(ctx.storeDir, 'memory')}`),
  ].join('\n');
}
