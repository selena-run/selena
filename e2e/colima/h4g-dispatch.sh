#!/usr/bin/env bash
# H4g 端到端(在 mac 宿主执行):证明**真机形态**下,控制面经 SSH 子进程隧道把一轮 agent 派进 colima。
#
# 和 H4e 的根本区别 —— 承载在哪:
#   · H4e:e2e-client.mjs 跑在 **VM 内**,连 VM-local 的 ws,节点绑 0.0.0.0,不涉隧道。
#     证的是「执行节点 + 权限回控制面」这套**协议**。
#   · H4g:mac 起一条**长驻 ssh 子进程** = `-L` 隧道 + 前台 node;节点只绑 VM 的 127.0.0.1;
#     e2e-client.mjs 跑在 **mac**,打隧道口 ws://127.0.0.1:8790。证的是 colima-node.ts 那条
#     **真机承载**:mac 控制面 → ssh 隧道 → VM 节点 → 真 claude 回合 → 权限回 mac → 放行 → 文件落 VM,
#     以及杀子进程时 VM 内 node 收 SIGHUP 干净退出、不留孤儿。
#
# ⚠️ 下面的 ssh 参数与远端启动命令**逐字对齐** src/main/harness/colima-node.ts 的
#    buildTunnelSshArgs / buildRemoteNodeCommand —— 改一处两处都要改(单测 colima-node.test.ts 锁了 TS 侧)。
#    唯一差异:令牌。真机走 safeStorage(harness-secrets.ts,另有单测);本脚本用固定测试令牌,专测承载。
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

SSH_CONFIG="$HOME/.colima/_lima/colima/ssh.config"   # colima 生成;路径稳定,内容随重启更新(端口不用自己解析)
SSH_HOST=lima-colima
VM_DIR=selena-node                                    # 相对远端 $HOME
BUNDLE_NAME=selena-harness-node.cjs
BUNDLE="$REPO/dist/harness-node/$BUNDLE_NAME"
LOCAL_PORT=8790
VM_PORT=8790
TEST_TOKEN='selena-h4g-e2e-shared-secret-0123456789abcd'   # 一次性测试共享密钥(≥32 字符),非真实凭证
# 这一轮的身份牌:/health 会原样回出来。用它才分得清「隧道通了」和「隧道通到了**这一轮**起的那个
# 节点」—— mac 的 8790 还被上一条没死透的 ssh 占着时,新 ssh 因 ExitOnForwardFailure 立刻退,而
# health 打的 127.0.0.1:8790 走的是**旧**隧道,200 照样返回(= colima-node.ts pollHealth 的 expectInstanceId)。
INSTANCE_ID="h4g-$$"

# 一次性 ssh 命令的基础参数(独立连接,不挂 colima 共享 master)= colima-node.ts baseSshArgs
# 不带 `-A`:那是 harness.git.mode === 'agent' 才加的位(§3.3.1),本脚本不测 VM 里的 git。
SSH_BASE=(-F "$SSH_CONFIG" -o BatchMode=yes -o ControlMaster=no -o ControlPath=none)

say() { echo -e "\n== $* =="; }

# ── 前置体检 ────────────────────────────────────────────────────────────────────
if ! command -v colima >/dev/null 2>&1 || [ "$(colima status 2>&1 | grep -ci running)" -eq 0 ]; then
  echo "colima 没在跑(colima start 先)。" >&2; exit 90
fi
[ -f "$SSH_CONFIG" ] || { echo "找不到 ssh 配置:$SSH_CONFIG" >&2; exit 90; }

say "[1/6] 构建自包含 bundle(零 electron 体检在脚本内)"
( cd "$REPO" && npm run build:harness-node ) || exit 91

# ── 部署(= 你要批的那一次「把 bundle 推进 VM」)──────────────────────────────────
say "[2/6] 部署到 VM 内部磁盘:目录 + ws + bundle(sha 幂等)+ 令牌(600)"
ssh "${SSH_BASE[@]}" "$SSH_HOST" 'mkdir -p "$HOME"/selena-node/work' || exit 92
# SDK 把 ws 打进了自己的 .cjs 却没作为包装上,裸 node require('ws') 找不到 —— 缺了才装(一次性)
# 非交互 ssh 不 source VM 的 rc,裸 node/npm 不在 PATH —— 补 $HOME/node/bin(= colima-node.ts VM_NODE_BIN)
ssh "${SSH_BASE[@]}" "$SSH_HOST" 'cd "$HOME"/selena-node && export PATH="$HOME"/node/bin:"$PATH" && node -e '\''require.resolve("ws")'\'' >/dev/null 2>&1 || npm i ws' || exit 92

LOCAL_SHA="$(shasum -a 256 "$BUNDLE" | cut -d' ' -f1)"
VM_SHA="$(ssh "${SSH_BASE[@]}" "$SSH_HOST" 'sha256sum "$HOME"/selena-node/'"$BUNDLE_NAME"' 2>/dev/null | cut -d" " -f1 || true')"
if [ "$VM_SHA" != "$LOCAL_SHA" ]; then
  echo "  bundle 有变(VM=${VM_SHA:-无} 本地=$LOCAL_SHA),推入…"
  scp "${SSH_BASE[@]}" "$BUNDLE" "$SSH_HOST:$VM_DIR/$BUNDLE_NAME" || exit 92
  AFTER="$(ssh "${SSH_BASE[@]}" "$SSH_HOST" 'sha256sum "$HOME"/selena-node/'"$BUNDLE_NAME"' | cut -d" " -f1')"
  [ "$AFTER" = "$LOCAL_SHA" ] || { echo "  推入后校验不符:VM=$AFTER 本地=$LOCAL_SHA" >&2; exit 92; }
  echo "  ✓ 已推并校验一致"
else
  echo "  bundle sha 相同,跳过(幂等)"
fi
# 令牌写 .token(umask 077 → mode 600),经 stdin,不落 argv/历史
printf '%s' "$TEST_TOKEN" | ssh "${SSH_BASE[@]}" "$SSH_HOST" 'umask 077 && cat > "$HOME"/selena-node/.token' || exit 92
# e2e 客户端也放一份到 mac 侧的 node_modules 能看到的地方(直接用 HERE 里的)
echo "  ✓ 令牌就位(.token mode 600)"

# 起隧道前先清掉 VM 里可能残留的旧节点(上一轮没退干净的话)
ssh "${SSH_BASE[@]}" "$SSH_HOST" 'pkill -f "selena-harness-node\.cjs" 2>/dev/null; rm -f "$HOME"/selena-node/work/probe-h4g.txt' 2>/dev/null || true

# ── 起长驻 ssh 子进程:隧道 + 前台 node ───────────────────────────────────────────
# 远端命令 = colima-node.ts buildRemoteNodeCommand():令牌读 .token、条件注入 Claude 凭据、绑 127.0.0.1、exec 顶替 shell
#
# ⚠️ 凭据那一句是**条件**的,方向不能反(B4):`.credentials.json` 在就一个字节都不注入 env
#    (`claude auth login` 的成果,CLI 自己读文件),只有它不在、而老的 `.oauth-token` 在时才注入。
#    无条件注入的下场是哪天那把过期的 oat 盖掉刚登好的 credentials.json —— 症状是「auth status 说
#    loggedIn,一说话就 Not logged in」,两个都对着的诊断,谁也想不到去怀疑 env。
# ⚠️ 用 `export` 一行行摆、不用「赋值前缀 + exec」:shell 在参数展开**之前**就解析完赋值前缀,
#    `${OAT:+FOO="$OAT"} exec node …` 展开出来的东西会被当成命令名,不是赋值。
REMOTE_CMD='cd "$HOME"/'"$VM_DIR"' || exit 1'
REMOTE_CMD="$REMOTE_CMD"'; export PATH="$HOME"/node/bin:"$PATH"'
REMOTE_CMD="$REMOTE_CMD"'; export SELENA_NODE_TOKEN="$(cat .token)"'
REMOTE_CMD="$REMOTE_CMD"'; if [ ! -s "$HOME"/.claude/.credentials.json ] && [ -s "$HOME"/.claude/.oauth-token ]; then export CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME"/.claude/.oauth-token)"; fi'
REMOTE_CMD="$REMOTE_CMD"'; export SELENA_NODE_HOST=127.0.0.1'
REMOTE_CMD="$REMOTE_CMD"'; export SELENA_NODE_PORT='"$VM_PORT"
REMOTE_CMD="$REMOTE_CMD"'; export SELENA_NODE_CWD_ROOT="$HOME"/'"$VM_DIR"'/work'
REMOTE_CMD="$REMOTE_CMD"'; export SELENA_NODE_INSTANCE_ID='"$INSTANCE_ID"
REMOTE_CMD="$REMOTE_CMD"'; exec node '"$BUNDLE_NAME"

say "[3/6] 起 ssh 子进程(隧道 -L ${LOCAL_PORT}:127.0.0.1:${VM_PORT} + 前台 node)"
# = colima-node.ts buildTunnelSshArgs()
# -tt 强制 PTY:SIGHUP 干净拆除的前提 —— 没它杀 mac 侧 ssh 时远端 node 无控制终端、收不到 HUP → 成孤儿(实测)
ssh "${SSH_BASE[@]}" -tt \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -L "${LOCAL_PORT}:127.0.0.1:${VM_PORT}" \
  "$SSH_HOST" "$REMOTE_CMD" > "$HERE/h4g-tunnel.log" 2>&1 &
SSH_PID=$!
echo "  ssh 子进程 pid=$SSH_PID(日志 $HERE/h4g-tunnel.log)"

cleanup() {
  say "[6/6] 收尾:杀 ssh 子进程 → 验证 VM 内 node 收 SIGHUP 退出(不留孤儿)"
  kill "$SSH_PID" 2>/dev/null || true
  sleep 1.5
  if kill -0 "$SSH_PID" 2>/dev/null; then kill -9 "$SSH_PID" 2>/dev/null || true; fi
  # 关键不变式:杀掉 mac 侧 ssh ⇒ VM 内 node 应已随 SIGHUP 退出
  local orphan
  orphan="$(ssh "${SSH_BASE[@]}" "$SSH_HOST" 'pgrep -f "selena-harness-node\.cjs" | wc -l | tr -d " "' 2>/dev/null || echo '?')"
  if [ "$orphan" = "0" ]; then
    echo "  ✓ VM 内无残留 node(SIGHUP 干净拆除)"
  else
    echo "  ✗ VM 内还剩 $orphan 个 node 进程 —— 隧道拆除没带走远端节点!" >&2
  fi
}
trap cleanup EXIT

# ── 等 health(经隧道打 mac 本地口)────────────────────────────────────────────────
say "[4/6] 等 mac 本地口 /health 就绪(经隧道)"
HEALTH=NO
for i in $(seq 1 24); do
  BODY="$(curl -s --max-time 2 "http://127.0.0.1:${LOCAL_PORT}/health" 2>/dev/null || true)"
  if [ -n "$BODY" ]; then
    # 身份牌对不上 = 端口上蹲着别人(旧隧道/别的实例)。这时"200"是最坏的一种成功:
    # 后面几步全绿,但跑的是**旧代码**。所以这里不重试,直接把是谁报出来。
    case "$BODY" in
      *"\"instanceId\":\"$INSTANCE_ID\""*) HEALTH=OK; echo "  health OK(第 ${i} 次 ×0.5s,身份牌对上 $INSTANCE_ID)"; break ;;
      *)
        echo "  ✗ 隧道口应答的不是这一轮起的节点(期望 instanceId=$INSTANCE_ID),回包:$BODY" >&2
        echo "    127.0.0.1:${LOCAL_PORT} 上大概还蹲着上一条没死透的 ssh —— lsof -nP -iTCP:${LOCAL_PORT} 看一眼。" >&2
        exit 93 ;;
    esac
  fi
  sleep 0.5
done
if [ "$HEALTH" != OK ]; then
  echo "  health 未就绪,隧道/节点没起来。tunnel.log:" >&2; cat "$HERE/h4g-tunnel.log" >&2; exit 93
fi

# ── mac 侧控制面模拟器打一轮(触发 Write → 权限回 mac → 放行 → 文件落 VM)────────────
say "[5/6] mac 侧 e2e-client.mjs 派一轮(Write 触发权限,放行后落盘)"
WS_URL="ws://127.0.0.1:${LOCAL_PORT}/ws" \
SELENA_NODE_TOKEN="$TEST_TOKEN" \
E2E_CWD="$(ssh "${SSH_BASE[@]}" "$SSH_HOST" 'echo "$HOME"/selena-node/work')" \
E2E_RUN_ID=h4g-mac-run \
E2E_PROBE=probe-h4g.txt \
node "$HERE/e2e-client.mjs"
CLIENT_RC=$?
echo "  e2e-client rc=$CLIENT_RC"

# ── 落盘核对:文件应出现在 VM 沙箱磁盘里(而非 mac)────────────────────────────────
say "落盘核对:probe-h4g.txt 应在 VM 的 selena-node/work 里"
FILE_BODY="$(ssh "${SSH_BASE[@]}" "$SSH_HOST" 'cat "$HOME"/selena-node/work/probe-h4g.txt 2>/dev/null || echo __MISSING__')"
if [ "$FILE_BODY" = "__MISSING__" ]; then
  echo "  ✗ FILE_MISSING —— 放行后文件没落到 VM" >&2; VERDICT=FAIL
else
  echo "  ✓ FILE_EXISTS(VM 内):$FILE_BODY"; VERDICT=PASS
fi

echo
if [ "$CLIENT_RC" = "0" ] && [ "$VERDICT" = "PASS" ]; then
  echo "总判定: H4G_PASS ✅(真机承载:mac 控制面 ⇢ ssh 隧道 ⇢ VM 节点 ⇢ 权限回控制面 ⇢ 文件落 VM 磁盘)"
  EXIT=0
else
  echo "总判定: H4G_FAIL ❌(client_rc=$CLIENT_RC file=$VERDICT)"
  EXIT=5
fi
exit "$EXIT"
