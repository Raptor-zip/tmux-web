import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('./desktop-worker.js', import.meta.url));

/** 操作（キーボード・マウス）と映像を、それぞれ専用のプロセスで中継する。
 *
 * 本体は tmux の状態を調べるために子プロセスを何度も起動し、そのたびに全体が止まる
 * （メモリが大きいほど長く、実測で 50〜130 ms が 1.2 秒ごと）。同じプロセスで中継すると、
 * 接続を分けていても操作と映像が一緒に止まる。
 */
export function createDesktopProcess({ worker = WORKER, spawnWorker = fork } = {}) {
  const children = new Map(); // kind -> { proc, viewers, ready, waiting }
  let disposed = false, lastId = 0;

  function start(kind) {
    const current = children.get(kind);
    if (current?.proc.connected) return current;
    // waiting = 専用プロセスが受け取ったと確認できていない接続。それまでは本体側でも持っておく
    const entry = { proc: spawnWorker(worker, [], { execArgv: [] }), viewers: 0, ready: false, waiting: new Map() };
    const gone = () => {
      if (children.get(kind) === entry) children.delete(kind);
      // 渡す途中だった接続を閉じ、ブラウザが待ち続けないようにする。
      for (const { socket } of entry.waiting.values()) socket.destroy();
      entry.waiting.clear();
    };
    entry.proc.on('message', message => {
      if (Number.isInteger(message?.viewers)) entry.viewers = message.viewers;
      if (message?.received) release(entry, message.received);
      if (message?.ready) { entry.ready = true; for (const id of [...entry.waiting.keys()]) hand(entry, id); }
    });
    entry.proc.on('error', err => { console.error(`[${kind}] ${err.message}`); });
    entry.proc.once('disconnect', gone);
    entry.proc.once('exit', gone);
    children.set(kind, entry);
    return entry;
  }

  /** 本体側の控えを閉じる。受け取り済みなら、接続は専用プロセス側で続く */
  function release(entry, id) {
    entry.waiting.get(id)?.socket.destroy();
    entry.waiting.delete(id);
  }

  function hand(entry, id) {
    const { message, socket } = entry.waiting.get(id);
    if (socket.destroyed) { entry.waiting.delete(id); return; }
    entry.proc.send(message, socket, { keepOpen: true }, err => { if (err) release(entry, id); });
  }

  /** 認証済みの接続を専用プロセスへ渡す。target があれば登録デバイスへ中継する */
  function upgrade(kind, req, socket, head, target) {
    // HTTP サーバーの error リスナーはもう外れている。切断されても本体を落とさない。
    socket.on('error', () => socket.destroy());
    if (disposed) { socket.destroy(); return; }
    // 専用プロセスが読むはずのデータを、本体が先に読まないようにする。
    socket.setTimeout(0);
    socket.pause();
    socket._handle?.readStop?.();
    let entry;
    try { entry = start(kind); }
    catch (err) { console.error(`[${kind}] ${err.message}`); socket.destroy(); return; }
    const id = ++lastId;
    entry.waiting.set(id, { socket, message: {
      type: 'upgrade', id, kind, target, head: head.toString('base64'),
      req: { method: req.method, url: req.url, headers: req.headers },
    } });
    // 起動中のプロセスに渡すと、準備が整う前の切断で落ちることがある。ready を待つ
    if (entry.ready) hand(entry, id);
  }

  return {
    upgrade,
    viewers: kind => children.get(kind)?.viewers ?? 0,
    drop(device) {
      for (const entry of children.values()) {
        for (const [id, { message }] of [...entry.waiting]) if (!entry.ready && message.target?.device === device) release(entry, id);
        if (entry.proc.connected) entry.proc.send({ type: 'drop', device }, () => {});
      }
    },
    dispose() { disposed = true; for (const { proc } of children.values()) if (proc.connected) proc.disconnect(); },
  };
}
