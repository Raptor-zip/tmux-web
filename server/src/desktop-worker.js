/** リモートデスクトップの中継だけを行う子プロセス（desktop-process.js が起動する）。
 * 認証は本体が済ませ、認証済みのソケットだけがここへ渡される。
 */
import { createDesktop } from './desktop.js';
import { createDesktopVideo } from './desktop-video.js';
import { createDeviceRelay } from './device-relay.js';

const tell = message => { if (process.connected) process.send(message, () => {}); };
const onViewers = viewers => tell({ viewers });
const services = { desktop: createDesktop({ onViewers }), 'desktop-video': createDesktopVideo({ onViewers }) };
const relay = createDeviceRelay();

process.on('message', (message, socket) => {
  if (message.type === 'drop') { relay.drop(message.device); return; }
  if (message.type !== 'upgrade') return;
  socket?.on('error', () => socket.destroy());
  tell({ received: message.id });
  if (!socket) return; // 渡す前に切れた
  const head = Buffer.from(message.head, 'base64');
  if (message.target) relay.connect(message.req, socket, head, message.target);
  else services[message.kind].upgrade(message.req, socket, head);
});

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  relay.dispose();
  for (const service of Object.values(services)) service.dispose();
  setTimeout(() => process.exit(0), 2000); // x11vnc などの後片付け（1.5 秒で強制終了）を待つ
}
// 本体が異常終了したときも、画面の取り込みを残さない。
process.on('disconnect', stop);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
tell({ ready: true });
