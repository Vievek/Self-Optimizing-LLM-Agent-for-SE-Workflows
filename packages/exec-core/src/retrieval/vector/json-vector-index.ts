import * as fs from 'fs';
import * as path from 'path';
import { CodeDocChunk, SerializedVectorIndex, VectorIndex, VectorSearchHit } from './types.js';

export const VECTOR_INDEX_VERSION = 1;

/**
 * Computes cosine similarity in [0, 1] for non-negative scores (or [-1, 1] generally).
 * Returns 0 on dimension mismatch or zero-norm vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

/**
 * Persistent local JSON-backed VectorIndex with incremental per-file management
 * and dynamic embedding dimension inference.
 */
export class JsonVectorIndex implements VectorIndex {
  private readonly chunks = new Map<string, CodeDocChunk>();
  private readonly fileToChunkIds = new Map<string, Set<string>>();
  private fileMtimes: Record<string, number> = {};
  private dimension = 0;

  upsert(incoming: CodeDocChunk[]): void {
    for (const chunk of incoming) {
      if (chunk.embedding && chunk.embedding.length > 0 && this.dimension === 0) {
        this.dimension = chunk.embedding.length;
      }

      const normFile = chunk.filePath.replace(/\\/g, '/');
      const stored: CodeDocChunk = { ...chunk, filePath: normFile };
      this.chunks.set(stored.id, stored);

      let ids = this.fileToChunkIds.get(normFile);
      if (!ids) {
        ids = new Set<string>();
        this.fileToChunkIds.set(normFile, ids);
      }
      ids.add(stored.id);
    }
  }

  removeByFile(filePath: string): number {
    const normFile = filePath.replace(/\\/g, '/');
    const ids = this.fileToChunkIds.get(normFile);
    if (!ids) return 0;

    let removed = 0;
    for (const id of ids) {
      if (this.chunks.delete(id)) removed++;
    }
    this.fileToChunkIds.delete(normFile);
    return removed;
  }

  search(queryEmbedding: number[], topK: number, minScore: number = 0): VectorSearchHit[] {
    if (queryEmbedding.length === 0 || topK <= 0) return [];

    const hits: VectorSearchHit[] = [];
    for (const chunk of this.chunks.values()) {
      if (!chunk.embedding || chunk.embedding.length === 0) continue;
      const score = cosineSimilarity(queryEmbedding, chunk.embedding);
      if (score >= minScore) {
        hits.push({ chunk, score });
      }
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, topK);
  }

  getFileMtimes(): Record<string, number> {
    return { ...this.fileMtimes };
  }

  setFileMtime(filePath: string, mtimeMs: number): void {
    this.fileMtimes[filePath.replace(/\\/g, '/')] = mtimeMs;
  }

  removeFileMtime(filePath: string): void {
    delete this.fileMtimes[filePath.replace(/\\/g, '/')];
  }

  size(): number {
    return this.chunks.size;
  }

  getDimension(): number {
    return this.dimension;
  }

  save(filePath: string): void {
    const payload: SerializedVectorIndex = {
      version: VECTOR_INDEX_VERSION,
      timestamp: Date.now(),
      dimension: this.dimension,
      fileMtimes: { ...this.fileMtimes },
      chunks: Array.from(this.chunks.values()),
    };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(payload), 'utf8');
  }

  load(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return false;

    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(raw) as SerializedVectorIndex;
      if (!Array.isArray(data.chunks)) return false;

      this.chunks.clear();
      this.fileToChunkIds.clear();
      this.dimension = typeof data.dimension === 'number' ? data.dimension : 0;
      this.fileMtimes = { ...(data.fileMtimes ?? {}) };
      this.upsert(data.chunks);
      return true;
    } catch {
      return false;
    }
  }
}
