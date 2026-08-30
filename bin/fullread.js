#!/usr/bin/env node
// bin/fullread.js — the command line.
//
// Argument parsing is node's built-in util.parseArgs; there are no runtime
// dependencies.
//
// Two structural choices worth knowing about:
//
//  1. main() returns an exit code instead of calling process.exit, and takes an
//     `io` bag (streams, env, module loaders). That is what lets test/cli.test.js
//     drive real command paths with stubbed modules and zero network.
//  2. Sibling modules are loaded lazily, inside the command that needs them, and
//     always AFTER argument validation. `fullread me <username>` is therefore
//     rejected before a single line of account code is even imported.

import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const EXIT_OK = 0;
const EXIT_FAIL = 1; // runtime failure, or a read that came back incomplete
const EXIT_USAGE = 2; // the user asked for something the tool will not do

export const DEFAULT_LOADERS = {
  auth: () => import("../src/auth.js"),
  retention: () => import("../src/retention.js"),
  report: () => import("../src/report.js"),
  http: () => import("../src/http.js"),
  thread: () => import("../src/thread.js"),
  me: () => import("../src/me.js"),
  analyze: () => import("../src/analyze.js"),
  export: () => import("../src/export.js"),
};

const OPTIONS = {
  out: { type: "string" },
  "with-replies": { type: "boolean" },
  export: { type: "string" },
  "client-id": { type: "string" },
  port: { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
};

const COMMAND_OPTIONS = {
  thread: ["out"],
  me: ["out", "with-replies", "export"],
  purge: [],
  refresh: [],
  auth: ["client-id", "port"],
};

const USAGE = `fullread - complete, verifiable reads of Reddit data

Usage:
  fullread thread <url|id> [--out FILE]   read a public thread in full, or fail
  fullread me [--with-replies] [--export PATH] [--out FILE]
                                          audit the authorizing account
  fullread purge                          delete every file this tool wrote
  fullread refresh                        re-check recorded content, drop what is gone
  fullread auth [--client-id ID]          obtain and store a user token

Options:
  --out FILE        write the report here (.md or .json); otherwise stdout
  --with-replies    also count direct replies to your comments (costs requests)
  --export PATH     merge a Reddit account data export directory or zip
  --client-id ID    installed-app client id (or set FULLREAD_CLIENT_ID)
  --port N          loopback port for the auth redirect (default 8080)
  -h, --help        this text
  --version         print the version

Notes:
  'fullread me' takes no username. This tool only ever reads the account that
  authorized it; there is no code path for reading anyone else's history.

  A read that came back incomplete exits non-zero and writes nothing. The one
  exception is Reddit's own 1000-item listing cap, which is reported as a
  disclosed horizon rather than treated as a failure.
`;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

class UsageError extends Error {}

function pkg() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(resolvePath(here, "..", "package.json"), "utf8"));
  } catch {
    return { version: "0.0.0" };
  }
}

export function userAgent(env = process.env) {
  const version = pkg().version || "0.0.0";
  const who = env.FULLREAD_REDDIT_USER || "fullread";
  return `linux:fullread:v${version} (by /u/${who})`;
}

/** Accepts a full permalink, a share link, a bare id, or a t3_ fullname. */
export function parseThreadId(input) {
  if (typeof input !== "string" || input.trim() === "") {
    throw new UsageError("fullread thread needs a thread URL or id");
  }
  const raw = input.trim();

  if (!raw.includes("/") && !raw.includes(".")) {
    const bare = raw.startsWith("t3_") ? raw.slice(3) : raw;
    if (/^[a-z0-9]{4,12}$/i.test(bare)) return bare;
    throw new UsageError(`'${input}' is not a recognisable thread id`);
  }

  let url;
  try {
    url = new URL(raw.includes("://") ? raw : "https://" + raw);
  } catch {
    throw new UsageError(`'${input}' is not a recognisable thread URL or id`);
  }

  const comments = url.pathname.match(/\/comments\/([a-z0-9]+)/i);
  if (comments) return comments[1];

  if (/(^|\.)redd\.it$/i.test(url.hostname)) {
    const seg = url.pathname.split("/").filter(Boolean)[0];
    if (seg && /^[a-z0-9]{4,12}$/i.test(seg)) return seg;
  }

  throw new UsageError(`could not find a thread id in '${input}'`);
}

/**
 * The completeness gate. Returns null when it is safe to write, otherwise the
 * reason the command must abort.
 */
export function completenessRefusal(c) {
  if (!c || typeof c !== "object") {
    return "the read returned no completeness result, so nothing can be vouched for. Nothing was written.";
  }
  if (c.complete) return null;
  if (c.capReached) return null; // a disclosed horizon, not a failure
  const expected = c.expected === null || c.expected === undefined ? "unknown" : c.expected;
  return (
    `incomplete read: collected ${c.collected ?? 0} of ${expected}, ` +
    `${c.unresolved ?? 0} unresolved. fullread will not hand you a partial ` +
    `result labelled as whole, so nothing was written.`
  );
}

function resolveHttpFactory(mod) {
  for (const key of ["createHttp", "makeHttp", "createHttpClient", "createClient", "default"]) {
    if (typeof mod[key] === "function") return mod[key];
  }
  throw new Error("src/http.js does not export a recognised client factory (expected createHttp)");
}

function writeOut(path, text) {
  mkdirSync(dirname(resolvePath(path)), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
  return resolvePath(path);
}

function isJsonPath(p) {
  return typeof p === "string" && p.toLowerCase().endsWith(".json");
}

function clientIdFrom(values, env) {
  const id = values["client-id"] || env.FULLREAD_CLIENT_ID;
  if (!id) {
    throw new UsageError(
      "no client id. Pass --client-id ID or set FULLREAD_CLIENT_ID. " +
        "This is an installed app: the client id is public and there is no client secret.",
    );
  }
  return id;
}

/**
 * --with-replies cost confirmation. Prints the estimate, then asks. When stdin
 * is not a TTY there is nobody to ask, so it declines rather than silently
 * spending a few hundred requests on someone's behalf.
 */
export function makeOnCost(io) {
  return async (estimatedRequests) => {
    const n = Number(estimatedRequests);
    const shown = Number.isFinite(n) ? n : 0;
    io.stderr.write(
      `--with-replies needs about ${shown} additional Reddit API ` +
        `request${shown === 1 ? "" : "s"} to fetch each unique parent thread.\n`,
    );
    if (!io.stdin || !io.stdin.isTTY) {
      io.stderr.write(
        "stdin is not a terminal, so there is nobody to confirm with. Declining.\n" +
          "Re-run in an interactive terminal to collect reply counts.\n",
      );
      return false;
    }
    const rl = createInterface({ input: io.stdin, output: io.stderr });
    try {
      const answer = await rl.question("Proceed? [y/N] ");
      return /^y(es)?$/i.test(String(answer).trim());
    } finally {
      rl.close();
    }
  };
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

async function cmdThread({ values, positionals, io, load }) {
  const id = parseThreadId(positionals[0]);
  const clientId = clientIdFrom(values, io.env);

  const { appOnlyToken } = await load.auth();
  const tok = await appOnlyToken({ clientId, userAgent: userAgent(io.env) });

  const httpMod = await load.http();
  const http = resolveHttpFactory(httpMod)({
    token: tok.access_token,
    accessToken: tok.access_token,
    userAgent: userAgent(io.env),
  });

  const { readThread } = await load.thread();
  const result = await readThread({ http, id });

  const refusal = completenessRefusal(result && result.completeness);
  if (refusal) {
    io.stderr.write(`fullread thread ${id}: ${refusal}\n`);
    return EXIT_FAIL;
  }

  let text;
  if (isJsonPath(values.out)) {
    text = JSON.stringify(result, null, 2) + "\n";
  } else {
    const { renderThread } = await load.report();
    text = renderThread({
      post: result.post,
      comments: result.comments,
      completeness: result.completeness,
    });
  }

  if (!values.out) {
    io.stdout.write(text);
    return EXIT_OK;
  }

  const written = writeOut(values.out, text);
  const { record, manifestPath } = await load.retention();
  record(manifestPath(io.env), written, {
    kind: "thread",
    format: isJsonPath(values.out) ? "json" : "markdown",
    ids: collectThreadIds(result),
    threadId: id,
  });
  io.stderr.write(`wrote ${written}\n`);
  return EXIT_OK;
}

function collectThreadIds(result) {
  const ids = [];
  const push = (node) => {
    if (!node || typeof node !== "object") return;
    const fn =
      typeof node.name === "string" && node.name
        ? node.name
        : typeof node.id === "string" && node.id.includes("_")
          ? node.id
          : null;
    if (fn && !ids.includes(fn)) ids.push(fn);
    const kids = node.replies ?? node.children;
    if (Array.isArray(kids)) kids.forEach(push);
  };
  push(result && result.post);
  if (Array.isArray(result && result.comments)) result.comments.forEach(push);
  return ids;
}

async function cmdMe({ values, positionals, io, load }) {
  // Deliberately the first thing that happens, before any module that could
  // read an account is even imported.
  if (positionals.length > 0) {
    io.stderr.write(
      `fullread me takes no username argument (got '${positionals[0]}').\n` +
        "This tool only ever reads the account that authorized it - the account " +
        "comes from the token, never from an argument. There is no code path in " +
        "fullread for reading anyone else's history, and that is the point.\n" +
        "Run 'fullread auth' to authorize an account, then 'fullread me'.\n",
    );
    return EXIT_USAGE;
  }

  const { loadToken, tokenPath } = await load.auth();
  const tok = loadToken(tokenPath(io.env));
  if (!tok || !tok.access_token) {
    io.stderr.write("no stored token. Run 'fullread auth --client-id ID' first.\n");
    return EXIT_FAIL;
  }

  const httpMod = await load.http();
  const http = resolveHttpFactory(httpMod)({
    token: tok.access_token,
    accessToken: tok.access_token,
    userAgent: userAgent(io.env),
  });

  const { auditAccount } = await load.me();
  const result = await auditAccount({
    http,
    withReplies: Boolean(values["with-replies"]),
    onCost: values["with-replies"] ? makeOnCost(io) : null,
  });

  const refusal = completenessRefusal(result && result.completeness);
  if (refusal) {
    io.stderr.write(`fullread me: ${refusal}\n`);
    return EXIT_FAIL;
  }

  const comments = Array.isArray(result.comments) ? result.comments : [];
  const submissions = Array.isArray(result.submissions) ? result.submissions : [];
  let items = [...comments, ...submissions];
  let fromExport = 0;

  if (values.export) {
    const exportMod = await load.export();
    const exportItems = await exportMod.loadExport(values.export);
    const list = Array.isArray(exportItems) ? exportItems : exportItems && exportItems.items;
    fromExport = Array.isArray(list) ? list.length : 0;
    items = exportMod.merge(items, Array.isArray(list) ? list : []);
  }

  const analyze = await load.analyze();
  const replyCounts = result.replyCounts ?? null;

  const payload = {
    username: result.username,
    footprint: analyze.footprint(items),
    participation: analyze.participationMap(items),
    repliesVsScore: replyCounts ? analyze.repliesVsScore(items, replyCounts) : null,
    completeness: result.completeness,
    counts: { comments: comments.length, submissions: submissions.length, fromExport },
  };

  let text;
  if (isJsonPath(values.out)) {
    text = JSON.stringify(payload, null, 2) + "\n";
  } else {
    const { renderAudit } = await load.report();
    text = renderAudit(payload);
  }

  if (!values.out) {
    io.stdout.write(text);
    return EXIT_OK;
  }

  const written = writeOut(values.out, text);
  const { record, manifestPath } = await load.retention();
  record(manifestPath(io.env), written, {
    kind: "audit",
    format: isJsonPath(values.out) ? "json" : "markdown",
    ids: items
      .map((i) => (i && typeof i.name === "string" ? i.name : null))
      .filter((v) => typeof v === "string"),
  });
  io.stderr.write(`wrote ${written}\n`);
  return EXIT_OK;
}

async function cmdPurge({ io, load }) {
  const { purge, manifestPath } = await load.retention();
  const res = await purge(manifestPath(io.env));
  io.stdout.write(
    `deleted ${res.deleted.length} file${res.deleted.length === 1 ? "" : "s"}` +
      (res.missing.length ? `, ${res.missing.length} already gone` : "") +
      "\n",
  );
  for (const p of res.deleted) io.stdout.write(`  removed ${p}\n`);
  if (res.failed.length) {
    for (const f of res.failed) io.stderr.write(`  could not remove ${f.path} (${f.reason})\n`);
    return EXIT_FAIL;
  }
  return EXIT_OK;
}

async function cmdRefresh({ values, io, load }) {
  const clientId = clientIdFrom(values, io.env);
  const { appOnlyToken } = await load.auth();
  const tok = await appOnlyToken({ clientId, userAgent: userAgent(io.env) });

  const httpMod = await load.http();
  const http = resolveHttpFactory(httpMod)({
    token: tok.access_token,
    accessToken: tok.access_token,
    userAgent: userAgent(io.env),
  });

  const { refresh, manifestPath } = await load.retention();
  const res = await refresh({ http, manifestPath: manifestPath(io.env) });

  io.stdout.write(
    `re-checked ${res.checked} item${res.checked === 1 ? "" : "s"}; ` +
      `${res.gone.length} no longer returned by Reddit\n`,
  );
  for (const p of res.filesRewritten) io.stdout.write(`  rewrote ${p}\n`);
  for (const p of res.filesDeleted) io.stdout.write(`  deleted ${p}\n`);
  return EXIT_OK;
}

async function cmdAuth({ values, io, load }) {
  const clientId = clientIdFrom(values, io.env);
  const port = values.port ? Number(values.port) : 8080;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new UsageError(`--port must be a port number, got '${values.port}'`);
  }

  const { userToken, saveToken, tokenPath } = await load.auth();
  const tok = await userToken({
    clientId,
    port,
    userAgent: userAgent(io.env),
    print: (line) => io.stderr.write(line + "\n"),
  });

  const path = saveToken(tokenPath(io.env), tok);
  // Deliberately reports the path and the scope, never the token.
  io.stdout.write(`token stored at ${path} (mode 0600)\n`);
  if (tok.scope) io.stdout.write(`scopes: ${tok.scope}\n`);
  return EXIT_OK;
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

/**
 * @param {string[]} argv  arguments after the node binary and script
 * @param {object}   io    { stdout, stderr, stdin, env, load }
 * @returns {Promise<number>} process exit code
 */
export async function main(argv = [], io = {}) {
  const ctx = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    stdin: io.stdin ?? process.stdin,
    env: io.env ?? process.env,
  };
  const load = { ...DEFAULT_LOADERS, ...(io.load || {}) };

  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    ctx.stderr.write(`${err.message}\n\n${USAGE}`);
    return EXIT_USAGE;
  }

  const { values, positionals } = parsed;

  if (values.version) {
    ctx.stdout.write(`${pkg().version}\n`);
    return EXIT_OK;
  }

  const command = positionals[0];
  if (!command) {
    ctx.stdout.write(USAGE);
    return values.help ? EXIT_OK : EXIT_USAGE;
  }
  if (!Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS, command)) {
    ctx.stderr.write(`unknown command '${command}'\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (values.help) {
    ctx.stdout.write(USAGE);
    return EXIT_OK;
  }

  const allowed = COMMAND_OPTIONS[command];
  for (const key of Object.keys(values)) {
    if (key === "help" || key === "version") continue;
    if (values[key] === undefined) continue;
    if (!allowed.includes(key)) {
      ctx.stderr.write(`'--${key}' is not an option for 'fullread ${command}'\n\n${USAGE}`);
      return EXIT_USAGE;
    }
  }

  const rest = positionals.slice(1);
  const args = { values, positionals: rest, io: ctx, load };

  try {
    switch (command) {
      case "thread": {
        if (rest.length === 0) throw new UsageError("fullread thread needs a thread URL or id");
        if (rest.length > 1) throw new UsageError("fullread thread takes exactly one thread");
        return await cmdThread(args);
      }
      case "me":
        return await cmdMe(args);
      case "purge":
        if (rest.length) throw new UsageError("fullread purge takes no arguments");
        return await cmdPurge(args);
      case "refresh":
        if (rest.length) throw new UsageError("fullread refresh takes no arguments");
        return await cmdRefresh(args);
      case "auth":
        if (rest.length) throw new UsageError("fullread auth takes no positional arguments");
        return await cmdAuth(args);
      default:
        ctx.stderr.write(`unknown command '${command}'\n\n${USAGE}`);
        return EXIT_USAGE;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      ctx.stderr.write(`${err.message}\n`);
      return EXIT_USAGE;
    }
    ctx.stderr.write(`fullread ${command}: ${err && err.message ? err.message : String(err)}\n`);
    return EXIT_FAIL;
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`fullread: ${err && err.message ? err.message : String(err)}\n`);
      process.exitCode = EXIT_FAIL;
    },
  );
}
