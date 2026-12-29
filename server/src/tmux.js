import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { deviceIdentity } from './device.js';

import { inspectPanes } from './inspect.js';

const execFileAsync = promisify(execFile);

/** tmux の -F フォーマット用の区切り文字（通常のテキストにまず現れない制御文字） */
const SEP = '\x1f';

export const TMUX_BIN = process.env.TMUX_WEB_TMUX_BIN || 'tmux';

/** ブラウザ用に作ったミラーセッションかどうかを名前で判定する */
export const MIRROR_PREFIX = 'webmux-';
export const isMirrorSession = (name) => name.startsWith(MIRROR_PREFIX);

/** tmux サーバに渡す共通引数（-L / -S でソケットを切り替えられるようにする） */
function baseArgs() {
  const args = [];
  if (process.env.TMUX_WEB_SOCKET_NAME) args.push('-L', process.env.TMUX_WEB_SOCKET_NAME);
  if (process.env.TMUX_WEB_SOCKET_PATH) args.push('-S', process.env.TMUX_WEB_SOCKET_PATH);
  return args;
}

export class TmuxError extends Error {
  constructor(message, { args, stderr, code } = {}) {
    super(message);
    this.name = 'TmuxError';
    this.args = args;
    this.stderr = stderr;
    this.code = code;
  }
}

/**
 * tmux コマンドを shell を介さずに実行する。
 * 引数は配列で渡すため、セッション名などにメタ文字が含まれていても安全。
 */
export async function tmux(args, { allowFailure = false } = {}) {
  const full = [...baseArgs(), ...args];
  try {
    const { stdout } = await execFileAsync(TMUX_BIN, full, {
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, TMUX: '' }, // 入れ子実行を避ける
    });
    return stdout;
  } catch (err) {
    const stderr = (err.stderr || '').trim();
    if (allowFailure) return null;
    throw new TmuxError(stderr || err.message, {
      args: full,
      stderr,
      code: err.code,
    });
  }
}

/** -F フォーマット付きで実行し、行 × フィールドの二次元配列にして返す */
async function query(args, fields) {
  const format = fields.map((f) => `#{${f}}`).join(SEP);
  const out = await tmux([...args, '-F', format], { allowFailure: true });
  if (out == null) return [];
  return out
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      // tmux 3.4 は制御文字を文字列「\037」として出力する。
      // 生の区切り文字を返すバージョンにも対応する。
      const parts = line.split(/\x1f|\\037/);
      const row = {};
      fields.forEach((f, i) => {
        row[f] = parts[i] ?? '';
      });
      return row;
    });
}

const num = (v) => (v === '' || v == null ? 0 : Number(v));
const bool = (v) => v === '1';

/**
 * 端末タイトルの先頭に付く状態マークを落として、本文だけを取り出す。
 *
 * CLI ツールは作業中を点字ブロック (U+2800-28FF) のスピナーで示すことが多く、
 * これが毎フレーム変わるせいで「タイトルが変化し続けている」と誤検知してしまう。
 * 落としたマークが点字スピナーなら「動いている」とみなす。
 */
const STATUS_PREFIX = /^[\s⠀-⣿✱✻✽✳●○•·*+\-|/\\]+/;
const SPINNER = /[⠁-⣿]/;

// タイトルを設定していないシェルは pane_title がホスト名になる。中身が無いのと同じ。
const HOSTNAME = os.hostname().toLowerCase();
const HOSTNAME_SHORT = HOSTNAME.split('.')[0];

function splitTitle(raw) {
  const mark = raw.match(STATUS_PREFIX)?.[0] ?? '';
  const title = raw.slice(mark.length).trim();
  const lower = title.toLowerCase();
  return {
    title: lower === HOSTNAME || lower === HOSTNAME_SHORT ? '' : title,
    busy: SPINNER.test(mark),
  };
}

/**
 * 端末タイトルにスピナーが出ていない Claude が、実は作業中かどうかを画面から見る。
 * 過去の実行ログではなく、最後の入力欄より下（足元の行）だけを見る。
 * - 応答中・ツール実行中は足元に「esc to interrupt」が出る。
 *   Claude Code 2.1 系はツールの実行中にタイトルを ✳ のまま止めるので、タイトルだけでは入力待ちに見えてしまう。
 * - 入力欄を表示したまま dynamic workflow を実行しているときは、その進捗（◯ 名前 ▰▱ n/m）が出る。
 * 許可の確認（Esc to cancel）や、終わった応答（✻ … · done）は作業中にしない。
 */
export function hasRunningWorkflow(screen) {
  const lines = screen.split('\n');
  let separator = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*[─━-]{8,}/u.test(lines[i])) separator = i;
  }
  if (separator < 0) return false;
  return lines.slice(separator + 1).some(line =>
    /\besc to interrupt\b/i.test(line) ||
    /^\s*[◯○]\s+.+[▰▱]+\s+\d+\s*\/\s*\d+/u.test(line));
}

// ---------------------------------------------------------------------------
// 読み取り
// ---------------------------------------------------------------------------

export async function listSessions() {
  const rows = await query(
    ['list-sessions'],
    [
      // pid は tmux サーバ自身のプロセス id（セッションごとの値ではない）。
      // 一覧に混ぜて取ると追加のコマンドを打たずに済む
      'pid',
      'session_id',
      'session_name',
      'session_windows',
      'session_created',
      'session_attached',
      'session_group',
      'session_group_size',
      'session_path',
      'session_activity',
    ],
  );
  return rows.map((r) => ({
    id: r.session_id,
    serverPid: num(r.pid),
    name: r.session_name,
    windows: num(r.session_windows),
    created: num(r.session_created) * 1000,
    activity: num(r.session_activity) * 1000,
    attached: num(r.session_attached),
    group: r.session_group || null,
    groupSize: num(r.session_group_size),
    path: r.session_path,
  }));
}

export async function listWindows(sessionId) {
  const rows = await query(
    sessionId ? ['list-windows', '-t', sessionId] : ['list-windows', '-a'],
    [
      'session_id',
      'session_name',
      'window_id',
      'window_index',
      'window_name',
      'window_active',
      'window_panes',
      'window_layout',
      'window_zoomed_flag',
      'window_activity_flag',
      'window_activity',
      'window_bell_flag',
      'window_width',
      'window_height',
    ],
  );
  return rows.map((r) => ({
    id: r.window_id,
    sessionId: r.session_id,
    sessionName: r.session_name,
    index: num(r.window_index),
    name: r.window_name,
    active: bool(r.window_active),
    panes: num(r.window_panes),
    layout: r.window_layout,
    zoomed: bool(r.window_zoomed_flag),
    activity: bool(r.window_activity_flag),
    lastActivity: num(r.window_activity) * 1000,
    bell: bool(r.window_bell_flag),
    width: num(r.window_width),
    height: num(r.window_height),
  }));
}

export async function listPanes() {
  const rows = await query(
    ['list-panes', '-a'],
    [
      'session_id',
      'window_id',
      'pane_id',
      'pane_index',
      'pane_active',
      'pane_title',
      'pane_current_command',
      'pane_current_path',
      'pane_pid',
      'pane_width',
      'pane_height',
      'pane_left',
      'pane_top',
      'pane_dead',
      'pane_in_mode',
    ],
  );
  return rows.map((r) => ({
    id: r.pane_id,
    sessionId: r.session_id,
    windowId: r.window_id,
    index: num(r.pane_index),
    active: bool(r.pane_active),
    ...splitTitle(r.pane_title),
    command: r.pane_current_command,
    path: r.pane_current_path,
    pid: num(r.pane_pid),
    width: num(r.pane_width),
    height: num(r.pane_height),
    left: num(r.pane_left),
    top: num(r.pane_top),
    dead: bool(r.pane_dead),
    inMode: bool(r.pane_in_mode),
  }));
}

/** UI が 1 回のリクエストで必要とする全状態 */
export async function snapshot({ includeMirrors = true } = {}) {
  const [sessions, windows, rawPanes] = await Promise.all([
    listSessions(),
    listWindows(),
    listPanes(),
  ]);
  // 端末タイトルは中のプロセスが終わっても残るので、実際の中身はプロセスから見る
  const visibleSessions = new Set(sessions.filter(s => !isMirrorSession(s.name)).map(s => s.id));
  const inspected = await inspectPanes(includeMirrors ? rawPanes : rawPanes.filter(p => visibleSessions.has(p.sessionId)));
  // 同じペインが複数セッションから見えていても capture は一度だけ。
  const waiting = new Set(inspected
    .filter(pane => !pane.busy && !pane.dead && !pane.inMode && pane.proc?.agent === 'Claude')
    .map(pane => pane.id));
  const screens = await captureScreens([...waiting]);
  const panes = inspected.map(pane => ({
    ...pane,
    busy: pane.busy || hasRunningWorkflow(screens.get(pane.id) ?? ''),
  }));
  // tmux サーバが入れ替わると id ($1 や @3) は全部振り直される。画面側は
  // この pid の変化で「再起動された」と判断し、保存した配置を名前で繋ぎ直す。
  return { sessions, windows, panes, serverPid: sessions[0]?.serverPid ?? null, ts: Date.now() };
}

export async function capturePane(target, { lines = 2000, escapes = true } = {}) {
  const args = ['capture-pane', '-p', '-t', target, '-J', '-S', String(-Math.abs(lines))];
  if (escapes) args.push('-e');
  const out = await tmux(args, { allowFailure: true });
  return out ?? '';
}

/** 複数のペインの表示中の画面を、tmux の起動 1 回で取る。
 * プロセスの起動はサーバー全体を止めるため、ペインの数だけ起動しない。
 */
export async function captureScreens(ids) {
  if (!ids.length) return new Map();
  const mark = `tmux-web-${randomUUID()}`;
  const args = ids.flatMap(id => ['capture-pane', '-p', '-t', id, '-J', '-S', '0', ';', 'display-message', '-p', mark, ';']);
  const out = await tmux(args.slice(0, -1), { allowFailure: true });
  const screens = out?.split(`${mark}\n`);
  if (screens?.length === ids.length + 1) return new Map(ids.map((id, i) => [id, screens[i]]));
  // 途中でペインが閉じると、以降のコマンドも実行されない。その回だけ 1 つずつ取る
  return new Map(await Promise.all(ids.map(async id => [id, await capturePane(id, { lines: 0, escapes: false })])));
}

export async function serverInfo() {
  const version = (await tmux(['-V'], { allowFailure: true }))?.trim() ?? 'unknown';
  const prefix =
    (await tmux(['show-options', '-gv', 'prefix'], { allowFailure: true }))?.trim() || 'C-b';
  return {
    version,
    prefix,
    socketName: process.env.TMUX_WEB_SOCKET_NAME || 'default',
    home: os.homedir(),
    device: deviceIdentity(),
  };
}

// ---------------------------------------------------------------------------
// 書き込み
// ---------------------------------------------------------------------------

export const actions = {
  newSession: ({ name, cwd, command }) => {
    const args = ['new-session', '-d', '-P', '-F', '#{session_id}'];
    if (name) args.push('-s', name);
    if (cwd) args.push('-c', cwd);
    if (command) args.push(command);
    return tmux(args);
  },
  killSession: ({ target }) => tmux(['kill-session', '-t', target]),
  renameSession: ({ target, name }) => tmux(['rename-session', '-t', target, name]),

  newWindow: ({ target, name, cwd, after }) => {
    const args = ['new-window', '-P', '-F', '#{window_id}', '-t', target];
    if (after) args.push('-a');
    if (name) args.push('-n', name);
    if (cwd) args.push('-c', cwd);
    return tmux(args);
  },
  // 固定した CLI だけを新しいウィンドウで起動する。終了・未インストール時もシェルを残す。
  launchAgent: ({ target, cwd, agent }) => {
    if (agent !== 'claude' && agent !== 'codex') throw new TmuxError('起動できるのは Claude / Codex です');
    if (!target) throw new TmuxError('起動先のセッションがありません');
    const args = ['new-window', '-P', '-F', '#{window_id}', '-t', target, '-n', agent];
    if (cwd) args.push('-c', cwd);
    args.push(`${agent === 'claude' ? 'CLAUDE_CODE_NO_FLICKER=1 ' : ''}${agent}; exec "$SHELL" -l`);
    return tmux(args);
  },
  killWindow: ({ target }) => tmux(['kill-window', '-t', target]),
  /**
   * 未使用（全ペインがシェルだけ）のウィンドウをまとめて閉じる。
   * 画面が見ていた状態は数秒古いことがある。その間にエージェントを起こしたウィンドウを
   * 巻き込まないよう、ここでプロセスを取り直して、いまも未使用のものだけを閉じる。
   * 返り値は実際に閉じた数。
   */
  killIdleWindows: async ({ targets }) => {
    if (!Array.isArray(targets) || targets.length === 0) return '0';
    const wanted = new Set(targets.map(String));
    const panes = await inspectPanes(
      (await listPanes()).filter((p) => wanted.has(p.windowId)),
      { fresh: true },
    );
    const byWindow = new Map();
    for (const p of panes) {
      if (!byWindow.has(p.windowId)) byWindow.set(p.windowId, []);
      byWindow.get(p.windowId).push(p);
    }
    let killed = 0;
    for (const [id, list] of byWindow) {
      if (!list.every((p) => !p.dead && p.proc?.kind === 'idle')) continue;
      // 途中で 1 つ消えていても残りは続ける
      if ((await tmux(['kill-window', '-t', id], { allowFailure: true })) != null) killed++;
    }
    return String(killed);
  },
  renameWindow: ({ target, name }) => tmux(['rename-window', '-t', target, name]),
  selectWindow: ({ target }) => tmux(['select-window', '-t', target]),
  /**
   * ウィンドウを動かす。セッション内の並べ替えと別セッションへの移動を同じ口で扱う。
   *   session だけ渡す      … そのセッションの末尾へ
   *   anchor + place を渡す … そのウィンドウの前(before)／後ろ(after)へ差し込む
   * 空き番号でない index を直接指定すると tmux が "index in use" で落ちるので、
   * 位置を決めたいときは番号ではなく anchor を渡すこと。
   */
  moveWindow: ({ target, session, anchor, place }) => {
    if (!target) throw new TmuxError('moveWindow: target が空');
    const args = ['move-window'];
    if (place === 'before') args.push('-b');
    else if (place === 'after') args.push('-a');

    if (anchor) args.push('-s', target, '-t', anchor);
    else if (session) args.push('-s', target, '-t', `${session}:`);
    else throw new TmuxError('moveWindow: session か anchor のどちらかが要る');

    return tmux(args);
  },

  /**
   * source のウィンドウを全部 target へ移してひとつにまとめる。
   * tmux は空になったセッションを自分で消すので、source は移し終えた時点で消える。
   */
  mergeSession: async ({ source, target }) => {
    if (!source || !target) throw new TmuxError('mergeSession: source と target が要る');
    if (source === target) throw new TmuxError('mergeSession: 同じセッションは指定できない');

    const wins = (await listWindows()).filter((w) => w.sessionId === source);
    if (wins.length === 0) throw new TmuxError('mergeSession: 移すウィンドウがない');

    // 1 つずつ移す。まとめて渡せる tmux コマンドは無い
    for (const w of wins) {
      await tmux(['move-window', '-s', w.id, '-t', `${target}:`]);
    }
    return String(wins.length);
  },
  nextWindow: ({ target }) => tmux(['next-window', '-t', target]),
  previousWindow: ({ target }) => tmux(['previous-window', '-t', target]),

  splitPane: ({ target, direction = 'vertical', cwd, percent }) => {
    const args = ['split-window', '-P', '-F', '#{pane_id}', '-t', target];
    // tmux の -h は「左右に並べる」= 縦の分割線。UI 側の呼び方に合わせて変換する。
    args.push(direction === 'horizontal' ? '-h' : '-v');
    if (cwd) args.push('-c', cwd);
    if (percent) args.push('-p', String(percent));
    return tmux(args);
  },
  killPane: ({ target }) => tmux(['kill-pane', '-t', target]),
  selectPane: ({ target }) => tmux(['select-pane', '-t', target]),
  zoomPane: ({ target }) => tmux(['resize-pane', '-Z', '-t', target]),
  resizePane: ({ target, direction, amount = 5 }) => {
    const flag = { left: '-L', right: '-R', up: '-U', down: '-D' }[direction];
    if (!flag) throw new TmuxError(`unknown resize direction: ${direction}`);
    return tmux(['resize-pane', flag, String(amount), '-t', target]);
  },
  swapPane: ({ target, direction }) =>
    tmux(['swap-pane', direction === 'up' ? '-U' : '-D', '-t', target]),
  breakPane: ({ target }) => tmux(['break-pane', '-t', target]),
  joinPane: ({ source, target, direction = 'vertical' }) =>
    tmux(['join-pane', direction === 'horizontal' ? '-h' : '-v', '-s', source, '-t', target]),
  setLayout: ({ target, layout }) => tmux(['select-layout', '-t', target, layout]),
  respawnPane: ({ target }) => tmux(['respawn-pane', '-k', '-t', target]),

  /** keys: 文字列配列。literal=true なら -l でそのまま送る */
  sendKeys: ({ target, keys, literal = false }) => {
    const list = Array.isArray(keys) ? keys : [keys];
    const args = ['send-keys', '-t', target];
    if (literal) args.push('-l');
    return tmux([...args, '--', ...list]);
  },
  /** シェルにコマンドを打ち込んで Enter を押す */
  runCommand: async ({ target, command }) => {
    await tmux(['send-keys', '-t', target, '-l', '--', command]);
    return tmux(['send-keys', '-t', target, 'Enter']);
  },
  clearPane: ({ target }) => tmux(['send-keys', '-t', target, '-R', 'C-l']),

  setOption: ({ target, name, value, global: isGlobal }) => {
    const args = ['set-option'];
    if (isGlobal) args.push('-g');
    if (target) args.push('-t', target);
    args.push(name, value);
    return tmux(args);
  },
};

export function isKnownAction(name) {
  return Object.prototype.hasOwnProperty.call(actions, name);
}
