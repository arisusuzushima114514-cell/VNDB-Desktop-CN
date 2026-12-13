/**
 * 个性化推荐引擎 —— 纯本地数学，不调用任何模型 API。
 *
 * 思路（内容推荐 / Rocchio + IDF + 余弦 + MMR）：
 *   1. 把每部作品的「标签 / 厂商 / 时长 / 年代」编码成稀疏特征向量 v_i；
 *      标签权重 = VNDB 的 rating/3，再乘 IDF（烂大街的标签信息量低）。
 *   2. 用用户自己的评分构造偏好中心：
 *          w = Σ_i  z_i · v_i        z_i = (评分 - 中立线) / 离散度
 *      评分低于中立线的作品贡献**负权重**，于是模型天然会「推开」不喜欢的标签。
 *   3. 候选打分 = 余弦(profile, v_i) —— 除以 ||v_i|| 是关键，
 *      否则一个带 200 个标签的大杂烩作品会靠堆标签赢过精准命中 10 个标签的作品。
 *   4. MMR 重排保证多样性，否则会一口气推荐 20 部「催泪 + 长篇 + Key 社」。
 *
 * 为什么不上协同过滤：用户只有 142 个样本，物品侧是 5 万部，矩阵稀疏到无意义。
 * 内容特征 + 正则化才是这个规模下的正确答案。
 */

import fs from 'node:fs';
import readline from 'node:readline';

/** 时长分桶（分钟）。 */
const LEN_BUCKETS = [
  [0, 120, '短篇（2 小时内）'],
  [120, 600, '中短篇（2~10 小时）'],
  [600, 1800, '中篇（10~30 小时）'],
  [1800, 3000, '长篇（30~50 小时）'],
  [3000, Infinity, '超长篇（50 小时以上）'],
];

/** 年代分桶。 */
const ERA_BUCKETS = [
  [0, 2000, '1999 及更早'],
  [2000, 2010, '2000~2009'],
  [2010, 2015, '2010~2014'],
  [2015, 2020, '2015~2019'],
  [2020, Infinity, '2020 至今'],
];

const bucketOf = (buckets, value, prefix) => {
  if (value == null) return null;
  for (const [lo, hi, name] of buckets) if (value >= lo && value < hi) return `${prefix}:${name}`;
  return null;
};

/** 读取 JSONL 目录，返回数组。允许文件不存在。 */
export async function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 忽略半行 */ }
  }
  return out;
}

/**
 * 把作品集合编成特征向量的稀疏表示。
 * @param {Array} items 每项至少含 { id, tg: [[tagId, rating, isEro]], dev, len, rel }
 * @param {{idf?: boolean}} [opts]
 */
export function buildVectors(items, opts = {}) {
  const useIdf = opts.idf !== false;
  const df = new Map();
  for (const it of items) {
    for (const [tid] of it.tg || []) df.set(`t:${tid}`, (df.get(`t:${tid}`) || 0) + 1);
    for (const d of it.dev || []) df.set(`d:${d}`, (df.get(`d:${d}`) || 0) + 1);
  }
  const N = Math.max(1, items.length);
  const idf = (dim) => (useIdf ? Math.log((N + 1) / ((df.get(dim) || 0) + 1)) + 1 : 1);

  const vectors = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const vec = new Map();
    const add = (dim, val) => { if (val > 0) vec.set(dim, (vec.get(dim) || 0) + val); };

    for (const [tid, rating, isEro] of it.tg || []) {
      // rating 是 0~3 的「这个标签在作品里的分量」。1.5 次方让核心标签说话更响，但不过分。
      const w = Math.pow(rating / 3, 1.5);
      add(`t:${tid}`, w * idf(`t:${tid}`));
      if (isEro) add('x:ero', w);
    }
    for (const d of it.dev || []) add(`d:${d}`, 1 * idf(`d:${d}`));
    const lb = bucketOf(LEN_BUCKETS, it.len, 'l');
    if (lb) add(lb, 1.2);
    const eb = bucketOf(ERA_BUCKETS, it.rel ? Number(String(it.rel).slice(0, 4)) : null, 'e');
    if (eb) add(eb, 0.8);

    let norm = 0;
    for (const v of vec.values()) norm += v * v;
    vectors[i] = { id: it.id, vec, norm: Math.sqrt(norm) || 1, item: it, _idx: i };
  }
  return { vectors, df, N, idf };
}

/**
 * 构造偏好向量。
 * @param {Array} played 已玩记录 [{ vn, score, ... }]
 * @param {Map|Object} featById vn id → { tg, dev, len, rel }
 * @param {{neutral?:number, spread?:number, idfVectors?:object, idf?:boolean}} opts
 */
export function buildProfile(played, featById, opts = {}) {
  const get = (id) => (featById instanceof Map ? featById.get(id) : featById[id]);
  const rated = played.filter((p) => typeof p.score === 'number' && get(p.vn));
  if (!rated.length) return { dims: new Map(), norm: 1, stats: { n: 0 } };

  const scores = rated.map((p) => p.score);
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const neutral = opts.neutral ?? mean;
  const variance = scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length;
  const spread = opts.spread ?? Math.max(0.5, Math.sqrt(variance));

  // 复用目录的 IDF 统计（没有就按已玩集合自己算）
  const items = rated.map((p) => get(p.vn));
  const { idf } = opts.idfVectors || buildVectors(items, { idf: opts.idf !== false });

  const dims = new Map();
  let used = 0;
  for (const p of rated) {
    const z = (p.score - neutral) / spread;
    if (z === 0) continue;
    used++;
    const it = get(p.vn);
    const contrib = (dim, val) => { dims.set(dim, (dims.get(dim) || 0) + z * val); };
    for (const [tid, rating, isEro] of it.tg || []) {
      const w = Math.pow(rating / 3, 1.5);
      contrib(`t:${tid}`, w * idf(`t:${tid}`));
      if (isEro) contrib('x:ero', w);
    }
    for (const d of it.dev || []) contrib(`d:${d}`, 1 * idf(`d:${d}`));
    const lb = bucketOf(LEN_BUCKETS, it.len, 'l');
    if (lb) contrib(lb, 1.2);
    const eb = bucketOf(ERA_BUCKETS, it.rel ? Number(String(it.rel).slice(0, 4)) : null, 'e');
    if (eb) contrib(eb, 0.8);
  }

  let norm = 0;
  for (const v of dims.values()) norm += v * v;
  return {
    dims, norm: Math.sqrt(norm) || 1,
    stats: { n: rated.length, used, mean: +mean.toFixed(2), neutral: +neutral.toFixed(2), spread: +spread.toFixed(2) },
  };
}

/** 余弦相似度（profile 已归一化则传 profileNorm）。 */
export function cosine(dims, vec, normA, normB) {
  let dot = 0;
  // 遍历较小的那一侧能省一半时间：候选向量一般比 profile 长
  const [small, big] = profileIsSmaller(dims, vec) ? [dims, vec] : [vec, dims];
  for (const [k, v] of small) {
    const o = big.get(k);
    if (o) dot += v * o;
  }
  return dot / (normA * normB);
}

function profileIsSmaller(a, b) { return a.size <= b.size; }

const yearOf = (rel) => (rel ? Number(String(rel).slice(0, 4)) : null);

/**
 * 给候选打分排序。
 * @param {object} args
 * @param {{dims:Map,norm:number}} args.profile
 * @param {Array} args.vectors buildVectors 的产物 vectors
 * @param {Set<string>} args.exclude 排除的 vn id
 * @param {object} args.opts
 */
export function rankCandidates({ profile, vectors, exclude = new Set(), opts = {} }) {
  const {
    minVotes = 30, yearFrom = null, yearTo = null, minRating = null,
    lengthMax = null, eroMode = 'any', popularity = 0.06, maxPerDeveloper = 0,
  } = opts;

  const scored = [];
  for (const v of vectors) {
    const it = v.item;
    if (exclude.has(it.id)) continue;
    if (minVotes && (it.vc ?? 0) < minVotes) continue;
    const y = yearOf(it.rel);
    if (yearFrom && (!y || y < yearFrom)) continue;
    if (yearTo && (!y || y > yearTo)) continue;
    if (minRating != null && (it.r ?? 0) < minRating) continue;
    if (lengthMax != null && (it.len ?? 0) > lengthMax) continue;
    if (eroMode === 'no' && it.tg?.some((t) => t[2])) continue;
    if (eroMode === 'only' && !it.tg?.some((t) => t[2])) continue;

    const sim = cosine(profile.dims, v.vec, profile.norm, v.norm);
    if (!isFinite(sim) || sim <= 0) continue;
    // 人气先验：小幅度加成，避免推荐一部没人玩过的冷门 —— 但别盖过内容相似度
    const pop = popularity ? popularity * Math.log10(1 + (it.vc ?? 0)) : 0;
    scored.push({ ...it, sim, score: sim + pop, _v: v });
  }
  scored.sort((a, b) => b.score - a.score);

  // 同一厂商限流（0 = 不限）
  if (maxPerDeveloper > 0) {
    const cnt = new Map();
    const kept = [];
    for (const s of scored) {
      const dev = (s.dev || [])[0] || '';
      const c = cnt.get(dev) || 0;
      if (dev && c >= maxPerDeveloper) continue;
      cnt.set(dev, c + 1);
      kept.push(s);
    }
    return kept;
  }
  return scored;
}

/**
 * MMR 重排：在「和偏好像」与「和已选作品不像」之间取平衡。
 * @param {number} lambda 1 = 纯相似度，0 = 纯多样性
 */
export function mmr(candidates, vectorsById, { lambda = 0.75, limit = 30 } = {}) {
  const pool = candidates.slice(0, lambda >= 0.999 ? candidates.length : Math.max(limit * 20, 400));
  const out = [];
  const maxSim = new Map(); // 候选 → 与已选集合的最大相似度

  while (out.length < limit && pool.length) {
    let bestI = -1;
    let bestVal = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      const penalty = maxSim.get(c.id) || 0;
      const val = lambda * c.score - (1 - lambda) * penalty;
      if (val > bestVal) { bestVal = val; bestI = i; }
    }
    const chosen = pool.splice(bestI, 1)[0];
    out.push(chosen);

    const cv = vectorsById.get(chosen.id);
    if (!cv) continue;
    for (const c of pool) {
      const ov = vectorsById.get(c.id);
      if (!ov) continue;
      const s = cosine(cv.vec, ov.vec, cv.norm, ov.norm);
      if (s > (maxSim.get(c.id) || 0)) maxSim.set(c.id, s);
    }
  }
  return out;
}

export function recommendationBatch(ranked, vectorsById, { batch = 0, limit = 24, lambda = 0.75 } = {}) {
  const n = Math.max(1, Math.min(200, Math.floor(Number(limit) || 24)));
  const pool = ranked;
  const maxBatch = Math.max(0, Math.ceil(pool.length / n) - 1);
  const page = Math.max(0, Math.min(maxBatch, Math.floor(Number(batch) || 0)));
  const start = page * n;
  const needed = Math.min(pool.length, start + n);
  // 必须先在更大的候选池里执行 MMR 再切分页，否则 slice(start, start + n) 传进 mmr(limit=n) 会让多样性重排彻底失效。
  const diversified = mmr(pool, vectorsById, { lambda, limit: needed });
  return { items: diversified.slice(start, start + n), batch: page, hasMore: start + n < pool.length, total: pool.length };
}

/**
 * 解释一条推荐：列出贡献最大的特征维度，并找出最像的已玩作品。
 */
export function explain(profile, candidate, vectorsById, playedVectors, tagDict = {}) {
  const cv = vectorsById.get(candidate.id);
  if (!cv) return { tags: [], because: null };
  const contribs = [];
  for (const [dim, val] of cv.vec) {
    const w = profile.dims.get(dim);
    if (!w) continue;
    const c = w * val;
    if (c > 0) contribs.push({ dim, c, label: dimLabel(dim, tagDict) });
  }
  contribs.sort((a, b) => b.c - a.c);

  let because = null;
  let best = -1;
  for (const pv of playedVectors) {
    const s = cosine(cv.vec, pv.vec, cv.norm, pv.norm);
    if (s > best) { best = s; because = { vn: pv.id, sim: s, ...pv.item }; }
  }
  return { tags: contribs.slice(0, 6), because: best > 0 ? because : null, total: contribs.length };
}

/** 把一个特征维度名翻译成人话。 */
export function dimLabel(dim, tagDict = {}) {
  if (dim.startsWith('t:')) {
    const id = dim.slice(2);
    return tagDict[id]?.name || id;
  }
  if (dim === 'x:ero') return '18 禁内容浓度';
  if (dim.startsWith('d:')) return dim.slice(2) + '（厂商）';
  if (dim.startsWith('l:')) return dim.slice(2);
  if (dim.startsWith('e:')) return dim.slice(2) + '（年代）';
  return dim;
}

/**
 * 一次性把 played.json + catalog.jsonl + tags.json 装配成可复用的推荐器。
 */
export async function loadRecommender({ playedFile, catalogFile, tagsFile }) {
  let played = { records: [], unresolved: [] };
  if (fs.existsSync(playedFile)) {
    try { played = JSON.parse(fs.readFileSync(playedFile, 'utf8')) || played; } catch { /* fallback empty */ }
  }
  if (!Array.isArray(played.records)) played.records = [];
  const tagDict = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {};
  const catalog = await readJsonl(catalogFile);

  const byId = new Map();
  for (const it of catalog) byId.set(it.id, it);

  // 已玩作品的特征：优先用目录里的（标签口径一致），目录没有就用 features.json 兜
  const missing = [];
  for (const r of played.records) if (!byId.has(r.vn)) missing.push(r.vn);

  const vectors = buildVectors(catalog);
  const vectorsById = new Map();
  for (const v of vectors.vectors) vectorsById.set(v.id, v);

  const profile = buildProfile(played.records, byId, { idfVectors: vectors });
  // 把用户自己的评分挂到已玩向量上：不然「因为你玩过 X」说不出你给了几分。
  // 注意 item 要用「目录条目 + 我的评分」合并，而不是直接把共享的目录对象改掉。
  const playedVectors = [];
  for (const r of played.records) {
    const v = vectorsById.get(r.vn);
    if (!v) continue;
    playedVectors.push({ ...v, score: r.score, item: { ...v.item, score: r.score } });
  }

  return {
    played, catalog, tagDict, byId, vectors, vectorsById, profile, playedVectors,
    stats: { catalog: catalog.length, played: played.records.length, missingFromCatalog: missing, tagDict: Object.keys(tagDict).length },
  };
}
