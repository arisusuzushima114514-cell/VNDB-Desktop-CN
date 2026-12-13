/**
 * 高可靠图片代理与持久缓存模块（仅限 VNDB 官方图片域名）。
 *
 * 目标：彻底解决国内网络环境下封面/截图加载失败的问题：
 *  1. 命中 user-data/media-cache 磁盘缓存时毫秒级直出，零网络依赖；
 *  2. 同时支持直连、环境变量代理、Windows 系统代理以及常见本地代理端口自动切换；
 *  3. 并发限流 + 相同 URL 在途去重 + 自动指数退避重试 + 主图/缩略图回退；
 *  4. 任何一次线路失效都会在短暂冷却后自动重探，不会永久锁死。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';

const ALLOWED_HOSTS = new Set(['t.vndb.org', 's2.vndb.org']);
const LOCAL_PROXY_PORTS = [7897, 7890, 10809, 10808, 1080, 1081, 2080, 7891];
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_CONCURRENCY = 8;
const REQUEST_TIMEOUT_MS = 12000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VNDB-Desktop/2.0';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isAllowedMediaUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 1024) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) return null;
    u.protocol = 'https:';
    return u.toString();
  } catch {
    return null;
  }
}

function sha256(str) {
  return createHash('sha256').update(str).digest('hex');
}

function sniffContentType(buf) {
  if (!buf || buf.length < 4) return 'application/octet-stream';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'image/avif';
  return 'image/jpeg';
}

function parseProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  // 处理 Windows 注册表里类似 "http=127.0.0.1:7890;https=127.0.0.1:7890" 的格式
  if (s.includes('=')) {
    const pairs = s.split(';').map((x) => x.trim()).filter(Boolean);
    const httpsPair = pairs.find((p) => p.toLowerCase().startsWith('https=')) || pairs.find((p) => p.toLowerCase().startsWith('http=')) || pairs[0];
    s = httpsPair ? httpsPair.slice(httpsPair.indexOf('=') + 1).trim() : '';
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

function getEnvProxy() {
  const raw = process.env.VNDB_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy || '';
  return parseProxyUrl(raw);
}

function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 1500, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) { resolve(null); return; }
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout);
        if (!enabled) { resolve(null); return; }
        const match = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
        resolve(match ? parseProxyUrl(match[1]) : null);
      },
    );
  });
}

function directFetchBuffer(url, timeoutMs = REQUEST_TIMEOUT_MS, redirects = 2) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        Referer: 'https://vndb.org/',
      },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const nextUrl = isAllowedMediaUrl(new URL(res.headers.location, url).toString());
        if (!nextUrl) { reject(new Error('Disallowed redirect')); return; }
        directFetchBuffer(nextUrl, timeoutMs, redirects - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        const e = new Error('HTTP ' + res.statusCode);
        e.status = res.statusCode;
        reject(e);
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_IMAGE_BYTES) {
          req.destroy(new Error('Image too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks, size);
        if (buf.length < 32) { reject(new Error('Empty image')); return; }
        resolve({ buffer: buf, contentType: sniffContentType(buf) });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
    req.end();
  });
}

function proxyFetchBuffer(url, proxy, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const target = u.hostname + ':443';
    const conn = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: target,
      headers: { Host: target, 'User-Agent': UA },
      timeout: Math.min(timeoutMs, 5000),
    });
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };

    conn.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(reject, new Error('Proxy CONNECT ' + res.statusCode));
        return;
      }
      const req = http.request({
        host: '127.0.0.1',
        port: 1,
        path: u.pathname + u.search,
        method: 'GET',
        createConnection: () => tls.connect({ socket, servername: u.hostname }),
        headers: {
          Host: u.hostname,
          'User-Agent': UA,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          Referer: 'https://vndb.org/',
        },
        timeout: timeoutMs,
      }, (rs) => {
        if (rs.statusCode !== 200) {
          rs.resume();
          const e = new Error('Proxy HTTP ' + rs.statusCode);
          e.status = rs.statusCode;
          done(reject, e);
          return;
        }
        const chunks = [];
        let size = 0;
        rs.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_IMAGE_BYTES) {
            req.destroy(new Error('Image too large'));
            return;
          }
          chunks.push(chunk);
        });
        rs.on('end', () => {
          const buf = Buffer.concat(chunks, size);
          if (buf.length < 32) { done(reject, new Error('Empty image')); return; }
          done(resolve, { buffer: buf, contentType: sniffContentType(buf) });
        });
        rs.on('error', (e) => done(reject, e));
      });
      req.on('timeout', () => req.destroy(new Error('Timeout')));
      req.on('error', (e) => done(reject, e));
      req.end();
    });
    conn.on('timeout', () => conn.destroy(new Error('Proxy timeout')));
    conn.on('error', (e) => done(reject, e));
    conn.end();
  });
}

function testProxyConnect(proxy) {
  return new Promise((resolve) => {
    const conn = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: 't.vndb.org:443',
      headers: { Host: 't.vndb.org:443', 'User-Agent': UA },
      timeout: 1800,
    });
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    conn.on('connect', (res, socket) => {
      socket.destroy();
      finish(res.statusCode === 200);
    });
    conn.on('timeout', () => { conn.destroy(); finish(false); });
    conn.on('error', () => finish(false));
    conn.end();
  });
}

export class MediaProxy {
  constructor({ cacheDir }) {
    this.cacheDir = cacheDir;
    this.inFlight = new Map();
    this.queue = [];
    this.active = 0;
    this.preferredRoute = null; // null = direct, { host, port } = proxy
    this.lastProxyProbe = 0;
    this.probing = null;
    this.initialRouteChecked = null;
    this.stats = { hits: 0, fetched: 0, retries: 0, errors: 0 };
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  /** 启动首次快速检测系统/环境变量代理，避免国内开着代理却先苦等直连超时。 */
  ensureInitialRoute() {
    if (this.initialRouteChecked) return this.initialRouteChecked;
    this.initialRouteChecked = (async () => {
      const candidates = [];
      const envP = getEnvProxy();
      if (envP) candidates.push(envP);
      const winP = await readWindowsSystemProxy();
      if (winP && !candidates.some((c) => c.host === winP.host && c.port === winP.port)) candidates.push(winP);
      for (const c of candidates) {
        if (await testProxyConnect(c)) {
          this.preferredRoute = c;
          this.lastProxyProbe = Date.now();
          return;
        }
      }
    })().catch(() => {});
    return this.initialRouteChecked;
  }

  cachePath(url) {
    return path.join(this.cacheDir, sha256(url) + '.img');
  }

  readCache(url) {
    const file = this.cachePath(url);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size >= 32 && st.size <= MAX_IMAGE_BYTES) {
        const buffer = fs.readFileSync(file);
        this.stats.hits++;
        return { buffer, contentType: sniffContentType(buffer), cached: true };
      }
    } catch { /* miss */ }
    return null;
  }

  writeCache(url, buffer) {
    const file = this.cachePath(url);
    const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  async discoverProxy(force = false) {
    const now = Date.now();
    if (!force && this.preferredRoute && now - this.lastProxyProbe < 5 * 60_000) return this.preferredRoute;
    if (!force && now - this.lastProxyProbe < 30_000) return this.preferredRoute;
    if (this.probing) return this.probing;

    this.probing = (async () => {
      try {
        const candidates = [];
        const envP = getEnvProxy();
        if (envP) candidates.push(envP);
        const winP = await readWindowsSystemProxy();
        if (winP && !candidates.some((c) => c.host === winP.host && c.port === winP.port)) candidates.push(winP);
        for (const port of LOCAL_PROXY_PORTS) {
          if (!candidates.some((c) => c.host === '127.0.0.1' && c.port === port)) {
            candidates.push({ host: '127.0.0.1', port });
          }
        }
        for (const candidate of candidates) {
          if (await testProxyConnect(candidate)) {
            this.preferredRoute = candidate;
            this.lastProxyProbe = Date.now();
            return candidate;
          }
        }
        this.preferredRoute = null;
        this.lastProxyProbe = Date.now();
        return null;
      } finally {
        this.probing = null;
      }
    })();
    return this.probing;
  }

  schedule(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this.pump();
    });
  }

  pump() {
    while (this.active < MAX_CONCURRENCY && this.queue.length > 0) {
      const job = this.queue.shift();
      this.active++;
      Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  async fetchWithResilience(url) {
    await this.ensureInitialRoute();
    // 尝试策略：先用系统代理/上次成功的通道；失败后自动切换直连 <-> 代理并退避重试
    const attempts = 4;
    let lastError = null;
    for (let i = 0; i < attempts; i++) {
      try {
        let result;
        if (this.preferredRoute && i !== 2) {
          result = await proxyFetchBuffer(url, this.preferredRoute, REQUEST_TIMEOUT_MS);
        } else if (i === 0) {
          // 首次先试直连（或如环境变量/系统已设代理，超时缩短以便快速切代理）
          result = await directFetchBuffer(url, 6500);
        } else {
          const proxy = await this.discoverProxy(i >= 2);
          if (proxy) {
            result = await proxyFetchBuffer(url, proxy, REQUEST_TIMEOUT_MS);
          } else {
            result = await directFetchBuffer(url, REQUEST_TIMEOUT_MS);
          }
        }
        this.stats.fetched++;
        return result;
      } catch (err) {
        lastError = err;
        // 404 不必反复重试同一 URL，立刻交给 fallback
        if (err?.status === 404 || err?.status === 410) throw err;
        this.stats.retries++;
        // 如果是代理通道失败，清掉偏好并重新探测
        if (this.preferredRoute) {
          this.preferredRoute = null;
          this.lastProxyProbe = 0;
        }
        await sleep(300 * (i + 1));
      }
    }
    this.stats.errors++;
    throw lastError || new Error('Failed to fetch media');
  }

  async get(rawUrl, rawFallback = null) {
    const primary = isAllowedMediaUrl(rawUrl);
    const fallback = rawFallback ? isAllowedMediaUrl(rawFallback) : null;
    if (!primary) {
      const err = new Error('不支持的图片来源');
      err.status = 400;
      throw err;
    }

    const hit = this.readCache(primary);
    if (hit) return hit;

    const existing = this.inFlight.get(primary);
    if (existing) return existing;

    const promise = this.schedule(async () => {
      // 排队结束后再看一眼缓存
      const again = this.readCache(primary);
      if (again) return again;

      try {
        const res = await this.fetchWithResilience(primary);
        this.writeCache(primary, res.buffer);
        return { ...res, cached: false };
      } catch (err) {
        if (fallback && fallback !== primary) {
          const fbHit = this.readCache(fallback);
          if (fbHit) return fbHit;
          const fbRes = await this.fetchWithResilience(fallback);
          this.writeCache(fallback, fbRes.buffer);
          this.writeCache(primary, fbRes.buffer);
          return { ...fbRes, cached: false };
        }
        throw err;
      }
    }).finally(() => {
      this.inFlight.delete(primary);
    });

    this.inFlight.set(primary, promise);
    return promise;
  }

  health() {
    return {
      ...this.stats,
      active: this.active,
      queued: this.queue.length,
      proxy: this.preferredRoute ? `${this.preferredRoute.host}:${this.preferredRoute.port}` : 'direct',
    };
  }
}
