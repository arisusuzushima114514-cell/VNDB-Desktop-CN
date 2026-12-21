/**
 * 高清 Galgame B50 成绩图 Canvas 渲染引擎（1640×2150 像素，零外部依赖）。
 *
 * 视觉结构致敬舞萌 maimai DX PRiSM B50（极光背景 + 彩虹拱门分隔 + 5×7 B35 + 5×3 B15 双层圆角卡片），
 * 支持 3 套内置主题（PRiSM 极光彩虹 / 暗夜星海 / 樱花物语）+ 自定义背景图 + 自定义头像 + 成人封面模糊。
 */

import { mediaUrl } from './api.js';

const W = 1640;
const MARGIN_X = 34;
const COLS = 5;
const GAP_X = 14;
const GAP_Y = 12;
const CARD_W = Math.floor((W - MARGIN_X * 2 - GAP_X * (COLS - 1)) / COLS); // 303
const CARD_H = 146;

const HEADER_Y = 26;
const HEADER_H = 206;
const B35_TITLE_Y = HEADER_Y + HEADER_H + 22;
const B35_GRID_Y = B35_TITLE_Y + 42;
const B35_ROWS = 7;
const B35_GRID_H = B35_ROWS * CARD_H + (B35_ROWS - 1) * GAP_Y;

const DIVIDER_H = 74;
const B15_TITLE_Y = B35_GRID_Y + B35_GRID_H + DIVIDER_H;
const B15_GRID_Y = B15_TITLE_Y + 42;
const B15_ROWS = 3;
const B15_GRID_H = B15_ROWS * CARD_H + (B15_ROWS - 1) * GAP_Y;
const H = B15_GRID_Y + B15_GRID_H + 62;

const FONT_SANS = '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Segoe UI", system-ui, sans-serif';
const FONT_NUM = '"Segoe UI", "DIN Alternate", "Bahnschrift", "Microsoft YaHei UI", sans-serif';

const TIER_STYLES = {
  remaster: {
    border: '#9333ea',
    panelTop: '#faf5ff',
    panelBot: '#ede9fe',
    titleColor: '#581c87',
    scoreColor: '#6b21a8',
    subColor: '#7e22ce',
    divider: 'rgba(147, 51, 234, 0.24)',
    outerFill: '#ffffff',
  },
  master: {
    border: '#7c3aed',
    panelTop: '#a855f7',
    panelBot: '#7c3aed',
    titleColor: '#ffffff',
    scoreColor: '#ffffff',
    subColor: 'rgba(255,255,255,0.9)',
    divider: 'rgba(255,255,255,0.32)',
    outerFill: '#ffffff',
  },
  expert: {
    border: '#e11d48',
    panelTop: '#fb7185',
    panelBot: '#e11d48',
    titleColor: '#ffffff',
    scoreColor: '#ffffff',
    subColor: 'rgba(255,255,255,0.92)',
    divider: 'rgba(255,255,255,0.34)',
    outerFill: '#ffffff',
  },
  advanced: {
    border: '#d97706',
    panelTop: '#fbbf24',
    panelBot: '#d97706',
    titleColor: '#ffffff',
    scoreColor: '#ffffff',
    subColor: 'rgba(255,255,255,0.92)',
    divider: 'rgba(255,255,255,0.34)',
    outerFill: '#ffffff',
  },
  basic: {
    border: '#059669',
    panelTop: '#34d399',
    panelBot: '#059669',
    titleColor: '#ffffff',
    scoreColor: '#ffffff',
    subColor: 'rgba(255,255,255,0.92)',
    divider: 'rgba(255,255,255,0.34)',
    outerFill: '#ffffff',
  },
};

const FRAME_PALETTES = {
  white:        { stops: ['#f8fafc', '#e2e8f0'], border: '#94a3b8', text: '#1e293b', pill: '#cbd5e1' },
  blue:         { stops: ['#60a5fa', '#2563eb'], border: '#1d4ed8', text: '#ffffff', pill: 'rgba(255,255,255,0.22)' },
  green:        { stops: ['#34d399', '#059669'], border: '#047857', text: '#ffffff', pill: 'rgba(255,255,255,0.22)' },
  yellow:       { stops: ['#fde047', '#eab308'], border: '#ca8a04', text: '#422006', pill: 'rgba(255,255,255,0.35)' },
  red:          { stops: ['#fb7185', '#dc2626'], border: '#b91c1c', text: '#ffffff', pill: 'rgba(255,255,255,0.22)' },
  purple:       { stops: ['#c084fc', '#7c3aed'], border: '#6d28d9', text: '#ffffff', pill: 'rgba(255,255,255,0.24)' },
  bronze:       { stops: ['#e09f67', '#9a5228'], border: '#7c3f1c', text: '#ffffff', pill: 'rgba(255,255,255,0.22)' },
  silver:       { stops: ['#e2e8f0', '#94a3b8', '#cbd5e1'], border: '#64748b', text: '#0f172a', pill: 'rgba(255,255,255,0.45)' },
  gold:         { stops: ['#fef08a', '#f59e0b', '#fbbf24'], border: '#b45309', text: '#451a03', pill: 'rgba(255,255,255,0.42)' },
  platinum:     { stops: ['#f8fafc', '#c7d2fe', '#e0e7ff', '#94a3b8'], border: '#6366f1', text: '#1e1b4b', pill: 'rgba(255,255,255,0.55)' },
  rainbow:      { stops: ['#ff6b9d', '#ffb84d', '#f9f871', '#5ce1a6', '#5ecbff', '#a875ff'], border: '#ffffff', text: '#1e1b4b', pill: 'rgba(255,255,255,0.62)' },
  rainbow2:     { stops: ['#ff5e9c', '#ffa94d', '#fff066', '#4ce0a0', '#4dc3ff', '#a26bff'], border: '#ffffff', text: '#1e1b4b', pill: 'rgba(255,255,255,0.65)' },
  'rainbow-ex': { stops: ['#ff4f9a', '#ff9d3b', '#ffee55', '#3be898', '#3cb8ff', '#9b5cff', '#ff4f9a'], border: '#fef08a', text: '#1e1b4b', pill: 'rgba(255,255,255,0.70)' },
};

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function fitText(ctx, text, maxW) {
  const s = String(text || '');
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? s.slice(0, lo) + '…' : '…';
}

const imgCache = new Map();

function loadImg(src) {
  return new Promise((resolve) => {
    if (!src) { resolve(null); return; }
    if (!src.startsWith('data:') && imgCache.has(src)) {
      resolve(imgCache.get(src));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = setTimeout(() => resolve(null), 12000);
    img.onload = () => {
      clearTimeout(timer);
      if (!src.startsWith('data:') && img.naturalWidth > 0) {
        imgCache.set(src, img);
        if (imgCache.size > 160) imgCache.delete(imgCache.keys().next().value);
      }
      resolve(img);
    };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = src;
  });
}

function drawCoverImage(ctx, img, x, y, w, h, { blur = false, radius = 8 } = {}) {
  ctx.save();
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.clip();
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    const ir = img.naturalWidth / img.naturalHeight;
    const br = w / h;
    let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
    if (ir > br) {
      sw = img.naturalHeight * br;
      sx = (img.naturalWidth - sw) / 2;
    } else {
      sh = img.naturalWidth / br;
      sy = (img.naturalHeight - sh) / 2;
    }
    if (blur) ctx.filter = 'blur(9px) brightness(0.88)';
    ctx.drawImage(img, sx, sy, sw, sh, x - (blur ? 6 : 0), y - (blur ? 6 : 0), w + (blur ? 12 : 0), h + (blur ? 12 : 0));
    ctx.filter = 'none';
    if (blur) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.36)';
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.font = `700 11px ${FONT_SANS}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('18+ 安全模糊', x + w / 2, y + h / 2);
    }
  } else {
    const g = ctx.createLinearGradient(x, y, x + w, y + h);
    g.addColorStop(0, '#c4b5fd');
    g.addColorStop(1, '#818cf8');
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = `700 16px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('VNDB', x + w / 2, y + h / 2);
  }
  ctx.restore();
}

function drawSparkle(ctx, cx, cy, r, color) {
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.quadraticCurveTo(cx, cy, cx + r, cy);
  ctx.quadraticCurveTo(cx, cy, cx, cy + r);
  ctx.quadraticCurveTo(cx, cy, cx - r, cy);
  ctx.quadraticCurveTo(cx, cy, cx, cy - r);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawBackground(ctx, theme, customBgImg) {
  const isDark = theme === 'obsidian';
  const isSakura = theme === 'sakura';

  if (customBgImg) {
    drawCoverImage(ctx, customBgImg, 0, 0, W, H, { radius: 0 });
    const veil = ctx.createLinearGradient(0, 0, 0, H);
    if (isDark) {
      veil.addColorStop(0, 'rgba(10, 14, 28, 0.62)');
      veil.addColorStop(1, 'rgba(10, 14, 28, 0.72)');
    } else {
      veil.addColorStop(0, 'rgba(255, 255, 255, 0.42)');
      veil.addColorStop(1, 'rgba(248, 244, 255, 0.56)');
    }
    ctx.fillStyle = veil;
    ctx.fillRect(0, 0, W, H);
  } else if (isDark) {
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#0b1024');
    bg.addColorStop(0.45, '#171336');
    bg.addColorStop(1, '#0c172b');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    // 极光色块
    const blobs = [
      [300, 260, 440, 'rgba(139, 92, 246, 0.22)'],
      [1350, 420, 460, 'rgba(56, 189, 248, 0.18)'],
      [820, 1380, 560, 'rgba(236, 72, 153, 0.14)'],
    ];
    for (const [bx, by, br, col] of blobs) {
      const rg = ctx.createRadialGradient(bx, by, 10, bx, by, br);
      rg.addColorStop(0, col);
      rg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = rg;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
  } else if (isSakura) {
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#fff1f5');
    bg.addColorStop(0.5, '#fce7f3');
    bg.addColorStop(1, '#f3e8ff');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const blobs = [
      [260, 300, 420, 'rgba(251, 113, 133, 0.16)'],
      [1360, 560, 460, 'rgba(192, 132, 252, 0.16)'],
      [820, 1500, 520, 'rgba(244, 114, 182, 0.14)'],
    ];
    for (const [bx, by, br, col] of blobs) {
      const rg = ctx.createRadialGradient(bx, by, 10, bx, by, br);
      rg.addColorStop(0, col);
      rg.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = rg;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
  } else {
    // 舞萌 PRiSM 极光晴空底色
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#dff4ff');
    bg.addColorStop(0.32, '#e8e6ff');
    bg.addColorStop(0.68, '#f8e6ff');
    bg.addColorStop(1, '#fff0f6');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const blobs = [
      [260, 220, 460, 'rgba(96, 165, 250, 0.22)'],
      [1340, 320, 480, 'rgba(192, 132, 252, 0.24)'],
      [420, 1220, 480, 'rgba(244, 114, 182, 0.18)'],
      [1260, 1680, 500, 'rgba(56, 189, 248, 0.20)'],
    ];
    for (const [bx, by, br, col] of blobs) {
      const rg = ctx.createRadialGradient(bx, by, 10, bx, by, br);
      rg.addColorStop(0, col);
      rg.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = rg;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
  }

  // 轻柔斜向菱形底纹
  ctx.save();
  ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.035)' : 'rgba(139,92,246,0.05)';
  ctx.lineWidth = 1;
  for (let x = -H; x < W + H; x += 68) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x + H * 0.4, H);
    ctx.stroke();
  }
  ctx.restore();

  // B35 与 B15 之间的标志性 PRiSM 彩虹拱门！
  const archCx = W / 2;
  const archCy = B15_TITLE_Y + 260;
  const rainbowColors = isDark
    ? ['rgba(244,114,182,0.28)', 'rgba(251,146,60,0.24)', 'rgba(250,204,21,0.22)', 'rgba(52,211,153,0.24)', 'rgba(56,189,248,0.26)', 'rgba(167,139,250,0.28)']
    : ['rgba(255,112,166,0.42)', 'rgba(255,174,88,0.42)', 'rgba(255,232,96,0.46)', 'rgba(110,231,155,0.42)', 'rgba(98,200,255,0.44)', 'rgba(176,136,255,0.42)'];
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, B35_GRID_Y + B35_GRID_H - 36, W, 380);
  ctx.clip();
  rainbowColors.forEach((col, idx) => {
    ctx.beginPath();
    ctx.arc(archCx, archCy, 340 - idx * 18, Math.PI, 0, false);
    ctx.strokeStyle = col;
    ctx.lineWidth = 16;
    ctx.stroke();
  });
  ctx.restore();

  // 星光点缀
  const stars = [
    [140, 120, 12], [1510, 96, 14], [1460, 260, 9], [88, 690, 10], [1565, 840, 12],
    [120, 1440, 13], [1540, 1490, 11], [460, B15_TITLE_Y - 12, 11], [1180, B15_TITLE_Y - 10, 12],
    [210, 2040, 9], [1420, 2030, 10],
  ];
  const starCol = isDark ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.92)';
  for (const [sx, sy, sr] of stars) drawSparkle(ctx, sx, sy, sr, starCol);
}

function drawHeader(ctx, data, opts, avatarImg) {
  const { summary } = data;
  const isDark = opts.theme === 'obsidian';
  const x = MARGIN_X;
  const y = HEADER_Y;
  const w = W - MARGIN_X * 2;
  const h = HEADER_H;

  // 顶部毛玻璃玩家名片底板
  ctx.save();
  ctx.shadowColor = isDark ? 'rgba(0,0,0,0.45)' : 'rgba(124, 58, 237, 0.16)';
  ctx.shadowBlur = 22;
  ctx.shadowOffsetY = 6;
  roundRectPath(ctx, x, y, w, h, 22);
  ctx.fillStyle = isDark ? 'rgba(20, 24, 48, 0.86)' : 'rgba(255, 255, 255, 0.88)';
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = isDark ? 'rgba(167, 139, 250, 0.45)' : 'rgba(168, 85, 247, 0.35)';
  ctx.stroke();
  ctx.restore();

  // 头像
  const avX = x + 28;
  const avY = y + 36;
  const avSize = 134;
  ctx.save();
  roundRectPath(ctx, avX - 4, avY - 4, avSize + 8, avSize + 8, 20);
  const avBorder = ctx.createLinearGradient(avX, avY, avX + avSize, avY + avSize);
  avBorder.addColorStop(0, '#c084fc');
  avBorder.addColorStop(0.5, '#60a5fa');
  avBorder.addColorStop(1, '#f472b6');
  ctx.fillStyle = avBorder;
  ctx.fill();
  ctx.restore();
  drawCoverImage(ctx, avatarImg, avX, avY, avSize, avSize, { radius: 16 });

  // 顶部左侧主区：DX Rating 总分框 + 段位牌 + 昵称
  const infoX = avX + avSize + 28;
  const frame = summary.frame || { id: 'white', name: '白框', stars: 0, totalRating: 0 };
  const pal = FRAME_PALETTES[frame.id] || FRAME_PALETTES.white;

  // 1) DX Rating 发光总分框
  const plateW = 356;
  const plateH = 62;
  const plateY = y + 30;
  ctx.save();
  ctx.shadowColor = frame.id.startsWith('rainbow') ? 'rgba(168, 85, 247, 0.45)' : 'rgba(15, 23, 42, 0.18)';
  ctx.shadowBlur = frame.id.startsWith('rainbow') ? 16 : 8;
  roundRectPath(ctx, infoX, plateY, plateW, plateH, 14);
  const pg = ctx.createLinearGradient(infoX, plateY, infoX + plateW, plateY + plateH);
  pal.stops.forEach((c, idx) => pg.addColorStop(idx / Math.max(1, pal.stops.length - 1), c));
  ctx.fillStyle = pg;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = pal.border;
  ctx.stroke();
  ctx.restore();

  // Rating 框左侧标签
  ctx.save();
  roundRectPath(ctx, infoX + 10, plateY + 10, 108, 42, 9);
  ctx.fillStyle = pal.pill;
  ctx.fill();
  ctx.fillStyle = pal.text;
  ctx.font = `800 12px ${FONT_NUM}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('VN RATING', infoX + 64, plateY + 23);
  ctx.font = `800 13px ${FONT_SANS}`;
  ctx.fillText(frame.name, infoX + 64, plateY + 41);

  // Rating 框右侧大号分值（舞萌数字格风格）
  const scoreStr = String(summary.totalRating || 0).padStart(5, ' ');
  const digitStartX = infoX + 132;
  for (let i = 0; i < scoreStr.length; i++) {
    const ch = scoreStr[i];
    const dx = digitStartX + i * 41;
    roundRectPath(ctx, dx, plateY + 10, 35, 42, 7);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.74)';
    ctx.fill();
    if (ch !== ' ') {
      ctx.fillStyle = frame.id === 'rainbow-ex' ? '#fef08a' : '#ffffff';
      ctx.font = `900 26px ${FONT_NUM}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(ch, dx + 17.5, plateY + 32);
    }
  }
  ctx.restore();

  // 2) 段位牌（生涯总推量）
  const dan = summary.dan || { name: '初段', count: 0 };
  const danX = infoX + plateW + 14;
  const danW = 196;
  ctx.save();
  roundRectPath(ctx, danX, plateY, danW, plateH, 14);
  const dg = ctx.createLinearGradient(danX, plateY, danX + danW, plateY + plateH);
  dg.addColorStop(0, '#312e81');
  dg.addColorStop(1, '#6d28d9');
  ctx.fillStyle = dg;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#fbbf24';
  ctx.stroke();
  ctx.fillStyle = '#fde68a';
  ctx.font = `800 12px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('生涯推量段位', danX + danW / 2, plateY + 20);
  ctx.fillStyle = '#ffffff';
  ctx.font = `900 20px ${FONT_SANS}`;
  ctx.fillText(`${dan.name} · ${dan.count}部`, danX + danW / 2, plateY + 43);
  ctx.restore();

  // 3) 玩家昵称 + 签名副标
  const nick = (opts.playerName || summary.playerName || 'Galgame 玩家').trim();
  const sub = (opts.subtitle || 'VNDB 视觉小说典藏馆 · 客观官方分 B50').trim();
  ctx.save();
  ctx.fillStyle = isDark ? '#f8fafc' : '#1e1b4b';
  ctx.font = `900 32px ${FONT_SANS}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(fitText(ctx, nick, 560), infoX + 2, y + 106);

  ctx.fillStyle = isDark ? '#cbd5e1' : '#64748b';
  ctx.font = `600 15px ${FONT_SANS}`;
  ctx.fillText(fitText(ctx, sub, 580), infoX + 2, y + 150);
  ctx.restore();

  // 右侧 4 个数据统计卡
  const stats = [
    { k: 'B35 历史', v: String(summary.b35Rating || 0), sub: `${summary.b35Count}/35 部`, accent: '#7c3aed' },
    { k: summary.splitMode === 'all' ? 'B15 续榜' : 'B15 近一年', v: String(summary.b15Rating || 0), sub: `${summary.b15Count}/15 部`, accent: '#ec4899' },
    { k: 'B50 均分', v: summary.avgOfficialRating10 != null ? summary.avgOfficialRating10.toFixed(2) : '—', sub: 'VNDB 官方分', accent: '#2563eb' },
    { k: 'SSS+ 殿堂', v: `${summary.sssPlusCount || 0} 部`, sub: `SSS及以上 ${summary.sssCount || 0}部`, accent: '#d97706' },
  ];
  const statW = 148;
  const statH = 112;
  const statGap = 12;
  const statsStartX = x + w - 28 - (statW * 4 + statGap * 3);
  const statY = y + 66;

  // 右上角徽标
  ctx.save();
  ctx.fillStyle = isDark ? '#a78bfa' : '#7c3aed';
  ctx.font = `900 20px ${FONT_NUM}`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillText('VNDB DX · BEST 50', x + w - 28, y + 26);
  ctx.restore();

  stats.forEach((st, idx) => {
    const sx = statsStartX + idx * (statW + statGap);
    ctx.save();
    roundRectPath(ctx, sx, statY, statW, statH, 14);
    ctx.fillStyle = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(139, 92, 246, 0.07)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(139, 92, 246, 0.2)';
    ctx.stroke();

    ctx.fillStyle = isDark ? '#cbd5e1' : '#64748b';
    ctx.font = `700 13px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(st.k, sx + statW / 2, statY + 14);

    ctx.fillStyle = isDark ? '#ffffff' : st.accent;
    ctx.font = `900 28px ${FONT_NUM}`;
    ctx.fillText(st.v, sx + statW / 2, statY + 42);

    ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';
    ctx.font = `600 12px ${FONT_SANS}`;
    ctx.fillText(st.sub, sx + statW / 2, statY + 82);
    ctx.restore();
  });
}

function drawSectionHeader(ctx, y, title, rightText, accent, isDark) {
  ctx.save();
  // 左侧圆角胶囊标题
  const pillW = 460;
  const pillH = 34;
  roundRectPath(ctx, MARGIN_X, y, pillW, pillH, 17);
  const g = ctx.createLinearGradient(MARGIN_X, y, MARGIN_X + pillW, y);
  g.addColorStop(0, accent[0]);
  g.addColorStop(1, accent[1]);
  ctx.fillStyle = g;
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.font = `800 16px ${FONT_SANS}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(title, MARGIN_X + 18, y + pillH / 2 + 0.5);

  // 右侧合计
  ctx.fillStyle = isDark ? '#e2e8f0' : '#4c1d95';
  ctx.font = `800 15px ${FONT_SANS}`;
  ctx.textAlign = 'right';
  ctx.fillText(rightText, W - MARGIN_X - 4, y + pillH / 2 + 0.5);
  ctx.restore();
}

function drawRankBadge(ctx, x, y, code) {
  const w = 52;
  const h = 21;
  ctx.save();
  roundRectPath(ctx, x, y, w, h, 6);
  const g = ctx.createLinearGradient(x, y, x + w, y + h);
  if (code === 'SSS+') {
    g.addColorStop(0, '#ff6b9d');
    g.addColorStop(0.5, '#fbbf24');
    g.addColorStop(1, '#38bdf8');
  } else if (code === 'SSS') {
    g.addColorStop(0, '#fbbf24');
    g.addColorStop(1, '#f59e0b');
  } else if (code === 'SS+') {
    g.addColorStop(0, '#fb7185');
    g.addColorStop(1, '#e11d48');
  } else if (code === 'SS') {
    g.addColorStop(0, '#f59e0b');
    g.addColorStop(1, '#d97706');
  } else {
    g.addColorStop(0, '#34d399');
    g.addColorStop(1, '#059669');
  }
  ctx.fillStyle = g;
  ctx.fill();
  ctx.fillStyle = code === 'SSS+' || code === 'SSS' ? '#1e1b4b' : '#ffffff';
  ctx.font = `900 12px ${FONT_NUM}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(code, x + w / 2, y + h / 2 + 0.5);
  ctx.restore();
}

function drawCard(ctx, x, y, item, coverImg, opts) {
  const tierKey = opts.cardColorMode === 'length' ? (item.length?.tier || 'expert') : (item.ratingTier || 'basic');
  const st = TIER_STYLES[tierKey] || TIER_STYLES.master;

  // 外框白底 + 阴影 + 色边
  ctx.save();
  ctx.shadowColor = opts.theme === 'obsidian' ? 'rgba(0,0,0,0.42)' : 'rgba(88, 28, 135, 0.16)';
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 3;
  roundRectPath(ctx, x, y, CARD_W, CARD_H, 13);
  ctx.fillStyle = st.outerFill;
  ctx.fill();
  ctx.lineWidth = 2.6;
  ctx.strokeStyle = st.border;
  ctx.stroke();
  ctx.restore();

  // 左侧封面（94×94）
  const covX = x + 9;
  const covY = y + 9;
  const covS = 94;
  drawCoverImage(ctx, coverImg, covX, covY, covS, covS, {
    blur: Boolean(opts.blurAdult && item.isAdultImage),
    radius: 8,
  });

  // 封面正下方：VN编号 + 时长胶囊（致敬舞萌曲目 ID + DX 标）
  ctx.save();
  ctx.fillStyle = '#4c1d95';
  ctx.font = `800 11.5px ${FONT_NUM}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(item.vn, covX + 2, y + 123);

  const lenText = item.length?.shortLabel || 'VN';
  const pillW = 36;
  const pillH = 18;
  const pillX = covX + covS - pillW;
  const pillY = y + 114;
  roundRectPath(ctx, pillX, pillY, pillW, pillH, 9);
  const lg = ctx.createLinearGradient(pillX, pillY, pillX + pillW, pillY);
  lg.addColorStop(0, '#38bdf8');
  lg.addColorStop(1, '#818cf8');
  ctx.fillStyle = lg;
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = `800 10px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.fillText(lenText, pillX + pillW / 2, pillY + pillH / 2 + 0.5);
  ctx.restore();

  // 右上主色卡块（184×94）
  const px = x + 110;
  const py = y + 9;
  const pw = CARD_W - 119; // 184
  const ph = 94;
  ctx.save();
  roundRectPath(ctx, px, py, pw, ph, 9);
  const pg = ctx.createLinearGradient(px, py, px, py + ph);
  pg.addColorStop(0, st.panelTop);
  pg.addColorStop(1, st.panelBot);
  ctx.fillStyle = pg;
  ctx.fill();
  if (tierKey === 'remaster') {
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = 'rgba(147, 51, 234, 0.48)';
    ctx.stroke();
  }

  // 1) 标题行 + 分割细线
  ctx.fillStyle = st.titleColor;
  ctx.font = `800 13.5px ${FONT_SANS}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(fitText(ctx, item.displayTitle || item.title || item.vn, pw - 16), px + 8, py + 7);

  ctx.strokeStyle = st.divider;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(px + 8, py + 26);
  ctx.lineTo(px + pw - 8, py + 26);
  ctx.stroke();

  // 2) 超大号 VNDB 官方评分（替代舞萌百分比！）
  const ratingStr = item.officialRating10 != null ? item.officialRating10.toFixed(2) : '—';
  ctx.fillStyle = st.scoreColor;
  ctx.font = `900 34px ${FONT_NUM}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(ratingStr, px + 9, py + 66);
  const numW = ctx.measureText(ratingStr).width;
  ctx.font = `700 13px ${FONT_NUM}`;
  ctx.fillStyle = st.subColor;
  ctx.fillText('/ 10', px + 13 + numW, py + 65);

  // 右上角位次标签 #1
  ctx.fillStyle = st.subColor;
  ctx.font = `800 12px ${FONT_NUM}`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillText(`#${item.slotRank}`, px + pw - 8, py + 32);

  // 3) 底部副信息行（对应舞萌 14.4 -> 324   2640/2898）
  ctx.fillStyle = st.subColor;
  ctx.font = `800 12px ${FONT_NUM}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(`→ ${item.b50Score}`, px + 9, py + ph - 6);

  const rightSub = item.votecount != null ? `${item.votecount.toLocaleString()}票` : (item.date || '');
  ctx.font = `700 11px ${FONT_SANS}`;
  ctx.textAlign = 'right';
  ctx.fillText(rightSub, px + pw - 8, py + ph - 6);
  ctx.restore();

  // 右下白色徽章条（184×28，致敬舞萌 SSS+ / FC / SYNC / DX星）
  const bx = px;
  const by = y + 109;
  const bw = pw;
  const bh = 28;
  ctx.save();
  roundRectPath(ctx, bx, by, bw, bh, 8);
  ctx.fillStyle = '#f8fafc';
  ctx.fill();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();

  // 徽章 1：客观官方评级（SSS+ / SSS / SS+ / SS / S）
  drawRankBadge(ctx, bx + 4, by + 3.5, item.rank || 'S');

  // 徽章 2：个人自评（纯展示，不参与算分！）或 NOTE
  let curX = bx + 61;
  if (item.selfScore != null) {
    const tagTxt = `自${item.selfScore}`;
    const tw = 42;
    ctx.save();
    roundRectPath(ctx, curX, by + 4.5, tw, 19, 9);
    ctx.fillStyle = '#ede9fe';
    ctx.fill();
    ctx.strokeStyle = '#c4b5fd';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#6d28d9';
    ctx.font = `800 10.5px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(tagTxt, curX + tw / 2, by + 14.5);
    ctx.restore();
    curX += tw + 5;
  } else if (item.hasNotes || item.hasRoutes) {
    const tw = 38;
    ctx.save();
    roundRectPath(ctx, curX, by + 4.5, tw, 19, 9);
    ctx.fillStyle = '#dcfce7';
    ctx.fill();
    ctx.fillStyle = '#15803d';
    ctx.font = `800 10px ${FONT_NUM}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('NOTE', curX + tw / 2, by + 14.5);
    ctx.restore();
    curX += tw + 5;
  }

  // 徽章 3：收藏 / 官网同步标记
  if (item.isFav || item.isSynced) {
    const tw = 30;
    ctx.save();
    roundRectPath(ctx, curX, by + 4.5, tw, 19, 9);
    ctx.fillStyle = item.isFav ? '#fef3c7' : '#e0f2fe';
    ctx.fill();
    ctx.fillStyle = item.isFav ? '#b45309' : '#0369a1';
    ctx.font = `800 9.5px ${FONT_NUM}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(item.isFav ? 'FAV' : 'SYNC', curX + tw / 2, by + 14.5);
    ctx.restore();
  }

  // 徽章 4：右侧自评星级（1~5 颗星，绿/金点亮）
  const starCount = item.selfStars || 0;
  if (starCount > 0) {
    ctx.save();
    const starColor = starCount >= 5 ? '#f59e0b' : starCount >= 4 ? '#10b981' : '#38bdf8';
    ctx.fillStyle = starColor;
    ctx.font = `900 11.5px ${FONT_SANS}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('✦'.repeat(Math.min(5, starCount)), bx + bw - 6, by + 14.5);
    ctx.restore();
  }
}

function drawEmptyCard(ctx, x, y, slotNum, isDark) {
  ctx.save();
  roundRectPath(ctx, x, y, CARD_W, CARD_H, 13);
  ctx.fillStyle = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(255,255,255,0.48)';
  ctx.fill();
  ctx.setLineDash([6, 5]);
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = isDark ? 'rgba(167,139,250,0.28)' : 'rgba(139,92,246,0.32)';
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = isDark ? 'rgba(203,213,225,0.45)' : 'rgba(109,40,217,0.42)';
  ctx.font = `800 16px ${FONT_NUM}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`#${slotNum}`, x + CARD_W / 2, y + CARD_H / 2 - 11);
  ctx.font = `600 12px ${FONT_SANS}`;
  ctx.fillText('空位 · 游玩后自动点亮', x + CARD_W / 2, y + CARD_H / 2 + 13);
  ctx.restore();
}

/**
 * 将 B50 数据绘制到目标 <canvas> 上，返回 { width, height }。
 */
export async function renderB50Canvas(canvas, data, opts = {}) {
  const theme = opts.theme || 'prism';
  const isDark = theme === 'obsidian';
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // 并发加载全部 50 张封面（全部走本地 /api/media 代理，零跨域报错！）+ 头像 + 可选自定义背景
  const allItems = [...(data.b35 || []), ...(data.b15 || [])];
  const imgUrls = allItems.map((it) => (it.image ? mediaUrl(it.image) : null));
  const [covers, avatarImg, customBgImg] = await Promise.all([
    Promise.all(imgUrls.map((u) => loadImg(u))),
    loadImg(opts.avatarDataUrl || '/brand-icon.png'),
    opts.bgDataUrl ? loadImg(opts.bgDataUrl) : Promise.resolve(null),
  ]);
  const coverMap = new Map();
  allItems.forEach((it, idx) => coverMap.set(it.vn, covers[idx]));

  // 1. 背景 & 彩虹拱门
  drawBackground(ctx, theme, customBgImg);

  // 2. 顶部玩家信息 & Rating 总分框 & 段位牌
  drawHeader(ctx, data, opts, avatarImg);

  // 3. B35 分区
  const s = data.summary || {};
  drawSectionHeader(
    ctx,
    B35_TITLE_Y,
    s.splitMode === 'all' ? 'BEST 35 · 全历史精选前 35 名' : 'BEST 35 · 历史游玩高分殿堂',
    `B35 合计 ${s.b35Rating || 0} · ${s.b35Count || 0} / 35`,
    ['#7c3aed', '#6366f1'],
    isDark,
  );
  for (let i = 0; i < 35; i++) {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const cx = MARGIN_X + col * (CARD_W + GAP_X);
    const cy = B35_GRID_Y + row * (CARD_H + GAP_Y);
    const it = (data.b35 || [])[i];
    if (it) drawCard(ctx, cx, cy, it, coverMap.get(it.vn), opts);
    else drawEmptyCard(ctx, cx, cy, i + 1, isDark);
  }

  // 4. B15 分区
  drawSectionHeader(
    ctx,
    B15_TITLE_Y,
    s.splitMode === 'all'
      ? 'BEST 15 · 全历史精选第 36 ~ 50 名'
      : `BEST 15 · 最近一年游玩（${s.cutoffDate || ''} 起）`,
    `B15 合计 ${s.b15Rating || 0} · ${s.b15Count || 0} / 15`,
    ['#ec4899', '#8b5cf6'],
    isDark,
  );
  for (let i = 0; i < 15; i++) {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const cx = MARGIN_X + col * (CARD_W + GAP_X);
    const cy = B15_GRID_Y + row * (CARD_H + GAP_Y);
    const it = (data.b15 || [])[i];
    if (it) drawCard(ctx, cx, cy, it, coverMap.get(it.vn), opts);
    else drawEmptyCard(ctx, cx, cy, i + 1, isDark);
  }

  // 5. 底部版权与规则脚注
  ctx.save();
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
  const srcTxt = s.source === 'vndb' ? `数据源：VNDB 官网 (${s.playerName || ''})` : '数据源：本地游玩档案 + VNDB 官方分';
  ctx.fillStyle = isDark ? 'rgba(203, 213, 225, 0.72)' : 'rgba(76, 29, 149, 0.65)';
  ctx.font = `600 13px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(
    `Generated by VNDB 视觉小说典藏馆 (VNDB Desktop CN) · ${srcTxt} · 客观官方分算分（自评仅作展示）· ${stamp}`,
    W / 2,
    H - 28,
  );
  ctx.restore();

  return { width: W, height: H };
}
