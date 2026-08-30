import test from "node:test";
import assert from "node:assert/strict";

import { paginateListing, reconcile, LISTING_CAP, PAGE_SIZE } from "../src/paginate.js";
import { createFakeHttp, listingPage, listingPages } from "./fixtures/listing-fixtures.js";

// Nothing in this suite may reach the network. Every test drives the injected
// fake `http`; if anything ever calls fetch, the test fails loudly.
globalThis.fetch = () => {
  throw new Error("the test suite must not touch the network");
};

const PATH = "/user/synthetic_user/comments";

test("reconcile calls a read complete only when nothing is outstanding", () => {
  assert.deepEqual(reconcile({ collected: 412, expected: 412 }), {
    collected: 412,
    expected: 412,
    capReached: false,
    unresolved: 0,
    complete: true,
  });
});

test("reconcile fails a read with anything left unfollowed", () => {
  assert.equal(reconcile({ collected: 10, expected: 12, unresolved: 1 }).complete, false);
  assert.equal(reconcile({ collected: 1000, expected: null, capReached: true }).complete, false);
});

test("reconcile treats expected as disclosure, never as the gate", () => {
  // Surplus: more collected than num_comments claimed. Passes, disclosed.
  const surplus = reconcile({ collected: 14, expected: 9 });
  assert.equal(surplus.complete, true);
  assert.equal(surplus.expected, 9);

  // Deficit with nothing outstanding: removed comments still count upstream.
  const deficit = reconcile({ collected: 9, expected: 14 });
  assert.equal(deficit.complete, true);

  // The same deficit with a more node left over is a failure.
  assert.equal(reconcile({ collected: 9, expected: 14, unresolved: 1 }).complete, false);
});

test("reconcile reports an unknowable expected as null", () => {
  assert.equal(reconcile({ collected: 3 }).expected, null);
  assert.equal(reconcile({ collected: 3, expected: undefined }).expected, null);
});

test("reconcile rejects nonsense input rather than inventing a verdict", () => {
  assert.throws(() => reconcile({ collected: -1 }), TypeError);
  assert.throws(() => reconcile({ collected: "12" }), TypeError);
  assert.throws(() => reconcile({ collected: 1, unresolved: -2 }), TypeError);
  assert.throws(() => reconcile({ collected: 1, expected: "many" }), TypeError);
});

test("a listing that exhausts naturally is complete with capReached false", async () => {
  const pages = [
    listingPage({ count: 100, start: 0, after: "cursor_1" }),
    listingPage({ count: 37, start: 100, after: null }),
  ];
  const http = createFakeHttp({ pages, path: PATH });

  const { items, completeness } = await paginateListing({ http, path: PATH });

  assert.equal(items.length, 137);
  assert.deepEqual(completeness, {
    collected: 137,
    expected: null,
    capReached: false,
    unresolved: 0,
    complete: true,
  });
  // The cursor walk: no `after` on the first call, the served cursor on the next.
  assert.equal(http.calls.length, 2);
  assert.deepEqual(http.calls[0].query, { limit: PAGE_SIZE });
  assert.deepEqual(http.calls[1].query, { limit: PAGE_SIZE, after: "cursor_1" });
  // Items are unwrapped out of their {kind, data} envelopes, but keep `kind`
  // so a caller can still tell a comment from a submission downstream.
  assert.equal(items[0].id, "i0000");
  assert.equal(items[0].kind, "t1");
  assert.equal(items[0].author, "synthetic_author_1");
  assert.equal(items[136].id, "i0136");
});

test("hitting the 1000 cap with a cursor outstanding is a disclosed horizon, not a thrown failure", async () => {
  // Ten full pages, and the last one still hands back a cursor: Reddit has
  // more to give but will not paginate past 1000.
  const pages = listingPages({ pageCount: 10, perPage: 100, lastAfter: "cursor_10" });
  const http = createFakeHttp({ pages, path: PATH });

  const { items, completeness } = await paginateListing({ http, path: PATH });

  assert.equal(items.length, LISTING_CAP);
  assert.equal(http.calls.length, 10, "it stops at the cap instead of walking on");
  assert.equal(completeness.capReached, true, "the horizon is disclosed");
  assert.equal(completeness.collected, 1000);
  assert.equal(completeness.unresolved, 1, "one cursor left unfollowed");
  // The cap is reported, never thrown and never silently swallowed: the caller
  // gets all 1000 items back plus the flag that says where the horizon was.
  // Per the contract the CLI exempts capReached from its non-zero exit, so
  // this is a disclosed limit rather than an error.
  assert.equal(completeness.complete, false);
  assert.deepEqual(
    completeness,
    reconcile({ collected: 1000, expected: null, unresolved: 1, capReached: true }),
  );
});

test("a listing that exhausts exactly at the cap is not flagged as capped", async () => {
  const pages = listingPages({ pageCount: 10, perPage: 100, lastAfter: null });
  const http = createFakeHttp({ pages, path: PATH });

  const { items, completeness } = await paginateListing({ http, path: PATH });

  assert.equal(items.length, LISTING_CAP);
  assert.equal(completeness.capReached, false);
  assert.equal(completeness.complete, true);
});

test("a custom cap truncates mid-page and discloses the horizon", async () => {
  const pages = [
    listingPage({ count: 100, start: 0, after: "cursor_1" }),
    listingPage({ count: 100, start: 100, after: "cursor_2" }),
  ];
  const http = createFakeHttp({ pages, path: PATH });

  const { items, completeness } = await paginateListing({ http, path: PATH, cap: 150 });

  assert.equal(items.length, 150);
  assert.equal(items[149].id, "i0149");
  assert.equal(http.calls.length, 2);
  assert.equal(completeness.capReached, true);
  assert.equal(completeness.unresolved, 1);
  assert.equal(completeness.complete, false);
});

test("extra query params ride along under limit and after", async () => {
  const pages = [listingPage({ count: 2, start: 0, after: null })];
  const http = createFakeHttp({ pages, path: PATH });

  await paginateListing({ http, path: PATH, query: { sort: "new", raw_json: 1 } });

  assert.deepEqual(http.calls[0].query, { sort: "new", raw_json: 1, limit: PAGE_SIZE });
});

test("an empty listing is complete, not capped", async () => {
  const pages = [listingPage({ count: 0, after: null })];
  const http = createFakeHttp({ pages, path: PATH });

  const { items, completeness } = await paginateListing({ http, path: PATH });

  assert.deepEqual(items, []);
  assert.equal(completeness.complete, true);
  assert.equal(completeness.capReached, false);
});

test("an empty cursor string counts as exhausted", async () => {
  const pages = [listingPage({ count: 5, after: "" })];
  const http = createFakeHttp({ pages, path: PATH });

  const { completeness } = await paginateListing({ http, path: PATH });

  assert.equal(completeness.complete, true);
  assert.equal(completeness.capReached, false);
});

test("a non-200 page throws rather than returning a short listing", async () => {
  const http = createFakeHttp({ pages: [], path: PATH, status: 429 });
  await assert.rejects(() => paginateListing({ http, path: PATH }), /status 429/);
});

test("a repeated cursor throws instead of looping forever", async () => {
  const pages = [
    listingPage({ count: 100, start: 0, after: "cursor_1" }),
    listingPage({ count: 100, start: 100, after: "cursor_1" }),
  ];
  const http = createFakeHttp({ pages, path: PATH });

  await assert.rejects(() => paginateListing({ http, path: PATH }), /repeated cursor/);
});

test("paginateListing rejects a missing http seam, path, or nonsense cap", async () => {
  const http = createFakeHttp({ pages: [listingPage({ count: 0, after: null })], path: PATH });
  await assert.rejects(() => paginateListing({ http: null, path: PATH }), TypeError);
  await assert.rejects(() => paginateListing({ http, path: "" }), TypeError);
  await assert.rejects(() => paginateListing({ http, path: PATH, cap: 0 }), TypeError);
});
