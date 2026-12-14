import { describe, expect, it } from 'vitest';
import type { ConsolidatedTaskSummary } from '@soa/contracts';
import type { ChatResponse, LlmProvider } from '@soa/llm';
import {
  buildNoteLiveOrFallback,
  liveModelFromEnv,
  liveModelRequested,
  shortModelName,
  type CardWriter,
} from './live-model.js';

// No network: the "live" providers here throw, hang or reply with junk.
const summary: ConsolidatedTaskSummary = {
  taskId: 'memtest__auth-1',
  repo: 'memtest/auth',
  baseCommit: 'memtest-v1',
  resolved: true,
  notes: [
    [
      'TOPIC: Fix the regex',
      'TRIED: edit auth/validators.py',
      'LEARNED: use \\Z',
      'OUTCOME: success',
      'FILES: auth/validators.py',
      'TESTS: tests/test_validators.py::test_rejects_trailing_newline=pass',
    ].join('\n'),
  ],
};

const card = {
  task: 'Canned task',
  problem: 'p',
  cause: 'c',
  files: ['auth/validators.py'],
  fix: 'f',
  fix_snippet: "regex = r'^[\\w.@+-]+\\Z'",
  evidence: 'e',
  evidence_tests: [],
  keywords: ['username', 'validator', 'regex'],
  tags: ['auth'],
};

function provider(chat: () => Promise<ChatResponse>): LlmProvider {
  return { chat, embed: async () => [] };
}
const reply = (content: string): ChatResponse => ({
  content,
  tokensIn: 0,
  tokensOut: 0,
  model: 'm',
  provider: 'test',
});

const canned: CardWriter = {
  provider: provider(async () => reply(JSON.stringify(card))),
  model: 'mock-model',
  label: 'canned card (offline)',
};
const live = (chat: () => Promise<ChatResponse>): CardWriter => ({
  provider: provider(chat),
  model: 'Qwen/Qwen2.5-Coder-7B-Instruct',
  label: 'Qwen2.5-Coder-7B',
});

describe('buildNoteLiveOrFallback (fallback path only)', () => {
  it('falls back to the canned card when the live model throws', async () => {
    const out = await buildNoteLiveOrFallback(
      summary,
      live(async () => {
        throw new Error('fetch failed');
      }),
      canned,
    );
    expect(out.live).toBe(false);
    expect(out.writtenBy).toBe('canned card (offline)');
    expect(out.offlineReason).toBe('fetch failed');
    expect(out.note.task).toBe('Canned task');
  });

  it('falls back when the live model times out', async () => {
    const out = await buildNoteLiveOrFallback(
      summary,
      live(() => new Promise(() => {})),
      canned,
      20,
    );
    expect(out.writtenBy).toBe('canned card (offline)');
    expect(out.offlineReason).toBe('model timed out after 20 ms');
  });

  it('falls back when the live reply is not a valid card', async () => {
    const out = await buildNoteLiveOrFallback(
      summary,
      live(async () => reply('sorry, no JSON')),
      canned,
    );
    expect(out.writtenBy).toBe('canned card (offline)');
    expect(out.offlineReason).toBe('model reply was not a valid card');
  });

  it('uses the canned card without a reason when no live model is given', async () => {
    const out = await buildNoteLiveOrFallback(summary, null, canned);
    expect(out.writtenBy).toBe('canned card (offline)');
    expect(out.offlineReason).toBeUndefined();
  });
});

describe('live model settings', () => {
  it('needs both HF_TOKEN and SOA_LIVE_LLM=1', () => {
    expect(liveModelRequested({})).toBe(false);
    expect(liveModelRequested({ HF_TOKEN: 'x' })).toBe(false);
    expect(liveModelRequested({ SOA_LIVE_LLM: '1' })).toBe(false);
    expect(liveModelRequested({ HF_TOKEN: 'x', SOA_LIVE_LLM: '0' })).toBe(false);
    expect(liveModelRequested({ HF_TOKEN: 'x', SOA_LIVE_LLM: '1' })).toBe(true);
    expect(liveModelFromEnv({})).toBeNull();
  });

  it('shortens the model name for the TUI', () => {
    expect(shortModelName('Qwen/Qwen2.5-Coder-7B-Instruct')).toBe('Qwen2.5-Coder-7B');
  });
});
