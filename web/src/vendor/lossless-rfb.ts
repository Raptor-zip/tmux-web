import RFB from '@novnc/novnc';
import { desktopEncodings, inputEncodings } from './lossless-encodings';
import type { VideoCursor } from '../desktop-video/protocol';

// noVNC 1.7.0 の core/input/gesturehandler.js にある GH_DRAG。
const GH_DRAG = 8;
const TOUCH_DRAG_THRESHOLD = 8; // CSS px
/** マウス移動を送る間隔の下限。noVNC の 17ms では 60Hz の画面で 1 回おきに待たされる */
const MOUSE_MOVE_DELAY = 8;

/** noVNC 1.7.0 adapter for encoding negotiation and single-finger dragging.
 * Check the adapter and its browser tests when upgrading the pinned noVNC dependency.
 * Encoding IDs are from the RFB protocol / noVNC core/encodings.js.
 */

export class LosslessRFB extends RFB {
  /** 映像方式：noVNC のキャンバスに重ねた、映像を描くキャンバス */
  readonly videoCanvas: HTMLCanvasElement | null = null;
  private videoSize: { width: number; height: number } | null = null;
  private lastMove = '';
  private pointerMove = (event: Event) => this.handleRawMove(event as PointerEvent);

  constructor(target: HTMLElement, url: string, video = false) {
    super(target, url);
    if (video) this.videoCanvas = this.overlayVideo();
    // ボタンを押している間は noVNC が画面全体の覆いで受けるので、document で待つ
    document.addEventListener('pointerrawupdate', this.pointerMove, { passive: true });
    const gestures = this._gestures;
    const move = gestures._touchMove.bind(gestures);
    gestures._touchMove = (id, x, y) => {
      const touch = gestures._tracked[0];
      // noVNC は 50px 未満の移動をタップとみなす。1 本指だけ早めにドラッグを始め、
      // 開始位置から左ボタンを押した状態で、以降の移動と解放は noVNC に任せる。
      if (gestures._tracked.length === 1 && touch.id === id &&
          gestures._state !== GH_DRAG && (gestures._state & GH_DRAG) &&
          Math.hypot(x - touch.firstX, y - touch.firstY) >= TOUCH_DRAG_THRESHOLD) {
        gestures._stopLongpressTimeout();
        gestures._state = GH_DRAG;
        gestures._pushEvent('gesturestart');
      }
      move(id, x, y);
    };
  }

  // Set before the asynchronous handshake; changing a profile reconnects.
  lossless = true;
  protected _sendEncodings() {
    if (this.videoCanvas) { RFB.messages.clientEncodings(this._sock, inputEncodings()); return; }
    RFB.messages.clientEncodings(this._sock, desktopEncodings(this._fbDepth, this._compressionLevel, this.lossless ? null : this.qualityLevel));
  }

  /**
   * ボタンを押す・離す直前に、1px ずらした位置と本来の位置へのポインタ移動を送る。
   * x11vnc は前回と同じ座標のポインタイベントではポインタを動かさないため、その間に
   * 実機のマウスや別の VNC 接続がポインタを動かしていると、クリックがそちらの位置で起きる。
   */
  protected _handleMouseButton(x: number, y: number, bmask: number) {
    this._flushMouseMoveTimer(x, y);
    if (this._rfbConnectionState === 'connected' && !this.viewOnly) {
      const ax = this._display.absX(x), ay = this._display.absY(y);
      const mask = this._mouseButtonMask & 0xff;
      RFB.messages.pointerEvent(this._sock, ax > 0 ? ax - 1 : ax + 1, ay, mask);
      RFB.messages.pointerEvent(this._sock, ax, ay, mask);
    }
    super._handleMouseButton(x, y, bmask);
  }

  /**
   * 押したままのキーをリモート側で離す。noVNC が離すのはブラウザのウィンドウが
   * フォーカスを失ったときだけなので、アプリのショートカット（Alt+数字など）で
   * タブを移ると、リモートでは Alt が押されたままになる。フォーカスが画面から外れたとき、
   * 隠したとき、切断する前にこれを呼ぶ。
   */
  releaseAllKeys() {
    try { this._keyboard?._allKeysUp?.(); } catch { /* 切断済み */ }
  }

  /**
   * 入力・拡大縮小・スクロールは noVNC のキャンバスに任せ、同じ枠の中で映像を重ねる。
   * 枠は noVNC のキャンバスの大きさに従うので、合わせる・原寸・スクロール・リサイズのどれでもずれない。
   * x11vnc は画面を取り込まず真っ黒なので、noVNC のキャンバスは透明にする。
   */
  private overlayVideo() {
    const box = document.createElement('div');
    box.style.cssText = 'position:relative;flex:none;margin:auto';
    const canvas = document.createElement('canvas');
    canvas.className = 'desktop-video';
    canvas.setAttribute('aria-hidden', 'true'); // 操作とフォーカスは noVNC のキャンバスが受け取る
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
    this._canvas.style.margin = '0';
    this._canvas.style.display = 'block';
    this._canvas.style.opacity = '0';
    this._screen.appendChild(box);
    box.append(this._canvas, canvas);
    return canvas;
  }

  /** 接続先の画面の大きさ。マウスの座標はこれに合わせる */
  setVideoSize(width: number, height: number) {
    this.videoSize = { width, height };
    if (this._rfbConnectionState === 'connected' && (this._fbWidth !== width || this._fbHeight !== height)) super._resize(width, height);
  }

  protected _resize(width: number, height: number) {
    super._resize(this.videoSize?.width ?? width, this.videoSize?.height ?? height);
  }

  /** カーソルはブラウザ側で描く。映像の遅れに関係なく、手元のマウスに付いて動く */
  setVideoCursor({ rgba, hotx, hoty, width, height }: VideoCursor) {
    this._updateCursor(rgba, hotx, hoty, width, height);
  }

  /** noVNC の _handleMouseMove と同じ処理で、間隔だけ短い。最後の位置は必ずタイマーで届く */
  protected _handleMouseMove(x: number, y: number) {
    this._mousePos = { x, y };
    if (this._mouseMoveTimer != null) return;
    // pointerrawupdate で送った位置が、あとから mousemove でもう一度来る
    const move = `${x},${y},${this._mouseButtonMask}`;
    if (move === this.lastMove) return;
    const elapsed = Date.now() - this._mouseLastMoveTime;
    if (elapsed >= MOUSE_MOVE_DELAY) {
      this._sendMouse(x, y, this._mouseButtonMask);
      this._mouseLastMoveTime = Date.now();
    } else {
      this._mouseMoveTimer = setTimeout(() => this._handleDelayedMouseMove(), MOUSE_MOVE_DELAY - elapsed);
    }
  }

  protected _sendMouse(x: number, y: number, mask: number) {
    this.lastMove = `${x},${y},${mask}`;
    super._sendMouse(x, y, mask);
  }

  /** mousemove は画面の描き替え（約 16ms ごと）まで待たされる。対応しているブラウザでは、動いた時点で送る */
  private handleRawMove(event: PointerEvent) {
    if (event.pointerType !== 'mouse') return;
    const captured = (document as { captureElement?: Element | null }).captureElement;
    if (captured ? captured !== this._canvas : event.target !== this._canvas) return;
    // noVNC の clientToElement と同じ計算
    const box = this._canvas.getBoundingClientRect();
    const within = (value: number, size: number) => Math.max(0, Math.min(value, size - 1));
    // mousemove の座標は整数。揃えておかないと、同じ位置を別の位置として送り直す
    this._handleMouseMove(within(Math.floor(event.clientX) - box.left, box.width), within(Math.floor(event.clientY) - box.top, box.height));
  }

  protected _disconnect() {
    document.removeEventListener('pointerrawupdate', this.pointerMove);
    super._disconnect();
  }
}
