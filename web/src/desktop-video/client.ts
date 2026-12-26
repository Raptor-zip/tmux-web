import { VideoPlayer, type VideoEvent } from './player';
import type { VideoCommand } from './worker';

/** 最初の映像がこの時間で出なければあきらめる */
const FIRST_FRAME_MS = 10_000;

const NO_HARDWARE_KEY = 'tmux-web:desktop-video:no-hardware';
/** 使えなかったハードウェア復号は、ブラウザが更新されるまで試し直さない。
 * GPU プロセスごと落ちる環境では、開くたびに試すと端末の描画なども巻き込む
 */
let avoidHardware = (() => { try { return localStorage.getItem(NO_HARDWARE_KEY) === navigator.userAgent; } catch { return false; } })();
const rememberNoHardware = () => {
  avoidHardware = true;
  try { localStorage.setItem(NO_HARDWARE_KEY, navigator.userAgent); } catch { /* このページの間だけ覚える */ }
};

let support: Promise<boolean> | undefined;
/** このブラウザで H.264 の映像を復号できるか（HTTPS か localhost でだけ使える） */
export function videoSupported(): Promise<boolean> {
  return support ??= (async () => {
    if (!window.isSecureContext || typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') return false;
    try { return !!(await VideoDecoder.isConfigSupported({ codec: 'avc1.64002a', codedWidth: 1920, codedHeight: 1200, optimizeForLatency: true })).supported; }
    catch { return false; }
  })();
}

export interface DesktopVideo {
  setPaused(paused: boolean): void;
  close(): void;
}

/** GPU のリセットなどで始め直すまでの間と、1 分間に許す回数 */
const RESTART_MS = 300;
const MAX_RESTARTS = 3;

/** canvas に映像を流し始める。fatal は 1 回だけ届き、そのあとは何も届かない。
 * 始め直すときは canvas を新しい要素に置き換える（描けなくなったキャンバスは元に戻せないため）
 */
export function startDesktopVideo(first: HTMLCanvasElement, url: string, onEvent: (event: VideoEvent) => void): DesktopVideo {
  let canvas = first;
  let done = false, drawn = false, paused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let restarts: number[] = [];
  let engine: { setPaused(paused: boolean): void; close(): void } | null = null;
  const close = () => {
    if (done) return;
    done = true;
    clearTimeout(timer); clearTimeout(restartTimer);
    engine?.close();
  };
  const fatal = (message: string, closed = false) => {
    if (done) return;
    close();
    onEvent({ type: 'fatal', closed, message });
  };
  // 隠れている間は映像が来ないので数えない
  const arm = () => {
    clearTimeout(timer);
    if (!drawn && !paused && !done) timer = setTimeout(() => fatal('映像が届きません'), FIRST_FRAME_MS);
  };
  const receive = (event: VideoEvent) => {
    if (done) return;
    if (event.type === 'fatal') { fatal(event.message, event.closed); return; }
    if (event.type === 'hardware-failed') rememberNoHardware();
    if (event.type === 'drawn') { drawn = true; clearTimeout(timer); }
    if (event.type !== 'restart') { onEvent(event); return; }
    const now = performance.now();
    restarts = [...restarts.filter(at => now - at < 60_000), now];
    engine?.close();
    engine = null;
    if (restarts.length > MAX_RESTARTS) { fatal('GPU のリセットが続いています'); return; }
    drawn = false;
    arm();
    // GPU の再起動を待ってから作る
    restartTimer = setTimeout(() => {
      const next = canvas.cloneNode() as HTMLCanvasElement;
      canvas.replaceWith(next);
      canvas = next;
      try { launch(); } catch (err) { fatal((err as Error).message); }
    }, RESTART_MS);
  };
  const launch = () => {
    engine = startEngine(canvas, url, receive);
    if (paused) engine.setPaused(true);
  };
  launch();
  arm();
  return {
    setPaused(value) {
      if (done || value === paused) return;
      paused = value;
      engine?.setPaused(paused);
      arm();
    },
    close,
  };
}

function startEngine(canvas: HTMLCanvasElement, url: string, receive: (event: VideoEvent) => void) {
  if (typeof Worker === 'undefined' || typeof canvas.transferControlToOffscreen !== 'function') {
    // ワーカーで描けないブラウザでは、このスレッドで復号する。例外は呼び出し元が VNC に切り替える
    return new VideoPlayer(canvas, url, avoidHardware, receive);
  }
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'desktop-video' });
  const send = (command: VideoCommand, transfer: Transferable[] = []) => worker.postMessage(command, transfer);
  worker.onmessage = (event: MessageEvent<VideoEvent>) => receive(event.data);
  worker.onerror = event => receive({ type: 'fatal', closed: false, message: event.message || '映像の処理を開始できません' });
  const offscreen = canvas.transferControlToOffscreen();
  send({ type: 'start', canvas: offscreen, url, avoidHardware }, [offscreen]);
  return {
    setPaused: (paused: boolean) => send({ type: 'pause', paused }),
    close() {
      worker.onmessage = worker.onerror = null;
      send({ type: 'close' });
      // WebSocket を閉じる時間を少しだけ待つ
      setTimeout(() => worker.terminate(), 300);
    },
  };
}
