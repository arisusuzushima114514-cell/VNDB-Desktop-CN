/**
 * VNDB Kana API 客户端。
 *
 * 只做三件事：限速、重试、落盘缓存。翻译和本地化在 localize.js 里做。
 * 文档：https://api.vndb.org/kana
 */

import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://api.vndb.org/kana';

/**
 * VNDB 官方限速：**200 请求 / 5 分钟**。
 *
 * 光靠「请求之间至少隔 250ms」是不够的 —— 250ms 意味着 5 分钟能打 1200 个请求，
 * 是限额的 6 倍，建全站索引时必然撞 429。所以这里加了一个**滑动窗口计数器**：
 * 任意 5 分钟内的请求数不超过 MAX_PER_WINDOW，超了就等到最早那次请求滑出窗口。
 */
const MIN_GAP = 250;
const MAX_PER_WINDOW = 180;              // 官方 200，留 10% 余量
const WINDOW_MS = 5 * 60 * 1000;
const MAX_CONCURRENCY = 2;
const TIMEOUT = 20000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 各端点需要向 VNDB 索取的字段（嵌套字段必须显式列出）。 */
export const FIELDS = {
  vnList: [
    'id', 'title', 'alttitle', 'titles{lang,title,latin,official,main}',
    'released', 'olang', 'languages', 'platforms', 'length', 'length_minutes',
    'rating', 'votecount', 'average', 'devstatus',
    'image.url', 'image.thumbnail', 'image.sexual', 'image.violence',
    'developers{id,name,original,type}',
  ].join(', '),
  vnDetail: [
    'id', 'title', 'alttitle', 'titles{lang,title,latin,official,main}', 'aliases',
    'released', 'olang', 'languages', 'platforms', 'length', 'length_minutes', 'length_votes',
    'rating', 'votecount', 'average', 'devstatus', 'description',
    'image.id', 'image.url', 'image.thumbnail', 'image.sexual', 'image.violence', 'image.dims',
    'screenshots{id,url,thumbnail,sexual,violence,dims}',
    'relations{id,relation,relation_official,title,titles{lang,title,main},image.url,image.thumbnail,released,rating,votecount}',
    'tags{id,name,rating,spoiler,lie,category,description}',
    'developers{id,name,original,type}',
    'editions{eid,name,official}',
    'staff{id,aid,eid,role,note,name,original}',
    'va{note,character{id,name,original,image.url},staff{id,name,original}}',
    'extlinks{url,label,name,id}',
  ].join(', '),
  releaseList: ['id', 'title', 'released', 'minage', 'has_ero', 'official', 'platforms', 'languages{lang,title,latin,mtl}', 'media{medium,qty}', 'producers{id,name,developer,publisher}', 'vns{id,title}'].join(', '),
  producerList: ['id', 'name', 'original', 'type', 'lang', 'aliases', 'description', 'extlinks{url,label,name}'].join(', '),
  producerDetail: ['id', 'name', 'original', 'type', 'lang', 'aliases', 'description', 'extlinks{url,label,name}'].join(', '),
  characterList: ['id', 'name', 'original', 'aliases', 'description', 'image.url', 'image.sexual', 'blood_type', 'height', 'weight', 'bust', 'waist', 'hips', 'cup', 'age', 'birthday', 'sex', 'gender', 'vns{id,title,role,spoiler,release{id,title}}'].join(', '),
  tagList: ['id', 'name', 'description', 'category', 'vn_count'].join(', '),
  tagDetail: ['id', 'name', 'aliases', 'description', 'category', 'vn_count'].join(', '),
  // 注意：trait 端点没有 vn_count，也没有 category，只有 char_count。
  traitList: ['id', 'name', 'description', 'group_id', 'group_name', 'char_count'].join(', '),
  traitDetail: ['id', 'name', 'aliases', 'description', 'group_id', 'group_name', 'char_count', 'sexual'].join(', '),
};

/**
 * VNDB 把「搜索」也当成过滤器用，这里把前端传来的简单条件翻译成 Kana 的过滤器语法。
 */
export class Vndb {
  constructor({ cacheFile, token = null, cacheTtl = 6 * 3600 * 1000 } = {}) {
    this.cacheFile = cacheFile;
    this.token = token;
    this.cache = new Map(); // key -> { t, v }
    this.disk = new Map();
    this.cacheTtl = cacheTtl;
    this.stats = { requests: 0, hits: 0, errors: 0, throttled: 0 };
    this.lastCall = 0;
    this.window = []; // 最近 5 分钟内每次请求的时间戳，用来卡 200/5min
    this.queue = Promise.resolve();
    this.loadCache();
  }

  /** 滑动窗口限速：任意 5 分钟内不超过 MAX_PER_WINDOW 个请求。 */
  async #respectWindow() {
    for (;;) {
      const now = Date.now();
      while (this.window.length && now - this.window[0] > WINDOW_MS) this.window.shift();
      if (this.window.length < MAX_PER_WINDOW) return;
      const wait = this.window[0] + WINDOW_MS - now + 50;
      if (wait <= 0) return;
      await sleep(Math.min(wait, 60000));
    }
  }

  loadCache() {
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      for (const [k, v] of Object.entries(raw)) this.disk.set(k, v);
    } catch (e) {
      console.warn('[VNDB 缓存] 读取失败：' + e.message);
    }
  }

  flush() {
    if (!this.cacheFile || !this.disk.size) return false;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(this.cacheFile + '.tmp', JSON.stringify(Object.fromEntries(this.disk)));
      fs.renameSync(this.cacheFile + '.tmp', this.cacheFile);
      return true;
    } catch (e) {
      console.warn('[VNDB 缓存] 写入失败：' + e.message);
      return false;
    }
  }

  /** GET 请求（/schema、/stats 之类）。 */
  async get(endpoint, { ttl = this.cacheTtl } = {}) {
    return this.#cached('GET ' + endpoint, ttl, async () => {
      const r = await this.#fetch(BASE + endpoint);
      return r;
    });
  }

  /**
   * POST 查询。body 直接使用 Kana 的查询 DSL。
   * @param {string} endpoint 'vn' | 'release' | 'producer' | 'character' | 'staff' | 'tag' | 'trait' | 'quote' | 'ulist'
   */
  async post(endpoint, body, { ttl = this.cacheTtl } = {}) {
    const key = 'POST ' + endpoint + ' ' + JSON.stringify(body);
    return this.#cached(key, ttl, async () => {
      const r = await this.#fetch(BASE + '/' + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return r;
    });
  }

  async #cached(key, ttl, fn) {
    const now = Date.now();
    const mem = this.cache.get(key);
    if (mem && now - mem.t < ttl) { this.stats.hits++; return mem.v; }
    const disk = this.disk.get(key);
    if (disk && now - disk.t < ttl) {
      this.stats.hits++;
      this.cache.set(key, disk);
      return disk.v;
    }
    const v = await fn();
    const entry = { t: now, v };
    this.cache.set(key, entry);
    this.disk.set(key, entry);
    // 缓存不是无限的：攒够 400 条落一次盘，字符串化很贵
    this.pendingWrites = (this.pendingWrites || 0) + 1;
    if (this.pendingWrites >= 400) this.flush();
    return v;
  }

  /**
   * 串行 + 最小间隔，避免触发限速；网络错误与 429/5xx 时退避重试。
   *
   * 注意：重试**必须用循环**，不能在 `run` 里递归调用 `#fetch`。
   * 递归会有两个后果：新请求被排到 `this.queue`，而此刻 `this.queue` 正是当前这个
   * 尚未 settle 的 promise，于是新请求等旧请求、旧请求等新请求 —— 死锁。
   * 表现是 Node 报 `Warning: Detected unsettled top-level await`，整个对齐脚本卡死。
   */
  #fetch(url, options = {}) {
    const run = async () => {
      const maxAttempts = 5;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await this.#respectWindow();
        const wait = this.lastCall + MIN_GAP - Date.now();
        if (wait > 0) await sleep(wait);
        this.lastCall = Date.now();
        this.stats.requests++;
        this.window.push(this.lastCall);

        const headers = { 'User-Agent': 'vndb-cn/1.0 (personal fan project)', ...(options.headers || {}) };
        if (this.token) headers.Authorization = 'Token ' + this.token;

        let res;
        try {
          res = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(TIMEOUT) });
        } catch (e) {
          if (attempt < 3) { await sleep(600 * attempt); continue; }
          this.stats.errors++;
          throw new Error('VNDB 网络错误：' + e.message);
        }

        if (res.status === 429 || res.status >= 500) {
          this.stats.throttled = (this.stats.throttled || 0) + 1;
          if (attempt < maxAttempts) {
            // 429 是「你在 5 分钟窗口里打太多了」，1.5 秒的退避根本不够 ——
            // 必须等到窗口滑过去。指数退避封顶 40 秒。
            const back = res.status === 429
              ? Math.min(40000, 4000 * 2 ** (attempt - 1))
              : Math.min(8000, 1200 * attempt);
            await sleep(back);
            continue;
          }
        }
        if (!res.ok) {
          this.stats.errors++;
          let detail = '';
          try {
            const text = await res.text();
            try {
              const j = JSON.parse(text);
              detail = j.message || j.detail || text.slice(0, 200);
            } catch {
              detail = text.trim().slice(0, 200); // VNDB 的错误体有时是纯文本
            }
          } catch { /* 读不到正文就算了 */ }
          const err = new Error('VNDB ' + res.status + (detail ? '：' + detail : ''));
          err.status = res.status;
          throw err;
        }
        return res.json();
      }
      throw new Error('VNDB 重试 ' + maxAttempts + ' 次仍失败：' + url);
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  health() {
    return { ...this.stats, cacheEntries: this.disk.size };
  }
}

/** 供多处复用的串行池。 */
export async function pool(items, size, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
      while (cursor < items.length) {
        const i = cursor++;
        results[i] = await worker(items[i], i);
      }
    }),
  );
  return results;
}
