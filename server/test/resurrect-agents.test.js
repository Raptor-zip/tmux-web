import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/resurrect-agents.py', import.meta.url));
const claudeId = '11111111-2222-3333-4444-555555555555';
const codexId = '66666666-7777-8888-9999-aaaaaaaaaaaa';

// 利用者の tmux と会話に触らず、専用ソケットと偽の CLI で確認する。
test('records agent conversations as resume commands and repairs shifted pane rows', async t => {
  try { execFileSync('tmux', ['-V']); execFileSync('python3', ['-V']); } catch { t.skip('tmux or python3 unavailable'); return; }
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tw-agents-')));
  const bin = path.join(temp, 'bin');
  const cwd = path.join(temp, 'project');
  const claudeHome = path.join(temp, 'claude');
  const codexHome = path.join(temp, 'codex');
  await Promise.all([bin, cwd, path.join(claudeHome, 'sessions'), codexHome].map(dir => fs.mkdir(dir, { recursive: true })));
  const tmuxBin = execFileSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
  await fs.writeFile(path.join(bin, 'tmux'), `#!/bin/sh\nexec ${tmuxBin} -S '${temp}/socket' "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, TMUX: '', PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome };
  const run = (...args) => execFileSync(path.join(bin, 'tmux'), args, { env, encoding: 'utf8' }).trim();
  t.after(async () => {
    try { run('kill-server'); } catch {}
    await fs.rm(temp, { recursive: true, force: true });
  });

  run('-f', '/dev/null', 'new-session', '-d', '-s', 'claude', '-c', cwd, "bash -c 'exec -a claude sleep 60'");
  run('new-session', '-d', '-s', 'codex', '-c', cwd, "bash -c 'exec -a codex sleep 60'");
  run('new-session', '-d', '-s', 'shell', '-c', cwd, 'sh');
  // sleep は余分な引数を受け取れないので、起動時の指定の引き継ぎは別のペインで見る
  await fs.writeFile(path.join(temp, 'wait.py'), 'import time\ntime.sleep(60)\n');
  run('new-session', '-d', '-s', 'flags', '-c', cwd, `bash -c 'exec -a codex python3 ${temp}/wait.py --yolo -m gpt-x "do it"'`);
  for (const name of ['codex', 'flags']) run('select-pane', '-t', name, '-T', '⠦ 会話の名前 | project');
  execFileSync('python3', ['-c', `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("create table threads (id, cwd, name, title, created_at, updated_at, archived, source)")
db.execute("insert into threads values (?, ?, '会話の名前', 'x', 1, 2, 0, 'cli')", (sys.argv[2], sys.argv[3]))
db.execute("insert into threads values ('other', '/elsewhere', '会話の名前', 'x', 1, 9, 0, 'cli')")
db.commit()`, path.join(codexHome, 'state_5.sqlite'), codexId, cwd]);
  await new Promise(resolve => setTimeout(resolve, 500));

  const pid = run('display-message', '-p', '-t', 'claude', '#{pane_pid}');
  const start = (await fs.readFile(`/proc/${pid}/stat`, 'utf8')).split(') ').pop().split(' ')[19];
  const session = path.join(claudeHome, 'sessions', `${pid}.json`);
  await fs.writeFile(session, JSON.stringify({ pid: Number(pid), sessionId: claudeId, cwd, procStart: start }));
  const transcripts = path.join(claudeHome, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  await fs.mkdir(transcripts, { recursive: true });
  await fs.writeFile(path.join(transcripts, `${claudeId}.jsonl`), '{}\n');

  const file = path.join(temp, 'save.txt');
  const row = (name, command) => ['pane', name, '0', '1', ':*', '0', 'title', `:${cwd}`, '1', command, ':old'].join('\t');
  const save = async () => {
    await fs.writeFile(file, [
      row('claude', 'claude'), 'node stray line', row('codex', 'codex'), row('flags', 'codex'),
      // タイトルが空で 1 列ずれた行（コマンドの欄に pid が入っている）
      ['pane', 'shell', '0', '1', ':*', '0', `:${cwd}`, '1', 'sh', '12345', ':unrelated'].join('\t'),
      ['window', 'shell', '0', ':sh', '1', ':*', 'layout', ':'].join('\t'), 'state\t\t',
    ].join('\n') + '\n');
    execFileSync(script, [file], { env });
    return (await fs.readFile(file, 'utf8')).trimEnd().split('\n').map(line => line.split('\t'));
  };

  const rows = await save();
  assert.equal(rows.length, 6, 'the stray line is dropped');
  assert.equal(rows[0][10], `:claude --resume ${claudeId}`);
  assert.equal(rows[1][10], `:codex resume ${codexId}`);
  assert.equal(rows[2][10], `:codex resume ${codexId} --yolo -m gpt-x`);
  assert.deepEqual(rows[3].slice(6), [os.hostname(), `:${cwd}`, '1', 'sh', ':']);

  // 別の起動で残った記録は、pid が一致しても使わない
  await fs.writeFile(session, JSON.stringify({ sessionId: claudeId, cwd, procStart: '1' }));
  assert.doesNotMatch((await save())[0][10], /--resume/);
});
