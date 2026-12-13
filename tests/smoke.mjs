import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
  console.log('[PASS] browse releasedMax & app-updater path/semver guards');

  // 4. Bridge + Server integration test
  const password = crypto.randomBytes(32).toString('hex');
  const bridge = spawn(process.execPath, [path.join(SERVICE, 'bridge.cjs')], {
    cwd: SERVICE,
    env: {
      ...process.env,
      VNDB_DATA_DIR: dataDir,
      VNDB_MEDIA_CACHE_DIR: mediaDir,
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

  for (const p of ['/', '/styles.css', '/brand-icon.png', '/js/app.js', '/js/api.js', '/js/ui.js', '/js/pages-core.js', '/js/pages-personal.js']) {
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

  const exitPromise = new Promise((resolve) => bridge.once('exit', (code) => resolve(code)));
  bridge.stdin.write('stop\n');
  assert.equal(await exitPromise, 0);
  console.log('[PASS] clean shutdown');
  console.log('\nALL SMOKE TESTS PASSED!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
