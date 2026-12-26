import { auth, headers as identityHeaders } from './helpers/tailscale.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import WebSocket from 'ws';
import { createDesktop } from '../src/desktop.js';
import { createDesktopVideo, createMessageReader, desktopVideoOptions, validRecord } from '../src/desktop-video.js';
import { createDevices } from '../src/devices.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 250; i++) { if (await check()) return; await delay(20); }
  throw new Error('timed out');
}
const record = (type, value) => { const b = Buffer.alloc(8); b[0] = type; b.writeUInt32BE(value, 4); return b; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// 本物の代わりに、長さ付きメッセージを出し、受け取った記録をそのまま返すヘルパー。
const HELPER = `#!${process.execPath}
const fs = require('node:fs');
const dir = __dirname;
const send = body => { const h = Buffer.alloc(4); h.writeUInt32BE(body.length); return process.stdout.write(Buffer.concat([h, body])); };
const mode = fs.readFileSync(dir + '/mode', 'utf8');
if (process.argv.includes('--probe')) {
  fs.appendFileSync(dir + '/probes', 'x');
  if (mode === 'probe-fail') { console.log(JSON.stringify({ ok: false, error: 'no encoder' })); process.exit(1); }
  if (mode === 'probe-garbage') { console.log('Segmentation fault'); process.exit(1); }
  if (mode === 'probe-hang') setInterval(() => {}, 1000);
  else console.log(JSON.stringify({ ok: true, encoder: 'h264_vaapi' }));
} else {
  fs.writeFileSync(dir + '/run', JSON.stringify({ pid: process.pid, args: process.argv.slice(2), display: process.env.DISPLAY }));
  if (mode === 'crash') { console.error('XShm failed'); process.exit(3); }
  if (mode === 'oversize') { process.stdout.write(Buffer.from([0x7f, 0xff, 0xff, 0xff])); setInterval(() => {}, 1000); }
  else if (mode === 'silent') setInterval(() => {}, 1000);
  else {
    if (mode === 'stubborn') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
    send(Buffer.from('\\x01{"codec":"avc1.42E020"}'));
    if (mode === 'flood') {
      let seq = 0;
      const more = () => {
        while (seq < 200) { const f = Buffer.alloc(200000, seq & 255); f[0] = 2; f.writeUInt32BE(seq++, 2); if (!send(f)) { process.stdout.once('drain', more); return; } fs.writeFileSync(dir + '/sent', String(seq)); }
      };
      more();
    }
    process.stdin.on('data', data => send(Buffer.concat([Buffer.from([9]), data])));
    if (mode !== 'stubborn') process.stdin.on('end', () => process.exit(0));
  }
}
`;

async function fixture(t, mode = 'echo', options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'desktop-video-'));
  const binary = path.join(dir, 'helper.cjs');
  await writeFile(binary, HELPER, { mode: 0o755 });
  await writeFile(path.join(dir, 'mode'), mode);
  const video = createDesktopVideo({ binary, environment: () => ({ ...process.env, DISPLAY: ':99' }), statusWaitMs: 5000, ...options });
  const server = http.createServer();
  const authentication = auth();
  server.on('upgrade', (req, socket, head) => {
    if (authentication.authorize(req).status !== 200) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    video.upgrade(req, socket, head);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { video.dispose(); server.close(); server.closeAllConnections(); await rm(dir, { recursive: true, force: true }); });
  const read = name => readFile(path.join(dir, name), 'utf8');
  return {
    video, dir, binary, server,
    url: `ws://127.0.0.1:${server.address().port}/ws/desktop-video`,
    probes: async () => (await read('probes').catch(() => '')).length,
    sent: async () => Number(await read('sent').catch(() => '0')),
    run: async () => { await until(() => read('run').then(text => JSON.parse(text)).catch(() => null)); return JSON.parse(await read('run')); },
  };
}
function open(url) {
  const ws = new WebSocket(url, { headers: identityHeaders });
  const messages = [];
  ws.on('message', (data, binary) => messages.push([data, binary]));
  return Object.assign(ws, { messages });
}

test('length-prefixed messages survive every possible chunk split', () => {
  const bodies = [Buffer.from('a'), Buffer.from('hello'), Buffer.alloc(300, 7)];
  const stream = Buffer.concat(bodies.flatMap(b => { const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return [h, b]; }));
  for (const size of [1, 2, 3, 5, 7, 64, stream.length]) {
    const got = [];
    const read = createMessageReader(m => got.push(Buffer.from(m)), assert.fail);
    for (let i = 0; i < stream.length; i += size) read(stream.subarray(i, i + size));
    assert.deepEqual(got, bodies, `chunk size ${size}`);
  }
});

test('empty and oversized messages stop the reader once', () => {
  for (const length of [0, 101]) {
    let errors = 0;
    const h = Buffer.alloc(4); h.writeUInt32BE(length);
    const read = createMessageReader(assert.fail, () => errors++, 100);
    read(h); read(h);
    assert.equal(errors, 1);
  }
});

test('a large message arriving in small chunks is parsed in linear time', () => {
  const h = Buffer.alloc(4); h.writeUInt32BE(8 * 1024 * 1024);
  let size = 0;
  const read = createMessageReader(m => { size = m.length; }, assert.fail);
  const started = performance.now();
  read(h);
  const chunk = Buffer.alloc(1024);
  for (let i = 0; i < 8192; i++) read(chunk);
  assert.equal(size, 8 * 1024 * 1024);
  assert.ok(performance.now() - started < 1000);
});

test('only documented options and control records are accepted', () => {
  assert.deepEqual(desktopVideoOptions('/ws/desktop-video?scale=0.75&interval=16&quality=9'), { scale: '0.75', interval: '16', quality: '9' });
  for (const value of ['', '-1', '10', '--probe', '1%20--display']) {
    assert.deepEqual(desktopVideoOptions(`/ws/desktop-video?scale=${value}&interval=${value}&quality=${value}`), { scale: '1', interval: '33', quality: '6' });
  }
  for (const good of [record(1, 0xffffffff), record(2, 0), record(3, 0), record(3, 1)]) assert.equal(validRecord(good), true);
  const padded = record(1, 5); padded[2] = 1;
  for (const bad of [record(0, 0), record(4, 0), record(2, 1), record(3, 2), padded, Buffer.alloc(7), Buffer.alloc(16)]) assert.equal(validRecord(bad), false);
});

test('video is authenticated, relays messages both ways and stops the helper on disconnect', async t => {
  const f = await fixture(t);
  const [err] = await once(new WebSocket(f.url), 'error');
  assert.match(err.message, /401/);
  const ws = open(f.url + '?scale=0.5&interval=16&quality=8');
  await until(() => ws.messages.length === 1);
  assert.equal(ws.messages[0][0].toString(), '\x01{"codec":"avc1.42E020"}'); assert.equal(ws.messages[0][1], true);
  const { pid, args, display } = await f.run();
  assert.deepEqual(args, ['--display', ':99', '--scale', '0.5', '--interval', '16', '--quality', '8']);
  assert.equal(display, ':99'); assert.equal(f.video.viewers, 1);
  // 不正な記録は届かず、正しい記録だけが順番どおりに届く。
  ws.send('text'); ws.send(Buffer.alloc(8)); ws.send(Buffer.alloc(9, 1));
  const valid = [record(1, 1), record(2, 0), record(3, 1), record(3, 0), record(1, 2)];
  for (const r of valid) ws.send(r);
  const echoed = () => Buffer.concat(ws.messages.slice(1).map(([m]) => m.subarray(1)));
  await until(() => echoed().length >= 40);
  assert.deepEqual(echoed(), Buffer.concat(valid));
  ws.close(); await once(ws, 'close');
  await until(() => !alive(pid)); assert.equal(f.video.viewers, 0);
});

test('a slow viewer pauses the helper without losing or reordering frames', async t => {
  const f = await fixture(t, 'flood');
  const ws = open(f.url); await once(ws, 'open'); ws.pause();
  await delay(700);
  const stalled = await f.sent(); await delay(200);
  assert.ok(stalled < 200, 'the helper must be blocked by backpressure');
  assert.equal(await f.sent(), stalled);
  ws.resume();
  await until(() => ws.messages.length === 201);
  ws.messages.slice(1).forEach(([m], i) => { assert.equal(m.length, 200000); assert.equal(m.readUInt32BE(2), i); assert.equal(m[199999], i & 255); });
  ws.terminate();
});

test('failures close with 1011 and a short Japanese reason', async t => {
  t.mock.method(console, 'error', () => {});
  for (const [mode, pattern, options] of [['crash', /終了しました/], ['oversize', /壊れています/], ['silent', /タイムアウト/, { startupTimeoutMs: 400 }]]) {
    const f = await fixture(t, mode, options);
    const [code, reason] = await once(open(f.url), 'close');
    assert.equal(code, 1011, mode); assert.match(reason.toString(), pattern); assert.ok(reason.length <= 123);
    const { pid } = await f.run(); await until(() => !alive(pid));
  }
  const missing = await fixture(t, 'echo', { binary: '/nonexistent/desktop-video' });
  const [code, reason] = await once(open(missing.url), 'close');
  assert.equal(code, 1011); assert.match(reason.toString(), /起動できません/);
});

test('disposal stops helpers and force-kills one that ignores SIGTERM', async t => {
  const f = await fixture(t, 'stubborn', { killAfterMs: 200 });
  const ws = open(f.url); await until(() => ws.messages.length === 1);
  const { pid } = await f.run();
  const closed = once(ws, 'close'); f.video.dispose(); await closed;
  await until(() => !alive(pid));
});

test('probe result is cached until the binary changes', async t => {
  const f = await fixture(t);
  const ok = { available: true, encoder: 'h264_vaapi' };
  assert.deepEqual(await Promise.all([f.video.status(), f.video.status()]), [ok, ok]);
  assert.deepEqual(await f.video.status(), ok); assert.equal(await f.probes(), 1);
  await writeFile(path.join(f.dir, 'mode'), 'probe-fail');
  await utimes(f.binary, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(await f.video.status(), { available: false, error: 'no encoder' }); assert.equal(await f.probes(), 2);
});

test('probe failures are retried later, and never thrown', async t => {
  const f = await fixture(t, 'probe-garbage', { retryMs: 300 });
  assert.match((await f.video.status()).error, /実行できません/);
  await f.video.status(); assert.equal(await f.probes(), 1);
  await writeFile(path.join(f.dir, 'mode'), 'echo'); await delay(320);
  assert.equal((await f.video.status()).available, true);
  const missing = createDesktopVideo({ binary: '/nonexistent/desktop-video' }); t.after(() => missing.dispose());
  assert.match((await missing.status()).error, /ありません/);
});

test('a hanging probe delays status only briefly and is killed', async t => {
  const f = await fixture(t, 'probe-hang', { statusWaitMs: 100, probeTimeoutMs: 600 });
  const started = performance.now();
  assert.match((await f.video.status()).error, /確認中/);
  assert.ok(performance.now() - started < 400);
  await delay(700);
  assert.match((await f.video.status()).error, /タイムアウト/); assert.equal(await f.probes(), 1);
});

test('desktop status reports video beside the existing fields', async t => {
  const f = await fixture(t);
  const probe = async () => ({ display: ':99', width: 640, height: 480, env: {} });
  const desktop = createDesktop({ probe, video: f.video }); t.after(() => desktop.dispose());
  assert.deepEqual(await desktop.status(), { available: true, width: 640, height: 480, viewers: 0, video: { available: true, encoder: 'h264_vaapi' } });
});

test('device relay carries video, controls and the failure reason', async t => {
  t.mock.method(console, 'error', () => {});
  const f = await fixture(t);
  // 接続先の Tailscale Serve に代わって本人情報を付ける。
  const upgrade = f.server.listeners('upgrade')[0];
  f.server.removeAllListeners('upgrade');
  let requested;
  f.server.on('upgrade', (req, socket, head) => { requested = req.url; Object.assign(req.headers, Object.fromEntries(Object.entries(identityHeaders).map(([k, v]) => [k.toLowerCase(), v]))); upgrade(req, socket, head); });
  const file = path.join(f.dir, 'devices.json');
  await writeFile(file, JSON.stringify([{ id: 'peer', name: 'Peer', url: `http://127.0.0.1:${f.server.address().port}` }]));
  const devices = createDevices({ file });
  const gateway = http.createServer();
  gateway.on('upgrade', (req, socket, head) => { if (!devices.upgrade(req, socket, head, new URL(req.url, 'http://localhost'))) socket.destroy(); });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  t.after(() => { devices.dispose(); gateway.close(); gateway.closeAllConnections(); });
  const url = `ws://127.0.0.1:${gateway.address().port}/ws/devices/peer/desktop-video?scale=0.5&quality=3`;
  const ws = open(url);
  await until(() => ws.messages.length === 1);
  assert.equal(requested, '/ws/desktop-video?scale=0.5&quality=3');
  ws.send(record(1, 42));
  await until(() => ws.messages.length === 2);
  assert.deepEqual(ws.messages[1][0], Buffer.concat([Buffer.from([9]), record(1, 42)]));
  const { pid } = await f.run();
  ws.close(); await until(() => !alive(pid));
  await writeFile(path.join(f.dir, 'mode'), 'crash');
  const [code, reason] = await once(open(url), 'close');
  assert.equal(code, 1011); assert.match(reason.toString(), /終了しました/);
});
