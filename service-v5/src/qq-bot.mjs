/**
 * QQ 机器人（OneBot v11 正向 WebSocket）内置接入模块。
 *
 * - 零第三方依赖：直接使用 Node.js 22 内置 WebSocket 客户端连接 NapCatQQ / LLOneBot / Lagrange；
 * - 支持指令（默认前缀 /gal）：
 *     /gal b50 [用户名] [all|全历史] [暗夜|樱花|彩虹]
 *     /gal bind <VNDB用户名或uID>
 *     /gal token <VNDB API Token>   （仅允许私聊小号，群聊误发立即拒绝并提醒撤回）
 *     /gal unbind
 *     /gal help
 * - 渲染管线：复用到本机已运行的桌面端前端（offscreen Canvas，1640×2150 PRiSM 高清 PNG），
 *   渲染完成后直接经 OneBot v11 以 base64 图片发回 QQ 群或私聊；
 * - 所有 Token 与 QQ 绑定映射严格仅保存于本机 user-data/data/qq-bot.json，绝不向前端回传明文。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildB50 } from './b50.mjs';

const DEFAULT_CONFIG = {
  enabled: false,
  wsUrl: 'ws://127.0.0.1:3001',
  accessToken: '',
  prefix: '/gal',
  ownerQQ: '',
  ownerUseLocalFallback: true,
  allowGroups: [],
  defaultTheme: 'prism',
  defaultSplitMode: 'year',
  blurAdult: false,
  cooldownSec: 10,
};

function writeAtomicJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function maskSecret(s) {
  if (!s || typeof s !== 'string') return null;
  if (s.length <= 8) return '****';
  return s.slice(0, 4) + '••••' + s.slice(-4);
}

/** 从 OneBot v11 的 message（字符串或消息段数组）提取纯文本。 */
export function extractPlainMessage(ev) {
  if (typeof ev?.raw_message === 'string' && ev.raw_message.trim()) {
    return ev.raw_message.replace(/\[CQ:[^\]]+\]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (typeof ev?.message === 'string') {
    return ev.message.replace(/\[CQ:[^\]]+\]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (Array.isArray(ev?.message)) {
    return ev.message
      .filter((seg) => seg && seg.type === 'text')
      .map((seg) => String(seg.data?.text || ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return '';
}

function parseGroupList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x || '').replace(/\D+/g, '')).filter(Boolean))];
  }
  if (typeof raw === 'string') {
    return [...new Set(raw.split(/[\s,，;；\n]+/).map((x) => x.replace(/\D+/g, '')).filter(Boolean))];
  }
  return [];
}

function buildWsConnectUrl(baseUrl, accessToken) {
  const raw = String(baseUrl || '').trim();
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw Object.assign(new Error('OneBot WebSocket 地址格式不正确（例如 ws://127.0.0.1:3001）'), { status: 400 });
  }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
    throw Object.assign(new Error('OneBot 地址必须以 ws:// 或 wss:// 开头'), { status: 400 });
  }
  if (accessToken && !u.searchParams.has('access_token')) {
    u.searchParams.set('access_token', accessToken);
  }
  return u.toString();
}

export class QqOneBotBridge {
  constructor({ dataDir, vndbSync, getCatalogIndex, getLocalPlayed, getFavSet }) {
    this.storeFile = path.join(dataDir, 'qq-bot.json');
    this.vndbSync = vndbSync;
    this.getCatalogIndex = getCatalogIndex;
    this.getLocalPlayed = getLocalPlayed;
    this.getFavSet = getFavSet;

    this.ws = null;
    this.connected = false;
    this.connecting = false;
    this.selfId = null;
    this.lastError = null;
    this.reconnectTimer = null;
    this.reconnectDelayMs = 3000;
    this.stopped = false;

    this.cooldowns = new Map(); // qqId -> timestamp
    this.pendingJobs = new Map(); // jobId -> { jobId, data, opts, createdAt, resolve, reject, timer, claimed }
    this.logs = []; // 最近 30 条事件日志
    this.stats = { commands: 0, b50Sent: 0, errors: 0 };

    const doc = this.readDoc();
    if (doc.config.enabled) {
      setTimeout(() => this.connect(), 1200).unref();
    }
  }

  #log(level, msg) {
    this.logs.unshift({ at: new Date().toISOString(), level, msg: String(msg).slice(0, 260) });
    if (this.logs.length > 30) this.logs.length = 30;
  }

  readDoc() {
    let raw = null;
    try {
      if (fs.existsSync(this.storeFile)) {
        raw = JSON.parse(fs.readFileSync(this.storeFile, 'utf8').replace(/^\uFEFF/, ''));
      }
    } catch { /* ignore */ }
    const cfg = { ...DEFAULT_CONFIG, ...(raw?.config || {}) };
    cfg.allowGroups = parseGroupList(cfg.allowGroups);
    const bindings = (raw?.bindings && typeof raw.bindings === 'object' && !Array.isArray(raw.bindings))
      ? raw.bindings
      : {};
    return { config: cfg, bindings };
  }

  saveDoc(doc) {
    writeAtomicJson(this.storeFile, doc);
  }

  /** 安全状态视图（绝不泄露 OneBot accessToken 或任何用户的明文 VNDB Token）。 */
  getStatus() {
    const { config, bindings } = this.readDoc();
    const bindingList = Object.entries(bindings).map(([qq, b]) => ({
      qq,
      userId: b.userId || null,
      username: b.username || null,
      hasToken: Boolean(b.token),
      canRead: Boolean(b.token && Array.isArray(b.permissions) && b.permissions.includes('listread')),
      boundAt: b.boundAt || null,
    }));
    return {
      enabled: Boolean(config.enabled),
      connected: this.connected,
      connecting: this.connecting,
      selfId: this.selfId,
      lastError: this.lastError,
      config: {
        wsUrl: config.wsUrl,
        hasAccessToken: Boolean(config.accessToken),
        accessTokenMasked: maskSecret(config.accessToken),
        prefix: config.prefix || '/gal',
        ownerQQ: config.ownerQQ || '',
        ownerUseLocalFallback: config.ownerUseLocalFallback !== false,
        allowGroups: config.allowGroups || [],
        defaultTheme: config.defaultTheme || 'prism',
        defaultSplitMode: config.defaultSplitMode === 'all' ? 'all' : 'year',
        blurAdult: Boolean(config.blurAdult),
        cooldownSec: Number(config.cooldownSec) || 10,
      },
      bindings: bindingList,
      bindingCount: bindingList.length,
      pendingRenderJobs: this.pendingJobs.size,
      stats: this.stats,
      logs: this.logs.slice(0, 20),
    };
  }

  configure(patch = {}) {
    const doc = this.readDoc();
    const c = doc.config;

    if (typeof patch.wsUrl === 'string') {
      const cleaned = patch.wsUrl.trim();
      if (cleaned) buildWsConnectUrl(cleaned, ''); // 校验格式
      c.wsUrl = cleaned || DEFAULT_CONFIG.wsUrl;
    }
    if (patch.clearAccessToken === true) {
      c.accessToken = '';
    } else if (typeof patch.accessToken === 'string' && patch.accessToken.trim()) {
      c.accessToken = patch.accessToken.trim();
    }
    if (typeof patch.prefix === 'string' && patch.prefix.trim()) {
      c.prefix = patch.prefix.trim().slice(0, 20);
    }
    if (typeof patch.ownerQQ === 'string') {
      c.ownerQQ = patch.ownerQQ.replace(/\D+/g, '').slice(0, 20);
    }
    if (typeof patch.ownerUseLocalFallback === 'boolean') {
      c.ownerUseLocalFallback = patch.ownerUseLocalFallback;
    }
    if (patch.allowGroups !== undefined) {
      c.allowGroups = parseGroupList(patch.allowGroups);
    }
    if (['prism', 'obsidian', 'sakura'].includes(patch.defaultTheme)) {
      c.defaultTheme = patch.defaultTheme;
    }
    if (patch.defaultSplitMode === 'all' || patch.defaultSplitMode === 'year') {
      c.defaultSplitMode = patch.defaultSplitMode;
    }
    if (typeof patch.blurAdult === 'boolean') {
      c.blurAdult = patch.blurAdult;
    }
    if (patch.cooldownSec !== undefined) {
      c.cooldownSec = Math.max(0, Math.min(300, Math.round(Number(patch.cooldownSec) || 0)));
    }
    if (typeof patch.enabled === 'boolean') {
      c.enabled = patch.enabled;
    }

    this.saveDoc(doc);
    this.disconnect();
    if (c.enabled) {
      this.reconnectDelayMs = 3000;
      this.connect();
    } else {
      this.#log('info', 'QQ 机器人已关闭');
    }
    return this.getStatus();
  }

  unbindQQ(qq) {
    const id = String(qq || '').replace(/\D+/g, '');
    if (!id) throw Object.assign(new Error('无效的 QQ 号'), { status: 400 });
    const doc = this.readDoc();
    if (doc.bindings[id]) {
      delete doc.bindings[id];
      this.saveDoc(doc);
      this.#log('info', `已在管理页解绑 QQ ${id}`);
    }
    return this.getStatus();
  }

  // ------------------------------------------------------------ OneBot v11 WebSocket 连接管理
  connect() {
    if (this.stopped) return;
    const { config } = this.readDoc();
    if (!config.enabled) return;
    if (this.ws && (this.connected || this.connecting)) return;

    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;

    if (typeof globalThis.WebSocket !== 'function') {
      this.lastError = '当前 Node 运行时不支持内置 WebSocket';
      this.#log('err', this.lastError);
      return;
    }

    let url;
    try {
      url = buildWsConnectUrl(config.wsUrl, config.accessToken);
    } catch (err) {
      this.lastError = err.message;
      this.#log('err', err.message);
      return;
    }

    this.connecting = true;
    this.lastError = null;
    this.#log('info', `正在连接 OneBot v11：${config.wsUrl}`);

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.connected = true;
        this.connecting = false;
        this.lastError = null;
        this.reconnectDelayMs = 3000;
        this.#log('ok', `已连接 OneBot v11（${config.wsUrl}）`);
        // 顺手查询机器人 QQ 号
        this.sendAction('get_login_info', {}, 'login_info');
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return;
        try {
          const data = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data || ''));
          void this.#onWsPayload(data);
        } catch { /* ignore malformed frame */ }
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        this.lastError = '无法连接到 OneBot WebSocket（请确认 NapCatQQ / LLOneBot 已启动并开启正向 WS）';
      });

      ws.addEventListener('close', (ev) => {
        if (this.ws !== ws) return;
        const wasConnected = this.connected;
        this.connected = false;
        this.connecting = false;
        this.ws = null;
        if (!this.stopped && this.readDoc().config.enabled) {
          if (!this.lastError) this.lastError = `连接已断开 (code=${ev.code || 0})`;
          this.#log('warn', `${wasConnected ? 'OneBot 连接断开' : '连接失败'}，${Math.round(this.reconnectDelayMs / 1000)} 秒后自动重连`);
          this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelayMs);
          this.reconnectTimer.unref?.();
          this.reconnectDelayMs = Math.min(30000, Math.round(this.reconnectDelayMs * 1.6));
        }
      });
    } catch (err) {
      this.connecting = false;
      this.lastError = err.message;
      this.#log('err', 'WebSocket 初始化失败：' + err.message);
    }
  }

  disconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.connecting = false;
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  shutdown() {
    this.stopped = true;
    this.disconnect();
    for (const job of this.pendingJobs.values()) {
      clearTimeout(job.timer);
      job.reject(new Error('服务正在关闭'));
    }
    this.pendingJobs.clear();
  }

  sendAction(action, params = {}, echo = null) {
    if (!this.ws || !this.connected) return false;
    try {
      this.ws.send(JSON.stringify({
        action,
        params,
        echo: echo || randomBytes(6).toString('hex'),
      }));
      return true;
    } catch {
      return false;
    }
  }

  async #onWsPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.echo === 'login_info' && payload.data?.user_id) {
      this.selfId = String(payload.data.user_id);
      this.#log('ok', `已识别小号 QQ：${this.selfId}${payload.data.nickname ? ` (${payload.data.nickname})` : ''}`);
      return;
    }
    if (payload.post_type === 'meta_event' && payload.self_id) {
      if (!this.selfId) this.selfId = String(payload.self_id);
      return;
    }
    if (payload.post_type !== 'message') return;

    const text = extractPlainMessage(payload);
    if (!text) return;
    const qq = String(payload.user_id || '');
    const messageType = payload.message_type === 'group' ? 'group' : 'private';
    const groupId = payload.group_id ? String(payload.group_id) : null;
    const messageId = payload.message_id ?? null;

    const { config } = this.readDoc();
    if (messageType === 'group' && config.allowGroups.length && !config.allowGroups.includes(groupId)) {
      return;
    }

    const reply = await this.handleCommand({ text, qq, messageType, groupId, messageId });
    if (!reply) return;

    const segments = [];
    if (messageType === 'group' && messageId != null) {
      segments.push({ type: 'reply', data: { id: String(messageId) } });
    }
    if (reply.imageBase64) {
      segments.push({ type: 'image', data: { file: 'base64://' + reply.imageBase64 } });
    }
    if (reply.text) {
      segments.push({ type: 'text', data: { text: reply.text } });
    }

    if (messageType === 'group' && groupId) {
      this.sendAction('send_group_msg', { group_id: Number(groupId) || groupId, message: segments });
    } else if (qq) {
      this.sendAction('send_private_msg', { user_id: Number(qq) || qq, message: segments });
    }
  }

  // ------------------------------------------------------------ 离屏 Canvas 渲染任务桥
  requestOffscreenRender(data, opts) {
    const jobId = randomBytes(10).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingJobs.delete(jobId);
        reject(new Error('渲染超时：请确保桌面端 VNDB 客户端窗口正在运行（可最小化到任务栏或托盘）'));
      }, 28000);
      this.pendingJobs.set(jobId, {
        jobId,
        data,
        opts,
        createdAt: Date.now(),
        claimed: false,
        resolve,
        reject,
        timer,
      });
    });
  }

  /** 前端后台 worker 轮询待渲染任务。 */
  takePendingRenderJob() {
    for (const job of this.pendingJobs.values()) {
      if (!job.claimed) {
        job.claimed = true;
        return { jobId: job.jobId, data: job.data, opts: job.opts };
      }
    }
    return null;
  }

  /** 前端离屏 Canvas 渲染完后回传 PNG base64。 */
  completeRenderJob(jobId, { pngBase64 = null, error = null } = {}) {
    const job = this.pendingJobs.get(String(jobId || ''));
    if (!job) return { ok: false, expired: true };
    clearTimeout(job.timer);
    this.pendingJobs.delete(job.jobId);
    if (error || !pngBase64) {
      job.reject(new Error(error || '前端画布未返回有效图片'));
      return { ok: true };
    }
    const clean = String(pngBase64).replace(/^data:image\/[a-z+]+;base64,/i, '').trim();
    job.resolve(clean);
    return { ok: true };
  }

  // ------------------------------------------------------------ 指令解析与执行
  async handleCommand({ text, qq = '0', messageType = 'private', groupId = null, bypassCooldown = false } = {}) {
    const doc = this.readDoc();
    const { config, bindings } = doc;
    const prefix = (config.prefix || '/gal').trim();
    const trimmed = String(text || '').trim();
    if (!trimmed.toLowerCase().startsWith(prefix.toLowerCase())) return null;

    const rest = trimmed.slice(prefix.length).trim();
    // 确保前缀后要么为空要么有空白，避免误触发
    if (trimmed.length > prefix.length && !/^\s/.test(trimmed.slice(prefix.length))) return null;

    this.stats.commands++;
    const tokens = rest ? rest.split(/\s+/).filter(Boolean) : ['help'];
    const sub = (tokens[0] || 'help').toLowerCase();
    const args = tokens.slice(1);
    const who = groupId ? `群${groupId}/QQ${qq}` : `私聊/QQ${qq}`;

    if (sub === 'help' || sub === '帮助') {
      return {
        text: [
          '🌈 Galgame B50 查分机器人指令：',
          `• ${prefix} b50 — 生成我的 VNDB B50 成绩图`,
          `• ${prefix} b50 <VNDB用户名> — 免绑定查任意公开玩家 B50`,
          `• ${prefix} b50 all — 按全历史 Top 50 排布（可选附带 暗夜/樱花/彩虹）`,
          `• ${prefix} bind <VNDB用户名或uID> — 绑定公开账号`,
          `• ${prefix} token <API Token> — 私聊绑定私密 Token（请勿在群聊发！）`,
          `• ${prefix} unbind — 解除绑定并清除 Token`,
        ].join('\n'),
      };
    }

    if (sub === 'unbind' || sub === '解绑') {
      if (bindings[qq]) {
        delete bindings[qq];
        this.saveDoc(doc);
        this.#log('info', `[${who}] 已解除绑定`);
        return { text: '已解除你的 VNDB 账号绑定并清除已保存的 Token。' };
      }
      return { text: '你当前还没有绑定过 VNDB 账号。' };
    }

    if (sub === 'bind' || sub === '绑定') {
      const target = args.join(' ').trim();
      if (!target) return { text: `用法：${prefix} bind <你的VNDB用户名或uID>` };
      try {
        const user = await this.vndbSync.resolveUser(target);
        const prev = bindings[qq] || {};
        bindings[qq] = {
          userId: user.id,
          username: user.username,
          token: prev.userId === user.id ? prev.token : null,
          permissions: prev.userId === user.id ? prev.permissions : [],
          boundAt: new Date().toISOString(),
        };
        this.saveDoc(doc);
        this.#log('ok', `[${who}] 绑定公开账号 ${user.username} (${user.id})`);
        return { text: `✅ 已绑定 VNDB 账号：${user.username} (${user.id})\n现在直接发送 ${prefix} b50 即可生成成绩图！` };
      } catch (err) {
        this.stats.errors++;
        return { text: `❌ 绑定失败：${err.message}` };
      }
    }

    if (sub === 'token') {
      if (messageType === 'group') {
        this.#log('warn', `[${who}] 拦截了群聊中的 Token 指令`);
        return { text: `⚠️ 为了账号安全，请勿在群聊发送 VNDB API Token！请立即撤回该消息，改为私聊小号发送：${prefix} token <你的Token>` };
      }
      const rawToken = args.join(' ').trim();
      if (!rawToken) {
        return { text: `用法（仅私聊）：${prefix} token <VNDB API Token>\n请先前往 https://vndb.org/u/tokens 生成勾选了 listread 权限的 Token。` };
      }
      try {
        const info = await this.vndbSync.verifyToken(rawToken);
        bindings[qq] = {
          userId: info.userId,
          username: info.username,
          token: info.token,
          permissions: info.permissions,
          boundAt: new Date().toISOString(),
        };
        this.saveDoc(doc);
        this.#log('ok', `[${who}] 私聊绑定 Token：${info.username} (${info.userId})`);
        const warnRead = info.canRead ? '已包含 listread 读取权限（支持私密列表）' : '⚠️ 未勾选 listread 权限，仅可读取公开列表';
        return { text: `✅ Token 验证并绑定成功！\n账号：${info.username} (${info.userId})\n权限：${warnRead}\n现在在任意群聊发送 ${prefix} b50 即可出图！` };
      } catch (err) {
        this.stats.errors++;
        return { text: `❌ Token 验证失败：${err.message}` };
      }
    }

    if (sub === 'b50' || sub === 'best50') {
      // 单用户防刷冷却
      if (!bypassCooldown && config.cooldownSec > 0) {
        const prevAt = this.cooldowns.get(qq) || 0;
        const left = Math.ceil((prevAt + config.cooldownSec * 1000 - Date.now()) / 1000);
        if (left > 0) {
          return { text: `⏳ 查分冷却中，请 ${left} 秒后再试~` };
        }
        this.cooldowns.set(qq, Date.now());
      }

      // 解析可选参数：主题、分区模式、指定用户名
      let theme = config.defaultTheme || 'prism';
      let splitMode = config.defaultSplitMode || 'year';
      const userParts = [];
      for (const a of args) {
        const low = a.toLowerCase();
        if (low === 'all' || low === '全历史') splitMode = 'all';
        else if (low === 'year' || low === '近一年') splitMode = 'year';
        else if (low === 'dark' || low === 'obsidian' || a === '暗夜') theme = 'obsidian';
        else if (low === 'sakura' || a === '樱花') theme = 'sakura';
        else if (low === 'prism' || a === '彩虹') theme = 'prism';
        else userParts.push(a);
      }
      const explicitUser = userParts.join(' ').trim();
      const bound = bindings[qq] || null;
      const isOwner = Boolean(config.ownerQQ && qq === config.ownerQQ);

      this.#log('info', `[${who}] 请求 B50（target=${explicitUser || bound?.username || (isOwner ? '本机档案' : '未绑定')}）`);

      try {
        const catalogIndex = this.getCatalogIndex();
        const favSet = this.getFavSet();
        let records = [];
        let playerName = '';
        let source = 'vndb';

        if (explicitUser) {
          const overrideToken = (bound?.token && (bound.username?.toLowerCase() === explicitUser.toLowerCase() || bound.userId === explicitUser))
            ? bound.token
            : null;
          const fetched = await this.vndbSync.fetchUlist(explicitUser, { catalogIndex, overrideToken });
          const cached = this.vndbSync.getCachedFetch(fetched.syncId);
          records = (cached?.items || []).filter((it) => it.isFinished || it.hasVote || it.isPlaying).map((it) => ({
            vn: it.vn, title: it.title, zhTitle: it.zhTitle, released: it.released,
            rating: it.rating, votecount: it.votecount, image: it.image,
            score: it.score, date: it.date, notes: it.notes, source: 'vndb-ulist',
          }));
          playerName = fetched.user?.username || explicitUser;
        } else if (bound) {
          const overrideToken = (bound.token && Array.isArray(bound.permissions) && bound.permissions.includes('listread'))
            ? bound.token
            : null;
          const fetched = await this.vndbSync.fetchUlist(bound.userId, {
            catalogIndex,
            overrideToken,
            overrideUser: { id: bound.userId, username: bound.username },
          });
          const cached = this.vndbSync.getCachedFetch(fetched.syncId);
          records = (cached?.items || []).filter((it) => it.isFinished || it.hasVote || it.isPlaying).map((it) => ({
            vn: it.vn, title: it.title, zhTitle: it.zhTitle, released: it.released,
            rating: it.rating, votecount: it.votecount, image: it.image,
            score: it.score, date: it.date, notes: it.notes, source: 'vndb-ulist',
          }));
          playerName = bound.username || bound.userId;
        } else if (isOwner && config.ownerUseLocalFallback !== false) {
          records = this.getLocalPlayed();
          playerName = this.vndbSync.getAccountStatus()?.username || `QQ ${qq}`;
          source = 'local';
        } else {
          // 如果本地主账号已绑且是本机模拟/未指定 ownerQQ，给出明确引导
          return {
            text: `你还没有绑定 VNDB 账号哦！\n• 绑定公开列表：${prefix} bind <你的VNDB用户名>\n• 直接查询：${prefix} b50 <VNDB用户名>\n• 若列表设为私密，请私聊我发送：${prefix} token <VNDB API Token>`,
          };
        }

        if (!records.length) {
          return { text: `账号「${playerName}」下暂时没有查到已通关/已评分的作品（若官网列表为私密，请私聊绑定带 listread 权限的 Token）。` };
        }

        const b50Data = buildB50({
          records,
          catalogIndex,
          favSet: source === 'local' ? favSet : null,
          splitMode,
          source,
          playerName,
        });

        const pngBase64 = await this.requestOffscreenRender(b50Data, {
          theme,
          cardColorMode: 'rating',
          playerName,
          subtitle: 'VNDB 视觉小说典藏馆 · QQ Bot B50',
          blurAdult: Boolean(config.blurAdult),
        });

        const s = b50Data.summary;
        this.stats.b50Sent++;
        this.#log('ok', `[${who}] 已发送 ${playerName} 的 B50 图（${s.frame.name} ${s.totalRating}）`);
        return {
          imageBase64: pngBase64,
          text: `🌈 ${playerName} 的 Galgame B50 · ${s.frame.name} ${s.totalRating}（B35:${s.b35Rating} + B15:${s.b15Rating}）· ${s.dan.name}（${s.totalPlayed}部）`,
        };
      } catch (err) {
        this.stats.errors++;
        this.#log('err', `[${who}] B50 失败：${err.message}`);
        return { text: `❌ 生成 B50 失败：${err.message}` };
      }
    }

    return null;
  }

  /** 桌面端内一键模拟执行指令（无需先开 NapCatQQ 也能实测完整指令+出图链路）。 */
  async simulate({ text, qq = '10001', messageType = 'private' } = {}) {
    const res = await this.handleCommand({
      text: String(text || '').trim(),
      qq: String(qq || '10001').replace(/\D+/g, '') || '10001',
      messageType: messageType === 'group' ? 'group' : 'private',
      groupId: messageType === 'group' ? '999999' : null,
      bypassCooldown: true,
    });
    if (!res) {
      return { ok: true, matched: false, text: '未匹配到指令（请以配置的指令前缀开头，例如 /gal b50 或 /gal help）' };
    }
    return {
      ok: true,
      matched: true,
      text: res.text || '',
      imageDataUrl: res.imageBase64 ? 'data:image/png;base64,' + res.imageBase64 : null,
    };
  }
}
