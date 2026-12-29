// ⚠️ 草稿探针(`_` 前缀 ⇒ IV8 不收它,查完就删)。
//
// 目的:把「应用起来头十几秒主进程被同步堵住」这件事量成一条时间线。
// 做法:起完应用之后每 100ms 打一次 `app.evaluate(() => process.uptime())`。
//   - 往返耗时 = 主进程事件循环这一刻的排队延迟(CDP 那一跳是 μs 级,忽略不计);
//   - 回来的 `process.uptime()` 把每个样本锚到**主进程自己的时间轴**上,
//     这样不管我从哪一刻开始 ping,卡顿窗口的绝对位置都是可比的。
//
// 用法:
//   SELENA_E2E_XVFB=1 xvfb-run -a node e2e/_mainlag-probe.mjs
//   LAG_DUR=60000 ...            # 采样时长,默认 40s
//   SELENA_BOOT_TRACE=1 ...      # 顺带把主进程的分段启动日志打出来对齐
import { launchApp } from './harness.mjs'

const DUR = Number(process.env.LAG_DUR || 40_000)
const STEP = Number(process.env.LAG_STEP || 100)
const LOUD = Number(process.env.LAG_LOUD || 300) // 超过这个毫秒数就单列出来

const bootLines = []
const t0 = Date.now()
const { app } = await launchApp({ seed: {} })
const launchMs = Date.now() - t0

const proc = app.process()
for (const [name, stream] of [
  ['out', proc.stdout],
  ['err', proc.stderr]
]) {
  stream?.on('data', (b) => {
    for (const line of String(b).split('\n')) if (line.trim()) bootLines.push(`[${name}] ${line}`)
  })
}

const samples = [] // { at: 采样发出时(离 launch 多久), ms: 往返, up: 主进程 uptime(ms) }
const loopT0 = Date.now()
while (Date.now() - loopT0 < DUR) {
  const s = Date.now()
  let up
  try {
    up = await app.evaluate(() => process.uptime() * 1000)
  } catch (e) {
    console.log(`ping 挂了:${e.message}`)
    break
  }
  const ms = Date.now() - s
  samples.push({ at: s - loopT0, ms, up: Math.round(up) })
  const rest = STEP - ms
  if (rest > 0) await new Promise((r) => setTimeout(r, rest))
}

const sorted = samples.map((x) => x.ms).sort((a, b) => a - b)
const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
const loud = samples.filter((x) => x.ms >= LOUD)

console.log(`\nlaunchApp 耗时 ${launchMs}ms(这段里主进程是不是也堵过,看下面第一个样本的 uptime)`)
console.log(`样本 ${samples.length} 条,p50=${q(0.5)}ms p90=${q(0.9)}ms p99=${q(0.99)}ms max=${sorted.at(-1)}ms`)
console.log(`≥${LOUD}ms 的 ${loud.length} 条:`)
for (const x of loud) {
  // uptime 是「回来那一刻」的,减去往返就是卡顿窗口的起点
  console.log(`  主进程 t=${((x.up - x.ms) / 1000).toFixed(1)}s → 堵了 ${x.ms}ms(ping 发出于 launch 后 ${(x.at / 1000).toFixed(1)}s)`)
}
if (bootLines.length) {
  console.log(`\n主进程 stdio ${bootLines.length} 行:`)
  for (const l of bootLines) console.log('  ' + l)
}

await app.close()
process.exit(loud.length ? 1 : 0)
