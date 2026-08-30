// Read one Reddit thread in full, or say exactly where it fell short.

import { reconcile } from "./paginate.js";

/** /api/morechildren accepts at most 100 child ids per call. */
export const CHILDREN_PER_CALL = 100;

function stripKind(fullname) {
  if (typeof fullname !== "string") return null;
  const match = /^t\d_(.+)$/.exec(fullname);
  return match ? match[1] : fullname;
}

/** Accepts "abc123", "t3_abc123". URL parsing belongs to the CLI, not here. */
function normalizeThreadId(id) {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new TypeError("readThread requires a thread id");
  }
  return stripKind(id.trim());
}

function listingChildren(listing) {
  const children = listing?.data?.children;
  return Array.isArray(children) ? children : [];
}

/**
 * Read a thread and everything hanging off it.
 *
 *  1. GET /comments/<id>
 *  2. collect every `more` node in the returned tree
 *  3. GET /api/morechildren in batches of <= 100 ids, recursing, because a
 *     morechildren response can itself contain `more` nodes
 *  4. rebuild the tree locally by reparenting on parent_id
 *  5. reconcile() decides `complete`
 *
 * Unresolved means: a `more` node we cannot follow (Reddit's "continue this
 * thread" markers carry no child ids), or a comment whose parent never
 * appeared in the collected set. Either one makes the read incomplete.
 *
 * @param {object} o
 * @param {{request: Function}} o.http
 * @param {string} o.id  thread id, with or without the t3_ prefix
 * @returns {Promise<{post: object, comments: object[], completeness: object}>}
 */
export async function readThread({ http, id }) {
  if (!http || typeof http.request !== "function") {
    throw new TypeError("readThread requires an http client with a request() method");
  }
  const threadId = normalizeThreadId(id);

  const response = await http.request(`/comments/${threadId}`, {
    method: "GET",
    query: { limit: 500, raw_json: 1 },
  });
  if (response?.status !== 200) {
    throw new Error(`GET /comments/${threadId} failed with status ${response?.status}`);
  }

  const body = response.json;
  if (!Array.isArray(body) || body.length < 1) {
    throw new Error(`GET /comments/${threadId} returned an unexpected body shape`);
  }

  const post = listingChildren(body[0])[0]?.data;
  if (!post) throw new Error(`GET /comments/${threadId} returned no post`);
  const linkId = post.name ?? `t3_${post.id ?? threadId}`;

  const comments = new Map(); // id -> node (deduped by comment id, first wins)
  const requestedIds = new Set(); // child ids already queued for morechildren
  const pending = []; // child ids awaiting a morechildren call
  const danglingMore = []; // `more` nodes we have no way to follow

  function takeComment(data) {
    if (!data || typeof data !== "object") return;
    const commentId = data.id ?? stripKind(data.name);
    if (!commentId) return;
    if (!comments.has(commentId)) {
      // `replies` in the wire format is a Listing (or ""); we rebuild it below.
      comments.set(commentId, { ...data, id: commentId, replies: [] });
    }
    // A comment carries its own already-expanded subtree inline.
    for (const child of listingChildren(data.replies)) takeThing(child);
  }

  function takeMore(data) {
    if (!data || typeof data !== "object") return;
    const ids = Array.isArray(data.children) ? data.children.filter(Boolean).map(String) : [];
    const fresh = ids.filter((childId) => !requestedIds.has(childId));
    if (ids.length === 0) {
      // "continue this thread" — no ids, so morechildren cannot expand it.
      danglingMore.push(data);
      return;
    }
    for (const childId of fresh) {
      requestedIds.add(childId);
      pending.push(childId);
    }
  }

  function takeThing(thing) {
    if (!thing || typeof thing !== "object") return;
    const kind = thing.kind;
    const data = "data" in thing ? thing.data : thing;
    if (kind === "more") takeMore(data);
    else if (kind === "t1") takeComment(data);
    else if (kind === "Listing") for (const child of listingChildren(thing)) takeThing(child);
  }

  for (const child of listingChildren(body[1])) takeThing(child);

  while (pending.length > 0) {
    const batch = pending.splice(0, CHILDREN_PER_CALL);
    const more = await http.request("/api/morechildren", {
      method: "GET",
      query: {
        link_id: linkId,
        children: batch.join(","),
        api_type: "json",
        raw_json: 1,
      },
    });
    if (more?.status !== 200) {
      throw new Error(`GET /api/morechildren failed with status ${more?.status}`);
    }
    const things = more.json?.json?.data?.things ?? more.json?.data?.things ?? [];
    for (const thing of things) takeThing(thing);
  }

  // Rebuild the tree. Anything whose parent never showed up stays in the
  // output — we never drop collected data — but is counted unresolved and
  // surfaced at the root so a reader can see it.
  const roots = [];
  let orphans = 0;
  for (const node of comments.values()) {
    const parentId = node.parent_id;
    if (typeof parentId !== "string" || parentId.startsWith("t3_")) {
      roots.push(node);
      continue;
    }
    const parent = comments.get(stripKind(parentId));
    if (parent) {
      parent.replies.push(node);
    } else {
      orphans += 1;
      roots.push(node);
    }
  }

  const expected = Number.isFinite(post.num_comments) ? post.num_comments : null;

  return {
    post,
    comments: roots,
    completeness: reconcile({
      collected: comments.size,
      expected,
      unresolved: danglingMore.length + orphans,
      // A thread read follows `more` nodes, not listing cursors; the 1000-item
      // listing cap does not apply to it.
      capReached: false,
    }),
  };
}
