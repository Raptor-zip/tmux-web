declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, url: string);
    scaleViewport: boolean;
    clipViewport: boolean;
    resizeSession: boolean;
    viewOnly: boolean;
    compressionLevel: number;
    qualityLevel: number;
    focusOnClick: boolean;
    /** 画面の外側（縮小したときの余白）の色 */
    background: string;
    protected _sock: unknown;
    protected _fbDepth: number;
    protected _compressionLevel: number;
    /** noVNC 1.7.0 のタッチジェスチャー認識器 */
    protected _gestures: {
      _state: number;
      _tracked: { id: number; firstX: number; firstY: number }[];
      _touchMove(id: number, x: number, y: number): void;
      _stopLongpressTimeout(): void;
      _pushEvent(type: 'gesturestart'): void;
    };
    /** noVNC 内部のキーボード。押したままのキーを離す API が公開されていないため参照する */
    protected _keyboard?: { _allKeysUp?(): void };
    /** 画面の入れ物（スクロールする枠）と、入力を受けるキャンバス */
    protected _screen: HTMLDivElement;
    protected _canvas: HTMLCanvasElement;
    protected _fbWidth: number;
    protected _fbHeight: number;
    protected _resize(width: number, height: number): void;
    protected _disconnect(): void;
    protected _updateCursor(rgba: Uint8Array, hotx: number, hoty: number, width: number, height: number): void;
    protected _rfbConnectionState: string;
    protected _display: { absX(x: number): number; absY(y: number): number };
    /** マウス移動の間引き */
    protected _mousePos: { x?: number; y?: number };
    protected _mouseButtonMask: number;
    protected _mouseMoveTimer: ReturnType<typeof setTimeout> | null;
    protected _mouseLastMoveTime: number;
    protected _handleMouseMove(x: number, y: number): void;
    protected _handleDelayedMouseMove(): void;
    protected _flushMouseMoveTimer(x: number, y: number): void;
    protected _handleMouseButton(x: number, y: number, bmask: number): void;
    protected _sendMouse(x: number, y: number, mask: number): void;
    static messages: {
      clientEncodings(sock: unknown, encodings: number[]): void;
      pointerEvent(sock: unknown, x: number, y: number, mask: number): void;
    };
    disconnect(): void;
    focus(): void;
    sendKey(keysym: number, code?: string, down?: boolean): void;
    sendCtrlAltDel(): void;
    clipboardPasteFrom(text: string): void;
  }
}
