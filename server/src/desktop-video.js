import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { desktopEnvironment } from './desktop.js';
import { monitorWebSockets } from './ws-flow.js';

const exec = promisify(execFile);
const DEFAULT_BINARY = fileURLToPath(new URL('../../native/desktop-video/build/desktop-video', import.meta.url));
// 端末間の中継（devices.js）の maxPayload と同じ上限。
export const MAX_MESSAGE = 8 * 1024 * 1024;
// これを超えて送信待ちが溜まったら、ヘルパーの出力を読むのを止める。
const HIGH_WATER = 512 * 1024;
const RECORD_BYTES = 8;

export function desktopVideoOptions(url) {
  const params = new URL(url, 'http://localhost').searchParams;
  const pick = (name, values, fallback) => values.includes(params.get(name)) ? params.get(name) : fallback;
  return {
    scale: pick('scale', ['1', '0.75', '0.5'], '1'),
    interval: pick('interval', ['16', '33', '66', '100'], '33'),
    quality: pick('quality', [...'0123456789'], '6'),
  };
}

/** [u32 長さ][本体] の連続を本体ごとに切り出す。
 * 本体の領域は長さが分かった時点で一度だけ確保し、受信のたびに連結し直さない。
 */
export function createMessageReader(onMessage, onError, maxMessage = MAX_MESSAGE) {
  const header = Buffer.alloc(4);
  let headerBytes = 0, body = null, bodyBytes = 0, failed = false;
  return chunk => {
    let offset = 0;
    while (!failed && offset < chunk.length) {
      if (!body) {
        const n = chunk.copy(header, headerBytes, offset, offset + 4 - headerBytes);
        headerBytes += n; offset += n;
        if (headerBytes < 4) return;
        headerBytes = 0;
        const length = header.readUInt32BE(0);
        if (length === 0 || length > maxMessage) { failed = true; onError(); return; }
        // 小さいフレームの多くは一度に届くので、コピーせずそのまま渡す。
        if (chunk.length - offset >= length) {
          const message = chunk.subarray(offset, offset + length);
          offset += length;
          onMessage(message);
          continue;
        }
        body = Buffer.allocUnsafe(length); bodyBytes = 0;
      }
      const n = chunk.copy(body, bodyBytes, offset);
      bodyBytes += n; offset += n;
      if (bodyBytes === body.length) { const message = body; body = null; onMessage(message); }
    }
  };
}

/** ヘルパーの stdin に渡してよい記録か（1 ack / 2 キーフレーム要求 / 3 一時停止・再開）。 */
export function validRecord(data) {
  if (data.length !== RECORD_BYTES || data[1] || data[2] || data[3]) return false;
  const value = data.readUInt32BE(4);
  return data[0] === 1 || (data[0] === 2 && value === 0) || (data[0] === 3 && value <= 1);
}

/** Close フレームの理由は 123 バイトまで。文字の途中で切らない。 */
function closeReason(reason) {
  let text = '';
  for (const char of reason) { if (Buffer.byteLength(text + char) > 120) break; text += char; }
  return text;
}

/** GPU で符号化した H.264 を、認証済み WebSocket に 1 メッセージずつ流す。
 * 入力は従来どおり /ws/desktop（video=1）が担当する。
 */
export function createDesktopVideo({
  binary = process.env.TMUX_WEB_DESKTOP_VIDEO || DEFAULT_BINARY,
  environment = desktopEnvironment,
  spawnHelper = spawn,
  probeTimeoutMs = 10000,
  statusWaitMs = 800,
  retryMs = 60000,
  startupTimeoutMs = 10000,
  killAfterMs = 1500,
  onViewers = () => {},
} = {}) {
  const sessions = new Set();
  let disposed = false;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  // 無通信のまま切れた端末のために、キャプチャと符号化を続けない。
  monitorWebSockets(wss);

  let cached = null;  // { key, result, at }
  let running = null; // { key, promise }

  async function runProbe() {
    let stdout;
    // 失敗の理由は、終了コードに関係なく標準出力の JSON を優先する。
    try { ({ stdout } = await exec(binary, ['--probe'], { timeout: probeTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 })); }
    catch (err) {
      if (err.killed) return { available: false, error: 'GPU 映像の動作確認がタイムアウトしました' };
      stdout = err.stdout;
    }
    try {
      const result = JSON.parse(String(stdout).trim().split('\n').pop());
      if (result.ok === true) return { available: true, encoder: String(result.encoder) };
      return { available: false, error: String(result.error || 'H.264 で符号化できません').slice(0, 300) };
    } catch { return { available: false, error: 'GPU 映像のヘルパーを実行できません。./install.sh で作り直してください' }; }
  }

  /** 動作確認は実際に 1 枚符号化するため、結果を使い回す。
   * バイナリが更新されたとき、または失敗から一定時間後だけやり直す。
   */
  async function status() {
    let key;
    try { const info = await stat(binary); key = `${info.mtimeMs}:${info.size}:${info.ino}`; }
    catch { cached = null; return { available: false, error: 'GPU 映像のヘルパーがありません。./install.sh で導入できます' }; }
    const current = cached?.key === key ? cached : null;
    if (current && (current.result.available || Date.now() - current.at < retryMs)) return current.result;
    if (running?.key !== key) {
      const probe = { key };
      probe.promise = runProbe().then(result => {
        if (running === probe) { cached = { key, result, at: Date.now() }; running = null; }
        return result;
      });
      running = probe;
    }
    // 画面を開く操作を待たせないよう、長引く確認は待たずに前回の結果を返す。
    let timer;
    const pending = new Promise(resolve => {
      timer = setTimeout(() => resolve(current?.result ?? { available: false, error: 'GPU 映像の動作を確認中です' }), statusWaitMs);
    });
    return Promise.race([running.promise, pending]).finally(() => clearTimeout(timer));
  }

  function connect(ws, options) {
    let child, timer, stderr = '', closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      sessions.delete(cleanup); onViewers(sessions.size);
      clearTimeout(timer);
      if (child) {
        const proc = child;
        const killTimer = setTimeout(() => proc.kill('SIGKILL'), killAfterMs);
        killTimer.unref();
        proc.once('exit', () => clearTimeout(killTimer));
        if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) clearTimeout(killTimer);
        proc.stdin?.end();
        proc.stdout?.destroy();
        proc.kill('SIGTERM');
      }
      ws.resume(); // 読み取りを止めたままだと、切断の応答も受け取れない。
      if (ws.readyState === ws.OPEN) ws.close(1000);
    };
    const fail = reason => {
      if (closed) return;
      if (stderr.trim()) console.error(`[desktop-video] ${reason}: ${stderr.trim()}`);
      if (ws.readyState === ws.OPEN) ws.close(1011, closeReason(reason));
      cleanup();
    };
    sessions.add(cleanup); onViewers(sessions.size);
    ws.once('close', cleanup);
    ws.once('error', cleanup);
    try {
      const env = environment();
      child = spawnHelper(binary, [
        '--display', env.DISPLAY, '--scale', options.scale, '--interval', options.interval, '--quality', options.quality,
      ], { env: { OMP_WAIT_POLICY: 'passive', ...env }, stdio: ['pipe', 'pipe', 'pipe'] }); // 並列処理の待ち時間に CPU を回さない
    } catch (err) { fail(err.message); return; }
    child.once('error', () => fail('GPU 映像のヘルパーを起動できませんでした'));
    child.once('close', () => fail('GPU 映像の配信が終了しました'));
    // spawn に失敗すると標準入出力が無いことがある。通知は error イベントで届く。
    if (!child.stdin || !child.stdout) return;
    child.stderr?.on('data', data => { stderr = (stderr + data).slice(-2000); });
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    timer = setTimeout(() => fail('GPU 映像の開始がタイムアウトしました'), startupTimeoutMs);

    let paused = false;
    const read = createMessageReader(message => {
      if (closed || ws.readyState !== ws.OPEN) return;
      clearTimeout(timer);
      ws.send(message, { binary: true }, err => {
        if (err) { cleanup(); return; }
        if (paused && !closed && ws.bufferedAmount <= HIGH_WATER) { paused = false; child.stdout.resume(); }
      });
      // 途中の P フレームは捨てられない。読み取りを止めてヘルパー側の間引きに任せる。
      if (!paused && ws.bufferedAmount > HIGH_WATER) { paused = true; child.stdout.pause(); }
    }, () => fail('GPU 映像のデータが壊れています'));
    child.stdout.on('data', read);

    child.stdin.on('drain', () => ws.resume());
    ws.on('message', (data, binary) => {
      if (closed || !binary || !validRecord(data) || !child.stdin.writable) return;
      if (!child.stdin.write(data)) ws.pause();
    });
  }

  wss.on('connection', (ws, req) => connect(ws, desktopVideoOptions(req.url)));

  return {
    status,
    get viewers() { return sessions.size; },
    upgrade(req, socket, head) {
      if (disposed) return socket.destroy();
      socket.setNoDelay?.(true);
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    },
    dispose() { disposed = true; for (const close of [...sessions]) close(); wss.close(); },
  };
}
