#!/usr/bin/env bash
# 在 mac 上截真 helm 的图形界面。另起一个隔离的 Emacs,不碰用户正开着的那个,也不往它的配置目录写东西。
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; O="$PWD/.selena-out/helm-shot"; mkdir -p "$O/init"
export EMACS_D="$HOME/.emacs.d" HELM_ELPA="$HOME/.emacs.d/elpa/30.2/develop"
BIN="${EMACS_APP:-/opt/homebrew/opt/emacs-plus@30/Emacs.app}/Contents/MacOS/Emacs"
cat > "$O/wid.swift" <<'S'
import CoreGraphics
let pid = Int(CommandLine.arguments[1])!
for w in CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]] {
  if w[kCGWindowOwnerPID as String] as? Int == pid, w[kCGWindowLayer as String] as? Int == 0 {
    print(w[kCGWindowNumber as String]!) } }
S
swiftc -o "$O/wid" "$O/wid.swift" || exit 3
for c in find mini swoop; do
  rm -f "$O/$c.txt" "$O/$c.png"
  SHOT_CMD=$c SHOT_OUT="$O/$c" SHOT_FILE="$PWD/src/renderer/src/swoop.ts" "$BIN" -Q --init-directory="$O/init" -l "$HERE/shot.el" >"$O/$c.log" 2>&1 &
  for _ in $(seq 40); do [ -s "$O/$c.txt" ] && break; sleep 0.3; done
  p=$(awk '/^pid/{print $2}' "$O/$c.txt" 2>/dev/null); [ -n "$p" ] || { echo "$c: 没起来"; tail -5 "$O/$c.log"; kill $!; continue; }
  sleep 0.5; ids=$("$O/wid" "$p"); echo "== $c 窗口: $(echo $ids)"; cat "$O/$c.txt"
  screencapture -x -o -l "$(echo "$ids" | head -1)" "$O/$c.png" && sips -Z 1500 "$O/$c.png" >/dev/null
  kill "$p"
done
