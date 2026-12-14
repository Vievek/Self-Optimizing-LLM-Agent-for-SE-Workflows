import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { MemoryNote } from '@soa/contracts';
import { CodeVerifier } from '../verify/verifier.js';
import {
  ensurePlayground,
  EVIDENCE_TEST,
  FIXED_REGEX_LINE,
  LIVE_COMMIT,
  makeFixtureSandbox,
  PLAYGROUND_REPO,
  playgroundDir,
  resetPlayground,
  SIMULATED_FAILURE,
  VALIDATORS_FILE,
} from './fixture-sandbox.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-playground-test-'));
const fixture = makeFixtureSandbox({ fakeTests: true, playgroundRoot: root });
afterAll(() => {
  fixture.cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});

const verifier = new CodeVerifier({
  sandbox: fixture.sandbox,
  commitSandboxes: {
    [LIVE_COMMIT]: { sandbox: fixture.liveSandbox!, workspaceKey: PLAYGROUND_REPO },
  },
});

const note: MemoryNote = {
  task: 'Reject usernames with a trailing newline',
  problem: "UsernameValidator accepted 'alice\\n'",
  cause: 'The regex ended with $',
  files: [VALIDATORS_FILE],
  fix: 'Anchor the regex with \\Z',
  fix_snippet: FIXED_REGEX_LINE,
  evidence: 'The regression test passes',
  evidence_tests: [EVIDENCE_TEST],
  keywords: ['username', 'regex'],
  tags: ['auth'],
};

const validators = () => path.join(playgroundDir(root), VALIDATORS_FILE);
const verify = (commit = LIVE_COMMIT) => verifier.verify(note, 'memtest/auth', commit);

describe('live playground', () => {
  it('is created from memtest-v1 and keeps edits until reset', () => {
    expect(fs.readFileSync(validators(), 'utf8')).toContain("r'^[\\w.@+-]+\\Z'");
    fs.appendFileSync(validators(), '\n# edited\n');
    ensurePlayground(root);
    expect(fs.readFileSync(validators(), 'utf8')).toContain('# edited');
    resetPlayground(root);
    expect(fs.readFileSync(validators(), 'utf8')).not.toContain('# edited');
  });

  it('verifies against the current files on every check', async () => {
    expect((await verify()).status).toBe('verified');

    const src = fs.readFileSync(validators(), 'utf8');
    fs.writeFileSync(validators(), src.replace("r'^[\\w.@+-]+\\Z'", "r'^[\\w.@+-]+$'"));
    const stale = await verify();
    expect(stale.status).toBe('stale');
    expect(stale.details).toContain('Fix no longer present');

    resetPlayground(root);
    expect((await verify()).status).toBe('verified');
  });

  it('leaves the fixture commits alone', async () => {
    fs.writeFileSync(validators(), 'gone\n');
    expect((await verify('memtest-v1')).status).toBe('verified');
    resetPlayground(root);
  });

  it(`is stale when the evidence test fails ("${SIMULATED_FAILURE}", fake runner)`, async () => {
    const testFile = path.join(playgroundDir(root), 'tests/test_validators.py');
    const src = fs.readFileSync(testFile, 'utf8');
    fs.writeFileSync(
      testFile,
      src.replace(
        'def test_rejects_trailing_newline():',
        `def test_rejects_trailing_newline():\n    ${SIMULATED_FAILURE}`,
      ),
    );
    const out = await verify();
    expect(out.status).toBe('stale');
    expect(out.testResult).toMatchObject({ passed: 0, failed: 1 });
    resetPlayground(root);
  });
});
