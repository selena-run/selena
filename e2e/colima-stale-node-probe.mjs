// ─────────────────────────────────────────────────────────────────────────────
// 「节点太旧」三条话术 —— 手测单 §8(8.0 ~ 8.4)的自动化替身
// ─────────────────────────────────────────────────────────────────────────────
//
// 手测单 8.0 的原文是 `git stash push -- src/main/harness/node` → 重新 build → 停机再启。
// 那套动作在自动化里太脏(动工作树 = 一次中断就把人的改动埋进 stash)。这里换成**等价但可逆**
// 的做法:直接在**产物** `dist/harness-node/selena-harness-node.cjs` 上按字节改三个字面量,
// 让节点认不出这三条路,推上去;跑完把备份原样写回、再推一次。工作树一个字节都不碰。
//
//   `case "sessions.fork":`   → `case "sessions.fork@stale":`    ⇒ 落 default ⇒ 回「不认识的 op:…」
//   `case "sessions.rewind":` → `case "sessions.rewind@stale":`  ⇒ 同上
//   `if (path === "/file") {` → `if (path === "/file@stale") {`  ⇒ 落 entry.ts:297 那个裸 404
//
// ⚠️ **刻意不动 `case "sessions.list":`。** 8.1/8.2/8.3 一条都不需要它,而控制面在连接/登记
//    远端项目时会走会话枚举 —— 一起打坏的话,失败会提前到 `addRemoteProject`,后面三条全变
//    成"没跑成"而不是"验过了"。爆炸半径小一点。
//
// ── 为什么这支**不烧一分钱 token** ──────────────────────────────────────────────
// `session-repo.ts` 的 `forkSessionAt` / `rewindSessionAt` 对远程项目是**直通 RPC**的:
// sessionId 和 uuid 都没有本地预校验。所以一个编出来的 `{resume:'…', projectId}` 就够把
// 那条路走到底 —— 不需要真会话,不需要发一句话。(这也是 §9.4 建议"④ 第二个跑"的底气。)
//
// ── 8.3 那句人话:一度以为"只能人眼看",判错了(2026-08-27 修正)────────────────────
// 原判是这么写的:生产 CSP 是 `connect-src 'self'`,页面里 `fetch('selena-preview://…')`
// 一律被拦;iframe 的 document 又跨源(opaque origin),`contentDocument` 也读不到 ——
// 所以只验 wire 半。**前半没错,结论错了**:CSP 和跨源都是**渲染层**的规矩,而
// `protocol.handle` 挂在默认 session 上,**主进程**的 `net.fetch` 走同一个 handler、
// 拿到同一份字节。于是 SN-3b 直接断那句正文(`harness.mjs:mainFetch`)。
// **2026-09-21:上一句后面原来跟着的那条缺口(「仍然留给人眼的只有它真的被 Chromium 画在
// 那块 iframe 里」)也补掉了。** 设计文档 那个实验做掉了:主进程的
// `WebFrameMain.executeJavaScript` **读得到** opaque origin 的 iframe(`labs/
// _webframe-opaque-origin-lab.mjs` 5/5)。SN-3b 现在把票装进一个真 iframe(带生产那份
// `sandbox="allow-scripts"`)再用 `harness.mjs:frameDom()` 读一次正文 —— 「被发出」和
// 「被画出来」两半都是硬断言了。
// 另一半 wire 判据仍然要紧:「旧节点的 404 不带 `x-selena-file`」—— 那枚标记头正是 8.3 存在
// 的理由(少了它,"节点太旧"和"文件真没了"在线上一模一样)。
//
// ── manual 档 ───────────────────────────────────────────────────────────────
// 要一台在跑的 colima VM。前置不齐时**明确 SKIP 并说清缺哪一条**,绝不静默变绿。
// 跑法:`npm run build` + `npm run build:harness-node` 之后 `node e2e/colima-stale-node-probe.mjs`
//
// ✅ **2026-09-21 在真机上跑过了:6/6。** 作者这台是 Linux,跑不了这支,那次是借宿主机 mac
//    (macOS 27.0 + colima / Virtualization.Framework / aarch64)跑的。顺带钉死一条之前
//    不敢断言的事实:那个 502-带正文的响应**会**触发 iframe 的 `load`(不是 `error`)——
//    所以 SN-3b 里的 `how` 现在只打印不断言这件事仍然合理,真要断也断得起来。
//
// ☠️ **跑挂了会留下一份被改坏的节点。** 收尾在 `finally` 里,但如果连收尾都失败,屏幕上会
//    印一条红字告诉你怎么手动救(`npm run build:harness-node` + 设置 → 连接 → 第 ⑤ 步)。

import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { api, check, eq, frameDom, group, launchApp, lacks, mainFetch, ok, report, skip } from './harness.mjs'
import { butler, tasks } from './seeds.mjs'

const execFileP = promisify(execFile)

const SSH_CONFIG = join(homedir(), '.colima/_lima/colima/ssh.config')
const SSH_HOST = 'lima-colima'
const SSH_BASE = ['-F', SSH_CONFIG, '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
// colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
const VM_WORK = process.env.SELENA_VM_WORK || `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
const VM_PROJ = `${VM_WORK}/e2e-stale`
const VM_NODE_PORT = 8790

const BUNDLE = join(process.cwd(), 'dist/harness-node/selena-harness-node.cjs')
const BACKUP = `${BUNDLE}.e2e-orig`

/** 三处改点。每一处**必须恰好命中一次** —— 命中 0 次(产物变了)或多次(改坏别处)都当场停。 */
const PATCHES = [
  ['case "sessions.fork":', 'case "sessions.fork@stale":'],
  ['case "sessions.rewind":', 'case "sessions.rewind@stale":'],
  // ⚠️ 单独的 `"/file"` 在这份产物里出现**两**次(另一处是 `new URL(req.url ?? "/file", …)`
  //    的兜底 base,打坏它节点直接起不来)。所以匹配的是**整条判断**,它只有一处。
  ['path === "/file"', 'path === "/file@stale"']
]

async function vm(cmd) {
  const { stdout } = await execFileP('ssh', [...SSH_BASE, SSH_HOST, cmd], {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024
  })
  return String(stdout).trim()
}

/** 从 **VM 内部**打节点的 `GET /file`(不经隧道 —— 断的是节点自己那一层)。 */
async function nodeFile(rel) {
  const qs = `root=${encodeURIComponent(VM_PROJ)}&path=${encodeURIComponent(rel)}`
  const raw = await vm(
    `T=$(cat "$HOME/selena-node/.token"); ` +
      `curl -s -D - -o /dev/null -H "Authorization: Bearer $T" ` +
      `'http://127.0.0.1:${VM_NODE_PORT}/file?${qs}'`
  )
  return {
    status: Number(/^HTTP\/[\d.]+\s+(\d+)/m.exec(raw)?.[1] ?? 0),
    marked: /^x-selena-file:/im.test(raw),
    raw
  }
}

async function preflight() {
  if (process.platform !== 'darwin') return `这支要在 mac 上跑(当前 ${process.platform})`
  if (!existsSync(SSH_CONFIG)) return `没有 ${SSH_CONFIG}(colima 没起过?先 \`colima start default\`)`
  if (!existsSync(BUNDLE)) return `没有 ${BUNDLE} —— 先跑 \`npm run build:harness-node\``
  if (existsSync(BACKUP)) {
    return (
      `${BACKUP} 已经在了 —— 上一轮的收尾没做完。先 \`npm run build:harness-node\` 重出一份产物、` +
      `删掉那个备份,再在设置 → 连接里重跑第 ⑤ 步「装执行节点」,然后重来。`
    )
  }
  try {
    await vm('true')
  } catch (e) {
    return `ssh 进不去 ${SSH_HOST}:${e instanceof Error ? e.message.split('\n')[0] : String(e)}`
  }
  return null
}

const IDS = [
  ['SN-0', '8.0 把一份"旧"节点推上去,并确认推上去的**真的是那一份**'],
  ['SN-1', '8.1 历史标签点 ⑃ ⇒ 说的是"节点程序比 Selena 旧",不是"没有可分叉的进度点"'],
  ['SN-2', '8.2 历史标签点 ↩ ⇒ 同上(rewind 与 rewindPreview 两条都验)'],
  ['SN-3', '8.3(wire 半)旧节点的 404 不带 x-selena-file;票照给,失败留在取字节那一跳'],
  ['SN-3b', '★ 8.3 那句人话:预览票的正文是"节点太旧",不是"这台节点上没有这个文件"'],
  ['SN-4', '★ 8.4 收尾:推回新节点 ⇒ 404 变 200 带标记、话术换回"没有可分叉的进度点"']
]

const main = async () => {
  const missing = await preflight()
  if (missing) {
    group('§8 节点太旧的三条话术')
    for (const [id, name] of IDS) skip(id, name, `前置不满足:${missing}`)
    process.exit(report() ? 0 : 1)
  }

  // ── 打补丁(启动之前做完:main 可能在启动时就读/哈希这份产物)────────────────
  copyFileSync(BUNDLE, BACKUP)
  const orig = readFileSync(BUNDLE, 'utf8')
  let patched = orig
  const hits = []
  for (const [from, to] of PATCHES) {
    const n = patched.split(from).length - 1
    hits.push(`${from} ×${n}`)
    if (n !== 1) {
      copyFileSync(BACKUP, BUNDLE)
      unlinkSync(BACKUP)
      console.error(
        `\x1b[31m产物里「${from}」出现了 ${n} 次(要求恰好 1 次)—— esbuild 的输出形状变了,` +
          `补丁点得重挑。已原样还原,什么都没推上去。\x1b[0m`
      )
      process.exit(1)
    }
    patched = patched.replace(from, to)
  }
  writeFileSync(BUNDLE, patched)
  console.log(`  \x1b[2m补丁命中:${hits.join(' / ')}\x1b[0m`)

  let restored = false
  const { app, page } = await launchApp({
    seed: { 'butler.json': butler(), 'tasks.json': tasks() },
    homeLinks: ['.colima'] // ← 不开这条缝,colima-node.ts 的 homedir() 找不到 ssh.config
  })

  /** 历史标签那条路:一个**编出来的** ctx。远程分支直通 RPC,不校验它存不存在。 */
  let ctx = null
  /** SN-3 拿到的那张预览票 —— SN-3b 要拿它去主进程取正文。 */
  let ticket = null
  const forkErr = async () => {
    const r = await api(page, (c) => window.api.agent.fork('e2e-stale-tab', 'uuid-not-real', '分叉', c), ctx)
    return `${r?.error ?? ''}${r?.ok ? '(竟然 ok:true)' : ''}`
  }
  const rewindErr = async () => {
    const r = await api(page, (c) => window.api.agent.rewind('e2e-stale-tab', 'uuid-not-real', c), ctx)
    return `${r?.error ?? ''}${r?.ok ? '(竟然 ok:true)' : ''}`
  }
  const previewErr = async () => {
    const r = await api(page, (c) => window.api.agent.rewindPreview('e2e-stale-tab', 'uuid-not-real', c), ctx)
    return `${r?.error ?? ''}${r?.canRewind ? '(竟然 canRewind:true)' : ''}`
  }

  try {
    group('§8 节点太旧的三条话术(真 VM + 改坏的产物)')

    await check(...IDS[0], async () => {
      await vm(`mkdir -p "${VM_PROJ}"; printf '%s' '<!doctype html><p>hi</p>' > "${VM_PROJ}/index.html"`)

      // 第 ⑤ 步「装执行节点」= 把**本地这份产物**推上去并重启节点。
      const r = await api(page, () => window.api.harness.provisionNode('colima'))
      ok(r?.ok, `provisionNode 应成功(reason=${r?.reason ?? '-'} / output=${String(r?.output ?? '').slice(-400)})`)

      // ★ 这一条是整支探针的地基:**证明 VM 里跑的确实是被改坏的那一份**。
      //   少了它,下面三条全可能是"补丁根本没生效,但话术本来就长这样"的假绿。
      const f = await nodeFile('index.html')
      eq(f.status, 404, `旧节点对一个**存在**的文件应回裸 404(整段回包:${f.raw.slice(0, 300)})`)
      eq(f.marked, false, `旧节点的 404 不该带 x-selena-file(带了 = 补丁没推上去)`)

      const list = await api(page, (d) => window.api.harness.addRemoteProject(d, 'colima', '旧节点探针'), VM_PROJ)
      ok(list, 'addRemoteProject 应返回新的项目列表(null = 被校验拒了)')
      const pid = list.projects.find((x) => x.dir === VM_PROJ)?.id
      ok(pid, `列表里应有 ${VM_PROJ}`)
      ctx = { resume: 'e2e-not-a-real-session', projectId: pid }
    })

    await check(...IDS[1], async () => {
      ok(ctx, '前一条得先登记出项目来')
      const msg = await forkErr()
      ok(msg.includes('比 Selena 旧'), `⑃ 的话术应点破"节点比控制面旧"(实际「${msg}」)`)
      ok(msg.includes('装执行节点'), `⑃ 的话术应给出下一步(重跑第 ⑤ 步)(实际「${msg}」)`)
      // ⚠️ 这条 lacks 才是 8.1 的真正靶子:改坏之前的现象**正是**这句误导人的话。
      lacks(msg, '没有可分叉的进度点', '⑃ 的话术不该退化成"这个对话还没有可分叉的进度点"')
    })

    await check(...IDS[2], async () => {
      ok(ctx, '前一条得先登记出项目来')
      for (const [label, fn] of [
        ['rewind', rewindErr],
        ['rewindPreview', previewErr]
      ]) {
        const msg = await fn()
        ok(msg.includes('比 Selena 旧'), `${label} 的话术应点破"节点比控制面旧"(实际「${msg}」)`)
        ok(msg.includes('装执行节点'), `${label} 的话术应给出下一步(实际「${msg}」)`)
        lacks(msg, '没有可回退的进度点', `${label} 的话术不该退化成"这个对话还没有可回退的进度点"`)
      }
    })

    await check(...IDS[3], async () => {
      ok(ctx, '前一条得先登记出项目来')
      // ① wire:一个**存在**的文件也只拿得到裸 404 —— 「节点太旧」和「文件真没了」在这层
      //    唯一的区别就是那枚标记头。(SN-0 已经断过一次;这里换个文件再断,免得只是缓存。)
      await vm(`printf '%s' 'x' > "${VM_PROJ}/another.html"`)
      const f = await nodeFile('another.html')
      eq(f.status, 404, `旧节点 GET /file 的状态码(整段回包:${f.raw.slice(0, 300)})`)
      eq(f.marked, false, '旧节点的 404 带没带 x-selena-file')

      // ② 控制面这一跳**不该提前失败**:票照给。失败留在"取字节"那一跳,才有机会把
      //    502 的正文换成那句人话;要是 previewUrl 直接回 null,屏幕上只会是空白 iframe。
      const url = await api(page, (c) => window.api.fs.previewUrl('another.html', c.projectId), ctx)
      ok(
        typeof url === 'string' && url.startsWith('selena-preview://'),
        `节点旧不该让 previewUrl 提前回 null(实际 ${JSON.stringify(url)})`
      )
      ticket = url
    })

    await check(...IDS[4], async () => {
      ok(ticket, 'SN-3 得先拿到那张预览票')
      // 主进程取同一张票的正文 —— CSP 是渲染层的规矩,这一层没有(见文件头那段修正)。
      const r = await mainFetch(app, ticket)
      ok(!r.err, `主进程 net.fetch 取不到 selena-preview:// —— 这是**探针机制**的问题,不是产品:${r.err}`)

      // ★ 靶子:这句话必须点破"是节点旧",而不是让人以为文件没了。
      //   改坏之前的现象正是后者 —— 用户会去找一个并不存在的删文件事故(html-preview.ts:220)。
      ok(
        r.body.includes('节点太旧'),
        `502 的正文该点破"节点太旧"(status=${r.status} / 正文「${r.body.slice(0, 200)}」)`
      )
      ok(r.body.includes('装执行节点'), `正文该指到真按钮上(向导第 ⑤ 步)。实际「${r.body.slice(0, 200)}」`)
      lacks(r.body, '没有这个文件', '正文不该退化成"这台节点上没有这个文件"(那是 missing 那一支)')
      eq(r.status, 502, '状态码 —— 404 留给"文件真没了",这一支必须是 502')
      // Chromium 只在**文本**类型的错误响应里把 body 画给人看;换成 octet-stream 就变下载了。
      ok(r.type.startsWith('text/plain'), `Content-Type 得是 text/plain 才会被画出来(实际「${r.type}」)`)

      // ── ★ 最后那一跳(2026-09-21 加):它**真的被 Chromium 画进了 iframe** ──────────
      // 上面 `mainFetch` 断的是"这句话被发出去了",不是"被画在屏幕上" —— 那句区别原先写在
      // 文件头,是这支探针明写的缺口。设计文档 那个实验做掉了:
      // 主进程的 `WebFrameMain.executeJavaScript` **读得到** opaque origin 的 iframe
      // (`labs/_webframe-opaque-origin-lab.mjs` 5/5:那一帧 `origin==='null'`、在独立渲染
      // 进程里,读回来的是活 DOM)。工具是 `harness.mjs:frameDom()`。
      //
      // ⚠️ `sandbox="allow-scripts"` **不能省**:生产里那块预览 iframe 就是这么写的
      //    (`monaco-views.tsx:817`,故意不给 `allow-same-origin`)—— 少了它这条验的是一个
      //    比真货宽松的场景,等于白验。
      // ⚠️ 不走"点开文件树"那条 UI 导航,直接注一个 iframe:手法和 `colima-preview-probe`
      //    的 PV-7 一样(CSP 的 `frame-src 'self' selena-preview:` 放行它),少一大段会自己
      //    出错的 UI 步骤。验的是同一条渲染路径。
      const how = await api(
        page,
        (u) =>
          new Promise((resolve) => {
            const f = document.createElement('iframe')
            f.id = 'e2e-stale-frame'
            f.setAttribute('sandbox', 'allow-scripts')
            f.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:300px;border:0;z-index:2147483647'
            f.addEventListener('load', () => resolve('load'))
            f.addEventListener('error', () => resolve('error'))
            f.src = u
            document.body.appendChild(f)
            setTimeout(() => resolve('timeout'), 20_000)
          }),
        ticket
      )
      // 只打印不断言:502 带正文时 Chromium 走的是 `load`(它把 body 当页面画),但这一点
      // 没在真机上核过 —— 真正的判据是下面读回来的正文,别让一个没把握的中间量拦住它。
      console.log(`  \x1b[2miframe 加载结局:${how}\x1b[0m`)
      const dom = await frameDom(app, 'selena-preview://')
      ok(dom.found, `主进程列得出那一帧(当时页面上有:${(dom.urls ?? []).join(' | ').slice(0, 200)})`)
      ok(!dom.err, `frameDom 没抛 —— 抛了是**探针机制**的问题,不是产品:${dom.err}`)
      ok(
        String(dom.text ?? '').includes('节点太旧'),
        `★ 那句话真的被画进了 iframe(实际正文「${String(dom.text ?? '').slice(0, 200)}」)`
      )
      await api(page, () => document.getElementById('e2e-stale-frame')?.remove())
    })

    await check(...IDS[5], async () => {
      ok(ctx, '前一条得先登记出项目来')
      // ★ 反假绿:把新节点推回去,同样三条**必须换个说法**。
      //   只验"旧节点会说 A"是不够的 —— 那句话可能任何时候都在说。
      copyFileSync(BACKUP, BUNDLE)
      const r = await api(page, () => window.api.harness.provisionNode('colima'))
      ok(r?.ok, `收尾的 provisionNode 应成功(reason=${r?.reason ?? '-'})`)
      restored = true

      const f = await nodeFile('index.html')
      eq(f.status, 200, `新节点对同一个文件应回 200(整段回包:${f.raw.slice(0, 300)})`)
      eq(f.marked, true, '新节点的回包应带 x-selena-file')

      const msg = await forkErr()
      lacks(msg, '比 Selena 旧', `节点推新之后 ⑃ 不该还说"旧"(实际「${msg}」—— 说明第 ⑤ 步没真推上去)`)
      // 换回来之后,那个编出来的 sessionId 会在**节点侧**被拒(会话不存在),
      // 所以这里只断"不再是旧节点那套话",不去猜具体那句。
      ok(msg.length > 0, `节点推新之后 ⑃ 仍应给出一句拒绝的理由(实际「${msg}」)`)
    })
  } finally {
    // ── 收尾:无论上面怎么挂,VM 里都不能留一份被改坏的节点 ──────────────────
    // ⚠️ 收尾整个写在一个**回错误字符串**的函数里(不 throw):在 finally 里 throw 会把上面
    //    真正的失败原因盖掉(eslint 的 no-unsafe-finally 说的就是这个)。
    const why = await (async () => {
      try {
        if (existsSync(BACKUP)) {
          copyFileSync(BACKUP, BUNDLE)
          unlinkSync(BACKUP)
        }
        if (!restored) {
          const r = await api(page, () => window.api.harness.provisionNode('colima')).catch((e) => ({
            ok: false,
            reason: String(e)
          }))
          if (!r?.ok) return `provisionNode 收尾失败:${r?.reason ?? '(没给理由)'}`
        }
        await vm(`rm -rf "${VM_PROJ}"; true`).catch(() => {})
        return null
      } catch (e) {
        return e instanceof Error ? e.message : String(e)
      }
    })()
    if (why) {
      console.error(
        `\x1b[41m\x1b[97m ☠️ 收尾没做完 \x1b[0m \x1b[31mVM 里现在可能跑着一份被改坏的节点程序。` +
          `手动救:\`npm run build:harness-node\`,然后设置 → 连接 → 节点 → 点开这台 → 重跑第 ⑤ 步「装执行节点」。` +
          `原因:${why}\x1b[0m`
      )
      process.exitCode = 1
    }
    await app.close().catch(() => {})
  }

  process.exit(report() ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  // 兜底还原:main 在 launchApp 之前就抛了的话,finally 根本没轮上。
  try {
    if (existsSync(BACKUP)) {
      copyFileSync(BACKUP, BUNDLE)
      unlinkSync(BACKUP)
      console.error('\x1b[33m(已把 dist 里的产物原样还原;若之前已推上去过,记得重跑第 ⑤ 步。)\x1b[0m')
    }
  } catch {
    /* 还原都失败了,上面那条红字已经说清怎么手动救 */
  }
  process.exit(1)
})
