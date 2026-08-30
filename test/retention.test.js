// test/retention.test.js — no network. refresh() drives an injected http fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkIds,
  dataDir,
  manifestPath,
  pruneJson,
  pruneMarkdown,
  purge,
  readManifest,
  record,
  refresh,
  writeManifest,
} from "../src/retention.js";
import { renderThread } from "../src/report.js";

function tmp() {
  return mkdtempSync(join(tmpdir(), "fullread-retention-"));
}

// Synthetic ids: not real Reddit content.
const POST = "t3_synth01";
const C1 = "t1_synthaa";
const C2 = "t1_synthbb";
const C3 = "t1_synthcc";

function fixtureThread() {
  return {
    post: {
      name: POST,
      title: "A synthetic thread",
      author: "example_author_one",
      subreddit: "synthetic",
      score: 10,
      created_utc: 1700000000,
      permalink: "/r/synthetic/comments/synth01/a_synthetic_thread/",
      selftext: "Post body.",
    },
    comments: [
      {
        name: C1,
        author: "example_author_two",
        score: 5,
        created_utc: 1700000100,
        permalink: "/r/synthetic/comments/synth01/x/synthaa/",
        body: "First comment, later deleted.",
        replies: [
          {
            name: C2,
            author: "example_author_three",
            score: 3,
            created_utc: 1700000200,
            permalink: "/r/synthetic/comments/synth01/x/synthbb/",
            body: "A nested reply that stays.",
            replies: [],
          },
        ],
      },
      {
        name: C3,
        author: "example_author_four",
        score: 1,
        created_utc: 1700000300,
        permalink: "/r/synthetic/comments/synth01/x/synthcc/",
        body: "Third comment, stays.",
        replies: [],
      },
    ],
    completeness: { collected: 3, expected: 3, capReached: false, unresolved: 0, complete: true },
  };
}

/**
 * Fake /api/info. `live` is the set of ids Reddit still returns; anything asked
 * about but not listed simply is not in the response, which is exactly how
 * Reddit signals "gone".
 */
function infoHttp(live, { tombstoned = [], status = 200, badBody = false } = {}) {
  const calls = [];
  return {
    calls,
    async request(path, opts = {}) {
      calls.push({ path, opts });
      assert.equal(path, "/api/info");
      if (status !== 200) return { status, json: null };
      if (badBody) return { status: 200, json: { nope: true } };

      const asked = String(opts.query.id).split(",");
      const children = asked
        .filter((id) => live.includes(id) || tombstoned.includes(id))
        .map((id) => ({
          kind: id.slice(0, 2),
          data: tombstoned.includes(id)
            ? { name: id, author: "[deleted]", body: "[deleted]" }
            : { name: id, author: "example_author_two", body: "still here" },
        }));
      return { status: 200, json: { data: { children } } };
    },
  };
}

// ---------------------------------------------------------------------------
// paths and manifest basics
// ---------------------------------------------------------------------------

test("the manifest lives under ~/.local/share/fullread and honours XDG_DATA_HOME", () => {
  assert.equal(
    manifestPath({ XDG_DATA_HOME: "/synthetic/data" }),
    "/synthetic/data/fullread/manifest.json",
  );
  assert.equal(dataDir({ XDG_DATA_HOME: "/synthetic/data" }), "/synthetic/data/fullread");
  assert.match(manifestPath({}), /[/\\]\.local[/\\]share[/\\]fullread[/\\]manifest\.json$/);
});

test("readManifest returns an empty manifest rather than throwing when absent", () => {
  const m = readManifest(join(tmp(), "manifest.json"));
  assert.deepEqual(m.entries, []);
});

// ---------------------------------------------------------------------------
// record / purge round trip
// ---------------------------------------------------------------------------

test("record then purge is a round trip: files tracked, then all deleted", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const a = join(dir, "thread-a.md");
  const b = join(dir, "audit-b.md");
  writeFileSync(a, "file a\n");
  writeFileSync(b, "file b\n");

  record(mp, a, { kind: "thread", ids: [POST, C1] });
  record(mp, b, { kind: "audit", ids: [C3] });

  const m = readManifest(mp);
  assert.equal(m.entries.length, 2);
  assert.deepEqual(
    m.entries.map((e) => e.path),
    [a, b],
  );
  assert.deepEqual(m.entries[0].ids, [POST, C1]);
  assert.equal(m.entries[0].format, "markdown");
  assert.equal(typeof m.entries[0].writtenAt, "string");

  const res = await purge(mp);

  assert.deepEqual(res.deleted.sort(), [a, b].sort());
  assert.deepEqual(res.failed, []);
  assert.equal(existsSync(a), false);
  assert.equal(existsSync(b), false);
  assert.deepEqual(readManifest(mp).entries, []);
});

test("record on the same path updates rather than duplicating the entry", () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const f = join(dir, "x.md");
  writeFileSync(f, "x");
  record(mp, f, { ids: [C1] });
  record(mp, f, { ids: [C1, C2] });
  const m = readManifest(mp);
  assert.equal(m.entries.length, 1);
  assert.deepEqual(m.entries[0].ids, [C1, C2]);
});

test("record infers json format from the extension", () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const e = record(mp, join(dir, "out.json"), { ids: [] });
  assert.equal(e.format, "json");
});

test("purge treats an already-deleted file as success, not an error", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const gone = join(dir, "never-existed.md");
  writeManifest(mp, { version: 1, entries: [{ path: gone, ids: [], format: "markdown" }] });

  const res = await purge(mp);
  assert.deepEqual(res.deleted, []);
  assert.deepEqual(res.missing, [gone]);
  assert.deepEqual(readManifest(mp).entries, []);
});

// ---------------------------------------------------------------------------
// pruning primitives
// ---------------------------------------------------------------------------

test("pruneMarkdown removes exactly the marked block and leaves a tombstone", () => {
  const md = [
    "intro",
    `<!-- fullread:begin ${C1} -->`,
    "gone body",
    `<!-- fullread:end ${C1} -->`,
    `<!-- fullread:begin ${C2} -->`,
    "kept body",
    `<!-- fullread:end ${C2} -->`,
    "outro",
  ].join("\n");

  const { text, removed } = pruneMarkdown(md, [C1]);
  assert.deepEqual(removed, [C1]);
  assert.equal(text.includes("gone body"), false);
  assert.equal(text.includes("kept body"), true);
  assert.equal(text.includes("intro"), true);
  assert.equal(text.includes("outro"), true);
  assert.match(text, new RegExp(`fullread:removed ${C1}`));
});

test("pruneMarkdown leaves a hand-mangled file alone rather than truncating it", () => {
  const md = ["a", `<!-- fullread:begin ${C1} -->`, "b"].join("\n"); // no end marker
  const { text, removed } = pruneMarkdown(md, [C1]);
  assert.equal(text, md);
  assert.deepEqual(removed, []);
});

test("pruneJson drops matching nodes recursively", () => {
  const doc = {
    post: { name: POST },
    comments: [
      { name: C1, replies: [{ name: C2, replies: [] }] },
      { name: C3, replies: [] },
    ],
  };
  const { value, removed } = pruneJson(doc, [C2]);
  assert.deepEqual(removed, [C2]);
  assert.deepEqual(value.comments[0].replies, []);
  assert.equal(value.comments.length, 2);
});

// ---------------------------------------------------------------------------
// checkIds
// ---------------------------------------------------------------------------

test("checkIds reports ids Reddit no longer returns", async () => {
  const gone = await checkIds({ http: infoHttp([POST, C2, C3]), ids: [POST, C1, C2, C3] });
  assert.deepEqual([...gone], [C1]);
});

test("checkIds treats a [deleted] tombstone as gone", async () => {
  const gone = await checkIds({ http: infoHttp([POST], { tombstoned: [C1] }), ids: [POST, C1] });
  assert.deepEqual([...gone], [C1]);
});

test("checkIds batches at 100 ids per request", async () => {
  const ids = Array.from({ length: 250 }, (_, i) => `t1_synth${String(i).padStart(4, "0")}`);
  const http = infoHttp(ids);
  await checkIds({ http, ids });
  assert.equal(http.calls.length, 3);
  assert.equal(String(http.calls[0].opts.query.id).split(",").length, 100);
  assert.equal(String(http.calls[2].opts.query.id).split(",").length, 50);
});

// ---------------------------------------------------------------------------
// refresh
// ---------------------------------------------------------------------------

test("refresh drops deleted content from a rendered transcript and updates the manifest", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const file = join(dir, "thread.md");

  // LEG A: the file is produced by the real renderer, proving the producer and
  // the consumer agree on the marker format.
  const md = renderThread(fixtureThread());
  writeFileSync(file, md);
  assert.equal(md.includes("First comment, later deleted."), true);

  record(mp, file, { kind: "thread", ids: [POST, C1, C2, C3] });

  // Reddit no longer returns C1.
  const http = infoHttp([POST, C2, C3]);
  const res = await refresh({ http, manifestPath: mp });

  assert.deepEqual(res.gone, [C1]);
  assert.deepEqual(res.filesRewritten, [file]);
  assert.deepEqual(res.filesDeleted, []);

  const after = readFileSync(file, "utf8");
  assert.equal(after.includes("First comment, later deleted."), false);
  assert.equal(after.includes("A nested reply that stays."), true);
  assert.equal(after.includes("Third comment, stays."), true);
  assert.equal(after.includes("A synthetic thread"), true);

  const entry = readManifest(mp).entries[0];
  assert.deepEqual(entry.ids, [POST, C2, C3]);
  assert.equal(typeof entry.lastRefreshedAt, "string");
});

test("refresh works on a checked-in transcript fixture too (independent of the renderer)", async () => {
  // LEG B: a fixture written by hand, so a renderer change cannot make this
  // test pass by agreeing with itself.
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const file = join(dir, "thread.md");
  const fixture = readFileSync(
    new URL("./fixtures/retention-thread.md", import.meta.url),
    "utf8",
  );
  writeFileSync(file, fixture);
  record(mp, file, { kind: "thread", ids: [POST, C1, C2, C3] });

  await refresh({ http: infoHttp([POST, C2, C3]), manifestPath: mp });

  const after = readFileSync(file, "utf8");
  assert.equal(after.includes("First comment, later deleted."), false);
  assert.equal(after.includes("A nested reply that stays."), true);
});

test("refresh prunes a json report by id", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const file = join(dir, "thread.json");
  writeFileSync(
    file,
    JSON.stringify({
      post: { name: POST },
      comments: [{ name: C1, replies: [] }, { name: C3, replies: [] }],
    }),
  );
  record(mp, file, { kind: "thread", format: "json", ids: [POST, C1, C3] });

  await refresh({ http: infoHttp([POST, C3]), manifestPath: mp });

  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(
    after.comments.map((c) => c.name),
    [C3],
  );
});

test("refresh deletes the whole file when every recorded id is gone", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const file = join(dir, "thread.md");
  writeFileSync(file, "anything");
  record(mp, file, { ids: [C1, C2] });

  const res = await refresh({ http: infoHttp([]), manifestPath: mp });

  assert.deepEqual(res.filesDeleted, [file]);
  assert.equal(existsSync(file), false);
  assert.deepEqual(readManifest(mp).entries, []);
});

test("refresh leaves untouched files alone and records the check", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const file = join(dir, "thread.md");
  const before = renderThread(fixtureThread());
  writeFileSync(file, before);
  record(mp, file, { ids: [POST, C1, C2, C3] });

  const res = await refresh({ http: infoHttp([POST, C1, C2, C3]), manifestPath: mp });

  assert.deepEqual(res.gone, []);
  assert.deepEqual(res.filesRewritten, []);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(readManifest(mp).entries.length, 1);
});

test("refresh ABORTS on an API error and deletes nothing", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const file = join(dir, "thread.md");
  const before = renderThread(fixtureThread());
  writeFileSync(file, before);
  record(mp, file, { ids: [POST, C1, C2, C3] });

  await assert.rejects(
    () => refresh({ http: infoHttp([], { status: 503 }), manifestPath: mp }),
    /nothing was deleted/,
  );

  // The archive is intact. A throttled API must never read as "user deleted
  // everything".
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(readManifest(mp).entries.length, 1);
});

test("refresh ABORTS on an unrecognised API body and deletes nothing", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const file = join(dir, "thread.md");
  writeFileSync(file, "content");
  record(mp, file, { ids: [C1] });

  await assert.rejects(
    () => refresh({ http: infoHttp([], { badBody: true }), manifestPath: mp }),
    /nothing was deleted/,
  );
  assert.equal(existsSync(file), true);
});

test("refresh drops a manifest entry whose file a user already removed", async () => {
  const dir = tmp();
  const mp = join(dir, "manifest.json");
  const missing = join(dir, "not-there.md");
  writeManifest(mp, {
    version: 1,
    entries: [{ path: missing, format: "markdown", ids: [POST, C1] }],
  });

  const res = await refresh({ http: infoHttp([POST]), manifestPath: mp });
  assert.deepEqual(res.filesMissing, [missing]);
  assert.deepEqual(readManifest(mp).entries, []);
});

test("refresh requires an http client", async () => {
  await assert.rejects(() => refresh({ manifestPath: join(tmp(), "m.json") }), TypeError);
});
