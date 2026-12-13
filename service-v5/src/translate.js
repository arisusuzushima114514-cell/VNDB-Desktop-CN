/**
 * 翻译引擎。
 *
 * 数据源是英文（部分日文）的 VNDB 数据库，这里负责把它变成中文：
 *   1. 本地词表（data/glossary.json）—— 术语、标签、枚举，人工校对，优先命中；
 *   2. 磁盘缓存（data/cache/translations.json）—— 翻译过的字符串永久复用；
 *   3. 在线免费接口，按 彩云小译 → 有道 → MyMemory 的顺序降级。
 *
 * 已经是中文的字符串原样返回，不浪费请求。
 * VNDB 的格式标记（[url=...]、[spoiler]、[b] …）不送去翻译，
 * 而是把文本切成「正文段 / 标记」交替的序列，只翻正文段再拼回去，
 * 这样标记永远不会被接口拆坏。
 */

import fs from 'node:fs';
import path from 'node:path';

const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const HAN_G = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const KANA = /[\u3040-\u309f\u30a0-\u30ff]/;
const WORDY_G = /[A-Za-z\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g;

/** VNDB 的格式标记，如 [url=...]、[spoiler]、[b]、[code]。 */
const FORMAT_CODE = /\[[^[\]]{0,300}\]/g;

const BATCH_MAX_ITEMS = 24;
const BATCH_MAX_CHARS = 3000;
const PIECE_MAX_CHARS = 3500;
const LONG_TEXT_FASTPATH = 380;

/** 彩云小译两次请求之间的最小间隔（毫秒），避免触发 403 限流。 */
const CAIYUN_MIN_GAP = 700;
const CAIYUN_BLOCK_MS = 45000;
const YOUDAO_MIN_GAP = 2200;
const YOUDAO_BLOCK_MS = 30000;

/** 同一条文本翻失败后的冷却时间：冷却期内原样返回，不再重打接口。 */
const FAIL_TTL_MS = 10 * 60 * 1000;
/** 同一服务商连续失败多少次就先歇一会儿（避免限流雪上加霜）。 */
const FAIL_STREAK_LIMIT = 4;
const FAIL_STREAK_BLOCK_MS = 20000;
/** 整批失败后，只有批次小于这个条数才值得逐条重试（否则请求量会翻几十倍）。 */
const SINGLE_RETRY_MAX_ITEMS = 8;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 判断一段文本是否已经是中文（日文假名一律不算，因为日文需要翻译）。 */
export function isMostlyChinese(text) {
  if (KANA.test(text)) return false;
  const han = (text.match(HAN_G) || []).length;
  const wordy = (text.match(WORDY_G) || []).length;
  if (wordy === 0) return true; // 纯数字/符号，不用翻
  return han / wordy > 0.45;
}

function normKey(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/** 把文本切成 [正文段, 标记, 正文段, 标记, …] 并保留顺序。 */
export function splitByCodes(text) {
  const parts = [];
  let last = 0;
  FORMAT_CODE.lastIndex = 0;
  let m;
  while ((m = FORMAT_CODE.exec(text)) !== null) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index) });
    parts.push({ code: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  if (!parts.length) parts.push({ text });
  return parts;
}

export class Translator {
  constructor({ cacheFile, glossaryFile, providerTimeoutMs, strictProviderResults } = {}) {
    this.providerTimeoutMs = providerTimeoutMs;
    this.strictProviderResults = !!strictProviderResults;
    this.cacheFile = cacheFile;
    this.cache = new Map(); // 'from\u0000原文' -> 中文
    this.glossary = new Map(); // 归一化英文（小写）-> 中文
    this.inflight = new Map(); // 同上 -> Promise（并发去重）
    this.failUntil = new Map(); // 同上 -> 时间戳（负缓存，冷却期内不再重试）
    this.dirty = false;
    this.stats = { cacheHit: 0, glossary: 0, translated: 0, failed: 0, skipped: 0, apiCalls: 0, enqueued: 0 };
    this.providerHealth = {};
    this.blockedUntil = {}; // 服务商 -> 时间戳
    this.lastCall = {}; // 服务商 -> 时间戳
    this.failStreak = {}; // 服务商 -> 连续失败次数
    this.queue = {}; // 服务商 -> Promise 链，用于串行节流
    this.pending = new Map(); // 'from\u0000原文' -> {text, from}，等后台 worker 消化
    this.active = new Set(); // 包括已从队列取出但尚未完成的文本
    this.pendingSignals = 0; // 每次请求观察到未翻好文本的单调计数
    this.draining = false; // 后台 worker 是否正在跑
    this.providers = [
      ['彩云小译', (t, f) => this.#caiyun(t, f)],
      ['MyMemory', (t, f) => this.#mymemory(t, f)],
      ['有道翻译', (t, f) => this.#youdao(t, f)],
    ];
    this.#loadGlossary(glossaryFile);
    this.loadCache();
  }

  // ------------------------------------------------------------ 初始化 / 持久化
  #loadGlossary(glossaryFile) {
    if (!glossaryFile || !fs.existsSync(glossaryFile)) return;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(glossaryFile, 'utf8'));
    } catch (e) {
      console.warn('[词表] 解析失败：' + e.message);
      return;
    }
    // 注意顺序：后面的桶会覆盖前面的同名词条。
    // terms 是界面/通用术语，tags/traits 是 VNDB 数据里的专有名称；
    // 同一个英文词（如 Long、Short）在两边含义不同时，应以 VNDB 数据的释义为准，所以 tags/traits 放最后。
    for (const bucket of ['terms', 'tags', 'traits']) {
      const section = raw[bucket];
      if (!section || typeof section !== 'object') continue;
      for (const [en, zh] of Object.entries(section)) {
        if (en.startsWith('_')) continue;
        this.glossary.set(normKey(en).toLowerCase(), zh);
      }
    }
    console.log('[词表] 载入 ' + this.glossary.size + ' 条人工译名');
  }

  loadCache() {
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      for (const [k, v] of Object.entries(raw)) this.cache.set(k, v);
      console.log('[翻译缓存] 载入 ' + this.cache.size + ' 条');
    } catch (e) {
      console.warn('[翻译缓存] 读取失败：' + e.message);
    }
  }

  clearCache() {
    const prevSize = this.cache.size;
    this.cache.clear();
    this.failUntil.clear();
    this.blockedUntil = {};
    this.dirty = false;
    if (this.cacheFile) {
      try { if (fs.existsSync(this.cacheFile)) fs.unlinkSync(this.cacheFile); } catch { /* ignore */ }
    }
    return prevSize;
  }

  flush() {
    if (!this.dirty || !this.cacheFile) return false;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const obj = {};
      for (const [k, v] of this.cache) obj[k] = v;
      fs.writeFileSync(this.cacheFile + '.tmp', JSON.stringify(obj));
      fs.renameSync(this.cacheFile + '.tmp', this.cacheFile);
      this.dirty = false;
      return true;
    } catch (e) {
      console.warn('[翻译缓存] 写入失败：' + e.message);
      return false;
    }
  }

  /** 查词表 / 缓存，命中返回 {hit:true,value}。 */
  #lookup(text, from) {
    if (!text.trim()) return { hit: true, value: text };
    if (isMostlyChinese(text)) {
      this.stats.cacheHit++;
      return { hit: true, value: text };
    }
    const g = this.glossary.get(normKey(text).toLowerCase());
    if (g !== undefined) {
      this.cache.set(from + '\u0000' + text, g);
      this.dirty = true;
      this.stats.glossary++;
      return { hit: true, value: g };
    }
    const cached = this.cache.get(from + '\u0000' + text);
    if (cached !== undefined) {
      this.stats.cacheHit++;
      return { hit: true, value: cached };
    }
    // 负缓存：这条之前翻失败过，冷却期内直接原样返回，不再去打接口。
    // 否则每次页面加载都会把同样几百条失败文本重打一遍，把限流越拖越久。
    const failedUntil = this.failUntil.get(from + '\u0000' + text);
    if (failedUntil && Date.now() < failedUntil) {
      this.stats.skipped++;
      return { hit: true, value: text };
    }
    return { hit: false };
  }

  // ------------------------------------------------------------ 对外接口
  /**
   * 批量翻译。返回 { 原文: 译文 }，键与传入的原文完全一致。
   * @param {string[]} texts
   * @param {string} from 'auto' | 'en' | 'ja'
   */
  async translateMany(texts, from = 'auto') {
    const unique = [...new Set((texts || []).filter((t) => typeof t === 'string' && t.trim()))];
    const out = {};
    const todo = [];

    for (const text of unique) {
      const key = from + '\u0000' + text;
      const fast = this.#lookup(text, from);
      if (fast.hit) { out[text] = fast.value; continue; }

      const flying = this.inflight.get(key);
      if (flying) { out[text] = await flying; continue; }

      // 切成「正文段 / 标记」序列；标记原样保留，正文段才排队翻译
      const chunks = [];
      const units = [];
      for (const part of splitByCodes(text)) {
        if (part.code !== undefined) { chunks.push({ code: part.code }); continue; }
        const body = part.text;
        if (!body) continue;
        for (const piece of body.length > PIECE_MAX_CHARS ? Translator.splitText(body, PIECE_MAX_CHARS) : [body]) {
          const unitHit = this.#lookup(piece, from);
          if (unitHit.hit) { chunks.push({ code: unitHit.value }); continue; }
          const unit = { piece, key: from + '\u0000' + piece };
          units.push(unit);
          chunks.push({ unit });
        }
      }

      if (!chunks.length) { out[text] = text; continue; }
      if (!units.length) {
        const value = chunks.map((c) => c.code).join('');
        // 只有真的翻出了东西才写缓存；否则会把「没翻出来」当成译文永久存下来
        if (value !== text) { this.cache.set(key, value); this.dirty = true; }
        out[text] = value;
        continue;
      }
      todo.push({ text, key, chunks, units });
    }

    if (!todo.length) return out;

    const allUnits = [];
    for (const item of todo) for (const u of item.units) allUnits.push(u);

    // 分批：同批里的片段各自独立，接口按数组返回，顺序一一对应
    const batches = [];
    let cur = [];
    let curLen = 0;
    for (const u of allUnits) {
      if (cur.length >= BATCH_MAX_ITEMS || (curLen + u.piece.length > BATCH_MAX_CHARS && cur.length)) {
        batches.push(cur); cur = []; curLen = 0;
      }
      cur.push(u); curLen += u.piece.length + 1;
    }
    if (cur.length) batches.push(cur);

    const translated = new Map(); // unit -> 译文
    const job = Translator.pool(batches, 2, async (batch) => {
      const values = await this.#translateBatch(batch.map((u) => u.piece), from);
      batch.forEach((u, i) => translated.set(u, values[i]));
    });
    job.catch(() => {});

    // 在 await 之前登记在途，供并发调用复用
    for (const item of todo) {
      const done = job.then(() =>
        item.chunks.map((c) => (c.unit ? translated.get(c.unit) || c.unit.piece : c.code)).join(''),
      );
      this.inflight.set(item.key, done);
      done.catch(() => {}).finally(() => this.inflight.delete(item.key));
      item.done = done;
    }

    await job;

    for (const item of todo) {
      const value = await item.done.catch(() => item.text);
      out[item.text] = value || item.text;
      const resolved = value && value !== item.text;
      if (resolved) {
        this.cache.set(item.key, value);
        this.dirty = true;
        this.stats.translated++;
      } else {
        this.stats.failed++;
      }
      // 片段级缓存：下次同一段不再请求
      for (const u of item.units) {
        const v = translated.get(u);
        if (v && v !== u.piece) { this.cache.set(u.key, v); this.dirty = true; }
        else { this.failUntil.set(u.key, Date.now() + FAIL_TTL_MS); }
      }
      if (!resolved) this.failUntil.set(item.key, Date.now() + FAIL_TTL_MS);
    }
    return out;
  }

  /** 单条便捷方法。 */
  async translate(text, from = 'auto') {
    if (!text) return text;
    const r = await this.translateMany([text], from);
    return r[text] !== undefined ? r[text] : text;
  }

  /**
   * 只查词表 + 磁盘缓存，绝不碰网络，**同步**返回。
   *
   * 这是给 HTTP 请求路径用的快路径：命中的给中文，没命中的原样返回原文，
   * 并把它们列进 missing，由调用方交给 enqueue() 丢进后台队列。
   * 这样页面加载永远不会被接口耗时拖住。
   *
   * @param {string[]} texts
   * @param {string} from
   * @returns {{map: Map<string, string>, missing: string[]}}
   */
  translateCached(texts, from = 'auto') {
    const map = new Map();
    const missing = [];
    const list = [...new Set((texts || []).filter((t) => typeof t === 'string' && t.trim()))];
    for (const text of list) {
      const r = this.#lookup(text, from);
      if (r.hit) {
        map.set(text, r.value);
      } else {
        map.set(text, text); // 先用原文顶上，翻译好了下次刷新就是中文
        this.pendingSignals++;
        missing.push(text);
      }
    }
    return { map, missing };
  }

  /**
   * 把未命中的文本丢进后台队列，立刻返回（不返回 Promise，不阻塞请求）。
   * @returns {number} 本次新入队的条数
   */
  enqueue(texts, from = 'auto') {
    let added = 0;
    for (const text of texts || []) {
      if (typeof text !== 'string' || !text.trim()) continue;
      const key = from + '\u0000' + text;
      if (this.pending.has(key) || this.active.has(key) || this.inflight.has(key)) continue;
      // 负缓存里的失败文本不再重复排队，否则会把限流越拖越久
      const failedUntil = this.failUntil.get(key);
      if (failedUntil && Date.now() < failedUntil) continue;
      this.pending.set(key, { text, from });
      added++;
    }
    if (added) {
      this.stats.enqueued += added;
      this.#drainQueue();
    }
    return added;
  }

  /** 队列里还有多少条没翻完。 */
  pendingCount() {
    return this.pending.size;
  }

  progress() {
    const queue = this.pending.size;
    const active = Math.max(this.active.size, this.inflight.size);
    return { queue, active, total: queue + active, draining: this.draining,
      complete: queue === 0 && active === 0 && !this.draining,
      translated: this.stats.translated, enqueued: this.stats.enqueued, failed: this.stats.failed };
  }

  /**
   * 后台 worker：逐批把队列里的文本翻掉。
   * 直接复用 translateMany，所以缓存写入、负缓存、去重逻辑全都一致。
   */
  async #drainQueue() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.size) {
        const first = this.pending.values().next().value;
        if (!first) break;
        // 同一个来源语言凑一批；换语言的留到下一轮
        const batch = [];
        for (const [key, item] of this.pending) {
          if (item.from !== first.from) continue;
          batch.push([key, item]);
          if (batch.length >= BATCH_MAX_ITEMS) break;
        }
        if (!batch.length) break;
        for (const [key] of batch) { this.pending.delete(key); this.active.add(key); }
        try {
          await this.translateMany(batch.map(([, item]) => item.text), first.from);
        } catch {
          for (const [key] of batch) this.failUntil.set(key, Date.now() + FAIL_TTL_MS);
        } finally {
          for (const [key] of batch) this.active.delete(key);
        }
        // 让出事件循环：否则服务端会在一大串「冷却中」的立即返回里空转，饿死 HTTP 响应
        await sleep(0);
      }
    } finally {
      this.draining = false;
    }
  }

  // ------------------------------------------------------------ 内部
  /** 简易并发池：同一时刻最多 size 个任务。 */
  static async pool(items, size, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx], idx);
      }
    });
    await Promise.all(runners);
    return results;
  }

  /** 把一段文本拆成不超过 maxLen 的连续片段（尽量在段落/句子边界切开）。 */
  static splitText(text, maxLen = PIECE_MAX_CHARS) {
    if (text.length <= maxLen) return [text];
    const parts = [];
    let rest = text;
    const seps = ['\n\n', '\n', '。', '. ', '！', '! ', '？', '? ', '；', '; ', '，', ', ', ' '];
    while (rest.length > maxLen) {
      let cut = -1;
      for (const sep of seps) {
        const idx = rest.lastIndexOf(sep, maxLen);
        if (idx > maxLen * 0.4) { cut = idx + sep.length; break; }
      }
      if (cut <= 0) cut = maxLen;
      parts.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (rest) parts.push(rest);
    return parts;
  }

  /** 同一服务商的请求串成一条链，保证最小间隔；被限流时直接失败交给下一家。 */
  #throttled(name, minGap, fn) {
    const run = async () => {
      const until = this.blockedUntil[name] || 0;
      if (Date.now() < until) {
        throw new Error('限流冷却中，还需 ' + Math.ceil((until - Date.now()) / 1000) + 's');
      }
      const wait = (this.lastCall[name] || 0) + minGap - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastCall[name] = Date.now();
      this.stats.apiCalls++;
      return fn();
    };
    const prev = this.queue[name] || Promise.resolve();
    const next = prev.then(run, run);
    this.queue[name] = next.catch(() => {});
    return next;
  }

  /** 把这些片段翻成中文，返回与输入等长的数组；全失败时原样返回。 */
  async #translateBatch(pieces, from) {
    for (const [name, raw, enabledFn] of this.providers) {
      if (typeof enabledFn === 'function' && !enabledFn()) continue;
      try {
        // 节流必须由各服务商函数自己负责（彩云整批一次、MyMemory/有道逐条一次）。
        // 这里绝不能再包一层 #throttled：同名 queue 链会让外层等内层、内层又排在外层
        // 后面，直接死锁（把有道改成逐条节流时踩过这个坑）。
        const values = await raw(pieces, from);
        const list = Array.isArray(values) ? values : [values];
        if (list.length !== pieces.length) throw new Error('返回条数不符 ' + list.length + '/' + pieces.length);
        const out = list.map((v, i) => (typeof v === 'string' && v.trim() ? v : pieces[i]));
        if (out.every((v, i) => v === pieces[i])) throw new Error('该服务商未返回任何译文');
        this.#markOk(name);
        return out;
      } catch (e) {
        this.#markFail(name, e.message);
      }
    }

    // 三家整批都失败了。批次小的时候值得逐条重试，尽量救回几条；
    // 批次大说明现在是整体性故障（限流/宕机），逐条重试只会把请求量放大三十倍，直接放弃。
    if (pieces.length > SINGLE_RETRY_MAX_ITEMS) return pieces.slice();

    const single = pieces.slice();
    await Translator.pool(pieces, 1, async (piece, i) => {
      for (const [name, raw, enabledFn] of this.providers) {
        if (typeof enabledFn === 'function' && !enabledFn()) continue;
        try {
          const v = await raw([piece], from);
          const text = Array.isArray(v) ? v[0] : v;
          if (typeof text === 'string' && text.trim() && text !== piece) {
            this.#markOk(name);
            single[i] = text;
            return;
          }
        } catch (e) {
          this.#markFail(name, e.message);
        }
      }
    });
    return single;
  }

  #markOk(name) {
    const h = this.providerHealth[name] || { ok: 0, fail: 0, lastError: null };
    h.ok++;
    h.lastError = null;
    this.providerHealth[name] = h;
    this.failStreak[name] = 0;
  }

  #markFail(name, message) {
    const h = this.providerHealth[name] || { ok: 0, fail: 0, lastError: null };
    h.fail++;
    h.lastError = String(message).slice(0, 120);
    this.providerHealth[name] = h;
    const streak = (this.failStreak[name] || 0) + 1;
    this.failStreak[name] = streak;
    // 连续失败说明这家现在不可用（多半是被限流），先主动歇一会儿，
    // 否则后面每一批还会去撞它一次，把恢复时间越拖越长。
    if (streak >= FAIL_STREAK_LIMIT && !(this.blockedUntil[name] > Date.now())) {
      this.#block(name, FAIL_STREAK_BLOCK_MS);
      this.failStreak[name] = 0;
    }
  }

  #block(name, ms) {
    this.blockedUntil[name] = Math.max(this.blockedUntil[name] || 0, Date.now() + ms);
  }

  health() {
    return {
      providers: this.providerHealth,
      blockedFor: Object.fromEntries(
        Object.entries(this.blockedUntil)
          .map(([k, v]) => [k, Math.max(0, Math.ceil((v - Date.now()) / 1000))])
          .filter(([, v]) => v > 0),
      ),
      cacheSize: this.cache.size,
      glossarySize: this.glossary.size,
      pendingQueue: this.pending.size,
      draining: this.draining,
      stats: this.stats,
    };
  }

  // ------------------------------------------------------------ 各服务商
  /** 彩云小译：公开演示接口，支持数组批量，质量最好。 */
  async #caiyun(text, from) {
    const src = Array.isArray(text) ? text : [text];
    const transType = from === 'ja' ? 'ja2zh' : from === 'en' ? 'en2zh' : 'auto2zh';
    const r = await this.#throttled('彩云小译', CAIYUN_MIN_GAP, () =>
      fetch('https://api.interpreter.caiyunai.com/v1/translator', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-authorization': 'token ' + (process.env.CAIYUN_TOKEN || '3975l6lr5pcbvidl6jl2'),
          'User-Agent': 'translator/1.0',
        },
        body: JSON.stringify({ source: src, trans_type: transType, request_id: 'vndb-cn', detect: true }),
        signal: AbortSignal.timeout(this.providerTimeoutMs || 40000),
      }),
    );
    if (r.status === 403 || r.status === 429) {
      this.#block('彩云小译', CAIYUN_BLOCK_MS);
      throw new Error('HTTP ' + r.status + ' 已限流');
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (j.rc !== 0) throw new Error('rc=' + j.rc + (j.message ? ' ' + j.message : ''));
    if (this.strictProviderResults) {
      if (!Array.isArray(j.target) || j.target.length !== src.length) throw Error('Invalid batch cardinality');
      return j.target.map(value => typeof value === 'string' ? value : null);
    }
    const target = Array.isArray(j.target) ? j.target : [j.target];
    return src.map((s, i) => (typeof target[i] === 'string' && target[i].trim() ? target[i] : s));
  }

  /** 有道翻译：公开演示接口，限流极严，只当兜底。 */
  async #youdao(text, from) {
    const src = Array.isArray(text) ? text : [text];
    const langFrom = from === 'ja' ? 'JA' : from === 'en' ? 'EN' : 'AUTO';
    const out = [];

    const once = async (q) => {
      // 必须逐条节流：有道这个公开演示接口连发 6 条就回 errorCode=411（请求频率过快）。
      // 以前整批只节流一次、内部 for 循环连发 24 条 → 后 19 条全 411 → 整批判失败
      // （服务端 0/127 就是这么来的）。
      const r = await this.#throttled('有道翻译', YOUDAO_MIN_GAP, () =>
        fetch('https://aidemo.youdao.com/trans', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ q, from: langFrom, to: 'zh-CHS' }),
          signal: AbortSignal.timeout(this.providerTimeoutMs || 30000),
        }),
      );
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (String(j.errorCode) === '411') {
        this.#block('有道翻译', YOUDAO_BLOCK_MS);
        throw new Error('errorCode=411 请求频率过快');
      }
      if (String(j.errorCode) !== '0') throw new Error('errorCode=' + j.errorCode);
      return Array.isArray(j.translation) ? j.translation.join('') : String(j.translation || '');
    };

    for (const piece of src) {
      if (piece.length <= 880) { out.push(await once(piece)); continue; }
      const parts = await Translator.pool(Translator.splitText(piece, 880), 1, (p) => once(p));
      out.push(parts.join(''));
    }
    return out;
  }

  /** MyMemory：兜底，单条 ≤ 500 字符。 */
  async #mymemory(text, from) {
    const src = Array.isArray(text) ? text : [text];
    const lang = from === 'ja' ? 'ja' : 'en';
    const out = [];
    for (const piece of src) {
      if (piece.length > 500) throw new Error('单条超长 ' + piece.length);
      const r = await this.#throttled('MyMemory', 120, () =>
        fetch(
          'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(piece) + '&langpair=' + lang + '|zh-CN',
          { signal: AbortSignal.timeout(this.providerTimeoutMs || 25000) },
        ),
      );
      // 429 的响应体里带着明确的恢复时间，比如：
      //   MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY.
      //   NEXT AVAILABLE IN 18 HOURS 36 MINUTES 56 SECONDS
      // 以前只停 30 秒就再去撞，一天白撞 130 次。这里按响应体里的时间长期停车。
      let body = '';
      try {
        body = await r.text();
      } catch {
        /* 读不到就当空 */
      }
      if (r.status === 429 || /MYMEMORY WARNING|ALL AVAILABLE FREE TRANSLATIONS/i.test(body)) {
        const hours = Number(/(\d+)\s*HOURS?/i.exec(body)?.[1] || 0);
        const mins = Number(/(\d+)\s*MINUTES?/i.exec(body)?.[1] || 0);
        const ms = Math.max(30 * 60 * 1000, (hours * 3600 + mins * 60 + 60) * 1000);
        this.#block('MyMemory', ms);
        throw new Error(
          '免费额度已用完' +
            (hours || mins ? '，约 ' + (hours ? hours + ' 小时 ' : '') + (mins ? mins + ' 分钟' : '') + '后恢复' : ''),
        );
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      let j;
      try {
        j = JSON.parse(body);
      } catch {
        throw new Error('返回非 JSON');
      }
      const t = j?.responseData?.translatedText || '';
      if (!t || /QUERY LENGTH LIMIT|MYMEMORY WARNING|INVALID|NO QUERY SPECIFIED/i.test(t)) {
        throw new Error('受限或被拒');
      }
      out.push(t);
    }
    return out;
  }
}
