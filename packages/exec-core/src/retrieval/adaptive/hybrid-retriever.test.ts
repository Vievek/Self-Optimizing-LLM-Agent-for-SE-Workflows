import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { RetrievalSpanAttributesSchema } from '@soa/contracts';
import { WorkspaceGraphBuilder } from '../graph/workspace-graph-builder.js';
import { GraphRetriever } from '../graph/graph-retriever.js';
import { JsonVectorIndex } from '../vector/json-vector-index.js';
import { VectorRetriever } from '../vector/vector-retriever.js';
import { HybridRetriever } from './hybrid-retriever.js';
import { syncIndexesOnWrite, syncIndexesOnDelete } from './index-sync.js';

function createEmbedder(dimension: number = 64) {
  return {
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((text) => {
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
      });
    },
  };
}

describe('HybridRetriever and Incremental Index Sync', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hybrid-retriever-test-'));
    await fs.promises.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.promises.writeFile(
      path.join(tmpDir, 'src/helper.ts'),
      `export function purgeBucketEntries(bucketName: string) { return bucketName.trim(); }\n`,
      'utf8',
    );
    await fs.promises.writeFile(
      path.join(tmpDir, 'src/config.ts'),
      `import { purgeBucketEntries } from './helper';\n/** Invalidates stale settings cache whenever runtime yaml reloads. */\nexport function refreshRuntimeState() {\n  return purgeBucketEntries('cfg');\n}\n`,
      'utf8',
    );
  });

  afterEach(async () => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('expands vector-discovered entry points through AST graph calls and respects hybrid_weight_vector', async () => {
    const graphBuilder = new WorkspaceGraphBuilder();
    const { graph, retriever: graphRetriever } = await graphBuilder.buildFromDirectory(tmpDir);

    const vectorRetriever = new VectorRetriever(new JsonVectorIndex(), createEmbedder(), {
      config: { top_k: 5, min_score: 0.1 },
    });
    await vectorRetriever.indexWorkspace(tmpDir);

    const hybrid = new HybridRetriever(graphRetriever, vectorRetriever, {
      top_k: 6,
      min_score: 0.1,
      hybrid_weight_vector: 0.5,
      max_depth: 2,
    });

    // Prose query shares no identifier names with purgeBucketEntries, yet hybrid finds both
    const res = await hybrid.retrieve('where does cache invalidate when yaml reloads');
    expect(res.snippets.length).toBeGreaterThanOrEqual(2);
    expect(res.snippets.some((s) => s.node.name === 'refreshRuntimeState')).toBe(true);
    expect(res.snippets.some((s) => s.node.name === 'purgeBucketEntries')).toBe(true);
    expect(res.spanAttributes.strategy).toBe('hybrid');
    expect(RetrievalSpanAttributesSchema.safeParse(res.spanAttributes).success).toBe(true);

    // Confirm graph-only vs vector-only weighting affects ranking
    const graphHeavy = new HybridRetriever(new GraphRetriever(graph), vectorRetriever, {
      top_k: 6,
      min_score: 0.1,
      hybrid_weight_vector: 0.0,
    });
    const graphHeavyRes = await graphHeavy.retrieve('refreshRuntimeState');
    expect(graphHeavyRes.snippets[0]?.node.name).toBe('refreshRuntimeState');
  });

  it('degrades gracefully to graph results when embed provider fails (NFR08)', async () => {
    const graphBuilder = new WorkspaceGraphBuilder();
    const { retriever: graphRetriever } = await graphBuilder.buildFromDirectory(tmpDir);

    const failingEmbedder = {
      async embed(): Promise<number[][]> {
        throw new Error('Embedding endpoint unavailable');
      },
    };
    const vectorRetriever = new VectorRetriever(new JsonVectorIndex(), failingEmbedder);

    const hybrid = new HybridRetriever(graphRetriever, vectorRetriever, {
      top_k: 5,
      min_score: 0.1,
      hybrid_weight_vector: 0.4,
    });

    const res = await hybrid.retrieve('purgeBucketEntries');
    expect(res.snippets.length).toBeGreaterThanOrEqual(1);
    expect(res.snippets[0]?.node.name).toBe('purgeBucketEntries');
    expect(res.spanAttributes.decision_features.vector_fallback).toBe(true);
  });

  it('synchronizes both AST CodeGraph and VectorRetriever on write and delete', async () => {
    const graphBuilder = new WorkspaceGraphBuilder();
    const { graph } = await graphBuilder.buildFromDirectory(tmpDir);
    const vectorRetriever = new VectorRetriever(new JsonVectorIndex(), createEmbedder(), {
      config: { top_k: 5, min_score: 0.1 },
    });
    await vectorRetriever.indexWorkspace(tmpDir);

    const target = { graph, vectorRetriever, workingDir: tmpDir };
    await syncIndexesOnWrite(target, [
      {
        path: 'src/telemetry.ts',
        content: `/** Records latency histograms for every distributed trace span. */\nexport function recordLatencyHistogram() { return 1; }\n`,
      },
    ]);

    expect(graph.findNodesByName('recordLatencyHistogram').length).toBe(1);
    const vecHit = await vectorRetriever.retrieve('latency histograms distributed trace');
    expect(vecHit.snippets[0]?.node.name).toBe('recordLatencyHistogram');

    syncIndexesOnDelete(target, 'src/telemetry.ts');
    expect(graph.findNodesByName('recordLatencyHistogram').length).toBe(0);
    const afterDelete = await vectorRetriever.retrieve('latency histograms distributed trace');
    expect(afterDelete.snippets.some((s) => s.node.filePath === 'src/telemetry.ts')).toBe(false);
  });
});
