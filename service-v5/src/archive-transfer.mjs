import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual, TextDecoder } from 'node:util';

export const ARCHIVE_FORMAT = 'vndb-wpf-archive';
export const MAX_ARCHIVE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_BASE64 = Math.ceil(MAX_ARCHIVE_FILE_BYTES / 3) * 4;
export const MAX_TRANSFER_REQUEST_BYTES = MAX_BASE64 * 2 + 4096;
const MAX_DEPTH = 72;
const FILES = ['played.json', 'favorites.json'];
const BACKUP_DIR = 'transfer-backups';
const JOURNAL = 'pending.json';
const RECOVERY_NAME = /^recovery-([0-9]{16})-[0-9a-f]{24}\.json$/;
const VN = /^v[0-9]+(?![\s\S])/;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const TIME = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;

function failure(status, message) { return Object.assign(new Error(message), { status }); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function exactKeys(value, keys) {
  return object(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function isHash(value) { return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value); }
function recoveryName(value) { return typeof value === 'string' && value.length === 55 && RECOVERY_NAME.test(value); }
function realTime(value) {
  if (typeof value !== 'string' || value.length > 35 || value.trim() !== value) return false;
  const match = TIME.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const midnight = new Date(match[1] + 'T00:00:00.000Z');
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().slice(0, 10) === match[1];
}

function parse(bytes, status, message) {
  // Existing live stores read plain UTF-8 JSON without a BOM. Preserve exact bytes,
  // but do not install anything the live stores cannot read back.
  try { return JSON.parse(UTF8.decode(bytes)); }
  catch { throw failure(status, message); }
}

function validateDepth(value, depth, label, status) {
  if (value === null || typeof value !== 'object') return;
  if (depth > MAX_DEPTH) throw failure(status, label + '的 JSON 嵌套层数过多。');
  if (Array.isArray(value)) for (const child of value) validateDepth(child, depth + 1, label, status);
  else for (const key of Object.keys(value)) validateDepth(value[key], depth + 1, label, status);
}

function document(bytes, label, status) {
  const doc = parse(bytes, status, label + '不是有效的 UTF-8 JSON。');
  if (!object(doc) || !Array.isArray(doc.records)) throw failure(status, label + '缺少有效的 records 数组。');
  if (Object.hasOwn(doc, 'unresolved') && !Array.isArray(doc.unresolved))
    throw failure(status, label + '的未匹配列表不是数组。');
  validateDepth(doc, 0, label, status);
  const records = new Map();
  for (const row of doc.records) {
    if (!object(row) || typeof row.vn !== 'string' || !VN.test(row.vn))
      throw failure(status, label + '含有无效的作品编号。');
    if (records.has(row.vn)) throw failure(status, label + '含有重复的作品编号。');
    records.set(row.vn, row);
  }
  return { bytes, sha256: hash(bytes), records, unresolved: doc.unresolved ?? [] };
}

function fromEnvelope(item, label) {
  if (!exactKeys(item, ['sha256', 'data']) || !isHash(item.sha256) || typeof item.data !== 'string')
    throw failure(400, label + '缺少有效的内容或 SHA-256 校验值。');
  if (item.data.length > MAX_BASE64) throw failure(413, label + '超过单个档案文件 8 MiB 的上限。');
  const bytes = Buffer.from(item.data, 'base64');
  if (bytes.length > MAX_ARCHIVE_FILE_BYTES) throw failure(413, label + '超过单个档案文件 8 MiB 的上限。');
  if (bytes.toString('base64') !== item.data) throw failure(400, label + '不是规范的 Base64 内容。');
  const doc = document(bytes, label, 400);
  if (doc.sha256 !== item.sha256) throw failure(400, label + '的 SHA-256 校验失败，文件可能不完整或已改变。');
  return doc;
}

function unpack(archive) {
  if (!exactKeys(archive, ['format', 'version', 'createdAt', 'played', 'favorites']) ||
      archive.format !== ARCHIVE_FORMAT || archive.version !== 1 || !realTime(archive.createdAt))
    throw failure(400, '请选择有效的 WPF 整套档案备份（vndb-wpf-archive 版本 1），不是单独的收藏或游玩 JSON。');
  return [fromEnvelope(archive.played, '备份中的游玩档案'),
    archive.favorites === null ? null : fromEnvelope(archive.favorites, '备份中的收藏档案')];
}

function envelope([played, favorites]) {
  const item = doc => ({ sha256: doc.sha256, data: doc.bytes.toString('base64') });
  return { format: ARCHIVE_FORMAT, version: 1, createdAt: new Date().toISOString(),
    played: item(played), favorites: favorites === null ? null : item(favorites) };
}

function stat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function plainDirectory(dir, allowMissing = false) {
  const st = stat(dir);
  if (allowMissing && st === null) return false;
  if (!st?.isDirectory() || st.isSymbolicLink()) throw failure(422, '档案或迁移备份路径不是普通目录。');
  return true;
}

function readFile(file, limit, label) {
  const st = stat(file);
  if (st === null) return null;
  if (!st.isFile() || st.isSymbolicLink()) throw failure(422, label + '不是普通文件。');
  if (st.size > limit) throw failure(413, label + '超出大小上限。');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino)
      throw failure(409, label + '在读取时改变，请重新预检。');
    if (opened.size > limit) throw failure(413, label + '超出大小上限。');
    const bytes = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) throw failure(409, label + '在读取时改变，请重新预检。');
      offset += count;
    }
    const extra = fs.readSync(fd, Buffer.alloc(1), 0, 1, null);
    const after = fs.fstatSync(fd);
    if (extra || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs)
      throw failure(409, label + '在读取时改变，请重新预检。');
    return bytes;
  } finally { fs.closeSync(fd); }
}

function flushDirectory(dir) {
  // Windows exposes regular-file flush, but not a portable Node directory flush.
  // Recovery is meant to survive app/service interruption, not faulty storage.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function removeTemp(file) { if (file) try { fs.unlinkSync(file); } catch { /* isolated scratch only */ } }
function stage(dir, bytes) {
  const temp = path.join(dir, '.archive-transfer-' + randomBytes(16).toString('hex') + '.tmp');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    return temp;
  } catch (error) { removeTemp(temp); throw error; }
}

function publishNew(dir, dest, bytes) {
  const temp = stage(dir, bytes);
  try {
    if (stat(dest) !== null) throw failure(409, '迁移备份目标已经存在，未覆盖任何备份。');
    fs.renameSync(temp, dest);
    flushDirectory(dir);
  } finally { removeTemp(temp); }
}

function signature(pair) { return pair.map(doc => doc?.sha256 ?? null); }
function equalPair(a, b) { return a[0] === b[0] && a[1] === b[1]; }
function validSignature(x) { return Array.isArray(x) && x.length === 2 && isHash(x[0]) && (x[1] === null || isHash(x[1])); }
function tokenOf(original, incoming) { return hash(JSON.stringify(['vndb-wpf-transfer-preview-v1', original, incoming])); }
function stale() { return failure(409, '档案或导入文件在预检后发生变化。未写入，请重新预检。'); }
function unavailable() { return failure(503, '迁移恢复尚未完成，已暂停本机档案读写。请保留迁移备份，关闭应用后重新打开。'); }

function diff(a, b) {
  const oldRows = a?.records ?? new Map(), newRows = b?.records ?? new Map();
  let added = 0, changed = 0, removed = 0;
  for (const [id, row] of newRows) {
    if (!oldRows.has(id)) added++;
    else if (!isDeepStrictEqual(oldRows.get(id), row)) changed++;
  }
  for (const id of oldRows.keys()) if (!newRows.has(id)) removed++;
  return { before: oldRows.size, after: newRows.size, added, changed, removed };
}

// Dedicated parser for only the two native JSON transfer POSTs. The legacy
// routes retain their existing limits and parser (and no mutable limits are shared).
export function readTransferBody(req) {
  const type = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') {
    req.on('error', () => {});
    req.resume();
    return Promise.reject(failure(415, '整套档案迁移只接受 JSON 请求。'));
  }
  return new Promise((resolve, reject) => {
    let length = 0, stopped = false;
    const chunks = [];
    const over = () => {
      stopped = true;
      chunks.length = 0;
      reject(failure(413, '整套档案迁移请求超出大小上限（每个档案文件最多 8 MiB）。'));
    };
    req.on('error', () => reject(failure(400, '没有收到完整的档案迁移请求。')));
    req.on('aborted', () => reject(failure(400, '没有收到完整的档案迁移请求。')));
    req.on('data', chunk => {
      if (stopped) return;
      length += chunk.length;
      if (length > MAX_TRANSFER_REQUEST_BYTES) over(); else chunks.push(chunk);
    });
    req.on('end', () => {
      if (stopped) return;
      try { resolve(parse(Buffer.concat(chunks, length), 400, '迁移请求不是有效的 UTF-8 JSON。')); }
      catch (error) { reject(error); }
    });
    if (Number(req.headers['content-length']) > MAX_TRANSFER_REQUEST_BYTES) over();
  });
}

// The native service owns one exclusive per-version data directory. All reads,
// staging and multi-file mutations below are synchronous: no other local service
// handler can run between the final stale check, replace and verification.
export class ArchiveTransfer {
  constructor(directory) {
    this.directory = path.resolve(directory);
    this.backups = path.join(this.directory, BACKUP_DIR);
    this.journal = path.join(this.backups, JOURNAL);
    this.paths = FILES.map(name => path.join(this.directory, name));
    this.blocked = false;
    plainDirectory(this.directory);
    this.recover();
  }

  assertReady() { if (this.blocked) throw unavailable(); }

  rawCurrent() {
    plainDirectory(this.directory);
    return this.paths.map((file, i) => readFile(file, MAX_ARCHIVE_FILE_BYTES,
      i === 0 ? '当前游玩档案（上限 8 MiB）' : '当前收藏档案（上限 8 MiB）'));
  }

  current() {
    this.assertReady();
    const [played, favorites] = this.rawCurrent();
    if (played === null) throw failure(422, '本版游玩档案缺失，不能验证或替换当前档案。');
    return [document(played, '当前游玩档案', 422), favorites === null ? null : document(favorites, '当前收藏档案', 422)];
  }

  currentSignature() { return this.rawCurrent().map(bytes => bytes === null ? null : hash(bytes)); }

  export() { return envelope(this.current()); }

  latestName() {
    if (!plainDirectory(this.backups, true)) return null;
    const names = fs.readdirSync(this.backups).filter(recoveryName).sort();
    return names.length === 0 ? null : names[names.length - 1];
  }

  readRecovery(name) {
    if (!recoveryName(name) || !plainDirectory(this.backups, true)) throw failure(422, '无法识别迁移恢复点。');
    const bytes = readFile(path.join(this.backups, name), MAX_TRANSFER_REQUEST_BYTES, '迁移恢复点');
    if (bytes === null) throw failure(422, '迁移恢复点文件缺失。');
    const archive = parse(bytes, 422, '迁移恢复点不是有效的 UTF-8 JSON。');
    let pair;
    try { pair = unpack(archive); }
    catch { throw failure(422, '迁移恢复点未通过完整性校验。'); }
    return { archive, pair, sha256: hash(bytes) };
  }

  latest() {
    const name = this.latestName();
    if (name === null) throw failure(404, '还没有本版的自动迁移恢复点。');
    return this.readRecovery(name).archive;
  }

  preview(archive) {
    this.assertReady();
    const incoming = unpack(archive), before = this.current();
    const old = signature(before), next = signature(incoming);
    return { token: tokenOf(old, next), identical: equalPair(old, next),
      played: diff(before[0], incoming[0]), favorites: diff(before[1], incoming[1]),
      unresolved: { before: before[0].unresolved.length, after: incoming[0].unresolved.length,
        changed: !isDeepStrictEqual(before[0].unresolved, incoming[0].unresolved) } };
  }

  saveRecovery(before) {
    if (!plainDirectory(this.backups, true)) {
      fs.mkdirSync(this.backups, { mode: 0o700 });
      plainDirectory(this.backups);
      flushDirectory(this.directory);
    }
    const latest = this.latestName();
    const last = latest === null ? 0 : Number(RECOVERY_NAME.exec(latest)[1]);
    const key = String(Math.max(Date.now(), last + 1)).padStart(16, '0');
    const name = 'recovery-' + key + '-' + randomBytes(12).toString('hex') + '.json';
    if (!recoveryName(name)) throw failure(422, '无法生成新的迁移恢复点名称。');
    const bytes = Buffer.from(JSON.stringify(envelope(before)) + '\n', 'utf8');
    publishNew(this.backups, path.join(this.backups, name), bytes);
    const reopened = this.readRecovery(name);
    if (reopened.sha256 !== hash(bytes) || !equalPair(signature(reopened.pair), signature(before)))
      throw failure(500, '迁移恢复点回读校验失败，未替换任何档案。');
    return { name, sha256: reopened.sha256 };
  }

  prepareChanges(old, pair) {
    const changes = [];
    try {
      for (let i = 0; i < this.paths.length; i++) {
        const newHash = pair[i]?.sha256 ?? null;
        if (old[i] !== newHash) changes.push({ file: this.paths[i], temp: pair[i] === null ? null : stage(this.directory, pair[i].bytes) });
      }
      return changes;
    } catch (error) { for (const change of changes) removeTemp(change.temp); throw error; }
  }

  install(changes) {
    for (const { file, temp } of changes) {
      if (temp === null) fs.unlinkSync(file); else fs.renameSync(temp, file);
    }
    flushDirectory(this.directory);
  }

  clearJournal() {
    fs.unlinkSync(this.journal);
    // The verified state is already installed; an interruption before this
    // deletion is durable may only replay the saved original pair.
    try { flushDirectory(this.backups); } catch { /* do not claim a verified install failed */ }
  }

  recover() {
    let changes = [];
    try {
      if (!plainDirectory(this.backups, true)) return false;
      const pending = readFile(this.journal, 4096, '迁移恢复标记');
      if (pending === null) return false;
      const tx = parse(pending, 422, '迁移恢复标记损坏。');
      if (!exactKeys(tx, ['version', 'name', 'sha256', 'before', 'after']) || tx.version !== 1 ||
          !recoveryName(tx.name) || !isHash(tx.sha256) || !validSignature(tx.before) || !validSignature(tx.after)) throw unavailable();
      const checkpoint = this.readRecovery(tx.name);
      if (checkpoint.sha256 !== tx.sha256 || !equalPair(signature(checkpoint.pair), tx.before)) throw unavailable();
      const actual = this.currentSignature();
      // Do not overwrite an unrelated external change merely because a marker is present.
      if (actual.some((value, i) => value !== tx.before[i] && value !== tx.after[i])) throw unavailable();
      changes = this.prepareChanges(actual, checkpoint.pair);
      this.install(changes);
      if (!equalPair(this.currentSignature(), tx.before)) throw unavailable();
      this.clearJournal();
      this.blocked = false;
      return true;
    } catch {
      this.blocked = true;
      throw unavailable();
    } finally { for (const change of changes) removeTemp(change.temp); }
  }

  restore(archive, token) {
    this.assertReady();
    if (!isHash(token)) throw failure(400, '请先完成整套档案预检。');
    const incoming = unpack(archive), before = this.current();
    const old = signature(before), next = signature(incoming);
    if (token !== tokenOf(old, next)) throw stale();
    const outcome = pair => ({ verified: true, unchanged: equalPair(old, next),
      played: pair[0].records.size, favorites: pair[1]?.records.size ?? 0, unresolved: pair[0].unresolved.length });
    if (equalPair(old, next)) return outcome(before);

    let changes = [], marked = false, installing = false, journalBytes;
    try {
      if (stat(this.journal) !== null) { this.blocked = true; throw unavailable(); }
      changes = this.prepareChanges(old, incoming);
      if (!equalPair(this.currentSignature(), old)) throw stale();
      const checkpoint = this.saveRecovery(before);
      // Backing up can take time. Do not overwrite an unrelated external edit.
      if (!equalPair(this.currentSignature(), old)) throw stale();
      journalBytes = Buffer.from(JSON.stringify({ version: 1, ...checkpoint, before: old, after: next }), 'utf8');
      marked = true;
      publishNew(this.backups, this.journal, journalBytes);
      installing = true;
      this.install(changes);
      const reopened = this.current();
      if (!equalPair(signature(reopened), next)) throw failure(500, '写入后的档案回读校验失败。');
      this.clearJournal();
      return { ...outcome(reopened), recoveryFile: checkpoint.name };
    } catch (error) {
      if (marked) {
        try {
          if (installing && stat(this.journal) === null) publishNew(this.backups, this.journal, journalBytes);
          if (this.recover()) throw failure(500, '迁移未完成；已从恢复点回读校验并恢复迁移前的档案。');
        } catch (recoveryError) {
          if (recoveryError.status === 500) throw recoveryError;
          this.blocked = true;
          throw unavailable();
        }
      }
      if (error.status) throw error;
      throw failure(500, '未能创建或验证迁移恢复点与暂存文件，未替换任何档案。');
    } finally { for (const change of changes) removeTemp(change.temp); }
  }
}
