# colima 里的 Claude Code 执行节点镜像。
#
# 定位(见 设计文档):这是"执行面"的一个远程 harness 节点 —— 只负责
# 跑 agent 的一轮(spawn claude、把事件流回控制面),控制面仍在 mac。所以镜像里只有
# 引擎(claude-code)+ 它跑起来要的最少工具,不含 Selena 主进程、不含外部集成/音乐/钥匙串。
#
# 无 sudo:容器内是 root,全局装 claude-code 不碰宿主权限(宿主 Selena 硬禁 sudo)。
# 隐形:容器层 + 挂进来的 named volume 都在 VM 磁盘镜像里,宿主上的文件扫描按路径看不到 =
#       这正是"搬进 VM 省 CPU"的机制。
#
# 凭证不进镜像:运行时用 -e CLAUDE_CODE_OAUTH_TOKEN 注入,或把 ~/.claude 挂成卷。
# 代码不进镜像:运行时把仓库的 named volume 挂到 /work(不要 bind-mount 宿主目录,
#             那样文件又回到宿主 FS、宿主上的扫描照样碰它,省 CPU 的前提就没了)。
FROM node:22-bookworm-slim

# claude-code 跑起来要用到的:git(仓库操作)、ca-certificates(TLS)、ripgrep(它自带一份,
# 但装系统 rg 更稳)、curl(健康检查/取 token 辅助)
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates ripgrep curl \
    && rm -rf /var/lib/apt/lists/*

# 引擎本体
RUN npm install -g @anthropic-ai/claude-code \
    && claude --version

WORKDIR /work
