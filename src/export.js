/**
 * src/export.js — Reddit account data export -> the same item shape the API
 * produces.
 *
 * The export is how a user sees history older than the 1000-item API horizon.
 * Rows are normalized into Reddit listing-shaped objects tagged
 * { source: "export" } and merged with API items by id, API winning on
 * conflict because it carries the current score. The export carries no score
 * at all, so an export-only item reports score: null — unknown, never zero.
 *
 * Zero runtime dependencies: the .zip reader below is a minimal
 * stored/deflate central-directory reader over node:zlib.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const COMMENT_FILES = ['comments.csv'];
const POST_FILES = ['posts.csv', 'submissions.csv'];

/**
 * Load a Reddit account data export.
 *
 * @param {string} dirOrZipPath  directory containing comments.csv / posts.csv,
 *                               or the export .zip itself
 * @returns {Promise<object[]>}  normalized items, each { source: "export" }
 */
export async function loadExport(dirOrZipPath) {
  if (typeof dirOrZipPath !== 'string' || dirOrZipPath.length === 0) {
    throw new TypeError('loadExport requires a path to an export directory or .zip');
  }

  const info = await stat(dirOrZipPath);
  const files = info.isDirectory()
    ? await readExportDir(dirOrZipPath)
    : readZip(await readFile(dirOrZipPath));

  const commentsCsv = pick(files, COMMENT_FILES);
  const postsCsv = pick(files, POST_FILES);

  if (commentsCsv === null && postsCsv === null) {
    throw new Error(
      `no comments.csv or posts.csv found in ${dirOrZipPath} — not a Reddit data export`
    );
  }

  return [
    ...parseComments(commentsCsv ?? ''),
    ...parsePosts(postsCsv ?? ''),
  ];
}

/**
 * Union of API and export items, keyed by kind + id. API wins on conflict.
 * Every item keeps its `source`, so a report can say which half it came from.
 *
 * @param {object[]} apiItems
 * @param {object[]} exportItems
 * @returns {object[]} API items in their original order, then export-only
 *                     items in theirs
 */
export function merge(apiItems, exportItems) {
  const out = [];
  const seen = new Set();

  for (const raw of asArray(apiItems)) {
    const item = unwrap(raw);
    if (!item) continue;
    const tagged = item.source ? item : { ...item, source: 'api' };
    out.push(tagged);
    const key = keyOf(tagged);
    if (key !== null) seen.add(key);
  }

  for (const raw of asArray(exportItems)) {
    const item = unwrap(raw);
    if (!item) continue;
    const key = keyOf(item);
    if (key !== null && seen.has(key)) continue; // API already has it, and wins
    if (key !== null) seen.add(key);
    out.push(item.source ? item : { ...item, source: 'export' });
  }

  return out;
}

/* ---------------------------- CSV -> items ---------------------------- */

function parseComments(csv) {
  return parseCsv(csv).map((row) => {
    const id = bareId(field(row, ['id', 'comment id']));
    if (!id) return null;
    const permalink = field(row, ['permalink', 'url']);
    const linkIds = idsFromPermalink(field(row, ['link', 'link url', 'post url']) ?? permalink);
    const parent = parentFullname(field(row, ['parent', 'parent id']), linkIds.linkId);

    return {
      kind: 't1',
      id,
      name: `t1_${id}`,
      subreddit: field(row, ['subreddit', 'subreddit name']) ?? null,
      created_utc: parseDate(field(row, ['date', 'created', 'created_utc', 'timestamp'])),
      body: field(row, ['body', 'text']) ?? '',
      permalink: permalink ?? null,
      link_id: linkIds.linkId ? `t3_${linkIds.linkId}` : null,
      parent_id: parent,
      score: null,        // the export carries no score
      source: 'export',
    };
  }).filter(Boolean);
}

function parsePosts(csv) {
  return parseCsv(csv).map((row) => {
    const id = bareId(field(row, ['id', 'post id']));
    if (!id) return null;
    const permalink = field(row, ['permalink']);

    return {
      kind: 't3',
      id,
      name: `t3_${id}`,
      subreddit: field(row, ['subreddit', 'subreddit name']) ?? null,
      created_utc: parseDate(field(row, ['date', 'created', 'created_utc', 'timestamp'])),
      title: field(row, ['title']) ?? '',
      selftext: field(row, ['body', 'text', 'selftext']) ?? '',
      url: field(row, ['url', 'link']) ?? null,
      permalink: permalink ?? null,
      score: null,
      num_comments: null,
      source: 'export',
    };
  }).filter(Boolean);
}

/** Reddit's export headers drift between eras; resolve by alias, not position. */
function field(row, aliases) {
  for (const alias of aliases) {
    const value = row[alias];
    if (value !== undefined && value !== '') return value;
  }
  return null;
}

/** "2019-04-27 20:47:32 UTC" | ISO 8601 | epoch seconds -> epoch seconds */
function parseDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (/^\d+$/.test(String(value).trim())) return Number(value);
  let text = String(value).trim().replace(/\s+UTC$/i, 'Z');
  if (/^\d{4}-\d{2}-\d{2} /.test(text)) text = text.replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(text)) text += 'Z';
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** /r/<sub>/comments/<link>/<slug>/<comment> */
function idsFromPermalink(url) {
  if (typeof url !== 'string') return { linkId: null, commentId: null };
  const m = /\/comments\/([A-Za-z0-9]+)(?:\/[^/]*(?:\/([A-Za-z0-9]+))?)?/.exec(url);
  if (!m) return { linkId: null, commentId: null };
  return { linkId: m[1] ?? null, commentId: m[2] ?? null };
}

/** The parent column is a permalink in modern exports, a fullname in old ones. */
function parentFullname(value, fallbackLinkId) {
  if (typeof value === 'string' && /^t\d_[A-Za-z0-9]+$/.test(value.trim())) {
    return value.trim();
  }
  const { linkId, commentId } = idsFromPermalink(value);
  if (commentId) return `t1_${commentId}`;
  if (linkId) return `t3_${linkId}`;
  return fallbackLinkId ? `t3_${fallbackLinkId}` : null;
}

/* ------------------------------ CSV parse ----------------------------- */

/**
 * RFC 4180 CSV -> array of objects keyed by lowercased header.
 * Handles quoted fields, embedded commas/newlines, "" escapes, BOM and CRLF.
 */
export function parseCsv(text) {
  const rows = parseCsvRows(text);
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/^\uFEFF/, ''));
  const out = [];
  for (let i = 1; i < rows.length; i += 1) {
    const cells = rows[i];
    if (cells.length === 1 && cells[0] === '') continue; // trailing blank line
    const row = Object.create(null);
    for (let j = 0; j < header.length; j += 1) row[header[j]] = cells[j] ?? '';
    out.push(row);
  }
  return out;
}

function parseCsvRows(text) {
  const src = String(text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 1; }
        else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(cell); cell = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

/* ------------------------------ sources ------------------------------- */

/** @returns {Map<string, string>} lowercased basename -> file text */
async function readExportDir(dir) {
  const files = new Map();
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.csv')) {
      files.set(entry.name.toLowerCase(), await readFile(join(dir, entry.name), 'utf8'));
    }
  }
  if (files.size > 0) return files;

  // Exports are often one directory deep inside the unzipped folder.
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = await readExportDir(join(dir, entry.name));
    for (const [name, text] of nested) if (!files.has(name)) files.set(name, text);
  }
  return files;
}

function pick(files, names) {
  for (const name of names) {
    const text = files.get(name);
    if (text !== undefined) return text;
  }
  return null;
}

/**
 * Minimal ZIP reader: central directory walk, stored (0) and deflate (8).
 * @returns {Map<string, string>} lowercased basename -> file text
 */
function readZip(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('not a zip file (no end-of-central-directory record)');

  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const files = new Map();

  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);

    if (name.toLowerCase().endsWith('.csv')) {
      const localNameLen = buf.readUInt16LE(localOffset + 26);
      const localExtraLen = buf.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLen + localExtraLen;
      const raw = buf.subarray(start, start + compressedSize);
      const data = method === 0 ? raw
        : method === 8 ? inflateRawSync(raw)
        : null;
      if (data === null) throw new Error(`unsupported zip compression method ${method} for ${name}`);
      files.set(basename(name).toLowerCase(), data.toString('utf8'));
    }

    offset += 46 + nameLen + extraLen + commentLen;
  }

  return files;
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 0xffff - 22);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/* ------------------------------- helpers ------------------------------ */

function unwrap(x) {
  if (!x || typeof x !== 'object') return null;
  if (typeof x.kind === 'string' && x.data && typeof x.data === 'object') {
    return { kind: x.kind, ...x.data };
  }
  return x;
}

function keyOf(item) {
  const id = bareId(item.id ?? item.name);
  if (id === null) return null;
  return `${kindOf(item)}:${id}`;
}

function kindOf(item) {
  if (typeof item.kind === 'string' && /^t\d$/.test(item.kind)) return item.kind;
  if (typeof item.name === 'string') {
    const m = /^(t\d)_/.exec(item.name);
    if (m) return m[1];
  }
  if (typeof item.body === 'string' || typeof item.link_id === 'string') return 't1';
  if (typeof item.title === 'string') return 't3';
  return 'unknown';
}

function bareId(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const m = /^t\d_(.+)$/.exec(value);
  return m ? m[1] : value;
}

function asArray(x) {
  return Array.isArray(x) ? x : [];
}
