// 本体の代わりのサーバー。指示されると、イベントループを意図的に止める。
import http from 'node:http';
import { createDesktopProcess } from '../../src/desktop-process.js';
import { createDevices } from '../../src/devices.js';
import { auth } from './tailscale.js';

const desktopProcess = createDesktopProcess();
const devices = createDevices({ file: process.env.TEST_DEVICES_FILE, desktopProcess });
const authentication = auth();
const server = http.createServer();
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy()); // index.js と同じ
  // 接続先の Tailscale Serve に代わって本人情報を付ける（中継の 2 段目）。
  if (req.url.includes('relayed')) Object.assign(req.headers, { host: 'pc.test.ts.net:8443', 'tailscale-user-login': 'owner@example.com', 'x-forwarded-proto': 'https' });
  if (authentication.authorize(req).status !== 200) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
  const url = new URL(req.url, 'http://localhost');
  if (!devices.upgrade(req, socket, head, url)) desktopProcess.upgrade(url.pathname.slice('/ws/'.length), req, socket, head);
});
server.listen(Number(process.env.TEST_PORT || 0), '127.0.0.1', () => process.send({ port: server.address().port }));
process.on('message', ({ type, ms }) => {
  if (type === 'block') { process.send({ blocking: true }, () => { const until = performance.now() + ms; while (performance.now() < until); process.send({ blocked: true }); }); }
  if (type === 'viewers') process.send({ viewers: desktopProcess.viewers('desktop-video') });
  if (type === 'drop') desktopProcess.drop('peer');
  if (type === 'dispose') desktopProcess.dispose();
});
process.on('disconnect', () => process.exit());
