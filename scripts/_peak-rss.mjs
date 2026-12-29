// ─────────────────────────────────────────────────────────────────────────────
// 量具:跑一条命令,报它**整棵进程树**的峰值 RSS。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要自己写:这台 Linux 节点**没有 /usr/bin/time**(`-f %M` 那条路不通),而
// `process.resourceUsage().maxRSS` 只覆盖**当前进程**—— build 是 `npm run build`
// → `node scripts/build-targets.mjs` → `node scripts/vite-build.mjs` 一串子进程,
// 吃内存的全在最里面那层,父进程量出来是个几十 MB 的空数。
//
// 做法:按固定间隔遍历进程树(`/proc/<pid>/task/<tid>/children` 拿子进程),读每个
// `/proc/<pid>/status` 的 **VmHWM**(内核替我们记的"这个进程这辈子的峰值 RSS",
// 不是此刻的 VmRSS —— 用 VmRSS 的话采样间隔里的尖峰会整个漏掉)。
//
// ⚠️ 报两个数,别混:
//   · **单进程峰值** —— 所有进程各自 VmHWM 的最大值。`--max-old-space-size` 是**每进程**
//     的堆上限,所以判 FLOOR_MB 该看这个。
//   · **同时在场合计** —— 每次采样时在场进程 VmRSS 之和的最大值。判"这台机器够不够"
//     要看这个,因为并行的 target 是真的同时占着物理内存。
//
// ⚠️ VmHWM 是峰值、VmRSS 是当下,两者不能相加混用:把各进程的 VmHWM 加起来会**高估**
//    (它们的峰值未必同时发生)。所以"合计"那一栏刻意用 VmRSS 当场求和。
//
// 用法:node scripts/_peak-rss.mjs <标签> -- <命令...>
//   node scripts/_peak-rss.mjs renderer -- npx electron-vite build --outDir out
//
// `_` 前缀 = 临时量具,不进 package.json。

import { spawn } from 'child_process'
import { readFileSync, readdirSync } from 'fs'

const SAMPLE_MS = 50

const argv = process.argv.slice(2)
const sep = argv.indexOf('--')
if (sep < 1) {
  console.error('用法: node scripts/_peak-rss.mjs <标签> -- <命令...>')
  process.exit(2)
}
const label = argv.slice(0, sep).join(' ')
const cmd = argv.slice(sep + 1)

function kb(pid, field) {
  try {
    const m = new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm').exec(
      readFileSync(`/proc/${pid}/status`, 'utf8')
    )
    return m ? Number(m[1]) : 0
  } catch {
    return 0 // 进程刚退出 —— 正常,不是错误
  }
}

function children(pid) {
  const out = []
  try {
    for (const tid of readdirSync(`/proc/${pid}/task`)) {
      const raw = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim()
      if (raw) out.push(...raw.split(/\s+/).map(Number))
    }
  } catch {
    /* 同上 */
  }
  return out
}

function tree(root) {
  const seen = new Set()
  const stack = [root]
  while (stack.length) {
    const pid = stack.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    stack.push(...children(pid))
  }
  return [...seen]
}

const t0 = Date.now()
const child = spawn(cmd[0], cmd.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })

let maxSingle = 0 // 单进程 VmHWM 的最大值
let maxSingleWho = ''
let maxConcurrent = 0 // 同时在场 VmRSS 之和的最大值
let samples = 0

function sample() {
  const pids = tree(child.pid)
  let sum = 0
  for (const pid of pids) {
    const hwm = kb(pid, 'VmHWM')
    const rss = kb(pid, 'VmRSS')
    sum += rss
    if (hwm > maxSingle) {
      maxSingle = hwm
      try {
        maxSingleWho = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim().slice(0, 110)
      } catch {
        maxSingleWho = `pid ${pid}`
      }
    }
  }
  if (sum > maxConcurrent) maxConcurrent = sum
  samples++
}

sample() // 立刻采一次 —— 秒级以下的靶子否则会一次都采不到(自检时踩过)
const timer = setInterval(sample, SAMPLE_MS)

let tail = ''
for (const s of [child.stdout, child.stderr]) {
  s.on('data', (b) => {
    tail = (tail + b.toString()).slice(-4000)
  })
}

child.on('exit', (code) => {
  clearInterval(timer)
  const secs = ((Date.now() - t0) / 1000).toFixed(2)
  const mb = (x) => (x / 1024).toFixed(0)
  console.log(
    `\n▣ [${label}] exit=${code} · ${secs}s · 采样 ${samples} 次(每 ${SAMPLE_MS}ms)\n` +
      `  单进程峰值 VmHWM : ${mb(maxSingle)} MB   ← 判 --max-old-space-size / FLOOR_MB 看这个\n` +
      `  同时在场合计 VmRSS: ${mb(maxConcurrent)} MB   ← 判这台机器够不够看这个\n` +
      `  峰值那个进程: ${maxSingleWho}`
  )
  if (code !== 0) console.log(`\n--- 末尾输出 ---\n${tail}`)
  process.exit(code ?? 1)
})
