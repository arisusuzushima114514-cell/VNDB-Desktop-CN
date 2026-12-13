/**
 * 从 VNDB 官方每日公开数据库转储（https://dl.vndb.org/dump/vndb-db-latest.tar.zst）
 * 解析构建本应用所需的轻量离线目录快照：
 *   - catalog.jsonl & catalog.jsonl.gz
 *   - tags.json & tags.json.gz
 *   - home-top.json
 *   - catalog-manifest.json（含 SHA-256、作品总数、构建时间）
 *
 * 用法：
 *   node tools/build-catalog-from-dump.mjs <解压后的 dump 目录> <输出目录>
 *
 * 动态读取每个表对应的 db/<table>.header，不写死列下标，VNDB 调整表结构也不易失效。
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { classify } from '../service-v5/src/browse.js';

const dumpDir = path.resolve(process.argv[2] || '.');
const outDir = path.resolve(process.argv[3] || './dist-catalog');
const dbDir = fs.existsSync(path.join(dumpDir, 'db')) ? path.join(dumpDir, 'db') : dumpDir;

function unescapePg(val) {
  if (val === '\\N') return null;
  if (!val.includes('\\')) return val;
  return val.replace(/\\([\\btnrfv])/g, (_, ch) => {
    if (ch === '\\') return '\\';
    if (ch === 't') return '\t';
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 'b') return '\b';
    if (ch === 'f') return '\f';
    if (ch === 'v') return '\v';
    return ch;
  });
}

async function readTable(table, onRow) {
  const dataPath = path.join(dbDir, table);
  const headerPath = path.join(dbDir, table + '.header');
  if (!fs.existsSync(dataPath) || !fs.existsSync(headerPath)) {
    throw new Error(`Dump 缺少表文件：${table} 或 ${table}.header（目录：${dbDir}）`);
  }
  const cols = fs.readFileSync(headerPath, 'utf8').trim().split('\t');
  const idx = Object.fromEntries(cols.map((c, i) => [c, i]));
  const rl = readline.createInterface({
    input: fs.createReadStream(dataPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  let count = 0;
  for await (const line of rl) {
    if (!line) continue;
    const raw = line.split('\t');
    onRow(raw, idx);
    count++;
  }
  return count;
}

const get = (raw, idx, name) => {
  const i = idx[name];
  return i === undefined ? null : unescapePg(raw[i]);
};

function formatVndbDate(raw) {
  if (!raw || raw === '0' || raw === '99999999') return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  if (/^\d{4}$/.test(s)) return s;
  if (/^\d{8}$/.test(s)) {
    const y = s.slice(0, 4);
    const m = s.slice(4, 6);
    const d = s.slice(6, 8);
    if (y === '0000' || y === '9999') return null;
    if (m === '99' || m === '00') return y;
    if (d === '99' || d === '00') return `${y}-${m}`;
    return `${y}-${m}-${d}`;
  }
  return null;
}

function parseVndbDate(raw) {
  const formatted = formatVndbDate(raw);
  if (!formatted) return null;
  const parts = formatted.split('-');
  const y = Number(parts[0]);
  const m = parts[1] ? Number(parts[1]) : 99;
  const d = parts[2] ? Number(parts[2]) : 99;
  if (!Number.isFinite(y) || y < 1970 || y > 2100) return null;
  return { formatted, sortKey: y * 10000 + m * 100 + d };
}

function coverUrl(imgId) {
  if (!imgId) return null;
  const m = /^(?:cv)?(\d+)$/.exec(String(imgId).trim());
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const bucket = String(num % 100).padStart(2, '0');
  return `https://t.vndb.org/cv/${bucket}/${num}.jpg`;
}

function normalizeRating(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  // VNDB DB 里的 c_rating 历史上可能是 100~1000（如 902 -> 90.2）或 10~100
  const scaled = n > 100 ? n / 10 : n;
  return Math.round(scaled * 10) / 10;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

console.log(`[build-catalog] Reading VNDB dump from ${dbDir}`);
const t0 = Date.now();

// 1. tags
const tagsMap = new Map();
const tagDict = {};
await readTable('tags', (raw, idx) => {
  const id = get(raw, idx, 'id');
  const name = get(raw, idx, 'name');
  const cat = get(raw, idx, 'cat') || 'cont';
  const desc = get(raw, idx, 'description') || '';
  if (!id || !name) return;
  tagsMap.set(id, { id, name, cat, isEro: cat === 'ero' ? 1 : 0, count: 0 });
  tagDict[id] = { name, cat, count: 0, desc: desc.slice(0, 200) };
});
console.log(`[build-catalog] Loaded ${tagsMap.size} tags`);

// 2. producers
const producersMap = new Map();
await readTable('producers', (raw, idx) => {
  const id = get(raw, idx, 'id');
  const name = get(raw, idx, 'name');
  if (id && name) producersMap.set(id, name);
});
console.log(`[build-catalog] Loaded ${producersMap.size} producers`);

// 3. releases (earliest release date) + releases_producers (developers only) -> releases_vn -> vnDevelopers & vnReleased
const releaseDates = new Map(); // rid -> { formatted, sortKey }
if (fs.existsSync(path.join(dbDir, 'releases'))) {
  await readTable('releases', (raw, idx) => {
    const rid = get(raw, idx, 'id');
    const parsed = parseVndbDate(get(raw, idx, 'released'));
    if (rid && parsed) releaseDates.set(rid, parsed);
  });
  console.log(`[build-catalog] Loaded release dates for ${releaseDates.size} releases`);
}

const releaseDevs = new Map();
await readTable('releases_producers', (raw, idx) => {
  const dev = get(raw, idx, 'developer');
  if (dev !== 't' && dev !== 'true' && dev !== '1') return;
  const rid = get(raw, idx, 'id') || get(raw, idx, 'rid');
  const pid = get(raw, idx, 'pid');
  const name = producersMap.get(pid);
  if (!rid || !name) return;
  let arr = releaseDevs.get(rid);
  if (!arr) { arr = []; releaseDevs.set(rid, arr); }
  if (!arr.includes(name)) arr.push(name);
});

const vnDevs = new Map();
const vnReleased = new Map();      // vid -> { formatted, sortKey } (non-trial preferred)
const vnReleasedTrial = new Map(); // vid -> { formatted, sortKey } (fallback if only trial)
await readTable('releases_vn', (raw, idx) => {
  const rid = get(raw, idx, 'id') || get(raw, idx, 'rid');
  const vid = get(raw, idx, 'vid');
  if (!rid || !vid) return;
  const devs = releaseDevs.get(rid);
  if (devs) {
    let set = vnDevs.get(vid);
    if (!set) { set = new Set(); vnDevs.set(vid, set); }
    for (const d of devs) {
      if (set.size < 8) set.add(d);
    }
  }
  const dt = releaseDates.get(rid);
  if (dt) {
    const rtype = (get(raw, idx, 'rtype') || '').toLowerCase();
    const targetMap = rtype === 'trial' ? vnReleasedTrial : vnReleased;
    const prev = targetMap.get(vid);
    if (!prev || dt.sortKey < prev.sortKey) targetMap.set(vid, dt);
  }
});
releaseDevs.clear();
releaseDates.clear();
producersMap.clear();
console.log(`[build-catalog] Mapped developers for ${vnDevs.size} VNs, release dates for ${vnReleased.size} VNs`);

// 4. vn_titles
const vnTitles = new Map();
await readTable('vn_titles', (raw, idx) => {
  const vid = get(raw, idx, 'id') || get(raw, idx, 'vid');
  const lang = get(raw, idx, 'lang') || '';
  const title = get(raw, idx, 'title');
  const latin = get(raw, idx, 'latin');
  const official = get(raw, idx, 'official') === 't';
  if (!vid || !title) return;
  let list = vnTitles.get(vid);
  if (!list) { list = []; vnTitles.set(vid, list); }
  list.push({ lang, title, latin, official });
});
console.log(`[build-catalog] Loaded titles for ${vnTitles.size} VNs`);

// 5. vn_length_votes (optional, average reading minutes per VN)
const vnLengthSum = new Map();
if (fs.existsSync(path.join(dbDir, 'vn_length_votes'))) {
  await readTable('vn_length_votes', (raw, idx) => {
    const vid = get(raw, idx, 'vid') || get(raw, idx, 'id');
    const len = Number(get(raw, idx, 'length'));
    if (!vid || !Number.isFinite(len) || len <= 0) return;
    let cur = vnLengthSum.get(vid);
    if (!cur) { cur = [0, 0]; vnLengthSum.set(vid, cur); }
    cur[0] += len;
    cur[1] += 1;
  });
  console.log(`[build-catalog] Loaded length votes for ${vnLengthSum.size} VNs`);
}

// 6. tags_vn (aggregate tag votes per VN: sum/count -> average > 0)
const vnTagAgg = new Map(); // vid -> Map<tagId, [sum, count]>
await readTable('tags_vn', (raw, idx) => {
  const ignore = get(raw, idx, 'ignore');
  if (ignore === 't' || ignore === 'true' || ignore === '1') return;
  const vid = get(raw, idx, 'vid') || get(raw, idx, 'id');
  const tag = get(raw, idx, 'tag');
  const vote = Number(get(raw, idx, 'vote'));
  if (!vid || !tag || !Number.isFinite(vote) || vote === 0 || !tagsMap.has(tag)) return;
  let m = vnTagAgg.get(vid);
  if (!m) { m = new Map(); vnTagAgg.set(vid, m); }
  let pair = m.get(tag);
  if (!pair) { pair = [0, 0]; m.set(tag, pair); }
  pair[0] += vote;
  pair[1] += 1;
});
console.log(`[build-catalog] Aggregated tags for ${vnTagAgg.size} VNs`);

// 7. vn -> build catalog rows
const rows = [];
await readTable('vn', (raw, idx) => {
  const id = get(raw, idx, 'id');
  if (!id || !/^v\d+$/.test(id)) return;
  const tagMap = vnTagAgg.get(id);
  if (!tagMap || tagMap.size === 0) return;

  const tg = [];
  for (const [tid, [sum, cnt]] of tagMap) {
    const avg = sum / cnt;
    if (avg <= 0) continue;
    const tmeta = tagsMap.get(tid);
    tmeta.count++;
    tagDict[tid].count = tmeta.count;
    tg.push([tid, Math.round(avg * 1000) / 1000, tmeta.isEro]);
  }
  if (!tg.length) return;

  const olang = get(raw, idx, 'olang') || 'ja';
  const titles = vnTitles.get(id) || [];
  const origEntry = titles.find((x) => x.lang === olang && x.official)
    || titles.find((x) => x.lang === olang)
    || titles[0];
  const primaryTitle = (origEntry?.latin && origEntry.latin.trim()) || origEntry?.title || id;
  const altTitle = origEntry?.title && origEntry.title !== primaryTitle ? origEntry.title : null;

  const zhHans = titles.filter((x) => /^zh-Hans/i.test(x.lang)).map((x) => x.title);
  const zhOther = titles.filter((x) => /^zh(?!-Hans)/i.test(x.lang)).map((x) => x.title);
  const zh = [...new Set([...zhHans, ...zhOther])];

  const rel = formatVndbDate(get(raw, idx, 'c_released') ?? get(raw, idx, 'released'))
    || vnReleased.get(id)?.formatted
    || vnReleasedTrial.get(id)?.formatted
    || null;
  const lenPair = vnLengthSum.get(id);
  const lenMin = lenPair ? Math.round(lenPair[0] / lenPair[1]) : null;
  const r = normalizeRating(get(raw, idx, 'c_rating') ?? get(raw, idx, 'rating'));
  const vcRaw = Number(get(raw, idx, 'c_votecount') ?? get(raw, idx, 'votecount'));
  const vc = Number.isFinite(vcRaw) && vcRaw > 0 ? Math.floor(vcRaw) : null;
  const img = coverUrl(get(raw, idx, 'image') || get(raw, idx, 'c_image'));
  const dev = [...(vnDevs.get(id) || [])];

  rows.push({
    id,
    t: primaryTitle,
    alt: altTitle,
    zh: zh.length ? zh : null,
    rel,
    len: lenMin,
    r,
    vc,
    img,
    dev,
    tg,
  });
});

rows.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
console.log(`[build-catalog] Built ${rows.length} catalog rows in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (rows.length < 10000) {
  throw new Error(`Catalog row count unexpectedly low (${rows.length}); aborting to avoid publishing broken snapshot.`);
}

// 8. Build home-top.json (top 12 rated with >= 150 votes)
const top12 = rows
  .filter((r) => typeof r.r === 'number' && (r.vc || 0) >= 150)
  .sort((a, b) => (b.r - a.r) || ((b.vc || 0) - (a.vc || 0)))
  .slice(0, 12)
  .map((r) => ({
    id: r.id,
    title: {
      display: r.zh?.[0] || r.alt || r.t,
      original: r.t,
      titleSource: r.zh?.length ? 'catalog-zh' : 'original',
    },
    released: r.rel || null,
    rating: r.r ?? null,
    votecount: r.vc ?? null,
    lengthMinutes: r.len ?? null,
    image: r.img ? { url: r.img, thumbnail: r.img } : null,
    developers: (r.dev || []).map((name) => ({ name })),
    classification: classify(r),
  }));

// 9. Write artifacts + gzipped assets + manifest
fs.mkdirSync(outDir, { recursive: true });

const catalogBuf = Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
const catalogGz = zlib.gzipSync(catalogBuf, { level: 9 });
const tagsBuf = Buffer.from(JSON.stringify(tagDict), 'utf8');
const tagsGz = zlib.gzipSync(tagsBuf, { level: 9 });
const homeTopBuf = Buffer.from(JSON.stringify({ items: top12 }), 'utf8');

fs.writeFileSync(path.join(outDir, 'catalog.jsonl'), catalogBuf);
fs.writeFileSync(path.join(outDir, 'catalog.jsonl.gz'), catalogGz);
fs.writeFileSync(path.join(outDir, 'tags.json'), tagsBuf);
fs.writeFileSync(path.join(outDir, 'tags.json.gz'), tagsGz);
fs.writeFileSync(path.join(outDir, 'home-top.json'), homeTopBuf);

const now = new Date();
const version = now.toISOString().slice(0, 10);
const manifest = {
  format: 'vndb-catalog-snapshot-v1',
  version,
  builtAt: now.toISOString(),
  source: 'https://dl.vndb.org/dump/vndb-db-latest.tar.zst',
  vnCount: rows.length,
  tagCount: Object.keys(tagDict).length,
  files: {
    'catalog.jsonl.gz': { sha256: sha256(catalogGz), bytes: catalogGz.length, rawSha256: sha256(catalogBuf), rawBytes: catalogBuf.length },
    'tags.json.gz': { sha256: sha256(tagsGz), bytes: tagsGz.length, rawSha256: sha256(tagsBuf), rawBytes: tagsBuf.length },
    'home-top.json': { sha256: sha256(homeTopBuf), bytes: homeTopBuf.length },
  },
};
fs.writeFileSync(path.join(outDir, 'catalog-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log(`[build-catalog] Done!`);
console.log(`  catalog.jsonl.gz : ${(catalogGz.length / 1048576).toFixed(2)} MB (raw ${(catalogBuf.length / 1048576).toFixed(2)} MB)`);
console.log(`  tags.json.gz     : ${(tagsGz.length / 1024).toFixed(1)} KB`);
console.log(`  home-top.json    : ${(homeTopBuf.length / 1024).toFixed(1)} KB`);
console.log(`  version          : ${version} (${rows.length} VNs, ${Object.keys(tagDict).length} tags)`);
