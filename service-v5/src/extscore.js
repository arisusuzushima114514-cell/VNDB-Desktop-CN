/**
 * 外部评分（Bangumi 番组计划）抓取。
 *
 * 为什么单独一个模块：
 *   1. api.bgm.tv 在国内常常连不上，本机也是——必须能走本地 HTTP 代理（Clash 之类）；
 *   2. 匹配是「宁可没有，不可配错」：只接受名字规范化后完全一致的条目，
 *      模糊匹配只在前缀 + 年份吻合时才用，否则返回 null，前端就不显示这一格。
 *
 * 数据来源全是公开 GET：
 *   POST https://api.bgm.tv/v0/search/subjects  {keyword, filter:{type:[4]}}  → data[].rating{score,total,rank}
 *
 * 关于「批评空间」（ErogameScape）：它没有公开 API，只能解析 HTML；实测
 * erogamescape.dyndns.org 直连与走代理都 ECONNRESET（站点长期不稳），所以不做。
 */

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const SEARCH_URL = 'https://api.bgm.tv/v0/search/subjects?limit=10';
const UA = 'VNDB-CN/1.2.4 (local personal client)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ 代理 */

let cachedProxy;   // undefined = 还没探测；null = 不用代理
let proxyProbeAt = 0;
let proxyProbing = null;
const PROXY_MISS_TTL = 60_000;

function envProxy() {
  const raw = process.env.VNDB_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy || '';
  if (!raw) return null;
  try {
    const u = new URL(raw.includes('://') ? raw : 'http://' + raw);
    return { host: u.hostname, port: Number(u.port || 80) };
  } catch { return null; }
}

/** 常见本地代理端口：Clash / Clash Verge / v2rayN / Shadowsocks。 */
const LOCAL_PROXY_PORTS = [7897, 7890, 10809, 10808, 1080];

/**
 * 直连 8 秒探一次 api.bgm.tv；不通就把本地常见代理端口挨个试。
 * 结果缓存起来，一次进程只探一次，避免每个详情页都等 8 秒。
 */
export async function resolveProxy() {
  if (cachedProxy !== undefined) {
    if (cachedProxy !== null || Date.now() - proxyProbeAt < PROXY_MISS_TTL) return cachedProxy;
  }
  if (proxyProbing) return proxyProbing;
  proxyProbing = (async () => {
    try {
      const fromEnv = envProxy();
      if (fromEnv) {
        const ok = await tunnelGet('https://api.bgm.tv/v0/subjects/13', fromEnv, 3000).then((r) => r && r.status === 200).catch(() => false);
        if (ok) { cachedProxy = fromEnv; proxyProbeAt = Date.now(); return cachedProxy; }
      }
      const direct = await directGet('https://api.bgm.tv/v0/subjects/13', 3000).then((r) => r && r.status === 200).catch(() => false);
      if (direct) { cachedProxy = null; proxyProbeAt = Date.now(); return cachedProxy; }
      for (const port of LOCAL_PROXY_PORTS) {
        const p = { host: '127.0.0.1', port };
        const ok = await tunnelGet('https://api.bgm.tv/v0/subjects/13', p, 2000).then((r) => r && r.status === 200).catch(() => false);
        if (ok) { cachedProxy = p; proxyProbeAt = Date.now(); return cachedProxy; }
      }
      cachedProxy = null;
      proxyProbeAt = Date.now();
      return cachedProxy;
    } finally {
      proxyProbing = null;
    }
  })();
  return proxyProbing;
}

/* ------------------------------------------------------------ HTTP 小工具 */

function directGet(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = https.request(url, {
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeout: timeoutMs,
    }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    req.end();
  });
}

/** 通过 HTTP 代理的 CONNECT 隧道发请求（不依赖任何第三方库，也支持 POST）。 */
export function tunnelGet(url, proxy, timeoutMs, { method = 'GET', body = null } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const target = u.hostname + ':443';
    const conn = http.request({
      host: proxy.host, port: proxy.port, method: 'CONNECT', path: target,
      headers: { Host: target, 'User-Agent': UA }, timeout: timeoutMs,
    });
    conn.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); resolve(null); return; }
      const headers = { Host: u.hostname, 'User-Agent': UA, Accept: 'application/json' };
      if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(body); }
      const req = http.request({
        host: '127.0.0.1', port: 1, path: u.pathname + u.search, method,
        createConnection: () => tls.connect({ socket, servername: u.hostname }),
        headers, timeout: timeoutMs,
      }, (rs) => {
        let text = '';
        rs.on('data', (d) => { text += d; });
        rs.on('end', () => resolve({ status: rs.statusCode, text }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', () => resolve(null));
      if (body) req.write(body);
      req.end();
    });
    conn.on('timeout', () => conn.destroy(new Error('timeout')));
    conn.on('error', () => resolve(null));
    conn.end();
  });
}

export async function postJson(url, payload, timeoutMs = 12000) {
  const proxy = await resolveProxy();
  const body = JSON.stringify(payload);
  const res = proxy
    ? await tunnelGet(url, proxy, timeoutMs, { method: 'POST', body })
    : await directPost(url, body, timeoutMs);
  if (!res || res.status !== 200) return null;
  try { return JSON.parse(res.text); } catch { return null; }
}

function directPost(url, body, timeoutMs) {
  return new Promise((resolve) => {
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'User-Agent': UA, Accept: 'application/json',
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      },
      timeout: timeoutMs,
    }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    req.write(body);
    req.end();
  });
}

/* ---------------------------------------------------------------- 匹配 */

/** 全角转半角、去标点/空白/大小写，用于判断「是不是同一个名字」。 */
export function normalizeName(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[~～\-‐‑–—_/／:：;；,，.。!！?？'’"“”()（）[\]［］【】「」『』<>《》+＋&＆×*·・|｜]/g, '');
}

function yearOf(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})/);
  return m ? Number(m[1]) : null;
}

/**
 * VNDB 的 `title` 字段是**字符串**（正名），不是 `{original,display}` 对象；
 * 只有 `loc.vnDetail()` 本地化之后才变成对象。两种形状都要吃得下 ——
 * 早先只处理对象形状，导致服务端传进来的真行一个关键词都取不到，全部「无匹配」。
 */
export function titleList(vn) {
  const out = [];
  const push = (v) => { const s = String(v == null ? '' : v).trim(); if (s) out.push(s); };
  const t = vn && vn.title;
  if (typeof t === 'string') push(t);
  else if (t && typeof t === 'object') { push(t.original); push(t.display); push(t.zhNative); push(t.romaji); }
  for (const e of (vn && vn.titles) || []) push(e && e.title);
  push(vn && vn.alttitle);
  for (const a of (vn && vn.aliases) || []) push(a);
  return out;
}

/**
 * 「短名」：把副标题切掉 —— `Ever17 -the out of infinity-` → `Ever17`。
 * 只切带空格的破折号或波浪线，`Muv-Luv`、`STEINS;GATE` 这种连字符原件不动。
 */
export function shortTitle(raw) {
  const s = String(raw || '');
  // 破折号后面不一定有空格（`Ever17 -the out of infinity-`），所以后半段的空白是可选的；
  // 但破折号前面必须有空格，否则 `Muv-Luv`、`STEINS;GATE` 会被切坏。
  const head = s.split(/\s+[-–—]|\s*[～~]\s*/)[0].trim();
  return head && head.length >= 4 && head.length < s.length ? head : '';
}

/**
 * 从 Bangumi 搜索结果里挑出「确定是这部作品」的一条。
 *
 * 规则（宁缺毋滥），tier 越大越可信：
 *   3 = 与完整标题规范化后完全一致（`Ever17 -the out of infinity-`）
 *   2 = 只与切掉副标题的短名一致（`Ever17`），要求短名 ≥6 字符，且年份对得上
 *   1 = 互相前缀 + 年份相差 ≤1
 *   0 = 不要（返回 null，前端就不显示这一格）
 * 同 tier 时按「年份吻合 > 评分人数」排 —— 同一部作品在 Bangumi 常有多个条目
 * （原版 / 重制 / 合集），人数多的通常才是主条目，但年份对不上的重制版不能抢走原版。
 */
export function pickSubject(list, vn) {
  const raw = titleList(vn);
  const full = raw.map(normalizeName).filter((x) => x.length >= 2);
  const short = raw.map(shortTitle).filter(Boolean).map(normalizeName).filter((x) => x.length >= 6);
  const titles = [...new Set([...full, ...short])];
  if (!titles.length) return null;
  const vnYear = yearOf(vn.released);
  const shortSet = new Set(short);

  const scored = [];
  for (const item of list || []) {
    if (!item) continue;
    if (!item.rating || typeof item.rating.score !== 'number' || !(Number(item.rating.total) > 0) || !(item.rating.score > 0)) {
      continue;
    }
    const names = [item.name, item.name_cn].filter(Boolean).map(normalizeName);
    let tier = 0;
    for (const n of names) {
      if (!n) continue;
      if (full.includes(n)) { tier = Math.max(tier, 3); continue; }
      if (shortSet.has(n)) { tier = Math.max(tier, 2); continue; }
      if (titles.some((t) => (t.startsWith(n) || n.startsWith(t)) && Math.min(t.length, n.length) >= 4)) tier = Math.max(tier, 1);
    }
    if (!tier) continue;
    const itemYear = yearOf(item.date || item.air_date);
    const yearOk = vnYear != null && itemYear != null ? Math.abs(itemYear - vnYear) <= 1 : null;
    // 短名匹配 / 前缀匹配都必须年份对得上（不能把 2011 的重制版认成 2002 的原作）；
    // 年份任何一边缺失时放过短名、但前缀仍然要求年份确认。
    if (tier === 2 && yearOk === false) continue;
    if (tier === 1 && yearOk !== true) continue;
    scored.push({
      item, tier,
      votes: Number(item.rating && item.rating.total) || 0,
      yearBonus: yearOk ? 1 : 0,
    });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => (b.tier - a.tier) || (b.yearBonus - a.yearBonus) || (b.votes - a.votes));
  const best = scored[0];
  return {
    id: best.item.id,
    name: best.item.name_cn || best.item.name,
    score: Math.round(best.item.rating.score * 10) / 10,
    count: Number(best.item.rating.total) || 0,
    rank: best.item.rating.rank || null,
    url: 'https://bgm.tv/subject/' + best.item.id,
    matched: best.tier >= 2 ? 'exact' : 'prefix',
    // 内部用，不对外：给 lookupBangumi 判断「够不够硬、还要不要换个关键词再搜一次」。
    _tier: best.tier,
    _yearOk: best.yearBonus,
  };
}

/** 去掉内部字段。 */
function publicShape(hit) {
  if (!hit) return null;
  const { _tier, _yearOk, ...rest } = hit;
  return rest;
}

/* --------------------------------------------------------------- 对外接口 */

const memory = new Map();   // vnId -> { t, data }
const MEM_TTL = 6 * 3600 * 1000;
const DISK_TTL = 30 * 24 * 3600 * 1000;      // 有结果：30 天
const DISK_TTL_MISS = 24 * 3600 * 1000;      // 没匹配上：1 天后再试一次

let cacheFile = null;
let diskCache = null;   // { v17: { at, data } }

/** 由 server.js 在启动时指定落盘位置（<数据目录>/cache/extscores.json）。 */
export function configureExtScore({ cacheFile: file }) {
  cacheFile = file;
  diskCache = null;
}

function loadDisk() {
  if (diskCache) return diskCache;
  diskCache = {};
  if (!cacheFile) return diskCache;
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (raw && typeof raw === 'object') diskCache = raw;
  } catch { /* 没有缓存文件是正常情况 */ }
  return diskCache;
}

function saveDisk() {
  if (!cacheFile || !diskCache) return;
  const tmp = cacheFile + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(diskCache), 'utf8');
    fs.renameSync(tmp, cacheFile);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/**
 * 查一部作品的 Bangumi 评分。失败/没匹配上返回 null（调用方不要抛错）。
 * @param {object} vn 需要 title.original / title.display / alttitle / released
 */
export async function lookupBangumi(vn, { fresh = false } = {}) {
  if (!vn || !vn.id) return null;
  const hit = memory.get(vn.id);
  if (!fresh && hit && Date.now() - hit.t < MEM_TTL) return hit.data;

  if (!fresh) {
    const disk = loadDisk()[vn.id];
    const ttl = disk && disk.data ? DISK_TTL : DISK_TTL_MISS;
    if (disk && Date.now() - disk.at < ttl) {
      memory.set(vn.id, { t: Date.now(), data: disk.data });
      return disk.data;
    }
  }

  // 关键词：正名 + 切掉副标题的短名（Bangumi 的条目多半只写短名）+ 别名。
  // 最多试 3 个，再多会被 Bangumi 限速。
  const raw = titleList(vn);
  const keywords = [...new Set([
    raw[0],
    ...raw.map(shortTitle),
    ...raw.slice(1),
  ].filter(Boolean))].slice(0, 3);

  /**
   * 每个关键词都搜一遍，结果**合并**再择优，而不是「第一个搜出东西的就收」。
   *
   * 为什么必须合并：Bangumi 的搜索是模糊的，第一个关键词往往只能召回同名重制版。
   * 实测 v17：搜 `Ever17 -the out of infinity-` 只回来 2011 年那个「Ever17」（325 人评），
   * 真正的原作（2002，9961 人评）只在搜 `Ever17` 时才出现 —— 提前 break 就会
   * 把 8.4 当成这部作品的分，而正确答案是 9.1。
   * 搜到「完整同名 + 年份吻合」就已经够硬，这时才提前收工。
   */
  const pool = [];
  const seen = new Set();
  let found = null;
  for (const kw of keywords) {
    const json = await postJson(SEARCH_URL, { keyword: kw, filter: { type: [4] } });
    if (json && Array.isArray(json.data) && json.data.length) {
      for (const item of json.data) {
        if (!item || !item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        pool.push(item);
      }
      found = pickSubject(pool, vn);
      if (found && found._tier >= 3 && found._yearOk) break;
    }
    await sleep(120);
  }
  found = publicShape(found);
  memory.set(vn.id, { t: Date.now(), data: found });
  const disk = loadDisk();
  disk[vn.id] = { at: Date.now(), data: found };
  saveDisk();
  return found;
}

export function __resetProxyCache() { cachedProxy = undefined; proxyProbeAt = 0; }
