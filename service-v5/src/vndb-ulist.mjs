/**
 * VNDB 官网账号（Kana API v2）列表拉取导入 & 评分同步写回模块。
 *
 * - 免 Token 支持按 VNDB 用户名 / uID 拉取公开的 Ulist（已通关、在玩、已评分、想玩等）；
 * - 绑定个人 VNDB API Token 后支持读取私密列表，以及在本地打分时可选同步写回 VNDB 官网（PATCH /kana/ulist/<vn>）；
 * - Token 仅保存在本地 user-data/data/vndb-account.json，接口绝不向前端回传明文 Token；
 * - 自动适配 Windows 系统代理 / 环境变量代理 / 常见本地代理端口 + 直连。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';

const DEFAULT_KANA_BASE = 'https://api.vndb.org/kana';
const LOCAL_PROXY_PORTS = [7897, 7890, 10809, 10808, 1080, 1081, 2080];
const UA = 'VNDB-Desktop-CN/1.3 (ulist-sync)';
const ULIST_FIELDS = 'id, vote, voted, notes, started, finished, labels.id, labels.label, vn.title, vn.released, vn.rating, vn.votecount, vn.image.url';
const MAX_PAGES = 25; // 最多拉取 2500 部，防误触无限翻页
const PREVIEW_TTL_MS = 15 * 60 * 1000;

function parseProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  if (s.includes('=')) {
    const pairs = s.split(';').map((x) => x.trim()).filter(Boolean);
    const hit = pairs.find((p) => p.toLowerCase().startsWith('https=')) || pairs.find((p) => p.toLowerCase().startsWith('http=')) || pairs[0];
    s = hit ? hit.slice(hit.indexOf('=') + 1).trim() : '';
  }
  if (!s) return null;
  try {
    const u = new URL(s.includes('://') ? s : 'http://' + s);
    const port = Number(u.port || 80);
    if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

function readWindowsProxy() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { timeout: 1500, windowsHide: true }, (err, stdout) => {
      if (err || !stdout || !/ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout)) { resolve(null); return; }
      const m = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
      resolve(m ? parseProxyUrl(m[1]) : null);
    });
  });
}

function testProxy(proxy, targetHost = 'api.vndb.org') {
  return new Promise((resolve) => {
    const target = targetHost + ':443';
    const conn = http.request({
      host: proxy.host, port: proxy.port, method: 'CONNECT', path: target,
      headers: { Host: target, 'User-Agent': UA }, timeout: 2200,
    });
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    conn.on('connect', (res, sock) => { sock.destroy(); finish(res.statusCode === 200); });
    conn.on('timeout', () => { conn.destroy(); finish(false); });
    conn.on('error', () => finish(false));
    conn.end();
  });
}

async function discoverProxy() {
  const candidates = [];
  const envRaw = process.env.VNDB_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
  const envP = parseProxyUrl(envRaw);
  if (envP) candidates.push(envP);
  const winP = await readWindowsProxy();
  if (winP && !candidates.some((c) => c.host === winP.host && c.port === winP.port)) candidates.push(winP);
  for (const port of LOCAL_PROXY_PORTS) {
    if (!candidates.some((c) => c.host === '127.0.0.1' && c.port === port)) candidates.push({ host: '127.0.0.1', port });
  }
  for (const c of candidates) {
    if (await testProxy(c)) return c;
  }
  return null;
}

function requestDirect(url, { method = 'GET', headers = {}, body = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const bodyBuf = body != null ? Buffer.from(body, 'utf8') : null;
    const reqHeaders = { 'User-Agent': UA, ...headers };
    if (bodyBuf) reqHeaders['Content-Length'] = bodyBuf.length;

    const req = mod.request(u, { method, headers: reqHeaders, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('连接 VNDB 超时')));
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function requestViaProxy(url, proxy, { method = 'GET', headers = {}, body = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const target = u.hostname + ':443';
    const bodyBuf = body != null ? Buffer.from(body, 'utf8') : null;
    const conn = http.request({
      host: proxy.host, port: proxy.port, method: 'CONNECT', path: target,
      headers: { Host: target, 'User-Agent': UA }, timeout: Math.min(timeoutMs, 8000),
    });
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    conn.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); done(reject, new Error('代理连接失败 ' + res.statusCode)); return; }
      const reqHeaders = { Host: u.hostname, 'User-Agent': UA, ...headers };
      if (bodyBuf) reqHeaders['Content-Length'] = bodyBuf.length;
      const req = http.request({
        host: '127.0.0.1', port: 1, path: u.pathname + u.search, method,
        createConnection: () => tls.connect({ socket, servername: u.hostname }),
        headers: reqHeaders,
        timeout: timeoutMs,
      }, (rs) => {
        const chunks = [];
        rs.on('data', (c) => chunks.push(c));
        rs.on('end', () => done(resolve, { status: rs.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        rs.on('error', (e) => done(reject, e));
      });
      req.on('timeout', () => req.destroy(new Error('连接 VNDB 超时')));
      req.on('error', (e) => done(reject, e));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
    conn.on('timeout', () => conn.destroy(new Error('代理连接超时')));
    conn.on('error', (e) => done(reject, e));
    conn.end();
  });
}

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

function maskToken(token) {
  if (!token || typeof token !== 'string') return null;
  if (token.length <= 8) return '****';
  return token.slice(0, 4) + '••••' + token.slice(-4);
}

/** 将本地 0–10 分换算为 VNDB Kana API 要求的 10–100 整数（null 表示清空评分）。 */
export function localScoreToVndbVote(score) {
  if (score === null || score === undefined || score === '') return null;
  const n = Number(score);
  if (!Number.isFinite(n)) return null;
  return Math.max(10, Math.min(100, Math.round(n * 10)));
}

/** 将 VNDB 10–100 整数换算回本地 0–10 评分（保留 1 位小数）。 */
export function vndbVoteToLocalScore(vote) {
  if (typeof vote !== 'number' || !Number.isFinite(vote) || vote <= 0) return null;
  return Math.round(vote) / 10;
}

function unixToIsoDate(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return null;
  try { return new Date(sec * 1000).toISOString().slice(0, 10); } catch { return null; }
}

export class VndbUlistSync {
  constructor({ dataDir, kanaBase = null } = {}) {
    this.accountFile = path.join(dataDir, 'vndb-account.json');
    this.kanaBase = (kanaBase || process.env.VNDB_KANA_BASE || DEFAULT_KANA_BASE).replace(/\/+$/, '');
    this.isLocalTest = /^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(this.kanaBase);
    this.lastProxy = undefined;
    this.previewCache = new Map(); // syncId -> { at, user, items }
  }

  readAccountRaw() {
    try {
      if (!fs.existsSync(this.accountFile)) return null;
      const raw = JSON.parse(fs.readFileSync(this.accountFile, 'utf8').replace(/^\uFEFF/, ''));
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  }

  /** 安全状态（绝不返回明文 Token）。 */
  getAccountStatus() {
    const raw = this.readAccountRaw();
    const perms = Array.isArray(raw?.permissions) ? raw.permissions : [];
    const hasToken = Boolean(raw?.token && typeof raw.token === 'string');
    return {
      connected: hasToken && Boolean(raw?.userId),
      hasToken,
      tokenMasked: hasToken ? maskToken(raw.token) : null,
      userId: raw?.userId || null,
      username: raw?.username || null,
      permissions: perms,
      canRead: hasToken && perms.includes('listread'),
      canWrite: hasToken && perms.includes('listwrite'),
      defaultSyncScore: typeof raw?.defaultSyncScore === 'boolean' ? raw.defaultSyncScore : true,
      updatedAt: raw?.updatedAt || null,
      tokenPageUrl: 'https://vndb.org/u/tokens',
    };
  }

  async kanaRequest(endpoint, { method = 'GET', token = null, body = null, timeoutMs = 20000 } = {}) {
    const url = this.kanaBase + (endpoint.startsWith('/') ? endpoint : '/' + endpoint);
    const headers = { Accept: 'application/json' };
    if (body != null) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Token ' + token;
    const payload = body != null ? JSON.stringify(body) : null;

    let res;
    if (this.isLocalTest) {
      res = await requestDirect(url, { method, headers, body: payload, timeoutMs });
    } else {
      if (this.lastProxy === undefined) this.lastProxy = await discoverProxy();
      if (this.lastProxy) {
        try {
          res = await requestViaProxy(url, this.lastProxy, { method, headers, body: payload, timeoutMs });
        } catch {
          this.lastProxy = null;
        }
      }
      if (!res) {
        try {
          res = await requestDirect(url, { method, headers, body: payload, timeoutMs });
        } catch (directErr) {
          const p = await discoverProxy();
          if (p) {
            this.lastProxy = p;
            res = await requestViaProxy(url, p, { method, headers, body: payload, timeoutMs });
          } else {
            throw directErr;
          }
        }
      }
    }

    if (res.status === 204) return null;
    if (res.status < 200 || res.status >= 300) {
      let detail = res.text.trim().slice(0, 200);
      try {
        const j = JSON.parse(res.text);
        detail = j.message || j.detail || detail;
      } catch { /* plain text error */ }
      const err = new Error(
        res.status === 401 ? 'VNDB Token 无效或已过期，请重新生成后再绑定'
          : res.status === 403 ? '权限不足（请确认 Token 勾选了对应权限）'
            : res.status === 404 ? 'VNDB 上未找到该用户或作品'
              : res.status === 429 ? 'VNDB 接口请求过于频繁，请稍等一分钟再试'
                : `VNDB 接口错误 (${res.status})${detail ? '：' + detail : ''}`
      );
      err.status = res.status === 401 || res.status === 403 || res.status === 404 ? res.status : 502;
      throw err;
    }
    if (!res.text) return null;
    return JSON.parse(res.text);
  }

  /** 仅校验 VNDB API Token 并返回账号与权限信息（不覆盖本机主账号配置，供 QQ Bot 等多用户场景使用）。 */
  async verifyToken(token) {
    const cleanToken = String(token || '').trim().replace(/^Token\s+/i, '').trim();
    if (cleanToken.length < 16 || cleanToken.length > 128) {
      throw Object.assign(new Error('Token 长度格式不正确，请粘贴完整的 VNDB API Token'), { status: 400 });
    }
    const info = await this.kanaRequest('/authinfo', { method: 'GET', token: cleanToken, timeoutMs: 15000 });
    if (!info || !info.id || !info.username) {
      throw Object.assign(new Error('未能从 VNDB 验证该 Token'), { status: 502 });
    }
    const permissions = Array.isArray(info.permissions) ? info.permissions.map(String) : [];
    return {
      token: cleanToken,
      userId: String(info.id),
      username: String(info.username),
      permissions,
      canRead: permissions.includes('listread'),
      canWrite: permissions.includes('listwrite'),
    };
  }

  /** 校验并保存 VNDB API Token，或更新同步偏好，或解除绑定。 */
  async configureAccount({ token, defaultSyncScore, disconnect } = {}) {
    if (disconnect === true) {
      try { if (fs.existsSync(this.accountFile)) fs.unlinkSync(this.accountFile); } catch { /* ignore */ }
      return this.getAccountStatus();
    }

    const existing = this.readAccountRaw() || {};
    if (typeof token === 'string' && token.trim()) {
      const cleanToken = token.trim().replace(/^Token\s+/i, '').trim();
      if (cleanToken.length < 16 || cleanToken.length > 128) {
        throw Object.assign(new Error('Token 长度格式不正确，请粘贴完整的 VNDB API Token'), { status: 400 });
      }
      const info = await this.kanaRequest('/authinfo', { method: 'GET', token: cleanToken, timeoutMs: 15000 });
      if (!info || !info.id || !info.username) {
        throw Object.assign(new Error('未能从 VNDB 验证该 Token'), { status: 502 });
      }
      const doc = {
        token: cleanToken,
        userId: String(info.id),
        username: String(info.username),
        permissions: Array.isArray(info.permissions) ? info.permissions.map(String) : [],
        defaultSyncScore: typeof defaultSyncScore === 'boolean' ? defaultSyncScore : (typeof existing.defaultSyncScore === 'boolean' ? existing.defaultSyncScore : true),
        updatedAt: new Date().toISOString(),
      };
      writeAtomicJson(this.accountFile, doc);
      return this.getAccountStatus();
    }

    if (typeof defaultSyncScore === 'boolean') {
      if (!existing.token) {
        throw Object.assign(new Error('请先绑定 VNDB API Token'), { status: 400 });
      }
      existing.defaultSyncScore = defaultSyncScore;
      existing.updatedAt = new Date().toISOString();
      writeAtomicJson(this.accountFile, existing);
      return this.getAccountStatus();
    }

    throw Object.assign(new Error('缺少有效配置参数'), { status: 400 });
  }

  /** 把用户名或 uID 解析成标准 { id: 'u123', username }。 */
  async resolveUser(input) {
    const raw = String(input || '').trim();
    const saved = this.readAccountRaw();
    if (!raw) {
      if (saved?.userId) return { id: saved.userId, username: saved.username || saved.userId };
      throw Object.assign(new Error('请输入 VNDB 用户名或用户编号（例如 u12345）'), { status: 400 });
    }
    const q = raw;
    const data = await this.kanaRequest('/user?q=' + encodeURIComponent(q), { method: 'GET', timeoutMs: 15000 });
    const hit = data && (data[q] || Object.values(data).find((v) => v && v.id));
    if (!hit || !hit.id) {
      throw Object.assign(new Error(`在 VNDB 上找不到用户「${q}」，请核对用户名或 uID`), { status: 404 });
    }
    return { id: String(hit.id), username: String(hit.username || q) };
  }

  sweepPreviewCache() {
    const now = Date.now();
    for (const [k, v] of this.previewCache) {
      if (now - v.at > PREVIEW_TTL_MS) this.previewCache.delete(k);
    }
  }

  /** 拉取指定用户的完整 Ulist（自动翻页，优先附带 overrideToken 或本机绑定的同账号 Token 以读取私密项）。 */
  async fetchUlist(userInput, { catalogIndex = null, overrideToken = null, overrideUser = null } = {}) {
    this.sweepPreviewCache();
    const user = (overrideUser && overrideUser.id)
      ? { id: String(overrideUser.id), username: String(overrideUser.username || overrideUser.id) }
      : await this.resolveUser(userInput);
    const saved = this.readAccountRaw();
    const useToken = (typeof overrideToken === 'string' && overrideToken.trim())
      ? overrideToken.trim()
      : (saved?.token && saved.userId === user.id && Array.isArray(saved.permissions) && saved.permissions.includes('listread')
        ? saved.token
        : null);

    const rawItems = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await this.kanaRequest('/ulist', {
        method: 'POST',
        token: useToken,
        body: { user: user.id, fields: ULIST_FIELDS, results: 100, page, sort: 'vote', reverse: true },
        timeoutMs: 25000,
      });
      const batch = Array.isArray(res?.results) ? res.results : [];
      rawItems.push(...batch);
      if (!res?.more || batch.length < 100) break;
    }

    const normalized = rawItems
      .filter((it) => it && /^v\d+$/.test(it.id))
      .map((it) => {
        const labelIds = (Array.isArray(it.labels) ? it.labels : []).map((l) => Number(l.id)).filter(Number.isFinite);
        const labelNames = (Array.isArray(it.labels) ? it.labels : []).map((l) => l.label).filter(Boolean);
        const cat = catalogIndex ? catalogIndex.get(it.id) : null;
        const score = vndbVoteToLocalScore(it.vote);
        const date = (typeof it.finished === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(it.finished))
          ? it.finished
          : unixToIsoDate(it.voted);
        const isFinished = labelIds.includes(2);
        const isPlaying = labelIds.includes(1);
        const isStalledOrDropped = labelIds.includes(3) || labelIds.includes(4);
        const isWishlist = labelIds.includes(5);
        const hasVote = score != null;

        return {
          vn: it.id,
          title: it.vn?.title || cat?.t || it.id,
          zhTitle: cat?.zh?.[0] || null,
          original: cat?.alt || it.vn?.title || null,
          released: it.vn?.released || cat?.rel || null,
          rating: typeof it.vn?.rating === 'number' ? it.vn.rating : (cat?.r ?? null),
          votecount: typeof it.vn?.votecount === 'number' ? it.vn.votecount : (cat?.vc ?? null),
          image: it.vn?.image?.url || cat?.img || null,
          developers: Array.isArray(cat?.dev) ? cat.dev.slice(0, 8) : [],
          score,
          date,
          notes: typeof it.notes === 'string' && it.notes.trim() ? it.notes.trim() : '',
          labelIds,
          labelNames,
          isFinished,
          isPlaying,
          isStalledOrDropped,
          isWishlist,
          hasVote,
        };
      });

    const syncId = randomBytes(12).toString('hex');
    this.previewCache.set(syncId, { at: Date.now(), user, items: normalized });

    const counts = {
      total: normalized.length,
      finished: normalized.filter((x) => x.isFinished).length,
      playing: normalized.filter((x) => x.isPlaying).length,
      stalledDropped: normalized.filter((x) => x.isStalledOrDropped).length,
      voted: normalized.filter((x) => x.hasVote).length,
      wishlist: normalized.filter((x) => x.isWishlist).length,
    };

    return {
      ok: true,
      syncId,
      usedPrivateToken: Boolean(useToken),
      user,
      counts,
      preview: normalized.slice(0, 24),
    };
  }

  getCachedFetch(syncId) {
    this.sweepPreviewCache();
    return this.previewCache.get(String(syncId || '')) || null;
  }

  /** 将本地单条评分 / 评语 / 通关日期同步写回 VNDB 官网（PATCH /kana/ulist/<vn>）。 */
  async syncScoreToVndb({ vn, score = undefined, date = undefined, comments = undefined, setFinishedLabel = true } = {}) {
    if (!/^v\d+$/.test(String(vn || ''))) {
      throw Object.assign(new Error('无效的作品编号'), { status: 400 });
    }
    const raw = this.readAccountRaw();
    if (!raw?.token) {
      throw Object.assign(new Error('尚未绑定 VNDB API Token'), { status: 400 });
    }
    if (!Array.isArray(raw.permissions) || !raw.permissions.includes('listwrite')) {
      throw Object.assign(new Error('当前 Token 缺少 listwrite（写回列表）权限，请在 vndb.org 重新生成并勾选 listwrite'), { status: 403 });
    }

    const body = {};
    if (score !== undefined) {
      body.vote = localScoreToVndbVote(score);
    }
    if (Array.isArray(comments)) {
      const joined = comments.map((s) => String(s || '').trim()).filter(Boolean).join('\n\n').slice(0, 2000);
      body.notes = joined || null;
    }
    if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      body.finished = date;
    }
    if (setFinishedLabel) {
      body.labels_set = [2]; // 2 = Finished（仅添加，不覆盖用户其他自定义标签）
    }

    await this.kanaRequest('/ulist/' + encodeURIComponent(vn), {
      method: 'PATCH',
      token: raw.token,
      body,
      timeoutMs: 15000,
    });

    return {
      ok: true,
      vn,
      vote: body.vote ?? null,
      score: body.vote != null ? body.vote / 10 : null,
      username: raw.username,
    };
  }
}
