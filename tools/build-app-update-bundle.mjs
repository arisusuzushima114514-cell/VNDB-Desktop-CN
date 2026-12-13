/**
 * 打包轻量应用增量热更新包（app-update-bundle.json.gz + app-manifest.json）。
 *
 * 用法：
 *   node tools/build-app-update-bundle.mjs <tag> <outputDir> [repo]
 *
 * 仅收录 service-v5/ 下的代码、静态资源与小体积词典（约 150 KB），
 * 严格排除 user-data/、played.json、favorites.json、catalog.jsonl、node.exe、*.exe、*.dll。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVICE = path.join(ROOT, 'service-v5');

const rawTag = String(process.argv[2] || '').trim() || 'v1.2.0';
const tag = rawTag.startsWith('v') ? rawTag : 'v' + rawTag;
const appVersion = tag.replace(/^v/i, '');
const outDir = path.resolve(process.argv[3] || path.join(ROOT, 'dist-update'));
const repo = String(process.argv[4] || 'arisusuzushima114514-cell/VNDB-Desktop-CN').trim();

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// 读取并同步 service-v5/version.json
const versionFile = path.join(SERVICE, 'version.json');
let prevMeta = { shellVersion: '1.0.0' };
try { prevMeta = JSON.parse(fs.readFileSync(versionFile, 'utf8')); } catch { /* ignore */ }
const builtAt = new Date().toISOString();
const versionDoc = {
  appVersion,
  shellVersion: String(prevMeta.shellVersion || '1.0.0').replace(/^v/i, ''),
  repo,
  builtAt,
};
fs.writeFileSync(versionFile, JSON.stringify(versionDoc, null, 2) + '\n', 'utf8');

// 递归收集允许热更新的文件
const collected = [];
function addFile(relPosix) {
  const abs = path.join(SERVICE, ...relPosix.split('/'));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
  const buf = fs.readFileSync(abs);
  collected.push({
    path: relPosix,
    bytes: buf.length,
    sha256: sha256(buf),
    data: buf.toString('base64'),
  });
}
function walkDir(relDir) {
  const absDir = path.join(SERVICE, ...relDir.split('/'));
  if (!fs.existsSync(absDir)) return;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relDir + '/' + ent.name;
    if (ent.isDirectory()) walkDir(rel);
    else if (ent.isFile()) addFile(rel);
  }
}

for (const f of ['server.js', 'bridge.cjs', 'version.json', 'data/glossary.json', 'data/reading-tag-labels.json', 'data/aliases.json', 'tools/top-tags.json']) {
  addFile(f);
}
walkDir('src');
walkDir('public');

const bundle = {
  format: 'vndb-app-update-bundle-v1',
  appVersion,
  shellVersion: versionDoc.shellVersion,
  builtAt,
  files: collected,
};

const rawBundle = Buffer.from(JSON.stringify(bundle), 'utf8');
const gzBundle = zlib.gzipSync(rawBundle, { level: 9 });

// 可选：从环境变量 APP_RELEASE_NOTES 读取更新要点（每行一条）
const notes = String(process.env.APP_RELEASE_NOTES || '')
  .split(/\r?\n/)
  .map((s) => s.replace(/^[-*]\s*/, '').trim())
  .filter(Boolean);

const manifest = {
  format: 'vndb-app-update-v1',
  appVersion,
  tag,
  shellVersion: versionDoc.shellVersion,
  builtAt,
  releaseUrl: `https://github.com/${repo}/releases/tag/${tag}`,
  portableZipUrl: `https://github.com/${repo}/releases/download/${tag}/VNDB-Desktop-CN-${tag}-win-x64.zip`,
  bundleUrl: `https://github.com/${repo}/releases/download/${tag}/app-update-bundle.json.gz`,
  bundle: {
    sha256: sha256(gzBundle),
    bytes: gzBundle.length,
    rawBytes: rawBundle.length,
    fileCount: collected.length,
  },
  notes: notes.length ? notes : [
    '彻底解决开启外部 AI 全站翻译后点击作品加载慢的问题：全面改为「0ms 零阻塞秒开 + 后台 2 并发异步翻译 + 前端原地无感刷新为中文」架构',
    '扩大外部 AI 简介单批容量（24 段 / 6400 字节），绝大多数长简介仅需 1 次 AI 请求即可翻完，同时优先翻译页面可见的无剧透标签与标题',
    '所有 AI 翻译的标签、角色属性、标题与简介均永久缓存在本机，第二次访问直接毫秒级出中文',
  ],
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'app-update-bundle.json.gz'), gzBundle);
fs.writeFileSync(path.join(outDir, 'app-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log(`[build-app-update-bundle] ${tag} (${collected.length} files, ${(gzBundle.length / 1024).toFixed(1)} KB gz)`);
