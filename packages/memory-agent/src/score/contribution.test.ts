import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMemoryId } from '@soa/contracts';
import { MemoryStore } from '@soa/store';
import { withMemoryId } from '../scenarios/evidence.js';
import { FIXTURES_ROOT } from '../test-utils/fixture-repos.js';
import { ingestEvidenceFolder, ingestOutcomeEvidence, readStats } from './contribution.js';
import { contributionFrom } from './scorer.js';

function readEvidence(name: 'success' | 'blamed') {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_ROOT, 'evidence', `${name}.json`), 'utf8'));
}

describe('outcome evidence intake', () => {
  let store: MemoryStore;
  const memoryId = generateMemoryId();
  const success = withMemoryId(readEvidence('success'), memoryId);
  const blamed = withMemoryId(readEvidence('blamed'), memoryId);

  beforeEach(() => {
    store = new MemoryStore();
  });

  describe('ingestOutcomeEvidence', () => {
    it('counts a resolved run that used the memory as help', async () => {
      const result = await ingestOutcomeEvidence(store, success);

      expect(result).toEqual({
        evidenceId: success.evidence_id,
        updated: [memoryId],
        duplicates: [],
      });
      expect(await readStats(store, memoryId)).toEqual({
        helped: 1,
        blamed: 0,
        uses: 1,
        lastEvidenceId: success.evidence_id,
        evidenceIds: [success.evidence_id],
      });
      expect(await store.exists(`memory/stats/${memoryId}.json`)).toBe(true);
    });

    it('counts a run that implicated the memory as blame, and the score drops', async () => {
      await ingestOutcomeEvidence(store, blamed);
      const stats = await readStats(store, memoryId);
      expect(stats).toMatchObject({ helped: 0, blamed: 1, uses: 1 });
      expect(contributionFrom(stats)).toBeCloseTo(1 / 3);
    });

    it('never counts the same evidence id twice', async () => {
      await ingestOutcomeEvidence(store, success);
      const again = await ingestOutcomeEvidence(store, success);
      expect(again).toMatchObject({ updated: [], duplicates: [memoryId] });
      await ingestOutcomeEvidence(store, blamed);
      // A, B, then A again: still not counted, though A is no longer the last id.
      await ingestOutcomeEvidence(store, success);

      expect(await readStats(store, memoryId)).toMatchObject({
        helped: 1,
        blamed: 1,
        uses: 2,
        lastEvidenceId: blamed.evidence_id,
      });
    });

    it('counts a memory listed twice in one record once', async () => {
      const twice = { ...success, memory_uses: [...success.memory_uses, ...success.memory_uses] };
      await ingestOutcomeEvidence(store, twice);
      expect(await readStats(store, memoryId)).toMatchObject({ helped: 1, uses: 1 });
    });

    it('updates every memory the run used', async () => {
      const other = generateMemoryId();
      const both = {
        ...success,
        memory_uses: [success.memory_uses[0], { ...success.memory_uses[0], memory_id: other }],
      };
      expect((await ingestOutcomeEvidence(store, both)).updated).toEqual([memoryId, other]);
      expect(await readStats(store, other)).toMatchObject({ helped: 1 });
    });

    it('rejects an invalid record and writes nothing', async () => {
      await expect(
        ingestOutcomeEvidence(store, { ...success, evidence_id: 'nope' }),
      ).rejects.toThrow(/evidence_id/);
      expect(await store.list('memory/stats/')).toEqual([]);
    });
  });

  describe('readStats', () => {
    it('is null for a memory no evidence has mentioned', async () => {
      expect(await readStats(store, generateMemoryId())).toBeNull();
    });
  });

  describe('ingestEvidenceFolder', () => {
    it('reads .json and .jsonl records under events/ and skips invalid ones with a reason', async () => {
      const log = vi.fn();
      await store.write('events/success.json', success);
      await store.append('events/run.jsonl', blamed);
      await store.append('events/run.jsonl', { evidence_id: 'ev_broken' });
      await store.write('events/notes.txt', 'ignored');

      const summary = await ingestEvidenceFolder(store, 'events', { log });

      expect(summary).toMatchObject({
        dir: 'events',
        files: 2,
        records: 3,
        ingested: 2,
        duplicates: 0,
        memoryIds: [memoryId],
      });
      expect(summary.skipped).toEqual([
        { source: 'events/run.jsonl:2', reason: expect.stringContaining('schema_version') },
      ]);
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls[0]![0]).toMatch(/^Skipped outcome evidence events\/run\.jsonl:2: /);
      expect(await readStats(store, memoryId)).toMatchObject({ helped: 1, blamed: 1, uses: 2 });
    });

    it('defaults to events/, reads JSON arrays and counts re-reads as duplicates', async () => {
      await store.write('events/batch.json', [success, blamed]);
      const log = vi.fn();

      expect(await ingestEvidenceFolder(store, undefined, { log })).toMatchObject({
        records: 2,
        ingested: 2,
      });
      expect(await ingestEvidenceFolder(store, 'events/', { log })).toMatchObject({
        records: 2,
        ingested: 0,
        duplicates: 2,
        memoryIds: [],
      });
      expect(log).not.toHaveBeenCalled();
    });

    it('returns an empty summary for a missing folder', async () => {
      expect(await ingestEvidenceFolder(store, 'nowhere', { log: vi.fn() })).toMatchObject({
        files: 0,
        records: 0,
        skipped: [],
      });
    });
  });
});
