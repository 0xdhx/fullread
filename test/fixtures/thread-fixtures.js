// Synthetic thread fixtures. No real thread ids, usernames, or bodies.

export const THREAD_ID = "th0001";
export const LINK_ID = `t3_${THREAD_ID}`;
export const SYNTHETIC_AUTHOR = "synthetic_author_1";

export function postData({ id = THREAD_ID, numComments = 0, title = "Synthetic thread" } = {}) {
  return {
    id,
    name: `t3_${id}`,
    title,
    author: SYNTHETIC_AUTHOR,
    subreddit: "synthetic_sub",
    num_comments: numComments,
    created_utc: 1700000000,
    selftext: "synthetic body",
  };
}

/** A t1 (comment) thing. `parent` is a fullname: t3_… for top level, t1_… otherwise. */
export function t1({ id, parent = LINK_ID, link = LINK_ID, body = "synthetic comment", replies = "" }) {
  return {
    kind: "t1",
    data: {
      id,
      name: `t1_${id}`,
      parent_id: parent,
      link_id: link,
      author: SYNTHETIC_AUTHOR,
      body,
      score: 1,
      created_utc: 1700000001,
      replies,
    },
  };
}

/** A `more` thing. Pass children: [] for the unfollowable "continue this thread" shape. */
export function moreNode({ id = "m1", parent = LINK_ID, children = [], count = children.length }) {
  return {
    kind: "more",
    data: {
      id,
      name: `t1_${id}`,
      parent_id: parent,
      depth: 0,
      count,
      children: [...children],
    },
  };
}

export function listing(children) {
  return { kind: "Listing", data: { after: null, before: null, children } };
}

/** The two-element array GET /comments/<id> returns. */
export function threadResponse({ post, children = [] }) {
  return [listing([{ kind: "t3", data: post }]), listing(children)];
}

/** The body of a GET /api/morechildren response with api_type=json. */
export function moreChildrenResponse(things) {
  return { json: { errors: [], data: { things } } };
}

export function ids(prefix, count, start = 1) {
  return Array.from({ length: count }, (_, i) => `${prefix}${String(start + i).padStart(3, "0")}`);
}

/**
 * A fake `http` with exactly the injected seam's shape. No network, ever.
 *
 * @param {object} o
 * @param {any} o.thread            body returned for GET /comments/<id>
 * @param {Function} [o.morechildren] (idsArray, callIndex) -> things[]
 * @param {string} [o.threadId]
 * @param {number} [o.threadStatus]
 */
export function createFakeHttp({ thread, morechildren = () => [], threadId = THREAD_ID, threadStatus = 200 }) {
  const calls = [];
  const moreCalls = [];

  return {
    calls,
    moreCalls,
    async request(path, options = {}) {
      calls.push({ path, options });
      if (path === `/comments/${threadId}`) {
        return { status: threadStatus, json: threadStatus === 200 ? thread : null };
      }
      if (path === "/api/morechildren") {
        const raw = options.query?.children ?? "";
        const requested = raw.length ? String(raw).split(",") : [];
        moreCalls.push({ query: options.query, requested });
        const things = morechildren(requested, moreCalls.length - 1) ?? [];
        return { status: 200, json: moreChildrenResponse(things) };
      }
      throw new Error(`fake http received an unexpected path: ${path}`);
    },
  };
}
