import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { loadExport, merge, parseCsv } from '../src/export.js';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/export-account', import.meta.url));

const C0001_AT = Date.UTC(2019, 3, 27, 20, 47, 32) / 1000;
const C0002_AT = Date.UTC(2019, 3, 27, 21, 3, 0) / 1000;
const C0003_AT = Date.UTC(2020, 10, 2, 9, 15, 0) / 1000;
const C0004_AT = Date.UTC(2021, 5, 30, 12, 0, 0) / 1000;
const P0001_AT = Date.UTC(2019, 3, 27, 20, 0, 0) / 1000;
const P0009_AT = Date.UTC(2018, 0, 2, 8, 30, 0) / 1000;

/* ------------------------------ parsing ------------------------------- */

test('loadExport normalizes comments.csv into the API item shape', async () => {
  const items = await loadExport(FIXTURE_DIR);
  const comments = items.filter((i) => i.kind === 't1');

  assert.deepEqual(comments.map((c) => c.id), ['c0001', 'c0002', 'c0003', 'c0004']);

  assert.deepEqual(comments[0], {
    kind: 't1',
    id: 'c0001',
    name: 't1_c0001',
    subreddit: 'testsubalpha',
    created_utc: C0001_AT,
    body: 'a top-level comment, with a comma\nand a newline and a "quoted" word',
    permalink: 'https://www.reddit.com/r/testsubalpha/comments/p0001/example_title/c0001/',
    link_id: 't3_p0001',
    parent_id: 't3_p0001',
    score: null,
    source: 'export',
  });

  assert.equal(comments[1].parent_id, 't1_c0001', 'a reply resolves its parent comment');
  assert.equal(comments[1].created_utc, C0002_AT);
  assert.equal(comments[2].subreddit, 'testsubbeta');
  assert.equal(comments[2].created_utc, C0003_AT);
  assert.equal(comments[3].created_utc, C0004_AT);
});

test('loadExport normalizes posts.csv into the API item shape', async () => {
  const items = await loadExport(FIXTURE_DIR);
  const posts = items.filter((i) => i.kind === 't3');

  assert.deepEqual(posts.map((p) => p.id), ['p0001', 'p0009']);

  assert.deepEqual(posts[0], {
    kind: 't3',
    id: 'p0001',
    name: 't3_p0001',
    subreddit: 'testsubalpha',
    created_utc: P0001_AT,
    title: 'Example title',
    selftext: 'post selftext',
    url: 'https://www.reddit.com/r/testsubalpha/comments/p0001/example_title/',
    permalink: 'https://www.reddit.com/r/testsubalpha/comments/p0001/example_title/',
    score: null,
    num_comments: null,
    source: 'export',
  });

  assert.equal(posts[1].title, 'Gamma title, with comma');
  assert.equal(posts[1].selftext, '', 'an empty cell is an empty string, not undefined');
  assert.equal(posts[1].created_utc, P0009_AT);
});

test('every export item is tagged with its source and carries no invented score', async () => {
  const items = await loadExport(FIXTURE_DIR);
  assert.equal(items.length, 6);
  for (const item of items) {
    assert.equal(item.source, 'export');
    assert.equal(item.score, null, 'the export has no score; null is not 0');
  }
});

test('parseCsv handles quotes, embedded commas and newlines, CRLF and a BOM', () => {
  const csv = '﻿id,body\r\n'
    + 'a,"one, two"\r\n'
    + 'b,"line1\nline2"\r\n'
    + 'c,"he said ""hi"""\r\n'
    + 'd,\r\n';
  assert.deepEqual(parseCsv(csv).map((r) => [r.id, r.body]), [
    ['a', 'one, two'],
    ['b', 'line1\nline2'],
    ['c', 'he said "hi"'],
    ['d', ''],
  ]);
});

test('loadExport resolves columns by header name, not position', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'export-reorder-'));
  try {
    await writeFile(join(dir, 'comments.csv'),
      'subreddit,body,id,date,link,parent\n'
      + 'testsubdelta,reordered,c9001,2022-03-04 05:06:07 UTC,'
      + 'https://www.reddit.com/r/testsubdelta/comments/p9001/t/,'
      + 'https://www.reddit.com/r/testsubdelta/comments/p9001/t/\n');

    const [item] = await loadExport(dir);
    assert.equal(item.id, 'c9001');
    assert.equal(item.subreddit, 'testsubdelta');
    assert.equal(item.body, 'reordered');
    assert.equal(item.link_id, 't3_p9001');
    assert.equal(item.created_utc, Date.UTC(2022, 2, 4, 5, 6, 7) / 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadExport accepts an old-style fullname parent column', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'export-legacy-'));
  try {
    await writeFile(join(dir, 'comments.csv'),
      'id,subreddit,date,link,parent,body\n'
      + 'c9002,testsubdelta,1600000000,t3_p9002,t1_c9001,legacy row\n');

    const [item] = await loadExport(dir);
    assert.equal(item.parent_id, 't1_c9001');
    assert.equal(item.link_id, null, 'no permalink to mine a link id from');
    assert.equal(item.created_utc, 1600000000, 'epoch-second dates parse too');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadExport refuses a directory that is not an export', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'export-empty-'));
  try {
    await writeFile(join(dir, 'notes.txt'), 'nothing here');
    await assert.rejects(() => loadExport(dir), /not a Reddit data export/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadExport rejects a non-path argument', async () => {
  await assert.rejects(() => loadExport(null), TypeError);
  await assert.rejects(() => loadExport(''), TypeError);
});

test('loadExport finds the CSVs one directory down', async () => {
  const root = await mkdtemp(join(tmpdir(), 'export-nested-'));
  try {
    const inner = join(root, 'export_2026_01_01');
    await mkdir(inner);
    await writeFile(join(inner, 'posts.csv'),
      'id,subreddit,date,title,url,body\np9003,testsubdelta,2022-01-01 00:00:00 UTC,T,,\n');

    const items = await loadExport(root);
    assert.deepEqual(items.map((i) => i.id), ['p9003']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* -------------------------------- zip --------------------------------- */

test('loadExport reads a .zip (stored and deflated entries) identically to a directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'export-zip-'));
  const zipPath = join(dir, 'export.zip');
  try {
    const comments = 'id,subreddit,date,link,parent,body\n'
      + 'c9101,testsubdelta,2022-05-06 07:08:09 UTC,'
      + 'https://www.reddit.com/r/testsubdelta/comments/p9101/t/,'
      + 'https://www.reddit.com/r/testsubdelta/comments/p9101/t/,"zipped, quoted"\n';
    const posts = 'id,subreddit,date,title,url,body\n'
      + 'p9101,testsubdelta,2022-05-06 06:00:00 UTC,Zip title,,selftext\n';

    await writeFile(zipPath, buildZip([
      // a nested path prefix, exactly as Reddit ships it
      { name: 'export_2026/comments.csv', data: comments, deflate: true },
      { name: 'export_2026/posts.csv', data: posts, deflate: false },
      { name: 'export_2026/README.txt', data: 'ignored', deflate: false },
    ]));

    const items = await loadExport(zipPath);
    assert.deepEqual(items.map((i) => i.id), ['c9101', 'p9101']);
    assert.equal(items[0].body, 'zipped, quoted');
    assert.equal(items[0].link_id, 't3_p9101');
    assert.equal(items[0].created_utc, Date.UTC(2022, 4, 6, 7, 8, 9) / 1000);
    assert.equal(items[1].title, 'Zip title');
    assert.ok(items.every((i) => i.source === 'export'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadExport rejects a file that is not a zip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'export-notzip-'));
  try {
    const file = join(dir, 'export.zip');
    await writeFile(file, 'this is not a zip');
    await assert.rejects(() => loadExport(file), /not a zip file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------- merge -------------------------------- */

function apiComment(id, score, extra = {}) {
  return {
    kind: 't1', id, name: `t1_${id}`, subreddit: 'testsubalpha',
    created_utc: 1600000000, score, body: `api body of ${id}`, ...extra,
  };
}

test('merge unions by id with the API winning on conflict', async () => {
  const exportItems = await loadExport(FIXTURE_DIR);
  const apiItems = [apiComment('c0004', 42), apiComment('c9999', 7)];

  const merged = merge(apiItems, exportItems);

  // 2 API + 6 export - 1 overlap
  assert.equal(merged.length, 7);

  const c0004 = merged.filter((i) => i.id === 'c0004');
  assert.equal(c0004.length, 1, 'the overlapping id appears exactly once');
  assert.equal(c0004[0].score, 42, 'the API copy wins: it carries the current score');
  assert.equal(c0004[0].body, 'api body of c0004');
  assert.equal(c0004[0].source, 'api');

  // Export-only history survives — this is the point of the export.
  assert.deepEqual(
    merged.filter((i) => i.source === 'export').map((i) => i.id),
    ['c0001', 'c0002', 'c0003', 'p0001', 'p0009']
  );
});

test('merge keeps every item tagged with the half it came from', () => {
  const merged = merge(
    [apiComment('a1', 1)],
    [{ kind: 't1', id: 'e1', name: 't1_e1', score: null, source: 'export' }]
  );
  assert.deepEqual(merged.map((i) => [i.id, i.source]), [['a1', 'api'], ['e1', 'export']]);
});

test('merge does not conflate a comment and a post that share an id string', () => {
  const merged = merge(
    [apiComment('x1', 3)],
    [{ kind: 't3', id: 'x1', name: 't3_x1', title: 'a post', score: null, source: 'export' }]
  );
  assert.equal(merged.length, 2);
});

test('merge accepts raw listing children and preserves an explicit source', () => {
  const merged = merge(
    [{ kind: 't1', data: { id: 'w1', name: 't1_w1', score: 9, body: 'wrapped' } }],
    [{ kind: 't1', id: 'w1', name: 't1_w1', score: null, source: 'export' }]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].score, 9);
  assert.equal(merged[0].source, 'api');
});

test('merge tolerates missing halves', () => {
  assert.deepEqual(merge(null, null), []);
  assert.equal(merge([apiComment('a1', 1)], undefined).length, 1);
  assert.equal(merge(undefined, [{ kind: 't1', id: 'e1', source: 'export' }]).length, 1);
  assert.deepEqual(merge([null, 3], []), [], 'non-items are dropped, not thrown on');
});

test('merge preserves order: API items first, then export-only items', async () => {
  const exportItems = await loadExport(FIXTURE_DIR);
  const merged = merge([apiComment('c0004', 42), apiComment('c9999', 7)], exportItems);
  assert.deepEqual(merged.map((i) => i.id), [
    'c0004', 'c9999', 'c0001', 'c0002', 'c0003', 'p0001', 'p0009',
  ]);
});

/* --------------------------- zip test helper -------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

/** Minimal ZIP writer, so the reader is exercised against a real archive. */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data, 'utf8');
    const data = entry.deflate ? deflateRawSync(raw) : raw;
    const method = entry.deflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10);          // mod time + date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + data.length;
  }

  const localBlock = Buffer.concat(locals);
  const centralBlock = Buffer.concat(centrals);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBlock.length, 12);
  eocd.writeUInt32LE(localBlock.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localBlock, centralBlock, eocd]);
}
