import { ackMessage, keyframeMessage, parseVideoMessage, pauseMessage, type VideoConfig, type VideoCursor } from './protocol';

export type VideoEvent =
  | { type: 'config'; config: VideoConfig }
  /** 最初のフレームを描いた */
  | { type: 'drawn' }
  | { type: 'cursor'; cursor: VideoCursor }
  | { type: 'stats'; stats: VideoStats }
  /** このブラウザのハードウェア復号は使えなかった。次の接続では最初から避ける */
  | { type: 'hardware-failed' }
  /** GPU がリセットされ、このキャンバスにはもう描けない。新しいキャンバスで始め直す */
  | { type: 'restart' }
  /** closed = 通信が切れた。それ以外は復号できない */
  | { type: 'fatal'; closed: boolean; message: string };

export interface VideoStats {
  fps: number;
  /** 受信してから描き終えるまで（直近 1 秒の平均 ms） */
  decodeMs: number;
  mbps: number;
}

/** 復号待ちがこれを超えたら、古い映像を追いかけず、キーフレームから追いつき直す */
const MAX_QUEUE = 6;
/** 復号の失敗がこの回数続いたらあきらめる */
const MAX_ERRORS = 4;
/** この枚数を続けて描けたら、それまでの失敗は忘れる */
const HEALTHY_FRAMES = 120;
const KEYFRAME_RETRY_MS = 500;
/** 復号の準備中に溜めておくフレームの数 */
const MAX_WAITING = 120;
/** 復号が追いついているのにフレームがこの時間出てこなければ、次が来るまで抱え込む復号器かもしれない */
const HOLD_MS = 250;
/** 抱え込みがこの回数続いたら、このブラウザではハードウェア復号を使わない（1 回だけなら GPU の一時的な遅れ） */
const MAX_HOLDS = 3;
/** 何も出てこないままこの時間が過ぎたら、この接続だけソフトウェア復号に替える（最初の 1 枚は初期化も含む） */
const SILENT_MS = 1500;

type VideoCanvas = OffscreenCanvas | HTMLCanvasElement;
type Frame = { key: boolean; seq: number; data: Uint8Array<ArrayBuffer>; at: number };

/**
 * 映像の受信・復号・描画。ふだんはワーカーの中で動き、React の処理が重くても表示は遅れない。
 *
 * 描画は 2D キャンバスの drawImage。GPU が使える環境では WebGL2 と同じ速さ（1920x1200 で 1 ms 未満）で、
 * GPU が使えない環境では 4 倍以上速かった（5 ms と 22 ms）。
 */
export class VideoPlayer {
  private ws: WebSocket;
  private ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  private decoder: VideoDecoder | null = null;
  private config: VideoConfig | null = null;
  /** configure の準備ができるまでに届いたフレーム。null = 準備中ではない */
  private waiting: Frame[] | null = null;
  /** 設定が変わったら、前の準備の結果を捨てるための番号 */
  private generation = 0;
  private needKey = true;
  private keyAskedAt = -Infinity;
  private stamp = 0;
  /** 復号に渡して、まだ出てきていないフレーム */
  private pending = new Map<number, { seq: number; at: number }>();
  /** prefer-software = これ以上は切り替えない */
  private acceleration: HardwareAcceleration = 'prefer-hardware';
  private errors = 0;
  private healthy = 0;
  private drawn = false;
  private paused = false;
  private closed = false;
  /** 復号器の出力を待ち始めた時刻と、今の復号器が 1 枚でも出したか */
  private waitingSince = 0;
  private produced = false;
  /** 抱え込みの連続回数。held = いま待っている分は数え終えた */
  private holds = 0;
  private held = false;
  private stall: ReturnType<typeof setTimeout> | undefined;
  private ticker: ReturnType<typeof setInterval>;
  private count = { frames: 0, ms: 0, bytes: 0, idle: false };

  constructor(private canvas: VideoCanvas, url: string, avoidHardware: boolean, private emit: (event: VideoEvent) => void) {
    if (avoidHardware) this.acceleration = 'prefer-software';
    const ctx = canvas.getContext('2d', { alpha: false }) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!ctx) throw new Error('映像を描画できません');
    this.ctx = ctx;
    canvas.addEventListener('contextlost', () => this.restart());
    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => { if (this.paused) this.send(pauseMessage(true)); };
    this.ws.onmessage = event => {
      if (this.closed) return;
      try { this.receive(event.data as ArrayBuffer); }
      catch (err) { this.fail((err as Error).message); }
    };
    this.ws.onclose = event => this.fail(event.reason || '映像の接続が切れました', true);
    this.ticker = setInterval(() => this.report(), 1000);
  }

  /** 見えていない間は配信を止める。戻ったらキーフレームから描き直す */
  setPaused(paused: boolean) {
    if (this.closed || paused === this.paused) return;
    this.paused = paused;
    this.send(pauseMessage(paused));
    if (paused) return;
    this.waitingSince = performance.now();
    this.watch();
    this.askKeyframe(true);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.generation++;
    clearInterval(this.ticker);
    clearTimeout(this.stall);
    this.closeDecoder();
    this.ws.onopen = this.ws.onmessage = this.ws.onclose = null;
    this.ws.close();
  }

  private send(data: Uint8Array<ArrayBuffer>) {
    if (this.ws.readyState === 1 /* OPEN */) this.ws.send(data);
  }

  private fail(message: string, closed = false) {
    if (this.closed) return;
    this.close();
    this.emit({ type: 'fatal', closed, message });
  }

  private restart() {
    if (this.closed) return;
    this.close();
    this.emit({ type: 'restart' });
  }

  private askKeyframe(force = false) {
    const now = performance.now();
    if (!force && now - this.keyAskedAt < KEYFRAME_RETRY_MS) return;
    this.keyAskedAt = now;
    this.send(keyframeMessage());
  }

  private receive(buffer: ArrayBuffer) {
    const message = parseVideoMessage(buffer);
    if (!message) return;
    if (message.type === 'cursor') { this.emit(message); return; }
    if (message.type === 'config') {
      const next = message.config, old = this.config;
      this.config = next;
      this.emit(message);
      // ビットレートだけの変更なら、復号器はそのまま使える（続くキーフレームに SPS/PPS が入っている）
      if (this.decoder && old && old.codec === next.codec && old.width === next.width && old.height === next.height) return;
      void this.prepare();
      return;
    }
    this.count.bytes += buffer.byteLength;
    const frame: Frame = { key: message.key, seq: message.seq, data: message.data, at: performance.now() };
    if (this.waiting) {
      if (this.waiting.length < MAX_WAITING) this.waiting.push(frame);
      else this.discard(frame);
    } else this.decode(frame);
  }

  /** 差分を捨てると以降が崩れるので、必ずキーフレームを頼んでそこから再開する */
  private discard(frame: Frame) {
    this.needKey = true;
    this.send(ackMessage(frame.seq));
    this.askKeyframe();
  }

  private async prepare() {
    const generation = ++this.generation;
    const config = this.config!;
    this.closeDecoder();
    this.needKey = true;
    this.waiting ??= [];
    // スマホなど、ソフトウェア復号を選べない環境では、最後にブラウザに任せる
    const order: HardwareAcceleration[] = this.acceleration === 'prefer-software'
      ? ['prefer-software', 'no-preference'] : ['prefer-hardware', 'no-preference', 'prefer-software'];
    let chosen: VideoDecoderConfig | null = null;
    for (const hardwareAcceleration of order) {
      const candidate: VideoDecoderConfig = {
        codec: config.codec, codedWidth: config.width, codedHeight: config.height, optimizeForLatency: true, hardwareAcceleration,
      };
      const supported = await VideoDecoder.isConfigSupported(candidate).then(result => result.supported, () => false);
      if (this.closed || generation !== this.generation) return;
      if (!supported) continue;
      chosen = candidate;
      if (this.acceleration !== 'prefer-software') this.acceleration = hardwareAcceleration;
      break;
    }
    if (!chosen) { this.fail('このブラウザは映像の形式に対応していません'); return; }
    const decoder: VideoDecoder = new VideoDecoder({
      output: frame => this.output(frame, decoder),
      error: error => { if (this.decoder === decoder) this.recover(error.message); },
    });
    this.decoder = decoder;
    this.produced = this.held = false;
    const waiting = this.waiting ?? [];
    this.waiting = null;
    try { decoder.configure(chosen); }
    catch (err) { waiting.forEach(frame => this.discard(frame)); this.recover((err as Error).message); return; }
    for (const frame of waiting) this.decode(frame);
  }

  private decode(frame: Frame) {
    if (this.closed) return;
    // 作り直しに入ったら、残りは準備ができるまで待たせる
    if (this.waiting) { this.waiting.push(frame); return; }
    const decoder = this.decoder;
    if (!decoder || decoder.state !== 'configured') { this.discard(frame); return; }
    if (this.needKey && !frame.key) { this.discard(frame); return; }
    if (!frame.key && decoder.decodeQueueSize > MAX_QUEUE) { this.discard(frame); return; }
    this.needKey = false;
    const timestamp = this.stamp++;
    if (!this.pending.size) { this.waitingSince = performance.now(); this.held = false; }
    this.pending.set(timestamp, { seq: frame.seq, at: frame.at });
    try { decoder.decode(new EncodedVideoChunk({ type: frame.key ? 'key' : 'delta', timestamp, data: frame.data })); }
    catch (err) { this.recover((err as Error).message); return; }
    this.watch();
  }

  /** ハードウェアの復号器には、次のフレームが来るまで直前の 1 枚を出さないものがある。操作が常に 1 枚遅れて見えるので避ける */
  private watch() {
    clearTimeout(this.stall);
    if (!this.pending.size || this.acceleration === 'prefer-software') return;
    const limit = this.produced && !this.held ? HOLD_MS : SILENT_MS;
    this.stall = setTimeout(() => {
      if (this.closed || this.paused || !this.pending.size) return;
      if (limit === HOLD_MS && ++this.holds < MAX_HOLDS) {
        // もう 1 枚送ってもらう。抱え込んでいただけなら、それに押し出されて出てくる
        this.held = true;
        this.askKeyframe(true);
        this.watch();
        return;
      }
      if (limit === HOLD_MS) this.avoidHardware();
      else this.acceleration = 'prefer-software';
      void this.prepare();
      this.askKeyframe(true);
    }, Math.max(0, this.waitingSince + limit - performance.now()));
  }

  private avoidHardware() {
    if (this.acceleration === 'prefer-software') return;
    this.acceleration = 'prefer-software';
    this.emit({ type: 'hardware-failed' });
  }

  private output(frame: VideoFrame, from: VideoDecoder) {
    if (this.closed || from !== this.decoder) { frame.close(); return; }
    const now = this.pending.get(frame.timestamp);
    // 復号器が出さずに飛ばした分も返す
    for (const [timestamp, { seq }] of this.pending) {
      if (timestamp > frame.timestamp) break;
      this.pending.delete(timestamp);
      this.send(ackMessage(seq));
    }
    this.produced = true;
    this.held = false;
    this.waitingSince = performance.now();
    // 次を待たずに出し切ったなら、抱え込む復号器ではない
    if (!this.pending.size) this.holds = 0;
    const { width, height } = this.config!;
    // 大きさを変えるとキャンバスは消えるので、描く直前に変える
    if (this.canvas.width !== width || this.canvas.height !== height) { this.canvas.width = width; this.canvas.height = height; }
    try { this.ctx.drawImage(frame, 0, 0, width, height); }
    finally { frame.close(); }
    this.watch();
    this.count.frames++;
    if (now) this.count.ms += performance.now() - now.at;
    if (++this.healthy >= HEALTHY_FRAMES) this.errors = 0;
    if (!this.drawn) { this.drawn = true; this.emit({ type: 'drawn' }); }
  }

  /** 復号に失敗したら、復号器を作り直してキーフレームから続ける */
  private recover(message: string) {
    if (this.closed) return;
    // 隠れている間は、ブラウザが復号器を取り上げることがある。失敗には数えない
    if (!this.paused) {
      this.healthy = 0;
      if (++this.errors >= MAX_ERRORS) { this.fail(`映像を復号できません（${message}）`); return; }
      if (this.acceleration !== 'prefer-software') {
        // ハードウェア復号の失敗は GPU プロセスごと落ちていることがある（Chrome 159 + AMD で確認）。
        // そのキャンバスは黒いまま戻らず、contextlost も届かないことがあるので、作り直す
        this.avoidHardware();
        this.restart();
        return;
      }
    }
    void this.prepare();
    this.askKeyframe(true);
  }

  private closeDecoder() {
    clearTimeout(this.stall);
    const decoder = this.decoder;
    this.decoder = null;
    if (decoder && decoder.state !== 'closed') decoder.close();
    for (const { seq } of this.pending.values()) this.send(ackMessage(seq));
    this.pending.clear();
  }

  private report() {
    const { frames, ms, bytes, idle } = this.count;
    // 止まっている間は、0 を 1 回だけ知らせる
    if (!frames && idle) return;
    this.count = { frames: 0, ms: 0, bytes: 0, idle: !frames };
    this.emit({ type: 'stats', stats: { fps: frames, decodeMs: frames ? ms / frames : 0, mbps: bytes * 8 / 1e6 } });
  }
}
