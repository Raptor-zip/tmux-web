import { videoScale } from '../src/desktop-video/scale';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ackMessage, keyframeMessage, parseVideoMessage, pauseMessage } from '../src/desktop-video/protocol';
import { VideoPlayer, type VideoEvent } from '../src/desktop-video/player';
import { inputEncodings } from '../src/vendor/lossless-encodings';
import { desktopPresets, parseDesktopSettings, vncSettings } from '../src/desktop-settings';

const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap(part => typeof part === 'string' ? [...new TextEncoder().encode(part)] : part)).buffer;
const configBytes = (extra = {}) => bytes([1], JSON.stringify({ codec: 'avc1.64002A', width: 960, height: 600, sourceWidth: 1920, sourceHeight: 1200, encoder: 'h264_vaapi', ...extra }));
const frameBytes = (seq: number, key: boolean) => bytes([2, key ? 1 : 0, 0, 0, seq >> 8, seq & 255, 0xff, 0xff, 0xff, 0xfe, 0, 0, 0, 1, 0x65]);

test('video messages are read as big-endian and broken ones are rejected', () => {
  assert.deepEqual(parseVideoMessage(configBytes()), { type: 'config', config: { codec: 'avc1.64002A', width: 960, height: 600, sourceWidth: 1920, sourceHeight: 1200, encoder: 'h264_vaapi' } });
  const frame = parseVideoMessage(frameBytes(0x1234, true));
  assert.ok(frame?.type === 'frame');
  assert.deepEqual([frame.key, frame.seq, frame.time, [...frame.data]], [true, 0x1234, 0xfffffffe, [0, 0, 0, 1, 0x65]]);
  const cursor = parseVideoMessage(bytes([3, 0, 4, 0, 5, 0, 2, 0, 1, 1, 2, 3, 4, 5, 6, 7, 8]));
  assert.ok(cursor?.type === 'cursor');
  assert.deepEqual([cursor.cursor.hotx, cursor.cursor.hoty, cursor.cursor.width, cursor.cursor.height, [...cursor.cursor.rgba]], [4, 5, 2, 1, [1, 2, 3, 4, 5, 6, 7, 8]]);
  const hidden = parseVideoMessage(bytes([3, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.ok(hidden?.type === 'cursor' && hidden.cursor.width === 0);
  assert.equal(parseVideoMessage(bytes([99, 1])), null, 'unknown types are skipped');
  for (const broken of [bytes([]), bytes([2, 1, 0]), bytes([3, 0, 0, 0, 0, 0, 9, 0, 9, 1]), configBytes({ codec: 'vp8' }), configBytes({ width: 0 }), bytes([1], 'null')]) {
    assert.throws(() => parseVideoMessage(broken));
  }
});

test('client records are 8 bytes with a big-endian value', () => {
  assert.deepEqual([...ackMessage(0x80000001)], [1, 0, 0, 0, 0x80, 0, 0, 1]);
  assert.deepEqual([...keyframeMessage()], [2, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([...pauseMessage(true)], [3, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual([...pauseMessage(false)], [3, 0, 0, 0, 0, 0, 0, 0]);
});

test('the input-only connection asks for no JPEG or VNC cursor and lets the blank picture compress', () => {
  const encodings = inputEncodings();
  for (const id of [-239, 0x574d5664, -313, -23]) assert.ok(!encodings.includes(id));
  // x11vnc が最初に送る真っ黒な画面を、9 MB の Raw で受け取らない
  assert.equal(encodings[0], 7);
  assert.ok(encodings.indexOf(16) < encodings.indexOf(0));
  for (const id of [0, -223, -258, -316]) assert.ok(encodings.includes(id));
});

test('saved settings move to video unless lossless was chosen', () => {
  const { label: _label, ...gpu } = desktopPresets.gpu;
  assert.deepEqual(parseDesktopSettings(null), gpu);
  for (const id of ['lan', 'responsive', 'balanced'] as const) {
    const { label: _name, video: _video, ...preset } = desktopPresets[id];
    assert.deepEqual(parseDesktopSettings(preset), gpu, `the former ${id} preset does not carry its VNC compromises over`);
    assert.deepEqual(parseDesktopSettings({ ...preset, video: false }), { ...preset, video: false });
  }
  const old = { lossless: false, quality: 5, compression: 0, scale: '0.75', interval: '16' };
  assert.deepEqual(parseDesktopSettings(old), { ...old, video: true });
  assert.deepEqual(parseDesktopSettings({ ...old, lossless: true }), { ...old, lossless: true, video: false });
  assert.equal(parseDesktopSettings({ ...old, video: false }).video, false, 'an explicit VNC choice is kept');
  assert.equal(Object.keys(desktopPresets)[0], 'gpu');
  const { label: _balanced, ...balanced } = desktopPresets.balanced;
  assert.deepEqual(vncSettings(gpu), balanced, 'the untouched video preset falls back to the former default');
  assert.deepEqual(vncSettings({ ...gpu, quality: 8 }), { ...gpu, quality: 8, video: false });
});

class FakeSocket {
  static last: FakeSocket;
  readyState = 1;
  sent: number[][] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((event: { reason: string }) => void) | null = null;
  constructor() { FakeSocket.last = this; }
  send(data: Uint8Array) { this.sent.push([data[0], new DataView(data.buffer).getUint32(4)]); }
  close() { this.closed = true; }
  push(data: ArrayBuffer) { this.onmessage?.({ data }); }
  take() { const sent = this.sent; this.sent = []; return sent; }
}
type Init = { output(frame: unknown): void; error(error: Error): void };
class FakeDecoder {
  static all: FakeDecoder[] = [];
  static supported = ['prefer-hardware', 'no-preference', 'prefer-software'];
  static async isConfigSupported(config: VideoDecoderConfig) { return { supported: FakeDecoder.supported.includes(config.hardwareAcceleration!) }; }
  state = 'unconfigured';
  decodeQueueSize = 0;
  config?: VideoDecoderConfig;
  chunks: { type: string; timestamp: number }[] = [];
  constructor(private init: Init) { FakeDecoder.all.push(this); }
  configure(config: VideoDecoderConfig) { this.state = 'configured'; this.config = config; }
  decode(chunk: { type: string; timestamp: number }) { this.chunks.push(chunk); }
  close() { this.state = 'closed'; }
  emit(index = this.chunks.length - 1) { let closed = false; this.init.output({ timestamp: this.chunks[index].timestamp, close() { closed = true; } }); assert.ok(closed, 'VideoFrame is closed'); }
  crash() { this.state = 'closed'; this.init.error(new Error('boom')); }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

function setup(avoidHardware = false) {
  FakeDecoder.all = [];
  FakeDecoder.supported = ['prefer-hardware', 'no-preference', 'prefer-software'];
  Object.assign(globalThis, { WebSocket: FakeSocket, VideoDecoder: FakeDecoder, EncodedVideoChunk: class { constructor(init: object) { Object.assign(this, init); } } });
  const events: VideoEvent[] = [];
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }), addEventListener() {} };
  const player = new VideoPlayer(canvas as unknown as OffscreenCanvas, 'ws://x', avoidHardware, event => events.push(event));
  return { player, events, canvas, socket: FakeSocket.last, decoder: () => FakeDecoder.all.at(-1)! };
}

test('player waits for a keyframe, acknowledges every frame and never skips a delta silently', async () => {
  const { player, events, canvas, socket, decoder } = setup();
  socket.push(configBytes());
  socket.push(frameBytes(1, true)); // 復号の準備中に届いても失わない
  socket.push(frameBytes(2, false));
  await settle();
  assert.deepEqual(decoder().chunks.map(chunk => chunk.type), ['key', 'delta']);
  assert.equal(decoder().config?.optimizeForLatency, true);
  assert.deepEqual(socket.take(), []);
  decoder().emit(0);
  assert.deepEqual(socket.take(), [[1, 1]]);
  assert.deepEqual([canvas.width, canvas.height], [960, 600]);
  assert.equal(events.filter(event => event.type === 'drawn').length, 1);

  decoder().decodeQueueSize = 7;
  socket.push(frameBytes(3, false));
  assert.deepEqual(socket.take(), [[1, 3], [2, 0]], 'a full queue asks for a keyframe');
  decoder().decodeQueueSize = 0;
  socket.push(frameBytes(4, false));
  assert.deepEqual(socket.take(), [[1, 4]], 'later deltas are unusable until that keyframe');
  socket.push(frameBytes(5, true));
  assert.equal(decoder().chunks.length, 3);
  decoder().emit();
  assert.deepEqual(socket.take(), [[1, 2], [1, 5]], 'frames skipped by the decoder are acknowledged too');

  // ビットレートだけの変更では復号器を作り直さない。大きさが変われば作り直す
  socket.push(configBytes());
  assert.equal(FakeDecoder.all.length, 1);
  socket.push(configBytes({ width: 480, height: 300 }));
  socket.push(frameBytes(6, true));
  await settle();
  assert.equal(FakeDecoder.all.length, 2);
  assert.equal(FakeDecoder.all[0].state, 'closed');
  decoder().emit();
  assert.deepEqual([canvas.width, canvas.height], [480, 300]);
  player.close();
  assert.ok(socket.closed && decoder().state === 'closed');
});

test('player pauses, resumes with a keyframe, and starts over without hardware decoding after a failure', async () => {
  const { player, events, socket, decoder } = setup();
  socket.push(configBytes());
  await settle();
  assert.equal(decoder().config?.hardwareAcceleration, 'prefer-hardware');
  player.setPaused(true); player.setPaused(true); player.setPaused(false);
  assert.deepEqual(socket.take(), [[3, 1], [3, 0], [2, 0]]);

  socket.push(frameBytes(1, true));
  decoder().crash();
  assert.deepEqual(socket.take(), [[1, 1]]);
  assert.ok(events.some(event => event.type === 'hardware-failed'));
  assert.equal(events.at(-1)?.type, 'restart', 'the canvas may be dead after a hardware failure, so it is replaced');
  assert.ok(socket.closed);
});

test('player rebuilds a software decoder and gives up after repeated failures', async () => {
  const { events, socket, decoder } = setup(true);
  socket.push(configBytes());
  await settle();
  assert.equal(decoder().config?.hardwareAcceleration, 'prefer-software');
  for (let i = 0; i < 4; i++) { socket.push(frameBytes(2 + i, true)); decoder().crash(); await settle(); }
  const fatal = events.filter(event => event.type === 'fatal');
  assert.equal(fatal.length, 1, 'repeated failures give up once');
  assert.ok(socket.closed);
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('player replaces a hardware decoder that keeps holding the newest frame back', async () => {
  const { player, events, socket, decoder } = setup();
  socket.push(configBytes());
  await settle();
  socket.push(frameBytes(1, true));
  decoder().emit();
  socket.push(frameBytes(2, false));
  for (let seq = 3; seq <= 4; seq++) {
    await sleep(280);
    assert.equal(decoder().config?.hardwareAcceleration, 'prefer-hardware');
    assert.ok(socket.take().some(([type]) => type === 2), 'another frame is requested to push the held one out');
    socket.push(frameBytes(seq, true));
    decoder().emit(seq - 2);
  }
  assert.ok(!events.some(event => event.type === 'hardware-failed'));
  await sleep(280);
  assert.equal(decoder().config?.hardwareAcceleration, 'prefer-software');
  assert.equal(events.filter(event => event.type === 'hardware-failed').length, 1);
  player.close();
});

test('one late frame, a slow decoder start after a resize, or a pause does not give up hardware decoding', async () => {
  const { player, events, socket, decoder } = setup();
  socket.push(configBytes());
  await settle();
  socket.push(frameBytes(1, true));
  decoder().emit();
  for (let seq = 2; seq <= 5; seq++) {
    socket.push(frameBytes(seq, false));
    await sleep(270);
    decoder().emit();
  }
  socket.push(configBytes({ width: 480, height: 300 }));
  socket.push(frameBytes(6, true));
  await sleep(400);
  decoder().emit();
  socket.push(frameBytes(7, false));
  player.setPaused(true);
  await sleep(300);
  player.setPaused(false);
  await sleep(20);
  decoder().emit();
  assert.equal(FakeDecoder.all.length, 2);
  assert.equal(decoder().config?.hardwareAcceleration, 'prefer-hardware');
  assert.ok(!events.some(event => event.type === 'hardware-failed'));
  // 何も出てこなくなったら、この接続だけソフトウェア復号に替える
  socket.push(frameBytes(8, false));
  await sleep(1600);
  assert.equal(decoder().config?.hardwareAcceleration, 'prefer-software');
  assert.ok(!events.some(event => event.type === 'hardware-failed'), 'a single stall is not remembered');
  player.close();
});

test('player reports a lost connection and an unsupported codec as fatal', async () => {
  const lost = setup();
  lost.socket.onclose?.({ reason: '' });
  assert.deepEqual(lost.events.map(event => event.type === 'fatal' && event.closed), [true]);
  const unsupported = setup();
  FakeDecoder.supported = [];
  unsupported.socket.push(configBytes());
  await settle();
  assert.deepEqual(unsupported.events.filter(event => event.type === 'fatal').map(event => event.type === 'fatal' && event.closed), [false]);
});

test('5K の画面は GPU で扱える大きさで受け取り、手元の画面に足りるだけにする', () => {
  const five = { width: 5120, height: 2880 };
  assert.equal(videoScale('1', five, { width: 1920, height: 1200 }), '0.5');
  assert.equal(videoScale('1', five, { width: 2560, height: 1440 }), '0.5');
  assert.equal(videoScale('1', five, { width: 3840, height: 2160 }), '0.75');
  assert.equal(videoScale('1', five, { width: 5120, height: 2880 }), '0.75', 'GPU の上限を超える 100% は選ばない');
  assert.equal(videoScale('1', five, null), '0.75', '原寸では上限いっぱい');
  assert.equal(videoScale('0.5', five, null), '0.5', '設定を超えない');
  const wuxga = { width: 1920, height: 1200 };
  assert.equal(videoScale('1', wuxga, { width: 1920, height: 1200 }), '1');
  assert.equal(videoScale('1', wuxga, { width: 5120, height: 2880 }), '1');
  assert.equal(videoScale('1', { width: 3840, height: 2160 }, { width: 3840, height: 2160 }), '1');
  assert.equal(videoScale('1', { width: 10240, height: 4320 }, { width: 1920, height: 1200 }), '0.5');
});
