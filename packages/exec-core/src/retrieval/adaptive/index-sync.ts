import { CodeGraph } from '../graph/code-graph.js';
import { WorkspaceGraphBuilder } from '../graph/workspace-graph-builder.js';
import { VectorRetriever } from '../vector/vector-retriever.js';

export interface IndexSyncTarget {
  graph?: CodeGraph;
  vectorRetriever?: VectorRetriever;
  workingDir?: string;
}

/**
 * Non-blocking incremental sync for AST CodeGraph and VectorRetriever on file write/edit.
 */
export async function syncIndexesOnWrite(
  target: IndexSyncTarget,
  entries: Array<{ path: string; content: string }>,
): Promise<void> {
  if (target.graph) {
    try {
      const builder = new WorkspaceGraphBuilder();
      for (const entry of entries) {
        builder.updateFile(entry.path, entry.content, target.graph, target.workingDir);
      }
    } catch {
      // Non-blocking AST graph sync
    }
  }

  if (target.vectorRetriever) {
    try {
      for (const entry of entries) {
        await target.vectorRetriever.updateFile(entry.path, entry.content, target.workingDir);
      }
    } catch {
      // Non-blocking vector index sync (NFR08)
    }
  }
}

/**
 * Non-blocking incremental scrub for AST CodeGraph and VectorRetriever on file delete.
 */
export function syncIndexesOnDelete(target: IndexSyncTarget, filePath: string): void {
  if (target.graph && typeof target.graph.removeFileNodes === 'function') {
    try {
      const builder = new WorkspaceGraphBuilder();
      builder.removeFile(filePath, target.graph, target.workingDir);
    } catch {
      // Non-blocking AST graph sync
    }
  }

  if (target.vectorRetriever) {
    try {
      target.vectorRetriever.removeFile(filePath, target.workingDir);
    } catch {
      // Non-blocking vector index sync
    }
  }
}
