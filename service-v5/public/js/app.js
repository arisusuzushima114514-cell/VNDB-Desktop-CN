/**
 * 前端主入口：浏览器式多标签页管理器、SPA 路由分发、全局快捷键、侧边栏/顶栏联动。
 */

import { api, state, bootstrapState, onStateChange, desktopHost, registerTabController, saveSettings, applyTheme, checkAppUpdate, performAppUpdate } from './api.js';
import { esc, initLightbox, toast, closeModal } from './ui.js';
import { clearPageTimers, renderHome, renderRank, renderDiscover, renderVnDetail, renderSearch } from './pages-core.js';
import {
  renderPlayed, renderFavorites, renderRecommend,
  renderTags, renderTagDetail, renderProducers, renderProducerDetail,
  renderCharacters, renderCharacterDetail, renderReleases, renderTraits, renderTraitDetail,
  renderTransfer, renderSettings, renderVndbSync, renderAiTranslate, renderB50,
} from './pages-personal.js';

const appRoot = document.getElementById('app');
const tabStrip = document.getElementById('tabStrip');
const MAX_TABS = 18;

const tabs = [];
let activeTabId = null;
let tabCounter = 0;

function parseHash(rawHash) {
  const raw = String(rawHash || '#/').replace(/^#/, '');
  const [pathPart, qsPart = ''] = raw.split('?');
  const pathname = pathPart || '/';
  const query = Object.fromEntries(new URLSearchParams(qsPart));
  return { pathname, query };
}

function routeMeta(rawHash) {
  const { pathname } = parseHash(rawHash);
  if (pathname === '/' || pathname === '') return { key: 'home', icon: '🏠', title: '首页精选' };
  if (pathname.startsWith('/rank')) return { key: 'rank', icon: '🏆', title: '分类排行' };
  if (/^\/vn\/v\d+$/.test(pathname)) return { key: 'vn', icon: '📖', title: '作品详情' };
  if (pathname.startsWith('/vn')) return { key: 'vn', icon: '🧭', title: '作品发现' };
  if (pathname.startsWith('/search')) return { key: 'vn', icon: '🔍', title: '全站搜索' };
  if (pathname.startsWith('/recommend')) return { key: 'recommend', icon: '✦', title: '为我推荐' };
  if (pathname.startsWith('/played')) return { key: 'played', icon: '🎮', title: '游玩档案' };
  if (pathname.startsWith('/favorites')) return { key: 'favorites', icon: '★', title: '我的收藏' };
  if (pathname.startsWith('/tag')) return { key: 'tags', icon: '🏷', title: '作品标签' };
  if (pathname.startsWith('/producer')) return { key: 'producers', icon: '🏢', title: '制作社团' };
  if (pathname.startsWith('/character')) return { key: 'characters', icon: '👤', title: '登场角色' };
  if (pathname.startsWith('/release')) return { key: 'releases', icon: '💿', title: '发售版本' };
  if (pathname.startsWith('/trait')) return { key: 'traits', icon: '✨', title: '角色属性' };
  if (pathname.startsWith('/vndb-sync')) return { key: 'vndb-sync', icon: '🔄', title: 'VNDB 官网同步' };
  if (pathname.startsWith('/ai-translate')) return { key: 'ai-translate', icon: '✨', title: 'AI 翻译接入' };
  if (pathname.startsWith('/b50')) return { key: 'b50', icon: '🌈', title: 'Galgame B50' };
  if (pathname.startsWith('/transfer') || pathname.startsWith('/settings')) return { key: 'settings', icon: '⚙', title: pathname.startsWith('/transfer') ? '备份与迁移' : '设置与备份' };
  return { key: 'home', icon: '🏠', title: '首页精选' };
}

function getActiveTab() {
  return tabs.find((t) => t.id === activeTabId) || tabs[0] || null;
}

function getTabByPane(pane) {
  if (!pane) return getActiveTab();
  return tabs.find((t) => t.pane === pane) || getActiveTab();
}

function updateActiveNav(rawHash) {
  const { key } = routeMeta(rawHash);
  document.querySelectorAll('.nav-item[data-route]').forEach((el) => {
    el.classList.toggle('active', el.dataset.route === key);
  });
  if (['tags', 'producers', 'characters', 'releases', 'traits'].includes(key)) {
    const lib = document.getElementById('navLibraryGroup');
    if (lib) lib.open = true;
  }
}

function syncWindowTitle(tab) {
  if (!tab || tab.id !== activeTabId) return;
  const full = tab.title ? `${tab.title} · VNDB 视觉小说典藏馆` : 'VNDB 视觉小说典藏馆';
  document.title = full;
  desktopHost.post('setTitle', { title: full });
}

function syncHistoryButtons() {
  const tab = getActiveTab();
  const backBtn = document.getElementById('btnBack');
  const fwdBtn = document.getElementById('btnForward');
  if (backBtn) backBtn.disabled = !tab || tab.historyIndex <= 0;
  if (fwdBtn) fwdBtn.disabled = !tab || tab.historyIndex >= tab.history.length - 1;
}

function renderTabBar() {
  if (!tabStrip) return;
  tabStrip.innerHTML = tabs.map((t) => `
    <div class="browser-tab ${t.id === activeTabId ? 'active' : ''}" role="tab" aria-selected="${t.id === activeTabId}" data-tab-id="${esc(t.id)}" title="${esc(t.title)}">
      <span class="btab-ico">${t.icon}</span>
      <span class="btab-title">${esc(t.title)}</span>
      ${tabs.length > 1 ? `<button type="button" class="btab-close" data-tab-close="${esc(t.id)}" title="关闭标签页 (Ctrl+W)" aria-label="关闭标签页">✕</button>` : ''}
    </div>`).join('');
  const activeEl = tabStrip.querySelector('.browser-tab.active');
  activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  syncHistoryButtons();
}

async function renderIntoTab(tab, { keepState = false } = {}) {
  clearPageTimers(tab.pane);
  const seq = ++tab.renderSeq;
  tab.pane.dataset.renderSeq = String(seq);
  const { pathname, query } = parseHash(tab.hash);
  const meta = routeMeta(tab.hash);
  tab.icon = meta.icon;
  if (!tab.title || tab.title === '新标签页') tab.title = meta.title;
  tab.personalVersion = state.personalVersion;
  renderTabBar();
  if (!keepState) tab.pane.scrollTop = 0;

  try {
    let m;
    if (pathname === '/' || pathname === '') await renderHome(tab.pane);
    else if (pathname === '/rank') await renderRank(tab.pane, query, { keepScroll: keepState });
    else if (pathname === '/vn') await renderDiscover(tab.pane, query, { keepScroll: keepState });
    else if ((m = /^\/vn\/(v\d+)$/.exec(pathname))) await renderVnDetail(tab.pane, m[1]);
    else if (pathname === '/search') await renderSearch(tab.pane, query);
    else if (pathname === '/played') await renderPlayed(tab.pane, { keepState });
    else if (pathname === '/favorites') await renderFavorites(tab.pane, { keepState });
    else if (pathname === '/recommend') await renderRecommend(tab.pane, query, { keepScroll: keepState });
    else if (pathname === '/tags') await renderTags(tab.pane, query);
    else if ((m = /^\/tag\/(g\d+)$/.exec(pathname))) await renderTagDetail(tab.pane, m[1]);
    else if (pathname === '/producers') await renderProducers(tab.pane, query);
    else if ((m = /^\/producer\/(p\d+)$/.exec(pathname))) await renderProducerDetail(tab.pane, m[1]);
    else if (pathname === '/characters') await renderCharacters(tab.pane, query);
    else if ((m = /^\/character\/(c\d+)$/.exec(pathname))) await renderCharacterDetail(tab.pane, m[1]);
    else if (pathname === '/releases') await renderReleases(tab.pane, query);
    else if (pathname === '/traits') await renderTraits(tab.pane, query);
    else if ((m = /^\/trait\/(i\d+)$/.exec(pathname))) await renderTraitDetail(tab.pane, m[1]);
    else if (pathname === '/vndb-sync') await renderVndbSync(tab.pane);
    else if (pathname === '/ai-translate') await renderAiTranslate(tab.pane);
    else if (pathname === '/b50') await renderB50(tab.pane, query);
    else if (pathname === '/transfer') await renderTransfer(tab.pane);
    else if (pathname === '/settings') await renderSettings(tab.pane);
    else await renderHome(tab.pane);
  } catch (err) {
    if (seq !== tab.renderSeq) return;
    tab.pane.innerHTML = `
      <div class="container">
        <div class="empty-state">
          <h3>页面加载遇到问题</h3>
          <p>${esc(err?.message || '未知错误')}</p>
          <button class="btn btn-primary" data-retry-tab="1">重试当前标签页</button>
        </div>
      </div>`;
    tab.pane.querySelector('[data-retry-tab]')?.addEventListener('click', () => renderIntoTab(tab));
  }
}

function switchTab(id) {
  const target = tabs.find((t) => t.id === id);
  if (!target) return;
  closeModal();
  activeTabId = target.id;
  for (const t of tabs) t.pane.classList.toggle('active', t.id === activeTabId);
  try { history.replaceState(null, '', target.hash); } catch { /* ignore */ }
  updateActiveNav(target.hash);
  renderTabBar();
  syncWindowTitle(target);
  // 跨标签实时同步：如果在别的标签页改过评分或收藏，切回游玩档案/收藏夹/推荐页时自动原位静默刷新
  const p = parseHash(target.hash).pathname;
  if ((p === '/played' || p === '/favorites' || p === '/recommend') && target.personalVersion !== state.personalVersion) {
    void renderIntoTab(target, { keepState: true });
  }
}

function openTab(rawHash = '#/vn', customTitle = '', { background = false, reuseExisting = false } = {}) {
  const cleanHash = String(rawHash || '#/').startsWith('#') ? String(rawHash) : '#' + rawHash;
  if (reuseExisting) {
    const wantPath = parseHash(cleanHash).pathname;
    const hit = tabs.find((t) => parseHash(t.hash).pathname === wantPath);
    if (hit) {
      if (!background) switchTab(hit.id);
      return hit;
    }
  }
  if (tabs.length >= MAX_TABS) {
    toast(`最多同时打开 ${MAX_TABS} 个标签页，请先关闭一些不用的标签`, 'info');
    return getActiveTab();
  }
  const meta = routeMeta(cleanHash);
  const pane = document.createElement('div');
  pane.className = 'tab-pane';
  const id = 'tab_' + (++tabCounter);
  pane.dataset.tabId = id;
  appRoot.appendChild(pane);

  const tab = {
    id,
    hash: cleanHash,
    title: customTitle || meta.title,
    icon: meta.icon,
    history: [cleanHash],
    historyIndex: 0,
    pane,
    renderSeq: 0,
  };
  tabs.push(tab);
  if (!background || !activeTabId) {
    switchTab(tab.id);
  } else {
    renderTabBar();
  }
  void renderIntoTab(tab);
  return tab;
}

function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  if (tabs.length === 1) {
    navigate('#/', tabs[0].pane);
    return;
  }
  const [removed] = tabs.splice(idx, 1);
  clearPageTimers(removed.pane);
  removed.pane.remove();
  if (activeTabId === id) {
    const next = tabs[Math.min(idx, tabs.length - 1)];
    switchTab(next.id);
  } else {
    renderTabBar();
  }
}

function navigate(rawHash, pane = null, { pushHistory = true } = {}) {
  const cleanHash = String(rawHash || '#/').startsWith('#') ? String(rawHash) : '#' + rawHash;
  const tab = getTabByPane(pane);
  if (!tab) {
    openTab(cleanHash);
    return;
  }
  closeModal();
  if (pushHistory && tab.hash !== cleanHash) {
    tab.history = tab.history.slice(0, tab.historyIndex + 1);
    tab.history.push(cleanHash);
    tab.historyIndex = tab.history.length - 1;
  }
  tab.hash = cleanHash;
  const meta = routeMeta(cleanHash);
  tab.icon = meta.icon;
  tab.title = meta.title;
  if (tab.id === activeTabId) {
    try { history.replaceState(null, '', cleanHash); } catch { /* ignore */ }
    updateActiveNav(cleanHash);
    syncWindowTitle(tab);
  }
  renderTabBar();
  void renderIntoTab(tab);
}

function setPaneTitle(pane, title) {
  const tab = getTabByPane(pane);
  if (!tab || !title) return;
  tab.title = title;
  renderTabBar();
  syncWindowTitle(tab);
}

function goBack() {
  const tab = getActiveTab();
  if (!tab || tab.historyIndex <= 0) return;
  tab.historyIndex--;
  navigate(tab.history[tab.historyIndex], tab.pane, { pushHistory: false });
}

function goForward() {
  const tab = getActiveTab();
  if (!tab || tab.historyIndex >= tab.history.length - 1) return;
  tab.historyIndex++;
  navigate(tab.history[tab.historyIndex], tab.pane, { pushHistory: false });
}

function reloadActive() {
  const tab = getActiveTab();
  if (tab) void renderIntoTab(tab);
}

function syncChrome() {
  const playedBadge = document.getElementById('navPlayedBadge');
  if (playedBadge) {
    playedBadge.textContent = String(state.playedMap.size);
    playedBadge.hidden = state.playedMap.size === 0;
  }
  const favBadge = document.getElementById('navFavBadge');
  if (favBadge) {
    favBadge.textContent = String(state.favMap.size);
    favBadge.hidden = state.favMap.size === 0;
  }
  const vndbSyncBadge = document.getElementById('navVndbSyncBadge');
  if (vndbSyncBadge) {
    const bound = Boolean(state.vndbAccount?.connected);
    vndbSyncBadge.textContent = '已绑';
    vndbSyncBadge.classList.toggle('update-dot', bound);
    vndbSyncBadge.hidden = !bound;
  }
  const aiTransBadge = document.getElementById('navAiTranslateBadge');
  if (aiTransBadge) {
    const aiOn = Boolean(state.aiTranslate?.active);
    aiTransBadge.textContent = 'AI';
    aiTransBadge.classList.toggle('update-dot', aiOn);
    aiTransBadge.hidden = !aiOn;
  }
  const trayBtn = document.getElementById('btnHideToTray');
  if (trayBtn) trayBtn.hidden = !desktopHost.available;
  syncUpdateBanner();
}

function syncUpdateBanner() {
  const upd = state.appUpdate;
  const badge = document.getElementById('navUpdateBadge');
  const banner = document.getElementById('appUpdateBanner');
  const hasUpdate = Boolean(upd?.hasUpdate && upd?.remote?.appVersion);
  if (badge) badge.hidden = !hasUpdate;
  if (!banner) return;

  if (!hasUpdate) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  const remoteVer = upd.remote.appVersion;
  let dismissed = false;
  try { dismissed = sessionStorage.getItem('vndb-dismiss-update') === remoteVer; } catch { /* ignore */ }
  if (dismissed) {
    banner.hidden = true;
    return;
  }

  const curVer = upd.current?.appVersion || state.appVersion?.appVersion || '';
  const summary = upd.remote.notes?.[0] || '包含功能优化与问题修复';
  const sizeKb = upd.remote.bundleBytes ? `${Math.max(1, Math.round(upd.remote.bundleBytes / 1024))} KB` : '';
  banner.hidden = false;
  banner.innerHTML = `
    <div class="update-banner-main">
      <span class="chip emerald" style="flex-shrink:0">发现新版本 v${esc(remoteVer)}</span>
      <span class="update-banner-text" title="${esc(summary)}">当前 v${esc(curVer)} · ${esc(summary)}</span>
    </div>
    <div class="update-banner-actions">
      ${upd.canInPlaceUpdate
        ? `<button type="button" class="btn btn-sm btn-primary" id="bannerDoUpdate">立即热更新${sizeKb ? ` (${sizeKb})` : ''}</button>`
        : `<button type="button" class="btn btn-sm btn-primary" id="bannerOpenRelease">前往下载新版 ↗</button>`}
      <button type="button" class="btn btn-sm" id="bannerUpdateDetail">详情</button>
      <button type="button" class="icon-btn" id="bannerDismiss" title="本次会话暂不提醒" style="width:26px;height:26px">✕</button>
    </div>`;

  banner.querySelector('#bannerUpdateDetail')?.addEventListener('click', () => navigate('#/settings'));
  banner.querySelector('#bannerOpenRelease')?.addEventListener('click', () => {
    desktopHost.openExternal(upd.remote.releaseUrl);
  });
  banner.querySelector('#bannerDismiss')?.addEventListener('click', () => {
    try { sessionStorage.setItem('vndb-dismiss-update', remoteVer); } catch { /* ignore */ }
    banner.hidden = true;
  });
  banner.querySelector('#bannerDoUpdate')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await performAppUpdate({
        onStatus(msg) { btn.textContent = msg.slice(0, 18); },
      });
      if (res.requiresShellUpdate) {
        toast(res.message, 'info', 5000);
        desktopHost.openExternal(res.releaseUrl);
        btn.disabled = false;
        btn.textContent = '前往下载新版 ↗';
      } else if (res.updated && !res.restarting) {
        toast(`已更新至 v${res.toVersion}，即将刷新页面`, 'ok', 4000);
        setTimeout(() => location.reload(), 900);
      }
    } catch (err) {
      toast('热更新失败：' + err.message, 'err', 4500);
      btn.disabled = false;
      btn.textContent = '重试更新';
    }
  });
}

/* ------------------------------------------------------------------ 全局交互绑定 */

function initChrome() {
  initLightbox();
  onStateChange(syncChrome);

  registerTabController({ openTab, navigate, setPaneTitle, closeTab, switchTab });

  // 顶部浏览器标签栏事件
  tabStrip?.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-tab-close]');
    if (closeBtn) {
      e.stopPropagation();
      closeTab(closeBtn.dataset.tabClose);
      return;
    }
    const tabEl = e.target.closest('[data-tab-id]');
    if (tabEl) switchTab(tabEl.dataset.tabId);
  });
  tabStrip?.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const tabEl = e.target.closest('[data-tab-id]');
    if (tabEl) {
      e.preventDefault();
      closeTab(tabEl.dataset.tabId);
    }
  });
  document.getElementById('btnNewTab')?.addEventListener('click', () => openTab('#/vn', '作品发现'));
  document.getElementById('browserTabbar')?.addEventListener('dblclick', (e) => {
    if (e.target.id === 'browserTabbar' || e.target.id === 'tabStrip') openTab('#/vn', '作品发现');
  });

  // 侧边栏折叠
  const shell = document.getElementById('appShell');
  try {
    if (localStorage.getItem('vndb-sidebar-collapsed') === '1') shell.classList.add('sidebar-collapsed');
  } catch { /* ignore */ }
  document.getElementById('sidebarToggle')?.addEventListener('click', () => {
    shell.classList.toggle('sidebar-collapsed');
    try { localStorage.setItem('vndb-sidebar-collapsed', shell.classList.contains('sidebar-collapsed') ? '1' : '0'); } catch { /* ignore */ }
  });

  // 侧边栏每一项旁边的「新标签页打开」按钮
  document.querySelectorAll('.nav-pop[data-tab-open]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const label = btn.previousElementSibling?.querySelector('.nav-label')?.textContent || '';
      openTab(btn.dataset.tabOpen, label);
    });
  });

  // 顶栏历史按钮（仅操作当前标签页）
  document.getElementById('btnBack')?.addEventListener('click', goBack);
  document.getElementById('btnForward')?.addEventListener('click', goForward);

  // 全局搜索栏
  const searchInput = document.getElementById('globalSearchInput');
  document.getElementById('globalSearchForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = searchInput.value.trim();
    if (!q) return;
    navigate('#/search?' + new URLSearchParams({ q }).toString());
    searchInput.blur();
  });
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') searchInput.blur();
  });

  // 顶栏「＋ 游玩档案」按钮：已有游玩档案标签直接切过去，没有就立刻在顶部新开一个
  document.getElementById('btnPopPlayed')?.addEventListener('click', () => {
    openTab('#/played', '游玩档案', { reuseExisting: true });
  });

  // 深色/浅色主题切换
  document.getElementById('btnThemeToggle')?.addEventListener('click', async () => {
    const next = state.settings.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await saveSettings({ theme: next });
    toast(next === 'dark' ? '已切换至深色沉浸主题' : '已切换至清爽浅色主题', 'info');
  });

  // 最小化到托盘
  document.getElementById('btnHideToTray')?.addEventListener('click', () => {
    desktopHost.hideToTray();
  });

  // 全局拦截站内 #/ 链接：普通点击在当前标签跳转；Ctrl/Shift+点击在新标签打开；中键在后台新标签打开
  document.addEventListener('click', (e) => {
    const ext = e.target.closest('a[data-external]');
    if (ext) {
      e.preventDefault();
      desktopHost.openExternal(ext.dataset.external);
      return;
    }
    const a = e.target.closest('a[href^="#/"]');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href');
    const label = a.textContent.trim().slice(0, 32);
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      openTab(href, label);
    } else {
      navigate(href);
    }
  });
  document.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const a = e.target.closest('a[href^="#/"]');
    if (!a) return;
    e.preventDefault();
    openTab(a.getAttribute('href'), a.textContent.trim().slice(0, 32), { background: true });
  });

  // 浏览器级快捷键：Ctrl+T 新标签、Ctrl+W 关标签、Ctrl+Tab 切标签、Ctrl+1..9 跳标签、Ctrl+K 搜索、Alt+左/右、F5
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'k') {
        e.preventDefault();
        searchInput?.focus();
        searchInput?.select();
      } else if (k === 't') {
        e.preventDefault();
        openTab('#/vn', '作品发现');
      } else if (k === 'w') {
        e.preventDefault();
        if (activeTabId) closeTab(activeTabId);
      } else if (e.key === 'Tab' && tabs.length > 1) {
        e.preventDefault();
        const curIdx = tabs.findIndex((t) => t.id === activeTabId);
        const nextIdx = (curIdx + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
        switchTab(tabs[nextIdx].id);
      } else if (/^[1-9]$/.test(k)) {
        const targetIdx = k === '9' ? tabs.length - 1 : Number(k) - 1;
        if (tabs[targetIdx]) {
          e.preventDefault();
          switchTab(tabs[targetIdx].id);
        }
      }
    } else if (e.altKey && e.key === 'ArrowLeft') {
      e.preventDefault();
      goBack();
    } else if (e.altKey && e.key === 'ArrowRight') {
      e.preventDefault();
      goForward();
    } else if (e.key === 'F5') {
      e.preventDefault();
      reloadActive();
    } else if (e.key === 'Escape') {
      closeModal();
    }
  });

  // 兼容外部直接修改 hash
  window.addEventListener('hashchange', () => {
    const active = getActiveTab();
    if (active && location.hash && location.hash !== active.hash) {
      navigate(location.hash, active.pane);
    }
  });
}

let qqRenderBusy = false;
async function pollQqRenderOnce() {
  if (qqRenderBusy) return false;
  qqRenderBusy = true;
  try {
    const res = await api.get('/api/qq-bot/pending-render');
    const job = res?.job;
    if (!job) return false;
    try {
      const { renderB50Canvas } = await import('./b50-canvas.js');
      const off = document.createElement('canvas');
      await renderB50Canvas(off, job.data, job.opts || {});
      const pngBase64 = off.toDataURL('image/png');
      await api.post('/api/qq-bot/render-result', { jobId: job.jobId, pngBase64 });
    } catch (err) {
      await api.post('/api/qq-bot/render-result', { jobId: job.jobId, error: err?.message || '离屏渲染失败' }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  } finally {
    qqRenderBusy = false;
  }
}

window.__pollQqRenderOnce = pollQqRenderOnce;

function startQqRenderWorker() {
  setInterval(() => {
    if (state.qqBot?.enabled || window.__qqSimActive) {
      void pollQqRenderOnce();
    }
  }, 1100);
}

(async function main() {
  initChrome();
  await bootstrapState();
  syncChrome();
  startQqRenderWorker();
  appRoot.innerHTML = '';
  openTab(location.hash || '#/');
  // 启动 1.8 秒后在后台静默检查一次应用新版本，有新版本自动推送提醒，不阻塞首屏
  setTimeout(() => { checkAppUpdate({ force: false }).catch(() => {}); }, 1800);
})();
