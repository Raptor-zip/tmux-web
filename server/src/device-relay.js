import { WebSocket, WebSocketServer } from 'ws';
import { createWebSocketForwarder } from './ws-flow.js';

/** 認証済みの接続を、登録デバイスの WebSocket へつなぐ。
 * 本体（端末・状態通知）と、リモートデスクトップ専用プロセスの両方で使う。
 */
export function createDeviceRelay() {
  const sockets = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });

  /** passReason = 接続先が 1011 で閉じた理由をブラウザへ伝える */
  function connect(req, socket, head, { device, remote, passReason = false }) {
    wss.handleUpgrade(req, socket, head, client => {
      const upstream = new WebSocket(remote, { handshakeTimeout: 8000, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });
      const set = sockets.get(device) || new Set();
      sockets.set(device, set); set.add(client); set.add(upstream);
      const pending = [];
      let pendingBytes = 0;
      const close = () => {
        set.delete(client); set.delete(upstream);
        if (!set.size && sockets.get(device) === set) sockets.delete(device);
        client.terminate(); upstream.terminate();
      };
      const sendUpstream = createWebSocketForwarder(client, upstream, close);
      const sendClient = createWebSocketForwarder(upstream, client, close);
      client.on('message', (data, binary) => {
        if (upstream.readyState === WebSocket.OPEN) sendUpstream(data, binary);
        else if (upstream.readyState === WebSocket.CONNECTING) {
          pendingBytes += data.length;
          if (pendingBytes > 1024 * 1024) { client.close(1009); upstream.terminate(); }
          else pending.push([data, binary]);
        }
      });
      upstream.on('open', () => {
        if (client.readyState !== WebSocket.OPEN) { upstream.close(); return; }
        for (const [data, binary] of pending) sendUpstream(data, binary);
        pending.length = 0;
      });
      upstream.on('message', sendClient);
      client.on('close', close); client.on('error', close);
      upstream.on('close', (code, reason) => {
        if (passReason && code === 1011 && client.readyState === WebSocket.OPEN) client.close(code, reason);
        else close();
      });
      upstream.on('error', close);
    });
  }

  return {
    connect,
    /** デバイスの変更・削除で、その接続をすべて切る */
    drop(device) { for (const ws of [...sockets.get(device) || []]) ws.terminate(); },
    dispose() { for (const set of [...sockets.values()]) for (const ws of [...set]) ws.terminate(); wss.close(); },
  };
}
