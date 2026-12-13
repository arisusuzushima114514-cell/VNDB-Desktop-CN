/**
 * 把 VNDB 的原始数据转成「中文站」用的对象。
 *
 * 原则：
 *   - 枚举（平台、语言、时长、关系……）走 src/zh.js 的静态词表，零成本零错误；
 *   - 专有名词（厂商名、角色名、人名）保留原文 —— 机翻「Key」成「键」是灾难；
 *   - 标题优先用 VNDB 自带的 zh-Hans / zh-Hant，没有才机翻；
 *   - 简介、标签名、属性名这类描述性文本才送去翻译；
 *   - 一次响应里所有要翻的文本合并成一批请求，不逐条打接口。
 */

import { LANGUAGES, PLATFORMS, MEDIA, DEV_STATUS, LENGTH, RELATIONS, R_TYPE, ROLE, STAFF_ROLE, VOICED, SEX, GENDER, BLOOD_TYPE, PRODUCER_TYPE } from './zh.js';
import { EXTLINK_NAMES } from './extlinks.js';

const TAG_CATEGORY = { cont: '内容', ero: '性内容', tech: '技术' };

/** VNDB 有些字段是数组（角色可能同时有多种性别标注），统一转成中文串。 */
function pick(map, value) {
  if (value == null) return null;
  const list = Array.isArray(value) ? value : [value];
  const labels = [...new Set(list.filter(Boolean).map((v) => map[v] || v))];
  return labels.length ? labels.join('／') : null;
}

/** 只保留有意义的原文，避免把 "N/A"、"-" 之类送进翻译。 */
function meaningful(s) {
  return typeof s === 'string' && s.trim().length > 1;
}

export class Localizer {
  constructor(translator) {
    this.t = translator;
  }

  /**
   * 把一批文本翻成中文，返回 Map<原文, 译文>。
   *
   * **注意这是同步的、绝不走网络**：词表/缓存命中的直接给中文，没命中的先原样返回，
   * 同时丢进后台队列，翻好了下次刷新就变成中文。
   *
   * 以前这里是 `await this.t.translateMany(...)`，把每个 HTTP 请求都卡在翻译接口上
   * （冷页面 1.5–6 秒），这就是「响应速度出奇地慢」的根因。
   * 调用点仍然写 `await this.#tx(...)` —— await 一个非 Promise 值完全合法，所以一行都不用改。
   */
  #tx(texts) {
    const list = [...new Set(texts.filter(meaningful))];
    if (!list.length) return new Map();
    const { map, missing } = this.t.translateCached(list, 'auto');
    if (missing.length) this.t.enqueue(missing, 'auto');
    return map;
  }

  /** 从 titles 里挑中文标题。 */
  static pickChineseTitle(titles) {
    if (!Array.isArray(titles)) return null;
    const zh = titles.filter((t) => typeof t.lang === 'string' && t.lang.startsWith('zh'));
    if (!zh.length) return null;
    const hans = zh.filter((t) => t.lang === 'zh-Hans');
    const pool = hans.length ? hans : zh;
    const main = pool.find((t) => t.main);
    return (main || pool[0]).title || null;
  }

  /**
   * 没有官方中文名时，找一个「纯汉字无假名」的日文标题。
   *
   * 这种标题（如「死月妖花～四月八日～」「戦国†恋姫～乙女絢爛☆戦国絵巻～」）本身就是
   * 汉字，中文读者可以直接读，而且它就是圈内的通用叫法 —— 比把它罗马音化再机翻回去
   * 准确得多。注意必须排除含假名的标题：拿「スロウ・ダメージ」去机翻会得到「慢性伤害」，
   * 反而比原名「Slow Damage」更糟。
   */
  static pickKanjiTitle(titles) {
    if (!Array.isArray(titles)) return null;
    for (const t of titles) {
      if (!t || typeof t.title !== 'string' || !t.title) continue;
      if (t.lang !== 'ja') continue;
      if (/[\u3040-\u309f\u30a0-\u30ff]/.test(t.title)) continue; // 有假名 → 不能当汉字标题用
      if (!/[\u3400-\u9fff]/.test(t.title)) continue; // 没汉字 → 纯拉丁名，没必要替换
      return t.title;
    }
    return null;
  }

  /** VN 的标题信息：中文名、原名、罗马音、别名。 */
  async titleOf(vn, tr) {
    const zhNative = Localizer.pickChineseTitle(vn.titles);
    const jaKanji = zhNative ? null : Localizer.pickKanjiTitle(vn.titles);
    const original = vn.title || '';
    let display = zhNative || jaKanji;
    let translated = false;
    let titleSource = zhNative ? 'vndb-zh' : jaKanji ? 'vndb-ja' : 'original';
    if (!display && meaningful(original)) {
      display = tr.get(original) || original;
      translated = display !== original;
      if (translated) titleSource = 'mt';
    }
    const romaji = Array.isArray(vn.titles)
      ? (vn.titles.find((t) => t.latin) || {}).latin || null
      : null;
    const zhHant = Array.isArray(vn.titles)
      ? (vn.titles.find((t) => t.lang === 'zh-Hant') || {}).title || null
      : null;
    return {
      display: display || original,
      original,
      romaji,
      zhHant,
      zhNative: !!(zhNative || jaKanji),
      titleSource,
      translated,
      alttitle: vn.alttitle || null,
    };
  }

  /**
   * 只有单个标题字符串时（发售版本、角色登场作品等）构造同形状的标题对象，
   * 这样前端永远只认 `title.display` / `title.original`。
   */
  static simpleTitle(text, tr) {
    const original = text || '';
    const display = tr.get(original) || original;
    return {
      display,
      original,
      romaji: null,
      zhHant: null,
      zhNative: false,
      titleSource: display !== original ? 'mt' : 'original',
      translated: display !== original,
      alttitle: null,
    };
  }

  /** 读取一个 VN 列表并把里面所有需要翻译的文本一次性收集起来。 */
  #collectVn(vn, sink) {
    if (meaningful(vn.title)) sink.push(vn.title);
    if (meaningful(vn.alttitle) && vn.alttitle !== vn.title) sink.push(vn.alttitle);
    if (Array.isArray(vn.titles)) for (const t of vn.titles) {
      if (meaningful(t.title) && !String(t.lang || '').startsWith('zh')) sink.push(t.title);
    }
    if (meaningful(vn.description)) sink.push(vn.description);
    if (Array.isArray(vn.tags)) for (const g of vn.tags) if (meaningful(g.name)) sink.push(g.name);
    if (Array.isArray(vn.relations)) for (const r of vn.relations) {
      if (meaningful(r.title)) sink.push(r.title);
      if (Array.isArray(r.titles)) for (const t of r.titles) {
        if (meaningful(t.title) && !String(t.lang || '').startsWith('zh')) sink.push(t.title);
      }
    }
    if (Array.isArray(vn.editions)) for (const e of vn.editions) if (meaningful(e.name)) sink.push(e.name);
  }

  /** 单个 VN 的公共部分。 */
  async #vnCommon(vn, tr) {
    const title = await this.titleOf(vn, tr);
    return {
      id: vn.id,
      title,
      released: vn.released || null,
      devStatus: vn.devstatus != null ? { value: vn.devstatus, label: DEV_STATUS[String(vn.devstatus)] || '未知' } : null,
      languages: (vn.languages || []).map((l) => ({ id: l, label: LANGUAGES[l] || l })),
      platforms: (vn.platforms || []).map((p) => ({ id: p, label: PLATFORMS[p] || p })),
      length: vn.length != null ? { value: vn.length, label: LENGTH[String(vn.length)] || '未知', minutes: vn.length_minutes ?? null } : null,
      rating: vn.rating ?? null,
      average: vn.average ?? null,
      votecount: vn.votecount ?? null,
      image: vn.image
        ? { url: vn.image.url, thumbnail: vn.image.thumbnail || vn.image.url, sexual: vn.image.sexual, violence: vn.image.violence }
        : null,
      developers: (vn.developers || []).map((d) => ({ id: d.id, name: d.name, original: d.original || null, type: PRODUCER_TYPE[d.type] || null })),
    };
  }

  /** 列表页用的精简 VN。 */
  async vnList(items) {
    const sink = [];
    for (const vn of items) this.#collectVn(vn, sink);
    const tr = await this.#tx(sink);
    return Promise.all(items.map((vn) => this.#vnCommon(vn, tr)));
  }

  /** 详情页用的完整 VN。 */
  async vnDetail(vn) {
    const sink = [];
    this.#collectVn(vn, sink);
    if (Array.isArray(vn.staff)) for (const s of vn.staff) if (meaningful(s.note)) sink.push(s.note);
    const tr = await this.#tx(sink);

    const base = await this.#vnCommon(vn, tr);

    const screenshots = (vn.screenshots || []).map((s) => ({
      url: s.url,
      thumbnail: s.thumbnail || s.url,
      sexual: s.sexual,
      violence: s.violence,
    }));

    const tags = (vn.tags || [])
      .slice()
      .sort((a, b) => (b.rating || 0) - (a.rating || 0))
      .map((g) => ({
        id: g.id,
        name: tr.get(g.name) || g.name,
        original: g.name,
        rating: g.rating ?? null,
        spoiler: g.spoiler ?? 0,
        lie: !!g.lie,
        category: TAG_CATEGORY[g.category] || g.category || null,
        categoryId: g.category || null,
      }));

    const relations = (vn.relations || []).map((r) => ({
      id: r.id,
      relation: RELATIONS[r.relation] || r.relation,
      relationId: r.relation,
      official: !!r.relation_official,
      title: Localizer.pickChineseTitle(r.titles) || tr.get(r.title) || r.title,
      original: r.title,
      released: r.released || null,
      rating: r.rating ?? null,
      votecount: r.votecount ?? null,
      image: r.image ? { url: r.image.url } : null,
    }));

    const editions = (vn.editions || []).map((e) => ({
      eid: e.eid,
      name: tr.get(e.name) || e.name,
      original: e.name,
      official: !!e.official,
    }));

    const byEid = new Map();
    for (const s of vn.staff || []) {
      const key = s.eid ?? 'unknown';
      if (!byEid.has(key)) byEid.set(key, []);
      byEid.get(key).push({ id: s.id, aid: s.aid, role: STAFF_ROLE[s.role] || s.role, roleId: s.role, name: s.name, original: s.original || null, note: s.note ? tr.get(s.note) || s.note : null });
    }

    const va = (vn.va || []).map((v) => ({
      name: v.staff ? v.staff.name : null,
      original: v.staff ? v.staff.original || null : null,
      staffId: v.staff ? v.staff.id : null,
      note: v.note || null,
      character: v.character ? { id: v.character.id, name: v.character.name, original: v.character.original || null, image: v.character.image ? { url: v.character.image.url } : null } : null,
    }));

    // 外链的 label 一律保留原文：这些全是站点品牌名（MobyGames、WineHQ、Wikipedia (ja)…），
    // 机翻只会把它们拆成「白鲸记」「葡萄酒 AppDB」「维基百科 (是)」这种灾难。
    const extlinks = (vn.extlinks || []).map((e) => ({
      url: e.url,
      name: EXTLINK_NAMES[e.name] || e.label || e.name || '外部链接',
      label: e.label || null,
      id: e.id || null,
    }));

    return {
      ...base,
      description: meaningful(vn.description) ? tr.get(vn.description) || vn.description : null,
      descriptionOriginal: vn.description || null,
      aliases: vn.aliases || [],
      olang: vn.olang ? { id: vn.olang, label: LANGUAGES[vn.olang] || vn.olang } : null,
      screenshots,
      tags,
      relations,
      editions,
      staff: [...byEid.entries()].map(([eid, list]) => ({ eid, list })),
      va,
      extlinks,
    };
  }

  /** 发售版本。 */
  async releaseList(items) {
    const sink = [];
    for (const r of items) {
      if (meaningful(r.title)) sink.push(r.title);
      if (Array.isArray(r.vns)) for (const v of r.vns) if (meaningful(v.title)) sink.push(v.title);
    }
    const tr = await this.#tx(sink);
    const titleOf = (text) => Localizer.simpleTitle(text, tr);
    return items.map((r) => ({
      id: r.id,
      title: titleOf(r.title),
      minAge: r.minage ?? null,
      hasEro: typeof r.has_ero === 'boolean' ? r.has_ero : null,
      official: typeof r.official === 'boolean' ? r.official : null,
      released: r.released || null,
      platforms: (r.platforms || []).map((p) => ({ id: p, label: PLATFORMS[p] || p })),
      languages: (r.languages || []).map((l) => ({ id: l.lang, label: l.title || LANGUAGES[l.lang] || l.lang, mtl: !!l.mtl })),
      media: (r.media || []).map((m) => ({ medium: MEDIA[m.medium] || m.medium, qty: m.qty ?? null })),
      producers: (r.producers || []).map((p) => ({ id: p.id, name: p.name, developer: !!p.developer, publisher: !!p.publisher })),
      vns: (r.vns || []).map((v) => ({ id: v.id, title: titleOf(v.title) })),
    }));
  }

  /** 制作方（公司 / 个人 / 同人团体）。 */
  async producerList(items) {
    const sink = [];
    for (const p of items) if (meaningful(p.description)) sink.push(p.description);
    const tr = await this.#tx(sink);
    return items.map((p) => ({
      id: p.id,
      name: p.name,
      original: p.original || null,
      lang: p.lang ? { id: p.lang, label: LANGUAGES[p.lang] || p.lang } : null,
      type: p.type ? PRODUCER_TYPE[p.type] || p.type : null,
      typeId: p.type || null,
      aliases: p.aliases || [],
      description: meaningful(p.description) ? tr.get(p.description) || p.description : null,
      descriptionOriginal: p.description || null,
      extlinks: (p.extlinks || []).map((e) => ({ url: e.url, name: EXTLINK_NAMES[e.name] || e.label || e.name || '外部链接', id: e.id || null })),
    }));
  }

  /** 角色。 */
  async characterList(items) {
    const sink = [];
    for (const c of items) {
      if (meaningful(c.description)) sink.push(c.description);
      if (Array.isArray(c.vns)) for (const v of c.vns) if (meaningful(v.title)) sink.push(v.title);
    }
    const tr = await this.#tx(sink);
    return items.map((c) => ({
      id: c.id,
      name: c.name,
      original: c.original || null,
      aliases: c.aliases || [],
      description: meaningful(c.description) ? tr.get(c.description) || c.description : null,
      descriptionOriginal: c.description || null,
      image: c.image ? { url: c.image.url, sexual: c.image.sexual } : null,
      sex: pick(SEX, c.sex),
      gender: pick(GENDER, c.gender),
      bloodType: c.blood_type ? BLOOD_TYPE[c.blood_type] || c.blood_type : null,
      birthday: c.birthday ? [c.birthday[0] || null, c.birthday[1] || null] : null,
      age: c.age ?? null,
      height: c.height ?? null,
      weight: c.weight ?? null,
      bust: c.bust ?? null,
      waist: c.waist ?? null,
      hips: c.hips ?? null,
      cup: c.cup || null,
      vns: (c.vns || []).map((v) => ({
        id: v.id,
        title: Localizer.simpleTitle(v.title, tr),
        role: ROLE[v.role] || v.role,
        roleId: v.role,
        spoiler: v.spoiler ?? 0,
      })),
    }));
  }

  /** 标签 / 属性。 */
  async tagList(items, { withDescription = false } = {}) {
    const sink = [];
    for (const g of items) {
      if (meaningful(g.name)) sink.push(g.name);
      if (withDescription && meaningful(g.description)) sink.push(g.description);
    }
    const tr = await this.#tx(sink);
    return items.map((g) => ({
      id: g.id,
      name: tr.get(g.name) || g.name,
      original: g.name,
      category: TAG_CATEGORY[g.category] || g.category || null,
      categoryId: g.category || null,
      vnCount: g.vn_count ?? null,
      description: withDescription && meaningful(g.description) ? tr.get(g.description) || g.description : null,
      descriptionOriginal: withDescription ? g.description || null : null,
    }));
  }

  /** 角色属性（trait）：字段和标签不同，用 char_count 而不是 vn_count。 */
  async traitList(items, { withDescription = false } = {}) {
    const sink = [];
    for (const i of items) {
      if (meaningful(i.name)) sink.push(i.name);
      if (meaningful(i.group_name)) sink.push(i.group_name);
      if (withDescription && meaningful(i.description)) sink.push(i.description);
    }
    const tr = await this.#tx(sink);
    return items.map((i) => ({
      id: i.id,
      name: tr.get(i.name) || i.name,
      original: i.name,
      aliases: i.aliases || [],
      groupId: i.group_id ?? null,
      groupName: i.group_name ? tr.get(i.group_name) || i.group_name : null,
      charCount: i.char_count ?? null,
      description: withDescription && meaningful(i.description) ? tr.get(i.description) || i.description : null,
      descriptionOriginal: withDescription ? i.description || null : null,
    }));
  }
}

export { R_TYPE, VOICED };
