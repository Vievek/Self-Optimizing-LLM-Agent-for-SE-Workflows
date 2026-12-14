import { describe, expect, it } from 'vitest';
import {
  computeTotalScore,
  MemoryScoreSchema,
  type MemoryVerificationStatus,
} from '@soa/contracts';
import { makeNote } from '../test-utils/fixtures.js';
import {
  contentWords,
  contributionFrom,
  correctnessFrom,
  evidenceFrom,
  freshnessFrom,
  NOT_APPLICABLE_CAP,
  relevanceFrom,
  scoreMemory,
} from './scorer.js';

const note = makeNote().note;
const bare = { ...note, files: [], fix_snippet: '', evidence_tests: [] };
const STATUSES: MemoryVerificationStatus[] = [
  'verified',
  'stale',
  'unverifiable',
  'not_applicable',
];

describe('correctnessFrom', () => {
  it.each([
    ['verified', 1],
    ['unverifiable', 0.5],
    ['not_applicable', 0.5],
    ['stale', 0.1],
  ] as const)('%s -> %d', (status, expected) => {
    expect(correctnessFrom(status)).toBe(expected);
  });
});

describe('freshnessFrom', () => {
  it('verified at the current commit is fully fresh, at another commit 0.7', () => {
    expect(freshnessFrom('verified', 'c2', 'c2')).toBe(1);
    expect(freshnessFrom('verified', 'c1', 'c2')).toBe(0.7);
  });

  it('stale is 0 and unverifiable / not_applicable are 0.5, whatever the commits', () => {
    expect(freshnessFrom('stale', 'c2', 'c2')).toBe(0);
    expect(freshnessFrom('stale', 'c1', 'c2')).toBe(0);
    expect(freshnessFrom('unverifiable', 'c1', 'c2')).toBe(0.5);
    expect(freshnessFrom('not_applicable', 'c2', 'c2')).toBe(0.5);
  });
});

describe('evidenceFrom', () => {
  it('is the pass share when tests ran, counting errors as not passed', () => {
    expect(evidenceFrom({ passed: 1, failed: 0, errors: 0 }, note)).toBe(1);
    expect(evidenceFrom({ passed: 0, failed: 1, errors: 0 }, note)).toBe(0);
    expect(evidenceFrom({ passed: 2, failed: 1, errors: 1 }, note)).toBe(0.5);
  });

  it('is 0 when tests were asked for but none ran', () => {
    expect(evidenceFrom({ passed: 0, failed: 0, errors: 0 }, note)).toBe(0);
  });

  it('is 0.3 without evidence tests, or when the tests were not run', () => {
    expect(evidenceFrom(undefined, { ...note, evidence_tests: [] })).toBe(0.3);
    // A test result is ignored when the note lists no tests.
    expect(evidenceFrom({ passed: 3, failed: 0, errors: 0 }, { ...note, evidence_tests: [] })).toBe(
      0.3,
    );
    expect(evidenceFrom(undefined, note)).toBe(0.3);
  });

  it('is 0.2 for a note with nothing in the codebase to check (not_applicable)', () => {
    expect(evidenceFrom(undefined, bare)).toBe(0.2);
  });
});

describe('relevanceFrom', () => {
  it('drops stop words, short words and case', () => {
    expect([...contentWords('The Regex of a $-anchor IS wrong')]).toEqual([
      'regex',
      'anchor',
      'wrong',
    ]);
  });

  it('is the Jaccard similarity of the query and note words', () => {
    const n = { keywords: ['regex', 'validator'], tags: ['auth'], task: 'Fix regex', problem: '' };
    // note words {regex, validator, auth, fix}; query {regex, anchor}: 1 shared of 5.
    expect(relevanceFrom('the regex anchor', n)).toBeCloseTo(1 / 5);
    expect(relevanceFrom('Regex VALIDATOR auth fix', n)).toBe(1);
    expect(relevanceFrom('template rendering', n)).toBe(0);
  });

  it('is 0.5 for an empty query or one made only of stop words', () => {
    expect(relevanceFrom('', note)).toBe(0.5);
    expect(relevanceFrom('   ', note)).toBe(0.5);
    expect(relevanceFrom('the and of', note)).toBe(0.5);
  });

  it('is 0 for a note with no words at all', () => {
    expect(relevanceFrom('regex', { keywords: [], tags: [], task: '', problem: '' })).toBe(0);
  });
});

describe('contributionFrom', () => {
  it('is 0.5 with no history', () => {
    expect(contributionFrom(null)).toBe(0.5);
    expect(contributionFrom(undefined)).toBe(0.5);
    expect(contributionFrom({ helped: 0, blamed: 0 })).toBe(0.5);
  });

  it('is Laplace-smoothed (helped + 1) / (helped + blamed + 2)', () => {
    expect(contributionFrom({ helped: 1, blamed: 0 })).toBeCloseTo(2 / 3);
    expect(contributionFrom({ helped: 0, blamed: 1 })).toBeCloseTo(1 / 3);
    expect(contributionFrom({ helped: 1, blamed: 1 })).toBe(0.5);
    expect(contributionFrom({ helped: 8, blamed: 0 })).toBeCloseTo(0.9);
  });
});

describe('scoreMemory', () => {
  const base = { query: '', note, verifiedAtCommit: 'c1', currentCommit: 'c1' };

  it('combines the five dimensions with computeTotalScore', () => {
    const score = scoreMemory({
      ...base,
      status: 'verified',
      testResult: { passed: 1, failed: 0, errors: 0 },
      stats: { helped: 1, blamed: 0 },
    });
    expect(score).toMatchObject({
      relevance: 0.5,
      correctness: 1,
      evidence: 1,
      freshness: 1,
      task_contribution: 2 / 3,
    });
    const { total, ...dims } = score;
    expect(total).toBeCloseTo(computeTotalScore(dims));
    expect(total).toBeCloseTo(0.125 + 0.3 + 0.15 + 0.15 + 0.1);
  });

  it('scores a stale note low', () => {
    const score = scoreMemory({ ...base, status: 'stale', currentCommit: 'c2' });
    expect(score.correctness).toBe(0.1);
    expect(score.freshness).toBe(0);
    expect(score.total).toBeLessThan(0.35);
  });

  it('caps a not_applicable note at 0.6 however well it matches', () => {
    const perfect = { keywords: ['regex'], tags: [], task: '', problem: '' };
    const score = scoreMemory({
      ...base,
      query: 'regex',
      note: { ...bare, ...perfect },
      status: 'not_applicable',
      stats: { helped: 50, blamed: 0 },
    });
    const { total, ...dims } = score;
    expect(computeTotalScore(dims)).toBeGreaterThan(NOT_APPLICABLE_CAP);
    expect(total).toBe(NOT_APPLICABLE_CAP);
  });

  it('does not raise a not_applicable total that is already under the cap', () => {
    const score = scoreMemory({ ...base, note: bare, status: 'not_applicable' });
    expect(score.total).toBeLessThan(NOT_APPLICABLE_CAP);
  });

  it('always returns a valid MemoryScore in 0..1', () => {
    for (const status of STATUSES) {
      for (const testResult of [undefined, { passed: 0, failed: 0, errors: 0 }]) {
        for (const query of ['', 'regex validator auth']) {
          const score = scoreMemory({ ...base, status, testResult, query });
          expect(MemoryScoreSchema.safeParse(score).success).toBe(true);
        }
      }
    }
    // All dimensions at 1 must not overflow 1 through float rounding.
    const best = scoreMemory({
      ...base,
      query: 'regex validator auth',
      note: { ...note, keywords: ['regex', 'validator', 'auth'], tags: [], task: '', problem: '' },
      status: 'verified',
      testResult: { passed: 1, failed: 0, errors: 0 },
      stats: { helped: 1e9, blamed: 0 },
    });
    expect(best.total).toBeLessThanOrEqual(1);
  });
});
