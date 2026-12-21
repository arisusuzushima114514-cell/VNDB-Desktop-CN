/**
 * Galgame B50（致敬舞萌 maimai DX Best 50）纯客观评分引擎。
 *
 * 设计原则：
 *   1. 100% 客观算分：单作 Rating 与排序仅由 VNDB 官方全网评分（rating）决定，
 *      自评（个人打分）绝不参与算分（仅作卡片底部纯展示印记），避免自刷水分；
 *   2. 零时长歧视：短篇 / 中篇 / 长篇平权参与算分，时长仅作为展示胶囊（并可选作为单卡分色模式）；
 *   3. B35 + B15 累加总分框：总分严格复刻 maimai DX 12 档评分框（白→蓝→绿→黄→红→紫→铜→银→金→白金→彩虹→极·彩虹），
 *      既要求 50 格广度与近一年活跃度，又不惩罚玩过大量小品作的老玩家；
 *   4. 生涯总推量独立以「段位牌（初段 → 真传 → 皆传 → 推土机神）」展示。
 */

const RATING_CURVE = [
  [0, 0],
  [50, 170],
  [60, 210],
  [65, 235],
  [70, 260],
  [75, 285],
  [80, 305],
  [85, 322],
  [90, 338],
  [100, 352],
];

export const RATING_FRAMES = [
  { id: 'white',      name: '白框',       min: 0,     stars: 0 },
  { id: 'blue',       name: '蓝框',       min: 1000,  stars: 0 },
  { id: 'green',      name: '绿框',       min: 2000,  stars: 0 },
  { id: 'yellow',     name: '黄框',       min: 4000,  stars: 0 },
  { id: 'red',        name: '红框',       min: 7000,  stars: 0 },
  { id: 'purple',     name: '紫框',       min: 10000, stars: 0 },
  { id: 'bronze',     name: '铜框',       min: 12000, stars: 0 },
  { id: 'silver',     name: '银框',       min: 13000, stars: 0 },
  { id: 'gold',       name: '金框',       min: 14000, stars: 1 },
  { id: 'platinum',   name: '白金框',     min: 14500, stars: 1 },
  { id: 'rainbow',    name: '彩虹框',     min: 15000, stars: 1 },
  { id: 'rainbow2',   name: '彩虹框 ★2',  min: 15500, stars: 2 },
  { id: 'rainbow-ex', name: '极·彩虹框',  min: 16000, stars: 3 },
];

export const PLAY_DANS = [
  { id: 'novice',  name: '入坑新星', min: 0 },
  { id: 'dan1',    name: '初段',     min: 5 },
  { id: 'dan3',    name: '三段',     min: 15 },
  { id: 'dan5',    name: '五段',     min: 30 },
  { id: 'dan8',    name: '八段',     min: 50 },
  { id: 'dan10',   name: '十段',     min: 80 },
  { id: 'shinden', name: '真传',     min: 120 },
  { id: 'kaiden',  name: '皆传',     min: 200 },
  { id: 'god',     name: '推土机神', min: 350 },
];

/** 归一化 VNDB 官方评分到 10..100 标度（例如 87.2 代表 8.72 / 10）。 */
export function normalizeOfficialRating(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const scaled = n <= 10 ? n * 10 : n;
  return Math.max(10, Math.min(100, Math.round(scaled * 10) / 10));
}

/** 将 VNDB 官方评分（10..100）平滑映射为单作 B50 Rating（整数，约 170..352）。 */
export function vndbRatingToB50Score(rawRating) {
  const r = normalizeOfficialRating(rawRating);
  if (r == null) return 0;
  for (let i = 1; i < RATING_CURVE.length; i++) {
    const [x0, y0] = RATING_CURVE[i - 1];
    const [x1, y1] = RATING_CURVE[i];
    if (r <= x1) {
      const t = (r - x0) / (x1 - x0);
      return Math.round(y0 + t * (y1 - y0));
    }
  }
  return RATING_CURVE[RATING_CURVE.length - 1][1];
}

/** 根据 VNDB 官方评分评定客观评级（SSS+ / SSS / SS+ / SS / S / A）与默认单卡色档。 */
export function rankOfOfficialRating(rawRating) {
  const r = normalizeOfficialRating(rawRating);
  if (r == null) return { code: 'N/A', tier: 'basic', label: '暂无官分' };
  if (r >= 85.0) return { code: 'SSS+', tier: 'remaster', label: '殿堂神作' };
  if (r >= 80.0) return { code: 'SSS',  tier: 'master',   label: '顶级名作' };
  if (r >= 75.0) return { code: 'SS+',  tier: 'expert',   label: '优秀佳作' };
  if (r >= 70.0) return { code: 'SS',   tier: 'advanced', label: '良作' };
  if (r >= 65.0) return { code: 'S',    tier: 'basic',    label: '普通' };
  return { code: 'A', tier: 'basic', label: '小众' };
}

/** 根据官方统计平均游玩分钟数换算时长胶囊与可选时长分色档。 */
export function lengthBucketOf(minutes) {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) {
    return { id: 0, label: '未知时长', shortLabel: 'VN', tier: 'expert', hours: null };
  }
  const hours = Math.round((m / 60) * 10) / 10;
  if (m < 120)  return { id: 1, label: '极短', shortLabel: '极短', tier: 'basic',    hours };
  if (m < 600)  return { id: 2, label: '短篇', shortLabel: '短篇', tier: 'advanced', hours };
  if (m < 1800) return { id: 3, label: '中篇', shortLabel: '中篇', tier: 'expert',   hours };
  if (m < 3000) return { id: 4, label: '长篇', shortLabel: '长篇', tier: 'master',   hours };
  return { id: 5, label: '极长', shortLabel: '极长', tier: 'remaster', hours };
}

/** 根据自评（0..10）返回 0..5 展示星级（纯个人印记，绝不参与算分）。 */
export function selfScoreToStars(score) {
  if (score === null || score === undefined || score === '') return 0;
  const n = Number(score);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 9.5) return 5;
  if (n >= 8.5) return 4;
  if (n >= 7.5) return 3;
  if (n >= 6.0) return 2;
  return 1;
}

/** 计算总 Rating 对应的舞萌风格边框档位与下一档位差值。 */
export function ratingFrameOf(totalRating) {
  const val = Math.max(0, Math.round(Number(totalRating) || 0));
  let idx = 0;
  for (let i = 0; i < RATING_FRAMES.length; i++) {
    if (val >= RATING_FRAMES[i].min) idx = i;
  }
  const current = RATING_FRAMES[idx];
  const next = RATING_FRAMES[idx + 1] || null;
  return {
    ...current,
    totalRating: val,
    next: next ? { id: next.id, name: next.name, min: next.min, delta: Math.max(0, next.min - val) } : null,
  };
}

/** 计算生涯总推量对应的段位牌。 */
export function danOfPlayCount(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  let hit = PLAY_DANS[0];
  for (const d of PLAY_DANS) {
    if (n >= d.min) hit = d;
  }
  return { ...hit, count: n };
}

function isoDateDaysAgo(days, now = new Date()) {
  const d = new Date(now.getTime() - days * 86400_000);
  return d.toISOString().slice(0, 10);
}

function isIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function compareEntries(a, b) {
  if (b.b50Score !== a.b50Score) return b.b50Score - a.b50Score;
  const ra = a.officialRating ?? -1;
  const rb = b.officialRating ?? -1;
  if (rb !== ra) return rb - ra;
  const va = a.votecount ?? -1;
  const vb = b.votecount ?? -1;
  if (vb !== va) return vb - va;
  const sa = a.selfScore ?? -1;
  const sb = b.selfScore ?? -1;
  return sb - sa;
}

/**
 * 构建完整的 B50 数据模型（B35 历史 + B15 近一年）。
 */
export function buildB50({
  records = [],
  catalogIndex = null,
  favSet = null,
  liveMap = null,
  splitMode = 'year',
  recentDays = 365,
  source = 'local',
  playerName = '',
  now = new Date(),
} = {}) {
  const cutoffDate = isoDateDaysAgo(Math.max(30, Math.min(3650, Number(recentDays) || 365)), now);
  const mode = splitMode === 'all' ? 'all' : 'year';

  const dedup = new Map();
  for (const raw of records || []) {
    const vn = String(raw?.vn || raw?.id || '').trim();
    if (!/^v\d+$/.test(vn) || dedup.has(vn)) continue;

    const cat = catalogIndex ? catalogIndex.get(vn) : null;
    const live = liveMap ? liveMap.get(vn) : null;

    const officialRating = normalizeOfficialRating(
      live?.rating ?? cat?.r ?? raw.rating ?? null,
    );
    const votecount = (typeof live?.votecount === 'number' ? live.votecount
      : typeof cat?.vc === 'number' ? cat.vc
        : typeof raw.votecount === 'number' ? raw.votecount : null);
    const lengthMinutes = (typeof live?.length_minutes === 'number' ? live.length_minutes
      : typeof cat?.len === 'number' ? cat.len : null);

    const zhTitle = raw.zhTitle
      || (Array.isArray(raw.zhTitles) && raw.zhTitles[0]?.title)
      || (Array.isArray(cat?.zh) && cat.zh[0])
      || null;
    const title = raw.title || cat?.t || vn;
    const displayTitle = zhTitle || title;
    const image = live?.image?.url
      || (typeof raw.image === 'string' ? raw.image : raw.image?.url)
      || cat?.img
      || null;
    const isAdultImage = Boolean(
      (live?.image && (live.image.sexual >= 1 || live.image.violence >= 1.5))
      || (raw?.image && typeof raw.image === 'object' && (raw.image.sexual >= 1 || raw.image.violence >= 1.5)),
    );

    const selfScore = (raw.score !== null && raw.score !== undefined && raw.score !== '' && Number.isFinite(Number(raw.score)))
      ? Math.round(Number(raw.score) * 10) / 10
      : null;
    const date = isIsoDate(raw.date) ? raw.date : null;
    const hasNotes = Boolean(
      (Array.isArray(raw.comments) && raw.comments.some((c) => String(c || '').trim()))
      || (typeof raw.notes === 'string' && raw.notes.trim()),
    );
    const hasRoutes = Array.isArray(raw.routes) && raw.routes.length > 0;
    const isFav = Boolean(favSet && favSet.has(vn));

    const b50Score = vndbRatingToB50Score(officialRating);
    const rank = rankOfOfficialRating(officialRating);
    const length = lengthBucketOf(lengthMinutes);
    const selfStars = selfScoreToStars(selfScore);

    dedup.set(vn, {
      vn,
      title,
      zhTitle,
      displayTitle,
      released: raw.released || cat?.rel || null,
      image,
      isAdultImage,
      officialRating,
      officialRating10: officialRating != null ? Number((officialRating / 10).toFixed(2)) : null,
      votecount,
      b50Score,
      rank: rank.code,
      ratingTier: rank.tier,
      rankLabel: rank.label,
      length,
      selfScore,
      selfStars,
      date,
      hasNotes,
      hasRoutes,
      isFav,
      isSynced: raw.source === 'vndb-ulist',
      isRecent: Boolean(date && date >= cutoffDate),
    });
  }

  const all = [...dedup.values()];
  const ratedPool = all.filter((x) => x.officialRating != null);
  const unratedPool = all.filter((x) => x.officialRating == null);

  let b35 = [];
  let b15 = [];
  if (mode === 'all') {
    const sorted = [...ratedPool.sort(compareEntries), ...unratedPool];
    b35 = sorted.slice(0, 35);
    b15 = sorted.slice(35, 50);
  } else {
    const recentPool = ratedPool.filter((x) => x.isRecent).sort(compareEntries);
    const historyPool = ratedPool.filter((x) => !x.isRecent).sort(compareEntries);
    b35 = historyPool.slice(0, 35);
    b15 = recentPool.slice(0, 15);
  }

  b35 = b35.map((it, idx) => ({ ...it, slotRank: idx + 1, group: 'b35' }));
  b15 = b15.map((it, idx) => ({ ...it, slotRank: idx + 1, group: 'b15' }));

  const b35Rating = b35.reduce((acc, x) => acc + x.b50Score, 0);
  const b15Rating = b15.reduce((acc, x) => acc + x.b50Score, 0);
  const totalRating = b35Rating + b15Rating;

  const picked = [...b35, ...b15];
  const avgOfficial = picked.length
    ? Number((picked.reduce((a, x) => a + (x.officialRating10 || 0), 0) / picked.length).toFixed(2))
    : null;
  const selfRated = picked.filter((x) => x.selfScore != null);
  const avgSelf = selfRated.length
    ? Number((selfRated.reduce((a, x) => a + x.selfScore, 0) / selfRated.length).toFixed(2))
    : null;
  const sssPlusCount = picked.filter((x) => x.rank === 'SSS+').length;
  const sssCount = picked.filter((x) => x.rank === 'SSS+' || x.rank === 'SSS').length;

  return {
    ok: true,
    summary: {
      source,
      playerName: playerName || '',
      splitMode: mode,
      cutoffDate,
      totalRating,
      b35Rating,
      b15Rating,
      b35Count: b35.length,
      b15Count: b15.length,
      totalPlayed: all.length,
      recentPlayedCount: all.filter((x) => x.isRecent).length,
      avgOfficialRating10: avgOfficial,
      avgSelfScore: avgSelf,
      sssPlusCount,
      sssCount,
      frame: ratingFrameOf(totalRating),
      dan: danOfPlayCount(all.length),
      generatedAt: now.toISOString(),
    },
    b35,
    b15,
  };
}
