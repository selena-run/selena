// 阶段 5(聊天虚拟滚动)—— 气泡键盘光标(↑↓ / n p / g / ⇧G)跨窗口的真机验收。
//
// 阶段 2 上线时这条留了退化行为(设计稿 1.2 节 (a)):`moveBubble`/`bubbleRows` 直接
// `logRef.current.querySelectorAll('.chat__row')`——窗口外的气泡根本不在 DOM 里,
// `querySelectorAll` 数不到它们,↓ 到窗口边界就卡住,越不过去;`g`/`⇧G`(到最上面/到最下面)
// 更是直接失效,因为目标行大概率压根没挂载。阶段 5 把 `moveBubble`/`gotoBubbleIndex` 改成对
// `chatRows`(展开后的绝对序列)操作,不再局限于挂载子集——跨出窗口时先按阶段 4 同一套两段式
// (粗调 scrollTop 进窗口 → 逐帧轮询等挂载 → 精确 `scrollIntoView` + `focus()`)把目标滚出来。
//
// 这支探针要证的核心和 gotosec 探针同一个精神:**目标行隔着一大段没挂载的距离**时,`g`/`⇧G`
// 也能跳过去、真的把焦点放上去——不是"反正离得近,原来的单步 querySelectorAll 侥幸也能找到"。
// 构造方法沿用 gotosec 探针那套:一个 section 装下几百条 body(阶段 0 的真实形状),滚到中段,
// 这时候"第一行"和"最后一行"都在挂载窗口之外。
//
// 后半段(RD-*)是对话里那几记**单键**:空格 / ⇧空格 / ⌫ 翻屏、`<` `>` 到头尾、`w` 复制,以及和它们
// 共用「你在哪一条」的 ⌥M c c、⌥H。短对话(全画出来)和一千多条的长对话(只画眼前那一截)各走一遍 ——
// 长对话里「没画出来的那些」才是它们会出错的地方。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-bubblecursor-probe.mjs

import { launchApp, api, group, check, report, ok, eq, until, sleep, pushAgentEvent, MAC_SELECTION } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('#1 阶段5 —— 气泡键盘光标(g/⇧G/↓)两段式改造:目标不在挂载窗口里也能跳过去')

// ── 大对话:单个 section 装 950 条 body,ids 1..951 连续(1=提问,951=最后一条 body)。
const BIG_BODY = 950
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第 1 问:巨大的一轮,后面跟着几百条说明。' })
  for (let b = 0; b < BIG_BODY; b++) {
    log.push({ id: n++, kind: 'assistant', text: `第 1 轮第 ${b} 段说明,交代这一步做了什么。` })
  }
  return log
})()
const TOTAL_ROWS = 1 + BIG_BODY // = 951
const FIRST_ID = 1
const LAST_ID = TOTAL_ROWS
console.log(
  `  \x1b[2m(合成历史:单 section 装 ${BIG_BODY} 条 body,展开后 ${TOTAL_ROWS} 行 > CHAT_VIRTUALIZE_MIN=900,` +
    `id 范围 ${FIRST_ID}..${LAST_ID})\x1b[0m`
)

const mkTab = (id, title, log) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log
})

// 阈值以下的对照组——8 轮 × 15 body,和 gotosec 探针的"中对话"同一个形状:
// 总行数 128 < CHAT_VIRTUALIZE_MIN=900,全量挂载,老的 bubbleRows() 快路径不该被这次改动带崩。
const MED_SECTIONS = 8
const MED_BODY = 15
const smallLog = (() => {
  const log = []
  let n = 1
  for (let s = 1; s <= MED_SECTIONS; s++) {
    log.push({ id: n++, kind: 'user', text: `第 ${s} 问:处理一下第 ${s} 项。` })
    for (let b = 0; b < MED_BODY; b++) {
      log.push({ id: n++, kind: 'assistant', text: `第 ${s} 轮第 ${b} 段说明,交代这一步做了什么。`.repeat(3) })
    }
  }
  return log
})()
const SMALL_FIRST_ID = 1
const SMALL_LAST_ID = MED_SECTIONS * (1 + MED_BODY) // = 128

// ── 读对话那几条用的:每一轮 = 提问 + 一张带折叠条的工具卡 + 若干段**折得出好几行**的回答。
//    回答开头是粗体:渲染完看不见星号,所以剪贴板里有没有星号,就分得出复制的是原文还是画出来的字。
//    第一轮的提问分叉不了(没有 rewindUuid),别的都行。轮里的行高刻意不齐(1~4 倍长),「翻一屏」按行数去凑的话对不上。
const PARA = '这一段交代这一步做了什么,为什么这么做,接下来打算看哪里。'
const readLog = (rounds, body) => {
  const log = []
  for (let r = 1; r <= rounds; r++) {
    log.push({ id: log.length + 1, kind: 'user', text: `第 ${r} 问:这一项怎么样了?`, ...(r > 1 && { rewindUuid: `rd-q-${rounds}-${r}` }) })
    log.push({
      id: log.length + 1,
      kind: 'tool',
      toolUseId: `rd-${rounds}-${r}`,
      tool: 'Task',
      label: '派子任务',
      argSummary: `第 ${r} 次`,
      nested: Array.from({ length: 6 }, (_, i) => ({ kind: 'text', text: `子任务说的第 ${i + 1} 句。` })),
      done: true
    })
    for (let b = 0; b < body; b++) {
      const id = log.length + 1
      log.push({ id, kind: 'assistant', text: `**第 ${id} 条**:${PARA.repeat(2 + ((id * 7) % 4))}` })
    }
  }
  return log
}
const READS = [
  { tab: 'read-short', name: '短对话', log: readLog(12, 10) },
  { tab: 'read-long', name: '长对话', log: readLog(26, 38) }
]
console.log(`  \x1b[2m(读对话那几条:${READS.map((c) => `${c.name} ${c.log.length} 条`).join(',')})\x1b[0m`)

const TABS = [
  mkTab('small', '中对话(阈值以下)', smallLog),
  mkTab('huge', '大对话', hugeLog),
  ...READS.map((c) => mkTab(c.tab, c.name, c.log)),
  mkTab('grid', '有表格的对话', [
    { id: 1, kind: 'user', text: '列个表' },
    { id: 2, kind: 'assistant', text: '| 名称 | 大小 | 说明 |\n| --- | --- | --- |\n| alpha beta | 12 KB | first one here |\n| gamma | 34 KB | second one here |\n\n表格后面' }
  ]),
  mkTab('lines', '段内换行和嵌套列表', [
    { id: 1, kind: 'user', text: '列一下' },
    { id: 2, kind: 'assistant', text: '第一行 one\n第二行 two is longer\n第三行 three' },
    { id: 3, kind: 'assistant', text: '- 准备工作\n  - 先看日志\n  - 再看配置文件里有没有写错的地方\n- 收尾' }
  ])
]

const { app, page } = await launchApp({
  macKeys: true, // 下面写死了 ⌃N ⌃⎵ ⌥H ⌥M
  chromeArgs: MAC_SELECTION,
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'small' }
  }
})

const switchTo = (id) => page.click(`.pane--chat .tabbar .tab[data-flip="${id}"] .tab__title`)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    return { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })

/** 某个 data-row 值的气泡是否挂在活跃的 `.chat__log` 里。 */
const rowMounted = (id) =>
  api(
    page,
    (v) => !!document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`),
    id
  )

/** 此刻焦点是不是落在一个 `.chat__row` 上,是的话返回它的 `data-row`,不是返回 null。 */
const focusedRowId = () =>
  api(page, () => {
    const el = document.activeElement
    if (!el || !el.classList?.contains('chat__row')) return null
    return el.getAttribute('data-row')
  })

/** 把焦点直接放到 `.chat__log` 容器本身——`tabIndex={-1}` 只挡 Tab 序列,不挡 `.focus()`。 */
const focusLog = () => api(page, () => document.querySelector('.chat__log[data-focus-region="chat"]')?.focus())

await until(async () => (await geom()) !== null, { label: '小对话先起来' })

// ══════════════════════ 大对话:单 section 950 条 body ══════════════════════════
await switchTo('huge')
await until(async () => (await rowMounted(FIRST_ID)) || (await rowMounted(LAST_ID)) || true, {
  timeout: 20_000,
  label: '大对话先挂出点什么'
})
await until(
  async () => {
    const a = await geom()
    await sleep(150)
    const b = await geom()
    return a?.scrollHeight === b?.scrollHeight
  },
  { timeout: 5000, label: '大对话滚动高度收敛' }
)

await check(
  'BR-0',
  '前置条件:滚到中段之后,第一行(id=1)和最后一行(id=951)都不在挂载窗口里',
  async () => {
    const g = await geom()
    const mid = Math.round((g.scrollHeight - g.clientHeight) * 0.5)
    await api(page, (y) => { document.querySelector('.chat__body').scrollTop = y }, mid)
    await sleep(300)
    ok(!(await rowMounted(FIRST_ID)), `第一行(id=${FIRST_ID})这时候应该还没挂载`)
    ok(!(await rowMounted(LAST_ID)), `最后一行(id=${LAST_ID})这时候应该还没挂载`)
  }
)

await check(
  'BR-1',
  '★ 按「⇧G(到最下面)」:最后一行隔着几百行没挂载,也能跳过去、真的拿到焦点(两段式生效)',
  async () => {
    const before = await geom()
    await focusLog()
    await page.keyboard.press('Shift+G') // e.key === 'G'
    await until(async () => (await focusedRowId()) === String(LAST_ID), {
      timeout: 3000,
      label: '按⇧G之后最后一行拿到焦点'
    })
    await sleep(300) // 等 smooth scrollIntoView 动画走完
    const after = await geom()
    ok(after.top > before.top, `这一跳应该让 scrollTop 变大,实际从 ${before.top}px 到 ${after.top}px`)
    ok(
      after.top > after.scrollHeight * 0.85,
      `落点该在内容尾部附近,实际 scrollTop ${after.top}px / scrollHeight ${after.scrollHeight}px`
    )
  }
)

await check(
  'BR-2',
  '★ 按「g(到最上面)」:从最后一行跳回隔着几百行的第一行,也能跳过去、真的拿到焦点',
  async () => {
    await page.keyboard.press('g')
    await until(async () => (await focusedRowId()) === String(FIRST_ID), {
      timeout: 3000,
      label: '按g之后第一行拿到焦点'
    })
    await sleep(300)
    const after = await geom()
    ok(after.top < after.scrollHeight * 0.1, `落点该在内容顶部附近,实际 scrollTop ${after.top}px`)
  }
)

await check(
  'BR-3',
  '目标离焦点只差一步、原本就在挂载窗口里时,↓ 仍然照原样一格一格走(没被两段式的新分支带崩)',
  async () => {
    // 这一步不追求"跨越未挂载区域"(BR-1/BR-2 已经证过那条),只守"没跨越的普通情况没坏掉"——
    // 焦点已经落在第一行上(BR-2 刚做完),按一次 ↓ 该稳稳走到 id=2,不是跳去别的地方。
    await page.keyboard.press('ArrowDown')
    await until(async () => (await focusedRowId()) === String(FIRST_ID + 1), {
      timeout: 2000,
      label: '按↓之后走到第 2 行'
    })
  }
)

// ══════════════════ 中对话(阈值以下):非虚拟化,老的 bubbleRows() 快路径不能被带崩 ══════
await check(
  'BR-4',
  '阈值以下(未虚拟化):g/⇧G/↓ 的老路径原样可用',
  async () => {
    await switchTo('small')
    await until(async () => (await geom()) !== null, { label: '中对话先起来' })
    await focusLog()
    await page.keyboard.press('Shift+G')
    await until(async () => (await focusedRowId()) === String(SMALL_LAST_ID), {
      timeout: 2000,
      label: '中对话按⇧G应该到最后一行'
    })
    await page.keyboard.press('g')
    await until(async () => (await focusedRowId()) === String(SMALL_FIRST_ID), {
      timeout: 2000,
      label: '中对话按g应该回到第一行'
    })
    await page.keyboard.press('ArrowDown')
    await until(async () => (await focusedRowId()) === String(SMALL_FIRST_ID + 1), {
      timeout: 2000,
      label: '中对话按↓应该走到第二行'
    })
  }
)

// ══════════════════ 空格 / ⇧空格 / ⌫ / < / > / w、⌥H、⌥M c c:短对话、长对话各一遍 ══════════════════
//
// 「翻了多远」量的是**眼前那几条往上走了多少**,不是 scrollTop:长对话里上面没画过的那些条只有估出来
// 的高,量准一次 scrollTop 就跟着改一次,而人看见的那几条纹丝不动。

/** 眼前这一屏:每一条的上沿(相对视口)、光标那一根、选中的字、底下那句回显。 */
const view = () =>
  api(page, () => {
    const body = document.querySelector('.chat__body')
    const box = body.getBoundingClientRect()
    const rows = {}
    for (const el of document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')) {
      const r = el.getBoundingClientRect()
      if (r.height > 0) rows[el.dataset.row] = [r.top - box.top, r.bottom - box.top]
    }
    const c = document.querySelector('.pointcaret')?.getBoundingClientRect()
    const sel = getSelection()
    return {
      rows,
      page: body.clientHeight,
      gap: body.scrollHeight - body.scrollTop - body.clientHeight,
      top: body.scrollTop,
      caret: c ? { x: c.left, y: c.top - box.top, h: c.height } : null,
      at: sel.focusNode?.parentElement?.closest('.chat__row')?.dataset.row ?? null,
      picked: sel.toString(),
      echo: document.querySelector('.echobar__note')?.textContent ?? ''
    }
  })

/** 等画面停下来再量:落光标、换窗口、补量高度都要一两帧。 */
const settled = async () => {
  let was = ''
  for (let i = 0; i < 40; i++) {
    await sleep(60)
    const v = await view()
    const now = JSON.stringify([v.rows, v.caret, v.top])
    if (now === was) return v
    was = now
  }
  throw new Error('画面一直没停下来')
}

const press = async (key) => {
  await page.keyboard.press(key)
  return settled()
}

/** 从 a 到 b,画面往上走了多少。两边都画着的那几条走的得一样多,不一样就是中间有东西变了高。 */
const moved = (a, b) => {
  const by = Object.keys(a.rows)
    .filter((id) => id in b.rows && a.rows[id][1] > 0 && a.rows[id][0] < a.page)
    .map((id) => a.rows[id][0] - b.rows[id][0])
  ok(by.length > 0, '翻屏前眼前的那几条,翻完一条都不在了 —— 翻过头了')
  ok(Math.max(...by) - Math.min(...by) < 1.5, `眼前那几条走的不一样多:${by.map(Math.round).join(' / ')}`)
  return by[0]
}

/** 一屏 = 视口高减去留给人接着读的 48px(emacs-scroll.ts 的 OVERLAP)。 */
const OVERLAP = 48
/**
 * 长对话里眼前那几条自己会错开几 px:上面没画的那一截只记了整数行高,换一次画出来的那一截就差一点
 * (直接改 scrollTop 往上走也一样,一步 3~4px)。一行是 21px,容得下这点又不会把少翻一行放过去。
 */
const SLACK = 8
/** 往回翻是好几步攒起来的,放到不足一行。 */
const LINE = 20
const onePage = (a, b, dir, what) => {
  const by = moved(a, b)
  const want = dir * (a.page - OVERLAP)
  ok(Math.abs(by - want) < SLACK, `${what}:画面该走 ${want}px,实际 ${Math.round(by)}px`)
}

/** 点一下那一条的留白处(时间线左边那条轨):焦点落上去,又不会在字里划出选区。 */
const clickRow = async (id) => {
  const at = await api(
    page,
    (v) => {
      const r = document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`).getBoundingClientRect()
      return { x: r.left + 4, y: r.top + r.height / 2 }
    },
    id
  )
  await page.mouse.click(at.x, at.y)
  await settled()
}

/** 把光标落到第 `row` 条的开头:点它上面那一条,再按 n 走下来(光点一下不挪光标,只有走过去才挪)。 */
const pointTo = async (row) => {
  await clickRow(Number(row) - 1)
  const v = await press('n')
  eq(await focusedRowId(), String(row), `前提:走到了第 ${row} 条`)
  ok(v.caret, '前提:光标画出来了')
  return v
}

/** 光标停在第几条的第几个字;选着的时候再报另一头。 */
const ends = () =>
  api(page, () => {
    const s = getSelection()
    const at = (node, off) => {
      const el = (node.nodeType === 1 ? node : node.parentElement).closest('[data-row]')
      const r = document.createRange()
      r.setStart(el, 0)
      r.setEnd(node, off)
      return `${el.dataset.row}:${r.toString().length}`
    }
    return [at(s.focusNode, s.focusOffset), at(s.anchorNode, s.anchorOffset)]
  })

const setClip = (text) => app.evaluate(({ clipboard }, t) => clipboard.writeText(t), text)
const getClip = () => app.evaluate(({ clipboard }) => clipboard.readText())
/** 按 `how`,回剪贴板里新来的那一段;什么都没复制就是空串。 */
const copiedBy = async (how) => {
  await setClip('')
  await how()
  await until(async () => (await getClip()) !== '', { timeout: 1500, label: '剪贴板里有了东西' }).catch(() => {})
  return getClip()
}
/** ⌥M c 再加一键。前缀键由主进程的 before-input-event 接,page.keyboard 那条路它看不见。 */
const leaderC = async (key) => {
  for (const [keyCode, code, modifiers] of [['m', 'KeyM', ['alt']], ['c', 'KeyC', []], [key, `Key${key.toUpperCase()}`, []]]) {
    for (const type of ['keyDown', 'keyUp'])
      await app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), {
        type,
        keyCode,
        code,
        modifiers
      })
    await sleep(120)
  }
}
const leaderCopy = () => leaderC('c')

for (const [k, c] of READS.entries()) {
  const id = (n) => `RD-${k + 1}.${n}`
  const source = (row) => c.log[Number(row) - 1].text
  const last = c.log.length
  /** 滚到 `frac` 处(0 = 顶),等停下来。 */
  const scrollTo = async (frac) => {
    await api(
      page,
      (f) => {
        const el = document.querySelector('.chat__body')
        el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * f)
      },
      frac
    )
    return settled()
  }
  /** 眼前整条露着的、挨着的两条**回答**里靠下的那条 —— 上面那条给 `pointTo` 点。顶上让开吸着的提问条。 */
  const answerInView = (v) => {
    const whole = (row) => c.log[row - 1]?.kind === 'assistant' && v.rows[row]?.[0] >= 90 && v.rows[row][1] <= v.page
    const row = Object.keys(v.rows).map(Number).find((r) => whole(r) && whole(r - 1))
    ok(row, '前提:眼前有挨着的两条整条露着的回答')
    return row
  }

  await switchTo(c.tab)
  await until(async () => (await rowMounted(last)) || (await rowMounted(1)), { timeout: 20_000, label: `${c.name}画出来` })
  await settled()

  await check(id(1), `${c.name}:还没有光标时,空格 / ⇧空格 / ⌫ 每次正好翻一屏,原路翻得回来,也不凭空长出光标`, async () => {
    const start = await scrollTo(0.4)
    await focusLog()
    const seen = [start]
    for (const key of ['Space', 'Space', 'Space']) {
      seen.push(await press(key))
      onePage(seen.at(-2), seen.at(-1), 1, `第 ${seen.length - 1} 下空格`)
    }
    const back = []
    for (const [i, key] of ['Shift+Space', 'Backspace', 'Backspace'].entries()) {
      const was = back.at(-1) ?? seen.at(-1)
      back.push(await press(key))
      onePage(was, back.at(-1), -1, key)
      ok(Math.abs(moved(seen[2 - i], back.at(-1))) < LINE, `往回第 ${i + 1} 下,该停在去的时候停过的那一屏`)
    }
    ok(back.every((v) => !v.caret) && seen.every((v) => !v.caret), '只是往下读,不该长出一根光标')
  })

  await check(id(10), `${c.name}:哪儿都没停过、滚在中段,w 和 ⌥M c c 复制的都是整条对话最后那条回答,画面不动`, async () => {
    const was = await scrollTo(0.5)
    await focusLog()
    eq(await rowMounted(last), k === 0, '前提:短对话里最后那条画着,长对话里没画')
    for (const [name, how] of [['⌥M c c', leaderCopy], ['w', () => press('w')]]) {
      eq(await copiedBy(how), source(last), `${name} 复制的该是最后那条回答`)
      const now = await settled()
      ok(now.echo.startsWith(`已复制这一条:**第 ${last} 条**`), `${name} 该说复制了哪条(回显「${now.echo}」)`)
      ok(Math.abs(moved(was, now)) < SLACK, `${name} 不该挪画面`)
    }
  })

  await check(id(2), `${c.name}:光标落下之后翻的还是正好一屏,光标跟着走、停在屏上原来那个高度;⌫ 原路回来`, async () => {
    await pointTo(answerInView(await scrollTo(0.4)))
    const start = await press('Control+l') // 摆到正中:贴着边的话,补齐露着一半的那一行也算进了翻的距离
    let was = start
    const stops = [start]
    for (const key of ['Space', 'Space', 'Space', 'Backspace', 'Backspace', 'Backspace']) {
      const now = await press(key)
      onePage(was, now, key === 'Space' ? 1 : -1, key)
      ok(now.caret, `${key} 之后光标还在屏上`)
      // 那个高度上不一定有字(提问条、卡片的边、段间空),得走到下一行有字的地方,所以给到四分之一屏。
      ok(
        Math.abs(now.caret.y - start.caret.y) < start.page / 4,
        `${key} 之后光标该还在屏上那个高度(原来 ${Math.round(start.caret.y)},现在 ${Math.round(now.caret.y)})`
      )
      if (key === 'Space') stops.push(now)
      else {
        stops.pop()
        ok(Math.abs(moved(stops.at(-1), now)) < LINE, '往回翻,该停在去的时候停过的那一屏')
      }
      was = now
    }
  })

  await check(id(3), `${c.name}:光标在哪一条,w 就复制哪一条的原文;点了别的一条之后是点的那条,⌥M c c 跟它一样`, async () => {
    const here = answerInView(await scrollTo(0.6))
    const there = here - 1
    await pointTo(here)
    await press('Control+f')
    eq(await copiedBy(() => press('w')), source(here), 'w 复制的该是光标那一条的原文(带星号)')
    eq(await copiedBy(leaderCopy), source(here), '⌥M c c 也是光标那一条')
    await clickRow(there)
    eq(await copiedBy(() => press('w')), source(there), '点了另一条,w 复制的是点的那条')
    await clickRow(there)
    eq(await copiedBy(leaderCopy), source(there), '点了另一条,⌥M c c 复制的也是点的那条')
    // 焦点去了输入框:点过哪条在屏幕上已经没有痕迹了,认的是光标。
    await clickRow(there)
    await page.click('.composer__box textarea:visible')
    eq(await copiedBy(leaderCopy), source(here), '焦点在输入框里时,⌥M c c 只认光标那一条')
  })

  await check(id(4), `${c.name}:光标那一条滚远了(长对话里已经不画它),⌥M c c 和 w 复制的还是它`, async () => {
    const here = answerInView(await scrollTo(0.6))
    await pointTo(here)
    for (const [name, how] of [['w', () => press('w')], ['⌥M c c', leaderCopy]]) {
      await scrollTo(0)
      await focusLog()
      eq(await rowMounted(here), k === 0, '前提:短对话里它还画着,长对话里已经收走了')
      eq(await copiedBy(how), source(here), `${name} 复制的该是光标那一条`)
    }
  })

  await check(id(5), `${c.name}:正选着时空格多选一屏、⌫ 收回来;w 复制选中的那些字`, async () => {
    await pointTo(answerInView(await scrollTo(0.5)))
    const start = await press('Control+l')
    await press('Control+Space')
    const one = await press('Space')
    onePage(start, one, 1, '正选着时的空格')
    const two = await press('Space')
    onePage(one, two, 1, '再一下空格')
    ok(two.picked.length > one.picked.length + 200, `第二下该再多选一屏(${one.picked.length} → ${two.picked.length} 个字)`)
    // 从光标那一条到选到的那一条,中间每一条都在选区里。
    const [from, to] = [Number(start.at), Number(two.at)]
    ok(to > from + 1, `前提:选过了好几条(${from} → ${to})`)
    for (let row = from + 1; row < to; row++) {
      if (c.log[row - 1].kind === 'assistant') ok(two.picked.includes(`第 ${row} 条`), `第 ${row} 条该在选中的字里`)
    }
    const copied = await copiedBy(() => press('w'))
    for (const row of [from + 1, to - 1]) {
      if (c.log[row - 1].kind === 'assistant') ok(copied.includes(`第 ${row} 条`), `剪贴板里该有第 ${row} 条`)
    }
    ok(!copied.includes(`第 ${to + 1} 条`) && !copied.includes(`第 ${from - 1} 条`), '没选到的不该进剪贴板')
    // 复制完选区收起(同 ⌥W),再选一遍,看 ⌫ 收不收得回来。
    await press('Control+Space')
    const b0 = await view()
    const b1 = await press('Backspace')
    onePage(b0, b1, -1, '正选着时的 ⌫')
    ok(b1.picked.length > 200, `⌫ 往上选了一屏(${b1.picked.length} 个字)`)
    const b2 = await press('Space')
    ok(b2.picked.length < 80, `空格原路收回来,不剩一大截(还剩 ${b2.picked.length} 个字)`)
    await press('Control+g')
  })

  await check(id(6), `${c.name}:焦点停在工具卡的折叠条上时,空格是按它,不翻屏`, async () => {
    let v = await scrollTo(0.4)
    const cardIn = () => Object.keys(v.rows).find((row) => c.log[Number(row) - 1]?.kind === 'tool')
    for (let i = 0; i < 12 && !cardIn(); i++) {
      await api(page, () => { const el = document.querySelector('.chat__body'); el.scrollTop += el.clientHeight })
      v = await settled()
    }
    const card = cardIn()
    ok(card, '前提:翻到了一张工具卡')
    const FOLD = `.chat__log[data-focus-region="chat"] .chat__row[data-row="${card}"] .subagent__toggle`
    await api(page, (q) => {
      document.querySelector(q).scrollIntoView({ block: 'center' })
      document.querySelector(q).focus({ preventScroll: true })
    }, FOLD)
    const open = () => api(page, (q) => document.querySelector(q)?.getAttribute('aria-expanded'), FOLD)
    const before = await settled()
    eq(await open(), 'false', '前提:折叠条收着')
    for (const want of ['true', 'false']) {
      const now = await press('Space')
      eq(await open(), want, '空格该按在折叠条上')
      const by = before.rows[card][0] - now.rows[card][0]
      ok(Math.abs(by) < SLACK, `画面不该动,实际走了 ${Math.round(by)}px`)
    }
    // 焦点从折叠条回到对话上,同一记空格就又是翻屏。
    await focusLog()
    ok(moved(before, await press('Space')) > 100, '对照:焦点不在折叠条上时,空格照样翻屏')
  })

  if (k === 1) {
    await check(id(7), '长对话:⌥H 接着往外选,没画出来的那些条也算,不会走到画好的边上就说没有了', async () => {
      const here = answerInView(await scrollTo(0.5))
      await pointTo(here)
      const one = await press('Alt+h')
      ok(one.picked.includes(`第 ${here} 条`), `⌥H 选中的该是光标那一条(实际「${one.picked.slice(0, 20)}」)`)
      const drawn = Math.max(...Object.keys(one.rows).map(Number))
      // 一次一条,走过原先画出来的那条边。
      const far = drawn - here + 30
      await page.keyboard.press('Control+u')
      await page.keyboard.type(String(far))
      const many = await press('Alt+h')
      const end = here + far
      ok(!many.echo.includes('没有'), `后面明明还有,却说「${many.echo}」`)
      for (const row of [drawn + 1, end]) {
        if (c.log[row - 1].kind === 'assistant') ok(many.picked.includes(`第 ${row} 条`), `第 ${row} 条该在选中的字里(原先只画到第 ${drawn} 条)`)
      }
      ok(!many.picked.includes(`第 ${end + 1} 条`), `该停在第 ${end} 条,没多选`)
      const more = await press('Alt+h')
      const next = end + 1
      if (c.log[next - 1].kind === 'assistant') ok(more.picked.includes(`第 ${next} 条`), '再按一下,再多一条')
      await press('Control+g')
    })
  }

  await check(id(8), `${c.name}:折行处的光标 —— ⌃N 到下一行开头,光标画在下一行开头,不在上一行末尾`, async () => {
    const first = await pointTo(answerInView(await scrollTo(0.5)))
    const next = await press('Control+n')
    ok(Math.abs(next.caret.x - first.caret.x) < 3, `光标该在行首(${Math.round(first.caret.x)}),实际画在 ${Math.round(next.caret.x)}`)
    ok(next.caret.y > first.caret.y + 10, `光标该在下一行(${Math.round(first.caret.y)} → ${Math.round(next.caret.y)})`)
    const tail = await press('Control+e')
    ok(tail.caret.x > next.caret.x + 200, `⌃E 画在行尾(${Math.round(tail.caret.x)})`)
    ok(Math.abs(tail.caret.y - next.caret.y) < 3, `⌃E 还在这一行(${Math.round(next.caret.y)} → ${Math.round(tail.caret.y)})`)
    const head = await press('Control+a')
    ok(Math.abs(head.caret.x - next.caret.x) < 3 && Math.abs(head.caret.y - next.caret.y) < 3, '⌃A 回到这一行的开头')
  })

  await check(id(16), `${c.name}:★ mark 在行中间,⌃E 选到行尾、接着 ⌃A 改选到行首 —— mark 还是那一处`, async () => {
    // Mac 上浏览器自己的规矩是「选着一段再走到行首 / 行尾,只把那段往外撑」,照它走 ⌃A 会选中整行。
    await pointTo(answerInView(await scrollTo(0.5)))
    await press('Control+n')
    const line = async () => {
      await press('Control+a')
      await press('Control+Space')
      const v = await press('Control+e')
      await press('Control+g')
      return v.picked
    }
    const whole = await line()
    ok(whole.length > 12, `前提:这一行够长(「${whole}」)`)
    await press('Control+a')
    for (let i = 0; i < 5; i++) await page.keyboard.press('Control+f')
    await press('Control+Space')
    eq((await press('Control+e')).picked, whole.slice(5), '⌃E 选到行尾')
    eq((await press('Control+a')).picked, whole.slice(0, 5), '接着 ⌃A 只选行首到 mark 那几个字')
    eq((await press('Control+e')).picked, whole.slice(5), '再 ⌃E 又是 mark 到行尾')
    await press('Control+g')
  })

  await check(id(17), `${c.name}:★ 选着时 ⌃N / ⌃P 一步跨过 mark,停下的地方和没选时一样`, async () => {
    // Mac 上浏览器自己的规矩是「选着一段按行走,越过另一头就停在那儿」,照它走得多按一下。
    const row = answerInView(await scrollTo(0.5))
    /** 走到这条的第 `down` 行第 5 个字,放不放 mark,再按 `keys`。 */
    const go = async (down, mark, keys) => {
      await pointTo(row)
      for (let i = 0; i < down; i++) await press('Control+n')
      await press('Control+a')
      for (let i = 0; i < 5; i++) await page.keyboard.press('Control+f')
      await settled()
      const [from] = await ends()
      if (mark) await press('Control+Space')
      for (const k of keys) await press(k)
      const [to, other] = await ends()
      if (mark) await press('Control+g')
      return { from, to, other }
    }
    for (const [down, keys] of [[1, ['Control+e', 'Control+p']], [0, ['Control+a', 'Control+n']], [0, ['Control+e', 'Control+p']]]) {
      const plain = await go(down, false, keys)
      const picked = await go(down, true, keys)
      const what = `第 ${down + 1} 行按 ${keys.join(' ')}`
      eq(picked.from, plain.from, `前提:${what},两回从同一处起步`)
      ok(plain.to !== plain.from, `前提:${what},没选时确实走开了`)
      eq(picked.to, plain.to, `${what}:选着时停在`)
      eq(picked.other, picked.from, `${what}:另一头还在 mark`)
    }
  })

  // 一轮四十条,长对话里眼前只画得下半轮:头尾不会同时画着。
  const size = c.log.findIndex((it, i) => i > 0 && it.kind === 'user')
  const ask = size * Math.floor(last / size / 2) + 1
  const end = ask + size - 1
  /** 从第一条数着走到第 `row` 条。 */
  const walkTo = async (row) => {
    await focusLog()
    await press('g')
    await page.keyboard.press('Control+u')
    await page.keyboard.type(String(row - 1))
    const v = await press('n')
    eq(await focusedRowId(), String(row), `前提:走到了第 ${row} 条`)
    return v
  }
  await check(id(11), `${c.name}:停在提问上,⌥M c c 复制这一轮最后那条回答`, async () => {
    const was = await walkTo(ask)
    eq(await rowMounted(end), k === 0, '前提:短对话里这一轮的最后一条画着,长对话里没画')
    eq(await copiedBy(leaderCopy), source(end), '⌥M c c 复制的该是这一轮最后那条回答')
    const now = await settled()
    ok(now.echo.startsWith(`已复制这一条:**第 ${end} 条**`), `该说复制了哪条(回显「${now.echo}」)`)
    ok(Math.abs(moved(was, now)) < SLACK, '复制不该挪画面')
  })

  await check(id(12), `${c.name}:停在这一轮最后那条回答上,⌥M c f 摆出这一轮提问的菜单;这一轮的提问分叉不了就说一声,不去动别的轮`, async () => {
    await walkTo(size)
    await leaderC('f')
    const none = await settled()
    ok(none.echo.includes('这一轮没有可以分叉或回退的提问'), `该说这一轮没有(回显「${none.echo}」)`)
    eq(await api(page, () => document.querySelectorAll('.rewind__menu').length), 0, '别的轮的菜单不该摆出来')

    await walkTo(end)
    eq(await rowMounted(ask), k === 0, '前提:短对话里这一轮的提问画着,长对话里没画')
    await leaderC('f')
    const menu = () =>
      api(page, () => {
        const at = document.activeElement?.closest('.rewind__menu')
        const r = at?.getBoundingClientRect()
        return { row: at?.closest('.chat__row')?.dataset.row ?? null, seen: !!r && r.top >= 0 && r.bottom <= innerHeight }
      })
    await until(async () => (await menu()).row !== null, { timeout: 3000, label: '焦点进了分叉菜单' }).catch(async () => {
      throw new Error(`菜单没摆出来(回显「${(await view()).echo}」)`)
    })
    await settled()
    const shown = await menu()
    eq(shown.row, String(ask), '该是这一轮提问的菜单')
    ok(shown.seen, '菜单该整个露在眼前')
    await press('Escape')
  })

  await check(id(9), `${c.name}:< 到第一条的开头、> 到最后一条的末尾;> 之后来了新内容接着跟到底,< 之后不拽人`, async () => {
    const say = async (n) => {
      await pushAgentEvent(app, { kind: 'assistant-text', runId: c.tab, text: `**新来的第 ${n} 段**:${PARA.repeat(6)}` })
      await sleep(250)
      return settled()
    }
    await scrollTo(0.5)
    await focusLog()
    const head = await press('Shift+<')
    eq(head.at, '1', '光标该在第一条上')
    ok(head.top < 1, `该到最顶上,实际 scrollTop ${head.top}`)
    ok(head.caret && head.caret.y >= 0 && head.caret.y < head.page / 2, '光标画在眼前')
    const kept = await say(1)
    ok(kept.top < 1, `在读开头时来了新内容,不该被拽走(scrollTop ${kept.top})`)

    const tail = await press('Shift+>')
    ok(tail.gap < 2, `该贴着底,实际离底 ${Math.round(tail.gap)}px`)
    ok(tail.caret && tail.caret.y > tail.page / 2 && tail.caret.y < tail.page, '光标画在眼前')
    ok(Number(tail.at) > last, `光标该在最后那条(刚来的那条)上,实际第 ${tail.at} 条`)
    const x = tail.caret.x
    ok(Math.abs((await press('Control+e')).caret.x - x) < 3, '光标该在最后一行的末尾')
    for (const n of [2, 3]) {
      const now = await say(n)
      ok(now.gap < 2, `来了新的第 ${n} 段,该接着跟到底,实际离底 ${Math.round(now.gap)}px`)
      const newest = await api(page, () => [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')].at(-1).innerText)
      ok(newest.includes(`新来的第 ${n} 段`), '最底下就是刚来的那一段')
    }
    await press('Shift+>')
    const stuck = await press('Space')
    ok(stuck.echo.includes('已经到底了'), `到底了再按空格要说一声(回显「${stuck.echo}」)`)
  })
}

await check('RD-3', '★ 表格里选着时 ⌃N / ⌃P 一步跨过 mark,停下的地方和没选时一样', async () => {
  await switchTo('grid')
  await until(() => rowMounted(2), { label: '有表格的对话画出来' })
  await settled()
  /** 光标在哪一格的第几个字。 */
  const cell = () =>
    api(page, () => {
      const s = getSelection()
      return [s.focusNode.data, s.focusOffset]
    })
  const go = async (text, off, mark, keys) => {
    await focusLog()
    await press('g')
    await press('n')
    for (let i = 0; i < 60 && String(await cell()) !== String([text, off]); i++) await page.keyboard.press('Control+f')
    eq(await cell(), [text, off], '前提:走到了那一格')
    const [from] = await ends()
    if (mark) await press('Control+Space')
    for (const k of keys) await press(k)
    const at = await cell()
    const [, other] = await ends()
    if (mark) await press('Control+g')
    return { at, from, other }
  }
  for (const [text, off, keys] of [
    ['12 KB', 2, ['Control+a', 'Control+n']],
    ['alpha beta', 5, ['Control+e', 'Control+p']]
  ]) {
    const plain = await go(text, off, false, keys)
    ok(plain.at[0] !== text, `前提:「${text}」没选时按 ${keys.join(' ')} 走到别的格去了`)
    const picked = await go(text, off, true, keys)
    eq(picked.at, plain.at, `「${text}」按 ${keys.join(' ')}:选着时停在`)
    eq(picked.other, picked.from, '另一头还在 mark')
  }
})

await check('RD-4', '★ 选着时停在段内换行的那一行、嵌套列表的父项上,⌃A / ⌃E 认得准是哪一行', async () => {
  // 这两处 DOM 里垫着一个不上屏的 "\n",一不留神就把两行的边界算成同一个地方,少选或多选一整行。
  await switchTo('lines')
  await until(() => rowMounted(3), { label: '画出来' })
  await settled()
  /** 停在第 `row` 条开头,按 `before`,放 mark,按 `keys`,给选中的字。 */
  const pick = async (row, before, keys) => {
    await focusLog()
    await press('g')
    for (let i = 1; i < row; i++) await press('n')
    for (const k of [...before, 'Control+Space', ...keys]) await press(k)
    const v = await settled()
    await press('Control+g')
    return v.picked.replace(/\s+/g, ' ').trim()
  }
  const [a, e, n, p] = ['Control+a', 'Control+e', 'Control+n', 'Control+p']
  eq(await pick(2, [a], [n, e]), '第一行 one 第二行 two is longer', '行首 ⌃⎵ ⌃N ⌃E')
  eq(await pick(2, [a], [n, a, e]), '第一行 one 第二行 two is longer', '行首 ⌃⎵ ⌃N ⌃A ⌃E')
  eq(await pick(2, [a], [n, n, a]), '第一行 one 第二行 two is longer', '行首 ⌃⎵ ⌃N ⌃N ⌃A')
  eq(await pick(3, [n, n, e], [p, p, a]), '准备工作 先看日志 再看配置文件里有没有写错的地方', '第三行行尾 ⌃⎵ ⌃P ⌃P ⌃A')
  eq(await pick(3, [a], [n, a]), '准备工作', '父项行首 ⌃⎵ ⌃N ⌃A')
})

await app.close()
report()
