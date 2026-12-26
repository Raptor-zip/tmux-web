// リモートデスクトップの任意の負荷試験。Chrome にキーを送ってから、Chrome の画面の色が変わるまでを測る。
// 配信元と Chrome を別々の仮想画面で動かし、どの方式も Chrome 側の X 画面の画素を同じ手順で読む。
// 利用者の画面には触れない。Xvfb・x11vnc・python3-tk・Playwright が必要。
//
//   node scripts/benchmark-desktop.mjs [--mode=balanced,lan,video] [--net=direct|<往復ms>/<Mbps>] [--scene=move|quiet] [--step=33] [--samples=40]
//
// 例：--net=20/30 は、往復 20 ms・上下 30 Mbps で、あふれた分が順番待ちになる回線を手元で再現する。
// 環境変数：PLAYWRIGHT_MODULE / CHROME_BIN（既存のブラウザ）、XVFB_BIN、
// CHROME_ARGS（ブラウザへ渡す引数）、TMUX_WEB_DESKTOP_VIDEO（ヘルパー）
import { fork, spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(self));

if (process.argv[2] === '--server') await serve();
else await main();

/** 配信側。CPU 時間を分けて数えられるよう、別のプロセスにする */
async function serve() {
  const { createDesktop } = await import('../server/src/desktop.js');
  const { createDesktopVideo } = await import('../server/src/desktop-video.js');
  const video = createDesktopVideo(), desktop = createDesktop({ video });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => (req.url.startsWith('/ws/desktop-video') ? video : desktop).upgrade(req, socket, head));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  process.on('disconnect', () => { desktop.dispose(); video.dispose(); setTimeout(() => process.exit(), 300); });
  process.send({ port: server.address().port, video: await video.status() });
}

/** 遅延と帯域を加える中継。遅い側の前に 256 KB まで溜め、それを超えたら送り手を待たせる */
function createLink(target, { rtt, mbps }) {
  const stats = { down: 0 };
  const QUEUE = 256 * 1024;
  const pipe = (from, to, count) => {
    let queue = [], queued = 0, free = 0, timer = null, ended = false;
    const flush = () => {
      timer = null;
      const now = performance.now();
      while (queue.length && queue[0].at <= now) { const { data } = queue.shift(); queued -= data.length; if (to.writable) to.write(data); }
      if (queued <= QUEUE / 2) from.resume();
      if (queue.length) timer = setTimeout(flush, Math.max(0, queue[0].at - now));
      else if (ended) to.end();
    };
    from.on('data', chunk => {
      count(chunk.length);
      if (!mbps && !rtt) { to.write(chunk); return; }
      for (let i = 0; i < chunk.length; i += 4096) {
        const data = chunk.subarray(i, i + 4096);
        free = Math.max(free, performance.now()) + (mbps ? data.length * 8 / (mbps * 1000) : 0);
        queue.push({ data, at: free + rtt / 2 });
        queued += data.length;
      }
      if (queued > QUEUE) from.pause();
      timer ??= setTimeout(flush, Math.max(0, queue[0].at - performance.now()));
    });
    from.on('end', () => { ended = true; if (!queue.length) to.end(); });
    from.on('error', () => to.destroy());
    from.on('close', () => { if (!queue.length) to.destroy(); });
  };
  const server = net.createServer(client => {
    const upstream = net.connect(target, '127.0.0.1');
    client.setNoDelay(true); upstream.setNoDelay(true);
    pipe(client, upstream, () => {});
    pipe(upstream, client, n => { stats.down += n; });
  });
  return { server, stats };
}

/** Chrome を開いた画面へのキー入力と、画素の読み取り */
function startScreen(display, top, env) {
  const child = spawn('python3', [path.join(root, 'scripts/benchmark-desktop-screen.py'), display, String(top)], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  return {
    ask: command => new Promise((done, fail) => {
      const ended = () => fail(new Error('画面を読めません'));
      child.once('exit', ended);
      lines.once('line', line => { child.off('exit', ended); done(JSON.parse(line)); });
      child.stdin.write(`${command}\n`);
    }),
    stop: () => child.kill(),
  };
}

/** プロセスとその子孫が使った CPU 時間（ms） */
function cpuTime(pid) {
  let total = 0;
  const visit = id => {
    try {
      const fields = readFileSync(`/proc/${id}/stat`, 'utf8').replace(/^.*\) /, '').split(' ');
      total += (Number(fields[11]) + Number(fields[12])) * 10;
      for (const task of readdirSync(`/proc/${id}/task`)) for (const child of readFileSync(`/proc/${id}/task/${task}/children`, 'utf8').split(' ').filter(Boolean)) visit(child);
    } catch { /* 数えている間に終わった */ }
  };
  visit(pid);
  return total;
}

function parseArguments() {
  const options = Object.fromEntries(process.argv.slice(2).map(arg => { const m = /^--(\w+)=(.+)$/.exec(arg); if (!m) throw new Error(`引数が正しくありません: ${arg}`); return [m[1], m[2]]; }));
  const link = options.net && options.net !== 'direct' ? options.net.split('/').map(Number) : [0, 0];
  if (link.length !== 2 || link.some(n => !(n >= 0))) throw new Error('--net は direct か <往復ms>/<Mbps>');
  return {
    modes: (options.mode || 'balanced,lan,video').split(','), rtt: link[0], mbps: link[1], net: options.net || 'direct',
    scene: options.scene || 'move', step: options.step || '33', samples: Number(options.samples || 40),
  };
}

async function main() {
  const options = parseArguments();
  const { createServer } = await import(createRequire(path.join(root, 'web/package.json')).resolve('vite').replace(/index\.cjs$/, 'dist/node/index.js'));
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'desktop-benchmark-'));
  const displays = [0, 1000].map(offset => `:${200 + offset + process.pid % 1000}`);
  const [display, viewer] = displays;
  const env = { ...process.env, DISPLAY: display, TMUX_WEB_DISPLAY: display };
  delete env.XAUTHORITY; // 利用者の画面の認証情報は渡さない
  // 見る側は、ブラウザの枠の分だけ大きくする
  const servers = displays.map((name, i) => spawn(process.env.XVFB_BIN || 'Xvfb', [name, '-screen', '0', i ? '1960x1400x24' : '1920x1200x24', '-nolisten', 'tcp'], { stdio: 'ignore' }));
  let missing = null;
  for (const xvfb of servers) xvfb.once('error', err => { missing = err; });
  let painter, browser, vite, pages, link, child, screen;
  try {
    await delay(700);
    if (missing || servers.some(xvfb => xvfb.exitCode !== null)) throw new Error(`Xvfb を起動できません（XVFB_BIN で場所を指定できます）${missing ? `: ${missing.message}` : ''}`);
    painter = spawn('python3', [path.join(root, 'scripts/benchmark-desktop-scene.py'), options.scene, options.step], { env, stdio: 'inherit' });
    child = fork(self, ['--server'], { env, execArgv: [] });
    const ready = await new Promise((done, fail) => { child.once('message', done); child.once('exit', () => fail(new Error('配信側が終了しました'))); });
    link = createLink(ready.port, options);
    await new Promise(done => link.server.listen(0, '127.0.0.1', done));
    vite = await createServer({ root: path.join(root, 'web'), configFile: false, cacheDir, logLevel: 'error', optimizeDeps: { esbuildOptions: { target: 'es2022' }, include: ['@novnc/novnc'], entries: [] }, server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom' });
    pages = http.createServer((req, res) => {
      if (req.url === '/bench') { res.setHeader('Content-Type', 'text/html'); res.end('<html><body style="margin:0;overflow:hidden"><div id="screen" style="width:1920px;height:1200px"></div></body></html>'); }
      else vite.middlewares(req, res);
    });
    await new Promise(done => pages.listen(0, '127.0.0.1', done));
    browser = await chromium.launch({ headless: false, env: { ...env, DISPLAY: viewer }, executablePath: process.env.CHROME_BIN || undefined, args: ['--no-sandbox', '--window-position=0,0', '--window-size=1960,1400', ...(process.env.CHROME_ARGS || '').split(' ').filter(Boolean)] });
    for (const mode of options.modes) {
      if (mode === 'video' && !ready.video.available) { console.log(JSON.stringify({ mode, error: ready.video.error })); continue; }
      const page = await browser.newPage({ viewport: null });
      page.on('pageerror', err => console.error('pageerror', err.message));
      await page.goto(`http://localhost:${pages.address().port}/bench`);
      await page.evaluate(connect, { origin: `ws://127.0.0.1:${link.server.address().port}`, mode });
      await page.bringToFront();
      const top = 1400 - await page.evaluate(() => innerHeight) + 50;
      screen ??= startScreen(viewer, top, env);
      await delay(2000);
      const latency = await screen.ask(`keys ${options.samples}`);
      await delay(300);
      const cpu = cpuTime(child.pid), bytes = link.stats.down, at = performance.now();
      const frames = await screen.ask('frames 4000');
      const seconds = (performance.now() - at) / 1000;
      console.log(JSON.stringify({
        mode, net: options.net, scene: options.scene, ...latency, ...frames,
        mbps: Number(((link.stats.down - bytes) * 8 / 1e6 / seconds).toFixed(1)),
        kBps: Math.round((link.stats.down - bytes) / 1000 / seconds),
        serverCpuPercent: Number(((cpuTime(child.pid) - cpu) / 10 / seconds).toFixed(1)),
        ...await page.evaluate(() => window.notes),
      }));
      await page.evaluate(() => { window.video?.close(); window.rfb.disconnect(); });
      await page.close();
      await delay(300);
    }
  } finally {
    await browser?.close(); await vite?.close(); pages?.close(); link?.server.close();
    if (child?.connected) child.disconnect();
    screen?.stop(); painter?.kill(); await delay(500);
    for (const xvfb of servers) xvfb.kill();
    await rm(cacheDir, { recursive: true, force: true });
  }
}

/* ---- ここはブラウザの中で動く ---- */

async function connect({ origin, mode }) {
  const [{ LosslessRFB }, { desktopPresets }, { startDesktopVideo }] = await Promise.all(
    ['/src/vendor/lossless-rfb.ts', '/src/desktop-settings.ts', '/src/desktop-video/client.ts'].map(url => import(url)));
  const settings = desktopPresets[mode === 'video' ? 'gpu' : mode];
  if (!settings) throw new Error(`知らない方式: ${mode}`);
  const video = settings.video, { scale, interval, quality } = settings;
  const timeout = setTimeout(() => { throw new Error('接続がタイムアウトしました'); }, 15000);
  window.notes = {};
  window.rfb = new LosslessRFB(document.querySelector('#screen'), `${origin}/ws/desktop?scale=${scale}&interval=${interval}${video ? '&video=1' : ''}`, video);
  rfb.lossless = settings.lossless; rfb.qualityLevel = quality; rfb.compressionLevel = settings.compression;
  rfb.scaleViewport = true; // 実際の画面と同じく、枠に合わせて表示する
  const ready = [new Promise((done, fail) => { rfb.addEventListener('connect', done); rfb.addEventListener('disconnect', () => fail(new Error('切断されました'))); })];
  if (video) ready.push(new Promise((done, fail) => {
    window.video = startDesktopVideo(rfb.videoCanvas, `${origin}/ws/desktop-video?scale=${scale}&interval=${interval}&quality=${quality}`, event => {
      if (event.type === 'config') { window.notes.encoder = event.config.encoder; rfb.setVideoSize(event.config.sourceWidth, event.config.sourceHeight); }
      if (event.type === 'stats' && event.stats.fps) window.notes.decodeMs = Number(event.stats.decodeMs.toFixed(1));
      if (event.type === 'hardware-failed') window.notes.softwareDecode = true;
      if (event.type === 'drawn') done();
      if (event.type === 'fatal') { console.error(event.message); fail(new Error(event.message)); }
    });
  }));
  await Promise.all(ready);
  clearTimeout(timeout);
  rfb.focus();
}
