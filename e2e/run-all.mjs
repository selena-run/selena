// ─────────────────────────────────────────────────────────────────────────────
// 全量 e2e 跑测器 —— `npm run e2e:all`
// ─────────────────────────────────────────────────────────────────────────────
//
// 替掉的东西:package.json 里那条手写的 `node a.mjs && node b.mjs && …` 长串。它有三个毛病,
// 每一个都在 2026-08-18 这次盘账里当场兑现了:
//
//   ① **漏**:82 支探针只串了 21 支,其余 61 支只在"人记得"时跑。清单化之后由 IV8 守着
//      (probes.mjs 漏登记 ⇒ 红)。
//   ② **慢**:纯串行。每支自己 mkdtemp 自己的 profile、自己起自己的 Electron,天然独立 ——
//      唯一真冲突是手机端探针的**硬编码端口**(14 支里 5 对撞号),这里当互斥资源处理,
//      不必去改那 14 个文件。
//   ③ **`&&` 是假的**:全仓 36 支探针调完 `report()` 就结束、从不 `process.exit`,退出码恒 0,
//      于是 `&&` 一路串下去、整条命令还报成功(invisible-probe 的 IV6 当时正红着,而
//      `e2e:all` 从没因此失败过)。根治在 harness 的 `report()` 里(它现在会设 exitCode),
//      这里再补一道:**退出码 0 但输出里有 `✗` 或「N 未通过」也算红** —— 谁哪天绕开 harness
//      自己打印结果,也漏不掉。
//
// ── 跑法 ──────────────────────────────────────────────────────────────────────
//   node e2e/run-all.mjs                 默认档:suite + solo(不抢焦点、不烧 token)
//   node e2e/run-all.mjs --jobs 6        并发槽数(默认 4)
//   node e2e/run-all.mjs --timeout 240   单支超时上限,秒(默认 300)
//   node e2e/run-all.mjs --foreground    连「真的要前台」那几支一起跑(会在你桌面上弹窗;一支一支来,
//                                        发真键的那几支开跑前会说要多久别碰键盘鼠标)
//   node e2e/run-all.mjs --live          连烧 token 那几支一起跑
//   node e2e/run-all.mjs --manual        连没有断言的观测脚本一起跑(只看输出)
//   node e2e/run-all.mjs --only phone    只跑名字里带 phone 的
//   node e2e/run-all.mjs --list          只列清单,不跑
//
// ⚠️ **并发安全性不是假定出来的**,逐条查过:
//   · 临时目录:每支自己 `mkdtemp`,互不相干。
//   · 开跑时的残留清扫(cleanup.mjs 的 `sweepStale`)有 `freshMs = 10min` 那道闸,
//     刚动过的目录一律不碰 —— 它的注释里写明这就是为「两轮 e2e 撞在一起」准备的。
//   · 真实历史看门狗取的是各自进程的基线,并发只会让它更保守(别人建的会被算进来 ⇒ 只多报
//     不漏报,而它本来就只报告不删)。
//   · 像素/延迟断言那几支标了 `solo`,调度器保证它们跑的时候机器上没有别人。

import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { probeSets } from './probes.mjs'

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(n)
const opt = (n, d) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}

const JOBS = Math.max(1, Number(opt('--jobs', '4')))
/**
 * 单支超时上限。**没有这道闸的代价是当场兑现的**:2026-08-18 第一次真跑全量,align-probe /
 * composer-big-probe / phone-newproj-probe 三支挂住不退(21 / 20 / 14 分钟还在那儿),而
 * 调度器只会一直等 —— 更糟的是 solo 档排在队尾、要等 `load === 0`,于是整轮**永远不会结束**。
 *
 * 300s 这个数是照最慢的一支定的:实测 offline.mjs 313s(它内部 4 路并发跑 27 个 section),
 * 所以它自己带一份更宽的上限(见 probes.mjs 的 `timeout`)。其余单支实测最慢 73s(toolbar,
 * 且那是四路争 CPU 时的数),300s 有四倍余量 —— 撞上它基本等于"这支挂了"。
 */
const TIMEOUT_MS = Math.max(10, Number(opt('--timeout', '300'))) * 1000
const ONLY = opt('--only', '')
const groups = new Set(['suite', 'solo'])
if (flag('--foreground')) groups.add('foreground')
if (flag('--live')) groups.add('live')
if (flag('--manual')) groups.add('manual')

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`
}

// ── 选人 ──────────────────────────────────────────────────────────────────────
// 清单可能有两份(e2e/ 和可选的 private/e2e/),每条带上自己的目录。
const SETS = await probeSets()
const ALL = SETS.flatMap(({ dir, probes }) => Object.entries(probes).map(([file, v]) => ({ file, dir, ...v })))
const picked = ALL.filter((p) => groups.has(p.group) && (!ONLY || p.file.includes(ONLY))).map((p) => ({ ...p, weight: p.weight ?? 1 }))

// 硬编码端口 = 互斥资源。从源码里读,不要人手在清单里同步一份(那份早晚会漂)。
for (const p of picked) {
  const m = readFileSync(`${p.dir}/${p.file}`, 'utf8').match(/^const PORT = (\d+)/m)
  p.port = m ? m[1] : null
}

if (flag('--list')) {
  console.log(C.bold(`\n清单(${picked.length} 支,档:${[...groups].join(' + ')})\n`))
  for (const p of picked) {
    console.log(
      `  ${p.file.padEnd(34)} ${p.group.padEnd(11)}${p.port ? C.dim(`port ${p.port} `) : ''}${p.why ? C.dim(p.why) : ''}`
    )
  }
  process.exit(0)
}

// ── 先 build 一次(而不是每支各 build 一次)────────────────────────────────────
//
// 老写法里每条命令前面都挂着 `node e2e/build-if-stale.mjs`。它不重复 build(有 stamp),
// 但每次都要起一个 node、把 src/ 整棵树 stat 一遍 —— 82 支就是 82 遍。
console.log(C.dim('▶ 先查一次 out/ 新鲜度'))
const b = spawnSync('node', ['e2e/build-if-stale.mjs'], { stdio: 'inherit' })
if (b.status !== 0) {
  console.log(C.red('build 失败 —— 停在这儿。拿旧产物跑出来的绿是假的(harness 铁律 6)。'))
  process.exit(2)
}

// ── 调度 ──────────────────────────────────────────────────────────────────────
//
// 三条约束:总权重 ≤ JOBS、solo 与 foreground 独占、同端口互斥。独占的排最后跑 —— 早跑会让
// 前面那批并发槽空着等。foreground 也独占:前台只有一个,两支同时抢,真键就按到对方窗口里去了。
const alone = (p) => p.group === 'solo' || p.group === 'foreground'
const order = [...picked].sort((a, b2) => (alone(a) ? 1 : 0) - (alone(b2) ? 1 : 0))
const results = []
const t0 = Date.now()
let load = 0
let exclusive = false
const heldPorts = new Set()
let started = 0

const canStart = (p) => {
  if (exclusive) return false
  if (alone(p)) return load === 0
  if (load + p.weight > JOBS) return false
  if (p.port && heldPorts.has(p.port)) return false
  return true
}

function runOne(p) {
  return new Promise((resolve) => {
    const st = Date.now()
    started++
    console.log(C.dim(`  ▸ [${started}/${order.length}] ${p.file}${alone(p) ? ' (独占)' : ''}`))
    const child = spawn('node', [`${p.dir}/${p.file}`], { env: process.env })
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
      // 要前台的边跑边打:「接下来约 N 秒别碰键盘鼠标」攒到最后才看见就没用了。
      if (p.group === 'foreground') process.stdout.write(d)
    })
    child.stderr.on('data', (d) => (out += d))
    // 超时就杀。**SIGKILL 而不是 SIGTERM**:挂住的探针多半卡在 `await` 一个永不 resolve 的
    // Playwright 调用上,node 的默认 SIGTERM 处理要等事件环转一圈,而它转不动。
    // 连带杀 Electron 子进程是 detached 之外的另一件事 —— 这里不做,交给 cleanup.mjs 的
    // 残留清扫(它下一轮开跑时会收掉),因为 spawn 没开 detached、拿不到进程组。
    const cap = p.timeout ? p.timeout * 1000 : TIMEOUT_MS
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, cap)
    child.on('close', (code) => {
      clearTimeout(timer)
      const ms = Date.now() - st
      if (timedOut) out += `\n\x1b[31m✗ 超时:${(cap / 1000).toFixed(0)}s 内没退出,已 SIGKILL\x1b[0m\n`
      // 退出码之外的第二道判据 —— 见文件头③。`\x1b[31m✗` 是 harness 打红叉的写法;
      // 「N 未通过」是它汇总那一行。谁绕开 harness 自己打印,也照样被这条兜住。
      // 用 includes 而不是正则:`\x1b` 在正则里会被 eslint 的 no-control-regex 判成 error
      // (那条规则在 .mjs 上是开着的),而这里要找的恰恰就是那个控制字符。
      const printedFail = out.includes('\x1b[31m✗') || out.includes('\n未通过:')
      const ok = code === 0 && !printedFail && !timedOut
      results.push({ ...p, ms, code, ok, out, printedFail, timedOut })
      console.log(
        `  ${ok ? C.green('✓') : C.red('✗')} ${p.file.padEnd(34)} ${C.dim(`${(ms / 1000).toFixed(1)}s`)}` +
          (ok
            ? ''
            : C.red(
                timedOut
                  ? `  超时(>${(cap / 1000).toFixed(0)}s),已 SIGKILL`
                  : `  exit=${code}${printedFail && code === 0 ? ' (退出码是 0,但输出里有红)' : ''}`
              ))
      )
      resolve()
    })
  })
}

const queue = [...order]
const running = new Set()

await new Promise((done) => {
  const pump = () => {
    for (;;) {
      const i = queue.findIndex(canStart)
      if (i < 0) break
      const [p] = queue.splice(i, 1)
      // 验闸的那支红了,后面发真键的就不能跑:它们会按 ⌥⌘W、⌘Q,闸不灵就按进别的窗口里去了。
      if (p.after && results.some((r) => r.file === p.after && !r.ok)) {
        const out = `没跑:${p.after} 没过`
        results.push({ ...p, ms: 0, code: null, ok: false, out })
        console.log(`  ${C.red('✗')} ${p.file.padEnd(34)} ${C.red(out)}`)
        continue
      }
      load += p.weight
      if (alone(p)) exclusive = true
      if (p.port) heldPorts.add(p.port)
      const t = runOne(p).then(() => {
        load -= p.weight
        if (alone(p)) exclusive = false
        if (p.port) heldPorts.delete(p.port)
        running.delete(t)
        pump()
      })
      running.add(t)
    }
    if (!queue.length && !running.size) done()
  }
  pump()
})

// ── 汇总 ──────────────────────────────────────────────────────────────────────
const bad = results.filter((r) => !r.ok)
const wall = Date.now() - t0
const cpu = results.reduce((s, r) => s + r.ms, 0)

if (bad.length) {
  console.log(C.bold(C.red(`\n━━ ${bad.length} 支未通过,输出如下 ━━`)))
  for (const r of bad) {
    console.log(C.bold(C.red(`\n──── ${r.file} (exit=${r.code}) ────`)))
    // 只回放最后 60 行:红的原因一定在尾部(harness 的「未通过:」清单),而全量回放
    // 会把 82 支的输出堆成几千行,人反而找不到。
    const lines = r.out.split('\n')
    console.log(lines.slice(-60).join('\n'))
  }
}

const slow = [...results].sort((a, b2) => b2.ms - a.ms).slice(0, 8)
console.log(C.bold(`\n━━ 全量 e2e:${results.length - bad.length}/${results.length} 支通过 ━━`))
console.log(
  `总墙钟 ${(wall / 1000).toFixed(1)}s · 各支合计 ${(cpu / 1000).toFixed(1)}s · ` +
    `并发 ${JOBS} 槽,省下 ${((cpu - wall) / 1000).toFixed(1)}s`
)
console.log(C.dim('\n最慢的 8 支:'))
for (const r of slow) console.log(C.dim(`  ${r.file.padEnd(34)} ${(r.ms / 1000).toFixed(1)}s`))

const skipped = ALL.filter((p) => !groups.has(p.group))
if (skipped.length) {
  console.log(C.dim(`\n本轮没跑(${skipped.length} 支):`))
  const by = {}
  for (const p of skipped) (by[p.group] ??= []).push(p.file)
  const flagOf = { foreground: '--foreground', live: '--live', manual: '--manual' }
  for (const [g, fs] of Object.entries(by)) console.log(C.dim(`  ${g.padEnd(11)}${fs.length} 支(${flagOf[g]})  ${fs.join(' ')}`))
}

process.exit(bad.length ? 1 : 0)
