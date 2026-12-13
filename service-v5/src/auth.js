/**
 * 单用户登录鉴权（零依赖，只用 Node 内置 crypto）。
 *
 * 设计要点：
 *   · 口令**只**来自环境变量，本模块从不读文件、不写日志、不把口令回显给任何人；
 *   · 口令用 scrypt + 随机盐做密钥派生，比较用 crypto.timingSafeEqual（定长），
 *     即使口令没配也不会留下任何可比较的字面量；
 *   · 会话是「自包含签名令牌」：payload（base64url JSON）+ HMAC-SHA256 签名，
 *     服务端不需要存 session 表，重启不掉线；
 *   · 令牌只放在 HttpOnly Cookie 里，前端 JS 拿不到；托管模式（HTTPS）加 Secure；
 *   · 登录失败按来源 IP 限速，防爆破；限速状态只存内存，重启即清空。
 *
 * 本模块不绑定任何 HTTP 框架，方便单独测试；server.js 负责把它接到路由上。
 */

import crypto from 'node:crypto';

/** Cookie 名：单用户站点，一个会话令牌就够。 */
export const SESSION_COOKIE = 'vndb_session';

/** 口令最短长度（托管模式强制）：太短的口令配上公网地址等于没有锁。 */
export const MIN_PASSWORD_LENGTH = 12;

/** 会话默认有效期：7 天。 */
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

/** 登录失败限速默认值。 */
export const DEFAULT_RATE_LIMIT = { maxAttempts: 5, windowMs: 60_000, blockMs: 60_000, maxBlockMs: 15 * 60_000 };

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** 从环境变量里找到配置的口令（支持 SITE_PASSWORD / SITE_SECRET，SITE_PASSWORD 优先）。 */
export function passwordFromEnv(env = process.env) {
  for (const key of ['SITE_PASSWORD', 'SITE_SECRET']) {
    const v = env[key];
    if (typeof v === 'string' && v.length > 0) return { key, value: v };
  }
  return null;
}

/**
 * 判断是不是「托管模式」（要挂到公网/平台上的形态）。
 *   SITE_MODE=hosted          —— 显式声明
 *   SITE_PUBLIC=1/true        —— 显式声明
 *   SITE_HOST=0.0.0.0/::
 *   监听地址不是 127.0.0.1    —— 只要不是环回，就按托管处理
 * 宁可把托管模式判宽一点：托管模式下缺口令启动直接失败，不会静默变成裸奔服务。
 */
export function detectHosted(env = process.env, { host = env.SITE_HOST || env.HOST || '127.0.0.1' } = {}) {
  const mode = String(env.SITE_MODE || '').trim().toLowerCase();
  if (mode === 'hosted' || mode === 'online' || mode === 'public') return true;
  if (mode === 'local' || mode === 'offline') return false;
  const pub = String(env.SITE_PUBLIC || '').trim().toLowerCase();
  if (pub === '1' || pub === 'true' || pub === 'yes') return true;
  return !isLoopbackHost(host);
}

/** 是否绑在环回地址上（其余地址一律当成「对外可达」）。 */
export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost') return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (h.startsWith('127.')) return true;
  return false;
}

/** 从环境变量读限速 / 有效期配置（测试用得上，老配置不受影响）。 */
export function configFromEnv(env = process.env) {
  const num = (v, fallback) => {
    if (v === undefined || v === null || v === '') return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    maxAttempts: Math.max(1, Math.floor(num(env.SITE_RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT.maxAttempts))),
    windowMs: Math.max(0, Math.floor(num(env.SITE_RATE_LIMIT_WINDOW_MS, DEFAULT_RATE_LIMIT.windowMs))),
    blockMs: Math.max(0, Math.floor(num(env.SITE_RATE_LIMIT_BLOCK_MS, DEFAULT_RATE_LIMIT.blockMs))),
    maxBlockMs: Math.max(0, Math.floor(num(env.SITE_RATE_LIMIT_MAX_BLOCK_MS, DEFAULT_RATE_LIMIT.maxBlockMs))),
    sessionTtlMs: Math.max(1000, Math.floor(num(env.SITE_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS))),
    trustProxy: String(env.SITE_TRUST_PROXY || '') === '1' || String(env.SITE_TRUST_PROXY || '').toLowerCase() === 'true',
  };
}

/**
 * 启动自检：返回 {ok, mode, passwordKey, errors}。
 * 托管模式下缺口令 / 口令太短都是**致命**配置错误，调用方应直接退出。
 */
export function inspectConfig(env = process.env, { host } = {}) {
  const hosted = detectHosted(env, host === undefined ? {} : { host });
  const found = passwordFromEnv(env);
  const errors = [];
  const warnings = [];
  if (hosted) {
    if (!found) {
      errors.push('托管模式必须配置登录口令：请设置环境变量 SITE_PASSWORD（或 SITE_SECRET），否则服务会变成无鉴权的公网站。');
    } else if (found.value.length < MIN_PASSWORD_LENGTH) {
      errors.push(`托管模式的 SITE_PASSWORD 太短（当前 ${found.value.length} 字符，至少 ${MIN_PASSWORD_LENGTH} 字符）。请换一个更长的口令，且不要使用本机已在用的旧口令。`);
    }
    if (env.SITE_SECRET && found && found.key === 'SITE_SECRET' && found.value.length < 32) {
      warnings.push('SITE_SECRET 长度不足 32 字符：密钥短会削弱签名强度，建议换成随机长串。');
    }
  }
  return {
    ok: errors.length === 0,
    hosted,
    passwordKey: found?.key || null,
    errors,
    warnings,
  };
}

/** 新会话密钥：32 字节随机数（默认）。 */
export function generateSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * 口令 + 随机盐 → 派生密钥（scrypt）。返回 base64url 字符串。
 * 每次调用都换新盐，所以两次结果不同，但都能验同一个口令。
 */
export async function hashPassword(password, { salt } = {}) {
  const s = salt ? Buffer.from(salt, 'base64url') : crypto.randomBytes(16);
  const key = await scryptAsync(Buffer.from(String(password), 'utf8'), s);
  return 'scrypt$' + s.toString('base64url') + '$' + key.toString('base64url');
}

/** 校验口令是否为 stored 派生过的那个（stored 为空一律返回 false，绝不做「空口令放行」）。 */
export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  let salt;
  let expect;
  try {
    salt = Buffer.from(parts[1], 'base64url');
    expect = Buffer.from(parts[2], 'base64url');
  } catch {
    return false;
  }
  if (!salt.length || !expect.length) return false;
  const got = await scryptAsync(Buffer.from(String(password), 'utf8'), salt, expect.length);
  return timingSafeEqual(got, expect);
}

/** 定长比较：长度不同也走一次比较，不泄露长度信息。 */
export function timingSafeEqual(a, b) {
  const b1 = Buffer.isBuffer(a) ? a : Buffer.from(String(a), 'utf8');
  const b2 = Buffer.isBuffer(b) ? b : Buffer.from(String(b), 'utf8');
  const len = Math.max(b1.length, b2.length);
  const p1 = Buffer.alloc(len);
  const p2 = Buffer.alloc(len);
  b1.copy(p1);
  b2.copy(p2);
  const equal = crypto.timingSafeEqual(p1, p2);
  return equal && b1.length === b2.length;
}

function scryptAsync(passwordBuf, saltBuf, keylen = SCRYPT_PARAMS.keylen) {
  return new Promise((resolve, reject) => {
    // 参数顺序必须是 scrypt(password, salt, keylen, options, cb)：
    // 把 options 放第一位在 Node 22 上会把 options 当成 password 而报 ERR_INVALID_ARG_TYPE。
    crypto.scrypt(passwordBuf, saltBuf, keylen, { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, maxmem: SCRYPT_MAXMEM }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** 极简 Cookie 解析：值里百分号编码就解一下，坏值忽略。 */
export function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || !header) return out;
  for (const piece of header.split(';')) {
    const i = piece.indexOf('=');
    if (i < 0) continue;
    const name = piece.slice(0, i).trim();
    if (!name) continue;
    let value = piece.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try { out[name] = decodeURIComponent(value); } catch { out[name] = value; }
  }
  return out;
}

/** 生成 Set-Cookie 串。maxAgeSeconds=0 表示删除（Max-Age=0）。 */
export function buildCookie(name, value, { maxAgeSeconds = 0, secure = false, path = '/' } = {}) {
  const age = Math.max(0, Math.floor(maxAgeSeconds));
  const parts = [`${name}=${value}`, `Path=${path}`, 'HttpOnly', 'SameSite=Lax'];
  if (secure) parts.push('Secure');
  parts.push(`Max-Age=${age}`);
  if (age > 0) parts.push(`Expires=${new Date(Date.now() + age * 1000).toUTCString()}`);
  return parts.join('; ');
}

/** 登录失败限速：按来源键（IP）滚动窗口计数，超限指数退避。 */
export class LoginRateLimiter {
  constructor({ maxAttempts = DEFAULT_RATE_LIMIT.maxAttempts, windowMs = DEFAULT_RATE_LIMIT.windowMs, blockMs = DEFAULT_RATE_LIMIT.blockMs, maxBlockMs = DEFAULT_RATE_LIMIT.maxBlockMs } = {}) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.blockMs = blockMs;
    this.maxBlockMs = maxBlockMs;
    this.entries = new Map();
  }

  /** 现在能不能尝试登录？返回 {allowed, retryAfterSeconds}。 */
  check(key) {
    const e = this.entries.get(key);
    if (!e) return { allowed: true, retryAfterSeconds: 0 };
    const now = Date.now();
    if (e.blockedUntil > now) return { allowed: false, retryAfterSeconds: Math.ceil((e.blockedUntil - now) / 1000) };
    if (e.windowStart + this.windowMs <= now) return { allowed: true, retryAfterSeconds: 0 };
    if (e.fails >= this.maxAttempts) {
      // 窗口还没过期但已经超限：直接按一次新的封禁处理
      return { allowed: false, retryAfterSeconds: Math.ceil(this.blockMs / 1000) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** 记一次失败。返回 {blocked, retryAfterSeconds}。 */
  fail(key) {
    const now = Date.now();
    let e = this.entries.get(key);
    const strikeDecayMs = Math.max(this.windowMs, this.maxBlockMs) * 2;
    if (!e) {
      e = { windowStart: now, fails: 0, blockedUntil: 0, strikes: 0 };
    } else if (now - Math.max(e.windowStart, e.blockedUntil) > strikeDecayMs) {
      e = { windowStart: now, fails: 0, blockedUntil: 0, strikes: 0 };
    } else if (e.windowStart + this.windowMs <= now) {
      e.windowStart = now;
      e.fails = 0;
    }
    e.fails += 1;
    let blocked = false;
    if (e.fails >= this.maxAttempts) {
      const backoff = Math.min(this.maxBlockMs, this.blockMs * Math.pow(2, Math.max(0, e.strikes)));
      e.blockedUntil = now + backoff;
      e.strikes += 1;
      e.fails = 0;
      e.windowStart = now;
      blocked = true;
    }
    this.entries.set(key, e);
    return { blocked, retryAfterSeconds: blocked ? Math.ceil((e.blockedUntil - now) / 1000) : 0 };
  }

  /** 登录成功：清掉这个来源的计数。 */
  succeed(key) {
    this.entries.delete(key);
  }

  /** 清理过期条目，避免内存无限增长。 */
  sweep(now = Date.now()) {
    for (const [key, e] of this.entries) {
      const idle = now - Math.max(e.windowStart, e.blockedUntil);
      if (idle > Math.max(this.windowMs, this.maxBlockMs) * 2) this.entries.delete(key);
    }
  }
}

/**
 * 会话管理器：签名令牌的签发 / 校验 / Cookie 读写。
 * token = base64url(payload) + '.' + base64url(HMAC-SHA256(secret, payload))
 */
export class SessionSigner {
  constructor({ secret, ttlMs = DEFAULT_SESSION_TTL_MS, cookieName = SESSION_COOKIE, secure = false } = {}) {
    if (!secret) throw new Error('SessionSigner 需要 secret');
    this.secret = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret), 'utf8');
    this.ttlMs = ttlMs;
    this.cookieName = cookieName;
    this.secure = !!secure;
    /** 已注销的令牌 → 其自身过期时间。单用户站点量极小，重启即清空。 */
    this.revoked = new Map();
  }

  sign(payloadBuf) {
    return crypto.createHmac('sha256', this.secret).update(payloadBuf).digest('base64url');
  }

  /**
   * 签发令牌。payload 带签发/过期时间 + 一个随机数，单用户站点不放任何身份信息。
   * 随机数（jti）必须有：否则同一秒内的两次登录会得到完全相同的令牌，
   * 「退出这一台设备」会等于「退出所有设备」。
   */
  issue({ now = Date.now() } = {}) {
    const body = {
      v: 1,
      iat: Math.floor(now / 1000),
      exp: Math.floor((now + this.ttlMs) / 1000),
      jti: crypto.randomBytes(9).toString('base64url'),
    };
    const payloadBuf = Buffer.from(JSON.stringify(body), 'utf8');
    return Buffer.from(payloadBuf).toString('base64url') + '.' + this.sign(payloadBuf);
  }

  /**
   * 注销一个令牌：退出登录后，即使这个 Cookie 还没到过期时间，服务端也不再认它。
   * 只清浏览器 Cookie 是不够的 —— 旧设备/攻击者手里的那份副本仍然有效。
   */
  revoke(token) {
    const payload = this.verify(token);
    if (!payload) return false;
    this.revoked.set(token, payload.exp * 1000);
    this.sweepRevoked();
    return true;
  }

  /** 清掉已自然过期的注销记录。 */
  sweepRevoked(now = Date.now()) {
    for (const [token, expMs] of this.revoked) if (expMs <= now) this.revoked.delete(token);
  }

  /** 校验令牌：签名不对、格式不对、过期、已注销，一律 null（不区分原因，避免给爆破者反馈）。 */
  verify(token, { now = Date.now() } = {}) {
    if (typeof token !== 'string' || !token) return null;
    if (this.revoked.size) {
      this.sweepRevoked(now);
      if (this.revoked.has(token)) return null;
    }
    const dot = token.indexOf('.');
    if (dot <= 0 || dot === token.length - 1) return null;
    const payloadPart = token.slice(0, dot);
    const sigPart = token.slice(dot + 1);
    let payloadBuf;
    let gotSig;
    try {
      payloadBuf = Buffer.from(payloadPart, 'base64url');
      gotSig = Buffer.from(sigPart, 'base64url');
    } catch {
      return null;
    }
    if (!payloadBuf.length || !gotSig.length) return null;
    const wantSig = Buffer.from(this.sign(payloadBuf), 'base64url');
    if (!timingSafeEqual(gotSig, wantSig)) return null;
    let body;
    try { body = JSON.parse(payloadBuf.toString('utf8')); } catch { return null; }
    if (!body || typeof body !== 'object') return null;
    if (!Number.isFinite(body.exp)) return null;
    if (body.exp * 1000 <= now) return null;
    return { iat: Number.isFinite(body.iat) ? body.iat : null, exp: body.exp };
  }

  /** 从 Cookie 头里取出并校验会话；有效返回 {token, payload}，否则 null。 */
  fromCookieHeader(header, opts) {
    const token = parseCookies(header)[this.cookieName];
    const payload = this.verify(token, opts);
    return payload ? { token, payload } : null;
  }

  /** 成功的 Set-Cookie。 */
  cookieFor(token) {
    return buildCookie(this.cookieName, token, { maxAgeSeconds: Math.floor(this.ttlMs / 1000), secure: this.secure });
  }

  /** 过期的 Set-Cookie（退出登录）。 */
  clearCookie() {
    return buildCookie(this.cookieName, '', { maxAgeSeconds: 0, secure: this.secure });
  }
}

/**
 * 鉴权门面：把「口令校验 + 限速 + 会话」包成 server.js 好用的几个方法。
 *   enabled=false（本地模式）时不对任何请求设卡，双击即用不退化。
 */
export class Auth {
  constructor({
    password = null,
    secret = null,
    hosted = false,
    ttlMs = DEFAULT_SESSION_TTL_MS,
    rateLimit = {},
    cookieName = SESSION_COOKIE,
  } = {}) {
    this.enabled = typeof password === 'string' && password.length > 0;
    this.hosted = !!hosted;
    // 口令只在 init() 里用一次算成派生值，之后不再持有明文引用。
    this._password = this.enabled ? String(password) : null;
    // 会话签名密钥：显式 secret 优先；否则由口令派生（口令一换，旧会话全部失效）。
    this.signingKey = secret
      ? Buffer.from(String(secret), 'utf8')
      : this.enabled
        ? crypto.createHmac('sha256', Buffer.from(String(password), 'utf8')).update('vndb-cn/session/v1').digest()
        : null;
    this.sessions = this.enabled
      ? new SessionSigner({ secret: this.signingKey, ttlMs, cookieName, secure: this.hosted })
      : null;
    this.rateLimit = new LoginRateLimiter(rateLimit);
    // 口令派生结果在构造时算好并只留在内存里：绝不写盘、绝不进日志。
    this.passwordHash = null;
    this.hashParams = SCRYPT_PARAMS;
  }

  /** 异步准备：算出口令派生值，然后丢掉明文口令引用。server.js 启动时 await 一次。 */
  async init() {
    if (!this.enabled) return this;
    const raw = this._password;
    this._password = null;
    this.passwordHash = await hashPassword(raw);
    return this;
  }

  get ttlMs() {
    return this.sessions?.ttlMs ?? 0;
  }

  /** 现在这个来源能不能尝试登录。 */
  checkLogin(key) {
    if (!this.enabled) return { allowed: true, retryAfterSeconds: 0 };
    return this.rateLimit.check(key);
  }

  /**
   * 校验口令（含限速）。返回值：
   *   {ok:true, token, cookie}
   *   {ok:false, throttled:true, retryAfterSeconds}   —— 被限速，口令根本没验
   *   {ok:false, throttled:false}                     —— 口令不对
   */
  async login(password, { key = 'unknown' } = {}) {
    if (!this.enabled) return { ok: true, token: null, cookie: null, disabled: true };
    const gate = this.rateLimit.check(key);
    if (!gate.allowed) return { ok: false, throttled: true, retryAfterSeconds: gate.retryAfterSeconds };
    const ok = await verifyPassword(password, this.passwordHash);
    if (!ok) {
      const r = this.rateLimit.fail(key);
      return { ok: false, throttled: r.blocked, retryAfterSeconds: r.retryAfterSeconds };
    }
    this.rateLimit.succeed(key);
    const token = this.sessions.issue();
    return { ok: true, token, cookie: this.sessions.cookieFor(token) };
  }

  /** 请求带没带有效会话。enabled=false 时恒为 true（本地模式放行）。 */
  isAuthenticated(cookieHeader, { now } = {}) {
    if (!this.enabled) return true;
    return this.sessions.fromCookieHeader(cookieHeader, now === undefined ? undefined : { now }) !== null;
  }

  /** 退出登录：把当前令牌记进注销表，再给一个过期的 Cookie。 */
  logout(cookieHeader) {
    if (!this.enabled) return { revoked: false, cookie: null };
    const current = this.sessions.fromCookieHeader(cookieHeader);
    const revoked = current ? this.sessions.revoke(current.token) : false;
    return { revoked, cookie: this.sessions.clearCookie() };
  }

  /** 兼容旧调用：只拿清 Cookie 串。 */
  logoutCookie() {
    return this.enabled ? this.sessions.clearCookie() : null;
  }

  sweep() {
    this.rateLimit.sweep();
    this.sessions?.sweepRevoked();
  }
}

/** 由环境变量一步构造 Auth（server.js 与测试共用同一套规则）。 */
export function authFromEnv(env = process.env, { host } = {}) {
  const cfg = configFromEnv(env);
  const found = passwordFromEnv(env);
  const hosted = detectHosted(env, host === undefined ? {} : { host });
  const auth = new Auth({
    password: found?.value ?? null,
    secret: env.SITE_SECRET && found?.key === 'SITE_PASSWORD' ? env.SITE_SECRET : null,
    hosted,
    ttlMs: cfg.sessionTtlMs,
    rateLimit: cfg,
  });
  return auth;
}
