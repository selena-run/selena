// 输入框的 `/` 斜杠命令菜单(SL1-SL16)—— 在**真实应用**里验触发边界、菜单内容、
// 键盘导航、选中之后的正文改写,以及菜单关掉之后那条参数提示。
// 跑法:node e2e/build-if-stale.mjs && node e2e/slash-menu-probe.mjs
//
// **零 token**:全程一句话都不发,连不上任何模型。命令清单来自**种进 profile 的那份缓存**
// (`harness-commands.json`,main/commands-cache.ts)—— 这同时把"冷启动兜底"那条路一起验了:
// 这条会话一轮都没跑过,`tab.commands` 是 undefined,菜单里能出东西只可能是走了缓存。
//
// 单测钉的是纯判据(inline-complete.test.ts)和排序(slash-match.test.ts)。钉不住、而且
// **坏了不报错**的是下面这些:
//
//  ① 「`/` 只在正文最开头弹」。判据函数单测过了,但组件接的是 `onChange`/`onSelect` 两条
//     入口 —— 只接一条的症状是"用键盘打出来能弹、把光标点回去就不弹",两边都不报错。
//  ② 「Enter 选中之后正文被改写成 `/name `」。这是 `/` 和 `@` 唯一的实质分歧(`@` 切成
//     chip,`/` 留在正文里)。接错了的症状是**一按回车整句话被换掉** —— 一条改坏的草稿
//     看不出是谁干的,jsdom 里也量不到真实的按键分发。
//  ③ 「选完之后菜单必须关」。`selectSlash` 末尾那记 `setSelectionRange` 会触发一次
//     `onSelect`,重算判据。算错的话菜单会在选完之后原地再开一次 —— 而那时正文已经是
//     `/name `,菜单里列的是**下一条命令**,人以为自己没选中。
//  ④ 「⌃N/⌃P/↑↓ 在两块菜单里是同一套」。`optActive` 这一格现在归两个源共用,
//     导航时传错候选数组的长度就会越界(高亮卡在最后一条不动),CSS 不会报任何错。
//  ⑤ 「打了空格之后菜单关,参数提示接上」。这条是 P1-⑤ 的全部理由:textarea 的
//     `placeholder` 在正文非空时根本不显示,而这一刻正文一定非空。提示条没出来 = 功能在但
//     没人知道后面该填什么。
//  ⑥ 「terminal 那几条不进菜单」。SDK 说它们绑死在本地终端上(sdk.d.ts:5102)。滤错了不会
//     报错,只会让人点到一条在这儿根本没法用的命令。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, eq, group, launchApp, ok, report, shot, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('输入框 `/` 斜杠命令菜单(SL1-SL16)')

const P = projects()

/** 种进 profile 的命令清单 —— 就是 main/commands-cache.ts 那份文件的形状。 */
const COMMANDS = [
  { name: 'compact', description: '整理当前对话的上下文', argumentHint: '[要保留的重点]' },
  { name: 'usage', description: '看这段时间花了多少额度', argumentHint: '', aliases: ['cost', 'stats'] },
  // 来源标签的两档。⚠️ 故意一条**戴火苗**(code-review 次数 2,够门槛)、一条不戴
  //    —— SL14 量的正是"两种行的标签右边缘对不对得齐"。
  { name: 'code-review', description: '审一遍改动', argumentHint: '<分支>', source: 'skill' },
  { name: 'context-usage', description: '上下文窗口占用', argumentHint: '', source: 'plugin' },
  // 这一条必须**不出现**在菜单里(SL9):它绑死在本地终端上。
  { name: 'exit', description: '退出终端', argumentHint: '', terminal: true },
  // ★ 真实现场(用户 2026-09-18 的截图):SDK **会报重复项**,同一条插件技能出现四次。
  //    和 agent-helpers.ts:309 记的 2026-09-11 那次是同一个源头(那次只修了能力总览)。
  //    重名 = React 的 key 撞车,而代价是**列表变短时旧节点不走**(6→2 实测只掉到 5),
  //    屏幕上的行数于是和 `optCount` 对不上。SL15 钉这件事:去重 + 缩短后行数要跟着掉。
  { name: 'selena-skills:archify', description: '把架构画成可点的 HTML', argumentHint: '', source: 'plugin' },
  { name: 'selena-skills:archify', description: '把架构画成可点的 HTML', argumentHint: '', source: 'plugin' },
  { name: 'selena-skills:archify', description: '把架构画成可点的 HTML', argumentHint: '', source: 'plugin' },
  { name: 'selena-skills:archify', description: '把架构画成可点的 HTML', argumentHint: '', source: 'plugin' }
]

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'harness-commands.json': { local: { commands: COMMANDS, at: '2026-09-17T00:00:00.000Z' } },
    'selena-state.json': {
      version: 1,
      tabs: [
        {
          id: 't1',
          title: '对话 1',
          model: '',
          effort: 'medium',
          mode: 'manual',
          projectId: 'pA',
          sessionId: null,
          log: []
        }
      ],
      activeTabId: 't1',
      // 火苗记号吃的是**次数**,不是最近表(用户 2026-09-17:「挂火苗的应该是高频使用的」)。
      // 这两张表在这儿**故意排得不一样** —— 只有这样 SL10 才分得出实现读的是哪一份。
      recentSlash: ['code-review', 'context-usage'],
      slashUseCount: { compact: 9, usage: 5, 'code-review': 2, 'context-usage': 1 }
    }
  }
})
const page = M.page
await page.waitForSelector('.chat__input[data-active="true"]', { timeout: 20_000 })

const input = () => page.locator('.chat__input[data-active="true"]')
const value = () => page.evaluate(() => document.querySelector('.chat__input[data-active="true"]')?.value ?? null)
/** 菜单里现在列着哪几条(按屏幕顺序),以及哪一条是高亮的。 */
const menu = () =>
  page.evaluate(() => {
    const el = document.querySelector('.mention__menu[aria-label="斜杠命令"]')
    if (!el) return null
    const opts = [...el.querySelectorAll('.mention__opt')]
    return {
      names: opts.map((o) => o.querySelector('.mention__opt-name')?.textContent ?? ''),
      descs: opts.map((o) => o.querySelector('.mention__opt-desc')?.textContent ?? ''),
      hints: opts.map((o) => o.querySelector('.mention__opt-hint')?.textContent ?? ''),
      // 火苗:量的是**这一行有没有**,以及它是不是真画出来了(svg 有没有进 DOM)。
      hot: opts.map((o) => !!o.querySelector('.mention__opt-hot svg')),
      // 来源标签:这一行有没有、写的是什么、右边缘落在哪儿(px,对齐那条约束要量)。
      src: opts.map((o) => o.querySelector('.mention__opt-src')?.textContent ?? null),
      srcRight: opts.map((o) => {
        const s = o.querySelector('.mention__opt-src')
        return s ? Math.round(s.getBoundingClientRect().right * 10) / 10 : null
      }),
      // 🔥 和标签的**先后**:比稿页定的是"🔥 画在来源标签左边",顺序反了图就不是那张图。
      lastChild: opts.map((o) => o.querySelector('.mention__opt-line')?.lastElementChild?.className ?? ''),
      active: opts.findIndex((o) => o.classList.contains('is-active'))
    }
  })
/** 池子空时菜单位置那句解释(`.mention__menu--note`)。没有就是 null。 */
const note = () => page.evaluate(() => document.querySelector('.mention__menu--note')?.textContent ?? null)
/** 输入框上方那条参数提示(菜单关掉之后接着说的后半句)。 */
const argHint = () =>
  page.evaluate(() => {
    const el = document.querySelector('.composer__slash-hint')
    if (!el) return null
    return {
      name: el.querySelector('.composer__slash-hint-name')?.textContent ?? '',
      arg: el.querySelector('.composer__slash-hint-arg')?.textContent ?? '',
      desc: el.querySelector('.composer__slash-hint-desc')?.textContent ?? ''
    }
  })
/** 把正文整段换掉(模拟"打一串字"),走真实的键盘输入,`onChange` 照常跑。 */
async function type(text) {
  await input().click()
  await page.evaluate(() => {
    const el = document.querySelector('.chat__input[data-active="true"]')
    el.focus()
    el.setSelectionRange(0, el.value.length)
  })
  await page.keyboard.press('Backspace')
  await input().type(text, { delay: 8 })
}

/** 读 profile 里那份落盘状态。还没写出来 / 写到一半就回 null(调用方自己重试)。 */
function readState() {
  try {
    return JSON.parse(readFileSync(join(M.profile, 'selena-state.json'), 'utf8'))
  } catch {
    return null
  }
}
/** 轮询到 `okFn` 点头为止,或者超时 —— 落盘是防抖的,拿一次就断言必然是个偶尔红的探针。 */
async function waitFor(get, okFn, what, timeout = 10_000) {
  const t0 = Date.now()
  let last
  for (;;) {
    last = get()
    if (okFn(last)) return last
    if (Date.now() - t0 > timeout) throw new Error(`等不到「${what}」(最后一次读到 ${JSON.stringify(last)})`)
    await sleep(120)
  }
}

await check('SL1', '★ 冷启动就有菜单 —— 这条会话一轮都没跑过,命令只可能来自缓存', async () => {
  await type('/')
  const m = await menu()
  ok(m, '敲下 `/` 应该弹出菜单')
  // 裸 `/` = 列全部(排除 terminal 那条)。顺序是**最近用过的在前**(种子里那两条),
  // 其余保持缓存里的顺序 —— 这正是刚敲下 `/` 那一瞬间最有用的排法。
  // ⚠️ 缓存里 `selena-skills:archify` 种了**四条**,这儿只该出现一次(见 SL15)。
  eq(
    m.names,
    ['/code-review', '/context-usage', '/compact', '/usage', '/selena-skills:archify'],
    '空查询该列出全部可用命令'
  )
})

await check('SL2', '两行:第一行 `/名字` + 参数提示,第二行描述', async () => {
  const m = await menu()
  const at = (name) => m.names.indexOf(name)
  eq(m.descs[at('/compact')], '整理当前对话的上下文', '/compact 的描述')
  eq(m.hints[at('/compact')], '[要保留的重点]', '/compact 的参数提示')
  // 没有参数的那条不该凭空长出一个空的提示位。
  eq(m.hints[at('/usage')], '', '/usage 没有参数提示')
  // 留一张给人看的 —— 两行候选项的行高、留白、名字和描述的对比差,单测一个都量不了。
  await shot(page, 'slash-menu')
})

await check('SL3', '★ 前缀单独成档 —— 打 `usa`,`/usage` 压过 `/context-usage`', async () => {
  await type('/usa')
  const m = await menu()
  eq(m.names, ['/usage', '/context-usage'], '两条都中,但前缀那条在前')
  eq(m.active, 0, '高亮落在第一条')
})

await check('SL4', '★ ⌃N/⌃P 在这块菜单里导航,不是"上/下一行"', async () => {
  await page.keyboard.press('Control+n')
  eq((await menu()).active, 1, '⌃N 往下挪一条')
  await page.keyboard.press('Control+p')
  eq((await menu()).active, 0, '⌃P 挪回来')
  await page.keyboard.press('ArrowDown')
  eq((await menu()).active, 1, '↓ 和 ⌃N 是同一件事')
  await page.keyboard.press('ArrowUp')
  eq((await menu()).active, 0, '↑ 同理')
})

await check('SL5', '★ 回车选中:正文变成 `/name `,菜单关,光标在末尾', async () => {
  await page.keyboard.press('Enter')
  eq(await value(), '/usage ', '正文被改写成命令 + 一个空格')
  eq(await menu(), null, '★ 菜单必须关掉 —— 选完之后那记 setSelectionRange 会再触发一次判据')
  const caret = await page.evaluate(() => document.querySelector('.chat__input[data-active="true"]').selectionStart)
  eq(caret, '/usage '.length, '光标留在末尾,接着打参数')
})

await check('SL17', '★ 鼠标停在菜单冒出来的地方不动:高亮仍是第一条,屏幕上也只亮一行', async () => {
  // 2026-11-13 记待办补全那边真机抓到的同一类 bug:onMouseEnter 会在菜单长到停着的指针底下时
  // 立刻触发,把高亮从第一条抢走 —— 紧接着按 ⏎ 选中的就不是排第一的那条。
  await type('/')
  const box = await page.locator('.mention__menu .mention__opt').nth(1).boundingBox()
  await type('x') // 菜单关掉
  eq(await menu(), null, '先关掉')
  await page.mouse.move(box.x + 60, box.y + box.height / 2)
  // ⚠️ 不能用上面的 type():它先 `input().click()`,会把鼠标拽回输入框中间 —— 菜单冒出来时
  //    指针根本不在它上面,这条就成了怎么改都绿的废断言(变异体实测过)。焦点和清空走 evaluate。
  await page.evaluate(() => {
    const el = document.querySelector('.chat__input[data-active="true"]')
    el.focus()
    el.setSelectionRange(0, el.value.length)
  })
  await page.keyboard.press('Backspace')
  await page.keyboard.type('/')
  await sleep(120)
  eq((await menu()).active, 0, '高亮没被停着的鼠标抢走')
  // 只亮一行:不挂 :hover(否则指针那行和 is-active 那行同时有底色)。
  const lit = await page.evaluate(() => {
    const opts = [...document.querySelectorAll('.mention__menu .mention__opt')]
    const bg = getComputedStyle(opts[0]).backgroundColor
    return opts.filter((o) => getComputedStyle(o).backgroundColor === bg).length
  })
  eq(lit, 1, '只有 is-active 那一行有底色')
  await page.mouse.move(box.x + 70, box.y + box.height / 2)
  eq((await menu()).active, 1, '鼠标真动了才跟')
  await page.mouse.move(5, 5)
})

await check('SL6', '★ 正文里的斜杠一律不弹 —— 选中会改写正文,弹错的代价和 `@` 不对称', async () => {
  for (const text of ['看一下 src/main/', '9/17', 'https://x.com/a']) {
    await type(text)
    eq(await menu(), null, `「${text}」不该弹菜单`)
  }
})

await check('SL7', '★ 打了空格菜单就关,参数提示接上后半句', async () => {
  await type('/compact ')
  eq(await menu(), null, '光标越过第一个 token,菜单关')
  const h = await argHint()
  ok(h, '★ 这一刻必须有参数提示 —— placeholder 在正文非空时根本不显示')
  eq(h.name, '/compact', '提示条报的是命令名')
  eq(h.arg, '[要保留的重点]', '以及它后面该填什么')
  eq(h.desc, '整理当前对话的上下文', '再带一句描述')
  await shot(page, 'slash-arg-hint')
})

await check('SL8', '认不出的命令名什么都不显示 —— 不画红、不说"没这条命令"', async () => {
  // 手上这份清单可能是过时的(冷启动走缓存),拿它去否定用户打的字会是个会说谎的提示。
  await type('/zzz ')
  eq(await argHint(), null, '认不出就闭嘴')
  await type('/zzz')
  eq(await menu(), null, '一条都不中时菜单也不弹')
})

await check('SL10', '★ 火苗挂在**用得最多**的前三条上,不是最近用过的那几条', async () => {
  await type('/')
  const m = await menu()
  // ⚠️ **按名字查,不按行号** —— 行的顺序吃的是最近表,而最近表在 SL5 选了一次 `/usage`
  //    之后已经变了。这条要钉的是"哪几条戴着火苗",和它们排第几无关。
  const hotOf = (name) => m.hot[m.names.indexOf(name)]
  // 次数表:compact 9 / usage 5 / code-review 2 / context-usage 1。
  // ⚠️ `/context-usage` 在最近表里排第二、却只用过一次 —— 实现要是拿最近表挂记号,
  //    戴火苗的会是它而不是 `/compact`(用了 9 次)。这就是两份数据的分辨点。
  eq(hotOf('/compact'), true, '用了 9 次')
  eq(hotOf('/usage'), true, '用了 5 次')
  eq(hotOf('/code-review'), true, '用了 2 次,正好够门槛')
  eq(hotOf('/context-usage'), false, '★ 最近用过,但只用过 1 次 ⇒ 不是"高频"')
  eq(m.hot.filter(Boolean).length, 3, '封顶三枚')
  // 只截菜单那一块 —— 整页图里这枚 12px 的记号小到判不了造型,而"它到底像不像火"
  // 恰恰是这一版唯一没法用断言量的东西(见 glyphs.tsx 的 IconFlame:坐标是描出来的)。
  await page.locator('.mention__menu[aria-label="斜杠命令"]').screenshot({ path: 'e2e/shots/slash-menu-hot.png' })
})

await check('SL11', '★ 只用过一次的不算"高频" —— 头几天一枚火苗都没有是对的', async () => {
  // 门槛是 HOT_MIN_COUNT=2。`/context-usage` 次数 1,打全了也不该戴。
  await type('/context')
  const m = await menu()
  eq(m.names, ['/context-usage'], '只剩这一条')
  eq(m.hot, [false], '次数 1 ⇒ 不挂')
})

// ⚠️ 位置:这条必须排在 SL12/SL13 **前面** —— SL13 要换一份不种缓存的 profile 重开应用,
//    那之前这个 M 就关掉了。编号接着往后排,执行顺序按文件顺序。
await check('SL14', '★ 来源标签和 🔥 并存 —— 两种行的标签右边缘在同一条线上', async () => {
  await type('/c')
  const m = await menu()
  const at = (name) => m.names.indexOf(name)
  // ① 只标**证得出来的**那两档。compact 是 CLI 内置 —— 它和"用户自己写在
  //    .claude/commands 里的"在 SDK 的数据里长得一模一样,所以一个字都不画。
  eq(m.src[at('/code-review')], '技能', 'source=skill ⇒ 技能')
  eq(m.src[at('/context-usage')], '插件', 'source=plugin ⇒ 插件')
  eq(m.src[at('/compact')], null, '★ 没有来源的行不画标签 —— 标错比不标坏')
  // ② 并存(不是二选一):这一行既有火苗又有标签。
  eq(m.hot[at('/code-review')], true, 'code-review 用了 2 次,火苗还在')
  eq(m.lastChild[at('/code-review')], 'mention__opt-src', '★ 🔥 在左、标签在右(标签是行里最后一个)')
  // ③ 右边缘对齐:一行有火苗、一行没有,`margin-left:auto` 该由谁吃是 CSS 里唯一会错的地方。
  //    错法的表现是"有火苗那行的标签被顶到左边",而 CSS 不会报任何错。
  const a = m.srcRight[at('/code-review')]
  const b = m.srcRight[at('/context-usage')]
  ok(Math.abs(a - b) <= 0.5, `两枚标签右边缘要对齐(实测 ${a} vs ${b})`)
  await page.locator('.mention__menu[aria-label="斜杠命令"]').screenshot({ path: 'e2e/shots/slash-menu-src.png' })
})

await check('SL15', '★ 同名命令只画一条 —— 否则 ⌃N 走不动(用户 2026-09-18 的现场)', async () => {
  // 现场:引擎报了四条一模一样的 `/selena-skills:archify`,菜单画了六行,而 ⌃N/⌃P 只能在
  // **最后两行**之间来回。机制是量出来的,不是推出来的:重复 key 下高亮照样一格一格走,
  // 真正出事的是**列表变短的那一刻** —— jsdom 实测 6 条(前 4 条同名)缩到 2 条,DOM 里
  // 还剩 5 个,三个旧节点原地不动。用户截图里那四行 `archify` 根本不匹配他打的 `help`,
  // 就是这么留下的僵尸;导航读的 `optCount` 是真实结果数(2),所以只在最后两行之间走。
  // 这不是导航的锅,是清单没去重。SDK 会报重复项是**已知的**:agent-helpers.ts:309 记着
  // 2026-09-11 那次(那次只在能力总览那边收了口)。
  await type('/')
  const m = await menu()
  const dup = m.names.filter((n) => n === '/selena-skills:archify')
  eq(dup.length, 1, '★ 缓存里四条同名,菜单只该画一条')
  eq(m.src[m.names.indexOf('/selena-skills:archify')], '插件', '去重之后留下的那条要保留来源标签')
  // ⌃N 从第一行一路走到最后一行:每一步高亮都要真的往下挪一格。走不动的那一步就是撞 key 的那行。
  const walked = [m.active]
  for (let i = 1; i < m.names.length; i++) {
    await page.keyboard.press('Control+n')
    walked.push((await menu()).active)
  }
  eq(walked, m.names.map((_, i) => i), `⌃N 要能走遍每一行(实测 ${walked.join('→')})`)
  // ★ 缩短那一刻才是病灶所在,也正是用户截图那一幕:查询词命中的是**别的**命令,
  //   重名那几行一条都不该留在屏幕上。`names` 取的是 DOM 里真躺着的 `.mention__opt`,
  //   所以这一条比的就是"画了几行";多出来的就是上一次渲染的僵尸(导航的 optCount
  //   只认结果数,够不着它们)。上面那趟 ⌃N 看不出这一档 —— 列表没变短。
  await type('/compa')
  const m2 = await menu()
  eq(m2.names, ['/compact'], '★ 只中 compact,archify 那几行必须跟着从 DOM 里消失')
})

await check('SL9', '★ terminal 的那几条不进菜单(这儿没有终端可退)', async () => {
  await type('/exit')
  eq(await menu(), null, '打全了也不给 —— 滤的是"能不能用",不是"搜不搜得到"')
})

await check('SL12', '有货的时候**不**画那句空态提示(否则它就成了常驻噪音)', async () => {
  await type('/')
  ok(await menu(), '菜单在')
  eq(await note(), null, '池子有东西 ⇒ 一句话都不用说')
  await type('/zzz')
  eq(await menu(), null, '一条都不中 ⇒ 菜单关')
  // ⚠️ 这一条是有意的:池子有货、只是查询词没命中,**什么都不说**。手上这份可能是过时的
  //    缓存(冷启动走缓存),拿它去否定用户打的字会是个会说谎的提示(同 SL8)。
  eq(await note(), null, '★ 没命中 ≠ 没清单 —— 不许借空态提示去否定用户打的字')
})

// ⚠️ SL16 **真发两条消息**,会把这条会话推进 running、并在屏幕上留下用户气泡 —— 所以放在
//    这一组的最后一条。零 token:model-config 指着 DEAD_GATEWAY(seeds.mjs),连不上就停。
await check('SL16', '★ 手打全名发出去也算一次 —— 否则从不用菜单的人一辈子看不到火苗', async () => {
  // 用户 2026-09-18 的原话:「为什么我始终没有看到火焰图标」。在这之前次数**只在从菜单里
  // 选中那一下**涨(selectSlash → onSlashUsed),手打 `/context-usage` 回车一次都不算。
  // 而它当时还和导航 bug 成了闭环:⌃P 够不着前面几行 ⇒ 选不成 ⇒ 计数不涨 ⇒ 永远没有火苗。
  await type('/context-usage')
  const before = await menu()
  eq(before.hot[before.names.indexOf('/context-usage')], false, '开局它没有火苗(种子里次数是 1,不够门槛)')
  // 种子里 context-usage 的次数是 1(不够 HOT_MIN_COUNT)。手打一条发出去 ⇒ 2,正好够门槛。
  await type('/context-usage 看看占了多少')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.msg--user').length >= 1, undefined, { timeout: 20_000 })
  // ⚠️ 只发**一条**,后面那条发了也不会再记 —— 这不是 bug,是"查得到才记"在起作用:真发一条
  //    之后,那段**真实的** CLI 会话会报上它自己的命令清单,`tab.commands` 整个盖掉种进去的
  //    缓存(冷启动兜底只活到第一条 commands 事件,见 commands-cache.ts 头注)。而
  //    `/context-usage` 是这份种子里编的,真实清单里没有,于是第二条按规矩不记。
  //    同理**不能回头去菜单里看那枚火苗**(试过,假红):菜单这时查无此条。
  //    量落盘的那张计数表才是这条的判据;"次数够了要画火苗"由 SL10/SL11 钉,合起来才是全句。
  const n = await waitFor(
    () => readState()?.slashUseCount?.['context-usage'],
    (v) => v === 2,
    '落盘的 slashUseCount'
  )
  eq(n, 2, '★ 手打全名发出去 = 记一次(1 → 2,正好够火苗门槛)')
})

// ── 池子是空的那一种(换一份 profile 重开)──────────────────────────────────────
//
// 用户 2026-09-18 报的就是这一幕:敲 `/` **完全没反应**。代码是好的 —— 缓存文件
// (`harness-commands.json`)只在收到过 commands 事件之后才存在,而一段还没发过话的会话
// `tab.commands` 是 undefined,于是池子空、一行都不画。屏幕上"还没报过清单"和"这功能坏了"
// 长得一模一样,所以必须有一句话。`e2e/labs/_slash-empty-diag.mjs` 是当时的复现。
await M.app.close()
const M2 = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    // ⚠️ 故意**不种** harness-commands.json —— 这就是全新装完、一句话还没说过的样子。
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }],
      activeTabId: 't1',
    }
  }
})
const page2 = M2.page
await page2.waitForSelector('.chat__input[data-active="true"]', { timeout: 20_000 })

await check('SL13', '★ 池子空时说一句话,而不是什么都不画', async () => {
  await page2.locator('.chat__input[data-active="true"]').click()
  await page2.keyboard.type('/')
  // 那句话要等缓存那趟 IPC 回来才敢说(回来之前 slashPool 是 null = 还不知道),所以轮询。
  const text = await page2.waitForFunction(
    () => document.querySelector('.mention__menu--note')?.textContent ?? null,
    { timeout: 5000 }
  ).then((h) => h.jsonValue()).catch(() => null)
  ok(text, '敲下 `/` 该看到一句解释')
  ok(text.includes('还没报过'), `说的是"这个引擎还没报过命令清单",实际:${text}`)
  ok(text.includes('发一句话'), '得给出下一步,不能只说"没有"')
  eq(await page2.evaluate(() => document.querySelectorAll('.mention__opt').length), 0, '这一刻一条候选都没有')
  eq(
    await page2.evaluate(() => !!document.querySelector('.mention__menu[aria-label="斜杠命令"]')),
    false,
    '★ 那句话不是 listbox —— 它选不中,也不该被 ⌃N/↑↓ 数进去'
  )
  await shot(page2, 'slash-menu-empty')
})

// 收尾:`report()` 只打印,不关 app —— 少了下面两句进程会挂着不退(invisible-probe 的 IV9)。
report()
await M2.app.close()
process.exit(process.exitCode ?? 0)
