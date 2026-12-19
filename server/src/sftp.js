// 別の PC の Files（Nautilus など）から、このPCのファイルを SFTP で扱えるようにする。
//
// 接続は Tailscale の中だけで、OpenSSH サーバー（ポート 22）を使う。tmux-web は
// 1. 接続先の情報（ユーザー名・ホスト名・sftp:// の URL）を返す
// 2. 接続元の PC で実行する設定スクリプトを配る
// 3. そのスクリプトが送ってきた公開鍵を ~/.ssh/authorized_keys に足す
// だけを受け持つ。どれも Tailscale Serve の本人確認（auth.middleware）を通った利用者に限る。
// tmux-web の利用者は端末で何でも実行できるので、鍵の登録で権限が広がることはない。
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import { promises as fsp } from 'node:fs';

const KEY_TYPES = new Set([
  'ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com',
]);
const fail = (status, message) => Object.assign(new Error(message), { status });

/** 公開鍵 1 行を検証し、`種類 本体 コメント` に整える。オプション付きの行や複数行は受け付けない。 */
export function parsePublicKey(text) {
  if (typeof text !== 'string') throw fail(400, '公開鍵がありません');
  const line = text.trim();
  if (!line || line.length > 16384 || /[\r\n\0]/.test(line)) throw fail(400, '公開鍵は 1 行で送ってください');
  const [type, body, ...rest] = line.split(/\s+/);
  if (!KEY_TYPES.has(type)) throw fail(400, '対応していない鍵の種類です');
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw fail(400, '公開鍵の形式が正しくありません');
  // 鍵の本体の先頭には種類名が入っている。取り違えた行や壊れた行を弾く。
  const decoded = Buffer.from(body, 'base64');
  const length = decoded.length >= 4 ? decoded.readUInt32BE(0) : 0;
  if (length <= 0 || decoded.subarray(4, 4 + length).toString('latin1') !== type) throw fail(400, '公開鍵の形式が正しくありません');
  const comment = rest.join(' ').replace(/[^\x20-\x7e]/g, '').slice(0, 200);
  return { type, body, comment, line: [type, body, comment].filter(Boolean).join(' ') };
}

/** authorized_keys に鍵を足す。同じ鍵が既にあれば何もしない。 */
export async function addAuthorizedKey(file, text) {
  const key = parsePublicKey(text);
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  let current = '';
  try { current = await fsp.readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const exists = current.split('\n').some(line => {
    const fields = line.trim().split(/\s+/);
    // オプション付きの行（command="..." ssh-ed25519 AAAA...）でも本体で照合する
    return fields.includes(key.body);
  });
  if (exists) return { added: false, key };
  const prefix = current && !current.endsWith('\n') ? '\n' : '';
  await fsp.appendFile(file, `${prefix}${key.line}\n`, { mode: 0o600 });
  // sshd は所有者以外が書ける authorized_keys を無視する
  await fsp.chmod(file, 0o600);
  return { added: true, key };
}

export async function listAuthorizedKeys(file) {
  let text = '';
  try { text = await fsp.readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')).map(line => {
    const fields = line.split(/\s+/);
    const at = fields.findIndex(field => KEY_TYPES.has(field));
    return at < 0 ? null : { type: fields[at], comment: fields.slice(at + 2).join(' ') };
  }).filter(Boolean);
}

/** sshd が待ち受けているか。ソケット起動（ssh.socket）でも接続できれば待ち受けとみなす。 */
export function sshListening(port = 22, host = '127.0.0.1', timeout = 1000) {
  return new Promise(resolve => {
    const socket = net.connect({ port, host });
    const done = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function hostKeys(dir = '/etc/ssh') {
  const names = await fsp.readdir(dir).catch(() => []);
  const keys = [];
  for (const name of names.filter(n => /^ssh_host_.*_key\.pub$/.test(n)).sort()) {
    try {
      const { type, body } = parsePublicKey(await fsp.readFile(path.join(dir, name), 'utf8'));
      keys.push(`${type} ${body}`);
    } catch { /* 読めない鍵は載せない */ }
  }
  return keys;
}

const encodePath = p => p.split('/').map(encodeURIComponent).join('/');
export function sftpUrl({ user, host, dir }) {
  return `sftp://${encodeURIComponent(user)}@${host}${encodePath(dir.startsWith('/') ? dir : `/${dir}`)}`;
}

const sh = value => `'${String(value).replace(/'/g, `'\\''`)}'`;

/** 接続元の PC で実行する設定スクリプト。`curl -fsSL <URL> | bash` で使う。 */
export function setupScript({ base, user, host, home, label, hostKeys: keys }) {
  const short = host.split('.')[0];
  const url = sftpUrl({ user, host, dir: home });
  const knownHosts = keys.map(key => `${host},${short} ${key}`).join('\n');
  return `#!/usr/bin/env bash
# tmux-web: Files（Nautilus など）から ${label} のファイルを開けるようにする。
# 生成元: ${base}
set -euo pipefail
BASE=${sh(base)}
REMOTE=${sh(`${user}@${host}`)}
URL=${sh(url)}
LABEL=${sh(label)}

say() { printf '%s\\n' "$*"; }

# curl | bash では標準入力がこのスクリプト自身になる。全体を読み終えてから実行し、
# 途中のコマンドが残りを読み込んでしまわないようにする（ssh には -n も付ける）。
main() {
command -v ssh >/dev/null || { say 'ssh がありません（sudo apt install openssh-client）'; exit 1; }
command -v curl >/dev/null || { say 'curl がありません'; exit 1; }

# 1. この PC の SSH 鍵。無ければ作る（既存の鍵はそのまま使う）。
mkdir -p ~/.ssh && chmod 700 ~/.ssh
KEY=''
for k in ~/.ssh/id_ed25519.pub ~/.ssh/id_ecdsa.pub ~/.ssh/id_rsa.pub; do
  [ -f "$k" ] && { KEY="$k"; break; }
done
if [ -z "$KEY" ]; then
  say 'SSH 鍵を作ります: ~/.ssh/id_ed25519'
  ssh-keygen -q -t ed25519 -N '' -C "$(id -un)@$(hostname)" -f ~/.ssh/id_ed25519
  KEY=~/.ssh/id_ed25519.pub
fi

# 2. 公開鍵を ${label} に登録する（Tailscale の本人確認を通った利用者だけが登録できる）。
curl -fsS -X POST -H 'Content-Type: text/plain' --data-binary @"$KEY" "$BASE/api/sftp/keys" >/dev/null
say "公開鍵を登録しました: $KEY"

# 3. ${label} のホスト鍵。tmux-web から受け取ったものを使うので、初回の確認は出ない。
KNOWN=~/.ssh/known_hosts
touch "$KNOWN" && chmod 600 "$KNOWN"
if ! ssh-keygen -F ${sh(host)} -f "$KNOWN" >/dev/null 2>&1; then
  cat >> "$KNOWN" <<'EOF'
${knownHosts}
EOF
fi

# 4. つながるか確かめる。
if ! ssh -n -o BatchMode=yes -o ConnectTimeout=10 "$REMOTE" true; then
  say "SSH で接続できませんでした: $REMOTE"
  say 'Tailscale がつながっているか（tailscale ping ${short}）を確認してください。'
  exit 1
fi

# 5. Files のサイドバーに追加する（GTK のブックマーク）。
BOOKMARKS="\${XDG_CONFIG_HOME:-$HOME/.config}/gtk-3.0/bookmarks"
mkdir -p "$(dirname "$BOOKMARKS")" && touch "$BOOKMARKS"
if ! grep -q "^$URL\\( \\|$\\)" "$BOOKMARKS"; then
  printf '%s %s\\n' "$URL" "$LABEL" >> "$BOOKMARKS"
  say "Files のサイドバーに「$LABEL」を追加しました。"
fi

say ''
say "準備ができました。Files の左側の「$LABEL」から開けます。"
say "アドレス: $URL"
say "（Files で Ctrl+L を押してこのアドレスを入力しても開けます）"
if [ -n "\${DISPLAY:-}\${WAYLAND_DISPLAY:-}" ] && command -v gio >/dev/null; then
  (gio open "$URL" </dev/null >/dev/null 2>&1 &) || true
fi
}
main "$@"
`;
}

export function installSftp(app, {
  home = os.homedir(),
  user = os.userInfo().username,
  label = process.env.TMUX_WEB_DEVICE_NAME || os.hostname(),
  authorizedKeys = path.join(home, '.ssh', 'authorized_keys'),
  sshDir = '/etc/ssh',
  listening = sshListening,
} = {}) {
  // ブラウザが開いている URL のホスト名が、そのまま Tailscale 内の SSH の接続先になる。
  const target = req => {
    const host = new URL(`https://${req.headers.host}`).hostname;
    return { base: `https://${req.headers.host}`, host };
  };
  app.get('/api/sftp', async (req, res, next) => {
    try {
      const { base, host } = target(req);
      const [ssh, keys] = await Promise.all([listening(), listAuthorizedKeys(authorizedKeys)]);
      res.json({
        user, host, home, label, ssh,
        url: sftpUrl({ user, host, dir: home }),
        setupCommand: `curl -fsSL ${base}/api/sftp/setup.sh | bash`,
        keys,
      });
    } catch (error) { next(error); }
  });
  app.get('/api/sftp/setup.sh', async (req, res, next) => {
    try {
      const { base, host } = target(req);
      const script = setupScript({ base, user, host, home, label, hostKeys: await hostKeys(sshDir) });
      res.type('text/x-shellscript; charset=utf-8').send(script);
    } catch (error) { next(error); }
  });
  app.post('/api/sftp/keys', express.text({ type: '*/*', limit: '32kb' }), async (req, res) => {
    try {
      const body = typeof req.body === 'string' ? req.body : req.body?.key;
      const { added, key } = await addAuthorizedKey(authorizedKeys, body);
      res.json({ ok: true, added, type: key.type, comment: key.comment });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.status ? error.message : '公開鍵を登録できませんでした' });
    }
  });
}
