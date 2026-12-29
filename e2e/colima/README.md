# H4e 端到端:把一轮 agent 派进 colima 跑通 + 权限回控制面

这是 colima 执行节点(`src/main/harness/node/`)的**手动**端到端回归。它**不进 `e2e:all`** ——
需要一台在跑的 colima VM + VM 内已完成 Claude 订阅鉴权,不是 CI 能自足的环境。

## 它证明什么

一次 PASS 同时证明两条本期必须命题的执行侧:

1. **一轮 agent 真的在 colima 里跑** —— init 事实(`apiKeySource` / `cwd` / `claude` 版本 /
   `model`)来自 VM,`query()` 用的是 VM 的 `claude` 二进制 + 订阅 OAuth。
2. **权限红线守住** —— 危险工具(Write)触发的审批**回到控制面**等人拍板,节点不自作主张放行;
   放行后工具才执行、文件才落到 VM 沙箱磁盘。

## 三个文件

| 文件 | 跑在哪 | 作用 |
|---|---|---|
| `deploy-and-run.sh` | **mac 宿主** | 一键:构建 bundle → 推进 VM 内部磁盘 → 触发 VM 内的 runner |
| `run-e2e.sh` | **colima VM** | 单会话:起节点 → 等 /health → 跑客户端 → 落盘核对 → 收尾 |
| `e2e-client.mjs` | **colima VM** | 控制面模拟器:连 `/ws`、create+send、收 session/permission、回 allow、判定 |

## 跑法

```bash
bash e2e/colima/deploy-and-run.sh
```

期望结尾:

```
总判定: E2E_PASS ✅
...
FILE_EXISTS: hello-from-colima
[runner] DONE client_rc=0
```

## 前置

- colima 在跑(`colima status`);VM 内 node v22.x。
- VM 内 `~/.claude/.oauth-token` 存在(P0c 的一次交互式订阅鉴权)。
- VM 用户 = `<mac 用户名>.guest`(colima 的默认),执行节点家目录 = `~/selena-node`(= `/home/<mac 用户名>.guest/selena-node`)。
  `deploy-and-run.sh` 按 `id -un` 推出来,`run-e2e.sh` 在 VM 里用 `$HOME`,探针脚本可用 `SELENA_VM_WORK` 覆盖。
- `run-e2e.sh` 里的 `TOKEN` 是**一次性测试共享密钥**(≥32 字符),不是真实凭证。

## colima ssh 的坑(都表现为 `exit 255` 空输出,极难猜 —— 这套脚本已规避)

1. **进程留不住**:`colima ssh` 会话拆除时 SIGTERM 整个进程组,`nohup`/`setsid`/后台 `&` 都留不住
   节点。对策:节点起、被驱动、收尾**全塞进同一个 ssh 会话**(即 `run-e2e.sh` 一把梭)。
2. **`pkill -f "selena-harness-node.cjs"` 会自杀**:写在 `bash -lc "…"` 里时,该 pkill 模式匹配到
   **自己这层 shell 的命令行**(命令行里就含这串)→ 杀掉自己 → 255 零输出。对策:runner 做成**脚本
   文件**、`colima ssh -- bash /abs/path/run-e2e.sh` 跑 —— 启动器命令行是 `bash run-e2e.sh`,不含
   pkill 模式。
3. **`~` 在 mac 端展开**:`colima ssh -- bash ~/x` 的 `~` 展成 **mac 的 home**。VM 侧路径要给绝对路径
   (`deploy-and-run.sh` 传的就是绝对路径)。
4. **`run_in_background` 前台 exec 失败 255**(缺 stdin/TTY)。

## 收工信号的地面真相(2026-08-23 实测)

成功回合**没有** `{kind:'result'}` 这个 AgentEvent —— mac 和 VM **完全一致**、且是设计如此:
`agent-translate.ts:756` 对 `subtype==='success'` 只发 `usage`(带 `contextTokens`)就 `return`,
`{kind:'result'}` **只在报错回合**才发(`agent-translate.test.ts:453` 锁死此契约)。成功回合的回合边界
由 driver 见到 SDK `result` 消息后补的 `{kind:'busy',busy:false}` 标记(mac 侧 `agent.ts:905`、VM 侧
`headless-query-driver.ts:203`,同一行逻辑)。所以客户端「result 或 busy:false 皆可收尾」。

---

# H4g 端到端:真机承载(mac 控制面经 SSH 子进程隧道派进 VM)

H4e 与 H4g 的根本区别 —— **承载在哪**:

| | 客户端跑在哪 | 连的 ws | 隧道 | 证的是 |
|---|---|---|---|---|
| **H4e** | VM 内 | VM-local(节点绑 `0.0.0.0`) | 无 | **协议**:执行节点 + 权限回控制面 |
| **H4g** | **mac 宿主** | `ws://127.0.0.1:8790`(隧道口) | **有**(ssh `-L`) | **真机承载**:mac → ssh 隧道 → 只绑 VM `127.0.0.1` 的节点 |

H4g 就是真正的桌面 Selena 派活时走的那条路(`src/main/harness/colima-node.ts`):**一条长驻 `ssh`
子进程 = `-L 8790:127.0.0.1:8790` 隧道 + 前台 node**。子进程活 ⇔ 节点活 + 隧道通;**杀子进程 → VM 内
node 收 SIGHUP 干净退出,不留孤儿**(不用 `nohup`,这是关键不变式,脚本收尾会核对 VM 内 0 残留)。

## 跑法

```bash
bash e2e/colima/h4g-dispatch.sh
```

⚠️ 这一次会**真的把 bundle 推进 VM**(sha 幂等:只在变了才推)。期望结尾:

```
== 落盘核对:probe-h4g.txt 应在 VM 的 selena-node/work 里 ==
  ✓ FILE_EXISTS(VM 内):...
== [6/6] 收尾:... ==
  ✓ VM 内无残留 node(SIGHUP 干净拆除)
总判定: H4G_PASS ✅
```

## 六步

1. 构建自包含 bundle(脚本内含零-electron 体检)。
2. 部署到 VM 内部磁盘:`mkdir work` + 确保 `ws` 装了 + sha 幂等推 bundle + 写 `.token`(`umask 077`→
   mode 600,经 stdin 不落 argv/历史)。
3. 起长驻 ssh 子进程:`SSH_BASE`(独立连接,不挂 colima 共享 master)+ `-o ExitOnForwardFailure=yes`
   `-o ServerAliveInterval=15` `-o ServerAliveCountMax=3` + `-L 8790:127.0.0.1:8790` + 远端启动命令。
4. 等 mac 本地口 `/health` 就绪(经隧道),并核对回包里的 `instanceId` == 这一轮的 `INSTANCE_ID`。
   ★ 这一格不是多余的:mac 的 8790 还被上一条没死透的 ssh 占着时,新 ssh 因 `ExitOnForwardFailure=yes`
   立刻退,而 `curl 127.0.0.1:8790` 走的是**旧**隧道 —— 200 照样返回、后面几步全绿,跑的却是旧代码。
   对不上就当场退(不重试),并提示 `lsof -nP -iTCP:8790`。TS 侧对应 `pollHealth` 的 `expectInstanceId`。
5. mac 侧 `e2e-client.mjs` 派一轮(Write 触发权限回控制面 → 放行 → 文件落 VM `work/probe-h4g.txt`)。
6. 收尾:杀 ssh 子进程 → 核对 VM 内 `pgrep selena-harness-node.cjs` == 0(SIGHUP 拆除,无孤儿)。

## 与 TS 侧的对齐(硬约束)

脚本第 3 步的 ssh 参数与第 3 步末尾的远端启动命令(`REMOTE_CMD`)**逐字对齐**
`src/main/harness/colima-node.ts` 的 `buildTunnelSshArgs` / `buildRemoteNodeCommand` —— **改一处两处都要
改**,TS 侧由 `src/main/harness/colima-node.test.ts` 锁死。有意的差异只有三处:

1. **令牌**:真机走 `safeStorage`(`harness-secrets.ts`,另有单测);本脚本用固定测试令牌(`TEST_TOKEN`,
   ≥32 字符,专测承载,不碰 safeStorage)。
2. **`-A`(agent 转发)**:真机由 `harness.git.mode === 'agent'` 决定(§3.3.1);脚本一律不带 ——
   它不测 VM 里的 git,而 `-A` 把宿主 ssh-agent 的 socket 递进 VM,转发面能小就小。
3. **`sshConfigLines` 那一趟**(真机每次起节点都往 VM 写一份 `~/.ssh/selena.conf` + 一行 `Include`):
   脚本**不做**。它会改 VM 里用户自己的 ssh 配置,而这里一个 git 操作都没有,写进去纯粹是副作用。

⚠️ 凭据那一句是**条件**注入,方向不能反(B4):`~/.claude/.credentials.json` 在就一个字节都不注入
env(那是 `claude auth login` 的成果,CLI 自己读文件),只有它不在、而老的 `.oauth-token` 在时才注入
`CLAUDE_CODE_OAUTH_TOKEN`。env 和文件谁优先**没有实测依据**,所以不赌 —— 无条件注入的下场是哪天那把
过期的 oat 盖掉刚登好的 credentials.json,症状是「`claude auth status` 说 loggedIn,一说话就
`Not logged in`」,两个都对着的诊断,没人会想到去怀疑 env。

## 动态 ssh 端口:永不自己解析

colima 每次重启会重写 `~/.colima/_lima/colima/ssh.config`(端口可能变)。脚本与 `colima-node.ts` **都**
只传 `-F <那份 config> lima-colima`,让 ssh 自己从 config 读端口 —— **绝不解析端口号再拼**。这份 config
路径稳定、内容随重启更新,是唯一可靠的真相源。

## 裸 `ssh -F config` 专属的两个坑(真机跑通中修掉,已进 `colima-node.ts`)

H4g 走裸 `ssh -F config lima-colima 'cmd'`(要 `-L` 隧道 + 独立连接,`colima ssh` 加不了这些),它是
**非交互非 login** shell,和 H4e 的 `colima ssh` 行为不同,踩到两个坑:

1. **不 source rc → 裸 `node`/`npm` not found**:VM 的 node 在 `$HOME/node/bin`,靠 `.profile`/`.bashrc`
   的 `export PATH=$HOME/node/bin:$PATH` 进 PATH。`colima ssh` 给 login 态 PATH(H4e 裸 `node` 能跑),
   裸 `ssh` 不 source rc → PATH 里没有 node。**对策**:远端命令显式补 `PATH="$HOME"/node/bin:"$PATH"`
   (= `colima-node.ts` 的 `VM_NODE_BIN`,照抄 VM 自己的 rc 那行)。
2. **没 PTY → 杀 mac 侧 ssh 留 VM 孤儿**:「杀子进程 → SIGHUP → 远端 node 退出」**依赖控制终端**。非 PTY
   会话里远端 node `TT=?`,断开时内核无从发 HUP、node 也察觉不到管道关 → 被 init 收养(`PPID=1 STAT=Ssl`)。
   **对策**:隧道 ssh 加 `-tt` 强制分配 PTY → 远端 node `TT=pts/N`,断开即 HUP 干净退出(实测残留 0)。

---

# H4h 端到端:在**真实桌面 Selena** 里派活(`e2e/colima-harness-probe.mjs`)

H4g 证的是「承载起得来」;H4h 证的是「**app 里真能用**」—— 走 Electron 主进程、走项目登记、走渲染进程
的权限卡,一句话派活,文件落进 VM 磁盘。

```bash
npm run build && node e2e/build-if-stale.mjs   # stamp 只有 build-if-stale 会写,npm run build 不写
node e2e/colima-harness-probe.mjs             # 期望 6/6;别 `| tail`(管道全缓冲,像挂死)
```

真机跑通的四条坑,一条比一条难猜:

1. **e2e 的 HOME 隔离撞死 `ssh.config`**。`colima-node.ts` 的 `colimaSshConfig(profile)` 用 `homedir()` 拼
   `~/.colima/_lima/<lima 实例>/ssh.config`(动态端口的唯一真相源,见上一节;实例名 = `default` → `colima`、
   其余 → `colima-<profile>`),而 `e2e/harness.mjs` 的铁律 1
   把 HOME 指进临时 profile → `Can't open user config file …/T/selena-e2e-XXXX/.colima/…`。
   **失败表现是回合干等到超时**,报错只出现在 main 进程 stderr 里 —— 探针必须
   `tap(app.process().stderr, …)` 转发主进程日志,不然查两轮也看不见这一句。
   **对策**:`harness.mjs` 新增 `homeLinks`(比 `realHome` 精确的开口),探针传 `homeLinks: ['.colima']`
   —— 只把这一棵软链进 profile。⚠️ 别改用 `realHome: true`:那会把开发机真实的 `~/.claude/projects`
   (600+ JSONL)露给历史索引,正是铁律 1 要挡的。只放**配置**,永远别拿它露 `~/.claude`。
2. **`acceptEdits` 下 Bash 直放,所以验「审批回控制面」只能用 `rm -rf`**。默认 `edit` 模式经
   `agent-helpers.ts` 的 `mapMode` 映成 SDK 的 `acceptEdits`(default 分支也是它),SDK 自己就放行沙箱内
   的文件编辑和**绝大多数 Bash**,压根不进 `canUseTool`。递归强删是设计上**唯一**被显式抬回来问的一类
   (`permission-core.ts` 的 `shouldForceAsk` → PreToolUse 返回 ask;那儿的注释原话就是「even though
   `acceptEdits` would auto-approve `rm` inside the sandbox」)。
   试过又否掉的两条:①`touch`/`cat` —— 不弹卡,而且**本机 harness 一模一样**(拿本机 managed 项目跑同
   一句 prompt 做对照,实测 0 张卡)⇒ 这是 mode 语义,**不是 colima 的缺陷**,别再往这个方向查;
   ②写 cwd 之外(`/tmp/x.txt`)—— 系统提示里就明说不许,模型**口头拒绝**、工具压根没调,hook 也就没
   机会开口。
3. **断言要看卡上写的字,还要看操作真的跑了**。卡的 `title`/`danger` 是**远端** `describeToolCall` 画的,
   所以断 `danger === 'irreversible'` + `allowAlways === false` 才算验到远端那一侧;而「卡回来了」≠
   「放行后操作执行了」(中间还隔一次回程),得回 VM `test -e` 核对目录真没了。同理 Bash 事件要数**两次**
   (`mkdir` + `rm`):少了 `mkdir` 那次,「目录已被删掉」会因为「它从来没存在过」而假绿。
4. **⚠️ 已知缺口(未修)**:远端 cwd 建不出来时(只读挂载 / 权限不足),
   `headless-query-driver.ts` 的 `mkdirSync` catch 只 `console.error` 到 VM 侧日志,回合 busy
   true→false 秒退、**一条 notice 都没有** —— 桌面上只看到「转一下就没了」。正常路径已验通,这条留待
   另起一轮改(控制面缺一条错误回传 + 单测)。

---

## 宿主执行通道(`host-exec-probe.mjs`)

那条**反方向**的路 —— 执行面请控制面动手。跑法(两趟,能力位一开一关):

```bash
# ① 开着:她应当能调起 run_on_host,并拿到结果
SELENA_NODE_TOKEN=$TOKEN E2E_CWD=/home/…/work node e2e/colima/host-exec-probe.mjs

# ② 关着:那个工具应当**根本不存在**(不是存在但每次报错)
HOSTEXEC_OFF=1 SELENA_NODE_TOKEN=$TOKEN node e2e/colima/host-exec-probe.mjs
```

它验四件只有真机能回答的事,写在脚本头部。两件必须先说清楚的:

- **探针不在你的 mac 上真跑命令。** 它扮演控制面,自己编一个带哨兵串的假结果回给节点。
  真跑那一半(rsync / `npm ci` / 墙钟 / 杀进程组)归 runner 的单测和第一次人工试跑 ——
  让一个无人值守的 e2e 脚本在你的 mac 上执行命令,正是这条通道全部风险的所在。
- **`hostExec` 这一格由控制面在 `create` 时填**(§6.7)。节点无从知道这台 mac 上的用户设置,
  所以探针必须自己把它填进 `config`;`e2e-client.mjs` 那份 config 里没有这一格,默认就是关的。

判据里最容易被写反的一条:`host-exec-request` 的载荷里**不该有 cwd**。cwd 由控制面自己按
`~/workspace/<项目名>-verify` 派生 —— 让节点自报 cwd 等于让 agent 挑一个要 `rsync --delete`
的目录。

---

## 分叉那格的真机探针(`h9-fork-probe.mjs`,2026-08-26)

`设计文档 §3.2` 的验收件:验 **`sessions.fork` 这条节点 RPC**(远程项目里从**历史标签**
点 ⑃ 走的就是它;活标签走 ws 上那条 `fork` 消息,不经这条路)。

```bash
SSH_CONFIG=~/.colima/_lima/colima/ssh.config
TOKEN=$(ssh -F $SSH_CONFIG lima-colima 'cat selena-node/.token')
# app 通常已经把 8790 转过来了;没有就自己起一条
ssh -F $SSH_CONFIG -N -L 8790:127.0.0.1:8790 lima-colima &
SELENA_NODE_TOKEN=$TOKEN VM_PROJ=<节点上那个项目的绝对路径> node e2e/colima/h9-fork-probe.mjs
```

和 h7 有一条关键区别:**它打的是活着那个节点(8790),不是第二实例。** 因为它需要"一段真聊过的
对话"当素材,而 h7 起的空沙箱根里一段都没有。所以它全程只读,**唯一的写是自己分出来的那一份,
末尾自己删掉**(`--keep` 可以留着)。

最值钱的一组是 **C 组(`rewindUuid`)**,它是 2026-08-26 那个坑的哨兵:⑃ 这颗按钮的门槛是气泡上
的 `rewindUuid`,而它的两条来路都锁在节点侧的 `enableFileCheckpointing` + `replay-user-messages`
后面。那两行没生效时,分叉整条链路全通、单测全绿,而**界面上压根没有入口** —— 单测只能钉住
Options 里那两个字段(`src/main/harness/node/headless-checkpoint.test.ts`),"CLI 真的照它写了快照
行/回放消息"只有真机答得了。

前置不满足(项目下一段会话都没有 / 那段会话是开检查点之前跑的)时它退 **64 + `H9_SKIPPED`**,
不混进成绩单 —— 那两种情形不是被测代码的锅,而把它们记成 ✗ 会得到一份看不懂的结果。

---

## 远程终端那一路的真机探针(`term-probe.mjs`,2026-08-27)

`设计文档 §3.4`(P1)的验收件:验**底部终端**在远程项目上那条路 —— 一路本机 pty 里跑
`ssh -tt <节点> bash -lc 'export PATH=…; cd <项目> || exit 1; exec "${SHELL:-/bin/bash}" -l'`
(`src/main/terminal.ts` 的 `StartSpec.remoteVia` → `src/main/harness/node-run.ts` 的
`buildNodeShellCommand`)。

```bash
VM_PROJ=/home/<user>.linux/selena-node/work/<项目目录> node e2e/colima/term-probe.mjs
# 可选:SSH_CONFIG=(默认 ~/.colima/_lima/colima/ssh.config) SSH_HOST=(默认 lima-colima)
```

**它不碰节点的 RPC**,所以不需要 token、不需要 8790 那条隧道、Selena 开着关着都行 —— 终端这一路
和那个 http 节点无关,是另起的一条 ssh。除了在项目目录里 `pwd`,一个字节都不写。

五件只有真机答得了的事(单测钉的是字符串和分流,证明不了这些):

| 组 | 钉什么 | 挂了会怎样 |
| --- | --- | --- |
| B2 | `uname -s` 是 `Linux` | Darwin ⇒ 那个 shell 开在**这台 mac** 上、拿着一个 VM 的路径。mac 上恰好有同名目录时,"在 VM 里敲的" `rm -rf build` 删的是本机的东西,**没有任何征兆** |
| B3 | `pwd` 正好是 `VM_PROJ` | 落在 `$HOME` 里的 shell 看着完全正常,直到你在里面 `rm` |
| C1/C2 | 行列传过去了,**且 resize 后跟着变** | vim / less / htop 花屏。C2 是唯一验"变"的:把 winsize 写死成初始值的实现照样能过 C1 |
| D2 | 目录不在时退的是远端 `cd` 的 **1** | 掉进 `$HOME` 里开了个 shell,或者被误判成 ssh 自己失败 |
| E1 | ssh 自己失败 = **255** | `terminal.ts` 里那句 SSH_FAIL_MSG 的门槛就是这个数(拍的,没验过)。挂了的话那句提示会顶在一个正常退出的 shell 上面 |

顺带记下 VM 里 `bash -l` 的 `LANG` / charmap(F 组):非 UTF-8 的 locale 会把远程终端里的中文文件名
变成问号,而这件事在这台 mac 上一点征兆都没有。F3 记 `command -v node` —— PATH 那一行
(`VM_NODE_BIN`)+ `-l` 的合并结果,找不到工具链的远程终端等于半残。

两条实现上的说明:

* **为什么带一段 python**:验 C 组要一个能改 winsize 的**本机 pty**,而 repo 里的 node-pty 是按
  Electron 的 ABI 编的、裸 node 加载不了。mac 自带的 python3 三行就能 `pty.openpty()` +
  `TIOCSWINSZ`,于是拿它当驱动(开 pty → spawn ssh → 分阶段写入/等标记 → 收退出码)。
* ⚠️ **收尾标记必须拼出来**(`printf 'A_%s\n' DONE`,不能写 `echo A_DONE`):远端 pty 的行规程
  收到输入就**立刻回显整段**,和 bash 有没有执行到那一行无关。写成字面量的话驱动会在回显上就
  认为"跑完了"、随即 resize —— 于是初始尺寸那条有可能读到**改完之后**的值,C1 白红一场。

命令行是**照着** `buildNodeShellCommand` 重拼的一份(那边 TS、这边裸 node),所以这份探针
**不负责**"字符串一致" —— 那是 `src/main/harness/node-run.test.ts` 的活;它负责"这个形状在真机上
到底怎么表现"。前置不满足(colima 没起 / `VM_PROJ` 在节点上不存在 / 没 python3)时退
**64 + `TERM_SKIPPED`**,不混进成绩单。

---

## 回退那格的真机探针(`h10-rewind-probe.mjs`,2026-08-27)

`设计文档 §3.3`(P2)的验收件:验 **`sessions.rewind` 这条节点 RPC**(远程项目里从**历史
标签**点 ↩/✎ 走的就是它;活标签走 ws 上那两条 `rewind` / `rewind-preview` 消息,不经这条路)。

```bash
SSH_CONFIG=~/.colima/_lima/colima/ssh.config
TOKEN=$(ssh -F $SSH_CONFIG lima-colima 'cat selena-node/.token')
ssh -F $SSH_CONFIG -N -L 8790:127.0.0.1:8790 lima-colima &   # app 通常已经转过来了,占用就复用
SELENA_NODE_TOKEN=$TOKEN VM_PROJ=<节点上那个项目的绝对路径> node e2e/colima/h10-rewind-probe.mjs
#                                                                                        --real  ← 连真回退一起
```

⚠️ **和 h9 的关键区别:这件事是破坏性的。** 分叉只多写一份 jsonl(末尾自己删掉);回退**改的是 VM
上那个真项目的工作区文件,而且没有 undo**。所以默认只跑 A~E(全是只读 + 干跑),F 组整组跳过。
`--real` 才跑 F,而且 F 自己还有两道前置:`git status --porcelain` 必须干净(否则回退会把你手上
没提交的活一起卷走)、预览必须说得出至少一个文件。跑完想复原:VM 里 `git checkout -- .`。

最值钱的是 **C2 和 E 组,两组盯的是同一件事 —— `dryRun` 那一个布尔**:

| 组 | 钉什么 | 挂了会怎样 |
| --- | --- | --- |
| C2 | `dryRun` 缺格 / `"true"` / `1` / `null` 一律**拒**,不补 false | 补成 false = 替用户按下那个不可撤销的按钮。预览和真回退在界面上长得一模一样,出事时**没有任何征兆** |
| E1 | 干跑前后 `git status --porcelain` **逐字节**相同 | 单测钉得住"布尔原样过 wire",钉不住"CLI 收到 dryRun 之后确实没动盘" —— 只有真机答得了 |
| E2 | 连做两次干跑,清单不变 | 第二次变空 ⇒ 第一次其实写盘了(E1 的交叉验证:万一那些改动本来就不在 git 里,E1 看不见) |
| D2 | 这条 op 真的部署在那儿 | 旧 bundle 里根本没有 `sessions.rewind` 这个 case,回的是 `ok:false` —— 而控制面会把它读成"读不到那台引擎" |
| F4/F5 | 真回退动的文件数 = 预览说的;回退后再预览清单空了 | 预览撒谎 / 回退只做了一半 |

那道 60s(节点自杀闸)/ 90s(控制面 `remote-fs.ts` 的 `REWIND_MS`、`remote-client.ts` 的
`CALL_TIMEOUT_MS`)的阶梯**这份探针量不出来** —— 它直打 `POST /rpc`,不经过 `remote-client.ts`。
D4 只把一次干跑的真实耗时记成事实(mac 上实测 7.7–8.4s,VM 里更慢),给那两个常数一个地面参照。

前置不满足(项目下一段会话都没有 / 那段会话是开检查点之前跑的 / 不是 git 仓库 / 节点 bundle 旧)时
退 **64 + `H10_SKIPPED`**,不混进成绩单。
