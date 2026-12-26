/** /ws/desktop-video のメッセージ。数値はすべてビッグエンディアン。サーバー側は server/src/desktop-video.js と native/desktop-video */

export interface VideoConfig {
  codec: string;
  /** 配信する映像の大きさ */
  width: number;
  height: number;
  /** 接続先の画面の大きさ（マウスとカーソルはこの座標） */
  sourceWidth: number;
  sourceHeight: number;
  encoder: string;
}

export interface VideoCursor {
  hotx: number;
  hoty: number;
  /** 0×0 はカーソルなし */
  width: number;
  height: number;
  /** アルファを掛けていない RGBA */
  rgba: Uint8Array<ArrayBuffer>;
}

export type VideoMessage =
  | { type: 'config'; config: VideoConfig }
  | { type: 'frame'; key: boolean; seq: number; time: number; data: Uint8Array<ArrayBuffer> }
  | { type: 'cursor'; cursor: VideoCursor };

const FRAME_HEADER = 10;
const CURSOR_HEADER = 9;
const MAX_SIZE = 16384;

const isSize = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= MAX_SIZE;

/** 1 つの WebSocket メッセージを読む。知らない種類は null（あとから増えても動くように）、壊れていれば例外 */
export function parseVideoMessage(buffer: ArrayBuffer): VideoMessage | null {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (!bytes.length) throw new Error('空の映像メッセージ');
  switch (bytes[0]) {
    case 1: {
      const raw = JSON.parse(new TextDecoder().decode(bytes.subarray(1))) as Partial<VideoConfig> | null;
      if (!raw || typeof raw.codec !== 'string' || !/^avc1\.[0-9a-f]{6}$/i.test(raw.codec) || !isSize(raw.width) || !isSize(raw.height)) {
        throw new Error('映像の設定が正しくありません');
      }
      return { type: 'config', config: {
        codec: raw.codec, width: raw.width, height: raw.height,
        sourceWidth: isSize(raw.sourceWidth) ? raw.sourceWidth : raw.width,
        sourceHeight: isSize(raw.sourceHeight) ? raw.sourceHeight : raw.height,
        encoder: typeof raw.encoder === 'string' ? raw.encoder : '',
      } };
    }
    case 2:
      if (bytes.length <= FRAME_HEADER) throw new Error('映像フレームが途切れています');
      return { type: 'frame', key: (bytes[1] & 1) === 1, seq: view.getUint32(2), time: view.getUint32(6), data: bytes.subarray(FRAME_HEADER) };
    case 3: {
      if (bytes.length < CURSOR_HEADER) throw new Error('カーソルの情報が途切れています');
      const width = view.getUint16(5), height = view.getUint16(7);
      if (bytes.length !== CURSOR_HEADER + width * height * 4) throw new Error('カーソルの大きさが合いません');
      return { type: 'cursor', cursor: { hotx: view.getUint16(1), hoty: view.getUint16(3), width, height, rgba: bytes.slice(CURSOR_HEADER) } };
    }
    default: return null;
  }
}

function control(type: number, value: number): Uint8Array<ArrayBuffer> {
  const record = new Uint8Array(8);
  record[0] = type;
  new DataView(record.buffer).setUint32(4, value);
  return record;
}

/** デコーダーから出てきた（または捨てた）フレームをサーバーへ知らせる。送りすぎを防ぐ流量調整に使う */
export const ackMessage = (seq: number) => control(1, seq);
export const keyframeMessage = () => control(2, 0);
export const pauseMessage = (paused: boolean) => control(3, paused ? 1 : 0);
