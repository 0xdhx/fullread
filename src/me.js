/**
 * src/me.js — audit of the authenticated account.
 *
 * THE ACCOUNT COMES FROM THE TOKEN.
 *
 * `auditAccount` resolves the username from GET /api/v1/me and from nowhere
 * else. It takes no username parameter; passing one is a TypeError, not a
 * silently-ignored option. Every /user/<u>/… path in this file is built from
 * the string returned by /api/v1/me, so there is no code path here that can
 * read another account's history.
 */

/** Usernames Reddit can actually issue. Also a path-injection guard. */
const USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Option names that would imply "audit somebody else". Presence of any of
 * these — even set to undefined — is a hard error rather than a no-op, so a
 * caller that thinks it is targeting another account finds out immediately.
 */
const FORBIDDEN_OPTIONS = [
  'username', 'user', 'name', 'account', 'u', 'who', 'target',
  'forUser', 'for_user', 'as', 'asUser', 'redditor',
];

/**
 * Audit the authenticated account's own history.
 *
 * @param {object} options
 * @param {{request: Function}} options.http     injected HTTP seam
 * @param {boolean} [options.withReplies=false]  opt-in, costly: one request per
 *                                               unique parent thread
 * @param {?Function} [options.onCost=null]      called with the estimated
 *                                               request count BEFORE any reply
 *                                               work; returning false aborts
 *                                               that work (the audit itself
 *                                               still succeeds)
 * @param {number} [options.cap=1000]            Reddit's listing horizon
 * @param {?object} [options.deps]               { paginateListing, reconcile };
 *                                               defaults to ./paginate.js
 * @param {?Function} [options.fetchThread]      test seam for thread reads
 * @returns {Promise<{username: string, comments: object[], submissions: object[],
 *                    completeness: object, replyCounts: ?object}>}
 */
export async function auditAccount(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('auditAccount requires an options object');
  }
  for (const key of FORBIDDEN_OPTIONS) {
    if (key in options) {
      throw new TypeError(
        `auditAccount takes no "${key}" option: the account is resolved from ` +
        'the token via GET /api/v1/me. fullread never reads another account.'
      );
    }
  }

  const {
    http,
    withReplies = false,
    onCost = null,
    cap = 1000,
    deps = null,
    fetchThread = null,
  } = options;

  if (!http || typeof http.request !== 'function') {
    throw new TypeError('auditAccount requires an http object with .request()');
  }
  if (onCost !== null && typeof onCost !== 'function') {
    throw new TypeError('onCost must be a function or null');
  }

  const { paginateListing, reconcile } = deps ?? (await import('./paginate.js'));
  if (typeof paginateListing !== 'function' || typeof reconcile !== 'function') {
    throw new TypeError('paginate.js must provide paginateListing() and reconcile()');
  }

  // 1. The one and only place a username enters this module.
  const username = await resolveOwnUsername(http);
  const encoded = encodeURIComponent(username);

  // 2. Own history only.
  const commentsPage = await paginateListing({
    http, path: `/user/${encoded}/comments`, query: { raw_json: 1 }, cap,
  });
  const submissionsPage = await paginateListing({
    http, path: `/user/${encoded}/submitted`, query: { raw_json: 1 }, cap,
  });

  const comments = asArray(commentsPage?.items);
  const submissions = asArray(submissionsPage?.items);

  // 3. Replies are opt-in and metered.
  let replyCounts = null;
  let replyUnresolved = 0;

  if (withReplies) {
    const threadIds = uniqueThreadIds(comments);
    if (onCost) {
      // BEFORE the work, never after.
      const approved = await onCost(threadIds.length);
      if (approved === false) {
        return {
          username,
          comments,
          submissions,
          completeness: combine(reconcile, [commentsPage, submissionsPage], 0),
          replyCounts: null,
        };
      }
    }
    const counted = await countReplies({
      http, comments, threadIds, fetchThread,
    });
    replyCounts = counted.replyCounts;
    replyUnresolved = counted.unresolved;
  }

  return {
    username,
    comments,
    submissions,
    completeness: combine(reconcile, [commentsPage, submissionsPage], replyUnresolved),
    replyCounts,
  };
}

/**
 * GET /api/v1/me. The result is the audit's only notion of "who".
 * @returns {Promise<string>}
 */
async function resolveOwnUsername(http) {
  const res = await http.request('/api/v1/me', { method: 'GET' });
  if (!res || res.status !== 200) {
    throw new Error(`GET /api/v1/me failed (status ${res ? res.status : 'none'})`);
  }
  const name = res.json?.name ?? res.json?.data?.name;
  if (typeof name !== 'string' || !USERNAME_RE.test(name)) {
    throw new Error('GET /api/v1/me returned no usable username');
  }
  return name;
}

/**
 * Unique parent threads, in order of first appearance. A user often comments
 * several times in one thread; the cost estimate and the fetch loop are both
 * keyed on this list, not on the comment count.
 * @returns {string[]} bare thread ids (no t3_ prefix)
 */
export function uniqueThreadIds(comments) {
  const seen = new Set();
  const ids = [];
  for (const raw of asArray(comments)) {
    const item = unwrap(raw);
    const id = bareId(item?.link_id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Count direct children of each of the user's own comments, one request per
 * unique thread. Unfollowed `more` nodes are reported, never swallowed.
 */
async function countReplies({ http, comments, threadIds, fetchThread }) {
  const own = new Map(); // thread id -> own comment ids in it
  for (const raw of asArray(comments)) {
    const item = unwrap(raw);
    const threadId = bareId(item?.link_id);
    const commentId = bareId(item?.id ?? item?.name);
    if (!threadId || !commentId) continue;
    if (!own.has(threadId)) own.set(threadId, []);
    own.get(threadId).push(commentId);
  }

  const replyCounts = Object.create(null);
  let unresolved = 0;

  for (const threadId of threadIds) {
    const thread = fetchThread
      ? await fetchThread({ http, id: threadId })
      : await defaultFetchThread({ http, id: threadId });

    const flat = asArray(thread?.comments);
    unresolved += Number(thread?.more) || 0;

    const children = new Map(); // parent fullname -> count
    for (const c of flat) {
      const parent = c?.parent_id;
      if (typeof parent !== 'string') continue;
      children.set(parent, (children.get(parent) ?? 0) + 1);
    }
    for (const commentId of own.get(threadId) ?? []) {
      replyCounts[commentId] = children.get(`t1_${commentId}`) ?? 0;
    }
  }

  return { replyCounts, unresolved };
}

/** GET /comments/<id> and flatten the returned tree. */
async function defaultFetchThread({ http, id }) {
  const res = await http.request(`/comments/${encodeURIComponent(id)}`, {
    method: 'GET',
    query: { limit: 500, raw_json: 1 },
  });
  if (!res || res.status !== 200) {
    throw new Error(`GET /comments/${id} failed (status ${res ? res.status : 'none'})`);
  }
  return flattenThread(res.json);
}

/**
 * Flatten a /comments/<id> response into { comments: object[], more: number }.
 * `more` is the count of comment ids behind unfollowed `more` nodes — the
 * disclosed edge of what these counts can see.
 */
export function flattenThread(json) {
  const out = { comments: [], more: 0 };
  walk(json, out);
  return out;
}

function walk(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return;
  }
  if (node.kind === 'more') {
    const kids = node.data?.children;
    out.more += Array.isArray(kids) ? kids.length : 1;
    return;
  }
  if (node.kind === 't1' && node.data) {
    out.comments.push(node.data);
    walk(node.data.replies, out);
    return;
  }
  if (node.data && Array.isArray(node.data.children)) {
    walk(node.data.children, out);
    return;
  }
  if (Array.isArray(node.children)) walk(node.children, out);
}

/**
 * Fold the per-listing completeness objects (plus any unresolved `more` nodes
 * met while counting replies) into one. `reconcile` from paginate.js stays the
 * single source of truth for the `complete` verdict.
 */
function combine(reconcile, pages, extraUnresolved) {
  let collected = 0;
  let unresolved = Number(extraUnresolved) || 0;
  let capReached = false;
  let expected = 0;
  let expectedKnown = true;

  for (const page of pages) {
    const c = page?.completeness ?? {};
    collected += Number(c.collected) || 0;
    unresolved += Number(c.unresolved) || 0;
    capReached = capReached || Boolean(c.capReached);
    if (c.expected === null || c.expected === undefined) expectedKnown = false;
    else expected += Number(c.expected) || 0;
  }

  return reconcile({
    collected,
    expected: expectedKnown ? expected : null,
    unresolved,
    capReached,
  });
}

/** Reddit listing children arrive as { kind, data }; tolerate either shape. */
function unwrap(x) {
  if (x && typeof x === 'object' && typeof x.kind === 'string' && x.data && typeof x.data === 'object') {
    return { kind: x.kind, ...x.data };
  }
  return x;
}

/** "t3_abc" -> "abc"; "abc" -> "abc". */
function bareId(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const m = /^t\d_(.+)$/.exec(value);
  return m ? m[1] : value;
}

function asArray(x) {
  return Array.isArray(x) ? x : [];
}
