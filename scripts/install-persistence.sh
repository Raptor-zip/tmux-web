#!/usr/bin/env bash
# tmux のセッションを再起動をまたいで残す仕組みを入れる。
#
#   ./scripts/install-persistence.sh
#
# やること:
#   1. tmux-resurrect / tmux-continuum を ~/.tmux/plugins/ に clone（TPM は使わない）
#   2. tmux/persistence.conf を ~/.config/tmux-web/persistence.conf に展開
#   3. ~/.tmux.conf にその 1 行を source-file として追記（既にあれば何もしない）
#   4. systemd --user があれば、15 分ごとに保存するタイマーを登録する
#      （continuum の自動保存は status バー頼みで、tmux-web のミラーは status off なので動かない）
#   5. 起動時に tmux を立ち上げ、停止時に保存するサービスを登録する
#
# 何度実行しても同じ結果になる。

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$HOME/.tmux/plugins"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/tmux-web"
CONF_PATH="$CONF_DIR/persistence.conf"
MARKER="source-file $CONF_PATH"

say() { printf '\033[36m[persistence]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[persistence] %s\033[0m\n' "$*" >&2; exit 1; }

command -v tmux >/dev/null || die "tmux が見つかりません"
command -v git  >/dev/null || die "git が見つかりません"

# --- 1. プラグイン ----------------------------------------------------------
mkdir -p "$PLUGIN_DIR"
clone_or_pull() {
  local name="$1" url="$2" dir="$PLUGIN_DIR/$1"
  if [ -d "$dir/.git" ]; then
    say "$name を更新します"
    git -C "$dir" pull --quiet --ff-only || say "$name の更新に失敗（既存のまま使います）"
  else
    say "$name を clone します"
    git clone --quiet --depth 1 "$url" "$dir"
  fi
}
clone_or_pull tmux-resurrect https://github.com/tmux-plugins/tmux-resurrect
clone_or_pull tmux-continuum https://github.com/tmux-plugins/tmux-continuum

# --- 2. 設定の展開 ----------------------------------------------------------
# systemd のタイマーが使えるなら、そちらに保存を任せて continuum の自動保存は切る。
# 二重に保存しても壊れはしないが、同じディレクトリに無駄なスナップショットが増える。
if systemctl --user show-environment >/dev/null 2>&1; then
  USE_TIMER=1
  SAVE_INTERVAL=0
else
  USE_TIMER=0
  SAVE_INTERVAL=15
  say "systemd --user が使えないので continuum の自動保存（15 分）にフォールバックします"
  say "  ブラウザだけで使っていると保存が走りません。端末から 1 つ attach しておいてください"
fi

mkdir -p "$CONF_DIR" "$HOME/.local/share/tmux/resurrect"
sed -e "s|@@REPO_DIR@@|$REPO_DIR|g" \
    -e "s|@@SAVE_INTERVAL@@|$SAVE_INTERVAL|g" \
    "$REPO_DIR/tmux/persistence.conf" > "$CONF_PATH"
say "設定を書き出しました : $CONF_PATH"

# --- 3. ~/.tmux.conf への取り込み -------------------------------------------
TMUX_CONF="$HOME/.tmux.conf"
[ -f "${XDG_CONFIG_HOME:-$HOME/.config}/tmux/tmux.conf" ] && TMUX_CONF="${XDG_CONFIG_HOME:-$HOME/.config}/tmux/tmux.conf"

if [ -f "$TMUX_CONF" ] && grep -qF "$MARKER" "$TMUX_CONF"; then
  say "$TMUX_CONF には既に取り込み済みです"
elif [ -f "$TMUX_CONF" ] && grep -qE '^[^#]*(tmux-resurrect|tmux-continuum)' "$TMUX_CONF"; then
  # 手書きで同じ設定が入っている環境（このリポジトリの開発機など）。
  # 二重に run-shell すると保存フックが競合するので、追記しない。
  say "$TMUX_CONF に resurrect/continuum の設定が既にあります。追記しません"
  say "  リポジトリ側に寄せるなら、その行を消して次を足してください: $MARKER"
else
  say "$TMUX_CONF に source-file を追記します"
  {
    echo ""
    echo "# ---- tmux-web: セッションの保存と復元（scripts/install-persistence.sh が追記） ----"
    echo "$MARKER"
  } >> "$TMUX_CONF"
fi

# --- 4. 保存タイマー --------------------------------------------------------
# 自動起動の前に反映する。起動直後に再読込すると continuum の復元が二重に走る。
if tmux list-sessions >/dev/null 2>&1; then
  tmux source-file "$TMUX_CONF" >/dev/null 2>&1 && say "動作中の tmux に反映しました" \
    || say "tmux への反映に失敗しました。手動で tmux source-file $TMUX_CONF を実行してください"
fi

UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
if [ "$USE_TIMER" = 1 ]; then
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/tmux-web-resurrect-save.service" <<EOF
[Unit]
Description=tmux のセッション構成を保存する（tmux-web / tmux-resurrect）

[Service]
Type=oneshot
ExecStart=$REPO_DIR/scripts/resurrect-autosave.sh
EOF
  cat > "$UNIT_DIR/tmux-web-resurrect-save.timer" <<EOF
[Unit]
Description=tmux のセッション構成を 15 分ごとに保存する

[Timer]
OnBootSec=5min
OnUnitActiveSec=15min
Persistent=false

[Install]
WantedBy=timers.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now tmux-web-resurrect-save.timer >/dev/null
  say "保存タイマーを登録しました : tmux-web-resurrect-save.timer（15 分ごと）"

  cat > "$UNIT_DIR/tmux-web-tmux.service" <<EOF
[Unit]
Description=tmux を起動し、保存済みセッションを復元する
Before=tmux-web.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart="$REPO_DIR/scripts/start-tmux.sh"
ExecStop="$REPO_DIR/scripts/resurrect-autosave.sh"
# サービス停止時も、作業中の tmux とその子プロセスは終了させない。
KillMode=process
TimeoutStopSec=60

[Install]
WantedBy=default.target
EOF
  # tmux はペインごとに tmux-spawn-*.scope を作る。順序を決めないと停止時に全ペインが
  # 保存より先に終了し、動いていたエージェントが「何も動いていない」と記録される。
  # 停止は起動の逆順なので、Before= で「保存 → ペインの終了」の順になる。
  mkdir -p "$UNIT_DIR/tmux-spawn-.scope.d"
  cat > "$UNIT_DIR/tmux-spawn-.scope.d/tmux-web.conf" <<EOF
[Unit]
Before=tmux-web-tmux.service
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now tmux-web-tmux.service >/dev/null
  say "tmux の自動起動・停止時保存を登録しました : tmux-web-tmux.service"
fi

cat <<EOS

  これで:
    ・15 分ごとに構成が自動保存されます（$HOME/.local/share/tmux/resurrect/）
    ・tmux サーバが次に起動したとき、自動で復元されます（Claude / Codex は会話ごと）
    ・systemd があれば、PC 起動時に tmux も立ち上がり、停止時にも保存します

  今すぐ保存    : $REPO_DIR/scripts/resurrect-autosave.sh
  手動で復元    : tmux run-shell ~/.tmux/plugins/tmux-resurrect/scripts/restore.sh
  保存の状況    : systemctl --user list-timers tmux-web-resurrect-save.timer

EOS

# claude-sessions は agent-config 側のコマンド。無くてもフックは黙って先へ進む。
if command -v claude-sessions >/dev/null; then
  echo "  claude の会話 : claude-sessions --last --tmux"
else
  echo "  claude の会話を復元したいなら agent-config の bin/claude-sessions を PATH に置いてください"
  echo "  https://github.com/Raptor-zip/agent-config （無くても保存・復元は動きます）"
fi
echo
