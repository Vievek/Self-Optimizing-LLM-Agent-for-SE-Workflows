import path from 'node:path';
import { DEFAULT_EVIDENCE_DIR, ingestEvidenceFolder, readStats } from '@soa/memory-agent';
import { renderRecordTable } from '../../components/record-table.js';
import { bold, dim, yellow } from './colors.js';
import type { MemoryContext } from './context.js';

const USAGE = `Usage: soa memory evidence ingest [path]   (a folder in the store, default "${DEFAULT_EVIDENCE_DIR}")`;

/** A folder inside the store, as a store-relative path; an absolute path must be inside it. */
function storeRelative(ctx: MemoryContext, dir: string): string | null {
  const rel = path.isAbsolute(dir) ? path.relative(ctx.storeDir, dir) : path.normalize(dir);
  if (rel === '' || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/**
 * `soa memory evidence ingest [path]`: reads every OutcomeEvidence record in the folder,
 * updates each used memory's outcome counts and re-scores its task contribution.
 */
export async function evidenceCommand(ctx: MemoryContext, args: string[]): Promise<string> {
  const [action, dirArg = DEFAULT_EVIDENCE_DIR] = args;
  if (action !== 'ingest') return USAGE;
  const dir = storeRelative(ctx, dirArg);
  if (!dir) return `"${dirArg}" is not a folder inside the store (${ctx.storeDir}).`;

  const skipped: string[] = [];
  const summary = await ingestEvidenceFolder(ctx.store, dir, {
    log: (message) => skipped.push(message),
  });
  if (summary.files === 0) {
    return `No outcome evidence files (.json or .jsonl) in ${path.join(ctx.storeDir, dir)}.`;
  }

  const agent = ctx.scoringAgent();
  const rows: (string | number)[][] = [];
  const unknown: string[] = [];
  for (const id of summary.memoryIds) {
    const memory = await agent.rescoreContribution(id);
    const stats = await readStats(ctx.store, id);
    if (!memory || !stats) {
      unknown.push(id);
      continue;
    }
    rows.push([
      id,
      stats.helped,
      stats.blamed,
      stats.uses,
      memory.score.task_contribution.toFixed(2),
      memory.score.total.toFixed(2),
    ]);
  }

  const files = summary.files === 1 ? 'file' : 'files';
  return [
    bold(`Outcome evidence from ${dir}/`),
    `Read ${summary.records} records in ${summary.files} ${files}: ${summary.ingested} ingested, ` +
      `${summary.duplicates} already counted, ${summary.skipped.length} skipped.`,
    ...(rows.length > 0
      ? [
          '',
          renderRecordTable(
            ['Memory', 'Helped', 'Blamed', 'Uses', 'Contribution', 'Total'],
            rows,
            'Updated memories',
          ),
        ]
      : []),
    ...unknown.map((id) => dim(`Counted for ${id}, which is not in the store.`)),
    ...skipped.map((line) => yellow(line)),
    dim('Contribution = (helped + 1) / (helped + blamed + 2); the same evidence id counts once.'),
  ].join('\n');
}
