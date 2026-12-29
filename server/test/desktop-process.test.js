import { headers } from './helpers/tailscale.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import net from 'node:net';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import WebSocket from 'ws';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 250; i++) { if (await check()) return; await delay(20); }
  throw new Error('timed out');
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const record = value => { const b = Buffer.alloc(8); b[0] = 1; b.writeUInt32BE(value, 4); return b; };

// 受け取った記録をそのまま返す、映像ヘルパーの代わり。起動した pid をファイル名で残す。
const HELPER = `#!${process.execPath}
require('node:fs').writeFileSync(__dirname + '/pid-' + process.pid + '-' + process.ppid, '');
const send = body => { const h = Buffer.alloc(4); h.writeUInt32BE(body.length); process.stdout.write(Buffer.concat([h, body])); };
send(Buffer.from('ready'));
process.stdin.on('data', send);
process.stdin.on('end', () => process.exit(0));
`;

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'desktop-process-'));
  const binary = path.join(dir, 'helper.cjs'), devices = path.join(dir, 'devices.json');
  await writeFile(binary, HELPER, { mode: 0o755 });
  const reserve = net.createServer().listen(0, '127.0.0.1'); await once(reserve, 'listening');
  const { port } = reserve.address(); reserve.close(); await once(reserve, 'close');
  await writeFile(devices, JSON.stringify([{ id: 'peer', name: 'Peer', url: `http://127.0.0.1:${port}` }]));
  const server = fork(fileURLToPath(new URL('./helpers/desktop-server.js', import.meta.url)), [], {
    env: { ...process.env, DISPLAY: ':99', TMUX_WEB_DESKTOP_VIDEO: binary, TEST_DEVICES_FILE: devices, TEST_PORT: String(port) },
  });
  const sockets = [];
  t.after(async () => { for (const ws of sockets) ws.terminate(); server.kill('SIGKILL'); await delay(100); await rm(dir, { recursive: true, force: true }); });
  const reply = async key => { for (;;) { const [message] = await once(server, 'message'); if (key in message) return message[key]; } };
  await reply('port');
  return {
    server, reply,
    open(route, options = { headers }) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, options);
      ws.on('error', () => {}); sockets.push(ws);
      return ws;
    },
    helpers: async () => (await readdir(dir)).filter(name => name.startsWith('pid-')).map(name => name.split('-').slice(1).map(Number)),
    viewers: () => { const answer = reply('viewers'); server.send({ type: 'viewers' }); return answer; },
  };
}
const echo = async (ws, value) => { const answer = once(ws, 'message'); ws.send(record(value)); assert.deepEqual((await answer)[0], record(value)); };

for (const [name, route] of [['direct', '/ws/desktop-video'], ['relayed', '/ws/devices/peer/desktop-video?relayed=1']]) {
  test(`${name} desktop traffic keeps flowing while the main process is blocked`, async t => {
    const f = await fixture(t);
    const ws = f.open(route); await once(ws, 'message');
    await echo(ws, 1);
    const blocking = f.reply('blocking'), blocked = f.reply('blocked');
    f.server.send({ type: 'block', ms: 1500 });
    let finished = false; void blocked.then(() => { finished = true; });
    await blocking;
    const started = performance.now();
    for (let i = 0; i < 20; i++) await echo(ws, i);
    assert.ok(performance.now() - started < 1000, '本体が止まっている間も往復できる');
    assert.equal(finished, false);
    await blocked;
    const helpers = await f.helpers();
    assert.ok(helpers.every(([, parent]) => parent !== f.server.pid));
    ws.close(); await once(ws, 'close');
    await until(() => helpers.every(([pid]) => !alive(pid)));
  });
}

test('unauthenticated connections never reach the desktop process', async t => {
  const f = await fixture(t);
  const [err] = await once(f.open('/ws/desktop-video', {}), 'error');
  assert.match(err.message, /401/);
  assert.deepEqual(await f.helpers(), []);
});

test('viewers are reported, and changing a device drops only its relayed connections', async t => {
  const f = await fixture(t);
  const direct = f.open('/ws/desktop-video'); await once(direct, 'message');
  await until(async () => await f.viewers() === 1);
  const relayed = f.open('/ws/devices/peer/desktop-video?relayed=1'); await once(relayed, 'message');
  await until(async () => await f.viewers() === 2);
  const closed = once(relayed, 'close'); f.server.send({ type: 'drop' }); await closed;
  await until(async () => await f.viewers() === 1);
  await echo(direct, 5);
});

test('a crashed desktop process closes its connections and is replaced on the next one', async t => {
  const f = await fixture(t);
  const first = f.open('/ws/desktop-video'); await once(first, 'message');
  const [[helper, worker]] = await f.helpers();
  const closed = once(first, 'close'); process.kill(worker, 'SIGKILL'); await closed;
  await until(() => !alive(helper));
  await until(async () => await f.viewers() === 0);
  const second = f.open('/ws/desktop-video'); await once(second, 'message'); await echo(second, 7);
});

for (const how of ['dispose', 'SIGKILL']) test(`the desktop process stops with the main process (${how})`, async t => {
  const f = await fixture(t);
  const ws = f.open('/ws/desktop-video'); await once(ws, 'message');
  const closed = once(ws, 'close');
  if (how === 'dispose') f.server.send({ type: 'dispose' }); else f.server.kill('SIGKILL');
  await closed;
  const [[helper, worker]] = await f.helpers();
  await until(() => !alive(helper) && !alive(worker));
});

test('connections reset or stranded during the hand-over harm neither process', async t => {
  const f = await fixture(t);
  // 専用プロセスの起動中に切断する。
  for (const wait of [0, 5, 15, 30]) {
    const healthy = f.open('/ws/desktop-video'), reset = f.open('/ws/desktop-video');
    await delay(wait);
    reset._req?.socket?.resetAndDestroy();
    await once(healthy, 'message'); await echo(healthy, wait);
    const [, worker] = (await f.helpers()).find(([, parent]) => alive(parent));
    const closed = once(healthy, 'close'); process.kill(worker, 'SIGKILL'); await closed;
    await until(async () => await f.viewers() === 0); // 本体が終了に気付くまで
  }
  // 止まったプロセスへ渡す途中の接続も、そのプロセスが落ちたら閉じる。
  const first = f.open('/ws/desktop-video'); await once(first, 'message');
  const workers = (await f.helpers()).map(([, parent]) => parent).filter(alive);
  for (const pid of new Set(workers)) process.kill(pid, 'SIGSTOP');
  const stranded = [f.open('/ws/desktop-video'), f.open('/ws/desktop-video'), f.open('/ws/desktop-video')];
  await delay(150);
  stranded[1]._req.socket.resetAndDestroy();
  const closed = Promise.all([stranded[0], stranded[2]].map(ws => new Promise(resolve => ws.once('close', resolve))));
  await delay(50);
  for (const pid of new Set(workers)) process.kill(pid, 'SIGKILL');
  await closed;
  await until(async () => await f.viewers() === 0);
  const next = f.open('/ws/desktop-video'); await once(next, 'message'); await echo(next, 9);
  assert.equal(f.server.exitCode, null);
});
