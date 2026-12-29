// ─────────────────────────────────────────────────────────────────────────────
// 「中途换 X 要重付多少缓存钱」—— 一次会话里连问四轮,每轮读 cache_read / cache_creation
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要实测,而不是照着定价推:
//
//   官方的失效表按层级列(tools → system → messages),但**没有** effort 这一项,而
//   `applyFlagSettings` 到底会不会顺带把系统提示或工具表重建一遍,文档也不承诺。
//   自动 effort 的整个设计前提就是"每轮改 effort 是免费的、换模型很贵" —— 这个前提值
//   多少钱,得由这台机器上的真实数字说了算,不能由推算说了算。
//
// 四轮,同一个会话,每轮问同样长度的一句话:
//   ① 什么都不变        → 基线:该几乎全是 cache_read
//   ② 只改 effort       → 预期仍是 cache_read(effort 不在缓存前缀里)
//   ③ 切 ultracode      → 预期转成 cache_creation(它连带 enableWorkflows = 改工具表)
//   ④ 换模型            → 预期整段 cache_creation(缓存按模型分桶)
//
// 每轮先垫一段够长的上下文,否则前缀根本到不了可缓存的下限,四轮全是 0,看不出区别。
//
// 用法:  node e2e/effort-cache-probe.mjs [--model-a claude-opus-5] [--model-b claude-sonnet-5]

import { query } from '@anthropic-ai/claude-agent-sdk'
import { probeSandbox } from './probe-sandbox.mjs'

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : dflt
}
const MODEL_A = arg('--model-a', undefined)
const MODEL_B = arg('--model-b', 'claude-sonnet-5')

const sbx = probeSandbox({ label: 'effort-cache', realHome: true })

// 垫料:把前缀顶过可缓存下限(最新几个模型是 512-1024 token,老的到 4096)。内容是什么
// 不重要,重要的是**每一轮都一模一样**——它是被缓存的那一段。
const FILLER = ('以下是一份无关紧要的背景资料,你不需要对它做任何事,只需记住它存在。' +
  '编号规则:每一条形如「A-序号:说明」,说明是随机词的堆叠,没有语义。').repeat(4) +
  Array.from({ length: 120 }, (_, i) => `A-${i}: 参考 条目 数据 记录 样例 占位 内容 若干`).join('\n')

const ASK = '只回答一个字:好'

const queue = []
let wake = null
let closed = false
const push = (m) => {
  queue.push(m)
  const w = wake
  wake = null
  w?.()
}
async function* stream() {
  while (true) {
    while (queue.length) yield queue.shift()
    if (closed) return
    await new Promise((r) => (wake = r))
  }
}

const q = query({
  prompt: stream(),
  options: {
    cwd: sbx.cwd,
    ...(MODEL_A ? { model: MODEL_A } : {}),
    effort: 'high',
    allowedTools: [],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: [],
    strictMcpConfig: true,
    permissionMode: 'bypassPermissions',
    env: sbx.env
  }
})

// ⚠️ 一个消费循环从头跑到尾。从 `for await` 里 break 会调用迭代器的 `.return()`,把 query
//    连同子进程一起收掉,下一次 applyFlagSettings/setModel 就撞 ProcessTransport not ready。
let settle = null
let model = ''
let last = null
const consumer = (async () => {
  for await (const m of q) {
    if (m.type === 'system' && m.subtype === 'init') {
      model = m.model ?? model
      continue
    }
    if (m.type === 'result') {
      const u = m.usage ?? {}
      last = {
        input: u.input_tokens ?? 0,
        output: u.output_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
        costUsd: m.total_cost_usd ?? 0
      }
      const s = settle
      settle = null
      s?.()
    }
  }
})()

const turnDone = () => new Promise((res) => (settle = res))

async function turn(label, before) {
  const t0 = Date.now()
  process.stderr.write(`… ${label}\n`)
  if (before) await before()
  const done = turnDone()
  push({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: `${FILLER}\n\n${ASK}` }
  })
  await done
  const r = { label, ...last, sec: Math.round((Date.now() - t0) / 1000) }
  process.stderr.write(
    `✓ ${label}  读=${r.cacheRead} 写=${r.cacheWrite} 新输入=${r.input} 累计花费=$${r.costUsd.toFixed(4)}\n`
  )
  return r
}

const rows = []
// 第一轮建缓存(必然全写),第二轮起才有可比性。
rows.push(await turn('0 建缓存(必然全写)'))
rows.push(await turn('① 什么都不变(基线)'))
rows.push(await turn('② 改 effort → low', () => q.applyFlagSettings({ effortLevel: 'low' })))
// ★ 这一轮是整个探针的重点:改完之后**什么都不变**,缓存回不回得来?
//   回得来 ⇒ 代价是"每变一次一次性重建",自动挡只要档位稳定就摊得薄;
//   回不来 ⇒ 代价是"变过之后永久变贵",那自动挡每轮都动就是纯烧钱。
rows.push(await turn('③ 改完之后什么都不变 ← 关键'))
rows.push(await turn('④ 再改回 high', () => q.applyFlagSettings({ effortLevel: 'high' })))
rows.push(await turn('⑤ 又什么都不变'))
rows.push(await turn(`⑥ setModel(${MODEL_B})`, () => q.setModel(MODEL_B)))
rows.push(await turn('⑦ 换完之后什么都不变'))

closed = true
wake?.()
await consumer

console.log('')
console.log('起始模型:', model || '(默认)')
console.log('')
console.log('轮次                          cache_read  cache_creation   新输入   本轮花费')
let prevCost = 0
for (const r of rows) {
  const turnCost = Math.max(0, r.costUsd - prevCost)
  prevCost = r.costUsd
  console.log(
    `${r.label.padEnd(28)}${String(r.cacheRead).padStart(10)}${String(r.cacheWrite).padStart(16)}` +
      `${String(r.input).padStart(9)}   $${turnCost.toFixed(4)}`
  )
}
console.log('')

const [, base, effortChange, afterEffort, effortBack, afterBack, modelChange, afterModel] = rows
const cached = (r) => r.cacheRead > r.cacheWrite

console.log('判据 = 这一轮是 cache_read 多还是 cache_creation 多')
for (const r of [base, effortChange, afterEffort, effortBack, afterBack, modelChange, afterModel]) {
  console.log(`  ${r.label.padEnd(28)} ${cached(r) ? '走缓存' : '重建缓存'}`)
}
console.log('')

// ★ 关键判断:改动之后的**下一轮**能不能回到走缓存。
const oneShot = cached(afterEffort) && cached(afterBack)
console.log(
  oneShot
    ? '✅ 改 effort 的代价是「每变一次、一次性重建」—— 下一轮就回到走缓存了。\n' +
      '   ⇒ 自动挡只要档位稳定就摊得薄;真正要防的是**来回抖**。'
    : '❌ 改过 effort 之后再也回不到走缓存 —— 那自动挡每轮变档就是持续烧钱,\n' +
      '   应当退化成「首轮定档、之后不动」,和模型一个待遇。'
)
console.log('')

const costOf = (i) => Math.max(0, rows[i].costUsd - (rows[i - 1]?.costUsd ?? 0))
const baseCost = costOf(1)
console.log(
  `一次 effort 变化多花:$${(costOf(2) - baseCost).toFixed(4)}(基线一轮 $${baseCost.toFixed(4)});` +
    `一次 setModel 多花:$${(costOf(6) - baseCost).toFixed(4)}。`
)
console.log(`（本次上下文约 ${base.cacheRead + base.cacheWrite} token —— 代价随上下文线性增长。）`)
