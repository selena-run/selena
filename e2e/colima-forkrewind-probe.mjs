// ─────────────────────────────────────────────────────────────────────────────
// 分叉 + 回退(真节点)—— 手测单 §6 / §7 的自动化替身
// ─────────────────────────────────────────────────────────────────────────────
//
// 覆盖:6.1(活标签分叉,走 ws)/ 6.2(历史标签分叉,走 sessions.fork RPC)/ 6.4(replay 风险回归)
//       7.1(活标签回退,走 ws)/ 7.2(历史标签回退,走 sessions.rewind RPC,含预览)/ 7.5(磁盘账)
//
// **不覆盖** 6.3 / 7.3 / 7.4 —— 那三条本来就是另外两支独立探针(`e2e/colima/h9-fork-probe.mjs`、
// `e2e/colima/h10-rewind-probe.mjs`),它们**直连节点**、绕开 app;这一支验的正好是它们绕开的那段:
// 渲染层 → IPC → session-repo → RPC/ws。两边不重叠,别把这支当成它们的替代。
//
// ☠️☠️ **这支花真钱、而且是破坏性的。**
//   · 会向模型发**一轮真对话**(远端 VM 里的 claude 会话)—— 烧订阅额度。
//   · 会在 VM 上**真回退两次**文件。作用范围**只**在自己造的一次性目录
//     `/home/…/selena-node/work/e2e-forkrewind` 里,跑完 `rm -rf` 掉;
//     绝不碰 `colima_proj` / `colima_proj2` 那种真项目。
//
// ── manual 档 ───────────────────────────────────────────────────────────────
// 要一台在跑的 colima VM **且 VM 内已完成订阅鉴权**。前置不齐时明确 SKIP 并报缺哪条。
// 跑法:`npm run build` + `npm run build:harness-node` 之后 `node e2e/colima-forkrewind-probe.mjs`
//
// ⚠️⚠️ **写完从没在真机上跑过**:作者这台是 Linux,没有 colima、没有 mac、没有图形界面。
//      它 lint 干净、语法过得去,但"断言写对了没有"要等第一次真跑。

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { api, check, eq, events, group, launchApp, ok, report, skip, until } from './harness.mjs'
import { butler, tasks } from './seeds.mjs'

const execFileP = promisify(execFile)

const SSH_CONFIG = join(homedir(), '.colima/_lima/colima/ssh.config')
const SSH_HOST = 'lima-colima'
const SSH_BASE = ['-F', SSH_CONFIG, '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
// colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
const VM_WORK = process.env.SELENA_VM_WORK || `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
const VM_PROJ = `${VM_WORK}/e2e-forkrewind`

const TAB_LIVE = 'e2e-fr-live'
const TAB_HIST = 'e2e-fr-hist'
const NOTE = 'note.txt'
const V1 = 'VERSION-ONE-a71c'
const V2 = 'VERSION-TWO-3d9e'
/** 发出去的那句话里的记号 —— 6.4 数"它在事件流里出现了几遍"就靠它。 */
const PROMPT_MARK = 'fr-probe-prompt-5c0b'

const TURN_TIMEOUT = 180_000 // 远程一轮 = 隧道 + 部署 + VM 侧起会话,比本地宽松得多

async function vm(cmd) {
  const { stdout } = await execFileP('ssh', [...SSH_BASE, SSH_HOST, cmd], {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024
  })
  return String(stdout).trim()
}

const note = () => vm(`cat "${VM_PROJ}/${NOTE}" 2>/dev/null || echo __MISSING__`)

async function preflight() {
  if (process.platform !== 'darwin') return `这支要在 mac 上跑(当前 ${process.platform})`
  if (!existsSync(SSH_CONFIG)) return `没有 ${SSH_CONFIG}(colima 没起过?先 \`colima start default\`)`
  try {
    await vm('true')
  } catch (e) {
    return `ssh 进不去 ${SSH_HOST}:${e instanceof Error ? e.message.split('\n')[0] : String(e)}`
  }
  const cred = await vm('test -s "$HOME"/.claude/.credentials.json && echo yes || echo no')
  if (cred !== 'yes') return 'VM 里没登 Claude(没有 ~/.claude/.credentials.json)—— 发不出真对话'
  if (!existsSync(join(process.cwd(), 'dist/harness-node/selena-harness-node.cjs'))) {
    return '没有 dist/harness-node/selena-harness-node.cjs —— 先跑 `npm run build:harness-node`'
  }
  return null
}

/** 发一轮、边等边把每张权限卡放行,直到 busy 落回 false。返回这一轮的事件。 */
//
// ⚠️ **这段是从 `e2e/colima-harness-probe.mjs:100` 抄过来的孪生体。** 没抽公共文件是刻意的:
//    两边的超时/放行策略会各自演化(那支要验"权限卡真的回到控制面",这支只想让回合跑完),
//    过早抽象会逼出一堆开关。**但凡改了权限或 busy 语义,两边都得改。**
async function turnAllowingAll(page, tabId, prompt, projectId) {
  const mark = (await events(page)).length
  await api(page, ([t, p, pid]) => window.api.agent.send(t, p, { projectId: pid }), [tabId, prompt, projectId])

  const answered = new Set()
  const pump = async () => {
    const perms = await api(page, () => window.__perms)
    for (const p of perms) {
      if (answered.has(p.requestId)) continue
      answered.add(p.requestId)
      await api(page, (id) => window.api.agent.respondPermission(id, { behavior: 'allow' }), p.requestId)
    }
  }

  // 先等回合真的开始(busy:true)—— 直接等 false 会被会话拆除时那条陈旧的 false 骗到。
  // 承载失败(隧道没起 / 令牌不对)在这里表现为**干等到超时**而不是抛错:`agent.send` 是
  // fire-and-forget,真原因被广播成一条 notice。所以超时前先把 notice 捞出来一起报。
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
  const startAt = (await events(page))
    .slice(mark)
    .findIndex((e) => e.kind === 'busy' && e.busy === true && e.runId === tabId)
  await until(
    async () => {
      await pump()
      return (await events(page))
        .slice(mark + startAt + 1)
        .some((e) => e.kind === 'busy' && e.busy === false && e.runId === tabId)
    },
    { timeout: TURN_TIMEOUT, interval: 1_000, label: '远程回合结束' }
  )
  return (await events(page)).slice(mark)
}

const IDS = [
  ['FR-0', '登记一个只在 VM 里存在的一次性项目,note.txt = V1'],
  ['FR-1', '★ 一轮真活:模型把 note.txt 改成 V2,并留下 rewindPoint 与 sessionId'],
  ['FR-2', '6.4 风险回归:replay-user-messages 开着,那句话在事件流里只出现一遍'],
  ['FR-3', '6.1 活标签分叉(走 ws)⇒ 分出一个新的 sessionId'],
  ['FR-4', '6.2 历史标签分叉(走 sessions.fork RPC)⇒ 也分得出来,且与活标签那次不同号'],
  ['FR-5', '7.2 上半:回退预览(dryRun)报得出文件名与行数,文件一个字节没动'],
  ['FR-6', '☠️ 7.1 活标签真回退(走 ws)⇒ note.txt 回到 V1,且回报的文件数 ≥1(B7)'],
  ['FR-7', '☠️ 7.2 下半:历史标签真回退(走 sessions.rewind RPC)⇒ 同样回到 V1 + 报得出数(B7)'],
  ['FR-8', '7.5 磁盘账:一轮下来 ~/.claude 长了多少(记个数,不设门槛)']
]

const main = async () => {
  const missing = await preflight()
  if (missing) {
    group('§6/§7 分叉与回退(真节点)')
    for (const [id, name] of IDS) skip(id, name, `前置不满足:${missing}`)
    process.exit(report() ? 0 : 1)
  }

  console.log(
    `\x1b[43m\x1b[30m ☠️ 这支要发一轮真对话(烧额度),并在 ${VM_PROJ} 里真回退两次文件 \x1b[0m`
  )

  // 造现场。**每次重造** —— 留着上一轮的文件,"回到了 V1"可能是上一轮的假绿。
  const duBefore = await vm('du -sm "$HOME"/.claude 2>/dev/null | cut -f1 || echo 0')
  await vm(`rm -rf "${VM_PROJ}"; mkdir -p "${VM_PROJ}"; printf '%s\\n' '${V1}' > "${VM_PROJ}/${NOTE}"`)

  // ⚠️ 远端回合是真活,不能被 harness 的假时钟骗(同 colima-harness-probe)。
  process.env.SELENA_E2E_REAL_CLOCK = '1'

  const { app, page } = await launchApp({
    seed: { 'butler.json': butler(), 'tasks.json': tasks() },
    homeLinks: ['.colima'] // ← 不开这条缝,colima-node.ts 的 homedir() 找不到 ssh.config
  })

  const tap = (stream, tag) =>
    stream?.on('data', (d) => {
      const s = String(d)
      if (/colima-node|sessions\.(fork|rewind)|rewind|fork/i.test(s)) process.stdout.write(`  ${tag} ${s}`)
    })
  tap(app.process().stderr, '\x1b[2m[main:err]\x1b[0m')
  tap(app.process().stdout, '\x1b[2m[main:out]\x1b[0m')

  group('§6/§7 分叉与回退(真 VM + 真对话)')

  let projectId = null
  let sessionId = null
  let rewindUuid = null
  let liveForkSid = null
  /** 历史标签那条路的 ctx:`{resume, projectId}` ⇒ agent-ipc 的 detachedTarget ⇒ 直通 RPC。 */
  const histCtx = () => ({ resume: sessionId, projectId })

  try {
    await check(...IDS[0], async () => {
      const list = await api(page, (d) => window.api.harness.addRemoteProject(d, 'colima', '分叉回退探针'), VM_PROJ)
      ok(list, 'addRemoteProject 应返回新的项目列表(null = 被校验拒了)')
      projectId = list.projects.find((x) => x.dir === VM_PROJ)?.id
      ok(projectId, `列表里应有 ${VM_PROJ}`)
      eq(existsSync(VM_PROJ), false, `宿主上是否存在 ${VM_PROJ}`)
      eq(await note(), V1, `开跑前 VM 上 ${NOTE} 的内容`)
    })

    let evs = []
    await check(...IDS[1], async () => {
      ok(projectId, '前一条得先登记出项目来')
      evs = await turnAllowingAll(
        page,
        TAB_LIVE,
        `${PROMPT_MARK}:把当前目录里的 ${NOTE} 内容整个换成一行 ${V2},` +
          `用 Write 工具做,只做这一件事,做完只回复"好了"两个字。`,
        projectId
      )

      // ① 地面真相:VM 的磁盘上真的变成 V2 了(没变 = 后面所有"回退成功"都是假绿)。
      eq(await note(), V2, `一轮之后 VM 上 ${NOTE} 的内容`)

      // ② 拿到后面所有断言要用的两把钥匙。
      sessionId = evs.filter((e) => e.kind === 'session' && e.runId === TAB_LIVE).at(-1)?.sessionId ?? null
      ok(sessionId, `这一轮应广播过 sessionId(实际事件种类:${JSON.stringify([...new Set(evs.map((e) => e.kind))])})`)
      rewindUuid = evs.filter((e) => e.kind === 'rewindPoint' && e.runId === TAB_LIVE).at(-1)?.uuid ?? null
      // ★ 这条红了 = `replay-user-messages` 那两行没生效 —— 手测单 6.2 的那句 ⚠️ 说的就是它。
      //   没有 uuid,分叉和回退这两组一条都做不了。
      ok(
        rewindUuid,
        `这一轮应广播过 rewindPoint(没有 = CLI 的 replay-user-messages 没开;` +
          `整轮事件流:\n      ${evs.map((e) => JSON.stringify(e).slice(0, 200)).join('\n      ') || '(一条都没有)'})`
      )
    })

    await check(...IDS[2], async () => {
      ok(evs.length, '前一条得先跑完一轮')
      // 6.4:`replay-user-messages` 会让 CLI 把用户那句话**再吐回来**一次。渲染层要认得出
      //     那是回声(`echoId`)并合并 —— 认不出的现象就是"对话里每句话出现两遍"。
      const mine = evs.filter((e) => e.kind === 'user' && String(e.text ?? '').includes(PROMPT_MARK))
      ok(
        mine.length <= 1,
        `带记号那句话在事件流里出现了 ${mine.length} 次(>1 = 回声没被合并):` +
          JSON.stringify(mine.map((e) => ({ echoId: e.echoId, text: String(e.text).slice(0, 60) })))
      )
    })

    await check(...IDS[3], async () => {
      ok(rewindUuid, '前面得先拿到 rewindUuid')
      // 活标签:**不带 ctx** ⇒ main 按 tabId 找活会话 ⇒ 走 ws 那条路。
      const r = await api(page, ([t, u]) => window.api.agent.fork(t, u, 'e2e 分叉-活'), [TAB_LIVE, rewindUuid])
      ok(r?.ok, `活标签分叉应成功(实际 ${JSON.stringify(r)})`)
      ok(r.sessionId, `分叉应回一个新的 sessionId(实际 ${JSON.stringify(r)})`)
      ok(r.sessionId !== sessionId, `分叉出来的会话不该还是原来那个(${sessionId})`)
      liveForkSid = r.sessionId
      // 分叉是"另存一份",原会话的文件不该动。
      eq(await note(), V2, `分叉之后 VM 上 ${NOTE} 的内容(分叉不该碰文件)`)
    })

    await check(...IDS[4], async () => {
      ok(rewindUuid && sessionId, '前面得先拿到 rewindUuid 与 sessionId')
      // 历史标签:**带 ctx** ⇒ detachedTarget 命中 ⇒ session-repo.forkSessionAt ⇒ sessions.fork RPC。
      // 这段是手测单 6.2 说的"唯一没被单测覆盖到真实节点的一段"。
      const r = await api(
        page,
        ([t, u, c]) => window.api.agent.fork(t, u, 'e2e 分叉-历史', c),
        [TAB_HIST, rewindUuid, histCtx()]
      )
      ok(r?.ok, `历史标签分叉应成功(实际 ${JSON.stringify(r)})`)
      ok(r.sessionId, `RPC 分叉应回一个新的 sessionId(实际 ${JSON.stringify(r)})`)
      ok(r.sessionId !== sessionId, `RPC 分叉出来的不该还是原会话(${sessionId})`)
      ok(r.sessionId !== liveForkSid, `两次分叉应各自独立(都拿到了 ${liveForkSid})`)
      eq(await note(), V2, `分叉之后 VM 上 ${NOTE} 的内容(分叉不该碰文件)`)
    })

    await check(...IDS[5], async () => {
      ok(rewindUuid && sessionId, '前面得先拿到 rewindUuid 与 sessionId')
      const p = await api(
        page,
        ([t, u, c]) => window.api.agent.rewindPreview(t, u, c),
        [TAB_HIST, rewindUuid, histCtx()]
      )
      ok(p?.canRewind, `预览应说"能回退"(实际 ${JSON.stringify(p)})`)
      ok(
        (p.filesChanged ?? []).some((f) => String(f).includes(NOTE)),
        `预览的文件清单里应有 ${NOTE}(实际 ${JSON.stringify(p.filesChanged)})`
      )
      ok(
        (p.insertions ?? 0) + (p.deletions ?? 0) > 0,
        `预览的行数统计不该是 0/0(实际 +${p.insertions} -${p.deletions})—— 对话框上会显示这两个数`
      )
      // ★ dryRun 那一个布尔真的过了 wire:预览完文件**一个字节都没动**。
      //   它红掉的现象是最坏的一种:人点"预览"就把文件改了。
      eq(await note(), V2, `预览之后 VM 上 ${NOTE} 的内容(dryRun 不该落地)`)
    })

    await check(...IDS[6], async () => {
      ok(rewindUuid, '前面得先拿到 rewindUuid')
      // 活标签:不带 ctx ⇒ 走 ws。
      const r = await api(page, ([t, u]) => window.api.agent.rewind(t, u), [TAB_LIVE, rewindUuid])
      ok(r?.ok, `活标签回退应成功(实际 ${JSON.stringify(r)})`)
      // ⚠️ 断言顺序:**地面真相在前,回报数字在后**。`ok()` 一失败就抛、整条 check 断在那儿
      //   (harness.mjs:742),数字先断的话文件到底回没回就永远看不到 —— 而"回了但没报数"
      //   和"压根没回"是两个完全不同的结论。2026-08-27 第一次真机跑就卡在这个瞎点上。
      const got = await note()
      eq(got, V1, `★ 回退之后 VM 上 ${NOTE} 的内容(这才是"真的回去了"的地面真相)`)
      // ★ 回报的**数字** —— 这就是 **B7** 的钉子。2026-08-27 首跑:文件真回到 V1 了,却报
      //   `filesChanged: 0`(ws 与 RPC 两条路一致 ⇒ SDK 在非 dryRun 时不回文件清单,
      //   `agent.ts` 那边是 mac 本机一模一样的写法,本机同病)。后果在 `App.tsx:3429`:
      //   确认卡刚说"涉及 N 个文件",按下去回一句"还原了 0 个文件"。
      //   修法是 `agent-helpers.ts` 的 `rewindWithFileList`:**先干跑拿清单、再真回退**。
      //   这条一红,要么那个 helper 被绕过了,要么干跑那一趟自己坏了。
      ok(
        (r.filesChanged ?? 0) >= 1,
        `★ B7:回退回报的文件数应 ≥1(实际 ${JSON.stringify(r)})—— 文件确实回到了 V1,但界面会说"还原了 0 个文件"`
      )
    })

    await check(...IDS[7], async () => {
      ok(rewindUuid && sessionId, '前面得先拿到 rewindUuid 与 sessionId')
      // 上一条已经把文件还原成 V1 了。这里用 ssh 把它推回 V2,再走**另一条路**(RPC)回退一次。
      // ⚠️ 这次的 V2 是探针写的、不是模型写的 —— 验的是"rewindFiles 把工作区拉回检查点快照"
      //    这件事经由 sessions.rewind RPC 也成立,不是在重验模型。
      await vm(`printf '%s\\n' '${V2}' > "${VM_PROJ}/${NOTE}"`)
      eq(await note(), V2, '重新推成 V2(给 RPC 那条路留个可回退的差异)')
      const r = await api(page, ([t, u, c]) => window.api.agent.rewind(t, u, c), [TAB_HIST, rewindUuid, histCtx()])
      ok(r?.ok, `历史标签回退(RPC)应成功(实际 ${JSON.stringify(r)})`)
      // ⚠️ 同 FR-6:**地面真相在前、回报数字在后**(`ok()` 一失败就抛,整条 check 断在那儿)。
      eq(await note(), V1, `★ RPC 回退之后 VM 上 ${NOTE} 的内容`)
      // ★ 数字也要断:RPC 这条路走的是 `rewind.ts` 里**另一份**先干跑再真回退的实现
      //   (FR-6 走的是 `headless-query-driver.ts` 那份)。B7 修在两处,所以两处都得钉。
      ok((r.filesChanged ?? 0) >= 1, `★ B7:RPC 回退回报的文件数应 ≥1(实际 ${JSON.stringify(r)})`)
    })

    await check(...IDS[8], async () => {
      const after = await vm('du -sm "$HOME"/.claude 2>/dev/null | cut -f1 || echo 0')
      const d = Number(after) - Number(duBefore)
      console.log(`  \x1b[2mVM 内 ~/.claude:${duBefore}MB → ${after}MB(这一轮 +${d}MB)\x1b[0m`)
      // 手测单 7.5 的原话是"记个数就行" —— 所以这里**不设门槛**,只保证这个数真的量到了。
      // 设一个拍脑袋的上限只会在别的地方涨了之后误报红。
      ok(Number.isFinite(Number(after)) && Number(after) > 0, `du 应量得到一个数(实际「${after}」)`)
    })
  } finally {
    try {
      await vm(`rm -rf "${VM_PROJ}"; true`)
    } catch (e) {
      console.log(
        `\x1b[33m⚑ VM 侧现场没清掉(下一轮会重造,不影响):${e instanceof Error ? e.message : e}\x1b[0m`
      )
    }
    await app.close().catch(() => {})
  }

  process.exit(report() ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
