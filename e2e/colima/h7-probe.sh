#!/usr/bin/env bash
# H7 真机验证编排(在 mac 宿主执行):把 `POST /rpc` 那套闸放到真的 colima VM 上跑一遍。
# 判定项在 h7-rpc-probe.mjs 里(A~F 六组);这个脚本只负责「让它有得可打」。
#
# ⚠️ 和 h4g-dispatch.sh 的关键区别:**这台 VM 上可能正跑着人的会话**(8790 那个节点是
#    Selena app 自己拉起来的,沙箱根 selena-node/work)。所以本脚本全程走**第二实例**:
#      端口 8791(不是 8790)· bundle 叫 selena-harness-node-h7probe.cjs(不是 …-node.cjs)
#      沙箱根 selena-node/h7probe-root(不是 work)· 令牌文件 .h7token(不是 .token)
#    杀进程只按 h7probe.cjs 这个文件名匹配 —— **绝不 pkill selena-harness-node.cjs**,
#    那会掐掉人正在用的会话。(而且 pkill -f 的模式会匹配到 ssh 起的那层 bash 自己,
#    所以下面用 pgrep + 排除 $$/$PPID 的写法。)
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

export PATH=/opt/homebrew/bin:$PATH   # 非交互 shell 不 source rc:colima 内部找 limactl 走 PATH

SSH_CONFIG="$HOME/.colima/_lima/colima/ssh.config"
SSH_HOST=lima-colima
VM_DIR=selena-node
BUNDLE_NAME=selena-harness-node-h7probe.cjs      # ← 刻意不同名
BUNDLE="$REPO/dist/harness-node/selena-harness-node.cjs"
LOCAL_PORT=8811
VM_PORT=8811
ROOT_REL=h7probe-root
TOKEN_FILE=.h7token
TEST_TOKEN='selena-h7-real-probe-secret-0123456789abcd'   # 一次性测试密钥(≥32),非真实凭证

SSH_BASE=(-F "$SSH_CONFIG" -o BatchMode=yes -o ControlMaster=no -o ControlPath=none)
sshx() { ssh "${SSH_BASE[@]}" "$SSH_HOST" "$@" < /dev/null; }
say() { echo -e "\n== $* =="; }

# ── 前置体检 ────────────────────────────────────────────────────────────────────
command -v colima >/dev/null 2>&1 || { echo "找不到 colima(PATH?)" >&2; exit 90; }
[ "$(colima status 2>&1 | grep -ci running)" -gt 0 ] || { echo "colima 没在跑" >&2; exit 90; }
[ -f "$SSH_CONFIG" ] || { echo "找不到 ssh 配置:$SSH_CONFIG" >&2; exit 90; }

# mac 侧本地端口必须是空的。这条不是洁癖 —— 第一次跑就栽在这:8791 上蹲着一个跟本项目
# 无关的 `python3 -m http.server`,ssh -L 绑 IPv4 而它绑 IPv6 `*`,ExitOnForwardFailure
# 也没拦住,于是 /health 打到了 Python 的 404 页面、curl 退出码 0 ⇒ 脚本报「health OK」,
# 真正的 RPC 才在远端 refused 成 ECONNRESET。**这就是「最坏的失效不是起不来,是起在了
# 别的地方」的现场。** 宁可在这里硬退,也不要拿一份打给别人的结果当结论。
if lsof -nP -iTCP:"$LOCAL_PORT" -sTCP:LISTEN 2>/dev/null | grep -q LISTEN; then
  echo "本地端口 $LOCAL_PORT 已被占用,换一个端口再跑(下面是占用者):" >&2
  lsof -nP -iTCP:"$LOCAL_PORT" -sTCP:LISTEN >&2
  exit 90
fi

say "[1/6] 构建 bundle(零 electron 体检在脚本内)"
( cd "$REPO" && node scripts/build-harness-node.mjs ) || exit 91

say "[2/6] 推 bundle + 令牌(sha 幂等;令牌走 stdin 不落 argv)"
LOCAL_SHA="$(shasum -a 256 "$BUNDLE" | cut -d' ' -f1)"
VM_SHA="$(sshx 'sha256sum "$HOME"/'"$VM_DIR/$BUNDLE_NAME"' 2>/dev/null | cut -d" " -f1 || true')"
if [ "$VM_SHA" != "$LOCAL_SHA" ]; then
  scp "${SSH_BASE[@]}" "$BUNDLE" "$SSH_HOST:$VM_DIR/$BUNDLE_NAME" || exit 92
  AFTER="$(sshx 'sha256sum "$HOME"/'"$VM_DIR/$BUNDLE_NAME"' | cut -d" " -f1')"
  [ "$AFTER" = "$LOCAL_SHA" ] || { echo "推入后 sha 不符" >&2; exit 92; }
  echo "  ✓ 已推并校验(${LOCAL_SHA:0:16}…)"
else
  echo "  bundle sha 相同,跳过"
fi
printf '%s' "$TEST_TOKEN" | ssh "${SSH_BASE[@]}" "$SSH_HOST" 'umask 077 && cat > "$HOME"/'"$VM_DIR/$TOKEN_FILE" || exit 92

say "[3/6] 铺沙箱内容(每次干净重来;只动 $ROOT_REL,不碰 work/)"
sshx 'set -e
R="$HOME"/'"$VM_DIR/$ROOT_REL"'
case "$R" in */'"$ROOT_REL"') ;; *) echo "根路径不对,拒绝删除:$R" >&2; exit 1;; esac
rm -rf "$R" "$R"-evil
mkdir -p "$R"/proj/sub "$R"-evil "$R"/bigrepo
cd "$R"/proj
printf "hello from vm\n" > a.txt
printf "export const x = 1\n" > b.ts
printf "deep\n" > sub/c.txt
printf "#!/bin/sh\necho hi\n" > run.sh && chmod 755 run.sh
printf "not exec\n" > plain.txt && chmod 644 plain.txt
ln -sfn "$HOME"/selena-node escape          # 软链穿越用:指到沙箱根**外**
printf "TOP SECRET OUTSIDE ROOT\n" > "$HOME"/selena-node/outside-secret.txt
printf "decoy\n" > "$R"-evil/decoy.txt      # 前缀误判用:<root>-evil 与 <root> 共前缀
export PATH="$HOME"/node/bin:"$PATH"
git init -q
git config user.email h7@probe.invalid && git config user.name "H7 Probe"
git add -A && git -c user.email=h7@probe.invalid -c user.name="H7 Probe" commit -qm base
echo "  ✓ proj 就位($(ls -1 | wc -l | tr -d " ") 项,git $(git rev-parse --short HEAD))"' || exit 93

# 时延测量对象:把仓库的 src/ 推进 bigrepo(真实规模的源码树,不是三个玩具文件)
say "[3b/6] 推 src/ 进 bigrepo(fs.search / listAll 的量在这上面测才有意义)"
# 两个开关都要,它们管的不是一回事:
#  · --no-xattrs   —— 不塞 com.apple.provenance,否则 GNU tar 每个文件刷一行 warning(实测约 1500 行);
#  · COPYFILE_DISABLE=1 —— 不生成 AppleDouble 的 `._xxx` 伴随文件。**这条直接关系到时延数字**:
#    不带它时 VM 里落了 1946 个 `._*` 垃圾 + 1929 个真文件 = 3875,一眼看去像个"3877 文件的仓",
#    可 `._*` 是点开头的、索引和搜索全跳过 —— 报出来的"3877 文件仓搜了 15ms"是虚的。
COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$REPO" src | ssh "${SSH_BASE[@]}" "$SSH_HOST" 'tar -xf - -C "$HOME"/'"$VM_DIR/$ROOT_REL"'/bigrepo 2>/dev/null' || exit 93
sshx 'find "$HOME"/'"$VM_DIR/$ROOT_REL"'/bigrepo -type f | wc -l | sed "s/^/  bigrepo 文件数: /"'

# ── 清掉上一轮残留的**第二实例**(只按 h7probe.cjs 匹配)────────────────────────
sshx 'for p in $(pgrep -f "h7probe\.cjs" 2>/dev/null); do
        [ "$p" = "$$" ] && continue
        [ "$p" = "$PPID" ] && continue
        kill "$p" 2>/dev/null
      done; sleep 0.5; true'

# ── 起 ssh 子进程:隧道 + 前台 node(= colima-node.ts 的真机承载形态)───────────
# 这一轮的身份牌:节点会在 /health 里原样回出来,下面拿它认「应答的是不是我起的那个」。
# 沙箱根不够用 —— 同一个 h7probe-root 的两个实例,cwdRoot 一模一样。
PROBE_INSTANCE="h7probe-$$-$(date +%s)"
REMOTE_CMD='cd "$HOME"/'"$VM_DIR"' && PATH="$HOME"/node/bin:"$PATH" SELENA_NODE_TOKEN="$(cat '"$TOKEN_FILE"')" SELENA_NODE_HOST=127.0.0.1 SELENA_NODE_PORT='"$VM_PORT"' SELENA_NODE_CWD_ROOT="$HOME"/'"$VM_DIR/$ROOT_REL"' SELENA_NODE_INSTANCE_ID='"$PROBE_INSTANCE"' exec node '"$BUNDLE_NAME"

say "[4/6] 起 ssh 子进程(隧道 -L ${LOCAL_PORT}:127.0.0.1:${VM_PORT} + 前台 node)"
# -tt 强制 PTY:杀 mac 侧 ssh 时远端 node 才收得到 SIGHUP(没它会留孤儿,实测)
ssh "${SSH_BASE[@]}" -tt \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -L "${LOCAL_PORT}:127.0.0.1:${VM_PORT}" \
  "$SSH_HOST" "$REMOTE_CMD" > "$HERE/h7-tunnel.log" 2>&1 &
SSH_PID=$!
echo "  ssh 子进程 pid=$SSH_PID(日志 $HERE/h7-tunnel.log)"

cleanup() {
  say "[6/6] 收尾:杀隧道 → 验 VM 内 h7probe 节点随 SIGHUP 退出(**不碰 8790 那个**)"
  kill "$SSH_PID" 2>/dev/null || true
  sleep 1.5
  kill -0 "$SSH_PID" 2>/dev/null && kill -9 "$SSH_PID" 2>/dev/null
  local mine theirs
  mine="$(sshx 'pgrep -f "h7probe\.cjs" 2>/dev/null | wc -l | tr -d " "' 2>/dev/null || echo '?')"
  theirs="$(sshx 'pgrep -fc "selena-harness-node\.cjs" 2>/dev/null || echo 0' 2>/dev/null || echo '?')"
  # ssh 那层 bash 自己的命令行含 h7probe.cjs,pgrep 会数到它 —— ≤1 就算干净
  if [ "$mine" = "0" ] || [ "$mine" = "1" ]; then echo "  ✓ 第二实例已随 SIGHUP 退出(残留计数 $mine)"
  else echo "  ✗ VM 内还剩 $mine 个 h7probe 节点" >&2; fi
  echo "  · 8790 那个(人的会话)还在:$theirs 个 —— 应当 ≥1,我们没碰它"
}
trap cleanup EXIT

VM_HOME="$(sshx 'echo "$HOME"' | tr -d '\r')"
EXPECT_ROOT="$VM_HOME/$VM_DIR/$ROOT_REL"

say "[5/6] 等隧道口 /health 就绪(**校验正文**,不是只看退出码)"
# 判据必须是「正文里的 instanceId 正好是这一轮发的那张牌」。两道都不够,得逐级收紧:
#   · 只看 curl 退出码 → 端口上任何一个会回 HTTP 的东西都能让它 exit 0(见端口体检那段注释)
#   · 只看 cwdRoot     → 同一个 h7probe-root 的**两个实例**长得一模一样,照样分不出来。
#     产品代码上同一个洞(推演,未观察到实例):本地口被上一条没死透的 ssh 占着 ⇒ 新 ssh 因
#     ExitOnForwardFailure 立刻退,而 health 打到的是旧那条隧道 ⇒ 200,控制面拿着旧代码跑,
#     一切看起来正常(见 colima-node.ts 的 imposter)。探针这边尤其容易撞上:反复跑同一个脚本。
HEALTH=NO
for i in $(seq 1 24); do
  BODY="$(curl -s --max-time 2 "http://127.0.0.1:${LOCAL_PORT}/health" 2>/dev/null || true)"
  case "$BODY" in
    *"\"instanceId\":\"$PROBE_INSTANCE\""*)
      HEALTH=OK; echo "  health OK(第 ${i} 次 ×0.5s):$BODY"; break;;
    *cwdRoot*)
      echo "  ✗ 端口上是个 harness 节点,但不是这一轮起的那个:$BODY" >&2
      echo "    期望 instanceId=$PROBE_INSTANCE / cwdRoot=$EXPECT_ROOT" >&2
      echo "    先查 mac:lsof -nP -iTCP:${LOCAL_PORT} -sTCP:LISTEN(上一轮的隧道 ssh 没死透?)" >&2
      echo "    再查 VM:colima ssh -- pgrep -af 'node ${BUNDLE_NAME}'(孤儿还占着 ${VM_PORT}?)" >&2
      echo "    也可能只是 bundle 是不带 instanceId 的旧版本。拒绝继续。" >&2
      exit 94;;
    ?*)
      echo "  ✗ 端口 ${LOCAL_PORT} 上有东西在应答,但它不是 harness 节点。前 200 字:" >&2
      printf '    %.200s\n' "$BODY" >&2; exit 94;;
  esac
  sleep 0.5
done
[ "$HEALTH" = OK ] || { echo "  health 未就绪。tunnel.log:" >&2; cat "$HERE/h7-tunnel.log" >&2; exit 94; }

RPC_URL="http://127.0.0.1:${LOCAL_PORT}/rpc" \
SELENA_NODE_TOKEN="$TEST_TOKEN" \
VM_ROOT="$EXPECT_ROOT" \
VM_HOME="$VM_HOME" \
node "$HERE/h7-rpc-probe.mjs"
PROBE_RC=$?

# ── 第七组:让**控制面自己的解析代码**也上一次真隧道 ──────────────────────────────
# 上面 60 条打的是节点的 /rpc,验的是节点侧;而 `remote-fs.ts` 的 COERCE 表在单测里对着的是
# **手写的假回包**。两者之间差着一整类 bug:节点少回一格、数字变字符串 —— 假数据那份照样
# 全绿,真机上却条条走进「回包形状不对,当作读不到」⇒ 文件树一片空白。这一组就补那条缝。
say "[5b/6] 控制面 remote-fs × 真节点(COERCE 认不认真实回包)"
(
  cd "$REPO" && H7_LIVE_RPC_URL="http://127.0.0.1:${LOCAL_PORT}/rpc" H7_LIVE_TOKEN="$TEST_TOKEN" \
    H7_LIVE_ROOT="$EXPECT_ROOT" npx vitest run src/main/harness/remote-fs.live.test.ts
)
LIVE_RC=$?

echo
if [ "$PROBE_RC" -eq 0 ] && [ "$LIVE_RC" -eq 0 ]; then
  echo "H7 真机验证:节点侧 ✅ + 控制面解析 ✅"
  exit 0
fi
echo "H7 真机验证失败:节点侧 rc=$PROBE_RC,控制面解析 rc=$LIVE_RC" >&2
exit 1
