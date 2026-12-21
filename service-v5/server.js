/**
 * VNDB 中文站 —— 零依赖 Node HTTP 服务。
 *
 *   · 提供 public/ 下的静态页面
 *   · 把 VNDB Kana API 包装成 /api/* 接口，顺手翻译成中文
 *   · 所有翻译和 VNDB 响应都落盘缓存，第二次访问基本不发请求
 *
 * 启动：node server.js        （环境变量 PORT 可改端口）
 */

import http from 'node:http';
import { boundedInteger, browseRows, loadCatalog, classify } from './src/browse.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FIELDS } from './src/vndb.js';
import { ArchiveTransfer, readTransferBody } from './src/archive-transfer.mjs';
import { AppUpdater } from './src/app-updater.mjs';
import { CatalogUpdater } from './src/catalog-updater.mjs';
import { MediaProxy } from './src/media-proxy.mjs';
import { VndbUlistSync } from './src/vndb-ulist.mjs';
import { AiTranslator } from './src/ai-translator.mjs';
import { buildB50 } from './src/b50.mjs';
import { QqOneBotBridge } from './src/qq-bot.mjs';
import { NativeKana } from './src/reading-kana.mjs';
import { Translator } from './src/translate.js';
import { ReadingLocalizer } from './src/reading-localize.mjs';
import { ReadingTranslator, MAX_EXCERPT_UNITS, FALLBACK_BOUNDARY_BYTES, sendPackedFallback } from './src/reading-translate.mjs';
import { tagNameFilter } from './src/reading-tags.mjs';
import { LANGUAGES, PLATFORMS, MEDIA, DEV_STATUS, LENGTH, RELATIONS, ROLE, STAFF_ROLE, PRODUCER_TYPE, VN_SORTS, RELEASE_SORTS, ULIST_LABELS } from './src/zh.js';
import { loadRecommender, rankCandidates, recommendationBatch, explain, dimLabel, buildProfile } from './src/recommend.js';
import { searchCandidates } from './src/align.js';
import { lookupBangumi, configureExtScore } from './src/extscore.js';
import { load as loadPlayed, upsert as upsertPlayed, update as updatePlayed, validatePlayedPatch, remove as removePlayed, statsOf as playedStats, exportPlayed, importPlayed, listBackups, snapshot, logOperation, readLog, exportFileName, MAX_IMPORT_BYTES } from './src/played-store.js';
import { load as loadFavorites, add as addFavorite, remove as removeFavorite, updateNote as updateFavoriteNote, statsOf as favoritesStats } from './src/favorites.js';
import { authFromEnv, inspectConfig, isLoopbackHost, MIN_PASSWORD_LENGTH } from './src/auth.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const SNAPSHOTS = path.join(ROOT, 'data');
const DATA = process.env.VNDB_DATA_DIR ? path.resolve(process.env.VNDB_DATA_DIR) : path.join(ROOT, 'data');
const MEDIA_CACHE_DIR = process.env.VNDB_MEDIA_CACHE_DIR
  ? path.resolve(process.env.VNDB_MEDIA_CACHE_DIR)
  : (process.env.VNDB_DATA_DIR ? path.join(path.dirname(DATA), 'media-cache') : path.join(DATA, 'media-cache'));
const mediaProxy = new MediaProxy({ cacheDir: MEDIA_CACHE_DIR });
let catalogRows;
let catalogIndex;
const catalogUpdater = new CatalogUpdater({
  dataDir: DATA,
  bundledDir: SNAPSHOTS,
  onUpdated() {
    catalogRows = null;
    catalogIndex = null;
    reco = null;
    try { loc?.reloadTags(catalogUpdater.resolveFile('tags.json')); } catch { /* ignore */ }
  },
});
const DESKTOP_SETTINGS_FILE = path.join(DATA, 'desktop-settings.json');
const VALID_CLOSE_ACTIONS = new Set(['ask', 'taskbar', 'tray', 'exit']);
const DEFAULT_DESKTOP_SETTINGS = {
  closeAction: 'ask',
  minimizeToTray: false,
  theme: 'dark',
  blurAdult: true,
  defaultScope: 'local',
  viewMode: 'grid',
};
function loadDesktopSettings() {
  try {
    if (!fs.existsSync(DESKTOP_SETTINGS_FILE)) return { ...DEFAULT_DESKTOP_SETTINGS };
    const raw = JSON.parse(fs.readFileSync(DESKTOP_SETTINGS_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_DESKTOP_SETTINGS };
    const closeAction = VALID_CLOSE_ACTIONS.has(raw.closeAction) ? raw.closeAction : DEFAULT_DESKTOP_SETTINGS.closeAction;
    return {
      closeAction,
      minimizeToTray: closeAction === 'tray',
      theme: raw.theme === 'light' ? 'light' : 'dark',
      blurAdult: typeof raw.blurAdult === 'boolean' ? raw.blurAdult : DEFAULT_DESKTOP_SETTINGS.blurAdult,
      defaultScope: raw.defaultScope === 'vndb' ? 'vndb' : 'local',
      viewMode: raw.viewMode === 'list' ? 'list' : 'grid',
    };
  } catch {
    return { ...DEFAULT_DESKTOP_SETTINGS };
  }
}
function saveDesktopSettings(patch = {}) {
  const next = { ...loadDesktopSettings() };
  if (VALID_CLOSE_ACTIONS.has(patch.closeAction)) {
    next.closeAction = patch.closeAction;
    next.minimizeToTray = next.closeAction === 'tray';
  } else if (typeof patch.minimizeToTray === 'boolean') {
    next.closeAction = patch.minimizeToTray ? 'tray' : 'exit';
    next.minimizeToTray = patch.minimizeToTray;
  }
  if (patch.theme === 'light' || patch.theme === 'dark') next.theme = patch.theme;
  if (typeof patch.blurAdult === 'boolean') next.blurAdult = patch.blurAdult;
  if (patch.defaultScope === 'local' || patch.defaultScope === 'vndb') next.defaultScope = patch.defaultScope;
  if (patch.viewMode === 'grid' || patch.viewMode === 'list') next.viewMode = patch.viewMode;
  fs.mkdirSync(path.dirname(DESKTOP_SETTINGS_FILE), { recursive: true });
  const tmp = DESKTOP_SETTINGS_FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, DESKTOP_SETTINGS_FILE);
  return next;
}
/** 私人记录的本地文件。导出 / 导入 / 备份都指向它。 */
function playedFile() { archiveTransfer?.assertReady(); return path.join(DATA, 'played.json'); }
/** 「我的收藏夹」。和 played.json 分开存：收藏 != 玩过，两边互不影响。 */
function favoritesFile() { archiveTransfer?.assertReady(); return path.join(DATA, 'favorites.json'); }

/**
 * 收藏记录的展示快照。**服务端自己取**，不信客户端送来的标题（和「我的记录」同一原则）：
 * 优先查本地目录（瞬时、还带中文标题），目录里没有的极少数才回落到 VNDB 接口。
 * 万一两边都拿不到，也照样收藏成功 —— 不能因为展示信息取不到就收藏不了。
 */
async function favoritesSnapshot(vn) {
  catalogIndex ||= new Map(catalog().map((r) => [r.id, r]));
  const row = catalogIndex.get(vn);
  if (row) {
    return {
      vn,
      title: row.t || null,
      zhTitle: row.zh || null,
      original: row.alt || null,
      image: row.img || null,
      released: row.rel || null,
      rating: typeof row.r === 'number' ? row.r : null,
      votecount: typeof row.vc === 'number' ? row.vc : null,
      developers: Array.isArray(row.dev) ? row.dev.slice(0, 8) : [],
      inCatalog: true,
    };
  }
  try {
    const data = await vndb.post('vn', { filters: ['id', '=', vn], fields: 'id,title,alttitle,released,rating,votecount,image.url', results: 1 });
    const v = data.results && data.results[0];
    if (v) {
      return {
        vn,
        title: v.title || null,
        zhTitle: null,
        original: v.alttitle || null,
        image: (v.image && v.image.url) || null,
        released: v.released || null,
        rating: typeof v.rating === 'number' ? v.rating : null,
        votecount: typeof v.votecount === 'number' ? v.votecount : null,
        developers: [],
        inCatalog: false,
      };
    }
  } catch { /* 取不到就退化成只有 id 的收藏 */ }
  return { vn, title: vn, inCatalog: false };
}
const DESKTOP_MODE = process.argv.includes('--desktop');
const DESKTOP_LAUNCH_NONCE = DESKTOP_MODE ? process.env.VNDB_DESKTOP_LAUNCH_NONCE : '';
const appUpdater = new AppUpdater({
  serviceRoot: ROOT,
  canHotRestart: DESKTOP_MODE && typeof process.send === 'function',
});
const vndbSync = new VndbUlistSync({ dataDir: DATA });
const aiTranslator = new AiTranslator({ dataDir: DATA });
const qqBot = new QqOneBotBridge({
  dataDir: DATA,
  vndbSync,
  getCatalogIndex: () => (catalogIndex ||= new Map(catalog().map((r) => [r.id, r]))),
  getLocalPlayed: () => loadPlayed(playedFile()).records || [],
  getFavSet: () => new Set((loadFavorites(favoritesFile()).records || []).map((r) => r.vn)),
});
const PORT = Number(process.env.PORT ?? 8787);
if (DESKTOP_MODE && (!DESKTOP_LAUNCH_NONCE || !/^[a-f0-9]{64}$/i.test(DESKTOP_LAUNCH_NONCE))) {
  console.error('[启动失败] 桌面启动握手凭据无效'); process.exit(1);
}
if (!Number.isInteger(PORT) || (DESKTOP_MODE ? (PORT < 0 || PORT > 65535) : (PORT < 1 || PORT > 65535))) { console.error('[启动失败] PORT必须为1–65535整数（桌面模式允许0）'); process.exit(1); }

// ---------------------------------------------------------------- 监听模式与鉴权配置
// 本地模式（默认）：只听 127.0.0.1，没配口令也照常双击即用。
// 托管模式：监听地址不是环回（或显式 SITE_MODE=hosted / SITE_PUBLIC=1），
//           此时**必须**配好 SITE_PASSWORD，否则直接启动失败 —— 绝不静默退化成无鉴权公网服务。
const SITE_HOST = DESKTOP_MODE ? '127.0.0.1' : (process.env.SITE_HOST || process.env.HOST || '127.0.0.1');
const CFG = inspectConfig(process.env, { host: SITE_HOST });
if (!CFG.ok) {
  console.error('');
  console.error('  [启动失败] 托管模式（监听 ' + SITE_HOST + '）下的鉴权配置不完整：');
  for (const e of CFG.errors) console.error('   ✗ ' + e);
  console.error('');
  console.error('  提示：本地自用请设 SITE_HOST=127.0.0.1（默认就是），并只在本机打开。');
  console.error('        要挂到公网，必须先设好 SITE_PASSWORD，再启动服务。');
  console.error('');
  process.exit(1);
}
const auth = authFromEnv(process.env, { host: SITE_HOST });
await auth.init();
// Only an authenticated, parent-owned desktop service may recover private data.
// Complete recovery synchronously before accepting any requests.
const archiveTransfer = DESKTOP_MODE && auth.enabled && typeof process.send === 'function' ? new ArchiveTransfer(DATA) : null;
function desktopArchiveTransfer() {
  if (!archiveTransfer) throw httpError(404, '整套档案迁移只在独立 Windows 应用中提供。');
  return archiveTransfer;
}
setInterval(() => auth.sweep(), 60_000).unref();
for (const w of CFG.warnings) console.warn('  [提醒] ' + w);

function catalog() {
  if (!catalogRows) {
    catalogRows = loadCatalog(catalogUpdater.resolveFile('catalog.jsonl'));
    const index = new Map(catalogRows.map(r => [r.id,r]));
    for (const [alias,id] of Object.entries(loadAliasMap())) { const r = index.get(id); if (r) (r.searchAliases ||= []).push(alias); }
  }
  return catalogRows;
}
function classificationFor(vn, releases) { if (Array.isArray(vn.tags)) return classify(vn, releases); catalogIndex ||= new Map(catalog().map(r => [r.id,r])); return classify(catalogIndex.get(vn.id) || vn, releases); }

/**
 * 随包带的 Bangumi 评分快照（`tools/build-extscores.mjs` 生成）。
 * 桌面端优先用实时抓取；抓不到（没开代理 / 被墙 / 超时）时用它兜底，
 * 免得开着小窗却只有 VNDB 三个数字。文件不存在就当没有，一切照常。
 */
let extSnapshot;
let extSnapshotLoaded = false;
function loadExtSnapshot() {
  if (extSnapshotLoaded) return extSnapshot;
  extSnapshotLoaded = true;
  for (const file of [path.join(SNAPSHOTS, 'extscores-snapshot.json')]) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && raw.entries && typeof raw.entries === 'object') { extSnapshot = raw.entries; return extSnapshot; }
    } catch { /* 这个位置没有，试下一个 */ }
  }
  extSnapshot = null;
  return extSnapshot;
}
function extSnapshotFor(id) { const all = loadExtSnapshot(); return (all && all[id]) || null; }

fs.mkdirSync(path.join(DATA, 'cache'), { recursive: true });

// A dedicated, short-timeout transport uses only the already bundled providers.
// Do not preload or migrate the legacy machine-title cache into native reading.
const transport = new Translator({ providerTimeoutMs: 5000, strictProviderResults: true });
const reading = new ReadingTranslator({
  cacheFile: path.join(DATA, 'cache', 'native-reading-2.json'),
  translateSpoilers: () => aiTranslator.isFullTranslateEnabled(),
  providers: [
    {
      name: '外部 AI',
      enabled: () => aiTranslator.isActive(),
      batchSize: 24,
      batchBytes: 6400,
      maxUnits: MAX_EXCERPT_UNITS,
      maxCalls: 8,
      separatorBytes: 0,
      requireProgress: true,
      async send(texts, from) {
        try {
          return await aiTranslator.translateBatch(texts, from, { singleLineUnits: true });
        } catch (error) {
          const failure = new Error(error?.message || 'External AI translator unavailable');
          failure.retryAfterMs = 10_000;
          throw failure;
        }
      },
    },
    ...transport.providers.map(([name, send], i) => ({
      name, batchSize: i === 0 ? 24 : 12, batchBytes: i === 0 ? 2700 : i === 1 ? 495 : 840,
      maxUnits: MAX_EXCERPT_UNITS, maxCalls: i === 0 ? 12 : i === 1 ? 8 : 4,
      separatorBytes: i === 0 ? 0 : FALLBACK_BOUNDARY_BYTES, requireProgress: i !== 0,
      languages: i === 1 ? ['en', 'ja'] : null,
      async send(texts, from) {
        try { return await (i === 0 ? send(texts, from) : sendPackedFallback(send, texts, from)); }
        catch (error) {
          const failure = new Error('Translation provider unavailable');
          failure.retryAfterMs = Math.max(0, (transport.blockedUntil[name] || 0) - Date.now());
          throw failure;
        }
      },
    })),
  ],
});
let compatibilityTranslator;
const legacy = () => {
  if (!compatibilityTranslator) {
    compatibilityTranslator = new Translator({
      cacheFile: path.join(DATA, 'cache', 'translations-compat-v3.json'),
      glossaryFile: path.join(ROOT, 'data', 'glossary.json'),
      providerTimeoutMs: 5000,
    });
    compatibilityTranslator.providers.unshift([
      '外部 AI',
      (texts, from) => aiTranslator.translateBatch(texts, from),
      () => aiTranslator.isActive(),
    ]);
  }
  return compatibilityTranslator;
};
const vndb = new NativeKana({ cacheFile: path.join(DATA, 'cache', 'native-kana-v1.json') });
// 外部评分（Bangumi）：结果落在 cache/extscores.json，抓不到就静默降级
configureExtScore({ cacheFile: path.join(DATA, 'cache', 'extscores.json') });
const loc = new ReadingLocalizer(reading, {
  glossaryFile: path.join(ROOT, 'data', 'glossary.json'),
  tagsFile: catalogUpdater.resolveFile('tags.json'),
  tagLabelsFile: path.join(ROOT, 'data', 'reading-tag-labels.json'),
  catalogRow: id => (catalogIndex ||= new Map(catalog().map(r => [r.id, r]))).get(id),
  aiTranslator,
});

// 缓存定时落盘
setInterval(() => { reading.flush(); aiTranslator.flush(); compatibilityTranslator?.flush(); vndb.flush(); }, 20000).unref();
let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  qqBot.shutdown();
  const finish = () => { reading.flush(); aiTranslator.flush(); compatibilityTranslator?.flush(); vndb.flush(); process.exit(0); };
  const force = setTimeout(finish, 3000);
  force.unref();
  try { server.close(finish); } catch { finish(); }
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
if (DESKTOP_MODE && typeof process.send === 'function') {
  process.on('message', message => {
    if (message?.type === 'VNDB_DESKTOP_STOP') shutdown();
  });
}

// ---------------------------------------------------------------- 工具

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, data, status = 200, headers = {}, cookies = []) {
  // 303 之类的重定向响应不需要正文。
  const empty = data === null || status === 204 || status === 304 || (status >= 300 && status < 400);
  const body = empty ? '' : JSON.stringify(data === undefined ? { ok: true } : data);
  const out = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  };
  // 会话 Cookie 统一在这里落，登录 / 退出的处理器只负责给出 Cookie 串。
  if (cookies.length) out['Set-Cookie'] = cookies;
  res.writeHead(status, out);
  res.end(body);
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

/** 原样读回请求体（导入接口既收 JSON 也收纯文本粘贴）。 */
function readRawBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 极简 multipart/form-data 读取：只需要拿到「上传的那个 JSON 文件」。
 *
 * 注意：必须在**字节层面**找分隔线与 CRLFCRLF，最后才把文件内容按 UTF-8 解码。
 * 先整体 toString('utf8') 再切分会把多字节字符拆成两个 0xEF 0xBF 0xBD，
 * 中文评语会当场变成乱码（这里踩过：112 字节的文档解析出来成了 142 字节）。
 */
function readMultipartFile(req, contentType, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
      if (!m) return reject(new Error('缺少 multipart 边界'));
      const delim = Buffer.from('--' + (m[1] || m[2]), 'utf8');
      const buf = Buffer.concat(chunks);
      const parts = [];
      let start = buf.indexOf(delim);
      while (start >= 0) {
        const next = buf.indexOf(delim, start + delim.length);
        parts.push(buf.subarray(start + delim.length, next >= 0 ? next : buf.length));
        start = next;
      }
      const fields = {};
      let file = null;
      for (let raw of parts) {
        if (raw.subarray(0, 2).toString('latin1') === '\r\n') raw = raw.subarray(2);
        const trimmed = raw.toString('latin1').replace(/[\r\n]+$/, '');
        if (!trimmed || trimmed === '--') continue;         // 收尾分隔线
        const sep = raw.indexOf('\r\n\r\n');
        if (sep < 0) continue;
        const head = raw.subarray(0, sep).toString('utf8');
        let body = raw.subarray(sep + 4);
        if (body.subarray(-2).toString('latin1') === '\r\n') body = body.subarray(0, -2);
        const name = /name="([^"]*)"/i.exec(head)?.[1] || '';
        const filename = /filename="([^"]*)"/i.exec(head)?.[1] || null;
        if (filename !== null) { if (file === null) file = { name, filename, text: body.toString('utf8') }; }
        else fields[name] = body.toString('utf8');
      }
      resolve({ fields, file });
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.resolve(PUBLIC, ...rel.split('/').filter(Boolean));
  if (filePath !== PUBLIC && !filePath.startsWith(PUBLIC + path.sep)) { res.writeHead(403).end('403'); return; }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // 单页应用：未知路径一律回 index.html
      const isPageEntry = urlPath === '/' || urlPath === '' || urlPath === '/index.html';
      if (!isPageEntry) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('404 未找到');
        return;
      }
      const index = path.join(PUBLIC, 'index.html');
      fs.readFile(index, (e, buf) => {
        if (e) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 未找到'); return; }
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' }).end(buf);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    fs.readFile(filePath, (e, buf) => {
      if (e) { res.writeHead(500).end('500'); return; }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        // 本地站点、文件名没有指纹，所以一律 no-cache：改了 CSS/JS 刷新就能看到，
        // 否则浏览器会把旧的 styles.css 缓存一小时，改配色后用户以为没生效。
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(buf);
    });
  });
}

/** 把前端传来的筛选条件翻译成 Kana 的过滤器 DSL。 */
function buildVnFilters(f = {}) {
  const and = [];
  if (f.q && String(f.q).trim()) and.push(['search', '=', String(f.q).trim()]);
  if (Array.isArray(f.platforms) && f.platforms.length) {
    and.push(f.platforms.length === 1 ? ['platform', '=', f.platforms[0]] : ['or', ...f.platforms.map((p) => ['platform', '=', p])]);
  }
  if (Array.isArray(f.languages) && f.languages.length) {
    and.push(f.languages.length === 1 ? ['lang', '=', f.languages[0]] : ['or', ...f.languages.map((l) => ['lang', '=', l])]);
  }
  // 注意：VNDB 的 length 过滤器只接受「单个整数 + = 运算符」（文档里的 o 标记有误导性），
  // 所以长度区间要展开成 or 列表。
  const lenMin = f.lengthMin !== '' && f.lengthMin != null && Number.isFinite(+f.lengthMin) ? +f.lengthMin : null;
  const lenMax = f.lengthMax !== '' && f.lengthMax != null && Number.isFinite(+f.lengthMax) ? +f.lengthMax : null;
  if (lenMin != null || lenMax != null) {
    const a = Math.max(1, Math.min(5, lenMin ?? 1));
    const b = Math.max(1, Math.min(5, lenMax ?? 5));
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (lo === hi) {
      and.push(['length', '=', lo]);
    } else {
      const vals = [];
      for (let i = lo; i <= hi; i++) vals.push(['length', '=', i]);
      and.push(['or', ...vals]);
    }
  }
  // rating 是 VNDB 的贝叶斯分（0–100）。上下限分开判，任一侧为 0/空就当没给 ——
  // 所以「不加 ratingMax」时的行为与加之前逐字节一致（列表页/筛选页不受影响）。
  if (f.ratingMin != null && f.ratingMin !== '' && +f.ratingMin > 0) and.push(['rating', '>=', +f.ratingMin]);
  if (f.ratingMax != null && f.ratingMax !== '' && +f.ratingMax > 0) and.push(['rating', '<=', +f.ratingMax]);
  if (f.minVotes != null && f.minVotes !== '' && +f.minVotes > 0) and.push(['votecount', '>=', +f.minVotes]);
  // released 也不接受 [起, 止] 数组，必须用 and 包两个比较。
  // 日期排序规则：同一年内完整日期 < 部分日期 < 年份，所以下界补 -01-01、上界直接用年份
  // 才能刚好覆盖整年。
  if (f.releasedFrom) {
    const v = String(f.releasedFrom);
    and.push(['released', '>=', /^\d{4}$/.test(v) ? v + '-01-01' : v]);
  }
  if (f.releasedTo) and.push(['released', '<=', String(f.releasedTo)]);
  if (f.devstatus !== '' && f.devstatus != null) and.push(['devstatus', '=', +f.devstatus]);
  if (f.olang) and.push(['olang', '=', f.olang]);
  if (f.hasDescription) and.push(['has_description', '=', 1]);
  if (f.hasAnime) and.push(['has_anime', '=', 1]);
  if (Array.isArray(f.tags) && f.tags.length) {
    for (const t of f.tags) {
      const id = typeof t === 'string' ? t : t.id;
      const spoiler = typeof t === 'object' && t.spoiler != null ? +t.spoiler : 2;
      const rating = typeof t === 'object' && t.rating != null ? +t.rating : 1.2;
      and.push(['tag', '=', [id, spoiler, rating]]);
    }
  }
  if (Array.isArray(f.dtags) && f.dtags.length) and.push(['dtag', '=', [f.dtags[0], 2, 1.2]]);
  return and.length === 0 ? [] : and.length === 1 ? and[0] : ['and', ...and];
}

const VN_SORT_KEYS = Object.keys(VN_SORTS);
function normalizeSort(sort, hasQuery) {
  const s = String(sort || '');
  if (VN_SORT_KEYS.includes(s) && (s !== 'searchrank' || hasQuery)) return s;
  if (hasQuery) return 'searchrank';
  return 'rating';
}

// ---------------------------------------------------------------- 鉴权门禁
// 公开的只有「不涉及个人数据」的目录/检索类接口。其余 /api/* 一律需要登录会话。
// 注意：这是**服务端**强制，前端隐藏不构成保护。
const PUBLIC_API = new Set([
  'GET /api/health',
  'GET /api/app/version',
  'GET /api/catalog/status',
  'GET /api/home',
  'GET /api/browse',
  'GET /api/media',
  'GET /api/enums',
  'GET /api/pending',
  'GET /api/stats',
  'GET /api/top-tags',
  'POST /api/vn',
  'GET /api/vn/:id',
  'POST /api/tags',
  'GET /api/tag/:id',
  'POST /api/traits',
  'GET /api/trait/:id',
  'POST /api/producers',
  'GET /api/producer/:id',
  'POST /api/characters',
  'GET /api/character/:id',
  'POST /api/releases',
  'GET /api/search',
  'GET /api/extscore/:id',
  // 鉴权自身的端点自己处理会话，不进门禁
  'GET /api/session',
  'POST /api/session/login',
  'POST /api/session/logout',
]);

/** 私人接口清单：写出来是为了让测试能逐个点名验证「未登录一律 401」。 */
const PRIVATE_API = [
  'GET /api/played',
  'POST /api/played',
  'POST /api/played/update',
  'POST /api/played/remove',
  'POST /api/played/resolve',
  'GET /api/played/export',
  'POST /api/played/import',
  'GET /api/played/backups',
  'GET /api/favorites',
  'POST /api/favorites',
  'POST /api/favorites/remove',
  'POST /api/favorites/update',
  'GET /api/recommend',
  'GET /api/profile',
];

/** 静态资源白名单：只放这些扩展名，data/ 之类根本不在根目录白名单内。 */
const STATIC_EXT = new Set(['.html', '.css', '.js', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.ico', '.woff2', '.woff', '.ttf', '.txt', '.webmanifest']);

/** 静态文件是否可以放行：必须落在 public/ 内、扩展名在白名单内。 */
function staticAllowed(urlPath) {
  let rel;
  try { rel = decodeURIComponent(String(urlPath)); } catch { return false; }
  if (!rel) return false;
  if (rel.includes('\0') || rel.includes('\\')) return false;
  // 根路径按目录处理：只当页面入口，实际由 serveStatic 换成 index.html。
  if (rel === '/' || rel === '') return true;
  const segs = rel.split('/').filter(Boolean);
  if (segs.length === 0) return false;
  if (segs.some((s) => s === '..' || s === '.')) return false;
  const ext = path.extname(segs[segs.length - 1]).toLowerCase();
  if (!STATIC_EXT.has(ext)) return false;
  const filePath = path.resolve(PUBLIC, ...segs);
  const rootWithSep = PUBLIC + path.sep;
  return filePath === PUBLIC || filePath.startsWith(rootWithSep);
}

/** 服务器错误 / 未登录的 JSON 响应。 */
function sendAuthJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

/** 客户端标识：默认用 TCP 来源地址；只有显式信任反代时才认 X-Forwarded-For。 */
function clientKey(req) {
  if (auth.hosted && String(process.env.SITE_TRUST_PROXY || '') === '1') {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** 只允许站内跳转的 next 参数，防开放重定向。 */
function safeNext(raw) {
  if (typeof raw !== 'string' || !raw) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  return raw;
}

/** 内嵌登录页：不依赖 public/ 里的任何文件，也不把口令送进任何日志。 */
function loginPage({ next = '/', failed = false, throttled = 0 } = {}) {
  const tip = throttled > 0
    ? `尝试过于频繁，请等 ${throttled} 秒后再试。`
    : failed ? '口令不对，请重试。' : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>登录 · VNDB 中文站</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         background: #14161c; color: #e8eaf0;
         font: 15px/1.6 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  .card { width: min(92vw, 360px); padding: 28px 26px 24px; border-radius: 14px;
          background: #1c1f27; border: 1px solid #2c313d; box-shadow: 0 18px 50px rgba(0,0,0,.45); }
  h1 { margin: 0 0 4px; font-size: 19px; letter-spacing: .5px; }
  p.sub { margin: 0 0 20px; color: #8d94a6; font-size: 13px; }
  label { display: block; margin-bottom: 6px; color: #aab1c2; font-size: 13px; }
  input[type=password] { width: 100%; padding: 10px 12px; border-radius: 9px; font-size: 15px;
          background: #12141a; border: 1px solid #333a49; color: #e8eaf0; }
  input[type=password]:focus { outline: none; border-color: #5b8cff; }
  button { margin-top: 16px; width: 100%; padding: 10px 12px; border: 0; border-radius: 9px;
           background: #4f7dfb; color: #fff; font-size: 15px; cursor: pointer; }
  button:hover { background: #5f89ff; }
  .tip { margin-top: 14px; min-height: 20px; color: #ff8f8f; font-size: 13px; }
  .hint { margin-top: 18px; padding-top: 14px; border-top: 1px solid #2c313d; color: #6f7686; font-size: 12px; }
</style>
</head>
<body>
  <form class="card" method="post" action="/api/session/login">
    <h1>VNDB 中文站</h1>
    <p class="sub">私人站点 · 请输入口令</p>
    <label for="password">口令</label>
    <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <button type="submit">进入</button>
    <div class="tip">${escapeHtml(tip)}</div>
    <div class="hint">口令只在服务器上用环境变量 SITE_PASSWORD 配置，不会出现在网页或日志里。</div>
  </form>
  <script>
    // 口令错/被限速时服务端会带 ?login=failed / ?login=throttled&wait=N 回跳到这里。
    (function () {
      var p = new URLSearchParams(location.search);
      var tip = document.querySelector('.tip');
      if (!tip) return;
      var kind = p.get('login');
      if (kind === 'throttled') tip.textContent = '尝试过于频繁，请等 ' + (p.get('wait') || '60') + ' 秒后再试。';
      else if (kind === 'failed') tip.textContent = '口令不对，请重试。';
    })();
  </script>
</body>
</html>
`;
}

function sendLoginPage(res, opts = {}, headers = {}) {
  const body = loginPage(opts);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(body);
}

// ---------------------------------------------------------------- 路由

/** 登录页用表单提交（application/x-www-form-urlencoded），这里只解析这一种。 */
function readUrlEncodedBody(req, limit = 8 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))));
    req.on('error', reject);
  });
}

/** 鉴权相关路由：登录页 / 前端共用的会话端点。 */
const authRoutes = {
  /** 前端用来问「我这个浏览器登录了没」——不泄露任何口令信息。 */
  'GET /api/session': async (ctx) => ({
    ok: true,
    authEnabled: auth.enabled,
    authenticated: ctx.authed,
    hosted: auth.hosted,
    cookieName: auth.enabled ? auth.sessions.cookieName : null,
    expiresInSeconds: auth.enabled ? Math.floor(auth.ttlMs / 1000) : null,
  }),

  /**
   * 单用户登录。口令可以走 JSON（前端 fetch）也可以走表单（登录页直接 POST）。
   * 失败原因不细分（口令错 / 没配口令都是同一个文案），避免给爆破者信息。
   * 表单提交走 303 回登录页（PRG），不会把口令留在浏览器历史里再被重放。
   */
  'POST /api/session/login': async (ctx) => {
    const b = ctx.body || {};
    const given = b.password ?? b.pw ?? '';
    const password = typeof given === 'string' ? given : '';
    const isForm = ctx.formPost;
    const failRedirect = (query) => ({ status: 303, headers: { Location: '/?' + query }, body: null });
    const r = await auth.login(password, { key: ctx.clientKey });
    if (r.throttled) {
      if (isForm) return failRedirect('login=throttled&wait=' + Math.max(1, r.retryAfterSeconds));
      return {
        status: 429,
        headers: { 'Retry-After': String(Math.max(1, r.retryAfterSeconds)) },
        body: { error: '登录尝试过于频繁，请稍后再试', retryAfterSeconds: r.retryAfterSeconds },
      };
    }
    if (!r.ok) {
      if (isForm) return failRedirect('login=failed');
      return { status: 401, body: { error: '口令不正确' } };
    }
    const next = safeNext(b.next);
    if (isForm) {
      return { status: 303, headers: { Location: next }, cookies: [auth.sessions.cookieFor(r.token)], body: null };
    }
    return {
      cookies: [auth.sessions.cookieFor(r.token)],
      body: { ok: true, authenticated: true, next, expiresInSeconds: Math.floor(auth.ttlMs / 1000) },
    };
  },

  /** 退出：把当前令牌记入注销表 + 清 Cookie，两手都要。 */
  'POST /api/session/logout': async (ctx) => {
    const { revoked, cookie } = auth.logout(ctx.cookieHeader);
    return { cookies: cookie ? [cookie] : [], body: { ok: true, authenticated: false, revoked } };
  },
};

async function readingWork(id, priority) {
  if (!/^v[1-9][0-9]{0,11}$/.test(id)) throw httpError(400, 'VN id 形如 v17');
  const data = await vndb.post('vn', { filters: ['id', '=', id], fields: FIELDS.vnDetail, results: 1 }, { priority });
  if (!Array.isArray(data.results)) throw httpError(502, 'VNDB 作品资料暂不可用。');
  if (data.results.length === 0) throw httpError(404, '没有这个作品：' + id);
  if (data.results[0]?.id !== id) throw httpError(502, 'VNDB 返回的作品编号不匹配。');
  return data.results[0];
}

function readingSnapshot({ ticket }, retry) {
  if (typeof ticket !== 'string' || !/^[a-f0-9]{32}$/.test(ticket)) throw httpError(400, '无效的简介翻译编号');
  return reading.lookup(ticket, retry) || { state: 'expired' };
}

const routes = {
  'GET /api/home': async (ctx) => {
    let topItems = [];
    try {
      const raw = JSON.parse(fs.readFileSync(catalogUpdater.resolveFile('home-top.json'), 'utf8'));
      if (Array.isArray(raw?.items)) topItems = raw.items;
    } catch { /* fallback below */ }
    if (!topItems.length) topItems = browseRows(catalog(), { sort: 'rating', results: 12 }).items;
    const recentLocal = browseRows(catalog(), { sort: 'released', releasedMax: 'today', results: 12 }).items;
    const popularLocal = browseRows(catalog(), { sort: 'votecount', results: 12 }).items;
    let playedCount = 0;
    let favoritesCount = 0;
    if (ctx.authed) {
      try { playedCount = loadPlayed(playedFile()).records.length; } catch { /* ignore */ }
      try { favoritesCount = loadFavorites(favoritesFile()).records.length; } catch { /* ignore */ }
    }
    return {
      top: topItems,
      recent: recentLocal,
      popular: popularLocal,
      catalogCount: catalog().length,
      playedCount,
      favoritesCount,
      desktopMode: DESKTOP_MODE,
    };
  },
  'GET /api/desktop/settings': async () => loadDesktopSettings(),
  'POST /api/desktop/settings': async (ctx) => saveDesktopSettings(ctx.body || {}),
  'GET /api/browse': async (ctx) => {
    const res = browseRows(catalog(), ctx.query);
    if (aiTranslator.isFullTranslateEnabled() && Array.isArray(res?.items) && res.items.length) {
      const missing = res.items
        .filter((it) => it.title && !it.title.zhNative && it.title.titleSource !== 'catalog-zh' && it.title.display)
        .map((it) => it.title.display);
      const tMap = aiTranslator.lookupAndEnqueueTerms(missing, { domain: 'title', priority: false }).map;
      if (tMap.size) {
        res.items = res.items.map((it) => (it.title && tMap.has(it.title.display))
          ? { ...it, title: { ...it.title, display: tMap.get(it.title.display), translated: true, titleSource: 'ai' } }
          : it);
      }
    }
    return res;
  },
  'GET /api/health': async () => ({ ok: true, app: 'vndb-cn', desktopMode: DESKTOP_MODE, version: appUpdater.readLocalVersion(), features: ['favorites', 'media-proxy', 'desktop-settings', 'catalog-updater', 'app-updater', 'vndb-sync', 'ai-translator'], catalog: catalogUpdater.status({ vnCount: catalog().length }), translator: { ...transport.health(), ...reading.health(), aiActive: aiTranslator.isActive(), aiModel: aiTranslator.getConfigStatus().model || null, aiProtocol: aiTranslator.getConfigStatus().protocol }, vndb: vndb.health(), media: mediaProxy.health() }),
  'GET /api/app/version': async () => appUpdater.status(),
  'GET /api/app/check': async (ctx) => appUpdater.check({ force: ctx.query?.force === '1' || ctx.query?.force === 'true' }),
  'POST /api/app/update': async () => appUpdater.applyUpdate({
    onRestart: DESKTOP_MODE && typeof process.send === 'function'
      ? () => process.send({ type: 'VNDB_DESKTOP_RESTART' })
      : null,
  }),
  'GET /api/catalog/status': async () => catalogUpdater.status({ vnCount: catalog().length }),
  'GET /api/catalog/check': async () => catalogUpdater.check({ vnCount: catalog().length }),
  'POST /api/catalog/update': async () => {
    const res = await catalogUpdater.update();
    return { ...res, status: catalogUpdater.status({ vnCount: catalog().length }) };
  },

  /**
   * 后台翻译队列的进度。
   * 前端在发现某个响应里有「还没翻好的文本」（响应里的 pending 字段）时，
   * 就每隔 800ms 问一下这里，等 queue 归零再静默刷新一次，把中文补上。
   */
  'GET /api/pending': async () => reading.progress(),
  // Tickets are opaque, memory-bounded and never include source text. These new
  // routes deliberately stay behind the existing desktop session auth gate.
  'POST /api/reading/status': async ({ body }) => readingSnapshot(body, false),
  'POST /api/reading/retry': async ({ body }) => readingSnapshot(body, true),

  'GET /api/enums': async () => ({
    languages: LANGUAGES,
    platforms: PLATFORMS,
    media: MEDIA,
    devStatus: DEV_STATUS,
    length: LENGTH,
    relations: RELATIONS,
    role: ROLE,
    staffRole: STAFF_ROLE,
    producerType: PRODUCER_TYPE,
    vnSorts: VN_SORTS,
    releaseSorts: RELEASE_SORTS,
    ulistLabels: ULIST_LABELS,
  }),

  'GET /api/stats': async () => {
    const s = await vndb.get('/stats', { priority: 'background' });
    return { ...s, updatedAt: new Date().toISOString() };
  },

  /** VN 搜索 / 浏览。 */
  'POST /api/vn': async (ctx) => {
    const { q, sort, reverse, page = 1, results = 24, filters = {}, count = false, fresh = false } = ctx.body;
    const f = { ...filters, q };
    const hasQuery = !!(q && String(q).trim());
    const body = {
      filters: buildVnFilters(f),
      fields: FIELDS.vnList,
      sort: normalizeSort(sort, hasQuery),
      reverse: reverse !== false,
      results: boundedInteger(results, 24),
      page: boundedInteger(page, 1, 100000),
    };
    if (count) body.count = true;
    const data = await vndb.post('vn', body, { ttl: fresh === true ? 0 : hasQuery ? 10 * 60 * 1000 : 6 * 3600 * 1000, priority: ctx.body.shelf === 'recent' ? 'background' : undefined });
    return {
      items: (await loc.vnList(data.results || [])).map(vn => ({ ...vn, classification: classificationFor(vn) })),
      more: !!data.more,
      count: data.count ?? null,
      source: "vndb", scope: "vndb", totalPages: data.count == null ? null : Math.ceil(data.count / body.results),
      page: body.page,
      results: body.results,
      sort: body.sort,
      reverse: body.reverse,
      filters: body.filters,
    };
  },

  /** VN 详情。 */
  'GET /api/vn/:id': async (ctx) => {
    const id = ctx.params.id;
    if (!/^v\d+$/.test(id)) throw httpError(400, 'VN id 形如 v17');
    const row = await readingWork(id, 'detail');
    const vn = await loc.vnDetail(row);
    vn.classification = classificationFor(row);
    return vn;
  },
  // Secondary lookup: a failed or slow release feed must not hide the cover or synopsis.
  'GET /api/reading/releases/:id': async ({ params: { id } }) => {
    const row = await readingWork(id, 'detail');
    const data = await vndb.post('release', { filters: ['vn', '=', ['id', '=', id]], fields: FIELDS.releaseList, sort: 'released', results: 50 }, { priority: 'background' });
    if (!Array.isArray(data.results)) throw httpError(502, 'VNDB 发行资料暂不可用。');
    return { id, releases: await loc.releaseList(data.results), classification: classificationFor(row, data.results) };
  },

  /**
   * 外部评分（目前只有 Bangumi）。
   *
   * 详情页先渲染 VNDB 自己的三个数字，首屏完成后才单独问这一格：
   * 抓不到、没匹配上、网络不通都返回空对象，前端就不渲染这块 —— 不阻塞、不报错。
   * 匹配规则见 src/extscore.js：只认规范化后完全同名（前缀同名还要求年份吻合）。
   *
   * 实时抓失败（没开代理 / api.bgm.tv 连不上）时**回落到随包带的快照**：
   * 快照是 tools/build-extscores.mjs 提前抓好的，内容与安卓包里那份完全一致。
   * 这样桌面端不开 Clash 也有分，不会像之前那样「一片空白」。
   */
  'GET /api/extscore/:id': async (ctx) => {
    const id = ctx.params.id;
    if (!/^v\d+$/.test(id)) throw httpError(400, 'VN id 形如 v17');
    const snapshot = extSnapshotFor(id);
    const row = await readingWork(id, 'background').catch(() => null);
    if (!row) return { vn: id, sources: snapshot ? { bangumi: snapshot } : {} };
    // 中文译名也算别名：日文原名在 Bangumi 上常常叫「G線上の魔王」，而 VNDB 只给
    // 罗马字/英文名（G-senjou no Maou），靠中文名（G弦上的魔王）才认得出来。
    catalogIndex ||= new Map(catalog().map((r) => [r.id, r]));
    const cat = catalogIndex.get(id);
    const zh = (cat && Array.isArray(cat.zh) ? cat.zh : []).filter((x) => typeof x === 'string' && x);
    const vnRow = { ...row, aliases: [...(row.aliases || []), ...zh] };
    const live = await lookupBangumi(vnRow).catch(() => null);
    const bangumi = live || snapshot;
    return {
      vn: id,
      sources: bangumi ? { bangumi } : {},
      source: live ? 'live' : (snapshot ? 'snapshot' : null),
      checkedAt: new Date().toISOString(),
    };
  },

  /** 标签列表 / 搜索。 */
  'POST /api/tags': async (ctx) => {
    const { q, category, sort = 'vn_count', reverse = true, page = 1, results = 60, withDescription = false, count = false } = ctx.body;
    const needle = String(q || '').trim();
    const currentPage = boundedInteger(page, 1, 100000), size = boundedInteger(results, 60);
    const local = loc.tags.lookup(needle, { category, sort, reverse: !!reverse, page: currentPage, results: size });
    if (local) return { items: await loc.tagList(local.rows, { withDescription }), more: local.more, page: currentPage,
      results: size, count: count ? local.count : null, source: 'local-tag-labels' };
    const filters = [];
    if (needle) filters.push(tagNameFilter(needle));
    if (category) filters.push(['category', '=', category]);
    const data = await vndb.post('tag', {
      filters: filters.length ? (filters.length === 1 ? filters[0] : ['and', ...filters]) : [],
      fields: withDescription ? FIELDS.tagDetail : FIELDS.tagList,
      sort: ['vn_count', 'name'].includes(sort) ? sort : 'vn_count',
      reverse: !!reverse,
      results: boundedInteger(results, 60),
      page: boundedInteger(page, 1, 100000),
      ...(count ? { count: true } : {}),
    }, { ttl: 12 * 3600 * 1000 });
    return { items: await loc.tagList(data.results || [], { withDescription }), more: !!data.more, page: boundedInteger(page, 1, 100000), results: boundedInteger(results, 60), count: data.count ?? null };
  },

  /** 标签详情 + 使用该标签的热门作品。 */
  'GET /api/tag/:id': async (ctx) => {
    const id = ctx.params.id;
    if (!/^g\d+$/.test(id)) throw httpError(400, '标签 id 形如 g505');
    const data = await vndb.post('tag', { filters: ['id', '=', id], fields: FIELDS.tagDetail, results: 1 });
    if (!data.results || !data.results.length) throw httpError(404, '没有这个标签：' + id);
    const [tag] = await loc.tagList(data.results, { withDescription: true, translateDescription: true });
    const vns = await vndb.post('vn', {
      filters: ['tag', '=', [id, 2, 1.2]],
      fields: FIELDS.vnList,
      sort: 'rating',
      reverse: true,
      results: 24,
    });
    return { ...tag, vns: await loc.vnList(vns.results || []) };
  },

  /** 属性（trait，用来描述角色）列表 / 搜索。 */
  'POST /api/traits': async (ctx) => {
    const { q, page = 1, results = 60, withDescription = false, count = false } = ctx.body;
    const data = await vndb.post('trait', {
      filters: q && String(q).trim() ? ['search', '=', String(q).trim()] : [],
      fields: withDescription ? FIELDS.traitDetail : FIELDS.traitList,
      sort: 'char_count',
      reverse: true,
      results: boundedInteger(results, 60),
      page: boundedInteger(page, 1, 100000),
      ...(count ? { count: true } : {}),
    }, { ttl: 12 * 3600 * 1000 });
    return { items: await loc.traitList(data.results || [], { withDescription }), more: !!data.more, page: boundedInteger(page, 1, 100000), results: boundedInteger(results, 60), count: data.count ?? null };
  },

  /** 属性详情 + 拥有该属性的角色。 */
  'GET /api/trait/:id': async (ctx) => {
    const id = ctx.params.id;
    if (!/^i\d+$/.test(id)) throw httpError(400, '属性 id 形如 i217');
    const data = await vndb.post('trait', { filters: ['id', '=', id], fields: FIELDS.traitDetail, results: 1 });
    if (!data.results || !data.results.length) throw httpError(404, '没有这个属性：' + id);
    const [trait] = await loc.traitList(data.results, { withDescription: true, translateDescription: true });
    const chars = await vndb.post('character', { filters: ['trait', '=', id], fields: FIELDS.characterList, results: 24 }, { ttl: 6 * 3600 * 1000 });
    return { ...trait, characters: await loc.characterList(chars.results || []) };
  },

  /** 制作方列表 / 搜索。 */
  'POST /api/producers': async (ctx) => {
    const { q, page = 1, results = 24, count = false } = ctx.body;
    const data = await vndb.post('producer', {
      filters: q && String(q).trim() ? ['search', '=', String(q).trim()] : [],
      fields: FIELDS.producerList,
      sort: 'id',
      results: boundedInteger(results, 24),
      page: boundedInteger(page, 1, 100000),
      ...(count ? { count: true } : {}),
    }, { ttl: 6 * 3600 * 1000 });
    return { items: await loc.producerList(data.results || []), more: !!data.more, page: boundedInteger(page, 1, 100000), results: boundedInteger(results, 24), count: data.count ?? null };
  },

  /** 制作方详情 + 作品列表。 */
  'GET /api/producer/:id': async (ctx) => {
    const id = ctx.params.id;
    if (!/^p\d+$/.test(id)) throw httpError(400, '制作方 id 形如 p8');
    const data = await vndb.post('producer', { filters: ['id', '=', id], fields: FIELDS.producerDetail, results: 1 });
    if (!data.results || !data.results.length) throw httpError(404, '没有这个制作方：' + id);
    const [producer] = await loc.producerList(data.results, { translateDescription: true });
    const vns = await vndb.post('vn', {
      filters: ['developer', '=', ['id', '=', id]],
      fields: FIELDS.vnList,
      sort: 'rating',
      reverse: true,
      results: 48,
    });
    producer.vns = await loc.vnList(vns.results || []);
    return producer;
  },

  /** 角色列表 / 搜索。 */
  'POST /api/characters': async (ctx) => {
    const { q, page = 1, results = 24, count = false } = ctx.body;
    const data = await vndb.post('character', {
      filters: q && String(q).trim() ? ['search', '=', String(q).trim()] : [],
      fields: FIELDS.characterList,
      results: boundedInteger(results, 24),
      page: boundedInteger(page, 1, 100000),
      ...(count ? { count: true } : {}),
    }, { ttl: 6 * 3600 * 1000 });
    return { items: await loc.characterList(data.results || []), more: !!data.more, page: boundedInteger(page, 1, 100000), results: boundedInteger(results, 24), count: data.count ?? null };
  },

  /** 角色详情。 */
  'GET /api/character/:id': async (ctx) => {
    const id = ctx.params.id;
    if (!/^c\d+$/.test(id)) throw httpError(400, '角色 id 形如 c1');
    const data = await vndb.post('character', { filters: ['id', '=', id], fields: FIELDS.characterList, results: 1 });
    if (!data.results || !data.results.length) throw httpError(404, '没有这个角色：' + id);
    const [character] = await loc.characterList(data.results, { translateDescription: true });
    return character;
  },

  /** 发售版本列表。 */
  'POST /api/releases': async (ctx) => {
    const { q, page = 1, results = 24, vn, count = false } = ctx.body;
    const filters = [];
    if (q && String(q).trim()) filters.push(['search', '=', String(q).trim()]);
    if (vn) filters.push(['vn', '=', ['id', '=', vn]]);
    const data = await vndb.post('release', {
      filters: filters.length ? (filters.length === 1 ? filters[0] : ['and', ...filters]) : [],
      fields: FIELDS.releaseList,
      sort: 'released',
      reverse: true,
      results: boundedInteger(results, 24),
      page: boundedInteger(page, 1, 100000),
      ...(count ? { count: true } : {}),
    }, { ttl: 6 * 3600 * 1000 });
    return { items: await loc.releaseList(data.results || []), more: !!data.more, page: boundedInteger(page, 1, 100000), results: boundedInteger(results, 24), count: data.count ?? null };
  },

  /** 统一搜索：作品 / 制作方 / 角色 / 标签 各取几条。 */
  'GET /api/search': async (ctx) => {
    const q = String(ctx.query.q || '').trim();
    if (!q) return { q, vn: [], producers: [], characters: [], tags: [] };
    const [vn, producers, characters, tags] = await Promise.all([
      vndb.post('vn', { filters: ['search', '=', q], fields: FIELDS.vnList, sort: 'searchrank', results: 12 }, { ttl: 10 * 60 * 1000 }),
      vndb.post('producer', { filters: ['search', '=', q], fields: FIELDS.producerList, results: 6 }, { ttl: 10 * 60 * 1000 }),
      vndb.post('character', { filters: ['search', '=', q], fields: FIELDS.characterList, results: 6 }, { ttl: 10 * 60 * 1000 }),
      Promise.resolve(loc.tags.lookup(q, { sort: 'vn_count', reverse: true, page: 1, results: 12 }))
        .then(local => local ? { results: local.rows } : vndb.post('tag', { filters: tagNameFilter(q), fields: FIELDS.tagList, results: 12 }, { ttl: 10 * 60 * 1000 })),
    ]);
    return {
      q,
      vn: await loc.vnList(vn.results || []),
      producers: await loc.producerList(producers.results || []),
      characters: await loc.characterList(characters.results || []),
      tags: await loc.tagList(tags.results || []),
    };
  },

  /** 按需翻译（前端临时文本，比如标签简介）。 */
  'POST /api/translate': async (ctx) => {
    const { texts = [], from = 'auto' } = ctx.body;
    if (!Array.isArray(texts)) throw httpError(400, 'texts 必须是数组');
    if (texts.length > 200) throw httpError(400, '一次最多 200 条');
    return { results: await legacy().translateMany(texts.map(String), from) };
  },

  /** 热门标签（离线快照，首页用）。 */
  'GET /api/top-tags': async () => {
    const file = path.join(ROOT, 'tools', 'top-tags.json');
    if (!fs.existsSync(file)) return { items: [] };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = (Array.isArray(raw) ? raw : raw.tags || []).slice(0, 120);
    return { items: await loc.tagList(list) };
  },

  // ------------------------------------------------------------------ 个性化推荐

  /** 我玩过什么（前端「我的记录」页用它）。 */
  'GET /api/played': async (ctx) => {
    const file = playedFile();
    if (!fs.existsSync(file)) return { records: [], stats: null };
    const data = loadPlayed(file);
    const records = data.records.slice().sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    return {
      stats: playedStats(data),
      updatedAt: data.updatedAt || null,
      updatedBy: data.updatedBy || null,
      unresolved: data.unresolved || [],
      records,
    };
  },

  /**
   * 根据已玩作品推荐。全部参数可选。
   *   n          返回多少部（默认 24）
   *   diversity  MMR 的 λ，1 = 只看相似度，越小越多样（默认 0.75）
   *   minVotes   最低票数门槛（默认 30，防冷门）
   *   yearFrom / yearTo / minRating / lengthMax
   *   ero        any | no | only
   *   neutral    评分中立线，默认用你自己的均分
   *   popularity 人气先验强度（默认 0.06）
   *   maxPerDev  同一厂商最多几部（0 = 不限）
   *   reload=1   改完 data/played.json 后强制重载
   */
  'GET /api/recommend': async (ctx) => {
    const q = ctx.query || {};
    const R = await getRecommender(q.reload === '1');
    if (!R.stats.catalog) throw httpError(503, 'data/catalog.jsonl 还不存在，先跑 `node tools/build-index.mjs` 建索引');

    const opts = {
      minVotes: qnum(q.minVotes, 30),
      yearFrom: qnum(q.yearFrom, null),
      yearTo: qnum(q.yearTo, null),
      minRating: qnum(q.minRating, null),
      lengthMax: qnum(q.lengthMax, null),
      eroMode: ['any', 'no', 'only'].includes(q.ero) ? q.ero : 'any',
      popularity: qnum(q.popularity, 0.06),
      maxPerDeveloper: qnum(q.maxPerDev, 0),
    };
    const n = Math.min(200, Math.max(1, qnum(q.n, 24)));
    const lambda = Math.min(1, Math.max(0, qnum(q.diversity, 0.75)));
    const batch = Math.min(100, Math.max(0, qnum(q.batch, 0)));
    const neutral = qnum(q.neutral, null);

    const profile = neutral == null ? R.profile : buildProfile(R.played.records, R.byId, { neutral, idfVectors: R.vectors });
    const exclude = new Set(R.played.records.map((r) => r.vn));

    const t0 = Date.now();
    const ranked = rankCandidates({ profile, vectors: R.vectors.vectors, exclude, opts });
    const { items: picked, batch: currentBatch, hasMore } = recommendationBatch(ranked, R.vectorsById, { lambda, limit: n, batch });
    const elapsed = Date.now() - t0;

    const cards = picked.map((p) => recoCard(p, explain(profile, p, R.vectorsById, R.playedVectors, R.tagDict)));
    const topPos = topDims(profile, R.tagDict, 1, 18);
    const topNeg = topDims(profile, R.tagDict, -1, 18);

    if (aiTranslator.isFullTranslateEnabled()) {
      const tagTexts = [];
      const titleTexts = [];
      for (const d of [...topPos, ...topNeg]) if (d.label) tagTexts.push(d.label);
      for (const c of cards) {
        if (!c.zhTitle && c.title) titleTexts.push(c.title);
        for (const r of c.reasons?.positive || []) if (r.label) tagTexts.push(r.label);
        for (const r of c.reasons?.negative || []) if (r.label) tagTexts.push(r.label);
      }
      const tMap = aiTranslator.lookupAndEnqueueTerms(tagTexts, { domain: 'tag', priority: false }).map;
      const titleMap = aiTranslator.lookupAndEnqueueTerms(titleTexts, { domain: 'title', priority: false }).map;
      for (const d of [...topPos, ...topNeg]) if (tMap.has(d.label)) d.label = tMap.get(d.label);
      for (const c of cards) {
        if (!c.zhTitle && titleMap.has(c.title)) c.zhTitle = titleMap.get(c.title);
        for (const r of c.reasons?.positive || []) if (tMap.has(r.label)) r.label = tMap.get(r.label);
        for (const r of c.reasons?.negative || []) if (tMap.has(r.label)) r.label = tMap.get(r.label);
      }
    }

    return {
      items: cards,
      profile: {
        ...profile.stats,
        topPositive: topPos,
        topNegative: topNeg,
      },
      meta: {
        catalogSize: R.stats.catalog,
        playedCount: R.stats.played,
        missingFromCatalog: R.stats.missingFromCatalog,
        candidates: ranked.length,
        hasMore,
        batch: currentBatch,
        elapsedMs: elapsed,
        loadMs: recoLoadedMs,
        opts: { ...opts, n, diversity: lambda, neutral: profile.stats.neutral },
      },
    };
  },

  /** 只看画像：模型到底学到了什么偏好。 */
  'GET /api/profile': async (ctx) => {
    const R = await getRecommender(ctx.query?.reload === '1');
    // 形状和 /api/recommend 里的 profile 保持一致（stats 摊平），前端 profilePanel 两种都能渲染
    const topPos = topDims(R.profile, R.tagDict, 1, 40);
    const topNeg = topDims(R.profile, R.tagDict, -1, 40);
    if (aiTranslator.isFullTranslateEnabled()) {
      const tMap = aiTranslator.lookupAndEnqueueTerms([...topPos, ...topNeg].map((d) => d.label), { domain: 'tag', priority: false }).map;
      for (const d of [...topPos, ...topNeg]) if (tMap.has(d.label)) d.label = tMap.get(d.label);
    }
    return {
      ...R.profile.stats,
      topPositive: topPos,
      topNegative: topNeg,
      catalogSize: R.stats.catalog,
      playedCount: R.stats.played,
      missingFromCatalog: R.stats.missingFromCatalog,
    };
  },

  /**
   * 查找候选：给我一个自由文本标题，返回按可信度排序的 VNDB 候选。
   * **不写盘** —— 让用户先在候选里点一个，避免静默采错条目。
   */
  'POST /api/played/resolve': async (ctx) => {
    const q = (ctx.body?.q || '').toString().trim();
    if (!q) throw httpError(400, '缺少 q');
    const aliasMap = loadAliasMap();
    const cands = await searchCandidates(vndb, q, { aliasMap, limit: qnum(ctx.body?.limit, 8) });
    return {
      q,
      candidates: cands.map((c) => ({
        vn: c.vn.id,
        title: c.vn.title,
        alttitle: c.vn.alttitle || null,
        zhTitles: c.zhTitles,
        released: c.vn.released || null,
        rating: c.vn.rating ?? null,
        votecount: c.vn.votecount ?? null,
        image: c.vn.image?.url || null,
        thumbnail: c.vn.image?.thumbnail || null,
        confidence: c.confidence,
        similarity: +c.sim.toFixed(3),
        how: c.how,
        query: c.query,
      })),
      aliasCount: Object.keys(aliasMap).length,
    };
  },

  /** 写入一条已玩记录（新增或更新），然后让推荐器下次请求时重新装配。 */
  'POST /api/played': async (ctx) => {
    const b = ctx.body || {};
    const vn = (b.vn || '').toString().trim();
    if (!/^v\d+$/.test(vn)) throw httpError(400, 'vn 必须是 v123 这种形式');
    const patch = {};
    for (const key of ['score','date','comments','routes']) if (Object.hasOwn(b,key)) patch[key] = b[key];
    if (Object.hasOwn(b,'comment') && !Object.hasOwn(b,'comments')) {
      if (typeof b.comment !== 'string') throw httpError(400,'comment必须是字符串');
      patch.comments = b.comment.trim() ? [b.comment.trim()] : [];
    }
    const clean = validatePlayedPatch(patch);
    const file = playedFile();

    const maybeSyncVndb = async (savedRec) => {
      if (b.syncVndb !== true) return null;
      try {
        return await vndbSync.syncScoreToVndb({
          vn,
          score: savedRec.score ?? null,
          date: savedRec.date ?? null,
          comments: savedRec.comments,
        });
      } catch (err) {
        return { ok: false, error: err.message || '同步到 VNDB 失败' };
      }
    };

    if (loadPlayed(file).records.some(r => r.vn === vn)) {
      const result = updatePlayed(file,vn,clean);
      if (result.updated) reco = null;
      const syncRes = await maybeSyncVndb(result.record);
      return {ok:true,created:false,updated:result.updated,record:result.record,stats:result.doc.stats,count:result.doc.records.length, ...(syncRes ? { vndbSync: syncRes } : {})};
    }

    // 记录里的展示字段从 VNDB 重新取一次，别信前端传来的（可能过时/被改）
    const data = await vndb.post('vn', { filters: ['id', '=', vn], fields: FIELDS.vnDetail, results: 1 });
    const raw = data?.results?.[0];
    if (!raw) throw httpError(404, 'VNDB 上没有 ' + vn);

    const zh = (raw.titles || []).filter((t) => /^zh/.test(t.lang))
      .map((t) => ({ lang: t.lang, title: t.title, official: !!t.official }));
    const score = clean.score ?? null;

    catalogIndex ||= new Map(catalog().map((r) => [r.id, r]));
    const catRow = catalogIndex.get(vn);
    const inCatalog = !!catRow;

    const rec = {
      vn,
      title: raw.title,
      zhTitle: zh[0]?.title || catRow?.zh?.[0] || null,
      zhTitles: zh,
      inputs: [(b.input || b.title || raw.title).toString().trim()],
      routes: clean.routes || [],
      comments: clean.comments || [],
      rank: null,
      released: raw.released || catRow?.rel || null,
      rating: raw.rating ?? null,
      votecount: raw.votecount ?? null,
      image: raw.image?.url || catRow?.img || null,
      align: { confidence: b.confidence || 'manual', sim: b.similarity ?? 1, how: 'web', query: '(网页录入)', rank: 0 },
      score,
      scoreAll: score == null ? [] : [score],
      date: clean.date ?? null,
      source: 'manual',
    };

    const { doc, record, created } = upsertPlayed(playedFile(), rec);
    reco = null; // 下次 /api/recommend 重新装配画像
    const syncRes = await maybeSyncVndb(record);
    return { ok: true, created, inCatalog, record, stats: doc.stats, count: doc.records.length, ...(syncRes ? { vndbSync: syncRes } : {}) };
  },

  /** 显式局部编辑：缺省保留，null/[]才清空；不访问VNDB、不创建记录。 */
  'POST /api/played/update': async (ctx) => {
    const { vn, syncVndb, ...patch } = ctx.body || {};
    const result = updatePlayed(playedFile(), vn, patch);
    if (result.updated) reco = null;
    let vndbSyncRes = null;
    if (syncVndb === true) {
      try {
        vndbSyncRes = await vndbSync.syncScoreToVndb({
          vn,
          score: result.record.score ?? null,
          date: result.record.date ?? null,
          comments: result.record.comments,
        });
      } catch (err) {
        vndbSyncRes = { ok: false, error: err.message || '同步到 VNDB 失败' };
      }
    }
    return {ok:true,created:false,updated:result.updated,record:result.record,stats:result.doc.stats,count:result.doc.records.length, ...(vndbSyncRes ? { vndbSync: vndbSyncRes } : {})};
  },

  /* ---------------------------------------------------------- Galgame B50 成绩图数据 */
  'GET /api/b50': async (ctx) => {
    catalogIndex ||= new Map(catalog().map((r) => [r.id, r]));
    const played = loadPlayed(playedFile()).records || [];
    const favSet = new Set((loadFavorites(favoritesFile()).records || []).map((r) => r.vn));
    const acc = vndbSync.getAccountStatus();
    return buildB50({
      records: played,
      catalogIndex,
      favSet,
      splitMode: ctx.query?.splitMode === 'all' ? 'all' : 'year',
      source: 'local',
      playerName: acc?.username || '',
    });
  },
  'POST /api/b50': async (ctx) => {
    const b = ctx.body || {};
    const source = b.source === 'vndb' ? 'vndb' : 'local';
    const splitMode = b.splitMode === 'all' ? 'all' : 'year';
    const refreshLive = b.refreshLive === true;
    catalogIndex ||= new Map(catalog().map((r) => [r.id, r]));
    const favSet = new Set((loadFavorites(favoritesFile()).records || []).map((r) => r.vn));

    let records = [];
    let playerName = '';
    if (source === 'vndb') {
      const fetched = await vndbSync.fetchUlist(b.user, { catalogIndex });
      const cached = vndbSync.getCachedFetch(fetched.syncId);
      const items = (cached?.items || []).filter((it) => it.isFinished || it.hasVote || it.isPlaying);
      records = items.map((it) => ({
        vn: it.vn,
        title: it.title,
        zhTitle: it.zhTitle,
        released: it.released,
        rating: it.rating,
        votecount: it.votecount,
        image: it.image,
        score: it.score,
        date: it.date,
        notes: it.notes,
        source: 'vndb-ulist',
      }));
      playerName = fetched.user?.username || String(b.user || '').trim();
    } else {
      records = loadPlayed(playedFile()).records || [];
      playerName = vndbSync.getAccountStatus()?.username || '';
    }

    let liveMap = null;
    if (refreshLive && records.length) {
      // 先算出候选池，最多取前 60 部一次批量向 VNDB 官方 Kana API 刷新今日实时评分/票数/时长
      const preliminary = buildB50({ records, catalogIndex, favSet, splitMode, source, playerName });
      const ids = [...new Set([...preliminary.b35, ...preliminary.b15].map((x) => x.vn))].slice(0, 60);
      if (ids.length) {
        try {
          const data = await vndb.post('vn', {
            filters: ids.length === 1 ? ['id', '=', ids[0]] : ['or', ...ids.map((id) => ['id', '=', id])],
            fields: 'id, rating, votecount, length_minutes, image.url, image.sexual, image.violence',
            results: ids.length,
          }, { ttl: 5 * 60 * 1000 });
          if (Array.isArray(data?.results)) {
            liveMap = new Map(data.results.map((r) => [r.id, r]));
          }
        } catch { /* 联网刷新失败时静默回退本地目录分 */ }
      }
    }

    const result = buildB50({ records, catalogIndex, favSet, liveMap, splitMode, source, playerName });
    result.summary.refreshedLive = Boolean(liveMap && liveMap.size);
    return result;
  },

  /* ---------------------------------------------------------- QQ 机器人（OneBot v11） */
  'GET /api/qq-bot/status': async () => qqBot.getStatus(),
  'POST /api/qq-bot/config': async (ctx) => qqBot.configure(ctx.body || {}),
  'POST /api/qq-bot/reconnect': async () => {
    qqBot.disconnect();
    qqBot.connect();
    return qqBot.getStatus();
  },
  'POST /api/qq-bot/unbind': async (ctx) => qqBot.unbindQQ(ctx.body?.qq),
  'POST /api/qq-bot/simulate': async (ctx) => qqBot.simulate(ctx.body || {}),
  'GET /api/qq-bot/pending-render': async () => ({ job: qqBot.takePendingRenderJob() }),
  'POST /api/qq-bot/render-result': async (ctx) => qqBot.completeRenderJob(ctx.body?.jobId, ctx.body || {}),

  /* ---------------------------------------------------------- 外部 AI 翻译接入 */
  'GET /api/ai-translate/config': async () => aiTranslator.getConfigStatus(),
  'POST /api/ai-translate/config': async (ctx) => {
    const status = aiTranslator.saveConfig(ctx.body || {});
    reading.clearProviderBlock('外部 AI');
    if (compatibilityTranslator) delete compatibilityTranslator.blockedUntil['外部 AI'];
    return status;
  },
  'POST /api/ai-translate/test': async (ctx) => aiTranslator.testConnection({
    sampleText: ctx.body?.sampleText,
    override: ctx.body?.config || null,
  }),
  'POST /api/ai-translate/models': async (ctx) => aiTranslator.listModels(ctx.body?.config || ctx.body || null),
  'POST /api/ai-translate/terms/poll': async (ctx) => aiTranslator.pollTerms(ctx.body?.items || []),
  'POST /api/ai-translate/clear-cache': async () => {
    const readingCleared = reading.clearCache();
    const termCleared = aiTranslator.clearCache();
    const legacyCleared = compatibilityTranslator ? compatibilityTranslator.clearCache() : 0;
    return { ok: true, cleared: readingCleared + termCleared + legacyCleared, readingCleared, termCleared, legacyCleared };
  },

  /* ---------------------------------------------------------- VNDB 官网账号与 Ulist 同步 */
  'GET /api/vndb/account': async () => vndbSync.getAccountStatus(),
  'POST /api/vndb/account': async (ctx) => vndbSync.configureAccount(ctx.body || {}),
  'POST /api/vndb/ulist/push-item': async (ctx) => {
    const b = ctx.body || {};
    const vn = String(b.vn || '').trim();
    if (!/^v\d+$/.test(vn)) throw httpError(400, '无效的作品编号');
    const rec = loadPlayed(playedFile()).records.find((r) => r.vn === vn);
    if (!rec) throw httpError(404, '本地游玩档案中未找到该作品');
    const includeNotes = b.includeNotes !== false;
    const includeDate = b.includeDate !== false;
    const setFinishedLabel = b.setFinishedLabel !== false;
    return vndbSync.syncScoreToVndb({
      vn,
      score: rec.score != null ? rec.score : undefined,
      date: includeDate ? (rec.date ?? null) : undefined,
      comments: includeNotes ? rec.comments : undefined,
      setFinishedLabel,
    });
  },
  'POST /api/vndb/ulist/preview': async (ctx) => {
    catalogIndex ||= new Map(catalog().map((r) => [r.id, r]));
    return vndbSync.fetchUlist(ctx.body?.user, { catalogIndex });
  },
  'POST /api/vndb/ulist/import': async (ctx) => {
    const b = ctx.body || {};
    catalogIndex ||= new Map(catalog().map((r) => [r.id, r]));
    let cached = b.syncId ? vndbSync.getCachedFetch(b.syncId) : null;
    if (!cached) {
      const fetched = await vndbSync.fetchUlist(b.user, { catalogIndex });
      cached = vndbSync.getCachedFetch(fetched.syncId);
    }
    const items = cached?.items || [];
    if (!items.length) throw httpError(400, '该 VNDB 账号下没有可导入的作品条目');

    const includeFinished = b.includeFinished !== false;
    const includeVoted = b.includeVoted !== false;
    const includePlaying = b.includePlaying === true;
    const includeStalledDropped = b.includeStalledDropped === true;
    const includeWishlist = b.includeWishlist !== false;
    const overwriteExistingScore = b.overwriteExistingScore === true;

    const pFile = playedFile();
    const fFile = favoritesFile();
    try { snapshot(pFile, { label: 'before-vndb-ulist-import' }); } catch { /* ignore */ }

    const existingPlayed = new Map(loadPlayed(pFile).records.map((r) => [r.vn, r]));
    const existingFav = new Set(loadFavorites(fFile).records.map((r) => r.vn));

    let playedAdded = 0;
    let playedUpdated = 0;
    let playedSkipped = 0;
    let favAdded = 0;
    let favSkipped = 0;

    for (const it of items) {
      const wantPlayed = (includeFinished && it.isFinished)
        || (includeVoted && it.hasVote)
        || (includePlaying && it.isPlaying)
        || (includeStalledDropped && it.isStalledOrDropped);

      if (wantPlayed) {
        const prev = existingPlayed.get(it.vn);
        if (!prev) {
          const rec = {
            vn: it.vn,
            title: it.title,
            zhTitle: it.zhTitle,
            zhTitles: it.zhTitle ? [{ lang: 'zh', title: it.zhTitle, official: false }] : [],
            inputs: [it.title],
            routes: [],
            comments: it.notes ? [it.notes] : [],
            rank: null,
            released: it.released,
            rating: it.rating,
            votecount: it.votecount,
            image: it.image,
            align: { confidence: 'high', sim: 1, how: 'vndb-ulist', query: cached.user.username, rank: 0 },
            score: it.score,
            scoreAll: it.score == null ? [] : [it.score],
            date: it.date,
            source: 'vndb-ulist',
          };
          upsertPlayed(pFile, rec);
          existingPlayed.set(it.vn, rec);
          playedAdded++;
        } else {
          const patch = {};
          if (it.score != null && (prev.score == null || overwriteExistingScore)) patch.score = it.score;
          if (it.date && !prev.date) patch.date = it.date;
          if (it.notes && (!prev.comments || !prev.comments.length)) patch.comments = [it.notes];
          if (Object.keys(patch).length) {
            updatePlayed(pFile, it.vn, patch);
            playedUpdated++;
          } else {
            playedSkipped++;
          }
        }
      }

      if (includeWishlist && it.isWishlist) {
        if (existingFav.has(it.vn)) {
          favSkipped++;
        } else {
          addFavorite(fFile, {
            vn: it.vn,
            title: it.title,
            zhTitle: it.zhTitle,
            original: it.original,
            image: it.image,
            released: it.released,
            rating: it.rating,
            votecount: it.votecount,
            developers: it.developers,
            inCatalog: catalogIndex.has(it.vn),
            note: it.notes ? it.notes.slice(0, 200) : '',
          });
          existingFav.add(it.vn);
          favAdded++;
        }
      }
    }

    if (playedAdded || playedUpdated) reco = null;
    logOperation(pFile, { op: 'vndb-ulist-import', user: cached.user.username, playedAdded, playedUpdated, favAdded });
    return {
      ok: true,
      user: cached.user,
      playedAdded,
      playedUpdated,
      playedSkipped,
      favAdded,
      favSkipped,
      totalPlayed: loadPlayed(pFile).records.length,
      totalFavorites: loadFavorites(fFile).records.length,
    };
  },

  /** 删掉一条已玩记录。 */
  'POST /api/played/remove': async (ctx) => {
    const vn = (ctx.body?.vn || '').toString().trim();
    if (!/^v\d+$/.test(vn)) throw httpError(400, 'vn 必须是 v123 这种形式');
    const { doc, removed } = removePlayed(playedFile(), vn);
    if (!removed) throw httpError(404, '记录里没有 ' + vn);
    reco = null;
    return { ok: true, vn, stats: doc.stats, count: doc.records.length };
  },
  /**
   * 一键导出：把当前**完整**记录下载成本地 JSON。
   * 导出走和读取同一条数据源，所以「在线模式（远端库）也能导出成同一种本地 JSON」，
   * 用户任何时候都能把数据拿走，不会被平台锁定。文件名带日期。
   */
  'GET /api/played/transfer/export': () => desktopArchiveTransfer().export(),
  'GET /api/played/transfer/latest': () => desktopArchiveTransfer().latest(),
  'POST /api/played/transfer/preview': ({ body }) => desktopArchiveTransfer().preview(body?.archive),
  'POST /api/played/transfer/restore': ({ body }) => {
    const result = desktopArchiveTransfer().restore(body?.archive, body?.token);
    if (!result.unchanged) { archiveGeneration++; reco = null; }
    return result;
  },
  'GET /api/played/export': async () => {
    // 导出前先留一份时间戳快照：导出的那一刻，磁盘上是什么样有据可查。
    let snap = null;
    try { snap = snapshot(playedFile(), { label: 'before-export' }); } catch { /* 快照失败不该拦着用户导出 */ }
    const { doc, json, fileName } = exportPlayed(playedFile());
    logOperation(playedFile(), { op: 'export', mode: 'file', count: doc.count, file: fileName, snapshot: snap ? path.basename(snap) : null });
    return {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + fileName + '"',
        'X-Export-Count': String(doc.count),
      },
      body: doc,
    };
  },

  /**
   * 导入 / 恢复。接受三种输入：JSON 对象（含网页粘贴的纯文本）、导出文件上传、或裸记录数组。
   * 先全量校验，任何一条不合格都会在写盘之前抛错 —— 现有数据一个字节都不会动。
   */
  'POST /api/played/import': async (ctx) => {
    const b = ctx.body || {};
    let raw = b;
    if (typeof b.__raw === 'string') {
      try { raw = JSON.parse(b.__raw); } catch (e) { throw httpError(400, '导入内容不是合法 JSON：' + e.message); }
    } else if (b.file && typeof b.file.text === 'string') {
      try { raw = JSON.parse(b.file.text); } catch (e) { throw httpError(400, '导入文件不是合法 JSON：' + e.message); }
    }
    const mode = (b.mode || b.__fields?.mode || 'merge') === 'replace' ? 'replace' : 'merge';
    const dryRun = b.dryRun === true || b.dryRun === '1' || b.__fields?.dryRun === '1';
    const { summary } = importPlayed(playedFile(), raw, { mode, dryRun });
    if (!dryRun) reco = null;   // 记录变了，推荐画像要重算
    logOperation(playedFile(), { op: dryRun ? 'import-dry-run' : 'import', mode, imported: summary.imported, before: summary.beforeCount, after: summary.afterCount, added: summary.added, changed: summary.changed });
    return { ok: true, ...summary };
  },

  /** 备份清单 + 最近的操作留痕，用户能自己核对数据在哪儿、什么时候动过。 */
  'GET /api/played/backups': async () => ({
    ok: true,
    file: path.relative(DATA, playedFile()) || 'played.json',
    dataDir: path.relative(ROOT, DATA) || '.',
    backups: listBackups(playedFile(), { limit: 50 }),
    recent: readLog(playedFile(), { limit: 30 }),
  }),

  /* ---------------------------------------------------------- 我的收藏夹 */
  /**
   * 收藏 = 「翻到不错但还没玩，先记下来」。
   * 和「我的记录」分开存（<数据目录>/favorites.json），两边互不影响；
   * 这个模块**绝不读写 played.json**，也不参与推荐画像（推荐只认你打过分的东西）。
   * 展示信息（标题 / 封面 / 评分）由服务端从本地目录快照，客户端送什么都不算数。
   */
  'GET /api/favorites': async () => {
    const doc = loadFavorites(favoritesFile());
    return {
      ok: true,
      file: path.relative(DATA, favoritesFile()) || 'favorites.json',
      records: doc.records,
      count: doc.records.length,
      stats: favoritesStats(doc),
      updatedAt: doc.updatedAt || null,
    };
  },

  'POST /api/favorites': async (ctx) => {
    const vn = String((ctx.body || {}).vn || '').trim();
    if (!/^v\d+$/.test(vn)) throw httpError(400, '作品 id 形如 v17');
    const snap = await favoritesSnapshot(vn);
    const out = addFavorite(favoritesFile(), { ...snap, note: (ctx.body || {}).note });
    return { ok: true, created: out.created, count: out.count, record: out.record };
  },

  'POST /api/favorites/remove': async (ctx) => {
    const vn = String((ctx.body || {}).vn || '').trim();
    if (!/^v\d+$/.test(vn)) throw httpError(400, '作品 id 形如 v17');
    const out = removeFavorite(favoritesFile(), vn);
    return { ok: true, removed: out.removed, count: out.count };
  },

  'POST /api/favorites/update': async (ctx) => {
    const vn = String((ctx.body || {}).vn || '').trim();
    if (!/^v\d+$/.test(vn)) throw httpError(400, '作品 id 形如 v17');
    const out = updateFavoriteNote(favoritesFile(), vn, (ctx.body || {}).note);
    return { ok: true, count: out.count, record: out.record };
  },

  /** 导入收藏夹：接受 { records: [...] } / { items: [...] } / 裸数组，默认跳过已有收藏。 */
  'POST /api/favorites/import': async (ctx) => {
    let raw = ctx.body || {};
    if (typeof raw.__raw === 'string') {
      try { raw = JSON.parse(raw.__raw); } catch (e) { throw httpError(400, '导入内容不是合法 JSON：' + e.message); }
    } else if (raw.file && typeof raw.file.text === 'string') {
      try { raw = JSON.parse(raw.file.text); } catch (e) { throw httpError(400, '导入文件不是合法 JSON：' + e.message); }
    }
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.records) ? raw.records : (Array.isArray(raw.items) ? raw.items : null));
    if (!list) throw httpError(400, '导入内容缺少有效的收藏列表（records 或数组）');
    if (!list.length) throw httpError(400, '导入列表为空，未做任何修改');

    const file = favoritesFile();
    const existing = new Set(loadFavorites(file).records.map((r) => r.vn));
    catalogIndex ||= new Map(catalog().map((r) => [r.id, r]));

    let added = 0;
    let skipped = 0;
    let invalid = 0;
    const seen = new Set();
    for (const item of list) {
      const vn = typeof item === 'string' ? item.trim() : String(item?.vn || item?.id || '').trim();
      if (!/^v\d+$/.test(vn)) { invalid++; continue; }
      if (seen.has(vn) || existing.has(vn)) { skipped++; continue; }
      seen.add(vn);
      const note = typeof item === 'object' && item?.note != null ? String(item.note).slice(0, 200) : '';
      const row = catalogIndex.get(vn);
      const snap = row ? {
        vn,
        title: row.t || null,
        zhTitle: row.zh || null,
        original: row.alt || null,
        image: row.img || null,
        released: row.rel || null,
        rating: typeof row.r === 'number' ? row.r : null,
        votecount: typeof row.vc === 'number' ? row.vc : null,
        developers: Array.isArray(row.dev) ? row.dev.slice(0, 8) : [],
        inCatalog: true,
      } : {
        vn,
        title: (typeof item === 'object' && item?.title) ? String(item.title) : vn,
        zhTitle: (typeof item === 'object' && item?.zhTitle) ? String(item.zhTitle) : null,
        original: (typeof item === 'object' && item?.original) ? String(item.original) : null,
        image: (typeof item === 'object' && item?.image) ? String(item.image) : null,
        inCatalog: false,
      };
      addFavorite(file, { ...snap, note });
      existing.add(vn);
      added++;
    }
    const finalDoc = loadFavorites(file);
    return { ok: true, added, skipped, invalid, count: finalDoc.records.length };
  },
};

// 登录 / 退出 / 会话查询：同样走统一路由，但不进门禁（否则没法登录）。
Object.assign(routes, authRoutes);

/** 这个路由要不要登录？只有明确列在 PUBLIC_API 里的才放开。 */
function authRequired(method, pathname) {
  const key = method + ' ' + pathname;
  if (PUBLIC_API.has(key)) return false;
  return !(key in authRoutes);
}

/** 出口包一层：处理器可以只返回 {status, headers, body, cookies} 来控制状态与响应头。 */
function envelope(data) {
  if (data && typeof data === 'object' && !Array.isArray(data) && ('body' in data || 'headers' in data || 'cookies' in data)) {
    return {
      status: data.status || 200,
      headers: data.headers || {},
      cookies: data.cookies || [],
      body: 'body' in data ? data.body : undefined,
    };
  }
  return { status: 200, headers: {}, cookies: [], body: data };
}

// ------------------------------------------------- 推荐器（本地数学，不调模型 API）

let reco = null;
let archiveGeneration = 0;
let recoLoadedMs = 0;

/** 人工别名表：中文俗称/错字 → vn id。录入时优先走它。 */
function loadAliasMap() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS, 'aliases.json'), 'utf8'));
    return j?.map || {};
  } catch { return {}; }
}

/** 惰性判断某个 vn 在不在已装好的目录里（不主动触发全量载入）。 */
function recoHasId(id) {
  if (!reco) return true; // 还没装过，别谎报缺失
  return reco.byId.has(id);
}

/** 惰性装配：第一次访问 /api/recommend 才把目录读进内存（JSONL 几万行，别拖慢启动）。 */
async function getRecommender(force = false) {
  archiveTransfer?.assertReady();
  if (reco && !force) return reco;
  const t = Date.now();
  const generation = archiveGeneration;
  const loaded = await loadRecommender({
    playedFile: playedFile(),
    catalogFile: catalogUpdater.resolveFile('catalog.jsonl'),
    tagsFile: catalogUpdater.resolveFile('tags.json'),
  });
  archiveTransfer?.assertReady();
  if (generation !== archiveGeneration) return getRecommender(force);
  reco = loaded;
  recoLoadedMs = Date.now() - t;
  console.log(`  [推荐] 载入目录 ${reco.stats.catalog} 部 / 已玩 ${reco.stats.played} 部，用时 ${recoLoadedMs}ms`);
  return reco;
}

/** 画像里权重绝对值最大的一批特征（dir=1 正偏好，dir=-1 负偏好）。 */
function topDims(profile, tagDict, dir = 1, limit = 20) {
  const rows = [];
  for (const [dim, w] of profile.dims) {
    if (dim === 'x:ero') { rows.push({ dim, label: '18 禁内容浓度', weight: +w.toFixed(3) }); continue; }
    if (!dim.startsWith('t:')) continue;
    rows.push({ dim, label: loc.tags.dimension(dim, dimLabel(dim, tagDict)), weight: +w.toFixed(3) });
  }
  rows.sort((a, b) => (dir > 0 ? b.weight - a.weight : a.weight - b.weight));
  const out = rows.slice(0, limit);
  return out.map((r) => ({
    ...r,
    // 归一化到 0~1，前端画条形图直接可用
    strength: +Math.min(1, Math.abs(r.weight) / Math.max(1e-6, Math.abs(rows[0]?.weight || 1))).toFixed(3),
  }));
}

/** query string 里的数字参数，缺省返回 fallback。 */
const qnum = (v, fallback = null) => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** 把内部结构转成前端能直接渲染的形状。 */
function recoCard(p, ex) {
  return {
    id: p.id,
    title: p.t,
    alttitle: p.alt || null,
    zhTitles: p.zh || [],
    released: p.rel || null,
    lengthMinutes: p.len ?? null,
    rating: p.r ?? null,
    votecount: p.vc ?? null,
    image: p.img || null,
    developers: p.dev || [],
    score: +p.score.toFixed(4),
    similarity: +p.sim.toFixed(4),
    because: ex?.because ? {
      vn: ex.because.vn,
      title: ex.because.t,
      zhTitles: ex.because.zh || [],
      // explain() 把已玩向量里的字段直接摊平进 because，所以 score 在顶层
      score: ex.because.score ?? null,
      similarity: +ex.because.sim.toFixed(3),
    } : null,
    matchedTags: (ex?.tags || []).map((t) => ({ id: t.dim, label: loc.tags.dimension(t.dim, t.label), weight: +t.c.toFixed(3) })),
  };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** 把 '/api/vn/:id' 这类模板和实际路径匹配。 */
function matchRoute(method, pathname) {
  const key = method + ' ' + pathname;
  if (routes[key]) return { handler: routes[key], params: {} };
  for (const route of Object.keys(routes)) {
    const [m, pattern] = route.split(' ');
    if (m !== method) continue;
    const segs = pattern.split('/');
    const actual = pathname.split('/');
    if (segs.length !== actual.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      if (segs[i].startsWith(':')) {
        try { params[segs[i].slice(1)] = decodeURIComponent(actual[i]); }
        catch { throw httpError(400, 'URL 路径编码无效'); }
      }
      else if (segs[i] !== actual[i]) { ok = false; break; }
    }
    if (ok) return { handler: routes[route], params };
  }
  return null;
}

/** 请求体：登录表单是 urlencoded，导入接口可能收文件或纯文本，其余接口都是 JSON。 */
const MAX_IMPORT_REQUEST_BYTES = MAX_IMPORT_BYTES + 1024 * 1024;

function bodyFor(req, pathname) {
  if (DESKTOP_MODE && req.method === 'POST' &&
      (pathname === '/api/played/transfer/preview' || pathname === '/api/played/transfer/restore')) return readTransferBody(req);
  if (req.method !== 'POST') return Promise.resolve({});
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded')) return readUrlEncodedBody(req);
  // 导入：文件上传（multipart）或直接粘贴的纯文本，都原样交给导入处理器。
  if (ct.includes('multipart/form-data')) return readMultipartFile(req, ct, MAX_IMPORT_REQUEST_BYTES);
  if (ct.includes('text/plain')) return readRawBody(req, MAX_IMPORT_REQUEST_BYTES)
    .then((text) => ({ __raw: text }));
  if (pathname === '/api/qq-bot/render-result') return readBody(req, 12 * 1024 * 1024);
  return readBody(req);
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch {
    sendJson(res, { error: '无效的请求地址' }, 400);
    return;
  }
  const pathname = url.pathname;

  // 高可靠图片代理：直接返回二进制图片流，避免 JSON 封装开销
  if (pathname === '/api/media' && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const mediaUrl = url.searchParams.get('url') || '';
      const fallbackUrl = url.searchParams.get('fallback') || '';
      const result = await mediaProxy.get(mediaUrl, fallbackUrl || null);
      res.writeHead(200, {
        'Content-Type': result.contentType,
        'Content-Length': result.buffer.length,
        'Cache-Control': 'public, max-age=604800, immutable',
        'X-Content-Type-Options': 'nosniff',
        'X-Media-Cache': result.cached ? 'hit' : 'miss',
      });
      res.end(req.method === 'HEAD' ? undefined : result.buffer);
    } catch (e) {
      const status = e.status || 502;
      sendJson(res, { error: e.message || '图片加载失败' }, status);
    }
    return;
  }

  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end('405'); return; }
    const isPage = pathname === '/' || pathname === '/index.html' || pathname === '';
    // 配了口令但浏览器没有有效会话：给登录页，而不是站点内容。
    if (auth.enabled && isPage && !auth.isAuthenticated(req.headers.cookie)) {
      sendLoginPage(res, { next: safeNext(pathname) });
      return;
    }
    // 白名单之外的静态路径（尤其 data/、played.json）一律不给文件。
    if (!staticAllowed(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('404 未找到');
      return;
    }
    serveStatic(req, res, pathname);
    return;
  }

  let match;
  try {
    match = matchRoute(req.method, pathname);
  } catch (e) {
    sendJson(res, { error: e.message || '请求路径无效' }, e.status || 400);
    return;
  }
  if (!match) { sendJson(res, { error: '没有这个接口：' + req.method + ' ' + pathname }, 404); return; }

  // ---- 服务端强制门禁：私人接口未登录一律 401，不靠前端隐藏。
  if (authRequired(req.method, pathname) && !auth.isAuthenticated(req.headers.cookie)) {
    sendAuthJson(res, 401, {
      error: '未登录：请先在登录页输入口令（仅本人可用）',
      code: 'unauthorized',
      loginUrl: '/',
    }, { 'WWW-Authenticate': 'Cookie realm="vndb-cn"' });
    return;
  }

  const started = Date.now();
  try {
    const isForm = String(req.headers['content-type'] || '').toLowerCase().includes('application/x-www-form-urlencoded');
    const body = await bodyFor(req, pathname);
    const raw = await match.handler({
      body,
      params: match.params,
      query: Object.fromEntries(url.searchParams),
      authed: auth.isAuthenticated(req.headers.cookie),
      clientKey: clientKey(req),
      cookieHeader: req.headers.cookie,
      formPost: isForm,
    });
    const out = envelope(raw);
    const data = out.body;
    // 日志里只记方法+路径，登录相关路径不打印任何参数（口令不能进日志）。
    console.log(
      '  ' + req.method + ' ' + pathname +
      (pathname === '/api/session/login' ? '' : (url.search ? '?' + url.searchParams : '')) +
      '  ' + (Date.now() - started) + 'ms',
    );
    sendJson(res, data, out.status, out.headers, out.cookies);
  } catch (e) {
    const status = e.status || 500;
    console.error('  ✗ ' + req.method + ' ' + pathname + ' → ' + status + ' ' + e.message);
    sendJson(res, { error: e.message || '服务器内部错误' }, status);
  }
});

server.on('error', e => { console.error('[启动失败] ' + (e.code === 'EADDRINUSE' ? '端口 '+PORT+'已被占用；请运行启动服务.cmd检测已有实例' : e.message)); process.exitCode = 1; });
server.listen(PORT, DESKTOP_MODE ? '127.0.0.1' : SITE_HOST, () => {
  const actualPort = server.address().port;
  if (DESKTOP_MODE) {
    // 桌面模式必须由带 IPC 通道的父进程启动；握手凭据不进入 URL、stdout 或日志。
    if (typeof process.send !== 'function') {
      console.error('[启动失败] 桌面模式需要私有父子 IPC 通道');
      server.close(() => process.exit(1));
      return;
    }
    process.send({ type: 'VNDB_DESKTOP_READY', port: actualPort, nonce: DESKTOP_LAUNCH_NONCE }, (error) => {
      if (error) { console.error('[启动失败] 桌面启动握手发送失败'); server.close(() => process.exit(1)); }
    });
    return;
  }
  const mode = CFG.hosted ? '托管模式' : '本地模式';
  console.log('');
  console.log('  VNDB 中文站已启动（' + mode + '）');
  console.log('  ─────────────────────────────────');
  console.log('  本机地址： http://' + (isLoopbackHost(SITE_HOST) ? 'localhost:' + PORT + '/' : SITE_HOST + ':' + PORT + '/'));
  console.log(isLoopbackHost(SITE_HOST)
    ? '  仅本机环回监听，不开放公网或局域网'
    : '  监听 ' + SITE_HOST + '：可能对外可达，请确认已设好登录口令与 HTTPS');
  if (auth.enabled) {
    console.log('  登录鉴权： 已启用（口令来自环境变量 ' + CFG.passwordKey + '，会话有效期 ' + Math.round(auth.ttlMs / 3600000) + ' 小时）');
    console.log('  私人接口： 未登录一律 401；data/ 与 played.json 不作为静态资源提供');
  } else {
    console.log('  登录鉴权： 未配置口令，本机自用模式（私人接口不设卡）');
    console.log('  注意： 没有口令就绝不把它挂到公网；托管请先设 SITE_PASSWORD（至少 ' + MIN_PASSWORD_LENGTH + ' 字符）');
  }
  console.log('  数据来源： VNDB (https://vndb.org) · 机器翻译：彩云小译 / 有道 / MyMemory');
  console.log('  按 Ctrl+C 停止服务');
  console.log('');
});
