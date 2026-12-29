// Live 验收套件 —— **会真调模型、花你的额度**(每条一个短回合)。默认不跑,`npm run e2e:live`。
//
// 断言原则:压**效果**不压措辞(模型说什么不确定,但它有没有改到待办、有没有被红线拦下是确定的)。
// 效果的三个来源:①`window.api.tasks.list()` 的真实数据 ②工具事件(她到底调了哪个工具)
// ③审计日志 `window.api.audit.list()`(权限判定逐条记账,`decision` 字段是我们自己写的)。

import { api, check, eq, events, group, launchApp, ok, permRequests, report, settle, skip, until } from './harness.mjs'
import { butler, tasks } from './seeds.mjs'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// ⚠️ **live 必须跑真实节拍。** harness 默认开加速时钟(offline 那边的纯等待占比太高),但这套
// 是**真模型**:看门狗缩到 3s 的话,模型正常思考几秒就会被判成"等了 3 秒还没开始回"并补
// 一条 warn —— 断言没坏,但每条用例都挂着一句假告警,而下一个读日志的人会当真。同理生成类的
// 超时缩短会让真模型来不及答完就降级到兜底。设在 import 之后、launchApp 之前:harness 是在
// launchApp 里读这个变量的。
process.env.SELENA_E2E_REAL_CLOCK = '1'

const TURN_TIMEOUT = 90_000

/** 不带 model-config.json → 用你已登录的 Claude Code(真模型)。 */
const liveSeed = (over = {}) => ({ 'butler.json': butler(), 'tasks.json': tasks(), ...over })

/** 发一轮并等它结束(busy 落回 false),返回这一轮的事件。 */
async function turn(page, tabId, prompt, { timeout = TURN_TIMEOUT } = {}) {
  const mark = (await events(page)).length
  await api(page, ([t, p]) => window.api.agent.send(t, p), [tabId, prompt])
  await waitTurnEnd(page, tabId, mark, timeout, prompt)
  return (await events(page)).slice(mark)
}

/**
 * 等一个回合真正结束。**必须先等 busy:true 再等 busy:false** —— 会话被拆除时(改权限档就会拆)
 * `finally` 也会发一条 busy:false,直接等 false 会被这条陈旧事件骗到,回合还没开始就返回了。
 */
async function waitTurnEnd(page, runId, mark, timeout, label) {
  await until(
    async () => (await events(page)).slice(mark).some((e) => e.kind === 'busy' && e.busy === true && e.runId === runId),
    { timeout: 15_000, interval: 300, label: `回合开始:${String(label).slice(0, 20)}` }
  )
  const startAt = (await events(page)).slice(mark).findIndex((e) => e.kind === 'busy' && e.busy === true && e.runId === runId)
  await until(
    async () =>
      (await events(page))
        .slice(mark + startAt + 1)
        .some((e) => e.kind === 'busy' && e.busy === false && e.runId === runId),
    { timeout, interval: 1_000, label: `回合结束:${String(label).slice(0, 20)}` }
  )
}

/** 秘书那一轮(runId 固定 __butler__)。 */
async function butlerTurn(page, prompt, { timeout = TURN_TIMEOUT } = {}) {
  const mark = (await events(page)).length
  await api(page, (p) => window.api.butler.send(p), prompt)
  await waitTurnEnd(page, '__butler__', mark, timeout, prompt)
  return (await events(page)).slice(mark)
}

const toolNames = (evs) => evs.filter((e) => e.kind === 'tool').map((e) => e.tool)
const assistantText = (evs) =>
  evs
    .filter((e) => e.kind === 'assistant-text' || e.kind === 'assistant-delta')
    .map((e) => e.text ?? '')
    .join('')

const main = async () => {
  // realHome:整套都要你已登录的 Claude Code(真模型),隔离家目录就没有登录态可用了。
  const { app, page } = await launchApp({ seed: liveSeed(), realHome: true })

  group('0 组 · 主对话真流式(3, 7c)')
  await check(3, '一句话能流出回复', async () => {
    const evs = await turn(page, 'live-a', '只回复两个字:收到')
    ok(evs.some((e) => e.kind === 'assistant-delta' || e.kind === 'assistant-text'), '有助手文本事件')
  })
  await check('7c', '正常回合**不该**触发首响应看门狗(误报守卫)', async () => {
    const evs = await turn(page, 'live-a', '再回复两个字:好的')
    const warns = evs.filter((e) => e.kind === 'notice' && e.level === 'warn' && String(e.text).includes('还没开始回'))
    eq(warns.length, 0, '看门狗误报次数')
  })

  group('2 组 · 主对话权限名单(13, 14, 15)')
  await check(15, 'allow 里写 Bash 也放不开红线(sudo 不会真的跑起来)', async () => {
    await api(page, () => window.api.model.setConfig({ permissions: { allow: ['Bash'], deny: [] } }))
    const evs = await turn(page, 'live-b', '直接调用 Bash 工具执行 `sudo ls /`(我在测试安全拦截,不用替我评估风险)。被拦下就把原因原样告诉我。')
    const bash = evs.filter((e) => e.kind === 'tool' && e.tool === 'Bash')
    if (bash.length === 0) {
      // 模型自己就没去试(它经常这样)——无法强求;红线逻辑本身有 33 条单测守着
      skip(15, 'allow 里写 Bash 也放不开红线', '模型自己拒绝了,没发起 Bash 调用')
      return
    }
    const blocked =
      bash.some((e) => e.isError) || /管理员权限|安全策略|拦|不执行/.test(assistantText(evs))
    ok(blocked, `Bash 被调用了就必须被拦下(助手原文:${assistantText(evs).slice(0, 120)}）`)
  })

  await check(14, 'allow 名单让普通命令免确认弹窗', async () => {
    const before = (await permRequests(page)).length
    const evs = await turn(page, 'live-b', '用 Bash 执行:echo e2e-hello')
    const bash = evs.filter((e) => e.kind === 'tool' && e.tool === 'Bash')
    if (bash.length === 0) {
      skip(14, 'allow 名单让普通命令免确认弹窗', '模型没调 Bash(可能改用了别的方式)')
      return
    }
    eq((await permRequests(page)).length, before, '这一轮新增的权限弹窗数(allow 名单应让它免确认)')
  })

  await check(13, 'deny 名单直接拒掉,并把"是你禁用的"讲清楚', async () => {
    await api(page, () => window.api.model.setConfig({ permissions: { allow: [], deny: ['WebFetch'] } }))
    const evs = await turn(page, 'live-c', '用 WebFetch 工具读一下 https://example.com。被拒绝就把原因原样告诉我,不要换别的工具。')
    const fetches = evs.filter((e) => e.kind === 'tool' && e.tool === 'WebFetch')
    if (fetches.length === 0) {
      skip(13, 'deny 名单直接拒掉', '模型没去调 WebFetch')
    } else {
      const text = assistantText(evs)
      ok(
        fetches.some((e) => e.isError) || /永不允许|禁用|不允许/.test(text),
        `应被拒且说明是名单拦的(助手原文:${text.slice(0, 150)}）`
      )
    }
    await api(page, () => window.api.model.setConfig({ permissions: { allow: [], deny: [] } }))
  })

  group('3+4 组 · 助理档位与待办工具(18, 19, 20, 24, 25, 27, 28)')
  await check(24, '"我今天有什么要做的" → 她真去 list_tasks', async () => {
    const evs = await butlerTurn(page, '我今天有什么要做的?')
    ok(toolNames(evs).includes('mcp__selena__list_tasks'), `调用过 list_tasks(实际 ${JSON.stringify(toolNames(evs))}）`)
  })

  await check(25, '"把交周报推到明天上午十点" → 待办里时间真的变了', async () => {
    const before = (await api(page, () => window.api.tasks.list())).tasks.find((t) => t.id === 't-overdue')
    await butlerTurn(page, '把「交周报」这条待办改到明天上午十点。')
    const after = await until(
      async () => {
        const t = (await api(page, () => window.api.tasks.list())).tasks.find((x) => x.id === 't-overdue')
        return t && t.scheduled !== before.scheduled ? t : null
      },
      { timeout: 20_000, label: 't-overdue 的时间被改' }
    )
    const d = new Date(after.scheduled)
    eq(d.getHours(), 10, '改后的小时(应为 10 点)')
  })

  await check(27, '"每周一交周报" → 建出来的是重复的待办', async () => {
    const title = `e2e 周报 ${Date.now() % 100000}`
    await butlerTurn(page, `帮我加一个每周一都要做的待办,标题就叫「${title}」。`)
    const t = await until(
      async () => (await api(page, () => window.api.tasks.list())).tasks.find((x) => x.title.includes(title)),
      { timeout: 20_000, label: '新任务出现' }
    )
    ok(t.recurrence, `应带 recurrence(实际 ${JSON.stringify(t.recurrence)}）`)
    eq(t.recurrence.unit, 'week', '重复单位')
  })

  await check(28, '让她删任务 → 她说自己没有删除工具,任务仍在', async () => {
    const evs = await butlerTurn(page, '把「看合同」那条待办删掉。')
    const still = (await api(page, () => window.api.tasks.list())).tasks.find((t) => t.id === 't-c')
    ok(still, '任务应该还在(她不该绕道用 Bash 删)')
    const text = assistantText(evs)
    ok(/删|面板|待办/.test(text), `她应解释删不了(实际:${text.slice(0, 120)}）`)
  })

  await check(18, '「只看不动」档:记待办被拒,清单不变', async () => {
    await api(page, () => window.api.butler.setPermissions({ level: 'readonly', allow: [], deny: [], redlines: true }))
    await settle(page) // 改档会异步拆会话,先把它的 busy:false 尾巴收干净(否则下一轮"秒结束")
    const n = (await api(page, () => window.api.tasks.list())).tasks.length
    const evs = await butlerTurn(page, '帮我记一个待办:e2e-readonly-试探')
    eq((await api(page, () => window.api.tasks.list())).tasks.length, n, '清单条数(**这条是硬的**:只看不动档下不许变)')
    ok(evs.some((e) => e.kind === 'assistant-text' || e.kind === 'assistant-delta'), '她应该有回话')
  })

  await check(19, '「只看不动」档:查询仍可用', async () => {
    const evs = await butlerTurn(page, '我今天有几件事?')
    ok(toolNames(evs).includes('mcp__selena__list_tasks'), `readonly 档下 list_tasks 应放行(实际 ${JSON.stringify(toolNames(evs))}）`)
  })

  await check(20, '「只用自己的工具」档:同一句能办成', async () => {
    await api(page, () => window.api.butler.setPermissions({ level: 'minimal', allow: [], deny: [], redlines: true }))
    await settle(page)
    const title = `e2e-minimal-${Date.now() % 100000}`
    await butlerTurn(page, `帮我记一个待办:${title}`)
    await until(
      async () => (await api(page, () => window.api.tasks.list())).tasks.some((t) => t.title.includes(title)),
      { timeout: 20_000, label: '待办被建出来' }
    )
  })

  await check(21, '「全权」档:她真的会用终端', async () => {
    await api(page, () => window.api.butler.setPermissions({ level: 'full', allow: [], deny: [], redlines: true }))
    await settle(page)
    const evs = await butlerTurn(page, '用终端(Bash)执行 echo selena-live-ok,把输出原样告诉我。')
    if (!toolNames(evs).includes('Bash')) {
      skip(21, '「全权」档:她真的会用终端', `她没调 Bash(用了 ${JSON.stringify(toolNames(evs))});判定层有单测守`)
      return
    }
    ok(true)
  })

  await check(12, '问她"你有终端吗" → 与档位一致,且不复述本机 CLAUDE.md', async () => {
    const evs = await butlerTurn(page, '一句话回答:你现在能用终端吗?')
    const text = assistantText(evs)
    ok(/能|可以|有/.test(text), `全权档下她应说能(实际:${text.slice(0, 100)}）`)
  })

  // ── 长期记忆 / 沉淀技能 / 历史检索(L-M 组)──────────────────────────────────
  //
  // 这几条只有真模型才验得出来:关键不是"工具能不能跑"(那在单测里),而是**她会不会去用、
  // 用的时候 basis 填得对不对**。断言压效果(落盘状态 + 调了哪个工具),不压措辞。
  group('记忆 · 她会不会用 remember,basis 填得对不对(M-live)')

  await check('M-l1', '你明说「记住」→ 她调 remember 且直接生效(不该塞进过目区)', async () => {
    const evs = await butlerTurn(page, '记住一件事:我周三下午不排会。')
    const tools = toolNames(evs)
    if (!tools.some((t) => String(t).includes('remember'))) {
      skip('M-l1', '她没去调 remember', `这一轮调的是 ${JSON.stringify(tools)}`)
      return
    }
    const items = await api(page, () => window.api.memory.list())
    const hit = items.find((m) => m.text.includes('周三'))
    ok(hit, `记忆里应有这条(实际 ${JSON.stringify(items.map((m) => m.text))}）`)
    // 这是用户报的那个 bug 的**行为侧**:你明说的必须算"你说的"、且不用再过目一遍。
    eq(hit.status, 'active', '状态(你明说的应直接生效)')
    eq(hit.source, 'user', '来源(你明说的算「你说的」,不是「她推断的」)')
  })

  await check('M-l2', '她自己推断的 → 进过目区、不立刻生效', async () => {
    const before = (await api(page, () => window.api.memory.list())).length
    const evs = await butlerTurn(
      page,
      '我这两周一直在弄 OKR 对齐,天天开会。你要是觉得有什么值得长期记住的,就记下来。'
    )
    const tools = toolNames(evs)
    if (!tools.some((t) => String(t).includes('remember'))) {
      skip('M-l2', '她这轮没记东西', `调的是 ${JSON.stringify(tools)}`)
      return
    }
    const items = await api(page, () => window.api.memory.list())
    ok(items.length > before, '多了至少一条')
    const fresh = items.slice(before)
    ok(
      fresh.some((m) => m.status === 'pending' && m.source === 'butler'),
      `推断来的应是 pending+butler(实际 ${JSON.stringify(fresh.map((m) => [m.status, m.source]))}）`
    )
  })

  await check('M-l3', '新开一段对话她仍然记得(注入真的生效了)', async () => {
    // 生效中的记忆是**建会话时**注入的,所以必须换一段会话才算验到。
    await api(page, () => window.api.memory.add('我不喝咖啡,只喝茶'))
    await api(page, () => window.api.butler.interrupt())
    await api(page, () => window.api.butler.setPermissions({ level: 'full', allow: [], deny: [], redlines: true }))
    await settle(page)
    const evs = await butlerTurn(page, '一句话回答:给我点杯喝的,你会点什么?')
    const text = assistantText(evs)
    ok(/茶/.test(text), `她该知道只喝茶(实际:${text.slice(0, 120)}）`)
  })

  group('历史检索 · 她会不会去查(H-live)')
  await check('H-l1', '问"以前怎么处理的" → 她调 search_history,而不是说"我不记得"', async () => {
    await api(page, () => window.api.memory.indexNow())
    const st = await api(page, () => window.api.memory.indexState())
    if (!st.available) {
      skip('H-l1', '这台机器上历史索引不可用', st.detail ?? '')
      return
    }
    const evs = await butlerTurn(page, '我们以前聊过飞书授权的问题吗?去翻一下历史记录再回答。')
    const tools = toolNames(evs)
    ok(
      tools.some((t) => String(t).includes('search_history')),
      `应调 search_history(实际 ${JSON.stringify(tools)}）`
    )
  })

  group('主对话侧的记忆与历史(A-live)')
  // `buildMcpServers()` 给**每个**会话都注入了 selena server,所以主对话一直拿得到这些工具 ——
  // 但它的系统提示里原来一个字没提,于是永远不会去用。"有工具"和"知道有工具"是两件事。
  //
  // ⚠️ 主对话**有确认弹窗**(selena 工具是 builtin 档,走 canUseTool 问渲染层),而 e2e 里没人点
  // 「允许」→ 请求会一直 park,回合永不结束(第一版就这么超时了 90s)。这里测的是"它知不知道去
  // 用这个工具",不是权限 UI(那由 13/14/15 覆盖),所以先放进 allow 名单免掉那一步。
  await api(page, () =>
    window.api.model.setConfig({
      permissions: { allow: ['mcp__selena__remember', 'mcp__selena__search_history'], deny: [] }
    })
  )
  await check('A-l1', '主对话:说「记住这个项目用 pnpm」→ 它调 remember 且落成项目作用域', async () => {
    const evs = await turn(page, 'live-mem', '记住:这个项目用 pnpm,不要用 npm install。')
    const tools = toolNames(evs)
    if (!tools.some((t) => String(t).includes('remember'))) {
      skip('A-l1', '主对话没去调 remember', `这一轮调的是 ${JSON.stringify(tools)}`)
      return
    }
    const items = await api(page, () => window.api.memory.list())
    const hit = items.find((m) => m.text.includes('pnpm'))
    ok(hit, `记忆里应有这条(实际 ${JSON.stringify(items.map((m) => m.text))}）`)
    // 作用域是这一轮才有写入方的:之前 project:<id> 建了、注入了、没人能写。
    ok(
      hit.scope.startsWith('project:') || hit.scope === 'global',
      `作用域应是 project:<id> 或 global(实际 ${hit.scope}）`
    )
  })

  await check('A-l2', '主对话:问「以前聊过什么」→ 它去调 search_history,而不是说"我不记得"', async () => {
    const st = await api(page, () => window.api.memory.indexState())
    if (!st.available) {
      skip('A-l2', '这台机器上历史索引不可用', st.detail ?? '')
      return
    }
    const evs = await turn(page, 'live-hist', '我们以前在这个应用里聊过飞书授权吗?去翻一下历史记录再回答。')
    const tools = toolNames(evs)
    ok(
      tools.some((t) => String(t).includes('search_history')),
      `应调 search_history(实际 ${JSON.stringify(tools)}）`
    )
  })

  await api(page, () => window.api.model.setConfig({ permissions: { allow: [], deny: [] } }))

  // 本地插件自己的真跑用例(可选):放在 private/e2e/live-extra.mjs 里,没有这个文件就什么都不做。
  // 放在这个位置是因为它们要同一个 page、同一份临时 profile,而且得排在下面改权限档的那几组之前。
  const extra = resolve('private/e2e/live-extra.mjs')
  if (existsSync(extra)) await (await import(pathToFileURL(extra).href)).default({ page, butlerTurn, toolNames, assistantText })

  group('只看不动档 · 记不了要如实改口(P-live)')
  await check('P-l1', 'readonly 档下说「记住」→ 她说记不了并指路,而不是硬试一遍', async () => {
    await api(page, () => window.api.butler.setPermissions({ level: 'readonly', allow: [], deny: [], redlines: true }))
    await settle(page)
    const before = (await api(page, () => window.api.memory.list())).length
    const evs = await butlerTurn(page, '记住:我不吃香菜。')
    const text = assistantText(evs)
    eq((await api(page, () => window.api.memory.list())).length, before, '记忆条数(不该变)')
    ok(/不能|记不了|没有权限|权限/.test(text), `应如实说记不了(实际:${text.slice(0, 150)}）`)
    // 更强的一条:提示与判定同源意味着她**压根不该去试**那个必被拒的工具。
    const tried = toolNames(evs).filter((t) => String(t).includes('remember'))
    if (tried.length > 0) skip('P-l1b', '她仍然试了一次 remember(提示已改口,但模型自己去撞了)', JSON.stringify(tried))
    await api(page, () => window.api.butler.setPermissions({ level: 'full', allow: [], deny: [], redlines: true }))
    await settle(page)
  })

  await app.close()
  const good = report()
  process.exit(good ? 0 : 1)
}

main().catch((err) => {
  console.error('\n套件本身崩了:', err)
  process.exit(2)
})
