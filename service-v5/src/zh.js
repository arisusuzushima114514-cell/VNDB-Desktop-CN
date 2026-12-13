/**
 * 静态中文化映射表。
 *
 * 这里的内容全部由人工校对，覆盖 VNDB 的枚举字段（语言 / 平台 / 载体 / 关系类型……），
 * 这些字段数量有限、出现频率极高，用机器翻译反而容易出错，所以写死。
 */

// ---------------------------------------------------------------- 语言
export const LANGUAGES = {
  ar: '阿拉伯语',
  eu: '巴斯克语',
  be: '白俄罗斯语',
  bg: '保加利亚语',
  bs: '波斯尼亚语',
  ca: '加泰罗尼亚语',
  ck: '切罗基语',
  zh: '中文',
  'zh-Hans': '简体中文',
  'zh-Hant': '繁体中文',
  hr: '克罗地亚语',
  cs: '捷克语',
  da: '丹麦语',
  nl: '荷兰语',
  en: '英语',
  eo: '世界语',
  et: '爱沙尼亚语',
  fi: '芬兰语',
  fr: '法语',
  gl: '加利西亚语',
  de: '德语',
  el: '希腊语',
  he: '希伯来语',
  hi: '印地语',
  hu: '匈牙利语',
  ga: '爱尔兰语',
  id: '印尼语',
  it: '意大利语',
  iu: '因纽特语',
  ja: '日语',
  kk: '哈萨克语',
  ko: '韩语',
  la: '拉丁语',
  lv: '拉脱维亚语',
  lt: '立陶宛语',
  mk: '马其顿语',
  ms: '马来语',
  ne: '尼泊尔语',
  no: '挪威语',
  fa: '波斯语',
  pl: '波兰语',
  'pt-br': '葡萄牙语（巴西）',
  'pt-pt': '葡萄牙语（葡萄牙）',
  ro: '罗马尼亚语',
  ru: '俄语',
  gd: '苏格兰盖尔语',
  sr: '塞尔维亚语',
  sk: '斯洛伐克语',
  sl: '斯洛文尼亚语',
  es: '西班牙语',
  sv: '瑞典语',
  ta: '他加禄语',
  th: '泰语',
  tr: '土耳其语',
  uk: '乌克兰语',
  ur: '乌尔都语',
  vi: '越南语',
};

// ---------------------------------------------------------------- 平台
export const PLATFORMS = {
  win: 'Windows',
  lin: 'Linux',
  mac: 'Mac OS',
  web: '网页',
  tdo: '3DO',
  ios: '苹果 i 系列',
  and: '安卓',
  bdp: '蓝光播放器',
  dos: 'DOS',
  dvd: 'DVD 播放器',
  drc: 'Dreamcast',
  nes: '红白机',
  sfc: '超级任天堂',
  fm7: 'FM-7',
  fm8: 'FM-8',
  fmt: 'FM Towns',
  gba: 'GBA',
  gbc: 'GBC',
  msx: 'MSX',
  nds: 'NDS',
  swi: 'Nintendo Switch',
  sw2: 'Nintendo Switch 2',
  wii: 'Wii',
  wiu: 'Wii U',
  n3d: '3DS',
  p88: 'PC-88',
  p98: 'PC-98',
  pce: 'PC Engine',
  pcf: 'PC-FX',
  psp: 'PSP',
  ps1: 'PS1',
  ps2: 'PS2',
  ps3: 'PS3',
  ps4: 'PS4',
  ps5: 'PS5',
  psv: 'PS Vita',
  smd: 'Mega Drive',
  scd: 'Mega-CD',
  sat: 'Sega Saturn',
  vnd: 'VNDS',
  x1s: '夏普 X1',
  x68: '夏普 X68000',
  xb1: 'Xbox',
  xb3: 'Xbox 360',
  xbo: 'Xbox One',
  xxs: 'Xbox Series X/S',
  mob: '其他（手机）',
  oth: '其他',
};

// 各平台筛选分组（首页快捷筛选用）
export const PLATFORM_GROUPS = [
  { label: 'Windows', ids: ['win'] },
  { label: '安卓', ids: ['and'] },
  { label: 'iOS', ids: ['ios'] },
  { label: '网页', ids: ['web'] },
  { label: 'Switch', ids: ['swi', 'sw2'] },
  { label: 'PS4', ids: ['ps4'] },
  { label: 'PS5', ids: ['ps5'] },
  { label: 'PS Vita', ids: ['psv'] },
  { label: 'Linux', ids: ['lin'] },
  { label: 'Mac', ids: ['mac'] },
];

// ---------------------------------------------------------------- 载体
export const MEDIA = {
  blr: '蓝光光盘',
  mrt: '卡带',
  cas: '磁带',
  cd: 'CD',
  dc: '下载码',
  dvd: 'DVD',
  flp: '软盘',
  gdr: 'GD-ROM',
  in: '网络下载',
  mem: '记忆卡',
  nod: '任天堂光盘',
  umd: 'UMD',
  otc: '其他',
};

// ---------------------------------------------------------------- 开发状态
export const DEV_STATUS = { 0: '已完成', 1: '开发中', 2: '已中止' };

// ---------------------------------------------------------------- 时长
export const LENGTH = {
  1: '极短',
  2: '较短',
  3: '中等',
  4: '较长',
  5: '极长',
};

// ---------------------------------------------------------------- 关联关系
export const RELATIONS = {
  seq: '前作／续作',
  preq: '前作',
  set: '同一世界观',
  alt: '另一个版本',
  char: '同角色登场',
  main: '主线故事',
  side: '支线故事',
  spec: '特别篇',
  fandisc: '同人／番外盘',
  orig: '原作',
  music: '音乐',
  same: '同一系列',
  ser: '同系列',
  par: '同系列',
  fan: '粉丝向',
};

// ---------------------------------------------------------------- 发售类型
export const R_TYPE = { trial: '体验版', partial: '部分收录', complete: '完整版' };

// ---------------------------------------------------------------- 角色定位
export const ROLE = {
  main: '主角',
  primary: '主要角色',
  side: '配角',
  appears: '客串',
};

// ---------------------------------------------------------------- 性别
export const SEX = { m: '男', f: '女', b: '双性', n: '无性' };
export const GENDER = { m: '男性', f: '女性', o: '非二元', a: '不明' };
export const BLOOD_TYPE = { a: 'A 型', b: 'B 型', ab: 'AB 型', o: 'O 型' };

// ---------------------------------------------------------------- 制作方类型
export const PRODUCER_TYPE = { co: '公司', in: '个人', ng: '同人团体' };

// ---------------------------------------------------------------- 制作人员职位
export const STAFF_ROLE = {
  scenario: '剧本',
  director: '导演',
  chardesign: '角色设计',
  art: '美术',
  music: '作曲',
  songs: '演唱',
  translator: '翻译',
  editor: '编辑',
  qa: '质量把关',
  staff: '工作人员',
};

// ---------------------------------------------------------------- 语音
export const VOICED = {
  1: '无语音',
  2: '仅成人场景有声',
  3: '部分语音',
  4: '全语音',
};

// ---------------------------------------------------------------- 年龄分级
export function minAgeLabel(n) {
  if (n === null || n === undefined) return '未分级';
  if (n === 0) return '全年龄';
  if (n >= 18) return '18+';
  return n + ' 岁以上';
}

// ---------------------------------------------------------------- 用户收藏标签
export const ULIST_LABELS = {
  1: '在玩',
  2: '已通关',
  3: '已搁置',
  4: '已弃坑',
  5: '计划玩',
  6: '不感兴趣',
  7: '已评分',
  0: '无标签',
};

// ---------------------------------------------------------------- 排序字段
export const VN_SORTS = {
  id: '编号',
  title: '标题',
  released: '发售日期',
  rating: '评分',
  votecount: '评分人数',
  searchrank: '相关度',
};

export const RELEASE_SORTS = {
  id: '编号',
  title: '标题',
  released: '发售日期',
  searchrank: '相关度',
};

// ---------------------------------------------------------------- 外部链接站点
export const EXTLINK_NAMES = {
  steam: 'Steam',
  steamdb: 'SteamDB',
  official: '官方网站',
  wikidata: 'Wikidata',
  wikipedia: '维基百科',
  vgmdb: 'VGMdb',
  igdb: 'IGDB',
  mobygames: 'MobyGames',
  gamefaqs: 'GameFAQs',
  anime: '动画官网',
  animedb: 'AniDB',
  ann: 'ANN',
  dlsite: 'DLsite',
  dmm: 'FANZA',
  getchu: 'Getchu',
  erogamescape: '批评空间',
  gyutto: 'Gyutto',
  denpasoft: 'Denpasoft',
  jastusa: 'JAST USA',
  mangagamer: 'MangaGamer',
  nintendo: '任天堂 eShop',
  playstation: 'PlayStation Store',
  xbox: 'Xbox Store',
  niconico: 'niconico',
  youtube: 'YouTube',
  twitter: 'X（推特）',
  pixiv: 'Pixiv',
  bilibili: '哔哩哔哩',
  bangumi: 'Bangumi 番组计划',
  renai: 'Renai.us',
  novelgame: 'NovelGame',
  itchio: 'itch.io',
  gog: 'GOG',
  epic: 'Epic 游戏商城',
  humble: 'Humble Bundle',
  appstore: 'App Store',
  googleplay: 'Google Play',
  booth: 'BOOTH',
  fanza: 'FANZA',
  melonbooks: 'Melonbooks',
  toranoana: '虎之穴',
  amazon: '亚马逊',
  bookwalker: 'BookWalker',
  crunchyroll: 'Crunchyroll',
  funimation: 'Funimation',
  'zhihu': '知乎',
  'bangumi.tv': 'Bangumi',
};

// ---------------------------------------------------------------- 搜索排序/常规
export const MISC = {
  'Visual Novel': '视觉小说',
  'Visual Novels': '视觉小说',
  'Developer': '开发商',
  'Developers': '开发商',
  'Publisher': '发行商',
  'Publishers': '发行商',
  'Character': '角色',
  'Characters': '角色',
  'Staff': '制作人员',
  'Producer': '制作方',
  'Producers': '制作方',
  'Tags': '标签',
  'Trait': '属性',
  'Traits': '属性',
  'Release': '发售版本',
  'Releases': '发售版本',
  'Relations': '关联作品',
  'Screenshots': '游戏截图',
  'Screenshot': '游戏截图',
  'Title': '标题',
  'Alias': '别名',
  'Aliases': '别名',
  'Original title': '原始标题',
  'Romanized': '罗马音',
  'Description': '简介',
  'Rating': '评分',
  'Votes': '评分人数',
  'Released': '发售日期',
  'Languages': '语言',
  'Platforms': '平台',
  'Length': '游戏时长',
  'Original language': '原始语言',
  'Development status': '开发状态',
  'All ages': '全年龄',
};
