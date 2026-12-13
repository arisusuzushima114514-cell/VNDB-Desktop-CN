/**
 * data/favorites.json 的读写层 —— 「我的收藏夹」。
 *
 * 和 data/played.json（我的记录）是**两回事**，所以刻意用另一个文件：
 *   记录 = 玩过 + 打分；收藏 = 翻到了不错、先记下来（多半还没玩）。
 * 这个模块**绝不读也绝不写 played.json**。
 *
 * 记录形状（除 note / addedAt 外，展示字段都是服务端快照下来的，不信任客户端）：
 *   {
 *     vn,                                        // v17，唯一键
 *     title, zhTitle, original,                  // 中文标题优先，其次正名，再日文原名
 *     image, released, rating, votecount, developers,   // 卡片要用的展示信息
 *     note,                                      // 你自己写的一句话（选填）
 *     addedAt,                                   // ISO 时间
 *     inCatalog,                                 // 本地目录里有没有这部
 *   }
 *
 * 写入必须是原子的（.bak 备份 + tmp + rename），和 played-store.js 同一套做法：
 * 中途崩了不会留下半个 JSON，改坏了还能从 .bak 里捞回来。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const MAX_NOTE = 200;
export const MAX_RECORDS = 5000;

const README = '由网站在运行时读写的「我的收藏夹」。records 是唯一真相。';
const VN_RE = /^v\d+$/;

/** 展示字段白名单：只认这些键，长度也截断，别让坏数据把整页撑爆。 */
const SNAP_KEYS = ['title', 'zhTitle', 'original', 'image', 'released', 'rating', 'votecount', 'developers', 'inCatalog'];

function snapshotFields(rec = {}) {
  const out = {};
  for (const k of SNAP_KEYS) {
    const v = rec[k];
    if (v == null || v === '') continue;
    if (k === 'developers') { if (Array.isArray(v) && v.length) out[k] = v.map((x) => String(x)).slice(0, 8); continue; }
    if (k === 'inCatalog') { out[k] = !!v; continue; }
    if (typeof v === 'number') { if (Number.isFinite(v)) out[k] = v; continue; }
    out[k] = String(v).slice(0, 300);
  }
  return out;
}

function cleanNote(v) {
  const s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
  if (s.length > MAX_NOTE) { const e = new Error('备注太长了，请控制在 ' + MAX_NOTE + ' 字以内'); e.status = 400; throw e; }
  return s;
}

/** 读。文件不存在 / 损坏都当空收藏夹，绝不抛 —— 打不开收藏夹比丢一条记录更糟。 */
export function load(file) {
  let doc = null;
  try { if (fs.existsSync(file)) doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { doc = null; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {};
  if (!Array.isArray(doc.records)) doc.records = [];
  doc.records = doc.records.filter((r) => r && VN_RE.test(String(r.vn)));
  return { _readme: doc._readme || README, updatedAt: doc.updatedAt || null, records: doc.records };
}

/** 原子落盘：先备份 .bak，再写随机 .tmp 后 rename。 */
function writeAtomic(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, file + '.bak'); } catch { /* 备份失败不该阻断写入 */ }
  }
  const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ _readme: README, updatedAt: doc.updatedAt || null, records: doc.records }, null, 1) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return file;
}

/**
 * 收藏一部作品（按 vn 去重）。
 * - 已经在收藏里 → 只刷新展示快照；`note` 不送就保持原值，`addedAt` 保持第一次的时间。
 * - 新增的排在最前面（最近收藏的在最上面）。
 */
export function add(file, rec = {}, { now = new Date() } = {}) {
  const vn = String(rec.vn || '').trim();
  if (!VN_RE.test(vn)) { const e = new Error('作品 id 形如 v17'); e.status = 400; throw e; }
  const doc = load(file);
  const i = doc.records.findIndex((r) => r.vn === vn);
  const note = rec.note === undefined
    ? (i >= 0 ? doc.records[i].note || '' : '')
    : cleanNote(rec.note);
  doc.updatedAt = now.toISOString();
  if (i >= 0) {
    // 重复收藏 = 用最新快照**整体替换**展示字段（不是叠加），避免旧封面/旧标题残留；
    // 只有 note 与 addedAt 沿用小字条自己的历史。
    const prev = doc.records[i];
    doc.records[i] = { vn, ...snapshotFields(rec), note, addedAt: prev.addedAt || doc.updatedAt };
    writeAtomic(file, doc);
    return { doc, record: doc.records[i], created: false, count: doc.records.length };
  }
  if (doc.records.length >= MAX_RECORDS) { const e = new Error('收藏夹满了（上限 ' + MAX_RECORDS + ' 部）'); e.status = 400; throw e; }
  const record = { vn, ...snapshotFields(rec), note, addedAt: doc.updatedAt };
  doc.records.unshift(record);
  writeAtomic(file, doc);
  return { doc, record, created: true, count: doc.records.length };
}

/** 移出收藏夹。本来就不在里面时什么都不写（removed=0），不报错。 */
export function remove(file, vn, { now = new Date() } = {}) {
  const id = String(vn || '').trim();
  if (!VN_RE.test(id)) { const e = new Error('作品 id 形如 v17'); e.status = 400; throw e; }
  const doc = load(file);
  const before = doc.records.length;
  doc.records = doc.records.filter((r) => r.vn !== id);
  const removed = before - doc.records.length;
  if (removed) { doc.updatedAt = now.toISOString(); writeAtomic(file, doc); }
  return { doc, removed, count: doc.records.length };
}

/** 改备注。不在收藏夹里直接 404，别悄悄建出一条空记录。 */
export function updateNote(file, vn, note, { now = new Date() } = {}) {
  const id = String(vn || '').trim();
  if (!VN_RE.test(id)) { const e = new Error('作品 id 形如 v17'); e.status = 400; throw e; }
  const doc = load(file);
  const rec = doc.records.find((r) => r.vn === id);
  if (!rec) { const e = new Error('收藏夹里没有这部作品：' + id); e.status = 404; throw e; }
  rec.note = cleanNote(note);
  doc.updatedAt = now.toISOString();
  writeAtomic(file, doc);
  return { doc, record: rec, count: doc.records.length };
}

export function statsOf(doc) {
  const records = (doc && doc.records) || [];
  const dated = records.filter((r) => r.addedAt).map((r) => r.addedAt).sort();
  return {
    count: records.length,
    withNote: records.filter((r) => r.note).length,
    firstAddedAt: dated[0] || null,
    lastAddedAt: dated[dated.length - 1] || null,
  };
}

/** 只取 id 列表 —— 详情页只要判断「这部收没收藏」，不用把整份记录搬过去。 */
export function idsOf(doc) {
  return ((doc && doc.records) || []).map((r) => r.vn);
}

export default { load, add, remove, updateNote, statsOf, idsOf, MAX_NOTE, MAX_RECORDS };
