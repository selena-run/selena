#!/usr/bin/env bash
# H4e 单会话端到端跑法(在 colima VM 内执行):起节点 → 等 health → 跑控制面模拟器 → 落盘核对 → 收尾。
# 以【脚本文件】形式跑(bash run-e2e.sh),这样启动器命令行里不含 "selena-harness-node.cjs",
# 下面的 pkill -f 就不会误杀自己那层 shell(bash -lc 内联脚本正是栽在这个自杀上,报 255)。
#
# ⚠️ 这个脚本跑在 VM 内(经 `colima ssh -- bash /abs/path/run-e2e.sh`),故 `~` 展开成 VM 的 home。
#    别经 `colima ssh -- bash ~/run-e2e.sh` 跑 —— 那个 `~` 会在 mac 端展开、找不到文件。
set +e
cd ~/selena-node || exit 90

TOKEN='selena-h4e-e2e-shared-secret-0123456789abcd'  # 一次性测试共享密钥(≥32 字符),非真实凭证

# 清掉旧节点(pkill 只可能匹配到真正的 node 进程,匹配不到本脚本 "bash run-e2e.sh")
pkill -f 'selena-harness-node\.cjs' 2>/dev/null
sleep 0.6
rm -f work/probe-h4e.txt

export SELENA_NODE_TOKEN="$TOKEN"
export SELENA_NODE_CWD_ROOT="$HOME/selena-node/work"
export SELENA_NODE_HOST=0.0.0.0
export SELENA_NODE_PORT=8790
export CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.claude/.oauth-token)"
echo "[runner] OAUTH len=${#CLAUDE_CODE_OAUTH_TOKEN} host=$SELENA_NODE_HOST root=$SELENA_NODE_CWD_ROOT"

# 1) 节点后台起(输出重定向到日志,不占 ssh 通道 stdout)
node selena-harness-node.cjs > hn-vm.log 2>&1 &
NODE_PID=$!
echo "[runner] node pid=$NODE_PID"

# 2) 等 /health 就绪(最多 ~12s)
HEALTH=NO
for i in $(seq 1 24); do
  if curl -s --max-time 2 http://127.0.0.1:8790/health >/dev/null 2>&1; then HEALTH=OK; echo "[runner] health OK after ${i}x0.5s"; break; fi
  sleep 0.5
done
echo "--- hn-vm.log (启动) ---"; cat hn-vm.log
if [ "$HEALTH" != OK ]; then echo "[runner] health 未就绪,放弃"; kill "$NODE_PID" 2>/dev/null; exit 91; fi

# 3) 跑控制面模拟器客户端
echo "========== e2e-client 开始 =========="
WS_URL=ws://127.0.0.1:8790/ws SELENA_NODE_TOKEN="$TOKEN" E2E_CWD="$HOME/selena-node/work" node e2e-client.mjs
CLIENT_RC=$?
echo "========== e2e-client 结束 rc=$CLIENT_RC =========="

# 4) 落盘核对
echo "--- 落盘核对 work/probe-h4e.txt ---"
if [ -f work/probe-h4e.txt ]; then echo "FILE_EXISTS:"; cat work/probe-h4e.txt; else echo "FILE_MISSING"; fi

# 5) 收尾:关节点
kill "$NODE_PID" 2>/dev/null
sleep 0.6
echo "--- hn-vm.log (完整) ---"; cat hn-vm.log
echo "[runner] DONE client_rc=$CLIENT_RC"
exit "$CLIENT_RC"
