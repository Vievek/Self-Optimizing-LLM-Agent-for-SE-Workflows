import * as fs from 'fs';
import * as path from 'path';
import { RetrievalConfig, RetrievalSpanAttributesSchema } from '@soa/contracts';
import type { LlmProvider } from '@soa/llm';
import { DEFAULT_RETRIEVAL_CONFIG } from '../graph/graph-retriever.js';
import { DEFAULT_IGNORE_PATTERNS } from '../graph/workspace-graph-builder.js';
import { CodeNode, RetrievedSnippet } from '../graph/types.js';
import { ChunkExtractor } from './chunk-extractor.js';
import {
  CodeDocChunk,
  VectorIndex,
  VectorIndexStats,
  VectorRetrievalQuery,
  VectorRetrievalResult,
} from './types.js';

export const DEFAULT_VECTOR_CACHE_FILE = '.soa_vectors.json';

export interface VectorRetrieverOptions {
  config?: Partial<RetrievalConfig>;
  extractor?: ChunkExtractor;
}

/**
 * Semantic vector retriever over repository docstrings, comments, documentation,
 * and declaration signatures, backed by @soa/llm embeddings and incremental mtime caching.
 */
export class VectorRetriever {
  private readonly index: VectorIndex;
  private readonly embedder: Pick<LlmProvider, 'embed'>;
  private readonly config: RetrievalConfig;
  private readonly extractor: ChunkExtractor;

  constructor(
    index: VectorIndex,
    embedder: Pick<LlmProvider, 'embed'>,
    options: VectorRetrieverOptions = {},
  ) {
    this.index = index;
    this.embedder = embedder;
    this.config = {
      ...DEFAULT_RETRIEVAL_CONFIG,
      ...options.config,
    };
    this.extractor = options.extractor ?? new ChunkExtractor();
  }

  /**
   * Scans workspaceDir and incrementally embeds added or modified files.
   */
  async indexWorkspace(
    workspaceDir: string,
    options: { useCache?: boolean; cacheFileName?: string; batchSize?: number } = {},
  ): Promise<VectorIndexStats> {
    const cacheFileName = options.cacheFileName ?? DEFAULT_VECTOR_CACHE_FILE;
    const cachePath = path.join(workspaceDir, cacheFileName);
    const useCache = options.useCache !== false;
    const batchSize = Math.max(1, options.batchSize ?? 16);

    if (!fs.existsSync(workspaceDir)) {
      return {
        indexedFilesCount: 0,
        totalChunks: this.index.size(),
        fromCache: false,
        updatedFilesCount: 0,
      };
    }

    const fromCache = useCache && this.index.load(cachePath);
    const cachedMtimes = this.index.getFileMtimes();
    const files = this.collectFiles(workspaceDir);
    const currentRelFiles = new Set<string>();
    const pendingChunks: CodeDocChunk[] = [];
    const pendingMtimes: Array<{ relPath: string; mtimeMs: number }> = [];
    let updatedFilesCount = 0;

    for (const fullPath of files) {
      const relPath = path.relative(workspaceDir, fullPath).replace(/\\/g, '/');
      if (!this.extractor.supports(relPath)) continue;

      currentRelFiles.add(relPath);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }

      if (cachedMtimes[relPath] === stat.mtimeMs) continue;

      try {
        const source = await fs.promises.readFile(fullPath, 'utf8');
        this.index.removeByFile(relPath);
        const extracted = this.extractor.extractFromFile(relPath, source);
        pendingChunks.push(...extracted);
        pendingMtimes.push({ relPath, mtimeMs: stat.mtimeMs });
        updatedFilesCount++;
      } catch {
        // Non-blocking fallback for unreadable files
      }
    }

    // Scrub deleted files from vector index
    for (const cachedFile of Object.keys(cachedMtimes)) {
      if (!currentRelFiles.has(cachedFile)) {
        this.index.removeByFile(cachedFile);
        this.index.removeFileMtime(cachedFile);
        updatedFilesCount++;
      }
    }

    if (pendingChunks.length > 0) {
      await this.embedAndUpsert(pendingChunks, batchSize);
    }

    for (const { relPath, mtimeMs } of pendingMtimes) {
      this.index.setFileMtime(relPath, mtimeMs);
    }

    if (useCache && (updatedFilesCount > 0 || !fromCache)) {
      try {
        this.index.save(cachePath);
      } catch {
        // Non-blocking cache write failure
      }
    }

    return {
      indexedFilesCount: currentRelFiles.size,
      totalChunks: this.index.size(),
      fromCache,
      updatedFilesCount,
    };
  }

  /**
   * Incrementally re-indexes a single modified or newly written file.
   */
  async updateFile(
    filePath: string,
    source: string,
    workspaceDir?: string,
    cacheFileName: string = DEFAULT_VECTOR_CACHE_FILE,
  ): Promise<number> {
    const relPath = this.toRelPath(filePath, workspaceDir);

    this.index.removeByFile(relPath);

    if (!this.extractor.supports(relPath)) {
      return 0;
    }

    const chunks = this.extractor.extractFromFile(relPath, source);
    if (chunks.length > 0) {
      await this.embedAndUpsert(chunks, 16);
    }

    if (workspaceDir) {
      const fullPath = path.isAbsolute(filePath) ? filePath : path.join(workspaceDir, relPath);
      try {
        const stat = fs.statSync(fullPath);
        this.index.setFileMtime(relPath, stat.mtimeMs);
      } catch {
        this.index.setFileMtime(relPath, Date.now());
      }
      const cachePath = path.join(workspaceDir, cacheFileName);
      this.persistCacheIfExists(cachePath);
    }

    return chunks.length;
  }

  /**
   * Removes a deleted file's chunks from the vector index.
   */
  removeFile(
    filePath: string,
    workspaceDir?: string,
    cacheFileName: string = DEFAULT_VECTOR_CACHE_FILE,
  ): number {
    const relPath = this.toRelPath(filePath, workspaceDir);

    const removed = this.index.removeByFile(relPath);
    this.index.removeFileMtime(relPath);

    if (workspaceDir) {
      this.persistCacheIfExists(path.join(workspaceDir, cacheFileName));
    }

    return removed;
  }

  private persistCacheIfExists(cachePath: string): void {
    if (!fs.existsSync(cachePath)) return;
    try {
      this.index.save(cachePath);
    } catch {
      // Non-blocking
    }
  }

  private toRelPath(filePath: string, workspaceDir?: string): string {
    const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (workspaceDir && path.isAbsolute(filePath)) {
      return path.relative(workspaceDir, filePath).replace(/\\/g, '/');
    }
    return normalized;
  }

  /**
   * Retrieves top-k semantic chunks matching the query and returns contract-valid span attributes.
   */
  async retrieve(queryInput: VectorRetrievalQuery | string): Promise<VectorRetrievalResult> {
    const queryObj: VectorRetrievalQuery =
      typeof queryInput === 'string' ? { query: queryInput } : queryInput;

    const maxResults = queryObj.maxResults ?? this.config.top_k;
    const minScore = queryObj.minScore ?? this.config.min_score;

    const embeddings = await this.embedder.embed([queryObj.query]);
    const queryVec = embeddings[0] ?? [];

    const rawHits = this.index.search(
      queryVec,
      queryObj.filePath ? Math.max(maxResults * 4, 20) : maxResults,
      minScore,
    );

    const normFilter = queryObj.filePath?.replace(/\\/g, '/');
    const filteredHits = (
      normFilter ? rawHits.filter((h) => h.chunk.filePath.includes(normFilter)) : rawHits
    ).slice(0, maxResults);

    const snippets: RetrievedSnippet[] = filteredHits.map((hit) => {
      const node = this.chunkToCodeNode(hit.chunk);
      const relevanceScore = Math.max(0, Math.min(1, Math.round(hit.score * 100) / 100));
      return {
        node,
        depth: 0,
        path: [hit.chunk.symbolName ?? hit.chunk.filePath],
        relevanceScore,
        codeSnippet: `# [VECTOR:${hit.chunk.chunkType.toUpperCase()}] ${node.name} (${hit.chunk.filePath}:${hit.chunk.startLine}-${hit.chunk.endLine})\n  """${hit.chunk.text}"""`,
      };
    });

    const resultIds = snippets.map((s) => s.node.id);
    const spanAttributes = RetrievalSpanAttributesSchema.parse({
      source: 'code',
      strategy: 'vector',
      decision_features: {
        index_size: this.index.size(),
        matched_chunks: filteredHits.length,
        chunk_types: Array.from(new Set(filteredHits.map((h) => h.chunk.chunkType))),
      },
      query: queryObj.query,
      depth: 0,
      result_ids: resultIds,
    });

    return {
      snippets,
      query: queryObj.query,
      resultIds,
      spanAttributes,
    };
  }

  getIndex(): VectorIndex {
    return this.index;
  }

  private async embedAndUpsert(chunks: CodeDocChunk[], batchSize: number): Promise<void> {
    for (let i = 0; i < chunks.length; i += batchSize) {
      const batch = chunks.slice(i, i + batchSize);
      const inputs = batch.map((c) =>
        c.symbolName ? `${c.symbolName} (${c.filePath}): ${c.text}` : `${c.filePath}: ${c.text}`,
      );
      const vectors = await this.embedder.embed(inputs);
      const embeddedBatch: CodeDocChunk[] = batch.map((chunk, idx) => ({
        ...chunk,
        embedding: vectors[idx],
      }));
      this.index.upsert(embeddedBatch);
    }
  }

  private chunkToCodeNode(chunk: CodeDocChunk): CodeNode {
    if (chunk.symbolName && chunk.chunkType !== 'doc') {
      return {
        id: chunk.nodeId ?? chunk.id,
        name: chunk.symbolName,
        filePath: chunk.filePath,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        docstring: chunk.text,
        kind: 'function',
        isAsync: false,
        params: [],
        calls: [],
      };
    }

    return {
      id: chunk.nodeId ?? chunk.id,
      name: chunk.symbolName ?? path.basename(chunk.filePath),
      filePath: chunk.filePath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      docstring: chunk.text,
      kind: 'module',
      moduleName: chunk.filePath,
      imports: [],
    };
  }

  private collectFiles(dir: string): string[] {
    const results: string[] = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const entryName = entry.name;
      if (
        DEFAULT_IGNORE_PATTERNS.some((pat) => entryName === pat || entryName.startsWith('.')) ||
        entryName === DEFAULT_VECTOR_CACHE_FILE
      ) {
        continue;
      }

      const fullPath = path.join(dir, entryName);
      if (entry.isDirectory()) {
        results.push(...this.collectFiles(fullPath));
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }

    return results;
  }
}
