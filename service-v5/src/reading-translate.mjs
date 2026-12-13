// Only public VNDB detail excerpts enter this native-only scheduler.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const VERSION = 2;
const MAX_TEXT = 12000;
export const MAX_EXCERPT_UNITS = 96; // Excerpt budget, not the provider's per-request limit.
const DEFAULT_BATCH_SIZE = 24;
const UNIT_BYTES = 445; // singleton services limit bytes, not UTF-16 units
const NAME_MARKER_SLOTS = 90; // Reuse this range at protected-run boundaries, never within a unit.
const MAX_CACHE_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 1200;
const MAX_TICKETS = 96;
const FAILED_MS = 12_000;
const TICKET_MS = 20 * 60_000;
const FOREGROUND_MS = 45_000;
const STRUCTURE = /\[(\/?)(spoiler|quote|code|url|b|i|u|s)(?:=([^\]\r\n]{0,4096}))?\]|\[[^\[\]\r\n]{0,140}\]|\r\n|\r|\n|https?:\/\/[^\s<>\[\]"“”]+|[\[\]]/giu;
const LETTER = /\p{L}/u;
const HAN = /\p{Script=Han}/u;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LATIN = /\p{Script=Latin}/u;
const ENGLISH_HINT = /\b(?:the|a|an|is|are|was|were|and|but|with|from|of|upon|their|your|my|this|those|who|where|what|she|they|you|her|his|into|when|before|after|not)\b/gi;
const WARNING = /MYMEMORY WARNING|QUERY LENGTH LIMIT|ALL AVAILABLE FREE TRANSLATIONS|NO QUERY SPECIFIED|INVALID LANGUAGE|(?:翻译失败|请求过于频繁|使用额度已用完|翻译服务不可用|未能翻译)(?:[。！!\s]|$)/i;
const MARKER = /VNDBKEEP\d{2}X/gi;
const FALLBACK_MARKER = /VNDBSPLIT\d{2}X/gi;
const fallbackBoundary = index => 'VNDBSPLIT' + String(index).padStart(2, '0') + 'X';
export const FALLBACK_BOUNDARY_BYTES = Buffer.byteLength('\n' + fallbackBoundary(1) + '\n');

// Existing fallback endpoints accept one string at a time. Pack small public
// slots into that string without weakening per-slot checks or guessing alignment.
export async function sendPackedFallback(send, units, language) {
  const packet = units.map((unit, i) => i ? '\n' + fallbackBoundary(i) + '\n' + unit : unit).join('');
  const reply = await send([packet], language);
  if (!Array.isArray(reply) || reply.length !== 1 || typeof reply[0] !== 'string') return [];
  const value = reply[0];
  const boundaries = [...value.matchAll(FALLBACK_MARKER)];
  if (boundaries.length !== units.length - 1 || boundaries.some((match, i) => match[0] !== fallbackBoundary(i + 1))) return units.map(() => null);
  return value.split(FALLBACK_MARKER).map(part => part.trim());
}

const BAD_OUTPUT = /[\[\]\r\n]|<\/?[a-z][^>]*>|(?:https?|ftp|file):\/\/|(?:javascript|data):|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u2028-\u202e\u2066-\u2069\ufffd]/i;
const fromLanguage = value => ['en', 'ja', 'zh'].includes(value) ? value : 'auto';
const escapeRx = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function immutableParts(text, { translateSpoilers = false } = {}) {
  const pieces = [], frames = [];
  let cursor = 0;
  const pushText = end => {
    if (end > cursor) pieces.push({ text: text.slice(cursor, end), keep: frames.some(f => f.opaque) });
  };
  // Use the same VNDB token grammar and spoiler barriers as WPF. Hidden material,
  // code and raw URLs never leave the process on native public APIs; when user's own
  // external AI is active, spoiler prose can be translated while preserving [spoiler] tags.
  for (const match of text.matchAll(STRUCTURE)) {
    pushText(match.index);
    pieces.push({ text: match[0], keep: true });
    cursor = match.index + match[0].length;
    if (!match[2]) continue;
    const name = match[2].toLowerCase();
    if (!match[1]) {
      if (frames.length >= 47) return null;
      frames.push({ name, opaque: (!translateSpoilers && name === 'spoiler') || name === 'code' || (name === 'url' && match[3] == null) });
    } else {
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i].name === name) { frames.length = i; break; }
        if (frames[i].name === 'spoiler') break;
      }
    }
  }
  pushText(text.length);
  return pieces;
}

function splitBytes(text, max) {
  const result = [];
  let start = 0, index = 0, bytes = 0, sentence = 0, word = 0;
  while (index < text.length) {
    const possible = text[index] === 'V' ? text.slice(index, index + 11) : '';
    const char = /^VNDBKEEP\d{2}X$/u.test(possible) ? possible : String.fromCodePoint(text.codePointAt(index));
    const next = Buffer.byteLength(char);
    if (bytes + next > max) {
      const end = sentence - start >= (index - start) / 2 ? sentence : word - start >= (index - start) / 2 ? word : index;
      result.push(text.slice(start, end));
      start = index = end; bytes = sentence = word = 0;
      continue;
    }
    index += char.length;
    bytes += next;
    if (/[。！？!?；;]/u.test(char) || (char === '.' && /\s/u.test(text[index] || ''))) sentence = index;
    if (/\s/u.test(char)) word = index;
  }
  if (start < text.length) result.push(text.slice(start));
  return result;
}

function protectNames(names) {
  return [...new Set((Array.isArray(names) ? names : []).filter(v => typeof v === 'string').map(v => v.trim())
    .filter(v => v.length >= 2 && v.length <= 120 && LETTER.test(v) && !BAD_OUTPUT.test(v)))].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).slice(0, 32);
}

function protectParts(text, names) {
  if (!names.length) return [{ masked: text, tokens: [] }];
  const parts = [];
  let masked = '', tokens = [], cursor = 0;
  const pattern = names.map(v => (/^[\p{Script=Latin}\d]/u.test(v) ? '(?<![\\p{Script=Latin}\\p{N}])' : '') +
    escapeRx(v) + (/[\p{Script=Latin}\d]$/u.test(v) ? '(?![\\p{Script=Latin}\\p{N}])' : '')).join('|');
  for (const match of text.matchAll(new RegExp(pattern, 'gu'))) {
    const [name] = match;
    masked += text.slice(cursor, match.index);
    if (tokens.length >= NAME_MARKER_SLOTS) {
      // Finish this run before reusing marker keys. No translation unit can cross the boundary.
      parts.push({ masked, tokens });
      masked = '';
      tokens = [];
    }
    const key = 'VNDBKEEP' + String(tokens.length).padStart(2, '0') + 'X';
    tokens.push({ key, name });
    masked += key;
    cursor = match.index + name.length;
  }
  parts.push({ masked: masked + text.slice(cursor), tokens });
  return parts;
}

function sourceLanguage(sample) {
  // Work language (olang) is not the language of the contributor-written synopsis.
  // Send ambiguous or mixed-language prose to an auto-detecting provider, never
  // to the English/Japanese-only fallback on the strength of one name or token.
  const letters = [...sample].filter(c => LETTER.test(c));
  const latin = letters.filter(c => LATIN.test(c)).length;
  const kana = letters.filter(c => KANA.test(c)).length;
  if (kana >= 3 && kana * 2 >= latin) return 'ja';
  const hints = new Set([...sample.matchAll(ENGLISH_HINT)].map(m => m[0].toLowerCase()));
  if (kana <= 1 && latin >= letters.length * .85 && hints.size >= 2 &&
      [...hints].some(hint => !['a', 'an', 'in', 'is', 'of', 'my'].includes(hint))) return 'en';
  return 'auto';
}

function alreadyChinese(sample) {
  if (KANA.test(sample)) return false;
  const letters = [...sample].filter(c => LETTER.test(c));
  const han = letters.filter(c => HAN.test(c)).length;
  // Do not declare pure kanji names/short fragments Chinese, or skip a mixed
  // excerpt that has a substantial non-Chinese paragraph.
  return han >= 6 && han >= letters.length * .90 && /[这這们們为為与與将將该該於于把吗嗎让讓]/u.test(sample);
}

export function planExcerpt(text, suppliedNames = [], from = 'auto', { translateSpoilers = false } = {}) {
  const names = protectNames(suppliedNames);
  from = fromLanguage(from);
  if (typeof text !== 'string' || !text.trim()) return { names, state: 'original' };
  if (text.length > MAX_TEXT) return { names, state: 'original', reason: 'size-limit' };
  if (/VNDB(?:KEEP|SPLIT)\d{2}X/i.test(text)) return { names, state: 'original', reason: 'unsupported' };
  const parts = immutableParts(text, { translateSpoilers })?.flatMap(p => p.keep ? [p] : protectParts(p.text, names));
  if (!parts) return { names, state: 'original', reason: 'unsupported' };
  const plain = parts.filter(p => !p.keep).map(p => p.masked.replace(MARKER, '')).join(' ');
  const language = from === 'auto' ? sourceLanguage(plain) : from;
  if (!LETTER.test(plain) || from === 'zh' || (from === 'auto' && alreadyChinese(plain))) return { names, language, state: 'original', reason: 'preserved' };
  const recipe = [], units = [];
  for (const part of parts) {
    if (part.keep) { recipe.push(part.text); continue; }
    for (const chunk of splitBytes(part.masked, UNIT_BYTES)) {
      const [, leading, core, trailing] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(chunk);
      const tokens = part.tokens.filter(t => core.includes(t.key));
      const unmask = val => val.replace(MARKER, key => tokens.find(t => t.key === key)?.name || key);
      const visible = core.replace(MARKER, '');
      if (!LETTER.test(visible) || (from === 'auto' && alreadyChinese(visible))) { recipe.push(unmask(chunk)); continue; }
      if (units.length >= MAX_EXCERPT_UNITS) return { names, language, state: 'original', reason: 'size-limit' };
      recipe.push(leading, units.length, trailing);
      units.push({ input: core, source: unmask(core), tokens });
    }
  }
  if (!units.length) return { names, language, state: 'original', reason: 'preserved' };
  return { names, language, state: 'pending', recipe, units };
}

const comparable = s => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export function validatedUnit(output, unit) {
  if (typeof output !== 'string') return null;
  const value = output.trim();
  if (!value || BAD_OUTPUT.test(value) || WARNING.test(value) || value.length > Math.max(90, unit.input.length * 4)) return null;
  const markers = [...value.matchAll(MARKER)].map(m => m[0]);
  if (markers.length !== unit.tokens.length || markers.some((marker, i) => marker !== unit.tokens[i].key)) return null;
  const prose = value.replace(MARKER, ''), input = comparable(unit.input.replace(MARKER, '')), outputText = comparable(prose);
  const han = [...prose].filter(c => HAN.test(c)).length;
  if (!han || input === outputText || (input.length >= 12 && outputText.includes(input))) return null;
  if ([...prose].filter(c => KANA.test(c)).length >= Math.max(4, han)) return null;
  return value.replace(MARKER, key => unit.tokens.find(t => t.key === key).name);
}

function assemble(plan, raw, original) {
  if (!Array.isArray(raw) || raw.length !== plan.units.length) return null;
  const units = plan.units.map((unit, i) => validatedUnit(raw[i], unit));
  if (units.some(value => value == null)) return null;
  const value = plan.recipe.map(part => typeof part === 'number' ? units[part] : part).join('');
  return value === original || value.length > MAX_TEXT * 2 ? null : value;
}

const keyFor = (text, names, from, translateSpoilers = false) => createHash('sha256').update(JSON.stringify(translateSpoilers ? [VERSION, text, names, from, 'sp'] : [VERSION, text, names, from])).digest('hex');

export class ReadingTranslator {
  constructor({ cacheFile, providers = [], clock = Date.now, translateSpoilers = null } = {}) {
    this.cacheFile = cacheFile;
    this.providers = providers;
    this.clock = clock;
    this.translateSpoilers = translateSpoilers;
    this.cache = new Map();
    this.byKey = new Map();
    this.tickets = new Map();
    this.pending = new Map();
    this.serial = 0;
    this.running = false;
    this.dirty = false;
    this.blocked = new Map();
    this.stats = { cacheHit: 0, translated: 0, enqueued: 0, failed: 0, apiCalls: 0 };
    if (cacheFile) try {
      if (fs.statSync(cacheFile).size > MAX_CACHE_BYTES) return;
      const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      // The on-disk snapshot is newest-first; Map eviction expects oldest-first.
      if (raw?.version === VERSION && raw.entries && !Array.isArray(raw.entries)) for (const [id, value] of Object.entries(raw.entries).slice(0, MAX_ENTRIES).reverse()) {
        if (/^[0-9a-f]{64}$/.test(id) && Array.isArray(value) && value.length <= MAX_EXCERPT_UNITS && value.every(v => typeof v === 'string' && v.length <= 1800)) this.cache.set(id, value);
      }
    } catch { /* clean cache miss */ }
  }

  forget(item) {
    this.tickets.delete(item.ticket);
    this.byKey.delete(item.id);
    this.pending.delete(item.id);
  }

  observe(text, protect = [], from = 'auto') {
    if (typeof text !== 'string' || !text.trim()) return { state: 'original' };
    if (text.length > MAX_TEXT) return { state: 'original', reason: 'size-limit' };
    const names = protectNames(protect);
    const sp = typeof this.translateSpoilers === 'function' ? Boolean(this.translateSpoilers()) : Boolean(this.translateSpoilers);
    const id = keyFor(text, names, fromLanguage(from), sp);
    let item = this.byKey.get(id);
    if (item && this.clock() - item.at > TICKET_MS && item !== this.active) { this.forget(item); item = null; }
    if (item) {
      if (item.state === 'pending') { item.order = ++this.serial; item.at = this.clock(); }
      return this.snapshot(item);
    }
    const plan = planExcerpt(text, names, from, { translateSpoilers: sp });
    if (plan.state === 'original') return { state: 'original', ...(plan.reason ? { reason: plan.reason } : {}) };
    const cached = this.cache.get(id);
    if (cached) {
      this.cache.delete(id);
      const value = assemble(plan, cached, text);
      if (value != null) {
        this.cache.set(id, cached);
        this.stats.cacheHit++;
        return { state: 'ready', value };
      }
      this.dirty = true;
    }
    if (this.tickets.size >= MAX_TICKETS) {
      const evict = [...this.tickets.values()].find(entry => entry !== this.active && entry.state !== 'pending') ||
        [...this.tickets.values()].filter(entry => entry !== this.active).sort((a, b) => a.order - b.order)[0];
      if (evict) this.forget(evict);
    }
    item = { id, ticket: randomBytes(16).toString('hex'), text, plan, state: 'pending', raw: Array(plan.units.length).fill(null), stage: 0, cursor: 0, stageCalls: 0 };
    this.byKey.set(id, item);
    this.tickets.set(item.ticket, item);
    this.queue(item);
    return this.snapshot(item);
  }

  queue(item) {
    item.at = this.clock();
    item.order = ++this.serial;
    this.pending.set(item.id, item);
    this.stats.enqueued++;
    if (!this.running) {
      this.running = true;
      setImmediate(() => { void this.run(); });
    }
  }

  snapshot(item) {
    if (item.state === 'ready') return { state: 'ready', value: item.value };
    return { state: item.state, ticket: item.ticket,
      ...(item.state === 'unavailable' ? { retryAfterMs: Math.max(0, item.retryAt - this.clock()) } : {}) };
  }

  lookup(ticket, retry = false) {
    const item = this.tickets.get(ticket);
    if (!item) return null;
    if (item !== this.active && this.clock() - item.at > TICKET_MS) { this.forget(item); return null; }
    if (retry && item.state === 'unavailable' && item.retryAt <= this.clock()) {
      item.state = 'pending';
      item.stage = item.cursor = item.stageCalls = 0;
      item.raw.fill(null);
      this.queue(item);
    } else if (retry && item.state === 'pending') {
      item.order = ++this.serial;
      item.at = this.clock();
    }
    return this.snapshot(item);
  }

  progress() {
    const queue = this.pending.size, active = this.active ? 1 : 0;
    return { queue, active, total: queue + active, draining: this.running, complete: !this.running,
      translated: this.stats.translated, enqueued: this.stats.enqueued, failed: this.stats.failed };
  }

  health() {
    return { cacheSize: this.cache.size, pendingQueue: this.pending.size, draining: this.running, stats: this.stats,
      blockedFor: Object.fromEntries([...this.blocked].filter(([, until]) => until > this.clock()).map(([name, until]) => [name, Math.ceil((until - this.clock()) / 1000)])) };
  }

  async run() {
    try {
      while (this.pending.size) {
        const item = [...this.pending.values()].reduce((chosen, entry) => chosen.order > entry.order ? chosen : entry);
        this.pending.delete(item.id);
        this.active = item;
        try {
          if (this.clock() - item.at > FOREGROUND_MS) this.failed(item);
          else await this.step(item);
        } catch { this.failed(item); }
        finally { this.active = null; }
        await new Promise(resolve => setImmediate(resolve));
      }
    } finally { this.running = false; }
  }

  failed(item) {
    item.state = 'unavailable';
    item.retryAt = this.clock() + FAILED_MS;
    this.stats.failed++;
  }

  clearProviderBlock(name) {
    if (name) this.blocked.delete(name);
    else this.blocked.clear();
  }

  clearCache() {
    const prevSize = this.cache.size;
    this.cache.clear();
    this.byKey.clear();
    this.tickets.clear();
    this.pending.clear();
    this.blocked.clear();
    this.dirty = false;
    if (this.cacheFile) {
      try { if (fs.existsSync(this.cacheFile)) fs.unlinkSync(this.cacheFile); } catch { /* ignore */ }
    }
    return prevSize;
  }

  async step(item) {
    const { units, language } = item.plan;
    const missing = item.raw.flatMap((value, i) => value == null ? [i] : []);
    const provider = this.providers[item.stage];
    if (!provider) { this.failed(item); return; }
    // One provider batch per scheduling turn; revisited/new detail may go next.
    let more = false;
    const enabled = !provider.enabled || provider.enabled();
    if (enabled && missing.length <= (provider.maxUnits || MAX_EXCERPT_UNITS) && (!provider.languages || provider.languages.includes(language)) && (this.blocked.get(provider.name) || 0) <= this.clock()) {
      const next = missing.filter(i => i >= item.cursor);
      const batches = [];
      let bytes = 0, batch = [];
      for (const i of next) {
        const count = Buffer.byteLength(units[i].input);
        if (batch.length && (batch.length >= (provider.batchSize || DEFAULT_BATCH_SIZE) || bytes + count + (provider.separatorBytes || 0) > (provider.batchBytes || Infinity))) {
          batches.push(batch); batch = []; bytes = 0;
        }
        bytes += count + (batch.length ? provider.separatorBytes || 0 : 0);
        batch.push(i);
      }
      if (batch.length) batches.push(batch);
      // Skip a fallback that cannot finish the missing slots within its per-work
      // request budget, rather than consuming a free quota on an inevitable partial.
      if (batches.length && item.stageCalls + batches.length <= (provider.maxCalls || Infinity)) try {
        batch = batches[0];
        item.stageCalls++;
        this.stats.apiCalls++;
        const values = await provider.send(batch.map(i => units[i].input), language);
        if (!Array.isArray(values) || values.length !== batch.length) throw Error('invalid translation response');
        let accepted = 0;
        batch.forEach((i, j) => { if (validatedUnit(values[j], units[i]) != null) { item.raw[i] = values[j].trim(); accepted++; } });
        // With no aligned fallback output at all, move on instead of repeating the failed format.
        more = batches.length > 1 && (!provider.requireProgress || accepted > 0);
        item.cursor = batch[batch.length - 1] + 1;
      } catch (error) {
        this.blocked.set(provider.name, this.clock() + Math.max(8_000, Math.min(24 * 3600_000, Number(error?.retryAfterMs) || 0)));
      }
    }
    if (item.raw.every(value => value != null)) {
      const value = assemble(item.plan, item.raw, item.text);
      if (value == null) { this.failed(item); return; }
      item.state = 'ready';
      item.value = value;
      this.cache.set(item.id, item.raw);
      while (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value);
      this.dirty = true;
      this.stats.translated++;
      return;
    }
    if (!more) { item.stage++; item.cursor = item.stageCalls = 0; }
    if (item.stage < this.providers.length) this.pending.set(item.id, item);
    else this.failed(item);
  }

  flush() {
    if (!this.cacheFile || !this.dirty) return;
    const temp = this.cacheFile + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const entries = Object.create(null);
      let remaining = MAX_CACHE_BYTES - 512;
      for (const [id, units] of [...this.cache].reverse()) {
        remaining -= Buffer.byteLength(JSON.stringify(units)) + 75;
        if (remaining < 0) break;
        entries[id] = units;
      }
      fs.writeFileSync(temp, JSON.stringify({ version: VERSION, entries }), { flag: 'wx' });
      fs.renameSync(temp, this.cacheFile);
      this.dirty = false;
    } catch { try { fs.unlinkSync(temp); } catch { /* no scratch file */ } }
  }
}
