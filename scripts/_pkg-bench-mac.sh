#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# 量具:在**那台 mac** 上量「打包按钮」(npm run package)这条链路的前后对比。
# ─────────────────────────────────────────────────────────────────────────────
#
# 为什么要有这支脚本而不是一条内联命令:run_on_host 一趟要打断人一次,所以探针、
# 守卫、两个 arm、日志落盘得一次做完;内联写不下,也没法复核。
#
# ⚠️ 它跑在**镜像**里(run_on_host 的工作目录),那是一份一次性副本:
#    · `git stash` / `rm -rf out dist` 都只影响副本,下一趟 refresh 同步会原样覆盖回来。
#    · 产出写 `.selena-out/`(同步的排除项,活得下来),再用 artifacts 取。
#
# ⚠️ 两条硬守卫,宁可不量也不能踩:
#    ① **不跑 --install** —— 那会覆盖 /Applications/Selena.app,把他正在用的那份换成
#       我这棵未提交的树。量时间不需要装。
#    ② **没有 valid codesigning identity 就当场停** —— package.sh 在没证书时会去跑
#       make-signing-cert.sh,那支要他的登录密码。run_on_host 是非交互的,结果不是
#       报错而是**挂住**;而且新证书 = 新的「指定要求」= safeStorage/防火墙/TCC 全部
#       要重授一次(2026-09-16 记过这笔账)。这个代价不能由一次"我想量个数"引发。
#
# A/B 怎么分:
#   AFTER  = 镜像当前这棵树(mermaid/monaco 外部化 + 其余六项优化,都还没提交)
#   BEFORE = `git stash -u` 之后的 HEAD(= 这轮优化全部不在)
# 两个 arm 都先 `git checkout --` 掉**别人**未提交的那两个 lsp 测试文件 —— 它们带着
# TS6133 会让 typecheck 当场红,而那跟本次对比无关(只在镜像上回滚,不碰他的工作区)。

set -uo pipefail

OUT=.selena-out/bench
mkdir -p "$OUT"
LOG="$OUT/pkg-bench.log"
: >"$LOG"
say() { echo "$@" | tee -a "$LOG"; }

# ── 0. 身份戳 ────────────────────────────────────────────────────────────────
# run_on_host 的 sync:reuse 喂过旧代码而输出里看不出来,所以每趟自证身份。
say "===== 身份戳 ====="
say "时间        : $(date '+%F %T %Z')"
say "HEAD        : $(git rev-parse --short HEAD) $(git log -1 --format=%s | cut -c1-60)"
say "未提交文件数: $(git status --porcelain | wc -l | tr -d ' ')"
say "本脚本 sha  : $(shasum -a 256 scripts/_pkg-bench-mac.sh | cut -c1-16)"
say "vendor 配置 : $([ -f vite.vendor.config.ts ] && shasum -a 256 vite.vendor.config.ts | cut -c1-16 || echo '不存在(= BEFORE 态)')"
say "机器        : $(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo ?) / $(sysctl -n hw.ncpu) 核 / $(( $(sysctl -n hw.memsize) / 1073741824 ))GB"

# ── 1. 守卫 ──────────────────────────────────────────────────────────────────
say
say "===== 守卫 ====="
say "--- security find-identity -p codesigning -v ---"
security find-identity -p codesigning -v 2>&1 | tee -a "$LOG"
if ! security find-identity -p codesigning -v 2>/dev/null | grep -qE '^ *1\)'; then
  say
  say "✗ 没有 valid codesigning identity —— 停在这儿,不往下跑。"
  say "  往下跑的话 package.sh 会去 make-signing-cert.sh 现造一张证书,那支要登录密码:"
  say "  非交互下它不会报错,会**挂住**;就算造出来了,新证书 = 新的指定要求 ="
  say "  safeStorage 授权 / 防火墙 / TCC 全部要重授一次。这个代价不该由一次计时引发。"
  exit 3
fi
say "node $(node -v) / npm $(npm -v)"
[ -d node_modules ] || { say "✗ 镜像里没有 node_modules —— 先在那台 mac 上 npm ci,这支脚本不替你装(装一趟的时间会污染读数)"; exit 4; }
say "/Applications/Selena.app : $(stat -f '%Sm' /Applications/Selena.app 2>/dev/null || echo '没装')  ← 本脚本**不会**动它(不跑 --install)"

# ── 2. 中和掉**别人**未提交的那两个 lsp 测试改动 ─────────────────────────────
# 它们带着 TS6133/TS6196,会让 build-if-stale 那一步的 typecheck 当场红,而那跟本次
# 对比毫无关系。两个 arm 都在最前面中和一次,所以是公平的。
#
# ⚠️ 用补丁而不是 `git checkout --`:镜像里**没有 .git**(实测,2026-10-22 第一趟就栽在
#    这儿 —— "fatal: not a git repository")。补丁是我在沙箱那边用 `git diff HEAD` 生成、
#    随代码同步过来的,所以和这棵树天然一致。
apply_rev() { # 反向打一个补丁;git apply 在非仓库目录里也能用,不行就退回 patch(1)
  git apply -R "$1" 2>/dev/null || patch -p1 -R -s <"$1"
}
if [ -f scripts/_others.patch ]; then
  apply_rev scripts/_others.patch && say "(镜像)已中和别人未提交的 lsp 测试改动" \
    || say "⚠️ 中和别人的改动失败 —— typecheck 可能会红在跟本次无关的地方"
fi

# ── 3. 一趟计时 ──────────────────────────────────────────────────────────────
# 逐行打时间戳,这样能从 package.sh 自己的 `==>` 分段里切出每一段的耗时,
# 而不是只拿到一个总数 —— 总数说明不了"省下来的是哪一段"。
run_once() {
  # ⚠️ 一行一个 local。`local a=$1 b="$a"` 在 set -u 下会当场炸 —— bash 先把整条命令的
  #    词展开做完,才去执行 local,所以同一行里后面那个看不到前面刚赋的值(2026-10-22 踩过)。
  local arm=$1
  local mode=$2
  local what=${3:-pkg}
  local stamped="$OUT/$arm-$what-$mode.stamped"
  case "$mode" in
    # ⚠️ `*.tsbuildinfo` 必须一起删。typecheck 是 `--incremental` 的,buildinfo 落在仓库根、
    #    又不进 git(所以同步不带过来)。不删的话:**先跑的那个 arm 吃全量 typecheck、后跑的
    #    吃热缓存**,量出来的差是 tsc 的缓存不是代码的差 —— 2026-10-22 第一趟就这么被坑了
    #    (11.6s vs 2.6s,把 AFTER 的冷启动凭空抬了 9 秒)。
    cold) rm -rf out dist .selena-out/vendor-renderer .selena-out/vendor-renderer-stamp.json; rm -f ./*.tsbuildinfo ;;
    # 最常见的那个场景:改了一个 renderer 源文件就去点打包。
    # ⚠️ 必须真改内容,不能 `touch` —— 判据用的是内容指纹,刻意不含 mtime
    #    (rsync / npm ci 都会重置 mtime,含进去等于每次都脏)。
    warm) printf '\n// _pkg-bench-mac 改一行,制造 renderer 脏 (%s)\n' "$(date +%s)" >>src/renderer/src/App.tsx ;;
  esac
  local t0 t1 rc secs
  t0=$(perl -e 'print time')
  # ⚠️ 逐行打时间戳必须用**一个**常驻进程(perl -n),不能每行 fork 一次 date/python ——
  #    几百行输出就是几百次 fork,那笔开销会直接混进被测的读数里。
  if [ "$what" = pkg ]; then
    npm run package 2>&1 | perl -ne 'use Time::HiRes qw(time); printf "%.2f\t%s", time, $_' >"$stamped"
  else
    npm run ios:device:install 2>&1 | perl -ne 'use Time::HiRes qw(time); printf "%.2f\t%s", time, $_' >"$stamped"
  fi
  rc=${PIPESTATUS[0]}
  t1=$(perl -e 'print time')
  secs=$((t1 - t0))
  say "▣ [$arm/$what/$mode] exit=$rc  总耗时 ${secs}s"
  # 把 package.sh 自己的 `==>` 分段标记连同"到下一个标记"的间隔打出来 ——
  # 只有一个总数的话,说不出省下来的是哪一段。
  awk -F'\t' '/==>/ { if (n) printf "    %7.1fs  %s\n", $1-pt, substr(pl,1,88); pt=$1; pl=$2; n=1 }
              END   { if (n) printf "    %7s   %s\n", "?", substr(pl,1,88) }' "$stamped" | tee -a "$LOG"
  echo "$arm	$what	$mode	$rc	$secs" >>"$OUT/summary.tsv"
}

# 一个 arm 要量的全部东西。两个 arm 各调一次,顺序一致 —— 顺序不一致的话
# 磁盘缓存/Xcode DerivedData 的冷热差会被读成代码的差(同族的坑我踩过:probe-ab-sweep-order-effect)。
measure_arm() {
  local arm=$1
  run_once "$arm" cold pkg   # 全新 clone:out/ dist/ vendor 缓存 tsbuildinfo 全没有
  run_once "$arm" hot  pkg   # 什么都没改,又点了一次
  run_once "$arm" warm pkg   # ★ 最常见:改了一个 renderer 源文件就去点打包
  if [ "${SELENA_BENCH_IOS:-0}" = 1 ] && [ -n "$IOS_UDID" ]; then
    run_once "$arm" cold ios
    run_once "$arm" hot  ios
  fi
}

# ── 3.5 iOS 真机在不在 ───────────────────────────────────────────────────────
# 判据照抄 ios-device-install.sh:physical 且非 unavailable(模拟器是 Reality=simulated,
# 正常连着的真机状态常是 "available (paired)" 而不是 "connected")。
IOS_UDID="$(xcrun devicectl list devices 2>/dev/null \
  | awk '/physical/ && !/unavailable/ { print $(NF-1); exit }')"
say
if [ "${SELENA_BENCH_IOS:-0}" != 1 ]; then
  say "iOS 那条:没开(SELENA_BENCH_IOS≠1),只量打包按钮"
elif [ -n "$IOS_UDID" ]; then
  say "iOS 真机:$IOS_UDID —— 会跑 npm run ios:device:install(**会往你手机上装并启动**一次)"
else
  say "iOS 真机:没连 —— iOS 那条跳过(xcrun devicectl list devices 里没有可用的 physical 设备)"
fi

: >"$OUT/summary.tsv"

# ⚠️ AFTER 先跑、BEFORE 后跑,顺序是故意的:
#   · 镜像没有 .git,"回到 HEAD" 只能靠反向打补丁 + 删掉新增文件,这是**单向**的
#     (删掉就回不来了)。先量 AFTER 就不需要还原 —— 镜像本来就是一次性的。
#   · 这个顺序对我**不利**,所以结论是保守的:第二个 arm(BEFORE)能吃到第一个 arm
#     捂热的 electron-builder 缓存 / 磁盘 cache,也就是说真实差距只会比量出来的更大。
say
say "===== AFTER(当前这棵树:七项优化 + vendor 外部化)====="
say "(身份复核:vite.vendor.config.ts sha $(shasum -a 256 vite.vendor.config.ts | cut -c1-16))"
measure_arm after

say
say "===== 转成 BEFORE(反向打补丁 + 删掉本轮新增的文件)====="
if [ ! -f scripts/_before.patch ]; then
  say "⚠️ scripts/_before.patch 不在 —— BEFORE 这个 arm 跳过,上面只有绝对值没有对比"
else
  apply_rev scripts/_before.patch && say "已反向打上 _before.patch(package.json / package.sh / build-widget.sh / build-targets.mjs / vite-build.mjs / electron.vite.config.ts)" \
    || { say "⚠️ 反向打补丁失败 —— BEFORE arm 作废"; exit 5; }
  rm -rf vite.vendor.config.ts scripts/vendor-renderer.mjs scripts/vendor-renderer.test.mjs \
         scripts/out-signature.mjs scripts/ios-content-if-stale.mjs scripts/ios-content-if-stale.test.mjs \
         scripts/vite-build.test.mjs src/renderer/vendor
  say "已删掉本轮新增的 vendor 那一套"
  # 自证真的退回去了:这几条是 BEFORE 必须成立的事实,不成立就说明补丁没打干净。
  say "  复核 · vite.vendor.config.ts 还在吗: $([ -e vite.vendor.config.ts ] && echo '⚠️ 还在' || echo '✓ 没了')"
  say "  复核 · package.json 的 gen:ios : $(node -p "require('./package.json').scripts['gen:ios']" 2>/dev/null | cut -c1-120)"
  say "  复核 · electron.vite.config.ts 里还有没有 manualChunks: $(grep -c manualChunks electron.vite.config.ts) 处(BEFORE 应 >0)"
  say
  say "===== BEFORE(= HEAD,这轮优化全部不在)====="
  measure_arm before
fi

say
say "===== 汇总(arm / 什么 / 冷热 / exit / 总秒数)====="
column -t <"$OUT/summary.tsv" | tee -a "$LOG"
