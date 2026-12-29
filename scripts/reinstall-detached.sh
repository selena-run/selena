#!/usr/bin/env bash
# 在 **Selena 自己的宿主执行通道里** 重装 Selena —— 坐在自己要锯的那根树枝上。
#
#   bash scripts/reinstall-detached.sh          # 单测 + 打包 + 装进 /Applications + 拉起来
#   bash scripts/reinstall-detached.sh --no-build   # out/ 已最新时跳过 typecheck+vite
#   bash scripts/reinstall-detached.sh --no-test    # 跳过单测闸(自己清楚在干什么时)
#
# ── 为什么不能直接 `npm run package:install` ────────────────────────────────────
#   那条命令自己会 `osascript quit app "Selena"`。而这条命令**是 Selena 派出来的**
#   (宿主执行通道的 MCP server 就在 Selena 主进程里)。Selena 一退:
#     · 通道断 —— 无所谓,预期之内;
#     · 但派出来的这个 shell 也可能跟着被收走 —— **那就永远走不到最后那句 `open -a`**,
#       结果是「装是装上了,但 app 没起来」,而这时已经没有通道可以补救了。
#   所以这一层做两件事:①**真脱开**;② 收尾**无条件**把 Selena 拉起来。
#
# ── ⚠️ `nohup ... &` 不算脱开(2026-08-29 实测栽在这儿)────────────────────────
#   第一版用的是 `nohup bash "$0" &` + 先睡 8s。结果:日志**只写出第一行**,后台那个进程
#   在睡觉的时候就没了 —— `nohup` 只挡 `SIGHUP`,**挡不住进程组信号**,host-exec 那条命令
#   一结束整组被清理,连 `trap EXIT` 都没机会跑(对 SIGKILL 无效)。
#   现在改用 `launchctl submit`:launchd 直接 fork/exec,和 host-exec 的进程树**没有关系**。
#
# ── ⚠️ launchd 的 PATH 很窄 ────────────────────────────────────────────────────
#   `/usr/bin:/bin:/usr/sbin:/sbin` —— **npm / node 不在里面**,直接跑 package.sh 会
#   报 `npm: command not found`。所以在第一层(还在正常环境里)把当时的 `PATH` 原样带过去。
#   (2026-08-30 实测确认过这两条:worker 的 `ppid=1`,而且它那儿 `command -v npm` 是空的。)
#
# ── ⚠️ launchd 会把退出的任务**再拉起来** ──────────────────────────────────────
#   同一次实测里,worker 一退出,launchd 立刻又起了一个。搁在这个脚本上就是灾难:
#   反复打包、反复 quit + open Selena,停不下来。所以收尾必须**把自己从 launchd 摘掉**
#   (`launchctl remove`),而且要放在 `trap` 里 —— 失败退出的那条路同样会被重拉。
#
# ── ⚠️ 派出去之后**不要再调 run_on_host**(2026-09-04 想明白的)────────────────────
#   经宿主执行通道发起时,这个脚本的 `ROOT` 是那台 mac 上的**验证镜像**(`$(dirname $0)/..`),
#   而通道**每次调用前都会 `rsync --delete` 重刷那份镜像**。worker 还在里面 npm test /
#   打包的时候再调一次 run_on_host —— 哪怕只是 `tail 一下日志` —— 就是把它脚下的树抽走。
#   表现会是打包中途各种匪夷所思的 ENOENT,而日志里看不出是被外人删的。
#   要看进度,等它自己跑完(quit + 重启 Selena 就是完成信号),再去读 `~/selena-reinstall.log`。
#
# ── 判据:成功与否只能看日志 ────────────────────────────────────────────────────
#   会话必然断,所以过程没人看得见。全程写进 `~/selena-reinstall.log`,
#   里面有时间戳、每一步的结果、以及最后 `/Applications/Selena.app` 的构建时间 ——
#   重启之后拿那个时间戳和「开跑时间」比,就知道这一轮到底装没装上。
set -uo pipefail

LOG="$HOME/selena-reinstall.log"
APP="/Applications/Selena.app"
# ⚠️ package.sh 的 --install 把旧 app 暂存在这里。**两个脚本共享这个字面量**,改一处要改两处。
# 这边只用它兜一种中间态:package.sh 跑到一半被打断(launchd 收人、机器睡了),留下
# 「$APP 没了、$PREV 还在」—— 那时它自己的 rollback 没机会跑,只能由收尾这一层搬回来。
PREV="$APP.prev"
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.selena.reinstall"
# 干活前先睡一会儿,让**派出这条命令的那次 host-exec 先正常返回** —— 不然 quit 发生在
# 调用方还挂着的时候,那一端会看到通道莫名其妙断掉。launchd 那边已经彻底脱开了,
# 所以这几秒纯粹是给调用方留的体面,不是脱离机制的一部分。
DETACH_WAIT=5

# ── 第一层:把自己交给 launchd ─────────────────────────────────────────────────
# `--worker` = "我已经是脱开的那一份了",防止无限套娃。
if [ "${1:-}" != "--worker" ]; then
  : > "$LOG"
  echo "[$(date '+%F %T')] 交给 launchd(label=$LABEL),${DETACH_WAIT}s 后开工;这一端立刻返回" >> "$LOG"
  # 同名任务可能还挂着(上一轮跑过),先摘掉再提交 —— 不摘的话 submit 会报 already loaded。
  launchctl remove "$LABEL" 2>/dev/null || true
  # PATH 原样带过去(见文件头那段 ⚠️)。用 `bash -c` 而不是直接 `-- bash script`,
  # 就是为了有地方 export 它。
  launchctl submit -l "$LABEL" -- /bin/bash -c "export PATH=$(printf %q "$PATH"); exec /bin/bash $(printf %q "$SELF") --worker $*"
  rc=$?
  if [ "$rc" != 0 ]; then
    echo "launchctl submit 失败(退出码 $rc)—— 没派出去,什么都没做。" | tee -a "$LOG"
    exit "$rc"
  fi
  echo "已交给 launchd(label=$LABEL)。日志:$LOG"
  echo "这条命令到此结束 —— 下面的活在 launchd 名下跑,和这条通道再无关系。"
  exit 0
fi
shift  # 吃掉 --worker,剩下的原样转给 package.sh

# launchd 起来的进程 stdout/stderr 没有归宿,自己接到日志上。
exec >> "$LOG" 2>&1

# ── 第二层:真正干活的那一份 ────────────────────────────────────────────────────
say() { echo "[$(date '+%F %T')] $*"; }

# 无论中间怎么失败,**最后一定尝试把 Selena 拉起来**。
# 这是这个脚本存在的全部意义:失败可以接受,"装完没起来又没通道补救"不可以。
#
# ⚠️ 2026-09-04 曾经在这里加过一段"首启自检"(面包屑文件 + SecurityAgent 进程,判这一轮
#    弹没弹钥匙串框)。已删:`secret-box.ts` 里回落给 `safeStorage` 的那套过渡逻辑本身被
#    拆掉了(单机应用,迁移只发生一次,已经完成并验证过),往后**没有任何代码路径会再调用
#    safeStorage**,面包屑文件永远不会再被写——留着这段自检等于每次重装都去读一个保证不
#    存在的文件,拿一个恒真但没有信息量的"✓"当结论,比不检查更容易让人误信。
finish() {
  local code=$?
  say "收尾:确认 Selena 起着"
  if pgrep -f "$APP/Contents/MacOS/Selena" >/dev/null 2>&1; then
    say "  已经在跑了"
  elif [ -d "$APP" ]; then
    # `open -a` 走 LaunchServices —— 新进程不挂在这条 shell 底下,这条退了它照样活。
    open -a "$APP" && say "  已拉起" || say "  ⚠️ 拉不起来,手动开一下 $APP"
  elif [ -d "$PREV" ]; then
    # 兜底(2026-09-04 加):$APP 没了但暂存还在 = package.sh 在 mv 之后、验起之前被打断。
    # 它自己的 rollback 没机会跑,这里补上 —— 这一层的全部意义就是「不能没有 Selena」。
    say "  ⚠️ $APP 不存在,但 $PREV 还在 —— 判定为装到一半被打断,把上一版搬回来"
    mv "$PREV" "$APP" && say "    搬回来了" || say "    ⚠️ 搬不动,手动 mv $PREV $APP"
    open -a "$APP" && say "    已拉起(跑的是**上一版**,这一轮的改动没进去)" \
      || say "    ⚠️ 拉不起来,手动开一下 $APP"
  else
    say "  ⚠️ $APP 和 $PREV 都不存在 —— 这一轮没装成,旧的也没了,手动查上面的日志"
  fi
  say "结束(退出码 $code)"
  # ⚠️ 最后一件事:把自己从 launchd 摘掉,否则它会把这个脚本再拉起来跑一遍(见文件头)。
  # 放在所有日志都写完之后 —— remove 会给当前进程发 SIGTERM,后面的语句不保证跑得到。
  launchctl remove "$LABEL" 2>/dev/null || true
}
trap finish EXIT

say "开工。等 ${DETACH_WAIT}s 让派我出来的那次调用先返回"
sleep "$DETACH_WAIT"

say "记录一下动手前的状态"
[ -d "$APP" ] && say "  旧 app 构建时间:$(stat -f '%Sm' "$APP/Contents/MacOS/Selena" 2>/dev/null)"

cd "$ROOT" || { say "进不去 $ROOT"; exit 1; }
say "cd $ROOT"

# ── 摘出只属于这一层的开关,其余原样转给 package.sh(它不认 --no-test,会 exit 2)────────
# ⚠️ `${ARGS[@]+"${ARGS[@]}"}` 这个别扭写法不能简化成 `"${ARGS[@]}"`:launchd 那条命令里
#    写死的是 **/bin/bash**,macOS 自带的是 3.2 —— 3.2 在 `set -u` 下展开**空数组**会报
#    unbound variable。而"不带任何额外参数"恰恰是最常见的调用形态。
DO_TEST=1
ARGS=()
for a in "$@"; do
  case "$a" in
    --no-test) DO_TEST=0 ;;
    *) ARGS+=("$a") ;;
  esac
done

# ── 代码溯源:这个 app 到底是从哪份代码打的 ────────────────────────────────────────
# 会话必然断,过程没人看得见,所以这条只能靠日志回答。而且这台 VM 上常年有好几路 agent
# 挂在同一个工作区,rsync 拉过来的是**那一瞬间的混合态** —— 不记下来,事后无法归因。
say "代码溯源"
# ⚠️ 先问"这儿到底是不是 git 仓库",别直接跑 git(2026-09-04 踩到,而且踩得很难看)。
#    经宿主执行通道跑时 cwd 是 rsync 过去的**裸树**,里面没有 `.git`。原先这里所有 git
#    都静默失败,`git status --porcelain` 给出**空串**,于是日志上写下一句「工作区干净」——
#    那是**假话**。比不记录糟得多:事后读日志的人会以为装的是干净的 HEAD,而真相是根本不知道。
if ! git rev-parse --git-dir >/dev/null 2>&1; then
  say "  ⚠️ 这里不是 git 仓库($(pwd))—— **取不到任何代码溯源**。"
  say "     经宿主执行通道跑的话这是预期内的(那份镜像是 rsync 过去的裸树);"
  say "     这一轮装进去的到底是哪份代码,只能回发起端去对。"
else
  say "  HEAD:$(git rev-parse --short HEAD) $(git log -1 --format=%s)"
  dirty="$(git status --porcelain)"
  if [ -n "$dirty" ]; then
    say "  ⚠️ 工作区不干净 —— 下面这些**未提交**改动会被一起打进这个 app:"
    echo "$dirty" | sed 's/^/        /'
  else
    say "  工作区干净"
  fi
fi

# ── 单测闸 ────────────────────────────────────────────────────────────────────
# package.sh 里的 `npm run build` 只含 typecheck,vitest 和 e2e 都不在那条链上 ——
# 也就是说"类型对但功能坏"的版本会被原样装进 /Applications。加这一闸拦住它。
# e2e **刻意不放进来**:它要真窗口,而这时正准备 `quit app "Selena"`,两件事会打架。
# 要跑 e2e 就在发起重装**之前**单独跑一趟(普通的 run_on_host 就行)。
if [ "$DO_TEST" = 1 ]; then
  say "跑 npm test(单测闸)"
  npm test
  trc=$?
  say "npm test 退出码 $trc"
  if [ "$trc" != 0 ]; then
    say "!!! 单测红,不装了 —— $APP 一个字节都没动,现在跑着的还是老那份。"
    exit "$trc"
  fi
else
  say "跳过单测闸(--no-test)"
fi

say "跑 scripts/package.sh --install ${ARGS[*]:-}"
bash scripts/package.sh --install ${ARGS[@]+"${ARGS[@]}"}
rc=$?
say "package.sh 退出码 $rc"

if [ "$rc" = 0 ] && [ -d "$APP" ]; then
  say "新 app 构建时间:$(stat -f '%Sm' "$APP/Contents/MacOS/Selena" 2>/dev/null)"
fi
exit "$rc"
