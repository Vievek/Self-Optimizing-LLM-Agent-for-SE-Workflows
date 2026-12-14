/**
 * Reflection scoring (FR6). Every dimension comes from evidence the agent already has: the
 * verification status, the evidence test counts, the query text and outcome evidence from past
 * runs. Nothing here asks a model. All functions are pure and return values in 0..1.
 */

import {
  computeTotalScore,
  type MemoryNote,
  type MemoryScore,
  type MemoryVerificationStatus,
} from '@soa/contracts';
import { jaccard } from '../notes/linker.js';
import { hasFixSnippet, type EvidenceTestResult } from '../verify/decide-status.js';

/** Used for relevance when there is no query (consolidate, manual verify). */
export const NEUTRAL = 0.5;

/** Evidence score of a note that lists no evidence tests, or whose tests were not run. */
export const NO_TEST_EVIDENCE = 0.3;

/** Evidence score of a note with nothing in the codebase to check. */
export const NOT_APPLICABLE_EVIDENCE = 0.2;

/** Highest total a not_applicable note can reach. */
export const NOT_APPLICABLE_CAP = 0.6;

/** Words that carry no meaning for matching a query to a note. */
export const STOP_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'has',
  'have',
  'how',
  'in',
  'into',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'was',
  'were',
  'what',
  'when',
  'which',
  'why',
  'with',
]);

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

/** How far the verifier's verdict says the note is still right. */
export function correctnessFrom(status: MemoryVerificationStatus): number {
  switch (status) {
    case 'verified':
      return 1;
    case 'stale':
      // Not 0: the note was right once and its problem/cause text may still help.
      return 0.1;
    default:
      // unverifiable / not_applicable: no evidence either way.
      return 0.5;
  }
}

/**
 * How current the verification is. A note verified at the commit being worked on is fully
 * fresh; one verified at another commit has not been re-checked since.
 */
export function freshnessFrom(
  status: MemoryVerificationStatus,
  verifiedAtCommit: string,
  currentCommit: string,
): number {
  switch (status) {
    case 'verified':
      return verifiedAtCommit === currentCommit ? 1 : 0.7;
    case 'stale':
      return 0;
    default:
      return 0.5;
  }
}

/** True when the note has nothing in the codebase to check (decideStatus's not_applicable). */
function nothingToCheck(note: Pick<MemoryNote, 'files' | 'fix_snippet' | 'evidence_tests'>) {
  return note.files.length === 0 && !hasFixSnippet(note) && note.evidence_tests.length === 0;
}

/**
 * Share of the evidence tests that passed when they ran. Without a test run the note has
 * weak evidence (0.3); a note with nothing to check has the weakest (0.2).
 */
export function evidenceFrom(
  testResult: EvidenceTestResult | undefined,
  note: Pick<MemoryNote, 'files' | 'fix_snippet' | 'evidence_tests'>,
): number {
  if (nothingToCheck(note)) return NOT_APPLICABLE_EVIDENCE;
  if (note.evidence_tests.length === 0 || !testResult) return NO_TEST_EVIDENCE;
  const ran = testResult.passed + testResult.failed + testResult.errors;
  // Tests were asked for but none ran (e.g. all deselected): nothing backs the note.
  if (ran === 0) return 0;
  return clamp01(testResult.passed / ran);
}

/** Lowercase words of at least two characters, without stop words. */
export function contentWords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  return new Set(words);
}

/**
 * Jaccard similarity between the query's words and the note's keywords, tags, task and
 * problem words. A query with no content words (empty, or only stop words) gives 0.5.
 */
export function relevanceFrom(
  query: string,
  note: Pick<MemoryNote, 'keywords' | 'tags' | 'task' | 'problem'>,
): number {
  const q = contentWords(query);
  if (q.size === 0) return NEUTRAL;
  const n = contentWords([...note.keywords, ...note.tags, note.task, note.problem].join(' '));
  return clamp01(jaccard(q, n));
}

/** Outcome counts for one memory, from ingested OutcomeEvidence. */
export interface ContributionCounts {
  /** Runs that used the memory and resolved the task. */
  helped: number;
  /** Runs where the memory was implicated in the failure. */
  blamed: number;
}

/**
 * Laplace-smoothed share of runs the memory helped: (helped + 1) / (helped + blamed + 2).
 * No history gives 0.5, and one outcome moves it only part way (1 help -> 0.67).
 */
export function contributionFrom(stats: ContributionCounts | null | undefined): number {
  const helped = Math.max(0, stats?.helped ?? 0);
  const blamed = Math.max(0, stats?.blamed ?? 0);
  return clamp01((helped + 1) / (helped + blamed + 2));
}

export interface ScoreInputs {
  /** Text of the task being retrieved for; '' when there is none. */
  query: string;
  note: MemoryNote;
  status: MemoryVerificationStatus;
  /** Last commit the note was verified at (after this check). */
  verifiedAtCommit: string;
  /** Commit the check was made at. */
  currentCommit: string;
  /** Evidence test counts, when the tests ran in this check. */
  testResult?: EvidenceTestResult;
  stats?: ContributionCounts | null;
}

/** Scores a note on all five dimensions and combines them with SCORE_WEIGHTS. */
export function scoreMemory(inputs: ScoreInputs): MemoryScore {
  const dims = {
    relevance: relevanceFrom(inputs.query, inputs.note),
    correctness: correctnessFrom(inputs.status),
    evidence: evidenceFrom(inputs.testResult, inputs.note),
    freshness: freshnessFrom(inputs.status, inputs.verifiedAtCommit, inputs.currentCommit),
    task_contribution: contributionFrom(inputs.stats),
  };
  let total = clamp01(computeTotalScore(dims));
  if (inputs.status === 'not_applicable') {
    // A not_applicable note has nothing in the code to check, so its correctness can never be
    // confirmed. Cap it (as in the design report) so a lucky query match plus a good outcome
    // history cannot rank it above notes the verifier has actually confirmed.
    total = Math.min(total, NOT_APPLICABLE_CAP);
  }
  return { ...dims, total };
}
