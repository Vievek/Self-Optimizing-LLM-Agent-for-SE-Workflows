import type { LlmProvider } from '@soa/llm';
import {
  AdaptiveRetrievalQuery,
  RetrievalDecisionFeatures,
  RetrievalMode,
  RetrievalStrategy,
  StrategySelectionDecision,
} from './types.js';

export const STRATEGY_POLICY_SYSTEM_PROMPT = `You are a Retrieval Strategy Classifier for a code search agent.
Select the best retrieval strategy for the query:
- "graph": query asks about code structure, callers, callees, imports, inheritance, stack traces, or concrete symbol definitions.
- "vector": query asks about behavior, documentation, comments, or configuration described in prose without exact symbols.
- "hybrid": query mixes prose behavior with code structure or needs semantic entry-point discovery followed by dependency expansion.

Respond ONLY with JSON: {"strategy":"graph"|"vector"|"hybrid"}`;

export type ConstrainedSlmCaller = (prompt: string, systemPrompt: string) => Promise<string>;

export interface RetrievalStrategyPolicyOptions {
  defaultMode?: RetrievalMode;
  slmProvider?: Pick<LlmProvider, 'chat'>;
  slmModel?: string;
  slmCaller?: ConstrainedSlmCaller;
}

const VALID_STRATEGIES: ReadonlySet<RetrievalStrategy> = new Set(['graph', 'vector', 'hybrid']);

/**
 * Per-sub-query strategy selection policy (FR08-FR11):
 * Applies zero-latency deterministic rules for clear queries and a constrained
 * SLM classification call for ambiguous prose queries.
 */
export class RetrievalStrategyPolicy {
  private readonly defaultMode: RetrievalMode;
  private readonly slmProvider?: Pick<LlmProvider, 'chat'>;
  private readonly slmModel: string;
  private readonly slmCaller?: ConstrainedSlmCaller;

  constructor(options: RetrievalStrategyPolicyOptions = {}) {
    this.defaultMode = options.defaultMode ?? 'adaptive';
    this.slmProvider = options.slmProvider;
    this.slmModel = options.slmModel ?? 'Qwen/Qwen2.5-Coder-7B-Instruct';
    this.slmCaller = options.slmCaller;
  }

  /**
   * Extracts query-time features available prior to executing retrieval.
   */
  extractFeatures(
    queryInput: AdaptiveRetrievalQuery | string,
  ): Omit<RetrievalDecisionFeatures, 'decision_path' | 'rule_matched'> {
    const queryObj: AdaptiveRetrievalQuery =
      typeof queryInput === 'string' ? { query: queryInput } : queryInput;
    const text = queryObj.query.trim();

    const hasExplicitSymbols = Boolean(queryObj.symbols && queryObj.symbols.length > 0);
    const hasCamelCase = /\b[A-Z][a-z]+[A-Z][a-zA-Z0-9]*\b|\b[a-z]+[A-Z][a-zA-Z0-9]*\b/.test(text);
    const hasSnakeCase = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/.test(text);
    const hasBacktickId = /`[a-zA-Z_$][a-zA-Z0-9_$.]*`/.test(text);
    const hasCallSyntax = /\b[a-zA-Z_][a-zA-Z0-9_]*\s*\(/.test(text);
    const hasMemberAccess =
      /\b[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*(?!\b(?:py|ts|tsx|js|jsx|md|json|yaml)\b)/.test(
        text.replace(/\.(?:py|ts|tsx|js|jsx|java|md|json|yaml|yml)\b/gi, ''),
      );

    const hasFilePath =
      Boolean(queryObj.filePath) ||
      /[a-zA-Z0-9_\-./]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|java|md|json|yaml|yml)\b/i.test(text) ||
      /\b[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+/.test(text);

    const hasStackTrace =
      /\b(?:Traceback|AssertionError|TypeError|ValueError|KeyError|SyntaxError|ReferenceError|Exception)\b/i.test(
        text,
      ) ||
      /File\s+"[^"]+",\s+line\s+\d+/i.test(text) ||
      /\bat\s+[a-zA-Z0-9_.<>]+\s*\([^)]+:\d+/.test(text);

    const isStructuralIntent =
      /\b(?:caller|callers|callee|callees|called\s+by|calls|imports|imported|inherits|subclass|extends|implements|references|usages?|definition|defined|signature|who\s+calls)\b/i.test(
        text,
      );

    const isSemanticProseIntent =
      /\b(?:documented|documentation|comments?|docstrings?|explain|purpose|policy|configured|configuration|behavio(?:u)?r|how\s+does|how\s+is|why\s+does|described|readme)\b/i.test(
        text,
      );

    const tokens = text.split(/\s+/).filter(Boolean);

    return {
      has_symbol_or_identifier:
        hasExplicitSymbols ||
        hasCamelCase ||
        hasSnakeCase ||
        hasBacktickId ||
        hasCallSyntax ||
        hasMemberAccess,
      has_file_path: hasFilePath,
      has_stack_trace_or_error: hasStackTrace,
      is_structural_intent: isStructuralIntent,
      is_semantic_prose_intent: isSemanticProseIntent,
      token_count: tokens.length,
      prior_retrieval_failures: queryObj.priorFailures ?? 0,
    };
  }

  /**
   * Selects 'graph', 'vector', or 'hybrid' for the given sub-query.
   */
  async selectStrategy(
    queryInput: AdaptiveRetrievalQuery | string,
    options: { mode?: RetrievalMode; vectorAvailable?: boolean } = {},
  ): Promise<StrategySelectionDecision> {
    const queryObj: AdaptiveRetrievalQuery =
      typeof queryInput === 'string' ? { query: queryInput } : queryInput;
    const baseFeatures = this.extractFeatures(queryObj);
    const mode = options.mode ?? this.defaultMode;
    const vectorAvailable = options.vectorAvailable ?? true;

    // 1. Explicit per-query strategy override
    if (queryObj.strategy && queryObj.strategy !== 'auto') {
      const strategy =
        !vectorAvailable && queryObj.strategy !== 'graph' ? 'graph' : queryObj.strategy;
      return {
        strategy,
        reason: `Explicit strategy "${strategy}" requested on query`,
        features: { ...baseFeatures, decision_path: 'explicit_override' },
      };
    }

    // 2. Ablation mode override (for O6 vector-only / graph-only / hybrid-only baselines)
    if (mode !== 'adaptive') {
      const strategy = !vectorAvailable && mode !== 'graph' ? 'graph' : mode;
      return {
        strategy,
        reason: `Forced ablation mode: ${mode}`,
        features: {
          ...baseFeatures,
          decision_path: 'forced_ablation',
          rule_matched: `ablation_${mode}`,
        },
      };
    }

    // 3. Degrade to AST graph if vector index is unavailable (NFR08)
    if (!vectorAvailable) {
      return {
        strategy: 'graph',
        reason: 'Vector retriever unavailable; falling back to AST graph retrieval',
        features: {
          ...baseFeatures,
          decision_path: 'fallback',
          rule_matched: 'vector_unavailable',
        },
      };
    }

    // 4. Deterministic rule fast-path (FR09)
    if (baseFeatures.prior_retrieval_failures >= 1) {
      return {
        strategy: 'hybrid',
        reason: `Prior retrieval failed (${baseFeatures.prior_retrieval_failures}x); escalating to hybrid`,
        features: {
          ...baseFeatures,
          decision_path: 'rule',
          rule_matched: 'prior_failure_escalation',
        },
      };
    }

    if (baseFeatures.has_stack_trace_or_error) {
      return {
        strategy: 'graph',
        reason: 'Stack trace or error frame detected; using structural AST graph traversal',
        features: {
          ...baseFeatures,
          decision_path: 'rule',
          rule_matched: 'stack_trace_structural',
        },
      };
    }

    if (
      (baseFeatures.has_symbol_or_identifier || baseFeatures.has_file_path) &&
      baseFeatures.is_structural_intent
    ) {
      return {
        strategy: 'graph',
        reason: 'Concrete symbol/path paired with structural relationship query',
        features: {
          ...baseFeatures,
          decision_path: 'rule',
          rule_matched: 'symbol_structural_intent',
        },
      };
    }

    if (
      (baseFeatures.has_symbol_or_identifier || baseFeatures.has_file_path) &&
      baseFeatures.is_semantic_prose_intent
    ) {
      return {
        strategy: 'hybrid',
        reason: 'Query combines concrete symbol/path with behavioral prose',
        features: {
          ...baseFeatures,
          decision_path: 'rule',
          rule_matched: 'symbol_plus_prose',
        },
      };
    }

    if (
      !baseFeatures.has_symbol_or_identifier &&
      !baseFeatures.has_file_path &&
      baseFeatures.is_semantic_prose_intent
    ) {
      return {
        strategy: 'vector',
        reason: 'Pure semantic/documentation prose query without symbol anchors',
        features: {
          ...baseFeatures,
          decision_path: 'rule',
          rule_matched: 'pure_semantic_prose',
        },
      };
    }

    if (baseFeatures.has_symbol_or_identifier && baseFeatures.token_count <= 4) {
      return {
        strategy: 'graph',
        reason: 'Concise symbol lookup; routing directly to AST graph',
        features: {
          ...baseFeatures,
          decision_path: 'rule',
          rule_matched: 'concise_symbol_lookup',
        },
      };
    }

    // 5. Ambiguous query: constrained SLM tie-breaker (FR09)
    const slmChoice = await this.queryConstrainedSlm(queryObj.query);
    if (slmChoice) {
      return {
        strategy: slmChoice,
        reason: `Constrained SLM classifier selected "${slmChoice}" for ambiguous query`,
        features: {
          ...baseFeatures,
          decision_path: 'slm_constrained',
        },
      };
    }

    // 6. Safe deterministic fallback when SLM is absent or unparseable
    return {
      strategy: 'hybrid',
      reason: 'Ambiguous query fallback to hybrid retrieval',
      features: {
        ...baseFeatures,
        decision_path: 'fallback',
        rule_matched: 'ambiguous_default_hybrid',
      },
    };
  }

  private async queryConstrainedSlm(queryText: string): Promise<RetrievalStrategy | null> {
    if (!this.slmCaller && !this.slmProvider) {
      return null;
    }

    try {
      let raw = '';
      if (this.slmCaller) {
        raw = await this.slmCaller(queryText, STRATEGY_POLICY_SYSTEM_PROMPT);
      } else if (this.slmProvider) {
        const resp = await this.slmProvider.chat({
          model: this.slmModel,
          messages: [
            { role: 'system', content: STRATEGY_POLICY_SYSTEM_PROMPT },
            { role: 'user', content: queryText },
          ],
          temperature: 0,
          maxTokens: 60,
        });
        raw = resp.content;
      }
      return this.parseStrategyJson(raw);
    } catch {
      return null;
    }
  }

  private parseStrategyJson(raw: string): RetrievalStrategy | null {
    try {
      const match = raw.match(/\{[\s\S]*?\}/);
      if (!match) return null;
      const parsed = JSON.parse(match[0]) as { strategy?: string };
      if (parsed.strategy && VALID_STRATEGIES.has(parsed.strategy as RetrievalStrategy)) {
        return parsed.strategy as RetrievalStrategy;
      }
    } catch {
      // Ignore parse failures and fall back safely
    }
    return null;
  }
}
