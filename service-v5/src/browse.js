import fs from 'node:fs';
export function boundedInteger(v, fallback, max = 100) {
  if (v == null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(1, Math.floor(n))) : fallback;
}
export function classify(vn, releases = []) {
  const evidence = releases.filter(r => Number.isInteger(r.minage) && r.minage >= 0 && r.minage <= 18).map(r => ({ source: 'release.minage', id: r.id, minage: r.minage }));
  const adult = releases.filter(r => typeof r.has_ero === 'boolean').map(r => ({ source: 'release.has_ero', id: r.id, value: r.has_ero }));
  // 本地目录的 tg 行是 [标签id, 强度, 是否 ero 类标签]（见 tools/build-index.mjs）。
  const tags = (vn.tg || vn.tags || []).filter(t => Array.isArray(t) ? t[1] > 0 : !t.lie && t.rating > 0).map(t => Array.isArray(t) ? { id:t[0], rating:t[1], ero:!!t[2], source:'local-catalog.tags' } : {id:t.id,rating:t.rating,ero:t.category === 'ero',source:'vndb.tags'});
  const hasEro = tags.some(t => t.ero || t.id === 'g23'), noEro = tags.some(t => t.id === 'g235');
  // g23「性内容」是硬信号；g235「无性内容」是对性内容的明确否认，优先级高于零散的 ero 类标签。
  // 少了这层优先级，Ever17 / Symphonic Rain / 弹丸论破2 这类**全年龄发行**作品会被
  // 「Off Screen Sex Only」之类的单条标签顶成 R18（目录里这种双标共 263 部，全是全年龄游戏）。
  const hardEro = tags.some(t => t.id === 'g23');
  const rules = {g32:['ADV'],g33:['SLG'],g34:['SLG'],g35:['RPG'],g339:['SLG','RPG'],g41:['SLG'],g42:['SLG'],g39:['SLG'],g40:['SLG'],g622:['SLG'],g3985:['SLG']};
  const gameplayEvidence = tags.flatMap(t => (rules[t.id] || []).map(label => ({label,tagId:t.id,rating:t.rating,source:t.source})));
  const gameplay = ['ADV','SLG','RPG'].filter(g => gameplayEvidence.some(e => e.label === g));
  const adultStatus = adult.some(e => e.value) || hardEro ? 'adult'
    : noEro ? 'no-sexual-content'
      : hasEro ? 'adult' : 'unknown';
  const ages = [...new Set(evidence.map(e => e.minage))];
  return { age: {status:ages.length > 1 ? 'mixed' : ages.length ? 'rated' : 'unknown',minAge:ages.length === 1 ? ages[0] : null,label:ages.length > 1 ? '混合版本评级' : ages.length ? (ages[0] === 0 ? '存在全年龄评级版本' : '存在'+ages[0]+'+评级版本') : '分级未知',evidence,complete:false}, adultContent:{status:adultStatus,label:adultStatus === 'adult' ? '含成人内容' : adultStatus === 'no-sexual-content' ? '无性内容（标签）' : '成人内容未知',evidence:[...tags.filter(t => t.ero || ['g23','g235'].includes(t.id)),...adult],conflict:(hasEro || adult.some(e => e.value)) && (noEro || adult.some(e => !e.value))},gameplay,gameplayStatus:gameplay.length ? 'known':'unknown',gameplayEvidence };
}
const cachedClassification = new WeakMap();
function classifyCached(r) {
  let c = cachedClassification.get(r);
  if (!c) { c = classify(r); cachedClassification.set(r, c); }
  return c;
}
export function browseRows(rows, p = {}) {
  const supported = new Set(['q','page','results','sort','reverse','content','gameplay','gameplayMode','age','releasedMax']);
  for (const [key,value] of Object.entries(p)) {
    // Missing and genuinely empty controls are harmless. false/0 remain explicit
    // conditions: treating them as empty could silently discard negated filters.
    const empty = value == null || value === '' || (Array.isArray(value) && value.length === 0);
    if (!supported.has(key) && !empty) {
      const e = new Error('本地目录不支持筛选：' + key + '；请使用远程检索'); e.status = 400; throw e;
    }
  }
  const page = boundedInteger(p.page, 1, 100000), results = boundedInteger(p.results, 24);
  const q = String(p.q || '').trim().toLowerCase();
  const sort = ['id','title','rating','released','votecount'].includes(p.sort) ? p.sort : 'rating';
  const reverse = p.reverse !== false && p.reverse !== 'false';
  const content = ['adult','no-sexual-content','unknown'].includes(p.content) ? p.content : 'any';
  const age = ['r18','non-r18','unknown'].includes(p.age) ? p.age : 'any';
  // 当前目录记录没有发行版 minage；不能把未知作品误当全年龄。
  if (age === 'r18' || age === 'non-r18') { const e = new Error('本地目录缺少发行年龄评级数据，无法安全筛出全年龄或18+。请切换VNDB远程资料库，并依据发行版评级核对。'); e.status = 400; throw e; }
  const gameplay = String(p.gameplay || '').split(',').filter(v => ['ADV','SLG','RPG'].includes(v));
  const rawRelMax = String(p.releasedMax || '').trim();
  const relMax = rawRelMax === 'today' ? new Date().toISOString().slice(0, 10) : (/^\d{4}(-\d{2}(-\d{2})?)?$/.test(rawRelMax) ? rawRelMax : '');
  const selected = rows.filter(r => {
    const c = classifyCached(r);
    if (relMax && (!r.rel || String(r.rel) > relMax)) return false;
    return (!q || [r.id,r.t,r.alt,...(r.zh || []),...(r.dev || []),...(r.searchAliases || [])].join('\n').toLowerCase().includes(q)) && (age === 'any' || (age === 'unknown' && c.age.status === 'unknown')) && (content === 'any' || c.adultContent.status === content) && (!gameplay.length || (p.gameplayMode === 'all' ? gameplay.every(g => c.gameplay.includes(g)) : gameplay.some(g => c.gameplay.includes(g))));
  });
  const key = {id:'id',title:'t',rating:'r',released:'rel',votecount:'vc'}[sort];
  selected.sort((a,b) => {
    const av = a[key], bv = b[key];
    if (av == null && bv != null) return 1;
    if (bv == null && av != null) return -1;
    const cmp = sort === 'id' ? Number(a.id.slice(1))-Number(b.id.slice(1)) : typeof av === 'number' && typeof bv === 'number' ? av-bv : String(av || '').localeCompare(String(bv || ''),'zh-CN');
    return (reverse ? -cmp : cmp) || Number(a.id.slice(1))-Number(b.id.slice(1));
  });
  const start = (page-1)*results;
  return { items:selected.slice(start,start+results).map(r => ({id:r.id,title:{display:r.zh?.[0] || r.alt || r.t,original:r.t,titleSource:r.zh?.length ? 'catalog-zh':'original'},released:r.rel || null,rating:r.r ?? null,votecount:r.vc ?? null,lengthMinutes:r.len ?? null,image:r.img ? {url:r.img,thumbnail:r.img}:null,developers:(r.dev || []).map(name => ({name})),classification:classifyCached(r)})),count:selected.length,more:start+results<selected.length,page,results,sort,reverse,source:'local',scope:'local-catalog',totalPages:Math.ceil(selected.length/results),metadataCoverage:'目录无发行评级；玩法为已核验直接标签白名单，非完整继承',age,content,gameplay,gameplayMode:p.gameplayMode === 'all' ? 'all':'any' };
}
export function loadCatalog(file) { return fs.existsSync(file) ? fs.readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse) : []; }
