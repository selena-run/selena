// ─────────────────────────────────────────────────────────────────────────────
// 远程预览两条路 —— 手测单 §4(dev server + 端口转发)与 §5(静态文件 + 不落盘)的自动化替身
// ─────────────────────────────────────────────────────────────────────────────
//
// 覆盖 设计文档 里的:4.1(机械那半)/ 4.2 / 4.3 / 4.4 / 4.6 / 4.7 和
// 5.1(wire **和画面**:采点比色)/ 5.2(wire 那半)/ 5.4 / 5.6 / 5.9。
//
// ── 三条**没做进来**的,理由写在这儿而不是让它悄悄消失 ──────────────────────────
//
//  ① **5.3(`getCacheSize()` 前后无增长)没做进来。**
//     ⚠️ 原来这儿写的理由是"那个 API 只有主进程有,探针手上只有渲染层的 `window.api`"——
//     **那是错的**(2026-08-27 更正):`app.evaluate` 一直能进主进程(仓库里 20 支探针在用),
//     `session.fromPartition(…).getCacheSize()` 完全够得着。真正的理由换成了这条:**那个数
//     太吵**(别的网络活动也让它涨),当回归门会随机翻红;而"远端字节有没有落盘"这件事
//     PV-10 / PV-11 的**按字节 grep** 判得更硬。5.3 的原判据留在 `preview-cache-probe` 那支。
//
//  ② ~~8.3「屏幕上那句 502」读不到~~ —— **这条也判错了,已经修掉**(2026-08-27)。
//     原判:生产 CSP `connect-src 'self'` 拦掉页面里的 fetch、iframe 又跨源 ⇒ 只能验 wire 半。
//     前半没错,结论错了:那都是**渲染层**的规矩,`protocol.handle` 挂在默认 session 上,
//     **主进程**的 `net.fetch` 走同一个 handler。现在 `colima-stale-node-probe.mjs` 的 SN-3b
//     直接断那句正文(`harness.mjs:mainFetch`),5.7 同理在 `colima-engine-down-probe.mjs` 的
//     ED-3b。留给人眼的只剩「那句 text/plain 真的被 Chromium 画在那块 iframe 里」。
//     ⚠️ **同一个判错也曾套在 5.1 上**("iframe 跨源 ⇒ 图和样式对不对只能人眼"),2026-08-27
//     一并纠正:同源策略管的是**脚本访问**,截图走的是**合成器** —— 跨源照样截得到像素。
//     现在 PV-7 末尾采两个点比色,靶子设计成"颜色只可能来自被测的那一跳"(见 CSS_BG / PNG_B64)。
//
//  ③ **4.2 的原文「两个 VM 项目都听 5173」在一台 VM 里做不到** —— 一个网络命名空间只有
//     一个 5173,第二个进程直接 `EADDRINUSE`。这里退成「两个项目、两个 VM 端口」:验的是
//     「两条转发各是各的、内容不串」这一半,**没验**「同号端口不打架」那一半(那要两台 VM,
//     属于多引擎的活)。这是**明说的缺口**,不是等价替换。
//
// ── manual 档 ───────────────────────────────────────────────────────────────
// 要一台在跑的 colima VM。前置不齐时**明确 SKIP 并说清缺哪一条**,绝不静默变绿。
// 不烧 token(全程不发一句对话)。
//
// 跑法:`npm run build` + `npm run build:harness-node` 之后 `node e2e/colima-preview-probe.mjs`
//       (⚠️ 别用 `npm run dev` 的实例 —— harness.mjs 铁律 5。)
//
// ⚠️⚠️ **这支探针写完从没在真机上跑过**:作者这台是 Linux,没有 colima、没有 mac、没有图形
//      界面。它 lint 干净、语法过得去,但"断言写对了没有"要等第一次真跑。

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  api,
  check,
  eq,
  group,
  launchApp,
  ok,
  previewViewDom,
  report,
  sampleColors,
  shot,
  skip,
  until
} from './harness.mjs'
import { butler, tasks } from './seeds.mjs'

const execFileP = promisify(execFile)

// ── VM 侧常量:与 src/main/harness/colima-node.ts 同源 ────────────────────────
const SSH_CONFIG = join(homedir(), '.colima/_lima/colima/ssh.config')
const SSH_HOST = 'lima-colima'
const SSH_BASE = ['-F', SSH_CONFIG, '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
/** VM 内沙箱根(= 节点的 SELENA_NODE_CWD_ROOT)。远端项目的 dir 必须落其内。 */
// colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
const VM_WORK = process.env.SELENA_VM_WORK || `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
/** 两个一次性远端项目。和别的 colima 探针**刻意不同名**:并排跑时谁也别删谁的现场。 */
const VM_PROJ = `${VM_WORK}/e2e-preview`
const VM_PROJ2 = `${VM_WORK}/e2e-preview2`
/** 节点在 VM 里听的口(shared/harness.ts 的 HARNESS_VM_PORT)。 */
const VM_NODE_PORT = 8790
/** 两个项目各自的 dev server 端口。**刻意不同号** —— 理由见文件头 ③。 */
const PORT_A = 5173
const PORT_B = 5174

/**
 * dev server 回的正文里的标记 —— 「转发到的是不是这一个」的地面真相。
 *
 * ⚠️ 这两个串**会合法地落到 mac 盘上**,所以**不能**拿它们当 不落盘诱饵(2026-08-27 真机上
 * PV-10 就是这么误报红的):它们是经 `run.addCustom({exec:'node serve.cjs <port> <mark>'})`
 * 注册进去的,自定义命令本来就要持久化到 `project-commands.json`。那是 mac 侧自己写的字符串,
 * 不是从 VM 读回来的字节。不落盘诱饵一律用下面那三个"只存在于 VM 盘上"的。
 */
const MARK_A = 'selena-preview-probe-alpha-9f3c'
const MARK_B = 'selena-preview-probe-beta-2e71'
/** 不落盘的诱饵:只存在于 VM 磁盘上,退出后在整份 profile 里 grep 它。 */
const MARK_HTML = 'selena-nodisk-canary-html-4b8d21'
const MARK_CSS = 'selena-nodisk-canary-css-77aa19'
/**
 * dev server 正文那条路的 不落盘诱饵。**从 VM 盘上的 `mark.txt` 读**,不走 argv ——
 * 走 argv 就跟 MARK_A 一样会进 project-commands.json,验不出东西来。
 */
const MARK_DEV = 'selena-nodisk-canary-dev-3c50f2'

// ── 5.1 采点比色的两个色 ──────────────────────────────────────────────────────
// 判据的全部力气都在这儿:背景色**只**写在外链 css 里、图是**一整块纯色**。
// 于是"样式没取到"= 那块是 iframe 自己的黑底,"图没取到"= 碎图(也是黑底),
// 两种失败态在像素上离目标色都远得离谱,不需要靠容差去猜。
const CSS_BG = '#0b57d0'
const IMG_FILL = '#ff8800'
/** 比色的候选集:两个目标 + 两种失败态。判的是**最近邻**,不是"差多少"——见 sampleColors。 */
const PALETTE = { css: CSS_BG, img: IMG_FILL, 白: '#ffffff', 黑: '#000000' }

/** 120×120 纯 `IMG_FILL` 的 png(html 里那个 `<img>` 的靶子),384B。 */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAHgAAAB4CAIAAAC2BqGFAAABR0lEQVR4nO3OQQ0AIAwAscnHNXPBPUpSAZ175nugHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8g+gGiHyD6AaIfIPoBoh8gFioI7rzez7uwAAAAAElFTkSuQmCC'

/**
 * 塞进 VM 的 dev server。**必须把地址打在一行里、后面还有字符** —— `createUrlSniffer`
 * 命中紧贴块尾时会故意不算数(dev-url.ts 的 ②:切在端口中间会认出一个假端口),
 * 所以后面再打一行,让那条 URL 一定"后面有东西"。
 */
const SERVE_JS = `const { createServer } = require('node:http')
const port = Number(process.argv[2])
const mark = process.argv[3]
// canary 从盘上读,**不从 argv 拿** —— argv 会随自定义命令落进 mac 的 project-commands.json。
const canary = require('node:fs').readFileSync(__dirname + '/mark.txt', 'utf8').trim()
createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><meta charset="utf-8"><title>' + mark + '</title><body>' + mark + ' ' + canary + ' ' + req.url + '</body>')
}).listen(port, '127.0.0.1', () => {
  console.log('  ➜  Local:   http://127.0.0.1:' + port + '/')
  console.log('  ready')
})
`

/** 在 VM 里跑一条命令,回 stdout(trim)。失败抛(带 stderr)。 */
async function vm(cmd) {
  const { stdout } = await execFileP('ssh', [...SSH_BASE, SSH_HOST, cmd], {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024
  })
  return String(stdout).trim()
}

/** 在这台 mac 上跑一条命令,回 stdout(失败也回,不抛 —— lsof 找不到东西时退 1)。 */
async function host(cmd) {
  try {
    const { stdout } = await execFileP('/bin/sh', ['-c', cmd], { maxBuffer: 8 * 1024 * 1024 })
    return String(stdout)
  } catch (e) {
    return String(e?.stdout ?? '')
  }
}

/**
 * 这台 mac 上**由 ssh 持有**的本机监听口。
 *
 * 只数 ssh 的:手测单原文 `lsof … | grep 608` 靠端口号前缀猜,而 `startPortForward` 从
 * `DEFAULT_HARNESS_LOCAL_PORT + 100`(60890)起挑,挑法一改那个 grep 就静默失效。
 * ⚠️ 结果里**含**引擎自己那条隧道(60790),所以断言一律用**差集**,不用绝对条数。
 */
async function sshListenPorts() {
  const out = await host('lsof -nP -iTCP -sTCP:LISTEN -a -c ssh 2>/dev/null || true')
  const ports = new Set()
  for (const m of out.matchAll(/:(\d+)\s+\(LISTEN\)/g)) ports.add(Number(m[1]))
  return ports
}

const diff = (after, before) => [...after].filter((p) => !before.has(p))

/** 节点的 `GET /file`,**从 VM 内部**打(不经隧道,断的是节点自己那一层)。 */
async function nodeFile(root, rel, extraCurl = '') {
  const qs = `root=${encodeURIComponent(root)}&path=${encodeURIComponent(rel)}`
  const raw = await vm(
    `T=$(cat "$HOME/selena-node/.token"); ` +
      `curl -s -D - -o /dev/null ${extraCurl} -H "Authorization: Bearer $T" ` +
      `'http://127.0.0.1:${VM_NODE_PORT}/file?${qs}'`
  )
  const status = Number(/^HTTP\/[\d.]+\s+(\d+)/m.exec(raw)?.[1] ?? 0)
  return { status, headers: raw.toLowerCase(), raw }
}

/** 前置自检。返回 null = 齐了;返回一句人话 = 缺这个。 */
async function preflight() {
  if (process.platform !== 'darwin') return `这支要在 mac 上跑(当前 ${process.platform})`
  if (!existsSync(SSH_CONFIG)) return `没有 ${SSH_CONFIG}(colima 没起过?先 \`colima start default\`)`
  try {
    await vm('true')
  } catch (e) {
    return `ssh 进不去 ${SSH_HOST}:${e instanceof Error ? e.message.split('\n')[0] : String(e)}`
  }
  if (!existsSync(join(process.cwd(), 'dist/harness-node/selena-harness-node.cjs'))) {
    return '没有 dist/harness-node/selena-harness-node.cjs —— 先跑 `npm run build:harness-node`'
  }
  try {
    await vm('"$HOME"/node/bin/node -v')
  } catch {
    return 'VM 里没有 ~/node/bin/node(装 VM 运行时那一步没做完)—— dev server 起不来'
  }
  return null
}

/** 递归找 profile 里含某个标记串的文件。**按 latin1 读**:图片/数据库文件里的明文照样能找到。 */
function grepTree(root, needles, { maxFileBytes = 24 * 1024 * 1024 } = {}) {
  const hits = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isSymbolicLink()) continue // ← `homeLinks` 把真实 ~/.colima 软链了进来,别顺着走出去
      if (e.isDirectory()) {
        walk(p)
        continue
      }
      if (!e.isFile()) continue
      try {
        if (statSync(p).size > maxFileBytes) continue
        const text = readFileSync(p, 'latin1')
        for (const n of needles) if (text.includes(n)) hits.push(`${p} ⟵ ${n}`)
      } catch {
        /* 读不到就算了 —— 读不到的文件里不可能有我们要找的明文 */
      }
    }
  }
  walk(root)
  return hits
}

/** profile 里所有 `Cache_Data` 目录的合计字节数 + 路径。 */
function cacheDataDirs(root) {
  const found = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isSymbolicLink() || !e.isDirectory()) continue
      const p = join(dir, e.name)
      if (e.name === 'Cache_Data') {
        let bytes = 0
        let files = 0
        const tally = (d) => {
          for (const x of readdirSync(d, { withFileTypes: true })) {
            const q = join(d, x.name)
            if (x.isDirectory()) tally(q)
            else if (x.isFile()) {
              bytes += statSync(q).size
              files++
            }
          }
        }
        try {
          tally(p)
        } catch {
          /* 目录刚被删也算空 */
        }
        found.push({ path: p, bytes, files })
      }
      walk(p)
    }
  }
  walk(root)
  return found
}

const IDS = [
  ['PV-0', '登记两个只在 VM 里存在的项目'],
  ['PV-1', '4.1/4.3 dev server 起来 ⇒ 现建一条转发,run:url 是本机口,**预览视图里真有正文**'],
  ['PV-2', '4.2(变形)两个项目两条转发,各是各的、不串'],
  ['PV-3', '4.3/4.4 停止 ⇒ 那条转发消失;再起 ⇒ 新起一条,照样通'],
  ['PV-4', '4.7 拨到「Mac 上跑」⇒ 一条转发都不该建'],
  ['PV-5', '5.1(wire)html 与它的子资源各回一次 200 + x-selena-file'],
  ['PV-6', '5.2(wire)Range ⇒ 206 + content-range,字节数对得上'],
  ['PV-7', '★ 5.1 previewUrl 装进 iframe:样式和图**真的画在屏幕上了**(采点比色)'],
  ['PV-8', '5.9 本机项目:previewUrl 那条路一行没动'],
  ['PV-9', '4.6 关掉窗口 ⇒ 那些转发也没了'],
  ['PV-10', '★ 5.4 不落盘:退出后整份 userData 里 grep 不到那份文件的特征串'],
  ['PV-11', '5.6 Cache_Data 里没有远端字节']
]

const main = async () => {
  const missing = await preflight()
  if (missing) {
    group('§4/§5 远程预览(dev server + 静态文件 + 不落盘)')
    for (const [id, name] of IDS) skip(id, name, `前置不满足:${missing}`)
    skip('PV-x3', '5.3 不落盘-A:getCacheSize 前后无增长', '那个数太吵,判据换成 PV-10/PV-11 的按字节 grep(见文件头 ①)')
    process.exit(report() ? 0 : 1)
  }

  // 造现场。**每次重造**:留着上一轮的文件,"读得到"可能是上一轮的假绿。
  const serveB64 = Buffer.from(SERVE_JS, 'utf8').toString('base64')
  // ⚠️ pkill 必须**单独走一趟 ssh**,不能和下面造文件那串拼在一条命令里 —— README「colima ssh
  // 的坑」第 2 条:pkill -f 的模式会匹配到**自己这层 shell 的命令行**。拼在一起时,`e2e-preview`
  // 取模式自己那段、`serve\.cjs` 取 `> ".../serve.cjs"` 那段,整条自匹配 → 远端 shell 被自己
  // SIGTERM → ssh 报 255、stdout/stderr 全空,极难猜。(2026-08-27 真机上就是栽在这儿。)
  // 拆开之后再加一道保险:`[p]` 让模式里的字面不再是 `e2e-preview`,而正则照样匹配真进程。
  await vm(`pkill -f "e2e-[p]review.*serve\\.cjs" 2>/dev/null; true`)
  await vm(
    `rm -rf "${VM_PROJ}" "${VM_PROJ2}"; ` +
      `mkdir -p "${VM_PROJ}/assets" "${VM_PROJ2}"; ` +
      `printf '%s' '${serveB64}' | base64 -d > "${VM_PROJ}/serve.cjs"; ` +
      `cp "${VM_PROJ}/serve.cjs" "${VM_PROJ2}/serve.cjs"; ` +
      // dev server 的 不落盘诱饵:两个目录各一份,serve.cjs 从 __dirname 读它。
      `printf '%s' '${MARK_DEV}' > "${VM_PROJ}/mark.txt"; ` +
      `cp "${VM_PROJ}/mark.txt" "${VM_PROJ2}/mark.txt"; ` +
      // index.html 带一个 <link> 和一个 <img> —— 5.1 要验的就是相对子资源那条自动通。
      // ⚠️ 布局(尺寸/位置)写死在 **HTML 内联样式**里,颜色**只**来自外链 css 和那张图 ——
      //    这样采点的坐标是确定的,而"点到的颜色对不对"只取决于被测的那一跳取没取到。
      `printf '%s' '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="assets/s.css">` +
      `<body style="margin:0"><div id="bg" style="width:400px;height:80px"></div>` +
      `<img id="pic" src="assets/p.png" width="120" height="120" style="display:block">` +
      `<p id="m">${MARK_HTML}</p></body>' > "${VM_PROJ}/index.html"; ` +
      `printf '%s' '#bg{background:${CSS_BG}}#m{color:#0a0}/* ${MARK_CSS} */' > "${VM_PROJ}/assets/s.css"; ` +
      `printf '%s' '${PNG_B64}' | base64 -d > "${VM_PROJ}/assets/p.png"; ` +
      // Range 的靶子:64KiB 的可预测字节流
      `head -c 65536 /dev/zero | tr '\\0' 'R' > "${VM_PROJ}/assets/big.bin"`
  )

  // `homeLinks: ['.colima']`:harness 默认把 HOME 指进临时 profile(铁律 1),而 colima-node.ts
  // 用 `homedir()` 找 ssh.config —— 不开这条缝,ssh 一律 "Can't open user config file"。
  const { app, page, profile } = await launchApp({
    seed: { 'butler.json': butler(), 'tasks.json': tasks() },
    homeLinks: ['.colima']
  })

  // `run:url` 的旁路。**读的是 preload 那条事件**,不走 App.tsx 的 `openRunUrl` ——
  // 后者要求那个项目此刻在屏幕上有一条会话 tab,而这里验的是 main → 渲染层这一跳。
  await api(page, () => {
    window.__runUrls = []
    window.api.run.onUrl((e) => window.__runUrls.push(e))
  })
  const runUrls = () => api(page, () => window.__runUrls)

  // ⚠️ 排障可见性:承载/转发失败的唯一线索是 main 写的 `[colima-node] …`,而 playwright 默认
  //    把 electron 子进程的 stderr 咽掉(同 colima-harness-probe 的那段注释)。
  const tap = (stream, tag) =>
    stream?.on('data', (d) => {
      const s = String(d)
      // 2026-08-27 放宽:PV-4(4.7 那条 `startOnHost` 的路)偶发**把主进程跑挂**,
      // 表现是后面每一句 `page.evaluate` 都回「Target page… has been closed」,而崩溃栈
      // 一个字都不匹配原来那五个词 —— 于是现场为零。错误类的关键词一并放进来。
      if (/colima-node|forward|ssh|EADDR|preview|error|uncaught|rejection|throw|at .*\(/i.test(s))
        process.stdout.write(`  ${tag} ${s}`)
    })
  tap(app.process().stderr, '\x1b[2m[main:err]\x1b[0m')
  tap(app.process().stdout, '\x1b[2m[main:out]\x1b[0m')

  group('§4/§5 远程预览(真 VM)')

  let pidA = null
  let pidB = null
  let cmdA = null
  let cmdB = null
  /** PV-9 要用:这一轮建过的所有本机转发口。 */
  const seenForwards = new Set()
  /** PV-3 最后"再起"的那条口 —— PV-4 开跑前要先确认它真的没了。 */
  let lastPortA = null

  // ── 4.7 的前提,必须拨在**基线之前** ──────────────────────────────────────────
  // 那一格挂在引擎记录上(`hostExecReady` = `harnessRecord(id)?.hostExec === true`,
  // `harness/host-prep.ts:26`),而探针跑在一份全新的临时 profile 上,种子引擎
  // (`harness-store.ts:79`)出厂不带它 ⇒ 在**你自己那份**配置里勾上对探针无效。
  //
  // ⚠️ 为什么非得在 `baseline` 之前:改引擎记录会让控制面**重连**(日志里那三行
  //    `Connection closed` → `ssh 退 255` → `已监听 8790`),重连换一个本机隧道口。
  //    而 `sshListenPorts()` 数的是**所有 ssh 的 LISTEN 口**,不只是 dev server 转发。
  //    拨在中间的话,那个新隧道口会被后面任何一次 diff 当成"新建的转发" ——
  //    2026-08-27 第一版就是这么把 PV-4 判红的(实际 [60790],那根本不是转发口)。
  await api(page, () => window.api.harness.update('colima', { hostExec: true }))
  // 等重连落定:连着两次采样一模一样才算稳。
  let prevPorts = null
  await until(
    async () => {
      const now = [...(await sshListenPorts())].sort().join(',')
      const same = prevPorts === now
      prevPorts = now
      return same ? now : null
    },
    { timeout: 30_000, interval: 1000, label: '拨开宿主执行通道之后,ssh 监听口不再变化' }
  )

  const baseline = await sshListenPorts()

  await check(...IDS[0], async () => {
    const l1 = await api(page, (d) => window.api.harness.addRemoteProject(d, 'colima', '预览探针 A'), VM_PROJ)
    ok(l1, 'addRemoteProject(A) 应返回新的项目列表(null = 被校验拒了)')
    pidA = l1.projects.find((x) => x.dir === VM_PROJ)?.id
    ok(pidA, `列表里应有 ${VM_PROJ}(实际 ${JSON.stringify(l1.projects.map((x) => x.dir))})`)
    const l2 = await api(page, (d) => window.api.harness.addRemoteProject(d, 'colima', '预览探针 B'), VM_PROJ2)
    ok(l2, 'addRemoteProject(B) 应返回新的项目列表')
    pidB = l2.projects.find((x) => x.dir === VM_PROJ2)?.id
    ok(pidB, `列表里应有 ${VM_PROJ2}`)
    // 顺带把「远程项目的目录不该在 mac 上被造出来」再钉一次(免费)。
    eq(existsSync(VM_PROJ), false, `宿主上是否存在 ${VM_PROJ}`)
  })

  /** 加一条 `dev` 按钮。名字里有 dev ⇒ `classify` 判 kind=dev ⇒ longRunning ⇒ 才会装 sniffer。 */
  const addDev = (pid, port, mark) =>
    api(
      page,
      ([p, ex]) => window.api.run.addCustom({ name: 'dev', exec: ex, cwdRel: '', doc: '' }, p),
      [pid, `node serve.cjs ${port} ${mark}`]
    )

  /** 点一下按钮,等它报出地址。回 `{ url, port }`(url 已是改写过的本机地址)。 */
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
    const port = Number(new URL(ev.url).port)
    seenForwards.add(port)
    return { ...ev, port, termId: r.termId }
  }

  await check(...IDS[1], async () => {
    ok(pidA, '前一条得先登记出项目来')
    const { id } = await addDev(pidA, PORT_A, MARK_A)
    cmdA = id
    const got = await startAndWaitUrl(cmdA, pidA, 'A')

    // ① 地址被改写成**本机**的口 —— 原样发 VM 里的 5173 是这条路上最坏的失败:
    //    mac 上恰好也有个 5173 在听时,预览打开的是另一个项目,而且看起来完全正常。
    eq(new URL(got.url).hostname, '127.0.0.1', 'run:url 的主机名')
    ok(
      got.port !== PORT_A,
      `run:url 的端口应已被改写成本机转发口(实际还是 VM 里那个 ${got.port} —— 转发没建起来)`
    )

    // ② 真有这么一条 ssh 在本机听着(4.3 前半)。
    const now = await sshListenPorts()
    ok(now.has(got.port), `本机 ${got.port} 应有一条 ssh 在 LISTEN(实际新增 ${JSON.stringify(diff(now, baseline))})`)

    // ③ 顺着它取一次字节 —— 这一条才是「转发通到了**那一个** dev server」的地面真相。
    const res = await fetch(got.url, { redirect: 'manual' })
    const body = await res.text()
    ok(body.includes(MARK_A), `顺着转发取回的正文应含 ${MARK_A}(实际「${body.slice(0, 160)}」)`)

    // ④ **4.1 的另一半:预览里真的画出了东西。**(2026-08-27 补;此前判成"只能人眼看")
    //   上面那条 fetch 是 node 发的,一个字节都没经过 Electron —— 屏幕上是白的它照样绿。
    //   这条把地址交给真的预览视图(`main/preview.ts:122` 那块 WebContentsView),再从**主进程**
    //   读它的 DOM:那块 view 自带 webContents,渲染层的 CSP/跨源管不到主进程。
    //   顺带把 `preview:open-url` 的远程闸(P4-h1:只放行已知转发口)也走了一遍。
    //   ⚠️ 读 DOM 不截图:探针不点 UI,这块 view 没被 `preview:sync` 摆过位置(rect 全 0),
    //      截图必然是空白,而 DOM 该有就有。
    //   ⚠️ 放在最后:上面三条是地面真相,`ok()` 一红就中断 —— 新断言不许挡在它们前面。
    //   ⓘ 副作用是好的:MARK_DEV 这个诱饵在此之前**从没经过 Electron**(run:url 只是一条
    //     事件,没人真去加载),PV-10/PV-11 对 dev server 那条路一直是空过。现在它是真的了。
    await api(page, ([u, p]) => window.api.preview.openUrl('e2e-pv1', u, p, 0), [got.url, pidA])
    let dom = await until(
      async () => {
        const d = await previewViewDom(app, got.url)
        return d.found && (d.text.includes(MARK_A) || d.err) ? d : null
      },
      { timeout: 20_000, interval: 500, label: '预览视图把正文加载出来' }
    ).catch(() => null)
    if (!dom) dom = await previewViewDom(app, got.url) // 超时了也要拿一份现场来报
    ok(
      dom.found,
      `preview.openUrl 之后该有一块 WebContentsView 停在 ${new URL(got.url).origin} —— ` +
        `没有的话先看 preview-ipc.ts 那道远程闸是不是把这个口拒了。实际 ${JSON.stringify(dom).slice(0, 300)}`
    )
    ok(!dom.err, `读那块 view 的 DOM 失败 —— 这是**探针机制**的问题,不是产品:${dom.err}`)
    ok(
      dom.text.includes(MARK_A),
      `预览视图的正文应含 ${MARK_A}(空 = 屏幕上就是白的)。实际「${String(dom.text).slice(0, 160)}」`
    )
    ok(dom.title.includes(MARK_A), `连 <title> 都该是那一份(实际「${dom.title}」)`)
  })

  await check(...IDS[2], async () => {
    ok(pidB, '前一条得先登记出项目来')
    const { id } = await addDev(pidB, PORT_B, MARK_B)
    cmdB = id
    const b = await startAndWaitUrl(cmdB, pidB, 'B')
    const all = await runUrls()
    const a = all.find((e) => e.projectId === pidA)
    ok(a, `A 那条 run:url 还在(实际 ${JSON.stringify(all.map((e) => e.url))})`)
    const aPort = Number(new URL(a.url).port)
    ok(aPort !== b.port, `两个项目的本机转发口必须不同(都拿到了 ${b.port})`)
    // 内容不串 —— 端口不同还不够,转发目标接反了一样是两个不同的口。
    const bodyA = await (await fetch(a.url)).text()
    const bodyB = await (await fetch(b.url)).text()
    ok(bodyA.includes(MARK_A) && !bodyA.includes(MARK_B), `A 的口应回 A 的正文(实际「${bodyA.slice(0, 120)}」)`)
    ok(bodyB.includes(MARK_B) && !bodyB.includes(MARK_A), `B 的口应回 B 的正文(实际「${bodyB.slice(0, 120)}」)`)
    console.log(
      `  \x1b[2m⚑ 4.2 的原文是「两个项目**都听 5173**」—— 一台 VM 一个网络命名空间,第二个必然 ` +
        `EADDRINUSE。这里退成 ${PORT_A}/${PORT_B},「同号端口不打架」那一半**没验**(见文件头 ③)。\x1b[0m`
    )
  })

  await check(...IDS[3], async () => {
    ok(cmdA, '前面几条得先起得来')
    const all = await runUrls()
    const oldPort = Number(new URL(all.find((e) => e.projectId === pidA).url).port)

    await api(page, ([c, p]) => window.api.run.stop(c, p), [cmdA, pidA])
    // 转发是在 pty 的 onExit 里收的(terminal.ts:526「无条件收」),要等 ssh 真的退。
    await until(async () => !(await sshListenPorts()).has(oldPort), {
      timeout: 20_000,
      interval: 500,
      label: `停止之后本机 ${oldPort} 上那条 ssh 消失`
    })

    // 再点一次 —— 新起一条(不是复用一根死管子)。
    const again = await startAndWaitUrl(cmdA, pidA, 'A(再起)')
    lastPortA = again.port
    const now = await sshListenPorts()
    ok(now.has(again.port), `再起之后本机 ${again.port} 应有转发`)
    const body = await (await fetch(again.url)).text()
    ok(body.includes(MARK_A), `再起之后顺着转发仍取得到正文(实际「${body.slice(0, 120)}」)`)
  })

  // 开关在上面(基线之前)已经拨开了。这里只问一句"拨得动吗",拨不动就 skip。
  // 拨开之后 main 才会走 `startOnHost`:把这个**诱饵**目录 rsync 成 mac 上的验证镜像、在那儿
  // 跑一次 `npm ci → build → 那条命令`。这里的诱饵没有 package.json,所以那一串会立刻失败 ——
  // 无所谓,4.7 要的判据是「**没有**新建本机转发口」,命令在 mac 那侧成不成功不影响它。
  const hostChoice = pidA ? await api(page, (p) => window.api.run.setOnHost(p, true), pidA) : null
  if (!hostChoice || hostChoice.hostExecReady !== true || hostChoice.onHost !== true) {
    skip('PV-4', IDS[4][1], `这台引擎没开宿主执行通道(setOnHost 回 ${JSON.stringify(hostChoice)})—— 4.7 测不了`)
  } else {
    await check(...IDS[4], async () => {
      // ⚠️ 先把 PV-3 收尾时**还在跑**的那条停掉。不停的话 `startOnHost` 第一道闸就是
      //    `isTermAlive` → 直接回 `{already:true}`(`run-ipc.ts:176`),压根没走到"拨到 mac 上跑"
      //    那条路 —— 这一条会绿,但绿得毫无意义。
      ok(lastPortA, 'PV-3 得先把"再起"那条口记下来')
      await api(page, ([c, p]) => window.api.run.stop(c, p), [cmdA, pidA])
      await until(async () => !(await sshListenPorts()).has(lastPortA), {
        timeout: 20_000,
        interval: 500,
        label: `PV-4 开跑前,本机 ${lastPortA} 上那条 ssh 先消失`
      })

      const before2 = await sshListenPorts()
      const r = await api(page, ([c, p]) => window.api.run.start(c, p, { onHost: true }), [cmdA, pidA])
      ok(r?.already !== true, `run.start(onHost) 不该回 already:true —— 那说明上一条没停干净`)
      ok(!r?.error, `run.start(onHost) 的回执:${JSON.stringify(r)}`)
      // 给它和「建一条转发」等量的时间去做那件**不该做**的事,再数。
      await new Promise((res) => setTimeout(res, 10_000))
      const added = diff(await sshListenPorts(), before2)
      eq(added, [], `拨到「Mac 上跑」之后新建的本机 ssh 转发口(应一条都没有)`)
      await api(page, ([c, p]) => window.api.run.stop(c, p), [cmdA, pidA])
    })
    await api(page, (p) => window.api.run.setOnHost(p, false), pidA)
  }

  await check(...IDS[5], async () => {
    for (const rel of ['index.html', 'assets/s.css', 'assets/p.png']) {
      const r = await nodeFile(VM_PROJ, rel)
      eq(r.status, 200, `GET /file?path=${rel} 的状态码(整段回包:${r.raw.slice(0, 300)})`)
      ok(r.headers.includes('x-selena-file'), `${rel} 的回包必须带 x-selena-file(区分"文件真没了"和"节点太旧")`)
      ok(r.headers.includes('no-store'), `${rel} 的回包必须 cache-control: no-store(不落盘)`)
    }
  })

  await check(...IDS[6], async () => {
    const r = await nodeFile(VM_PROJ, 'assets/big.bin', '-r 0-99')
    eq(r.status, 206, `带 Range 的状态码(整段回包:${r.raw.slice(0, 300)})`)
    ok(r.headers.includes('content-range'), `206 必须带 content-range(少了 pdf/mp4 就只能从头播)`)
    ok(/content-range:\s*bytes 0-99\/65536/.test(r.headers), `content-range 的值(实际:${r.raw.slice(0, 400)})`)
  })

  await check(...IDS[7], async () => {
    ok(pidA, '前面几条得先起得来')
    const url = await api(page, ([p, pid]) => window.api.fs.previewUrl(p, pid), ['index.html', pidA])
    ok(typeof url === 'string' && url.startsWith('selena-preview://'), `远程 html 的预览票(实际 ${JSON.stringify(url)})`)

    // 装进一个真 iframe:`frame-src 'self' selena-preview:` 放行它(而 `fetch` 会被
    // `connect-src 'self'` 拦下 —— 见文件头 ②)。子资源(s.css / p.png)由 iframe 内部
    // 按相对路径自己去取,走的正是 `allowRootForPreview` 登记的那个根。
    const how = await api(
      page,
      (u) =>
        new Promise((resolve) => {
          const f = document.createElement('iframe')
          f.id = 'e2e-nodisk-frame'
          // ⚠️ 必须**上屏**:下面要截这块 iframe 采点比色,而截图走的是合成器 ——
          //    离屏(原来的 left:-9999px)截出来是空的。底色给黑:它是"什么都没画"的
          //    那一档,和要验的两个色离得远,失败时一眼看得出是哪种失败。
          f.style.cssText =
            'position:fixed;left:0;top:0;width:400px;height:300px;border:0;background:#000;z-index:2147483647'
          f.addEventListener('load', () => resolve('load'))
          f.addEventListener('error', () => resolve('error'))
          f.src = u
          document.body.appendChild(f)
          setTimeout(() => resolve('timeout'), 20_000)
        }),
      url
    )
    eq(how, 'load', 'iframe 的加载结局')
    // 子资源真的被取到了 —— 判据在**节点侧的访问计数**上,不在画面上(画面是跨源的,读不到)。
    // 节点没有访问日志,所以退而求其次:上面 PV-5 已证明这三条 URL 各自 200;这里只再确认
    // iframe 没有停在 about:blank。⚠️ 「图和样式在页面上摆得对不对」仍然是**人瞄一眼**的活(B 档)。
    const src = await api(page, () => document.getElementById('e2e-nodisk-frame')?.getAttribute('src') ?? '')
    ok(src.startsWith('selena-preview://'), `iframe 的 src(实际「${src}」)`)

    // ── ★ 5.1 的人眼那一半:采点比色(2026-08-27 加)────────────────────────────
    // 原来这儿写着「图和样式在页面上对不对是 B 档,iframe 跨源读不到 DOM」——**读不到 DOM
    // 不等于看不到画面**。同源策略管的是脚本访问,截图走合成器,两条路。
    // 靶子的几何写死在 HTML 内联样式里(见上面造现场那段),所以坐标是确定的:
    //   #bg  400×80  在 y 0..80    → 采 (200, 40),它的底色**只**来自 assets/s.css
    //   #pic 120×120 在 y 80..200  → 采 (60, 140),那是一整块 IMG_FILL 的 png
    const s = await sampleColors(page.locator('#e2e-nodisk-frame'), { 背景: [200, 40], 图: [60, 140] }, PALETTE)
    console.log(
      `  \x1b[2m采点:背景 ${s.背景.hex}(最近 ${s.背景.nearest},差 ${s.背景.dist}) / ` +
        `图 ${s.图.hex}(最近 ${s.图.nearest},差 ${s.图.dist})\x1b[0m`
    )
    eq(
      s.背景.nearest,
      'css',
      `外链 css 的底色画出来了没有 —— 判"离哪个候选最近"。实际 ${s.背景.hex},候选 ${JSON.stringify(PALETTE)};` +
        `落到「黑」= 那条 <link> 没取到,落到「白」= 取到了但没生效`
    )
    eq(
      s.图.nearest,
      'img',
      `相对路径的 <img> 画出来了没有。实际 ${s.图.hex};落到「黑」= 碎图(那一跳没取到字节)`
    )
    // 再加一道上限:最近邻只说"离谁最近",万一四个候选都远(比如整块被别的东西盖住)它也会挑一个。
    // 90 这个数是这么来的 —— 2026-08-27 真机实测偏了 18(背景)和 38(图),那是 mac 广色域
    // (sRGB → P3)的转换,不是缺陷;而离最近的**错误**候选还有 226(css↔黑)和 281(img↔白)。
    // 90 卡在两者中间:容得下色域偏移,容不下"画的根本不是那个东西"。
    for (const [k, v] of Object.entries(s)) {
      ok(v.dist < 90, `${k} 这一点离它最近的候选也差了 ${v.dist}(实际 ${v.hex})—— 超过 90 就不是色域偏移能解释的了`)
    }
    // 顺手留一张现场图 —— 靶子是探针自己种的诱饵,拍它不违反 不落盘纪律。
    await shot(page, 'pv7-5.1-color')
    // 采完就撤:它盖在整个界面上,后面几条(PV-8 造本机项目)不该被一块黑挡着。
    await api(page, () => document.getElementById('e2e-nodisk-frame')?.remove())
  })

  await check(...IDS[8], async () => {
    // 本机项目那条路(`allowedRoots` 的本机分支)一行没动 —— 这是回归对照组。
    // `project.openFolder` 会弹系统对话框(探针点不动),所以用 `project.create` 造一个
    // Selena 自己管的目录:它是个**真的本机项目**,足够验那条分支。
    const before = new Set((await api(page, () => window.api.project.list())).projects.map((x) => x.id))
    const list = await api(page, () => window.api.project.create('e2e 本机对照组'))
    const p = list.projects.find((x) => !before.has(x.id))
    ok(p?.dir, `project.create 应造出一个新项目(实际 ${JSON.stringify(list.projects.map((x) => x.dir))})`)
    writeFileSync(join(p.dir, 'local-preview.html'), `<!doctype html><meta charset="utf-8"><p>local-control-group</p>`)
    const url = await api(page, ([f, pid]) => window.api.fs.previewUrl(f, pid), ['local-preview.html', p.id])
    ok(
      typeof url === 'string' && url.startsWith('selena-preview://'),
      `本机 html 的预览票(实际 ${JSON.stringify(url)})`
    )
    // 本机那条不该出现「远端」字样的降级,回的票必须指向真实磁盘路径。
    ok(decodeURIComponent(url).includes(p.dir), `本机预览票应指向 ${p.dir}(实际「${url}」)`)
  })

  skip('PV-x3', '5.3 不落盘-A:getCacheSize 前后无增长', '那个数太吵,判据换成 PV-10/PV-11 的按字节 grep(见文件头 ①)')

  await check(...IDS[9], async () => {
    ok(seenForwards.size > 0, '这一轮至少建过一条转发')
    await app.close()
    let left = []
    await until(
      async () => {
        const now = await sshListenPorts()
        left = [...seenForwards].filter((p) => now.has(p))
        return left.length === 0
      },
      { timeout: 25_000, interval: 1_000, label: '关窗口之后转发全部拆除' }
    ).catch(() => {})
    eq(left, [], `关掉窗口之后仍在 LISTEN 的转发口(应一个不剩)`)
  })

  await check(...IDS[10], async () => {
    // ★ 整支探针里最值钱的一条:远端字节**只途经 mac 的内存**。落进 userData 的任何一个
    //   角落(http 缓存 / Local Storage / IndexedDB / 崩溃报告 / 日志)都是 不落盘前提破了。
    // 诱饵只用"只存在于 VM 盘上"的三个。MARK_A/MARK_B 不能进这张单子 —— 见它们的注释。
    const hits = grepTree(profile, [MARK_HTML, MARK_CSS, MARK_DEV])

    // ⚠️ 2026-08-27:PV-4 一旦真跑,这一条必然命中三发 —— 4.7 走的 `startOnHost` 会把那个
    //    VM 目录 rsync 成**验证镜像**(`<profile>/workspace/<项目>-verify/`,真机上是
    //    `~/workspace/<项目>-verify/`)。那不是偷偷落盘,是那格开关**明码标价**的代价:
    //    设置页 `settings.tsx:4030` 那段 `hint--bad` 的原话是「开了这一格,把活关在 VM 里
    //    对这台引擎的隔离收益就归零」。所以命中要分两类算账,不能一刀切红,也不能一刀切绿:
    //      ① 落在验证镜像里 —— 打印、记账,不判红(但必须"开着通道才可能有",见下面那条);
    //      ② 落在**其它任何地方** —— 不落盘前提真破了,判红。
    const MIRROR = /[/\\]workspace[/\\][^/\\]+-verify[/\\]/
    const mirror = hits.filter((h) => MIRROR.test(h))
    const leaked = hits.filter((h) => !MIRROR.test(h))
    if (mirror.length) {
      console.log(
        `  \x1b[2m⚑ 验证镜像里 ${mirror.length} 条命中 —— 4.7 那格开关明码标价的代价,不算漏:\x1b[0m`
      )
      for (const m of mirror) console.log(`  \x1b[2m    ${m}\x1b[0m`)
    }
    // 反向的钉子:通道**没开**却冒出一份镜像,那就不是"代价"而是真漏了。
    ok(
      mirror.length === 0 || hostChoice?.hostExecReady === true,
      `没开宿主执行通道却出现了验证镜像 —— 这就不是代价,是真漏:${JSON.stringify(mirror)}`
    )
    eq(leaked, [], `userData 里搜到那份 VM 文件的特征串(每一条都是一次落盘)`)
  })

  await check(...IDS[11], async () => {
    const dirs = cacheDataDirs(profile)
    console.log(
      `  \x1b[2mCache_Data:${dirs.length ? dirs.map((d) => `${d.path} ${d.files} 个 / ${d.bytes}B`).join('  ') : '(一个都没有)'}\x1b[0m`
    )
    // 断言写在**内容**上而不是"目录必须空":这个分区里也会落别的东西(favicon 之类),
    // 而 5.6 真正要证的是「远端字节没进去」。目录大小只打印给人读。
    const hits = dirs.flatMap((d) => grepTree(d.path, [MARK_HTML, MARK_CSS, MARK_DEV]))
    eq(hits, [], 'Cache_Data 里搜到远端字节')
  })

  // 收拾自己造的现场。⚠️ 用 try 包住:清理失败不该把一整轮绿判红。
  try {
    // 模式限定到 `e2e-preview/` 这两个目录下的 serve.cjs:光写 `serve\.cjs` 会连人家自己在这台
    // 引擎 VM 里跑的同名脚本一起掐掉。`[p]` 同上,防自杀。
    await vm(`pkill -f "e2e-[p]review.*serve\\.cjs" 2>/dev/null; rm -rf "${VM_PROJ}" "${VM_PROJ2}"; true`)
  } catch (e) {
    console.log(`\x1b[33m⚑ VM 侧现场没清掉(下一轮会重造,不影响):${e instanceof Error ? e.message : e}\x1b[0m`)
  }

  process.exit(report() ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
