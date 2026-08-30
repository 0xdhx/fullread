import test from 'node:test';
import assert from 'node:assert/strict';

import { footprint, participationMap, repliesVsScore } from '../src/analyze.js';

const T2018 = Date.UTC(2018, 0, 1) / 1000;
const T2019 = Date.UTC(2019, 0, 1) / 1000;
const T2020 = Date.UTC(2020, 0, 1) / 1000;
const T2021 = Date.UTC(2021, 0, 1) / 1000;

/** Mixed on purpose: bare API objects, wrapped listing children, export items. */
function corpus() {
  return [
    { kind: 't1', id: 'c1', name: 't1_c1', subreddit: 'testsubalpha', created_utc: T2019, score: 3, body: 'x' },
    { kind: 't1', id: 'c2', name: 't1_c2', subreddit: 'testsubalpha', created_utc: T2020, score: 5, body: 'x' },
    { kind: 't3', id: 'p1', name: 't3_p1', subreddit: 'testsubbeta', created_utc: T2021, score: 10, title: 'x' },
    { kind: 't1', data: { id: 'c3', name: 't1_c3', subreddit: 'testsubbeta', created_utc: T2020, body: 'x' } },
    { kind: 't3', id: 'p2', name: 't3_p2', subreddit: 'testsubalpha', created_utc: T2018, score: null, title: 'x', source: 'export' },
  ];
}

test('footprint counts per subreddit with a first/last activity span', () => {
  const result = footprint(corpus());

  assert.equal(result.total, 5);
  assert.equal(result.comments, 3);
  assert.equal(result.submissions, 2);
  assert.equal(result.first, T2018);
  assert.equal(result.last, T2021);

  assert.deepEqual(result.subreddits, [
    {
      subreddit: 'testsubalpha',
      count: 3, comments: 2, submissions: 1,
      first: T2018, last: T2020,
      score: 8, scoredItems: 2,        // p2 has no score and is not counted as 0
    },
    {
      subreddit: 'testsubbeta',
      count: 2, comments: 1, submissions: 1,
      first: T2020, last: T2021,
      score: 10, scoredItems: 1,
    },
  ]);
});

test('footprint reports an unknown score as null, never as zero', () => {
  const result = footprint([
    { kind: 't1', id: 'c9', subreddit: 'testsubgamma', created_utc: T2019, score: null, source: 'export' },
  ]);
  assert.equal(result.subreddits[0].score, null);
  assert.equal(result.subreddits[0].scoredItems, 0);
});

test('footprint on an empty or malformed input is empty, not an error', () => {
  for (const input of [[], null, undefined, [null, 7, 'nope']]) {
    const result = footprint(input);
    assert.deepEqual(result.subreddits, []);
    assert.equal(result.first, null);
    assert.equal(result.last, null);
  }
});

test('participationMap builds a year x subreddit matrix', () => {
  const result = participationMap(corpus());

  assert.deepEqual(result.years, [2018, 2019, 2020, 2021]);
  assert.deepEqual(result.subreddits, ['testsubalpha', 'testsubbeta']);
  assert.deepEqual(result.counts, {
    testsubalpha: { 2018: 1, 2019: 1, 2020: 1 },
    testsubbeta: { 2020: 1, 2021: 1 },
  });
  assert.equal(result.total, 5);
  assert.equal(result.undated, 0);
});

test('participationMap segregates undated items instead of guessing a year', () => {
  const result = participationMap([
    ...corpus(),
    { kind: 't1', id: 'c8', subreddit: 'testsubalpha', body: 'x' },
  ]);

  assert.equal(result.undated, 1);
  assert.equal(result.total, 5, 'an undated item is not placed in any year');
  assert.deepEqual(result.years, [2018, 2019, 2020, 2021]);
});

test('participationMap uses UTC year boundaries', () => {
  const newYearUtc = Date.UTC(2021, 0, 1, 0, 0, 0) / 1000;
  const result = participationMap([
    { kind: 't1', id: 'a', subreddit: 's', created_utc: newYearUtc - 1 },
    { kind: 't1', id: 'b', subreddit: 's', created_utc: newYearUtc },
  ]);
  assert.deepEqual(result.years, [2020, 2021]);
  assert.deepEqual(result.counts, { s: { 2020: 1, 2021: 1 } });
});

test('repliesVsScore pairs each item with its reply count, in input order', () => {
  const result = repliesVsScore(corpus(), { c1: 2, c2: 0 });

  assert.deepEqual(result.map((r) => r.id), ['c1', 'c2', 'p1', 'c3', 'p2']);
  assert.deepEqual(
    result.map((r) => [r.id, r.score, r.replies]),
    [
      ['c1', 3, 2],
      ['c2', 5, 0],      // fetched, genuinely childless
      ['p1', 10, null],  // not in the map: unknown
      ['c3', null, null],
      ['p2', null, null],
    ]
  );
  assert.equal(result[4].source, 'export');
  assert.equal(result[0].source, 'api');
});

test('repliesVsScore reports unknown replies as null when none were fetched', () => {
  for (const counts of [null, undefined]) {
    const result = repliesVsScore(corpus(), counts);
    assert.ok(result.every((r) => r.replies === null));
  }
});

test('repliesVsScore accepts a Map and fullname-prefixed keys', () => {
  const fromMap = repliesVsScore(corpus(), new Map([['c1', 4]]));
  assert.equal(fromMap[0].replies, 4);

  const fromPrefixed = repliesVsScore(corpus(), { t1_c1: 4 });
  assert.equal(fromPrefixed[0].replies, 4);
});

test('the analysis functions are pure: no mutation, stable output', () => {
  const input = corpus();
  const snapshot = JSON.stringify(input);

  const first = { f: footprint(input), p: participationMap(input), r: repliesVsScore(input, { c1: 1 }) };
  const second = { f: footprint(input), p: participationMap(input), r: repliesVsScore(input, { c1: 1 }) };

  assert.equal(JSON.stringify(input), snapshot, 'input must not be mutated');
  assert.deepEqual(first, second);
});

test('a subreddit named "__proto__" or "constructor" cannot pollute the matrix', () => {
  const items = [
    { kind: 't1', id: 'a', subreddit: '__proto__', created_utc: T2020 },
    { kind: 't1', id: 'b', subreddit: 'constructor', created_utc: T2020 },
    { kind: 't1', id: 'c', subreddit: 'constructor', created_utc: T2021 },
  ];

  const result = participationMap(items);

  assert.deepEqual(result.subreddits, ['__proto__', 'constructor']);
  assert.equal(Object.getOwnPropertyDescriptor(result.counts, '__proto__').value['2020'], 1);
  assert.deepEqual(result.counts.constructor, { 2020: 1, 2021: 1 });
  assert.equal(Object.getPrototypeOf(result.counts), Object.prototype);
  assert.equal({}.polluted, undefined);

  const fp = footprint(items);
  assert.deepEqual(fp.subreddits.map((s) => s.subreddit), ['constructor', '__proto__']);
});
