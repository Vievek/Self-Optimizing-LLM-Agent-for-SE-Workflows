import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  RetrievalSpanAttributesSchema,
  TraceSpanSchema,
  TypedTraceSpanSchema,
} from '@soa/contracts';
import { FixtureSandboxService } from '@soa/sandbox';
import { AgentRunner } from '../../agent/agent-runner.js';
import { ReactAgent } from '../../agent/react/react-agent.js';
import { WorkspaceGraphBuilder } from '../graph/workspace-graph-builder.js';
import { GraphRetriever } from '../graph/graph-retriever.js';
import { JsonVectorIndex } from '../vector/json-vector-index.js';
import { VectorRetriever } from '../vector/vector-retriever.js';
import { RetrievalStrategyPolicy } from './strategy-policy.js';
import { RetrievalAgent } from './retrieval-agent.js';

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

describe('RetrievalStrategyPolicy and RetrievalAgent (O3 / FR08-FR11)', () => {
  let tmpDir: string;
  let graphRetriever: GraphRetriever;
  let vectorRetriever: VectorRetriever;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'retrieval-agent-test-'));
    await fs.promises.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.promises.writeFile(
      path.join(tmpDir, 'src/validator.ts'),
      `/** Validates incoming auth token expiration policy and issuer claims. */\nexport function validateTokenClaims(token: string) { return token.length > 0; }\n`,
      'utf8',
    );
    await fs.promises.writeFile(
      path.join(tmpDir, 'src/handler.ts'),
      `import { validateTokenClaims } from './validator';\nexport function handleLoginRequest(tok: string) {\n  return validateTokenClaims(tok);\n}\n`,
      'utf8',
    );

    const graphBuilder = new WorkspaceGraphBuilder();
    const built = await graphBuilder.buildFromDirectory(tmpDir);
    graphRetriever = built.retriever;

    vectorRetriever = new VectorRetriever(new JsonVectorIndex(), createEmbedder(), {
      config: { top_k: 5, min_score: 0.1 },
    });
    await vectorRetriever.indexWorkspace(tmpDir);
  });

  afterEach(async () => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('selects graph, vector, or hybrid via deterministic query-time rules', async () => {
    let slmCalled = 0;
    const policy = new RetrievalStrategyPolicy({
      slmCaller: async () => {
        slmCalled++;
        return '{"strategy":"vector"}';
      },
    });

    // Structural symbol query -> graph (rule, 0 SLM calls)
    const structural = await policy.selectStrategy('who calls validateTokenClaims');
    expect(structural.strategy).toBe('graph');
    expect(structural.features.decision_path).toBe('rule');
    expect(structural.features.rule_matched).toBe('symbol_structural_intent');

    // Stack trace query -> graph
    const trace = await policy.selectStrategy(
      'Traceback: AssertionError at validateTokenClaims (src/validator.ts:2)',
    );
    expect(trace.strategy).toBe('graph');
    expect(trace.features.has_stack_trace_or_error).toBe(true);

    // Pure prose / documentation query -> vector
    const prose = await policy.selectStrategy('how is token expiration policy documented');
    expect(prose.strategy).toBe('vector');
    expect(prose.features.decision_path).toBe('rule');
    expect(prose.features.rule_matched).toBe('pure_semantic_prose');

    // Prior retrieval failure -> hybrid escalation
    const retry = await policy.selectStrategy({
      query: 'validateTokenClaims',
      priorFailures: 1,
    });
    expect(retry.strategy).toBe('hybrid');
    expect(retry.features.rule_matched).toBe('prior_failure_escalation');

    // Deterministic rules must not incur SLM calls
    expect(slmCalled).toBe(0);
  });

  it('uses constrained SLM tie-breaker on ambiguous queries and falls back cleanly on invalid output', async () => {
    const slmPolicy = new RetrievalStrategyPolicy({
      slmCaller: async () => '{"strategy":"hybrid"}',
    });
    const ambiguous = await slmPolicy.selectStrategy(
      'make sure session state refreshes before checkout completes',
    );
    expect(ambiguous.strategy).toBe('hybrid');
    expect(ambiguous.features.decision_path).toBe('slm_constrained');

    const badSlmPolicy = new RetrievalStrategyPolicy({
      slmCaller: async () => 'not valid json',
    });
    const fallback = await badSlmPolicy.selectStrategy(
      'make sure session state refreshes before checkout completes',
    );
    expect(fallback.strategy).toBe('hybrid');
    expect(fallback.features.decision_path).toBe('fallback');
  });

  it('executes adaptive retrieval, honors ablation mode overrides, and records span attributes', async () => {
    const agent = new RetrievalAgent(graphRetriever, {
      vectorRetriever,
      config: { top_k: 5, min_score: 0.1, hybrid_weight_vector: 0.5 },
    });

    const graphRes = await agent.retrieve('who calls validateTokenClaims');
    expect(graphRes.strategy).toBe('graph');
    expect(graphRes.snippets.some((s) => s.node.name === 'handleLoginRequest')).toBe(true);
    expect(RetrievalSpanAttributesSchema.safeParse(graphRes.spanAttributes).success).toBe(true);

    const vectorRes = await agent.retrieve('where is issuer claims policy documented');
    expect(vectorRes.strategy).toBe('vector');
    expect(vectorRes.snippets.some((s) => s.node.filePath === 'src/validator.ts')).toBe(true);
    expect(RetrievalSpanAttributesSchema.safeParse(vectorRes.spanAttributes).success).toBe(true);

    // Forced ablation mode (O6 baseline comparison)
    const vectorOnlyAgent = new RetrievalAgent(graphRetriever, {
      vectorRetriever,
      mode: 'vector',
      config: { top_k: 5, min_score: 0.1 },
    });
    const forced = await vectorOnlyAgent.retrieve('who calls validateTokenClaims');
    expect(forced.strategy).toBe('vector');
    expect(forced.decision.features.decision_path).toBe('forced_ablation');

    // Graceful degradation when vector embedder fails (NFR08)
    const brokenVec = new VectorRetriever(new JsonVectorIndex(), {
      async embed() {
        throw new Error('offline');
      },
    });
    const resilientAgent = new RetrievalAgent(graphRetriever, {
      vectorRetriever: brokenVec,
      config: { top_k: 5, min_score: 0.1 },
    });
    const degraded = await resilientAgent.retrieve({
      query: 'validateTokenClaims',
      strategy: 'vector',
    });
    expect(degraded.strategy).toBe('graph');
    expect(degraded.spanAttributes.decision_features.fallback_used).toBe(true);
    expect(degraded.snippets[0]?.node.name).toBe('validateTokenClaims');
  });

  it('emits caused_by retrieval spans in ReactAgent and escalates to hybrid after empty retrieval', async () => {
    const sandbox = new FixtureSandboxService();
    const wsId = await sandbox.createWorkspace('adaptive_react_test', 'main');

    try {
      const retrievalAgent = new RetrievalAgent(graphRetriever, {
        vectorRetriever,
        config: { top_k: 5, min_score: 0.1 },
      });

      const reactAgent = new ReactAgent();
      let turn = 0;

      const res = await reactAgent.executeSubtask({
        task: {
          taskId: 'task_react_retrieval',
          repo: 'local/test',
          problemStatement: 'Inspect validateTokenClaims behavior',
        },
        subtask: {
          id: 'step_1_localize',
          stepIndex: 1,
          type: 'localize',
          goal: 'Retrieve context for token validation',
          targetFiles: ['src/validator.ts'],
          estimatedTokens: 600,
          status: 'pending',
          retryCount: 0,
        },
        context: {
          workspaceId: wsId,
          sandbox,
          taskId: 'task_react_retrieval',
          retriever: graphRetriever,
          vectorRetriever,
          retrievalAgent,
        },
        tier: 'slm',
        maxTurns: 5,
        llmCaller: async () => {
          turn++;
          if (turn === 1) {
            return {
              content:
                'Thought: Query symbol first.\nAction: retrieve_context\nAction Input: {"query": "nonExistentSymbol999"}',
              tokensIn: 50,
              tokensOut: 20,
            };
          }
          if (turn === 2) {
            return {
              content:
                'Thought: Retry with target function.\nAction: retrieve_context\nAction Input: {"query": "validateTokenClaims"}',
              tokensIn: 60,
              tokensOut: 20,
            };
          }
          return {
            content: 'Thought: Found target.\nFinal Answer: Located validateTokenClaims.',
            tokensIn: 70,
            tokensOut: 20,
          };
        },
      });

      expect(res.success).toBe(true);
      const retrievalSpans = res.spans.filter((s) => s.name === 'retrieval');
      const toolSpans = res.spans.filter(
        (s) => s.name === 'tool_call' && s.attributes['tool_name'] === 'retrieve_context',
      );

      expect(toolSpans.length).toBe(2);
      expect(retrievalSpans.length).toBe(2);

      for (let i = 0; i < retrievalSpans.length; i++) {
        const span = retrievalSpans[i]!;
        expect(TraceSpanSchema.safeParse(span).success).toBe(true);
        expect(TypedTraceSpanSchema.safeParse(span).success).toBe(true);
        expect(span.links).toEqual([{ span_id: toolSpans[i]!.span_id, rel: 'caused_by' }]);
      }

      // Second retrieval automatically escalated due to prior_failures = 1 from empty first call
      expect(retrievalSpans[1]!.attributes['strategy']).toBe('hybrid');
      const secondFeatures = retrievalSpans[1]!.attributes['decision_features'] as Record<
        string,
        unknown
      >;
      expect(secondFeatures['prior_retrieval_failures']).toBe(1);
      expect(secondFeatures['rule_matched']).toBe('prior_failure_escalation');
    } finally {
      await sandbox.destroy(wsId);
    }
  });

  it('wires RetrievalAgent and honors retrievalStrategyMode ablation in AgentRunner', async () => {
    const sandbox = new FixtureSandboxService();
    const wsId = await sandbox.createWorkspace('adaptive_runner_ablation', 'main');

    try {
      const runner = new AgentRunner();
      const result = await runner.run(
        {
          taskId: 'task_ablation_vector',
          repo: 'local/test',
          problemStatement: 'Fix token policy in src/validator.ts',
        },
        {
          workspaceId: wsId,
          sandbox,
          taskId: 'task_ablation_vector',
          retriever: graphRetriever,
          vectorRetriever,
        },
        {
          retrievalStrategyMode: 'vector',
          llmCaller: async (_p, subtask) => {
            if (subtask.type === 'explore') {
              return [
                {
                  toolName: 'retrieve_context',
                  args: { query: 'validateTokenClaims' },
                },
              ];
            }
            return [{ toolName: 'list_directory', args: { path: '.' } }];
          },
        },
      );

      const retrievalSpans = result.spans.filter((s) => s.name === 'retrieval');
      expect(retrievalSpans.length).toBeGreaterThanOrEqual(1);
      expect(retrievalSpans[0]!.attributes['strategy']).toBe('vector');
      const features = retrievalSpans[0]!.attributes['decision_features'] as Record<
        string,
        unknown
      >;
      expect(features['decision_path']).toBe('forced_ablation');
      expect(TypedTraceSpanSchema.safeParse(retrievalSpans[0]).success).toBe(true);
    } finally {
      await sandbox.destroy(wsId);
    }
  });
});
