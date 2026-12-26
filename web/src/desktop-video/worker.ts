import { VideoPlayer, type VideoEvent } from './player';

export type VideoCommand =
  | { type: 'start'; canvas: OffscreenCanvas; url: string; avoidHardware: boolean }
  | { type: 'pause'; paused: boolean }
  | { type: 'close' };

// tsconfig は画面側の DOM 型だけなので、ワーカーの口をここで宣言する
const scope = self as unknown as {
  postMessage(message: VideoEvent, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<VideoCommand>) => void) | null;
};

let player: VideoPlayer | null = null;

scope.onmessage = ({ data }) => {
  if (data.type === 'start') {
    try {
      player = new VideoPlayer(data.canvas, data.url, data.avoidHardware, event =>
        scope.postMessage(event, event.type === 'cursor' ? [event.cursor.rgba.buffer] : []));
    } catch (err) { scope.postMessage({ type: 'fatal', closed: false, message: (err as Error).message }); }
  } else if (data.type === 'pause') player?.setPaused(data.paused);
  else player?.close();
};
