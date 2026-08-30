// Synthetic listing fixtures. No real ids, usernames, or subreddits.

export const SYNTHETIC_AUTHOR = "synthetic_author_1";

export function listingItem({ id, kind = "t1", subreddit = "synthetic_sub", score = 1 }) {
  return {
    kind,
    data: {
      id,
      name: `${kind}_${id}`,
      author: SYNTHETIC_AUTHOR,
      subreddit,
      score,
      created_utc: 1700000000,
      link_id: "t3_th0001",
    },
  };
}

/** One page of a listing: `count` items, then the cursor to the next page. */
export function listingPage({ count, start = 0, after = null, prefix = "i" }) {
  const children = Array.from({ length: count }, (_, i) =>
    listingItem({ id: `${prefix}${String(start + i).padStart(4, "0")}` }),
  );
  return { kind: "Listing", data: { after, before: null, dist: count, children } };
}

/**
 * Build `pageCount` pages of `perPage` items each. Every page but the last
 * hands back a cursor; `lastAfter` decides whether the final page exhausts
 * (null) or leaves a cursor outstanding (a string).
 */
export function listingPages({ pageCount, perPage = 100, lastAfter = null, prefix = "i" }) {
  return Array.from({ length: pageCount }, (_, page) =>
    listingPage({
      count: perPage,
      start: page * perPage,
      prefix,
      after: page === pageCount - 1 ? lastAfter : `cursor_${page + 1}`,
    }),
  );
}

/**
 * A fake `http` that serves the given pages in order. No network, ever.
 * Records every call so a test can assert the cursor walk.
 */
export function createFakeHttp({ pages, path = "/user/synthetic_user/comments", status = 200 }) {
  const calls = [];
  let index = 0;

  return {
    calls,
    async request(requestPath, options = {}) {
      calls.push({ path: requestPath, query: options.query });
      if (requestPath !== path) throw new Error(`fake http received an unexpected path: ${requestPath}`);
      if (status !== 200) return { status, json: null };
      const page = pages[index++];
      if (!page) throw new Error(`fake http ran out of pages after ${index - 1} calls`);
      return { status: 200, json: page };
    },
  };
}
