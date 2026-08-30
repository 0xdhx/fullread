# Module contracts (internal build spec — deleted before publish)

Node 20+, ESM (`"type": "module"`), zero runtime dependencies. Test with the
built-in runner: `node --test test/`. No network calls in tests, ever — every
test drives an injected `http` stub.

## Shared: the `http` interface

Every module that talks to Reddit takes an injected `http` object. This is the
only seam tests use.

```js
// http.request(path, { method, query, body, auth }) -> Promise<{ status, json }>
// path is API-root-relative, e.g. "/comments/abc123" or "/api/v1/me"
```

`src/http.js` provides the real implementation (fetch against
`https://oauth.reddit.com`, bearer token, User-Agent header). Tests pass a fake.

## Completeness result — the project's core idea

Every read returns, alongside its data, a `completeness` object:

```js
{
  collected: 412,        // items actually obtained
  expected: 412,         // what the API said should exist; null when unknowable
  capReached: false,     // stopped because Reddit's listing cap was hit
  unresolved: 0,         // "more" nodes or cursors left unfollowed
  complete: true         // collected accounts for everything reachable
}
```

Rule, without exception: **a caller never receives partial data labelled as
whole.** If `complete` is false the command exits non-zero and writes nothing,
except where the incompleteness is Reddit's own hard cap — see `capReached`,
which is a disclosed limit rather than a failure.

## src/paginate.js — the shared kernel

```js
export async function paginateListing({ http, path, query = {}, cap = 1000 })
// Walks `after` cursors with limit=100. Returns:
//   { items, completeness }
// capReached is true when it stops at `cap` with a non-null `after` remaining.
// exhausted (after === null) means genuinely complete.
```

Reddit caps listing pagination at 1000 items total. Treat `cap` as a real
horizon to report, never as an error to hide.

```js
export function reconcile({ collected, expected, unresolved, capReached })
// -> completeness object. Single source of truth for `complete`.
```

## src/thread.js

```js
export async function readThread({ http, id })
// 1. GET /comments/<id>  query { limit: 500, raw_json: 1 }
// 2. Collect every `more` node from the returned tree.
// 3. For each, GET /api/morechildren with { link_id, children: <<=100 comma ids>>,
//    api_type: "json", raw_json: 1 } — recursing, since morechildren responses
//    can themselves contain `more` nodes.
// 4. Rebuild the tree locally, reparenting by parent_id.
// 5. reconcile(): expected = post.num_comments, unresolved = leftover `more`.
//    A comment whose parent is absent from the collected set is also unresolved.
// -> { post, comments /* tree */, completeness }
```

`expected` may legitimately drift from `collected` — removed and deleted
comments still count in `num_comments`. A **surplus** is disclosed and passes; a
**deficit** with unresolved `more` nodes fails. Dedupe by comment id.

## src/me.js

```js
export async function auditAccount({ http, withReplies = false, onCost = null })
// 1. GET /api/v1/me -> username. THE ACCOUNT COMES FROM THE TOKEN.
//    This function takes no username parameter and must never accept one.
// 2. paginateListing for /user/<u>/comments and /user/<u>/submitted
// 3. If withReplies: call onCost(estimatedRequests) first and abort if it
//    returns false. Then fetch each UNIQUE parent thread (dedupe by link_id —
//    several comments often share one thread) and count direct children of
//    each of the user's comments.
// -> { username, comments, submissions, completeness, replyCounts|null }
```

## src/analyze.js

Pure functions over already-fetched items. No I/O, no network, no model calls.

```js
export function footprint(items)        // -> counts + first/last activity per subreddit
export function participationMap(items) // -> year x subreddit activity matrix
export function repliesVsScore(items, replyCounts) // -> per-item { replies, score }
```

## src/export.js

```js
export async function loadExport(dirOrZipPath)
// Reddit's account data export (comments.csv, posts.csv). Normalizes rows into
// the same item shape the API path produces, each tagged { source: "export" }.
export function merge(apiItems, exportItems)
// Union by id. API wins on conflict (it carries current score). Every item
// keeps its `source`, so a report can say which half it came from.
```

The export is how a user sees history older than the 1000-item API horizon.

## src/retention.js

```js
export function record(manifestPath, filePath, meta)  // track a written file
export async function purge(manifestPath)             // delete every tracked file
export async function refresh({ http, manifestPath }) // re-check recorded ids;
//   drop content Reddit no longer returns, rewrite the file, update manifest
```

Manifest lives at `~/.local/share/fullread/manifest.json`. This is the mechanism
behind the retention claim — without it "deletion is honored" is just a label.

## src/auth.js

Reddit **installed app**: a public `client_id`, no client secret, ever.

```js
export async function appOnlyToken({ clientId, deviceId })
// POST https://www.reddit.com/api/v1/access_token
// grant_type=https://oauth.reddit.com/grants/installed_client&device_id=<id>
// HTTP basic: clientId as user, EMPTY password.
// deviceId defaults to "DO_NOT_TRACK_THIS_DEVICE".
export async function userToken({ clientId, port = 8080, scopes = ["identity","history","read"] })
// authorization_code over a loopback redirect http://localhost:<port>/callback:
// start a one-shot local server, print the authorize URL, exchange the code.
export function loadToken(path) / export function saveToken(path, tok)
// ~/.config/fullread/token.json, chmod 0600. Never log a token or a code.
```

## bin/fullread.js

```
fullread thread <url|id> [--out FILE]     app-only; public thread, complete or nothing
fullread me [--with-replies] [--export P] [--out FILE]   user-authorized; own account only
fullread purge                            delete every file this tool wrote
fullread refresh                          re-check recorded content, drop what's gone
fullread auth [--client-id ID]            obtain and store a user token
```

`fullread me` takes no username argument. There must be no code path anywhere in
this repo that reads another account's history — that property is the point, and
a test asserts it.

User-Agent: `linux:fullread:v<version> (by /u/<reddit-username>)`.

## Non-negotiables

- No secrets, tokens, personal data, or real usernames in fixtures or tests.
- No LLM or AI integration anywhere in this repo. `fullread me` computes locally.
- Never silently truncate. Incomplete is an error or a disclosed cap, never a
  quiet shrug.
