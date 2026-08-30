# fullread

Complete, verifiable reads of Reddit data.

Two commands over one idea: **if a read is incomplete, you should be told, not
handed a plausible-looking fragment.**

```
fullread thread <url>    read one public thread in full, or fail
fullread me              audit your own account history
```

## Why

Reading a Reddit thread completely is harder than it looks. `more` nodes nest
inside other `more` nodes, `/api/morechildren` caps at 100 children per call,
deep threads truncate at the depth limit, and a naive implementation returns a
tree that looks fine while having silently dropped half the discussion. You
find out later, if ever.

`fullread thread` reconciles what it collected against what the API said should
be there and prints the check:

```
completeness: collected=712 num_comments=714 more_unresolved=0
```

If a `more` node is left unresolved, or a comment's parent never arrived, it
exits non-zero and writes nothing. No output beats a partial thread that looks
complete. A count *surplus* is normal — removed and deleted comments still
count toward `num_comments` — so surpluses are disclosed and pass; deficits with
unresolved nodes fail.

## `fullread me`

Reddit gives you a karma number. It doesn't tell you which of your comments
started conversations rather than collecting agreement, or how your
participation has shifted between communities over the years.

`fullread me` reports:

- **Footprint** — what you've posted and commented, by subreddit and by age.
- **Replies vs. score** — kept apart. Score says people agreed. Replies say you
  started something. Karma collapses both into one number.
- **Participation map** — which communities you're active in, which you've
  drifted from, year over year.

### It can only ever read you

`fullread me` takes no username argument. It resolves the account from
`GET /api/v1/me` — from the token you authorized it with. There is no code path
in this repository that reads another account's history, and a test asserts it.

That's a deliberate design choice rather than a promise in a readme. A tool that
analyzes someone's posting patterns shouldn't be pointable at people who didn't
ask for it, and the way to guarantee that is to make it structurally impossible.

For the same reason there is nothing here about optimizing engagement — no
best-time-to-post, no title patterns, no score prediction. Different tool,
different purpose.

### Reddit's 1000-item horizon

Reddit's listing endpoints cap pagination at roughly **1000 items total**.
There is no date filter and no route to older content. For an account with more
history than that, the API physically cannot show you the rest.

`fullread` does not paper over this:

```
completeness: collected=1000 cap_reached=yes older_history=requires_export
```

To see beyond it, request your account data from Reddit and point `fullread` at
the export:

```
fullread me --export ~/Downloads/reddit_export/
```

Items are tagged by where they came from, so a report always tells you which
part is the API's current view and which part came from your export.

## `--with-replies` costs requests

Reply counts aren't in the listing data — a user-history listing carries your
comments, not their children. Getting them means fetching the threads your
comments live in, so it's opt-in and tells you the price first:

```
$ fullread me --with-replies
This will make ~380 additional requests (unique threads you commented in).
Continue? [y/N]
```

Declines automatically when stdin isn't a terminal.

## Retention

`fullread` keeps a manifest of every file it writes.

```
fullread refresh    re-check recorded content; drop what Reddit no longer returns
fullread purge      delete every file this tool wrote
```

Content that gets deleted on Reddit should stop existing in copies of it. That
requires a mechanism, not a paragraph, which is what `refresh` and the manifest
are for.

## No AI in this repository

`fullread me` is arithmetic — counts, dates, ratios, computed locally. Nothing
is sent anywhere. There is no model integration in this codebase and no
telemetry of any kind.

## Install

```
git clone https://github.com/0xdhx/fullread && cd fullread
npm link
```

Node 20+. No runtime dependencies.

## Auth

Registered as a Reddit **installed app**: a public client id, no client secret.

- `fullread thread` uses app-only (`installed_client`) auth — it only ever
  touches public content.
- `fullread me` uses the authorization-code flow over a loopback redirect, so
  you authorize it against your own account and the token stays on your machine
  at `~/.config/fullread/token.json`.

```
fullread auth --client-id <your app's client id>
```

### Status

**The OAuth code paths in this repository have not been exercised against the
live Reddit API.** Reddit closed self-service Data API registration in November
2025; access now requires an approved application, and that approval is
pending. Everything here is tested against fixtures — the pagination,
completeness, tree reconstruction, cap handling, export merge, and retention
logic all have real tests, and none of them touch the network. The request
shapes are written to Reddit's documented API and have not yet been confirmed
against a live token.

That's stated plainly rather than discovered later.

## Rate limits

Single-thread reads are typically under 10 requests. A `fullread me` run without
`--with-replies` is roughly 20–60. Nothing runs on a schedule, there's no daemon
and no queue, and a failed request fails the run rather than retrying in a loop.

## License

MIT.
