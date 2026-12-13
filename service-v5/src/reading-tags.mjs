// Native-only tag vocabulary. It is keyed by VNDB ID, never by a machine translation.
import fs from 'node:fs';

const isId = value => typeof value === 'string' && /^g\d+$/u.test(value);
const text = value => typeof value === 'string' ? value.trim() : '';
const norm = value => text(value).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
const folded = value => norm(value).replace(/[\p{White_Space}\p{Punctuation}]/gu, '');
const read = file => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; }
  catch { return {}; } // Missing vocabulary leaves the VNDB names intact.
};

// Build once from the shipped public snapshot and reviewed overrides. Only carry over
// useful legacy names with exactly one canonical owner; ambiguous names need explicit IDs.
export function buildTagLabels(snapshot, legacy, reviewed) {
  const byName = new Map();
  for (const [id, row] of Object.entries(snapshot)) {
    const name = norm(row.name);
    byName.set(name, byName.has(name) ? null : id);
  }
  const labels = Object.create(null);
  for (const [en, zh] of Object.entries(legacy || {})) {
    const id = byName.get(norm(en));
    if (isId(id) && !en.startsWith('_') && /\p{Script=Han}/u.test(text(zh))) {
      labels[id] = { original: snapshot[id].name, name: text(zh) };
    }
  }
  const seen = new Set();
  for (const [index, line] of reviewed.split(/\r?\n/u).entries()) {
    if (!line.trim() || line.startsWith('#')) continue;
    const parts = line.split('|').map(text);
    const [id, original, name, definition = '', aliases = ''] = parts;
    if (parts.length > 5 || !isId(id) || seen.has(id) || !name || !original || snapshot[id]?.name !== original) {
      throw Error(`Bad reviewed tag at line ${index + 1}: ${id} ${original} (VNDB snapshot: ${snapshot[id]?.name})`);
    }
    seen.add(id);
    labels[id] = { original, name, ...(definition && { definition }),
      ...(aliases && { aliases: [...new Set(aliases.split(';').map(text).filter(Boolean))] }) };
  }
  return labels;
}

export class ReadingTags {
  constructor({ tagsFile, tagLabelsFile } = {}) {
    this.snapshot = read(tagsFile);
    this.labels = read(tagLabelsFile);
    this.index = [];
    for (const [id, entry] of Object.entries(this.labels)) {
      const row = this.snapshot[id];
      if (!isId(id) || !row || !text(entry?.name) || norm(entry.original) !== norm(row.name)) continue;
      this.index.push({ id, row, name: entry.name,
        keys: [entry.name, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].map(folded).filter(Boolean) });
    }
    this.collator = new Intl.Collator('zh-CN', { numeric: true });
  }

  project(id, original) {
    const entry = this.labels[id];
    const source = text(original);
    if (isId(id) && text(entry?.name) && source && norm(entry.original) === norm(source)) {
      return { name: entry.name, nameSource: 'glossary', definition: text(entry.definition) || null };
    }
    return { name: source || id, nameSource: 'original', definition: null };
  }

  dimension(dim, original) {
    if (typeof dim !== 'string' || !dim.startsWith('t:') || !isId(dim.slice(2))) return original;
    const id = dim.slice(2);
    return this.project(id, original && original !== id ? original : this.snapshot[id]?.name || id).name;
  }

  // Only Chinese label/alias searches use the local index. English searches, exact
  // IDs and uncategorized browsing retain the existing live Kana path. The snapshot
  // supplies counts for Chinese results; opening a tag still fetches the live record.
  lookup(query, { category, sort, reverse, page, results }) {
    if (!/\p{Script=Han}/u.test(query)) return null;
    const key = folded(query);
    const matches = key ? this.index.filter(x => (!category || category === x.row.cat) && x.keys.some(alias => alias.includes(key))) : [];
    matches.sort((a, b) => {
      const cmp = sort === 'name' ? this.collator.compare(a.name, b.name) : (a.row.count || 0) - (b.row.count || 0);
      return (reverse ? -cmp : cmp) || Number(a.id.slice(1)) - Number(b.id.slice(1));
    });
    const start = (page - 1) * results;
    return { count: matches.length, more: start + results < matches.length,
      rows: matches.slice(start, start + results).map(({ id, row }) => ({ id, name: row.name, category: row.cat, vn_count: row.count })) };
  }
}

export function tagNameFilter(query) {
  return isId(query.toLowerCase()) ? ['id', '=', query.toLowerCase()] : ['search', '=', query];
}
