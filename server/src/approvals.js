import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

/** /proc/net/tcp{,6} の表記（32bit ごとにリトルエンディアンの16進）へ変換する。 */
export function procAddress(address, port) {
  const hex = bytes => bytes.map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const words = bytes => { const out = []; for (let i = 0; i < bytes.length; i += 4) out.push(...bytes.slice(i, i + 4).reverse()); return out; };
  if (!Number.isInteger(port) || port <= 0 || port > 0xffff) return null;
  let bytes;
  const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i.exec(address || '');
  if (v4 && !/^::ffff:/i.test(address)) bytes = v4.slice(1).map(Number);
  else if (v4) bytes = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...v4.slice(1).map(Number)];
  else if (address === '::1') bytes = [...Array(15).fill(0), 1];
  else return null;
  return `${hex(words(bytes))}:${port.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * ループバック接続の相手プロセスの UID を /proc/net/tcp{,6} から調べる（Linux）。
 * 同じPCの別ユーザーが承認要求を作れたり、Tailscale Serve を装えたりすると、
 * パスワードを受け取られてしまう。相手側ソケットの4つ組（相手アドレス:ポート →
 * このサーバーのアドレス:ポート）が一致し、接続済み（状態 01）の行だけを使う。
 * 調べられないときは null（呼び出し側は拒否する）。
 */
export function loopbackPeerUid(socket, { read = file => fs.readFileSync(file, 'utf8') } = {}) {
  const peer = procAddress(socket.remoteAddress, socket.remotePort);
  const self = procAddress(socket.localAddress, socket.localPort);
  if (!peer || !self) return null;
  const file = peer.length > 13 ? '/proc/net/tcp6' : '/proc/net/tcp';
  let text;
  try { text = read(file); } catch { return null; }
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 8 && cols[1] === peer && cols[2] === self && cols[3] === '01') return Number(cols[7]);
  }
  return null;
}

/** sudo のパスワードを求める相手。承認画面に「どのPCのどのユーザーか」を出す。 */
const account = () => ({ host: os.hostname(), user: os.userInfo().username });

function localTransport(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host || '')
    && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'];
}
export const secureTransport = req => localTransport(req) || Boolean(req.socket.encrypted)
  || (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && req.headers['x-forwarded-proto'] === 'https');

export function createApprovals({ ttl = 150000, peerUid = loopbackPeerUid, uid = process.getuid?.() } = {}) {
  let request = null;
  function dispose() {
    if (!request) return;
    const p = request; request = null;
    clearTimeout(p.timer); p.secret?.fill(0); p.claim.fill(0); p.resolve(null);
  }
  function create(body) {
    if (request) return null;
    const id = randomBytes(16).toString('base64url');
    const claim = randomBytes(32);
    let resolve;
    const result = new Promise(done => { resolve = done; });
    request = { id, claim, resolve, result, claimed: false, answered: false,
      cmd: body.cmd, cwd: body.cwd || '', ...account(),
      detail: typeof body.detail === 'string' && body.detail.length > 8000
        ? body.detail.slice(0, 8000) + '\n…（表示上限）' : body.detail || '',
      attempt: Math.max(1, Number(body.attempt) || 1), expiresAt: Date.now() + ttl,
      timer: setTimeout(dispose, ttl).unref() };
    return { id, claim: claim.toString('base64url'), expiresAt: request.expiresAt };
  }
  function view() {
    if (!request || request.answered) return null;
    const { id, cmd, cwd, detail, attempt, expiresAt, host, user } = request;
    return { id, cmd, cwd, detail, attempt, expiresAt, host, user };
  }
  function claim(id, value) {
    const p = request;
    const candidate = Buffer.from(typeof value === 'string' ? value : '', 'base64url');
    if (!p || p.claimed || p.id !== id || candidate.length !== p.claim.length || !timingSafeEqual(candidate, p.claim)) return null;
    p.claimed = true;
    return p.result;
  }
  function answer(id, password) {
    if (!request || request.answered || request.id !== id || typeof password !== 'string'
      || !password || password.length > 4096 || /[\0\r\n]/.test(password)) return false;
    request.answered = true;
    request.secret = Buffer.from(password);
    request.resolve(request.secret);
    return true;
  }
  function cancel(id) { if (!request || request.id !== id) return false; dispose(); return true; }
  return {
    view, create, claim, answer, cancel, dispose,
    installHelpers(app) {
      // このPCで tmux-web と同じユーザーが動かすヘルパーだけが、要求を作り・パスワードを受け取れる。
      // Tailscale Serve（root の tailscaled）や同じPCの別ユーザーからの接続は UID で拒否する。
      const onlyLocal = (req, res, next) => localTransport(req) && !req.headers.origin && !req.headers['sec-fetch-site']
        && uid !== undefined && peerUid(req.socket) === uid
        ? next() : res.status(403).json({ error: 'このPCのsudoヘルパー専用です' });
      app.post('/api/approvals/request', onlyLocal, (req, res) => {
        res.set('Cache-Control', 'no-store');
        const body = req.body;
        if (typeof body?.cmd !== 'string' || !body.cmd.trim() || body.cmd.length > 4000
          || (body.cwd !== undefined && (typeof body.cwd !== 'string' || body.cwd.length > 1000))
          || (body.detail !== undefined && typeof body.detail !== 'string')) {
          return res.status(400).json({ error: 'コマンドまたは作業フォルダーを表示できません' });
        }
        const created = create(body);
        return created ? res.json(created) : res.status(409).json({ error: '別の sudo 要求が承認待ちです' });
      });
      app.get('/api/approvals/wait', onlyLocal, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const result = claim(req.query.id, req.query.claim);
        if (!result) return res.status(404).end();
        res.once('close', () => cancel(req.query.id));
        const secret = await result;
        if (res.destroyed) return;
        if (!secret) return res.status(410).end();
        res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream' });
        res.end(secret, () => { secret.fill(0); cancel(req.query.id); });
      });
    },
    install(app) {
      app.get('/api/approvals', (req, res) => res.set('Cache-Control', 'no-store').json({ pending: view(), secure: secureTransport(req) }));
      app.post('/api/approvals/answer', (req, res) => {
        if (!secureTransport(req)) return res.status(403).json({ error: 'HTTPSで接続してから承認してください' });
        if ((req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
          || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`)) return res.status(403).json({ error: '別サイトからの承認はできません' });
        const ok = answer(req.body?.id, req.body?.password);
        res.set('Cache-Control', 'no-store').status(ok ? 200 : 409).json(ok ? { ok } : { error: '要求が終了したか、入力が空です。端末を確認してください' });
      });
      app.post('/api/approvals/cancel', (req, res) => {
        const ok = Boolean(view()) && cancel(req.body?.id);
        return res.status(ok ? 200 : 409).json(ok ? { ok } : { error: 'この sudo 要求はすでに終了しています' });
      });
    },
  };
}
