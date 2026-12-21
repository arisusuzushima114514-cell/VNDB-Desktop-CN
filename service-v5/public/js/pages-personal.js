/**
 * 个人典藏与资料库视图：游玩档案、收藏夹、个性化推荐、标签/制作方/角色/发售/属性、整套备份迁移、偏好设置。
 */

import { api, state, desktopHost, hydrateImages, refreshPersonalMaps, refreshVndbAccount, refreshAiTranslate, refreshQqBot, saveSettings, applyTheme, checkAppUpdate, performAppUpdate } from './api.js';
import {
  esc, fmtRating, ratingTier, vnTitle, posterCard, listRowCard, wireCardContainer,
  renderVndbText, toast, openPlayedModal, openQuickAddPlayedModal, openFavoriteNoteModal, openVndbImportModal, openLightbox,
  aiTermAttr, hydrateAiTerms, renderPagerHtml, wirePager,
} from './ui.js';
import { renderB50Canvas } from './b50-canvas.js';

function attachReadingDescription(host, { description, descriptionOriginal, descriptionTranslation }) {
  const bodyEl = host.querySelector('[data-reading-body]');
  const statusEl = host.querySelector('[data-reading-status]');
  const toggleBtn = host.querySelector('[data-reading-toggle]');
  const retryBtn = host.querySelector('[data-reading-retry]');
  if (!bodyEl) return;

  let snap = descriptionTranslation || { state: 'original' };
  let translatedText = description || descriptionOriginal || '';
  let showOrig = false;

  const paint = () => {
    const raw = showOrig ? (descriptionOriginal || '') : (translatedText || descriptionOriginal || '');
    bodyEl.innerHTML = renderVndbText(raw);
    if (toggleBtn) {
      toggleBtn.textContent = showOrig ? '查看译文' : '查看原文';
      toggleBtn.hidden = !descriptionOriginal || snap.state !== 'ready';
    }
    if (retryBtn) {
      retryBtn.hidden = snap.state !== 'unavailable';
    }
    if (statusEl) {
      if (snap.state === 'pending') {
        statusEl.textContent = state.aiTranslate?.active ? '正在使用外部 AI 翻译…' : '正在翻译简介…';
        statusEl.hidden = false;
      } else if (snap.state === 'ready') {
        statusEl.textContent = state.aiTranslate?.active ? 'AI 已翻译' : '已翻译';
        statusEl.hidden = false;
      } else if (snap.state === 'unavailable') {
        statusEl.textContent = '翻译暂不可用（显示原文）';
        statusEl.hidden = false;
      } else {
        statusEl.hidden = true;
      }
    }
  };

  const poll = (ticket) => {
    if (!ticket) return;
    let ticks = 0;
    const timer = setInterval(async () => {
      if (!bodyEl.isConnected || ++ticks > 45) { clearInterval(timer); return; }
      try {
        const res = await api.post('/api/reading/status', { ticket });
        snap = res;
        if (res.state === 'ready' && res.value) {
          translatedText = res.value;
          paint();
          clearInterval(timer);
        } else if (res.state !== 'pending') {
          paint();
          clearInterval(timer);
        }
      } catch {
        clearInterval(timer);
      }
    }, 900);
  };

  paint();
  if (snap.state === 'pending' && snap.ticket) poll(snap.ticket);

  toggleBtn?.addEventListener('click', () => { showOrig = !showOrig; paint(); });
  retryBtn?.addEventListener('click', async () => {
    if (!snap.ticket) return;
    try {
      const res = await api.post('/api/reading/retry', { ticket: snap.ticket });
      snap = res;
      if (res.state === 'ready' && res.value) translatedText = res.value;
      paint();
      if (res.state === 'pending' && res.ticket) poll(res.ticket);
    } catch (err) { toast(err.message, 'err'); }
  });
}

function downloadText(filename, text, mime = 'application/json;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const playedUiState = new WeakMap();
const favUiState = new WeakMap();

function readSavedPlayedSort() {
  try {
    const v = localStorage.getItem('vndb-played-sort');
    if (v === 'score' || v === 'date' || v === 'title') return v;
  } catch { /* ignore */ }
  return 'score';
}
function writeSavedPlayedSort(v) {
  try { localStorage.setItem('vndb-played-sort', v); } catch { /* ignore */ }
}

function readSavedPlayedDir() {
  try { return localStorage.getItem('vndb-played-dir') === 'asc' ? 'asc' : 'desc'; }
  catch { return 'desc'; }
}
function writeSavedPlayedDir(v) {
  try { localStorage.setItem('vndb-played-dir', v); } catch { /* ignore */ }
}

function readSavedPlayedView() {
  try { return localStorage.getItem('vndb-played-view') === 'grid' ? 'grid' : 'list'; }
  catch { return 'list'; }
}
function writeSavedPlayedView(v) {
  try { localStorage.setItem('vndb-played-view', v); } catch { /* ignore */ }
}

/* ==========================================================================
   1. 游玩档案 (#/played)
   ========================================================================== */
export async function renderPlayed(app, { keepState = false } = {}) {
  desktopHost.setTitle('游玩档案', app);
  const ui = playedUiState.get(app) || {
    keyword: '',
    sortBy: readSavedPlayedSort(),
    sortDir: readSavedPlayedDir(),
    viewMode: readSavedPlayedView(),
    histOpen: false,
  };
  playedUiState.set(app, ui);
  const savedScroll = keepState ? app.scrollTop : 0;

  if (!keepState) {
    app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入个人游玩档案…</span></div></div>`;
  }

  const data = await api.get('/api/played');
  const all = data.records || [];

  const rated = all.filter((r) => typeof r.score === 'number');
  const avg = rated.length ? (rated.reduce((a, b) => a + b.score, 0) / rated.length) : 0;
  const topCount = rated.filter((r) => r.score >= 8.5).length;

  // 评分分布 1~10 档
  const bins = Array.from({ length: 10 }, (_, i) => ({
    label: i === 9 ? '9-10' : `${i + 1}`,
    count: rated.filter((r) => (i === 9 ? r.score >= 9 : r.score >= i + 1 && r.score < i + 2)).length,
  }));
  const maxBin = Math.max(1, ...bins.map((b) => b.count));

  const renderList = (container) => {
    const kw = ui.keyword.trim().toLowerCase();
    const list = all.filter((r) => {
      if (!kw) return true;
      return [r.vn, r.title, r.zhTitle, ...(r.routes || []), ...(r.comments || [])]
        .filter(Boolean).join(' ').toLowerCase().includes(kw);
    });
    list.sort((a, b) => {
      let cmp = 0;
      if (ui.sortBy === 'date') cmp = String(b.date || '').localeCompare(String(a.date || ''));
      else if (ui.sortBy === 'title') cmp = (a.zhTitle || a.title || '').localeCompare(b.zhTitle || b.title || '', 'zh-CN');
      else cmp = (b.score ?? -1) - (a.score ?? -1);
      return ui.sortDir === 'asc' ? -cmp : cmp;
    });

    if (!list.length) {
      container.className = '';
      container.innerHTML = `
        <div class="empty-state">
          <h3>${all.length ? '没有匹配的游玩记录' : '还没有游玩记录'}</h3>
          <p>${all.length ? '试试更换关键词' : '点击右上角「+ 录入已玩作品」，或者在任意作品页标记已玩，推荐引擎就会为你解锁个性化口味分析！'}</p>
        </div>`;
      return;
    }

    if (ui.viewMode === 'grid') {
      container.className = 'poster-grid played-poster-grid';
      container.innerHTML = list.map((r) => {
        const display = r.zhTitle || r.title || r.vn;
        const commentPreview = (r.comments || []).join(' ').trim();
        const routeTags = (r.routes || []).slice(0, 2).map((rt) => `<span class="tiny-tag">${esc(rt)}</span>`).join('');
        const tooltip = [
          display,
          r.title && r.title !== display ? r.title : '',
          r.score != null ? `个人评分：${r.score}` : '',
          r.date ? `通关日期：${r.date}` : '',
          commentPreview ? `评语：${commentPreview}` : '',
        ].filter(Boolean).join('\n');
        return `
          <article class="poster-card" data-pvn="${esc(r.vn)}" data-open-vn="${esc(r.vn)}" data-open-title="${esc(display)}" title="${esc(tooltip)}">
            <div class="poster-media loading">
              <img data-src="${esc(r.image || '')}" data-title="${esc(display)}" data-id="${esc(r.vn)}" alt="${esc(display)}" loading="lazy" />
              <div class="poster-scrim"></div>
              <div class="poster-overlay-top">
                <span class="score-pill ${ratingTier(r.score != null ? r.score * 10 : null)}">${r.score != null ? `★ ${r.score}` : '已玩'}</span>
                ${r.rating != null ? `<span class="score-pill" style="opacity:.92">VNDB ${fmtRating(r.rating)}</span>` : '<span></span>'}
              </div>
              <div class="poster-badges-bottom">${routeTags}</div>
              <div class="poster-quick-bar has-state">
                <button type="button" class="mini-action" data-pop-vn="${esc(r.vn)}" data-pop-title="${esc(display)}" title="在顶部新标签页打开详情">＋</button>
                <button type="button" class="mini-action is-played" data-edit-vn="${esc(r.vn)}" title="编辑个人评分与笔记">✎</button>
              </div>
            </div>
            <div class="poster-body">
              <div class="poster-title">${esc(display)}</div>
              ${commentPreview ? `<div class="played-grid-comment">${esc(commentPreview)}</div>` : ''}
              <div class="poster-meta">
                <span>${esc(r.date || r.vn)}</span>
                <button type="button" class="played-grid-edit" data-edit-vn="${esc(r.vn)}">编辑</button>
              </div>
            </div>
          </article>`;
      }).join('');
      hydrateImages(container);
      return;
    }

    container.className = 'list-stack';
    container.innerHTML = list.map((r) => {
      const display = r.zhTitle || r.title || r.vn;
      return `
        <article class="played-card" data-pvn="${esc(r.vn)}">
          <div class="played-cover loading" data-open-vn="${esc(r.vn)}" title="查看作品详情（Ctrl+点击新窗口打开）">
            <img data-src="${esc(r.image || '')}" data-title="${esc(display)}" data-id="${esc(r.vn)}" loading="lazy" />
          </div>
          <div style="min-width:0">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <a href="#/vn/${esc(r.vn)}" style="font-size:16px;font-weight:800" class="played-link">${esc(display)}</a>
              <span class="chip">${esc(r.vn)}</span>
              ${r.date ? `<span class="chip">通关 ${esc(r.date)}</span>` : ''}
              ${r.rating != null ? `<span class="chip">VNDB ${fmtRating(r.rating)}${r.votecount ? ` · ${r.votecount.toLocaleString()}票` : ''}</span>` : ''}
            </div>
            ${r.title && r.title !== display ? `<div style="font-size:12px;color:var(--text-3);margin-top:2px">${esc(r.title)}</div>` : ''}
            ${(r.routes || []).length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">${r.routes.map((rt) => `<span class="chip active">${esc(rt)}</span>`).join('')}</div>` : ''}
            ${(r.comments || []).length ? `<div class="played-comment">${esc(r.comments.join('\n\n'))}</div>` : ''}
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px;justify-content:space-between">
            <div class="score-pill ${ratingTier(r.score != null ? r.score * 10 : null)}" style="font-size:15px;padding:5px 11px">
              ${r.score != null ? `★ ${r.score}` : '已玩'}
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-sm" data-pop-vn="${esc(r.vn)}" data-pop-title="${esc(display)}" title="在新标签页打开作品详情">＋</button>
              <button class="btn btn-sm" data-edit-vn="${esc(r.vn)}">编辑</button>
            </div>
          </div>
        </article>`;
    }).join('');
    hydrateImages(container);
  };

  app.innerHTML = `
    <div class="container">
      <div class="section-head">
        <h2 class="section-title">游玩档案</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-primary" id="btnAddPlayed">+ 录入已玩</button>
          <button class="btn accent-soft" id="btnImportVndbPlayed">从 VNDB 导入</button>
          <label class="btn" style="cursor:pointer">导入 JSON<input type="file" id="importPlayedFile" accept=".json" hidden /></label>
          <button class="btn" id="btnExportJson">导出 JSON</button>
          <button class="btn" id="btnExportCsv">导出 CSV</button>
        </div>
      </div>

      <div class="summary-strip">
        <span>累计通关 <strong>${all.length}</strong> 部</span>
        <span class="summary-sep"></span>
        <span>个人均分 <strong>${rated.length ? avg.toFixed(2) : '—'}</strong></span>
        <span class="summary-sep"></span>
        <span>≥8.5 神作 <strong>${topCount}</strong> 部</span>
        <span style="margin-left:auto;display:flex;gap:8px;align-items:center">
          ${rated.length ? '<button type="button" class="btn btn-sm" id="btnToggleHist">评分分布 ▾</button>' : ''}
          <a class="btn btn-sm accent-soft" href="#/recommend">查看推荐 →</a>
        </span>
      </div>

      ${rated.length ? `
        <div class="panel" id="playedHistPanel" ${ui.histOpen ? '' : 'hidden'}>
          <div class="panel-head"><h3 class="panel-title">个人评分分布</h3><span style="font-size:12px;color:var(--text-3)">共 ${rated.length} 部已打分</span></div>
          <div class="histogram">
            ${bins.map((b) => `
              <div class="hist-col" title="${b.label} 分：${b.count} 部">
                <span class="hist-count">${b.count || ''}</span>
                <div class="hist-bar" style="height:${Math.max(4, Math.round((b.count / maxBin) * 76))}px"></div>
                <span class="hist-label">${b.label}</span>
              </div>`).join('')}
          </div>
        </div>` : ''}

      <div class="toolbar-card">
        <div class="toolbar-row">
          <input class="input" id="playedSearch" value="${esc(ui.keyword)}" placeholder="按作品名、路线、评语筛选…" style="flex:1;min-width:200px" />
          <select class="select" id="playedSort">
            <option value="score" ${ui.sortBy === 'score' ? 'selected' : ''}>按个人评分</option>
            <option value="date" ${ui.sortBy === 'date' ? 'selected' : ''}>按通关日期</option>
            <option value="title" ${ui.sortBy === 'title' ? 'selected' : ''}>按标题</option>
          </select>
          <button type="button" class="btn" id="playedSortDir" title="切换降序 / 升序">${ui.sortDir === 'asc' ? '↑ 升序' : '↓ 降序'}</button>
          <div class="segmented" id="playedViewSeg" title="切换列表或九宫格海报墙">
            <button type="button" class="${ui.viewMode === 'list' ? 'active' : ''}" data-pv="list">列表</button>
            <button type="button" class="${ui.viewMode === 'grid' ? 'active' : ''}" data-pv="grid">九宫格</button>
          </div>
        </div>
      </div>

      <div class="list-stack" id="playedList"></div>
    </div>`;

  const listEl = app.querySelector('#playedList');
  renderList(listEl);
  if (keepState && savedScroll > 0) {
    requestAnimationFrame(() => { app.scrollTop = savedScroll; });
  }

  app.querySelector('#btnToggleHist')?.addEventListener('click', () => {
    const p = app.querySelector('#playedHistPanel');
    if (p) {
      p.hidden = !p.hidden;
      ui.histOpen = !p.hidden;
    }
  });
  app.querySelector('#playedSearch').addEventListener('input', (e) => { ui.keyword = e.target.value; renderList(listEl); });
  app.querySelector('#playedSort').addEventListener('change', (e) => {
    ui.sortBy = e.target.value;
    writeSavedPlayedSort(ui.sortBy);
    renderList(listEl);
  });
  app.querySelector('#playedSortDir').addEventListener('click', (e) => {
    ui.sortDir = ui.sortDir === 'asc' ? 'desc' : 'asc';
    writeSavedPlayedDir(ui.sortDir);
    e.currentTarget.textContent = ui.sortDir === 'asc' ? '↑ 升序' : '↓ 降序';
    renderList(listEl);
  });
  app.querySelectorAll('#playedViewSeg button').forEach((b) => {
    b.addEventListener('click', () => {
      ui.viewMode = b.dataset.pv === 'grid' ? 'grid' : 'list';
      writeSavedPlayedView(ui.viewMode);
      app.querySelectorAll('#playedViewSeg button').forEach((x) => x.classList.toggle('active', x.dataset.pv === ui.viewMode));
      renderList(listEl);
    });
  });
  app.querySelector('#btnAddPlayed').addEventListener('click', () => openQuickAddPlayedModal(() => renderPlayed(app, { keepState: true })));
  app.querySelector('#btnImportVndbPlayed')?.addEventListener('click', () => openVndbImportModal(() => renderPlayed(app, { keepState: true })));

  app.querySelector('#btnExportJson').addEventListener('click', async () => {
    try {
      const doc = await api.get('/api/played/export');
      const d = new Date().toISOString().slice(0, 10);
      downloadText(`vndb-played-${d}.json`, JSON.stringify(doc, null, 2));
      toast('已导出游玩档案 JSON', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  app.querySelector('#btnExportCsv').addEventListener('click', () => {
    const header = ['VN编号', '中文标题', '原名', '个人评分', '通关日期', 'VNDB评分', '路线', '评语'];
    const csvCell = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const rows = [header.map(csvCell).join(',')];
    for (const r of all) {
      rows.push([
        r.vn, r.zhTitle || '', r.title || '', r.score ?? '', r.date || '',
        r.rating != null ? fmtRating(r.rating) : '', (r.routes || []).join(' / '), (r.comments || []).join(' | '),
      ].map(csvCell).join(','));
    }
    const d = new Date().toISOString().slice(0, 10);
    // 加 UTF-8 BOM 让 Excel 双击直接正常显示中文
    downloadText(`vndb-played-${d}.csv`, '\uFEFF' + rows.join('\r\n'), 'text/csv;charset=utf-8');
    toast('已导出 Excel 兼容 CSV 表格', 'ok');
  });

  app.querySelector('#importPlayedFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await api.post('/api/played/import', { ...parsed, mode: 'merge' });
      await refreshPersonalMaps();
      toast(`导入完成：新增 ${res.added} 条，更新 ${res.changed} 条`, 'ok');
      renderPlayed(app, { keepState: true });
    } catch (err) { toast('导入失败：' + err.message, 'err'); }
    finally { e.target.value = ''; }
  });

  listEl.addEventListener('click', (e) => {
    const pop = e.target.closest('[data-pop-vn]');
    if (pop) {
      e.preventDefault();
      e.stopPropagation();
      desktopHost.openTab(`#/vn/${pop.dataset.popVn}`, pop.dataset.popTitle);
      return;
    }
    const edit = e.target.closest('[data-edit-vn]');
    if (edit) {
      e.preventDefault();
      e.stopPropagation();
      const rec = all.find((x) => x.vn === edit.dataset.editVn);
      if (rec) openPlayedModal({ vn: rec.vn, title: rec.zhTitle || rec.title, existing: rec, onSaved: () => renderPlayed(app, { keepState: true }) });
      return;
    }
    if (e.target.closest('a[href]')) return;
    const cover = e.target.closest('[data-open-vn]');
    if (cover) {
      const href = `#/vn/${cover.dataset.openVn}`;
      const title = cover.dataset.openTitle || '';
      if (e.ctrlKey || e.metaKey || e.shiftKey) desktopHost.openTab(href, title);
      else desktopHost.navigate(href, app);
    }
  });
  listEl.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const cover = e.target.closest('[data-open-vn]');
    if (!cover) return;
    e.preventDefault();
    desktopHost.openTab(`#/vn/${cover.dataset.openVn}`, cover.dataset.openTitle || '', { background: true });
  });
}

/* ==========================================================================
   2. 我的收藏夹 (#/favorites)
   ========================================================================== */
export async function renderFavorites(app, { keepState = false } = {}) {
  desktopHost.setTitle('我的收藏夹', app);
  const ui = favUiState.get(app) || { kw: '', favView: state.settings.viewMode === 'grid' ? 'grid' : 'list' };
  favUiState.set(app, ui);
  const savedScroll = keepState ? app.scrollTop : 0;

  if (!keepState) {
    app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入收藏夹…</span></div></div>`;
  }
  const data = await api.get('/api/favorites');
  const records = data.records || [];

  const draw = (box) => {
    const q = ui.kw.trim().toLowerCase();
    const list = records.filter((r) => !q || [r.vn, r.zhTitle, r.title, r.original, r.note].filter(Boolean).join(' ').toLowerCase().includes(q));
    if (!list.length) {
      box.className = '';
      box.innerHTML = `<div class="empty-state"><h3>${records.length ? '没有匹配的收藏' : '收藏夹还是空的'}</h3><p>逛作品发现或详情页时点「☆ 加入收藏」，或点击右上角「导入收藏 JSON」从旧版导入。</p></div>`;
      return;
    }
    if (ui.favView === 'grid') {
      box.className = 'poster-grid';
      box.innerHTML = list.map((r) => {
        const title = r.zhTitle || r.title || r.vn;
        const extra = r.note ? `<div style="font-size:11.5px;color:var(--accent);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.note)}">📝 ${esc(r.note)}</div>` : '';
        return posterCard({
          id: r.vn,
          title: { display: title, original: r.original || r.title || '' },
          released: r.released,
          rating: r.rating,
          votecount: r.votecount,
          image: r.image ? { url: r.image, thumbnail: r.image } : null,
          developers: (r.developers || []).map((name) => ({ name })),
        }, { extraHtml: extra });
      }).join('');
      wireCardContainer(box, { onMutated: () => renderFavorites(app, { keepState: true }) });
      return;
    }
    box.className = 'list-stack';
    box.innerHTML = list.map((r) => {
      const title = r.zhTitle || r.title || r.vn;
      return `
        <article class="played-card">
          <div class="played-cover loading" data-go="#/vn/${esc(r.vn)}">
            <img data-src="${esc(r.image || '')}" data-title="${esc(title)}" data-id="${esc(r.vn)}" loading="lazy" />
          </div>
          <div style="min-width:0">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <a href="#/vn/${esc(r.vn)}" style="font-size:16px;font-weight:800">${esc(title)}</a>
              <span class="chip">${esc(r.vn)}</span>
              ${r.rating != null ? `<span class="score-pill ${ratingTier(r.rating)}">★ ${fmtRating(r.rating)}${r.votecount ? `<span class="score-votes">· ${r.votecount.toLocaleString()}票</span>` : ''}</span>` : ''}
              ${r.released ? `<span class="chip">${esc(r.released)}</span>` : ''}
            </div>
            ${r.original && r.original !== title ? `<div style="font-size:12px;color:var(--text-3);margin-top:2px">${esc(r.original)}</div>` : ''}
            ${r.note ? `<div class="played-comment">${esc(r.note)}</div>` : '<div style="font-size:12.5px;color:var(--text-3);margin-top:8px">暂无备注</div>'}
          </div>
          <div style="display:flex;flex-direction:column;gap:6px;align-items:flex-end;justify-content:center">
            <button class="btn btn-sm btn-primary" data-fav-play="${esc(r.vn)}" data-fav-title="${esc(title)}">✓ 标记已玩</button>
            <button class="btn btn-sm" data-fav-note="${esc(r.vn)}">写备注</button>
            <div style="display:flex;gap:5px">
              <button class="btn btn-sm" data-fav-pop="#/vn/${esc(r.vn)}" data-fav-title="${esc(title)}" title="在新标签页打开">＋</button>
              <button class="btn btn-sm btn-danger" data-fav-del="${esc(r.vn)}">移出</button>
            </div>
          </div>
        </article>`;
    }).join('');
    hydrateImages(box);
  };

  app.innerHTML = `
    <div class="container">
      <div class="section-head">
        <div>
          <h2 class="section-title">我的收藏夹 (${records.length})</h2>
          <div class="section-sub">想玩的作品愿望单，支持导入/导出收藏 JSON（跳过已有收藏），与游玩档案互不干扰</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <div class="segmented" id="favViewSeg">
            <button type="button" class="${ui.favView === 'list' ? 'active' : ''}" data-fv="list">列表</button>
            <button type="button" class="${ui.favView === 'grid' ? 'active' : ''}" data-fv="grid">海报</button>
          </div>
          <button class="btn accent-soft" id="btnImportVndbFav">从 VNDB 导入</button>
          <label class="btn btn-primary" style="cursor:pointer">导入收藏 JSON<input type="file" id="importFavFile" accept=".json" hidden /></label>
          <button class="btn" id="btnFavExport">导出收藏 JSON</button>
        </div>
      </div>
      <div class="toolbar-card">
        <div class="toolbar-row">
          <input class="input" id="favSearch" value="${esc(ui.kw)}" placeholder="按作品名或备注筛选收藏夹…" style="flex:1" />
        </div>
      </div>
      <div class="list-stack" id="favList"></div>
    </div>`;

  const box = app.querySelector('#favList');
  draw(box);
  if (keepState && savedScroll > 0) {
    requestAnimationFrame(() => { app.scrollTop = savedScroll; });
  }
  app.querySelector('#favSearch').addEventListener('input', (e) => { ui.kw = e.target.value; draw(box); });
  app.querySelectorAll('#favViewSeg button').forEach((b) => {
    b.addEventListener('click', () => {
      ui.favView = b.dataset.fv;
      app.querySelectorAll('#favViewSeg button').forEach((x) => x.classList.toggle('active', x.dataset.fv === ui.favView));
      draw(box);
    });
  });
  app.querySelector('#btnImportVndbFav')?.addEventListener('click', () => openVndbImportModal(() => renderFavorites(app, { keepState: true })));
  app.querySelector('#btnFavExport').addEventListener('click', () => {
    downloadText(`vndb-favorites-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({
      format: 'vndb-favorites-v1',
      exportedAt: new Date().toISOString(),
      records: records.map((r) => ({ vn: r.vn, note: r.note || '', title: r.title || null, zhTitle: r.zhTitle || null })),
    }, null, 2));
    toast('已导出收藏夹 JSON', 'ok');
  });
  app.querySelector('#importFavFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const res = await api.post('/api/favorites/import', parsed);
      await refreshPersonalMaps();
      toast(`导入完成：新增 ${res.added} 部，跳过已有 ${res.skipped} 部${res.invalid ? `，忽略无效 ${res.invalid} 条` : ''}`, 'ok', 4000);
      renderFavorites(app, { keepState: true });
    } catch (err) {
      toast('导入收藏失败：' + err.message, 'err');
    } finally {
      e.target.value = '';
    }
  });

  box.addEventListener('click', async (e) => {
    const go = e.target.closest('[data-go]');
    if (go) { if (e.ctrlKey || e.metaKey) desktopHost.openTab(go.dataset.go); else desktopHost.navigate(go.dataset.go, app); return; }
    const pop = e.target.closest('[data-fav-pop]');
    if (pop) { desktopHost.openTab(pop.dataset.favPop, pop.dataset.favTitle); return; }
    const play = e.target.closest('[data-fav-play]');
    if (play) { openPlayedModal({ vn: play.dataset.favPlay, title: play.dataset.favTitle, onSaved: () => renderFavorites(app, { keepState: true }) }); return; }
    const note = e.target.closest('[data-fav-note]');
    if (note) {
      const rec = records.find((x) => x.vn === note.dataset.favNote);
      if (rec) openFavoriteNoteModal(rec, () => renderFavorites(app, { keepState: true }));
      return;
    }
    const del = e.target.closest('[data-fav-del]');
    if (del) {
      try {
        await api.post('/api/favorites/remove', { vn: del.dataset.favDel });
        await refreshPersonalMaps();
        toast('已移出收藏夹', 'info');
        renderFavorites(app, { keepState: true });
      } catch (err) { toast(err.message, 'err'); }
    }
  });
}

/* ==========================================================================
   3. 为我推荐 (#/recommend)
   ========================================================================== */
export async function renderRecommend(app, query, { keepScroll = false } = {}) {
  const savedScroll = keepScroll ? app.scrollTop : 0;
  desktopHost.setTitle('为我推荐', app);
  const diversity = Number(query.diversity ?? 0.72);
  const minVotes = Number(query.minVotes ?? 40);
  const ero = query.ero || 'any';
  const batch = Number(query.batch ?? 0);

  if (!keepScroll) {
    app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在根据你的游玩评分计算口味画像与 MMR 多样性推荐…</span></div></div>`;
  }

  let data;
  try {
    const qs = new URLSearchParams({ n: '24', diversity: String(diversity), minVotes: String(minVotes), ero, batch: String(batch) });
    data = await api.get('/api/recommend?' + qs.toString());
  } catch (err) {
    app.innerHTML = `<div class="container"><div class="empty-state"><h3>推荐计算失败</h3><p>${esc(err.message)}</p></div></div>`;
    return;
  }

  const prof = data.profile || {};
  const items = data.items || [];
  const go = (patch) => {
    const next = { diversity, minVotes, ero, batch: 0, ...patch };
    desktopHost.navigate('#/recommend?' + new URLSearchParams(next).toString(), app);
  };

  app.innerHTML = `
    <div class="container">
      <div class="section-head">
        <div>
          <h2 class="section-title">为我推荐 · 专属口味引擎</h2>
          <div class="section-sub">基于你已评分的 ${prof.n || 0} 部作品（均分 ${prof.mean ?? '—'}），纯本地数学 + MMR 多样性重排</div>
        </div>
        <div style="display:flex;gap:8px">
          <button class="btn accent-soft" id="recoPopPlayed">＋ 新标签对照游玩档案</button>
          <button class="btn btn-primary" id="recoNextBatch" ${!data.meta?.hasMore ? 'disabled' : ''}>换一批推荐 ↻</button>
        </div>
      </div>

      ${!prof.n ? `
        <div class="empty-state">
          <h3>还没有足够的评分数据</h3>
          <p>先在「游玩档案」录入几部你玩过并打过分的作品，系统就会立刻算出你的专属口味画像与推荐片单！</p>
          <a class="btn btn-primary" href="#/played" style="margin-top:12px">前往游玩档案录入 →</a>
        </div>` : `
        <div class="panel">
          <div class="panel-head"><h3 class="panel-title">你的口味基因画像</h3><span style="font-size:12px;color:var(--text-3)">高分拉近特征 · 低分推开特征</span></div>
          <div class="taste-grid">
            <div>
              <div style="font-size:12.5px;font-weight:700;color:var(--emerald);margin-bottom:10px">▲ 偏好正向特征</div>
              ${(prof.topPositive || []).slice(0, 8).map((d) => `
                <div class="bar-row">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(d.label)}">${esc(d.label)}</span>
                  <div class="bar-track"><div class="bar-fill pos" style="width:${Math.round(d.strength * 100)}%"></div></div>
                  <span style="text-align:right;color:var(--text-3)">+${d.weight}</span>
                </div>`).join('')}
            </div>
            <div>
              <div style="font-size:12.5px;font-weight:700;color:var(--rose);margin-bottom:10px">▼ 避雷负向特征</div>
              ${(prof.topNegative || []).slice(0, 8).map((d) => `
                <div class="bar-row">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(d.label)}">${esc(d.label)}</span>
                  <div class="bar-track"><div class="bar-fill neg" style="width:${Math.round(d.strength * 100)}%"></div></div>
                  <span style="text-align:right;color:var(--text-3)">${d.weight}</span>
                </div>`).join('')}
            </div>
          </div>
        </div>

        <div class="toolbar-card">
          <div class="toolbar-row">
            <div class="field">
              <label>相似度 vs 多样性（MMR λ = ${diversity}）</label>
              <input type="range" id="recoDiv" min="0.2" max="1" step="0.05" value="${diversity}" style="width:180px" />
            </div>
            <div class="field">
              <label>最低票数门槛</label>
              <input type="number" class="input" id="recoVotes" value="${minVotes}" min="0" style="width:100px" />
            </div>
            <div class="field">
              <label>内容过滤</label>
              <select class="select" id="recoEro">
                <option value="any" ${ero === 'any' ? 'selected' : ''}>全部</option>
                <option value="no" ${ero === 'no' ? 'selected' : ''}>仅无性内容</option>
                <option value="only" ${ero === 'only' ? 'selected' : ''}>仅含成人内容</option>
              </select>
            </div>
            <button class="btn btn-primary" id="recoApply" style="margin-top:16px">重新推荐</button>
          </div>
        </div>

        <div class="poster-grid" id="recoGrid">
          ${items.map((p) => {
            const simPct = Math.min(99, Math.max(1, Math.round((p.similarity || 0) * 100)));
            const becauseTitle = p.because ? (p.because.zhTitles?.[0] || p.because.title) : '';
            const extra = `
              <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">
                <span class="chip emerald" style="font-size:10.5px;padding:1px 6px">契合 ${simPct}%</span>
                ${(p.matchedTags || []).slice(0, 2).map((t) => `<span class="chip" style="font-size:10.5px;padding:1px 6px">${esc(t.label)}</span>`).join('')}
              </div>
              ${becauseTitle ? `<div style="font-size:11px;color:var(--text-3);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="因为你玩过 ${esc(becauseTitle)}">像：${esc(becauseTitle)}</div>` : ''}`;
            return posterCard({
              id: p.id,
              title: { display: p.zhTitles?.[0] || p.title, original: p.title },
              released: p.released,
              rating: p.rating,
              votecount: p.votecount,
              image: p.image ? { url: p.image, thumbnail: p.image } : null,
              developers: (p.developers || []).map((name) => ({ name })),
            }, { extraHtml: extra });
          }).join('')}
        </div>`}
    </div>`;

  app.querySelector('#recoPopPlayed')?.addEventListener('click', () => desktopHost.openTab('#/played', '游玩档案', { reuseExisting: true }));
  app.querySelector('#recoNextBatch')?.addEventListener('click', () => go({ batch: batch + 1 }));
  app.querySelector('#recoApply')?.addEventListener('click', () => {
    go({
      diversity: app.querySelector('#recoDiv').value,
      minVotes: app.querySelector('#recoVotes').value,
      ero: app.querySelector('#recoEro').value,
      batch: 0,
    });
  });
  wireCardContainer(app, { onMutated: () => renderRecommend(app, query, { keepScroll: true }) });
  if (keepScroll && savedScroll > 0) requestAnimationFrame(() => { app.scrollTop = savedScroll; });
}

/* ==========================================================================
   4. 资料库系列：标签、制作方、角色、发售版本、属性
   ========================================================================== */
export async function renderTags(app, query) {
  const q = query.q || '';
  const category = query.category || '';
  const page = Math.max(1, Number(query.page) || 1);
  desktopHost.setTitle('作品标签库', app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入标签库…</span></div></div>`;

  const data = await api.post('/api/tags', { q, category: category || undefined, page, results: 60, count: true });
  app.innerHTML = `
    <div class="container">
      <div class="section-head"><div><h2 class="section-title">作品标签库</h2><div class="section-sub">支持按中文译名、英文原名或标签编号（如 g505）查找</div></div></div>
      <form class="toolbar-card" id="tagForm">
        <div class="toolbar-row">
          <input class="input" name="q" value="${esc(q)}" placeholder="搜索中文标签名（如 悬疑 / 纯爱 / 轮回）或英文原名…" style="flex:1" />
          <select class="select" name="category">
            <option value="">全部分类</option>
            <option value="cont" ${category === 'cont' ? 'selected' : ''}>内容题材</option>
            <option value="tech" ${category === 'tech' ? 'selected' : ''}>技术机制</option>
            <option value="ero" ${category === 'ero' ? 'selected' : ''}>性内容</option>
          </select>
          <button class="btn btn-primary" type="submit">搜索标签</button>
        </div>
      </form>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px">
        ${(data.items || []).map((t) => `
          <a class="panel" href="#/tag/${esc(t.id)}" style="margin:0;padding:13px 15px;display:flex;flex-direction:column;gap:4px">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
              <strong style="font-size:14px"${aiTermAttr('tag', t.original, t.nameSource !== 'original')}>${esc(t.name)}</strong>
              <span class="chip">${t.vnCount != null ? t.vnCount.toLocaleString() : '—'}</span>
            </div>
            <div style="font-size:11.5px;color:var(--text-3)">${esc(t.original)} · ${esc(t.id)}</div>
          </a>`).join('')}
      </div>
      ${renderPagerHtml({ page, totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 60)) : null, more: !!data.more })}
    </div>`;

  app.querySelector('#tagForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    desktopHost.navigate('#/tags?' + new URLSearchParams({ q: fd.get('q'), category: fd.get('category'), page: '1' }), app);
  });
  wirePager(app, {
    totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 60)) : null,
    onGo: (p) => desktopHost.navigate('#/tags?' + new URLSearchParams({ q, category, page: String(p) }), app),
  });
  hydrateAiTerms(app);
}

export async function renderTagDetail(app, id) {
  desktopHost.setTitle(`标签 ${id}`, app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入标签详情…</span></div></div>`;
  const tag = await api.get('/api/tag/' + encodeURIComponent(id));
  desktopHost.setTitle(`标签 · ${tag.name}`, app);
  app.innerHTML = `
    <div class="container">
      <div class="panel">
        <div class="panel-head">
          <div>
            <h2 class="section-title"${aiTermAttr('tag', tag.original, tag.nameSource !== 'original')}>${esc(tag.name)}</h2>
            <div class="section-sub">${esc(tag.original)} · ${esc(tag.id)} · ${tag.vnCount?.toLocaleString() || 0} 部作品</div>
          </div>
          <a class="btn btn-primary" href="#/vn?scope=vndb&tag=${esc(tag.id)}">在发现页筛选此标签 →</a>
        </div>
        ${tag.definition ? `<p style="margin:0 0 10px;color:var(--emerald);font-weight:600">${esc(tag.definition)}</p>` : ''}
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
          <span class="chip" data-reading-status hidden></span>
          <button type="button" class="btn btn-sm" data-reading-toggle hidden>查看原文</button>
          <button type="button" class="btn btn-sm" data-reading-retry hidden>重试翻译</button>
        </div>
        <div class="prose" data-reading-body>${renderVndbText(tag.description || tag.descriptionOriginal || '')}</div>
      </div>
      <div class="section-head"><h3 class="section-title">该标签下高分作品</h3></div>
      <div class="poster-grid">${(tag.vns || []).map((vn) => posterCard(vn)).join('')}</div>
    </div>`;
  attachReadingDescription(app, tag);
  wireCardContainer(app, { onMutated: () => renderTagDetail(app, id) });
}

export async function renderProducers(app, query) {
  const q = query.q || '';
  const page = Math.max(1, Number(query.page) || 1);
  desktopHost.setTitle('制作社团', app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入制作社团…</span></div></div>`;
  const data = await api.post('/api/producers', { q, page, results: 30, count: true });
  app.innerHTML = `
    <div class="container">
      <div class="section-head"><div><h2 class="section-title">制作社团 / 开发商</h2></div></div>
      <form class="toolbar-card" id="prodForm">
        <div class="toolbar-row">
          <input class="input" name="q" value="${esc(q)}" placeholder="搜索会社名称（如 Key / Nitroplus / Type-Moon / Yuzusoft）…" style="flex:1" />
          <button class="btn btn-primary" type="submit">搜索</button>
        </div>
      </form>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px">
        ${(data.items || []).map((p) => `
          <a class="panel" href="#/producer/${esc(p.id)}" style="margin:0;padding:14px 16px">
            <div style="font-weight:800;font-size:15px">${esc(p.name)}</div>
            <div style="font-size:12px;color:var(--text-3);margin-top:3px">${esc(p.original || p.id)} · ${esc(p.type || '')} · ${esc(p.lang?.label || '')}</div>
          </a>`).join('')}
      </div>
      ${renderPagerHtml({ page, totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 30)) : null, more: !!data.more })}
    </div>`;
  app.querySelector('#prodForm').addEventListener('submit', (e) => {
    e.preventDefault();
    desktopHost.navigate('#/producers?' + new URLSearchParams({ q: new FormData(e.currentTarget).get('q'), page: '1' }), app);
  });
  wirePager(app, {
    totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 30)) : null,
    onGo: (p) => desktopHost.navigate('#/producers?' + new URLSearchParams({ q, page: String(p) }), app),
  });
}

export async function renderProducerDetail(app, id) {
  desktopHost.setTitle(`制作社团 ${id}`, app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入制作社团资料…</span></div></div>`;
  const p = await api.get('/api/producer/' + encodeURIComponent(id));
  desktopHost.setTitle(p.name, app);
  app.innerHTML = `
    <div class="container">
      <div class="panel">
        <div class="panel-head">
          <div>
            <h2 class="section-title">${esc(p.name)}</h2>
            <div class="section-sub">${esc(p.original || '')} · ${esc(p.type || '')} · ${esc(p.lang?.label || '')}</div>
          </div>
        </div>
        ${(p.description || p.descriptionOriginal) ? `
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
            <span class="chip" data-reading-status hidden></span>
            <button type="button" class="btn btn-sm" data-reading-toggle hidden>查看原文</button>
            <button type="button" class="btn btn-sm" data-reading-retry hidden>重试翻译</button>
          </div>
          <div class="prose" data-reading-body>${renderVndbText(p.description || p.descriptionOriginal || '')}</div>` : ''}
      </div>
      <div class="section-head"><h3 class="section-title">开发作品 (${(p.vns || []).length})</h3></div>
      <div class="poster-grid">${(p.vns || []).map((vn) => posterCard(vn)).join('')}</div>
    </div>`;
  attachReadingDescription(app, p);
  wireCardContainer(app, { onMutated: () => renderProducerDetail(app, id) });
}

export async function renderCharacters(app, query) {
  const q = query.q || '';
  const page = Math.max(1, Number(query.page) || 1);
  desktopHost.setTitle('登场角色', app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入角色图鉴…</span></div></div>`;
  const data = await api.post('/api/characters', { q, page, results: 24, count: true });
  app.innerHTML = `
    <div class="container">
      <div class="section-head"><div><h2 class="section-title">登场角色图鉴</h2></div></div>
      <form class="toolbar-card" id="charForm">
        <div class="toolbar-row">
          <input class="input" name="q" value="${esc(q)}" placeholder="输入角色日文原名或罗马音搜索…" style="flex:1" />
          <button class="btn btn-primary" type="submit">搜索角色</button>
        </div>
      </form>
      <div class="char-grid">
        ${(data.items || []).map((c) => `
          <a class="char-card" href="#/character/${esc(c.id)}">
            <div class="char-avatar loading"><img data-src="${esc(c.image?.url || '')}" data-title="${esc(c.name)}" data-id="${esc(c.id)}" loading="lazy" /></div>
            <div style="min-width:0">
              <div style="font-weight:700;font-size:14px">${esc(c.name)}</div>
              <div style="font-size:12px;color:var(--text-3)">${esc(c.original || c.id)}</div>
            </div>
          </a>`).join('')}
      </div>
      ${renderPagerHtml({ page, totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 24)) : null, more: !!data.more })}
    </div>`;
  hydrateImages(app);
  app.querySelector('#charForm').addEventListener('submit', (e) => {
    e.preventDefault();
    desktopHost.navigate('#/characters?' + new URLSearchParams({ q: new FormData(e.currentTarget).get('q'), page: '1' }), app);
  });
  wirePager(app, {
    totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 24)) : null,
    onGo: (p) => desktopHost.navigate('#/characters?' + new URLSearchParams({ q, page: String(p) }), app),
  });
}

export async function renderCharacterDetail(app, id) {
  desktopHost.setTitle(`角色 ${id}`, app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入角色详情…</span></div></div>`;
  const c = await api.get('/api/character/' + encodeURIComponent(id));
  desktopHost.setTitle(c.name, app);
  app.innerHTML = `
    <div class="container">
      <div class="panel" style="display:grid;grid-template-columns:180px minmax(0,1fr);gap:24px;align-items:start">
        <div class="detail-cover loading" id="charPic" style="aspect-ratio:3/4">
          <img data-src="${esc(c.image?.url || '')}" data-title="${esc(c.name)}" data-id="${esc(c.id)}" />
        </div>
        <div>
          <h2 class="detail-title" style="font-size:26px">${esc(c.name)}</h2>
          <div class="detail-orig">${esc(c.original || '')}</div>
          <div style="display:flex;flex-wrap:wrap;gap:7px;margin-bottom:14px">
            ${c.sex ? `<span class="chip">性别：${esc(c.sex)}</span>` : ''}
            ${c.bloodType ? `<span class="chip">血型：${esc(c.bloodType)}</span>` : ''}
            ${c.age != null ? `<span class="chip">年龄：${esc(c.age)}</span>` : ''}
            ${c.height != null ? `<span class="chip">身高：${esc(c.height)}cm</span>` : ''}
            ${c.birthday ? `<span class="chip">生日：${c.birthday[0] || '?'}月${c.birthday[1] || '?'}日</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
            <span class="chip" data-reading-status hidden></span>
            <button type="button" class="btn btn-sm" data-reading-toggle hidden>查看原文</button>
            <button type="button" class="btn btn-sm" data-reading-retry hidden>重试翻译</button>
          </div>
          <div class="prose" data-reading-body>${renderVndbText(c.description || c.descriptionOriginal || '')}</div>
        </div>
      </div>
      ${(c.vns || []).length ? `
        <div class="panel">
          <div class="panel-head"><h3 class="panel-title">登场作品</h3></div>
          <div style="display:flex;flex-wrap:wrap;gap:8px">
            ${c.vns.map((v) => `<a class="chip clickable" href="#/vn/${esc(v.id)}">${esc(v.title?.display || v.id)} (${esc(v.role)})</a>`).join('')}
          </div>
        </div>` : ''}
    </div>`;
  attachReadingDescription(app, c);
  hydrateImages(app);
  app.querySelector('#charPic')?.addEventListener('click', () => {
    if (c.image?.url) openLightbox([{ url: c.image.url, caption: c.name }], 0);
  });
}

export async function renderReleases(app, query) {
  const q = query.q || '';
  const page = Math.max(1, Number(query.page) || 1);
  desktopHost.setTitle('发售版本', app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入发售版本…</span></div></div>`;
  const data = await api.post('/api/releases', { q, page, results: 24, count: true });
  app.innerHTML = `
    <div class="container">
      <div class="section-head"><div><h2 class="section-title">发售版本</h2></div></div>
      <form class="toolbar-card" id="relForm">
        <div class="toolbar-row">
          <input class="input" name="q" value="${esc(q)}" placeholder="搜索版本名称…" style="flex:1" />
          <button class="btn btn-primary" type="submit">搜索</button>
        </div>
      </form>
      <div class="list-stack">
        ${(data.items || []).map((r) => `
          <div class="list-card" style="grid-template-columns:100px minmax(0,1fr) auto;cursor:default">
            <div style="font-family:var(--mono);font-size:12.5px;color:var(--text-2)">${esc(r.released || '未定')}</div>
            <div class="list-info">
              <div class="list-title" style="font-size:14.5px"${aiTermAttr('title', r.title?.display || '', r.title?.titleSource === 'ai')}>${esc(r.title?.display || r.id)}</div>
              <div class="list-chips" style="margin-top:6px">
                ${(r.vns || []).map((v) => `<a class="chip clickable active" href="#/vn/${esc(v.id)}">${esc(v.title?.display || v.id)}</a>`).join('')}
                ${(r.languages || []).map((l) => `<span class="chip">${esc(l.label)}</span>`).join('')}
                ${(r.platforms || []).map((p) => `<span class="chip">${esc(p.label)}</span>`).join('')}
              </div>
            </div>
            <div style="font-size:12px;color:var(--text-3)">${r.minAge != null ? (r.minAge === 0 ? '全年龄' : r.minAge + '+') : ''}</div>
          </div>`).join('')}
      </div>
      ${renderPagerHtml({ page, totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 24)) : null, more: !!data.more })}
    </div>`;
  app.querySelector('#relForm').addEventListener('submit', (e) => {
    e.preventDefault();
    desktopHost.navigate('#/releases?' + new URLSearchParams({ q: new FormData(e.currentTarget).get('q'), page: '1' }), app);
  });
  wirePager(app, {
    totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 24)) : null,
    onGo: (p) => desktopHost.navigate('#/releases?' + new URLSearchParams({ q, page: String(p) }), app),
  });
  hydrateAiTerms(app);
}

export async function renderTraits(app, query) {
  const q = query.q || '';
  const page = Math.max(1, Number(query.page) || 1);
  desktopHost.setTitle('角色属性', app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入角色属性…</span></div></div>`;
  const data = await api.post('/api/traits', { q, page, results: 60, count: true });
  app.innerHTML = `
    <div class="container">
      <div class="section-head"><div><h2 class="section-title">角色属性库</h2></div></div>
      <form class="toolbar-card" id="trForm">
        <div class="toolbar-row">
          <input class="input" name="q" value="${esc(q)}" placeholder="搜索英文属性名（如 Tsundere / Long Hair）…" style="flex:1" />
          <button class="btn btn-primary" type="submit">搜索</button>
        </div>
      </form>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px">
        ${(data.items || []).map((t) => `
          <a class="panel" href="#/trait/${esc(t.id)}" style="margin:0;padding:13px 15px">
            <div style="display:flex;justify-content:space-between;gap:6px"><strong${aiTermAttr('trait', t.original, t.nameSource !== 'original')}>${esc(t.name)}</strong><span class="chip">${t.charCount ?? ''}</span></div>
            <div style="font-size:11.5px;color:var(--text-3);margin-top:3px"><span${aiTermAttr('trait', t.groupName || '')}>${esc(t.groupName || '')}</span> · ${esc(t.original)}</div>
          </a>`).join('')}
      </div>
      ${renderPagerHtml({ page, totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 60)) : null, more: !!data.more })}
    </div>`;
  app.querySelector('#trForm').addEventListener('submit', (e) => {
    e.preventDefault();
    desktopHost.navigate('#/traits?' + new URLSearchParams({ q: new FormData(e.currentTarget).get('q'), page: '1' }), app);
  });
  wirePager(app, {
    totalPages: data.count != null ? Math.max(1, Math.ceil(data.count / 60)) : null,
    onGo: (p) => desktopHost.navigate('#/traits?' + new URLSearchParams({ q, page: String(p) }), app),
  });
  hydrateAiTerms(app);
}

export async function renderTraitDetail(app, id) {
  desktopHost.setTitle(`角色属性 ${id}`, app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在载入属性详情…</span></div></div>`;
  const t = await api.get('/api/trait/' + encodeURIComponent(id));
  desktopHost.setTitle(`属性 · ${t.name}`, app);
  app.innerHTML = `
    <div class="container">
      <div class="panel">
        <h2 class="section-title"${aiTermAttr('trait', t.original, t.nameSource !== 'original')}>${esc(t.name)}</h2>
        <div class="section-sub" style="margin-bottom:10px">${esc(t.original)} · <span${aiTermAttr('trait', t.groupName || '')}>${esc(t.groupName || '')}</span></div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
          <span class="chip" data-reading-status hidden></span>
          <button type="button" class="btn btn-sm" data-reading-toggle hidden>查看原文</button>
          <button type="button" class="btn btn-sm" data-reading-retry hidden>重试翻译</button>
        </div>
        <div class="prose" data-reading-body>${renderVndbText(t.description || t.descriptionOriginal || '')}</div>
      </div>
      <div class="section-head"><h3 class="section-title">拥有该属性的角色</h3></div>
      <div class="char-grid">
        ${(t.characters || []).map((c) => `
          <a class="char-card" href="#/character/${esc(c.id)}">
            <div class="char-avatar loading"><img data-src="${esc(c.image?.url || '')}" data-title="${esc(c.name)}" data-id="${esc(c.id)}" /></div>
            <div><div style="font-weight:700">${esc(c.name)}</div><div style="font-size:12px;color:var(--text-3)">${esc(c.original || '')}</div></div>
          </a>`).join('')}
      </div>
    </div>`;
  attachReadingDescription(app, t);
  hydrateImages(app);
  hydrateAiTerms(app);
}

/* ==========================================================================
   5. 整套备份与迁移 (#/transfer)
   ========================================================================== */
export async function renderTransfer(app) {
  desktopHost.setTitle('整套备份与迁移', app);
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在检查档案备份状态…</span></div></div>`;

  const [backupsRes, healthRes] = await Promise.allSettled([
    api.get('/api/played/backups'),
    api.get('/api/health'),
  ]);
  const backups = backupsRes.status === 'fulfilled' ? backupsRes.value : { backups: [], recent: [] };
  const isDesktop = healthRes.status === 'fulfilled' && !!healthRes.value?.desktopMode;

  let stagedArchive = null;
  let stagedPreview = null;

  app.innerHTML = `
    <div class="container" style="max-width:920px">
      <div class="section-head">
        <h2 class="section-title">设置与备份</h2>
      </div>
      <div class="tabs-bar">
        <a class="tab-btn" href="#/settings">偏好设置</a>
        <a class="tab-btn active" href="#/transfer">整套备份与迁移</a>
      </div>

      <div class="panel">
        <div class="panel-head"><h3 class="panel-title">整套档案操作（played.json + favorites.json）</h3></div>
        ${!isDesktop ? '<p style="color:var(--amber)">提示：当前未以独立桌面模式运行，部分整套原子恢复端点仅在独立桌面模式下启用。</p>' : ''}
        <div style="display:flex;flex-wrap:wrap;gap:10px">
          <button class="btn btn-primary" id="tfExport">保存整套备份 (.vndb-archive.json)</button>
          <label class="btn" style="cursor:pointer">选择整套备份预检恢复…<input type="file" id="tfFile" accept=".json" hidden /></label>
          <label class="btn accent-soft" style="cursor:pointer">从旧版 data 目录迁入…<input type="file" id="tfDir" webkitdirectory directory multiple hidden /></label>
          <button class="btn" id="tfLatest">预检最近的自动恢复点</button>
        </div>
        <div id="tfPreviewBox" style="margin-top:16px"></div>
      </div>

      <div class="panel">
        <div class="panel-head"><h3 class="panel-title">本地快照与最近操作留痕</h3></div>
        <div class="list-stack">
          ${(backups.recent || []).slice(0, 12).map((log) => `
            <div style="display:flex;justify-content:space-between;padding:8px 12px;border-radius:9px;background:var(--surface-2);font-size:12.5px">
              <span><strong>${esc(log.op)}</strong> ${log.vn ? esc(log.vn) : ''} ${log.count != null ? `（总计 ${log.count} 条）` : ''}</span>
              <span style="color:var(--text-3);font-family:var(--mono)">${esc((log.at || '').replace('T', ' ').slice(0, 19))}</span>
            </div>`).join('') || '<div style="color:var(--text-3)">暂无操作日志</div>'}
        </div>
      </div>
    </div>`;

  const previewBox = app.querySelector('#tfPreviewBox');
  const showPreview = (archive, preview, sourceLabel) => {
    stagedArchive = archive;
    stagedPreview = preview;
    previewBox.innerHTML = `
      <div style="padding:16px;border-radius:12px;background:var(--surface-2);border:1px solid var(--border-strong)">
        <div style="font-weight:800;margin-bottom:8px">预检结果（来源：${esc(sourceLabel)}）</div>
        <div style="display:flex;flex-wrap:wrap;gap:12px;font-size:13px;margin-bottom:12px">
          <span class="chip">游玩档案：${preview.played.before} → ${preview.played.after}（+${preview.played.added} / 改${preview.played.changed} / 删${preview.played.removed}）</span>
          <span class="chip">收藏夹：${preview.favorites.before} → ${preview.favorites.after}（+${preview.favorites.added} / 改${preview.favorites.changed} / 删${preview.favorites.removed}）</span>
        </div>
        ${preview.identical
          ? '<div style="color:var(--emerald)">当前档案与备份内容完全一致，无需替换。</div>'
          : `<div style="display:flex;gap:10px">
               <button class="btn btn-danger" id="tfCommit">确认整套替换本版档案（替换前自动留恢复点）</button>
               <button class="btn" id="tfDiscard">放弃预检</button>
             </div>`}
      </div>`;
    previewBox.querySelector('#tfDiscard')?.addEventListener('click', () => { stagedArchive = null; stagedPreview = null; previewBox.innerHTML = ''; });
    previewBox.querySelector('#tfCommit')?.addEventListener('click', async () => {
      if (!confirm('确认用该整套备份替换当前游玩档案与收藏夹吗？替换前系统会自动保存当前状态作为恢复点。')) return;
      try {
        const res = await api.post('/api/played/transfer/restore', { archive: stagedArchive, token: stagedPreview.token });
        await refreshPersonalMaps();
        toast(`替换成功并核对完成！游玩 ${res.played} 条，收藏 ${res.favorites} 条`, 'ok', 4000);
        renderTransfer(app);
      } catch (err) { toast('恢复失败：' + err.message, 'err'); }
    });
  };

  app.querySelector('#tfExport')?.addEventListener('click', async () => {
    try {
      const archive = await api.get('/api/played/transfer/export');
      downloadText(`vndb-backup-${new Date().toISOString().slice(0, 10)}.vndb-archive.json`, JSON.stringify(archive, null, 2));
      toast('整套备份已保存', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });

  app.querySelector('#tfFile')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const archive = JSON.parse(await f.text());
      const preview = await api.post('/api/played/transfer/preview', { archive });
      showPreview(archive, preview, f.name);
    } catch (err) { toast('预检失败：' + err.message, 'err'); }
    finally { e.target.value = ''; }
  });

  app.querySelector('#tfDir')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    try {
      const findFile = (name) => files.find((f) => f.name.toLowerCase() === name && (f.webkitRelativePath.split('/').length <= 2));
      const playedF = findFile('played.json');
      if (!playedF) { toast('所选目录根部找不到 played.json，请选择旧版的 user-data\\data 文件夹', 'err', 4200); return; }
      const favF = findFile('favorites.json');
      const packFile = async (f) => {
        const buf = await f.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
        const sha256 = Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { sha256, data: btoa(bin) };
      };
      const archive = {
        format: 'vndb-wpf-archive',
        version: 1,
        createdAt: new Date().toISOString(),
        played: await packFile(playedF),
        favorites: favF ? await packFile(favF) : null,
      };
      const preview = await api.post('/api/played/transfer/preview', { archive });
      showPreview(archive, preview, `旧版目录（含 played.json${favF ? ' + favorites.json' : ''}）`);
    } catch (err) { toast('读取旧版目录失败：' + err.message, 'err'); }
    finally { e.target.value = ''; }
  });

  app.querySelector('#tfLatest')?.addEventListener('click', async () => {
    try {
      const archive = await api.get('/api/played/transfer/latest');
      const preview = await api.post('/api/played/transfer/preview', { archive });
      showPreview(archive, preview, '最近自动恢复点');
    } catch (err) { toast(err.message, 'err'); }
  });
}

/* ==========================================================================
   6. 偏好设置 (#/settings)
   ========================================================================== */
export async function renderSettings(app) {
  desktopHost.setTitle('偏好设置', app);
  const [health, catStatus, appVer, vndbAcc] = await Promise.all([
    api.get('/api/health').catch(() => ({})),
    api.get('/api/catalog/status').catch(() => null),
    api.get('/api/app/version').catch(() => state.appVersion),
    api.get('/api/vndb/account').catch(() => state.vndbAccount),
  ]);
  if (appVer) state.appVersion = appVer;
  if (vndbAcc) state.vndbAccount = vndbAcc;
  const upd = state.appUpdate || appVer?.lastCheck || null;
  const s = state.settings;
  const sourceLabel = (src) => {
    if (src === 'user-updated') return '云端热更新快照';
    if (src === 'bundled') return '随包内置快照';
    if (src === 'sample') return '开发精简样本';
    return '未就绪';
  };
  const fmtBytes = (n) => (typeof n === 'number' && n > 0 ? `${(n / 1048576).toFixed(1)} MB` : '—');
  const fmtDate = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
  const appVerNum = appVer?.appVersion || '1.0.0';
  const shellVerNum = appVer?.shellVersion || '1.0.0';
  const hasAppUpd = Boolean(upd?.hasUpdate && upd?.remote?.appVersion);
  const bundleKb = upd?.remote?.bundleBytes ? `${Math.max(1, Math.round(upd.remote.bundleBytes / 1024))} KB` : '';

  app.innerHTML = `
    <div class="container" style="max-width:920px">
      <div class="section-head">
        <h2 class="section-title">设置与备份</h2>
      </div>
      <div class="tabs-bar">
        <a class="tab-btn active" href="#/settings">偏好设置</a>
        <a class="tab-btn" href="#/transfer">整套备份与迁移</a>
      </div>

      <div class="panel">
        <div class="panel-head"><h3 class="panel-title">窗口与后台运行</h3></div>
        <div class="switch-row">
          <div>
            <div style="font-weight:700">点击关闭（×）主窗口时的行为</div>
            <div style="font-size:12.5px;color:var(--text-3)">点最小化（—）始终缩小到下方任务栏不消失；点关闭（×）可选择每次弹窗询问、缩小到任务栏、收进托盘或完全关闭</div>
          </div>
          <select class="select" id="setCloseAction" style="min-width:168px">
            <option value="ask" ${(s.closeAction || 'ask') === 'ask' ? 'selected' : ''}>每次关闭时询问（推荐）</option>
            <option value="taskbar" ${s.closeAction === 'taskbar' ? 'selected' : ''}>缩小到下方任务栏</option>
            <option value="tray" ${s.closeAction === 'tray' ? 'selected' : ''}>收进后台系统托盘</option>
            <option value="exit" ${s.closeAction === 'exit' ? 'selected' : ''}>完全关闭并退出</option>
          </select>
        </div>
        <div class="switch-row">
          <div>
            <div style="font-weight:700">成人向封面与截图安全模糊</div>
            <div style="font-size:12.5px;color:var(--text-3)">对 VNDB 标注含露骨内容的海报/截图默认应用高斯模糊，点击大图仍可查看</div>
          </div>
          <label class="switch"><input type="checkbox" id="setBlur" ${s.blurAdult ? 'checked' : ''} /><span class="slider"></span></label>
        </div>
        <div class="switch-row">
          <div>
            <div style="font-weight:700">界面配色主题</div>
            <div style="font-size:12.5px;color:var(--text-3)">深色沉浸黑曜石主题（推荐）或清爽通透浅色主题</div>
          </div>
          <div class="segmented" id="setThemeSeg">
            <button type="button" class="${s.theme === 'dark' ? 'active' : ''}" data-th="dark">🌙 深色沉浸</button>
            <button type="button" class="${s.theme === 'light' ? 'active' : ''}" data-th="light">☀️ 清爽浅色</button>
          </div>
        </div>
        <div class="switch-row">
          <div>
            <div style="font-weight:700">作品发现默认数据源</div>
            <div style="font-size:12.5px;color:var(--text-3)">本地目录 6 万+ 作品毫秒瞬时检索；VNDB 实时接口支持平台/语言/标签精筛</div>
          </div>
          <div class="segmented" id="setScopeSeg">
            <button type="button" class="${s.defaultScope === 'local' ? 'active' : ''}" data-sc="local">本地目录</button>
            <button type="button" class="${s.defaultScope === 'vndb' ? 'active' : ''}" data-sc="vndb">VNDB 实时</button>
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">VNDB 官网账号与列表同步（Ulist）</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">免 Token 可一键导入任意公开 VNDB 列表；绑定个人 API Token 后可在打分时选择同步写回 VNDB 官网（也可在左侧「<a href="#/vndb-sync" style="color:var(--accent)">VNDB 官网同步</a>」直达）</div>
          </div>
          <span class="chip ${vndbAcc?.connected ? 'emerald' : ''}">${vndbAcc?.connected ? `已绑定 ${esc(vndbAcc.username)}` : '未绑定 Token'}</span>
        </div>

        ${vndbAcc?.connected ? `
          <div class="kv-list" style="margin-bottom:14px">
            <div class="kv-item">
              <span class="kv-k">已绑定官网账号</span>
              <span class="kv-v">
                <strong>${esc(vndbAcc.username)}</strong> (${esc(vndbAcc.userId)}) · Token <code>${esc(vndbAcc.tokenMasked || '')}</code>
                ${vndbAcc.canRead ? '<span class="chip emerald" style="margin-left:6px">listread 读取</span>' : ''}
                ${vndbAcc.canWrite ? '<span class="chip emerald" style="margin-left:4px">listwrite 写回评分</span>' : '<span class="chip gold" style="margin-left:4px">未开 listwrite 权限</span>'}
              </span>
            </div>
          </div>
          ${vndbAcc.canWrite ? `
            <div class="switch-row" style="padding-top:4px;margin-bottom:12px">
              <div>
                <div style="font-weight:700">打分弹窗默认勾选「同步到 VNDB 官网」</div>
                <div style="font-size:12.5px;color:var(--text-3)">开启后每次录入/修改评分默认勾选同步（保存前仍可单次取消勾选）</div>
              </div>
              <label class="switch"><input type="checkbox" id="setVndbDefaultSync" ${vndbAcc.defaultSyncScore !== false ? 'checked' : ''} /><span class="slider"></span></label>
            </div>` : ''}
          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
            <button type="button" class="btn btn-primary" id="btnSettingsVndbImport">一键导入官网列表…</button>
            <button type="button" class="btn" id="btnVndbTokenPage">管理官网 Token ↗</button>
            <button type="button" class="btn btn-danger" id="btnVndbDisconnect">解除绑定</button>
          </div>` : `
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
            <input type="password" class="input" id="vndbTokenInput" placeholder="粘贴 VNDB API Token（在官网 Profile → Applications 生成，勾选 listread + listwrite）" style="flex:1;min-width:240px" autocomplete="off" />
            <button type="button" class="btn btn-primary" id="btnVndbBind">验证并绑定</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
            <button type="button" class="btn accent-soft" id="btnSettingsVndbImport">免 Token 导入公开列表…</button>
            <button type="button" class="btn" id="btnVndbTokenPage">前往 VNDB 生成 Token ↗</button>
            <span id="vndbBindMsg" style="font-size:12.5px;color:var(--text-2)">Token 仅保存在本机 user-data 目录，绝不上传第三方</span>
          </div>`}
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">应用版本与自动更新推送</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">启动自动检测 GitHub Releases 新版本；日常代码更新走轻量热更新（不动桌面外壳，100% 保留个人档案）</div>
          </div>
          <span class="chip ${hasAppUpd ? 'emerald' : 'active'}">${hasAppUpd ? `可升级至 v${esc(upd.remote.appVersion)}` : `v${esc(appVerNum)}`}</span>
        </div>
        <div class="kv-list" style="margin-bottom:14px">
          <div class="kv-item">
            <span class="kv-k">当前应用版本</span>
            <span class="kv-v"><strong>v${esc(appVerNum)}</strong> · 桌面外壳 v${esc(shellVerNum)} · 构建于 ${esc(fmtDate(appVer?.builtAt))}</span>
          </div>
          <div class="kv-item">
            <span class="kv-k">远端版本状态</span>
            <span class="kv-v" id="appUpdStateText">
              ${hasAppUpd
                ? `<strong style="color:var(--emerald)">发现新版本 v${esc(upd.remote.appVersion)}</strong>（${upd.canInPlaceUpdate ? `增量热更新约 ${bundleKb}` : '包含桌面壳升级，需下载便携包'}）`
                : upd?.remote?.appVersion
                  ? `已是最新版本（远端 v${esc(upd.remote.appVersion)}，检查于 ${esc(fmtDate(upd.checkedAt))}）`
                  : '尚未检查，点击下方按钮立即检查'}
            </span>
          </div>
        </div>
        ${hasAppUpd && (upd.remote.notes || []).length ? `
          <div style="padding:10px 14px;border-radius:10px;background:var(--surface-2);margin-bottom:14px">
            <div style="font-size:12.5px;font-weight:700">v${esc(upd.remote.appVersion)} 更新要点：</div>
            <ul class="update-notes-list">${upd.remote.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
          </div>` : ''}
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
          <button type="button" class="btn" id="btnAppCheck">检查应用更新</button>
          ${hasAppUpd && upd.canInPlaceUpdate
            ? `<button type="button" class="btn btn-primary" id="btnAppUpdate">立即热更新至 v${esc(upd.remote.appVersion)}</button>`
            : hasAppUpd
              ? `<button type="button" class="btn btn-primary" id="btnAppOpenRel">前往下载 v${esc(upd.remote.appVersion)} ↗</button>`
              : ''}
          <button type="button" class="btn" id="btnAppReleases">查看所有发行版 ↗</button>
          <span id="appUpdateMsg" style="font-size:12.5px;color:var(--text-2)"></span>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">离线作品目录快照</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">GitHub Actions 每月自动从 VNDB 官方数据库生成最新快照，应用内可随时一键热更新（无需重启）</div>
          </div>
          <span class="chip ${catStatus?.source === 'user-updated' ? 'emerald' : 'active'}">${esc(sourceLabel(catStatus?.source))}</span>
        </div>
        <div class="kv-list" style="margin-bottom:14px">
          <div class="kv-item">
            <span class="kv-k">当前快照版本</span>
            <span class="kv-v"><strong>${esc(catStatus?.version || '—')}</strong> · 构建于 ${esc(fmtDate(catStatus?.builtAt))}</span>
          </div>
          <div class="kv-item">
            <span class="kv-k">本地作品数量</span>
            <span class="kv-v"><strong>${catStatus?.vnCount != null ? catStatus.vnCount.toLocaleString() : '—'}</strong> 部 · 磁盘体积 ${esc(fmtBytes(catStatus?.fileBytes))}</span>
          </div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
          <button type="button" class="btn" id="btnCatCheck" ${catStatus?.updating ? 'disabled' : ''}>检查目录更新</button>
          <button type="button" class="btn btn-primary" id="btnCatUpdate" ${catStatus?.updating ? 'disabled' : ''}>${catStatus?.updating ? '更新进行中…' : '下载并热更新快照'}</button>
          <span id="catUpdateMsg" style="font-size:12.5px;color:var(--text-2)">${catStatus?.updating && catStatus?.progress ? esc(catStatus.progress) : ''}</span>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><h3 class="panel-title">运行状态与图片代理诊断</h3></div>
        <div class="kv-list">
          <div class="kv-item">
            <span class="kv-k">图片代理与缓存管线</span>
            <span class="kv-v">当前线路：<strong>${esc(health.media?.proxy || 'direct')}</strong> · 磁盘命中 ${health.media?.hits ?? 0} 次 · 新拉取 ${health.media?.fetched ?? 0} 次 · 自动重试 ${health.media?.retries ?? 0} 次</span>
          </div>
          <div class="kv-item">
            <span class="kv-k">VNDB API 缓存</span>
            <span class="kv-v">内存缓存 ${health.vndb?.cacheEntries ?? 0} 条 · 请求 ${health.vndb?.requests ?? 0} 次 · 命中 ${health.vndb?.hits ?? 0} 次</span>
          </div>
          <div class="kv-item">
            <span class="kv-k">阅读翻译引擎</span>
            <span class="kv-v">
              当前引擎：<strong>${health.translator?.aiActive ? `外部 AI (${esc(health.translator.aiModel || health.translator.aiProtocol)})` : '内置原生翻译（彩云/MyMemory/有道）'}</strong>
              · 译文缓存 ${health.translator?.cacheSize ?? 0} 条 · 排队中 ${health.translator?.pendingQueue ?? 0} 条
              · <a href="#/ai-translate" style="color:var(--accent)">配置 AI 翻译 →</a>
            </span>
          </div>
        </div>
      </div>
    </div>`;

  app.querySelector('#btnSettingsVndbImport')?.addEventListener('click', () => openVndbImportModal(() => renderSettings(app)));
  app.querySelector('#btnVndbTokenPage')?.addEventListener('click', () => {
    desktopHost.openExternal(vndbAcc?.tokenPageUrl || 'https://vndb.org/u/tokens');
  });
  app.querySelector('#btnVndbBind')?.addEventListener('click', async (e) => {
    const input = app.querySelector('#vndbTokenInput');
    const msg = app.querySelector('#vndbBindMsg');
    const token = (input?.value || '').trim();
    if (!token) { toast('请先粘贴 VNDB API Token', 'err'); return; }
    const btn = e.currentTarget;
    btn.disabled = true;
    msg.textContent = '正在向 VNDB 官网验证 Token 权限…';
    msg.style.color = 'var(--text-2)';
    try {
      const res = await api.post('/api/vndb/account', { token });
      await refreshVndbAccount();
      toast(`已成功绑定 VNDB 账号：${res.username} (${res.userId})`, 'ok', 4000);
      renderSettings(app);
    } catch (err) {
      msg.textContent = '绑定失败：' + err.message;
      msg.style.color = 'var(--rose)';
      toast('绑定失败：' + err.message, 'err', 4500);
      btn.disabled = false;
    }
  });
  app.querySelector('#setVndbDefaultSync')?.addEventListener('change', async (e) => {
    try {
      await api.post('/api/vndb/account', { defaultSyncScore: e.target.checked });
      await refreshVndbAccount();
      toast(e.target.checked ? '已开启：打分时默认勾选同步到 VNDB 官网' : '已关闭：打分时默认仅保存在本地（可手动勾选同步）', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });
  app.querySelector('#btnVndbDisconnect')?.addEventListener('click', async () => {
    if (!confirm('确认解除 VNDB 官网账号绑定并删除本机保存的 Token 吗？（不会影响本地游玩档案）')) return;
    try {
      await api.post('/api/vndb/account', { disconnect: true });
      await refreshVndbAccount();
      toast('已解除 VNDB 账号绑定', 'info');
      renderSettings(app);
    } catch (err) { toast(err.message, 'err'); }
  });

  const appMsg = app.querySelector('#appUpdateMsg');
  app.querySelector('#btnAppReleases')?.addEventListener('click', () => {
    desktopHost.openExternal(appVer?.releasesPageUrl || 'https://github.com/arisusuzushima114514-cell/VNDB-Desktop-CN/releases');
  });
  app.querySelector('#btnAppOpenRel')?.addEventListener('click', () => {
    desktopHost.openExternal(upd?.remote?.releaseUrl || appVer?.releasesPageUrl);
  });
  app.querySelector('#btnAppCheck')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    appMsg.textContent = '正在连接 GitHub Releases 检查最新版本…';
    appMsg.style.color = 'var(--text-2)';
    try {
      const r = await checkAppUpdate({ force: true });
      if (r.hasUpdate) {
        toast(`发现新版本 v${r.remote.appVersion}`, 'ok');
      } else {
        toast(`当前 v${r.current.appVersion} 已是最新版本`, 'info');
      }
      renderSettings(app);
    } catch (err) {
      appMsg.textContent = '检查失败：' + err.message;
      appMsg.style.color = 'var(--rose)';
      toast('检查应用更新失败：' + err.message, 'err');
      btn.disabled = false;
    }
  });
  app.querySelector('#btnAppUpdate')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    appMsg.style.color = 'var(--text-2)';
    try {
      const res = await performAppUpdate({
        onStatus(msg) { appMsg.textContent = msg; },
      });
      if (res.requiresShellUpdate) {
        appMsg.textContent = res.message;
        appMsg.style.color = 'var(--amber)';
        desktopHost.openExternal(res.releaseUrl);
        btn.disabled = false;
      } else if (res.updated && !res.restarting) {
        toast(`已更新至 v${res.toVersion}，请重启本地服务以生效后端变更`, 'ok', 5000);
        setTimeout(() => location.reload(), 1000);
      }
    } catch (err) {
      appMsg.textContent = '更新失败：' + err.message;
      appMsg.style.color = 'var(--rose)';
      toast('应用热更新失败：' + err.message, 'err', 4500);
      btn.disabled = false;
    }
  });

  const catMsg = app.querySelector('#catUpdateMsg');
  const btnCheck = app.querySelector('#btnCatCheck');
  const btnUpdate = app.querySelector('#btnCatUpdate');

  btnCheck.addEventListener('click', async () => {
    btnCheck.disabled = true;
    catMsg.textContent = '正在连接 GitHub Releases 检查最新目录快照…';
    catMsg.style.color = 'var(--text-2)';
    try {
      const r = await api.get('/api/catalog/check');
      const sizeMb = r.remote?.downloadBytes ? `${(r.remote.downloadBytes / 1048576).toFixed(1)} MB` : '';
      if (r.hasUpdate) {
        catMsg.textContent = `发现新版快照 ${r.remote.version}（${(r.remote.vnCount || 0).toLocaleString()} 部作品，约 ${sizeMb}），可点击右侧一键更新`;
        catMsg.style.color = 'var(--emerald)';
        toast(`发现新版目录快照 ${r.remote.version}`, 'ok');
      } else {
        catMsg.textContent = `已是最新快照（${r.remote.version}，共 ${(r.remote.vnCount || 0).toLocaleString()} 部作品）`;
        catMsg.style.color = 'var(--text-2)';
        toast('本地目录快照已是最新版本', 'info');
      }
    } catch (err) {
      catMsg.textContent = '检查失败：' + err.message;
      catMsg.style.color = 'var(--rose)';
      toast('检查目录更新失败：' + err.message, 'err');
    } finally {
      btnCheck.disabled = false;
    }
  });

  btnUpdate.addEventListener('click', async () => {
    btnCheck.disabled = true;
    btnUpdate.disabled = true;
    catMsg.textContent = '正在下载、校验 SHA-256 并热重载离线目录（约 6–8 MB，请稍候）…';
    catMsg.style.color = 'var(--text-2)';
    try {
      const r = await api.post('/api/catalog/update', {});
      const v = r.manifest?.version || r.status?.version || '';
      const cnt = r.status?.vnCount ?? r.manifest?.vnCount ?? 0;
      toast(`离线目录已热更新至 ${v}（共 ${cnt.toLocaleString()} 部作品），无需重启！`, 'ok', 5000);
      renderSettings(app);
    } catch (err) {
      catMsg.textContent = '更新失败：' + err.message;
      catMsg.style.color = 'var(--rose)';
      toast('更新目录快照失败：' + err.message, 'err', 4500);
      btnCheck.disabled = false;
      btnUpdate.disabled = false;
    }
  });

  app.querySelector('#setCloseAction')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    await saveSettings({ closeAction: val, minimizeToTray: val === 'tray' });
    const labels = {
      ask: '已设为：点击关闭（×）时弹窗询问',
      taskbar: '已设为：点击关闭（×）时缩小到下方任务栏',
      tray: '已设为：点击关闭（×）时收进后台系统托盘',
      exit: '已设为：点击关闭（×）时完全关闭并退出',
    };
    toast(labels[val] || '关闭行为已更新', 'ok');
  });
  app.querySelector('#setBlur').addEventListener('change', async (e) => {
    await saveSettings({ blurAdult: e.target.checked });
    toast(e.target.checked ? '已开启成人图安全模糊' : '已关闭成人图模糊', 'info');
  });
  app.querySelectorAll('#setThemeSeg button').forEach((b) => {
    b.addEventListener('click', async () => {
      applyTheme(b.dataset.th);
      await saveSettings({ theme: b.dataset.th });
      renderSettings(app);
    });
  });
  app.querySelectorAll('#setScopeSeg button').forEach((b) => {
    b.addEventListener('click', async () => {
      await saveSettings({ defaultScope: b.dataset.sc });
      renderSettings(app);
    });
  });
}

/* ==========================================================================
   7. VNDB 官网同步专页 (#/vndb-sync)
   ========================================================================== */
export async function renderVndbSync(app) {
  desktopHost.setTitle('VNDB 官网同步', app);
  const [vndbAcc, playedRes] = await Promise.all([
    api.get('/api/vndb/account').catch(() => state.vndbAccount),
    api.get('/api/played').catch(() => ({ records: [] })),
  ]);
  if (vndbAcc) state.vndbAccount = vndbAcc;
  const defaultUser = vndbAcc?.username || vndbAcc?.userId || '';
  const localPlayed = (playedRes?.records || []).slice().sort((a, b) => {
    const sa = a.score != null ? a.score : -1;
    const sb = b.score != null ? b.score : -1;
    if (sb !== sa) return sb - sa;
    return String(a.zhTitle || a.title || a.vn).localeCompare(String(b.zhTitle || b.title || b.vn), 'zh-CN');
  });
  const scoredCount = localPlayed.filter((r) => r.score != null).length;
  const selectedPush = new Set(localPlayed.filter((r) => r.score != null).map((r) => r.vn));
  const pushStatus = new Map(); // vn -> { state: 'pending'|'running'|'ok'|'err', text }
  let pushFilter = '';
  let pushing = false;
  let stopPush = false;
  let fetched = null;

  const canWrite = Boolean(vndbAcc?.canWrite);

  app.innerHTML = `
    <div class="container" style="max-width:940px">
      <div class="section-head">
        <div>
          <h2 class="section-title">VNDB 官网同步</h2>
          <div style="font-size:13px;color:var(--text-3);margin-top:4px">
            支持双向同步：勾选把本地评分批量上传回 vndb.org 官网、打分时单次勾选同步，或一键导入官网已有列表
          </div>
        </div>
        <span class="chip ${canWrite ? 'emerald' : vndbAcc?.connected ? 'gold' : 'active'}">
          ${canWrite ? `已绑定 ${esc(vndbAcc.username)} · 可读写` : vndbAcc?.connected ? `已绑定 ${esc(vndbAcc.username)} · 缺 listwrite 权限` : '未绑定 Token'}
        </span>
      </div>

      <!-- 面板 1：账号绑定与 Token 权限 -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">1. VNDB 官网账号与 API Token 权限</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">上传评分到官网或拉取私密列表需要带 <code>listread</code> + <code>listwrite</code> 权限的个人 Token（仅保存在本机 user-data）</div>
          </div>
          <span class="chip ${canWrite ? 'emerald' : vndbAcc?.connected ? 'gold' : ''}">${vndbAcc?.connected ? `已绑定 ${esc(vndbAcc.username)}` : '未绑定 Token'}</span>
        </div>

        ${vndbAcc?.connected ? `
          <div class="kv-list" style="margin-bottom:12px">
            <div class="kv-item">
              <span class="kv-k">已绑定官网账号</span>
              <span class="kv-v">
                <strong>${esc(vndbAcc.username)}</strong> (${esc(vndbAcc.userId)}) · Token <code>${esc(vndbAcc.tokenMasked || '')}</code>
                ${vndbAcc.canRead ? '<span class="chip emerald" style="margin-left:6px">listread 读取</span>' : '<span class="chip gold" style="margin-left:6px">缺 listread</span>'}
                ${vndbAcc.canWrite ? '<span class="chip emerald" style="margin-left:4px">listwrite 写回评分</span>' : '<span class="chip gold" style="margin-left:4px">缺 listwrite 写回权限</span>'}
              </span>
            </div>
          </div>

          ${!canWrite ? `
            <div style="padding:12px 14px;border-radius:10px;background:rgba(245,158,11,0.11);border:1px solid rgba(245,158,11,0.40);margin-bottom:14px;font-size:12.5px;line-height:1.65">
              <div style="font-weight:700;margin-bottom:4px">⚠️ 当前 Token 尚未开启 <code>listwrite</code>（写入列表）权限，所以无法上传评分到 VNDB 官网</div>
              <div style="color:var(--text-2)">
                VNDB 官网新建 Token 时默认<strong>不勾选任何权限</strong>。请按以下 3 步开启：<br/>
                1. 点击下方「前往 VNDB 生成 Token ↗」打开官网 Token 管理页；<br/>
                2. 点新建 Token，<strong>务必把 <code>listread</code> 和 <code>listwrite</code> 两个复选框都勾上</strong>再保存；<br/>
                3. 复制新生成的 Token 粘贴到下面输入框，点「更新并验证 Token」即可直接替换（无需先解绑）。
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
                <input type="password" class="input" id="vsTokenInput" placeholder="粘贴勾选了 listread + listwrite 的新 VNDB API Token…" style="flex:1;min-width:260px" autocomplete="off" />
                <button type="button" class="btn btn-primary" id="vsBindBtn">更新并验证 Token</button>
              </div>
              <div id="vsBindMsg" style="font-size:12px;color:var(--text-3);margin-top:6px"></div>
            </div>` : `
            <div class="switch-row" style="padding-top:4px;margin-bottom:12px">
              <div>
                <div style="font-weight:700">每次打分弹窗默认勾选「同时将评分同步到 VNDB 官网」</div>
                <div style="font-size:12.5px;color:var(--text-3)">开启后在作品页/游玩档案录入或修改评分时默认勾选同步（保存前每次都可自由取消勾选）</div>
              </div>
              <label class="switch"><input type="checkbox" id="vsDefaultSync" ${vndbAcc.defaultSyncScore !== false ? 'checked' : ''} /><span class="slider"></span></label>
            </div>`}

          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
            <button type="button" class="btn" id="vsTokenPage">前往 VNDB 生成/管理 Token ↗</button>
            <button type="button" class="btn btn-danger" id="vsDisconnect">解除绑定</button>
          </div>` : `
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
            <input type="password" class="input" id="vsTokenInput" placeholder="粘贴 VNDB API Token（在官网生成时请务必勾选 listread + listwrite）" style="flex:1;min-width:260px" autocomplete="off" />
            <button type="button" class="btn btn-primary" id="vsBindBtn">验证并绑定</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
            <button type="button" class="btn" id="vsTokenPage">前往 VNDB 生成 Token ↗</button>
            <span id="vsBindMsg" style="font-size:12.5px;color:var(--text-2)">生成 Token 时请务必勾选 <code>listread</code> + <code>listwrite</code>；Token 仅存本机 user-data</span>
          </div>`}
      </div>

      <!-- 面板 2：批量上传本地评分到 VNDB 官网（逐条自由勾选） -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">2. 上传本地评分到 VNDB 官网（自由勾选同步 / 不同步）</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">
              共 <strong>${localPlayed.length}</strong> 部本地游玩档案（其中 <strong>${scoredCount}</strong> 部已打分）；勾选你想上传的作品，未勾选的绝不上传
            </div>
          </div>
          <span class="chip active" id="vsPushSelCount">已勾选 ${selectedPush.size} 部</span>
        </div>

        ${!localPlayed.length ? `
          <div style="padding:20px;text-align:center;color:var(--text-3);font-size:13px">本地暂无游玩档案，先去录入作品或从下方导入 VNDB 官网列表吧。</div>` : `
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px">
            <input type="search" id="vsPushSearch" class="input" style="flex:1;min-width:200px" placeholder="按作品名或 vID 筛选列表…" />
            <button type="button" class="btn btn-sm" id="vsSelScored">仅选有评分 (${scoredCount})</button>
            <button type="button" class="btn btn-sm" id="vsSelAll">全选</button>
            <button type="button" class="btn btn-sm" id="vsSelNone">全不选</button>
            <button type="button" class="btn btn-sm" id="vsSelInvert">反选</button>
          </div>

          <div style="display:flex;flex-wrap:wrap;gap:14px;font-size:12.5px;color:var(--text-2);margin-bottom:10px;padding:8px 12px;border-radius:9px;background:var(--surface-2)">
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="vsPushNotes" checked /> 同时上传个人评语</label>
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="vsPushDate" checked /> 同时同步通关日期</label>
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="vsPushFinished" checked /> 标记为「已通关 (Finished)」</label>
          </div>

          <div id="vsPushList" style="display:flex;flex-direction:column;gap:5px;max-height:330px;overflow-y:auto;padding-right:4px;margin-bottom:14px"></div>

          <div id="vsPushProgressWrap" hidden style="margin-bottom:12px">
            <div style="height:6px;border-radius:99px;background:var(--surface-2);overflow:hidden;margin-bottom:6px">
              <div id="vsPushBar" style="height:100%;width:0%;background:var(--accent);transition:width 0.2s"></div>
            </div>
            <div id="vsPushProgressText" style="font-size:12.5px;color:var(--text-2)"></div>
          </div>

          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
            <button type="button" class="btn btn-primary" id="vsPushStartBtn" ${!canWrite || !selectedPush.size ? 'disabled' : ''}>
              上传已勾选的 ${selectedPush.size} 部作品到 VNDB 官网
            </button>
            <button type="button" class="btn btn-danger" id="vsPushStopBtn" hidden>停止上传</button>
            <span id="vsPushHint" style="font-size:12.5px;color:var(--text-3)">
              ${canWrite
                ? '本地 0–10 分会自动换算为 VNDB 10–100 制；请求间隔 350ms 友好防限流'
                : '需先在上方绑定带 listwrite 权限的 Token 后才能启用上传'}
            </span>
          </div>`}
      </div>

      <!-- 面板 3：从 VNDB 官网一键导入到本地 -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">3. 从 VNDB 官网一键导入列表到本地（Ulist → 本地）</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">输入 VNDB 用户名或用户编号（如 <code>u12345</code>）即可拉取公开列表（免 Token）；绑定带 <code>listread</code> 的 Token 后可拉取私密列表</div>
          </div>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
          <input type="text" id="vsUser" class="input" style="flex:1;min-width:240px" value="${esc(defaultUser)}" placeholder="输入 VNDB 用户名或 u12345…" />
          <button type="button" class="btn btn-primary" id="vsFetchBtn">查询官网列表</button>
        </div>

        <div id="vsBody">
          <div style="padding:14px 16px;border-radius:10px;background:var(--surface-2);border:1px dashed var(--border);color:var(--text-3);font-size:12.5px;line-height:1.7">
            查询后会先展示分类统计与部分作品预览，确认后才会合并写入本地档案（导入前自动备份，默认绝不覆盖已有本地游玩笔记）。
          </div>
        </div>
      </div>
    </div>`;

  /* ---- 面板 2：批量上传本地评分交互 ---- */
  const pushListEl = app.querySelector('#vsPushList');
  const pushSelCountEl = app.querySelector('#vsPushSelCount');
  const pushStartBtn = app.querySelector('#vsPushStartBtn');
  const pushStopBtn = app.querySelector('#vsPushStopBtn');
  const pushBar = app.querySelector('#vsPushBar');
  const pushProgressWrap = app.querySelector('#vsPushProgressWrap');
  const pushProgressText = app.querySelector('#vsPushProgressText');

  const updatePushHeader = () => {
    if (pushSelCountEl) pushSelCountEl.textContent = `已勾选 ${selectedPush.size} 部`;
    if (pushStartBtn && !pushing) {
      pushStartBtn.textContent = `上传已勾选的 ${selectedPush.size} 部作品到 VNDB 官网`;
      pushStartBtn.disabled = !canWrite || selectedPush.size === 0;
    }
  };

  const getFilteredLocal = () => {
    const q = pushFilter.trim().toLowerCase();
    if (!q) return localPlayed;
    return localPlayed.filter((r) => (
      String(r.vn || '').toLowerCase().includes(q)
      || String(r.title || '').toLowerCase().includes(q)
      || String(r.zhTitle || '').toLowerCase().includes(q)
    ));
  };

  const renderPushList = () => {
    if (!pushListEl) return;
    const rows = getFilteredLocal();
    if (!rows.length) {
      pushListEl.innerHTML = '<div style="padding:18px;text-align:center;color:var(--text-3);font-size:12.5px">没有匹配的本地游玩记录</div>';
      return;
    }
    pushListEl.innerHTML = rows.map((r) => {
      const checked = selectedPush.has(r.vn);
      const st = pushStatus.get(r.vn);
      const stHtml = st?.state === 'ok'
        ? '<span class="chip emerald" style="font-size:10.5px;padding:1px 6px">已同步 ✓</span>'
        : st?.state === 'running'
          ? '<span class="chip active" style="font-size:10.5px;padding:1px 6px">上传中…</span>'
          : st?.state === 'err'
            ? `<span class="chip" style="font-size:10.5px;padding:1px 6px;color:var(--rose)" title="${esc(st.text || '')}">失败</span>`
            : '';
      return `
        <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 11px;border-radius:8px;background:var(--surface-2);border:1px solid ${checked ? 'rgba(139,92,246,0.35)' : 'transparent'};cursor:pointer;font-size:12.5px">
          <span style="display:flex;align-items:center;gap:9px;min-width:0;overflow:hidden">
            <input type="checkbox" data-push-vn="${esc(r.vn)}" ${checked ? 'checked' : ''} ${pushing ? 'disabled' : ''} style="width:15px;height:15px;flex-shrink:0;accent-color:var(--accent)" />
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
              <strong>${esc(r.zhTitle || r.title || r.vn)}</strong>
              <span style="color:var(--text-3);margin-left:5px">${esc(r.vn)}</span>
              ${r.date ? `<span style="color:var(--text-3);margin-left:6px;font-size:11.5px">${esc(r.date)}</span>` : ''}
            </span>
          </span>
          <span style="display:flex;gap:6px;flex-shrink:0;align-items:center">
            ${r.score != null
              ? `<span class="score-pill ${ratingTier(r.score * 10)}" style="font-size:11px;padding:1px 6px">★ ${r.score}</span>`
              : '<span class="chip" style="font-size:10.5px;padding:1px 6px">未打分</span>'}
            ${stHtml}
          </span>
        </label>`;
    }).join('');
    pushListEl.querySelectorAll('input[data-push-vn]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const vn = cb.dataset.pushVn;
        if (cb.checked) selectedPush.add(vn);
        else selectedPush.delete(vn);
        updatePushHeader();
        const rowLabel = cb.closest('label');
        if (rowLabel) rowLabel.style.borderColor = cb.checked ? 'rgba(139,92,246,0.35)' : 'transparent';
      });
    });
  };

  renderPushList();
  app.querySelector('#vsPushSearch')?.addEventListener('input', (e) => {
    pushFilter = e.target.value || '';
    renderPushList();
  });
  app.querySelector('#vsSelScored')?.addEventListener('click', () => {
    if (pushing) return;
    selectedPush.clear();
    for (const r of getFilteredLocal()) if (r.score != null) selectedPush.add(r.vn);
    updatePushHeader();
    renderPushList();
  });
  app.querySelector('#vsSelAll')?.addEventListener('click', () => {
    if (pushing) return;
    for (const r of getFilteredLocal()) selectedPush.add(r.vn);
    updatePushHeader();
    renderPushList();
  });
  app.querySelector('#vsSelNone')?.addEventListener('click', () => {
    if (pushing) return;
    for (const r of getFilteredLocal()) selectedPush.delete(r.vn);
    updatePushHeader();
    renderPushList();
  });
  app.querySelector('#vsSelInvert')?.addEventListener('click', () => {
    if (pushing) return;
    for (const r of getFilteredLocal()) {
      if (selectedPush.has(r.vn)) selectedPush.delete(r.vn);
      else selectedPush.add(r.vn);
    }
    updatePushHeader();
    renderPushList();
  });

  pushStopBtn?.addEventListener('click', () => {
    stopPush = true;
    pushStopBtn.disabled = true;
    pushStopBtn.textContent = '正在停止…';
  });

  pushStartBtn?.addEventListener('click', async () => {
    if (!canWrite || pushing) return;
    const targets = localPlayed.filter((r) => selectedPush.has(r.vn));
    if (!targets.length) { toast('请先勾选要上传的作品', 'err'); return; }
    if (!confirm(`确认将已勾选的 ${targets.length} 部作品的本地评分同步上传到 VNDB 官网（${vndbAcc.username}）吗？`)) return;

    const includeNotes = Boolean(app.querySelector('#vsPushNotes')?.checked);
    const includeDate = Boolean(app.querySelector('#vsPushDate')?.checked);
    const setFinishedLabel = Boolean(app.querySelector('#vsPushFinished')?.checked);

    pushing = true;
    stopPush = false;
    pushStartBtn.disabled = true;
    pushStartBtn.textContent = '正在上传…';
    if (pushStopBtn) { pushStopBtn.hidden = false; pushStopBtn.disabled = false; pushStopBtn.textContent = '停止上传'; }
    if (pushProgressWrap) pushProgressWrap.hidden = false;

    let okCount = 0;
    let errCount = 0;
    let rateLimited = false;

    for (let i = 0; i < targets.length; i++) {
      if (stopPush) break;
      const item = targets[i];
      pushStatus.set(item.vn, { state: 'running' });
      if (pushBar) pushBar.style.width = `${Math.round((i / targets.length) * 100)}%`;
      if (pushProgressText) pushProgressText.textContent = `正在上传 ${i + 1} / ${targets.length}：${item.zhTitle || item.title || item.vn}（成功 ${okCount}，失败 ${errCount}）`;
      renderPushList();

      try {
        await api.post('/api/vndb/ulist/push-item', {
          vn: item.vn,
          includeNotes,
          includeDate,
          setFinishedLabel,
        });
        okCount++;
        pushStatus.set(item.vn, { state: 'ok' });
        selectedPush.delete(item.vn); // 已成功上传的自动取消勾选，方便后续续传
      } catch (err) {
        errCount++;
        const msg = err?.message || '上传失败';
        pushStatus.set(item.vn, { state: 'err', text: msg });
        if (/429|频繁/.test(msg)) {
          rateLimited = true;
          toast('触发 VNDB 接口频率限制，已自动暂停，请 1 分钟后继续上传剩余勾选条目', 'err', 6000);
          break;
        }
      }
      if (i < targets.length - 1 && !stopPush) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }

    pushing = false;
    if (pushBar) pushBar.style.width = rateLimited || stopPush ? `${Math.round(((okCount + errCount) / targets.length) * 100)}%` : '100%';
    if (pushStopBtn) pushStopBtn.hidden = true;
    if (pushProgressText) {
      pushProgressText.textContent = rateLimited
        ? `因 VNDB 限流已暂停：成功 ${okCount} 部，失败 ${errCount} 部，剩余未传项仍保持勾选，稍等 1 分钟再点上传即可续传`
        : stopPush
          ? `已手动停止：成功上传 ${okCount} 部，失败 ${errCount} 部`
          : `上传完成：成功同步 ${okCount} 部到 VNDB 官网${errCount ? `，失败 ${errCount} 部` : '！'}`;
    }
    toast(`VNDB 评分上传结束：成功 ${okCount} 部${errCount ? `，失败 ${errCount} 部` : ''}`, errCount ? 'info' : 'ok', 4500);
    updatePushHeader();
    renderPushList();
  });

  /* ---- 面板 3：从 VNDB 官网导入到本地 ---- */
  const userInput = app.querySelector('#vsUser');
  const fetchBtn = app.querySelector('#vsFetchBtn');
  const bodyEl = app.querySelector('#vsBody');

  const doFetch = async () => {
    const u = userInput.value.trim();
    if (!u) { toast('请输入 VNDB 用户名或 uID', 'err'); return; }
    fetchBtn.disabled = true;
    fetched = null;
    bodyEl.innerHTML = `<div style="padding:26px;text-align:center;color:var(--text-2)">正在从 api.vndb.org 拉取「${esc(u)}」的列表，请稍候…</div>`;
    try {
      const data = await api.post('/api/vndb/ulist/preview', { user: u });
      fetched = data;
      const c = data.counts || {};
      if (!c.total) {
        bodyEl.innerHTML = `<div style="padding:20px;text-align:center;border-radius:10px;background:var(--surface-2);color:var(--text-3)">账号 <strong>${esc(data.user.username)} (${esc(data.user.id)})</strong> 下暂未查到公开条目（若列表设为私密，请先在上方绑定带 <code>listread</code> 权限的 Token）。</div>`;
        return;
      }
      bodyEl.innerHTML = `
        <div style="padding:14px 16px;border-radius:11px;background:var(--surface-2);border:1px solid var(--border);margin-bottom:14px">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px">
            <div>
              <strong style="font-size:15px">${esc(data.user.username)}</strong>
              <span class="chip" style="margin-left:6px">${esc(data.user.id)}</span>
              ${data.usedPrivateToken ? '<span class="chip emerald" style="margin-left:4px">已启用 Token（含私密项）</span>' : '<span class="chip" style="margin-left:4px">公开列表</span>'}
            </div>
            <span style="font-size:13px;color:var(--text-2)">共查到 <strong>${c.total}</strong> 部作品</span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;font-size:12px">
            <span class="chip emerald">已通关 ${c.finished || 0}</span>
            <span class="chip active">已评分 ${c.voted || 0}</span>
            <span class="chip">在玩 ${c.playing || 0}</span>
            <span class="chip">搁置/弃坑 ${c.stalledDropped || 0}</span>
            <span class="chip gold">想玩 ${c.wishlist || 0}</span>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;font-size:13px;margin-bottom:14px">
          <label style="display:flex;align-items:center;gap:7px;cursor:pointer"><input type="checkbox" id="vsIncFin" checked /> 导入「已通关」到游玩档案 (${c.finished || 0})</label>
          <label style="display:flex;align-items:center;gap:7px;cursor:pointer"><input type="checkbox" id="vsIncVote" checked /> 导入「已评分」到游玩档案 (${c.voted || 0})</label>
          <label style="display:flex;align-items:center;gap:7px;cursor:pointer"><input type="checkbox" id="vsIncPlay" /> 导入「在玩」到游玩档案 (${c.playing || 0})</label>
          <label style="display:flex;align-items:center;gap:7px;cursor:pointer"><input type="checkbox" id="vsIncDrop" /> 导入「搁置/弃坑」到游玩档案 (${c.stalledDropped || 0})</label>
          <label style="display:flex;align-items:center;gap:7px;cursor:pointer"><input type="checkbox" id="vsIncWish" checked /> 导入「想玩」到我的收藏夹 (${c.wishlist || 0})</label>
          <label style="display:flex;align-items:center;gap:7px;cursor:pointer"><input type="checkbox" id="vsOverwrite" /> 用官网评分覆盖本地已有评分</label>
        </div>

        <div style="font-size:12px;color:var(--text-3);margin-bottom:6px">部分条目预览（按评分降序）：</div>
        <div style="display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto;padding-right:4px;margin-bottom:14px">
          ${(data.preview || []).slice(0, 16).map((it) => `
            <a href="#/vn/${esc(it.vn)}" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 11px;border-radius:8px;background:var(--surface-2);font-size:12.5px;color:inherit;text-decoration:none">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0"><strong>${esc(it.zhTitle || it.title)}</strong> <span style="color:var(--text-3)">${esc(it.vn)}</span></span>
              <span style="display:flex;gap:5px;flex-shrink:0;align-items:center">
                ${it.score != null ? `<span class="score-pill ${ratingTier(it.score * 10)}" style="font-size:11px;padding:1px 6px">★ ${it.score}</span>` : ''}
                ${it.isWishlist ? '<span class="chip gold" style="font-size:10.5px;padding:1px 6px">想玩</span>' : ''}
                ${it.isFinished ? '<span class="chip emerald" style="font-size:10.5px;padding:1px 6px">已通关</span>' : ''}
              </span>
            </a>`).join('')}
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
          <button type="button" class="btn btn-primary" id="vsConfirmBtn">确认导入到本地档案</button>
          <span id="vsImportMsg" style="font-size:12.5px;color:var(--text-2)">导入前会自动备份当前游玩档案</span>
        </div>`;

      const confirmBtn = bodyEl.querySelector('#vsConfirmBtn');
      const importMsg = bodyEl.querySelector('#vsImportMsg');
      confirmBtn?.addEventListener('click', async () => {
        if (!fetched?.syncId) return;
        confirmBtn.disabled = true;
        confirmBtn.textContent = '正在导入…';
        try {
          const res = await api.post('/api/vndb/ulist/import', {
            syncId: fetched.syncId,
            user: fetched.user.id,
            includeFinished: Boolean(bodyEl.querySelector('#vsIncFin')?.checked),
            includeVoted: Boolean(bodyEl.querySelector('#vsIncVote')?.checked),
            includePlaying: Boolean(bodyEl.querySelector('#vsIncPlay')?.checked),
            includeStalledDropped: Boolean(bodyEl.querySelector('#vsIncDrop')?.checked),
            includeWishlist: Boolean(bodyEl.querySelector('#vsIncWish')?.checked),
            overwriteExistingScore: Boolean(bodyEl.querySelector('#vsOverwrite')?.checked),
          });
          await refreshPersonalMaps();
          toast(`VNDB 导入完成：游玩档案 +${res.playedAdded}（更新 ${res.playedUpdated}），收藏夹 +${res.favAdded}`, 'ok', 4800);
          confirmBtn.textContent = '已完成本次导入';
          importMsg.innerHTML = `导入成功！游玩档案新增 <strong>${res.playedAdded}</strong>、更新 <strong>${res.playedUpdated}</strong>（跳过 ${res.playedSkipped}），收藏夹新增 <strong>${res.favAdded}</strong> · <a href="#/played" style="color:var(--accent);font-weight:600">前往游玩档案 →</a> · <a href="#/favorites" style="color:var(--accent);font-weight:600">前往收藏夹 →</a>`;
        } catch (err) {
          toast('导入失败：' + err.message, 'err', 4500);
          importMsg.textContent = '导入失败：' + err.message;
          importMsg.style.color = 'var(--rose)';
          confirmBtn.disabled = false;
          confirmBtn.textContent = '确认导入到本地档案';
        }
      });
    } catch (err) {
      bodyEl.innerHTML = `<div style="padding:16px;border-radius:10px;background:var(--surface-2);color:var(--rose);font-size:13px">拉取失败：${esc(err.message)}</div>`;
    } finally {
      fetchBtn.disabled = false;
    }
  };

  fetchBtn?.addEventListener('click', doFetch);
  userInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doFetch(); } });

  /* ---- 面板 1：Token 绑定 / 更新 / 解绑 ---- */
  app.querySelector('#vsTokenPage')?.addEventListener('click', () => {
    desktopHost.openExternal(vndbAcc?.tokenPageUrl || 'https://vndb.org/u/tokens');
  });
  app.querySelector('#vsBindBtn')?.addEventListener('click', async (e) => {
    const input = app.querySelector('#vsTokenInput');
    const msg = app.querySelector('#vsBindMsg');
    const token = (input?.value || '').trim();
    if (!token) { toast('请先粘贴 VNDB API Token', 'err'); return; }
    const btn = e.currentTarget;
    btn.disabled = true;
    if (msg) { msg.textContent = '正在向 VNDB 官网验证 Token 权限…'; msg.style.color = 'var(--text-2)'; }
    try {
      const res = await api.post('/api/vndb/account', { token });
      await refreshVndbAccount();
      if (res.canWrite) {
        toast(`已绑定 ${res.username}（${res.userId}），已开启 listwrite 写回权限！`, 'ok', 4500);
      } else {
        toast(`已绑定 ${res.username}，但该 Token 仍未勾选 listwrite 权限，请在 vndb.org/u/tokens 勾选后重新生成`, 'err', 6000);
      }
      renderVndbSync(app);
    } catch (err) {
      if (msg) { msg.textContent = '绑定失败：' + err.message; msg.style.color = 'var(--rose)'; }
      toast('绑定失败：' + err.message, 'err', 4500);
      btn.disabled = false;
    }
  });
  app.querySelector('#vsDefaultSync')?.addEventListener('change', async (e) => {
    try {
      await api.post('/api/vndb/account', { defaultSyncScore: e.target.checked });
      await refreshVndbAccount();
      toast(e.target.checked ? '已开启：打分时默认勾选同步到 VNDB 官网' : '已关闭：打分时默认仅保存在本地（可手动勾选同步）', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });
  app.querySelector('#vsDisconnect')?.addEventListener('click', async () => {
    if (!confirm('确认解除 VNDB 官网账号绑定并删除本机保存的 Token 吗？（不会影响本地游玩档案）')) return;
    try {
      await api.post('/api/vndb/account', { disconnect: true });
      await refreshVndbAccount();
      toast('已解除 VNDB 账号绑定', 'info');
      renderVndbSync(app);
    } catch (err) { toast(err.message, 'err'); }
  });
}

/* ==========================================================================
   8. 外部 AI 翻译接入专页 (#/ai-translate)
   ========================================================================== */
export async function renderAiTranslate(app) {
  desktopHost.setTitle('AI 翻译接入', app);
  const cfg = await api.get('/api/ai-translate/config').catch(() => state.aiTranslate || {
    enabled: false, active: false, protocol: 'openai', baseUrl: '', model: '', presets: [],
  });
  if (cfg) state.aiTranslate = cfg;
  const presets = Array.isArray(cfg.presets) ? cfg.presets : [];
  let selectedPresetId = cfg.presetId || 'deepseek';

  const SAMPLE_EN = 'In a quiet coastal town where time seems to stand still, a chance encounter under the cherry blossoms changes their fate forever.';
  const SAMPLE_JA = '季節外れの桜が舞う海辺の小さな町で、少年は不思議な記憶を持つ少女と出会い、止まっていた時間が再び動き出す。';

  app.innerHTML = `
    <div class="container" style="max-width:940px">
      <div class="section-head">
        <div>
          <h2 class="section-title">AI 翻译接入</h2>
          <div style="font-size:13px;color:var(--text-3);margin-top:4px">
            接入外部大模型或专业翻译 API，获得更流畅的视觉小说简介/角色翻译；未接入、关闭开关或接口异常时，自动无缝回退使用内置原生翻译
          </div>
        </div>
        <span class="chip ${cfg.active ? 'emerald' : 'active'}" id="aiStatusChip">
          ${cfg.active ? `已启用外部 AI · ${esc(cfg.model || cfg.protocol)}` : '当前：内置原生翻译'}
        </span>
      </div>

      <!-- 面板 1：总开关 & 服务商快捷模板 -->
      <div class="panel">
        <div class="switch-row" style="padding-top:0;margin-bottom:14px">
          <div>
            <div style="font-weight:700;font-size:15px">优先使用外部 AI 翻译</div>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">
              关闭时完全使用内置免费原生翻译（彩云小译 → MyMemory → 有道翻译）；开启后优先调用下方 AI 接口，若接口超时或出错仍会自动回退原生翻译，绝不卡死页面
            </div>
          </div>
          <label class="switch"><input type="checkbox" id="aiEnabled" ${cfg.enabled ? 'checked' : ''} /><span class="slider"></span></label>
        </div>

        <div class="switch-row" style="padding-top:4px;margin-bottom:14px">
          <div>
            <div style="font-weight:700">全站全要素翻译（标签、角色属性、未译标题、发售版本、备注与剧透内文）</div>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">
              开启后除作品简介外，词典未收录的 VNDB 标签、角色属性、无中文名的作品/发售版本标题、制作备注、推荐理由标签与剧透块内文都会由 AI 批量翻译并永久缓存在本机（当前已缓存 ${cfg.termCacheSize ?? 0} 条词条）
            </div>
          </div>
          <label class="switch"><input type="checkbox" id="aiFullTranslate" ${cfg.fullTranslate !== false ? 'checked' : ''} /><span class="slider"></span></label>
        </div>

        <div style="font-size:12.5px;font-weight:700;color:var(--text-2);margin-bottom:8px">一键填入常用服务商模板（兼容绝大多数 AI 与中转站）：</div>
        <div id="aiPresetGrid" style="display:flex;flex-wrap:wrap;gap:7px">
          ${presets.map((p) => `
            <button type="button" class="btn btn-sm ${selectedPresetId === p.id ? 'btn-primary' : ''}" data-preset-id="${esc(p.id)}" title="${esc(p.note || '')}">
              ${esc(p.name)}
            </button>`).join('')}
        </div>
        <div id="aiPresetNote" style="font-size:12px;color:var(--text-3);margin-top:8px">
          ${esc(presets.find((p) => p.id === selectedPresetId)?.note || '支持 OpenAI 兼容、Anthropic Claude、Google Gemini、DeepL 以及本地 Ollama / LM Studio')}
        </div>
      </div>

      <!-- 面板 2：接口参数配置 -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">接口参数配置</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">API Key 严格仅保存在本机 <code>user-data</code> 目录，绝不上传第三方，也绝不回传前端明文</div>
          </div>
          ${cfg.hasKey ? `<span class="chip emerald">已存 Key ${esc(cfg.apiKeyMasked || '')}</span>` : '<span class="chip">未存 API Key</span>'}
        </div>

        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:12px">
          <div class="field" style="margin:0">
            <label>接口协议</label>
            <select id="aiProtocol" class="select">
              <option value="openai" ${cfg.protocol === 'openai' ? 'selected' : ''}>OpenAI 兼容（DeepSeek/硅基/GPT/Qwen/GLM/Ollama/中转站）</option>
              <option value="anthropic" ${cfg.protocol === 'anthropic' ? 'selected' : ''}>Anthropic Claude（Messages API）</option>
              <option value="gemini" ${cfg.protocol === 'gemini' ? 'selected' : ''}>Google Gemini（原生 GenerateContent API）</option>
              <option value="deepl" ${cfg.protocol === 'deepl' ? 'selected' : ''}>DeepL API（Free / Pro / DeepLX）</option>
            </select>
          </div>
          <div class="field" style="margin:0">
            <label>API 地址（Base URL，自动补全路径）</label>
            <input type="text" id="aiBaseUrl" class="input" value="${esc(cfg.baseUrl || '')}" placeholder="例如 https://api.deepseek.com/v1" />
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:12px">
          <div class="field" style="margin:0">
            <label>API Key（本地 Ollama / LM Studio 可留空）</label>
            <div style="display:flex;gap:6px">
              <input type="password" id="aiApiKey" class="input" style="flex:1" placeholder="${cfg.hasKey ? `已保存 ${esc(cfg.apiKeyMasked || '')}（留空保持不变）` : '粘贴你的 API Key…'}" autocomplete="off" />
              ${cfg.hasKey ? '<button type="button" class="btn btn-sm" id="aiClearKeyBtn" title="清空已保存的 API Key">清空</button>' : ''}
            </div>
          </div>
          <div class="field" id="aiModelField" style="margin:0;${cfg.protocol === 'deepl' ? 'display:none' : ''}">
            <label>模型名称（Model）</label>
            <div style="display:flex;gap:6px">
              <input type="text" id="aiModel" class="input" list="aiModelDatalist" style="flex:1" value="${esc(cfg.model || '')}" placeholder="例如 deepseek-chat / gpt-4o-mini / gemini-2.5-flash" />
              <datalist id="aiModelDatalist"></datalist>
              <button type="button" class="btn btn-sm" id="aiFetchModelsBtn" title="从接口拉取可用模型列表">拉取模型</button>
            </div>
          </div>
        </div>

        <details style="margin-bottom:14px;padding:10px 12px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border)">
          <summary style="cursor:pointer;font-size:12.5px;font-weight:700;color:var(--text-2)">高级选项：自定义翻译提示词（Prompt）、温度与超时</summary>
          <div style="margin-top:12px;display:flex;flex-direction:column;gap:10px">
            <div class="field" style="margin:0">
              <label>自定义系统提示词（留空则使用内置视觉小说专业本地化提示词）</label>
              <textarea id="aiPrompt" class="textarea" rows="4" placeholder="${esc(cfg.defaultSystemPrompt || '')}">${esc(cfg.systemPrompt || '')}</textarea>
            </div>
            <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px">
              <div class="field" style="margin:0">
                <label>温度 Temperature（0.0 ~ 1.2，翻译推荐 0.1 ~ 0.3）</label>
                <input type="number" id="aiTemp" class="input" min="0" max="1.2" step="0.1" value="${esc(cfg.temperature ?? 0.2)}" />
              </div>
              <div class="field" style="margin:0">
                <label>单次超时时间（毫秒，5000 ~ 60000）</label>
                <input type="number" id="aiTimeout" class="input" min="5000" max="60000" step="1000" value="${esc(cfg.timeoutMs ?? 22000)}" />
              </div>
            </div>
          </div>
        </details>

        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
          <button type="button" class="btn btn-primary" id="aiSaveBtn">保存配置</button>
          <button type="button" class="btn accent-soft" id="aiQuickTestBtn">测试连通性</button>
          <button type="button" class="btn" id="aiClearCacheBtn">清空翻译缓存（用当前引擎重翻）</button>
          <button type="button" class="btn btn-danger" id="aiResetBtn" style="margin-left:auto">重置为原生翻译</button>
        </div>
        <div id="aiFormMsg" style="font-size:12.5px;color:var(--text-2);margin-top:10px">
          ${cfg.endpointPreview ? `实际请求地址：<code>${esc(cfg.endpointPreview)}</code>` : '未配置时默认使用内置原生翻译（彩云小译 / MyMemory / 有道翻译）'}
          ${cfg.stats?.ok ? ` · 已成功调用 ${cfg.stats.ok} 次${cfg.stats.lastLatencyMs ? `（最近耗时 ${cfg.stats.lastLatencyMs} ms）` : ''}` : ''}
        </div>
      </div>

      <!-- 面板 3：实时翻译试翻沙盒 -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">实时翻译试翻</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">保存前也可以直接用上方表单里的参数试翻一段英文或日文简介，确认翻译质量与响应速度</div>
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn btn-sm" id="aiSampleEnBtn">英文示例</button>
            <button type="button" class="btn btn-sm" id="aiSampleJaBtn">日文示例</button>
          </div>
        </div>
        <textarea id="aiSampleInput" class="textarea" rows="3" style="margin-bottom:10px">${esc(SAMPLE_EN)}</textarea>
        <div style="display:flex;gap:10px;align-items:center;margin-bottom:10px">
          <button type="button" class="btn btn-primary" id="aiRunSampleBtn">使用上方配置立即试翻</button>
          <span id="aiSampleMeta" style="font-size:12.5px;color:var(--text-3)"></span>
        </div>
        <div id="aiSampleOutput" style="padding:12px 14px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border);font-size:13.5px;line-height:1.7;color:var(--text-2);min-height:54px">
          点击「使用上方配置立即试翻」查看实际 AI 译文效果…
        </div>
      </div>
    </div>`;

  const enabledEl = app.querySelector('#aiEnabled');
  const fullTranslateEl = app.querySelector('#aiFullTranslate');
  const protocolEl = app.querySelector('#aiProtocol');
  const baseUrlEl = app.querySelector('#aiBaseUrl');
  const apiKeyEl = app.querySelector('#aiApiKey');
  const modelEl = app.querySelector('#aiModel');
  const modelFieldEl = app.querySelector('#aiModelField');
  const modelDatalist = app.querySelector('#aiModelDatalist');
  const promptEl = app.querySelector('#aiPrompt');
  const tempEl = app.querySelector('#aiTemp');
  const timeoutEl = app.querySelector('#aiTimeout');
  const formMsgEl = app.querySelector('#aiFormMsg');
  const presetNoteEl = app.querySelector('#aiPresetNote');
  let clearKeyFlag = false;

  const syncProtocolUi = () => {
    const p = protocolEl.value;
    if (modelFieldEl) modelFieldEl.style.display = p === 'deepl' ? 'none' : '';
    const fetchBtn = app.querySelector('#aiFetchModelsBtn');
    if (fetchBtn) fetchBtn.style.display = (p === 'openai' || p === 'gemini') ? '' : 'none';
  };
  syncProtocolUi();
  protocolEl?.addEventListener('change', syncProtocolUi);

  const collectForm = () => ({
    enabled: Boolean(enabledEl?.checked),
    fullTranslate: fullTranslateEl ? Boolean(fullTranslateEl.checked) : true,
    presetId: selectedPresetId,
    protocol: protocolEl?.value || 'openai',
    baseUrl: (baseUrlEl?.value || '').trim(),
    model: (modelEl?.value || '').trim(),
    apiKey: (apiKeyEl?.value || '').trim(),
    clearKey: clearKeyFlag,
    systemPrompt: (promptEl?.value || '').trim(),
    temperature: Number(tempEl?.value || 0.2),
    timeoutMs: Number(timeoutEl?.value || 22000),
  });

  app.querySelectorAll('#aiPresetGrid [data-preset-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.presetId;
      const p = presets.find((x) => x.id === id);
      if (!p) return;
      selectedPresetId = p.id;
      app.querySelectorAll('#aiPresetGrid [data-preset-id]').forEach((b) => b.classList.toggle('btn-primary', b.dataset.presetId === id));
      protocolEl.value = p.protocol;
      if (p.baseUrl) baseUrlEl.value = p.baseUrl;
      if (p.model !== undefined) modelEl.value = p.model;
      if (presetNoteEl) presetNoteEl.textContent = p.note || '';
      syncProtocolUi();
      toast(`已套用「${p.name}」模板，填好${p.needsKey ? ' API Key ' : '模型名'}即可保存或试翻`, 'info', 2800);
    });
  });

  app.querySelector('#aiClearKeyBtn')?.addEventListener('click', () => {
    clearKeyFlag = true;
    apiKeyEl.value = '';
    apiKeyEl.placeholder = '已标记清空 API Key，点击「保存配置」生效';
    toast('已标记清空 API Key，点保存后生效', 'info');
  });

  // 顶栏开关快速切换（已有配置时直接生效）
  enabledEl?.addEventListener('change', async () => {
    const wantOn = enabledEl.checked;
    if (!wantOn) {
      try {
        await api.post('/api/ai-translate/config', { enabled: false });
        await refreshAiTranslate();
        toast('已关闭外部 AI 翻译，当前已切回内置原生翻译', 'info');
        renderAiTranslate(app);
      } catch (err) { toast(err.message, 'err'); }
    } else if (cfg.baseUrl && (cfg.hasKey || /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(cfg.baseUrl))) {
      try {
        await api.post('/api/ai-translate/config', collectForm());
        await refreshAiTranslate();
        toast('已开启外部 AI 翻译！', 'ok');
        renderAiTranslate(app);
      } catch (err) {
        toast('请先补全下方配置再点击「保存配置」：' + err.message, 'info', 4000);
      }
    }
  });

  fullTranslateEl?.addEventListener('change', async () => {
    if (!cfg.baseUrl) return;
    try {
      await api.post('/api/ai-translate/config', { fullTranslate: fullTranslateEl.checked });
      await refreshAiTranslate();
      toast(fullTranslateEl.checked ? '已开启全站全要素 AI 翻译（标签/属性/标题/备注/剧透全覆盖）' : '已切换为仅 AI 翻译简介正文', 'ok', 3500);
    } catch (err) { toast(err.message, 'err'); }
  });

  app.querySelector('#aiSaveBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const saved = await api.post('/api/ai-translate/config', collectForm());
      clearKeyFlag = false;
      await refreshAiTranslate();
      toast(saved.active ? `保存成功！已启用外部 AI 翻译（${saved.model || saved.protocol}）` : '配置已保存（未开启开关，当前仍使用内置原生翻译）', 'ok', 4200);
      renderAiTranslate(app);
    } catch (err) {
      formMsgEl.textContent = '保存失败：' + err.message;
      formMsgEl.style.color = 'var(--rose)';
      toast('保存失败：' + err.message, 'err', 4500);
      btn.disabled = false;
    }
  });

  app.querySelector('#aiFetchModelsBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '拉取中…';
    try {
      const r = await api.post('/api/ai-translate/models', { config: collectForm() });
      modelDatalist.innerHTML = (r.models || []).map((m) => `<option value="${esc(m)}"></option>`).join('');
      if (r.models?.length && !modelEl.value.trim()) modelEl.value = r.models[0];
      toast(`拉取到 ${r.count} 个可用模型，可在模型输入框下拉选择`, 'ok', 3600);
      modelEl.focus();
    } catch (err) {
      toast('拉取模型失败：' + err.message, 'err', 4500);
    } finally {
      btn.disabled = false;
      btn.textContent = '拉取模型';
    }
  });

  const runLiveTest = async (sampleText, triggerBtn) => {
    const outEl = app.querySelector('#aiSampleOutput');
    const metaEl = app.querySelector('#aiSampleMeta');
    if (triggerBtn) triggerBtn.disabled = true;
    if (metaEl) { metaEl.textContent = '正在请求 AI 接口翻译…'; metaEl.style.color = 'var(--text-2)'; }
    if (outEl) { outEl.textContent = '正在等待外部 AI 返回译文…'; outEl.style.color = 'var(--text-3)'; }
    try {
      const r = await api.post('/api/ai-translate/test', { sampleText, config: collectForm() });
      if (outEl) { outEl.textContent = r.translated; outEl.style.color = 'var(--text)'; }
      if (metaEl) { metaEl.textContent = `测试成功！耗时 ${r.latencyMs} ms`; metaEl.style.color = 'var(--emerald)'; }
      toast(`AI 翻译接口连通正常（耗时 ${r.latencyMs} ms）`, 'ok', 3600);
    } catch (err) {
      if (outEl) { outEl.textContent = '调用失败：' + err.message; outEl.style.color = 'var(--rose)'; }
      if (metaEl) { metaEl.textContent = '测试失败'; metaEl.style.color = 'var(--rose)'; }
      toast('AI 翻译测试失败：' + err.message, 'err', 5000);
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  };

  app.querySelector('#aiQuickTestBtn')?.addEventListener('click', (e) => {
    runLiveTest(app.querySelector('#aiSampleInput')?.value || SAMPLE_EN, e.currentTarget);
  });
  app.querySelector('#aiRunSampleBtn')?.addEventListener('click', (e) => {
    runLiveTest(app.querySelector('#aiSampleInput')?.value || SAMPLE_EN, e.currentTarget);
  });
  app.querySelector('#aiSampleEnBtn')?.addEventListener('click', () => {
    const inp = app.querySelector('#aiSampleInput');
    if (inp) inp.value = SAMPLE_EN;
  });
  app.querySelector('#aiSampleJaBtn')?.addEventListener('click', () => {
    const inp = app.querySelector('#aiSampleInput');
    if (inp) inp.value = SAMPLE_JA;
  });

  app.querySelector('#aiClearCacheBtn')?.addEventListener('click', async () => {
    if (!confirm('确认清空本地已缓存的简介/标签译文吗？清空后再次打开作品详情页，会使用当前选中的翻译引擎重新翻译（不影响个人游玩档案与收藏）。')) return;
    try {
      const r = await api.post('/api/ai-translate/clear-cache', {});
      toast(`已清空 ${r.cleared} 条历史翻译缓存，重新打开作品详情即可体验新引擎翻译！`, 'ok', 4200);
    } catch (err) { toast(err.message, 'err'); }
  });

  app.querySelector('#aiResetBtn')?.addEventListener('click', async () => {
    if (!confirm('确认清除外部 AI 翻译配置与本机 API Key，并恢复为默认内置原生翻译吗？')) return;
    try {
      await api.post('/api/ai-translate/config', { reset: true });
      await refreshAiTranslate();
      toast('已重置为内置原生翻译', 'info');
      renderAiTranslate(app);
    } catch (err) { toast(err.message, 'err'); }
  });
}

/* ==========================================================================
   9. Galgame B50 成绩图生成器 + QQ 机器人接入 (#/b50)
   ========================================================================== */
export async function renderB50(app, query = {}) {
  if (query?.tab === 'qq') {
    await renderQqBotTab(app);
    return;
  }
  desktopHost.setTitle('Galgame B50 成绩图', app);
  const defaultName = state.vndbAccount?.username || 'Galgame 玩家';

  const cfg = {
    source: 'local',
    vndbUser: state.vndbAccount?.username || state.vndbAccount?.userId || '',
    splitMode: 'year',
    theme: 'prism',
    cardColorMode: 'rating',
    playerName: defaultName,
    subtitle: 'VNDB 视觉小说典藏馆 · 客观官方分 B50',
    blurAdult: false,
    avatarDataUrl: null,
    bgDataUrl: null,
  };
  let currentData = null;
  let rendering = false;
  let pendingRedraw = false;

  app.innerHTML = `
    <div class="container" style="max-width:1180px">
      <div class="section-head">
        <div>
          <h2 class="section-title">Galgame B50 成绩图生成器</h2>
          <div style="font-size:13px;color:var(--text-3);margin-top:4px">
            致敬舞萌 maimai DX PRiSM B50：上方 B35 历史殿堂 + 下方 B15 最近一年，100% 客观 VNDB 官方分算分，自评仅作展示不掺水分
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-primary" id="b50DownloadBtn" disabled>下载高清 PNG</button>
          <button type="button" class="btn accent-soft" id="b50CopyBtn" disabled>复制图片</button>
          <button type="button" class="btn" id="b50RefreshLiveBtn">同步今日官网分</button>
        </div>
      </div>

      <div class="tabs-bar">
        <a class="tab-btn active" href="#/b50">🌈 B50 成绩图工坊</a>
        <a class="tab-btn" href="#/b50?tab=qq">🤖 QQ 机器人接入（/gal b50）${state.qqBot?.connected ? ' · 已连' : ''}</a>
      </div>

      <!-- 配置面板 -->
      <div class="panel">
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:12px">
          <div class="field" style="margin:0">
            <label>数据来源</label>
            <div class="segmented" id="b50SourceSeg" style="width:100%">
              <button type="button" class="active" data-src="local" style="flex:1">本地游玩档案</button>
              <button type="button" data-src="vndb" style="flex:1">VNDB 官网账号</button>
            </div>
          </div>

          <div class="field" style="margin:0">
            <label>B35 / B15 分区规则</label>
            <div class="segmented" id="b50SplitSeg" style="width:100%">
              <button type="button" class="active" data-split="year" style="flex:1">历史35 + 近一年15</button>
              <button type="button" data-split="all" style="flex:1">全历史 Top 50</button>
            </div>
          </div>

          <div class="field" style="margin:0">
            <label>背景主题皮肤</label>
            <select id="b50Theme" class="select">
              <option value="prism" selected>🌈 舞萌 PRiSM 极光彩虹（默认）</option>
              <option value="obsidian">🌌 暗夜星海（深色）</option>
              <option value="sakura">🌸 樱花物语（粉紫）</option>
            </select>
          </div>

          <div class="field" style="margin:0">
            <label>单张卡片颜色框规则</label>
            <select id="b50CardColor" class="select">
              <option value="rating" selected>按 VNDB 官方分档位（推荐）</option>
              <option value="length">按作品时长体量（极短→极长）</option>
            </select>
          </div>
        </div>

        <div id="b50VndbUserRow" hidden style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;padding:10px 12px;border-radius:10px;background:var(--surface-2)">
          <input type="text" id="b50VndbUser" class="input" style="flex:1;min-width:220px" value="${esc(cfg.vndbUser)}" placeholder="输入任意 VNDB 用户名或 uID（如 wanhua111 / u12345）…" />
          <button type="button" class="btn btn-primary" id="b50FetchVndbBtn">拉取官网列表生成 B50</button>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:12px">
          <div class="field" style="margin:0">
            <label>玩家昵称（显示在名片顶部）</label>
            <input type="text" id="b50Nick" class="input" value="${esc(cfg.playerName)}" maxlength="32" />
          </div>
          <div class="field" style="margin:0">
            <label>个性签名 / 副标题</label>
            <input type="text" id="b50Sub" class="input" value="${esc(cfg.subtitle)}" maxlength="64" />
          </div>
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;padding-top:4px">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
            <label class="btn btn-sm" style="cursor:pointer">上传自定义背景<input type="file" id="b50BgFile" accept="image/*" hidden /></label>
            <button type="button" class="btn btn-sm" id="b50ClearBg" hidden>清除背景</button>
            <label class="btn btn-sm" style="cursor:pointer">上传自定义头像<input type="file" id="b50AvatarFile" accept="image/*" hidden /></label>
            <button type="button" class="btn btn-sm" id="b50ClearAvatar" hidden>默认头像</button>
          </div>
          <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;color:var(--text-2);cursor:pointer">
            <input type="checkbox" id="b50BlurAdult" ${cfg.blurAdult ? 'checked' : ''} style="accent-color:var(--accent)" />
            仅模糊 VNDB 标为露骨的封面（发 B 站 / 群聊防和谐）
          </label>
        </div>
      </div>

      <!-- 实时数据摘要条 -->
      <div class="panel" id="b50SummaryBar" style="padding:14px 18px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between">
        <span style="color:var(--text-2);font-size:13px">正在汇总你的 B50 数据并绘制高清预览图…</span>
      </div>

      <!-- 高清预览画布 -->
      <div class="panel" style="padding:16px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px">
          <span style="font-size:13px;font-weight:700;color:var(--text-2)" id="b50CanvasHint">高清成绩图预览（点击图片可全屏放大查看）</span>
          <span class="chip" id="b50ResChip">1640 × 2150 PNG</span>
        </div>
        <div id="b50Stage" style="position:relative;border-radius:14px;overflow:hidden;background:var(--surface-2);min-height:240px;display:flex;align-items:center;justify-content:center">
          <canvas id="b50Canvas" style="width:100%;height:auto;display:block;cursor:zoom-in"></canvas>
        </div>
      </div>

      <!-- 规则说明折叠卡 -->
      <details class="panel" style="padding:14px 18px">
        <summary style="cursor:pointer;font-weight:700;font-size:13.5px;color:var(--text-2)">查看 Galgame B50 客观算分与评分框规则（致敬 maimai DX）</summary>
        <div style="margin-top:12px;font-size:12.5px;color:var(--text-2);line-height:1.75">
          <p style="margin:0 0 8px"><strong>1. 100% 客观算分（防自刷水分、零时长歧视）</strong>：每部作品的单作 Rating 仅根据 <strong>VNDB 官方全网评分</strong> 平滑阶梯换算（6.0→210、7.0→260、7.5→285、8.0→305、8.5→322、9.0→338），短篇、中篇、长篇完全平权；你的<strong>个人自评与星级</strong>仅作卡片底部纯展示印记，绝不参与算分。</p>
          <p style="margin:0 0 8px"><strong>2. B35 + B15 累加总分框</strong>：上方 B35 取历史游玩最高 35 部，下方 B15 取最近 365 天通关最高 15 部，50 格相加对应舞萌 12 档评分框：白(&lt;1000) → 蓝(1000) → 绿(2000) → 黄(4000) → 红(7000) → 紫(10000) → 铜(12000) → 银(13000) → <strong>金(14000)</strong> → <strong>白金(14500)</strong> → <strong>🌈 彩虹框(15000+)</strong> → <strong>🌈 极·彩虹框(16000+)</strong>。</p>
          <p style="margin:0"><strong>3. 单张卡片配色与段位牌</strong>：默认按 VNDB 官方分客观分色（≥8.50 白底紫边 <code>SSS+</code> 殿堂神作、8.00–8.49 紫卡 <code>SSS</code>、7.50–7.99 红卡 <code>SS+</code>、7.00–7.49 黄卡 <code>SS</code>、&lt;7.00 绿卡）；你的<strong>生涯游玩总数</strong>独立显示为顶部金色「生涯段位牌」（初段 → 十段 → 真传 → 皆传 → 推土机神）。</p>
        </div>
      </details>
    </div>`;

  const canvas = app.querySelector('#b50Canvas');
  const summaryBar = app.querySelector('#b50SummaryBar');
  const canvasHint = app.querySelector('#b50CanvasHint');
  const resChip = app.querySelector('#b50ResChip');
  const dlBtn = app.querySelector('#b50DownloadBtn');
  const copyBtn = app.querySelector('#b50CopyBtn');
  const liveBtn = app.querySelector('#b50RefreshLiveBtn');
  const vndbRow = app.querySelector('#b50VndbUserRow');
  const vndbInput = app.querySelector('#b50VndbUser');
  const nickInput = app.querySelector('#b50Nick');
  const subInput = app.querySelector('#b50Sub');

  const updateSummaryBar = (data) => {
    const s = data.summary;
    const f = s.frame;
    const nextHint = f.next
      ? `距离 <strong>${esc(f.next.name)} (${f.next.min.toLocaleString()})</strong> 还差 <strong>${f.next.delta}</strong> 分`
      : '已达成最高 <strong>🌈 极·彩虹框</strong> 殿堂！';
    summaryBar.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
        <span class="chip ${f.min >= 15000 ? 'emerald' : f.min >= 14000 ? 'gold' : 'active'}" style="font-size:13px;font-weight:800">
          ${esc(f.name)} · ${s.totalRating.toLocaleString()}
        </span>
        <span class="chip">B35: ${s.b35Rating} (${s.b35Count}/35)</span>
        <span class="chip">B15: ${s.b15Rating} (${s.b15Count}/15)</span>
        <span class="chip gold">${esc(s.dan.name)} · 共 ${s.totalPlayed} 部</span>
        ${s.avgOfficialRating10 != null ? `<span class="chip">B50 均分 ${s.avgOfficialRating10.toFixed(2)}</span>` : ''}
        ${s.refreshedLive ? '<span class="chip emerald">已同步今日官网分</span>' : ''}
      </div>
      <div style="font-size:12.5px;color:var(--text-2)">${nextHint}</div>`;
  };

  const redraw = async () => {
    if (!currentData) return;
    if (rendering) {
      pendingRedraw = true;
      return;
    }
    rendering = true;
    pendingRedraw = false;
    dlBtn.disabled = true;
    copyBtn.disabled = true;
    canvasHint.textContent = '正在渲染高清成绩图…';
    try {
      const { width, height } = await renderB50Canvas(canvas, currentData, cfg);
      if (resChip) resChip.textContent = `${width} × ${height} PNG`;
      canvasHint.textContent = '高清成绩图已就绪（点击预览图可全屏放大查看）';
      dlBtn.disabled = false;
      copyBtn.disabled = false;
    } catch (err) {
      canvasHint.textContent = '绘制失败：' + err.message;
      toast('绘制 B50 失败：' + err.message, 'err');
    } finally {
      rendering = false;
      if (pendingRedraw) {
        pendingRedraw = false;
        void redraw();
      }
    }
  };

  const loadData = async ({ refreshLive = false } = {}) => {
    dlBtn.disabled = true;
    copyBtn.disabled = true;
    liveBtn.disabled = true;
    summaryBar.innerHTML = `<span style="color:var(--text-2);font-size:13px">${refreshLive ? '正在向 VNDB 官网同步今日最新评分…' : cfg.source === 'vndb' ? `正在拉取 VNDB 账号「${esc(cfg.vndbUser)}」的列表…` : '正在读取本地游玩档案并计算 B50…'}</span>`;
    try {
      const payload = {
        source: cfg.source,
        splitMode: cfg.splitMode,
        refreshLive,
        ...(cfg.source === 'vndb' ? { user: cfg.vndbUser } : {}),
      };
      const data = await api.post('/api/b50', payload);
      currentData = data;
      if (cfg.source === 'vndb' && data.summary?.playerName) {
        cfg.playerName = data.summary.playerName;
        if (nickInput) nickInput.value = cfg.playerName;
      }
      updateSummaryBar(data);
      if (refreshLive) toast('已同步今日最新 VNDB 官方评分！', 'ok');
      await redraw();
    } catch (err) {
      summaryBar.innerHTML = `<span style="color:var(--rose);font-size:13px">加载失败：${esc(err.message)}</span>`;
      toast('加载 B50 失败：' + err.message, 'err', 4500);
    } finally {
      liveBtn.disabled = false;
    }
  };

  // 数据源切换
  app.querySelectorAll('#b50SourceSeg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      cfg.source = btn.dataset.src;
      app.querySelectorAll('#b50SourceSeg button').forEach((b) => b.classList.toggle('active', b === btn));
      vndbRow.hidden = cfg.source !== 'vndb';
      if (cfg.source === 'local') {
        cfg.playerName = state.vndbAccount?.username || 'Galgame 玩家';
        if (nickInput) nickInput.value = cfg.playerName;
        loadData();
      } else if (cfg.vndbUser) {
        loadData();
      }
    });
  });

  app.querySelector('#b50FetchVndbBtn')?.addEventListener('click', () => {
    const u = (vndbInput?.value || '').trim();
    if (!u) { toast('请先输入 VNDB 用户名或 uID', 'err'); return; }
    cfg.vndbUser = u;
    loadData();
  });
  vndbInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); app.querySelector('#b50FetchVndbBtn')?.click(); }
  });

  // 分区模式切换
  app.querySelectorAll('#b50SplitSeg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      cfg.splitMode = btn.dataset.split;
      app.querySelectorAll('#b50SplitSeg button').forEach((b) => b.classList.toggle('active', b === btn));
      loadData();
    });
  });

  // 外观选项即时重绘
  app.querySelector('#b50Theme')?.addEventListener('change', (e) => { cfg.theme = e.target.value; redraw(); });
  app.querySelector('#b50CardColor')?.addEventListener('change', (e) => { cfg.cardColorMode = e.target.value; redraw(); });
  app.querySelector('#b50BlurAdult')?.addEventListener('change', (e) => { cfg.blurAdult = e.target.checked; redraw(); });

  let textTimer = null;
  const onTextEdit = () => {
    cfg.playerName = nickInput?.value || '';
    cfg.subtitle = subInput?.value || '';
    clearTimeout(textTimer);
    textTimer = setTimeout(redraw, 260);
  };
  nickInput?.addEventListener('input', onTextEdit);
  subInput?.addEventListener('input', onTextEdit);

  // 自定义背景 / 头像上传
  const readDataUrl = (file) => new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('读取图片失败'));
    fr.readAsDataURL(file);
  });
  const clearBgBtn = app.querySelector('#b50ClearBg');
  const clearAvBtn = app.querySelector('#b50ClearAvatar');
  app.querySelector('#b50BgFile')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    cfg.bgDataUrl = await readDataUrl(f);
    if (clearBgBtn) clearBgBtn.hidden = false;
    redraw();
  });
  clearBgBtn?.addEventListener('click', () => { cfg.bgDataUrl = null; clearBgBtn.hidden = true; redraw(); });

  app.querySelector('#b50AvatarFile')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    cfg.avatarDataUrl = await readDataUrl(f);
    if (clearAvBtn) clearAvBtn.hidden = false;
    redraw();
  });
  clearAvBtn?.addEventListener('click', () => { cfg.avatarDataUrl = null; clearAvBtn.hidden = true; redraw(); });

  // 同步今日实时官网分
  liveBtn?.addEventListener('click', () => loadData({ refreshLive: true }));

  // 点击预览图放大查看
  canvas?.addEventListener('click', () => {
    if (!currentData || rendering) return;
    try {
      const url = canvas.toDataURL('image/png');
      openLightbox([{ url, caption: `${cfg.playerName || 'Galgame'} 的 VNDB B50 成绩图（总分 ${currentData.summary.totalRating}）` }], 0);
    } catch { /* ignore */ }
  });

  // 导出高清 PNG
  dlBtn?.addEventListener('click', () => {
    if (!currentData || rendering) return;
    const safeName = (cfg.playerName || 'player').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 24);
    const day = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `VNDB-B50-${safeName}-${day}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('已开始下载高清 Galgame B50 成绩图！', 'ok');
  });

  // 复制图片到剪贴板
  copyBtn?.addEventListener('click', async () => {
    if (!currentData || rendering) return;
    try {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob || !navigator.clipboard || typeof ClipboardItem === 'undefined') {
        throw new Error('当前环境不支持直接复制图片，请点击「下载高清 PNG」');
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast('高清 B50 成绩图已复制到剪贴板，可直接粘贴发群！', 'ok', 3600);
    } catch (err) {
      toast(err.message || '复制失败，请直接下载 PNG', 'err', 4200);
    }
  });

  await loadData();
}

async function renderQqBotTab(app) {
  desktopHost.setTitle('QQ 机器人接入 · Galgame B50', app);
  const st = await api.get('/api/qq-bot/status').catch(() => state.qqBot || { enabled: false, connected: false, config: {}, bindings: [], logs: [] });
  if (st) state.qqBot = st;
  const c = st.config || {};
  const prefix = c.prefix || '/gal';
  const badgeCls = st.connected ? 'emerald' : st.enabled ? 'gold' : '';
  const badgeText = st.connected
    ? `已连接小号${st.selfId ? ' QQ:' + st.selfId : ''}`
    : st.connecting
      ? '正在连接 OneBot…'
      : st.enabled
        ? '等待 NapCatQQ 连接'
        : '未启用';

  app.innerHTML = `
    <div class="container" style="max-width:1020px">
      <div class="section-head">
        <div>
          <h2 class="section-title">QQ 机器人接入（OneBot v11）</h2>
          <div style="font-size:13px;color:var(--text-3);margin-top:4px">
            对接本机 NapCatQQ / LLOneBot 登录的 QQ 小号：群聊或私聊发送 <code>${esc(prefix)} b50</code> 即可读取 VNDB 列表/Token 并自动回传高清 PRiSM B50 图
          </div>
        </div>
        <span class="chip ${badgeCls}">${esc(badgeText)}</span>
      </div>

      <div class="tabs-bar">
        <a class="tab-btn" href="#/b50">🌈 B50 成绩图工坊</a>
        <a class="tab-btn active" href="#/b50?tab=qq">🤖 QQ 机器人接入（${esc(prefix)} b50）</a>
      </div>

      <!-- 面板 1：连接开关与参数 -->
      <div class="panel">
        <div class="switch-row" style="padding-top:0;margin-bottom:14px">
          <div>
            <div style="font-weight:700;font-size:15px">启用 QQ 机器人（OneBot v11 正向 WebSocket）</div>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">
              开启后本软件会自动连接 NapCatQQ / LLOneBot 暴露的 WebSocket 地址；挂机时可将本窗口最小化到托盘后台常驻
            </div>
          </div>
          <label class="switch"><input type="checkbox" id="qqEnabled" ${st.enabled ? 'checked' : ''} /><span class="slider"></span></label>
        </div>

        ${st.lastError && st.enabled && !st.connected ? `
          <div style="padding:10px 12px;border-radius:10px;background:rgba(244,63,94,0.10);border:1px solid rgba(244,63,94,0.32);color:var(--rose);font-size:12.5px;margin-bottom:12px">
            连接提示：${esc(st.lastError)}
          </div>` : ''}

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:12px">
          <div class="field" style="margin:0">
            <label>OneBot v11 WebSocket 地址</label>
            <input type="text" id="qqWsUrl" class="input" value="${esc(c.wsUrl || 'ws://127.0.0.1:3001')}" placeholder="ws://127.0.0.1:3001" />
          </div>
          <div class="field" style="margin:0">
            <label>Access Token（NapCatQQ 未设可留空）</label>
            <div style="display:flex;gap:6px">
              <input type="password" id="qqToken" class="input" style="flex:1" placeholder="${c.hasAccessToken ? `已保存 ${esc(c.accessTokenMasked || '')}（留空保持不变）` : '留空表示无 Token'}" autocomplete="off" />
              ${c.hasAccessToken ? '<button type="button" class="btn btn-sm" id="qqClearTokenBtn">清空</button>' : ''}
            </div>
          </div>
          <div class="field" style="margin:0">
            <label>触发指令前缀</label>
            <input type="text" id="qqPrefix" class="input" value="${esc(prefix)}" placeholder="/gal" />
          </div>
          <div class="field" style="margin:0">
            <label>你的主 QQ 号（可选，未绑 Token 时读本机档案）</label>
            <input type="text" id="qqOwner" class="input" value="${esc(c.ownerQQ || '')}" placeholder="例如 123456789（可留空）" />
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-bottom:12px">
          <div class="field" style="margin:0">
            <label>默认出图主题</label>
            <select id="qqTheme" class="select">
              <option value="prism" ${c.defaultTheme === 'prism' ? 'selected' : ''}>🌈 舞萌 PRiSM 彩虹</option>
              <option value="obsidian" ${c.defaultTheme === 'obsidian' ? 'selected' : ''}>🌌 暗夜星海</option>
              <option value="sakura" ${c.defaultTheme === 'sakura' ? 'selected' : ''}>🌸 樱花物语</option>
            </select>
          </div>
          <div class="field" style="margin:0">
            <label>默认分区模式</label>
            <select id="qqSplit" class="select">
              <option value="year" ${c.defaultSplitMode !== 'all' ? 'selected' : ''}>B35 历史 + B15 近一年</option>
              <option value="all" ${c.defaultSplitMode === 'all' ? 'selected' : ''}>全历史 Top 50</option>
            </select>
          </div>
          <div class="field" style="margin:0">
            <label>单用户防刷冷却（秒）</label>
            <input type="number" id="qqCooldown" class="input" min="0" max="300" value="${esc(c.cooldownSec ?? 10)}" />
          </div>
          <div class="field" style="margin:0">
            <label>允许响应的群号（留空=所有群）</label>
            <input type="text" id="qqGroups" class="input" value="${esc((c.allowGroups || []).join(', '))}" placeholder="逗号分隔，留空不限制" />
          </div>
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:14px;align-items:center;margin-bottom:14px;font-size:12.5px;color:var(--text-2)">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
            <input type="checkbox" id="qqOwnerFallback" ${c.ownerUseLocalFallback !== false ? 'checked' : ''} style="accent-color:var(--accent)" />
            主 QQ 号未单独绑定时，直接读取本软件本地游玩档案出图
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
            <input type="checkbox" id="qqBlurAdult" ${c.blurAdult ? 'checked' : ''} style="accent-color:var(--accent)" />
            机器人发图时模糊露骨封面（群聊防和谐）
          </label>
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
          <button type="button" class="btn btn-primary" id="qqSaveBtn">保存配置并应用</button>
          <button type="button" class="btn" id="qqReconnectBtn" ${!st.enabled ? 'disabled' : ''}>立即重连</button>
          <button type="button" class="btn" id="qqRefreshBtn">刷新状态与日志</button>
          <span style="font-size:12.5px;color:var(--text-3);margin-left:auto">
            已收指令 ${st.stats?.commands || 0} · 已出图 ${st.stats?.b50Sent || 0} · 绑定用户 ${st.bindingCount || 0}
          </span>
        </div>
      </div>

      <!-- 面板 2：一键模拟测试（无需先装 NapCatQQ 也能当场测试！） -->
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">本地指令模拟器（实测 /gal b50 全链路出图）</h3>
            <div style="font-size:12.5px;color:var(--text-3);margin-top:2px">还没装好 NapCatQQ 之前，可以直接在这里输入 QQ 指令测试绑定、查分与离屏渲染出图</div>
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
          <select id="qqSimType" class="select" style="width:110px">
            <option value="private">私聊模拟</option>
            <option value="group">群聊模拟</option>
          </select>
          <input type="text" id="qqSimQQ" class="input" style="width:140px" value="${esc(c.ownerQQ || '10001')}" placeholder="模拟 QQ 号" />
          <input type="text" id="qqSimText" class="input" style="flex:1;min-width:220px" value="${esc(`${prefix} b50 ${state.vndbAccount?.username || ''}`.trim())}" placeholder="输入指令，如 /gal b50 或 /gal help" />
          <button type="button" class="btn btn-primary" id="qqSimBtn">模拟发送</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
          <button type="button" class="btn btn-sm" data-sim-cmd="${esc(prefix + ' help')}">${esc(prefix)} help</button>
          <button type="button" class="btn btn-sm" data-sim-cmd="${esc(prefix + ' b50 ' + (state.vndbAccount?.username || 'wanhua111'))}">${esc(prefix)} b50 ${esc(state.vndbAccount?.username || 'wanhua111')}</button>
          <button type="button" class="btn btn-sm" data-sim-cmd="${esc(prefix + ' b50 ' + (state.vndbAccount?.username || 'wanhua111') + ' 暗夜')}">${esc(prefix)} b50 … 暗夜</button>
        </div>
        <div id="qqSimOut" style="padding:12px 14px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border);font-size:13px;color:var(--text-2);white-space:pre-wrap">
          点击「模拟发送」查看机器人回复文字与离屏渲染出的 B50 图片…
        </div>
      </div>

      <!-- 面板 3：已绑定 QQ 用户 & 最近日志 -->
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px">
        <div class="panel" style="margin:0">
          <div class="panel-head"><h3 class="panel-title">已绑定的 QQ 用户 (${st.bindingCount || 0})</h3></div>
          ${(st.bindings || []).length ? `
            <div style="display:flex;flex-direction:column;gap:6px;max-height:240px;overflow-y:auto">
              ${st.bindings.map((b) => `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:8px;background:var(--surface-2);font-size:12.5px">
                  <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                    <strong>QQ ${esc(b.qq)}</strong> → ${esc(b.username || b.userId)}
                    ${b.canRead ? '<span class="chip emerald" style="font-size:10.5px;padding:1px 6px;margin-left:4px">私密Token</span>' : '<span class="chip" style="font-size:10.5px;padding:1px 6px;margin-left:4px">公开</span>'}
                  </span>
                  <button type="button" class="btn btn-sm btn-danger" data-qq-unbind="${esc(b.qq)}">解绑</button>
                </div>`).join('')}
            </div>` : '<div style="color:var(--text-3);font-size:12.5px">暂无 QQ 绑定记录。群友私聊小号发送 <code>/gal token &lt;Token&gt;</code> 或群聊发送 <code>/gal bind &lt;用户名&gt;</code> 后会显示在这里。</div>'}
        </div>

        <div class="panel" style="margin:0">
          <div class="panel-head"><h3 class="panel-title">最近运行日志</h3></div>
          ${(st.logs || []).length ? `
            <div style="display:flex;flex-direction:column;gap:5px;max-height:240px;overflow-y:auto;font-family:var(--mono);font-size:11.5px">
              ${st.logs.map((l) => `
                <div style="color:${l.level === 'err' ? 'var(--rose)' : l.level === 'ok' ? 'var(--emerald)' : l.level === 'warn' ? 'var(--gold)' : 'var(--text-2)'}">
                  [${esc(l.at.slice(11, 19))}] ${esc(l.msg)}
                </div>`).join('')}
            </div>` : '<div style="color:var(--text-3);font-size:12.5px">暂无日志。</div>'}
        </div>
      </div>

      <!-- 面板 4：NapCatQQ 3 步接入指南 -->
      <div class="panel" style="margin-top:14px">
        <div class="panel-head"><h3 class="panel-title">NapCatQQ 小号 3 步快速对接指南</h3></div>
        <div style="font-size:13px;color:var(--text-2);line-height:1.85">
          <strong>第 1 步</strong>：在本机安装并启动 <strong>NapCatQQ</strong>（或 LLOneBot），扫码登录你的 <strong>QQ 小号</strong>（请勿用主号）。<br/>
          <strong>第 2 步</strong>：在 NapCatQQ 的 WebUI → <strong>网络配置</strong> 中新建一个 <strong>「WebSocket 服务器（正向 WS）」</strong>，监听 <code>127.0.0.1</code>、端口 <code>3001</code>（如设置了 Token，一并填到上方 Access Token 栏）。<br/>
          <strong>第 3 步</strong>：打开上方 <strong>「启用 QQ 机器人」</strong> 开关点 <strong>「保存配置并应用」</strong>，看到右上角变绿显示 <code>已连接小号</code> 后，即可对着小号发送：<br/>
          • 私聊小号发 <code>${esc(prefix)} token 你的VNDB_API_Token</code>（仅私聊允许，支持读取私密列表！）<br/>
          • 群聊或私聊发 <code>${esc(prefix)} b50</code>（或 <code>${esc(prefix)} b50 用户名</code> / <code>${esc(prefix)} b50 all 暗夜</code>）即可自动回复高清 B50 成绩图！
        </div>
      </div>
    </div>`;

  let clearToken = false;
  app.querySelector('#qqClearTokenBtn')?.addEventListener('click', () => {
    clearToken = true;
    const inp = app.querySelector('#qqToken');
    if (inp) { inp.value = ''; inp.placeholder = '已标记清空，点保存后生效'; }
    toast('已标记清空 Access Token，点保存后生效', 'info');
  });

  const collect = () => ({
    enabled: Boolean(app.querySelector('#qqEnabled')?.checked),
    wsUrl: (app.querySelector('#qqWsUrl')?.value || '').trim(),
    accessToken: (app.querySelector('#qqToken')?.value || '').trim(),
    clearAccessToken: clearToken,
    prefix: (app.querySelector('#qqPrefix')?.value || '/gal').trim(),
    ownerQQ: (app.querySelector('#qqOwner')?.value || '').trim(),
    ownerUseLocalFallback: Boolean(app.querySelector('#qqOwnerFallback')?.checked),
    allowGroups: (app.querySelector('#qqGroups')?.value || '').trim(),
    defaultTheme: app.querySelector('#qqTheme')?.value || 'prism',
    defaultSplitMode: app.querySelector('#qqSplit')?.value || 'year',
    blurAdult: Boolean(app.querySelector('#qqBlurAdult')?.checked),
    cooldownSec: Number(app.querySelector('#qqCooldown')?.value || 10),
  });

  app.querySelector('#qqSaveBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api.post('/api/qq-bot/config', collect());
      clearToken = false;
      await refreshQqBot();
      toast('QQ 机器人配置已保存', 'ok');
      setTimeout(() => renderQqBotTab(app), 600);
    } catch (err) {
      toast('保存失败：' + err.message, 'err', 4500);
      btn.disabled = false;
    }
  });

  app.querySelector('#qqEnabled')?.addEventListener('change', async () => {
    try {
      await api.post('/api/qq-bot/config', collect());
      await refreshQqBot();
      toast(app.querySelector('#qqEnabled').checked ? '已开启 QQ 机器人并开始连接…' : '已关闭 QQ 机器人', 'info');
      setTimeout(() => renderQqBotTab(app), 700);
    } catch (err) { toast(err.message, 'err'); }
  });

  app.querySelector('#qqReconnectBtn')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq-bot/reconnect', {});
      toast('已触发重连 OneBot v11…', 'info');
      setTimeout(() => renderQqBotTab(app), 900);
    } catch (err) { toast(err.message, 'err'); }
  });

  app.querySelector('#qqRefreshBtn')?.addEventListener('click', () => renderQqBotTab(app));

  app.querySelectorAll('[data-qq-unbind]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qq = btn.dataset.qqUnbind;
      if (!confirm(`确认解绑 QQ ${qq} 吗？`)) return;
      try {
        await api.post('/api/qq-bot/unbind', { qq });
        toast(`已解绑 QQ ${qq}`, 'info');
        renderQqBotTab(app);
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  app.querySelectorAll('[data-sim-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = app.querySelector('#qqSimText');
      if (inp) inp.value = btn.dataset.simCmd;
    });
  });

  app.querySelector('#qqSimBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const outEl = app.querySelector('#qqSimOut');
    const text = (app.querySelector('#qqSimText')?.value || '').trim();
    const qq = (app.querySelector('#qqSimQQ')?.value || '10001').trim();
    const messageType = app.querySelector('#qqSimType')?.value || 'private';
    if (!text) { toast('请输入模拟指令', 'err'); return; }

    btn.disabled = true;
    btn.textContent = '执行并渲染中…';
    outEl.innerHTML = '正在执行机器人指令并调用离屏 Canvas 渲染高清 B50 图，请稍候…';
    window.__qqSimActive = true;
    const kickTimer = setInterval(() => { window.__pollQqRenderOnce?.(); }, 350);
    try {
      const res = await api.post('/api/qq-bot/simulate', { text, qq, messageType });
      outEl.innerHTML = `
        <div style="margin-bottom:${res.imageDataUrl ? '10px' : '0'};color:var(--text)">${esc(res.text || '（无文字回复）')}</div>
        ${res.imageDataUrl ? `<img id="qqSimImg" src="${res.imageDataUrl}" style="width:100%;max-width:720px;border-radius:12px;display:block;cursor:zoom-in;border:1px solid var(--border)" />` : ''}`;
      outEl.querySelector('#qqSimImg')?.addEventListener('click', () => {
        openLightbox([{ url: res.imageDataUrl, caption: res.text || 'QQ Bot B50 模拟出图' }], 0);
      });
    } catch (err) {
      outEl.textContent = '模拟失败：' + err.message;
      toast('模拟失败：' + err.message, 'err', 4500);
    } finally {
      clearInterval(kickTimer);
      window.__qqSimActive = false;
      btn.disabled = false;
      btn.textContent = '模拟发送';
    }
  });
}
