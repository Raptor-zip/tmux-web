#!/usr/bin/env python3
"""tmux-resurrect の保存ファイルを整え、Claude / Codex を会話ごと復元できる形にする。

    resurrect-agents.py <保存ファイル>      # post-save-layout フックから呼ばれる

1. エージェントが動いているペインのコマンドを `claude --resume <id>` /
   `codex resume <id>` に書き換える。復元時は @resurrect-processes の指定により、
   resurrect がこのコマンドをペインのシェルへ入力する。
2. resurrect の保存の誤りを直す。
   - タイトルが空のペインは、タブ区切りの空欄が詰まって列が 1 つずれる。そのまま復元すると
     作業フォルダーが失われるので、タイトルにホスト名（tmux の既定値）を入れて列を戻す。
   - 子プロセスを pid の前方一致で探すので、無関係なコマンドや余分な行が混ざる。
     プロセス表から引き直し、記録でない行は捨てる。

会話が特定できないエージェントは書き換えない（復元時は何も起動せず、シェルだけが戻る）。
"""
import json
import os
import re
import shlex
import socket
import sqlite3
import subprocess
import sys

HOME = os.path.expanduser("~")
CLAUDE_HOME = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude")
CODEX_HOME = os.environ.get("CODEX_HOME") or os.path.join(HOME, ".codex")
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
RECORDS = {"pane", "window", "state", "grouped_session"}

# 起動時の指定のうち引き継ぐもの。会話の指定や最初の指示文は引き継がない。
CLAUDE_FLAGS = {"--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"}
CLAUDE_VALUES = {"--model", "--permission-mode", "--add-dir", "--settings", "--mcp-config"}
CODEX_FLAGS = {"--yolo", "--dangerously-bypass-approvals-and-sandbox", "--full-auto", "--search",
               "--no-alt-screen", "--oss"}
CODEX_VALUES = {"-m", "--model", "-p", "--profile", "-s", "--sandbox", "-a", "--ask-for-approval",
                "-c", "--config"}


def processes():
    """pid -> {ppid, pgrp, tpgid, start, argv}"""
    table = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/stat", errors="replace") as fh:
                # comm は空白や括弧を含みうるので、最後の ) より後ろを読む
                stat = fh.read().rpartition(")")[2].split()
            with open(f"/proc/{name}/cmdline", "rb") as fh:
                argv = fh.read().decode(errors="replace").rstrip("\0").split("\0")
        except (OSError, IndexError):
            continue
        table[int(name)] = {"ppid": int(stat[1]), "pgrp": int(stat[2]), "tpgid": int(stat[5]),
                            "start": stat[19], "argv": argv}
    return table


def live_panes():
    fmt = "\x1f".join(["#{session_name}", "#{window_index}", "#{pane_index}", "#{pane_pid}", "#{pane_title}"])
    out = subprocess.run(["tmux", "list-panes", "-a", "-F", fmt], capture_output=True, text=True).stdout
    panes = {}
    for line in out.splitlines():
        # tmux は書式中の制御文字を \037 と表示することがある
        parts = line.replace("\\037", "\x1f").split("\x1f", 4)
        if len(parts) == 5 and parts[3].isdigit():
            panes[tuple(parts[:3])] = (int(parts[3]), parts[4])
    return panes


def kept_options(argv, flags, values):
    kept, i = [], 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            break
        if arg in flags or arg.split("=", 1)[0] in values and "=" in arg:
            kept.append(arg)
        elif arg in values and i + 1 < len(argv):
            kept += [arg, argv[i + 1]]
            i += 1
        i += 1
    return kept


def proc_cwd(pid):
    try:
        return os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        return ""


def claude_session(pid, proc):
    """Claude Code は動作中の会話を sessions/<pid>.json に書いている"""
    try:
        with open(os.path.join(CLAUDE_HOME, "sessions", f"{pid}.json")) as fh:
            info = json.load(fh)
    except (OSError, ValueError):
        return None
    sid, cwd = info.get("sessionId", ""), info.get("cwd") or proc_cwd(pid)
    # 前回の起動で残ったファイルと pid がたまたま一致した場合を除く
    if str(info.get("procStart", proc["start"])) != proc["start"] or not re.fullmatch(UUID, sid):
        return None
    # まだ一言も話していない会話は記録が無く、--resume できない
    folder = re.sub(r"[^A-Za-z0-9]", "-", cwd)
    if not os.path.exists(os.path.join(CLAUDE_HOME, "projects", folder, f"{sid}.jsonl")):
        return None
    return sid, cwd


def codex_threads():
    try:
        db = sqlite3.connect(f"file:{os.path.join(CODEX_HOME, 'state_5.sqlite')}?mode=ro", uri=True, timeout=2)
        try:
            rows = db.execute("select id, cwd, coalesce(nullif(name, ''), title), created_at from threads"
                              " where archived = 0 and source in ('cli', 'vscode') order by updated_at desc")
            return [dict(zip(("id", "cwd", "name", "created"), row)) for row in rows]
        finally:
            db.close()
    except sqlite3.Error:
        return []


def title_matches(shown, full):
    """タイトルは長いと末尾が ... に省略される"""
    shown, full = " ".join(shown.split()), " ".join(full.split())
    if shown.endswith(("...", "…")):
        return full.startswith(shown.rstrip(".…"))
    return bool(shown) and shown == full


def codex_session(pids, procs, title, threads):
    by_id = {t["id"]: t for t in threads}
    # 会話を自分で持っている Codex は、書き込み中の記録を開いている
    opened = set()
    for pid in pids:
        try:
            for fd in os.listdir(f"/proc/{pid}/fd"):
                m = re.search(rf"(?:rollout-.*|thread-writer-locks/)({UUID})\.(?:jsonl|lock)$",
                              os.readlink(f"/proc/{pid}/fd/{fd}"))
                if m:
                    opened.add(m[1])
        except OSError:
            continue
    # 共有デーモンに会話を預ける Codex は「<会話名> | <フォルダー名>」のタイトルで見分ける
    label = re.sub(r"^[⠀-⣿✳]\s*", "", title)
    name, _, folder = label.rpartition(" | ")
    found = ([t for t in threads if t["id"] in opened]
             or [t for t in threads if title_matches(name, t["name"] or "")
                 and title_matches(folder, os.path.basename(t["cwd"]))])
    if not found:
        argv = procs[pids[0]]["argv"]
        if "resume" in argv:
            found = [by_id[a] for a in argv if a in by_id]
    return (found[0]["id"], found[0]["cwd"]) if found else None


def agent_command(pane_pid, title, pane_dir, procs, threads):
    """ペインの前面で動いているエージェントを、同じ会話で開き直すコマンド。違えば None"""
    if pane_pid not in procs:
        return None
    group = procs[pane_pid]["tpgid"]
    pids = sorted((p for p, v in procs.items() if v["pgrp"] == group), key=lambda p: (p != group, p))
    for pid in pids:
        argv = procs[pid]["argv"]
        names = [os.path.basename(a) for a in argv[:2]]
        if names[0] == "claude" or names[0] == "node" and names[1:] == ["claude"]:
            session = claude_session(pid, procs[pid])
            command = ["claude", "--resume"]
            options = kept_options(argv, CLAUDE_FLAGS, CLAUDE_VALUES)
        elif names[0] == "codex" or names[0] == "node" and names[1:] in (["codex"], ["codex.js"]):
            rest = [pid] + [p for p in pids if p != pid]
            session = codex_session(rest, procs, title, threads())
            command = ["codex", "resume"]
            options = kept_options(argv, CODEX_FLAGS, CODEX_VALUES)
        else:
            continue
        if not session:
            return None
        sid, cwd = session
        line = shlex.join(command + [sid] + options)
        # 会話はフォルダーに紐づく。ペインの場所と違うときだけ移ってから開く
        return line if cwd == pane_dir else f"cd {shlex.quote(cwd)} && {line}"
    return None


def child_command(pane_pid, procs):
    children = [p for p, v in procs.items() if v["ppid"] == pane_pid]
    if not children:
        return ""
    front = procs[pane_pid]["tpgid"] if pane_pid in procs else 0
    children.sort(key=lambda p: (procs[p]["pgrp"] != front, p))
    return " ".join(procs[children[0]]["argv"])


def rewrite(lines, panes, procs):
    cache = []

    def threads():
        if not cache:
            cache.append(codex_threads())
        return cache[0]

    for line in lines:
        f = line.rstrip("\n").split("\t")
        if f[0] not in RECORDS:
            continue
        if f[0] == "pane" and len(f) >= 10:
            if f[6].startswith(":/") and not f[7].startswith(":"):
                f.insert(6, socket.gethostname())
                f[9:] = [f[9], ":"]
            live = panes.get((f[1], f[2], f[5]))
            if live and len(f) >= 11:
                pid, title = live
                directory = f[7][1:].replace("\\ ", " ")
                command = (agent_command(pid, title, directory, procs, threads)
                           or child_command(pid, procs))
                f[10:] = [":" + re.sub(r"[\t\r\n]+", " ", command)]
        yield "\t".join(f) + "\n"


def main():
    path = sys.argv[1]
    with open(path, errors="surrogateescape") as fh:
        lines = fh.readlines()
    result = list(rewrite(lines, live_panes(), processes()))
    tmp = path + ".tmp"
    with open(tmp, "w", errors="surrogateescape") as fh:
        fh.writelines(result)
    os.replace(tmp, path)


if __name__ == "__main__":
    main()
