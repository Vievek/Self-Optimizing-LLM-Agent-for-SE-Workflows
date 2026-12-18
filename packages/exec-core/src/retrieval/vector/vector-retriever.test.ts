import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { RetrievalSpanAttributesSchema } from '@soa/contracts';
import { ChunkExtractor } from './chunk-extractor.js';
import { JsonVectorIndex, cosineSimilarity } from './json-vector-index.js';
import { VectorRetriever } from './vector-retriever.js';

/**
 * Deterministic keyword-hashed embedder for offline unit tests.
 * Maps normalized word tokens into a fixed-dimension unit-like vector so semantically
 * overlapping terms produce high cosine similarity without external API calls.
 */
function createDeterministicEmbedder(dimension: number = 64) {
  let embedCalls = 0;
  const embeddedTexts: string[] = [];

  const embedText = (text: string): number[] => {
    const vec = new Array<number>(dimension).fill(0);
    const tokens = text.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [];
    for (const token of tokens) {
      let hash = 0;
      for (let i = 0; i < token.length; i++) {
        hash = (hash * 31 + token.charCodeAt(i)) >>> 0;
      }
      vec[hash % dimension]! += 1;
    }
    return vec;
  };

  return {
    get calls() {
      return embedCalls;
    },
    get inputs() {
      return embeddedTexts;
    },
    async embed(texts: string[]): Promise<number[][]> {
      embedCalls++;
      embeddedTexts.push(...texts);
      return texts.map(embedText);
    },
  };
}

describe('Semantic ChunkExtractor, JsonVectorIndex, and VectorRetriever', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vector-retriever-test-'));
  });

  afterEach(async () => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts Python docstrings, TS/JS JSDoc comments, and Markdown documentation chunks', () => {
    const extractor = new ChunkExtractor({ minCommentChars: 10 });

    const pyChunks = extractor.extractFromFile(
      'auth/retry.py',
      `
def retry_with_backoff(fn):
    """Retries transient network errors using exponential backoff."""
    pass

# Validate bearer JWT signatures against configured issuer
def verify_jwt():
    pass
`,
    );
    expect(
      pyChunks.some((c) => c.chunkType === 'docstring' && c.symbolName === 'retry_with_backoff'),
    ).toBe(true);
    expect(pyChunks.some((c) => c.chunkType === 'comment' && c.symbolName === 'verify_jwt')).toBe(
      true,
    );

    const tsChunks = extractor.extractFromFile(
      'src/cache.ts',
      `
/**
 * Invalidates cached configuration entries when the YAML repository updates.
 */
export function invalidateConfigCache(version: string) {
  return version;
}
`,
    );
    expect(
      tsChunks.some((c) => c.chunkType === 'docstring' && c.symbolName === 'invalidateConfigCache'),
    ).toBe(true);

    const mdChunks = extractor.extractFromFile(
      'README.md',
      `# Caching Policy\nConfiguration cache invalidates automatically on git commit hash change.\n\n# Rate Limits\nBackoff retries handle HTTP 429 responses cleanly.\n`,
    );
    expect(mdChunks.length).toBe(2);
    expect(mdChunks[0]?.chunkType).toBe('doc');
    expect(mdChunks[0]?.symbolName).toBe('Caching Policy');
  });

  it('handles cosineSimilarity edge cases and dynamic dimensions in JsonVectorIndex', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 2], [1])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    expect(cosineSimilarity([3, 4], [3, 4])).toBeCloseTo(1, 5);

    const index = new JsonVectorIndex();
    index.upsert([
      {
        id: 'vec:a.ts:1-2:doc',
        filePath: 'a.ts',
        startLine: 1,
        endLine: 2,
        chunkType: 'doc',
        text: 'Alpha chunk',
        embedding: [1, 0, 0],
      },
      {
        id: 'vec:b.ts:1-2:doc',
        filePath: 'b.ts',
        startLine: 1,
        endLine: 2,
        chunkType: 'doc',
        text: 'Beta chunk',
        embedding: [0, 1, 0],
      },
    ]);

    expect(index.getDimension()).toBe(3);
    const hits = index.search([0.9, 0.1, 0], 5, 0.2);
    expect(hits.length).toBe(1);
    expect(hits[0]?.chunk.id).toBe('vec:a.ts:1-2:doc');
    expect(index.removeByFile('a.ts')).toBe(1);
    expect(index.size()).toBe(1);
  });

  it('indexes workspace incrementally with .soa_vectors.json cache and emits valid RetrievalSpanAttributes', async () => {
    await fs.promises.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.promises.writeFile(
      path.join(tmpDir, 'src/cache.ts'),
      `/** Invalidates local memory cache whenever runtime config version reloads. */\nexport function reloadConfigCache() { return true; }\n`,
      'utf8',
    );
    await fs.promises.writeFile(
      path.join(tmpDir, 'src/auth.py'),
      `def verify_token():\n    """Validates OAuth bearer token signature and expiration timestamp."""\n    return True\n`,
      'utf8',
    );

    const embedder = createDeterministicEmbedder(64);
    const retriever = new VectorRetriever(new JsonVectorIndex(), embedder, {
      config: { top_k: 3, min_score: 0.1 },
    });

    // 1. Initial scan creates .soa_vectors.json
    const firstStats = await retriever.indexWorkspace(tmpDir);
    expect(firstStats.fromCache).toBe(false);
    expect(firstStats.indexedFilesCount).toBe(2);
    expect(firstStats.updatedFilesCount).toBe(2);
    expect(firstStats.totalChunks).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(path.join(tmpDir, '.soa_vectors.json'))).toBe(true);

    const callsAfterFirst = embedder.calls;

    // 2. Reload on unmodified workspace skips embedding completely
    const cachedRetriever = new VectorRetriever(new JsonVectorIndex(), embedder, {
      config: { top_k: 3, min_score: 0.1 },
    });
    const secondStats = await cachedRetriever.indexWorkspace(tmpDir);
    expect(secondStats.fromCache).toBe(true);
    expect(secondStats.updatedFilesCount).toBe(0);
    expect(embedder.calls).toBe(callsAfterFirst);

    // 3. Retrieve semantically by prose description
    const retrieval = await cachedRetriever.retrieve(
      'where does cache invalidate when config reloads',
    );
    expect(retrieval.snippets.length).toBeGreaterThanOrEqual(1);
    expect(retrieval.snippets[0]?.node.filePath).toBe('src/cache.ts');
    expect(retrieval.spanAttributes.strategy).toBe('vector');
    expect(retrieval.spanAttributes.source).toBe('code');
    expect(RetrievalSpanAttributesSchema.safeParse(retrieval.spanAttributes).success).toBe(true);

    // 4. Incremental file update and removal
    await retriever.updateFile(
      'src/cache.ts',
      `/** Flushes Redis session store keys after logout. */\nexport function flushSessions() {}\n`,
      tmpDir,
    );
    const updatedRetrieval = await retriever.retrieve('flush redis session keys logout');
    expect(updatedRetrieval.snippets[0]?.node.name).toBe('flushSessions');

    const removedCount = retriever.removeFile('src/auth.py', tmpDir);
    expect(removedCount).toBeGreaterThanOrEqual(1);
  });
});
