#!/usr/bin/env bash
# 导出真 magit 的键位 / 菜单 / 画面 / 每条命令发的 git,写进 src/main/magit/{golden,oracle}。约一分钟。
# 键位和菜单变了的话,跑完再 python3 scripts/magit-oracle/gen-spec.py(读 ORACLE_WORK 默认目录),然后重跑一遍这支。
# EMACS=可执行文件 MAGIT_ELPA=elpa 目录(可省)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; W="${ORACLE_WORK:-$PWD/.selena-out/magit-oracle}"; mkdir -p "$W"
export ORACLE_OUT="$W/out" ORACLE_REPO="$W/fixture/r"
"$HERE/fixture.sh" "$W/fixture"
export GIT_CONFIG_GLOBAL="$W/fixture/gitconfig" GIT_CONFIG_NOSYSTEM=1
"${EMACS:-emacs}" -Q --batch -l "$HERE/dump.el" 2>&1 | tail -3
"${EMACS:-emacs}" -Q --batch -l "$HERE/render.el" 2>&1 | tail -25
GOLD="$HERE/../../src/main/magit"
for f in "$GOLD"/golden/*.txt; do n="$(basename "$f")"; if [ -f "$ORACLE_OUT/$n" ]; then cp "$ORACLE_OUT/$n" "$f"; fi; done
# 四个光标位置各用一份夹具副本:把每条命令真按一遍,记下它要跑的 git 和问的话
for c in status commit file stash; do
  F="$W/fx-$c"; rm -rf "$F"; cp -a "$W/fixture" "$F"
  ORACLE_CTX=$c ORACLE_REPO="$F/r" GIT_CONFIG_GLOBAL="$F/gitconfig" timeout -k 2 100 "${EMACS:-emacs}" -Q --batch -l "$HERE/trace.el" >"$W/trace-$c.log" 2>&1 </dev/null &
done
wait
# 只留「跑了什么 git、问了什么」;Emacs 自己写文件、开 buffer 的动静不要
python3 -I -c 'import json, sys; o, d, w = sys.argv[1:]; r = {}
KEEP = {"complete", "complete-multi", "call", "start", "view", "string", "yn", "dir", "char", "file", "kill-new"}
flat = lambda e: list(e.values()) if isinstance(e, dict) else e
for c in ("status", "commit", "file", "stash"):
    for k, v in json.load(open(f"{o}/trace-{c}.json")).items():
        r[k] = {m: [x["end"], [e for e in map(flat, x["events"]) if e[0] in KEEP]] for m, x in v.items()}
# 录制目录换成固定的假路径:本机家目录不进仓库,换台机器录也不变
open(d, "w").write(json.dumps(r, ensure_ascii=False, indent=0).replace(w, "/tmp/magit-oracle"))' "$ORACLE_OUT" "$GOLD/oracle/trace.json" "$W"
ORACLE_NAV="$GOLD/oracle/nav.json" "${EMACS:-emacs}" -Q --batch -l "$HERE/nav.el" 2>&1 | grep -v 'No cherries' | tail -3
bash "$HERE/states.sh" "$W/fixture" >/dev/null 2>&1
GIT_EDITOR=true ORACLE_STATES="$W/fixture/s" ORACLE_GOLDEN="$GOLD/golden" "${EMACS:-emacs}" -Q --batch -l "$HERE/states.el" 2>&1 | grep ERR || true
# 每张菜单的文字(菜单名从生成的 spec 里取,先跑过 gen-spec.py 才有新菜单)
ORACLE_MENUS=$(grep -oP '^  "\K[a-z-]+(?=": \{)' "$HERE/../../src/shared/magit/spec.gen.ts" | head -53 | paste -sd,) \
  ORACLE_MENUTEXT="$GOLD/oracle/menus.json" ORACLE_STATES="$W/fixture/s" GIT_EDITOR=true \
  "${EMACS:-emacs}" -Q --batch -l "$HERE/menus.el" 2>&1 | grep ERR || true
sed -i -E "s# ~?/[^ ]*/s/# ~/s/#" "$GOLD/golden/repos.txt"
