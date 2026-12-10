import { WebSocket } from 'ws';

// Pause the producer until all writes complete. A websocket receiver may emit
// several messages from an already-read chunk after pause(), so count callbacks
// rather than resuming on the first one. Never drop bytes from an RFB stream.
export function createWebSocketForwarder(from, to, onError, maxBuffer = 8 * 1024 * 1024) {
  let pending = 0;
  return (data, binary) => {
    if (to.readyState !== WebSocket.OPEN) return;
    if (to.bufferedAmount + data.length > maxBuffer) { onError(); return; }
    pending++;
    from.pause();
    to.send(data, { binary }, err => {
      pending--;
      if (err) { onError(); return; }
      if (pending === 0 && from.readyState === WebSocket.OPEN) from.resume();
    });
  };
}

// Browsers answer protocol pings even when their page is in the background.
export function monitorWebSockets(wss, intervalMs = 30000) {
  const awaitingPong = new WeakSet();
  wss.on('connection', ws => {
    ws.on('pong', () => awaitingPong.delete(ws));
    ws.on('error', () => ws.terminate());
  });
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (awaitingPong.has(ws)) {
        ws.terminate();
        continue;
      }
      awaitingPong.add(ws);
      ws.ping();
    }
  }, intervalMs);
  timer.unref();
  wss.once('close', () => clearInterval(timer));
}
