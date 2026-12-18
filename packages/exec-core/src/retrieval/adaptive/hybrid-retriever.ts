import * as path from 'path';
import { RetrievalConfig, RetrievalSpanAttributesSchema } from '@soa/contracts';
import { DEFAULT_RETRIEVAL_CONFIG, GraphRetriever } from '../graph/graph-retriever.js';
import { GraphRetrievalQuery, GraphRetrievalResult, RetrievedSnippet } from '../graph/types.js';
import { VectorRetriever } from '../vector/vector-retriever.js';

interface FusionEntry {
  snippet: RetrievedSnippet;
  vectorScore: number;
  graphScore: number;
}

const IDENTIFIER_REGEX = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

/**
 * Combines semantic VectorRetriever discovery with structural GraphRetriever
 * multi-hop AST traversal, fusing scores via RetrievalConfig.hybrid_weight_vector.
 */
export class HybridRetriever {
  private readonly graphRetriever: GraphRetriever;
  private readonly vectorRetriever: VectorRetriever;
  private readonly config: RetrievalConfig;

  constructor(
    graphRetriever: GraphRetriever,
    vectorRetriever: VectorRetriever,
    config: Partial<RetrievalConfig> = {},
  ) {
    this.graphRetriever = graphRetriever;
    this.vectorRetriever = vectorRetriever;
    this.config = {
      ...DEFAULT_RETRIEVAL_CONFIG,
      ...config,
    };
  }

  async retrieve(queryInput: GraphRetrievalQuery | string): Promise<GraphRetrievalResult> {
    const queryObj: GraphRetrievalQuery =
      typeof queryInput === 'string' ? { query: queryInput } : queryInput;

    const effectiveDepth = queryObj.maxDepth ?? this.config.max_depth;
    const maxResults = queryObj.maxResults ?? this.config.top_k;
    const alpha = this.config.hybrid_weight_vector;
    const candidateLimit = Math.max(maxResults * 2, 10);

    // 1. Semantic vector discovery (graceful degradation if embedder is offline)
    let vectorSnippets: RetrievedSnippet[] = [];
    let vectorFallback = false;
    try {
      const vectorRes = await this.vectorRetriever.retrieve({
        query: queryObj.query,
        maxResults: candidateLimit,
        minScore: 0,
        filePath: queryObj.filePath,
      });
      vectorSnippets = vectorRes.snippets;
    } catch {
      vectorFallback = true;
    }

    // 2. Seed GraphRetriever anchors with vector-discovered identifiers and file basenames
    const mergedSymbols = new Set<string>(queryObj.symbols ?? []);
    for (const vs of vectorSnippets) {
      if (IDENTIFIER_REGEX.test(vs.node.name)) {
        mergedSymbols.add(vs.node.name);
      }
      const baseName = path.basename(vs.node.filePath, path.extname(vs.node.filePath));
      if (IDENTIFIER_REGEX.test(baseName)) {
        mergedSymbols.add(baseName);
      }
    }

    const graphRes = this.graphRetriever.retrieve({
      ...queryObj,
      symbols: mergedSymbols.size > 0 ? Array.from(mergedSymbols) : undefined,
      maxDepth: effectiveDepth,
      maxResults: candidateLimit,
    });

    // 3. Fuse results across graph nodes and vector chunks
    const fusionMap = new Map<string, FusionEntry>();
    const symbolKeyToId = new Map<string, string>();
    const fileToFirstId = new Map<string, string>();

    for (const gs of graphRes.snippets) {
      fusionMap.set(gs.node.id, {
        snippet: gs,
        vectorScore: 0,
        graphScore: gs.relevanceScore,
      });
      const symKey = `${gs.node.filePath}::${gs.node.name}`;
      if (!symbolKeyToId.has(symKey)) symbolKeyToId.set(symKey, gs.node.id);
      if (!fileToFirstId.has(gs.node.filePath)) fileToFirstId.set(gs.node.filePath, gs.node.id);
    }

    for (const vs of vectorSnippets) {
      const matchId =
        (fusionMap.has(vs.node.id) ? vs.node.id : undefined) ??
        symbolKeyToId.get(`${vs.node.filePath}::${vs.node.name}`) ??
        (vs.node.kind === 'module' ? fileToFirstId.get(vs.node.filePath) : undefined);

      if (matchId && fusionMap.has(matchId)) {
        const entry = fusionMap.get(matchId)!;
        entry.vectorScore = Math.max(entry.vectorScore, vs.relevanceScore);
        if (!entry.snippet.node.docstring && vs.node.docstring) {
          entry.snippet = {
            ...entry.snippet,
            node: { ...entry.snippet.node, docstring: vs.node.docstring },
          };
        }
      } else {
        fusionMap.set(vs.node.id, {
          snippet: vs,
          vectorScore: vs.relevanceScore,
          graphScore: 0,
        });
      }
    }

    const fusedSnippets: RetrievedSnippet[] = [];
    for (const entry of fusionMap.values()) {
      const rawScore = alpha * entry.vectorScore + (1 - alpha) * entry.graphScore;
      const relevanceScore = Math.max(0, Math.min(1, Math.round(rawScore * 100) / 100));
      if (relevanceScore < this.config.min_score) continue;

      fusedSnippets.push({
        ...entry.snippet,
        relevanceScore,
      });
    }

    fusedSnippets.sort((a, b) => b.relevanceScore - a.relevanceScore);
    const snippets = fusedSnippets.slice(0, maxResults);
    const resultIds = snippets.map((s) => s.node.id);

    const spanAttributes = RetrievalSpanAttributesSchema.parse({
      source: 'code',
      strategy: 'hybrid',
      decision_features: {
        hybrid_weight_vector: alpha,
        vector_candidates: vectorSnippets.length,
        graph_candidates: graphRes.snippets.length,
        vector_fallback: vectorFallback,
        depth: effectiveDepth,
      },
      query: queryObj.query,
      depth: effectiveDepth,
      result_ids: resultIds,
    });

    return {
      snippets,
      query: queryObj.query,
      depth: effectiveDepth,
      resultIds,
      spanAttributes,
    };
  }
}
