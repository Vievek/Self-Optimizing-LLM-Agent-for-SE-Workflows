import { z } from 'zod';
import { RetrievalSpanAttributesSchema } from '@soa/contracts';
import { RetrievedSnippet } from '../graph/types.js';

export type ChunkType = 'docstring' | 'comment' | 'doc' | 'signature';

export interface CodeDocChunk {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  chunkType: ChunkType;
  symbolName?: string;
  nodeId?: string;
  text: string;
  embedding?: number[];
}

export interface VectorSearchHit {
  chunk: CodeDocChunk;
  score: number;
}

export interface VectorRetrievalQuery {
  query: string;
  maxResults?: number;
  minScore?: number;
  filePath?: string;
}

export interface VectorRetrievalResult {
  snippets: RetrievedSnippet[];
  query: string;
  resultIds: string[];
  spanAttributes: z.infer<typeof RetrievalSpanAttributesSchema>;
}

export interface VectorIndexStats {
  indexedFilesCount: number;
  totalChunks: number;
  fromCache: boolean;
  updatedFilesCount: number;
}

export interface SerializedVectorIndex {
  version: number;
  timestamp: number;
  dimension: number;
  fileMtimes: Record<string, number>;
  chunks: CodeDocChunk[];
}

export interface VectorIndex {
  upsert(chunks: CodeDocChunk[]): void;
  removeByFile(filePath: string): number;
  search(queryEmbedding: number[], topK: number, minScore?: number): VectorSearchHit[];
  getFileMtimes(): Record<string, number>;
  setFileMtime(filePath: string, mtimeMs: number): void;
  removeFileMtime(filePath: string): void;
  size(): number;
  save(filePath: string): void;
  load(filePath: string): boolean;
}
