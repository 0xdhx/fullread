// src/report.js — markdown rendering. Pure string building: no fs, no network,
// no clock beyond formatting timestamps it was handed.
//
// One structural note that matters beyond formatting: every renderable item is
// wrapped in a pair of HTML-comment anchors,
//
//     <!-- fullread:begin t1_abc -->  ...  <!-- fullread:end t1_abc -->
//
// which is what makes src/retention.js's refresh() able to excise a single
// deleted comment from an already-written transcript without re-fetching or
// re-rendering the whole thing. They are invisible in rendered markdown.

export const BEGIN_MARK = (id) => `<!-- fullread:begin ${id} -->`;
export const END_MARK = (id) => `<!-- fullread:end ${id} -->`;

// ---------------------------------------------------------------------------
// small formatting helpers
// ---------------------------------------------------------------------------

export function formatTimestamp(createdUtc) {
  if (createdUtc === null || createdUtc === undefined) return "unknown time";
  const n = Number(createdUtc);
  if (!Number.isFinite(n)) return "unknown time";
  // Reddit hands out seconds; tolerate milliseconds from a normalized export.
  const ms = n > 1e11 ? n : n * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "unknown time";
  return d.toISOString().replace(".000Z", "Z");
}

export function permalinkUrl(permalink) {
  if (typeof permalink !== "string" || permalink.length === 0) return null;
  if (/^https?:\/\//i.test(permalink)) return permalink;
  return "https://www.reddit.com" + (permalink.startsWith("/") ? permalink : "/" + permalink);
}

function num(v, fallback = 0) {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function author(item) {
  const a = item && item.author;
  if (typeof a !== "string" || a.length === 0) return "[unknown]";
  return a;
}

function fullname(item) {
  if (!item) return null;
  if (typeof item.name === "string" && item.name.length) return item.name;
  if (typeof item.id === "string" && item.id.length) {
    const kind = item.kind || (item.title !== undefined ? "t3" : "t1");
    return item.id.includes("_") ? item.id : `${kind}_${item.id}`;
  }
  return null;
}

function childrenOf(node) {
  if (!node) return [];
  const raw = node.replies ?? node.children ?? node.comments;
  if (Array.isArray(raw)) return raw;
  // A raw Reddit listing may still be attached; be tolerant.
  if (raw && raw.data && Array.isArray(raw.data.children)) {
    return raw.data.children.map((c) => (c && c.data ? c.data : c));
  }
  return [];
}

function indentBlock(text, depth) {
  if (depth <= 0) return text;
  const pad = "> ".repeat(depth);
  return text
    .split("\n")
    .map((line) => (line.length ? pad + line : pad.trimEnd()))
    .join("\n");
}

function bodyText(item) {
  const b = item.body ?? item.selftext ?? "";
  return typeof b === "string" ? b.trimEnd() : "";
}

// ---------------------------------------------------------------------------
// completeness disclosure — the project's whole point, so it is never omitted
// ---------------------------------------------------------------------------

export function renderCompleteness(c) {
  if (!c || typeof c !== "object") return "";
  const lines = ["## Completeness", ""];
  lines.push(`- collected: ${num(c.collected)}`);
  lines.push(
    `- expected: ${c.expected === null || c.expected === undefined ? "unknown" : num(c.expected)}`,
  );
  lines.push(`- unresolved: ${num(c.unresolved)}`);
  lines.push(`- complete: ${c.complete ? "yes" : "no"}`);
  if (c.capReached) {
    lines.push("");
    lines.push(
      "> **Reddit listing cap reached.** Reddit stops paginating a listing at " +
        "1000 items; everything above that horizon is unreachable through this " +
        "API and is not included here. This is a disclosed limit of Reddit's, " +
        "not a failure of this read. Use a Reddit account data export " +
        "(`--export`) to go further back.",
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// thread transcript
// ---------------------------------------------------------------------------

function renderPost(post) {
  const id = fullname(post);
  const lines = [];
  if (id) lines.push(BEGIN_MARK(id));
  lines.push(`# ${post.title ?? "(untitled post)"}`);
  lines.push("");

  const meta = [];
  if (post.subreddit) meta.push(`r/${post.subreddit}`);
  meta.push(`u/${author(post)}`);
  meta.push(`score ${num(post.score)}`);
  meta.push(formatTimestamp(post.created_utc));
  const url = permalinkUrl(post.permalink);
  if (url) meta.push(`[permalink](${url})`);
  lines.push(meta.join(" | "));

  const body = bodyText(post);
  if (body) {
    lines.push("");
    lines.push(body);
  }
  if (id) lines.push(END_MARK(id));
  return lines.join("\n");
}

function renderComment(comment, depth) {
  const id = fullname(comment);
  const inner = [];

  const meta = [
    `**u/${author(comment)}**`,
    `score ${num(comment.score)}`,
    formatTimestamp(comment.created_utc),
  ];
  const url = permalinkUrl(comment.permalink);
  if (url) meta.push(`[permalink](${url})`);
  inner.push(meta.join(" | "));

  const body = bodyText(comment);
  if (body) {
    inner.push("");
    inner.push(body);
  }

  const block = indentBlock(inner.join("\n"), depth);
  const out = [];
  if (id) out.push(BEGIN_MARK(id));
  out.push(block);
  if (id) out.push(END_MARK(id));
  return out.join("\n");
}

function walkComments(nodes, depth, out) {
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    out.push(renderComment(node, depth));
    walkComments(childrenOf(node), depth + 1, out);
  }
}

/**
 * Render a full thread transcript: the post, then every comment in tree order.
 *
 * @param {object}   o
 * @param {object}   o.post
 * @param {object[]} o.comments      tree (children under `replies`)
 * @param {object}  [o.completeness]
 * @returns {string} markdown
 */
export function renderThread({ post, comments = [], completeness = null } = {}) {
  if (!post || typeof post !== "object") {
    throw new TypeError("renderThread requires a post");
  }
  const parts = [renderPost(post)];

  const rendered = [];
  walkComments(Array.isArray(comments) ? comments : [], 0, rendered);

  parts.push("");
  parts.push(`## Comments (${rendered.length})`);
  if (rendered.length === 0) {
    parts.push("");
    parts.push("_No comments._");
  } else {
    for (const block of rendered) {
      parts.push("");
      parts.push(block);
    }
  }

  const c = renderCompleteness(completeness);
  if (c) {
    parts.push("");
    parts.push(c);
  }
  return parts.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// account audit
// ---------------------------------------------------------------------------
// src/analyze.js is written by another agent and the contract fixes only the
// function names, not the exact return shapes. These normalizers accept the
// plausible shapes (array of rows, object keyed by subreddit, Map) so a shape
// choice upstream cannot break rendering.

function toRows(value, keyName) {
  if (!value) return [];
  if (value instanceof Map) {
    return [...value.entries()].map(([k, v]) =>
      v && typeof v === "object" ? { [keyName]: k, ...v } : { [keyName]: k, count: v },
    );
  }
  if (Array.isArray(value)) return value.filter((r) => r && typeof r === "object");
  if (typeof value === "object") {
    return Object.entries(value).map(([k, v]) =>
      v && typeof v === "object" ? { [keyName]: k, ...v } : { [keyName]: k, count: v },
    );
  }
  return [];
}

function rowCount(row) {
  return num(row.count ?? row.total ?? row.items ?? row.n, 0);
}

export function renderFootprint(footprint) {
  // analyze.footprint() returns a wrapper:
  //   { total, comments, submissions, first, last, subreddits: [ {subreddit, count, comments, submissions, first, last, score}, ... ] }
  // A bare array or a plain map is also accepted so this stays renderable if
  // that shape ever changes.
  const wrapper =
    footprint && !Array.isArray(footprint) && Array.isArray(footprint.subreddits)
      ? footprint
      : null;
  const source = wrapper ? wrapper.subreddits : footprint;

  const rows = toRows(source, "subreddit").map((r) => ({
    subreddit: r.subreddit ?? r.name ?? r.key ?? "(unknown)",
    count: rowCount(r),
    comments: typeof r.comments === "number" ? r.comments : null,
    submissions: typeof r.submissions === "number" ? r.submissions : null,
    first: r.first ?? r.firstActivity ?? r.first_seen ?? null,
    last: r.last ?? r.lastActivity ?? r.last_seen ?? null,
  }));
  rows.sort((a, b) => b.count - a.count || String(a.subreddit).localeCompare(String(b.subreddit)));

  const lines = ["## Footprint", ""];
  if (rows.length === 0) {
    lines.push("_No activity recorded._");
    return lines.join("\n");
  }

  const total = wrapper && typeof wrapper.total === "number"
    ? wrapper.total
    : rows.reduce((s, r) => s + r.count, 0);
  let summary =
    `${total} item${total === 1 ? "" : "s"} across ` +
    `${rows.length} subreddit${rows.length === 1 ? "" : "s"}.`;
  if (wrapper && (typeof wrapper.comments === "number" || typeof wrapper.submissions === "number")) {
    summary += ` ${num(wrapper.comments)} comments, ${num(wrapper.submissions)} submissions.`;
  }
  if (wrapper && wrapper.first !== null && wrapper.first !== undefined) {
    summary += ` Active ${formatTimestamp(wrapper.first)} to ${formatTimestamp(wrapper.last)}.`;
  }
  lines.push(summary);
  lines.push("");

  const split = rows.some((r) => r.comments !== null || r.submissions !== null);
  if (split) {
    lines.push("| Subreddit | Items | Comments | Submissions | First | Last |");
    lines.push("| --- | ---: | ---: | ---: | --- | --- |");
    for (const r of rows) {
      lines.push(
        `| r/${r.subreddit} | ${r.count} | ${num(r.comments)} | ${num(r.submissions)} | ` +
          `${formatTimestamp(r.first)} | ${formatTimestamp(r.last)} |`,
      );
    }
  } else {
    lines.push("| Subreddit | Items | First | Last |");
    lines.push("| --- | ---: | --- | --- |");
    for (const r of rows) {
      lines.push(
        `| r/${r.subreddit} | ${r.count} | ${formatTimestamp(r.first)} | ${formatTimestamp(r.last)} |`,
      );
    }
  }
  return lines.join("\n");
}

function normalizeParticipation(participation) {
  // analyze.participationMap() returns
  //   { years:[], subreddits:[], counts: { <subreddit>: { <year>: n } }, total, undated }
  // i.e. the nesting is SUBREDDIT then YEAR. A year-outer nesting and a flat
  // row list are also accepted; the orientation is detected from the keys
  // rather than assumed, because getting it backwards renders a silently empty
  // table instead of failing.
  const cells = new Map(); // "year sub" -> count
  const years = new Set();
  const subs = new Set();
  const add = (year, sub, count) => {
    const y = String(year);
    const s = String(sub);
    years.add(y);
    subs.add(s);
    const key = y + " " + s;
    cells.set(key, (cells.get(key) || 0) + num(count));
  };

  const empty = { years: [], subs: [], cells, undated: 0 };
  if (!participation) return empty;

  if (Array.isArray(participation)) {
    for (const row of participation) {
      if (!row || typeof row !== "object") continue;
      add(row.year ?? row.y, row.subreddit ?? row.sub ?? row.name, rowCount(row));
    }
    return { years: [...years].sort(), subs: [...subs].sort(), cells, undated: 0 };
  }

  const src =
    participation.counts && typeof participation.counts === "object"
      ? participation.counts
      : participation.matrix && typeof participation.matrix === "object"
        ? participation.matrix
        : participation;

  const outerKeys = Object.keys(src).filter((k) => src[k] && typeof src[k] === "object");
  if (outerKeys.length === 0) return empty;
  const outerIsYear = outerKeys.every((k) => /^\d{4}$/.test(String(k)));

  for (const outer of outerKeys) {
    for (const [inner, n] of Object.entries(src[outer])) {
      if (outerIsYear) add(outer, inner, n);
      else add(inner, outer, n); // subreddit-outer: the real shape
    }
  }
  return {
    years: [...years].sort(),
    subs: [...subs].sort(),
    cells,
    undated: num(participation.undated, 0),
  };
}

export function renderParticipation(participation) {
  const { years, subs, cells, undated } = normalizeParticipation(participation);
  const lines = ["## Participation map", ""];
  if (years.length === 0 || subs.length === 0) {
    lines.push("_Not enough activity to build a year-by-subreddit map._");
    return lines.join("\n");
  }
  lines.push("Items per year, by subreddit.");
  if (undated > 0) {
    lines.push("");
    lines.push(
      `_${undated} item${undated === 1 ? "" : "s"} carried no timestamp and ` +
        "could not be placed in a year; they are excluded from this table._",
    );
  }
  lines.push("");
  lines.push("| Subreddit | " + years.join(" | ") + " |");
  lines.push("| --- |" + years.map(() => " ---: |").join(""));
  for (const sub of subs) {
    const row = years.map((y) => {
      const v = cells.get(y + " " + sub);
      return v ? String(v) : "-";
    });
    lines.push(`| r/${sub} | ` + row.join(" | ") + " |");
  }
  return lines.join("\n");
}

export function renderRepliesVsScore(repliesVsScore) {
  // analyze.repliesVsScore() uses `replies: null` for UNKNOWN (the thread was
  // never fetched), which is not the same as zero replies. Rendering an unknown
  // as 0 would be exactly the "partial data labelled as whole" this project
  // exists to refuse, so unknowns are shown as unknown and kept out of totals.
  const rows = toRows(repliesVsScore, "id").map((r) => ({
    id: r.id ?? r.name ?? r.key ?? "(unknown)",
    subreddit: r.subreddit ?? null,
    replies: typeof r.replies === "number" && Number.isFinite(r.replies) ? r.replies : null,
    score: typeof r.score === "number" && Number.isFinite(r.score) ? r.score : null,
    permalink: r.permalink ?? null,
  }));

  const lines = ["## Replies vs score", ""];
  if (rows.length === 0) {
    lines.push("_Not collected. Re-run with `--with-replies` to fetch reply counts._");
    return lines.join("\n");
  }

  const known = rows.filter((r) => r.replies !== null);
  if (known.length === 0) {
    lines.push("_Reply counts were not collected. Re-run with `--with-replies`._");
    return lines.join("\n");
  }

  rows.sort((a, b) => {
    const ar = a.replies === null ? -1 : a.replies;
    const br = b.replies === null ? -1 : b.replies;
    return br - ar || num(b.score) - num(a.score);
  });

  const totReplies = known.reduce((s, r) => s + r.replies, 0);
  const unknown = rows.length - known.length;
  let summary =
    `${known.length} item${known.length === 1 ? "" : "s"} with a known reply count, ` +
    `${totReplies} direct repl${totReplies === 1 ? "y" : "ies"} in total.`;
  if (unknown > 0) {
    summary += ` ${unknown} item${unknown === 1 ? "" : "s"} had no reply count available.`;
  }
  lines.push(summary);
  lines.push("");
  lines.push("| Item | Subreddit | Replies | Score |");
  lines.push("| --- | --- | ---: | ---: |");
  for (const r of rows) {
    const url = permalinkUrl(r.permalink);
    const label = url ? `[${r.id}](${url})` : r.id;
    lines.push(
      `| ${label} | ${r.subreddit ? "r/" + r.subreddit : "none"} | ` +
        `${r.replies === null ? "unknown" : r.replies} | ` +
        `${r.score === null ? "unknown" : r.score} |`,
    );
  }
  return lines.join("\n");
}

/**
 * Render the account audit.
 *
 * @param {object}  o
 * @param {string}  o.username
 * @param {*}      [o.footprint]        from analyze.footprint()
 * @param {*}      [o.participation]    from analyze.participationMap()
 * @param {*}      [o.repliesVsScore]   from analyze.repliesVsScore(); null when not requested
 * @param {object} [o.completeness]
 * @param {object} [o.counts]           { comments, submissions, fromExport }
 * @returns {string} markdown
 */
export function renderAudit({
  username,
  footprint = null,
  participation = null,
  repliesVsScore = null,
  completeness = null,
  counts = null,
} = {}) {
  if (typeof username !== "string" || username.length === 0) {
    throw new TypeError("renderAudit requires the authorizing account's username");
  }
  const parts = [];
  parts.push(`# Account audit: u/${username}`);
  parts.push("");
  parts.push(
    "_This is the account that authorized fullread. The tool has no code path " +
      "for reading anyone else's history._",
  );

  if (counts && typeof counts === "object") {
    const bits = [];
    if (counts.comments !== undefined) bits.push(`${num(counts.comments)} comments`);
    if (counts.submissions !== undefined) bits.push(`${num(counts.submissions)} submissions`);
    if (counts.fromExport) bits.push(`${num(counts.fromExport)} items from a data export`);
    if (bits.length) {
      parts.push("");
      parts.push(bits.join(", "));
    }
  }

  parts.push("");
  parts.push(renderFootprint(footprint));
  parts.push("");
  parts.push(renderParticipation(participation));
  if (repliesVsScore !== null && repliesVsScore !== undefined) {
    parts.push("");
    parts.push(renderRepliesVsScore(repliesVsScore));
  }

  const c = renderCompleteness(completeness);
  if (c) {
    parts.push("");
    parts.push(c);
  }
  return parts.join("\n") + "\n";
}
