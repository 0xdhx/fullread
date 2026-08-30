// test/cli.test.js — no network. Every command is driven through main() with
// injected module loaders, so the sibling modules under test elsewhere are
// never imported and no socket is ever opened. Two tests additionally spawn the
// real binary, which is safe because the paths they exercise return before any
// network-capable module is loaded.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LOADERS,
  completenessRefusal,
  main,
  makeOnCost,
  parseThreadId,
  userAgent,
} from "../bin/fullread.js";
import { readManifest } from "../src/retention.js";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(REPO, "bin", "fullread.js");
const CLIENT_ID = "SyNtHeTiC_client_id_0001";

function sink() {
  const chunks = [];
  return {
    write(s) {
      chunks.push(String(s));
      return true;
    },
    get text() {
      return chunks.join("");
    },
  };
}

function tmp() {
  return mkdtempSync(join(tmpdir(), "fullread-cli-"));
}

function io(overrides = {}) {
  const stdout = sink();
  const stderr = sink();
  return {
    stdout,
    stderr,
    stdin: { isTTY: false },
    env: { FULLREAD_CLIENT_ID: CLIENT_ID, ...(overrides.env || {}) },
    load: overrides.load || {},
  };
}

/** A loader that fails the test if the CLI ever reaches for it. */
function forbidden(name) {
  return async () => {
    throw new Error(`the CLI must not load ${name} on this path`);
  };
}

const okAuth = async () => ({
  appOnlyToken: async () => ({ access_token: "synthetic-token", token_type: "bearer" }),
  loadToken: () => ({ access_token: "synthetic-token" }),
  tokenPath: () => "/unused/token.json",
});

const okHttp = async () => ({
  createHttp: () => ({
    async request() {
      throw new Error("the test http client must never be called");
    },
  }),
});

const SYNTHETIC_POST = {
  name: "t3_synth01",
  title: "A synthetic thread",
  author: "example_author_one",
  subreddit: "synthetic",
  score: 10,
  created_utc: 1700000000,
  permalink: "/r/synthetic/comments/synth01/a_synthetic_thread/",
  selftext: "Post body.",
};

const SYNTHETIC_COMMENTS = [
  {
    name: "t1_synthaa",
    author: "example_author_two",
    score: 5,
    created_utc: 1700000100,
    body: "A comment.",
    replies: [],
  },
];

// ---------------------------------------------------------------------------
// 'me' takes no username -- the property the whole tool is built around
// ---------------------------------------------------------------------------

test("'fullread me <username>' is REJECTED with a non-zero exit", async () => {
  const i = io({
    load: {
      me: forbidden("src/me.js"),
      auth: forbidden("src/auth.js"),
      http: forbidden("src/http.js"),
    },
  });

  const code = await main(["me", "some_other_account"], i);

  assert.equal(code, 2);
  assert.match(i.stderr.text, /takes no username/i);
  assert.match(i.stderr.text, /only ever reads the account that authorized it/i);
  assert.equal(i.stdout.text, "");
});

test("'fullread me <username>' is rejected BEFORE any account module is loaded", async () => {
  // The forbidden loaders above would throw; a throw would surface as exit 1,
  // not 2. Exit 2 is therefore proof that nothing was imported.
  let touched = false;
  const i = io({
    load: {
      me: async () => {
        touched = true;
        return { auditAccount: async () => ({}) };
      },
      auth: async () => {
        touched = true;
        return okAuth();
      },
    },
  });

  const code = await main(["me", "another_account"], i);
  assert.equal(code, 2);
  assert.equal(touched, false, "argument validation must precede module loading");
});

test("'fullread me' with extra positionals is rejected however they are spelled", async () => {
  for (const argv of [
    ["me", "u/some_account"],
    ["me", "some_account", "--with-replies"],
    ["me", "--with-replies", "some_account"],
  ]) {
    const i = io({ load: { me: forbidden("src/me.js"), auth: forbidden("src/auth.js") } });
    assert.equal(await main(argv, i), 2, `argv ${JSON.stringify(argv)} should be rejected`);
  }
});

test("the real binary rejects a username argument end to end", () => {
  const r = spawnSync(process.execPath, [BIN, "me", "some_other_account"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /takes no username/i);
  assert.equal(r.stdout, "");
});

test("the source tree contains no username-taking account read", () => {
  // A cheap standing guard on the contract's "no code path anywhere" clause,
  // scoped to the files this agent owns.
  const cli = readFileSync(BIN, "utf8");
  assert.equal(/auditAccount\(\{[^}]*username/s.test(cli), false);
  assert.match(cli, /auditAccount\(\{\s*\n?\s*http,/);
});

// ---------------------------------------------------------------------------
// the completeness gate
// ---------------------------------------------------------------------------

test("completenessRefusal: blocks incomplete, allows complete, allows capReached", () => {
  assert.equal(completenessRefusal({ complete: true, capReached: false }), null);
  // The real reconcile() reports a capped listing as complete:false + capReached:true.
  assert.equal(
    completenessRefusal({ collected: 1000, expected: null, capReached: true, unresolved: 1, complete: false }),
    null,
  );
  assert.match(
    completenessRefusal({ collected: 300, expected: 412, capReached: false, unresolved: 7, complete: false }),
    /incomplete read/,
  );
  assert.match(completenessRefusal(null), /no completeness result/);
});

test("'fullread thread' EXITS NON-ZERO and writes NOTHING on incomplete data", async () => {
  const dir = tmp();
  const out = join(dir, "thread.md");
  const i = io({
    env: { XDG_DATA_HOME: dir },
    load: {
      auth: okAuth,
      http: okHttp,
      thread: async () => ({
        readThread: async () => ({
          post: SYNTHETIC_POST,
          comments: SYNTHETIC_COMMENTS,
          completeness: {
            collected: 300,
            expected: 412,
            capReached: false,
            unresolved: 7,
            complete: false,
          },
        }),
      }),
    },
  });

  const code = await main(["thread", "synth01", "--out", out], i);

  assert.equal(code, 1);
  assert.equal(existsSync(out), false, "an incomplete read must write nothing");
  assert.match(i.stderr.text, /incomplete read/);
  assert.match(i.stderr.text, /nothing was written/i);
  assert.equal(i.stdout.text, "");
  // Nothing was written, so nothing was tracked either.
  assert.deepEqual(readManifest(join(dir, "fullread", "manifest.json")).entries, []);
});

test("'fullread thread' writes nothing to STDOUT either when incomplete", async () => {
  const i = io({
    env: { XDG_DATA_HOME: tmp() },
    load: {
      auth: okAuth,
      http: okHttp,
      thread: async () => ({
        readThread: async () => ({
          post: SYNTHETIC_POST,
          comments: [],
          completeness: { collected: 1, expected: 9, capReached: false, unresolved: 3, complete: false },
        }),
      }),
    },
  });
  assert.equal(await main(["thread", "synth01"], i), 1);
  assert.equal(i.stdout.text, "");
});

test("'fullread thread' EXITS ZERO and writes the file when capReached", async () => {
  const dir = tmp();
  const out = join(dir, "thread.md");
  const i = io({
    env: { XDG_DATA_HOME: dir },
    load: {
      auth: okAuth,
      http: okHttp,
      thread: async () => ({
        readThread: async () => ({
          post: SYNTHETIC_POST,
          comments: SYNTHETIC_COMMENTS,
          completeness: {
            collected: 1000,
            expected: null,
            capReached: true,
            unresolved: 1,
            complete: false,
          },
        }),
      }),
    },
  });

  const code = await main(["thread", "synth01", "--out", out], i);

  assert.equal(code, 0, "a disclosed cap is a horizon to report, not a failure");
  assert.equal(existsSync(out), true);

  const written = readFileSync(out, "utf8");
  assert.match(written, /A synthetic thread/);
  assert.match(written, /listing cap reached/i);
  assert.match(written, /collected: 1000/);

  const entries = readManifest(join(dir, "fullread", "manifest.json")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path, out);
  assert.deepEqual(entries[0].ids, ["t3_synth01", "t1_synthaa"]);
});

test("'fullread me' exits zero on a capped listing and discloses the horizon", async () => {
  const dir = tmp();
  const out = join(dir, "audit.md");
  const i = io({
    env: { XDG_DATA_HOME: dir },
    load: {
      auth: okAuth,
      http: okHttp,
      me: async () => ({
        auditAccount: async () => ({
          username: "example_account",
          comments: [
            { name: "t1_synthaa", subreddit: "synthetic", score: 5, created_utc: 1700000100 },
          ],
          submissions: [],
          replyCounts: null,
          completeness: {
            collected: 1000,
            expected: null,
            capReached: true,
            unresolved: 1,
            complete: false,
          },
        }),
      }),
      // NOT stubbed: the real src/analyze.js runs, so its actual return shapes
      // have to render. A stub here would only prove report.js agrees with the
      // stub. This caught three live shape mismatches once already:
      // footprint's {total, subreddits:[...]} wrapper, participationMap being
      // keyed subreddit-then-year, and repliesVsScore's null-for-unknown.
    },
  });

  assert.equal(await main(["me", "--out", out], i), 0);
  const written = readFileSync(out, "utf8");
  assert.match(written, /u\/example_account/);
  assert.match(written, /listing cap reached/i);
  assert.match(written, /r\/synthetic/);
  // The footprint and participation tables must have real rows in them, not an
  // empty-state placeholder produced by a silently-misread shape.
  assert.match(written, /\| r\/synthetic \| 1 \|/);
  assert.match(written, /## Participation map/);
  assert.equal(
    written.includes("Not enough activity to build a year-by-subreddit map"),
    false,
    "participationMap output was not read correctly",
  );
  assert.match(written, /\| Subreddit \| 2023 \|/);
});

test("the audit renders the REAL analyze output, replies included, without faking unknowns", async () => {
  const dir = tmp();
  const out = join(dir, "audit.md");
  const i = io({
    env: { XDG_DATA_HOME: dir },
    load: {
      auth: okAuth,
      http: okHttp,
      me: async () => ({
        auditAccount: async ({ onCost }) => {
          if (onCost) await onCost(2);
          return {
            username: "example_account",
            comments: [
              { name: "t1_synthaa", subreddit: "synthetic", score: 5, created_utc: 1700000100 },
              { name: "t1_synthbb", subreddit: "synthetic", score: 2, created_utc: 1700000200 },
              { name: "t1_synthcc", subreddit: "other_synth", score: 9, created_utc: 1600000000 },
            ],
            submissions: [
              {
                name: "t3_synth01",
                title: "A synthetic thread",
                subreddit: "synthetic",
                score: 10,
                created_utc: 1700000000,
              },
            ],
            // Two known counts, one deliberately absent: unknown, not zero.
            replyCounts: { synthaa: 4, synthbb: 0 },
            completeness: {
              collected: 4,
              expected: 4,
              capReached: false,
              unresolved: 0,
              complete: true,
            },
          };
        },
      }),
      // real src/analyze.js
    },
  });

  assert.equal(await main(["me", "--out", out], i), 0);
  const written = readFileSync(out, "utf8");

  // Footprint wrapper read correctly: totals and per-subreddit rows.
  assert.match(written, /4 items across 2 subreddits/);
  assert.match(written, /3 comments, 1 submissions/);
  assert.match(written, /\| r\/synthetic \| 3 \|/);
  assert.match(written, /\| r\/other_synth \| 1 \|/);

  // Participation map: both years present as columns.
  assert.match(written, /\| Subreddit \| 2020 \| 2023 \|/);

  // Replies vs score: 4 known replies, and the item with no count says so.
  assert.match(written, /## Replies vs score/);
  assert.match(written, /4 direct replies in total/);
  assert.match(written, /had no reply count available/);
  assert.match(written, /\| unknown \|/);
});

test("'fullread me' exits non-zero and writes nothing on incomplete data", async () => {
  const dir = tmp();
  const out = join(dir, "audit.md");
  const i = io({
    env: { XDG_DATA_HOME: dir },
    load: {
      auth: okAuth,
      http: okHttp,
      me: async () => ({
        auditAccount: async () => ({
          username: "example_account",
          comments: [],
          submissions: [],
          completeness: { collected: 5, expected: 40, capReached: false, unresolved: 2, complete: false },
        }),
      }),
      analyze: forbidden("src/analyze.js"),
    },
  });

  assert.equal(await main(["me", "--out", out], i), 1);
  assert.equal(existsSync(out), false);
});

// ---------------------------------------------------------------------------
// --with-replies cost confirmation
// ---------------------------------------------------------------------------

test("the onCost callback prints the estimate and AUTO-DECLINES without a TTY", async () => {
  const i = io();
  const onCost = makeOnCost({ ...i, stdin: { isTTY: false } });

  const answer = await onCost(137);

  assert.equal(answer, false);
  assert.match(i.stderr.text, /about 137 additional Reddit API requests/);
  assert.match(i.stderr.text, /not a terminal/i);
  assert.match(i.stderr.text, /Declining/i);
});

test("the onCost callback accepts 'y' on a TTY and declines anything else", async () => {
  for (const [reply, expected] of [
    ["y\n", true],
    ["yes\n", true],
    ["\n", false],
    ["n\n", false],
    ["maybe\n", false],
  ]) {
    const stdin = Readable.from([reply]);
    stdin.isTTY = true;
    const i = io();
    const answer = await makeOnCost({ ...i, stdin })(12);
    assert.equal(answer, expected, `reply ${JSON.stringify(reply)}`);
  }
});

test("'fullread me --with-replies' hands auditAccount an onCost that declines off-TTY", async () => {
  const dir = tmp();
  let seen = null;
  const i = io({
    env: { XDG_DATA_HOME: dir },
    load: {
      auth: okAuth,
      http: okHttp,
      me: async () => ({
        auditAccount: async ({ withReplies, onCost }) => {
          assert.equal(withReplies, true);
          assert.equal(typeof onCost, "function");
          seen = await onCost(240);
          return {
            username: "example_account",
            comments: [],
            submissions: [],
            replyCounts: null,
            completeness: { collected: 0, expected: 0, capReached: false, unresolved: 0, complete: true },
          };
        },
      }),
      analyze: async () => ({
        footprint: () => ({}),
        participationMap: () => ({}),
        repliesVsScore: () => [],
      }),
    },
  });

  assert.equal(await main(["me", "--with-replies"], i), 0);
  assert.equal(seen, false, "a non-interactive run must decline the extra cost");
  assert.match(i.stderr.text, /about 240 additional Reddit API requests/);
});

test("'fullread me' without --with-replies passes no onCost at all", async () => {
  const i = io({
    env: { XDG_DATA_HOME: tmp() },
    load: {
      auth: okAuth,
      http: okHttp,
      me: async () => ({
        auditAccount: async ({ withReplies, onCost }) => {
          assert.equal(withReplies, false);
          assert.equal(onCost, null);
          return {
            username: "example_account",
            comments: [],
            submissions: [],
            replyCounts: null,
            completeness: { collected: 0, expected: 0, capReached: false, unresolved: 0, complete: true },
          };
        },
      }),
      analyze: async () => ({
        footprint: () => ({}),
        participationMap: () => ({}),
        repliesVsScore: () => [],
      }),
    },
  });
  assert.equal(await main(["me"], i), 0);
});

// ---------------------------------------------------------------------------
// purge and refresh through the CLI
// ---------------------------------------------------------------------------

test("'fullread purge' deletes tracked files and reports what went", async () => {
  const dir = tmp();
  const target = join(dir, "kept.md");
  writeFileSync(target, "some transcript\n");

  const { record } = await DEFAULT_LOADERS.retention();
  const mp = join(dir, "fullread", "manifest.json");
  record(mp, target, { kind: "thread", ids: ["t3_synth01"] });

  const i = io({ env: { XDG_DATA_HOME: dir } });
  assert.equal(await main(["purge"], i), 0);

  assert.equal(existsSync(target), false);
  assert.match(i.stdout.text, /deleted 1 file/);
  assert.deepEqual(readManifest(mp).entries, []);
});

test("'fullread refresh' drops content Reddit no longer returns", async () => {
  const dir = tmp();
  const file = join(dir, "thread.md");
  writeFileSync(
    file,
    [
      "<!-- fullread:begin t3_synth01 -->",
      "# A synthetic thread",
      "<!-- fullread:end t3_synth01 -->",
      "<!-- fullread:begin t1_synthaa -->",
      "a comment that gets deleted",
      "<!-- fullread:end t1_synthaa -->",
      "",
    ].join("\n"),
  );

  const { record } = await DEFAULT_LOADERS.retention();
  const mp = join(dir, "fullread", "manifest.json");
  record(mp, file, { kind: "thread", ids: ["t3_synth01", "t1_synthaa"] });

  const i = io({
    env: { XDG_DATA_HOME: dir, FULLREAD_CLIENT_ID: CLIENT_ID },
    load: {
      auth: okAuth,
      http: async () => ({
        createHttp: () => ({
          async request() {
            return {
              status: 200,
              json: {
                data: {
                  children: [
                    { kind: "t3", data: { name: "t3_synth01", author: "example_author_one", selftext: "still here" } },
                  ],
                },
              },
            };
          },
        }),
      }),
    },
  });

  assert.equal(await main(["refresh"], i), 0);
  const after = readFileSync(file, "utf8");
  assert.equal(after.includes("a comment that gets deleted"), false);
  assert.match(after, /A synthetic thread/);
  assert.match(i.stdout.text, /1 no longer returned by Reddit/);
});

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

test("parseThreadId accepts permalinks, share links, bare ids and fullnames", () => {
  assert.equal(
    parseThreadId("https://www.reddit.com/r/synthetic/comments/synth01/a_title/"),
    "synth01",
  );
  assert.equal(parseThreadId("https://old.reddit.com/r/x/comments/synth01/"), "synth01");
  assert.equal(parseThreadId("reddit.com/r/x/comments/synth01/t/"), "synth01");
  assert.equal(parseThreadId("https://redd.it/synth01"), "synth01");
  assert.equal(parseThreadId("synth01"), "synth01");
  assert.equal(parseThreadId("t3_synth01"), "synth01");
  assert.throws(() => parseThreadId("https://example.com/nope"), /could not find a thread id/);
  assert.throws(() => parseThreadId(""), /needs a thread URL or id/);
});

test("usage errors exit 2", async () => {
  const cases = [
    ["thread"], // no id
    ["thread", "a", "b"], // two threads
    ["purge", "extra"],
    ["refresh", "extra"],
    ["nonsense"],
    ["--not-an-option", "thread"],
    ["purge", "--out", "x.md"], // option that does not belong to the command
    ["thread", "synth01", "--with-replies"],
  ];
  for (const argv of cases) {
    const i = io({
      load: {
        auth: forbidden("src/auth.js"),
        http: forbidden("src/http.js"),
        thread: forbidden("src/thread.js"),
        me: forbidden("src/me.js"),
      },
    });
    assert.equal(await main(argv, i), 2, `argv ${JSON.stringify(argv)} should be a usage error`);
  }
});

test("bare invocation prints usage and exits 2; --help exits 0", async () => {
  const bare = io();
  assert.equal(await main([], bare), 2);
  assert.match(bare.stdout.text, /fullread thread <url\|id>/);

  const helped = io();
  assert.equal(await main(["--help"], helped), 0);
  assert.match(helped.stdout.text, /takes no username/i);

  const cmdHelp = io();
  assert.equal(await main(["thread", "--help"], cmdHelp), 0);
});

test("'thread' and 'refresh' require a client id and say so", async () => {
  for (const argv of [["thread", "synth01"], ["refresh"]]) {
    const i = io({ env: { XDG_DATA_HOME: tmp() }, load: { auth: okAuth, http: okHttp } });
    i.env.FULLREAD_CLIENT_ID = undefined;
    delete i.env.FULLREAD_CLIENT_ID;
    const code = await main(argv, i);
    assert.equal(code, 2);
    assert.match(i.stderr.text, /no client id/i);
    assert.match(i.stderr.text, /no client secret/i);
  }
});

test("the User-Agent follows the contract's format", () => {
  const ua = userAgent({ FULLREAD_REDDIT_USER: "example_account" });
  assert.match(ua, /^linux:fullread:v\d+\.\d+\.\d+ \(by \/u\/example_account\)$/);
});

test("the real binary prints usage for --help and exits 0", () => {
  const r = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /fullread purge/);
});
