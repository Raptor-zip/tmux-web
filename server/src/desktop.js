import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { WebSocketServer } from 'ws';

const exec = promisify(execFile);
const MAX_BUFFER = 8 * 1024 * 1024;

export function desktopOptions(url) {
  const params = new URL(url, 'http://localhost').searchParams;
  const scale = ['1', '0.75', '0.5'].includes(params.get('scale')) ? params.get('scale') : '1';
  const interval = ['16', '33', '66', '100'].includes(params.get('interval')) ? params.get('interval') : '33';
  // 映像を /ws/desktop-video で送るときは、キーボードとマウスだけを中継する。
  return params.get('video') === '1' ? { scale, interval, video: true } : { scale, interval };
}

export async function probeDesktop() {
  const env = desktopEnvironment();
  const display = env.DISPLAY;
  try { await exec('x11vnc', ['-version'], { env, timeout: 3000 }); }
  catch { throw new Error('リモート操作には x11vnc が必要です。sudo apt install x11vnc x11-xserver-utils で導入してください。'); }
  let stdout;
  try { ({ stdout } = await exec('xrandr', ['--current'], { env, timeout: 3000 })); }
  catch { throw new Error('X11 に接続できません。DISPLAY / XAUTHORITY とログイン状態を確認してください。'); }
  const match = stdout.match(/current\s+(\d+)\s+x\s+(\d+)/);
  if (!match) throw new Error('デスクトップの解像度を取得できません。');
  return { display, width: Number(match[1]), height: Number(match[2]), env };
}

export function desktopEnvironment() {
  const display = process.env.TMUX_WEB_DISPLAY || process.env.DISPLAY;
  if (!display) throw new Error('X11 にログインし、DISPLAY / XAUTHORITY をサービスに引き継いでください。Wayland は未対応です。');
  return { ...process.env, DISPLAY: display };
}

/** 認証済み WebSocket と、0700 のディレクトリ内の VNC ソケットを中継する。
 * VNC の TCP ポートは開かない。切断・起動失敗・終了時は子プロセスも片付ける。
 */
export function createDesktop({ probe = probeDesktop, spawnVnc = spawn, video = null, viewers, onViewers = () => {} } = {}) {
  const sessions = new Set();
  // 中継を別のプロセスで行うときは、接続数もそちらに聞く。
  const countViewers = viewers ?? (() => sessions.size);
  let disposed = false;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });

  async function connect(ws, options) {
    let child, tcp, directory, retry, timer, closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      sessions.delete(cleanup); onViewers(sessions.size);
      clearTimeout(timer); clearTimeout(retry);
      tcp?.destroy();
      if (child) {
        const proc = child;
        proc.kill('SIGTERM');
        const killTimer = setTimeout(() => proc.kill('SIGKILL'), 1500);
        killTimer.unref();
        // Remove socket files only after the process stops using them.
        proc.once('close', () => { clearTimeout(killTimer); if (directory) void rm(directory, { recursive: true, force: true }); });
        if (proc.exitCode !== null && proc.exitCode !== undefined && directory) void rm(directory, { recursive: true, force: true });
      } else if (directory) void rm(directory, { recursive: true, force: true });
      if (ws.readyState === ws.OPEN) ws.close(1000);
    };
    const fail = (reason) => { if (ws.readyState === ws.OPEN) ws.close(1011, Buffer.from(String(reason)).subarray(0, 120).toString('utf8')); cleanup(); };
    sessions.add(cleanup); onViewers(sessions.size);
    ws.once('close', cleanup);
    ws.once('error', cleanup);
    // Register immediately so a client cannot send unbounded input while starting.
    ws.on('message', (data, binary) => {
      if (!binary || !tcp || tcp.connecting) { fail('デスクトップ接続の準備ができていません'); return; }
      if (tcp.writableLength + data.length > MAX_BUFFER) { fail('入力データが多すぎます'); return; }
      if (!tcp.write(data)) ws.pause();
    });
    try {
      const config = await probe();
      if (closed) return;
      directory = await mkdtemp(path.join(tmpdir(), 'tmux-desktop-'));
      if (closed) { await rm(directory, { recursive: true, force: true }); return; }
      const socketPath = path.join(directory, 'vnc');
      child = spawnVnc('x11vnc', [
        '-norc', '-display', config.display, '-unixsock', socketPath,
        '-rfbport', '0', '-timeout', '15', '-no6', '-nopw', '-once', '-shared', '-quiet', '-safer',
        '-xkb', '-repeat', '-xrandr', 'resize',
        // Clipboard text goes through xclip so it keeps its UTF-8 encoding.
        '-nosel',
        // Avoid the automatic overload sleep (up to 1.5 s), and prioritize
        // input without adding a second batching delay after each screen poll.
        '-nowf', '-noscr', '-nowait_bog', '-input_eagerly',
        // Keep idle/blank-screen throttling from delaying the first update.
        // Do not use -threads: x11vnc 0.9.16 stalls its RFB handshake when
        // combined with the private -unixsock transport.
        '-nonap', '-sb', '0',
        // The VNC peer is our local Unix socket, not the browser. LibVNC's
        // synchronous bandwidth/latency probes can stall this loop for seconds
        // behind the websocket bridge. Use local-link estimates instead;
        // client-paced framebuffer requests provide end-to-end flow control.
        '-speeds', '0,100000,1',
        '-wait', options.interval, '-defer', '5', '-setdefer', '0',
        // -nofb は画面を読まずに入力だけを受ける。座標は元の画面の画素のまま扱う。
        ...(options.video ? ['-nofb'] : ['-scale', options.scale]),
      ], { env: config.env, stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.resume();
      child.once('error', () => fail('x11vnc を起動できませんでした'));
      child.once('close', () => fail('デスクトップ配信が終了しました。再接続してください'));
      timer = setTimeout(() => fail('デスクトップへの接続がタイムアウトしました'), 10000);
      const attempt = () => {
        if (closed) return;
        const candidate = net.createConnection(socketPath);
        tcp = candidate;
        candidate.once('error', (err) => {
          if (closed) return;
          if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') retry = setTimeout(attempt, 50);
          else fail('デスクトップへの接続に失敗しました');
        });
        candidate.once('connect', () => {
          clearTimeout(timer);
          candidate.on('drain', () => ws.resume());
          candidate.on('data', (data) => {
            if (ws.readyState !== ws.OPEN) return;
            if (ws.bufferedAmount > MAX_BUFFER) { fail('配信が追いつきません。再接続してください'); return; }
            candidate.pause();
            ws.send(data, { binary: true }, (err) => { if (err) cleanup(); else candidate.resume(); });
          });
          candidate.once('end', () => fail('デスクトップ配信が切断されました'));
          candidate.once('close', cleanup);
        });
      };
      attempt();
    } catch (err) { fail(err.message); }
  }

  return {
    async status() {
      // GPU 映像の確認は画面の確認と並行して行い、応答を遅らせない。
      const videoStatus = video?.status();
      const extra = async () => videoStatus ? { video: await videoStatus } : {};
      try { const { width, height } = await probe(); return { available: true, width, height, viewers: countViewers(), ...await extra() }; }
      catch (err) { return { available: false, error: err.message, viewers: countViewers(), ...await extra() }; }
    },
    upgrade(req, socket, head) {
      if (disposed) return socket.destroy();
      const options = desktopOptions(req.url);
      wss.handleUpgrade(req, socket, head, ws => { void connect(ws, options); });
    },
    dispose() { disposed = true; for (const close of [...sessions]) close(); wss.close(); },
  };
}

// x11vnc versions differ in Unicode clipboard support. Use the X11 clipboard
// directly so Japanese text does not pass through legacy Latin-1 ClientCutText.
export async function readDesktopClipboard() {
  const env = { ...desktopEnvironment(), LC_ALL: 'C' };
  try {
    const { stdout } = await exec('xclip', ['-selection', 'clipboard', '-out', '-target', 'UTF8_STRING'], { env, timeout: 3000, maxBuffer: 1024 * 1024 });
    return stdout;
  } catch (err) {
    if (err.code === 1 && /^Error: target (?:UTF8_STRING|STRING) not available$/.test(err.stderr?.trim())) return '';
    throw new Error('クリップボードを読めません。コピー元と xclip のインストールを確認してください。');
  }
}

export async function writeDesktopClipboard(text) {
  const env = desktopEnvironment();
  await new Promise((resolve, reject) => {
    const proc = spawn('xclip', ['-selection', 'clipboard', '-in'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => { proc.kill(); reject(new Error('クリップボードへの書き込みがタイムアウトしました')); }, 3000);
    proc.once('error', () => { clearTimeout(timer); reject(new Error('文字の貼り付けには xclip が必要です。sudo apt install xclip で導入してください。')); });
    proc.stdin.on('error', () => {});
    proc.once('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('クリップボードに書き込めませんでした')); });
    proc.stdin.end(text, 'utf8');
  });
}
