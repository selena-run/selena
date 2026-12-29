// 读 src/main/cpu-prof.ts dump 出来的 .cpuprofile,找出「主线程连续忙了很久」的那几段,
// 并把每一段里的自身耗时热点和调用栈打出来。(不是探针,是给 main-lag-probe.mjs 配的量具 ——
// 文件名不以 `-probe.mjs` 结尾,所以 IV8 的全量清单不收它。)
//
// ⚠️ 「ping 慢」和「主线程忙」是两件事:这里报的是**忙**。某一秒 ping 慢而这里一个段都没有,
//    说明主线程当时是 (idle) —— 那就不是主进程的锅,多半是整台机器在被抢 CPU。
//
// 用法:node e2e/cpuprof-top.mjs /tmp/main.cpuprofile [最短窗口ms=400] [每段列几条=12]
import { readFileSync } from 'node:fs'

const [file, minMsArg, topArg] = process.argv.slice(2)
if (!file) {
  console.error('用法:node e2e/_cpuprof-top.mjs <.cpuprofile> [最短窗口ms] [每段列几条]')
  process.exit(2)
}
const MIN_MS = Number(minMsArg || 400)
const TOP = Number(topArg || 12)

const prof = JSON.parse(readFileSync(file, 'utf8'))
const byId = new Map(prof.nodes.map((n) => [n.id, n]))
const parent = new Map()
for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id)

const label = (n) => {
  const f = n.callFrame
  const name = f.functionName || '(匿名)'
  const url = (f.url || '').replace(/^file:\/\//, '').replace(process.cwd() + '/', '')
  return url ? `${name} @ ${url}:${f.lineNumber + 1}` : name
}
const stackOf = (id) => {
  const out = []
  for (let cur = id; cur != null; cur = parent.get(cur)) {
    const n = byId.get(cur)
    if (!n) break
    out.push(label(n))
  }
  return out
}
const IDLE = new Set(['(idle)', '(root)'])
const isIdle = (id) => IDLE.has(byId.get(id)?.callFrame.functionName ?? '')

// 绝对时间轴(μs)
const times = []
let t = prof.startTime
for (const d of prof.timeDeltas) {
  t += d
  times.push(t)
}
const T0 = prof.startTime

// 连续非 idle 的段
const runs = []
let cur = null
for (let i = 0; i < prof.samples.length; i++) {
  const id = prof.samples[i]
  if (isIdle(id)) {
    if (cur) {
      runs.push(cur)
      cur = null
    }
    continue
  }
  if (!cur) cur = { from: i, to: i }
  cur.to = i
}
if (cur) runs.push(cur)

for (const r of runs) {
  r.ms = (times[r.to] - times[r.from]) / 1000
  r.startMs = (times[r.from] - T0) / 1000
}
runs.sort((a, b) => b.ms - a.ms)

const big = runs.filter((r) => r.ms >= MIN_MS)
console.log(`profile 总长 ${((prof.endTime - T0) / 1000 / 1000).toFixed(1)}s,样本 ${prof.samples.length} 个`)
console.log(`连续忙 ≥${MIN_MS}ms 的段:${big.length} 个(最长 ${runs[0]?.ms.toFixed(0)}ms)\n`)

for (const r of big.slice(0, 8)) {
  console.log(`━━ 主进程 t=${(r.startMs / 1000).toFixed(2)}s 起,连续忙 ${r.ms.toFixed(0)}ms(${r.to - r.from + 1} 个样本)`)
  // 自身耗时(叶子节点计数)
  const self = new Map()
  const leafStack = new Map()
  for (let i = r.from; i <= r.to; i++) {
    const id = prof.samples[i]
    const dt = (times[i] - times[i - 1] || 0) / 1000
    self.set(id, (self.get(id) ?? 0) + dt)
    if (!leafStack.has(id)) leafStack.set(id, stackOf(id))
  }
  const ranked = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP)
  for (const [id, ms] of ranked) {
    const st = leafStack.get(id)
    console.log(`   ${ms.toFixed(0).padStart(6)}ms  ${st[0]}`)
    for (const f of st.slice(1, 7)) console.log(`           ↑ ${f}`)
  }
  console.log('')
}
