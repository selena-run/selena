#!/usr/bin/env bash
# 真 Emacs / Spacemacs 这个键是什么、Selena 现在是什么、还差哪些。加键、改键之前先查一下。
#
#   keys.sh 'M-m g S'            查一个键(可以一次给几个)。照 Emacs 写:C-x C-f、M-<left>、s-z、<f3>;`SPC g S`、文档里的 `⌥M g S` 也认
#   keys.sh magit-status         按命令名查它在哪些键上
#   keys.sh                      列出还没说法的差异;整组都没有的并成一行
#   keys.sh --all                全部列出来:一样的、有意不同的(附理由)、还没说法的,一个键一行
#   keys.sh --map dired          只看一张。有:全局 dired special-mode view-mode org-agenda isearch query-replace comint
#
# 查询只要仓库的 node 依赖,不用装 Emacs:裸 Emacs 和 Spacemacs 的键存在 vanilla-keys.json、spacemacs-keys.json,
# Selena 那份每次从源码现算(出厂键位,不看设置里改过的)。
#
# 「有意不同」写在 keys-exempt.mjs,每条带出处原话;两边哪条命令是同一件事写在 keys-same.mjs。
# helm 和 magit 里面的键另有量具:scripts/helm-oracle、scripts/magit-oracle。
#
# ── 重导那两份 json(几秒)──
#
#   EMACS=emacs SPACEMACS_DIR=<Spacemacs 仓库> keys.sh --dump
#
# 什么时候该重导:换了 Emacs 大版本;Spacemacs 拉了新的;往 keymap-vanilla.el 里加了一张图;
# 往 keys-dump.mjs 的 LAYERS 里加了一层。导完看 git diff,只该有键和命令名变动。
# Emacs 以 -Q 启动,不读任何人的配置。Spacemacs 只读不执行,而且只读**官方仓库里也有的那个提交**的 layers/:
# 本地改过的和 private/ 进不来。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
[ "${1:-}" = --dump ] || exec node "$HERE/keys-cli.mjs" "$@"

die() { echo "没有导出,两份 json 都没动:$1" >&2; exit 1; }
EMACS="${EMACS:-emacs}"
command -v "$EMACS" >/dev/null || die "找不到 Emacs(EMACS=$EMACS)。用 EMACS=可执行文件 指一个"
[ -n "${SPACEMACS_DIR:-}" ] || die "没给 SPACEMACS_DIR。它是 Spacemacs 仓库的根,克隆:git clone https://github.com/syl20bnr/spacemacs"
[ -d "$SPACEMACS_DIR/layers/+spacemacs" ] || die "SPACEMACS_DIR=$SPACEMACS_DIR 里没有 layers/+spacemacs,不是 Spacemacs 仓库的根"
sp() { git --no-optional-locks -C "$SPACEMACS_DIR" "$@"; }
COMMIT="$(sp rev-parse HEAD)" || die "SPACEMACS_DIR=$SPACEMACS_DIR 不是 git 仓库,说不清是哪一版"
OFFICIAL=""
for r in $(sp remote); do
  case "$(sp remote get-url "$r")" in *syl20bnr/spacemacs*) [ -z "$(sp for-each-ref --contains "$COMMIT" "refs/remotes/$r")" ] || OFFICIAL=1 ;; esac
done
[ -n "$OFFICIAL" ] || die "Spacemacs 停在提交 $COMMIT 上,官方仓库(syl20bnr/spacemacs)的远端分支里没有它,里面可能有自己改的东西"
DATE="$(sp log -1 --format=%cs "$COMMIT")"

W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
sp archive "$COMMIT" layers | tar -x -C "$W"
LAYERS=() # 不用 mapfile:macOS 自带的 bash 3.2 没有
while IFS= read -r l; do LAYERS+=("$l"); done < <(node "$HERE/keys-dump.mjs" layers)
"$EMACS" -Q --batch -l "$HERE/keymap-vanilla.el" "$W/vanilla.json"
"$EMACS" -Q --batch -l "$HERE/keymap-spacemacs.el" "$W/layers" "$W/spacemacs.json" "${LAYERS[@]}"
# 两份都整理好了再一起换上,免得只换了一半。
node "$HERE/keys-dump.mjs" vanilla "$W/vanilla.json" "$W/v.json"
node "$HERE/keys-dump.mjs" spacemacs "$W/spacemacs.json" "$W/s.json" "$COMMIT" "$DATE"
mv "$W/v.json" "$HERE/vanilla-keys.json"; mv "$W/s.json" "$HERE/spacemacs-keys.json"
