// ─────────────────────────────────────────────────────────────────────────────
// H4h 真机接线 —— **真实桌面 Selena**(out/ 产物)把一轮活派进 colima VM 并跑完
// ─────────────────────────────────────────────────────────────────────────────
//
// 和 `e2e/colima/*` 那两支脚本的分工(三者缺一不可,验的东西不重叠):
//
// | | 客户端是谁 | 验什么 |
// |---|---|---|
// | `colima/run-e2e.sh`(H4e) | VM 内的 `e2e-client.mjs` | **协议**:节点 + 权限回控制面 |
// | `colima/h4g-dispatch.sh`(H4g) | mac 上的 `e2e-client.mjs` | **承载**:ssh 隧道 + SIGHUP 干净拆除 |
// | **本文件**(H4h) | **真实 Electron app** | **接线**:app 里那条路真的走得通 |
//
// 接线这一段是前两支**证不到**的,因为它们都绕过了整个桌面侧:registry 选 driver、
// `agent-ipc` 把 `harnessForProject` 传进 `makeSession`、远程项目的 dir 不被 FAIL CLOSED
// 拦下(H4h-1)、renderer 那个登记入口(H4h-2)、执行节点侧建 cwd(H4h-3)。H4g 全绿而
// 「从 app 里一句话都发不进 colima」,就是这一段断了 —— 所以它必须有自己的探针。
//
// ── 为什么是 `manual` 档 ──────────────────────────────────────────────────────
// 三个自足性都不满足:要一台在跑的 colima VM、要 VM 内已完成订阅鉴权(真 token、真额度)、
// 要 mac 的 keychain 可用(safeStorage 取令牌)。前置不齐时**明确 SKIP 并说清缺哪一条**,
// 绝不静默变绿 —— 一个"环境不对就自动通过"的探针比没有更坏。
//
// 跑法:`node e2e/colima-harness-probe.mjs`(先 `npm run build`,harness 的铁律 6 会查)
//
// ── 一个刻意的设计:不点 UI,走 `window.api` ────────────────────────────────────
// 断言打的是 preload 契约那一层,和设置页里那两个控件调的**是同一条路**(settings.tsx 的
// `addRemote()` 就是 `window.api.harness.addRemoteProject`)。选它是因为「派一轮真活 + 逐张
// 放行权限卡」这条链路里,DOM 层的等待会把探针的失败模式从"接线断了"糊成"没找到选择器"。
// 设置页那两格的**画面**由 settings-memory 那类探针管,不在这儿重复。

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { api, check, eq, events, group, launchApp, ok, report, skip, until } from './harness.mjs'
import { butler, tasks } from './seeds.mjs'

const execFileP = promisify(execFile)

// 真模型节拍:看门狗缩到 3s 的话,VM 侧模型正常思考几秒就会被判成"等了 3 秒还没开始回"
// 并补一条 warn(理由同 live.mjs 那条,必须在 launchApp 之前设)。
process.env.SELENA_E2E_REAL_CLOCK = '1'

// ── VM 侧常量:与 src/main/harness/colima-node.ts 同源 ────────────────────────
const SSH_CONFIG = join(homedir(), '.colima/_lima/colima/ssh.config')
const SSH_HOST = 'lima-colima'
const SSH_BASE = ['-F', SSH_CONFIG, '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
/** VM 内沙箱根(= 节点的 SELENA_NODE_CWD_ROOT)。远端项目的 dir 必须落其内。 */
// colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
const VM_WORK = process.env.SELENA_VM_WORK || `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
/** 这一轮用的远端项目目录 —— **刻意不预先创建**:它同时是 H4h-3(节点侧建 cwd)的断言。 */
const VM_PROJ = `${VM_WORK}/e2e-h4h`
const PROBE_FILE = 'h4h-probe.txt'
/**
 * 要被 `rm -rf` 掉的子目录 —— 本探针验「审批真回控制面」的那一手。
 *
 * 为什么偏偏是 `rm -rf`:在默认 `edit` 模式(= SDK 的 `acceptEdits`)下,沙箱内的文件编辑和
 * **绝大多数 Bash 命令都会被 SDK 自己放行**,压根不进 canUseTool —— permission-core.ts:223 的
 * 注释原话是「even though acceptEdits would auto-approve rm inside the sandbox」。递归强删是
 * 设计上**唯一**被显式抬回来问的一类(`shouldForceAsk` → PreToolUse 返回 ask)。
 * 试过又否掉的两条:①`touch`/`cat` —— 不弹卡,而且**本机 harness 一模一样**(对照组实测 0 张卡),
 * 那是 mode 语义不是 colima 的缺陷;②写 cwd 之外 —— 系统提示里就明说了不许,模型直接口头拒绝,
 * 工具压根没调,hook 也就没机会开口。
 */
const DOOMED_DIR = 'h4h-doomed'
const PROBE_TEXT = 'wired-through-the-app'

const TURN_TIMEOUT = 180_000 // 远程一轮 = 隧道 + 部署 + VM 侧起会话,比本地宽松得多

/** 在 VM 里跑一条命令,回 stdout(trim)。失败抛(带 stderr)。 */
async function vm(cmd) {
  const { stdout } = await execFileP('ssh', [...SSH_BASE, SSH_HOST, cmd], { maxBuffer: 4 * 1024 * 1024 })
  return String(stdout).trim()
}

/**
 * 前置体检 —— 缺哪条就报哪条(返回 null 表示齐了)。
 * 每一条都是"不满足则这支探针的结论没有意义"的硬前提,不是可降级的可选项。
 */
async function preflight() {
  if (!existsSync(SSH_CONFIG)) return `没有 ${SSH_CONFIG} —— colima 没起过?`
  try {
    await vm('true')
  } catch (e) {
    return `ssh 进不了 VM(colima 没在跑?):${String(e.message).slice(0, 160)}`
  }
  const cred = await vm('test -s "$HOME"/.claude/.credentials.json && echo yes || echo no')
  if (cred !== 'yes') return 'VM 里没登 Claude(没有 ~/.claude/.credentials.json)'
  if (!existsSync(join(process.cwd(), 'dist/harness-node/selena-harness-node.cjs'))) {
    return '没有 dist/harness-node/selena-harness-node.cjs —— 先跑 `npm run build:harness-node`'
  }
  return null
}

/** VM 内还活着几个执行节点。pattern 里的 `\.` 让 pgrep 的正则**不匹配本命令行自身**(否则恒 ≥1)。 */
const vmNodeCount = async () =>
  Number(await vm('pgrep -f "selena-harness-node\\.cjs" | wc -l | tr -d " "'))

/** 发一轮、边等边把每张权限卡放行,直到 busy 落回 false。返回这一轮的事件。 */
async function turnAllowingAll(page, tabId, prompt, projectId) {
  const mark = (await events(page)).length
  await api(page, ([t, p, pid]) => window.api.agent.send(t, p, { projectId: pid }), [tabId, prompt, projectId])

  // 逐张放行:放行动作和用户点"允许"走的是同一个 respondPermission。
  //
  // ⚠️ "每个工具都回一张卡"是**错的**,第一次这么写红了一轮:tab 默认 mode 是 `edit`,
  // `mapMode('edit') === 'acceptEdits'`(agent-helpers.ts:85)—— SDK 在这个模式下**自己**放行
  // 文件编辑,Write/Edit 压根不进 canUseTool,和 mac 主路径完全一致。加上 permissionOptions 的
  // tier-1 白名单(Read/Glob/Grep/Todo*/Task*)也不弹。所以要验"审批真回到了控制面",得挑一个
  // **acceptEdits 不覆盖**的工具 —— 见 H4h-e 的 prompt 里那条 Bash。
  //
  // 「节点绝不自作主张放行」这条红线因此不等于「每个工具一张卡」,而是:凡是 SDK 路由到
  // canUseTool 的调用,一律 await 控制面(headless-query-driver.ts §3)。
  const answered = new Set()
  /** 每张卡的关键字段 —— 断言要看的不只是"有卡",还有卡上写的是什么(远端 describeToolCall 的产物)。 */
  const cards = []
  const pump = async () => {
    const perms = await api(page, () => window.__perms)
    for (const p of perms) {
      if (answered.has(p.requestId)) continue
      answered.add(p.requestId)
      cards.push({ tool: p.tool, title: p.title, danger: p.danger, allowAlways: p.allowAlways })
      await api(page, (id) => window.api.agent.respondPermission(id, { behavior: 'allow' }), p.requestId)
    }
    return perms.length
  }

  // 先等回合真的开始(busy:true)——直接等 false 会被会话拆除时那条陈旧的 false 骗到(同 live.mjs)。
  //
  // ⚠️ 承载失败(隧道没起来 / VM 侧端口被占 / 令牌不对)在这里表现为**干等到超时**,而不是抛错:
  // `agent.send` 是 fire-and-forget,真正的原因被广播成一条 notice 事件。所以超时前先把 notice
  // 捞出来一起报 —— 否则错误信息只有「等超时:远程回合开始」,查不到任何方向。
  const noticesSoFar = async () =>
    (await events(page))
      .slice(mark)
      .filter((e) => e.kind === 'notice')
      .map((e) => `[${e.level}] ${e.text}`)
  try {
    await until(
      async () => {
        await pump()
        return (await events(page)).slice(mark).some((e) => e.kind === 'busy' && e.busy === true && e.runId === tabId)
      },
      { timeout: 90_000, interval: 500, label: '远程回合开始(含首次部署 bundle + 起隧道)' }
    )
  } catch (e) {
    const ns = await noticesSoFar()
    throw new Error(`${e.message}\n  这一轮广播过的 notice:${ns.length ? '\n    ' + ns.join('\n    ') : '(一条都没有)'}`, {
      cause: e
    })
  }
  const startAt = (await events(page)).slice(mark).findIndex((e) => e.kind === 'busy' && e.busy === true && e.runId === tabId)
  await until(
    async () => {
      await pump()
      return (await events(page))
        .slice(mark + startAt + 1)
        .some((e) => e.kind === 'busy' && e.busy === false && e.runId === tabId)
    },
    { timeout: TURN_TIMEOUT, interval: 1_000, label: '远程回合结束' }
  )
  return { evs: (await events(page)).slice(mark), permCount: answered.size, cards }
}

const main = async () => {
  const missing = await preflight()
  if (missing) {
    group('H4h · colima 真机接线')
    for (const [id, name] of [
      ['H4h-1', '能力矩阵与远端项目登记'],
      ['H4h-2', '一轮真活派进 VM'],
      ['H4h-3', '退出时不留残留']
    ]) {
      skip(id, name, `前置不满足:${missing}`)
    }
    process.exit(report() ? 0 : 1)
  }

  // 起跑前先把上一轮的残留和探针文件清掉 —— 否则「文件在 VM 里」可能是上一轮留下的假绿。
  await vm(`pkill -f "selena-harness-node\\.cjs" 2>/dev/null; rm -rf "${VM_PROJ}"; true`)

  // `homeLinks: ['.colima']`:harness 默认把 HOME 指进临时 profile(铁律 1),而 colima-node.ts
  // 用 `homedir()` 找 ssh.config —— 不开这条缝,ssh 一律 "Can't open user config file",承载起不来。
  // 不用 `realHome:true`:那会把真实 `~/.claude` 一起露出去,这条探针一个字都不需要它。
  const { app, page } = await launchApp({
    seed: { 'butler.json': butler(), 'tasks.json': tasks() },
    homeLinks: ['.colima']
  })

  // ⚠️ 排障可见性:承载失败的**唯一线索**是 main 进程写的 `[colima-node] …`(colima-node.ts 把
  // ssh 子进程的 stdout/stderr 原样转出来),而 playwright 默认把 electron 子进程的 stderr 咽掉,
  // 于是失败长这样:「等超时(90000ms):远程回合开始」—— 一个字都没提 ssh/隧道/端口。
  // 第一次跑就被这么骗了两轮,所以把它接出来。
  const mainLog = []
  const tap = (stream, tag) =>
    stream?.on('data', (d) => {
      const s = String(d)
      mainLog.push(s)
      if (/colima-node|harness|ssh|EADDR/i.test(s)) process.stdout.write(`  ${tag} ${s}`)
    })
  tap(app.process().stderr, '\x1b[2m[main:err]\x1b[0m')
  tap(app.process().stdout, '\x1b[2m[main:out]\x1b[0m')

  group('H4h · colima 真机接线(真 VM / 真 token)')

  let projectId = null

  await check('H4h-a', '注册表里两台 harness:内建本机 + colima(远程)', async () => {
    const hs = await api(page, () => window.api.harness.list())
    eq(hs.length, 2, 'harness 台数')
    eq(hs.find((h) => h.id === 'local')?.location, 'local', 'local 的位置轴')
    const colima = hs.find((h) => h.id === 'colima')
    ok(colima, `注册表里应有 colima(实际 ${JSON.stringify(hs.map((h) => h.id))}）`)
    eq(colima.location, 'remote', 'colima 的位置轴')
    eq(colima.runtime, 'claude-code', 'colima 的运行时轴(接的仍是 Claude Code,只是换了位置)')
  })

  // ⚠️ 2026-08-27 重写:原来这里写死 `rewind:false / fork:false / 项数 === 11`,那是首切当天的
  //    实况。P0(分叉)/ P1(终端)/ P2(回退)/ P4(预览)一路补完之后这三条全过期了 —— 探针
  //    从那时起是**红的**,而红的理由和"接线断了"毫无关系。教训:能力矩阵这种会随期数翻位的
  //    东西,断言要写成「该开的开着」,别写成「一共几项 + 逐位快照」。
  //
  //    这一条同时是**手测单 1.1「五格全绿」的自动化替身**(设计文档 §1)。
  await check('H4h-b', '★ colima 能力矩阵:审批红线恒真 + P0~P4 那五格全开', async () => {
    const caps = await api(page, () => window.api.harness.caps('colima'))
    eq(caps.perToolApproval, true, '逐工具审批(⚠️ 红线:永远真,远程执行不能自己放行工具)')
    eq(caps.resume, true, 'resume')
    // 五格 —— 手测 1.1 数的就是这五个勾。哪一格塌了,对应期数的实现就是回退了。
    eq(caps.fork, true, 'fork(P0:sessions.fork RPC)')
    eq(caps.rewind, true, 'rewind(P2:sessions.rewind RPC + 节点 driver 真调 rewindFiles)')
    eq(caps.terminal, true, 'terminal(P1:ssh 起远端交互 shell)')
    eq(caps.preview, true, 'preview(P4:节点 GET /file)')
    eq(caps.fileRead, true, 'fileRead(P0′:远程文件读)')
  })

  await check('H4h-c', '登记一个只在 VM 里存在的项目目录(dir 手输,不过系统选择器)', async () => {
    const list = await api(page, (d) => window.api.harness.addRemoteProject(d, 'colima', 'H4h 探针'), VM_PROJ)
    ok(list, 'addRemoteProject 应返回新的项目列表(null = 被校验拒了)')
    const p = list.projects.find((x) => x.dir === VM_PROJ)
    ok(p, `列表里应有这个远端项目(实际 ${JSON.stringify(list.projects.map((x) => x.dir))}）`)
    eq(p.harnessId, 'colima', '项目绑的 harness')
    eq(p.kind, 'opened', '项目 kind(位置轴归 harness 记录管,不新开一种 kind)')
    projectId = p.id
  })

  await check('H4h-d', '★ 这个目录没被在 mac 上造出来(造了 = 那份路径又落回宿主 FS)', async () => {
    eq(existsSync(VM_PROJ), false, `宿主上是否存在 ${VM_PROJ}`)
  })

  await check('H4h-e', '★★ 从 app 里发一轮 → 活落在 VM、权限卡回到桌面、文件写进 VM 磁盘', async () => {
    ok(projectId, '前一条得先登记出项目来')
    const { evs, permCount, cards } = await turnAllowingAll(
      page,
      'h4h-tab',
      // 三步各验一件事:Write 验「活真的落在 VM 磁盘上」;mkdir 验「acceptEdits 下的 Bash 照常直放」;
      // rm -rf 验「不可逆操作必须回控制面等人拍板」(见 DOOMED_DIR 的注释)。
      `先用 Write 工具在当前目录建一个文件 ${PROBE_FILE},内容就一行:${PROBE_TEXT};` +
        `再用 Bash 跑 \`mkdir -p ${DOOMED_DIR} && touch ${DOOMED_DIR}/x\`;` +
        `最后用 Bash 跑 \`rm -rf ${DOOMED_DIR}\`。做完只回复"好了"两个字。`,
      projectId
    )

    // ① 权限确实回到了控制面等人拍板(不是节点自作主张放行)—— 卡来自那条 Bash。
    //
    // ⚠️ 排障可见性:这条红掉时最想知道的是「那一轮到底回来了什么」——模型压根没调起来
    // (鉴权失败)、还是调起来了但工具被节点自己放行了?两者的修法完全不同。所以红的时候
    // 把整轮事件流原样贴出来(每条截 220 字),不猜字段名、不做筛选。
    ok(
      permCount > 0,
      '这一轮至少回来一张权限卡(perToolApproval 红线)。整轮事件流:\n      ' +
        (evs.map((e) => JSON.stringify(e).slice(0, 220)).join('\n      ') || '(一条都没有)')
    )
    // 卡上的字是**远端** describeToolCall 画的:递归强删必须是 irreversible,而且不给「始终允许」
    // (allowKey 对不可逆类别刻意缺失,见 permission-core 的 ToolDescription 注释)。
    const rmCard = cards.find((c) => c.tool === 'Bash' && c.danger === 'irreversible')
    ok(rmCard, `应有一张不可逆的 Bash 卡(rm -rf)。实际收到的卡:${JSON.stringify(cards)}`)
    eq(rmCard.allowAlways, false, '不可逆操作不给「始终允许」')

    // ② 工具真的在 VM 侧执行了。Bash 要**两次**(mkdir + rm):少了 mkdir 那次,下面「目录已被删掉」
    //    就会因为"这目录从来没存在过"而假绿。
    const tools = evs.filter((e) => e.kind === 'tool' && e.status === 'start').map((e) => e.tool)
    ok(tools.some((t) => /Write|Edit/.test(String(t))), `应看到 Write 工具事件(实际 ${JSON.stringify(tools)}）`)
    ok(tools.filter((t) => t === 'Bash').length >= 2, `应看到两次 Bash(mkdir 与 rm),实际 ${JSON.stringify(tools)}`)

    // ③ 落盘核对 —— 这一条是整支探针的地面真相:文件在 **VM 的磁盘**上。
    const got = await vm(`cat "${VM_PROJ}/${PROBE_FILE}" 2>/dev/null || echo __MISSING__`)
    ok(got.includes(PROBE_TEXT), `VM 内 ${VM_PROJ}/${PROBE_FILE} 的内容(实际「${got.slice(0, 80)}」)`)
    // 那张卡放行之后 rm 也真在 VM 里跑完了(卡回来了≠操作跑了 —— 中间还隔着一次回程)。
    // 目录**建过**是前提:mkdir 那步若没跑,这条会因为"从来就没有"而假绿,所以连内容一起验。
    const doomed = await vm(`test -e "${VM_PROJ}/${DOOMED_DIR}" && echo still-there || echo gone`)
    eq(doomed, 'gone', `VM 内 ${VM_PROJ}/${DOOMED_DIR} 应已被删掉(放行后 rm 有没有真的执行)`)

    // ④ H4h-3:这个 cwd 是节点侧建出来的(mac 侧从没碰过它)
    eq(existsSync(VM_PROJ), false, '宿主上依然不存在这个目录(目录是节点在 VM 里建的)')

    // ⑤ 没有那句 FAIL CLOSED 的广播 —— 它出现过就说明 dirForProject 又判 null 了
    const closed = evs.filter((e) => e.kind === 'notice' && /目录现在读不到|没有发出去/.test(String(e.text)))
    eq(closed.length, 0, `FAIL CLOSED 广播次数(出现即 H4h-1 回退:${JSON.stringify(closed.slice(0, 1))}）`)
  })

  await check('H4h-f', '★ 关掉 app → ssh 子进程拆除 → VM 内 0 残留(不留孤儿)', async () => {
    const before = await vmNodeCount()
    eq(before, 1, '关之前 VM 内应正好 1 个执行节点(证明上一条真的是它在跑)')
    await app.close()
    // SIGHUP 传导到 VM 侧 node 要一点时间(ssh 断开 → 内核发 HUP → node 退出)。
    // ⚠️ until 判的是 truthy,而这里要等的值恰好是 **0** —— 回 `true` 而不是回计数。
    let after = -1
    await until(
      async () => {
        after = await vmNodeCount()
        return after === 0
      },
      { timeout: 20_000, interval: 1_000, label: 'VM 内节点退出' }
    ).catch(() => {})
    eq(after, 0, 'VM 内残留节点数')
  })

  process.exit(report() ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
