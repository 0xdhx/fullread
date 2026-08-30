import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { auditAccount, uniqueThreadIds, flattenThread } from '../src/me.js';

/* --------------------------------------------------------------------------
 * src/paginate.js is owned by another module. These tests inject a faithful
 * local stand-in through the `deps` seam so the suite never depends on that
 * file's presence, and never touches the network. One test at the bottom runs
 * against the real module when it exists.
 * ----------------------------------------------------------------------- */

function reconcile({ collected, expected, unresolved, capReached }) {
  const complete = !capReached
    && (unresolved ?? 0) === 0
    && (expected === null || expected === undefined || collected >= expected);
  return {
    collected,
    expected: expected ?? null,
    capReached: Boolean(capReached),
    unresolved: unresolved ?? 0,
    complete,
  };
}

async function paginateListing({ http, path, query = {}, cap = 1000 }) {
  const items = [];
  let after = null;
  let capReached = false;

  for (;;) {
    const res = await http.request(path, {
      method: 'GET',
      query: { ...query, limit: 100, ...(after === null ? {} : { after }) },
    });
    if (!res || res.status !== 200) throw new Error(`listing ${path} failed`);
    for (const child of res.json?.data?.children ?? []) {
      if (items.length >= cap) break;
      items.push(child);
    }
    after = res.json?.data?.after ?? null;
    if (items.length >= cap) {
      capReached = after !== null;
      break;
    }
    if (after === null) break;
  }

  return {
    items,
    completeness: reconcile({ collected: items.length, expected: null, unresolved: 0, capReached }),
  };
}

const deps = { paginateListing, reconcile };

/* ------------------------------- fakes -------------------------------- */

const ME = 'testuser_alpha';

/** A listing endpoint served as pages of `size`, cursor-walked by `after`. */
function pagedListing(items, size = 100) {
  const pages = [];
  for (let i = 0; i < items.length; i += size) pages.push(items.slice(i, i + size));
  if (pages.length === 0) pages.push([]);
  return (after) => {
    const index = after === undefined || after === null ? 0 : Number(after.slice(1));
    const page = pages[index] ?? [];
    const last = index >= pages.length - 1;
    return { status: 200, json: { data: { children: page, after: last ? null : `p${index + 1}` } } };
  };
}

function comment({ id, link, sub = 'testsubalpha', score = 1, created = 1600000000 }) {
  return {
    kind: 't1',
    data: {
      id, name: `t1_${id}`, link_id: `t3_${link}`, parent_id: `t3_${link}`,
      subreddit: sub, score, created_utc: created, body: `body of ${id}`,
    },
  };
}

function submission({ id, sub = 'testsubalpha', score = 5, created = 1600000000 }) {
  return {
    kind: 't3',
    data: { id, name: `t3_${id}`, subreddit: sub, score, created_utc: created, title: `title of ${id}` },
  };
}

/** A /comments/<id> response: flat top-level replies, optional `more` node. */
function threadResponse({ link, comments, more = 0 }) {
  const children = comments.map((c) => ({
    kind: 't1',
    data: { id: c.id, name: `t1_${c.id}`, parent_id: c.parent, link_id: `t3_${link}`, body: '' },
  }));
  if (more > 0) {
    children.push({ kind: 'more', data: { children: Array.from({ length: more }, (_, i) => `m${i}`) } });
  }
  return [
    { kind: 'Listing', data: { children: [{ kind: 't3', data: { id: link, name: `t3_${link}` } }] } },
    { kind: 'Listing', data: { children } },
  ];
}

function makeHttp({ meName = ME, meStatus = 200, listings = {}, threads = {} } = {}) {
  const log = [];
  return {
    log,
    paths: () => log.filter((e) => e.kind === 'request').map((e) => e.path),
    async request(path, options = {}) {
      log.push({ kind: 'request', path, options });
      if (path === '/api/v1/me') {
        return meStatus === 200
          ? { status: 200, json: { name: meName } }
          : { status: meStatus, json: {} };
      }
      if (listings[path]) return listings[path](options.query?.after ?? null);
      const threadMatch = /^\/comments\/(.+)$/.exec(path);
      if (threadMatch && threads[threadMatch[1]]) {
        return { status: 200, json: threads[threadMatch[1]] };
      }
      throw new Error(`unexpected request to ${path}`);
    },
  };
}

const OWN_LISTINGS = {
  [`/user/${ME}/comments`]: pagedListing([
    comment({ id: 'c001', link: 'p001' }),
    comment({ id: 'c002', link: 'p001' }),
    comment({ id: 'c003', link: 'p002', sub: 'testsubbeta' }),
  ]),
  [`/user/${ME}/submitted`]: pagedListing([submission({ id: 'p001' })]),
};

const OWN_THREADS = {
  p001: threadResponse({
    link: 'p001',
    comments: [
      { id: 'r1', parent: 't1_c001' },
      { id: 'r2', parent: 't1_c001' },
      { id: 'r3', parent: 't3_p001' },
    ],
  }),
  p002: threadResponse({ link: 'p002', comments: [{ id: 'r4', parent: 't1_c003' }] }),
};

/* ============================ THE PROPERTY ============================= */

test('the account comes from the token: only /api/v1/me-derived /user/ paths are requested', async () => {
  const http = makeHttp({ listings: OWN_LISTINGS, threads: OWN_THREADS });

  const result = await auditAccount({ http, withReplies: true, deps });

  assert.equal(result.username, ME);

  const paths = http.paths();
  assert.equal(paths[0], '/api/v1/me', 'the account must be resolved before anything else');

  const userPaths = paths.filter((p) => p.startsWith('/user/'));
  assert.deepEqual([...new Set(userPaths)], [
    `/user/${ME}/comments`,
    `/user/${ME}/submitted`,
  ]);

  // Every /user/ path segment is exactly the name /api/v1/me returned.
  for (const path of userPaths) {
    const who = path.split('/')[2];
    assert.equal(who, ME, `requested another account's history at ${path}`);
  }

  // Nothing outside the own-account listings and the threads those comments
  // point at was ever requested.
  for (const path of paths) {
    assert.ok(
      path === '/api/v1/me'
        || path === `/user/${ME}/comments`
        || path === `/user/${ME}/submitted`
        || /^\/comments\/p00[12]$/.test(path),
      `unexpected request path ${path}`
    );
  }
});

test('auditAccount rejects every attempt to name an account, before any request', async () => {
  const attempts = [
    'username', 'user', 'name', 'account', 'u', 'who', 'target',
    'forUser', 'for_user', 'as', 'asUser', 'redditor',
  ];

  for (const key of attempts) {
    const http = makeHttp({ listings: OWN_LISTINGS });
    await assert.rejects(
      () => auditAccount({ http, deps, [key]: 'someone_else' }),
      (err) => err instanceof TypeError && /GET \/api\/v1\/me/.test(err.message),
      `passing "${key}" must be rejected`
    );
    assert.equal(http.log.length, 0, `passing "${key}" must not reach the network`);
  }

  // Even present-but-undefined is a rejection: silently ignoring it would let
  // a caller believe it had targeted someone.
  const http = makeHttp({ listings: OWN_LISTINGS });
  await assert.rejects(() => auditAccount({ http, deps, username: undefined }), TypeError);
  assert.equal(http.log.length, 0);
});

test('a positional argument cannot redirect the audit', async () => {
  const http = makeHttp({ listings: OWN_LISTINGS });

  const result = await auditAccount({ http, deps }, 'someone_else');

  assert.equal(result.username, ME);
  for (const path of http.paths()) {
    assert.ok(!path.includes('someone_else'), `leaked a foreign name into ${path}`);
  }
});

test('a hostile /api/v1/me name cannot escape the /user/ path', async () => {
  for (const meName of ['../../user/someone_else', 'a/b', 'someone else', '']) {
    const http = makeHttp({ meName, listings: OWN_LISTINGS });
    await assert.rejects(() => auditAccount({ http, deps }), /no usable username/);
    assert.deepEqual(http.paths(), ['/api/v1/me'], 'must stop at the identity call');
  }
});

test('a failed /api/v1/me stops the audit rather than guessing an account', async () => {
  const http = makeHttp({ meStatus: 401, listings: OWN_LISTINGS });
  await assert.rejects(() => auditAccount({ http, deps }), /status 401/);
  assert.deepEqual(http.paths(), ['/api/v1/me']);
});

/* ============================ cost callback ============================ */

test('onCost is called with UNIQUE parent threads, before any thread is fetched', async () => {
  const http = makeHttp({ listings: OWN_LISTINGS, threads: OWN_THREADS });
  const seen = [];

  await auditAccount({
    http,
    withReplies: true,
    deps,
    onCost(estimate) {
      // three comments, two distinct link_ids
      seen.push(estimate);
      assert.equal(
        http.paths().filter((p) => p.startsWith('/comments/')).length,
        0,
        'onCost must be consulted before the costly work begins'
      );
      return true;
    },
  });

  assert.deepEqual(seen, [2], 'estimate must dedupe by link_id, not count comments');
});

test('onCost returning false aborts the reply work but not the audit', async () => {
  const http = makeHttp({ listings: OWN_LISTINGS, threads: OWN_THREADS });

  const result = await auditAccount({ http, withReplies: true, deps, onCost: () => false });

  assert.equal(result.replyCounts, null);
  assert.equal(result.comments.length, 3, 'the history itself is still returned');
  assert.equal(result.completeness.complete, true);
  assert.equal(
    http.paths().filter((p) => p.startsWith('/comments/')).length,
    0,
    'declining the cost must fetch no threads'
  );
});

test('an async onCost is awaited', async () => {
  const http = makeHttp({ listings: OWN_LISTINGS, threads: OWN_THREADS });
  const result = await auditAccount({
    http, withReplies: true, deps,
    onCost: async () => false,
  });
  assert.equal(result.replyCounts, null);
});

test('onCost is not consulted when --with-replies is off, and no threads are read', async () => {
  const http = makeHttp({ listings: OWN_LISTINGS, threads: OWN_THREADS });
  let called = 0;

  const result = await auditAccount({ http, deps, onCost: () => { called += 1; return true; } });

  assert.equal(called, 0);
  assert.equal(result.replyCounts, null);
  assert.equal(http.paths().filter((p) => p.startsWith('/comments/')).length, 0);
});

test('approved reply counting fetches each unique thread once and counts direct children', async () => {
  const http = makeHttp({ listings: OWN_LISTINGS, threads: OWN_THREADS });

  const result = await auditAccount({ http, withReplies: true, deps, onCost: () => true });

  const threadPaths = http.paths().filter((p) => p.startsWith('/comments/'));
  assert.deepEqual(threadPaths, ['/comments/p001', '/comments/p002'],
    'two comments sharing a thread must cost one request');

  assert.deepEqual({ ...result.replyCounts }, {
    c001: 2,   // r1, r2
    c002: 0,   // present with an explicit zero: fetched and genuinely childless
    c003: 1,   // r4
  });
  assert.equal(result.completeness.unresolved, 0);
});

test('unfollowed `more` nodes met while counting replies are disclosed, not swallowed', async () => {
  const http = makeHttp({
    listings: OWN_LISTINGS,
    threads: {
      p001: threadResponse({ link: 'p001', comments: [{ id: 'r1', parent: 't1_c001' }], more: 4 }),
      p002: threadResponse({ link: 'p002', comments: [] }),
    },
  });

  const result = await auditAccount({ http, withReplies: true, deps, onCost: () => true });

  assert.equal(result.completeness.unresolved, 4);
  assert.equal(result.completeness.complete, false);
  assert.equal(result.replyCounts.c001, 1);
});

/* =========================== the 1000 horizon ========================== */

test('hitting Reddit\'s listing cap is a disclosed horizon, not a failure', async () => {
  const many = Array.from({ length: 1200 }, (_, i) =>
    comment({ id: `c${String(i).padStart(4, '0')}`, link: `p${String(i).padStart(4, '0')}` }));

  const http = makeHttp({
    listings: {
      [`/user/${ME}/comments`]: pagedListing(many),
      [`/user/${ME}/submitted`]: pagedListing([submission({ id: 'p001' })]),
    },
  });

  const result = await auditAccount({ http, deps });

  // Success: it resolved, it returned data, and it says where the edge is.
  assert.equal(result.username, ME);
  assert.equal(result.comments.length, 1000, 'stops at the cap, exactly');
  assert.equal(result.completeness.capReached, true);
  assert.equal(result.completeness.collected, 1001);
  assert.equal(result.completeness.complete, false,
    'capped data is never labelled whole');

  // What a caller renders: cap_reached=yes older_history=requires_export
  assert.equal(
    `cap_reached=${result.completeness.capReached ? 'yes' : 'no'}`,
    'cap_reached=yes'
  );
});

test('a short history is complete and says so', async () => {
  const http = makeHttp({ listings: OWN_LISTINGS });
  const result = await auditAccount({ http, deps });

  assert.deepEqual(result.completeness, {
    collected: 4, expected: null, capReached: false, unresolved: 0, complete: true,
  });
  assert.equal(result.submissions.length, 1);
});

/* ============================== helpers =============================== */

test('uniqueThreadIds dedupes by link_id across both listing item shapes', () => {
  const wrapped = [
    comment({ id: 'c1', link: 'p1' }),
    comment({ id: 'c2', link: 'p1' }),
    comment({ id: 'c3', link: 'p2' }),
  ];
  assert.deepEqual(uniqueThreadIds(wrapped), ['p1', 'p2']);

  const bare = wrapped.map((c) => c.data);
  assert.deepEqual(uniqueThreadIds(bare), ['p1', 'p2']);

  assert.deepEqual(uniqueThreadIds([{ kind: 't1', data: { id: 'x' } }]), [],
    'a comment with no link_id yields no thread to fetch');
  assert.deepEqual(uniqueThreadIds(null), []);
});

test('flattenThread walks nested replies and totals `more` children', () => {
  const json = [
    { kind: 'Listing', data: { children: [{ kind: 't3', data: { id: 'p1' } }] } },
    {
      kind: 'Listing',
      data: {
        children: [
          {
            kind: 't1',
            data: {
              id: 'a', parent_id: 't3_p1',
              replies: {
                kind: 'Listing',
                data: {
                  children: [
                    { kind: 't1', data: { id: 'b', parent_id: 't1_a', replies: '' } },
                    { kind: 'more', data: { children: ['x', 'y'] } },
                  ],
                },
              },
            },
          },
          { kind: 'more', data: { children: ['z'] } },
        ],
      },
    },
  ];

  const flat = flattenThread(json);
  assert.deepEqual(flat.comments.map((c) => c.id), ['a', 'b']);
  assert.equal(flat.more, 3);
});

test('auditAccount refuses an http object it cannot use', async () => {
  await assert.rejects(() => auditAccount({ deps }), TypeError);
  await assert.rejects(() => auditAccount({ http: {}, deps }), TypeError);
  await assert.rejects(() => auditAccount(null), TypeError);
  await assert.rejects(() => auditAccount({ http: makeHttp(), deps, onCost: 'yes' }), TypeError);
});

/* ------- integration with the real paginate.js, when it exists -------- */

const paginatePath = fileURLToPath(new URL('../src/paginate.js', import.meta.url));

test('integrates with the real src/paginate.js', { skip: !existsSync(paginatePath) }, async () => {
  const http = makeHttp({ listings: OWN_LISTINGS, threads: OWN_THREADS });

  const result = await auditAccount({ http, withReplies: true, onCost: () => true });

  assert.equal(result.username, ME);
  assert.equal(result.comments.length, 3);
  assert.equal(result.submissions.length, 1);
  assert.equal(result.completeness.capReached, false);
  assert.deepEqual({ ...result.replyCounts }, { c001: 2, c002: 0, c003: 1 });
  for (const path of http.paths().filter((p) => p.startsWith('/user/'))) {
    assert.equal(path.split('/')[2], ME);
  }
});

test('the 1000-item horizon through the real src/paginate.js', { skip: !existsSync(paginatePath) }, async () => {
  const many = Array.from({ length: 1200 }, (_, i) =>
    comment({ id: `c${String(i).padStart(4, '0')}`, link: `p${String(i).padStart(4, '0')}` }));

  const http = makeHttp({
    listings: {
      [`/user/${ME}/comments`]: pagedListing(many),
      [`/user/${ME}/submitted`]: pagedListing([]),
    },
  });

  const result = await auditAccount({ http });

  assert.equal(result.comments.length, 1000);
  assert.equal(result.completeness.capReached, true);
  assert.equal(result.completeness.complete, false);
  assert.ok(result.completeness.unresolved > 0, 'the unfollowed cursor is disclosed');
});
