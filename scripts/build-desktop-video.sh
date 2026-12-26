#!/usr/bin/env bash
# リモートデスクトップの GPU 映像ヘルパー（native/desktop-video）をビルドする。
#
#   ./scripts/build-desktop-video.sh             # ビルドする
#   ./scripts/build-desktop-video.sh --missing   # 不足している apt パッケージ名を出力する
#
# ヘルパーがなくても従来の VNC 方式で動くため、失敗しても警告だけ出して正常終了する。
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_DIR="$REPO_DIR/native/desktop-video"

warn() { printf '\033[33m[desktop-video]\033[0m %s\n' "$*" >&2; }

missing_packages() {
  local missing=() entry
  command -v gcc >/dev/null || missing+=(gcc libc6-dev)
  command -v make >/dev/null || missing+=(make)
  command -v pkg-config >/dev/null || missing+=(pkg-config)
  # pkg-config の名前:apt のパッケージ名
  for entry in \
    libavcodec:libavcodec-dev libavutil:libavutil-dev libswscale:libswscale-dev \
    x11:libx11-dev xext:libxext-dev xdamage:libxdamage-dev xfixes:libxfixes-dev; do
    pkg-config --exists "${entry%%:*}" 2>/dev/null || missing+=("${entry#*:}")
  done
  # 次は Makefile が使っているときだけ必要。使わないものの不足でビルドを止めない。
  for entry in \
    libavfilter:libavfilter-dev xrandr:libxrandr-dev xcomposite:libxcomposite-dev \
    libva:libva-dev libdrm:libdrm-dev xcb-shm:libxcb-shm0-dev; do
    grep -Eiq "(^|[^[:alnum:]])(lib)?${entry%%:*}([^[:alnum:]]|$)" "$SOURCE_DIR/Makefile" || continue
    pkg-config --exists "${entry%%:*}" 2>/dev/null || missing+=("${entry#*:}")
  done
  # AMD / Intel の GPU があるときだけ、VAAPI のドライバーを確認する。
  local vendor has_va=0 driver
  for vendor in "${TMUX_WEB_DRM_DIR:-/sys/class/drm}"/renderD*/device/vendor; do
    [[ -r "$vendor" ]] || continue
    case "$(<"$vendor")" in 0x1002|0x8086) has_va=1 ;; esac
  done
  if [[ "$has_va" == 1 ]]; then
    for driver in "${TMUX_WEB_VA_DIR:-/usr/lib}"/*/dri/*_drv_video.so; do
      [[ -e "$driver" ]] && { has_va=0; break; }
    done
    [[ "$has_va" == 0 ]] || missing+=(va-driver-all)
  fi
  [[ ${#missing[@]} -eq 0 ]] || printf '%s\n' "${missing[@]}"
}

[[ -f "$SOURCE_DIR/Makefile" ]] || exit 0
case "${1:-}" in
  --missing) missing_packages; exit 0 ;;
  '') ;;
  *) echo "Usage: $0 [--missing]" >&2; exit 2 ;;
esac

missing="$(missing_packages)"
# 実行に使う va-driver-all は、なくても CPU での符号化に切り替わるのでビルドは続ける。
needed="$(grep -vx 'va-driver-all' <<< "$missing" | tr '\n' ' ')"
if [[ -n "${needed// /}" ]]; then
  warn "GPU 映像のビルドに必要なパッケージがないため、従来の VNC 方式を使います: $needed"
  exit 0
fi
# FFmpeg の更新で古い実行ファイルが動かなくなることがあるため、毎回作り直す。
if make -B -C "$SOURCE_DIR"; then
  echo '[desktop-video] GPU 映像のヘルパーをビルドしました'
else
  warn 'GPU 映像のヘルパーをビルドできませんでした。従来の VNC 方式で続行します。'
fi
exit 0
