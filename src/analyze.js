/**
 * src/analyze.js — pure analysis over already-fetched items.
 *
 * No I/O, no network, no model calls, no clock. Same input, same output,
 * always. Everything here operates on the normalized item shape produced by
 * the API path (Reddit listing objects, bare or wrapped as { kind, data })
 * and by src/export.js.
 *
 * Unknown is never rendered as zero: a missing score stays null, a comment
 * whose reply count was never fetched reports replies: null.
 */

/**
 * Per-subreddit counts and activity span.
 *
 * @param {object[]} items
 * @returns {{total: number, comments: number, submissions: number,
 *            first: ?number, last: ?number, subreddits: object[]}}
 */
export function footprint(items) {
  const list = normalizeAll(items);
  const bySub = new Map();

  let comments = 0;
  let submissions = 0;
  let first = null;
  let last = null;

  for (const item of list) {
    if (item.type === 'comment') comments += 1;
    else if (item.type === 'submission') submissions += 1;

    const at = item.created_utc;
    if (at !== null) {
      if (first === null || at < first) first = at;
      if (last === null || at > last) last = at;
    }

    const key = item.subreddit ?? '(unknown)';
    let row = bySub.get(key);
    if (!row) {
      row = {
        subreddit: key,
        count: 0,
        comments: 0,
        submissions: 0,
        score: 0,
        scoreKnown: 0,
        first: null,
        last: null,
      };
      bySub.set(key, row);
    }
    row.count += 1;
    if (item.type === 'comment') row.comments += 1;
    else if (item.type === 'submission') row.submissions += 1;
    if (item.score !== null) {
      row.score += item.score;
      row.scoreKnown += 1;
    }
    if (at !== null) {
      if (row.first === null || at < row.first) row.first = at;
      if (row.last === null || at > row.last) row.last = at;
    }
  }

  const subreddits = [...bySub.values()]
    .map((row) => ({
      subreddit: row.subreddit,
      count: row.count,
      comments: row.comments,
      submissions: row.submissions,
      first: row.first,
      last: row.last,
      // null, not 0, when no item in this subreddit carried a score.
      score: row.scoreKnown > 0 ? row.score : null,
      scoredItems: row.scoreKnown,
    }))
    .sort(byCountThenName);

  return { total: list.length, comments, submissions, first, last, subreddits };
}

/**
 * Year x subreddit activity matrix.
 *
 * @param {object[]} items
 * @returns {{years: number[], subreddits: string[],
 *            counts: Object<string, Object<string, number>>,
 *            total: number, undated: number}}
 */
export function participationMap(items) {
  const list = normalizeAll(items);
  const counts = Object.create(null);
  const years = new Set();
  const subs = new Set();
  let undated = 0;
  let total = 0;

  for (const item of list) {
    if (item.created_utc === null) {
      undated += 1;
      continue;
    }
    const year = new Date(item.created_utc * 1000).getUTCFullYear();
    const sub = item.subreddit ?? '(unknown)';
    years.add(year);
    subs.add(sub);
    if (!counts[sub]) counts[sub] = Object.create(null);
    counts[sub][year] = (counts[sub][year] ?? 0) + 1;
    total += 1;
  }

  // Accumulated on null-prototype objects so a subreddit literally named
  // "constructor" or "__proto__" cannot reach Object.prototype; handed back as
  // ordinary objects so callers can spread, serialize and compare them.
  // Object.fromEntries defines own data properties, so a subreddit named
  // "__proto__" stays a key instead of becoming a prototype assignment.
  const plainCounts = Object.fromEntries(
    Object.entries(counts).map(([sub, years]) => [sub, { ...years }])
  );

  return {
    years: [...years].sort((a, b) => a - b),
    subreddits: [...subs].sort(),
    counts: plainCounts,
    total,
    undated,
  };
}

/**
 * Replies against score, per item, in input order.
 *
 * @param {object[]} items
 * @param {?(Object<string, number>|Map<string, number>)} replyCounts
 *   keyed by bare item id. Null (replies were never fetched) or a missing key
 *   yields replies: null — unknown, not zero.
 * @returns {object[]} { id, type, subreddit, created_utc, score, replies, source }
 */
export function repliesVsScore(items, replyCounts) {
  const lookup = toLookup(replyCounts);
  return normalizeAll(items).map((item) => ({
    id: item.id,
    type: item.type,
    subreddit: item.subreddit,
    created_utc: item.created_utc,
    score: item.score,
    replies: lookup === null || item.id === null || !lookup.has(item.id)
      ? null
      : lookup.get(item.id),
    source: item.source,
  }));
}

/* ------------------------------------------------------------------ */

function toLookup(replyCounts) {
  if (replyCounts === null || replyCounts === undefined) return null;
  if (replyCounts instanceof Map) return replyCounts;
  if (typeof replyCounts !== 'object') return null;
  const map = new Map();
  for (const [k, v] of Object.entries(replyCounts)) map.set(bareId(k), v);
  return map;
}

function byCountThenName(a, b) {
  if (b.count !== a.count) return b.count - a.count;
  return a.subreddit < b.subreddit ? -1 : a.subreddit > b.subreddit ? 1 : 0;
}

function normalizeAll(items) {
  return (Array.isArray(items) ? items : []).map(normalizeItem).filter(Boolean);
}

/**
 * Accept a raw listing child ({ kind, data }), a bare listing data object, or
 * an item from src/export.js, and expose the fields analysis needs.
 * (Deliberately duplicated in src/export.js: analyze.js must not import a
 * module that touches the filesystem.)
 */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const item = (typeof raw.kind === 'string' && raw.data && typeof raw.data === 'object')
    ? { kind: raw.kind, ...raw.data }
    : raw;

  const kind = typeof item.kind === 'string' ? item.kind : kindOf(item);
  return {
    id: bareId(item.id ?? item.name),
    kind,
    type: kind === 't1' ? 'comment' : kind === 't3' ? 'submission' : 'unknown',
    subreddit: typeof item.subreddit === 'string' ? item.subreddit : null,
    created_utc: Number.isFinite(Number(item.created_utc)) && item.created_utc !== null
      ? Number(item.created_utc)
      : null,
    score: Number.isFinite(Number(item.score)) && item.score !== null && item.score !== ''
      ? Number(item.score)
      : null,
    source: typeof item.source === 'string' ? item.source : 'api',
  };
}

function kindOf(item) {
  if (typeof item.name === 'string') {
    const m = /^(t\d)_/.exec(item.name);
    if (m) return m[1];
  }
  if (typeof item.body === 'string' || typeof item.link_id === 'string') return 't1';
  if (typeof item.title === 'string') return 't3';
  return 'unknown';
}

function bareId(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const m = /^t\d_(.+)$/.exec(value);
  return m ? m[1] : value;
}
