/**
 * 离线目录快照动态更新器。
 *
 * - 支持从 GitHub Releases (catalog-latest) 检查与拉取最新离线目录快照；
 * - 自动适配 Windows 系统代理 / 环境变量代理 / 常见本地代理端口 + 直连双通道；
 * - 仅允许 GitHub 官方 Release 域名跳转，所有下载文件强制 SHA-256 校验；
 * - 原子写入 user-data/data/catalog/ 并通知服务端热重载（无需重启应用）。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';

const DEFAULT_BASE = 'https://github.com/arisusuzushima114514-cell/VNDB-Desktop-CN/releases/download/catalog-latest';
const ALLOWED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const LOCAL_PROXY_PORTS = [7897, 7890, 10809, 10808, 1080, 1081, 2080];
const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024;
const UA = 'VNDB-Desktop-CN/1.1 (catalog-updater)';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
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

function checkAllowedUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol !== 'https:') throw new Error('仅允许 HTTPS 下载地址');
  if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) throw new Error('不允许的下载域名：' + u.hostname);
  return u;
}

function fetchDirect(url, timeoutMs, redirects = 5) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = checkAllowedUrl(url); } catch (e) { reject(e); return; }
    const req = https.request(u, { method: 'GET', headers: { 'User-Agent': UA, 'Cache-Control': 'no-cache' }, timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        fetchDirect(new URL(res.headers.location, u).toString(), timeoutMs, redirects - 1).then(resolve, reject);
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
        if (size > MAX_DOWNLOAD_BYTES) { req.destroy(new Error('文件超出体积上限')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks, size)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.on('error', reject);
    req.end();
  });
}

function fetchViaProxy(url, proxy, timeoutMs, redirects = 5) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = checkAllowedUrl(url); } catch (e) { reject(e); return; }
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
          if (size > MAX_DOWNLOAD_BYTES) { req.destroy(new Error('文件超出体积上限')); return; }
          chunks.push(c);
        });
        rs.on('end', () => done(resolve, Buffer.concat(chunks, size)));
        rs.on('error', (e) => done(reject, e));
      });
      req.on('timeout', () => req.destroy(new Error('下载超时')));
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

export class CatalogUpdater {
  constructor({ dataDir, bundledDir, releaseBase = null, onUpdated = null }) {
    this.userDir = path.join(dataDir, 'catalog');
    this.bundledDir = bundledDir;
    this.releaseBase = (releaseBase || process.env.VNDB_CATALOG_RELEASE_BASE || DEFAULT_BASE).replace(/\/+$/, '');
    this.onUpdated = onUpdated;
    this.updating = false;
    this.progress = null;
    this.lastProxy = undefined;
  }

  /** 按优先级解析当前生效的离线目录文件路径（优先用户更新目录，其次随包内置，最后开发样本）。 */
  resolveFile(name) {
    const userPath = path.join(this.userDir, name);
    if (fs.existsSync(userPath)) return userPath;
    const bundledPath = path.join(this.bundledDir, name);
    if (fs.existsSync(bundledPath)) return bundledPath;
    if (name === 'catalog.jsonl') {
      const samplePath = path.join(this.bundledDir, 'catalog-sample.jsonl');
      if (fs.existsSync(samplePath)) return samplePath;
    }
    return bundledPath;
  }

  readLocalManifest() {
    for (const [source, dir] of [['user-updated', this.userDir], ['bundled', this.bundledDir]]) {
      const cPath = path.join(dir, 'catalog.jsonl');
      if (!fs.existsSync(cPath)) continue;
      const st = fs.statSync(cPath);
      const mPath = path.join(dir, 'catalog-manifest.json');
      if (fs.existsSync(mPath)) {
        try {
          const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
          return { ...m, source, fileBytes: st.size, mtime: st.mtime.toISOString() };
        } catch { /* ignore */ }
      }
      return {
        format: 'vndb-catalog-snapshot-v1',
        version: st.mtime.toISOString().slice(0, 10),
        builtAt: st.mtime.toISOString(),
        vnCount: null,
        tagCount: null,
        source,
        fileBytes: st.size,
      };
    }
    const cPath = this.resolveFile('catalog.jsonl');
    if (fs.existsSync(cPath)) {
      const st = fs.statSync(cPath);
      const isSample = path.basename(cPath) === 'catalog-sample.jsonl';
      return {
        format: 'vndb-catalog-snapshot-v1',
        version: isSample ? 'sample' : st.mtime.toISOString().slice(0, 10),
        builtAt: st.mtime.toISOString(),
        vnCount: null,
        tagCount: null,
        source: isSample ? 'sample' : 'bundled',
        fileBytes: st.size,
      };
    }
    return { version: null, builtAt: null, vnCount: 0, tagCount: 0, source: 'missing', fileBytes: 0 };
  }

  status(liveCounts = {}) {
    const local = this.readLocalManifest();
    return {
      ...local,
      vnCount: local.vnCount ?? liveCounts.vnCount ?? null,
      updating: this.updating,
      progress: this.progress,
      releaseBase: this.releaseBase,
    };
  }

  async downloadBuffer(url, timeoutMs = 45000) {
    if (this.lastProxy === undefined) {
      this.lastProxy = await discoverProxy();
    }
    if (this.lastProxy) {
      try { return await fetchViaProxy(url, this.lastProxy, timeoutMs); }
      catch {
        this.lastProxy = null;
      }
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
    const bust = Date.now();
    const buf = await this.downloadBuffer(`${this.releaseBase}/catalog-manifest.json?t=${bust}`, 15000);
    let m;
    try { m = JSON.parse(buf.toString('utf8')); }
    catch { throw Object.assign(new Error('远端目录清单格式无效'), { status: 502 }); }
    if (!m || m.format !== 'vndb-catalog-snapshot-v1' || !m.files?.['catalog.jsonl.gz']?.sha256) {
      throw Object.assign(new Error('远端目录清单缺少必要校验字段'), { status: 502 });
    }
    return m;
  }

  async check(liveCounts = {}) {
    const current = this.status(liveCounts);
    const remote = await this.fetchRemoteManifest();
    const curHash = current.files?.['catalog.jsonl.gz']?.sha256 || null;
    const remHash = remote.files?.['catalog.jsonl.gz']?.sha256 || null;
    const hasUpdate = curHash
      ? curHash !== remHash
      : (current.source === 'sample' || current.source === 'missing' || remote.version !== current.version || (remote.vnCount && current.vnCount && remote.vnCount !== current.vnCount));
    return {
      hasUpdate,
      current,
      remote: {
        version: remote.version,
        builtAt: remote.builtAt,
        vnCount: remote.vnCount,
        tagCount: remote.tagCount,
        downloadBytes: (remote.files['catalog.jsonl.gz']?.bytes || 0) + (remote.files['tags.json.gz']?.bytes || 0) + (remote.files['home-top.json']?.bytes || 0),
      },
    };
  }

  async update() {
    if (this.updating) {
      throw Object.assign(new Error('目录快照正在更新中，请稍候'), { status: 409 });
    }
    this.updating = true;
    this.progress = '正在获取最新快照清单…';
    try {
      const manifest = await this.fetchRemoteManifest();
      const q = '?v=' + encodeURIComponent(manifest.builtAt || String(Date.now()));

      this.progress = `正在下载作品目录（${(manifest.files['catalog.jsonl.gz'].bytes / 1048576).toFixed(1)} MB）…`;
      const catGz = await this.downloadBuffer(`${this.releaseBase}/catalog.jsonl.gz${q}`, 90000);
      if (sha256(catGz) !== manifest.files['catalog.jsonl.gz'].sha256) {
        throw Object.assign(new Error('catalog.jsonl.gz SHA-256 校验失败，已中止更新'), { status: 502 });
      }

      this.progress = '正在下载标签词典与首页精选…';
      const tagsGz = await this.downloadBuffer(`${this.releaseBase}/tags.json.gz${q}`, 30000);
      if (manifest.files['tags.json.gz']?.sha256 && sha256(tagsGz) !== manifest.files['tags.json.gz'].sha256) {
        throw Object.assign(new Error('tags.json.gz SHA-256 校验失败，已中止更新'), { status: 502 });
      }
      const homeTopBuf = await this.downloadBuffer(`${this.releaseBase}/home-top.json${q}`, 20000);
      if (manifest.files['home-top.json']?.sha256 && sha256(homeTopBuf) !== manifest.files['home-top.json'].sha256) {
        throw Object.assign(new Error('home-top.json SHA-256 校验失败，已中止更新'), { status: 502 });
      }

      this.progress = '正在校验并解压快照…';
      const catalogBuf = zlib.gunzipSync(catGz);
      const tagsBuf = zlib.gunzipSync(tagsGz);
      // 简单结构校验，防止损坏数据落盘
      const firstLine = catalogBuf.subarray(0, catalogBuf.indexOf(10)).toString('utf8');
      const sample = JSON.parse(firstLine);
      if (!sample?.id || !/^v\d+$/.test(sample.id)) throw Object.assign(new Error('解压后的目录格式异常'), { status: 502 });
      JSON.parse(tagsBuf.toString('utf8'));
      JSON.parse(homeTopBuf.toString('utf8'));

      this.progress = '正在原子写入本地快照并热重载…';
      fs.mkdirSync(this.userDir, { recursive: true });
      writeAtomic(path.join(this.userDir, 'catalog.jsonl'), catalogBuf);
      writeAtomic(path.join(this.userDir, 'tags.json'), tagsBuf);
      writeAtomic(path.join(this.userDir, 'home-top.json'), homeTopBuf);
      writeAtomic(path.join(this.userDir, 'catalog-manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));

      if (typeof this.onUpdated === 'function') this.onUpdated();
      this.progress = null;
      return { ok: true, updated: true, manifest };
    } finally {
      this.updating = false;
      this.progress = null;
    }
  }
}
