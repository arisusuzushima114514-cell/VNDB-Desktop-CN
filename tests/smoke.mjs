import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVICE = path.join(ROOT, 'service-v5');

const { validateRecord, importPlayed } = await import(pathToFileURL(path.join(SERVICE, 'src', 'played-store.js')).href);
const { LoginRateLimiter } = await import(pathToFileURL(path.join(SERVICE, 'src', 'auth.js')).href);
const { recommendationBatch } = await import(pathToFileURL(path.join(SERVICE, 'src', 'recommend.js')).href);
const { browseRows } = await import(pathToFileURL(path.join(SERVICE, 'src', 'browse.js')).href);
const { compareSemver, isSafeBundlePath } = await import(pathToFileURL(path.join(SERVICE, 'src', 'app-updater.mjs')).href);
const { localScoreToVndbVote, vndbVoteToLocalScore } = await import(pathToFileURL(path.join(SERVICE, 'src', 'vndb-ulist.mjs')).href);

const baseTmp = process.env.SMOKE_TMP_DIR || os.tmpdir();
const tmpDir = fs.mkdtempSync(path.join(baseTmp, 'vndb-desktop-test-'));
const dataDir = path.join(tmpDir, 'data');
const mediaDir = path.join(tmpDir, 'media-cache');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(mediaDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'played.json'), '{"records":[],"unresolved":[]}\n');

try {
  // 1. played-store zhTitles object/string compatibility & replace dedup
  validateRecord({
    vn: 'v2002',
    title: 'STEINS;GATE',
    zhTitles: [{ lang: 'zh-Hans', title: '命运石之门', official: true }],
    score: 9.5,
  });
  validateRecord({ vn: 'v17', title: 'Ever17', zhTitles: ['时空轮回'], score: 9.0 });

  const impFile = path.join(dataDir, 'test-import.json');
  const impRes = importPlayed(impFile, {
    records: [
      { vn: 'v17', title: 'Ever17', score: 8 },
      { vn: 'v17', title: 'Ever17 updated', score: 9.5 },
    ],
  }, { mode: 'replace' });
  assert.equal(impRes.doc.records.length, 1);
  assert.equal(impRes.doc.records[0].score, 9.5);
  console.log('[PASS] played-store validation & dedup');

  // 2. Auth exponential backoff escalation
  const rl = new LoginRateLimiter({ maxAttempts: 2, windowMs: 1000, blockMs: 1000, maxBlockMs: 8000 });
  rl.fail('ip1');
  const b1 = rl.fail('ip1');
  assert.equal(b1.blocked, true);
  assert.equal(b1.retryAfterSeconds, 1);
  const entry = rl.entries.get('ip1');
  entry.windowStart -= 1500;
  entry.blockedUntil -= 1500;
  rl.fail('ip1');
  const b2 = rl.fail('ip1');
  assert.equal(b2.blocked, true);
  assert.equal(b2.retryAfterSeconds, 2);
  console.log('[PASS] auth exponential backoff');

  // 3. MMR batch diversification
  const fakeVecs = new Map([
    ['v1', { vec: new Map([['t:g1', 1]]), norm: 1 }],
    ['v2', { vec: new Map([['t:g1', 1]]), norm: 1 }],
    ['v3', { vec: new Map([['t:g2', 1]]), norm: 1 }],
  ]);
  const ranked = [
    { id: 'v1', score: 0.90 },
    { id: 'v2', score: 0.89 },
    { id: 'v3', score: 0.80 },
  ];
  const picked = recommendationBatch(ranked, fakeVecs, { batch: 0, limit: 2, lambda: 0.5 });
  assert.deepEqual(picked.items.map((x) => x.id), ['v1', 'v3']);
  console.log('[PASS] recommend MMR batch diversification');

  // 3b. browseRows releasedMax guard & app-updater semver/path security
  const futureFiltered = browseRows([
    { id: 'v1', t: 'Past', rel: '2020-05-01', r: 80, vc: 100, tg: [] },
    { id: 'v2', t: 'Future', rel: '2099-01-01', r: 90, vc: 100, tg: [] },
  ], { sort: 'released', releasedMax: 'today' });
  assert.deepEqual(futureFiltered.items.map((x) => x.id), ['v1']);
  assert.equal(compareSemver('1.2.0', '1.1.9'), 1);
  assert.equal(compareSemver('v1.2.0', '1.2.0'), 0);
  assert.equal(isSafeBundlePath('public/js/app.js'), true);
  assert.equal(isSafeBundlePath('src/app-updater.mjs'), true);
  assert.equal(isSafeBundlePath('user-data/played.json'), false);
  assert.equal(isSafeBundlePath('../VNDB-WPF.exe'), false);
  assert.equal(isSafeBundlePath('data/catalog.jsonl'), false);
  assert.equal(localScoreToVndbVote(9.5), 95);
  assert.equal(localScoreToVndbVote(0.5), 10);
  assert.equal(localScoreToVndbVote(null), null);
  assert.equal(vndbVoteToLocalScore(85), 8.5);
  console.log('[PASS] browse releasedMax, app-updater guards & VNDB vote conversion');

  // 3c. Mock VNDB Kana API server for testing account binding, Ulist import & PATCH score writeback
  let patchedUlist = null;
  const mockKana = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'GET' && u.pathname === '/authinfo') {
        if (req.headers.authorization !== 'Token test-token-1234567890') {
          res.writeHead(401).end('Invalid token');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'u99', username: 'TestPlayer', permissions: ['listread', 'listwrite'] }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/user') {
        const q = u.searchParams.get('q') || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ [q]: { id: 'u99', username: 'TestPlayer' } }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ulist') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          more: false,
          results: [
            { id: 'v2002', vote: 95, voted: 1700000000, finished: '2024-01-02', notes: 'Masterpiece', labels: [{ id: 2, label: 'Finished' }, { id: 7, label: 'Voted' }], vn: { title: 'STEINS;GATE', released: '2009-10-15', rating: 90.2, votecount: 17000, image: { url: 'https://t.vndb.org/cv/92/46492.jpg' } } },
            { id: 'v11', vote: null, voted: null, finished: null, notes: 'Want to play', labels: [{ id: 5, label: 'Wishlist' }], vn: { title: 'Fate/stay night', released: '2004-01-30', rating: 86.1, votecount: 15000, image: null } },
          ],
        }));
        return;
      }
      if (req.method === 'PATCH' && u.pathname.startsWith('/ulist/')) {
        if (req.headers.authorization !== 'Token test-token-1234567890') {
          res.writeHead(401).end('Invalid token');
          return;
        }
        patchedUlist = { path: u.pathname, body: JSON.parse(bodyStr || '{}') };
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'GET' && u.pathname === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-gpt-4o-mini' }, { id: 'mock-deepseek-chat' }] }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
        const reqBody = JSON.parse(bodyStr || '{}');
        const userMsg = reqBody?.messages?.[1]?.content || '';
        const idx = userMsg.lastIndexOf('{"items":[');
        let content = '<think>reasoning...</think>在宁静的海滨小镇，樱花树下的一次偶然邂逅彻底改变了他们的命运。';
        if (idx !== -1) {
          const parsed = JSON.parse(userMsg.slice(idx));
          const arr = parsed.items || [];
          content = JSON.stringify({ items: arr.map((s) => `AI译:${s}`) });
        } else if (userMsg.includes('Time Loop')) {
          content = '时间循环';
        } else if (userMsg.includes('Blue Eyes')) {
          content = '蓝瞳';
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content } }],
        }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          content: [{ type: 'text', text: '这是 Claude 翻译出的中文简介。' }],
        }));
        return;
      }
      if (req.method === 'POST' && u.pathname.endsWith(':generateContent')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: '这是 Gemini 翻译出的中文简介。' }] } }],
        }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/v2/translate') {
        const j = JSON.parse(bodyStr || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          translations: (j.text || []).map(() => ({ text: '这是 DeepL 翻译出的中文简介。' })),
        }));
        return;
      }
      res.writeHead(404).end('not found');
    });
  });
  await new Promise((r) => mockKana.listen(0, '127.0.0.1', r));
  const mockKanaBase = `http://127.0.0.1:${mockKana.address().port}`;

  // 4. Bridge + Server integration test
  const password = crypto.randomBytes(32).toString('hex');
  const bridge = spawn(process.execPath, [path.join(SERVICE, 'bridge.cjs')], {
    cwd: SERVICE,
    env: {
      ...process.env,
      VNDB_DATA_DIR: dataDir,
      VNDB_MEDIA_CACHE_DIR: mediaDir,
      VNDB_KANA_BASE: mockKanaBase,
      SITE_PASSWORD: password,
      VNDB_WPF_OWNED_BRIDGE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('bridge startup timeout')), 12000);
    let buf = '';
    bridge.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'ready') { clearTimeout(timer); resolve(msg.port); }
          else if (msg.type === 'error') { clearTimeout(timer); reject(new Error(msg.message)); }
        } catch {}
      }
    });
    bridge.on('exit', (code) => { clearTimeout(timer); reject(new Error('bridge exited early: ' + code)); });
    bridge.stdin.write('start\n');
  });
  const base = `http://127.0.0.1:${port}`;

  const loginRes = await fetch(`${base}/api/session/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.startsWith('vndb_session='));

  for (const p of ['/', '/styles.css', '/brand-icon.png', '/js/app.js', '/js/api.js', '/js/ui.js', '/js/b50-canvas.js', '/js/pages-core.js', '/js/pages-personal.js']) {
    const r = await fetch(`${base}${p}`, { headers: { Cookie: cookie } });
    assert.equal(r.status, 200, `asset ${p} returned ${r.status}`);
  }
  console.log('[PASS] static assets & session auth');

  const home = await (await fetch(`${base}/api/home`, { headers: { Cookie: cookie } })).json();
  assert.ok(home.catalogCount >= 20, `expected catalogCount >= 20, got ${home.catalogCount}`);
  assert.ok(home.top.length >= 6);

  const catStatus = await (await fetch(`${base}/api/catalog/status`)).json();
  assert.ok(catStatus.vnCount >= 20);
  assert.ok(['user-updated', 'bundled', 'sample'].includes(catStatus.source));
  const appVer = await (await fetch(`${base}/api/app/version`)).json();
  assert.ok(/^\d+\.\d+\.\d+/.test(appVer.appVersion));
  assert.equal(appVer.canHotRestart, true);
  const set0 = await (await fetch(`${base}/api/desktop/settings`, { headers: { Cookie: cookie } })).json();
  assert.equal(set0.closeAction, 'ask');
  const set1 = await (await fetch(`${base}/api/desktop/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ closeAction: 'taskbar' }),
  })).json();
  assert.equal(set1.closeAction, 'taskbar');
  console.log(`[PASS] catalog status (${catStatus.source}, ${catStatus.vnCount} VNs), app version (v${appVer.appVersion}), closeAction settings`);

  const badEnc = await fetch(`${base}/api/vn/%E0%A4%A`, { headers: { Cookie: cookie } });
  assert.equal(badEnc.status, 400);

  const ssrf = await fetch(`${base}/api/media?url=${encodeURIComponent('https://example.com/a.jpg')}`, { headers: { Cookie: cookie } });
  assert.equal(ssrf.status, 400);

  const fav1 = await (await fetch(`${base}/api/favorites/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ records: [{ vn: 'v2002', note: 'SG' }, { vn: 'bad', note: 'x' }] }),
  })).json();
  assert.equal(fav1.added, 1);
  assert.equal(fav1.invalid, 1);

  const fav2 = await (await fetch(`${base}/api/favorites/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify([{ vn: 'v2002', note: 'dup' }, { vn: 'v17', note: 'E17' }]),
  })).json();
  assert.equal(fav2.added, 1);
  assert.equal(fav2.skipped, 1);
  assert.equal(fav2.count, 2);
  console.log('[PASS] home, malformed URL guard, media SSRF guard, favorites import');

  // 5. VNDB account binding, Ulist preview/import & optional score writeback
  const acc0 = await (await fetch(`${base}/api/vndb/account`, { headers: { Cookie: cookie } })).json();
  assert.equal(acc0.connected, false);
  const acc1 = await (await fetch(`${base}/api/vndb/account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ token: 'test-token-1234567890' }),
  })).json();
  assert.equal(acc1.connected, true);
  assert.equal(acc1.username, 'TestPlayer');
  assert.equal(acc1.canWrite, true);
  assert.ok(!('token' in acc1), 'must never leak raw VNDB token');

  const prev = await (await fetch(`${base}/api/vndb/ulist/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ user: 'TestPlayer' }),
  })).json();
  assert.equal(prev.counts.total, 2);
  assert.equal(prev.counts.finished, 1);
  assert.equal(prev.counts.wishlist, 1);

  const imp = await (await fetch(`${base}/api/vndb/ulist/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ syncId: prev.syncId, includeFinished: true, includeVoted: true, includeWishlist: true }),
  })).json();
  assert.equal(imp.playedAdded, 1);
  assert.equal(imp.favAdded, 1);

  const updSync = await (await fetch(`${base}/api/played/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ vn: 'v2002', score: 9.8, comments: ['Great!'], syncVndb: true }),
  })).json();
  assert.equal(updSync.ok, true);
  assert.equal(updSync.vndbSync.ok, true);
  assert.equal(patchedUlist?.path, '/ulist/v2002');
  assert.equal(patchedUlist?.body?.vote, 98);
  assert.equal(patchedUlist?.body?.notes, 'Great!');

  patchedUlist = null;
  const pushOne = await (await fetch(`${base}/api/vndb/ulist/push-item`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ vn: 'v2002', includeNotes: false, includeDate: true, setFinishedLabel: true }),
  })).json();
  assert.equal(pushOne.ok, true);
  assert.equal(patchedUlist?.path, '/ulist/v2002');
  assert.equal(patchedUlist?.body?.vote, 98);
  assert.equal('notes' in (patchedUlist?.body || {}), false);
  console.log('[PASS] VNDB account bind, Ulist import, push-item & optional PATCH score writeback');

  // 6. Universal External AI Translator (OpenAI, Claude, Gemini, DeepL + fallback to native)
  const ai0 = await (await fetch(`${base}/api/ai-translate/config`, { headers: { Cookie: cookie } })).json();
  assert.equal(ai0.enabled, false);
  assert.equal(ai0.active, false);
  assert.ok(Array.isArray(ai0.presets) && ai0.presets.length >= 10);

  const aiModels = await (await fetch(`${base}/api/ai-translate/models`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ protocol: 'openai', baseUrl: `${mockKanaBase}/v1`, apiKey: 'sk-test-123456789' }),
  })).json();
  assert.equal(aiModels.ok, true);
  assert.ok(aiModels.models.includes('mock-deepseek-chat'));

  const ai1 = await (await fetch(`${base}/api/ai-translate/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      enabled: true,
      presetId: 'deepseek',
      protocol: 'openai',
      baseUrl: `${mockKanaBase}/v1`,
      model: 'mock-deepseek-chat',
      apiKey: 'sk-test-secret-9999',
    }),
  })).json();
  assert.equal(ai1.active, true);
  assert.equal(ai1.hasKey, true);
  assert.ok(!('apiKey' in ai1), 'must never leak raw AI apiKey');

  const testOpenAi = await (await fetch(`${base}/api/ai-translate/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ sampleText: 'Hello VN world' }),
  })).json();
  assert.equal(testOpenAi.ok, true);
  assert.ok(testOpenAi.translated.includes('海滨小镇') && !testOpenAi.translated.includes('<think>'));

  // Verify non-blocking full-site AI term queue + /api/ai-translate/terms/poll
  const browseAi = await (await fetch(`${base}/api/browse?results=5`, { headers: { Cookie: cookie } })).json();
  assert.ok(Array.isArray(browseAi.items) && browseAi.items.length > 0);
  let pollRes = null;
  for (let i = 0; i < 15; i++) {
    pollRes = await (await fetch(`${base}/api/ai-translate/terms/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        items: [
          { domain: 'tag', text: 'Time Loop' },
          { domain: 'tag', text: 'Childhood Friend' },
          { domain: 'trait', text: 'Blue Eyes' },
        ],
      }),
    })).json();
    if (pollRes.resolved?.['tag\u0000Time Loop'] && pollRes.resolved?.['tag\u0000Childhood Friend'] && pollRes.resolved?.['trait\u0000Blue Eyes']) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(pollRes?.resolved?.['tag\u0000Time Loop']);
  assert.ok(pollRes?.resolved?.['tag\u0000Childhood Friend']);
  assert.equal(pollRes?.resolved?.['trait\u0000Blue Eyes'], '蓝瞳');
  const aiCfgAfter = await (await fetch(`${base}/api/ai-translate/config`, { headers: { Cookie: cookie } })).json();
  assert.equal(aiCfgAfter.fullTranslate, true);

  const testClaude = await (await fetch(`${base}/api/ai-translate/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ sampleText: 'Hello', config: { protocol: 'anthropic', baseUrl: mockKanaBase, model: 'claude-3-5-haiku-latest' } }),
  })).json();
  assert.ok(testClaude.translated.includes('Claude'));

  const testGemini = await (await fetch(`${base}/api/ai-translate/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ sampleText: 'Hello', config: { protocol: 'gemini', baseUrl: mockKanaBase, model: 'gemini-2.5-flash' } }),
  })).json();
  assert.ok(testGemini.translated.includes('Gemini'));

  const testDeepL = await (await fetch(`${base}/api/ai-translate/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ sampleText: 'Hello', config: { protocol: 'deepl', baseUrl: mockKanaBase } }),
  })).json();
  assert.ok(testDeepL.translated.includes('DeepL'));

  const clr = await (await fetch(`${base}/api/ai-translate/clear-cache`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: '{}',
  })).json();
  assert.equal(clr.ok, true);

  const aiReset = await (await fetch(`${base}/api/ai-translate/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ reset: true }),
  })).json();
  assert.equal(aiReset.active, false);
  console.log('[PASS] external AI translator (OpenAI/Claude/Gemini/DeepL + models + cache clear + native reset)');

  // 7. Galgame B50 objective rating calculation (local + VNDB online source)
  const b50Local = await (await fetch(`${base}/api/b50`, { headers: { Cookie: cookie } })).json();
  assert.equal(b50Local.ok, true);
  assert.ok(b50Local.summary.totalRating > 0);
  assert.ok(b50Local.summary.frame && typeof b50Local.summary.frame.name === 'string');
  assert.ok(b50Local.summary.dan && typeof b50Local.summary.dan.name === 'string');

  const b50Vndb = await (await fetch(`${base}/api/b50`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ source: 'vndb', user: 'TestPlayer', splitMode: 'all' }),
  })).json();
  assert.equal(b50Vndb.ok, true);
  assert.equal(b50Vndb.summary.source, 'vndb');
  assert.equal(b50Vndb.b35.length, 1);
  assert.equal(b50Vndb.b35[0].vn, 'v2002');
  assert.equal(b50Vndb.b35[0].rank, 'SSS+');
  console.log('[PASS] Galgame B50 objective rating engine (local & VNDB online source)');

  // 8. QQ OneBot v11 Bridge (private token bind, group leak guard, /gal b50 offscreen render pipeline)
  const qq0 = await (await fetch(`${base}/api/qq-bot/status`, { headers: { Cookie: cookie } })).json();
  assert.equal(qq0.enabled, false);

  const grpBlock = await (await fetch(`${base}/api/qq-bot/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ text: '/gal token test-token-1234567890', qq: '88888', messageType: 'group' }),
  })).json();
  assert.ok(grpBlock.text.includes('请勿在群聊发送'));

  const privBind = await (await fetch(`${base}/api/qq-bot/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ text: '/gal token test-token-1234567890', qq: '88888', messageType: 'private' }),
  })).json();
  assert.ok(privBind.text.includes('TestPlayer'));

  const qqAfterBind = await (await fetch(`${base}/api/qq-bot/status`, { headers: { Cookie: cookie } })).json();
  assert.equal(qqAfterBind.bindingCount, 1);
  assert.ok(!JSON.stringify(qqAfterBind).includes('test-token-1234567890'), 'must never leak raw QQ bound VNDB token');

  // Simulate /gal b50 and fulfill its offscreen render job concurrently
  const simPromise = fetch(`${base}/api/qq-bot/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ text: '/gal b50 all', qq: '88888', messageType: 'group' }),
  }).then((r) => r.json());
  let pickedJob = null;
  for (let i = 0; i < 20; i++) {
    const pr = await (await fetch(`${base}/api/qq-bot/pending-render`, { headers: { Cookie: cookie } })).json();
    if (pr.job) { pickedJob = pr.job; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(pickedJob && pickedJob.jobId && pickedJob.data?.b35?.length === 1);
  await fetch(`${base}/api/qq-bot/render-result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ jobId: pickedJob.jobId, pngBase64: 'data:image/png;base64,iVBORw0KGgo=' }),
  });
  const simDone = await simPromise;
  assert.equal(simDone.ok, true);
  assert.ok(simDone.imageDataUrl?.startsWith('data:image/png;base64,'));
  assert.ok(simDone.text.includes('TestPlayer'));

  const unb = await (await fetch(`${base}/api/qq-bot/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ text: '/gal unbind', qq: '88888', messageType: 'private' }),
  })).json();
  assert.ok(unb.text.includes('解除'));
  console.log('[PASS] QQ OneBot v11 bridge (group token guard, private bind, /gal b50 offscreen render & unbind)');

  const exitPromise = new Promise((resolve) => bridge.once('exit', (code) => resolve(code)));
  bridge.stdin.write('stop\n');
  assert.equal(await exitPromise, 0);
  mockKana.close();
  console.log('[PASS] clean shutdown');
  console.log('\nALL SMOKE TESTS PASSED!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
