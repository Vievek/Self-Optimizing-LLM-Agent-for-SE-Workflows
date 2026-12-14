import type { ConsolidatedTaskSummary } from '@soa/contracts';
import { ProviderRegistry, type LlmProvider } from '@soa/llm';
import { buildNote, type BuildNoteResult } from './note-builder.js';

/** A model that can write a memory card. */
export interface CardWriter {
  provider: LlmProvider;
  model: string;
  /** Short name for the TUI, e.g. "Qwen2.5-Coder-7B". */
  label: string;
}

export const LIVE_MODEL_TIMEOUT_MS = 20_000;

/** "Qwen/Qwen2.5-Coder-7B-Instruct" -> "Qwen2.5-Coder-7B". */
export function shortModelName(model: string): string {
  return model.replace(/^.*\//, '').replace(/-Instruct$/i, '');
}

/** True when HF_TOKEN is set and SOA_LIVE_LLM=1. */
export function liveModelRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env['HF_TOKEN']) && env['SOA_LIVE_LLM'] === '1';
}

/**
 * The real small model (models.yaml "small") through the llm registry, or null when the live
 * model is not requested. Never throws: a broken config also gives null.
 */
export function liveModelFromEnv(env: NodeJS.ProcessEnv = process.env): CardWriter | null {
  if (!liveModelRequested(env)) return null;
  try {
    const registry = new ProviderRegistry();
    const model = registry.getConfig().small.model;
    return { provider: registry.getProvider('small'), model, label: shortModelName(model) };
  } catch {
    return null;
  }
}

export interface CardResult extends BuildNoteResult {
  /** "Qwen2.5-Coder-7B (live)" or the fallback's label. */
  writtenBy: string;
  live: boolean;
  /** Why the live model was not used, when it was asked for. */
  offlineReason?: string;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`model timed out after ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Writes the card with the live model when one is given, within `timeoutMs`. Any error, timeout
 * or reply that is not a valid card falls back to `fallback`. Never throws because of the live model.
 */
export async function buildNoteLiveOrFallback(
  summary: ConsolidatedTaskSummary,
  live: CardWriter | null,
  fallback: CardWriter,
  timeoutMs = LIVE_MODEL_TIMEOUT_MS,
): Promise<CardResult> {
  let offlineReason: string | undefined;
  if (live) {
    try {
      const built = await withTimeout(buildNote(summary, live.provider, live.model), timeoutMs);
      if (!built.usedFallback) return { ...built, writtenBy: `${live.label} (live)`, live: true };
      offlineReason = 'model reply was not a valid card';
    } catch (err) {
      offlineReason = err instanceof Error ? err.message : String(err);
    }
  }
  const built = await buildNote(summary, fallback.provider, fallback.model);
  return {
    ...built,
    writtenBy: fallback.label,
    live: false,
    ...(offlineReason !== undefined ? { offlineReason } : {}),
  };
}
