/**
 * 前端 API 客户端、桌面原生桥接与高可靠图片管线。
 */

export const state = {
  settings: {
    closeAction: 'ask',
    minimizeToTray: false,
    theme: document.documentElement.getAttribute('data-theme') || 'dark',
    blurAdult: true,
    defaultScope: 'local',
    viewMode: 'grid',
  },
  desktopMode: false,
  playedMap: new Map(), // vnId -> record
  favMap: new Map(),    // vnId -> record
  personalVersion: 0,
  enums: null,
  appVersion: null,
  appUpdate: null,
  vndbAccount: null,
  aiTranslate: null,
  qqBot: null,
  listeners: new Set(),
};

export function onStateChange(fn) {
  state.listeners.add(fn);
  return () => state.listeners.delete(fn);
}

export function emitState() {
  for (const fn of state.listeners) {
    try { fn(state); } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ 桌面原生桥 */

let tabController = null;
export function registerTabController(ctrl) { tabController = ctrl; }

export const desktopHost = {
  get available() {
    return typeof window.chrome?.webview?.postMessage === 'function';
  },
  post(type, payload = {}) {
    if (!this.available) return false;
    try {
      window.chrome.webview.postMessage({ type, ...payload });
      return true;
    } catch {
      return false;
    }
  },
  /** 在顶部浏览器标签栏新开一个标签页（默认首选多开方式）。 */
  openTab(hash, title = '', opts = {}) {
    const cleanHash = String(hash || '#/').startsWith('#') ? String(hash) : '#' + hash;
    if (tabController) {
      tabController.openTab(cleanHash, title, opts);
      return;
    }
    location.hash = cleanHash;
  },
  /** 在当前（或指定）标签页内跳转路由。 */
  navigate(hash, pane = null) {
    const cleanHash = String(hash || '#/').startsWith('#') ? String(hash) : '#' + hash;
    if (tabController) {
      tabController.navigate(cleanHash, pane);
      return;
    }
    location.hash = cleanHash;
  },
  /** 分离到系统级独立窗口。 */
  openWindow(hash, title = '') {
    const cleanHash = String(hash || '#/').startsWith('#') ? String(hash) : '#' + hash;
    if (this.post('openWindow', { hash: cleanHash, title })) return;
    window.open(location.origin + '/' + cleanHash, '_blank', 'noopener');
  },
  hideToTray() {
    this.post('hideToTray');
  },
  syncSettings(settings) {
    this.post('settingsChanged', { settings });
  },
  openExternal(url) {
    if (this.post('openExternal', { url })) return;
    window.open(url, '_blank', 'noopener,noreferrer');
  },
  setTitle(title, pane = null) {
    if (tabController && pane) {
      tabController.setPaneTitle(pane, title);
      return;
    }
    const full = title ? `${title} · VNDB 视觉小说典藏馆` : 'VNDB 视觉小说典藏馆';
    document.title = full;
    this.post('setTitle', { title: full });
  },
};

// 接收 WPF 宿主推过来的消息（如托盘菜单切换了 minimizeToTray 或要求跳转到某路由）
if (typeof window.chrome?.webview?.addEventListener === 'function') {
  window.chrome.webview.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'settingsUpdated' && msg.settings) {
      Object.assign(state.settings, msg.settings);
      applyTheme(state.settings.theme);
      emitState();
    } else if (msg.type === 'navigate' && typeof msg.hash === 'string') {
      location.hash = msg.hash;
    }
  });
}

/* ------------------------------------------------------------------ HTTP 工具 */

async function request(method, path, body = undefined) {
  const opts = {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) {
    const err = new Error(data?.error || `请求失败 (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body) => request('POST', path, body),
};

export function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('vndb-ui-theme', t); } catch { /* ignore */ }
  state.settings.theme = t;
}

export function applyBlurAdult(enabled) {
  document.documentElement.dataset.blurAdult = enabled ? '1' : '0';
}

export async function saveSettings(patch) {
  Object.assign(state.settings, patch);
  if (patch.theme) applyTheme(patch.theme);
  if (typeof patch.blurAdult === 'boolean') applyBlurAdult(patch.blurAdult);
  desktopHost.syncSettings(state.settings);
  emitState();
  try {
    const saved = await api.post('/api/desktop/settings', patch);
    if (saved && typeof saved === 'object') {
      Object.assign(state.settings, saved);
      if (typeof saved.blurAdult === 'boolean') applyBlurAdult(saved.blurAdult);
    }
  } catch { /* ignore */ }
  return state.settings;
}

export async function bootstrapState() {
  const [settingsRes, playedRes, favRes, enumsRes, verRes, vndbAccRes, aiTransRes, qqBotRes] = await Promise.allSettled([
    api.get('/api/desktop/settings'),
    api.get('/api/played'),
    api.get('/api/favorites'),
    api.get('/api/enums'),
    api.get('/api/app/version'),
    api.get('/api/vndb/account'),
    api.get('/api/ai-translate/config'),
    api.get('/api/qq-bot/status'),
  ]);
  if (settingsRes.status === 'fulfilled' && settingsRes.value) {
    Object.assign(state.settings, settingsRes.value);
    applyTheme(state.settings.theme);
    desktopHost.syncSettings(state.settings);
  }
  applyBlurAdult(Boolean(state.settings.blurAdult));
  if (playedRes.status === 'fulfilled' && Array.isArray(playedRes.value?.records)) {
    state.playedMap = new Map(playedRes.value.records.map((r) => [r.vn, r]));
  }
  if (favRes.status === 'fulfilled' && Array.isArray(favRes.value?.records)) {
    state.favMap = new Map(favRes.value.records.map((r) => [r.vn, r]));
  }
  if (enumsRes.status === 'fulfilled' && enumsRes.value) {
    state.enums = enumsRes.value;
  }
  if (verRes.status === 'fulfilled' && verRes.value) {
    state.appVersion = verRes.value;
    if (verRes.value.lastCheck) state.appUpdate = verRes.value.lastCheck;
  }
  if (vndbAccRes.status === 'fulfilled' && vndbAccRes.value) {
    state.vndbAccount = vndbAccRes.value;
  }
  if (aiTransRes.status === 'fulfilled' && aiTransRes.value) {
    state.aiTranslate = aiTransRes.value;
  }
  if (qqBotRes.status === 'fulfilled' && qqBotRes.value) {
    state.qqBot = qqBotRes.value;
  }
  state.desktopMode = desktopHost.available;
  emitState();
}

export async function refreshQqBot() {
  try {
    state.qqBot = await api.get('/api/qq-bot/status');
    emitState();
  } catch { /* ignore */ }
  return state.qqBot;
}

export async function refreshAiTranslate() {
  try {
    state.aiTranslate = await api.get('/api/ai-translate/config');
    emitState();
  } catch { /* ignore */ }
  return state.aiTranslate;
}

export async function refreshVndbAccount() {
  try {
    state.vndbAccount = await api.get('/api/vndb/account');
    emitState();
  } catch { /* ignore */ }
  return state.vndbAccount;
}

export async function checkAppUpdate({ force = false } = {}) {
  const res = await api.get('/api/app/check' + (force ? '?force=1' : ''));
  state.appUpdate = res;
  emitState();
  return res;
}

export async function performAppUpdate({ onStatus = null } = {}) {
  onStatus?.('正在下载并校验更新包（SHA-256 安全检查）…');
  const res = await api.post('/api/app/update', {});
  if (res.requiresShellUpdate) {
    return res;
  }
  if (res.updated && res.restarting) {
    onStatus?.(`更新已写入 v${res.toVersion}，正在热重启本机服务并刷新界面…`);
    const targetVer = res.toVersion;
    const deadline = Date.now() + 18000;
    await new Promise((r) => setTimeout(r, 600));
    while (Date.now() < deadline) {
      try {
        const v = await api.get('/api/app/version');
        if (v && (!targetVer || v.appVersion === targetVer)) {
          location.reload();
          return res;
        }
      } catch { /* 服务重启瞬间连接短暂断开属正常现象 */ }
      await new Promise((r) => setTimeout(r, 450));
    }
    location.reload();
  }
  return res;
}

export async function refreshPersonalMaps() {
  const [playedRes, favRes] = await Promise.allSettled([
    api.get('/api/played'),
    api.get('/api/favorites'),
  ]);
  if (playedRes.status === 'fulfilled' && Array.isArray(playedRes.value?.records)) {
    state.playedMap = new Map(playedRes.value.records.map((r) => [r.vn, r]));
  }
  if (favRes.status === 'fulfilled' && Array.isArray(favRes.value?.records)) {
    state.favMap = new Map(favRes.value.records.map((r) => [r.vn, r]));
  }
  state.personalVersion++;
  emitState();
}

/* ------------------------------------------------------------------ 高可靠图片管线 */

export function mediaUrl(url, fallback = '') {
  if (!url || typeof url !== 'string') return '';
  if (url.startsWith('/api/media') || url.startsWith('data:')) return url;
  const qs = new URLSearchParams({ url });
  if (fallback && fallback !== url) qs.set('fallback', fallback);
  return '/api/media?' + qs.toString();
}

const PALETTES = [
  ['#312e81', '#5b21b6', '#818cf8'],
  ['#0f172a', '#1d4ed8', '#38bdf8'],
  ['#134e4a', '#0f766e', '#34d399'],
  ['#4c1d95', '#9d174d', '#f472b6'],
  ['#3b0764', '#6d28d9', '#c084fc'],
  ['#1e293b', '#334155', '#94a3b8'],
  ['#451a03', '#b45309', '#fbbf24'],
];

function hashCode(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function escXml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** 优雅的程序化 SVG 封面（无封面或彻底离线时展示，绝不出现裂图或“加载失败”）。 */
export function makeArtCover(title = 'VNDB', id = '') {
  const [c1, c2, c3] = PALETTES[hashCode(id || title) % PALETTES.length];
  const label = String(title || id || 'VN').trim();
  const line1 = label.slice(0, 12);
  const line2 = label.length > 12 ? label.slice(12, 24) + (label.length > 24 ? '…' : '') : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 480">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${c1}"/>
        <stop offset="100%" stop-color="${c2}"/>
      </linearGradient>
    </defs>
    <rect width="320" height="480" fill="url(#g)"/>
    <circle cx="260" cy="80" r="110" fill="${c3}" fill-opacity="0.18"/>
    <circle cx="50" cy="400" r="130" fill="${c3}" fill-opacity="0.12"/>
    <rect x="24" y="24" width="272" height="432" rx="18" fill="none" stroke="#ffffff" stroke-opacity="0.14" stroke-width="1.5"/>
    <text x="160" y="210" text-anchor="middle" fill="#ffffff" fill-opacity="0.95" font-family="Segoe UI, Microsoft YaHei, sans-serif" font-size="22" font-weight="700">${escXml(line1)}</text>
    ${line2 ? `<text x="160" y="246" text-anchor="middle" fill="#ffffff" fill-opacity="0.82" font-family="Segoe UI, Microsoft YaHei, sans-serif" font-size="18" font-weight="600">${escXml(line2)}</text>` : ''}
    <text x="160" y="424" text-anchor="middle" fill="#ffffff" fill-opacity="0.45" font-family="Consolas, monospace" font-size="13">${escXml(id || 'VNDB ARCHIVE')}</text>
  </svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/**
 * 为 <img> 绑定自动重试与兜底管线：
 *  1. 走本地 /api/media 代理与持久缓存；
 *  2. 若偶发超时，自动静默退避重试 2 次；
 *  3. 若彻底离线或无官方图，切换为定制 SVG 艺术封面，绝不展示破图或“加载失败”。
 */
export function hydrateImages(root = document) {
  const imgs = root.querySelectorAll('img[data-src]:not([data-bound])');
  for (const img of imgs) {
    img.dataset.bound = '1';
    const raw = img.dataset.src || '';
    const fallback = img.dataset.fallback || '';
    const title = img.dataset.title || img.alt || 'VNDB';
    const id = img.dataset.id || '';
    const wrap = img.parentElement;

    if (!raw) {
      img.src = makeArtCover(title, id);
      img.classList.add('loaded');
      wrap?.classList.remove('loading');
      continue;
    }

    let attempt = 0;
    const maxRetries = 2;

    const loadNow = (bust = false) => {
      let src = mediaUrl(raw, fallback);
      if (bust) src += (src.includes('?') ? '&' : '?') + '_r=' + Date.now();
      img.src = src;
    };

    img.addEventListener('load', () => {
      img.classList.add('loaded');
      wrap?.classList.remove('loading');
    });

    img.addEventListener('error', () => {
      if (img.src.startsWith('data:image/svg+xml')) return;
      if (attempt < maxRetries) {
        attempt++;
        setTimeout(() => loadNow(true), 600 * attempt);
      } else {
        img.src = makeArtCover(title, id);
        img.classList.add('loaded');
        wrap?.classList.remove('loading');
      }
    });

    loadNow(false);
  }
}
