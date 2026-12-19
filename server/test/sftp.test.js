import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import express from 'express';
import { addAuthorizedKey, listAuthorizedKeys, parsePublicKey, setupScript, sftpUrl, installSftp } from '../src/sftp.js';

function makeKey(temp, name) {
  const file = path.join(temp, name);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `${name}@host`, '-f', file]);
  return fs.readFile(`${file}.pub`, 'utf8');
}

test('accepts one plain public key and rejects options, extra lines and mismatched bodies', async t => {
  try { execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' }); } catch (error) { if (error.code === 'ENOENT') { t.skip('ssh-keygen unavailable'); return; } }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-sftp-'));
  const key = await makeKey(temp, 'a');
  assert.equal(parsePublicKey(key).type, 'ssh-ed25519');
  assert.equal(parsePublicKey(key).comment, 'a@host');
  assert.throws(() => parsePublicKey(`command="rm -rf ~" ${key}`), /鍵の種類/);
  assert.throws(() => parsePublicKey(`${key.trim()}\n${key}`), /1 行/);
  const [, body] = key.split(' ');
  assert.throws(() => parsePublicKey(`ssh-rsa ${body}`), /形式/);
  assert.throws(() => parsePublicKey('ssh-ed25519 not*base64'), /形式/);
});

test('adds each key once with owner-only permissions', async t => {
  try { execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' }); } catch (error) { if (error.code === 'ENOENT') { t.skip('ssh-keygen unavailable'); return; } }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-sftp-'));
  const file = path.join(temp, 'ssh', 'authorized_keys');
  const a = await makeKey(temp, 'a');
  const b = await makeKey(temp, 'b');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, `no-pty ${a.trim()}`); // 末尾の改行なし・オプション付きの既存行
  assert.equal((await addAuthorizedKey(file, a)).added, false);
  assert.equal((await addAuthorizedKey(file, b)).added, true);
  assert.equal((await addAuthorizedKey(file, b)).added, false);
  const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual((await listAuthorizedKeys(file)).map(k => k.comment), ['a@host', 'b@host']);
});

test('builds sftp URLs and a setup script that pins the host keys', () => {
  assert.equal(sftpUrl({ user: 'me', host: 'pc.example.ts.net', dir: '/home/me/日本 語' }),
    'sftp://me@pc.example.ts.net/home/me/%E6%97%A5%E6%9C%AC%20%E8%AA%9E');
  const script = setupScript({ base: 'https://pc.example.ts.net:8443', user: 'me', host: 'pc.example.ts.net',
    home: '/home/me', label: "Bob's PC", hostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA'] });
  assert.match(script, /^pc\.example\.ts\.net,pc ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA$/m);
  assert.match(script, /LABEL='Bob'\\''s PC'/);
  assert.match(script, /\/api\/sftp\/keys/);
  assert.match(script, /ssh -n /);
  assert.ok(script.endsWith(`\nmain "$@"\n`));
  execFileSync('bash', ['-n'], { input: script });
});

test('serves connection info and registers keys over HTTP', async t => {
  try { execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' }); } catch (error) { if (error.code === 'ENOENT') { t.skip('ssh-keygen unavailable'); return; } }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tw-sftp-'));
  const authorizedKeys = path.join(temp, 'authorized_keys');
  const app = express();
  app.use(express.json());
  installSftp(app, { home: '/home/me', user: 'me', label: 'PC', authorizedKeys, sshDir: temp, listening: async () => true });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const headers = { Host: 'pc.example.ts.net:8443' };
  // fetch は Host を書き換えられないので http.request を使う
  const fetch = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text: async () => data, json: async () => JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const base = '';
  const info = await (await fetch(`${base}/api/sftp`, { headers })).json();
  assert.equal(info.url, 'sftp://me@pc.example.ts.net/home/me');
  assert.equal(info.setupCommand, 'curl -fsSL https://pc.example.ts.net:8443/api/sftp/setup.sh | bash');
  const key = await makeKey(temp, 'laptop');
  const added = await fetch(`${base}/api/sftp/keys`, { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: key });
  assert.equal((await added.json()).added, true);
  const bad = await fetch(`${base}/api/sftp/keys`, { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: 'nope' });
  assert.equal(bad.status, 400);
  const script = await (await fetch(`${base}/api/sftp/setup.sh`, { headers })).text();
  assert.match(script, /REMOTE='me@pc\.example\.ts\.net'/);
});
