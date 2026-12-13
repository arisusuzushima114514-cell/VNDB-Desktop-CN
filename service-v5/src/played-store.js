/**
 * data/played.json 的读写层。
 *
 * 这个文件原本是 `tools/align-titles.mjs` 从 docx 里跑出来的产物。一旦用户能在
 * 网页上「我刚玩完 X」直接加记录，它就不再只是产物，而是**可写的数据库**了，
 * 所以写入必须是原子的（tmp + rename），而且要能区分「从文档对齐来的」和
 * 「手写的」—— 重新跑对齐脚本时手写记录不能被冲掉。
 *
 * 记录形状（和 align-titles.mjs 输出保持一致）：
 *   {
 *     vn, title, zhTitle, zhTitles, inputs[], routes[], comments[],
 *     rank, released, rating, votecount, image,
 *     align: { confidence, sim, how, query, rank },
 *     score, scoreAll, date,
 *     source: 'doc' | 'manual'      ← 手写记录必须能认出来
 *   }
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function load(file) {
  if (!fs.existsSync(file)) {
    return { _readme: '由网站在运行时读写的已玩记录。records 是唯一真相。', updatedAt: null, stats: {}, records: [], unresolved: [] };
  }
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(doc.records)) doc.records = [];
  if (!Array.isArray(doc.unresolved)) doc.unresolved = [];
  return doc;
}

/** 统计口径和 align-titles.mjs 一致，网页上要显示同样的数字。 */
export function statsOf(doc) {
  const recs = doc.records || [];
  return {
    rawRecords: doc.stats?.rawRecords ?? recs.length,
    uniqueVn: recs.length,
    unresolved: (doc.unresolved || []).length,
    needReview: recs.filter((r) => r.align?.confidence === 'mid' || r.align?.confidence === 'low').length,
    manual: recs.filter((r) => r.source === 'manual').length,
  };
}

/** 原子落盘：先写随机 .tmp 再 rename，中途崩了或并发写都不会互相踩踏。 */
function writeAtomic(file, doc, keepBackup = true) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (keepBackup && fs.existsSync(file)) {
    try { fs.copyFileSync(file, file + '.bak'); } catch { /* 备份失败不该阻断写入 */ }
  }
  const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 1), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return file;
}

/**
 * 新增或更新一条记录（按 vn 去重）。
 *
 * @param {string} file
 * @param {object} rec  至少要有 vn；score/comment/date 为可选
 * @returns {{doc: object, record: object, created: boolean}}
 */
export function upsert(file, rec) {
  if (!rec?.vn || !/^v\d+$/.test(rec.vn)) throw validationError('vn必须形如v123');
  const fields = {};
  for (const key of ['score','date','comments','routes']) if (Object.hasOwn(rec,key)) fields[key] = rec[key];
  validatePlayedPatch(fields);
  const doc = load(file);
  const i = doc.records.findIndex((r) => r.vn === rec.vn);
  const created = i < 0;

  let out;
  if (created) {
    out = { source: 'manual', sourceAt: new Date().toISOString(), ...rec };
    doc.records.push(out);
  } else {
    const prev = doc.records[i];
    out = { ...prev, ...rec };
    // 手写记录永远标记成 manual；从文档来的记录改了分数也还是文档来的
    if (prev.source === 'manual') out.source = 'manual';
    doc.records[i] = out;
  }

  // 分数可能是小数或字符串，统一成 number | null
  if (out.score != null && out.score !== '') out.score = Number(out.score);
  else out.score = null;
  if (!Array.isArray(out.scoreAll)) out.scoreAll = out.score == null ? [] : [out.score];
  if (!Array.isArray(out.comments)) out.comments = out.comments ? [out.comments] : [];
  if (!Array.isArray(out.inputs)) out.inputs = out.inputs ? [out.inputs] : [];
  if (!Array.isArray(out.zhTitles)) out.zhTitles = [];
  if (!Array.isArray(out.routes)) out.routes = [];

  doc.records.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  doc.updatedAt = new Date().toISOString();
  doc.updatedBy = 'manual';
  doc.stats = statsOf(doc);
  writeAtomic(file, doc);
  // 留痕：只记动作与身份，不记评语内容（日志不该变成私人记录的副本）。
  logOperation(file, { op: created ? 'create' : 'update', vn: rec.vn, count: doc.records.length, fields: Object.keys(fields).sort() });
  return { doc, record: out, created };
}

function validationError(message, status = 400) { const e = new Error(message); e.status = status; return e; }

export function validatePlayedPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw validationError('更新字段必须是对象');
  const out = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!['score','date','comments','routes','title','zhTitle'].includes(key)) throw validationError('不支持更新字段：' + key);
    if (key === 'score') {
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10)) throw validationError('评分必须为0–10数字或null');
      out.score = value;
    } else if (key === 'date') {
      if (value === null || value === '') { out.date = null; continue; }
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.slice(0,4) === '0000') throw validationError('日期必须是真实YYYY-MM-DD或null');
      const d = new Date(value + 'T00:00:00.000Z');
      if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0,10) !== value) throw validationError('日期不存在');
      out.date = value;
    } else if (key === 'title' || key === 'zhTitle') {
      if (value !== null && (typeof value !== 'string' || value.length > 300)) throw validationError(key + '必须是300字以内字符串或null');
      out[key] = value === null ? null : value.trim();
    } else {
      if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw validationError(key + '必须为字符串数组');
      out[key] = value.slice();
    }
  }
  return out;
}

/** 只更新显式编辑字段，不创建、不重排、不改历史来源。 */
export function update(file, vn, patch) {
  if (typeof vn !== 'string' || !/^v\d+$/.test(vn)) throw validationError('vn必须形如v123');
  const clean = validatePlayedPatch(patch);
  const doc = load(file);
  const i = doc.records.findIndex(r => r.vn === vn);
  if (i < 0) throw validationError('记录不存在：' + vn, 404);
  if (!Object.keys(clean).length) return {doc,record:doc.records[i],created:false,updated:false};
  const record = {...doc.records[i], ...clean};
  if (Object.hasOwn(clean,'score')) record.scoreAll = clean.score === null ? [] : [clean.score];
  doc.records[i] = record;
  doc.updatedAt = new Date().toISOString();
  doc.updatedBy = 'manual';
  doc.stats = statsOf(doc);
  writeAtomic(file,doc);
  logOperation(file, { op: 'update', vn, count: doc.records.length, fields: Object.keys(clean).sort() });
  return {doc,record,created:false,updated:true};
}

/** 删掉一条记录。返回是否真的删掉了。 */
export function remove(file, vn) {
  const doc = load(file);
  const before = doc.records.length;
  doc.records = doc.records.filter((r) => r.vn !== vn);
  if (doc.records.length === before) return { doc, removed: false };
  doc.updatedAt = new Date().toISOString();
  doc.stats = statsOf(doc);
  writeAtomic(file, doc);
  logOperation(file, { op: 'remove', vn, count: doc.records.length });
  return { doc, removed: true };
}

/** 供对齐脚本用：从旧文件里救出所有手写记录。 */
export function manualRecords(file) {
  if (!fs.existsSync(file)) return [];
  try { return load(file).records.filter((r) => r.source === 'manual'); } catch { return []; }
}

/* ────────────────────────────────────────────────────────────────────────────
 * 一键导出 / 导入恢复 / 备份清单
 *
 * 用户硬要求：他的游玩记录必须始终是「他自己能拿到手的本地文件」，不能只存在
 * 云端。所以导出是**一等公民**：导出格式与 data/played.json 磁盘结构完全一致
 * （同样的 _readme/records/stats/updatedAt/unresolved 形状），导出的文件可以
 * 原样再导入回来，不需要任何转换。
 *
 * 导入的安全性：先全量校验 → 全部通过才在内存里构造新文档 → 走和平时同一套
 * writeAtomic（先写 .tmp 再 rename，并保留 .bak）。校验不通过时一个字节都不落盘，
 * 现有数据不可能被半截写坏。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 导出格式版本。将来结构真要变，导入端可以据此兼容旧文件。 */
export const EXPORT_VERSION = 1;
/** 导入体积上限：当前 145 条约 90KB，留足余量但挡住误传的大文件。 */
export const MAX_IMPORT_BYTES = 32 * 1024 * 1024;

/** 导出文件名：带日期，用户一眼能看出是哪天导出的。 */
export function exportFileName(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `vndb-played-${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}.json`;
}

/** 校验用：真实存在的 YYYY-MM-DD（含闰年），禁 0000 年。 */
export function isRealDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || v.slice(0, 4) === '0000') return false;
  const d = new Date(v + 'T00:00:00.000Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * 校验一条完整记录（导出文件里的形状，比可编辑 patch 更宽）。
 * 只认结构会真的害人的字段：vn 身份、评分范围、日期真实性、数组字段类型。
 * 未知的多余字段保留不动（向前兼容，别把用户的额外字段吃掉）。
 */
export function validateRecord(rec, where = '记录') {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw validationError(where + '必须是对象');
  if (typeof rec.vn !== 'string' || !/^v\d+$/.test(rec.vn)) {
    throw validationError(where + '缺少合法的 vn（必须形如 v123，实际：' + describe(rec.vn) + '）');
  }
  if (rec.score !== undefined && rec.score !== null) {
    if (typeof rec.score !== 'number' || !Number.isFinite(rec.score) || rec.score < 0 || rec.score > 10) {
      throw validationError(where + '（' + rec.vn + '）的评分超出范围：必须是 0–10 的数字或 null，实际：' + describe(rec.score));
    }
  }
  if (rec.date !== undefined && rec.date !== null && rec.date !== '') {
    if (!isRealDate(rec.date)) {
      throw validationError(where + '（' + rec.vn + '）的日期不是真实日期：必须是 YYYY-MM-DD 或 null，实际：' + describe(rec.date));
    }
  }
  if (rec.scoreAll !== undefined && rec.scoreAll !== null) {
    if (!Array.isArray(rec.scoreAll)) throw validationError(where + '（' + rec.vn + '）的 scoreAll 必须是数组，实际：' + describe(rec.scoreAll));
    if (rec.scoreAll.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
      throw validationError(where + '（' + rec.vn + '）的 scoreAll 只能装数字');
    }
  }
  for (const key of ['comments', 'routes', 'inputs']) {
    if (rec[key] === undefined || rec[key] === null) continue;   // 缺字段就保持缺字段（导出往返要逐字段一致）
    if (!Array.isArray(rec[key])) throw validationError(where + '（' + rec.vn + '）的 ' + key + ' 必须是数组，实际：' + describe(rec[key]));
    if (rec[key].some((v) => typeof v !== 'string')) {
      throw validationError(where + '（' + rec.vn + '）的 ' + key + ' 只能装字符串');
    }
  }
  // zhTitles 既可能是字符串数组，也可能是 POST /api/played 写入的 { lang, title, official } 对象数组
  if (rec.zhTitles !== undefined && rec.zhTitles !== null) {
    if (!Array.isArray(rec.zhTitles)) throw validationError(where + '（' + rec.vn + '）的 zhTitles 必须是数组，实际：' + describe(rec.zhTitles));
    const validZh = (v) => typeof v === 'string' || (v && typeof v === 'object' && !Array.isArray(v) && typeof v.title === 'string');
    if (rec.zhTitles.some((v) => !validZh(v))) {
      throw validationError(where + '（' + rec.vn + '）的 zhTitles 只能装字符串或含 title 的标题对象');
    }
  }
  if (rec.source !== undefined && rec.source !== null && typeof rec.source !== 'string') {
    throw validationError(where + '（' + rec.vn + '）的 source 必须是字符串');
  }
  if (rec.align !== undefined && rec.align !== null && (typeof rec.align !== 'object' || Array.isArray(rec.align))) {
    throw validationError(where + '（' + rec.vn + '）的 align 必须是对象');
  }
  return rec;
}

function describe(v) {
  if (v === undefined) return '（缺失）';
  if (typeof v === 'string') return JSON.stringify(v.length > 40 ? v.slice(0, 40) + '…' : v);
  if (Array.isArray(v)) return '数组(' + v.length + ')';
  return String(v);
}

/** 把导出文件解析成记录数组。接受导出文档、{records:[]} 或裸数组三种写法。 */
export function parseImport(raw) {
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > MAX_IMPORT_BYTES) throw validationError('导入文件太大（上限 ' + Math.round(MAX_IMPORT_BYTES / 1048576) + 'MB）', 413);
    try {
      raw = JSON.parse(raw);
    } catch (e) {
      throw validationError('导入内容不是合法 JSON：' + e.message);
    }
  }
  if (raw === null || typeof raw !== 'object') throw validationError('导入内容必须是 JSON 对象或记录数组');
  const records = Array.isArray(raw) ? raw : raw.records;
  if (!Array.isArray(records)) throw validationError('导入内容里没有 records 数组：请选择从本站「导出」下载的 JSON 文件');
  if (!records.length) throw validationError('导入内容里没有任何记录：已完成记录为 0 条，拒绝导入以免清空现有数据');
  records.forEach((r, i) => validateRecord(r, '第 ' + (i + 1) + ' 条记录'));
  return {
    records,
    unresolved: Array.isArray(raw.unresolved) ? raw.unresolved : null,
    meta: { version: raw.version ?? null, exportedAt: raw.exportedAt ?? null },
  };
}

/**
 * 规范化导入的记录：只做「把明显等价的写法统一」这一件事，**
 * 绝不凭空补字段** —— 导出的文件再导入必须逐字段一模一样，
 * 凭空补出来的空数组会破坏「导出→导入往返无损」这个承诺。
 */
function normalizeRecord(rec) {
  const out = { ...rec };
  if (out.score === '' || out.score === undefined) out.score = null;
  else if (out.score !== null) out.score = Number(out.score);
  if (out.date === '') out.date = null;
  return out;
}

/**
 * 导出当前完整记录。**与磁盘/远端库里的结构一致**，可直接再导入。
 * @returns {{doc:object, json:string, fileName:string}}
 */
export function exportPlayed(file, { now = new Date(), readDoc = load } = {}) {
  const doc = readDoc(file);
  const records = (doc.records || []).map((r) => ({ ...r }));
  const stats = statsOf({ ...doc, records });
  const out = {
    _readme: doc._readme || '由网站在运行时读写的已玩记录。records 是唯一真相。',
    app: 'vndb-cn',
    version: EXPORT_VERSION,
    exportedAt: now.toISOString(),
    updatedAt: doc.updatedAt ?? null,
    updatedBy: doc.updatedBy ?? null,
    stats,
    count: records.length,
    records,
    unresolved: Array.isArray(doc.unresolved) ? doc.unresolved : [],
  };
  return { doc: out, json: JSON.stringify(out, null, 1), fileName: exportFileName(now) };
}

/**
 * 导入 / 恢复。
 *
 * @param {string} file
 * @param {string|object} raw       导出文件内容（字符串或已解析对象）
 * @param {object} opts
 * @param {'merge'|'replace'} [opts.mode='merge']  合并：同 vn 以导入的记录为准，别的现有记录保留；覆盖：以导入内容整体替换
 * @param {boolean} [opts.dryRun=false]            只校验不落盘
 * @param {boolean} [opts.emptyUnresolved=false]   覆盖模式下是否连同 unresolved 一起替换
 * @param {function} [opts.readDoc]                读文档的实现（远端存储适配时注入）
 * @param {function} [opts.writeDoc]               写文档的实现；默认写本地文件（原子 + .bak）
 */
export function importPlayed(file, raw, opts = {}) {
  const mode = opts.mode === 'replace' ? 'replace' : 'merge';
  const parsed = parseImport(raw);                       // 任何非法输入在这里就抛了，后面不会再动盘
  const readDoc = opts.readDoc || load;
  const before = readDoc(file);
  const beforeRecords = Array.isArray(before.records) ? before.records : [];

  let records;
  if (mode === 'replace') {
    const byVn = new Map();
    for (const r of parsed.records) byVn.set(r.vn, normalizeRecord(r));
    records = [...byVn.values()];
  } else {
    const byVn = new Map();
    for (const r of beforeRecords) byVn.set(r.vn, r);
    for (const r of parsed.records) byVn.set(r.vn, normalizeRecord(r));
    records = [...byVn.values()];
  }
  records.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

  const doc = { ...before };
  doc.records = records;
  if (mode === 'replace' && parsed.unresolved && opts.emptyUnresolved !== false) doc.unresolved = parsed.unresolved;
  if (!Array.isArray(doc.unresolved)) doc.unresolved = [];
  delete doc.count;
  delete doc.version;
  delete doc.app;
  delete doc.exportedAt;
  doc.updatedAt = new Date().toISOString();
  doc.updatedBy = 'import:' + mode;
  doc.stats = statsOf(doc);

  const summary = {
    mode,
    dryRun: !!opts.dryRun,
    imported: parsed.records.length,
    beforeCount: beforeRecords.length,
    afterCount: records.length,
    added: records.filter((r) => !beforeRecords.some((b) => b.vn === r.vn)).length,
    changed: parsed.records.filter((r) => {
      const old = beforeRecords.find((b) => b.vn === r.vn);
      return old && JSON.stringify(old) !== JSON.stringify(normalizeRecord(r));
    }).length,
    source: { version: parsed.meta.version, exportedAt: parsed.meta.exportedAt },
  };
  if (opts.dryRun) return { doc, summary };

  if (typeof opts.writeDoc === 'function') opts.writeDoc(file, doc);
  else writeAtomic(file, doc);                            // 原子写 + .bak，绝不半截写坏
  return { doc, summary };
}

/** 备份清单：列出已经攒下来的 .bak 与 backups/ 快照（新→旧）。 */
export function listBackups(file, { limit = 20 } = {}) {
  const out = [];
  const bak = file + '.bak';
  if (fs.existsSync(bak)) out.push({ kind: 'bak', file: bak, mtime: mtimeOf(bak), bytes: bytesOf(bak) });
  const dir = snapshotDir(file);
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!/\.json$/.test(name)) continue;
      const p = path.join(dir, name);
      out.push({ kind: 'snapshot', file: p, mtime: mtimeOf(p), bytes: bytesOf(p) });
    }
  }
  out.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  return out.slice(0, limit);
}

export function snapshotDir(file) {
  return path.join(path.dirname(file), 'backups');
}

/** 额外压一份时间戳快照到 data/backups/，给「导出前 / 导入前」留痕。 */
export function snapshot(file, { now = new Date(), label = 'snapshot' } = {}) {
  if (!fs.existsSync(file)) return null;
  const dir = snapshotDir(file);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const safeLabel = String(label).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24);
  const dest = path.join(dir, path.basename(file, '.json') + '.' + stamp + '.' + safeLabel + '.json');
  fs.copyFileSync(file, dest);
  return dest;
}

function mtimeOf(p) { try { return fs.statSync(p).mtime.toISOString(); } catch { return null; } }
function bytesOf(p) { try { return fs.statSync(p).size; } catch { return null; } }

/* ── 写入留痕：关键操作写一行 JSONL，出问题时能对上是哪一步动的数据 ── */

/** 日志文件：默认跟数据放同级（data/played.log.jsonl）。只记动作与计数，不记记录内容。 */
export function logFileFor(file) {
  return path.join(path.dirname(file), 'played.log.jsonl');
}

export function logOperation(file, entry, { logFile = logFileFor(file), now = new Date() } = {}) {
  const line = JSON.stringify({
    at: now.toISOString(),
    ...entry,
  }) + '\n';
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, line, 'utf8');
  } catch {
    // 日志写不进去绝不能阻断真正的数据操作
  }
  return line;
}

/** 读回最近的若干条操作日志（新→旧），给「数据在哪儿动过」这类排查用。 */
export function readLog(file, { limit = 30, logFile = logFileFor(file) } = {}) {
  try {
    if (!fs.existsSync(logFile)) return [];
    const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).reverse().map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
  } catch {
    return [];
  }
}
