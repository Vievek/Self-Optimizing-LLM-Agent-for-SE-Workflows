import { afterAll, describe, it, expect, beforeEach, vi } from 'vitest';
import type { ConsolidatedTaskSummary, MemoryVerificationStatus } from '@soa/contracts';
import { MemoryStore } from '@soa/store';
import { MockLlmProvider } from '@soa/mocks';
import { DECISION_LOG, MemoryAgent } from './memory-agent.js';
import { RefinedMemorySchema } from '@soa/contracts';
import { makeNote, makeScore } from './test-utils/fixtures.js';
import { WorkingMemory } from './working-memory/working-memory.js';
import { CodeVerifier } from './verify/verifier.js';
import {
  EVIDENCE_TEST,
  FIXED_REGEX_LINE,
  makeFixtureSandbox,
  VALIDATORS_FILE,
} from './test-utils/fixture-repos.js';

describe('MemoryAgent', () => {
  let store: MemoryStore;
  let llm: MockLlmProvider;
  let agent: MemoryAgent;

  beforeEach(() => {
    store = new MemoryStore();
    llm = new MockLlmProvider();
    agent = new MemoryAgent({ store, llm, model: 'test-model', retrieveLimit: 3 });
  });

  describe('retrieve', () => {
    it('returns only non-pruned notes for the repo, best total first, at most retrieveLimit', async () => {
      const scored = (relevance: number) => makeScore({ relevance, correctness: relevance });
      const n1 = makeNote({ score: scored(0.1) });
      const n2 = makeNote({ score: scored(0.9) });
      const n3 = makeNote({ score: scored(0.5) });
      const n4 = makeNote({ score: scored(0.7) });
      const prunedBest = makeNote({ score: scored(1), lifecycle: 'pruned', action: 'DELETE' });
      const otherRepo = makeNote({ repo: 'pallets/flask', score: scored(1) });
      for (const n of [n1, n2, n3, n4, prunedBest, otherRepo]) {
        await agent.repository.save(n);
      }

      const result = await agent.retrieve('validator regex', 'django/django', 'abc123');

      expect(result.map((n) => n.memory_id)).toEqual([n2.memory_id, n4.memory_id, n3.memory_id]);
      expect(result.every((n) => n.repo === 'django/django')).toBe(true);
      expect(result.every((n) => n.lifecycle !== 'pruned')).toBe(true);
    });

    it('defaults retrieveLimit to 5', async () => {
      const defaultAgent = new MemoryAgent({ store, llm, model: 'test-model' });
      for (let i = 0; i < 7; i++) {
        await defaultAgent.repository.save(makeNote());
      }

      expect(defaultAgent.retrieveLimit).toBe(5);
      expect(await defaultAgent.retrieve('q', 'django/django', 'abc123')).toHaveLength(5);
    });

    it('returns an empty list when the repo has no notes', async () => {
      expect(await agent.retrieve('q', 'unknown/repo', 'abc123')).toEqual([]);
    });

    it('increments use_count only on the returned notes', async () => {
      const notes = [0.9, 0.5, 0.3, 0.1].map((r) =>
        makeNote({ score: makeScore({ relevance: r }) }),
      );
      for (const n of notes) await agent.repository.save(n);

      await agent.retrieve('q', 'django/django', 'abc123');

      const counts = await Promise.all(notes.map((n) => agent.repository.get(n.memory_id)));
      expect(counts.map((n) => n!.use_count)).toEqual([1, 1, 1, 0]);
    });

    it('makes no model calls', async () => {
      await agent.repository.save(makeNote());
      await agent.retrieve('q', 'django/django', 'abc123');
      expect(llm.recordedRequests).toHaveLength(0);
    });
  });

  describe('retrieve with a verifier', () => {
    const fixture = makeFixtureSandbox();
    afterAll(() => fixture.cleanup());

    function agentWithStatuses(statuses: Record<string, MemoryVerificationStatus>) {
      const verifier = new CodeVerifier({ sandbox: fixture.sandbox });
      vi.spyOn(verifier, 'verify').mockImplementation(async (note) => ({
        status: statuses[note.task]!,
        details: `${statuses[note.task]} detail`,
        fileChecks: [],
        durationMs: 3,
      }));
      return new MemoryAgent({ store, llm, model: 'test-model', retrieveLimit: 3, verifier });
    }
    const withTask = (task: string, relevance: number) =>
      makeNote({ note: { ...makeNote().note, task }, score: makeScore({ relevance }) });

    it('drops stale notes and ranks the rest by the new score total', async () => {
      const notes = [
        withTask('na', 0.9),
        withTask('stale', 0.8),
        withTask('unverifiable', 0.7),
        withTask('verified-low', 0.2),
        withTask('verified-high', 0.6),
      ];
      const verifying = agentWithStatuses({
        na: 'not_applicable',
        stale: 'stale',
        unverifiable: 'unverifiable',
        'verified-low': 'verified',
        'verified-high': 'verified',
      });
      for (const n of notes) await verifying.repository.save(n);

      // "high" only matches verified-high's task, so it gets the higher relevance.
      const result = await verifying.retrieve('high', 'django/django', 'c2');

      // The stored scores (0.9, 0.8, ...) are replaced: verified notes rank first now.
      // unverifiable and not_applicable tie on total; the status order breaks the tie.
      expect(result.map((n) => n.note.task)).toEqual([
        'verified-high',
        'verified-low',
        'unverifiable',
      ]);
      const totals = result.map((n) => n.score.total);
      expect(totals).toEqual([...totals].sort((a, b) => b - a));
      expect(result[0]!.score.relevance).toBeGreaterThan(0);
      expect(result[1]!.score.relevance).toBe(0);
      expect(result.every((n) => n.use_count === 1)).toBe(true);
    });

    it('re-scores every candidate from the check and saves the scores, stale ones too', async () => {
      const verified = withTask('verified', 0.1);
      const stale = withTask('stale', 0.9);
      const verifying = agentWithStatuses({ verified: 'verified', stale: 'stale' });
      await verifying.repository.save(verified);
      await verifying.repository.save(stale);

      await verifying.retrieve('', 'django/django', 'c2');

      const v = await verifying.repository.get(verified.memory_id);
      const s = await verifying.repository.get(stale.memory_id);
      // The mocked verifier runs no tests, so evidence is the "no test result" 0.3.
      expect(v!.score).toMatchObject({
        relevance: 0.5,
        correctness: 1,
        evidence: 0.3,
        freshness: 1,
        task_contribution: 0.5,
      });
      expect(v!.score.total).toBeCloseTo(0.125 + 0.3 + 0.045 + 0.15 + 0.075);
      expect(s!.score).toMatchObject({ correctness: 0.1, freshness: 0 });
      expect(s!.score.total).toBeLessThan(v!.score.total);
    });

    it('saves the new verification, moving verified_at_commit only for verified notes', async () => {
      const verified = withTask('verified', 0.5);
      const stale = withTask('stale', 0.5);
      const verifying = agentWithStatuses({ verified: 'verified', stale: 'stale' });
      await verifying.repository.save(verified);
      await verifying.repository.save(stale);

      await verifying.retrieve('q', 'django/django', 'c2');

      const v = await verifying.repository.get(verified.memory_id);
      const s = await verifying.repository.get(stale.memory_id);
      expect(v).toMatchObject({
        verified_at_commit: 'c2',
        verification: { status: 'verified', details: 'verified detail' },
        use_count: 1,
      });
      expect(s).toMatchObject({
        verified_at_commit: stale.verified_at_commit,
        verification: { status: 'stale', details: 'stale detail' },
        use_count: 0,
      });
    });

    it('logs one decision per check', async () => {
      const verifying = agentWithStatuses({ a: 'verified', b: 'stale' });
      const a = withTask('a', 0.5);
      const b = withTask('b', 0.4);
      await verifying.repository.save(a);
      await verifying.repository.save(b);

      await verifying.retrieve('q', 'django/django', 'c2');

      // Candidates are checked in id order, and two ids made in the same millisecond can sort
      // either way, so the order of the two lines is not fixed.
      const log = await store.readJsonl(DECISION_LOG);
      expect(log).toHaveLength(2);
      expect(log).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: 'retrieve',
            memory_id: a.memory_id,
            commit: 'c2',
            status: 'verified',
            durationMs: 3,
            score: expect.objectContaining({ correctness: 1, freshness: 1 }),
          }),
          expect.objectContaining({
            phase: 'retrieve',
            memory_id: b.memory_id,
            commit: 'c2',
            status: 'stale',
            score: expect.objectContaining({ correctness: 0.1, freshness: 0 }),
          }),
        ]),
      );
    });
  });

  describe('consolidate', () => {
    it('saves the summary under memory/summaries/<taskId>.json', async () => {
      const summary: ConsolidatedTaskSummary = {
        taskId: 'django__django-11099',
        repo: 'django/django',
        baseCommit: 'fb8b75e7a9b8f2d',
        resolved: true,
        notes: ['Regex anchor $ allowed trailing newline; use \\Z'],
      };

      await agent.consolidate(summary);

      expect(await store.read('memory/summaries/django__django-11099.json')).toEqual(summary);
    });
  });

  describe('consolidateWithResult', () => {
    it('stores a linked RefinedMemory built from a WorkingMemory run and tracks usage', async () => {
      const similar = makeNote();
      const unrelated = makeNote({
        note: { ...makeNote().note, keywords: ['template'], tags: ['ui'], files: ['x.html'] },
      });
      await agent.repository.save(similar);
      await agent.repository.save(unrelated);

      const wm = new WorkingMemory({
        taskId: 'django__django-11099',
        repo: 'django/django',
        baseCommit: 'fb8b75e7a9b8f2d',
      });
      wm.startFocus('fix username validator');
      wm.explore({
        action: 'replace $ with \\Z',
        observation: 'tests pass',
        files: ['django/contrib/auth/validators.py'],
        tests: [{ id: 'tests/auth_tests/test_validators.py::test_ascii', passed: true }],
      });
      wm.completeFocus({ learned: 'use \\Z as end anchor', outcome: 'success' });
      const summary = wm.finish({ resolved: true });

      llm.registerCanned('Task id: django__django-11099', {
        content: JSON.stringify({
          task: 'Reject usernames with a trailing newline',
          problem: 'Validator accepted a trailing newline',
          cause: 'Regex used $',
          files: [],
          fix: 'Use \\Z',
          fix_snippet: '',
          evidence: 'Tests pass',
          evidence_tests: [],
          keywords: ['regex', 'validator', 'anchor'],
          tags: ['auth'],
        }),
        tokensIn: 120,
        tokensOut: 40,
      });

      const memory = await agent.consolidateWithResult(summary);

      expect(memory).not.toBeNull();
      expect(RefinedMemorySchema.safeParse(memory).success).toBe(true);
      expect(memory).toMatchObject({
        repo: 'django/django',
        source_task_id: 'django__django-11099',
        verified_at_commit: 'fb8b75e7a9b8f2d',
        links: [similar.memory_id],
        verification: { status: 'unverifiable' },
        action: 'KEEP',
        lifecycle: 'active',
        use_count: 0,
      });
      // No verifier: unverifiable, no query, no test run and no outcome history.
      expect(memory!.score).toMatchObject({
        relevance: 0.5,
        correctness: 0.5,
        evidence: 0.3,
        freshness: 0.5,
        task_contribution: 0.5,
      });
      expect(memory!.score.total).toBeCloseTo(0.47);
      expect(memory!.note.files).toEqual(['django/contrib/auth/validators.py']);
      expect(memory!.note.evidence_tests).toEqual([
        'tests/auth_tests/test_validators.py::test_ascii',
      ]);
      expect(await agent.repository.get(memory!.memory_id)).toEqual(memory);
      expect(await store.read('memory/summaries/django__django-11099.json')).toEqual(summary);
      expect(agent.usage).toEqual({ calls: 1, tokensIn: 120, tokensOut: 40 });
    });

    it('returns null for a summary without notes and makes no model calls', async () => {
      const summary: ConsolidatedTaskSummary = {
        taskId: 'empty-task',
        repo: 'django/django',
        baseCommit: 'abc',
        resolved: false,
        notes: [],
      };

      expect(await agent.consolidateWithResult(summary)).toBeNull();
      expect(llm.recordedRequests).toHaveLength(0);
      expect(await agent.repository.list()).toEqual([]);
      expect(agent.usage).toEqual({ calls: 0, tokensIn: 0, tokensOut: 0 });
    });
  });

  describe('storeNote and reverify on the memtest repos', () => {
    const fixture = makeFixtureSandbox({ fakeTests: true });
    afterAll(() => fixture.cleanup());
    const REPO = 'memtest/auth';
    const note = {
      ...makeNote().note,
      files: [VALIDATORS_FILE],
      fix_snippet: FIXED_REGEX_LINE,
      evidence_tests: [EVIDENCE_TEST],
    };

    function verifyingAgent() {
      const verifier = new CodeVerifier({ sandbox: fixture.sandbox });
      return new MemoryAgent({ store, llm, model: 'test-model', verifier });
    }

    it('storeNote verifies at the commit, saves the note and logs the decision', async () => {
      const a = verifyingAgent();
      const memory = await a.storeNote(note, {
        repo: REPO,
        commit: 'memtest-v1',
        sourceTaskId: 't1',
      });
      expect(memory).toMatchObject({
        repo: REPO,
        source_task_id: 't1',
        verified_at_commit: 'memtest-v1',
        verification: { status: 'verified' },
        score: {
          relevance: 0.5,
          correctness: 1,
          evidence: 1,
          freshness: 1,
          task_contribution: 0.5,
        },
        action: 'KEEP',
      });
      expect(memory.score.total).toBeCloseTo(0.8);
      expect(await a.repository.get(memory.memory_id)).toEqual(memory);
      expect(await store.readJsonl(DECISION_LOG)).toMatchObject([
        {
          phase: 'consolidate',
          memory_id: memory.memory_id,
          commit: 'memtest-v1',
          status: 'verified',
        },
      ]);
      expect(llm.recordedRequests).toHaveLength(0);
    });

    it('reverify saves the new status, keeps verified_at_commit when stale, and logs phase verify', async () => {
      const a = verifyingAgent();
      const memory = await a.storeNote(note, {
        repo: REPO,
        commit: 'memtest-v1',
        sourceTaskId: 't1',
      });

      const stale = await a.reverify(memory.memory_id, 'memtest-v4');
      expect(stale!.outcome).toMatchObject({
        status: 'stale',
        fileChecks: [{ file: VALIDATORS_FILE, result: 'found' }],
        testResult: { passed: 0, failed: 1, errors: 0 },
      });
      expect(stale!.memory.verification.status).toBe('stale');
      expect(stale!.memory.verified_at_commit).toBe('memtest-v1');
      // The evidence test ran and failed: no passing evidence, no correctness, no freshness.
      expect(stale!.memory.score).toMatchObject({ correctness: 0.1, evidence: 0, freshness: 0 });
      expect((await a.repository.get(memory.memory_id))!.verification.status).toBe('stale');

      const again = await a.reverify(memory.memory_id, 'memtest-v1');
      expect(again!.memory.verification.status).toBe('verified');
      expect(again!.memory.score).toMatchObject({ correctness: 1, evidence: 1, freshness: 1 });

      const log = await store.readJsonl<{ phase: string; commit: string }>(DECISION_LOG);
      expect(log.map((d) => [d.phase, d.commit])).toEqual([
        ['consolidate', 'memtest-v1'],
        ['verify', 'memtest-v4'],
        ['verify', 'memtest-v1'],
      ]);
    });

    it('rescoreContribution folds ingested outcome evidence into the saved score', async () => {
      const a = verifyingAgent();
      const memory = await a.storeNote(note, {
        repo: REPO,
        commit: 'memtest-v1',
        sourceTaskId: 't1',
      });
      await store.write(`memory/stats/${memory.memory_id}.json`, {
        helped: 3,
        blamed: 1,
        uses: 4,
        lastEvidenceId: 'ev_x',
        evidenceIds: ['ev_x'],
      });

      const rescored = await a.rescoreContribution(memory.memory_id);

      expect(rescored!.score.task_contribution).toBeCloseTo(4 / 6);
      expect(rescored!.score.total).toBeCloseTo(memory.score.total + (4 / 6 - 0.5) * 0.15);
      expect(rescored!.score.correctness).toBe(memory.score.correctness);
      expect(await a.repository.get(memory.memory_id)).toEqual(rescored);
      expect(await a.rescoreContribution('mem_nope')).toBeNull();
    });

    it('reverify returns null for an unknown id and throws without a verifier', async () => {
      expect(await verifyingAgent().reverify('mem_nope', 'memtest-v1')).toBeNull();
      await expect(agent.reverify('mem_nope', 'memtest-v1')).rejects.toThrow(/no code verifier/);
    });
  });
});
