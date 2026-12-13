import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const BASE = 'https://api.vndb.org/kana';
const DEFAULT_TTL = 6 * 3600_000;
const BUDGET = 8500; // enqueue to complete body, not per retry
const MIN_GAP = 250, WINDOW = 300_000, MAX_CALLS = 180;
const MAX_ACTIVE = 3, REGULAR_ACTIVE = MAX_ACTIVE - 1, MAX_PENDING = 36;
const MAX_ENTRIES = 220, MAX_BYTES = 4 * 1024 * 1024, MAX_ENTRY_BYTES = 512 * 1024;
const CATALOG_ENDPOINTS = new Set(['vn', 'release', 'tag', 'trait', 'producer', 'character']);

function problem(status, message) { return Object.assign(new Error(message), { status }); }
const timeout = () => problem(504, 'VNDB 查询超时，可重试。');
const busy = () => problem(429, 'VNDB 正在限流，请稍后重试。');
function level(priority) { return priority === 'detail' ? 2 : priority === 'background' ? 0 : 1; }

// The durable cache contains only public data keyed by a fixed stats request, a
// public item ID, or an unfiltered/date-only list. Never persist typed searches.
function diskKey(key) {
  if (key === 'GET /stats') return true;
  const match = /^POST (vn|release) (\{.+\})$/.exec(key);
  if (!match) return false;
  try {
    const query = JSON.parse(match[2]);
    if (Object.keys(query).some(k => !['fields','filters','results','sort','reverse','page','count'].includes(k))) return false;
    const f = query.filters;
    if (!Array.isArray(f)) return false;
    const id = f => Array.isArray(f) && f.length === 3 && f[0] === 'id' && f[1] === '=' && /^v\d+$/.test(f[2]);
    if (match[1] === 'release') return f.length === 3 && f[0] === 'vn' && f[1] === '=' && id(f[2]);
    return f.length === 0 || id(f) || (f[0] === 'and' && f.length === 3 && f.slice(1).every(x =>
      Array.isArray(x) && x.length === 3 && x[0] === 'released' && ['>=','<='].includes(x[1]) && /^\d{4}-\d{2}-\d{2}$/.test(x[2])));
  } catch { return false; }
}

export class NativeKana {
  constructor({ cacheFile } = {}) {
    this.cacheFile = cacheFile;
    this.cache = new Map();
    this.cacheBytes = 0;
    this.dirty = false;
    this.pending = [];
    this.inFlight = new Map();
    this.active = 0;
    this.starts = [];
    this.pausedUntil = 0;
    this.timer = null;
    this.stats = { requests: 0, hits: 0, errors: 0, throttled: 0 };
    this.load();
  }

  load() {
    if (!this.cacheFile) return;
    try {
      const st = fs.lstatSync(this.cacheFile);
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BYTES + 1024) return;
      const items = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (!Array.isArray(items)) return;
      const now = Date.now();
      for (const item of items.slice(-MAX_ENTRIES)) {
        if (!Array.isArray(item) || item.length !== 3) continue;
        const [key, t, value] = item;
        if (typeof key !== 'string' || !diskKey(key) || !Number.isSafeInteger(t) || t > now || now-t >= DEFAULT_TTL || !value || typeof value !== 'object') continue;
        this.remember(key, value, t);
      }
      this.dirty = false;
    } catch { /* first launch or unusable cache; it is not the source of truth */ }
  }

  remember(key, value, when) {
    const bytes = Buffer.byteLength(JSON.stringify([key, when, value])) + 2;
    const disk = diskKey(key);
    const previous = this.cache.get(key);
    if (previous) { this.cache.delete(key); this.cacheBytes -= previous.bytes; }
    this.dirty ||= disk;
    if (bytes > MAX_ENTRY_BYTES) return;
    this.cache.set(key, { when, value, bytes, disk });
    this.cacheBytes += bytes;
    while (this.cache.size > MAX_ENTRIES || this.cacheBytes > MAX_BYTES) {
      const first = this.cache.keys().next().value;
      const entry = this.cache.get(first);
      this.cacheBytes -= entry.bytes;
      this.dirty ||= entry.disk;
      this.cache.delete(first);
    }
  }

  flush() {
    if (!this.cacheFile || !this.dirty) return false;
    const temp = this.cacheFile + '.' + randomBytes(6).toString('hex') + '.tmp';
    try {
      const dir = fs.lstatSync(path.dirname(this.cacheFile));
      if (!dir.isDirectory() || dir.isSymbolicLink()) return false;
      const file = fs.lstatSync(this.cacheFile, { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.isSymbolicLink())) return false;
      const now = Date.now();
      const rows = [...this.cache].filter(([, x]) => x.disk && now-x.when < DEFAULT_TTL)
        .map(([key, x]) => [key, x.when, x.value]);
      fs.writeFileSync(temp, JSON.stringify(rows), { flag: 'wx' });
      fs.renameSync(temp, this.cacheFile);
      this.dirty = false;
      return true;
    } catch {
      try { fs.unlinkSync(temp); } catch { /* no temporary file */ }
      return false;
    }
  }

  get(endpoint, { ttl = DEFAULT_TTL, priority } = {}) {
    if (endpoint !== '/stats') return Promise.reject(problem(400, '不支持的 VNDB 路径。'));
    return this.request('GET ' + endpoint, ttl, level(priority), BASE + endpoint);
  }

  post(endpoint, body, { ttl = DEFAULT_TTL, priority } = {}) {
    if (!CATALOG_ENDPOINTS.has(endpoint)) return Promise.reject(problem(400, '不支持的 VNDB 资料类别。'));
    const json = JSON.stringify(body);
    return this.request('POST ' + endpoint + ' ' + json, ttl, level(priority), BASE + '/' + endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json,
    });
  }

  request(key, ttl, priority, url, options) {
    const now = Date.now();
    const hit = this.cache.get(key);
    if (ttl > 0 && hit && now-hit.when < ttl) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      this.stats.hits++;
      return Promise.resolve(hit.value);
    }
    const flightKey = (ttl > 0 ? 'normal:' : 'fresh:') + key;
    const shared = this.inFlight.get(flightKey);
    if (shared) {
      if (!shared.started && priority > shared.priority) { shared.priority = priority; this.pump(); }
      return shared.promise;
    }
    if (this.pausedUntil > now || this.pending.length >= MAX_PENDING) return Promise.reject(busy());
    const job = { key, flightKey, priority, url, options, controller: new AbortController() };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    this.inFlight.set(flightKey, job);
    this.pending.push(job);
    job.deadline = setTimeout(() => {
      this.finish(job, timeout());
      job.controller.abort();
      this.pump();
    }, BUDGET);
    this.pump();
    return job.promise;
  }

  pump() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length) return;
    const now = Date.now();
    while (this.starts.length && now-this.starts[0] >= WINDOW) this.starts.shift();
    if (this.pausedUntil > now || this.starts.length >= MAX_CALLS) {
      for (const job of this.pending.slice()) this.finish(job, busy());
      return;
    }
    if (this.active >= MAX_ACTIVE) return;
    let selected = -1;
    for (let i = 0; i < this.pending.length; i++) {
      const priority = this.pending[i].priority;
      if (this.active >= REGULAR_ACTIVE && priority !== 2) continue;
      if (selected < 0 || priority > this.pending[selected].priority) selected = i;
    }
    if (selected < 0) return;
    const wait = this.starts.length ? MIN_GAP + this.starts.at(-1) - now : 0;
    if (wait > 0) { this.timer = setTimeout(() => this.pump(), wait); return; }
    const [job] = this.pending.splice(selected, 1);
    job.started = true;
    this.active++;
    this.starts.push(now);
    this.stats.requests++;
    this.send(job).then(
      value => this.finish(job, null, value),
      error => this.finish(job, error),
    ).finally(() => { this.active--; this.pump(); });
    this.pump();
  }

  async send(job) {
    let res;
    try {
      res = await fetch(job.url, { ...job.options, redirect: 'error', signal: job.controller.signal,
        headers: { 'User-Agent': 'vndb-cn/1.0 (personal fan project)', ...job.options?.headers } });
    } catch { throw problem(502, '无法连接 VNDB，可重试。'); }
    if (!res.ok) {
      if (res.status === 429) {
        const header = res.headers.get('retry-after');
        const seconds = header && /^\d+$/.test(header) ? Number(header) : (Date.parse(header || '') - Date.now()) / 1000;
        this.pausedUntil = Date.now() + Math.min(300_000, Math.max(2000, Number.isFinite(seconds) ? seconds*1000 : 12_000));
      }
      if (res.body) res.body.cancel().catch(() => {});
      if (res.status === 429) throw busy();
      throw problem(res.status, 'VNDB 暂时没有返回可用资料。');
    }
    try { return await res.json(); }
    catch { throw problem(502, '未能读取 VNDB 响应，可重试。'); }
  }

  finish(job, error, value) {
    if (this.inFlight.get(job.flightKey) !== job) return;
    clearTimeout(job.deadline);
    this.inFlight.delete(job.flightKey);
    const position = this.pending.indexOf(job);
    if (position !== -1) this.pending.splice(position, 1);
    if (error) {
      this.stats.errors++;
      if (error.status === 429) this.stats.throttled++;
      job.reject(error);
    } else if (!value || typeof value !== 'object') {
      this.stats.errors++;
      job.reject(problem(502, 'VNDB 响应格式错误。'));
    } else {
      this.remember(job.key, value, Date.now());
      job.resolve(value);
    }
  }

  health() { return { ...this.stats, cacheEntries: this.cache.size }; }
}
