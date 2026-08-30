// The shared pagination kernel and the single source of truth for `complete`.

/** Reddit serves at most 100 items per listing page. */
export const PAGE_SIZE = 100;
/** Reddit refuses to paginate a listing past 1000 items. */
export const LISTING_CAP = 1000;

/**
 * Build the completeness object every read returns alongside its data.
 *
 * This is the ONLY place `complete` is computed. No caller may derive it
 * inline — if the rule changes it changes here and everywhere at once.
 *
 * The rule, without exception: a caller never receives partial data labelled
 * as whole. So `complete` is true only when nothing was left unfollowed and
 * we did not stop at Reddit's hard cap.
 *
 * `expected` is disclosure, not a gate. It legitimately drifts from
 * `collected`: removed and deleted comments still count in num_comments, so a
 * deficit with nothing left to follow is normal and passes, and a surplus is
 * likewise disclosed and passes. What fails is an outstanding `more` node or
 * cursor — which shows up as `unresolved`.
 *
 * @param {object} o
 * @param {number} o.collected      items actually obtained
 * @param {number|null} [o.expected] what the API said should exist; null when unknowable
 * @param {number} [o.unresolved]   "more" nodes or cursors left unfollowed
 * @param {boolean} [o.capReached]  stopped because Reddit's listing cap was hit
 * @returns {{collected:number, expected:number|null, capReached:boolean, unresolved:number, complete:boolean}}
 */
export function reconcile({ collected, expected = null, unresolved = 0, capReached = false } = {}) {
  if (!Number.isFinite(collected) || collected < 0) {
    throw new TypeError(`reconcile: collected must be a non-negative number, got ${String(collected)}`);
  }
  if (expected !== null && expected !== undefined && !Number.isFinite(expected)) {
    throw new TypeError(`reconcile: expected must be a number or null, got ${String(expected)}`);
  }
  if (!Number.isFinite(unresolved) || unresolved < 0) {
    throw new TypeError(`reconcile: unresolved must be a non-negative number, got ${String(unresolved)}`);
  }

  const normalizedExpected = expected === undefined ? null : expected;
  const cap = Boolean(capReached);

  return {
    collected,
    expected: normalizedExpected,
    capReached: cap,
    unresolved,
    complete: unresolved === 0 && !cap,
  };
}

function normalizeCursor(after) {
  if (after === undefined || after === null) return null;
  if (typeof after !== "string") return String(after);
  return after.length === 0 ? null : after;
}

/**
 * Listing children arrive as `{ kind, data }`. Hand back the data object with
 * its `kind` preserved, so a caller can still tell a t1 from a t3 after the
 * envelope is gone (merge() keys on kind + id).
 */
function unwrapChild(child) {
  if (child && typeof child === "object" && child.data && typeof child.data === "object") {
    return typeof child.kind === "string" ? { kind: child.kind, ...child.data } : child.data;
  }
  return child;
}

/**
 * Walk a Reddit listing's `after` cursors at limit=100 until it is exhausted
 * or `cap` items have been collected.
 *
 * Stopping at the cap with a non-null `after` still outstanding is a disclosed
 * horizon, not an error: `capReached` is true, one cursor is counted
 * unresolved (it is literally a cursor left unfollowed), and the items
 * gathered so far are returned normally. `after === null` means genuinely
 * exhausted.
 *
 * @param {object} o
 * @param {{request: Function}} o.http
 * @param {string} o.path            API-root-relative listing path
 * @param {object} [o.query]         extra query params, merged under limit/after
 * @param {number} [o.cap]           hard horizon, default 1000
 * @returns {Promise<{items: object[], completeness: object}>}
 */
export async function paginateListing({ http, path, query = {}, cap = LISTING_CAP }) {
  if (!http || typeof http.request !== "function") {
    throw new TypeError("paginateListing requires an http client with a request() method");
  }
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("paginateListing requires a path");
  }
  if (!Number.isFinite(cap) || cap < 1) {
    throw new TypeError(`paginateListing: cap must be a positive number, got ${String(cap)}`);
  }

  const items = [];
  const seenCursors = new Set();
  let after = null;
  let capReached = false;
  // A page can come back empty while still handing us a cursor; allow slack
  // over the theoretical page count rather than looping forever.
  const maxPages = Math.ceil(cap / PAGE_SIZE) + 10;
  let pages = 0;

  while (items.length < cap) {
    if (++pages > maxPages) {
      throw new Error(`paginateListing: ${path} exceeded ${maxPages} pages without exhausting`);
    }

    const pageQuery = { ...query, limit: PAGE_SIZE };
    if (after !== null) pageQuery.after = after;

    const response = await http.request(path, { method: "GET", query: pageQuery });
    if (response?.status !== 200) {
      throw new Error(`GET ${path} failed with status ${response?.status}`);
    }

    const data = response.json?.data;
    const children = Array.isArray(data?.children) ? data.children : [];
    const page = children.map(unwrapChild);
    const next = normalizeCursor(data?.after);

    const room = cap - items.length;
    if (page.length > room) {
      // The page itself overshoots the horizon. Keep what fits and disclose.
      items.push(...page.slice(0, room));
      after = next ?? "";
      capReached = true;
      break;
    }

    items.push(...page);

    if (next === null) {
      after = null;
      break;
    }
    if (seenCursors.has(next)) {
      throw new Error(`paginateListing: ${path} returned the repeated cursor ${next}`);
    }
    seenCursors.add(next);
    after = next;
  }

  if (after !== null) capReached = true;

  return {
    items,
    completeness: reconcile({
      collected: items.length,
      // A listing never tells us its true total, so `expected` is unknowable.
      expected: null,
      unresolved: capReached ? 1 : 0,
      capReached,
    }),
  };
}
