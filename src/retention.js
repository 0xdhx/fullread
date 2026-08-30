// src/retention.js — the mechanism behind the retention claim.
//
// "Deletion is honored" is only true if something actually goes back and
// checks. This module is that something:
//
//   record()  every file fullread writes is tracked, with the Reddit fullnames
//             whose content it contains.
//   purge()   deletes every tracked file and empties the manifest.
//   refresh() re-asks Reddit about every recorded id, and excises from the
//             on-disk files anything Reddit no longer returns.
//
// Safety property that governs the whole module: content is only ever removed
// on a POSITIVE answer from Reddit (a successful lookup in which the id is
// absent or its content has been replaced by a deletion tombstone). A failed,
// throttled, or malformed API response aborts the refresh and touches nothing.
// Deleting a user's archive because the network hiccuped would be the worst
// possible bug here.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";

export const MANIFEST_VERSION = 1;

/** Bodies Reddit substitutes when content is gone but the stub remains. */
const TOMBSTONE_BODIES = new Set(["[deleted]", "[removed]"]);

export function dataDir(env = process.env) {
  const base =
    env.XDG_DATA_HOME && env.XDG_DATA_HOME.length
      ? env.XDG_DATA_HOME
      : join(homedir(), ".local", "share");
  return join(base, "fullread");
}

export function manifestPath(env = process.env) {
  return join(dataDir(env), "manifest.json");
}

// ---------------------------------------------------------------------------
// manifest i/o
// ---------------------------------------------------------------------------

function emptyManifest() {
  return { version: MANIFEST_VERSION, entries: [] };
}

/** Read the manifest, returning an empty one when it does not exist yet. */
export function readManifest(path = manifestPath()) {
  if (!existsSync(path)) return emptyManifest();
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`could not read the fullread manifest at ${path}: ${err.code || err.message}`);
  }
  if (raw.trim() === "") return emptyManifest();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`the fullread manifest at ${path} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)) {
    throw new Error(`the fullread manifest at ${path} has an unrecognised shape`);
  }
  return { version: parsed.version ?? MANIFEST_VERSION, entries: parsed.entries };
}

export function writeManifest(path = manifestPath(), manifest = emptyManifest()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  return path;
}

// ---------------------------------------------------------------------------
// record
// ---------------------------------------------------------------------------

function inferFormat(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".json") return "json";
  return "markdown";
}

function normalizeIds(ids) {
  if (!ids) return [];
  const list = Array.isArray(ids) ? ids : [ids];
  const out = [];
  for (const raw of list) {
    const v = typeof raw === "string" ? raw : raw && typeof raw.name === "string" ? raw.name : null;
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Track a file this tool wrote.
 *
 * @param {string} manifestPathArg
 * @param {string} filePath        absolute path of the written file
 * @param {object} meta            { kind, ids, format, source, ... }
 * @returns {object} the stored entry
 */
export function record(manifestPathArg = manifestPath(), filePath, meta = {}) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new TypeError("record requires the path of the file that was written");
  }
  const manifest = readManifest(manifestPathArg);
  const { ids, format, ...rest } = meta || {};

  const entry = {
    path: filePath,
    format: format || inferFormat(filePath),
    ids: normalizeIds(ids),
    writtenAt: new Date().toISOString(),
    ...rest,
  };

  const i = manifest.entries.findIndex((e) => e && e.path === filePath);
  if (i >= 0) manifest.entries[i] = entry;
  else manifest.entries.push(entry);

  writeManifest(manifestPathArg, manifest);
  return entry;
}

// ---------------------------------------------------------------------------
// purge
// ---------------------------------------------------------------------------

/**
 * Delete every tracked file and clear the manifest.
 * A file already gone counts as success, not as an error.
 *
 * @returns {Promise<{deleted:string[], missing:string[], failed:{path:string,reason:string}[]}>}
 */
export async function purge(manifestPathArg = manifestPath()) {
  const manifest = readManifest(manifestPathArg);
  const deleted = [];
  const missing = [];
  const failed = [];

  for (const entry of manifest.entries) {
    if (!entry || typeof entry.path !== "string") continue;
    try {
      await unlink(entry.path);
      deleted.push(entry.path);
    } catch (err) {
      if (err && err.code === "ENOENT") missing.push(entry.path);
      else failed.push({ path: entry.path, reason: err && err.code ? err.code : "unknown" });
    }
  }

  // Entries whose files could not be removed stay tracked, so a second purge
  // retries them rather than losing the reference.
  const remaining = manifest.entries.filter((e) => failed.some((f) => f.path === e.path));
  writeManifest(manifestPathArg, { version: MANIFEST_VERSION, entries: remaining });

  return { deleted, missing, failed };
}

// ---------------------------------------------------------------------------
// pruning
// ---------------------------------------------------------------------------

const BEGIN_RE = /^<!--\s*fullread:begin\s+(\S+)\s*-->\s*$/;
const END_RE = /^<!--\s*fullread:end\s+(\S+)\s*-->\s*$/;

/**
 * Remove marked blocks for `goneIds` from a rendered markdown transcript.
 * Leaves a machine-readable tombstone comment (invisible when rendered) so an
 * audit can tell "never present" from "present, then removed".
 */
export function pruneMarkdown(text, goneIds) {
  const gone = new Set(goneIds);
  if (gone.size === 0) return { text, removed: [] };

  const removed = [];
  const out = [];
  let skipping = null;

  for (const line of text.split("\n")) {
    if (skipping === null) {
      const b = line.match(BEGIN_RE);
      if (b && gone.has(b[1])) {
        skipping = b[1];
        continue;
      }
      out.push(line);
      continue;
    }
    const e = line.match(END_RE);
    if (e && e[1] === skipping) {
      out.push(`<!-- fullread:removed ${skipping} -->`);
      removed.push(skipping);
      skipping = null;
    }
  }

  // An unterminated block means a hand-edited file; keep the original rather
  // than emitting a truncated one.
  if (skipping !== null) return { text, removed: [] };

  const collapsed = out.join("\n").replace(/\n{3,}/g, "\n\n");
  return { text: collapsed, removed };
}

function nodeFullname(node) {
  if (!node || typeof node !== "object") return null;
  if (typeof node.name === "string" && node.name.length) return node.name;
  if (typeof node.id === "string" && node.id.length) {
    if (node.id.includes("_")) return node.id;
    if (typeof node.kind === "string") return `${node.kind}_${node.id}`;
  }
  return null;
}

/** Recursively drop objects whose fullname is in `goneIds` from a JSON tree. */
export function pruneJson(value, goneIds) {
  const gone = new Set(goneIds);
  const removed = [];

  function walk(v) {
    if (Array.isArray(v)) {
      const kept = [];
      for (const item of v) {
        const fn = nodeFullname(item);
        if (fn && gone.has(fn)) {
          removed.push(fn);
          continue;
        }
        kept.push(walk(item));
      }
      return kept;
    }
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, child] of Object.entries(v)) {
        const fn = nodeFullname(child);
        if (fn && gone.has(fn)) {
          removed.push(fn);
          out[k] = null;
          continue;
        }
        out[k] = walk(child);
      }
      return out;
    }
    return v;
  }

  return { value: walk(value), removed };
}

// ---------------------------------------------------------------------------
// refresh
// ---------------------------------------------------------------------------

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function isTombstoned(data) {
  if (!data || typeof data !== "object") return false;
  if (typeof data.body === "string" && TOMBSTONE_BODIES.has(data.body.trim())) return true;
  if (data.selftext !== undefined || data.title !== undefined) {
    // A post: removed_by_category / an author tombstone is the reliable signal.
    if (typeof data.selftext === "string" && TOMBSTONE_BODIES.has(data.selftext.trim())) return true;
  }
  if (typeof data.author === "string" && data.author.trim() === "[deleted]") return true;
  return false;
}

/**
 * Ask Reddit which of a set of fullnames still resolve to live content.
 *
 * @returns {Promise<Set<string>>} the ids that are gone
 * @throws when the API does not answer cleanly -- callers must not treat a
 *         failed lookup as "everything was deleted".
 */
export async function checkIds({ http, ids }) {
  const wanted = normalizeIds(ids);
  const gone = new Set(wanted);
  if (wanted.length === 0) return gone;

  for (const batch of chunk(wanted, 100)) {
    const res = await http.request("/api/info", {
      method: "GET",
      query: { id: batch.join(","), raw_json: 1 },
    });
    if (!res || typeof res.status !== "number") {
      throw new Error("refresh aborted: the http client returned no status");
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `refresh aborted: /api/info returned HTTP ${res.status} (nothing was deleted)`,
      );
    }
    const children = res.json && res.json.data && res.json.data.children;
    if (!Array.isArray(children)) {
      throw new Error("refresh aborted: /api/info returned an unrecognised body (nothing was deleted)");
    }
    for (const child of children) {
      const data = child && child.data ? child.data : child;
      const fn = nodeFullname(data);
      if (!fn || !gone.has(fn)) continue;
      if (!isTombstoned(data)) gone.delete(fn);
    }
  }
  return gone;
}

/**
 * Re-check every recorded id, drop what Reddit no longer returns, rewrite the
 * affected files, and update the manifest.
 *
 * @param {object} o
 * @param {object} o.http           injected http client
 * @param {string} [o.manifestPath]
 * @returns {Promise<{checked:number, gone:string[], filesRewritten:string[],
 *                    filesDeleted:string[], filesMissing:string[]}>}
 */
export async function refresh({ http, manifestPath: manifestPathArg = manifestPath() } = {}) {
  if (!http || typeof http.request !== "function") {
    throw new TypeError("refresh requires an http client with a request() method");
  }
  const manifest = readManifest(manifestPathArg);

  const allIds = [];
  for (const entry of manifest.entries) {
    for (const id of normalizeIds(entry && entry.ids)) {
      if (!allIds.includes(id)) allIds.push(id);
    }
  }

  const gone = await checkIds({ http, ids: allIds });

  const filesRewritten = [];
  const filesDeleted = [];
  const filesMissing = [];
  const keptEntries = [];
  const now = new Date().toISOString();

  for (const entry of manifest.entries) {
    if (!entry || typeof entry.path !== "string") continue;
    const entryIds = normalizeIds(entry.ids);
    const entryGone = entryIds.filter((id) => gone.has(id));

    if (entryGone.length === 0) {
      keptEntries.push({ ...entry, lastRefreshedAt: now });
      continue;
    }

    const remainingIds = entryIds.filter((id) => !gone.has(id));

    if (remainingIds.length === 0) {
      try {
        await unlink(entry.path);
        filesDeleted.push(entry.path);
      } catch (err) {
        if (err && err.code === "ENOENT") filesMissing.push(entry.path);
        else throw err;
      }
      continue; // entry dropped from the manifest
    }

    let original;
    try {
      original = await readFile(entry.path, "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") {
        filesMissing.push(entry.path);
        continue; // stale entry, drop it
      }
      throw err;
    }

    let next;
    if ((entry.format || inferFormat(entry.path)) === "json") {
      const parsed = JSON.parse(original);
      next = JSON.stringify(pruneJson(parsed, entryGone).value, null, 2) + "\n";
    } else {
      next = pruneMarkdown(original, entryGone).text;
    }

    if (next !== original) {
      await writeFile(entry.path, next, { mode: 0o600 });
      filesRewritten.push(entry.path);
    }
    keptEntries.push({ ...entry, ids: remainingIds, lastRefreshedAt: now });
  }

  writeManifest(manifestPathArg, { version: MANIFEST_VERSION, entries: keptEntries });

  return {
    checked: allIds.length,
    gone: [...gone],
    filesRewritten,
    filesDeleted,
    filesMissing,
  };
}
