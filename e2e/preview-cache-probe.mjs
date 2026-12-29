// 远程静态文件预览的 **不落盘**实测:Chromium 会不会把预览响应的字节写到 userData 里?
//
// 为什么要这一份(设计文档 §3.5(B)):那个方案让 VM 上的 http 服务当伺服、宿主的
// `selena-preview://` handler 当反向代理。字节全程只过内存 —— **前提是浏览器不把响应缓存到
// 磁盘上**。"代码不落宿主盘"是把项目搬进 VM 的全部理由,所以这一条是那个方案的否决项,
// 而不是"再优化一下"。它必须实测:自定义 scheme 的响应算不算 HTTP 缓存的一员,规范上没写,
// 各版本 Chromium 也不保证一致。
//
// 四类靶子(2×2):
//   ① 自定义特权 scheme + **不发任何缓存头**   ← "忘了写 no-store"的样子,最坏情况
//   ② 自定义特权 scheme + `no-store`           ← 今天 html-preview.ts 的样子
//   ③ http://127.0.0.1 + `max-age=3600`        ← 我在方案里劝退的那条(直接把 iframe 指过去)
//   ④ http://127.0.0.1 + `no-store`
// 每类都是「一份 html + 它用 <link> 引的一份 css」,所以顶层文档和子资源分别有结论。
//
// 两条互不依赖的证据:
//   A. **验尸 grep** —— Electron 退出后,在整个 userData 目录里搜那 8 枚标记。
//   B. **跨进程复用** —— 同一个 userData 再起一次,服务端一律 503。页面上还看得见 phase 1
//      的标记 ⇒ 只能是从磁盘缓存来的(内存缓存活不过进程重启)。
//   A 会被"缓存里存的是压缩过的字节"骗过,B 不会;B 会被"它只是没重发请求"干扰,A 不会。
//   **两条都阴性**才算过关。
//
// 跑法:node e2e/preview-cache-probe.mjs
// ⚠️ 这份探针**必须在有图形界面的机器上跑**(开发容器里 Electron 缺 libnspr4、也没有 X)。
//    在 mac 上跑:node e2e/preview-cache-probe.mjs
// 留现场排查:PROBE_KEEP=1

// 这支不走 launchApp(自己 spawnSync 起一个自带 main 的 electron),所以 harness 那条
// "只要用了 launchApp 就一定有显示"够不着它 —— 实测在 colima VM 里报的正是
// `Missing X server or $DISPLAY`。这一句把 X 显示补上,必须排在所有副作用之前。
import './xvfb.mjs'
import { createRequire } from 'module'
import { spawnSync } from 'child_process'
import { createServer } from 'net'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import { randomBytes } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'

const require = createRequire(import.meta.url)

function electronBinary() {
  if (process.env.PROBE_ELECTRON) return process.env.PROBE_ELECTRON
  try {
    return require('electron')
  } catch {
    return null
  }
}

/** 要一个空着的端口。两个阶段必须**同一个**端口 —— 缓存的键里有 origin。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

/** 递归读整棵目录,回 [路径, 内容] —— 只用来 grep,所以单文件设个上限免得读进一个巨物。 */
function* walk(dir, cap = 64 * 1024 * 1024) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      yield* walk(p, cap)
    } else if (e.isFile()) {
      try {
        if (statSync(p).size > cap) continue
        yield [p, readFileSync(p)]
      } catch {
        /* 读不动就跳过 —— 缓存文件可能正被占着 */
      }
    }
  }
}

const electron = electronBinary()
if (!electron) {
  console.error('找不到 electron 二进制:这份镜像里没有 node_modules/electron。')
  console.error('把 PROBE_ELECTRON=<electron 可执行文件路径> 传进来再跑。')
  process.exit(2)
}

const port = await freePort()
const userData = mkdtempSync(join(tmpdir(), 'selena-cacheprobe-'))
// phase 3 换一个干净的 userData —— 和前两阶段共用的话,grep 命中归谁的就说不清了。
const userData3 = mkdtempSync(join(tmpdir(), 'selena-cacheprobe-mp-'))
const seed = randomBytes(4).toString('hex').toUpperCase()
// 标记要**不可能**在别处出现,而且是纯 ASCII(缓存里以原样字节存)。
const markers = {}
for (const k of ['csPlain', 'csNostore', 'httpPlain', 'httpNostore']) {
  markers[`${k}Html`] = `PRBMK-${seed}-${k.toUpperCase()}-HTML`
  markers[`${k}Css`] = `PRBMK-${seed}-${k.toUpperCase()}-CSS`
}
for (const k of ['mpNetCache', 'mpNetNostore', 'mpNetCacheOpt', 'mpUndiciCache']) {
  markers[k] = `PRBMK-${seed}-${k.toUpperCase()}`
}

const MAIN = join(process.cwd(), 'e2e', 'preview-cache-probe-main.cjs')

function runPhase(phase) {
  const env = {
    ...process.env,
    PROBE_CFG: JSON.stringify({ phase, userData: phase === 3 ? userData3 : userData, port, markers })
  }
  // 这个变量在(Claude Code 那类)Electron-as-node 的 shell 里是有值的,继承下去 electron
  // 就退化成一个 node,窗口一个都不会开 —— 表现是探针"什么都没测到"。
  delete env.ELECTRON_RUN_AS_NODE
  const r = spawnSync(electron, ['--no-sandbox', MAIN], { env, encoding: 'utf8', timeout: 120_000 })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const line = out.split('\n').find((l) => l.startsWith('PROBE_JSON:'))
  if (!line) {
    console.error(`phase ${phase} 没有拿到结果。原始输出:\n${out}`)
    process.exit(3)
  }
  return { data: JSON.parse(line.slice('PROBE_JSON:'.length)), out }
}

// ── phase 1:正常伺服 ────────────────────────────────────────────────────────────
const p1 = runPhase(1)

// ── 验尸 grep(此刻 Electron 已退出,文件系统是静的)────────────────────────────
const hits = {}
for (const key of Object.keys(markers)) hits[key] = []
const needles = Object.entries(markers).map(([k, v]) => [k, Buffer.from(v, 'utf8')])
for (const [path, buf] of walk(userData)) {
  for (const [k, needle] of needles) {
    if (buf.includes(needle)) hits[k].push(path.slice(userData.length + 1))
  }
}

// ── phase 2:同一个 userData,服务端一律 503 ─────────────────────────────────────
const p2 = runPhase(2)

// ── 判定 ────────────────────────────────────────────────────────────────────────
const CLASSES = [
  { id: 'cs-plain', name: '自定义 scheme,无缓存头', html: 'csPlainHtml', css: 'csPlainCss' },
  { id: 'cs-nostore', name: '自定义 scheme,no-store', html: 'csNostoreHtml', css: 'csNostoreCss' },
  { id: 'http-plain', name: 'http 回环,max-age=3600', html: 'httpPlainHtml', css: 'httpPlainCss' },
  { id: 'http-nostore', name: 'http 回环,no-store', html: 'httpNostoreHtml', css: 'httpNostoreCss' }
]

console.log('\n════ 结果 ════')
console.log(`userData: ${userData}`)
console.log(`getCacheSize: phase1 ${JSON.stringify(p1.data.cacheBefore)} → ${JSON.stringify(p1.data.cacheAfter)}`)
console.log(`             phase2 ${JSON.stringify(p2.data.cacheBefore)} → ${JSON.stringify(p2.data.cacheAfter)}`)
console.log('')

let anyDisk = false
for (const c of CLASSES) {
  const s1 = p1.data.seen[c.id] ?? {}
  const s2 = p2.data.seen[c.id] ?? {}
  const loaded1 = s1.text === markers[c.html]
  const cssApplied1 = s1.color === 'rgb(1, 2, 3)'
  const reusedHtml = s2.text === markers[c.html]
  const reusedCss = s2.color === 'rgb(1, 2, 3)'
  const diskHtml = hits[c.html].length > 0
  const diskCss = hits[c.css].length > 0
  if (diskHtml || diskCss || reusedHtml || reusedCss) anyDisk = true
  console.log(`── ${c.name}`)
  console.log(`   phase1 装载:${loaded1 ? '✓' : `✗(${JSON.stringify(s1)})`}  css 生效:${cssApplied1 ? '✓' : `✗(${s1.color ?? ''})`}`)
  console.log(`   grep 落盘:html ${diskHtml ? `❗命中 ${hits[c.html].join(', ')}` : '未命中'} | css ${diskCss ? `❗命中 ${hits[c.css].join(', ')}` : '未命中'}`)
  console.log(`   phase2(服务端 503)复用:html ${reusedHtml ? '❗仍看得见 phase1 内容' : '否'} | css ${reusedCss ? '❗仍生效' : '否'}`)
  if (s2.loadError) console.log(`   phase2 装载错误:${s2.loadError}`)
  console.log('')
}

console.log(anyDisk ? '判定(渲染层取资源):❗有资源落盘或跨进程复用 —— 逐类看上面。' : '判定(渲染层取资源):✓ 四类都没有落盘、也没有跨进程复用。')

// ── phase 3:主进程自己那一跳 ───────────────────────────────────────────────────
const p3 = runPhase(3)
const MP = [
  { key: 'mpNetCache', name: "net.fetch(url) + 服务端 max-age" },
  { key: 'mpNetNostore', name: 'net.fetch(url) + 服务端 no-store' },
  { key: 'mpNetCacheOpt', name: "net.fetch(url, {cache:'no-store'}) + 服务端 max-age" },
  { key: 'mpUndiciCache', name: '全局 fetch(Node/undici) + 服务端 max-age' }
]
const hits3 = {}
for (const m of MP) hits3[m.key] = []
for (const [path, buf] of walk(userData3)) {
  for (const m of MP) {
    if (buf.includes(Buffer.from(markers[m.key], 'utf8'))) hits3[m.key].push(path.slice(userData3.length + 1))
  }
}

console.log('\n════ phase 3:主进程 handler 自己发的那一跳 ════')
console.log(`userData: ${userData3}   getCacheSize 收尾:${JSON.stringify(p3.data.cacheAfter)}`)
let anyDisk3 = false
for (const m of MP) {
  const got = p3.data.seen[m.key] ?? {}
  const ok = got.body === markers[m.key]
  const disk = hits3[m.key].length > 0
  if (disk) anyDisk3 = true
  console.log(`── ${m.name}`)
  console.log(`   取到内容:${ok ? '✓' : `✗(${JSON.stringify(got)})`}`)
  console.log(`   grep 落盘:${disk ? `❗命中 ${hits3[m.key].join(', ')}` : '未命中'}`)
  console.log(`   服务端看到的 UA:${(p3.data.ua ?? {})[m.key] ?? '(没记到)'}`)
}
console.log(
  anyDisk3
    ? '\n判定(主进程那一跳):❗有落盘 —— 上面哪一行命中,那种写法就不能用。'
    : '\n判定(主进程那一跳):✓ 四种写法都没落盘。'
)

if (process.env.PROBE_KEEP === '1') console.log(`(留了现场:${userData} / ${userData3})`)
else {
  rmSync(userData, { recursive: true, force: true })
  rmSync(userData3, { recursive: true, force: true })
}
