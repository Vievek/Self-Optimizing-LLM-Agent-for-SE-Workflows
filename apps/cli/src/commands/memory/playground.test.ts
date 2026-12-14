import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CardWriter } from '@soa/memory-agent';
import { runMemoryCommand } from './index.js';
import { stripAnsi } from './colors.js';

// Temp store, fake runner, and a "live model" that always throws: no network, python or token.
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-memory-playground-test-'));
const offline: CardWriter['provider'] = {
  chat: async () => {
    throw new Error('network is off in tests');
  },
  embed: async () => [],
};
const run = async (...args: string[]) =>
  stripAnsi(
    await runMemoryCommand(args, {
      storeDir,
      runner: 'fake',
      liveModel: { provider: offline, model: 'Qwen/Qwen2.5-Coder-7B-Instruct', label: 'Qwen' },
    }),
  );

const playground = path.join(storeDir, 'playground/memtest-live');
const validators = path.join(playground, 'auth/validators.py');
const testFile = path.join(playground, 'tests/test_validators.py');

let seedOut: string;
let usernameId: string;

beforeAll(async () => {
  seedOut = await run('seed');
  usernameId = fs
    .readdirSync(path.join(storeDir, 'memory/notes'))
    .map((f) => f.replace(/\.json$/, ''))
    .sort()[0]!;
});
afterAll(() => fs.rmSync(storeDir, { recursive: true, force: true }));

describe('seed with the live model offline', () => {
  it('falls back to the canned card and says so', () => {
    expect(seedOut).toContain('written by canned card (offline)');
    expect(seedOut).toContain('model offline · used canned card (network is off in tests)');
    expect(seedOut).toContain('Seeded 6 memories');
  });

  it('records who wrote each card', () => {
    const writtenBy = JSON.parse(
      fs.readFileSync(path.join(storeDir, 'memory/written-by.json'), 'utf8'),
    ) as Record<string, string>;
    expect(writtenBy[usernameId]).toBe('canned card (offline)');
    expect(Object.values(writtenBy)).toContain('stale-set fixture (hand-written)');
  });
});

describe('soa memory playground', () => {
  it('prints the playground path and creates it from memtest-v1', async () => {
    const out = await run('playground');
    expect(out).toContain(`Path:  ${playground}`);
    expect(out).toContain(`Edit:  ${validators}`);
    expect(fs.existsSync(validators)).toBe(true);
    expect(await run('playground', 'wat')).toBe('Usage: soa memory playground [reset]');
  });

  it('verify at live-playground follows edits to the files, and reset restores it', async () => {
    let out = await run('verify', usernameId, 'live-playground');
    expect(out).toContain('Status:   VERIFIED');
    expect(out).toContain('tests: simulated (pytest not installed)');

    // Break the fix: the stored memory is now stale.
    const src = fs.readFileSync(validators, 'utf8');
    fs.writeFileSync(validators, src.replace("r'^[\\w.@+-]+\\Z'", "r'^[\\w.@+-]+$'"));
    out = await run('verify', usernameId, 'live-playground');
    expect(out).toContain('Status:   STALE');
    expect(out).toContain('Details:  Fix no longer present in auth/validators.py.');

    out = await run('playground', 'reset');
    expect(out).toContain('Playground reset from memtest-v1');
    expect(out).toContain(`Path:  ${playground}`);
    expect(await run('verify', usernameId, 'live-playground')).toContain('Status:   VERIFIED');
  });

  it('a failing evidence test (# simulated-failure) makes it stale with the fake runner', async () => {
    const src = fs.readFileSync(testFile, 'utf8');
    fs.writeFileSync(
      testFile,
      src.replace(
        'def test_rejects_trailing_newline():',
        'def test_rejects_trailing_newline():\n    # simulated-failure',
      ),
    );
    const out = await run('verify', usernameId, 'live-playground');
    expect(out).toContain('✔ Fix line found');
    expect(out).toContain('✖ 0/1 evidence tests pass');
    expect(out).toContain('Status:   STALE');
    await run('playground', 'reset');
  });
});
