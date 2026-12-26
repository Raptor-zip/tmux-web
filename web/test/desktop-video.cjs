// リモートデスクトップの GPU 映像を、本物の Chrome で確かめる。接続先は偽物（ffmpeg のテスト映像と最小の RFB サーバー）。
// GPU も使うときは CHROME_ARGS='--use-angle=gl-egl --ignore-gpu-blocklist' を足す。
// PLAYWRIGHT_MODULE=… CHROME_BIN=/usr/bin/google-chrome TEST_OUTPUT=<画像の置き場> node web/test/desktop-video.cjs
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { WebSocketServer } = require('ws');

const web = resolve(__dirname, '..');
const temp = fs.mkdtempSync(join(os.tmpdir(), 'desktop-video-'));
const out = process.env.TEST_OUTPUT || temp;
const SOURCE = { width: 1920, height: 1200 };

/** Annex B をフレーム（AUD 区切り）に分ける */
function accessUnits(width, height) {
  const data = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=60`, '-t', '2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '60',
    '-bsf:v', 'h264_metadata=aud=insert', '-f', 'h264', 'pipe:1'], { maxBuffer: 1 << 28 });
  const starts = [];
  for (let i = data.indexOf(Buffer.from([0, 0, 1, 9])); i >= 0; i = data.indexOf(Buffer.from([0, 0, 1, 9]), i + 4)) starts.push(data[i - 1] === 0 ? i - 1 : i);
  const sps = data.indexOf(Buffer.from([0, 0, 1, 0x67]));
  return {
    width, height, codec: 'avc1.' + data.subarray(sps + 4, sps + 7).toString('hex'),
    units: starts.map((at, i) => data.subarray(at, starts[i + 1] ?? data.length)),
  };
}

const rfbs = [], videos = [];
/** 操作だけを受ける RFB 3.8 サーバー。画面は真っ黒 */
function fakeRfb(ws, url) {
  const t = { ws, url, closed: false, pointers: [], encodings: [] };
  rfbs.push(t);
  ws.on('close', () => { t.closed = true; });
  let stage = 0, buffer = Buffer.alloc(0), framed = false;
  ws.send(Buffer.from('RFB 003.008\n'));
  ws.on('message', raw => {
    buffer = Buffer.concat([buffer, raw]);
    const take = n => { if (buffer.length < n) return null; const part = buffer.subarray(0, n); buffer = buffer.subarray(n); return part; };
    for (;;) {
      if (stage === 0) { if (!take(12)) return; ws.send(Buffer.from([1, 1])); stage++; continue; }
      if (stage === 1) { if (!take(1)) return; ws.send(Buffer.alloc(4)); stage++; continue; }
      if (stage === 2) {
        if (!take(1)) return;
        const init = Buffer.alloc(28);
        init.writeUInt16BE(SOURCE.width, 0); init.writeUInt16BE(SOURCE.height, 2);
        Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0]).copy(init, 4);
        init.writeUInt32BE(4, 20); init.write('fake', 24); ws.send(init); stage++; continue;
      }
      if (!buffer.length) return;
      if (buffer[0] === 2) {
        if (buffer.length < 4 || buffer.length < 4 + buffer.readUInt16BE(2) * 4) return;
        const part = take(4 + buffer.readUInt16BE(2) * 4);
        t.encodings = Array.from({ length: part.readUInt16BE(2) }, (_, i) => part.readInt32BE(4 + i * 4));
        continue;
      }
      const size = { 0: 20, 3: 10, 4: 8, 5: 6 }[buffer[0]];
      if (!size) { buffer = Buffer.alloc(0); return; }
      const part = take(size);
      if (!part) return;
      if (part[0] === 5) t.pointers.push({ mask: part[1], x: part.readUInt16BE(2), y: part.readUInt16BE(4), at: performance.now() });
      if (part[0] === 3 && !framed) {
        framed = true;
        const update = Buffer.alloc(16 + 16 * 16 * 4);
        update.writeUInt16BE(1, 2); update.writeUInt16BE(16, 8); update.writeUInt16BE(16, 10); ws.send(update);
      }
    }
  });
}

const mode = { status: 'video', stream: null, silent: false };
/** ヘルパーと同じ流し方：確認待ちは 3 枚まで、キーフレームの要求で先頭から送り直す */
function fakeVideo(ws, url) {
  const t = { ws, url, closed: false, acks: [], keyRequests: 0, paused: false, sent: 0, corrupt: false, delays: [] };
  videos.push(t);
  let timer;
  ws.on('close', () => { t.closed = true; clearInterval(timer); });
  let stream = mode.stream, index = 0, seq = 0;
  const flight = new Map();
  t.configure = next => {
    stream = next; index = 0;
    ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify({ codec: stream.codec, width: stream.width, height: stream.height, sourceWidth: SOURCE.width, sourceHeight: SOURCE.height, encoder: 'fake_h264' }))]));
  };
  t.cursor = (w, h) => {
    const m = Buffer.alloc(9 + w * h * 4, 255);
    m[0] = 3; m.writeUInt16BE(1, 1); m.writeUInt16BE(2, 3); m.writeUInt16BE(w, 5); m.writeUInt16BE(h, 7); ws.send(m);
  };
  if (mode.silent) { ws.close(1011, 'テスト用の失敗'); return; }
  t.configure(stream); t.cursor(16, 16);
  timer = setInterval(() => {
    if (t.paused || flight.size >= 3) return;
    const data = Buffer.from(stream.units[index]);
    const head = Buffer.alloc(10);
    head[0] = 2; head[1] = index % 60 === 0 ? 1 : 0; head.writeUInt32BE(++seq, 2); head.writeUInt32BE(Math.round(performance.now()) >>> 0, 6);
    index = (index + 1) % stream.units.length;
    if (t.corrupt) { t.corrupt = false; data.fill(0xff, 5); }
    flight.set(seq, performance.now()); t.sent++;
    ws.send(Buffer.concat([head, data]));
  }, 16);
  ws.on('message', data => {
    assert.equal(data.length, 8);
    const value = data.readUInt32BE(4);
    if (data[0] === 1) { if (flight.has(value)) t.delays.push(performance.now() - flight.get(value)); flight.delete(value); t.acks.push(value); }
    if (data[0] === 2) { t.keyRequests++; index = 0; }
    if (data[0] === 3) t.paused = value === 1;
  });
}

(async () => {
  const { build } = await import(pathToFileURL(require.resolve('vite', { paths: [web] })).href.replace('index.cjs', 'dist/node/index.js'));
  const page = join(web, 'test/desktop-video-page.html');
  await build({ root: web, configFile: join(web, 'vite.config.ts'), logLevel: 'error', build: { outDir: temp, emptyOutDir: false, copyPublicDir: false, rollupOptions: { input: page } } });
  const big = accessUnits(1920, 1200), small = accessUnits(960, 600);
  mode.stream = big;

  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const json = body => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
    if (path === '/api/desktop/status') {
      return json({ available: true, ...SOURCE, viewers: 0, ...(mode.status === 'old' ? {} : { video: { available: true, encoder: 'fake_h264' } }) });
    }
    if (path === '/api/desktop/ping') return json({ ok: true });
    if (path === '/api/desktop/clipboard') return json({ text: '', ok: true });
    const file = path === '/' ? join(temp, 'test/desktop-video-page.html') : join(temp, path);
    if (!fs.existsSync(file)) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'text/javascript');
    res.end(fs.readFileSync(file));
  });
  const wss = new WebSocketServer({ server, perMessageDeflate: false });
  wss.on('connection', (ws, req) => (req.url.startsWith('/ws/desktop-video') ? fakeVideo : fakeRfb)(ws, new URL(req.url, 'http://x').searchParams));
  await new Promise(done => server.listen(0, '127.0.0.1', done));

  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true, args: (process.env.CHROME_ARGS || '').split(' ').filter(Boolean) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, screen: SOURCE, deviceScaleFactor: Number(process.env.DPR || 1) });
    page.on('pageerror', error => console.error('pageerror', error.message));
    page.on('console', message => { if (message.type() === 'error') console.error('console', message.text()); });
    const url = `http://localhost:${server.address().port}/`;
    const waitFor = async (check, label, timeout = 15000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await check()) return; await page.waitForTimeout(20); }
      assert.fail(label);
    };
    const connected = () => page.locator('.desktop-connection-status.is-connected').waitFor({ timeout: 15000 });
    const open = list => list.filter(t => !t.closed);
    const rects = () => page.evaluate(() => [...document.querySelectorAll('.desktop-viewport canvas')].map(c => { const r = c.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));

    // 接続：StrictMode で 2 回繋いでも、残るのは 1 組だけ。接続済み = 映像が出た
    const started = Date.now();
    await page.goto(url);
    await connected();
    console.log('first picture', Date.now() - started, 'ms');
    // ハードウェア復号に失敗したブラウザが、ソフトウェア復号で始め直すのを待つ
    await page.waitForTimeout(2000);
    await waitFor(() => open(videos).length === 1 && open(rfbs).length === 1, 'one video and one input connection remain');
    const rfb = open(rfbs)[0];
    let video = open(videos)[0];
    assert.equal(rfb.url.get('video'), '1');
    assert.deepEqual(Object.fromEntries(video.url), { scale: '1', interval: '16', quality: '7' });
    assert.ok(!rfb.encodings.includes(-239) && !rfb.encodings.includes(0x574d5664));
    const [input, picture] = await rects();
    assert.deepEqual(picture, input, 'the video covers the input canvas exactly');
    assert.match(await page.locator('.desktop-viewport canvas').first().evaluate(c => c.style.cursor), /^url\(/, 'the cursor is drawn locally');
    assert.equal(await page.evaluate(() => { const r = document.querySelector('.desktop-video').getBoundingClientRect(); return document.elementFromPoint(r.x + 9, r.y + 9).className; }), '', 'pointer events reach noVNC');
    await page.screenshot({ path: join(out, 'video-fit.png') });

    // 画面側の処理が重くても、復号と描画は止まらない
    const before = video.acks.length;
    await page.evaluate(() => { const end = performance.now() + 1000; while (performance.now() < end); });
    const during = video.acks.length - before;
    console.log('frames drawn while the main thread was blocked for 1 s:', during);
    // GPU がない Chrome（既定のヘッドレス）では、2D キャンバスの確定が画面側のスレッドを待つ
    if (process.env.CHROME_ARGS) assert.ok(during > 30, `video continues (${during})`);

    // マウス：接続先の座標で届き、最後の位置を落とさない
    const at = (x, y) => [input[0] + input[2] * x, input[1] + input[3] * y];
    await page.mouse.move(...at(0.2, 0.2));
    rfb.pointers.length = 0;
    await page.mouse.move(...at(0.5, 0.5), { steps: 50 });
    await page.waitForTimeout(100);
    const last = rfb.pointers.at(-1);
    assert.ok(Math.abs(last.x - 960) <= 2 && Math.abs(last.y - 600) <= 2, `last position ${JSON.stringify(last)}`);
    await page.mouse.down(); await page.mouse.move(...at(0.75, 0.25), { steps: 5 }); await page.mouse.up();
    await waitFor(() => rfb.pointers.at(-1).mask === 0 && Math.abs(rfb.pointers.at(-1).x - 1440) <= 2, 'drag ends at the final point');
    assert.ok(rfb.pointers.some(p => p.mask === 1 && Math.abs(p.x - 1440) <= 2), 'drag moves with the button held');

    // 原寸：重なりとスクロール
    await page.evaluate(() => window.screenHandle.context().setFit(false));
    await waitFor(async () => (await rects())[0][2] === SOURCE.width, '1:1 size');
    await page.evaluate(() => document.querySelector('.desktop-viewport > div').scrollTo(300, 200));
    let pair = await rects();
    assert.deepEqual(pair[0], pair[1]);
    await page.screenshot({ path: join(out, 'video-actual-size.png') });
    await page.evaluate(() => window.screenHandle.context().setFit(true));
    await page.setViewportSize({ width: 900, height: 700 });
    await waitFor(async () => (await rects())[0][2] < 901, 'resized');
    pair = await rects();
    assert.deepEqual(pair[0], pair[1]);

    // 配信サイズの変更：マウスの座標は元画面のまま
    video.configure(small);
    await page.waitForTimeout(500);
    assert.deepEqual(await rects(), pair);
    await page.mouse.move(pair[0][0] + pair[0][2] / 2, pair[0][1] + pair[0][3] / 2);
    await waitFor(() => Math.abs(rfb.pointers.at(-1).x - 960) <= 2, 'pointer stays in source pixels');

    // 壊れたフレーム：キーフレームを頼んで続ける
    video.corrupt = true;
    await page.waitForTimeout(1500);
    // ブラウザによっては、復号器と接続ごと作り直す
    await waitFor(() => open(videos).length === 1, 'one video connection after a broken frame');
    video = open(videos)[0];
    const resumed = video.acks.length;
    await waitFor(() => video.acks.length > resumed + 20, 'video continues after a broken frame');

    // 隠すと止まり、戻すとキーフレームから再開
    await page.evaluate(() => window.setScreenVisible(false));
    await waitFor(() => video.paused, 'pauses while hidden');
    const keys = video.keyRequests;
    await page.evaluate(() => window.setScreenVisible(true));
    await waitFor(() => !video.paused && video.keyRequests > keys, 'resumes with a keyframe');

    video.configure(big); video.delays.length = 0;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(3000);
    const delays = video.delays.slice(10).sort((a, b) => a - b);
    console.log(`send-to-ack 1920x1200: median ${delays[delays.length >> 1].toFixed(1)} ms, p95 ${delays[Math.floor(delays.length * 0.95)].toFixed(1)} ms, ${(delays.length / 3).toFixed(0)} fps`);
    await page.evaluate(() => window.screenHandle.context().openQuality());
    await page.waitForTimeout(1200);
    const info = await page.locator('.screen-path').innerText();
    console.log(info);
    assert.match(info, /GPU 映像（H\.264）.*fake_h264[\s\S]*実測 \d+ fps/);
    await page.locator('.screen-quality-detail summary').click();
    await page.screenshot({ path: join(out, 'video-quality.png') });
    await page.getByRole('button', { name: 'キャンセル' }).click();
    await page.evaluate(() => window.screenHandle.context().openGuide());
    await page.locator('.screen-guide .screen-path').waitFor();
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(out, 'video-guide.png') });
    await page.keyboard.press('Escape');

    // GPU のリセット：止まったままにせず、新しいキャンバスで続ける
    if (process.env.CHROME_ARGS) {
      const cdp = await browser.newBrowserCDPSession();
      await cdp.send('Browser.crashGpuProcess').catch(() => {});
      await page.waitForTimeout(2500);
      const pixel = () => page.evaluate(() => {
        const canvas = document.querySelector('.desktop-video');
        const probe = new OffscreenCanvas(1, 1).getContext('2d');
        probe.drawImage(canvas, canvas.width * 0.1, canvas.height * 0.9, 1, 1, 0, 0, 1, 1);
        return [...probe.getImageData(0, 0, 1, 1).data];
      });
      const [red, green] = await pixel();
      assert.ok(red > 200 && green < 80, `the picture is back after a GPU reset (${await pixel()})`);
      await waitFor(() => open(videos).length === 1, 'the old connection is closed');
      pair = await rects();
      assert.deepEqual(pair[0], pair[1]);
    }

    // 映像の通信だけが切れた：一度は映像のまま繋ぎ直す
    const lost = videos.length;
    open(videos)[0].ws.terminate();
    await waitFor(() => videos.length === lost + 1 && open(videos)[0]?.acks.length > 5, 'video is retried once after a lost connection');
    await connected();
    assert.equal(open(rfbs)[0].url.get('video'), '1');

    // すぐにまた失敗：VNC に 1 回だけ切り替え、知らせる
    const count = videos.length;
    open(videos)[0].ws.close(1011, '映像の処理が終了しました');
    await page.locator('.desktop-notice', { hasText: 'VNC に切り替えました' }).waitFor();
    await waitFor(() => open(rfbs).length === 1 && open(rfbs)[0].url.get('video') === null, 'VNC connection');
    await connected();
    await page.waitForTimeout(1000);
    assert.equal(videos.length, count, 'video is not retried by itself');
    assert.equal(await page.locator('.desktop-viewport canvas').count(), 1);
    assert.deepEqual([open(rfbs)[0].url.get('scale'), open(rfbs)[0].url.get('interval')], ['0.75', '33']);
    await page.screenshot({ path: join(out, 'video-fallback.png') });

    // 「再接続」では映像を試し直す。始められなければ、また 1 回だけ VNC へ
    mode.silent = true;
    await page.evaluate(() => window.screenHandle.context().reconnect());
    await waitFor(() => videos.length === count + 1, 'manual reconnect retries video');
    await waitFor(() => open(rfbs).length === 1 && open(rfbs)[0].url.get('video') === null, 'VNC again');
    await connected();
    await page.waitForTimeout(800);
    assert.equal(videos.length, count + 1);
    mode.silent = false;

    // 両方切れたときは VNC へ替えず、切断として知らせる
    await page.evaluate(() => window.screenHandle.context().reconnect());
    await waitFor(() => open(videos).length === 1 && open(videos)[0].acks.length > 5, 'video again');
    const connections = rfbs.length;
    open(videos)[0].ws.terminate(); open(rfbs)[0].ws.terminate();
    await page.getByText('画面に接続できません').waitFor();
    await page.waitForTimeout(800);
    assert.equal(rfbs.length, connections);

    // 古い接続先：映像を試さず VNC
    mode.status = 'old';
    const tried = videos.length;
    await page.reload(); await connected();
    assert.equal(videos.length, tried);

    // ダイアログ：先頭から Shift+Tab で、重ねた映像ではなく操作用のキャンバスへ移る
    mode.status = 'video';
    await page.goto(url + '?modal=1'); await connected();
    await page.locator('canvas.desktop-video[aria-hidden=true]').waitFor();
    await page.getByRole('dialog').first().focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.desktop-viewport canvas:not(.desktop-video)')), true);
    await page.goto(url);

    // 手元の画面のほうが小さいときは縮小して受け取り、原寸に替えたときだけ繋ぎ直す
    const compact = await browser.newPage({ viewport: { width: 1280, height: 800 }, screen: { width: 1280, height: 800 } });
    const scales = () => open(videos).map(v => v.url.get('scale'));
    await page.goto('about:blank');
    await compact.goto(url); await compact.locator('.desktop-connection-status.is-connected').waitFor({ timeout: 15000 });
    await waitFor(() => scales().join() === '0.75', 'smaller video for a smaller display');
    await compact.evaluate(() => window.screenHandle.context().setFit(false));
    await waitFor(() => scales().join() === '1', 'full size at 1:1');
    await compact.locator('.desktop-connection-status.is-connected').waitFor({ timeout: 15000 });
    await compact.evaluate(() => window.screenHandle.context().setFit(true));
    await waitFor(() => scales().join() === '0.75', 'smaller again when fitted');
    await compact.close();
    await page.goto(url);

    // 画面を外したら、どの接続も残らない
    await page.reload(); await connected();
    await page.evaluate(() => window.unmountScreen());
    await waitFor(() => !open(videos).length && !open(rfbs).length, 'everything is closed after unmount');
    console.log('ok');
  } finally {
    await browser.close(); wss.close(); server.closeAllConnections(); server.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
