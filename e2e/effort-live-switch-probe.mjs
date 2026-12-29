// ─────────────────────────────────────────────────────────────────────────────
// 会话中途改 effort 到底生不生效 —— 用**思考 token** 证伪
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要这么一个探针:
//
//   `Query.applyFlagSettings` 收的是 `Settings` 的键,而 `Settings` 尾部有
//   `[k: string]: unknown`(sdk.d.ts:6620)—— 传错键名 **typecheck 照样过**,运行时
//   CLI 静默忽略。也就是说「热切 effort」可以整整一年都是空操作而没有任何红。
//   `applyFlagSettings` 本身返回 void 且不报错,所以唯一能证伪它的观测点是**行为**:
//   effort 直接决定思考深度,思考 token 就是它的探头。
//
// ⚠️ 流式输入模式下 CLI **要先收到一条用户消息才吐 `system/init`**(实测:不推消息就
//    静等,60s 一条消息都不来)。所以"等 init 再热切"是死锁 —— 每一格都先发一句暖场的
//    废话把会话跑起来,拿到 init 之后再热切,然后才发真正要测的那一句。四格都走同样的
//    两轮结构,所以第二轮的上下文形状一致,数字可比。
//
// 四格对照(**四个独立会话**,同一句提问 —— 不在一个会话里连发两次,那样第二次的
// 上下文已经变了,数字没法比):
//
//   A  建会话时 effort=max,不热切                    → 上界基线
//   B  建会话时 effort=max,热切 { effort: 'low' }     → **错键**(今天 agent.ts:1047 的写法)
//   C  建会话时 effort=max,热切 { effortLevel: 'low' }→ **对键**(sdk.d.ts:6317)
//   D  建会话时 effort=low,不热切                    → 下界基线
//
//   预期(修复前后都成立,这是它作为回归测试的价值):
//     A ≈ B  ≫  C ≈ D
//   B 掉不下来 = 错键被忽略;C 掉下来 = 对键生效。若 A≈D 说明这个模型/账号根本
//   不吃 effort,四格都不成立 —— 探针会直说「测不了」而不是给个假结论。
//
// 用法:  node e2e/effort-live-switch-probe.mjs [--model claude-opus-5]

import { query } from '@anthropic-ai/claude-agent-sdk'
import { probeSandbox } from './probe-sandbox.mjs'

const argModel = (() => {
  const i = process.argv.indexOf('--model')
  return i >= 0 ? process.argv[i + 1] : undefined
})()

// 题目挑得对不对,直接决定这个探针有没有分辨力,两个方向都翻过车:
//   · 太重(「找出所有满足…的 5 位数」):max 档去穷举,单格 4 分钟没跑完 —— 测出来的是
//     "愿意枚举多久",不是档位差。
//   · 太轻(三人说谎的逻辑题):max 只想了 230 token、low 想了 179,落差 51,噪声都盖不住。
// 要的是:**必须真算、有唯一答案、输出被夹死**。组合概率正好 —— 低档会直接给个数,
// 高档会换个方法再验一遍,思考量拉得开,而答案永远只有一个分数。
const PROMPT =
  '袋子里有 5 个红球、4 个蓝球、3 个绿球。不放回地取 4 个,求「三种颜色都取到」的概率。' +
  '请自己换一种方法验算一遍再回答。只给一个最简分数,不要写过程。'

const sbx = probeSandbox({ label: 'effort-switch', realHome: true })

/** message_delta 上的 usage.output_tokens_details.thinking_tokens(抄 agent-translate.ts:449)。 */
function thinkingNum(u) {
  const d = u?.output_tokens_details
  return d && typeof d === 'object' && typeof d.thinking_tokens === 'number' ? d.thinking_tokens : 0
}

/** 一格:开一个会话,可选热切,发一句,回收这一轮的思考/输出 token。 */
async function runCell(label, effort, flagSettings) {
  // 逐格打进度:max 档单格能跑好几分钟,不打的话后台跑起来和挂死没区别。
  const t0 = Date.now()
  process.stderr.write(`… ${label} 开始\n`)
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
      while (queue.length > 0) yield queue.shift()
      if (closed) return
      await new Promise((r) => {
        wake = r
      })
    }
  }

  const q = query({
    prompt: stream(),
    options: {
      cwd: sbx.cwd,
      ...(argModel ? { model: argModel } : {}),
      effort,
      includePartialMessages: true,
      allowedTools: [],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: 'bypassPermissions',
      env: sbx.env
    }
  })

  let thinkingDone = 0
  let thinkingLive = 0
  let outputDone = 0
  let outputLive = 0
  let model = ''
  let applied = null

  // ⚠️ **一个消费循环从头跑到尾**,不能"消费到 result 就 return"。
  //    从 `for await` 里 break/return 会调用异步迭代器的 `.return()`,把整个 query 连同它
  //    的子进程一起收掉 —— 下一次 `applyFlagSettings` 就会撞上
  //    `ProcessTransport is not ready for writing`(第一版就是这么翻的车)。
  //    所以改成:后台一直消费,每收到一个 `result` 就兑现当前这一轮的 promise。
  let settleTurn = null
  const consumer = (async () => {
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') {
        model = m.model ?? model
        continue
      }
      if (m.type === 'stream_event') {
        const ev = m.event
        if (ev?.type === 'message_start') {
          thinkingDone += thinkingLive
          thinkingLive = thinkingNum(ev.message?.usage)
          outputDone += outputLive
          outputLive = ev.message?.usage?.output_tokens ?? 0
        } else if (ev?.type === 'message_delta' && ev.usage) {
          thinkingLive = thinkingNum(ev.usage)
          outputLive = ev.usage.output_tokens ?? 0
        }
        continue
      }
      if (m.type === 'result') {
        const s = settleTurn
        settleTurn = null
        s?.()
      }
    }
  })()

  /** 这一轮跑完的 promise。**必须在推消息之前建好**,否则可能错过 result。 */
  const turnDone = () => new Promise((res) => (settleTurn = res))
  const say = (text) => push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: text } })

  // ① 暖场:把会话跑起来(这条也是 init 的触发条件)。
  let done = turnDone()
  say('回一个字:好')
  await done

  // ② 热切 —— 时序对齐 Selena 的 runTurn:会话已经活着,下一轮之前改档位。
  if (flagSettings) {
    try {
      await q.applyFlagSettings(flagSettings)
      applied = 'ok'
    } catch (e) {
      applied = `throw: ${e?.message ?? e}`
    }
  }

  // ③ 只测第二轮:暖场那一轮的计数清掉。
  thinkingDone = 0
  thinkingLive = 0
  outputDone = 0
  outputLive = 0

  done = turnDone()
  say(PROMPT)
  await done

  closed = true
  wake?.()
  await consumer

  const cell = {
    label,
    model,
    applied,
    thinking: thinkingDone + thinkingLive,
    output: outputDone + outputLive
  }
  process.stderr.write(
    `✓ ${label}  thinking=${cell.thinking} output=${cell.output} 用时 ${Math.round((Date.now() - t0) / 1000)}s\n`
  )
  return cell
}

const cells = []
cells.push(await runCell('A  spawn=max   无热切', 'max', null))
cells.push(await runCell("B  spawn=max   热切{effort:'low'}      ← 错键", 'max', { effort: 'low' }))
cells.push(await runCell("C  spawn=max   热切{effortLevel:'low'} ← 对键", 'max', { effortLevel: 'low' }))
cells.push(await runCell('D  spawn=low   无热切', 'low', null))

console.log('')
console.log('模型:', cells[0].model || '(默认)')
console.log('题目:', PROMPT.slice(0, 28) + '…')
console.log('')
for (const c of cells) {
  console.log(
    `${c.label.padEnd(42)} thinking=${String(c.thinking).padStart(6)}  output=${String(c.output).padStart(6)}` +
      (c.applied ? `  applyFlagSettings=${c.applied}` : '')
  )
}
console.log('')

const [A, B, C, D] = cells
const spread = A.thinking - D.thinking

// 先确认这个模型/账号真的吃 effort;不吃的话下面两条断言都没有意义。
if (spread < 200) {
  console.log(
    `⚠️  测不了:上界 A(${A.thinking}) 和下界 D(${D.thinking}) 几乎一样 —— 这个模型或账号不吃 effort,\n` +
      '    换 --model 再跑。**不要**据此说热切生效或不生效。'
  )
  process.exit(2)
}

// 判据用「离哪个基线更近」,不用绝对阈值 —— 思考 token 本来就抖。
const near = (x) => (Math.abs(x - A.thinking) <= Math.abs(x - D.thinking) ? '高档(≈A)' : '低档(≈D)')
const wrongKeyIgnored = near(B.thinking) === '高档(≈A)'
const rightKeyWorks = near(C.thinking) === '低档(≈D)'

console.log(`A↔D 落差 ${spread} token,判据 = 离哪个基线更近`)
console.log(`  B(错键)  落在 ${near(B.thinking)}  → ${wrongKeyIgnored ? '✅ 错键被忽略(符合预期)' : '❌ 错键竟然生效了?'}`)
console.log(`  C(对键)  落在 ${near(C.thinking)}  → ${rightKeyWorks ? '✅ 对键生效' : '❌ 对键也没生效 —— 热切这条路走不通'}`)
console.log('')

if (!wrongKeyIgnored || !rightKeyWorks) {
  console.log('结论:和「改成 effortLevel 就能热切」这个前提不符,先别照计划改 agent.ts。')
  process.exit(1)
}
console.log("结论:agent.ts:1047 的 `effort:` 必须改成 `effortLevel:`,改完热切才是真的。")
