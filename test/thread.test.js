import test from "node:test";
import assert from "node:assert/strict";

import { readThread, CHILDREN_PER_CALL } from "../src/thread.js";
import { reconcile } from "../src/paginate.js";
import {
  THREAD_ID,
  LINK_ID,
  createFakeHttp,
  ids,
  listing,
  moreNode,
  postData,
  t1,
  threadResponse,
} from "./fixtures/thread-fixtures.js";

// Nothing in this suite may reach the network. Every test drives the injected
// fake `http`; if anything ever calls fetch, the test fails loudly.
globalThis.fetch = () => {
  throw new Error("the test suite must not touch the network");
};

function byId(nodes) {
  const map = new Map();
  const walk = (list) => {
    for (const node of list) {
      map.set(node.id, node);
      walk(node.replies);
    }
  };
  walk(nodes);
  return map;
}

test("walks several morechildren rounds, including a more node returned inside a morechildren response", async () => {
  const post = postData({ numComments: 6 });
  const http = createFakeHttp({
    thread: threadResponse({
      post,
      children: [t1({ id: "c001" }), moreNode({ id: "m1", children: ["c002", "c003"] })],
    }),
    morechildren(requested) {
      if (requested.join(",") === "c002,c003") {
        return [
          t1({ id: "c002" }),
          t1({ id: "c003", parent: "t1_c002" }),
          // A more node arriving inside a morechildren response: the recursion case.
          moreNode({ id: "m2", parent: "t1_c003", children: ["c004", "c005"] }),
        ];
      }
      if (requested.join(",") === "c004,c005") {
        return [
          t1({ id: "c004", parent: "t1_c003" }),
          t1({ id: "c005", parent: "t1_c004" }),
          moreNode({ id: "m3", parent: "t1_c005", children: ["c006"] }),
        ];
      }
      if (requested.join(",") === "c006") return [t1({ id: "c006", parent: "t1_c005" })];
      throw new Error(`unexpected morechildren batch: ${requested.join(",")}`);
    },
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.equal(http.moreCalls.length, 3, "three recursive morechildren rounds");
  assert.deepEqual(
    http.moreCalls.map((call) => call.requested),
    [["c002", "c003"], ["c004", "c005"], ["c006"]],
  );
  assert.deepEqual(result.completeness, {
    collected: 6,
    expected: 6,
    capReached: false,
    unresolved: 0,
    complete: true,
  });

  // The tree is rebuilt by parent_id, not by arrival order.
  assert.deepEqual(result.comments.map((n) => n.id), ["c001", "c002"]);
  const nodes = byId(result.comments);
  assert.deepEqual(nodes.get("c002").replies.map((n) => n.id), ["c003"]);
  assert.deepEqual(nodes.get("c003").replies.map((n) => n.id), ["c004"]);
  assert.deepEqual(nodes.get("c004").replies.map((n) => n.id), ["c005"]);
  assert.deepEqual(nodes.get("c005").replies.map((n) => n.id), ["c006"]);
  assert.deepEqual(nodes.get("c006").replies, []);
});

test("splits a batch of more than 100 children across several calls", async () => {
  const childIds = ids("c", 250, 1);
  const post = postData({ numComments: 251 });
  const http = createFakeHttp({
    thread: threadResponse({
      post,
      children: [t1({ id: "c000" }), moreNode({ id: "m1", children: childIds, count: 250 })],
    }),
    morechildren(requested) {
      assert.ok(
        requested.length <= CHILDREN_PER_CALL,
        `batch of ${requested.length} exceeds the ${CHILDREN_PER_CALL} id limit`,
      );
      return requested.map((id) => t1({ id }));
    },
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.deepEqual(http.moreCalls.map((call) => call.requested.length), [100, 100, 50]);
  const requestedIds = http.moreCalls.flatMap((call) => call.requested);
  assert.equal(requestedIds.length, 250);
  assert.equal(new Set(requestedIds).size, 250, "no id is requested twice");
  assert.deepEqual(requestedIds, childIds);
  assert.equal(result.completeness.collected, 251);
  assert.equal(result.completeness.complete, true);
});

test("an unfollowable more node leaves the read incomplete", async () => {
  const post = postData({ numComments: 6 });
  const http = createFakeHttp({
    // Reddit's "continue this thread" marker: a more node carrying no child ids.
    thread: threadResponse({
      post,
      children: [t1({ id: "c001" }), moreNode({ id: "m1", children: [], count: 5 })],
    }),
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.equal(http.moreCalls.length, 0, "there is nothing to request");
  assert.deepEqual(result.completeness, {
    collected: 1,
    expected: 6,
    capReached: false,
    unresolved: 1,
    complete: false,
  });
});

test("an unfollowable more node arriving inside a morechildren response also fails", async () => {
  const post = postData({ numComments: 4 });
  const http = createFakeHttp({
    thread: threadResponse({
      post,
      children: [t1({ id: "c001" }), moreNode({ id: "m1", children: ["c002"] })],
    }),
    morechildren: () => [
      t1({ id: "c002" }),
      moreNode({ id: "m2", parent: "t1_c002", children: [], count: 2 }),
    ],
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.equal(result.completeness.unresolved, 1);
  assert.equal(result.completeness.complete, false);
});

test("a comment whose parent is absent counts as unresolved", async () => {
  const post = postData({ numComments: 2 });
  const http = createFakeHttp({
    thread: threadResponse({
      post,
      children: [t1({ id: "c001" }), moreNode({ id: "m1", children: ["c002"] })],
    }),
    // c002 claims a parent that never appears in the collected set.
    morechildren: () => [t1({ id: "c002", parent: "t1_cmissing" })],
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.deepEqual(result.completeness, {
    collected: 2,
    expected: 2,
    capReached: false,
    unresolved: 1,
    complete: false,
  });
  // The orphan is still handed back — collected data is never dropped.
  assert.ok(byId(result.comments).has("c002"), "the orphan survives into the tree");
});

test("a surplus against num_comments is disclosed and passes", async () => {
  // Removed and deleted comments still count in num_comments, so the two
  // numbers legitimately drift. A surplus is disclosure, not a failure.
  const post = postData({ numComments: 2 });
  const http = createFakeHttp({
    thread: threadResponse({
      post,
      children: [
        t1({ id: "c001", replies: listing([t1({ id: "c003", parent: "t1_c001" })]) }),
        t1({ id: "c002", replies: listing([t1({ id: "c004", parent: "t1_c002" })]) }),
      ],
    }),
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.equal(result.completeness.collected, 4);
  assert.equal(result.completeness.expected, 2, "the drift is disclosed, not hidden");
  assert.equal(result.completeness.unresolved, 0);
  assert.equal(result.completeness.complete, true);
});

test("a deficit with nothing left to follow passes", async () => {
  // The mirror of the surplus case: num_comments counts comments Reddit will
  // not serve. With no more node outstanding there is nothing left to fetch.
  const post = postData({ numComments: 10 });
  const http = createFakeHttp({
    thread: threadResponse({
      post,
      children: [t1({ id: "c001" }), t1({ id: "c002" }), t1({ id: "c003" })],
    }),
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.equal(result.completeness.collected, 3);
  assert.equal(result.completeness.expected, 10);
  assert.equal(result.completeness.complete, true);
});

test("comments are deduped by id", async () => {
  const post = postData({ numComments: 2 });
  const http = createFakeHttp({
    thread: threadResponse({
      post,
      children: [t1({ id: "c001" }), moreNode({ id: "m1", children: ["c002"] })],
    }),
    morechildren: () => [
      t1({ id: "c002" }),
      t1({ id: "c002", body: "duplicate delivery" }),
      t1({ id: "c001", body: "already seen in the initial tree" }),
    ],
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.equal(result.completeness.collected, 2);
  assert.deepEqual(result.comments.map((n) => n.id), ["c001", "c002"]);
  assert.equal(byId(result.comments).get("c001").body, "synthetic comment", "first delivery wins");
  assert.equal(result.completeness.complete, true);
});

test("completeness comes from reconcile(), not from inline arithmetic", async () => {
  const post = postData({ numComments: 3 });
  const http = createFakeHttp({
    thread: threadResponse({
      post,
      children: [t1({ id: "c001" }), moreNode({ id: "m1", children: [], count: 2 })],
    }),
  });

  const result = await readThread({ http, id: THREAD_ID });

  assert.deepEqual(
    result.completeness,
    reconcile({ collected: 1, expected: 3, unresolved: 1, capReached: false }),
  );
});

test("the initial request carries limit=500 and raw_json=1, and t3_ ids are accepted", async () => {
  const http = createFakeHttp({
    thread: threadResponse({ post: postData({ numComments: 0 }), children: [] }),
  });

  const result = await readThread({ http, id: LINK_ID });

  assert.equal(http.calls[0].path, `/comments/${THREAD_ID}`);
  assert.deepEqual(http.calls[0].options.query, { limit: 500, raw_json: 1 });
  assert.equal(result.post.id, THREAD_ID);
  assert.deepEqual(result.comments, []);
  assert.equal(result.completeness.complete, true);
});

test("morechildren requests carry link_id, api_type and raw_json", async () => {
  const http = createFakeHttp({
    thread: threadResponse({
      post: postData({ numComments: 1 }),
      children: [moreNode({ id: "m1", children: ["c001"] })],
    }),
    morechildren: (requested) => requested.map((id) => t1({ id })),
  });

  await readThread({ http, id: THREAD_ID });

  assert.deepEqual(http.moreCalls[0].query, {
    link_id: LINK_ID,
    children: "c001",
    api_type: "json",
    raw_json: 1,
  });
});

test("a non-200 thread response throws rather than returning partial data", async () => {
  const http = createFakeHttp({ thread: null, threadStatus: 404 });
  await assert.rejects(() => readThread({ http, id: THREAD_ID }), /status 404/);
});

test("readThread rejects a missing http seam or id", async () => {
  await assert.rejects(() => readThread({ http: null, id: THREAD_ID }), TypeError);
  const http = createFakeHttp({ thread: threadResponse({ post: postData(), children: [] }) });
  await assert.rejects(() => readThread({ http, id: "" }), TypeError);
});
