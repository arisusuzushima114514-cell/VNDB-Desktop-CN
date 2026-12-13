// Native projection policy. Keep the shared DTO shapes and do not feed proper names to MT.
import fs from 'node:fs';
import { Localizer } from './localize.js';
import { ReadingTags } from './reading-tags.mjs';

const norm = value => (typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ').toLowerCase() : '');
const clean = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const language = entry => clean(entry?.lang)?.toLowerCase() || '';
const kanji = title => /\p{Script=Han}/u.test(title) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(title);
const primary = (titles, filter) => titles.filter(filter).sort((a, b) => Number(!!b.main) - Number(!!a.main) || Number(!!b.official) - Number(!!a.official))[0];
const chinese = titles => primary(titles, t => /^zh-hans(?:-|$)/u.test(language(t))) ||
  primary(titles, t => /^zh(?:-|$)/u.test(language(t)));

export class ReadingLocalizer extends Localizer {
  constructor(translator, { glossaryFile, catalogRow, tagsFile, tagLabelsFile } = {}) {
    // The web localizer still projects versions, classification inputs, credits and links.
    // Its broad text collector cannot touch either the machine cache or the network here.
    super({ translateCached: () => ({ map: new Map(), missing: [] }) });
    this.reading = translator;
    this.catalogRow = catalogRow || (() => null);
    this.tagLabelsFile = tagLabelsFile;
    this.tags = new ReadingTags({ tagsFile, tagLabelsFile });
    let raw = {};
    try { if (glossaryFile) raw = JSON.parse(fs.readFileSync(glossaryFile, 'utf8')); }
    catch { /* dim unknown terms to their original instead of guessing */ }
    this.glossary = Object.fromEntries(['traits', 'terms'].map(domain => [domain,
      new Map(Object.entries(raw[domain] || {}).filter(([k, v]) => !k.startsWith('_') && clean(v)).map(([k, v]) => [norm(k), v.trim()]))]));
  }

  reloadTags(tagsFile) {
    this.tags = new ReadingTags({ tagsFile, tagLabelsFile: this.tagLabelsFile });
  }

  label(domain, name) {
    const value = this.glossary[domain]?.get(norm(name));
    return { name: value || name, nameSource: value && value !== name ? 'glossary' : 'original' };
  }

  async titleOf(vn) {
    const titles = (Array.isArray(vn?.titles) ? vn.titles : []).filter(t => clean(t?.title));
    const nativeChinese = chinese(titles);
    const catalog = this.catalogRow(vn.id);
    const known = (Array.isArray(catalog?.zh) ? catalog.zh : [catalog?.zh]).map(clean).find(Boolean);
    const raw = clean(vn.title);
    const alt = clean(vn.alttitle);
    const originalLang = clean(vn.olang)?.toLowerCase();
    const mainOriginal = originalLang ? primary(titles, t => language(t) === originalLang) : undefined;
    const japan = primary(titles, t => language(t) === 'ja');
    // Prefer a Japanese-script source for a Japanese work, not a Japanese
    // localized title of a work originally written in English or another language.
    const japanese = (!originalLang || originalLang === 'ja') && japan && kanji(japan.title) ? clean(japan.title) : null;
    const original = clean(mainOriginal?.title) || clean(japanese) || raw || alt || clean(japan?.title) || vn.id;
    const display = clean(nativeChinese?.title) || known || japanese || original;
    return { display, original, translated: false, vndbTitle: raw,
      alttitle: alt || (raw !== original && raw !== display ? raw : null),
      romaji: clean(japan?.latin), zhHant: clean(primary(titles, t => /^zh-hant(?:-|$)/u.test(language(t)))?.title),
      zhNative: !!nativeChinese,
      titleSource: nativeChinese ? 'vndb-zh' : known ? 'catalog-zh' : japanese ? 'vndb-ja' : 'original' };
  }

  description(result, original, protect = []) {
    if (!clean(original)) return result;
    // The ticket identifies this public excerpt only. Library pages use it to update the
    // existing bindings without repeating a Kana query or waiting on another page's work.
    const translation = this.reading.observe(original, protect);
    result.description = translation.value || original;
    result.descriptionTranslation = translation;
    return result;
  }

  async vnDetail(vn) {
    const row = await super.vnDetail(vn);
    row.tags = row.tags.map(tag => ({ ...tag, ...this.tags.project(tag.id, tag.original) }));
    row.relations = await Promise.all(row.relations.map(async (relation, index) => {
      const variant = await this.titleOf(vn.relations[index]);
      return { ...relation, title: variant.display, original: variant.original };
    }));
    const names = [row.title.display, row.title.original, row.title.alttitle,
      ...row.developers.flatMap(d => [d.name, d.original]),
      ...(vn.va || []).flatMap(v => [v.character?.name, v.character?.original]),
      ...(Array.isArray(vn.aliases) ? vn.aliases : [])];
    return this.description(row, vn.description, names);
  }

  async producerList(items, { translateDescription = false } = {}) {
    const rows = await super.producerList(items);
    if (translateDescription) rows.forEach((row, i) => this.description(row, items[i].description, [row.name, row.original, ...row.aliases]));
    return rows;
  }

  async characterList(items, { translateDescription = false } = {}) {
    const rows = await super.characterList(items);
    if (translateDescription) rows.forEach((row, i) => this.description(row, items[i].description, [row.name, row.original, ...row.aliases]));
    return rows;
  }

  async tagList(items, { withDescription = false, translateDescription = false } = {}) {
    const rows = await super.tagList(items, { withDescription });
    return rows.map((row, i) => {
      const detail = { ...row, ...this.tags.project(row.id, row.original) };
      // Preserve the full definition verbatim when a curated summary is available.
      return withDescription && translateDescription && !detail.definition ? this.description(detail, items[i].description) : detail;
    });
  }

  async traitList(items, { withDescription = false, translateDescription = false } = {}) {
    const rows = await super.traitList(items, { withDescription });
    return rows.map((row, i) => {
      const detail = { ...row, ...this.label('traits', row.original), groupName: this.label('terms', row.groupName).name };
      return withDescription && translateDescription ? this.description(detail, items[i].description) : detail;
    });
  }
}
