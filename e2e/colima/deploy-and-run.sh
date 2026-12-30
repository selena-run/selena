#!/usr/bin/env bash
# H4e 端到端一键跑法(在 mac 宿主执行):构建 bundle → 推进 colima VM 内部磁盘 → VM 内单会话跑通。
#
# 前置:① colima 正在跑(`colima status`);② VM 里登过 Claude
#       (`claude auth login --claudeai`,落 ~/.claude/.credentials.json);③ VM 里 node v22.x。
#
# 为什么 `cat >` 而不是绑挂:代码必须落在 VM **内部磁盘**(ext4)才快、才不受宿主文件扫描影响;virtiofs
# 绑挂进来的文件仍在宿主 FS 上,每次 open 仍要过宿主那一层,等于没搬(设计文档 §4 / COLIMA §9)。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
VM_DIR="/home/$(id -un).guest/selena-node"   # 执行节点在 VM 内部磁盘上的家(colima 的 VM 用户 = mac 用户名 + .guest,即它的 ~/selena-node)
BUNDLE="$REPO/dist/harness-node/selena-harness-node.cjs"

echo "==[1/4] 构建自包含 bundle(零 electron 体检在脚本内)=="
( cd "$REPO" && npm run build:harness-node )

echo "==[2/4] 确保 VM 家目录 + node_modules/ws 就位 =="
colima ssh -- bash -lc "mkdir -p $VM_DIR/work"
# SDK 把 ws 打进了它的 .cjs 却没作为包装上,裸 node_modules 里 require('ws') 找不到 —— 缺了就装(慢但一次性)。
colima ssh -- bash -lc "cd $VM_DIR && node -e 'require.resolve(\"ws\")' >/dev/null 2>&1 || npm i ws"

echo "==[3/4] 三个文件推进 VM 内部磁盘(cat > ,非绑挂)=="
colima ssh -- bash -lc "cat > $VM_DIR/selena-harness-node.cjs" < "$BUNDLE"
colima ssh -- bash -lc "cat > $VM_DIR/e2e-client.mjs" < "$HERE/e2e-client.mjs"
colima ssh -- bash -lc "cat > $VM_DIR/run-e2e.sh" < "$HERE/run-e2e.sh"
echo "  已推:selena-harness-node.cjs / e2e-client.mjs / run-e2e.sh → $VM_DIR"

echo "==[4/4] VM 内单会话跑 runner(脚本文件形式,避开 pkill 自杀 + ~ 展开两个坑)=="
# 关键:传绝对路径给 VM 侧 bash。启动器命令行是 `bash /abs/run-e2e.sh`,不含 pkill 模式,不自杀。
colima ssh -- bash "$VM_DIR/run-e2e.sh"
