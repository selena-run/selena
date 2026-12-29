// ─────────────────────────────────────────────────────────────────────────────
// 引擎停掉之后 —— 手测单 3.4(终端里那句人话)+ 5.7(隧道不通)的自动化替身
// ─────────────────────────────────────────────────────────────────────────────
//
// ☠️ **这支会把用户的 colima VM 停掉再启回来。** 那期间这台 mac 上**所有**远程项目都不可用
//    (别的探针、正在跑的会话、开着的终端一起断)。跑完在 `finally` 里 `colima start default`
//    起回来;起不回来会印一条红字告诉你手动怎么救。**别和别的 colima 探针并行跑。**
//
//    「怎么停引擎」这件事本身是手测单 3.4 的一条结论:Selena 界面里**没有**「停止引擎」入口
//    (`harness:*` 那 23 条 IPC 里只有建 VM 的 `provision-vm`,没有 stop/start)。所以探针和人
//    一样,只能在终端里 `colima stop default`。
//
// ── 覆盖 ────────────────────────────────────────────────────────────────────
//  3.4(main 半):引擎停掉后开终端 ⇒ 数据流里是 `SSH_FAIL_MSG` 那句人话,退出是 (255, 'exit')。
//  3.4(面板半):(255,'exit') 正是 `drawerExitNote` 判"别关面板"的那一组入参 —— 映射本身由
//               `src/renderer/src/editor/terminal-exit.test.ts` 覆盖,这里断的是**它真的收到这组数**。
//  5.7(wire 半):隧道断着的时候 `fs.previewUrl` **仍然给票**(失败要留在取字节那一跳,才有机会
//               把 502 的正文换成"隧道不通";提前回 null 的现象是一个空白 iframe),
//               而 `agent.sessions()` 走的是**读得到**的那条三态回执 ⇒ 断它的 `error` 是人话。
//
// ── 5.7 那句人话:一度以为"只能人眼看",判错了(2026-08-27 修正)────────────────────
// 原判:生产 CSP 是 `connect-src 'self'`,页面里 `fetch('selena-preview://…')` 一律被拦;
// iframe 又跨源(opaque origin),`contentDocument` 也读不到。**前半没错,结论错了** ——
// 那都是**渲染层**的规矩,而 `protocol.handle` 挂在默认 session 上,**主进程**的 `net.fetch`
// 走同一个 handler、拿到同一份字节。ED-3b 于是直接断那句正文(`harness.mjs:mainFetch`)。
// 留给人眼的只剩「它真的被画在那块 iframe 里」。
// (§9.2 还建议「别停 colima,pkill 掉那条 ssh 就够」—— 那对 5.7 成立,但 3.4 要的是"引擎真的
//  不在了",pkill 掉隧道之后 registry 会自愈重连,复现不出来。所以这支老老实实停引擎。)
//
// ── manual 档 ───────────────────────────────────────────────────────────────
// 跑法:`npm run build` + `npm run build:harness-node` 之后 `node e2e/colima-engine-down-probe.mjs`
//
// ⚠️⚠️ **写完从没在真机上跑过**:作者这台是 Linux,没有 colima、没有 mac、没有图形界面。

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { api, check, eq, group, lacks, launchApp, mainFetch, ok, report, skip, until } from './harness.mjs'
import { butler, tasks } from './seeds.mjs'

const execFileP = promisify(execFile)

const SSH_CONFIG = join(homedir(), '.colima/_lima/colima/ssh.config')
const SSH_HOST = 'lima-colima'
const SSH_BASE = ['-F', SSH_CONFIG, '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
// colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
const VM_WORK = process.env.SELENA_VM_WORK || `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
const VM_PROJ = `${VM_WORK}/e2e-enginedown`
const PROFILE = 'default'

/** `SSH_FAIL_MSG`(src/main/terminal.ts)里挑出来的两片。挑片不挑整句:那句话是人话,
 *  措辞会被润色;这两片一片是**判据**(点破"上面是 ssh 自己的话")、一片是**下一步**。 */
const FAIL_FRAGMENTS = ['上面那行是 ssh 自己的话', 'colima start']
const OK_MARK = 'engine-down-probe-baseline-6a2f'

async function vm(cmd) {
  const { stdout } = await execFileP('ssh', [...SSH_BASE, SSH_HOST, cmd], { timeout: 60_000 })
  return String(stdout).trim()
}

const colima = (verb, timeout) =>
  execFileP('colima', [verb, PROFILE], { timeout, maxBuffer: 4 * 1024 * 1024 }).then(
    (r) => `${r.stdout}${r.stderr}`,
    (e) => {
      throw new Error(`colima ${verb} ${PROFILE} 失败:${String(e?.stderr || e?.message).slice(0, 400)}`)
    }
  )

async function preflight() {
  if (process.platform !== 'darwin') return `这支要在 mac 上跑(当前 ${process.platform})`
  if (!existsSync(SSH_CONFIG)) return `没有 ${SSH_CONFIG}(colima 没起过?先 \`colima start ${PROFILE}\`)`
  try {
    await execFileP('colima', ['version'], { timeout: 30_000 })
  } catch {
    return 'PATH 上没有 `colima` —— 这支要靠它停机再起机'
  }
  try {
    await vm('true')
  } catch (e) {
    return `ssh 进不去 ${SSH_HOST}(引擎得先是**跑着**的,这支才有"停掉"可言):${
      e instanceof Error ? e.message.split('\n')[0] : String(e)
    }`
  }
  if (!existsSync(join(process.cwd(), 'dist/harness-node/selena-harness-node.cjs'))) {
    return '没有 dist/harness-node/selena-harness-node.cjs —— 先跑 `npm run build:harness-node`'
  }
  return null
}

const IDS = [
  ['ED-0', '对照组:引擎还在时,远程终端跑得通(否则下面那句人话可能只是环境本来就坏)'],
  ['ED-1', '★ 3.4 引擎停掉后开终端 ⇒ 数据流里是 SSH_FAIL_MSG 那句人话,不是一屏 ssh 原文'],
  ['ED-2', '3.4 后半:退出是 (255, "exit") —— drawerExitNote 判"别关面板"的那一组入参'],
  ['ED-3', '5.7(wire 半)隧道断着时 previewUrl 仍给票,失败留在取字节那一跳'],
  ['ED-3b', '★ 5.7 那句人话:预览票的正文是"连不上这台节点(隧道不通)",且和"节点太旧"分得开'],
  ['ED-4', '5.7 兄弟路:agent.sessions() 的三态回执给的是人话,不是"这个项目还没聊过"'],
  ['ED-5', '收尾:引擎起回来,远程终端又通了']
]

const main = async () => {
  const missing = await preflight()
  if (missing) {
    group('§3.4/§5.7 引擎停掉之后')
    for (const [id, name] of IDS) skip(id, name, `前置不满足:${missing}`)
    process.exit(report() ? 0 : 1)
  }

  console.log(
    `\x1b[41m\x1b[97m ☠️ 这支要 \`colima stop ${PROFILE}\` 再 \`colima start ${PROFILE}\` \x1b[0m` +
      ` \x1b[33m期间这台 mac 上所有远程项目都会断。别和别的 colima 探针并行跑。\x1b[0m`
  )

  await vm(`mkdir -p "${VM_PROJ}"; printf '%s' '<!doctype html><p>hi</p>' > "${VM_PROJ}/index.html"`)

  process.env.SELENA_E2E_REAL_CLOCK = '1'
  const { app, page } = await launchApp({
    seed: { 'butler.json': butler(), 'tasks.json': tasks() },
    homeLinks: ['.colima'] // ← 不开这条缝,colima-node.ts 的 homedir() 找不到 ssh.config
  })

  // 终端的数据/退出旁路:onData / onExit 都是 preload 那层的广播,不经渲染层的 xterm。
  await api(page, () => {
    window.__term = {}
    const slot = (id) => (window.__term[id] ??= { data: '', exit: null })
    window.api.terminal.onData((id, d) => {
      slot(id).data += d
    })
    window.api.terminal.onExit((id, code, reason, signal) => {
      slot(id).exit = { code, reason, signal }
    })
  })
  const term = (id) => api(page, (t) => window.__term[t] ?? null, id)

  /**
   * 起一路终端、等它退出(或超时)。回 `{data, exit}`。
   *
   * ⚠️⚠️ **不许传 `command`** —— `terminal.ts:634-642` 那段 ⚠️ 是刻意的:带 `command` 的那一路
   *   是登录终端(`claude auth login`,pty 起在**这台 mac 上**),**故意不填 `remoteVia`**,
   *   于是对远程项目会被下面那道闸挡下、回一句"没说清要开在哪台机器上"的人话。
   *   2026-08-27 真机上 ED-0/ED-5 就是这么红的 —— 探针姿势错了,不是产品的洞。
   *   要在远程终端里跑一条命令,只有一条路:不带 command 起**交互 shell**,再 `write` 进去。
   */
  async function runTerm(termId, projectId, timeout) {
    await api(page, ([t, p]) => window.api.terminal.start(t, 80, 24, undefined, p), [termId, projectId])
    try {
      await until(async () => (await term(termId))?.exit != null, {
        timeout,
        interval: 500,
        label: `终端 ${termId} 退出`
      })
    } catch {
      /* 超时也把手上有的数据交出去 —— 断言那边报得比"等超时"清楚 */
    }
    return (await term(termId)) ?? { data: '', exit: null }
  }

  /**
   * 起一路**远程交互 shell**,往里打一行命令,等它回显 `OK_MARK`,再 `exit` 收尾。
   * 回 `{data, exit, sawMark}`。
   */
  async function shellEcho(termId, projectId, timeout) {
    await api(page, ([t, p]) => window.api.terminal.start(t, 80, 24, undefined, p), [termId, projectId])
    // 先等 shell 真起来(ssh 进 VM + 起 pty,冷的时候要一两秒),再喂命令 ——
    // 打得太早会喂给一个还没接管 stdin 的 pty,那一行就丢了。
    await until(async () => ((await term(termId))?.data ?? '').length > 0, {
      timeout: 30_000,
      interval: 300,
      label: `终端 ${termId} 吐出第一片数据`
    }).catch(() => {})
    await api(page, ([t, d]) => window.api.terminal.write(t, d), [termId, `echo ${OK_MARK}\n`])
    let sawMark = false
    await until(
      async () => {
        // 回显里必然也有我们打进去的那一行(`echo <MARK>`),所以数**出现了几次**:
        // ≥2 才说明 shell 真的执行了它,而不是只把击键回显出来。
        const d = (await term(termId))?.data ?? ''
        sawMark = d.split(OK_MARK).length - 1 >= 2
        return sawMark
      },
      { timeout, interval: 500, label: `终端 ${termId} 回显 ${OK_MARK}` }
    ).catch(() => {})
    await api(page, (t) => window.api.terminal.write(t, 'exit\n'), termId)
    await until(async () => (await term(termId))?.exit != null, {
      timeout: 20_000,
      interval: 500,
      label: `终端 ${termId} 退出`
    }).catch(() => {})
    return { ...((await term(termId)) ?? { data: '', exit: null }), sawMark }
  }

  let projectId = null
  let stopped = false
  /** ED-3 拿到的那张预览票 —— ED-3b 要拿它去主进程取正文。 */
  let ticket = null

  try {
    group('§3.4/§5.7 引擎停掉之后(真停机)')

    await check(...IDS[0], async () => {
      const list = await api(page, (d) => window.api.harness.addRemoteProject(d, 'colima', '停机探针'), VM_PROJ)
      ok(list, 'addRemoteProject 应返回新的项目列表(null = 被校验拒了)')
      projectId = list.projects.find((x) => x.dir === VM_PROJ)?.id
      ok(projectId, `列表里应有 ${VM_PROJ}`)
      // `agent.sessions()` 认的是**当前项目**(没有 projectId 形参),ED-4 要用,这里先切过去。
      await api(page, (p) => window.api.project.setCurrent(p), projectId)

      const t = await shellEcho('ed-baseline', projectId, 60_000)
      ok(t.sawMark, `引擎还在时远程交互 shell 应执行并回显 ${OK_MARK}(实际「${t.data.slice(-500)}」)`)
    })

    // ── 停机 ────────────────────────────────────────────────────────────────
    console.log(`  \x1b[2m… colima stop ${PROFILE}(这一步慢,几十秒起)\x1b[0m`)
    await colima('stop', 240_000)
    stopped = true
    // 停机命令返回 ≠ ssh 立刻不通。等到真的连不上为止,否则 ED-1 会撞上一个"还没死透"的 VM。
    await until(
      async () =>
        await vm('true').then(
          () => false,
          () => true
        ),
      { timeout: 120_000, interval: 2_000, label: 'VM 真的连不上了' }
    )

    await check(...IDS[1], async () => {
      ok(projectId, '前面得先登记出项目来')
      const t = await runTerm('ed-down', projectId, 90_000)
      for (const frag of FAIL_FRAGMENTS) {
        ok(
          t.data.includes(frag),
          `终端数据流里应含「${frag}」(这是 SSH_FAIL_MSG 的片段)。实际最后 600 字:` +
            `\n      「${t.data.slice(-600)}」`
        )
      }
      // 那句人话得**跟在** ssh 自己的抱怨后面,不是替换掉它 —— 原文对排查有用。
      ok(
        /ssh|Host key|Connection|refused|closed|timed out|No route/i.test(t.data),
        `ssh 自己那行原文也该留着(实际「${t.data.slice(-600)}」)`
      )
    })

    await check(...IDS[2], async () => {
      const t = await term('ed-down')
      ok(t?.exit, `应收到一条 terminal:exit(没收到 = 那一路挂在半空,面板会一直转圈)`)
      eq(t.exit.reason, 'exit', `退出原因(整条:${JSON.stringify(t.exit)})`)
      eq(t.exit.code, 255, `退出码 —— ssh 自己失败恒 255,SSH_FAIL_MSG 那道判据就架在这个数上`)
      // (255,'exit') ⇒ `drawerExitNote` 回一句非空的提示 ⇒ 面板留在原地。
      // 那个映射本身由 terminal-exit.test.ts 覆盖;这里断的是**它真的收到了这组数**。
      ok(
        !(t.exit.reason === 'killed' || (t.exit.reason === 'exit' && t.exit.code === 0)),
        `这组入参会让 drawerExitNote 回 null(=面板自己关掉,把那句话一起撕走):${JSON.stringify(t.exit)}`
      )
    })

    await check(...IDS[3], async () => {
      ok(projectId, '前面得先登记出项目来')
      const url = await api(page, (p) => window.api.fs.previewUrl('index.html', p), projectId)
      ok(
        typeof url === 'string' && url.startsWith('selena-preview://'),
        `隧道断着不该让 previewUrl 提前回 null(回 null 的现象是一个空白 iframe,` +
          `那句"连不上这台节点(隧道不通)"就没机会出现)。实际 ${JSON.stringify(url)}`
      )
      ticket = url
    })

    await check(...IDS[4], async () => {
      ok(ticket, 'ED-3 得先拿到那张预览票')
      // 主进程取同一张票的正文 —— CSP 是渲染层的规矩,这一层没有(见文件头那段修正)。
      const r = await mainFetch(app, ticket)
      ok(!r.err, `主进程 net.fetch 取不到 selena-preview:// —— 这是**探针机制**的问题,不是产品:${r.err}`)

      ok(
        r.body.includes('隧道不通') || r.body.includes('连不上这台节点'),
        `502 的正文该点破"连不上这台节点"(status=${r.status} / 正文「${r.body.slice(0, 200)}」)`
      )
      // ★ 最值钱的一条:「隧道不通」和「节点太旧」**都是 502**,分不开的话用户会被指去
      //   重推节点(而节点没问题,VM 压根没起来)。这两句话的分岔在 remoteFileFetch 的 kind 上。
      lacks(r.body, '节点太旧', '引擎不在时不该说成"节点太旧"(那会把人指去重推节点)')
      ok(r.body.includes('colima status'), `正文该给出下一步(先确认 VM 起着)。实际「${r.body.slice(0, 200)}」`)
      eq(r.status, 502, '状态码 —— 404 留给"文件真没了",连不上必须是 502')
      ok(r.type.startsWith('text/plain'), `Content-Type 得是 text/plain 才会被画出来(实际「${r.type}」)`)
    })

    await check(...IDS[5], async () => {
      const r = await api(page, () => window.api.agent.sessions())
      // ★ 靶子是"读不到"和"没聊过"分不分得开。分不开的现象:侧栏一句「暂无历史对话」,
      //   而几百段会话正躺在 VM 里 —— 用户会以为记录丢了。
      ok(r?.error, `引擎不在时 sessions() 必须带 error(实际 ${JSON.stringify(r).slice(0, 300)})`)
      ok(
        /节点|隧道|连不上|读不到/.test(String(r.error)),
        `那句 error 该是人话、点名节点或隧道(实际「${r.error}」)`
      )
    })
  } finally {
    // ── 起回来 ──────────────────────────────────────────────────────────────
    if (stopped) {
      try {
        console.log(`  \x1b[2m… colima start ${PROFILE}(这一步更慢,一两分钟)\x1b[0m`)
        await colima('start', 420_000)
        await until(
          async () =>
            await vm('true').then(
              () => true,
              () => false
            ),
          { timeout: 180_000, interval: 3_000, label: 'VM 又连得上了' }
        )
        await check(...IDS[6], async () => {
          ok(projectId, '前面得先登记出项目来')
          const t = await shellEcho('ed-back', projectId, 90_000)
          ok(t.sawMark, `引擎起回来之后远程交互 shell 应又能回显 ${OK_MARK}(实际「${t.data.slice(-500)}」)`)
        })
        await vm(`rm -rf "${VM_PROJ}"; true`).catch(() => {})
      } catch (e) {
        console.error(
          `\x1b[41m\x1b[97m ☠️ 引擎没起回来 \x1b[0m \x1b[31m这台 mac 上的远程项目现在全是断的。` +
            `手动救:\`colima start ${PROFILE}\`。原因:${e instanceof Error ? e.message : String(e)}\x1b[0m`
        )
        process.exitCode = 1
      }
    }
    await app.close().catch(() => {})
  }

  process.exit(report() ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  console.error(
    `\x1b[33m⚑ 探针半路挂了。如果它已经跑过 \`colima stop\`,现在自己确认一句:` +
      `\`colima status ${PROFILE}\`,必要时 \`colima start ${PROFILE}\`。\x1b[0m`
  )
  process.exit(1)
})
