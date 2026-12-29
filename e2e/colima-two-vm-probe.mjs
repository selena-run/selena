// ─────────────────────────────────────────────────────────────────────────────
// 两台 VM ——「两个项目**都听 5173**,主机侧不打架」(手测单 4.2 的另一半)
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要单独一支:
//   ② `colima-preview-probe` 里的 PV-2 只验了「两条转发各是各的」,用的是 5173/5174 两个
//   **不同**的 VM 端口。4.2 的原文是「都听 5173」,而那在一台 VM 里做不到 —— 一个网络
//   命名空间只有一个 5173,第二个进程直接 `EADDRINUSE`。这一半在文档里挂了很久的
//   「明知没验、也不打算验」(§1.2),理由写的是"要两台 VM,属于多引擎的活"。
//
//   2026-08-29 用户建了第二台 colima profile(`dev-02`),这条就从"不打算验"变成"能验"。
//   两台 VM = 两个网络命名空间,两边各听 5173 完全合法;这时主机侧**必须**分配两个不同的
//   本机口、并且每条转发接到正确的那台 VM 上。这支就钉这件事。
//
// ── 它比 PV-2 多验的是什么 ────────────────────────────────────────────────────
//   PV-2:VM 端口不同(5173/5174)⇒ 就算主机侧的映射表拿"VM 端口"当键也照样对。
//   这一支:VM 端口**相同** ⇒ 拿 VM 端口当键的实现会当场串台。这是真正的判据。
//
// ── manual 档 ───────────────────────────────────────────────────────────────
// 要**两台**在跑的 colima VM,而且第二台里得有 node + 执行节点的依赖。
// 前置不齐时明确 SKIP 并把补装命令原样打出来,绝不静默变绿。不烧 token(全程不发一句对话)。
//
// 跑法:`npm run build` + `npm run build:harness-node` 之后 `node e2e/colima-two-vm-probe.mjs`
//
// ⚠️ 破坏性:**无**。只在两台 VM 各自的 `~/selena-node/work/e2e-twovm/` 里造文件,收尾删掉;
//    第二台引擎是登记在探针**自己那份一次性 profile** 里的,不碰你真正在用的配置。
//
// ── 真机跑了四轮才绿(2026-08-29),每轮换回来一条实打实的东西 ──────────────────
//   第一轮红在 `harness.create`:**id 必须显式给**,它不从 name 派生(harness-store.ts:271)。
//     同一轮还暴露 TV-4 会**空转变绿** —— portA/portB 是 null 时 `has(null)` 恒 false,
//     那个"等两条 ssh 消失"的 until 一进去就满足。两处都修了。
//   第二轮红在一道**没预料到的闸**:`provisionNode` 在**起节点之前**先查 VM 里有没有
//     Claude 凭据(colima-node.ts:463)。这跟"要不要发对话"无关 —— 4.2 全程不发一句话,
//     照样被拦。已挪进 `preflight()`:环境没到位该 skip,不该让 TV-0 判红。
//
//   第三轮红在 TV-1(B 的 dev server 报不出地址),查出来是**产品的洞**:两台项目目录同名时
//     `projects.ts` 的路径反查把 B 的命令派到了 A 那台 VM,撞 EADDRINUSE。记作 **B9**。
//     当天先用不同目录名绕开、跑绿了 4.2;随后把 B9 **修掉**(路径反查加引擎提示 + 歧义不猜),
//     目录名改回**同名** —— 那本身就成了对 B9 的钉子(见 `vmProj` 那段)。
//
//   ✅ **第四轮 5/5 全绿**(2026-08-29,总墙钟 7.0s)。`ss -ltn` 在 colima 的 Ubuntu 镜像里
//      是有的 —— 那条退路(`netstat`)没用上,但留着。

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { api, check, eq, group, launchApp, ok, report, skip, until } from './harness.mjs'
import { butler, tasks } from './seeds.mjs'

const execFileP = promisify(execFile)

// ── 两台 VM ────────────────────────────────────────────────────────────────────
// A = 种子引擎那台(profile `default`,id 固定是 `colima`,见 harness-store.ts:79)。
// B = 用户后建的那台。**刻意不用 `stable`** —— 那是他日常在用的机器。
const PROFILE_A = 'default'
const PROFILE_B = 'dev-02'
/** colima profile → lima 实例名(照抄 colima-node.ts:157 的 limaInstance)。 */
const inst = (p) => (p === 'default' ? 'colima' : `colima-${p}`)
const sshConfig = (p) => join(homedir(), '.colima/_lima', inst(p), 'ssh.config')
const sshHost = (p) => `lima-${inst(p)}`
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']

/** VM 内沙箱根(= 节点的 SELENA_NODE_CWD_ROOT)。远端项目的 dir 必须落其内。 */
// colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
const VM_WORK = process.env.SELENA_VM_WORK || `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
/**
 * 两台各自的一次性项目 —— **刻意同名**。
 *
 * ★ 这不只是"能同名",它是对 **B9** 的钉子:两台引擎上有同一条绝对路径时,main 层那个
 *   按路径反查引擎的判据(`projects.ts:remoteTargetForPath`)会说不清是哪一台。
 *   2026-08-29 实测的症状:B 项目的 `run.start` 被派到 **A 那台 VM**,撞 A 自己的 5173 →
 *   EADDRINUSE → 没有 run:url → TV-1 等超时 60s。
 *   修法是「手上有 projectId 就把引擎一起递下去,没有而且撞了就不猜」(见那份注释)。
 *   ⇒ **同名跑绿 = B9 没回归。** 哪天有人把提示那条链掐了,这一支会立刻红在 TV-1 上。
 */
const vmProj = () => `${VM_WORK}/e2e-twovm`

/** ★ 这一支的全部意义:两边**同一个**端口号。 */
const SAME_PORT = 5173

/** 第二台引擎的隧道在主机这一侧听哪个口。种子那台用 60790(DEFAULT_HARNESS_LOCAL_PORT)。 */
const LOCAL_PORT_B = 60791
/** 第二台引擎的 id。**只能是字母/数字/下划线/连字符**(HARNESS_ID_RE),不带空格。 */
const ENGINE_B_ID = 'e2e-dev-02'

const MARK_A = 'selena-twovm-probe-alpha-6d21'
const MARK_B = 'selena-twovm-probe-beta-4f80'

/** 塞进两台 VM 的 dev server。和 ② 那份同源 —— 地址后面必须还有字符,见 dev-url.ts 的 ②。 */
const SERVE_JS = `const { createServer } = require('node:http')
const port = Number(process.argv[2])
const mark = process.argv[3]
createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><meta charset="utf-8"><title>' + mark + '</title><body>' + mark + ' ' + req.url + '</body>')
}).listen(port, '127.0.0.1', () => {
  console.log('  ➜  Local:   http://127.0.0.1:' + port + '/')
  console.log('  ready')
})
`

/** 在某台 VM 里跑一条命令。失败抛(带 stderr)。 */
async function vm(profile, cmd) {
  const { stdout } = await execFileP('ssh', ['-F', sshConfig(profile), ...SSH_OPTS, sshHost(profile), cmd], {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024
  })
  return String(stdout).trim()
}

/** 在这台 mac 上跑一条命令(失败也回 stdout,不抛 —— lsof 找不到东西时退 1)。 */
async function host(cmd) {
  try {
    const { stdout } = await execFileP('/bin/sh', ['-c', cmd], { maxBuffer: 8 * 1024 * 1024 })
    return String(stdout)
  } catch (e) {
    return String(e?.stdout ?? '')
  }
}

/** 这台 mac 上由 ssh 持有的本机监听口(含引擎自己那两条隧道,所以断言一律用差集)。 */
async function sshListenPorts() {
  const out = await host('lsof -nP -iTCP -sTCP:LISTEN -a -c ssh 2>/dev/null || true')
  const ports = new Set()
  for (const m of out.matchAll(/:(\d+)\s+\(LISTEN\)/g)) ports.add(Number(m[1]))
  return ports
}

const diff = (after, before) => [...after].filter((p) => !before.has(p))

/** 补装第二台运行时的那行命令 —— skip 的时候原样打出来,省得再去翻文档。 */
const FIX_HINT =
  `ssh -F ${sshConfig(PROFILE_B)} ${sshHost(PROFILE_B)} ` +
  `'curl -fSL https://cdn.npmmirror.com/binaries/node/v22.23.2/node-v22.23.2-linux-arm64.tar.gz -o /tmp/n.tgz ` +
  `&& mkdir -p ~/node && tar -xzf /tmp/n.tgz -C ~/node --strip-components=1 ` +
  `&& export PATH=~/node/bin:$PATH && npm config set registry https://registry.npmmirror.com ` +
  `&& mkdir -p ~/selena-node/work && cd ~/selena-node && npm init -y >/dev/null ` +
  `&& npm i @anthropic-ai/claude-agent-sdk ws && node -v'`

/**
 * 前置自检。返回 null = 齐了;返回一句人话 = 缺这个。
 *
 * ⚠️ 第二台的判据要**逐条分开报**:「dev-02 没准备好」这种笼统结论会让人从头查一遍,
 *    而真正缺的可能只是 `ws` 那一个包。
 */
async function preflight() {
  if (process.platform !== 'darwin') return `这支要在 mac 上跑(当前 ${process.platform})`
  if (!existsSync(join(process.cwd(), 'dist/harness-node/selena-harness-node.cjs'))) {
    return '没有 dist/harness-node/selena-harness-node.cjs —— 先跑 `npm run build:harness-node`'
  }
  for (const p of [PROFILE_A, PROFILE_B]) {
    if (!existsSync(sshConfig(p))) {
      return `没有 ${sshConfig(p)} —— colima profile 「${p}」没建过或没起来(\`colima start ${p}\`)`
    }
    try {
      await vm(p, 'true')
    } catch (e) {
      return `ssh 进不去 ${sshHost(p)}:${e instanceof Error ? e.message.split('\n')[0] : String(e)}`
    }
  }
  // 第二台还得有运行时。A 那台是老机器,默认它齐了(不齐的话 ② 号探针早就红了)。
  try {
    await vm(PROFILE_B, '"$HOME"/node/bin/node -v')
  } catch {
    return `${PROFILE_B} 里没有 ~/node/bin/node。补装:\n     ${FIX_HINT}`
  }
  try {
    await vm(
      PROFILE_B,
      `cd "$HOME/selena-node" && "$HOME"/node/bin/node -e 'require.resolve("@anthropic-ai/claude-agent-sdk");require.resolve("ws")'`
    )
  } catch {
    // 为什么这一条也是硬前置:节点 bundle 把 SDK 留作 external,而 headless-query-driver.ts:42
    // 是**静态** import —— 节点一启动就 require,缺了它连不上,症状是"推完节点却连不上"。
    return `${PROFILE_B} 的 ~/selena-node 里缺 claude-agent-sdk 或 ws(节点启动即 require)。补装:\n     ${FIX_HINT}`
  }
  // ★ 还有一道:**控制面在起节点之前先查 VM 里有没有 Claude 凭据**
  //   (`colima-node.ts:463 describeCredentialProbe`,判据是 ~/.claude/.credentials.json
  //   或 .oauth-token 存在且 ≥ MIN_OAUTH_TOKEN_BYTES=20 字节)。
  //   ⚠️ 这跟"要不要发对话"**没关系** —— 2026-08-29 第一次真跑就栽在这儿:4.2 全程不发一句话,
  //   照样被拦在 `provisionNode` 那一步,因为闸在**起节点**之前,不在"用 SDK"之前。
  //   放进前置(而不是让 TV-0 判红)是因为这属于"环境没到位",不是产品坏了。
  const cred = await vm(
    PROFILE_B,
    `c="$HOME/.claude/.credentials.json"; t="$HOME/.claude/.oauth-token"; ` +
      `if [ -s "$c" ]; then wc -c < "$c" | tr -d " "; elif [ -s "$t" ]; then wc -c < "$t" | tr -d " "; else echo 0; fi`
  ).catch(() => '0')
  if (Number(cred) < 20) {
    return (
      `${PROFILE_B} 里没有 Claude 凭据(实测 ${cred} 字节,要 ≥20)——**起节点之前就会被拦**,` +
      `跟发不发对话无关(colima-node.ts:463)。补:\n` +
      `     ① 装 CLI:ssh -F ${sshConfig(PROFILE_B)} ${sshHost(PROFILE_B)} 'export PATH=~/node/bin:$PATH && npm i -g @anthropic-ai/claude-code'\n` +
      `     ② 登录(交互,要在浏览器里点):ssh -tt -F ${sshConfig(PROFILE_B)} ${sshHost(PROFILE_B)} 'export PATH=~/node/bin:$PATH && claude auth login --claudeai'`
    )
  }
  return null
}

const IDS = [
  ['TV-0', '把第二台 VM 登记成引擎、推上执行节点、连上'],
  ['TV-1', `两台 VM 各起一个 dev server,**都听 ${SAME_PORT}**(地面真相:各自 ssh 进去数监听口)`],
  ['TV-2', `★ 4.2 主机侧建出**两个不同**的本机口(VM 端口同号也不打架)`],
  ['TV-3', '★ 4.2 各转各的:A 的口只拿得到 A 的正文,B 的口只拿得到 B 的正文'],
  ['TV-4', '收尾:两条都停掉之后,那两个本机口都没了']
]

const main = async () => {
  const missing = await preflight()
  if (missing) {
    group('§4.2 两台 VM、同号端口')
    for (const [id, name] of IDS) skip(id, name, `前置不满足:${missing}`)
    process.exit(report() ? 0 : 1)
  }

  // 造现场:两台各一份,**同一个端口号**。
  for (const [p, mark] of [
    [PROFILE_A, MARK_A],
    [PROFILE_B, MARK_B]
  ]) {
    // pkill 单独走一趟 —— 和造文件拼在一条里会自匹配到这层 shell(e2e/colima/README.md:50)。
    // `[t]` 让模式里的字面不再是 `twovm`,而正则照样匹配真进程。
    await vm(p, `pkill -f "e2e-[t]wovm.*serve\\.cjs" 2>/dev/null; true`)
    const b64 = Buffer.from(SERVE_JS, 'utf8').toString('base64')
    await vm(
      p,
      `rm -rf "${vmProj()}"; mkdir -p "${vmProj()}"; ` +
        `printf '%s' '${b64}' | base64 -d > "${vmProj()}/serve.cjs"; ` +
        `printf '%s' '${mark}' > "${vmProj()}/mark.txt"`
    )
  }

  const { app, page } = await launchApp({
    seed: { 'butler.json': butler(), 'tasks.json': tasks() },
    homeLinks: ['.colima']
  })

  await api(page, () => {
    window.__runUrls = []
    window.api.run.onUrl((e) => window.__runUrls.push(e))
  })
  const runUrls = () => api(page, () => window.__runUrls)

  const tap = (stream, tag) =>
    stream?.on('data', (d) => {
      const s = String(d)
      if (/colima-node|forward|ssh|EADDR|error|uncaught/i.test(s)) process.stdout.write(`  ${tag} ${s}`)
    })
  tap(app.process().stderr, '\x1b[2m[main:err]\x1b[0m')
  tap(app.process().stdout, '\x1b[2m[main:out]\x1b[0m')

  group('§4.2 两台 VM、同号端口')

  let engineB = null
  let pidA = null
  let pidB = null
  let cmdA = null
  let cmdB = null
  let portA = null
  let portB = null
  const baseline = await sshListenPorts()

  await check(...IDS[0], async () => {
    // 建第二台引擎。**localPort 必须和种子那台不同**:两条隧道各要一个主机口,
    // 撞了的话第二条起不来(startNode 会自动往上挪,但那会让下面的差集多一个变量)。
    // ⚠️ `id` **必须显式给**:`createHarness`(harness-store.ts:271)不从 name 派生 id,
    //    缺了它直接回「id 只能是字母/数字/下划线/连字符」——2026-08-29 第一次真跑就红在这儿。
    //    而且 id 里不能有空格,所以别顺手用 profile 名拼一个带空格的。
    const made = await api(
      page,
      ([id, profile, port]) =>
        window.api.harness.create({
          id,
          name: `e2e ${profile}`,
          runtime: 'claude-code',
          location: 'remote',
          transport: { kind: 'colima', profile, localPort: port }
        }),
      [ENGINE_B_ID, PROFILE_B, LOCAL_PORT_B]
    )
    ok(made?.ok, `harness.create 应成功(实际 ${JSON.stringify(made?.error ?? made)})`)
    engineB = made.harnesses.find((h) => h.transport?.profile === PROFILE_B)?.id
    ok(engineB, `新引擎应出现在表里(实际 ${JSON.stringify(made.harnesses.map((h) => h.transport?.profile))})`)

    // 推 bundle + 起节点 + 连上(= 向导第 ⑤ 步,harness-ipc.ts:463 的 deployNode)。
    const dep = await api(page, (id) => window.api.harness.provisionNode(id), engineB)
    ok(dep?.ok, `推执行节点应成功。回执:${JSON.stringify(dep).slice(0, 400)}`)

    // 连上了没有 —— 拿能力矩阵当地面真相:连不上时 caps 是拿不到的。
    const caps = await until(async () => (await api(page, (id) => window.api.harness.caps(id), engineB)) ?? null, {
      timeout: 60_000,
      interval: 1000,
      label: `${PROFILE_B} 的能力位取得回来(= 控制面连上了那台节点)`
    })
    ok(caps?.preview === true, `${PROFILE_B} 的 preview 能力位应为 true(实际 ${JSON.stringify(caps)})`)
  })

  /** 在某台引擎上登记项目 + 加一条 dev 按钮。 */
  async function setup(engineId, dir, label) {
    const l = await api(
      page,
      ([d, e, n]) => window.api.harness.addRemoteProject(d, e, n),
      [dir, engineId, `two-vm ${label}`]
    )
    ok(l, `addRemoteProject(${label}) 应回项目列表(null = 被校验拒了)`)
    // ⚠️ 两台上的 dir **同名**(刻意的,见 vmProj 那段),所以不能按 dir 找项目 ——
    //    得按"这一轮新增的那个"找。
    return l.projects
  }

  /** 点一下按钮,等它报出地址。 */
  async function startAndWaitUrl(cmdId, pid, label) {
    const before = (await runUrls()).length
    const r = await api(page, ([c, p]) => window.api.run.start(c, p), [cmdId, pid])
    ok(!r?.error, `${label}:run.start 应起得来(实际 ${JSON.stringify(r)})`)
    const evs = await until(
      async () => {
        const list = await runUrls()
        return list.length > before ? list : null
      },
      { timeout: 60_000, interval: 500, label: `${label}:等 run:url(起 pty + ssh + 建转发)` }
    )
    const ev = evs[evs.length - 1]
    return { ...ev, port: Number(new URL(ev.url).port) }
  }

  await check(...IDS[1], async () => {
    const before = new Set((await api(page, () => window.api.project.list())).projects.map((x) => x.id))
    const listA = await setup('colima', vmProj(), 'A')
    pidA = listA.find((x) => !before.has(x.id))?.id
    ok(pidA, `A 的项目应登记出来(实际 ${JSON.stringify(listA.map((x) => x.dir))})`)

    const mid = new Set(listA.map((x) => x.id))
    const listB = await setup(engineB, vmProj(), 'B')
    pidB = listB.find((x) => !mid.has(x.id))?.id
    ok(pidB, `B 的项目应登记出来 —— 两台上的 dir 同名,靠"这一轮新增的那个"认`)
    ok(pidA !== pidB, `两个项目必须是两条记录(实际 ${pidA} / ${pidB})`)

    const addDev = (pid, mark) =>
      api(page, ([p, ex]) => window.api.run.addCustom({ name: 'dev', exec: ex, cwdRel: '', doc: '' }, p), [
        pid,
        `node serve.cjs ${SAME_PORT} ${mark}`
      ])
    cmdA = (await addDev(pidA, MARK_A)).id
    cmdB = (await addDev(pidB, MARK_B)).id

    const gotA = await startAndWaitUrl(cmdA, pidA, 'A')
    const gotB = await startAndWaitUrl(cmdB, pidB, 'B')
    portA = gotA.port
    portB = gotB.port

    // ★ 地面真相:两台 VM **内部**听的确实都是同一个号。这一条不成立的话,下面两条
    //   验的就不是 4.2 了(而是 PV-2 那个打折版)。各自 ssh 进去数,不看 mac 这边。
    for (const [p, label] of [
      [PROFILE_A, 'A'],
      [PROFILE_B, 'B']
    ]) {
      const listening = await vm(
        p,
        `(ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | grep -c ':${SAME_PORT} ' || true`
      )
      ok(
        Number(listening) > 0,
        `${label}(${p})的 VM 里应该有进程在听 ${SAME_PORT}(实际匹配 ${listening} 行)—— ` +
          `没有的话这一轮验的不是"同号端口"`
      )
    }
  })

  await check(...IDS[2], async () => {
    ok(portA && portB, '前一条得先把两条都起起来')
    // 主机侧两个口必须**不同**:VM 端口同号时,拿 VM 端口当键的实现会在这儿露馅。
    ok(
      portA !== portB,
      `两条转发在主机侧撞了同一个口 ${portA} —— 两台 VM 都听 ${SAME_PORT} 时这就是串台`
    )
    // 而且都不是 VM 里那个号(那说明压根没改写地址)。
    ok(portA !== SAME_PORT && portB !== SAME_PORT, `run:url 的口不该还是 VM 里的 ${SAME_PORT}`)
    // 这一轮相对基线**恰好**多出两条 ssh 监听(A 一条、B 一条)。
    const added = diff(await sshListenPorts(), baseline)
    ok(
      added.includes(portA) && added.includes(portB),
      `本机应有 ${portA} 和 ${portB} 两条 ssh 在听(这一轮新增的是 ${JSON.stringify(added)})`
    )
  })

  await check(...IDS[3], async () => {
    ok(portA && portB, '前面几条得先起得来')
    const bodyA = await (await fetch(`http://127.0.0.1:${portA}/`)).text()
    const bodyB = await (await fetch(`http://127.0.0.1:${portB}/`)).text()
    ok(
      bodyA.includes(MARK_A) && !bodyA.includes(MARK_B),
      `${portA} 应只回 A 的正文(实际「${bodyA.slice(0, 120)}」)`
    )
    ok(
      bodyB.includes(MARK_B) && !bodyB.includes(MARK_A),
      `${portB} 应只回 B 的正文(实际「${bodyB.slice(0, 120)}」)—— 串到 A 去了就是 4.2 的那个洞`
    )
  })

  await check(...IDS[4], async () => {
    // ⚠️ 前面全红时这一条会**空转变绿**:portA/portB 还是 null,`has(null)` 恒 false,
    //    收尾那个 until 一进去就满足。2026-08-29 第一次真跑就是这样 1/5 里那个 1。
    ok(portA && portB && cmdA && cmdB, '前面几条得先真起来,否则这条收尾断言是空转的')
    await api(page, ([c, p]) => window.api.run.stop(c, p), [cmdA, pidA])
    await api(page, ([c, p]) => window.api.run.stop(c, p), [cmdB, pidB])
    // 转发在 pty 的 onExit 里收(terminal.ts:526「无条件收」),要等 ssh 真的退。
    await until(
      async () => {
        const now = await sshListenPorts()
        return !now.has(portA) && !now.has(portB) ? true : null
      },
      { timeout: 30_000, interval: 500, label: `${portA} / ${portB} 两条 ssh 都消失` }
    )
  })

  // 收拾两台上的现场。⚠️ 用 try 包住:清理失败不该把一整轮绿判红。
  for (const p of [PROFILE_A, PROFILE_B]) {
    try {
      await vm(p, `pkill -f "e2e-[t]wovm.*serve\\.cjs" 2>/dev/null; rm -rf "${vmProj()}"; true`)
    } catch (e) {
      console.log(`\x1b[33m⚑ ${p} 的现场没清掉(下一轮会重造,不影响):${e instanceof Error ? e.message : e}\x1b[0m`)
    }
  }
  await app.close().catch(() => {})

  process.exit(report() ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
