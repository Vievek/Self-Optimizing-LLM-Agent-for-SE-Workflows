import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CardWriter } from '@soa/memory-agent';
import { TuiApp } from '../../tui/app.js';
import { stripAnsi } from '../../theme/text.js';
import { MemoryDashboardView } from './memory-view.js';

// Real verification runs in a sandbox; under a full parallel test run it can take a few seconds.
vi.setConfig({ testTimeout: 20_000 });

// The live-editing demo, end to end in the dashboard: temp store, fake runner, offline model.
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-memory-live-demo-'));
const offline: CardWriter['provider'] = {
  chat: async () => {
    throw new Error('offline');
  },
  embed: async () => [],
};
const view = new MemoryDashboardView({
  storeDir,
  runner: 'fake',
  liveModel: { provider: offline, model: 'Qwen/Qwen2.5-Coder-7B-Instruct', label: 'Qwen' },
});
const app = new TuiApp('memory', 'cyber', { animate: false });
app.registerView(view);
app.setSize(160, 50);

const frame = () => stripAnsi(app.renderCurrent());
const settle = () => vi.waitFor(() => expect(app.isBusy()).toBe(false), { timeout: 15_000 });
const goToTab = (tab: number) => {
  while (app.getState().activeTab !== tab) app.handleInput('tab');
};
const playground = path.join(storeDir, 'playground/memtest-live');
const validators = path.join(playground, 'auth/validators.py');

beforeAll(async () => {
  // What opening the dashboard does: seed the empty store, with the live model offline.
  await app.runTask('Loading memory store', () => view.prepare());
});
afterAll(() => {
  view.close();
  fs.rmSync(storeDir, { recursive: true, force: true });
});

describe('live demo in the memory dashboard', () => {
  it('auto-seed falls back to the canned card with the "model offline" toast', () => {
    expect(app.getToast()).toBe('[ ✔ DONE ] model offline · used canned card');
    const out = frame();
    expect(out).toMatch(/written by +canned card \(offline\)/);
    expect(out).toContain('tests: simulated (pytest not installed)');
  });

  it('shows who wrote the card on the memory card', () => {
    goToTab(1);
    expect(frame()).toMatch(/Written by +canned card \(offline\)/);
    app.handleInput({ name: 'down' });
    expect(frame()).toMatch(/Written by +stale-set fixture \(hand-written\)/);
    app.handleInput({ name: 'up' });
  });

  it('Verify at live-playground shows where to edit and reacts to edits', async () => {
    goToTab(2);
    for (let i = 0; i < 5; i++) app.handleInput({ name: 'right' });
    let out = frame();
    expect(out).toContain('live-playground');
    expect(out).toContain('// LIVE PLAYGROUND · EDIT, SAVE, PRESS ↵');
    // Long paths wrap inside the right panel: join that panel's lines back together.
    const rightPanel = out
      .split('\n')
      .map((l) => l.split('│').at(-2)?.trim() ?? '')
      .join('');
    expect(rightPanel).toContain(playground);
    expect(rightPanel).toContain(validators);

    app.handleInput({ name: 'return' });
    await settle();
    expect(frame()).toMatch(/Status +VERIFIED/);

    const src = fs.readFileSync(validators, 'utf8');
    fs.writeFileSync(validators, src.replace("r'^[\\w.@+-]+\\Z'", "r'^[\\w.@+-]+$'"));
    app.handleInput({ name: 'return' });
    await settle();
    out = frame();
    expect(out).toMatch(/Status +STALE/);
    expect(out).toContain('Fix no longer present in auth/validators.py.');
    expect(out).toContain('tests: simulated (pytest not installed)');
    expect(app.getToast()).toMatch(/at live-playground: STALE$/);

    app.handleInput('p');
    await settle();
    expect(app.getToast()).toBe('[ ✔ DONE ] Playground reset from memtest-v1');
    expect(fs.readFileSync(validators, 'utf8')).toContain("r'^[\\w.@+-]+\\Z'");

    app.handleInput({ name: 'return' });
    await settle();
    expect(frame()).toMatch(/Status +VERIFIED/);
  });

  it('shows the reset key in the Verify tab hints', () => {
    goToTab(2);
    expect(frame().split('\n').at(-1)).toContain('reset playground');
  });

  it('fits 80x24 with live-playground selected', () => {
    app.setSize(80, 24);
    const lines = frame().split('\n');
    expect(lines).toHaveLength(24);
    for (const line of lines) expect([...line].length).toBe(80);
    app.setSize(160, 50);
  });
});
