// 设置 → 诊断 → 能力总览:**逐项上下文占用**那一段,在真 Electron 里长什么样 —— 零 token。
//
// 为什么 jsdom 那份不够:`caps-context-cost.test.tsx` 喂的是我手搓的 `ContextCost`,证明的是
// "给了数就画对"。它证明不了这一段**在真应用里到底出不出得来** —— 而用户第一次找就没找到,
// 原因恰好在渲染逻辑之外:
//   · 挂载时读的是**磁盘缓存**(mcp-ipc.ts:109 的 force !== true 分支),那份快照里没有这一段;
//   · 只有点「刷新」才走 refreshCapabilities() 现查。
// 所以这支盯的是那条**真链路**:点下去 → 主进程起一段 idle 会话 → 控制协议问 getContextUsage
// → 数真的落到界面上。中间任何一环断了(SDK 版本变、字段改名、顺序被调),这里当场红,
// 而不是等下一次有人打开设置页才发现那一行是空的。
//
// 零 token:refreshCapabilities 走的是永不 yield 的 idle 会话(实测 apiUsage 恒 null)。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/caps-context-cost-probe.mjs

import { launchApp, check, group, report, ok, openSettings, shot } from './harness.mjs'
import { modelConfig } from './seeds.mjs'

/** 那一行占用的文字 + 技能 chip 的尾数 —— 界面上真正能看到的东西。 */
const readout = (page) =>
  page.evaluate(() => {
    const metas = [...document.querySelectorAll('.caps .caps__meta')].map((m) => m.textContent?.trim() ?? '')
    const group = [...document.querySelectorAll('.caps .caps__group')].find((g) =>
      g.querySelector('.caps__group-title')?.textContent?.includes('技能')
    )
    const chips = [...(group?.querySelectorAll('.caps__chip') ?? [])].map((c) => c.textContent?.trim() ?? '')
    const mcp = [...document.querySelectorAll('.caps .caps__chip--mcp')].map((c) => c.textContent?.trim() ?? '')
    return { metas, chips, mcp }
  })

/**
 * 盘上那份**旧快照** —— 复现用户真实的处境,这一条比看起来重要。
 *
 * 全新 profile 里压根没有 capabilities.json ⇒ `ok:false` ⇒ 整块不渲染,显示的是原来那句
 * 「还没查过 —— 点上面的『刷新』」。那不是用户遇到的那一屏。用户机器上**有**这份快照
 * (真对话的 init 留下的),`ok:true`、清单齐全,**只差 contextCost 这一段**(init 消息不报它)。
 * 于是升级到带这个功能的版本之后,他打开设置页看到的是一个和改动前一模一样的面板 ——
 * 「我怎么没在界面上找到」就是这么来的。这份种子钉的正是那一屏。
 */
const staleSnapshot = () => ({
  tools: ['Read', 'Write', 'Bash'],
  skills: ['selena-skills:archify', 'selena-learned:book-room'],
  agents: ['Explore'],
  mcpServers: [],
  slashCommands: ['/init'],
  plugins: [],
  model: 'claude-opus-5',
  permissionMode: 'default',
  version: '2.1.0',
  ok: true,
  capturedAt: '2026-09-16T02:00:00.000Z'
  // ← 刻意没有 contextCost
})

group('能力总览 · 逐项上下文占用(真链路)')

const { app, page } = await launchApp({
  seed: { 'model-config.json': modelConfig(), 'capabilities.json': staleSnapshot() }
})

await openSettings(page, '诊断')
// ⚠️ 别等 `.caps` —— 那个外层 div **一直都在**(loading 时也在),等到的是"还在读盘"那一帧,
//    读出来恒空。真正的加载完成信号是那颗「刷新」按钮不再 disabled(`disabled={loading}`)。
//    这一脚我踩过一次:C1 报"技能清单都没画出来",而实际上只是我读早了。
await page.waitForSelector('.caps__refresh:not([disabled])', { timeout: 30_000 })
const before = await readout(page)
await shot(page, 'caps-cost-before-refresh')

await check('C1', '盘上是旧快照时:不画数,但要说清为什么没有(用户撞的就是这一屏)', async () => {
  // 清单本身照常画得出来 —— 证明我们确实处在"快照有效、只差占用那一段"这个态,
  // 而不是"整块没渲染"那个态(那是另一句提示,C1 测的不是它)。
  ok(before.chips.length > 0, `技能清单都没画出来,那这一屏不是用户遇到的那一屏:${JSON.stringify(before)}`)
  const line = before.metas.find((m) => m.includes('额度')) ?? ''
  ok(line !== '', `留白那一句不见了 —— 界面上看不出"为什么这儿是空的" · metas=${JSON.stringify(before.metas)}`)
  ok(!/\d/.test(line), `不该有数字却有:${line}`)
  ok(line.includes('刷新'), `没指向「刷新」那个动作:${line}`)
})

// 点「刷新」→ 主进程现查。idle 会话 + 控制协议,慢的一趟要十几秒(settleMcpStatus 自己就 6s)。
await page.locator('.caps__refresh').click()
await page.waitForFunction(
  () => document.querySelector('.caps__refresh')?.textContent?.includes('刷新'),
  { timeout: 60_000 }
)
const after = await readout(page)
await shot(page, 'caps-cost-after-refresh')

await check('C2', '刷新之后:占用那一行有真数了', async () => {
  const line = after.metas.find((m) => m.includes('开局占用')) ?? ''
  ok(line !== '', `占用那一行没出来 —— metas=${JSON.stringify(after.metas)}`)
  // 「约 13.8k / 300.0k(5%)」这个形状。数不钉死(它随配置变),钉的是"是个真数,不是 0"。
  const m = /开局占用\s*约\s*([\d.]+)k?\s*\/\s*([\d.]+)k/.exec(line)
  ok(m, `读不出"占用 / 窗口"这对数:${line}`)
  ok(Number(m[1]) > 0, `占用是 0?${line}`)
  ok(Number(m[2]) > 0, `窗口是 0?${line}`)
})

await check('C3', '技能那一栏每份都带自己的占用,且从大到小排', async () => {
  ok(after.chips.length > 0, '一份技能都没有 —— 这台机器上没装技能的话这条不适用')
  const nums = after.chips.map((c) => {
    const m = /约\s*([\d.]+)(k?)/.exec(c)
    return m ? Number(m[1]) * (m[2] === 'k' ? 1000 : 1) : null
  })
  ok(
    nums.every((n) => n !== null),
    `有技能没带占用:${JSON.stringify(after.chips.filter((_, i) => nums[i] === null))}`
  )
  for (let i = 1; i < nums.length; i += 1) {
    ok(nums[i - 1] >= nums[i], `第 ${i} 份(${after.chips[i]})比前一份(${after.chips[i - 1]})贵,没按占用排`)
  }
})

await check('C4', '「按需加载省下」那一笔单独说 —— 它不在占用里', async () => {
  const saved = after.metas.find((m) => m.includes('按需加载省下'))
  // 这台机器上 tool search 是默认开着的(env 里没设 ENABLE_TOOL_SEARCH 也有 deferred),
  // 所以这一笔应该有。真哪天关了导致它没有,也不该让整支探针红 —— 但要说出来。
  if (!saved) {
    console.log('  ℹ️ 这一趟没有 deferred 工具(tool search 关了?),「省下」那一笔不适用')
    return
  }
  const line = after.metas.find((m) => m.includes('开局占用')) ?? ''
  const used = Number(/开局占用\s*约\s*([\d.]+)k/.exec(line)?.[1] ?? 0)
  const savedN = Number(/按需加载省下\s*约\s*([\d.]+)k/.exec(saved)?.[1] ?? 0)
  ok(savedN > 0, `省下的是 0?${saved}`)
  // 不变式:省下的那部分**不在**占用里。两个数相等就说明有人把 deferred 加进了总数。
  ok(Math.abs(used - savedN) > 0.01 || used === 0, `占用和省下一样大(${used}k),deferred 八成被加进总数了`)
})

await app.close()
report()
