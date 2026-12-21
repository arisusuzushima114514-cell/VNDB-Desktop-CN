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
    '重磅新增内置「QQ 机器人接入（OneBot v11）」：零依赖直连 NapCatQQ / LLOneBot 小号，群聊或私聊发送 /gal b50 自动读取 VNDB 列表/私密 Token 并离屏渲染回传 1640×2150 高清 PRiSM 彩虹 B50 成绩图',
    '支持 /gal bind 绑定公开账号、私聊专属 /gal token 绑定私密列表（群聊误发自动拦截防泄漏）、/gal b50 all 暗夜/樱花 切皮肤、单用户防刷冷却、群白名单与本地一键指令模拟器',
    '所有 Token 与 QQ 绑定映射严格仅保存于本机 user-data，前端与日志绝不暴露明文',
  ],
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'app-update-bundle.json.gz'), gzBundle);
fs.writeFileSync(path.join(outDir, 'app-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log(`[build-app-update-bundle] ${tag} (${collected.length} files, ${(gzBundle.length / 1024).toFixed(1)} KB gz)`);
