/**
 * 应用版本自动检测与一键热更新器。
 *
 * - 零外部依赖，直接从 GitHub Releases latest 通道获取 app-manifest.json（不消耗 API 限额）；
 * - 自动适配 Windows 系统代理 / 环境变量代理 / 常见本地代理端口 + 直连；
 * - 严格校验 GitHub HTTPS 域名白名单、整体包 SHA-256、逐文件 SHA-256 与相对路径白名单；
 * - 仅更新 service-v5 代码与静态资源，绝不触碰 user-data/、played.json、favorites.json、catalog.jsonl 或 VNDB-WPF.exe；
 * - 壳层版本（shellVersion）未变更时走 ~150 KB 免重启原位热更新（不触发 SmartScreen）；壳层变更时引导下载新版完整包。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';

const DEFAULT_REPO = 'arisusuzushima114514-cell/VNDB-Desktop-CN';
const ALLOWED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const LOCAL_PROXY_PORTS = [7897, 7890, 10809, 10808, 1080, 1081, 2080];
const MAX_BUNDLE_BYTES = 12 * 1024 * 1024;
const CHECK_CACHE_MS = 10 * 60 * 1000;
const UA = 'VNDB-Desktop-CN/1.2 (app-updater)';

const ALLOWED_EXACT_FILES = new Set([
  'server.js',
  'bridge.cjs',
  'version.json',
  'data/glossary.json',
  'data/reading-tag-labels.json',
  'data/aliases.json',
  'tools/top-tags.json',
]);
const ALLOWED_PREFIXES = ['src/', 'public/'];
const FORBIDDEN_SEGMENTS = new Set(['user-data', 'node_modules', 'cache', 'media-cache', 'backups', 'transfer-backups']);

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function compareSemver(a, b) {
  const parse = (v) => String(v || '0.0.0').trim().replace(/^v/i, '').split('-')[0].split('.').map((x) => Math.max(0, parseInt(x, 10) || 0));
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export function isSafeBundlePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 240) return false;
  if (relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/') || relPath.includes('..')) return false;
  const segs = relPath.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..' || FORBIDDEN_SEGMENTS.has(s.toLowerCase()))) return false;
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.exe') || lower.endsWith('.dll') || lower.endsWith('.jsonl')) return false;
  if (ALLOWED_EXACT_FILES.has(relPath)) return true;
  return ALLOWED_PREFIXES.some((p) => relPath.startsWith(p));
}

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

function testProxy(proxy, targetHost = 'github.com') {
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

function checkAllowedUrl(rawUrl, allowLocalTest = false) {
  const u = new URL(rawUrl);
  if (allowLocalTest && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return u;
  if (u.protocol !== 'https:') throw new Error('仅允许 HTTPS 更新地址');
  if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) throw new Error('不允许的更新域名：' + u.hostname);
  return u;
}

function fetchDirect(url, timeoutMs, { redirects = 6, allowLocalTest = false } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = checkAllowedUrl(url, allowLocalTest); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, { method: 'GET', headers: { 'User-Agent': UA, 'Cache-Control': 'no-cache' }, timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        fetchDirect(new URL(res.headers.location, u).toString(), timeoutMs, { redirects: redirects - 1, allowLocalTest }).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        const err = new Error('HTTP ' + res.statusCode);
        err.status = res.statusCode;
        reject(err);
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BUNDLE_BYTES) { req.destroy(new Error('更新包超出体积上限')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks, size)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('检查更新超时')));
    req.on('error', reject);
    req.end();
  });
}

function fetchViaProxy(url, proxy, timeoutMs, redirects = 6) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = checkAllowedUrl(url, false); } catch (e) { reject(e); return; }
    const target = u.hostname + ':443';
    const conn = http.request({
      host: proxy.host, port: proxy.port, method: 'CONNECT', path: target,
      headers: { Host: target, 'User-Agent': UA }, timeout: Math.min(timeoutMs, 8000),
    });
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    conn.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); done(reject, new Error('代理连接失败 ' + res.statusCode)); return; }
      const req = http.request({
        host: '127.0.0.1', port: 1, path: u.pathname + u.search, method: 'GET',
        createConnection: () => tls.connect({ socket, servername: u.hostname }),
        headers: { Host: u.hostname, 'User-Agent': UA, 'Cache-Control': 'no-cache' },
        timeout: timeoutMs,
      }, (rs) => {
        if (rs.statusCode >= 300 && rs.statusCode < 400 && rs.headers.location && redirects > 0) {
          rs.resume();
          fetchViaProxy(new URL(rs.headers.location, u).toString(), proxy, timeoutMs, redirects - 1)
            .then((b) => done(resolve, b), (e) => done(reject, e));
          return;
        }
        if (rs.statusCode !== 200) {
          rs.resume();
          const err = new Error('HTTP ' + rs.statusCode);
          err.status = rs.statusCode;
          done(reject, err);
          return;
        }
        const chunks = [];
        let size = 0;
        rs.on('data', (c) => {
          size += c.length;
          if (size > MAX_BUNDLE_BYTES) { req.destroy(new Error('更新包超出体积上限')); return; }
          chunks.push(c);
        });
        rs.on('end', () => done(resolve, Buffer.concat(chunks, size)));
        rs.on('error', (e) => done(reject, e));
      });
      req.on('timeout', () => req.destroy(new Error('下载更新超时')));
      req.on('error', (e) => done(reject, e));
      req.end();
    });
    conn.on('timeout', () => conn.destroy(new Error('代理超时')));
    conn.on('error', (e) => done(reject, e));
    conn.end();
  });
}

function writeAtomic(filePath, buf) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export class AppUpdater {
  constructor({ serviceRoot, canHotRestart = false, manifestUrl = null } = {}) {
    this.serviceRoot = path.resolve(serviceRoot);
    this.canHotRestart = !!canHotRestart;
    this.customManifestUrl = manifestUrl || process.env.VNDB_APP_MANIFEST_URL || null;
    this.allowLocalTest = Boolean(this.customManifestUrl && /^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(this.customManifestUrl));
    this.updating = false;
    this.progress = null;
    this.lastCheck = null;
    this.lastCheckAt = 0;
    this.lastProxy = undefined;
  }

  readLocalVersion() {
    const vf = path.join(this.serviceRoot, 'version.json');
    try {
      const raw = JSON.parse(fs.readFileSync(vf, 'utf8').replace(/^\uFEFF/, ''));
      return {
        appVersion: String(raw.appVersion || '1.0.0').replace(/^v/i, ''),
        shellVersion: String(raw.shellVersion || '1.0.0').replace(/^v/i, ''),
        repo: String(raw.repo || DEFAULT_REPO),
        builtAt: raw.builtAt || null,
      };
    } catch {
      return { appVersion: '1.0.0', shellVersion: '1.0.0', repo: DEFAULT_REPO, builtAt: null };
    }
  }

  manifestEndpoint(repo) {
    if (this.customManifestUrl) return this.customManifestUrl;
    return `https://github.com/${repo}/releases/latest/download/app-manifest.json`;
  }

  status() {
    const local = this.readLocalVersion();
    return {
      ...local,
      releasesPageUrl: `https://github.com/${local.repo}/releases`,
      canHotRestart: this.canHotRestart,
      updating: this.updating,
      progress: this.progress,
      lastCheck: this.lastCheck,
    };
  }

  async downloadBuffer(url, timeoutMs = 25000) {
    if (this.allowLocalTest && /^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(url)) {
      return fetchDirect(url, timeoutMs, { allowLocalTest: true });
    }
    if (this.lastProxy === undefined) {
      this.lastProxy = await discoverProxy();
    }
    if (this.lastProxy) {
      try { return await fetchViaProxy(url, this.lastProxy, timeoutMs); }
      catch { this.lastProxy = null; }
    }
    try {
      return await fetchDirect(url, timeoutMs);
    } catch (directErr) {
      const p = await discoverProxy();
      if (p) {
        this.lastProxy = p;
        return fetchViaProxy(url, p, timeoutMs);
      }
      throw directErr;
    }
  }

  async fetchRemoteManifest() {
    const local = this.readLocalVersion();
    const base = this.manifestEndpoint(local.repo);
    const sep = base.includes('?') ? '&' : '?';
    const buf = await this.downloadBuffer(`${base}${sep}t=${Date.now()}`, 15000);
    let m;
    try { m = JSON.parse(buf.toString('utf8')); }
    catch { throw Object.assign(new Error('远端版本清单格式无效'), { status: 502 }); }
    if (!m || m.format !== 'vndb-app-update-v1' || !m.appVersion) {
      throw Object.assign(new Error('远端版本清单缺少必要字段'), { status: 502 });
    }
    return m;
  }

  async check({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.lastCheck && now - this.lastCheckAt < CHECK_CACHE_MS) {
      return { ...this.lastCheck, cached: true };
    }
    const current = this.readLocalVersion();
    const remote = await this.fetchRemoteManifest();
    const hasUpdate = compareSemver(remote.appVersion, current.appVersion) > 0;
    const requiresShellUpdate = compareSemver(remote.shellVersion || '1.0.0', current.shellVersion) > 0;
    const canInPlaceUpdate = hasUpdate && !requiresShellUpdate && Boolean(remote.bundleUrl && remote.bundle?.sha256);

    const result = {
      ok: true,
      hasUpdate,
      requiresShellUpdate,
      canInPlaceUpdate,
      canHotRestart: this.canHotRestart,
      current,
      remote: {
        appVersion: String(remote.appVersion).replace(/^v/i, ''),
        tag: remote.tag || ('v' + String(remote.appVersion).replace(/^v/i, '')),
        shellVersion: String(remote.shellVersion || '1.0.0').replace(/^v/i, ''),
        builtAt: remote.builtAt || null,
        releaseUrl: remote.releaseUrl || `https://github.com/${current.repo}/releases/latest`,
        portableZipUrl: remote.portableZipUrl || null,
        bundleUrl: remote.bundleUrl || null,
        bundleBytes: remote.bundle?.bytes || 0,
        fileCount: remote.bundle?.fileCount || 0,
        notes: Array.isArray(remote.notes) ? remote.notes.slice(0, 12) : [],
      },
      checkedAt: new Date().toISOString(),
    };
    this.lastCheck = result;
    this.lastCheckAt = now;
    return result;
  }

  async applyUpdate({ onRestart = null } = {}) {
    if (this.updating) {
      throw Object.assign(new Error('应用更新正在进行中，请稍候'), { status: 409 });
    }
    this.updating = true;
    this.progress = '正在获取最新版本清单…';
    try {
      const current = this.readLocalVersion();
      const remote = await this.fetchRemoteManifest();
      const hasUpdate = compareSemver(remote.appVersion, current.appVersion) > 0;
      if (!hasUpdate) {
        return { ok: true, updated: false, message: '当前已是最新版本', current, remote };
      }
      if (compareSemver(remote.shellVersion || '1.0.0', current.shellVersion) > 0) {
        return {
          ok: false,
          updated: false,
          requiresShellUpdate: true,
          message: `v${remote.appVersion} 包含桌面外壳升级，请下载最新便携包覆盖（保留 user-data 即可）。`,
          releaseUrl: remote.releaseUrl || `https://github.com/${current.repo}/releases/latest`,
          portableZipUrl: remote.portableZipUrl || null,
        };
      }
      if (!remote.bundleUrl || !remote.bundle?.sha256) {
        throw Object.assign(new Error('该版本未提供增量热更新包，请从 Releases 下载完整包'), { status: 502 });
      }

      this.progress = `正在下载 v${remote.appVersion} 更新包…`;
      const sep = remote.bundleUrl.includes('?') ? '&' : '?';
      const gzBuf = await this.downloadBuffer(`${remote.bundleUrl}${sep}v=${encodeURIComponent(remote.builtAt || remote.appVersion)}`, 60000);
      if (sha256(gzBuf) !== remote.bundle.sha256) {
        throw Object.assign(new Error('应用更新包 SHA-256 校验失败，已中止更新'), { status: 502 });
      }

      this.progress = '正在校验更新包文件完整性…';
      let bundle;
      try {
        bundle = JSON.parse(zlib.gunzipSync(gzBuf).toString('utf8'));
      } catch {
        throw Object.assign(new Error('应用更新包解压或解析失败'), { status: 502 });
      }
      if (!bundle || bundle.format !== 'vndb-app-update-bundle-v1' || !Array.isArray(bundle.files) || !bundle.files.length) {
        throw Object.assign(new Error('应用更新包结构无效'), { status: 502 });
      }

      // 全量前置校验：任一文件不合法或哈希不符，绝不写入任何字节
      const staged = [];
      for (const entry of bundle.files) {
        if (!isSafeBundlePath(entry?.path)) {
          throw Object.assign(new Error('更新包包含不允许的路径：' + String(entry?.path)), { status: 502 });
        }
        const buf = Buffer.from(String(entry.data || ''), 'base64');
        if (entry.sha256 && sha256(buf) !== entry.sha256) {
          throw Object.assign(new Error('文件哈希校验失败：' + entry.path), { status: 502 });
        }
        const abs = path.resolve(this.serviceRoot, ...entry.path.split('/'));
        if (abs !== this.serviceRoot && !abs.startsWith(this.serviceRoot + path.sep)) {
          throw Object.assign(new Error('更新路径越界：' + entry.path), { status: 502 });
        }
        staged.push({ rel: entry.path, abs, buf });
      }

      this.progress = `正在原子写入 ${staged.length} 个文件…`;
      for (const item of staged) {
        writeAtomic(item.abs, item.buf);
      }

      // 清空缓存的检查状态，使下次检查反映新版本
      this.lastCheck = null;
      this.lastCheckAt = 0;

      const restarting = typeof onRestart === 'function' && this.canHotRestart;
      if (restarting) {
        setTimeout(() => {
          try { onRestart(); } catch { /* ignore */ }
        }, 350);
      }

      return {
        ok: true,
        updated: true,
        fromVersion: current.appVersion,
        toVersion: String(remote.appVersion).replace(/^v/i, ''),
        fileCount: staged.length,
        restarting,
      };
    } finally {
      this.updating = false;
      this.progress = null;
    }
  }
}
