/**
 * 共用 UI 组件：海报卡片、列表行、VNDB BBCode 渲染器、编辑抽屉/弹窗、灯箱、Toast。
 */

import { api, state, desktopHost, mediaUrl, hydrateImages, refreshPersonalMaps } from './api.js';

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

export function fmtRating(r) {
  if (typeof r !== 'number' || !Number.isFinite(r)) return '—';
  // VNDB 评分为 0-100（如 90.2），展示为 9.02 或 90.2 -> 统一用 10 分制 9.02 更直观
  return r > 10 ? (r / 10).toFixed(2) : r.toFixed(2);
}

export function ratingTier(r) {
  if (typeof r !== 'number' || !Number.isFinite(r)) return '';
  const score100 = r <= 10 ? r * 10 : r;
  if (score100 >= 84) return 'tier-s';
  if (score100 >= 76) return 'tier-a';
  if (score100 >= 66) return 'tier-b';
  return '';
}

export function fmtVotes(vc) {
  if (typeof vc !== 'number' || !Number.isFinite(vc) || vc <= 0) return '';
  if (vc >= 10000) return `${(vc / 10000).toFixed(1)}万票`;
  return `${vc.toLocaleString()}票`;
}

export function fmtMinutes(m) {
  if (typeof m !== 'number' || !Number.isFinite(m) || m <= 0) return '';
  const h = Math.round(m / 60);
  if (h < 1) return `${m} 分钟`;
  return `约 ${h} 小时`;
}

export function vnTitle(vn) {
  if (!vn) return '';
  if (vn.title && typeof vn.title === 'object') return vn.title.display || vn.title.original || vn.id || '';
  return vn.zhTitle || (Array.isArray(vn.zhTitles) && (typeof vn.zhTitles[0] === 'string' ? vn.zhTitles[0] : vn.zhTitles[0]?.title)) || vn.title || vn.id || '';
}

export function vnOrigTitle(vn) {
  if (!vn) return '';
  if (vn.title && typeof vn.title === 'object') return vn.title.original || vn.title.alttitle || '';
  return vn.original || vn.alttitle || vn.title || '';
}

export function isAdultImage(imgObj, classification) {
  if (imgObj && ((typeof imgObj.sexual === 'number' && imgObj.sexual >= 1) || (typeof imgObj.violence === 'number' && imgObj.violence >= 1.5))) {
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ Toast */

export function toast(message, type = 'info', duration = 2800) {
  const stack = document.getElementById('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    el.style.transition = 'all 0.2s';
    setTimeout(() => el.remove(), 220);
  }, duration);
}

/* ------------------------------------------------------------------ Lightbox */

let lbList = [];
let lbIndex = 0;

function renderLightbox() {
  const box = document.getElementById('lightbox');
  const img = document.getElementById('lbImg');
  const cap = document.getElementById('lbCaption');
  const prev = document.getElementById('lbPrev');
  const next = document.getElementById('lbNext');
  if (!box || !lbList.length) return;
  const cur = lbList[lbIndex];
  img.src = mediaUrl(cur.url, cur.fallback || '');
  cap.textContent = `${lbIndex + 1} / ${lbList.length}${cur.caption ? ' · ' + cur.caption : ''}`;
  prev.style.display = lbList.length > 1 ? '' : 'none';
  next.style.display = lbList.length > 1 ? '' : 'none';
}

export function openLightbox(items, startIndex = 0) {
  lbList = items.filter((x) => x && x.url);
  if (!lbList.length) return;
  lbIndex = Math.max(0, Math.min(lbList.length - 1, startIndex));
  const box = document.getElementById('lightbox');
  box.hidden = false;
  renderLightbox();
}

export function initLightbox() {
  const box = document.getElementById('lightbox');
  const close = () => { box.hidden = true; };
  document.getElementById('lbClose')?.addEventListener('click', close);
  document.getElementById('lbPrev')?.addEventListener('click', () => {
    lbIndex = (lbIndex - 1 + lbList.length) % lbList.length;
    renderLightbox();
  });
  document.getElementById('lbNext')?.addEventListener('click', () => {
    lbIndex = (lbIndex + 1) % lbList.length;
    renderLightbox();
  });
  box?.addEventListener('click', (e) => { if (e.target === box) close(); });
  window.addEventListener('keydown', (e) => {
    if (box.hidden) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') { lbIndex = (lbIndex - 1 + lbList.length) % lbList.length; renderLightbox(); }
    else if (e.key === 'ArrowRight') { lbIndex = (lbIndex + 1) % lbList.length; renderLightbox(); }
  });
}

/* ------------------------------------------------------------------ 卡片组件 */

export function posterCard(vn, { rank = null, extraHtml = '' } = {}) {
  const id = vn.id || vn.vn;
  const title = vnTitle(vn);
  const orig = vnOrigTitle(vn);
  const imgUrl = typeof vn.image === 'string' ? vn.image : (vn.image?.thumbnail || vn.image?.url || '');
  const fullUrl = typeof vn.image === 'string' ? vn.image : (vn.image?.url || imgUrl);
  const blur = state.settings.blurAdult && isAdultImage(vn.image, vn.classification);
  const isFav = state.favMap.has(id);
  const played = state.playedMap.get(id);
  const dev = Array.isArray(vn.developers) && vn.developers.length
    ? (typeof vn.developers[0] === 'string' ? vn.developers[0] : vn.developers[0].name)
    : '';
  const year = vn.released ? String(vn.released).slice(0, 4) : '';
  const gameplay = vn.classification?.gameplay || [];
  const adultStatus = vn.classification?.adultContent?.status;

  const rankHtml = rank != null
    ? `<span class="rank-medal ${rank <= 3 ? 'r' + rank : ''}">#${rank}</span>`
    : '<span></span>';

  const votesText = fmtVotes(vn.votecount);
  const scoreHtml = vn.rating != null
    ? `<span class="score-pill ${ratingTier(vn.rating)}" title="VNDB 评分 ${fmtRating(vn.rating)} / 10${vn.votecount ? ` · 共 ${vn.votecount.toLocaleString()} 人评分` : ''}">★ ${fmtRating(vn.rating)}${votesText ? `<span class="score-votes">· ${votesText}</span>` : ''}</span>`
    : (votesText ? `<span class="score-pill">${votesText}</span>` : '');

  const tags = [];
  if (adultStatus === 'adult') tags.push('<span class="tiny-tag r18">18+</span>');
  else if (adultStatus === 'no-sexual-content') tags.push('<span class="tiny-tag safe">全年龄</span>');
  for (const g of gameplay.slice(0, 2)) tags.push(`<span class="tiny-tag">${esc(g)}</span>`);

  return `
    <article class="poster-card" data-vn="${esc(id)}" data-href="#/vn/${esc(id)}" title="${esc(title)}${orig && orig !== title ? '\n' + orig : ''}">
      <div class="poster-media loading">
        <img data-src="${esc(imgUrl)}" data-fallback="${esc(fullUrl)}" data-title="${esc(title)}" data-id="${esc(id)}" alt="${esc(title)}" class="${blur ? 'adult-blurred' : ''}" loading="lazy" />
        <div class="poster-scrim"></div>
        <div class="poster-overlay-top">
          ${rankHtml}
          ${scoreHtml}
        </div>
        <div class="poster-badges-bottom">${tags.join('')}</div>
        <div class="poster-quick-bar ${(isFav || played) ? 'has-state' : ''}">
          <button class="mini-action" data-card-pop="#/vn/${esc(id)}" data-card-title="${esc(title)}" title="在顶部新标签页打开详情">＋</button>
          <button class="mini-action ${isFav ? 'is-fav' : ''}" data-card-fav="${esc(id)}" title="${isFav ? '移出收藏' : '加入收藏'}">${isFav ? '★' : '☆'}</button>
          <button class="mini-action ${played ? 'is-played' : ''}" data-card-play="${esc(id)}" title="${played ? `已玩 (${played.score ?? '未评分'}) · 点击编辑` : '标记为已玩'}">${played ? '✓' : '✎'}</button>
        </div>
      </div>
      <div class="poster-body">
        <div class="poster-title">${esc(title)}</div>
        ${extraHtml}
        <div class="poster-meta">
          <span class="poster-dev">${esc(dev || (orig !== title ? orig : id))}</span>
          <span>${votesText && vn.rating == null ? esc(votesText) : esc(year)}</span>
        </div>
      </div>
    </article>`;
}

export function listRowCard(vn, { rank = null } = {}) {
  const id = vn.id || vn.vn;
  const title = vnTitle(vn);
  const orig = vnOrigTitle(vn);
  const imgUrl = typeof vn.image === 'string' ? vn.image : (vn.image?.thumbnail || vn.image?.url || '');
  const fullUrl = typeof vn.image === 'string' ? vn.image : (vn.image?.url || imgUrl);
  const blur = state.settings.blurAdult && isAdultImage(vn.image, vn.classification);
  const isFav = state.favMap.has(id);
  const played = state.playedMap.get(id);
  const devs = (vn.developers || []).map((d) => typeof d === 'string' ? d : d.name).filter(Boolean).slice(0, 2);
  const lenText = vn.length?.label || fmtMinutes(vn.lengthMinutes || vn.length?.minutes);

  return `
    <article class="list-card" data-vn="${esc(id)}" data-href="#/vn/${esc(id)}">
      <div class="list-thumb loading">
        <img data-src="${esc(imgUrl)}" data-fallback="${esc(fullUrl)}" data-title="${esc(title)}" data-id="${esc(id)}" alt="${esc(title)}" class="${blur ? 'adult-blurred' : ''}" loading="lazy" />
      </div>
      <div class="list-info">
        <div class="list-title">${rank != null ? `<span class="rank-medal ${rank <= 3 ? 'r' + rank : ''}" style="margin-right:8px">#${rank}</span>` : ''}${esc(title)}</div>
        ${orig && orig !== title ? `<div class="list-orig">${esc(orig)}</div>` : ''}
        <div class="list-chips">
          ${vn.released ? `<span class="chip">${esc(vn.released)}</span>` : ''}
          ${devs.map((d) => `<span class="chip">${esc(d)}</span>`).join('')}
          ${lenText ? `<span class="chip">${esc(lenText)}</span>` : ''}
          ${(vn.classification?.gameplay || []).map((g) => `<span class="chip active">${esc(g)}</span>`).join('')}
          ${played ? `<span class="chip emerald">已玩${played.score != null ? ' · ' + played.score + '分' : ''}</span>` : ''}
        </div>
      </div>
      <div class="list-right">
        ${vn.rating != null ? `
          <div style="text-align:right;line-height:1.2">
            <span class="score-pill ${ratingTier(vn.rating)}">★ ${fmtRating(vn.rating)}</span>
            ${vn.votecount ? `<div class="votes-label" style="margin-top:3px">${vn.votecount.toLocaleString()} 票</div>` : ''}
          </div>` : (vn.votecount ? `<span class="votes-label">${vn.votecount.toLocaleString()} 票</span>` : '')}
        <button class="icon-btn" data-card-pop="#/vn/${esc(id)}" data-card-title="${esc(title)}" title="在新标签页打开">＋</button>
        <button class="icon-btn ${isFav ? 'active' : ''}" data-card-fav="${esc(id)}" title="${isFav ? '取消收藏' : '加入收藏'}">${isFav ? '★' : '☆'}</button>
        <button class="icon-btn ${played ? 'active' : ''}" data-card-play="${esc(id)}" title="编辑游玩记录">${played ? '✓' : '✎'}</button>
      </div>
    </article>`;
}

const cardMutatedHandlers = new WeakMap();

/** 给容器内的海报/列表卡片统一绑定点击、新标签页打开、收藏、游玩操作。 */
export function wireCardContainer(root, { onMutated = null } = {}) {
  hydrateImages(root);
  cardMutatedHandlers.set(root, onMutated);
  if (root.dataset.cardWired) return;
  root.dataset.cardWired = '1';

  root.addEventListener('click', async (e) => {
    const notifyMutated = () => cardMutatedHandlers.get(root)?.();
    const popBtn = e.target.closest('[data-card-pop]');
    if (popBtn) {
      e.preventDefault();
      e.stopPropagation();
      desktopHost.openTab(popBtn.dataset.cardPop, popBtn.dataset.cardTitle || '');
      return;
    }
    const favBtn = e.target.closest('[data-card-fav]');
    if (favBtn) {
      e.preventDefault();
      e.stopPropagation();
      const id = favBtn.dataset.cardFav;
      try {
        if (state.favMap.has(id)) {
          await api.post('/api/favorites/remove', { vn: id });
          toast('已移出收藏夹', 'info');
        } else {
          await api.post('/api/favorites', { vn: id });
          toast('已加入收藏夹', 'ok');
        }
        await refreshPersonalMaps();
        notifyMutated();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }
    const playBtn = e.target.closest('[data-card-play]');
    if (playBtn) {
      e.preventDefault();
      e.stopPropagation();
      const id = playBtn.dataset.cardPlay;
      const card = playBtn.closest('[data-vn]');
      const title = card?.querySelector('.poster-title, .list-title')?.textContent?.trim() || id;
      openPlayedModal({ vn: id, title, existing: state.playedMap.get(id) || null, onSaved: notifyMutated });
      return;
    }
    const card = e.target.closest('[data-href]');
    if (card) {
      const href = card.dataset.href;
      const title = card.querySelector('.poster-title, .list-title')?.textContent?.trim() || '';
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        e.preventDefault();
        desktopHost.openTab(href, title);
      } else {
        desktopHost.navigate(href, root.closest('.tab-pane'));
      }
    }
  });

  // 鼠标中键点击卡片 -> 在后台新标签页打开（像浏览器一样）
  root.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const card = e.target.closest('[data-href]');
    if (!card) return;
    e.preventDefault();
    desktopHost.openTab(card.dataset.href, card.querySelector('.poster-title, .list-title')?.textContent?.trim() || '', { background: true });
  });
}

/* ------------------------------------------------------------------ VNDB BBCode 渲染 */

export function renderVndbText(raw) {
  if (!raw || typeof raw !== 'string') return '<span style="color:var(--text-3)">暂无简介</span>';
  const tokens = [];
  const re = /\[(\/?)(spoiler|quote|code|url|b|i|u|s)(?:=([^\]\r\n]{0,1024}))?\]|(https?:\/\/[^\s<>\[\]"“”]+)/gi;
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) tokens.push({ type: 'text', value: raw.slice(last, m.index) });
    if (m[4]) {
      tokens.push({ type: 'rawurl', url: m[4] });
    } else {
      tokens.push({ type: 'tag', close: !!m[1], name: m[2].toLowerCase(), arg: m[3] || '' });
    }
    last = m.index + m[0].length;
  }
  if (last < raw.length) tokens.push({ type: 'text', value: raw.slice(last) });

  let html = '';
  const stack = [];
  const safeHref = (u) => (/^https?:\/\//i.test(u) ? u : '');

  for (const tk of tokens) {
    if (tk.type === 'text') {
      html += esc(tk.value);
    } else if (tk.type === 'rawurl') {
      const u = safeHref(tk.url);
      html += u ? `<a href="${esc(u)}" data-external="${esc(u)}">${esc(u)}</a>` : esc(tk.url);
    } else if (!tk.close) {
      stack.push(tk.name);
      if (tk.name === 'b') html += '<strong>';
      else if (tk.name === 'i') html += '<em>';
      else if (tk.name === 'u') html += '<u>';
      else if (tk.name === 's') html += '<s>';
      else if (tk.name === 'quote') html += '<blockquote>';
      else if (tk.name === 'code') html += '<code>';
      else if (tk.name === 'spoiler') html += '<span class="spoiler-inline" title="点击展开或收起剧透">';
      else if (tk.name === 'url') {
        const u = safeHref(tk.arg);
        html += u ? `<a href="${esc(u)}" data-external="${esc(u)}">` : '<span>';
      }
    } else {
      const idx = stack.lastIndexOf(tk.name);
      if (idx === -1) continue;
      while (stack.length > idx) {
        const top = stack.pop();
        if (top === 'b') html += '</strong>';
        else if (top === 'i') html += '</em>';
        else if (top === 'u') html += '</u>';
        else if (top === 's') html += '</s>';
        else if (top === 'quote') html += '</blockquote>';
        else if (top === 'code') html += '</code>';
        else if (top === 'spoiler') html += '</span>';
        else if (top === 'url') html += '</a>';
      }
    }
  }
  while (stack.length) {
    const top = stack.pop();
    if (top === 'b') html += '</strong>';
    else if (top === 'i') html += '</em>';
    else if (top === 'u') html += '</u>';
    else if (top === 's') html += '</s>';
    else if (top === 'quote') html += '</blockquote>';
    else if (top === 'code') html += '</code>';
    else if (top === 'spoiler') html += '</span>';
    else if (top === 'url') html += '</a>';
  }
  return html;
}

/* ------------------------------------------------------------------ 模态窗工具 */

export function closeModal() {
  const host = document.getElementById('modalHost');
  if (!host) return;
  host.hidden = true;
  host.innerHTML = '';
}

export function openModal({ title, bodyHtml, footHtml = '', width = 560, onMount }) {
  const host = document.getElementById('modalHost');
  host.innerHTML = `
    <div class="modal-card" style="width:min(94vw,${width}px)">
      <div class="modal-head">
        <h3>${esc(title)}</h3>
        <button class="icon-btn" id="modalCloseBtn" aria-label="关闭">✕</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
      ${footHtml ? `<div class="modal-foot">${footHtml}</div>` : ''}
    </div>`;
  host.hidden = false;
  host.onclick = (e) => { if (e.target === host) closeModal(); };
  host.querySelector('#modalCloseBtn')?.addEventListener('click', closeModal);
  onMount?.(host);
}

/* ------------------------------------------------------------------ 游玩记录编辑弹窗 */

export function openPlayedModal({ vn, title = '', existing = null, onSaved = null }) {
  const rec = existing || state.playedMap.get(vn) || null;
  const initScore = rec?.score != null ? rec.score : '';
  const initDate = rec?.date || new Date().toISOString().slice(0, 10);
  const initRoutes = (rec?.routes || []).join('、');
  const initComments = (rec?.comments || []).join('\n\n');

  openModal({
    title: rec ? `编辑游玩记录 · ${title || rec.zhTitle || rec.title || vn}` : `记录已玩 · ${title || vn}`,
    bodyHtml: `
      <div class="field">
        <label>个人评分（0 ~ 10，支持小数，留空表示暂不打分）</label>
        <div style="display:flex;gap:10px;align-items:center">
          <input type="number" id="pmScore" class="input" min="0" max="10" step="0.1" value="${esc(initScore)}" placeholder="例如 9.0" style="width:120px" />
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            ${[10, 9.5, 9, 8.5, 8, 7.5, 7, 6].map((v) => `<button type="button" class="btn btn-sm" data-preset="${v}">${v}</button>`).join('')}
          </div>
        </div>
      </div>
      <div class="field">
        <label>通关日期（YYYY-MM-DD，可留空）</label>
        <input type="date" id="pmDate" class="input" value="${esc(initDate)}" style="width:190px" />
      </div>
      <div class="field">
        <label>攻略路线（用顿号、逗号或换行分隔）</label>
        <input type="text" id="pmRoutes" class="input" value="${esc(initRoutes)}" placeholder="例如：真结局、雪菜线、冬马线" />
      </div>
      <div class="field">
        <label>个人短评 / 感想</label>
        <textarea id="pmComment" class="textarea" rows="5" placeholder="写点游玩感受、印象最深的剧情或推荐理由…">${esc(initComments)}</textarea>
      </div>`,
    footHtml: `
      ${rec ? '<button type="button" class="btn btn-danger" id="pmDelete" style="margin-right:auto">删除记录</button>' : ''}
      <button type="button" class="btn" id="pmCancel">取消</button>
      <button type="button" class="btn btn-primary" id="pmSave">保存记录</button>`,
    onMount(host) {
      host.querySelectorAll('[data-preset]').forEach((b) => {
        b.addEventListener('click', () => { host.querySelector('#pmScore').value = b.dataset.preset; });
      });
      host.querySelector('#pmCancel').addEventListener('click', closeModal);
      host.querySelector('#pmDelete')?.addEventListener('click', async () => {
        if (!confirm(`确定删除 ${vn} 的游玩记录吗？`)) return;
        try {
          await api.post('/api/played/remove', { vn });
          await refreshPersonalMaps();
          closeModal();
          toast('已删除游玩记录', 'info');
          onSaved?.();
        } catch (err) { toast(err.message, 'err'); }
      });
      host.querySelector('#pmSave').addEventListener('click', async () => {
        const rawScore = host.querySelector('#pmScore').value.trim();
        const score = rawScore === '' ? null : Number(rawScore);
        if (score !== null && (!Number.isFinite(score) || score < 0 || score > 10)) {
          toast('评分必须在 0 到 10 之间', 'err');
          return;
        }
        const date = host.querySelector('#pmDate').value.trim() || null;
        const routes = host.querySelector('#pmRoutes').value.split(/[、,，\n]+/).map((s) => s.trim()).filter(Boolean);
        const commentRaw = host.querySelector('#pmComment').value.trim();
        const comments = commentRaw ? commentRaw.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean) : [];
        const saveBtn = host.querySelector('#pmSave');
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          if (rec) {
            await api.post('/api/played/update', { vn, score, date, routes, comments });
          } else {
            await api.post('/api/played', { vn, score, date, routes, comments });
          }
          await refreshPersonalMaps();
          closeModal();
          toast(rec ? '游玩记录已更新' : '已添加到游玩档案', 'ok');
          onSaved?.();
        } catch (err) {
          toast(err.message, 'err');
          saveBtn.disabled = false;
          saveBtn.textContent = '保存记录';
        }
      });
    },
  });
}

/* ------------------------------------------------------------------ 快速录入弹窗 */

export function openQuickAddPlayedModal(onSaved) {
  openModal({
    title: '快速录入已玩作品',
    width: 660,
    bodyHtml: `
      <div style="display:flex;gap:8px">
        <input type="search" id="qaInput" class="input" style="flex:1" placeholder="输入中文俗称、官方名或原名（如：白色相簿2 / 命运石之门 / 脏翅膀）…" autofocus />
        <button type="button" class="btn btn-primary" id="qaSearchBtn">智能匹配</button>
      </div>
      <div id="qaResults" style="display:flex;flex-direction:column;gap:8px;min-height:120px">
        <div style="color:var(--text-3);font-size:13px;padding:24px 0;text-align:center">支持本地别名表 + VNDB 模糊匹配，选定后再打分写评语</div>
      </div>`,
    onMount(host) {
      const input = host.querySelector('#qaInput');
      const box = host.querySelector('#qaResults');
      const run = async () => {
        const q = input.value.trim();
        if (!q) return;
        box.innerHTML = '<div style="padding:24px;text-align:center;color:var(--text-2)">正在匹配候选作品…</div>';
        try {
          const data = await api.post('/api/played/resolve', { q, limit: 8 });
          const list = data.candidates || [];
          if (!list.length) {
            box.innerHTML = '<div style="padding:24px;text-align:center;color:var(--text-3)">未找到匹配作品，试试原名或简短关键词</div>';
            return;
          }
          box.innerHTML = list.map((c) => {
            const zh = c.zhTitles?.[0]?.title || c.title;
            return `
              <div class="list-card" data-pick-vn="${esc(c.vn)}" data-pick-title="${esc(zh)}" style="padding:9px 12px">
                <div class="list-thumb loading" style="width:52px">
                  <img data-src="${esc(c.thumbnail || c.image || '')}" data-fallback="${esc(c.image || '')}" data-title="${esc(zh)}" data-id="${esc(c.vn)}" />
                </div>
                <div class="list-info">
                  <div class="list-title" style="font-size:14px">${esc(zh)}</div>
                  <div class="list-orig">${esc(c.title)} · ${esc(c.released || '日期未知')}</div>
                </div>
                <div class="list-right">
                  <span class="chip ${c.confidence === 'high' ? 'emerald' : 'gold'}">${c.confidence === 'high' ? '高置信' : '候选'}</span>
                  <button type="button" class="btn btn-sm btn-primary">选定</button>
                </div>
              </div>`;
          }).join('');
          hydrateImages(box);
          box.querySelectorAll('[data-pick-vn]').forEach((el) => {
            el.addEventListener('click', () => {
              const vn = el.dataset.pickVn;
              const title = el.dataset.pickTitle;
              openPlayedModal({ vn, title, onSaved });
            });
          });
        } catch (err) {
          box.innerHTML = `<div style="padding:20px;color:var(--rose)">匹配失败：${esc(err.message)}</div>`;
        }
      };
      host.querySelector('#qaSearchBtn').addEventListener('click', run);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
      setTimeout(() => input.focus(), 50);
    },
  });
}

export function openFavoriteNoteModal(rec, onSaved) {
  openModal({
    title: `编辑收藏备注 · ${rec.zhTitle || rec.title || rec.vn}`,
    bodyHtml: `
      <div class="field">
        <label>备忘小字条（200 字以内，例如“等打折入”“朋友强推”）</label>
        <textarea id="favNoteInput" class="textarea" rows="3" maxlength="200">${esc(rec.note || '')}</textarea>
      </div>`,
    footHtml: `
      <button type="button" class="btn" id="fnCancel">取消</button>
      <button type="button" class="btn btn-primary" id="fnSave">保存备注</button>`,
    onMount(host) {
      host.querySelector('#fnCancel').addEventListener('click', closeModal);
      host.querySelector('#fnSave').addEventListener('click', async () => {
        try {
          await api.post('/api/favorites/update', { vn: rec.vn, note: host.querySelector('#favNoteInput').value });
          await refreshPersonalMaps();
          closeModal();
          toast('收藏备注已更新', 'ok');
          onSaved?.();
        } catch (err) { toast(err.message, 'err'); }
      });
    },
  });
}
