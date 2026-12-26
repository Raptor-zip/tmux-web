// リモートデスクトップの GPU 映像を、本物の配信処理（ヘルパー・x11vnc・デバイス中継）と Chrome で通して確かめる。
// 隔離した仮想画面だけを使う。先に make -C native/desktop-video が必要。Xvfb・x11vnc・python3-tk も使う。
// PLAYWRIGHT_MODULE=… CHROME_BIN=… XVFB_BIN=… TEST_OUTPUT=<画像の置き場> node web/test/desktop-video-real.cjs
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const web = resolve(__dirname, '..');
const temp = fs.mkdtempSync(join(os.tmpdir(), 'desktop-video-real-'));
const out = process.env.TEST_OUTPUT || temp;
const W = 1920, H = 1200;
const display = `:${2200 + process.pid % 1000}`;
delete process.env.XAUTHORITY; // 利用者の画面には繋がない
Object.assign(process.env, { DISPLAY: display, TMUX_WEB_DISPLAY: display });
const MARKS = [[20, 20, [255, 0, 0]], [W - 20, 20, [0, 255, 0]], [20, H - 20, [0, 0, 255]], [W - 20, H - 20, [255, 255, 0]], [W / 2, H / 2, [255, 0, 255]]];

(async () => {
  const processes = [], servers = [], closers = [];
  let browser;
  try {
    const { build } = await import(pathToFileURL(require.resolve('vite', { paths: [web] })).href.replace('index.cjs', 'dist/node/index.js'));
    await build({ root: web, configFile: join(web, 'vite.config.ts'), logLevel: 'error', build: { outDir: temp, emptyOutDir: false, copyPublicDir: false, rollupOptions: { input: join(web, 'test/desktop-video-page.html') } } });
    const source = name => import(pathToFileURL(resolve(web, '../server/src', name)).href);
    const [{ createDesktop }, { createDesktopVideo }, { createDevices }] = await Promise.all(['desktop.js', 'desktop-video.js', 'devices.js'].map(source));
    const express = require(require.resolve('express', { paths: [resolve(web, '../server')] }));

    processes.push(spawn(process.env.XVFB_BIN || 'Xvfb', [display, '-screen', '0', `${W}x${H}x24`, '-nolisten', 'tcp'], { stdio: 'ignore' }));
    await new Promise(done => setTimeout(done, 800));
    const events = [];
    const scene = spawn('python3', [join(__dirname, 'desktop-video-real-scene.py')], { stdio: ['ignore', 'pipe', 'inherit'] });
    processes.push(scene);
    scene.stdout.on('data', data => events.push(...String(data).trim().split('\n').map(line => line.split(' '))));

    const serve = async (binary, file) => {
      const video = createDesktopVideo(binary ? { binary } : {}), desktop = createDesktop({ video }), devices = createDevices({ file });
      closers.push(video, desktop, devices);
      const app = express();
      devices.install(app);
      app.get('/api/desktop/status', async (_req, res) => res.json(await desktop.status()));
      app.get('/api/desktop/ping', (_req, res) => res.json({ ok: true }));
      app.get('/api/desktop/clipboard', (_req, res) => res.json({ text: '' }));
      app.get('/', (_req, res) => res.type('html').send(fs.readFileSync(join(temp, 'test/desktop-video-page.html'), 'utf8')));
      app.use(express.static(temp));
      const server = http.createServer(app);
      server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url, 'http://x');
        if (devices.upgrade(req, socket, head, url)) return;
        (url.pathname === '/ws/desktop-video' ? video : desktop).upgrade(req, socket, head);
      });
      await new Promise(done => server.listen(0, '127.0.0.1', done));
      servers.push(server);
      return server.address().port;
    };
    const direct = await serve(null, join(temp, 'none.json'));
    const registry = join(temp, 'devices.json');
    fs.writeFileSync(registry, JSON.stringify([{ id: 'peer', name: 'Peer', url: `http://127.0.0.1:${direct}` }]));
    const relay = await serve('/nonexistent/desktop-video', registry); // 中継する側はヘルパーを持たなくてよい

    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true, env: { ...process.env, DISPLAY: '' }, args: (process.env.CHROME_ARGS || '').split(' ').filter(Boolean) });
    const waitFor = async (check, label, timeout = 10000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await check()) return; await new Promise(done => setTimeout(done, 20)); }
      assert.fail(label);
    };
    const helpers = () => { try { return execFileSync('pgrep', ['-P', String(process.pid), '-x', 'desktop-video'], { encoding: 'utf8' }).trim().split('\n').map(Number); } catch { return []; } };
    const open = async (port, query = '') => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: Number(process.env.DPR || 1) });
      const page = await context.newPage();
      page.on('pageerror', error => console.error('pageerror', error.message));
      await page.goto(`http://localhost:${port}/${query}`);
      await page.locator('.desktop-connection-status.is-connected').waitFor({ timeout: 20000 });
      return page;
    };
    const path = async page => {
      await page.evaluate(() => window.screenHandle.context().openQuality());
      const text = await page.locator('.screen-path').innerText();
      await page.getByRole('button', { name: 'キャンセル' }).click();
      return text;
    };
    const rects = page => page.evaluate(() => [...document.querySelectorAll('.desktop-viewport canvas')].map(c => { const r = c.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
    /** 元画面の (x, y) が、画面のどこに来るか */
    const place = async (page, x, y) => { const [[left, top, width, height]] = await rects(page); return [left + (x + 0.5) * width / W, top + (y + 0.5) * height / H]; };
    /** ブラウザに実際に出ている色 */
    const shown = async (page, points) => {
      const image = (await page.screenshot()).toString('base64');
      return page.evaluate(async ({ image, points }) => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${image}`)).blob());
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return points.map(([x, y]) => [...context.getImageData(Math.floor(x * devicePixelRatio), Math.floor(y * devicePixelRatio), 1, 1).data].slice(0, 3));
      }, { image, points });
    };
    const near = (a, b, tolerance = 40) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
    const inside = async (page, [x, y]) => page.evaluate(({ x, y }) => { const r = document.querySelector('.desktop-viewport').getBoundingClientRect(); return x > r.left && x < r.right - 16 && y > r.top && y < r.bottom - 16; }, { x, y });
    /** 見えている目印の位置と色 */
    const checkMarks = async (page, label) => {
      let last = '';
      await waitFor(async () => {
        const marks = [];
        for (const [x, y, color] of MARKS) { const at = await place(page, x, y); if (await inside(page, at)) marks.push({ at, color }); }
        if (!marks.length) return false;
        const colors = await shown(page, marks.map(mark => mark.at));
        last = JSON.stringify(colors);
        return marks.every((mark, i) => near(colors[i], mark.color));
      }, `${label}: marks ${last}`);
    };
    const click = async (page, x, y, label, tolerance = 1) => {
      const at = await place(page, x, y), count = events.length;
      await page.mouse.click(...at);
      await waitFor(() => events.slice(count).some(event => event[0] === 'click'), `${label}: click arrives`);
      const [, gotX, gotY] = events.slice(count).find(event => event[0] === 'click').map(Number);
      assert.ok(Math.abs(gotX - x) <= tolerance && Math.abs(gotY - y) <= tolerance, `${label}: clicked ${x},${y} but got ${gotX},${gotY}`);
      await waitFor(async () => near((await shown(page, [at]))[0], [255, 255, 255]), `${label}: the click is visible at the pointer`);
    };
    const settled = async (page, fits, label) => {
      await page.waitForTimeout(300);
      await page.locator('.desktop-connection-status.is-connected').waitFor({ timeout: 20000 });
      await waitFor(async () => { const all = await rects(page); return all.length === 2 && fits(all[0][2]); }, label);
    };
    const cursor = page => page.locator('.desktop-viewport canvas').first().evaluate(canvas => canvas.style.cursor);
    const exercise = async (page, label, shots) => {
      assert.match(await path(page), /GPU 映像（H\.264）[\s\S]*(h264|x264)/, label);
      let [input, picture] = await rects(page);
      assert.deepEqual(picture, input, `${label}: fit overlay`);
      await checkMarks(page, `${label} fit`);
      await click(page, 1300, 400, `${label} fit`, 2);
      if (shots) await page.screenshot({ path: join(out, 'real-fit.png') });

      await page.mouse.move(...await place(page, 1500, 900));
      await waitFor(async () => /^url\(/.test(await cursor(page)), `${label}: remote cursor`);
      const cross = await cursor(page);
      await page.mouse.move(...await place(page, 300, 800), { steps: 3 });
      await waitFor(async () => /^url\(/.test(await cursor(page)) && await cursor(page) !== cross, `${label}: cursor shape follows the remote window`);

      await page.evaluate(() => window.screenHandle.context().setFit(false));
      // 手元の画面が元画面より小さいので、受け取る大きさが変わって繋ぎ直す
      await settled(page, width => width === W, `${label}: 1:1`);
      await page.evaluate(() => document.querySelector('.desktop-viewport > div').scrollTo(500, 260));
      [input, picture] = await rects(page);
      assert.deepEqual(picture, input, `${label}: 1:1 overlay`);
      await checkMarks(page, `${label} 1:1`);
      await click(page, 1111, 555, `${label} 1:1`, 0);
      if (shots) await page.screenshot({ path: join(out, 'real-actual-size.png') });
      await page.evaluate(() => window.screenHandle.context().setFit(true));
      await settled(page, width => width < W, `${label}: fit again`);

      const count = events.length;
      await page.keyboard.press('b');
      await waitFor(() => events.slice(count).some(([type, key]) => type === 'key' && key === 'b'), `${label}: key`);
    };

    let page = await open(direct);
    await exercise(page, 'direct', true);
    console.log('direct ok:', (await path(page)).split('\n')[0]);

    // ヘルパーが落ちたら一度は映像で繋ぎ直し、また落ちたら VNC に切り替わって、操作も続けられる
    const crashTwice = async () => {
      const [first, ...rest] = helpers();
      assert.equal(rest.length, 0);
      process.kill(first, 'SIGKILL');
      await waitFor(() => helpers().length === 1 && helpers()[0] !== first, 'the helper is started again');
      await page.locator('.desktop-connection-status.is-connected').waitFor();
      await page.waitForTimeout(300);
      process.kill(helpers()[0], 'SIGKILL');
    };
    await crashTwice();
    await page.locator('.desktop-notice', { hasText: 'VNC に切り替えました' }).waitFor();
    await page.locator('.desktop-connection-status.is-connected').waitFor();
    assert.match(await path(page), /VNC[\s\S]*映像を使っていない理由/);
    await checkMarks(page, 'fallback');
    await click(page, 1300, 800, 'fallback', 2);
    assert.equal(helpers().length, 0);
    console.log('fallback ok:', (await path(page)).replace('\n', ' / '));
    await page.context().close();

    page = await open(relay, '?device=peer');
    await exercise(page, 'relay');
    console.log('relay ok:', (await path(page)).split('\n')[0]);
    await crashTwice();
    await page.locator('.desktop-notice', { hasText: 'VNC に切り替えました' }).waitFor();
    await page.locator('.desktop-connection-status.is-connected').waitFor();
    await click(page, 1500, 800, 'relay fallback', 2);
    await page.context().close();

    // ヘルパーがない接続先は、最初から VNC
    page = await open(relay);
    assert.equal(helpers().length, 0);
    assert.match(await path(page), /VNC[\s\S]*ヘルパーがありません/);
    await checkMarks(page, 'missing helper');
    await click(page, 1300, 1000, 'missing helper', 2);
    console.log('missing helper ok:', (await path(page)).replace('\n', ' / '));
    await page.context().close();
    await waitFor(() => !helpers().length, 'no helper is left');
    console.log('ok');
  } finally {
    await browser?.close();
    for (const item of closers) item.dispose();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    for (const child of processes.reverse()) child.kill();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 2000));
