#!/usr/bin/env bash
# 导出真 helm 的键位 / 动作 / 逐键画面。
# EMACS=可执行文件  HELM_ELPA=elpa 目录(只读)  ONLY=场景,场景(可选)
# 只抄 .el 再用手头这版 Emacs 编译:别的版本编译出来的 .elc 读不了。编译结果按包版本缓存。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; W="${ORACLE_WORK:-$PWD/.selena-out/helm-oracle}"; mkdir -p "$W"
read -ra E <<<"${EMACS:-emacs}"
dirs=()
for p in 'helm-[0-9]*' 'helm-core-*' 'helm-swoop-*' 'helm-ag-[0-9]*' 'helm-projectile-*' 'projectile-*[0-9]' 'async-*' 'wfnames-*' 'popup-*'; do
  for d in "$HELM_ELPA"/$p; do [ -d "$d" ] && dirs+=("$d"); done
done
stamp="$(printf '%s\n' "${dirs[@]}")"
if [ "$(cat "$W/el.stamp" 2>/dev/null)" != "$stamp" ]; then
  rm -rf "$W/el"; mkdir -p "$W/el"; L=()
  for d in "${dirs[@]}"; do n="$W/el/$(basename "$d")"; mkdir -p "$n"; cp "$d"/*.el "$n/"; L+=(-L "$n"); done
  "${E[@]}" -Q --batch "${L[@]}" -f batch-byte-compile $(ls "$W"/el/*/*.el | grep -v -e '-autoloads.el' -e '-pkg.el') >"$W/compile.log" 2>&1 || true
  printf '%s\n' "$stamp" > "$W/el.stamp"
fi
export HELM_ELPA="$W/el" HELM_DUMP="$W/dump.json"
"${E[@]}" -Q --batch -l "$HERE/dump.el" 2>&1 | tail -12
bash "$HERE/fixture.sh" "$W/proj"
python3 -I "$HERE/drive.py" "$W/screens" "$W/proj" "$HERE/scenarios.json" -- "${E[@]}" -Q -nw --eval "(setq native-comp-jit-compilation nil native-comp-deferred-compilation nil inhibit-automatic-native-compilation t)" -l "$HERE/screens.el"
