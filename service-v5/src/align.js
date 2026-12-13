/**
 * 标题对齐：把自由文本标题（中文俗称、同音错字、缩写、带路线注释）
 * 解析成 VNDB 的 vn id。
 *
 * 关键实测结论（2026-08 探测，161 条真实记录）：
 *  1. VNDB 的 `search` 过滤器同时检索 title / alttitle / titles[]（含 zh-Hans、zh-Hant）/ aliases，
 *     而且是模糊检索 —— 中文俗称（「脏翅膀」「富婆妹」「拔作岛」）都能直接命中，不需要 LLM。
 *  2. 官方中文名往往带前后缀（`樱之诗 −于樱之森上飞舞−`），所以「简称是官方名的子串」
 *     必须当成高置信，否则编辑距离会把 3 字简称对 11 字全名打到 0.3 以下。
 *  3. 返回条数 == 1 且查询串含 CJK 时，检索本身就是强证据。
 *  4. **续作标记必须单独校验**。`异想魅惑2` 的检索结果里同时有本篇和续作，
 *     而续作的中文名是「异想魅惑2 暮色廻奇谭」（名称更长），本篇是「异想魅惑」（名称被完整包含），
 *     不做标记校验就会把续作判给本篇 —— 这是实测踩到的真实错误（NUKITASHI 2 被并进 NUKITASHI）。
 *  5. 真正对不上的原因通常是用户端**写错了字**（`美少女万华境` 应为「万华镜」、
 *     `星光厅与死神之碟` 应为「星光咖啡馆与死神之蝶」）或用了圈内特有简称
 *     （`rj` = RIDDLE JOKER、`dc5fd` = D.C.5 FD）。这类只能靠 data/aliases.json 兜。
 */

/** 归一化时抹掉的符号：空白、各种连字符、中日标点、括号、数学符号。 */
const PUNCT =
  /[\u3000\s\u2010-\u2015\u2212~～ー―‐‑‒–—−（）()「」『』【】〔〕［］\[\]｛｝{}<>《》〈〉、。，,．.!！?？:：;；'"“”‘’*＊#＃+＋/／\\|｜&＆@＠^＾%％$＄_＿·・]/g;

/** 大写转小写并抹掉符号，只留 CJK / 拉丁 / 数字。 */
export function normalize(s) {
  return (s || '').toString().toLowerCase().replace(PUNCT, '');
}

/** 是否含中日文字符。ASCII 缩写（`rj`、`dc5fd`）的检索可信度要单独判。 */
export function hasCJK(s) {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(s || '');
}

const levCache = new Map();
/** 编辑距离，带 memo（同一对字符串在对齐时会被反复比）。 */
export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const key = a.length <= b.length ? a + '\u0000' + b : b + '\u0000' + a;
  const memo = levCache.get(key);
  if (memo !== undefined) return memo;

  let prev = new Array(b.length + 1);
  let cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const t = prev; prev = cur; cur = t;
  }
  const out = prev[b.length];
  if (levCache.size < 200000) levCache.set(key, out);
  return out;
}

/**
 * 两个**已归一化**的标题串的相似度，0~1。
 * 子串关系优先（官方中文名带前后缀是最常见形态），否则退回归一化编辑距离。
 */
export function nameSimilarity(q, n) {
  if (!q || !n) return 0;
  if (q === n) return 1;
  // 「简称 ⊂ 官方名」：强度取决于长度比，3 字简称配 11 字全名仍算强证据
  if (q.length >= 3 && n.includes(q)) return q.length / n.length >= 0.34 ? 0.97 : 0.85;
  // 「官方名 ⊂ 用户串」通常意味着用户写了续作，而这条候选是本篇 —— 分给低一点
  if (n.length >= 4 && q.includes(n)) return 0.85;
  const m = Math.max(q.length, n.length);
  return Math.max(0, 1 - levenshtein(q, n) / m);
}

/** 一条 VNDB 条目能提供比对的所有名字（含 aliases 与各语言标题）。 */
export function namePool(vn) {
  return [vn.title, vn.alttitle, ...(vn.titles || []).map((t) => t.title), ...(vn.aliases || [])].filter(Boolean);
}

/** 剥掉评语粘连、路线/版本注释、以及「通关」这类状态后缀；保留续作标记。 */
export function stripNotes(t) {
  let s = (t || '').toString();
  s = s.split('不评价')[0]; // 源文档里标题和评语直接拼在一起
  s = s.replace(/[（(][^（()）]{0,40}[)）]/g, ''); // 路线 / 版本注释
  s = s.replace(/\s*[)）]\s*$/, ''); // 残留未配对右括号
  s = s.replace(/\s*(全线通关|通关|汉化版|待补票|已通关)\s*$/g, '');
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * 再剥掉结尾序号。**只作为额外的检索变体**，不能当成唯一解释 ——
 * 表38-40 的例子是「作品名01」，但 NUKITASHI 2 的 `2` 是真续作。
 * 前导零（`04`）或两位数（`10`）基本可以确定是序号。
 */
export function stripIndex(t) {
  return stripNotes(t).replace(/[\s\u3000]*\d{1,2}$/, '').trim();
}

/**
 * 结尾的续作 / 版本标记：单个 2-9、2.1、或 EX/FD/HD/Plus/凸。
 * `(?<!\d)` 很关键：`魔女的花园03` 的 `3` 是表格序号，不是续作标记，
 * 漏了这条会把它误判成「续作」而压低正确候选的分。
 */
const MARKER_RE = /(?<!\d)(2\.1|[2-9]|EX|FD|HD|PLUS|凸)$/i;
export function markerOf(t) {
  const s = stripNotes(t);
  const m = s.match(MARKER_RE);
  if (!m) return null;
  if (s.length <= m[1].length) return null; // 整串就是个标记，不算
  return m[1].toLowerCase();
}

/** 候选的名字池里是否出现了这个标记（归一化后比对）。 */
function poolHasMarker(vn, marker) {
  const want = marker === '2.1' ? '21' : marker;
  return namePool(vn).some((n) => normalize(n).includes(want));
}

/**
 * 用查询串给一条候选打分。
 * 主体分来自 stripNotes 变体（权重 1），stripIndex 变体打 0.92 折；
 * 若用户串带续作标记而候选没有，再乘 0.85。
 */
export function scoreCandidate(vn, rawTitle) {
  const main = normalize(stripNotes(rawTitle));
  const idx = normalize(stripIndex(rawTitle));
  const marker = markerOf(rawTitle);
  const pool = namePool(vn);

  let best = 0;
  let hit = '';
  for (const n of pool) {
    const nn = normalize(n);
    if (!nn) continue;
    const s1 = main ? nameSimilarity(main, nn) : 0;
    const s2 = idx && idx !== main ? nameSimilarity(idx, nn) * 0.92 : 0;
    const s = Math.max(s1, s2);
    if (s > best) { best = s; hit = n; }
  }
  let penalty = 1;
  if (marker && best > 0 && !poolHasMarker(vn, marker)) penalty = 0.85;
  return { sim: best * penalty, hit, markerMissed: penalty !== 1 };
}

/** VN 上的中文标题（zh-Hans / zh-Hant），用于展示优先于机翻。 */
export function zhTitles(vn) {
  return (vn.titles || []).filter((t) => /^zh/.test(t.lang)).map((t) => ({ lang: t.lang, title: t.title, official: t.official }));
}

/** 兼容旧调用：cleanTitle = 去注释 + 去尾部序号。 */
export function cleanTitle(t) {
  return stripIndex(t);
}

export const SEARCH_FIELDS =
  'id,title,alttitle,aliases,titles{lang,title,official,main},released,rating,votecount,image.url,image.thumbnail';

/** 置信度分桶。high 直接采纳，mid 进人工复核，low/none 必须靠别名表。 */
export function bucket(sim, how) {
  if (how === 'alias') return 'high';
  if (sim >= 0.85) return 'high';
  if (sim >= 0.6) return 'mid';
  if (sim > 0) return 'low';
  return 'none';
}

/**
 * 解析一个标题。
 * @param {import('./vndb.js').Vndb} vndb
 * @param {string} rawTitle
 * @param {{aliasMap?: Record<string, string>}} [opts] aliasMap: 标题 → vn id
 */
export async function resolveTitle(vndb, rawTitle, opts = {}) {
  const list = await searchCandidates(vndb, rawTitle, { ...opts, limit: 1 });
  if (!list.length) {
    const clean = stripIndex((rawTitle || '').toString().trim());
    return { raw: rawTitle, clean, how: 'none', sim: 0, rank: -1, query: clean, total: 0, vn: null, zhTitles: [], confidence: 'none' };
  }
  return list[0];
}

/**
 * 给一个自由文本标题，返回**按可信度排序的候选列表**（不是只挑一个）。
 *
 * `resolveTitle` 只需要最好的那一个（批量对齐用），但网页上的「我刚玩完 X」
 * 必须让用户自己在候选里点 —— 中文俗称、错字、续作混写太多，静默采纳错条目
 * 比让用户点一下糟得多。
 *
 * @returns {Promise<Array<{raw:string,clean:string,how:string,sim:number,rank:number,
 *   query:string,total:number,vn:object,zhTitles:Array,confidence:string}>>}
 */
export async function searchCandidates(vndb, rawTitle, opts = {}) {
  const aliasMap = opts.aliasMap || {};
  const limit = opts.limit || 8;
  const trimmed = (rawTitle || '').toString().trim();
  const out = [];
  const seen = new Set();

  // 1) 别名表命中优先级最高：这是人工确认过的映射，不需要再比对相似度
  for (const key of [rawTitle, trimmed, stripNotes(trimmed), stripIndex(trimmed), normalize(trimmed)]) {
    if (!key || !aliasMap[key]) continue;
    const id = aliasMap[key];
    const data = await vndb.post('vn', { filters: ['id', '=', id], fields: SEARCH_FIELDS, results: 1 });
    const vn = data?.results?.[0];
    out.push({
      raw: rawTitle, clean: stripIndex(trimmed), how: 'alias', sim: 1, rank: 0,
      query: '(别名表)', total: 1, vn: vn || { id, title: id },
      zhTitles: vn ? zhTitles(vn) : [], confidence: 'high',
    });
    seen.add(id);
    break;
  }

  // 2) 检索变体：先带标记（最具体），再去标记，最后原串
  const queries = [...new Set([stripNotes(trimmed), stripIndex(trimmed), trimmed].filter(Boolean))];
  const byId = new Map();
  let bestSim = 0;
  for (const q of queries) {
    const data = await vndb.post('vn', { filters: ['search', '=', q], fields: SEARCH_FIELDS, results: 8 });
    const list = data?.results || [];
    if (!list.length) continue;
    for (let r = 0; r < list.length; r++) {
      const { sim, hit, markerMissed } = scoreCandidate(list[r], trimmed);
      let conf = sim;
      // 中文查询命中且只有一条 —— VNDB 的检索本身即强证据（官方名带后缀时尤其重要）
      if (hasCJK(q) && list.length === 1) conf = Math.max(conf, 0.9);
      if (markerMissed && conf >= 0.9) conf = 0.84; // 掉进「需复核」，别再冒充高置信
      if (r > 0) conf *= r === 1 ? 0.97 : 0.94;
      if (conf > bestSim) bestSim = conf;
      const cand = {
        raw: rawTitle, clean: stripIndex(trimmed), how: hit === trimmed ? 'exact' : 'fuzzy',
        sim: conf, rank: r, query: q, total: list.length,
        vn: list[r], zhTitles: zhTitles(list[r]),
      };
      const prev = byId.get(list[r].id);
      if (!prev || cand.sim > prev.sim) byId.set(list[r].id, cand);
    }
    if (bestSim >= 0.99) break;
  }

  const merged = [...byId.values()]
    .filter((c) => !seen.has(c.vn.id))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, Math.max(0, limit - out.length));

  for (const c of [...out, ...merged]) c.confidence = c.confidence || bucket(c.sim, c.how);
  return [...out, ...merged];
}
