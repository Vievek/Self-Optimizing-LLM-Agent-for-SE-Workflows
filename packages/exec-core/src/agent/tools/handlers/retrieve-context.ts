import crypto from 'node:crypto';
import { RetrievalSpanAttributesSchema, SCHEMA_VERSION, TraceSpanSchema } from '@soa/contracts';
import { ToolHandler, ToolContext, ToolResult, TraceSpan } from '../../types.js';
import { FunctionNode, ClassNode } from '../../../retrieval/graph/types.js';
import { RetrievalStrategy } from '../../../retrieval/adaptive/types.js';

const VALID_STRATEGIES = new Set(['auto', 'graph', 'vector', 'hybrid']);

/**
 * Builds a schema-valid 'retrieval' TraceSpan linked via caused_by to the retrieve_context tool span
 * whenever retrieval spanAttributes are present on ToolResult.data.
 */
export function buildRetrievalSpanFromToolResult(
  resultData: unknown,
  opts: {
    traceId: string;
    parentSpanId: string | null;
    toolSpanId: string;
    startTs: string;
    endTs: string;
    status: 'ok' | 'error';
  },
): TraceSpan | null {
  if (!resultData || typeof resultData !== 'object' || !('spanAttributes' in resultData)) {
    return null;
  }

  const parsedAttrs = RetrievalSpanAttributesSchema.safeParse(
    (resultData as { spanAttributes: unknown }).spanAttributes,
  );
  if (!parsedAttrs.success) {
    return null;
  }

  return TraceSpanSchema.parse({
    schema_version: SCHEMA_VERSION,
    span_id: crypto.randomBytes(8).toString('hex'),
    trace_id: opts.traceId,
    parent_span_id: opts.parentSpanId,
    name: 'retrieval',
    start_ts: opts.startTs,
    end_ts: opts.endTs,
    status: opts.status,
    attributes: parsedAttrs.data,
    links: [{ span_id: opts.toolSpanId, rel: 'caused_by' }],
  });
}

export class RetrieveContextHandler implements ToolHandler {
  readonly name = 'retrieve_context';
  readonly description = 'Retrieve AST code graph symbols, relationships, definitions, and callers';

  async execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const hops =
      typeof args.hops === 'number' && args.hops > 0 ? Math.min(Math.floor(args.hops), 3) : 2;
    const limit =
      typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 50) : 25;
    const rawStrategy = typeof args.strategy === 'string' ? args.strategy.trim().toLowerCase() : '';
    const strategy = VALID_STRATEGIES.has(rawStrategy)
      ? (rawStrategy as 'auto' | RetrievalStrategy)
      : undefined;
    const priorFailures =
      typeof args.prior_failures === 'number' && args.prior_failures > 0
        ? Math.floor(args.prior_failures)
        : 0;

    if (!query) {
      return {
        status: 'error',
        output: '',
        error: 'Missing required argument "query"',
        latencyMs: 0,
      };
    }

    try {
      if (!context.retrievalAgent && !context.retriever) {
        return {
          status: 'ok',
          output: `AST Code Graph Retriever is not attached to current context. Use "grep_search" to find occurrences of "${query}".`,
          error: null,
          latencyMs: 0,
          data: { attached: false },
        };
      }

      const retrieval = context.retrievalAgent
        ? await context.retrievalAgent.retrieve({
            query,
            maxDepth: hops,
            maxResults: limit,
            strategy,
            priorFailures,
          })
        : context.retriever!.retrieve({
            query,
            maxDepth: hops,
            maxResults: limit,
          });

      const header =
        'strategy' in retrieval
          ? `Adaptive Retrieval for "${query}" [strategy: ${retrieval.strategy}, depth: ${retrieval.depth}]:`
          : `AST Graph Retrieval for "${query}" (depth: ${retrieval.depth}):`;

      const lines: string[] = [header, `Matched Nodes: ${retrieval.snippets.length}`];

      for (const snippet of retrieval.snippets) {
        const node = snippet.node;
        let sig = '';
        if (node.kind === 'function') {
          const fn = node as FunctionNode;
          const paramStr = fn.params && fn.params.length > 0 ? fn.params.join(', ') : '';
          sig = `(${paramStr})`;
        } else if (node.kind === 'class') {
          const cls = node as ClassNode;
          if (cls.baseClasses && cls.baseClasses.length > 0) {
            sig = ` extends ${cls.baseClasses.join(', ')}`;
          }
        }

        lines.push(
          `- [${node.kind.toUpperCase()}] ${node.name}${sig} (${node.filePath}:${node.startLine}-${node.endLine}) [score: ${snippet.relevanceScore.toFixed(2)}]`,
        );
        if (node.docstring) {
          lines.push(`    Doc: ${node.docstring}`);
        }
        if (node.kind === 'function') {
          const fn = node as FunctionNode;
          if (fn.calls && fn.calls.length > 0) {
            const filteredCalls = fn.calls.filter(
              (c) => !['req', 'res', 'next', 'then', 'catch'].includes(c),
            );
            if (filteredCalls.length > 0) {
              lines.push(`    Calls: ${filteredCalls.slice(0, 6).join(', ')}`);
            }
          }
        }
        if (snippet.path.length > 1) {
          lines.push(`    Traversal: ${snippet.path.join(' -> ')}`);
        }
      }

      return {
        status: 'ok',
        output: lines.join('\n'),
        error: null,
        latencyMs: 0,
        data: retrieval,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: 'error',
        output: '',
        error: `Retrieval failed for "${query}": ${message}`,
        latencyMs: 0,
      };
    }
  }
}
