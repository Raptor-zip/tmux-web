import { auth, headers as identityHeaders } from './helpers/tailscale.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
import { createDesktop, desktopOptions } from '../src/desktop.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await delay(20); }
  throw new Error('timed out');
}
async function fixture(t, options = {}) {
  let spawns = 0, kills = 0, args, socketPath, peer;
  const vnc = net.createServer(socket => { peer = socket; socket.on('error', () => {}); socket.write('RFB 003.008\n'); });
  const desktop = createDesktop({
    probe: async () => ({ display: ':99', width: 640, height: 480, env: {} }),
    spawnVnc: (_cmd, argv) => {
      spawns++; args = argv;
      socketPath = argv[argv.indexOf('-unixsock') + 1];
      vnc.listen(socketPath);
      const proc = new EventEmitter(); proc.stderr = new PassThrough(); proc.exitCode = null;
      proc.kill = () => { kills++; peer?.destroy(); vnc.close(); proc.exitCode = 0; queueMicrotask(() => proc.emit('close', 0)); return true; };
      return proc;
    },
    ...options,
  });
  const server = http.createServer();
  const authentication = auth();
  // Same authentication boundary as index.js: reject before upgrading/spawning.
  server.on('upgrade', (req, socket, head) => {
    if (authentication.authorize(req).status !== 200) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return;
    }
    desktop.upgrade(req, socket, head);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { desktop.dispose(); server.close(); vnc.close(); });
  return { desktop, url: `ws://127.0.0.1:${server.address().port}/ws/desktop`, get spawns() { return spawns; }, get kills() { return kills; }, get args() { return args; }, get socketPath() { return socketPath; }, get peer() { return peer; } };
}

test('desktop is authenticated, bridges binary traffic, uses a private socket, and cleans up on disconnect', async t => {
  const f = await fixture(t);
  const denied = new WebSocket(f.url);
  const [err] = await once(denied, 'error');
  assert.match(err.message, /401/); assert.equal(f.spawns, 0);
  const ws = new WebSocket(f.url, { headers: identityHeaders });
  const [greeting, binary] = await once(ws, 'message');
  assert.equal(greeting.toString(), 'RFB 003.008\n'); assert.equal(binary, true);
  assert.equal((await stat(path.dirname(f.socketPath))).mode & 0o777, 0o700);
  assert.equal(f.args[f.args.indexOf('-rfbport') + 1], '0');
  assert.ok(f.args.includes('-no6')); assert.ok(f.args.includes('-safer')); assert.ok(f.args.includes('-norc'));
  const response = once(f.peer, 'data'); ws.send(Buffer.from([0, 1, 254, 255]));
  assert.deepEqual((await response)[0], Buffer.from([0, 1, 254, 255]));
  assert.equal((await f.desktop.status()).viewers, 1);
  ws.close(); await once(ws, 'close');
  await until(async () => (await f.desktop.status()).viewers === 0);
  await until(async () => { try { await stat(path.dirname(f.socketPath)); return false; } catch { return true; } });
  assert.equal(f.kills, 1);
});

test('unavailable desktop returns a useful status and closes without spawning', async t => {
  const f = await fixture(t, { probe: async () => { throw new Error('X11 unavailable'); } });
  assert.deepEqual(await f.desktop.status(), { available: false, error: 'X11 unavailable', viewers: 0 });
  const ws = new WebSocket(f.url, { headers: identityHeaders });
  const [code, reason] = await once(ws, 'close');
  assert.equal(code, 1011); assert.match(reason.toString(), /X11 unavailable/); assert.equal(f.spawns, 0);
});

test('closing during probe cancels startup and disposal ends active sessions', async t => {
  let release;
  const f = await fixture(t, { probe: () => new Promise(resolve => { release = resolve; }) });
  const ws = new WebSocket(f.url, { headers: identityHeaders }); await once(ws, 'open');
  await until(() => release);
  ws.close(); await once(ws, 'close');
  release({ display: ':99', env: {} }); await delay(30);
  assert.equal(f.spawns, 0);
  f.desktop.dispose();
});

test('server disposal stops a connected desktop process', async t => {
  const f = await fixture(t);
  const ws = new WebSocket(f.url, { headers: identityHeaders }); await once(ws, 'message');
  const closed = once(ws, 'close'); f.desktop.dispose(); await closed;
  assert.equal(f.kills, 1);
});

test('desktop tuning accepts only bounded scale and polling options', () => {
  assert.deepEqual(desktopOptions('/ws/desktop'), { scale: '1', interval: '33' });
  assert.deepEqual(desktopOptions('/ws/desktop?scale=0.5&interval=16'), { scale: '0.5', interval: '16' });
  for (const value of ['0', '-1', '999999', 'NaN', '0.5:in', '1%20-rfbport%205900']) {
    assert.deepEqual(desktopOptions(`/ws/desktop?scale=${value}&interval=${value}`), { scale: '1', interval: '33' });
  }
});

test('desktop applies per-connection scaling and avoids overload sleep without exposing TCP', async t => {
  const f = await fixture(t);
  const ws = new WebSocket(f.url + '?scale=0.75&interval=66', { headers: identityHeaders });
  await once(ws, 'message');
  assert.equal(f.args[f.args.indexOf('-scale') + 1], '0.75');
  assert.equal(f.args[f.args.indexOf('-wait') + 1], '66');
  assert.ok(f.args.includes('-nowait_bog'));
  assert.ok(f.args.includes('-input_eagerly'));
  assert.ok(f.args.includes('-nonap'));
  assert.ok(!f.args.includes('-threads'), 'threaded mode stalls private Unix socket handshakes');
  assert.equal(f.args[f.args.indexOf('-sb') + 1], '0');
  assert.equal(f.args[f.args.indexOf('-speeds') + 1], '0,100000,1');
  assert.equal(f.args[f.args.indexOf('-rfbport') + 1], '0');
  ws.close(); await once(ws, 'close');
  await until(() => f.kills === 1);
});

test('video=1 runs x11vnc for input only and keeps source pixel coordinates', async t => {
  assert.deepEqual(desktopOptions('/ws/desktop?video=1&scale=0.5'), { scale: '0.5', interval: '33', video: true });
  assert.deepEqual(desktopOptions('/ws/desktop?video=true'), { scale: '1', interval: '33' });
  const f = await fixture(t);
  const ws = new WebSocket(f.url + '?video=1&scale=0.5', { headers: identityHeaders });
  await once(ws, 'message');
  assert.ok(f.args.includes('-nofb')); assert.ok(!f.args.includes('-scale'));
  assert.ok(f.args.includes('-input_eagerly')); assert.ok(f.args.includes('-safer'));
  ws.close(); await once(ws, 'close');
  await until(() => f.kills === 1);
});

test('without video=1 the framebuffer path is unchanged', async t => {
  const f = await fixture(t);
  const ws = new WebSocket(f.url, { headers: identityHeaders });
  await once(ws, 'message');
  assert.ok(!f.args.includes('-nofb')); assert.equal(f.args[f.args.indexOf('-scale') + 1], '1');
  ws.close(); await once(ws, 'close');
});
