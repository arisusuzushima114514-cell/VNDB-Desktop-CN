/**
 * 核心浏览视图：首页精选（Hero 轮播）、分类排行、作品发现（本地+VNDB双引擎）、沉浸式作品详情、全站搜索。
 */

import { api, state, desktopHost, mediaUrl, hydrateImages, refreshPersonalMaps, saveSettings } from './api.js';
import {
  esc, fmtRating, ratingTier, fmtMinutes, vnTitle, vnOrigTitle, isAdultImage,
  posterCard, listRowCard, wireCardContainer, renderVndbText, toast, openLightbox, openPlayedModal,
  aiTermAttr, hydrateAiTerms,
} from './ui.js';

const paneTimers = new WeakMap();
function trackTimer(pane, timer) {
  let set = paneTimers.get(pane);
  if (!set) { set = new Set(); paneTimers.set(pane, set); }
  set.add(timer);
}
export function clearPageTimers(pane) {
  const set = paneTimers.get(pane);
  if (!set) return;
  for (const t of set) clearInterval(t);
  set.clear();
}

/* ==========================================================================
   1. 首页精选 (#/)
   ========================================================================== */
export async function renderHome(app) {
  const mySeq = app.dataset.renderSeq;
  desktopHost.setTitle('首页', app);
  app.innerHTML = `<div class="page-loader"><div class="spinner"></div><span>正在载入精选…</span></div>`;

  const home = await api.get('/api/home');
  if (app.dataset.renderSeq !== mySeq) return;
  const featured = (home.top || []).slice(0, 6);
  let heroIdx = 0;

  const renderHeroInner = (vn) => {
    const id = vn.id;
    const title = vnTitle(vn);
    const orig = vnOrigTitle(vn);
    const cover = vn.image?.url || vn.image?.thumbnail || '';
    const coverProxied = cover ? mediaUrl(cover) : '';
    const dev = (vn.developers || []).map((d) => typeof d === 'string' ? d : d.name).filter(Boolean).slice(0, 2).join(' · ');
    const isFav = state.favMap.has(id);
    const played = state.playedMap.get(id);
    return {
      bgStyle: coverProxied ? `background-image:url("${coverProxied.replace(/"/g, '\\"')}")` : '',
      html: `
        <div class="hero-poster-wrap loading" data-hero-go="#/vn/${esc(id)}">
          <img data-src="${esc(cover)}" data-title="${esc(title)}" data-id="${esc(id)}" alt="${esc(title)}" />
        </div>
        <div>
          <div class="hero-eyebrow">★ 殿堂精选 · #${heroIdx + 1}</div>
          <h1 class="hero-title">${esc(title)}</h1>
          <p class="hero-sub">${esc(orig)}${dev ? ' · ' + esc(dev) : ''}</p>
          <div class="hero-meta-row">
            ${vn.rating != null ? `<span class="score-pill ${ratingTier(vn.rating)}">VNDB ${fmtRating(vn.rating)}</span>` : ''}
            ${vn.votecount ? `<span class="chip" style="background:rgba(255,255,255,.12);color:#e2e8f0;border-color:rgba(255,255,255,.16)">${vn.votecount.toLocaleString()} 票</span>` : ''}
            ${vn.released ? `<span class="chip" style="background:rgba(255,255,255,.12);color:#e2e8f0;border-color:rgba(255,255,255,.16)">${esc(vn.released)}</span>` : ''}
            ${vn.lengthMinutes ? `<span class="chip" style="background:rgba(255,255,255,.12);color:#e2e8f0;border-color:rgba(255,255,255,.16)">${esc(fmtMinutes(vn.lengthMinutes))}</span>` : ''}
          </div>
          <div class="hero-actions">
            <a class="btn btn-primary" href="#/vn/${esc(id)}">查看详情</a>
            <button type="button" class="btn hero-btn-ghost" data-hero-fav="${esc(id)}">${isFav ? '★ 已收藏' : '☆ 收藏'}</button>
            <button type="button" class="btn hero-btn-ghost" data-hero-play="${esc(id)}" data-hero-title="${esc(title)}">${played ? `✓ 已玩 (${played.score ?? '已录'})` : '+ 标记已玩'}</button>
          </div>
        </div>`,
    };
  };

  app.innerHTML = `
    <div class="container">
      ${featured.length ? `
        <section class="hero-banner" id="heroBanner">
          <div class="hero-bg" id="heroBg"></div>
          <div class="hero-scrim"></div>
          <div class="hero-content" id="heroContent"></div>
          <div class="hero-nav">
            <div class="hero-dots" id="heroDots">
              ${featured.map((_, i) => `<button class="hero-dot ${i === 0 ? 'active' : ''}" data-dot="${i}" aria-label="第 ${i + 1} 部"></button>`).join('')}
            </div>
            <button class="hero-arrow" id="heroPrev" aria-label="上一部">‹</button>
            <button class="hero-arrow" id="heroNext" aria-label="下一部">›</button>
          </div>
        </section>` : ''}

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">高分殿堂</h2>
          <a class="section-more" href="#/rank">完整排行 →</a>
        </div>
        <div class="poster-grid" id="homeTopGrid">
          ${(home.top || []).slice(0, 10).map((vn, i) => posterCard(vn, { rank: i + 1 })).join('')}
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">人气必玩</h2>
          <a class="section-more" href="#/rank?tab=popular">全部人气榜 →</a>
        </div>
        <div class="poster-grid" id="homePopGrid">
          ${(home.popular || []).slice(0, 10).map((vn) => posterCard(vn)).join('')}
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">近期新作</h2>
          <a class="section-more" href="#/vn?sort=released">探索更多 →</a>
        </div>
        <div class="poster-grid" id="homeRecentGrid">
          ${(home.recent || []).slice(0, 10).map((vn) => posterCard(vn)).join('')}
        </div>
      </section>
    </div>`;

  // Hero 轮播控制
  if (featured.length) {
    const bgEl = app.querySelector('#heroBg');
    const contentEl = app.querySelector('#heroContent');
    const dotsEl = app.querySelector('#heroDots');

    const showHero = (idx) => {
      heroIdx = (idx + featured.length) % featured.length;
      const vn = featured[heroIdx];
      const { bgStyle, html } = renderHeroInner(vn);
      bgEl.setAttribute('style', bgStyle);
      contentEl.innerHTML = html;
      hydrateImages(contentEl);
      dotsEl.querySelectorAll('.hero-dot').forEach((d, i) => d.classList.toggle('active', i === heroIdx));
    };

    showHero(0);
    app.querySelector('#heroPrev')?.addEventListener('click', () => showHero(heroIdx - 1));
    app.querySelector('#heroNext')?.addEventListener('click', () => showHero(heroIdx + 1));
    dotsEl.addEventListener('click', (e) => {
      const dot = e.target.closest('[data-dot]');
      if (dot) showHero(Number(dot.dataset.dot));
    });
    contentEl.addEventListener('click', async (e) => {
      const go = e.target.closest('[data-hero-go]');
      if (go) { desktopHost.navigate(go.dataset.heroGo, app); return; }
      const pop = e.target.closest('[data-hero-pop]');
      if (pop) { desktopHost.openTab(pop.dataset.heroPop, pop.dataset.heroTitle || ''); return; }
      const fav = e.target.closest('[data-hero-fav]');
      if (fav) {
        const id = fav.dataset.heroFav;
        try {
          if (state.favMap.has(id)) { await api.post('/api/favorites/remove', { vn: id }); toast('已移出收藏', 'info'); }
          else { await api.post('/api/favorites', { vn: id }); toast('已加入收藏', 'ok'); }
          await refreshPersonalMaps();
          showHero(heroIdx);
        } catch (err) { toast(err.message, 'err'); }
        return;
      }
      const play = e.target.closest('[data-hero-play]');
      if (play) {
        openPlayedModal({ vn: play.dataset.heroPlay, title: play.dataset.heroTitle, onSaved: () => showHero(heroIdx) });
      }
    });

    let heroPaused = false;
    const bannerEl = app.querySelector('#heroBanner');
    bannerEl?.addEventListener('mouseenter', () => { heroPaused = true; });
    bannerEl?.addEventListener('mouseleave', () => { heroPaused = false; });
    const timer = setInterval(() => { if (!heroPaused) showHero(heroIdx + 1); }, 7500);
    trackTimer(app, timer);
  }

  app.querySelectorAll('.kpi-card[data-nav]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.ctrlKey || e.metaKey) desktopHost.openTab(card.dataset.nav);
      else desktopHost.navigate(card.dataset.nav, app);
    });
  });

  wireCardContainer(app, { onMutated: () => renderHome(app) });
}

/* ==========================================================================
   2. 分类排行 (#/rank)
   ========================================================================== */
const RANK_TABS = [
  { id: 'rating', label: '综合高分', params: { sort: 'rating', reverse: 'true' } },
  { id: 'popular', label: '人气必玩', params: { sort: 'votecount', reverse: 'true' } },
  { id: 'recent', label: '近期发售', params: { sort: 'released', reverse: 'true', releasedMax: 'today' } },
  { id: 'adv', label: 'ADV 剧情', params: { sort: 'rating', gameplay: 'ADV' } },
  { id: 'slg', label: 'SLG 策略', params: { sort: 'rating', gameplay: 'SLG' } },
  { id: 'rpg', label: 'RPG 角色扮演', params: { sort: 'rating', gameplay: 'RPG' } },
];

export async function renderRank(app, query, { keepScroll = false } = {}) {
  const mySeq = app.dataset.renderSeq;
  const savedScroll = keepScroll ? app.scrollTop : 0;
  const tabId = RANK_TABS.some((t) => t.id === query.tab) ? query.tab : 'rating';
  const page = Math.max(1, Number(query.page) || 1);
  const tab = RANK_TABS.find((t) => t.id === tabId);
  desktopHost.setTitle(`分类排行 · ${tab.label}`, app);

  if (!keepScroll) {
    app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在加载 ${esc(tab.label)}…</span></div></div>`;
  }

  const qs = new URLSearchParams({ ...tab.params, page: String(page), results: '24' });
  const data = await api.get('/api/browse?' + qs.toString());
  if (app.dataset.renderSeq !== mySeq) return;
  const startRank = (page - 1) * 24;

  app.innerHTML = `
    <div class="container">
      <div class="section-head">
        <div>
          <h2 class="section-title">分类排行榜</h2>
          <div class="section-sub">基于本地 6 万+ 离线目录实时排序 · 共 ${(data.count || 0).toLocaleString()} 部作品</div>
        </div>
        <div class="segmented">
          <button type="button" class="${state.settings.viewMode === 'grid' ? 'active' : ''}" data-view="grid">海报墙</button>
          <button type="button" class="${state.settings.viewMode === 'list' ? 'active' : ''}" data-view="list">列表</button>
        </div>
      </div>

      <div class="tabs-bar">
        ${RANK_TABS.map((t) => `<button type="button" class="tab-btn ${t.id === tabId ? 'active' : ''}" data-tab="${t.id}">${esc(t.label)}</button>`).join('')}
      </div>

      <div class="${state.settings.viewMode === 'list' ? 'list-stack' : 'poster-grid'}" id="rankList">
        ${(data.items || []).map((vn, i) => state.settings.viewMode === 'list'
          ? listRowCard(vn, { rank: startRank + i + 1 })
          : posterCard(vn, { rank: startRank + i + 1 })).join('')}
      </div>

      <div class="pager">
        <button class="btn" ${page <= 1 ? 'disabled' : ''} data-page="${page - 1}">← 上一页</button>
        <span class="pager-info">第 ${page} / ${Math.max(1, data.totalPages || 1)} 页</span>
        <button class="btn" ${!data.more ? 'disabled' : ''} data-page="${page + 1}">下一页 →</button>
      </div>
    </div>`;

  app.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => { desktopHost.navigate(`#/rank?tab=${btn.dataset.tab}&page=1`, app); });
  });
  app.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await saveSettings({ viewMode: btn.dataset.view });
      renderRank(app, query);
    });
  });
  app.querySelectorAll('[data-page]').forEach((btn) => {
    btn.addEventListener('click', () => { desktopHost.navigate(`#/rank?tab=${tabId}&page=${btn.dataset.page}`, app); });
  });
  wireCardContainer(app, { onMutated: () => renderRank(app, query, { keepScroll: true }) });
  if (keepScroll && savedScroll > 0) requestAnimationFrame(() => { app.scrollTop = savedScroll; });
}

/* ==========================================================================
   3. 作品发现 (#/vn) —— 本地离线目录 + VNDB 实时全库双引擎
   ========================================================================== */
export async function renderDiscover(app, query, { keepScroll = false } = {}) {
  const mySeq = app.dataset.renderSeq;
  const savedScroll = keepScroll ? app.scrollTop : 0;
  const scope = query.scope === 'vndb' || query.scope === 'local' ? query.scope : state.settings.defaultScope || 'local';
  const q = query.q || '';
  const rawSort = query.sort || (q && scope === 'vndb' ? 'searchrank' : 'rating');
  const sort = scope === 'local' && rawSort === 'searchrank' ? 'rating' : rawSort;
  const reverse = query.reverse !== 'false';
  const page = Math.max(1, Number(query.page) || 1);
  const content = query.content || 'any';
  const gameplay = query.gameplay || '';
  const platform = query.platform || '';
  const lang = query.lang || '';
  const ratingMin = query.ratingMin || '';
  const minVotes = query.minVotes || '';
  const yearFrom = query.yearFrom || '';
  const yearTo = query.yearTo || '';
  const tag = query.tag || '';

  desktopHost.setTitle(q ? `搜索「${q}」` : '作品发现', app);

  const navWith = (patch) => {
    const merged = {
      scope, q, sort, reverse: String(reverse), page: '1',
      content, gameplay, platform, lang, ratingMin, minVotes, yearFrom, yearTo, tag,
      ...patch,
    };
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(merged)) {
      if (v !== '' && v != null && !(k === 'content' && v === 'any') && !(k === 'reverse' && v === 'true')) {
        qs.set(k, String(v));
      }
    }
    desktopHost.navigate('#/vn' + (qs.toString() ? '?' + qs.toString() : ''), app);
  };

  const hasExtraFilter = Boolean(
    (content && content !== 'any') || gameplay || lang || platform || ratingMin || minVotes || yearFrom || yearTo || tag,
  );

  app.innerHTML = `
    <div class="container">
      <div class="section-head">
        <div>
          <h2 class="section-title">作品发现</h2>
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          <div class="segmented">
            <button type="button" class="${scope === 'local' ? 'active' : ''}" data-scope="local">本地目录</button>
            <button type="button" class="${scope === 'vndb' ? 'active' : ''}" data-scope="vndb">VNDB 实时</button>
          </div>
          <div class="segmented">
            <button type="button" class="${state.settings.viewMode === 'grid' ? 'active' : ''}" data-view="grid">海报</button>
            <button type="button" class="${state.settings.viewMode === 'list' ? 'active' : ''}" data-view="list">列表</button>
          </div>
        </div>
      </div>

      <form class="toolbar-card" id="discoverForm">
        <div class="toolbar-row">
          <input class="input" name="q" value="${esc(q)}" placeholder="搜索作品名、中文译名、厂商或编号…" style="flex:1;min-width:200px" />
          <select class="select" name="sort" title="排序字段">
            <option value="rating" ${sort === 'rating' ? 'selected' : ''}>按评分</option>
            <option value="votecount" ${sort === 'votecount' ? 'selected' : ''}>按票数</option>
            <option value="released" ${sort === 'released' ? 'selected' : ''}>按发售日</option>
            <option value="title" ${sort === 'title' ? 'selected' : ''}>按标题</option>
            ${scope === 'vndb' ? `<option value="searchrank" ${sort === 'searchrank' ? 'selected' : ''}>按相关度</option>` : ''}
          </select>
          <select class="select" name="reverse" title="排序方向">
            <option value="true" ${reverse ? 'selected' : ''}>降序</option>
            <option value="false" ${!reverse ? 'selected' : ''}>升序</option>
          </select>
          <button type="button" class="btn ${hasExtraFilter ? 'accent-soft' : ''}" id="btnToggleFilter">${hasExtraFilter ? '筛选（已启用）' : '更多筛选 ▾'}</button>
          <button type="submit" class="btn btn-primary">查询</button>
          ${hasExtraFilter || q ? '<button type="button" class="btn" id="btnResetFilters">重置</button>' : ''}
        </div>

        <div class="filter-grid" id="discoverFilterGrid" ${hasExtraFilter ? '' : 'hidden'}>
          ${scope === 'local' ? `
            <div class="field">
              <label>内容倾向</label>
              <select class="select" name="content">
                <option value="any" ${content === 'any' ? 'selected' : ''}>全部</option>
                <option value="no-sexual-content" ${content === 'no-sexual-content' ? 'selected' : ''}>无性内容</option>
                <option value="adult" ${content === 'adult' ? 'selected' : ''}>含成人内容</option>
              </select>
            </div>
            <div class="field">
              <label>玩法类型</label>
              <select class="select" name="gameplay">
                <option value="" ${gameplay === '' ? 'selected' : ''}>不限</option>
                <option value="ADV" ${gameplay === 'ADV' ? 'selected' : ''}>ADV 文字冒险</option>
                <option value="SLG" ${gameplay === 'SLG' ? 'selected' : ''}>SLG 策略/养成</option>
                <option value="RPG" ${gameplay === 'RPG' ? 'selected' : ''}>RPG 角色扮演</option>
              </select>
            </div>` : `
            <div class="field">
              <label>语言</label>
              <select class="select" name="lang">
                <option value="">不限</option>
                <option value="zh-Hans" ${lang === 'zh-Hans' ? 'selected' : ''}>简体中文</option>
                <option value="zh-Hant" ${lang === 'zh-Hant' ? 'selected' : ''}>繁体中文</option>
                <option value="ja" ${lang === 'ja' ? 'selected' : ''}>日语</option>
                <option value="en" ${lang === 'en' ? 'selected' : ''}>英语</option>
              </select>
            </div>
            <div class="field">
              <label>平台</label>
              <select class="select" name="platform">
                <option value="">不限</option>
                <option value="win" ${platform === 'win' ? 'selected' : ''}>Windows</option>
                <option value="swi" ${platform === 'swi' ? 'selected' : ''}>Switch</option>
                <option value="and" ${platform === 'and' ? 'selected' : ''}>Android</option>
                <option value="ps4" ${platform === 'ps4' ? 'selected' : ''}>PS4</option>
                <option value="ps5" ${platform === 'ps5' ? 'selected' : ''}>PS5</option>
              </select>
            </div>
            <div class="field">
              <label>最低评分 (0-100)</label>
              <input class="input" type="number" name="ratingMin" min="0" max="100" value="${esc(ratingMin)}" placeholder="如 75" />
            </div>
            <div class="field">
              <label>最低票数</label>
              <input class="input" type="number" name="minVotes" min="0" value="${esc(minVotes)}" placeholder="如 100" />
            </div>
            <div class="field">
              <label>发售年份起</label>
              <input class="input" type="number" name="yearFrom" min="1980" max="2030" value="${esc(yearFrom)}" placeholder="如 2015" />
            </div>
            <div class="field">
              <label>标签编号</label>
              <input class="input" name="tag" value="${esc(tag)}" placeholder="如 g235" />
            </div>`}
        </div>
      </form>

      <div id="discoverResult">
        <div class="page-loader"><div class="spinner"></div><span>正在检索…</span></div>
      </div>
    </div>`;

  app.querySelector('#btnToggleFilter')?.addEventListener('click', () => {
    const fg = app.querySelector('#discoverFilterGrid');
    if (fg) fg.hidden = !fg.hidden;
  });

  app.querySelectorAll('[data-scope]').forEach((b) => {
    b.addEventListener('click', async () => {
      await saveSettings({ defaultScope: b.dataset.scope });
      navWith({ scope: b.dataset.scope, page: '1' });
    });
  });
  app.querySelectorAll('[data-view]').forEach((b) => {
    b.addEventListener('click', async () => {
      await saveSettings({ viewMode: b.dataset.view });
      renderDiscover(app, query);
    });
  });
  app.querySelector('#btnResetFilters')?.addEventListener('click', () => {
    desktopHost.navigate(`#/vn?scope=${scope}`, app);
  });
  app.querySelector('#discoverForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const patch = { page: '1' };
    for (const [k, v] of fd.entries()) patch[k] = String(v).trim();
    navWith(patch);
  });
  app.querySelectorAll('#discoverForm select[name="sort"], #discoverForm select[name="reverse"]').forEach((sel) => {
    sel.addEventListener('change', () => app.querySelector('#discoverForm')?.requestSubmit());
  });

  const box = app.querySelector('#discoverResult');
  try {
    let data;
    if (scope === 'local') {
      const qs = new URLSearchParams({ page: String(page), results: '24', sort, reverse: String(reverse) });
      if (q) qs.set('q', q);
      if (content && content !== 'any') qs.set('content', content);
      if (gameplay) qs.set('gameplay', gameplay);
      data = await api.get('/api/browse?' + qs.toString());
    } else {
      const filters = {};
      if (lang) filters.languages = [lang];
      if (platform) filters.platforms = [platform];
      if (ratingMin) filters.ratingMin = Number(ratingMin);
      if (minVotes) filters.minVotes = Number(minVotes);
      if (yearFrom) filters.releasedFrom = yearFrom;
      if (yearTo) filters.releasedTo = yearTo;
      if (tag && /^g\d+$/i.test(tag)) filters.tags = [tag.toLowerCase()];
      data = await api.post('/api/vn', { q, sort, reverse, page, results: 24, filters, count: true });
    }

    if (app.dataset.renderSeq !== mySeq) return;
    const items = data.items || [];
    if (!items.length) {
      box.innerHTML = `
        <div class="empty-state">
          <h3>没有找到符合条件的作品</h3>
          <p>可以放宽筛选条件，或切换到「${scope === 'local' ? 'VNDB 实时' : '本地目录'}」试试。</p>
          <button class="btn btn-primary" id="switchScopeBtn">切换到 ${scope === 'local' ? 'VNDB 实时库' : '本地目录'}</button>
        </div>`;
      box.querySelector('#switchScopeBtn')?.addEventListener('click', () => navWith({ scope: scope === 'local' ? 'vndb' : 'local', page: '1' }));
      return;
    }

    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;color:var(--text-2);font-size:13px">
        <span>共匹配 <strong>${data.count != null ? data.count.toLocaleString() : items.length + '+'}</strong> 部作品 · 第 ${page} 页</span>
        <span>${scope === 'local' ? '来源：本地离线目录' : '来源：VNDB 实时接口'}</span>
      </div>
      <div class="${state.settings.viewMode === 'list' ? 'list-stack' : 'poster-grid'}">
        ${items.map((vn) => state.settings.viewMode === 'list' ? listRowCard(vn) : posterCard(vn)).join('')}
      </div>
      <div class="pager">
        <button class="btn" ${page <= 1 ? 'disabled' : ''} data-pg="${page - 1}">← 上一页</button>
        <span class="pager-info">第 ${page}${data.totalPages ? ' / ' + data.totalPages : ''} 页</span>
        <button class="btn" ${!data.more ? 'disabled' : ''} data-pg="${page + 1}">下一页 →</button>
      </div>`;

    box.querySelectorAll('[data-pg]').forEach((b) => {
      b.addEventListener('click', () => navWith({ page: b.dataset.pg }));
    });
    wireCardContainer(box, { onMutated: () => renderDiscover(app, query, { keepScroll: true }) });
    if (keepScroll && savedScroll > 0) requestAnimationFrame(() => { app.scrollTop = savedScroll; });
  } catch (err) {
    box.innerHTML = `
      <div class="empty-state">
        <h3>检索暂时失败</h3>
        <p>${esc(err.message)}</p>
        <div style="display:flex;gap:10px;justify-content:center;margin-top:14px">
          <button class="btn btn-primary" id="retryBtn">重试当前查询</button>
          ${scope === 'vndb' ? '<button class="btn" id="fallbackLocalBtn">改查本地目录（离线可用）</button>' : ''}
        </div>
      </div>`;
    box.querySelector('#retryBtn')?.addEventListener('click', () => renderDiscover(app, query));
    box.querySelector('#fallbackLocalBtn')?.addEventListener('click', () => navWith({ scope: 'local', page: '1' }));
  }
}

/* ==========================================================================
   4. 沉浸式作品详情 (#/vn/:id)
   ========================================================================== */
export async function renderVnDetail(app, id, { keepScroll = false } = {}) {
  const mySeq = app.dataset.renderSeq;
  const savedScroll = keepScroll ? app.scrollTop : 0;
  desktopHost.setTitle(`作品 ${id}`, app);
  if (!keepScroll) {
    app.innerHTML = `<div class="page-loader"><div class="spinner"></div><span>正在载入 ${esc(id)} 资料…</span></div>`;
  }

  let vn;
  try {
    vn = await api.get('/api/vn/' + encodeURIComponent(id));
  } catch (err) {
    if (app.dataset.renderSeq !== mySeq) return;
    app.innerHTML = `
      <div class="container">
        <div class="empty-state">
          <h3>未能加载作品资料 (${esc(id)})</h3>
          <p>${esc(err.message)}</p>
          <div style="display:flex;gap:10px;justify-content:center;margin-top:14px">
            <button class="btn btn-primary" id="detailRetry">重新加载</button>
            <a class="btn" href="#/vn">返回发现页</a>
          </div>
        </div>
      </div>`;
    app.querySelector('#detailRetry')?.addEventListener('click', () => renderVnDetail(app, id));
    return;
  }
  if (app.dataset.renderSeq !== mySeq) return;

  const title = vnTitle(vn);
  const orig = vnOrigTitle(vn);
  desktopHost.setTitle(title, app);

  const coverUrl = vn.image?.url || vn.image?.thumbnail || '';
  const coverProxied = coverUrl ? mediaUrl(coverUrl) : '';
  const coverBlur = state.settings.blurAdult && isAdultImage(vn.image);
  const isFav = state.favMap.has(id);
  const played = state.playedMap.get(id);

  let showOriginalDesc = false;
  let descTranslation = vn.descriptionTranslation || { state: 'original' };
  let translatedText = vn.description || vn.descriptionOriginal || '';
  let spoilerLevel = 0; // 0 无剧透，1 轻微，2 全部
  let activeTab = 'overview';
  let releasesLoaded = null;

  app.innerHTML = `
    <section class="detail-hero">
      <div class="detail-backdrop" style="${coverProxied ? `background-image:url('${coverProxied.replace(/'/g, "\\'")}')` : ''}"></div>
      <div class="detail-scrim"></div>
      <div class="detail-hero-inner">
        <div class="detail-cover loading" id="detailCoverBtn" title="点击查看大图">
          <img data-src="${esc(coverUrl)}" data-fallback="${esc(vn.image?.thumbnail || '')}" data-title="${esc(title)}" data-id="${esc(id)}" alt="${esc(title)}" class="${coverBlur ? 'adult-blurred' : ''}" />
        </div>
        <div class="detail-head-info">
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px">
            <span class="chip">${esc(id)}</span>
            ${vn.devStatus ? `<span class="chip">${esc(vn.devStatus.label)}</span>` : ''}
            ${vn.classification?.adultContent?.status === 'adult' ? '<span class="chip rose">含成人内容</span>' : ''}
            ${vn.classification?.adultContent?.status === 'no-sexual-content' ? '<span class="chip emerald">无性内容</span>' : ''}
            ${(vn.classification?.gameplay || []).map((g) => `<span class="chip active">${esc(g)}</span>`).join('')}
          </div>
          <h1 class="detail-title"${aiTermAttr('title', title, vn.title?.titleSource !== 'original')}>${esc(title)}</h1>
          <div class="detail-orig">
            ${orig && orig !== title ? esc(orig) : ''}
            ${vn.title?.romaji && vn.title.romaji !== orig ? ` · ${esc(vn.title.romaji)}` : ''}
          </div>

          <div class="score-cards-row">
            <div class="score-box">
              <div class="score-box-num" style="color:${vn.rating >= 84 ? 'var(--gold)' : vn.rating >= 76 ? 'var(--emerald)' : 'var(--sky)'}">
                ${fmtRating(vn.rating)}
              </div>
              <div class="score-box-meta">
                <strong>VNDB 评分</strong>
                <span>${vn.votecount ? vn.votecount.toLocaleString() + ' 人评' : '暂无票数'}</span>
              </div>
            </div>

            <div class="score-box" id="bgmScoreBox">
              <div class="score-box-num" style="color:var(--text-3)">…</div>
              <div class="score-box-meta">
                <strong>Bangumi</strong>
                <span>查询中…</span>
              </div>
            </div>

            ${played ? `
              <div class="score-box" style="border-color:rgba(52,211,153,.45);cursor:pointer" id="myScoreBox" title="点击编辑我的游玩记录">
                <div class="score-box-num" style="color:var(--emerald)">${played.score != null ? played.score : '✓'}</div>
                <div class="score-box-meta">
                  <strong>我的评分</strong>
                  <span>${played.date ? esc(played.date) : '已记录游玩'}</span>
                </div>
              </div>` : ''}
          </div>

          <div class="detail-actions">
            <button type="button" class="btn btn-primary" id="btnDetailPlay">${played ? '✓ 编辑游玩记录' : '+ 标记为已玩'}</button>
            <button type="button" class="btn ${isFav ? 'accent-soft' : ''}" id="btnDetailFav">${isFav ? '★ 已在收藏夹' : '☆ 加入收藏'}</button>
            <button type="button" class="btn" id="btnDetailPop">＋ 新标签打开</button>
            <button type="button" class="btn" id="btnDetailExt">VNDB 原站 ↗</button>
          </div>
        </div>
      </div>
    </section>

    <div class="container">
      <div class="detail-layout">
        <div class="detail-main">
          ${played && ((played.routes && played.routes.length) || (played.comments && played.comments.length)) ? `
            <div class="panel" style="border-color:rgba(52,211,153,.32)">
              <div class="panel-head">
                <h3 class="panel-title">我的游玩笔记${played.score != null ? ` · ★ ${played.score}` : ''}</h3>
                <button type="button" class="btn btn-sm" id="btnEditMyNote">编辑笔记</button>
              </div>
              ${(played.routes || []).length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px">${played.routes.map((rt) => `<span class="chip emerald">${esc(rt)}</span>`).join('')}</div>` : ''}
              ${(played.comments || []).length ? `<div class="prose" style="color:var(--text-2)">${esc(played.comments.join('\n\n'))}</div>` : ''}
            </div>` : ''}

          <!-- 作品简介卡片 -->
          <div class="panel">
            <div class="panel-head">
              <h3 class="panel-title">作品简介</h3>
              <div style="display:flex;align-items:center;gap:8px" id="descToolbar">
                <span id="descStatusBadge" class="chip"></span>
                <button type="button" class="btn btn-sm" id="btnRetryTrans" hidden>重试翻译</button>
                <button type="button" class="btn btn-sm" id="btnToggleOrig">查看原文</button>
              </div>
            </div>
            <div class="prose" id="descBody"></div>
          </div>

          <!-- 详情多标签页 -->
          <div class="tabs-bar" id="detailTabs">
            <button type="button" class="tab-btn active" data-dtab="overview">标签与关联</button>
            <button type="button" class="tab-btn" data-dtab="shots">截图画廊 (${(vn.screenshots || []).length})</button>
            <button type="button" class="tab-btn" data-dtab="releases">发售版本</button>
            <button type="button" class="tab-btn" data-dtab="va">角色与声优 (${(vn.va || []).length})</button>
            <button type="button" class="tab-btn" data-dtab="staff">制作人员</button>
          </div>
          <div id="detailTabPanel"></div>
        </div>

        <!-- 右侧资料侧栏 -->
        <aside class="detail-side">
          <div class="panel">
            <div class="panel-head"><h3 class="panel-title">作品档案</h3></div>
            <div class="kv-list">
              <div class="kv-item">
                <span class="kv-k">开发商</span>
                <div class="kv-v" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:2px">
                  ${(vn.developers || []).length
                    ? vn.developers.map((d) => `<a class="chip clickable" href="#/producer/${esc(d.id)}">${esc(d.name)}</a>`).join('')
                    : '<span style="color:var(--text-3)">未知</span>'}
                </div>
              </div>
              <div class="kv-item">
                <span class="kv-k">发售日期</span>
                <span class="kv-v">${esc(vn.released || '未知')}</span>
              </div>
              <div class="kv-item">
                <span class="kv-k">游戏时长</span>
                <span class="kv-v">${vn.length ? `${esc(vn.length.label)}${vn.length.minutes ? `（${fmtMinutes(vn.length.minutes)}）` : ''}` : '未知'}</span>
              </div>
              <div class="kv-item">
                <span class="kv-k">原始语言</span>
                <span class="kv-v">${esc(vn.olang?.label || '未知')}</span>
              </div>
              <div class="kv-item">
                <span class="kv-k">支持语言</span>
                <div class="kv-v" style="display:flex;flex-wrap:wrap;gap:5px;margin-top:2px">
                  ${(vn.languages || []).map((l) => `<span class="chip">${esc(l.label)}</span>`).join('') || '—'}
                </div>
              </div>
              <div class="kv-item">
                <span class="kv-k">发布平台</span>
                <div class="kv-v" style="display:flex;flex-wrap:wrap;gap:5px;margin-top:2px">
                  ${(vn.platforms || []).map((p) => `<span class="chip">${esc(p.label)}</span>`).join('') || '—'}
                </div>
              </div>
              ${(vn.aliases || []).length ? `
                <div class="kv-item">
                  <span class="kv-k">常用别名</span>
                  <span class="kv-v" style="color:var(--text-2);font-size:12.5px">${vn.aliases.slice(0, 8).map(esc).join(' / ')}</span>
                </div>` : ''}
            </div>
          </div>

          ${(vn.extlinks || []).length ? `
            <div class="panel">
              <div class="panel-head"><h3 class="panel-title">外部站点</h3></div>
              <div style="display:flex;flex-wrap:wrap;gap:7px">
                ${vn.extlinks.map((l) => `<a class="chip clickable" href="${esc(l.url)}" data-external="${esc(l.url)}">${esc(l.name)} ↗</a>`).join('')}
              </div>
            </div>` : ''}
        </aside>
      </div>
    </div>`;

  hydrateImages(app);

  // 渲染简介与翻译状态
  const descBody = app.querySelector('#descBody');
  const descBadge = app.querySelector('#descStatusBadge');
  const retryBtn = app.querySelector('#btnRetryTrans');
  const toggleOrigBtn = app.querySelector('#btnToggleOrig');

  const updateDescUI = () => {
    const rawText = showOriginalDesc ? (vn.descriptionOriginal || '') : (translatedText || vn.descriptionOriginal || '');
    descBody.innerHTML = renderVndbText(rawText);
    toggleOrigBtn.textContent = showOriginalDesc ? '查看译文' : '查看原文';
    toggleOrigBtn.hidden = !vn.descriptionOriginal || descTranslation.state === 'original';

    if (descTranslation.state === 'ready') {
      descBadge.textContent = showOriginalDesc ? '原文' : '中文译文';
      descBadge.className = 'chip emerald';
      retryBtn.hidden = true;
    } else if (descTranslation.state === 'pending') {
      descBadge.textContent = '后台翻译中…';
      descBadge.className = 'chip active';
      retryBtn.hidden = true;
    } else if (descTranslation.state === 'unavailable') {
      descBadge.textContent = '翻译暂不可用（显示原文）';
      descBadge.className = 'chip gold';
      retryBtn.hidden = false;
    } else {
      descBadge.textContent = '原文';
      descBadge.className = 'chip';
      retryBtn.hidden = true;
    }
  };
  updateDescUI();

  descBody.addEventListener('click', (e) => {
    const sp = e.target.closest('.spoiler-inline');
    if (sp) sp.classList.toggle('revealed');
  });
  toggleOrigBtn.addEventListener('click', () => {
    showOriginalDesc = !showOriginalDesc;
    updateDescUI();
  });

  // 轮询后台阅读翻译队列
  const pollTranslation = (ticket) => {
    if (!ticket) return;
    const timer = setInterval(async () => {
      try {
        const snap = await api.post('/api/reading/status', { ticket });
        descTranslation = snap;
        if (snap.state === 'ready' && snap.value) {
          translatedText = snap.value;
          updateDescUI();
          clearInterval(timer);
        } else if (snap.state !== 'pending') {
          updateDescUI();
          clearInterval(timer);
        }
      } catch { clearInterval(timer); }
    }, 1000);
    trackTimer(app, timer);
  };
  if (descTranslation.state === 'pending' && descTranslation.ticket) pollTranslation(descTranslation.ticket);

  retryBtn.addEventListener('click', async () => {
    if (!descTranslation.ticket) return;
    try {
      const snap = await api.post('/api/reading/retry', { ticket: descTranslation.ticket });
      descTranslation = snap;
      updateDescUI();
      if (snap.state === 'pending') pollTranslation(snap.ticket);
    } catch (err) { toast(err.message, 'err'); }
  });

  // 异步拉取 Bangumi 外部评分
  api.get('/api/extscore/' + encodeURIComponent(id)).then((ext) => {
    if (app.dataset.renderSeq !== mySeq) return;
    const box = app.querySelector('#bgmScoreBox');
    if (!box) return;
    const bgm = ext?.sources?.bangumi;
    if (!bgm) {
      box.innerHTML = `<div class="score-box-num" style="color:var(--text-3)">—</div><div class="score-box-meta"><strong>Bangumi</strong><span>暂未收录</span></div>`;
      return;
    }
    box.style.cursor = 'pointer';
    box.title = `前往 Bangumi：${bgm.name}`;
    box.innerHTML = `
      <div class="score-box-num" style="color:var(--rose)">${Number(bgm.score).toFixed(1)}</div>
      <div class="score-box-meta">
        <strong>Bangumi ${bgm.rank ? '#' + bgm.rank : ''}</strong>
        <span>${bgm.count ? bgm.count.toLocaleString() + ' 人评' : ''}${ext.source === 'snapshot' ? ' · 快照' : ''}</span>
      </div>`;
    box.addEventListener('click', () => desktopHost.openExternal(bgm.url));
  }).catch(() => {});

  // 顶部动作按钮
  app.querySelector('#detailCoverBtn')?.addEventListener('click', () => {
    if (coverUrl) openLightbox([{ url: coverUrl, fallback: vn.image?.thumbnail, caption: title }], 0);
  });
  app.querySelector('#btnDetailPlay')?.addEventListener('click', () => {
    openPlayedModal({ vn: id, title, onSaved: () => renderVnDetail(app, id, { keepScroll: true }) });
  });
  app.querySelector('#myScoreBox')?.addEventListener('click', () => {
    openPlayedModal({ vn: id, title, onSaved: () => renderVnDetail(app, id, { keepScroll: true }) });
  });
  app.querySelector('#btnEditMyNote')?.addEventListener('click', () => {
    openPlayedModal({ vn: id, title, onSaved: () => renderVnDetail(app, id, { keepScroll: true }) });
  });
  app.querySelector('#btnDetailFav')?.addEventListener('click', async () => {
    try {
      if (state.favMap.has(id)) { await api.post('/api/favorites/remove', { vn: id }); toast('已移出收藏夹', 'info'); }
      else { await api.post('/api/favorites', { vn: id }); toast('已加入收藏夹', 'ok'); }
      await refreshPersonalMaps();
      renderVnDetail(app, id, { keepScroll: true });
    } catch (err) { toast(err.message, 'err'); }
  });
  app.querySelector('#btnDetailPop')?.addEventListener('click', () => desktopHost.openTab(`#/vn/${id}`, title));
  app.querySelector('#btnDetailExt')?.addEventListener('click', () => desktopHost.openExternal(`https://vndb.org/${id}`));

  // 渲染详情 Tab
  const tabPanel = app.querySelector('#detailTabPanel');
  const renderTab = async (name) => {
    activeTab = name;
    app.querySelectorAll('#detailTabs .tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.dtab === name));

    if (name === 'overview') {
      const visibleTags = (vn.tags || []).filter((t) => !t.lie && (t.spoiler || 0) <= spoilerLevel);
      const rels = vn.relations || [];
      tabPanel.innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <h3 class="panel-title">作品标签 (${visibleTags.length})</h3>
            <div class="segmented" id="spoilerSeg">
              <button type="button" class="${spoilerLevel === 0 ? 'active' : ''}" data-sp="0">无剧透</button>
              <button type="button" class="${spoilerLevel === 1 ? 'active' : ''}" data-sp="1">含轻微剧透</button>
              <button type="button" class="${spoilerLevel === 2 ? 'active' : ''}" data-sp="2">显示全部</button>
            </div>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:7px">
            ${visibleTags.length
              ? visibleTags.map((t) => `
                  <a class="chip clickable ${t.categoryId === 'ero' ? 'rose' : t.spoiler > 0 ? 'gold' : ''}"
                     href="#/tag/${esc(t.id)}" title="${esc(t.original)}${t.definition ? '\n' + t.definition : ''}">
                    <span${aiTermAttr('tag', t.original, t.nameSource !== 'original')}>${esc(t.name)}</span> <span style="opacity:.65">${t.rating != null ? t.rating.toFixed(1) : ''}</span>
                  </a>`).join('')
              : '<span style="color:var(--text-3)">当前剧透等级下暂无标签</span>'}
          </div>
        </div>

        ${rels.length ? `
          <div class="panel">
            <div class="panel-head"><h3 class="panel-title">关联作品 (${rels.length})</h3></div>
            <div class="poster-grid">
              ${rels.map((r) => posterCard({
                id: r.id,
                title: { display: r.title, original: r.original, titleSource: r.titleSource || 'original' },
                released: r.released,
                rating: r.rating,
                votecount: r.votecount,
                image: r.image,
              }, { extraHtml: `<div style="margin-top:2px"><span class="chip active" style="font-size:11px;padding:1px 7px">${esc(r.relation)}</span></div>` })).join('')}
            </div>
          </div>` : ''}`;

      tabPanel.querySelectorAll('#spoilerSeg button').forEach((b) => {
        b.addEventListener('click', () => { spoilerLevel = Number(b.dataset.sp); renderTab('overview'); });
      });
      wireCardContainer(tabPanel, { onMutated: () => renderVnDetail(app, id) });
      hydrateAiTerms(app);
    } else if (name === 'shots') {
      const shots = vn.screenshots || [];
      if (!shots.length) {
        tabPanel.innerHTML = '<div class="empty-state"><h3>暂无官方截图</h3></div>';
        return;
      }
      tabPanel.innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <h3 class="panel-title">游戏截图画廊</h3>
            <span style="font-size:12px;color:var(--text-3)">点击任意截图可全屏缩放预览，支持键盘左右翻页</span>
          </div>
          <div class="shot-grid">
            ${shots.map((s, idx) => {
              const blur = state.settings.blurAdult && isAdultImage(s);
              return `
                <div class="shot-item loading" data-shot="${idx}">
                  <img data-src="${esc(s.thumbnail || s.url)}" data-fallback="${esc(s.url)}" data-title="${esc(title)} 截图 ${idx + 1}" data-id="${esc(id)}" class="${blur ? 'adult-blurred' : ''}" loading="lazy" />
                </div>`;
            }).join('')}
          </div>
        </div>`;
      hydrateImages(tabPanel);
      tabPanel.querySelectorAll('[data-shot]').forEach((el) => {
        el.addEventListener('click', () => {
          openLightbox(shots.map((s, i) => ({ url: s.url, fallback: s.thumbnail, caption: `${title} · 截图 ${i + 1}` })), Number(el.dataset.shot));
        });
      });
    } else if (name === 'releases') {
      if (!releasesLoaded) {
        tabPanel.innerHTML = '<div class="panel"><div class="page-loader" style="min-height:180px"><div class="spinner"></div><span>正在拉取各平台发售版本…</span></div></div>';
        try {
          releasesLoaded = await api.get('/api/reading/releases/' + encodeURIComponent(id));
        } catch (err) {
          tabPanel.innerHTML = `<div class="empty-state"><h3>发售版本加载失败</h3><p>${esc(err.message)}</p></div>`;
          return;
        }
      }
      const list = releasesLoaded.releases || [];
      tabPanel.innerHTML = `
        <div class="panel">
          <div class="panel-head"><h3 class="panel-title">发售版本清单 (${list.length})</h3></div>
          ${list.length ? `
            <div class="list-stack">
              ${list.map((r) => `
                <div class="list-card" style="grid-template-columns:100px minmax(0,1fr) auto;cursor:default">
                  <div style="font-family:var(--mono);font-size:12.5px;color:var(--text-2)">${esc(r.released || '未定')}</div>
                  <div class="list-info">
                    <div class="list-title" style="font-size:14px"${aiTermAttr('title', r.title?.display || r.title?.original || '', r.title?.titleSource === 'ai')}>${esc(r.title?.display || r.title?.original || r.id)}</div>
                    <div class="list-chips" style="margin-top:6px">
                      ${(r.languages || []).map((l) => `<span class="chip">${esc(l.label)}${l.mtl ? ' (机翻)' : ''}</span>`).join('')}
                      ${(r.platforms || []).map((p) => `<span class="chip active">${esc(p.label)}</span>`).join('')}
                      ${r.minAge != null ? `<span class="chip ${r.minAge >= 18 ? 'rose' : 'emerald'}">${r.minAge === 0 ? '全年龄' : r.minAge + '+'}</span>` : ''}
                      ${r.hasEro ? '<span class="chip rose">含成人内容</span>' : ''}
                    </div>
                  </div>
                  <div style="font-size:12px;color:var(--text-3)">${(r.producers || []).map((p) => esc(p.name)).slice(0, 2).join(' / ')}</div>
                </div>`).join('')}
            </div>` : '<div style="color:var(--text-3)">暂无发售版本记录</div>'}
        </div>`;
      hydrateAiTerms(tabPanel);
    } else if (name === 'va') {
      const list = vn.va || [];
      tabPanel.innerHTML = `
        <div class="panel">
          <div class="panel-head"><h3 class="panel-title">角色与配音演员 (${list.length})</h3></div>
          ${list.length ? `
            <div class="char-grid">
              ${list.map((v) => `
                <div class="char-card" ${v.character?.id ? `data-go="#/character/${esc(v.character.id)}"` : ''}>
                  <div class="char-avatar loading">
                    <img data-src="${esc(v.character?.image?.url || '')}" data-title="${esc(v.character?.name || '角色')}" data-id="${esc(v.character?.id || '')}" loading="lazy" />
                  </div>
                  <div style="min-width:0">
                    <div style="font-weight:700;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(v.character?.name || '未知角色')}</div>
                    ${v.character?.original ? `<div style="font-size:11.5px;color:var(--text-3)">${esc(v.character.original)}</div>` : ''}
                    <div style="font-size:12px;color:var(--accent);margin-top:4px">CV: ${esc(v.name || v.original || '未知')}</div>
                  </div>
                </div>`).join('')}
            </div>` : '<div style="color:var(--text-3)">暂无声优资料</div>'}
        </div>`;
      hydrateImages(tabPanel);
      tabPanel.querySelectorAll('[data-go]').forEach((c) => {
        c.addEventListener('click', (e) => {
          if (e.ctrlKey || e.metaKey) desktopHost.openTab(c.dataset.go);
          else desktopHost.navigate(c.dataset.go, app);
        });
      });
    } else if (name === 'staff') {
      const groups = vn.staff || [];
      tabPanel.innerHTML = `
        <div class="panel">
          <div class="panel-head"><h3 class="panel-title">制作人员名单</h3></div>
          ${groups.length ? groups.map((g) => `
            <div style="margin-bottom:14px">
              <div style="display:flex;flex-wrap:wrap;gap:8px">
                ${(g.list || []).map((s) => `
                  <div class="chip" style="padding:6px 11px;border-radius:10px">
                    <span style="color:var(--accent)">${esc(s.role)}</span>
                    <span>${esc(s.name)}</span>
                    ${s.original && s.original !== s.name ? `<span style="color:var(--text-3)">(${esc(s.original)})</span>` : ''}
                  </div>`).join('')}
              </div>
            </div>`).join('') : '<div style="color:var(--text-3)">暂无制作人员资料</div>'}
        </div>`;
    }
  };

  app.querySelectorAll('#detailTabs .tab-btn').forEach((b) => {
    b.addEventListener('click', () => renderTab(b.dataset.dtab));
  });
  renderTab(activeTab);
  if (keepScroll && savedScroll > 0) requestAnimationFrame(() => { app.scrollTop = savedScroll; });
}

/* ==========================================================================
   5. 全站聚合搜索 (#/search)
   ========================================================================== */
export async function renderSearch(app, query) {
  const mySeq = app.dataset.renderSeq;
  const q = (query.q || '').trim();
  desktopHost.setTitle(q ? `搜索 · ${q}` : '全站搜索', app);
  if (!q) {
    desktopHost.navigate('#/vn', app);
    return;
  }
  app.innerHTML = `<div class="container"><div class="page-loader"><div class="spinner"></div><span>正在同时搜索本地目录与 VNDB 资料库「${esc(q)}」…</span></div></div>`;

  const [localRes, liveRes] = await Promise.allSettled([
    api.get('/api/browse?' + new URLSearchParams({ q, results: '12', sort: 'rating' })),
    api.get('/api/search?' + new URLSearchParams({ q })),
  ]);
  if (app.dataset.renderSeq !== mySeq) return;

  const localItems = localRes.status === 'fulfilled' ? (localRes.value.items || []) : [];
  const live = liveRes.status === 'fulfilled' ? liveRes.value : { vn: [], producers: [], characters: [], tags: [] };

  app.innerHTML = `
    <div class="container">
      <div class="section-head">
        <div>
          <h2 class="section-title">搜索结果 · 「${esc(q)}」</h2>
          <div class="section-sub">聚合本地离线目录与 VNDB 实时检索结果（按住 Ctrl 或中键点击可在新窗口打开）</div>
        </div>
        <a class="btn" href="#/vn?q=${encodeURIComponent(q)}&scope=local">在作品发现中精筛 →</a>
      </div>

      ${localItems.length ? `
        <section class="section">
          <div class="section-head"><h3 class="section-title">本地目录命中 (${localRes.value.count})</h3></div>
          <div class="poster-grid">${localItems.map((vn) => posterCard(vn)).join('')}</div>
        </section>` : ''}

      ${(live.vn || []).length ? `
        <section class="section">
          <div class="section-head"><h3 class="section-title">VNDB 实时作品 (${live.vn.length})</h3></div>
          <div class="poster-grid">${live.vn.map((vn) => posterCard(vn)).join('')}</div>
        </section>` : ''}

      ${(live.producers || []).length ? `
        <section class="section">
          <div class="section-head"><h3 class="section-title">制作社团 (${live.producers.length})</h3></div>
          <div style="display:flex;flex-wrap:wrap;gap:8px">
            ${live.producers.map((p) => `<a class="chip clickable" href="#/producer/${esc(p.id)}">${esc(p.name)}${p.original ? ` (${esc(p.original)})` : ''}</a>`).join('')}
          </div>
        </section>` : ''}

      ${(live.characters || []).length ? `
        <section class="section">
          <div class="section-head"><h3 class="section-title">登场角色 (${live.characters.length})</h3></div>
          <div class="char-grid">
            ${live.characters.map((c) => `
              <div class="char-card" data-href="#/character/${esc(c.id)}">
                <div class="char-avatar loading"><img data-src="${esc(c.image?.url || '')}" data-title="${esc(c.name)}" data-id="${esc(c.id)}" /></div>
                <div><div style="font-weight:700">${esc(c.name)}</div><div style="font-size:12px;color:var(--text-3)">${esc(c.original || '')}</div></div>
              </div>`).join('')}
          </div>
        </section>` : ''}

      ${(live.tags || []).length ? `
        <section class="section">
          <div class="section-head"><h3 class="section-title">相关标签 (${live.tags.length})</h3></div>
          <div style="display:flex;flex-wrap:wrap;gap:8px">
            ${live.tags.map((t) => `<a class="chip clickable" href="#/tag/${esc(t.id)}">${esc(t.name)}</a>`).join('')}
          </div>
        </section>` : ''}

      ${!localItems.length && !(live.vn || []).length && !(live.producers || []).length && !(live.characters || []).length && !(live.tags || []).length
        ? `<div class="empty-state"><h3>未找到与「${esc(q)}」相关的条目</h3><p>换一个关键词或原名试试</p></div>` : ''}
    </div>`;

  wireCardContainer(app, { onMutated: () => renderSearch(app, query) });
}
