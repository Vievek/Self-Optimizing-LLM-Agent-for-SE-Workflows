import { RetrievalConfig, RetrievalSpanAttributesSchema } from '@soa/contracts';
import { DEFAULT_RETRIEVAL_CONFIG, GraphRetriever } from '../graph/graph-retriever.js';
import { GraphRetrievalResult } from '../graph/types.js';
import { VectorRetriever } from '../vector/vector-retriever.js';
import { HybridRetriever } from './hybrid-retriever.js';
import { RetrievalStrategyPolicy } from './strategy-policy.js';
import {
  AdaptiveRetrievalQuery,
  AdaptiveRetrievalResult,
  RetrievalMode,
  RetrievalStrategy,
} from './types.js';

export interface RetrievalAgentOptions {
  vectorRetriever?: VectorRetriever;
  hybridRetriever?: HybridRetriever;
  policy?: RetrievalStrategyPolicy;
  config?: Partial<RetrievalConfig>;
  mode?: RetrievalMode;
}

/**
 * Autonomous Retrieval Agent (O3 / FR08-FR11):
 * Selects between AST graph traversal, vector search, or hybrid retrieval per sub-query,
 * degrades gracefully on embedding failures (NFR08), and records decision features in
 * schema-validated RetrievalSpanAttributes.
 */
export class RetrievalAgent {
  private readonly graphRetriever: GraphRetriever;
  private readonly vectorRetriever?: VectorRetriever;
  private readonly hybridRetriever?: HybridRetriever;
  private readonly policy: RetrievalStrategyPolicy;
  private readonly config: RetrievalConfig;
  private readonly mode: RetrievalMode;

  constructor(graphRetriever: GraphRetriever, options: RetrievalAgentOptions = {}) {
    this.graphRetriever = graphRetriever;
    this.vectorRetriever = options.vectorRetriever;
    this.config = {
      ...DEFAULT_RETRIEVAL_CONFIG,
      ...options.config,
    };
    this.hybridRetriever =
      options.hybridRetriever ??
      (this.vectorRetriever
        ? new HybridRetriever(this.graphRetriever, this.vectorRetriever, this.config)
        : undefined);
    this.policy = options.policy ?? new RetrievalStrategyPolicy({ defaultMode: options.mode });
    this.mode = options.mode ?? 'adaptive';
  }

  async retrieve(queryInput: AdaptiveRetrievalQuery | string): Promise<AdaptiveRetrievalResult> {
    const t0 = performance.now();
    const queryObj: AdaptiveRetrievalQuery =
      typeof queryInput === 'string' ? { query: queryInput } : queryInput;

    const decision = await this.policy.selectStrategy(queryObj, {
      mode: this.mode,
      vectorAvailable: Boolean(this.vectorRetriever),
    });

    let effectiveStrategy: RetrievalStrategy = decision.strategy;
    let fallbackUsed = false;
    let result: GraphRetrievalResult;

    try {
      if (effectiveStrategy === 'vector' && this.vectorRetriever) {
        const vecRes = await this.vectorRetriever.retrieve({
          query: queryObj.query,
          maxResults: queryObj.maxResults,
          filePath: queryObj.filePath,
        });
        result = {
          snippets: vecRes.snippets,
          query: vecRes.query,
          depth: 0,
          resultIds: vecRes.resultIds,
          spanAttributes: vecRes.spanAttributes,
        };
      } else if (effectiveStrategy === 'hybrid' && this.hybridRetriever) {
        result = await this.hybridRetriever.retrieve(queryObj);
      } else {
        effectiveStrategy = 'graph';
        result = this.graphRetriever.retrieve(queryObj);
      }
    } catch {
      // NFR08 robustness fallback: any vector/hybrid failure degrades safely to AST graph
      effectiveStrategy = 'graph';
      fallbackUsed = true;
      result = this.graphRetriever.retrieve(queryObj);
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - t0));

    const spanAttributes = RetrievalSpanAttributesSchema.parse({
      ...result.spanAttributes,
      strategy: effectiveStrategy,
      decision_features: {
        ...result.spanAttributes.decision_features,
        ...decision.features,
        selection_reason: decision.reason,
        fallback_used: fallbackUsed,
        retrieval_latency_ms: latencyMs,
      },
    });

    return {
      ...result,
      strategy: effectiveStrategy,
      decision,
      spanAttributes,
    };
  }
}
