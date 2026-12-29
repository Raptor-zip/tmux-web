import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshot } from '../src/tmux.js';

test('tmux session, window and pane formats preserve IDs and working directories', {
  skip: spawnSync('tmux', ['-V']).status !== 0,
}, async () => {
  const socket = `tmux-web-test-${process.pid}`;
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'tmux-web-test-'));
  const oldSocket = process.env.TMUX_WEB_SOCKET_NAME;
  const oldPath = process.env.TMUX_WEB_SOCKET_PATH;
  process.env.TMUX_WEB_SOCKET_NAME = socket;
  delete process.env.TMUX_WEB_SOCKET_PATH;
  try {
    execFileSync('tmux', ['-L', socket, '-f', '/dev/null', 'new-session', '-d', '-s', 'format-test', '-c', cwd], {
      env: { ...process.env, TMUX: '' },
    });
    const state = await snapshot();
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0].name, 'format-test');
    assert.match(state.sessions[0].id, /^\$\d+$/);
    assert.ok(state.serverPid > 0);
    assert.equal(state.windows.length, 1);
    assert.match(state.windows[0].id, /^@\d+$/);
    assert.equal(state.windows[0].sessionId, state.sessions[0].id);
    assert.ok(state.windows[0].lastActivity > Date.now() - 60_000, 'new shell windows have an activity timestamp for their visibility grace period');
    assert.equal(state.panes.length, 1);
    assert.match(state.panes[0].id, /^%\d+$/);
    assert.equal(state.panes[0].windowId, state.windows[0].id);
    assert.equal(state.panes[0].path, cwd);
  } finally {
    spawnSync('tmux', ['-L', socket, 'kill-server']);
    if (oldSocket === undefined) delete process.env.TMUX_WEB_SOCKET_NAME;
    else process.env.TMUX_WEB_SOCKET_NAME = oldSocket;
    if (oldPath === undefined) delete process.env.TMUX_WEB_SOCKET_PATH;
    else process.env.TMUX_WEB_SOCKET_PATH = oldPath;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Claude background workflow progress below the input prompt is busy', async () => {
  const { hasRunningWorkflow } = await import('../src/tmux.js');
  const progress = '  ◯ paper-ja-translation  ▰▰▰▰▱▱  3/4 · 1m02s · ↓ 99.1k tokens';
  const prompt = '────────────────────────\n❯ \n────────────────────────\n  ⏵⏵ auto mode on';
  assert.equal(hasRunningWorkflow(`${prompt}\n\n${progress}\n`), true);
  assert.equal(hasRunningWorkflow(`${prompt}\n${progress}\n  ◯ verify ▰▱ 1/2`), true);
  assert.equal(hasRunningWorkflow(`${progress}\n● Workflow completed\n${prompt}\n`), false);
  assert.equal(hasRunningWorkflow(`● Running in background\n${prompt}\n`), false);
  assert.equal(hasRunningWorkflow(`${prompt}\n`), false);
  assert.equal(hasRunningWorkflow(progress), false);
});

test('Claude running a tool with an idle title is busy until the turn ends', async () => {
  const { hasRunningWorkflow } = await import('../src/tmux.js');
  const rule = '─'.repeat(40);
  // ツールの実行中：タイトルは ✳ のまま、足元に esc to interrupt
  const working = `● Running tests\n✽ Symbioting… (14m 52s · ↓ 19.3k tokens)\n${rule} ultracode ─\n❯ \n${rule}\n  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt`;
  assert.equal(hasRunningWorkflow(working), true);
  // 応答が終わった
  const done = `✻ Cogitated for 1m 15s · done 23:42\n${rule}\n❯ 次の依頼\n${rule}\n  ⏵⏵ auto mode on (shift+tab to cycle)`;
  assert.equal(hasRunningWorkflow(done), false);
  // 過去のログに文字列が残っていても、入力欄より上なら数えない
  assert.equal(hasRunningWorkflow(`esc to interrupt\n${done}`), false);
});

test('screens of several panes are captured together, even if one has closed', {
  skip: spawnSync('tmux', ['-V']).status !== 0,
}, async t => {
  const { captureScreens, capturePane, tmux } = await import('../src/tmux.js');
  const saved = { name: process.env.TMUX_WEB_SOCKET_NAME, path: process.env.TMUX_WEB_SOCKET_PATH };
  const socket = `tmux-web-capture-${process.pid}`;
  process.env.TMUX_WEB_SOCKET_NAME = socket; delete process.env.TMUX_WEB_SOCKET_PATH;
  t.after(() => {
    spawnSync('tmux', ['-L', socket, 'kill-server']);
    if (saved.name === undefined) delete process.env.TMUX_WEB_SOCKET_NAME; else process.env.TMUX_WEB_SOCKET_NAME = saved.name;
    if (saved.path !== undefined) process.env.TMUX_WEB_SOCKET_PATH = saved.path;
  });
  const first = (await tmux(['-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', 'echo one; exec sleep 60'])).trim();
  const second = (await tmux(['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', first, 'echo two; exec sleep 60'])).trim();
  const shown = async (id, text) => { for (let i = 0; i < 100 && !(await capturePane(id)).includes(text); i++) await new Promise(resolve => setTimeout(resolve, 20)); };
  await shown(first, 'one'); await shown(second, 'two');
  const both = await captureScreens([first, second]);
  assert.match(both.get(first), /^one\n/); assert.match(both.get(second), /^two\n/);
  const closed = await captureScreens([first, '%999999', second]);
  assert.match(closed.get(first), /^one\n/); assert.equal(closed.get('%999999'), ''); assert.match(closed.get(second), /^two\n/);
  assert.equal((await captureScreens([])).size, 0);
});
