/**
 * 通用外部 AI 文本翻译接入模块。
 *
 * 支持绝大部分主流 AI / 翻译接口协议：
 *   - openai    : OpenAI Chat Completions 兼容协议（覆盖 OpenAI、DeepSeek、硅基流动、通义千问、智谱 GLM、Kimi、豆包/火山方舟、OpenRouter、Groq、xAI、各类 OneAPI/NewAPI 中转站、以及免 Key 的本地 Ollama / LM Studio）
 *   - anthropic : Anthropic Claude Messages API（/v1/messages，含中转站）
 *   - gemini    : Google Gemini 原生 API（/v1beta/models/{model}:generateContent，含反代）
 *   - deepl     : DeepL Free / Pro / DeepLX 翻译接口
 *
 * 特点：
 *   - API Key 仅保存于本机 user-data/data/ai-translate.json，接口绝不向前端回传明文 Key；
 *   - 未启用、未配置或请求失败/超时时，由调度器自动无缝降级回内置原生翻译（彩云/MyMemory/有道）；
 *   - 自动兼容 Windows 系统代理 / 环境变量代理 / 常见本地代理端口，访问 127.0.0.1 / localhost 自动直连；
 *   - 自动剥离推理模型（DeepSeek-R1 / QwQ 等）的 <think>...</think> 思考段，保护 VNDBKEEP 专名占位符。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';

const LOCAL_PROXY_PORTS = [7897, 7890, 10809, 10808, 1080, 1081, 2080];
const UA = 'VNDB-Desktop-CN/1.4 (ai-translator)';
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/;
const LETTER_RE = /[A-Za-z\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g;
const MAX_TERM_CACHE_ENTRIES = 20000;
const TERM_BATCH_SIZE = 35;

function isAlreadyChinese(text) {
  if (!text || typeof text !== 'string') return true;
  if (KANA_RE.test(text)) return false;
  const letters = (text.match(LETTER_RE) || []).length;
  if (letters === 0) return true;
  const han = (text.match(HAN_RE) || []).length;
  return han / letters > 0.5;
}

const DOMAIN_PROMPTS = {
  tag: '你是资深视觉小说（Galgame / VNDB）汉化词条编辑。请将输入的 VNDB 标签名准确、简洁地翻译成中文圈常用术语（如 Time Loop→时间循环、Childhood Friend→青梅竹马、Kinetic Novel→视觉小说/无选项、Multiple Endings→多结局、Tsundere→傲娇）。只输出简洁中文标签名，不要加括号解释。',
  trait: '你是二次元角色属性词条编辑。请将输入的角色外貌/性格/身份属性名或分组名准确、简洁地翻译成中文常用词（如 Long Hair→长发、Blue Eyes→蓝瞳、Student Council President→学生会会长、Hair Ribbon→发带）。只输出简洁中文词。',
  title: '你是视觉小说中文本地化译者。请将输入的外语作品标题或发售版本名自然流畅地翻译为简体中文（保留常见专有名词或经典译法）。只输出中文标题，不要加书名号或多余解释。',
  note: '你是视觉小说资料库编辑。请将输入的制作人员备注、版本名或声优角色备注简洁准确地翻译为简体中文。只输出简洁中文。',
  term: '你是视觉小说资料库本地化编辑。请将输入的外语短语简洁准确地翻译为简体中文。只输出中文结果。',
};

export const DEFAULT_SYSTEM_PROMPT = [
  '你是专业的视觉小说（Galgame / Visual Novel）中文本地化译者。',
  '请将输入的外语（英文或日文）精准、自然、流畅地翻译为简体中文，保留原作氛围与人物语气。',
  '严格要求：',
  '1. 原文中形如 VNDBKEEP00X 的占位符必须原样保留，绝对不要修改、翻译或删除；',
  '2. 只输出最终中文译文，不要加任何解释、前言、注脚或 Markdown 代码块。',
].join('\n');

export const AI_PRESETS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    needsKey: true,
    note: '性价比极高，长简介翻译自然流畅',
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    needsKey: true,
    note: '国内直连稳定，支持 Qwen / DeepSeek 等多模型',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    needsKey: true,
    note: '官方 GPT 接口，翻译准确稳定',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    model: 'gemini-2.5-flash',
    needsKey: true,
    note: 'Google AI Studio 原生接口，速度快、日英俱佳',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-3-5-haiku-latest',
    needsKey: true,
    note: '文笔极佳，适合文学性强的视觉小说简介',
  },
  {
    id: 'qwen',
    name: '阿里通义千问',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    needsKey: true,
    note: '阿里云百炼 OpenAI 兼容模式，国内直连',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    needsKey: true,
    note: '国内直连，glm-4-flash 免费高速',
  },
  {
    id: 'moonshot',
    name: 'Moonshot Kimi',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    needsKey: true,
    note: '中文润色表现优秀',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.0-flash-001',
    needsKey: true,
    note: '一站聚合全球数百款模型',
  },
  {
    id: 'ollama',
    name: '本地 Ollama',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    needsKey: false,
    note: '纯本机离线大模型，无需 API Key（也兼容 LM Studio）',
  },
  {
    id: 'deepl',
    name: 'DeepL API',
    protocol: 'deepl',
    baseUrl: 'https://api-free.deepl.com/v2/translate',
    model: '',
    needsKey: true,
    note: '老牌神经网络翻译（Pro 版改为 api.deepl.com）',
  },
  {
    id: 'custom',
    name: '自定义中转站 / OpenAI 兼容',
    protocol: 'openai',
    baseUrl: '',
    model: 'gpt-4o-mini',
    needsKey: true,
    note: '兼容几乎所有 OneAPI / NewAPI / 第三方中转站',
  },
];

const VALID_PROTOCOLS = new Set(['openai', 'anthropic', 'gemini', 'deepl']);

function isLocalUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.endsWith('.local');
  } catch {
    return false;
  }
}

function parseProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  if (s.includes('=')) {
    const pairs = s.split(';').map((x) => x.trim()).filter(Boolean);
    const hit = pairs.find((p) => p.toLowerCase().startsWith('https=')) || pairs.find((p) => p.toLowerCase().startsWith('http=')) || pairs[0];
    s = hit ? hit.slice(hit.indexOf('=') + 1).trim() : '';
  }
  if (!s) return null;
  try {
    const u = new URL(s.includes('://') ? s : 'http://' + s);
    const port = Number(u.port || 80);
    if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

function readWindowsProxy() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { timeout: 1500, windowsHide: true }, (err, stdout) => {
      if (err || !stdout || !/ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout)) { resolve(null); return; }
      const m = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
      resolve(m ? parseProxyUrl(m[1]) : null);
    });
  });
}

function testProxy(proxy, targetHost = 'api.openai.com') {
  return new Promise((resolve) => {
    const target = targetHost + ':443';
    const conn = http.request({
      host: proxy.host, port: proxy.port, method: 'CONNECT', path: target,
      headers: { Host: target, 'User-Agent': UA }, timeout: 2000,
    });
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    conn.on('connect', (res, sock) => { sock.destroy(); finish(res.statusCode === 200); });
    conn.on('timeout', () => { conn.destroy(); finish(false); });
    conn.on('error', () => finish(false));
    conn.end();
  });
}

async function discoverProxy(targetHost = 'api.openai.com') {
  const candidates = [];
  const envRaw = process.env.AI_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
  const envP = parseProxyUrl(envRaw);
  if (envP) candidates.push(envP);
  const winP = await readWindowsProxy();
  if (winP && !candidates.some((c) => c.host === winP.host && c.port === winP.port)) candidates.push(winP);
  for (const port of LOCAL_PROXY_PORTS) {
    if (!candidates.some((c) => c.host === '127.0.0.1' && c.port === port)) candidates.push({ host: '127.0.0.1', port });
  }
  for (const c of candidates) {
    if (await testProxy(c, targetHost)) return c;
  }
  return null;
}

function requestDirect(url, { method = 'POST', headers = {}, body = null, timeoutMs = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const bodyBuf = body != null ? Buffer.from(body, 'utf8') : null;
    const reqHeaders = { 'User-Agent': UA, ...headers };
    if (bodyBuf) reqHeaders['Content-Length'] = bodyBuf.length;

    const req = mod.request(u, { method, headers: reqHeaders, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('AI 接口请求超时')));
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function requestViaProxy(url, proxy, { method = 'POST', headers = {}, body = null, timeoutMs = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const port = Number(u.port) || (u.protocol === 'http:' ? 80 : 443);
    const bodyBuf = body != null ? Buffer.from(body, 'utf8') : null;
    if (u.protocol === 'http:') {
      const reqHeaders = { Host: u.host, 'User-Agent': UA, ...headers };
      if (bodyBuf) reqHeaders['Content-Length'] = bodyBuf.length;
      const req = http.request({
        host: proxy.host, port: proxy.port, method, path: u.href,
        headers: reqHeaders, timeout: timeoutMs,
      }, (rs) => {
        const chunks = [];
        rs.on('data', (c) => chunks.push(c));
        rs.on('end', () => resolve({ status: rs.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        rs.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('AI 接口请求超时')));
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
      return;
    }

    const target = `${u.hostname}:${port}`;
    const conn = http.request({
      host: proxy.host, port: proxy.port, method: 'CONNECT', path: target,
      headers: { Host: target, 'User-Agent': UA }, timeout: Math.min(timeoutMs, 8000),
    });
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    conn.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); done(reject, new Error('代理连接失败 ' + res.statusCode)); return; }
      const reqHeaders = { Host: u.host, 'User-Agent': UA, ...headers };
      if (bodyBuf) reqHeaders['Content-Length'] = bodyBuf.length;
      const req = http.request({
        host: '127.0.0.1', port: 1, path: u.pathname + u.search, method,
        createConnection: () => tls.connect({ socket, servername: u.hostname }),
        headers: reqHeaders,
        timeout: timeoutMs,
      }, (rs) => {
        const chunks = [];
        rs.on('data', (c) => chunks.push(c));
        rs.on('end', () => done(resolve, { status: rs.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        rs.on('error', (e) => done(reject, e));
      });
      req.on('timeout', () => req.destroy(new Error('AI 接口请求超时')));
      req.on('error', (e) => done(reject, e));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
    conn.on('timeout', () => conn.destroy(new Error('代理连接超时')));
    conn.on('error', (e) => done(reject, e));
    conn.end();
  });
}

function writeAtomicJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function maskKey(key) {
  if (!key || typeof key !== 'string') return null;
  if (key.length <= 8) return '****';
  return key.slice(0, 4) + '••••' + key.slice(-4);
}

/** 规范化各协议的最终请求地址，兼容用户填域名、带 /v1 或完整 endpoint。 */
export function resolveEndpointUrl(protocol, baseUrl, model = '') {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!raw) throw Object.assign(new Error('请填写 API 地址（Base URL）'), { status: 400 });
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw Object.assign(new Error('API 地址格式不正确，请以 http:// 或 https:// 开头'), { status: 400 });
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw Object.assign(new Error('仅支持 http:// 或 https:// 接口地址'), { status: 400 });
  }

  if (protocol === 'openai') {
    if (/\/chat\/completions$/i.test(raw)) return raw;
    if (/\/v\d+(?:alpha|beta)?$/i.test(raw) || /\/compatible-mode\/v1$/i.test(raw) || /\/paas\/v\d+$/i.test(raw) || /\/api\/v\d+$/i.test(raw)) {
      return raw + '/chat/completions';
    }
    return raw + '/v1/chat/completions';
  }

  if (protocol === 'anthropic') {
    if (/\/messages$/i.test(raw)) return raw;
    if (/\/v\d+$/i.test(raw)) return raw + '/messages';
    return raw + '/v1/messages';
  }

  if (protocol === 'gemini') {
    if (/:generateContent$/i.test(raw)) return raw;
    const cleanModel = String(model || 'gemini-2.5-flash').trim().replace(/^models\//i, '');
    if (/\/v\d+(?:beta|alpha)?$/i.test(raw)) return `${raw}/models/${encodeURIComponent(cleanModel)}:generateContent`;
    return `${raw}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
  }

  if (protocol === 'deepl') {
    if (/\/translate$/i.test(raw)) return raw;
    if (/\/v\d+$/i.test(raw)) return raw + '/translate';
    return raw + '/v2/translate';
  }

  throw Object.assign(new Error('不支持的接口协议：' + protocol), { status: 400 });
}

export function resolveModelsUrl(protocol, baseUrl) {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!raw) throw Object.assign(new Error('请先填写 API 地址'), { status: 400 });
  if (protocol === 'openai') {
    const base = raw.replace(/\/chat\/completions$/i, '');
    if (/\/v\d+(?:alpha|beta)?$/i.test(base) || /\/compatible-mode\/v1$/i.test(base) || /\/paas\/v\d+$/i.test(base) || /\/api\/v\d+$/i.test(base)) {
      return base + '/models';
    }
    return base + '/v1/models';
  }
  if (protocol === 'gemini') {
    const base = raw.replace(/\/models\/[^/]+:generateContent$/i, '');
    if (/\/v\d+(?:beta|alpha)?$/i.test(base)) return base + '/models';
    return base + '/v1beta/models';
  }
  return null;
}

/** 剥离推理模型思考段与多余包裹，得到干净译文。 */
export function cleanModelText(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = /^```(?:json|text|txt|markdown)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(s);
  if (fence) s = fence[1].trim();
  return s;
}

/** 解析批量翻译响应（支持 JSON 对象 / JSON 数组 / <T0> 标签），确保条数严格一致。 */
export function parseBatchReply(rawText, expectedCount) {
  const cleaned = cleanModelText(rawText);
  if (expectedCount === 1) {
    // 尝试如果模型还是包了 JSON，也顺手解出来
    if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
      try {
        const j = JSON.parse(cleaned);
        if (Array.isArray(j) && j.length === 1 && typeof j[0] === 'string') return [j[0].trim()];
        if (j && Array.isArray(j.items) && j.items.length === 1 && typeof j.items[0] === 'string') return [j.items[0].trim()];
      } catch { /* plain text */ }
    }
    return [cleaned];
  }

  // 1. 优先尝试 JSON 解析（支持 {"items": [...]} 或直接 [...]）
  const tryJson = (candidate) => {
    try {
      const j = JSON.parse(candidate);
      const arr = Array.isArray(j) ? j : (Array.isArray(j?.items) ? j.items : (Array.isArray(j?.translations) ? j.translations : null));
      if (arr && arr.length === expectedCount && arr.every((x) => typeof x === 'string')) {
        return arr.map((x) => x.trim());
      }
    } catch { /* continue */ }
    return null;
  };

  let parsed = tryJson(cleaned);
  if (parsed) return parsed;

  const firstObj = cleaned.indexOf('{');
  const lastObj = cleaned.lastIndexOf('}');
  if (firstObj !== -1 && lastObj > firstObj) {
    parsed = tryJson(cleaned.slice(firstObj, lastObj + 1));
    if (parsed) return parsed;
  }
  const firstArr = cleaned.indexOf('[');
  const lastArr = cleaned.lastIndexOf(']');
  if (firstArr !== -1 && lastArr > firstArr) {
    parsed = tryJson(cleaned.slice(firstArr, lastArr + 1));
    if (parsed) return parsed;
  }

  // 2. 兜底解析 <T0>...</T0> 标签格式
  const tagged = [];
  for (let i = 0; i < expectedCount; i++) {
    const m = new RegExp(`<T${i}>([\\s\\S]*?)<\\/T${i}>`, 'i').exec(cleaned);
    if (!m) break;
    tagged.push(m[1].trim());
  }
  if (tagged.length === expectedCount) return tagged;

  throw new Error(`AI 返回的批量翻译条数不匹配（期望 ${expectedCount} 条）`);
}

function buildLangHint(from) {
  if (from === 'ja') return '日语';
  if (from === 'en') return '英语';
  return '外语（英语或日语）';
}

export class AiTranslator {
  constructor({ dataDir } = {}) {
    this.configFile = path.join(dataDir, 'ai-translate.json');
    this.termCacheFile = path.join(dataDir, 'cache', 'ai-terms-v1.json');
    this.termCache = new Map(); // 'domain\u0000text' -> zh
    this.termInflight = new Set(); // key 正在请求中
    this.termPending = new Map(); // key -> { domain, text, priority }
    this.termFailUntil = new Map(); // key -> timestamp 冷却截止
    this.termWorkers = 0;
    this.termDirty = false;
    this.lastProxy = undefined;
    this.stats = { ok: 0, fail: 0, lastError: null, lastLatencyMs: null };
    this.#loadTermCache();
  }

  #loadTermCache() {
    try {
      if (!fs.existsSync(this.termCacheFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.termCacheFile, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === 'string' && v.trim()) this.termCache.set(k, v);
        }
      }
    } catch { /* ignore corrupt cache */ }
  }

  flush() {
    if (!this.termDirty || !this.termCacheFile) return false;
    try {
      const obj = Object.create(null);
      for (const [k, v] of this.termCache) obj[k] = v;
      writeAtomicJson(this.termCacheFile, obj);
      this.termDirty = false;
      return true;
    } catch {
      return false;
    }
  }

  clearCache() {
    const prev = this.termCache.size;
    this.termCache.clear();
    this.termPending.clear();
    this.termFailUntil.clear();
    this.termDirty = false;
    try { if (fs.existsSync(this.termCacheFile)) fs.unlinkSync(this.termCacheFile); } catch { /* ignore */ }
    return prev;
  }

  isFullTranslateEnabled() {
    if (!this.isActive()) return false;
    const cfg = this.readRaw();
    return cfg?.fullTranslate !== false;
  }

  readRaw() {
    try {
      if (!fs.existsSync(this.configFile)) return null;
      const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8').replace(/^\uFEFF/, ''));
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  }

  /** 是否已启用且具备可用配置（决定是否优先于原生翻译）。 */
  isActive() {
    const cfg = this.readRaw();
    if (!cfg || cfg.enabled !== true) return false;
    if (!VALID_PROTOCOLS.has(cfg.protocol)) return false;
    if (!cfg.baseUrl || typeof cfg.baseUrl !== 'string') return false;
    if (cfg.protocol !== 'deepl' && !cfg.model) return false;
    const local = isLocalUrl(cfg.baseUrl);
    if (!local && !cfg.apiKey) return false;
    return true;
  }

  /** 安全配置视图（绝不返回明文 API Key）。 */
  getConfigStatus() {
    const raw = this.readRaw() || {};
    const protocol = VALID_PROTOCOLS.has(raw.protocol) ? raw.protocol : 'openai';
    const hasKey = Boolean(raw.apiKey && typeof raw.apiKey === 'string');
    let endpointPreview = '';
    if (raw.baseUrl) {
      try { endpointPreview = resolveEndpointUrl(protocol, raw.baseUrl, raw.model); } catch { /* ignore */ }
    }
    return {
      enabled: raw.enabled === true,
      active: this.isActive(),
      fullTranslate: raw.fullTranslate !== false,
      termCacheSize: this.termCache.size,
      presetId: raw.presetId || 'deepseek',
      protocol,
      baseUrl: raw.baseUrl || '',
      endpointPreview,
      model: raw.model || '',
      hasKey,
      apiKeyMasked: hasKey ? maskKey(raw.apiKey) : null,
      systemPrompt: raw.systemPrompt || '',
      defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
      temperature: typeof raw.temperature === 'number' ? raw.temperature : 0.2,
      timeoutMs: typeof raw.timeoutMs === 'number' ? raw.timeoutMs : 22000,
      updatedAt: raw.updatedAt || null,
      stats: this.stats,
      presets: AI_PRESETS,
    };
  }

  /** 保存/更新配置，或重置为原生翻译。 */
  saveConfig(patch = {}) {
    if (patch.reset === true) {
      try { if (fs.existsSync(this.configFile)) fs.unlinkSync(this.configFile); } catch { /* ignore */ }
      this.stats = { ok: 0, fail: 0, lastError: null, lastLatencyMs: null };
      return this.getConfigStatus();
    }

    const prev = this.readRaw() || {};
    const next = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : Boolean(prev.enabled),
      fullTranslate: typeof patch.fullTranslate === 'boolean' ? patch.fullTranslate : (prev.fullTranslate !== false),
      presetId: typeof patch.presetId === 'string' ? patch.presetId.trim().slice(0, 40) : (prev.presetId || 'custom'),
      protocol: typeof patch.protocol === 'string' ? patch.protocol.trim().toLowerCase() : (prev.protocol || 'openai'),
      baseUrl: typeof patch.baseUrl === 'string' ? patch.baseUrl.trim() : (prev.baseUrl || ''),
      model: typeof patch.model === 'string' ? patch.model.trim().slice(0, 140) : (prev.model || ''),
      apiKey: prev.apiKey || '',
      systemPrompt: typeof patch.systemPrompt === 'string' ? patch.systemPrompt.trim().slice(0, 2000) : (prev.systemPrompt || ''),
      temperature: patch.temperature !== undefined ? Math.max(0, Math.min(1.2, Number(patch.temperature) || 0.2)) : (typeof prev.temperature === 'number' ? prev.temperature : 0.2),
      timeoutMs: patch.timeoutMs !== undefined ? Math.max(5000, Math.min(60000, Math.round(Number(patch.timeoutMs) || 22000))) : (typeof prev.timeoutMs === 'number' ? prev.timeoutMs : 22000),
      updatedAt: new Date().toISOString(),
    };

    if (patch.clearKey === true) {
      next.apiKey = '';
    } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      next.apiKey = patch.apiKey.trim().replace(/^Bearer\s+/i, '').trim();
    }

    if (!VALID_PROTOCOLS.has(next.protocol)) {
      throw Object.assign(new Error('不支持的协议类型：' + next.protocol), { status: 400 });
    }
    if (next.baseUrl) {
      resolveEndpointUrl(next.protocol, next.baseUrl, next.model);
    }
    if (next.enabled) {
      if (!next.baseUrl) throw Object.assign(new Error('启用外部 AI 翻译前请填写 API 地址（Base URL）'), { status: 400 });
      if (next.protocol !== 'deepl' && !next.model) throw Object.assign(new Error('请填写要使用的模型名称（Model）'), { status: 400 });
      if (!isLocalUrl(next.baseUrl) && !next.apiKey) {
        throw Object.assign(new Error('远程 API 需要填写 API Key（本地 Ollama/LM Studio 才可留空）'), { status: 400 });
      }
    }

    writeAtomicJson(this.configFile, next);
    return this.getConfigStatus();
  }

  /** 合并前端试测时的临时覆盖字段（未填 apiKey 时复用已保存的 Key）。 */
  resolveEffectiveConfig(override = null) {
    const saved = this.readRaw() || {};
    if (!override || typeof override !== 'object') return saved;
    const protocol = typeof override.protocol === 'string' && override.protocol.trim()
      ? override.protocol.trim().toLowerCase()
      : (saved.protocol || 'openai');
    const baseUrl = typeof override.baseUrl === 'string' ? override.baseUrl.trim() : (saved.baseUrl || '');
    const model = typeof override.model === 'string' ? override.model.trim() : (saved.model || '');
    const apiKey = typeof override.apiKey === 'string' && override.apiKey.trim()
      ? override.apiKey.trim().replace(/^Bearer\s+/i, '').trim()
      : (override.clearKey === true ? '' : (saved.apiKey || ''));
    const systemPrompt = typeof override.systemPrompt === 'string' ? override.systemPrompt.trim() : (saved.systemPrompt || '');
    const temperature = override.temperature !== undefined ? Math.max(0, Math.min(1.2, Number(override.temperature) || 0.2)) : (typeof saved.temperature === 'number' ? saved.temperature : 0.2);
    const timeoutMs = override.timeoutMs !== undefined ? Math.max(5000, Math.min(60000, Math.round(Number(override.timeoutMs) || 22000))) : (typeof saved.timeoutMs === 'number' ? saved.timeoutMs : 22000);
    return { enabled: true, protocol, baseUrl, model, apiKey, systemPrompt, temperature, timeoutMs };
  }

  async httpRequest(url, { method = 'POST', headers = {}, body = null, timeoutMs = 22000 } = {}) {
    if (isLocalUrl(url)) {
      return requestDirect(url, { method, headers, body, timeoutMs });
    }
    const u = new URL(url);
    let res;
    if (this.lastProxy === undefined) this.lastProxy = await discoverProxy(u.hostname);
    if (this.lastProxy) {
      try {
        res = await requestViaProxy(url, this.lastProxy, { method, headers, body, timeoutMs });
      } catch {
        this.lastProxy = null;
      }
    }
    if (!res) {
      try {
        res = await requestDirect(url, { method, headers, body, timeoutMs });
      } catch (directErr) {
        const p = await discoverProxy(u.hostname);
        if (p) {
          this.lastProxy = p;
          res = await requestViaProxy(url, p, { method, headers, body, timeoutMs });
        } else {
          throw directErr;
        }
      }
    }
    return res;
  }

  /** 拉取远端/本地可用模型列表（OpenAI 兼容 / Gemini / Ollama）。 */
  async listModels(override = null) {
    const cfg = this.resolveEffectiveConfig(override);
    if (!VALID_PROTOCOLS.has(cfg.protocol)) throw Object.assign(new Error('不支持的接口协议'), { status: 400 });
    const url = resolveModelsUrl(cfg.protocol, cfg.baseUrl);
    if (!url) throw Object.assign(new Error('该协议不支持自动拉取模型列表，请手动填写模型名'), { status: 400 });

    const headers = { Accept: 'application/json' };
    if (cfg.protocol === 'openai' && cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
    if (cfg.protocol === 'gemini' && cfg.apiKey) headers['x-goog-api-key'] = cfg.apiKey;

    const res = await this.httpRequest(url, { method: 'GET', headers, timeoutMs: 12000 });
    if (res.status < 200 || res.status >= 300) {
      throw Object.assign(new Error(`拉取模型列表失败 (HTTP ${res.status})：${res.text.slice(0, 140)}`), { status: 502 });
    }
    let data;
    try { data = JSON.parse(res.text); } catch { throw Object.assign(new Error('模型列表返回非 JSON'), { status: 502 }); }
    let models = [];
    if (cfg.protocol === 'openai' && Array.isArray(data?.data)) {
      models = data.data.map((m) => String(m.id || '')).filter(Boolean);
    } else if (cfg.protocol === 'gemini' && Array.isArray(data?.models)) {
      models = data.models
        .filter((m) => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean);
    }
    models = [...new Set(models)].sort();
    return { ok: true, count: models.length, models: models.slice(0, 200) };
  }

  /** 批量翻译核心方法，供 ReadingTranslator、Translator 及前端试翻共用。 */
  async translateBatch(texts, from = 'auto', { override = null, singleLineUnits = false, systemPromptOverride = null } = {}) {
    const src = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? ''));
    if (!src.length) return [];

    const cfg = override ? this.resolveEffectiveConfig(override) : (this.readRaw() || {});
    if (!override && !this.isActive()) {
      throw new Error('外部 AI 翻译未启用');
    }
    if (!VALID_PROTOCOLS.has(cfg.protocol)) throw Object.assign(new Error('不支持的接口协议'), { status: 400 });
    const url = resolveEndpointUrl(cfg.protocol, cfg.baseUrl, cfg.model);
    if (cfg.protocol !== 'deepl' && !cfg.model) throw Object.assign(new Error('请填写模型名称'), { status: 400 });
    if (!isLocalUrl(url) && !cfg.apiKey) throw Object.assign(new Error('请填写 API Key'), { status: 400 });

    const started = Date.now();
    try {
      let out;
      if (cfg.protocol === 'deepl') {
        out = await this.#callDeepL(url, cfg, src, from);
      } else {
        out = await this.#callLlm(url, cfg, src, from, { singleLineUnits, systemPromptOverride });
      }
      if (!Array.isArray(out) || out.length !== src.length) {
        throw new Error('AI 翻译返回条数异常');
      }
      const cleaned = out.map((val) => {
        let s = cleanModelText(val);
        if (singleLineUnits) s = s.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
        return s;
      });
      this.stats.ok++;
      this.stats.lastError = null;
      this.stats.lastLatencyMs = Date.now() - started;
      return cleaned;
    } catch (err) {
      this.stats.fail++;
      this.stats.lastError = String(err?.message || err).slice(0, 160);
      throw err;
    }
  }

  /**
   * 同步零阻塞查缓存 + 后台入队（0ms 返回，绝不拖慢作品页或列表加载）。
   * 已缓存的直接返回译文；未缓存的入后台队列并发翻译，前端可轮询 pollTerms() 原地无感替换。
   */
  lookupAndEnqueueTerms(texts, { domain = 'term', priority = false } = {}) {
    const map = new Map();
    const pending = [];
    if (!this.isFullTranslateEnabled()) return { map, pending };

    const now = Date.now();
    const seen = new Set();
    let enqueuedAny = false;

    for (const raw of texts || []) {
      if (typeof raw !== 'string') continue;
      const t = raw.trim();
      if (!t || t.length < 2 || t.length > 260 || seen.has(t) || isAlreadyChinese(t)) continue;
      seen.add(t);
      const k = domain + '\u0000' + t;
      const hit = this.termCache.get(k);
      if (hit !== undefined) {
        map.set(t, hit);
        continue;
      }
      const failUntil = this.termFailUntil.get(k) || 0;
      if (now < failUntil) continue;

      pending.push(t);
      if (this.termInflight.has(k)) continue;
      const prev = this.termPending.get(k);
      if (!prev) {
        this.termPending.set(k, { domain, text: t, priority: Boolean(priority) });
        enqueuedAny = true;
      } else if (priority && !prev.priority) {
        prev.priority = true;
      }
    }

    if (enqueuedAny) this.#scheduleTermDrain();
    return { map, pending };
  }

  /** 前端轮询未缓存词条的翻译进度（纯内存同步查，0ms 响应）。 */
  pollTerms(items = []) {
    const resolved = Object.create(null);
    let pending = 0;
    if (!this.isFullTranslateEnabled()) return { resolved, pending: 0 };

    const now = Date.now();
    let reEnqueued = false;
    for (const it of (Array.isArray(items) ? items : []).slice(0, 200)) {
      const domain = typeof it?.domain === 'string' && it.domain ? it.domain : 'term';
      const text = typeof it?.text === 'string' ? it.text.trim() : '';
      if (!text || text.length < 2 || text.length > 260 || isAlreadyChinese(text)) continue;
      const k = domain + '\u0000' + text;
      const hit = this.termCache.get(k);
      if (hit !== undefined) {
        resolved[k] = hit;
        continue;
      }
      const failUntil = this.termFailUntil.get(k) || 0;
      if (now < failUntil) continue;
      if (this.termInflight.has(k) || this.termPending.has(k)) {
        pending++;
      } else {
        this.termPending.set(k, { domain, text, priority: true });
        pending++;
        reEnqueued = true;
      }
    }
    if (reEnqueued) this.#scheduleTermDrain();
    return { resolved, pending };
  }

  #scheduleTermDrain() {
    while (this.termWorkers < 2 && this.termPending.size > 0) {
      this.termWorkers++;
      setImmediate(() => { void this.#runTermWorker(); });
    }
  }

  async #runTermWorker() {
    try {
      while (this.termPending.size > 0 && this.isFullTranslateEnabled()) {
        // 优先挑 priority=true 的条目，同 domain 打包成一批发给 AI
        let firstEntry = null;
        for (const entry of this.termPending.values()) {
          if (entry.priority) { firstEntry = entry; break; }
        }
        if (!firstEntry) firstEntry = this.termPending.values().next().value;
        if (!firstEntry) break;

        const targetDomain = firstEntry.domain;
        const batch = [];
        for (const [k, entry] of this.termPending) {
          if (entry.domain !== targetDomain) continue;
          if (firstEntry.priority && !entry.priority && batch.length >= 12) break;
          batch.push([k, entry]);
          if (batch.length >= TERM_BATCH_SIZE) break;
        }
        if (!batch.length) break;

        for (const [k] of batch) {
          this.termPending.delete(k);
          this.termInflight.add(k);
        }

        const texts = batch.map(([, e]) => e.text);
        const sysOverride = DOMAIN_PROMPTS[targetDomain] || DOMAIN_PROMPTS.term;
        try {
          const translated = await this.translateBatch(texts, 'auto', {
            singleLineUnits: true,
            systemPromptOverride: sysOverride,
          });
          batch.forEach(([k, e], idx) => {
            const zh = String(translated[idx] || '').trim();
            if (zh && zh !== e.text) {
              this.termCache.set(k, zh);
              while (this.termCache.size > MAX_TERM_CACHE_ENTRIES) {
                this.termCache.delete(this.termCache.keys().next().value);
              }
              this.termDirty = true;
            } else {
              this.termFailUntil.set(k, Date.now() + 60_000);
            }
          });
        } catch {
          const until = Date.now() + 30_000;
          for (const [k] of batch) this.termFailUntil.set(k, until);
        } finally {
          for (const [k] of batch) this.termInflight.delete(k);
        }
      }
    } finally {
      this.termWorkers = Math.max(0, this.termWorkers - 1);
      if (this.termPending.size > 0 && this.termWorkers < 2 && this.isFullTranslateEnabled()) {
        this.#scheduleTermDrain();
      }
    }
  }

  async #callDeepL(url, cfg, src, from) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (cfg.apiKey) headers.Authorization = 'DeepL-Auth-Key ' + cfg.apiKey;
    const body = { text: src, target_lang: 'ZH-HANS' };
    if (from === 'ja') body.source_lang = 'JA';
    else if (from === 'en') body.source_lang = 'EN';

    const res = await this.httpRequest(url, {
      method: 'POST', headers, body: JSON.stringify(body), timeoutMs: cfg.timeoutMs || 22000,
    });
    if (res.status < 200 || res.status >= 300) {
      throw this.#httpErr('DeepL', res);
    }
    const j = JSON.parse(res.text);
    if (!Array.isArray(j?.translations) || j.translations.length !== src.length) {
      throw new Error('DeepL 返回格式异常');
    }
    return j.translations.map((t) => String(t?.text || ''));
  }

  async #callLlm(url, cfg, src, from, { singleLineUnits = false, systemPromptOverride = null } = {}) {
    const sysBase = systemPromptOverride || cfg.systemPrompt || DEFAULT_SYSTEM_PROMPT;
    const langHint = buildLangHint(from);

    let systemText;
    let userText;
    if (src.length === 1) {
      systemText = sysBase + (singleLineUnits ? '\n3. 输出必须保持单行纯文本，不要换行，不要出现方括号 [] 或 HTML 标签。' : '');
      userText = `请将下面这段${langHint}文本翻译成简体中文：\n\n${src[0]}`;
    } else {
      systemText = sysBase + '\n' + [
        `3. 本次输入是一个包含 ${src.length} 个字符串的 JSON 对象 {"items":[...]}。`,
        `4. 你必须严格只返回一个合法 JSON 对象 {"items":[...]}，数组长度必须严格等于 ${src.length}，逐条一一对应翻译。`,
        singleLineUnits ? '5. 每条译文内部不要包含换行符、方括号 [] 或 HTML 标签。' : '5. 不要遗漏或合并任何条目。',
      ].join('\n');
      userText = `请将以下 JSON 中 items 数组的每一条${langHint}文本翻译成简体中文，仅返回 {"items":[...]}：\n${JSON.stringify({ items: src })}`;
    }

    const timeoutMs = cfg.timeoutMs || 22000;
    const temp = typeof cfg.temperature === 'number' ? cfg.temperature : 0.2;
    let rawReply = '';

    if (cfg.protocol === 'openai') {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
      const body = {
        model: cfg.model,
        temperature: temp,
        messages: [
          { role: 'system', content: systemText },
          { role: 'user', content: userText },
        ],
      };
      const res = await this.httpRequest(url, { method: 'POST', headers, body: JSON.stringify(body), timeoutMs });
      if (res.status < 200 || res.status >= 300) throw this.#httpErr('OpenAI兼容接口', res);
      const j = JSON.parse(res.text);
      const msg = j?.choices?.[0]?.message;
      rawReply = typeof msg?.content === 'string'
        ? msg.content
        : Array.isArray(msg?.content)
          ? msg.content.map((p) => p?.text || '').join('')
          : '';
    } else if (cfg.protocol === 'anthropic') {
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'anthropic-version': '2023-06-01',
      };
      if (cfg.apiKey) headers['x-api-key'] = cfg.apiKey;
      const body = {
        model: cfg.model,
        max_tokens: 4096,
        temperature: temp,
        system: systemText,
        messages: [{ role: 'user', content: userText }],
      };
      const res = await this.httpRequest(url, { method: 'POST', headers, body: JSON.stringify(body), timeoutMs });
      if (res.status < 200 || res.status >= 300) throw this.#httpErr('Claude接口', res);
      const j = JSON.parse(res.text);
      rawReply = Array.isArray(j?.content)
        ? j.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('')
        : '';
    } else if (cfg.protocol === 'gemini') {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (cfg.apiKey) headers['x-goog-api-key'] = cfg.apiKey;
      const body = {
        systemInstruction: { parts: [{ text: systemText }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }],
        generationConfig: { temperature: temp },
      };
      const res = await this.httpRequest(url, { method: 'POST', headers, body: JSON.stringify(body), timeoutMs });
      if (res.status < 200 || res.status >= 300) throw this.#httpErr('Gemini接口', res);
      const j = JSON.parse(res.text);
      rawReply = (j?.candidates?.[0]?.content?.parts || []).map((p) => p?.text || '').join('');
    }

    if (!rawReply || !rawReply.trim()) {
      throw new Error('AI 接口返回了空内容');
    }
    return parseBatchReply(rawReply, src.length);
  }

  #httpErr(label, res) {
    let detail = String(res.text || '').trim().slice(0, 220);
    try {
      const j = JSON.parse(res.text);
      detail = j?.error?.message || j?.message || j?.detail || detail;
    } catch { /* plain text */ }
    const hint = res.status === 401 ? 'API Key 无效或未授权'
      : res.status === 403 ? '权限不足或账号受限'
        : res.status === 404 ? '接口地址或模型名称不存在'
          : res.status === 429 ? '请求频率超限或余额不足'
            : `${label}错误 (HTTP ${res.status})`;
    const err = new Error(detail ? `${hint}：${detail}` : hint);
    err.status = res.status === 401 || res.status === 403 || res.status === 404 ? res.status : 502;
    return err;
  }

  /** 测试连接 + 实时试翻。 */
  async testConnection({ sampleText = '', override = null } = {}) {
    const sample = String(sampleText || '').trim() || 'In a quiet coastal town where time seems to stand still, a chance encounter under the cherry blossoms changes their fate forever.';
    const started = Date.now();
    const [translated] = await this.translateBatch([sample], 'auto', { override: override || undefined });
    return {
      ok: true,
      sample,
      translated,
      latencyMs: Date.now() - started,
    };
  }
}
