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
  constructor(translator, { glossaryFile, catalogRow, tagsFile, tagLabelsFile, aiTranslator = null } = {}) {
    // The web localizer still projects versions, classification inputs, credits and links.
    // Its broad text collector cannot touch either the machine cache or the network here.
    super({ translateCached: () => ({ map: new Map(), missing: [] }) });
    this.reading = translator;
    this.ai = aiTranslator;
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

  #aiLookup(list, domain = 'term', { priority = false } = {}) {
    if (!this.ai || !this.ai.isFullTranslateEnabled() || !list.length) return new Map();
    return this.ai.lookupAndEnqueueTerms(list, { domain, priority }).map;
  }

  async vnList(items) {
    const rows = await super.vnList(items);
    if (!this.ai?.isFullTranslateEnabled()) return rows;
    const missingTitles = rows
      .filter(r => r.title && r.title.titleSource === 'original' && clean(r.title.display))
      .map(r => r.title.display);
    const tMap = this.#aiLookup(missingTitles, 'title', { priority: true });
    if (!tMap.size) return rows;
    return rows.map(r => {
      if (r.title?.titleSource === 'original' && tMap.has(r.title.display)) {
        return { ...r, title: { ...r.title, display: tMap.get(r.title.display), translated: true, titleSource: 'ai' } };
      }
      return r;
    });
  }

  async vnDetail(vn) {
    const row = await super.vnDetail(vn);
    row.tags = row.tags.map(tag => ({ ...tag, ...this.tags.project(tag.id, tag.original) }));
    row.relations = await Promise.all(row.relations.map(async (relation, index) => {
      const variant = await this.titleOf(vn.relations[index]);
      return { ...relation, title: variant.display, original: variant.original, titleSource: variant.titleSource };
    }));

    if (this.ai?.isFullTranslateEnabled()) {
      // 优先入队可见的无剧透标签 + 标题，剧透标签与备注次优先，全部 0ms 零阻塞
      const visibleTags = row.tags.filter(t => t.nameSource === 'original' && (t.spoiler || 0) === 0 && clean(t.original)).map(t => t.original);
      const spoilerTags = row.tags.filter(t => t.nameSource === 'original' && (t.spoiler || 0) > 0 && clean(t.original)).map(t => t.original);
      const untranslatedTitles = [];
      if (row.title?.titleSource === 'original' && clean(row.title.display)) untranslatedTitles.push(row.title.display);
      for (const r of row.relations) if (r.titleSource === 'original' && clean(r.title)) untranslatedTitles.push(r.title);
      const untranslatedNotes = [];
      for (const e of row.editions || []) if (clean(e.name)) untranslatedNotes.push(e.name);
      for (const g of row.staff || []) for (const s of g.list || []) if (clean(s.note)) untranslatedNotes.push(s.note);
      for (const v of row.va || []) if (clean(v.note)) untranslatedNotes.push(v.note);

      const visTagMap = this.#aiLookup(visibleTags, 'tag', { priority: true });
      const titleMap = this.#aiLookup(untranslatedTitles, 'title', { priority: true });
      const spTagMap = this.#aiLookup(spoilerTags, 'tag', { priority: false });
      const noteMap = this.#aiLookup(untranslatedNotes, 'note', { priority: false });

      if (visTagMap.size || spTagMap.size) {
        row.tags = row.tags.map(t => {
          if (t.nameSource !== 'original') return t;
          const hit = visTagMap.get(t.original) || spTagMap.get(t.original);
          return hit ? { ...t, name: hit, nameSource: 'ai' } : t;
        });
      }
      if (titleMap.size) {
        if (row.title?.titleSource === 'original' && titleMap.has(row.title.display)) {
          row.title = { ...row.title, display: titleMap.get(row.title.display), translated: true, titleSource: 'ai' };
        }
        row.relations = row.relations.map(r => (r.titleSource === 'original' && titleMap.has(r.title))
          ? { ...r, title: titleMap.get(r.title) }
          : r);
      }
      if (noteMap.size) {
        row.editions = (row.editions || []).map(e => noteMap.has(e.name) ? { ...e, name: noteMap.get(e.name) } : e);
        row.staff = (row.staff || []).map(g => ({
          ...g,
          list: (g.list || []).map(s => (s.note && noteMap.has(s.note)) ? { ...s, note: noteMap.get(s.note) } : s),
        }));
        row.va = (row.va || []).map(v => (v.note && noteMap.has(v.note)) ? { ...v, note: noteMap.get(v.note) } : v);
      }
    }

    const names = [row.title.display, row.title.original, row.title.alttitle,
      ...row.developers.flatMap(d => [d.name, d.original]),
      ...(vn.va || []).flatMap(v => [v.character?.name, v.character?.original]),
      ...(Array.isArray(vn.aliases) ? vn.aliases : [])];
    return this.description(row, vn.description, names);
  }

  async releaseList(items) {
    const rows = await super.releaseList(items);
    if (!this.ai?.isFullTranslateEnabled()) return rows;
    const titles = [];
    for (const r of rows) {
      if (clean(r.title?.display)) titles.push(r.title.display);
      for (const v of r.vns || []) if (clean(v.title?.display)) titles.push(v.title.display);
    }
    const tMap = this.#aiLookup(titles, 'title', { priority: false });
    if (!tMap.size) return rows;
    return rows.map(r => ({
      ...r,
      title: tMap.has(r.title?.display) ? { ...r.title, display: tMap.get(r.title.display), translated: true, titleSource: 'ai' } : r.title,
      vns: (r.vns || []).map(v => tMap.has(v.title?.display)
        ? { ...v, title: { ...v.title, display: tMap.get(v.title.display), translated: true, titleSource: 'ai' } }
        : v),
    }));
  }

  async producerList(items, { translateDescription = false } = {}) {
    const rows = await super.producerList(items);
    if (translateDescription) rows.forEach((row, i) => this.description(row, items[i].description, [row.name, row.original, ...row.aliases]));
    return rows;
  }

  async characterList(items, { translateDescription = false } = {}) {
    const rows = await super.characterList(items);
    if (this.ai?.isFullTranslateEnabled()) {
      const titles = [];
      for (const c of rows) for (const v of c.vns || []) if (clean(v.title?.display)) titles.push(v.title.display);
      const tMap = this.#aiLookup(titles, 'title', { priority: false });
      if (tMap.size) {
        for (const c of rows) {
          c.vns = (c.vns || []).map(v => tMap.has(v.title?.display)
            ? { ...v, title: { ...v.title, display: tMap.get(v.title.display), translated: true, titleSource: 'ai' } }
            : v);
        }
      }
    }
    if (translateDescription) rows.forEach((row, i) => this.description(row, items[i].description, [row.name, row.original, ...row.aliases]));
    return rows;
  }

  async tagList(items, { withDescription = false, translateDescription = false } = {}) {
    const rows = await super.tagList(items, { withDescription });
    const projected = rows.map(row => ({ ...row, ...this.tags.project(row.id, row.original) }));
    const aiOn = Boolean(this.ai?.isFullTranslateEnabled());
    if (aiOn) {
      const untranslated = projected.filter(d => d.nameSource === 'original' && clean(d.original)).map(d => d.original);
      const tagMap = this.#aiLookup(untranslated, 'tag', { priority: true });
      if (tagMap.size) {
        for (let i = 0; i < projected.length; i++) {
          if (projected[i].nameSource === 'original' && tagMap.has(projected[i].original)) {
            projected[i] = { ...projected[i], name: tagMap.get(projected[i].original), nameSource: 'ai' };
          }
        }
      }
    }
    return projected.map((detail, i) => {
      return withDescription && translateDescription && (aiOn || !detail.definition)
        ? this.description(detail, items[i].description)
        : detail;
    });
  }

  async traitList(items, { withDescription = false, translateDescription = false } = {}) {
    const rows = await super.traitList(items, { withDescription });
    const projected = rows.map(row => ({
      ...row,
      ...this.label('traits', row.original),
      groupName: this.label('terms', row.groupName).name,
    }));
    if (this.ai?.isFullTranslateEnabled()) {
      const terms = [];
      for (const d of projected) {
        if (d.nameSource === 'original' && clean(d.original)) terms.push(d.original);
        if (clean(d.groupName)) terms.push(d.groupName);
      }
      const trMap = this.#aiLookup(terms, 'trait', { priority: true });
      if (trMap.size) {
        for (let i = 0; i < projected.length; i++) {
          const d = projected[i];
          const nextName = (d.nameSource === 'original' && trMap.has(d.original)) ? trMap.get(d.original) : d.name;
          const nextGroup = (d.groupName && trMap.has(d.groupName)) ? trMap.get(d.groupName) : d.groupName;
          projected[i] = {
            ...d,
            name: nextName,
            ...(nextName !== d.name ? { nameSource: 'ai' } : {}),
            groupName: nextGroup,
          };
        }
      }
    }
    return projected.map((detail, i) => (
      withDescription && translateDescription ? this.description(detail, items[i].description) : detail
    ));
  }
}
