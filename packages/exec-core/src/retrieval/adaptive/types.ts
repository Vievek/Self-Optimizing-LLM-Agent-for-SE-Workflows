import { GraphRetrievalQuery, GraphRetrievalResult } from '../graph/types.js';

export type RetrievalStrategy = 'graph' | 'vector' | 'hybrid';

export type RetrievalMode = 'adaptive' | RetrievalStrategy;

export type RetrievalDecisionPath =
  'rule' | 'slm_constrained' | 'fallback' | 'forced_ablation' | 'explicit_override';

export interface RetrievalDecisionFeatures {
  has_symbol_or_identifier: boolean;
  has_file_path: boolean;
  has_stack_trace_or_error: boolean;
  is_structural_intent: boolean;
  is_semantic_prose_intent: boolean;
  token_count: number;
  prior_retrieval_failures: number;
  decision_path: RetrievalDecisionPath;
  rule_matched?: string;
}

export interface StrategySelectionDecision {
  strategy: RetrievalStrategy;
  reason: string;
  features: RetrievalDecisionFeatures;
}

export interface AdaptiveRetrievalQuery extends GraphRetrievalQuery {
  strategy?: 'auto' | RetrievalStrategy;
  priorFailures?: number;
}

export interface AdaptiveRetrievalResult extends GraphRetrievalResult {
  strategy: RetrievalStrategy;
  decision: StrategySelectionDecision;
}
