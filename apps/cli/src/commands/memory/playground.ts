import path from 'node:path';
import {
  ensurePlayground,
  LIVE_COMMIT,
  PLAYGROUND_SOURCE,
  resetPlayground,
  VALIDATORS_FILE,
} from '@soa/memory-agent';
import { bold, dim } from './colors.js';
import type { MemoryContext } from './context.js';

/** `soa memory playground [reset]`: where the live playground is, or restore it from memtest-v1. */
export async function playgroundCommand(ctx: MemoryContext, args: string[]): Promise<string> {
  const [action] = args;
  if (action !== undefined && action !== 'reset') {
    return 'Usage: soa memory playground [reset]';
  }
  const dir =
    action === 'reset' ? resetPlayground(ctx.playgroundRoot) : ensurePlayground(ctx.playgroundRoot);
  return [
    bold(action === 'reset' ? `Playground reset from ${PLAYGROUND_SOURCE}` : 'Live playground'),
    `Path:  ${dir}`,
    `Edit:  ${path.join(dir, VALIDATORS_FILE)}`,
    dim(`Verify at commit "${LIVE_COMMIT}" to check these files as they are right now.`),
  ].join('\n');
}
