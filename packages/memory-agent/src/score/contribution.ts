/**
 * Outcome evidence intake for the task-contribution score. Each OutcomeEvidence record says
 * which memories a run used, whether the task was resolved and whether a memory was implicated
 * in the failure. The counts are kept per memory in memory/stats/<memory_id>.json.
 */

import { OutcomeEvidenceSchema, type OutcomeEvidence } from '@soa/contracts';
import type { Store } from '@soa/store';
import { z } from 'zod';

export const STATS_DIR = 'memory/stats';
export const DEFAULT_EVIDENCE_DIR = 'events';

export const ContributionStatsSchema = z.object({
  /** Runs that used the memory, resolved the task and did not implicate the memory. */
  helped: z.number().int().nonnegative(),
  /** Runs where the memory was implicated in the failure. */
  blamed: z.number().int().nonnegative(),
  /** Runs that used the memory at all. */
  uses: z.number().int().nonnegative(),
  lastEvidenceId: z.string().nullable(),
  /** Every evidence id counted so far, so a record is never counted twice. */
  evidenceIds: z.array(z.string()).default([]),
});

export type ContributionStats = z.infer<typeof ContributionStatsSchema>;

export interface IngestResult {
  evidenceId: string;
  /** Memories whose stats changed. */
  updated: string[];
  /** Memories that had already counted this evidence id. */
  duplicates: string[];
}

function statsPath(memoryId: string): string {
  return `${STATS_DIR}/${memoryId}.json`;
}

/** The stored counts for a memory, or null when no evidence has mentioned it yet. */
export async function readStats(store: Store, memoryId: string): Promise<ContributionStats | null> {
  const path = statsPath(memoryId);
  if (!(await store.exists(path))) return null;
  return ContributionStatsSchema.parse(await store.read(path));
}

/**
 * Validates one record (throws on an invalid one) and adds it to the stats of every memory it
 * used. A memory listed twice in one record is counted once.
 */
export async function ingestOutcomeEvidence(
  store: Store,
  evidence: unknown,
): Promise<IngestResult> {
  const ev: OutcomeEvidence = OutcomeEvidenceSchema.parse(evidence);
  const result: IngestResult = { evidenceId: ev.evidence_id, updated: [], duplicates: [] };

  const seen = new Set<string>();
  for (const use of ev.memory_uses) {
    if (seen.has(use.memory_id)) continue;
    seen.add(use.memory_id);

    const stats = (await readStats(store, use.memory_id)) ?? {
      helped: 0,
      blamed: 0,
      uses: 0,
      lastEvidenceId: null,
      evidenceIds: [],
    };
    if (stats.evidenceIds.includes(ev.evidence_id)) {
      result.duplicates.push(use.memory_id);
      continue;
    }
    // A run that implicates the memory never counts as help, even if the task was resolved.
    if (use.implicated_in_failure) stats.blamed++;
    else if (ev.outcome.resolved) stats.helped++;
    stats.uses++;
    stats.lastEvidenceId = ev.evidence_id;
    stats.evidenceIds.push(ev.evidence_id);
    await store.write(statsPath(use.memory_id), stats);
    result.updated.push(use.memory_id);
  }
  return result;
}

export interface SkippedRecord {
  /** "<file>" or "<file>:<line>". */
  source: string;
  reason: string;
}

export interface FolderIngestSummary {
  dir: string;
  files: number;
  records: number;
  /** Records that changed at least one memory's stats. */
  ingested: number;
  /** Valid records every listed memory had already counted. */
  duplicates: number;
  skipped: SkippedRecord[];
  /** Memories whose stats changed, in first-seen order. */
  memoryIds: string[];
}

export interface IngestFolderOptions {
  /** Called with a one-line reason for every skipped record. Default: console.warn. */
  log?: (message: string) => void;
}

/** Reads the records of one file: a .jsonl stream, or a .json object or array of objects. */
async function readRecords(
  store: Store,
  file: string,
): Promise<{ source: string; record: unknown }[]> {
  if (file.endsWith('.jsonl')) {
    const lines = await store.readJsonl(file);
    return lines.map((record, i) => ({ source: `${file}:${i + 1}`, record }));
  }
  const data = await store.read(file);
  if (Array.isArray(data)) {
    return data.map((record, i) => ({ source: `${file}[${i}]`, record }));
  }
  return [{ source: file, record: data }];
}

function reasonOf(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Ingests every OutcomeEvidence record under `dir` in the store (.json and .jsonl files).
 * Invalid records and unreadable files are skipped with a logged reason; the rest still count.
 */
export async function ingestEvidenceFolder(
  store: Store,
  dir: string = DEFAULT_EVIDENCE_DIR,
  options: IngestFolderOptions = {},
): Promise<FolderIngestSummary> {
  const log = options.log ?? ((m: string) => console.warn(m));
  const prefix = dir.replace(/\/+$/, '');
  const files = (await store.list(`${prefix}/`)).filter(
    (f) => f.endsWith('.json') || f.endsWith('.jsonl'),
  );
  const summary: FolderIngestSummary = {
    dir: prefix,
    files: files.length,
    records: 0,
    ingested: 0,
    duplicates: 0,
    skipped: [],
    memoryIds: [],
  };
  const skip = (source: string, reason: string) => {
    summary.skipped.push({ source, reason });
    log(`Skipped outcome evidence ${source}: ${reason}`);
  };

  for (const file of files) {
    let records: { source: string; record: unknown }[];
    try {
      records = await readRecords(store, file);
    } catch (err) {
      skip(file, reasonOf(err));
      continue;
    }
    for (const { source, record } of records) {
      summary.records++;
      let result: IngestResult;
      try {
        result = await ingestOutcomeEvidence(store, record);
      } catch (err) {
        skip(source, reasonOf(err));
        continue;
      }
      if (result.updated.length > 0) summary.ingested++;
      else if (result.duplicates.length > 0) summary.duplicates++;
      for (const id of result.updated) {
        if (!summary.memoryIds.includes(id)) summary.memoryIds.push(id);
      }
    }
  }
  return summary;
}
