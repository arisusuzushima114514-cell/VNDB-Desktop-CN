'use strict';
// Owns one Node server for the native client; stdin/stdout are private parent pipes.
const { fork } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { createInterface } = require('node:readline');
const path = require('node:path');

const nonce = randomBytes(32).toString('hex');
const say = (value) => process.stdout.write(JSON.stringify(value) + '\n');
let closing = false, ready = false, restarting = false, activePort = null, deadline, fallback, child;
const owned = process.env.VNDB_WPF_OWNED_BRIDGE === '1';
const baseEnv = {
  ...process.env, NODE_OPTIONS: '', PORT: '0', SITE_MODE: 'local',
  SITE_HOST: '127.0.0.1', VNDB_DESKTOP_LAUNCH_NONCE: nonce,
};
delete baseEnv.VNDB_WPF_OWNED_BRIDGE;

function killChild() { try { child?.kill(); } catch {} }
function shutdown() {
  if (closing) return;
  closing = true;
  restarting = false;
  clearTimeout(deadline);
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) { process.exit(); return; }
  if (!ready) { killChild(); return; }
  if (child.connected) child.send({ type: 'VNDB_DESKTOP_STOP' }, () => {});
  fallback = setTimeout(killChild, 4000);
}
function fail(message) {
  if (closing) return;
  process.exitCode = 1;
  say({ type: 'error', message });
  shutdown();
}

process.stdout.on('error', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
const input = createInterface({ input: process.stdin, terminal: false });
input.on('error', shutdown);
input.on('line', (line) => {
  if (line === 'stop') shutdown();
  else if (line === 'start' && owned) start();
});
input.on('close', shutdown);

function start(fixedPort = null) {
  if (closing || child) return;
  clearTimeout(deadline);
  const childEnv = fixedPort ? { ...baseEnv, PORT: String(fixedPort) } : baseEnv;
  try {
    child = fork(path.join(__dirname, 'server.js'), ['--desktop'], {
      cwd: __dirname, env: childEnv, execArgv: [], windowsHide: true,
      // Do not surface upstream payloads or local response bodies in logs.
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    deadline = setTimeout(() => fail('本机服务启动超时，请关闭窗口再重试。'), 15000);
    child.on('error', () => fail('无法启动随包服务，请检查程序目录是否完整。'));
    child.on('message', (msg) => {
      if (closing) return;
      if (msg?.type === 'VNDB_DESKTOP_RESTART' && ready && !restarting) {
        restarting = true;
        clearTimeout(deadline);
        if (child?.connected) child.send({ type: 'VNDB_DESKTOP_STOP' }, () => {});
        fallback = setTimeout(killChild, 4000);
        return;
      }
      if (msg?.type !== 'VNDB_DESKTOP_READY') return;
      if (msg.nonce !== nonce || !Number.isInteger(msg.port) || msg.port < 1 || msg.port > 65535) {
        fail('本机服务握手校验失败。');
        return;
      }
      clearTimeout(deadline);
      if (!ready) {
        ready = true;
        activePort = msg.port;
        say({ type: 'ready', port: msg.port });
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(deadline);
      clearTimeout(fallback);
      child = null;
      if (restarting && !closing) {
        restarting = false;
        setTimeout(() => start(activePort), 150);
        return;
      }
      if (!closing) { say({ type: 'error', message: '本机服务提前退出。' }); process.exitCode = 1; }
      else if (code !== 0 || signal) { process.exitCode = 1; }
      input.close();
      process.stdin.pause();
      process.stdout.end(() => process.exit());
    });
  } catch {
    fail('无法启动随包服务，请检查程序目录是否完整。');
  }
}

if (!process.env.VNDB_DATA_DIR || !/^[0-9a-f]{64}$/.test(process.env.SITE_PASSWORD || '')) {
  fail('独立数据目录或桌面会话初始化失败。');
} else if (!owned) {
  // Existing direct bridge tools do not use the WPF job. The app's private stdin
  // starts us only after job assignment, so the server cannot escape that job.
  start();
} else {
  // Do not linger unarmed if no parent ever sends the private start command.
  deadline = setTimeout(() => fail('本机服务启动超时，请关闭窗口再重试。'), 15000);
}
