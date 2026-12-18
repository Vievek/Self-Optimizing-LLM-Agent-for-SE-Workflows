import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CodeVerifier,
  FIXTURE_REPOS,
  isPytestAvailable,
  LIVE_COMMIT,
  makeFixtureSandbox,
  PLAYGROUND_REPO,
  MemoryAgent,
  NoteRepository,
  type CardWriter,
  type FixtureSandbox,
  type MemoryAgentOptions,
} from '@soa/memory-agent';
import { MockLlmProvider } from '@soa/mocks';
import { FileStore } from '@soa/store';
import { dim } from './colors.js';

/** Repo root, from src/commands/memory or dist/commands/memory. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
export const DEFAULT_STORE_DIR = path.join(REPO_ROOT, 'store');

/** Model name passed to the agent; the CLI only ever uses MockLlmProvider, so no network. */
const CLI_MODEL = 'mock-model';

export type RunnerChoice = 'auto' | 'pytest' | 'fake';

export interface MemoryCommandOptions {
  /** Store root (default: the repo's store/ folder). */
  storeDir?: string;
  /** auto = real pytest if `python3 -m pytest --version` works, else the fake runner. */
  runner?: RunnerChoice;
  /** Live model for note construction; null turns it off. Default: from HF_TOKEN + SOA_LIVE_LLM=1. */
  liveModel?: LiveModel | null;
  /** Timeout for the live model, in ms (default 20 s). */
  liveModelTimeoutMs?: number;
}

/** A real model the seed may use to write the scenario's memory card. */
export type LiveModel = CardWriter;

let pytestAvailable: boolean | undefined;
/** isPytestAvailable(), asked once per process. */
export function pytestWorks(): boolean {
  pytestAvailable ??= isPytestAvailable();
  return pytestAvailable;
}

/** "tests: real pytest" or "tests: simulated (pytest not installed)". */
export function testsLabel(runner: 'pytest' | 'fake'): string {
  return runner === 'pytest' ? 'tests: real pytest' : 'tests: simulated (pytest not installed)';
}

/** Shared state for one `soa memory` invocation. Call close() when done. */
export class MemoryContext {
  readonly storeDir: string;
  readonly store: FileStore;
  readonly repository: NoteRepository;
  readonly options: MemoryCommandOptions;
  private readonly runnerChoice: RunnerChoice;
  private fixture?: FixtureSandbox;
  private usedPytest = false;

  constructor(options: MemoryCommandOptions = {}) {
    this.options = options;
    this.storeDir = path.resolve(options.storeDir ?? DEFAULT_STORE_DIR);
    this.store = new FileStore(this.storeDir);
    this.repository = new NoteRepository(this.store);
    this.runnerChoice = options.runner ?? 'auto';
  }

  /** store/playground: holds the editable memtest-live copy. */
  get playgroundRoot(): string {
    return path.join(this.storeDir, 'playground');
  }

  /** The folder to edit during a live demo (store/playground/memtest-live). */
  get playgroundDir(): string {
    return path.join(this.playgroundRoot, PLAYGROUND_REPO);
  }

  /**
   * A verifier over the fixture repos, plus the live playground for commit "live-playground".
   * The sandboxes (and the playground, if missing) are created on first use.
   */
  verifier(): CodeVerifier {
    if (!this.fixture) {
      this.usedPytest =
        this.runnerChoice === 'pytest' || (this.runnerChoice === 'auto' && pytestWorks());
      const workDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'soa-memory-cli-'));
      this.fixture = makeFixtureSandbox({
        fakeTests: !this.usedPytest,
        workDirRoot,
        playgroundRoot: this.playgroundRoot,
      });
    }
    const live = this.fixture.liveSandbox;
    return new CodeVerifier({
      sandbox: this.fixture.sandbox,
      ...(live
        ? { commitSandboxes: { [LIVE_COMMIT]: { sandbox: live, workspaceKey: PLAYGROUND_REPO } } }
        : {}),
    });
  }

  agent(llm: MemoryAgentOptions['llm'] = new MockLlmProvider()): MemoryAgent {
    return new MemoryAgent({ store: this.store, llm, model: CLI_MODEL, verifier: this.verifier() });
  }

  /** An agent without a code verifier, for re-scoring only: no sandbox is created. */
  scoringAgent(): MemoryAgent {
    return new MemoryAgent({ store: this.store, llm: new MockLlmProvider(), model: CLI_MODEL });
  }

  /** Which test runner the verifier uses; undefined until verifier() is first called. */
  testRunner(): 'pytest' | 'fake' | undefined {
    if (!this.fixture) return undefined;
    return this.usedPytest ? 'pytest' : 'fake';
  }

  /** The runner verifier() uses, or will use, without creating any sandbox. */
  expectedTestRunner(): 'pytest' | 'fake' {
    const used = this.testRunner();
    if (used) return used;
    if (this.runnerChoice === 'pytest') return 'pytest';
    return this.runnerChoice === 'auto' && pytestWorks() ? 'pytest' : 'fake';
  }

  /** One dim line naming the test runner. Call after verifier(). */
  runnerLine(): string {
    return dim(testsLabel(this.usedPytest ? 'pytest' : 'fake'));
  }

  close(): void {
    this.fixture?.cleanup();
  }
}

/** Fixture commits the verifier can check out (memtest-v1 … v5), then "live-playground". */
export function knownCommits(): string[] {
  const fixtures = fs
    .readdirSync(FIXTURE_REPOS, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  return [...fixtures, LIVE_COMMIT];
}
