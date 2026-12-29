// avy 跳转(⌘J / ⌥M j j)—— 端到端。
//
// 上面两层测不到、只有真起一次应用才验得到的四件事:
//   ① 主进程那条 IPC 真的到得了渲染层(renderer/emacs/avy.test 只跑纯函数,碰不到 DOM 也碰不到路由);
//   ② 浮层**真的看得见** —— 类名对了但宽度是 0 的情况在本仓发生过(判据同 whichkey/tabnum:
//      getBoundingClientRect().width > 0 才算亮);
//   ③ 候选标签**真的贴在目标身上**(靠 elementFromPoint 反查,见 A5);
//   ④ 按下标签之后**焦点真的落到那一条上** —— 这是整件事的目的,而 focus 落点是单测
//      唯一碰不到的一环。
//
// ⚠️ 按键必须走 webContents.sendInputEvent —— CDP / Playwright 派发的按键不经过
// before-input-event,而 ⌘J 是 global 类、整条路由都住在那儿(同 whichkey-probe 的告诫)。
//
// 跑法:node e2e/avy-probe.mjs

import { launchApp, api, group, check, report, ok, eq, has, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('avy 跳转:打两个字符跳过去')

// 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({ seed: defaultSeed(), macKeys: true })
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)

// ── 按键注入(照 whichkey-probe.mjs 的三个小工具)────────────────────────────
const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

/** 一记带 ⌘ 的键(此刻只用来发 ⌘J 直接跳)。 */
async function pressMeta(keyCode, code) {
  await send({ type: 'keyDown', keyCode, code, modifiers: ['meta'] })
  await send({ type: 'keyUp', keyCode, code, modifiers: ['meta'] })
}

/**
 * 前缀键那一记。
 *
 * ⚠️ 2026-08-15 起 leader 是 **⌥M**(此前 ⌘M),所以它**不能**再借 `pressMeta` ——
 *    借了的话发出去的仍然是 ⌘M(=系统最小化),而 which-key 根本不会弹。
 *    keyCode 写 `m` 不写合成字形 `µ`:sendInputEvent 不做字形合成,而 keySignature
 *    在 alt 下本来就从 `code` 取键名。
 */
async function pressLeader() {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
}

/** 一记裸键。avy 浮层开着时,这些是打给它的那两个字符 / 候选标签。 */
async function pressBare(keyCode, code) {
  await send({ type: 'keyDown', keyCode, code, modifiers: [] })
  await send({ type: 'keyUp', keyCode, code, modifiers: [] })
}

/** 字母 → sendInputEvent 要的 code。只覆盖用得到的那些。 */
const CODE = (ch) => `Key${ch.toUpperCase()}`
const typeChars = async (s) => {
  for (const ch of s) {
    await pressBare(ch, CODE(ch))
    await sleep(120)
  }
}

const pressAvy = () => pressMeta('j', 'KeyJ')
const pressEsc = () => pressBare('Escape', 'Escape')

/** 浮层此刻**看得见**吗 —— 量的是盒子,不是类名。 */
const overlay = () =>
  api(M.page, () => {
    const el = document.querySelector('.avy')
    if (!el) return { there: false }
    const r = el.getBoundingClientRect()
    return {
      there: true,
      w: Math.round(r.width),
      h: Math.round(r.height),
      pointer: getComputedStyle(el).pointerEvents,
      hint: document.querySelector('.avy__hint')?.textContent ?? '',
      miss: !!document.querySelector('.avy__miss'),
      tags: [...document.querySelectorAll('.avy__tag')].map((t) => t.textContent?.trim() ?? '')
    }
  })

/**
 * 每个候选标签**底下压着的是谁**。
 *
 * 用 elementFromPoint 而不是给标签加一个测试专用的 data 属性:整层是 pointer-events:none,
 * 所以这一问会**穿透**到真实元素上 —— 于是它同时验了"标签贴的位置对不对",而 data 属性
 * 验不到这一点(标签飞到屏幕角落里它照样绿)。
 */
const tagTargets = () =>
  api(M.page, () => {
    return [...document.querySelectorAll('.avy__tag')].map((tag) => {
      const r = tag.getBoundingClientRect()
      const under = document.elementFromPoint(r.left + 2, r.top + 2)
      const card = under?.closest?.('.tv-card')
      return {
        label: tag.textContent?.trim() ?? '',
        // 压着的那一条待办的文字(没压着待办就给 null —— 屏幕上还有别的可跳元素,那正常)
        card: card ? (card.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) : null,
        under: under ? (under.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) : null
      }
    })
  })

/**
 * 每个标签的字面、已打掉的那几位、以及底下压着谁 —— A13(多位标签)用。
 * 和 tagTargets 的区别只是不预先往 .tv-card 上收(诱饵按钮不在待办卡里)。
 */
const tagsUnder = () =>
  api(M.page, () =>
    [...document.querySelectorAll('.avy__tag')].map((tag) => {
      const r = tag.getBoundingClientRect()
      const under = document.elementFromPoint(r.left + 2, r.top + 2)
      return {
        label: (tag.textContent ?? '').trim(),
        done: (tag.querySelector('.avy__tag-done')?.textContent ?? '').trim(),
        under: under ? (under.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) : null
      }
    })
  )

/** 标签长短不一,靠「谁都不是谁的前缀」才打完就跳。返回犯规的那些。 */
const prefixes = (labels) => labels.filter((a) => labels.some((b) => b !== a && b.startsWith(a)))

/** 此刻焦点落在哪儿。 */
const focused = () =>
  api(M.page, () => {
    const el = document.activeElement
    if (!el) return null
    const card = el.closest?.('.tv-card')
    return {
      tag: el.tagName,
      card: card ? (card.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) : null,
      text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
    }
  })

// ── A1:对照组 ────────────────────────────────────────────────────────────────
// 它红了 = sendInputEvent 这条注入通道本身不通,和 avy 无关。没有这条,后面每一条红
// 都要重新排查一遍通道。
//
// ⚠️ 对照组 2026-08-17 从 ⌘P 换成 **⌥X(M-x)**:⌘P 那记已经解绑(「找文件」搬去了
//    `⌥M p f`),拿一个没人绑的键当"通道是通的"的证据,这条会**永远红**,而它红的时候
//    读起来像"注入通道坏了" —— 对照组撒谎比没有对照组更糟。
//    挑 ⌥X 而不是 `⌥M p f`:对照组要的是**一记**直接键,越短越少牵扯别的机制。
await check('A1', '对照组:⌥X 能弹出 M-x(注入通道是通的)', async () => {
  await send({ type: 'keyDown', keyCode: 'x', code: 'KeyX', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'x', code: 'KeyX', modifiers: ['alt'] })
  await sleep(500)
  // ⚠️ 2026-08-17 起 M-x 画的是 `.helm`(它成了 helm 的一个源),不再是自己那块 `.cmdp`。
  const there = await api(M.page, () => !!document.querySelector('.helm'))
  ok(there, '⌥X 该弹出 .helm(M-x)')
  await pressEsc()
  await sleep(300)
})

// 把待办面板摆出来 —— 那几条中文待办(交周报 / 订会议室 / 整理笔记)是本探针的靶子。
// 走 ⌥M a j(前缀键跳到待办),和 whichkey-probe 的 W13 同一条路。
await check('A0', '准备:把待办面板摆出来(⌥M a j)', async () => {
  await pressLeader()
  await sleep(400)
  await pressBare('a', 'KeyA')
  await sleep(250)
  await pressBare('j', 'KeyJ')
  await sleep(900)
  const cards = await api(M.page, () => document.querySelectorAll('.tv-card').length)
  ok(cards > 0, `待办面板该有卡片(实际 ${cards} 条)`)
})

await check('A2', '★ ⌘J 弹出浮层,而且真的看得见', async () => {
  await pressAvy()
  await sleep(500)
  const o = await overlay()
  ok(o.there, '.avy 该出现')
  ok(o.w > 0 && o.h > 0, `浮层该有尺寸(实际 ${o.w}×${o.h})`)
  eq(o.pointer, 'none', '整层不该吃鼠标事件')
})

await check('A3', '提示条说得清怎么打', async () => {
  const o = await overlay()
  has(o.hint, '打两个字符', '提示条')
  has(o.hint, '拼音首字母', '提示条')
})

await check('A4', '打第一个字符 → 计数当场更新', async () => {
  await typeChars('z')
  await sleep(300)
  const o = await overlay()
  has(o.hint, '够得着', '打了一个字符之后的提示')
  const n = Number(/还有 (\d+) 处/.exec(o.hint)?.[1] ?? '0')
  ok(n >= 1, `以 z 开头的候选该至少有 1 处(实际 ${n})`)
})

// A5/A6 是这个探针的两条主线。承接 A4 已经打下的 `z`。
let zbLabel = null
await check('A5', '★ 打满 zb → 候选标签真的贴在「周报」那条上', async () => {
  await typeChars('b')
  await sleep(400)
  const o = await overlay()
  // 唯一候选会直接跳走(浮层消失),那样这条就无从验起 —— 种子里「交周报」与
  // 「每周一交周报」都含 zb,正常该是多候选。
  ok(o.there, '打完 zb 浮层还该在(多候选态)')
  ok(o.tags.length > 0, `该贴出候选标签(实际 ${o.tags.length} 个)`)
  const targets = await tagTargets()
  const hit = targets.find((t) => t.card && t.card.includes('周报'))
  ok(hit, `该有一个标签压在含「周报」的待办上,实际压着:${JSON.stringify(targets)}`)
  zbLabel = hit.label
  // 不写死"一个字母":标签几位取决于此刻有多少候选。
  eq(prefixes(o.tags), [], `没有一个标签该是别人的前缀(实际 ${JSON.stringify(o.tags)})`)
})

await check('A6', '★ 按那个字母 → 焦点真的落到「周报」那条上', async () => {
  ok(zbLabel, 'A5 该已经找出标签字母')
  await typeChars(zbLabel)
  await sleep(500)
  const o = await overlay()
  ok(!o.there, '跳完浮层该消失')
  const f = await focused()
  ok(f?.card, `焦点该落在一条待办上(实际 ${JSON.stringify(f)})`)
  has(f.card, '周报', '焦点所在那条待办')
})

await check('A7', '没找到时明说,而且不自动关', async () => {
  await pressAvy()
  await sleep(400)
  ok((await overlay()).there, '⌘J 该先弹出来')
  // 不用字母:首页的资讯是联网来的,对话头上那段路径带六个随机字母,哪两个字母都可能刚好撞上一处,
  // 只有一处就直接跳走了。
  await pressBare(';', 'Semicolon')
  await sleep(120)
  await pressBare(';', 'Semicolon')
  await sleep(400)
  const o = await overlay()
  ok(o.there, '没找到时浮层该留着 —— 关掉的话用户只会看到"按了没反应"')
  ok(o.miss, '.avy__miss 该出现')
})

await check('A8', 'Esc 退出', async () => {
  await pressEsc()
  await sleep(400)
  const o = await overlay()
  ok(!o.there, 'Esc 之后 .avy 该消失')
})

await check('A9', '再按一次 ⌘J 收起(toggle)', async () => {
  await pressAvy()
  await sleep(400)
  ok((await overlay()).there, '第一记该弹出来')
  await pressAvy()
  await sleep(400)
  ok(!(await overlay()).there, '第二记该收起来')
})

await check('A10', '前缀路径 ⌥M j j 与直接键同一个结果', async () => {
  await pressLeader()
  await sleep(400)
  await pressBare('j', 'KeyJ')
  await sleep(250)
  await pressBare('j', 'KeyJ')
  await sleep(500)
  const o = await overlay()
  ok(o.there, '⌥M j j 该弹出 .avy')
  await pressEsc()
  await sleep(300)
})

// ── A11:这个功能最容易坏的地方 ────────────────────────────────────────────────
// 浮层的 keydown 挂在 window 的 capture 阶段并 preventDefault。少了这一层,触发时
// 焦点若正在输入框里,那两个字符会**直接打进用户正在写的那句话**。
//
// ⚠️ 这条**必须带反面对照**(A12),否则是假绿:「打了两个字符、输入框没变」也可能只是
//    因为这条注入路径压根打不进字去。第一版就栽在类似的地方 —— 用 `el.value = …` 设基线,
//    而 textarea 是 React 受控组件,下一次重渲染就把它冲回空串了。基线要走真实输入。
const composerValue = () => api(M.page, () => document.querySelector('.chat__input[data-active="true"]')?.value ?? null)

await check('A11', '★ 焦点在输入框里时,那两个字符不许漏进去', async () => {
  // fill 走真实的 input 事件,React 状态真的会变(受控组件的唯一正确设法)。
  await M.page.fill('.chat__input[data-active="true"]', 'abc')
  await sleep(200)
  eq(await composerValue(), 'abc', '基线')
  await pressAvy()
  await sleep(400)
  ok((await overlay()).there, '浮层该弹出来')
  // 这两记走 page.keyboard 而不是 sendInputEvent:浮层的监听在渲染层 window 上,这条路
  // 到得了;而 Playwright 保证它**能**打进有焦点的输入框 —— 正是 A12 要对照的那件事。
  await M.page.keyboard.type('zb')
  await sleep(400)
  eq(await composerValue(), 'abc', '输入框的内容一个字都不该变')
})

await check('A12', '反面对照:同一条路,没有浮层时那些字符**真的**打得进去', async () => {
  await pressEsc()
  await sleep(400)
  ok(!(await overlay()).there, '浮层该已经关了')
  await api(M.page, () => document.querySelector('.chat__input[data-active="true"]')?.focus())
  await sleep(150)
  await M.page.keyboard.type('z')
  await sleep(300)
  // 打得进去 ⇒ A11 的"没变"才是浮层拦下来的功劳,而不是这条路本来就打不进字。
  eq(await composerValue(), 'abcz', '没有浮层挡着时,这一记该进输入框')
})

// ── A13:候选超过 9 个时的多位标签 ────────────────────────────────────────────
// 界面上自然凑不出 9 个以上都命中同两个字符的元素,所以这条**自己造靶子** ——
// 往 body 上钉 12 个含「周报」的按钮,让 zb 的候选一定溢出 home row。造靶子只影响
// DOM 里多几个可聚焦元素,浮层收集 / 发标签 / 逐位收窄这三段跑的都是真代码。
await check('A13', '★ 候选超过 9 个 → 排在后面的标签变两位,一位一位地打', async () => {
  // ⚠️ 先把待办那一层收掉(Esc,走 useCancelable 的 PANEL 档)。2026-08-18(G 组)待办从
  //    右侧面板搬成**铺满主区**的一层,于是它的卡片正好铺在诱饵按钮那片坐标上 ——
  //    `elementFromPoint` 问到的"这个标签压着谁"就开始张冠李戴:标签落在诱饵上、真正的
  //    目标却是底下那条真待办,最后焦点跳到「交周报」而不是「周报诱饵8」。
  //    收掉它比把诱饵挪开更稳:诱饵的坐标是写死的,待办那层的布局以后还会变。
  await pressEsc()
  // `state: 'attached'`:收起态是**看不见的元素**(它一直挂在 DOM 上,只是加了 is-hidden),
  // 默认的 `visible` 永远等不到。
  await M.page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached', timeout: 5_000 })
  await sleep(300)
  await api(M.page, () => {
    const box = document.createElement('div')
    box.id = 'avy-probe-decoys'
    for (let i = 0; i < 12; i++) {
      const b = document.createElement('button')
      b.textContent = `周报诱饵${i}`
      b.style.cssText = `position:fixed;z-index:2147483000;width:96px;height:22px;left:${
        16 + (i % 4) * 120
      }px;top:${80 + Math.floor(i / 4) * 34}px;`
      box.appendChild(b)
    }
    document.body.appendChild(box)
  })
  await sleep(200)
  await pressAvy()
  await sleep(400)
  await typeChars('zb')
  await sleep(400)

  const all = await tagsUnder()
  ok(all.length > 9, `候选该溢出 home row(实际 ${all.length} 个标签)`)
  const labels = all.map((t) => t.label)
  eq(prefixes(labels), [], `没有一个标签该是别人的前缀(实际 ${JSON.stringify(labels)})`)
  ok(labels[0].length < labels.at(-1).length, `排在前面的该拿短标签(实际 ${JSON.stringify(labels)})`)
  const o = await overlay()
  ok(!/没编号/.test(o.hint), `十几个编得过来,不该报"没编号"(提示条:${o.hint})`)

  // 挑一个压在诱饵上的两位标签,一位一位地打。
  const pick = all.find((t) => t.label.length === 2 && t.under?.includes('周报诱饵'))
  ok(pick, `该有两位标签压在诱饵按钮上,实际:${JSON.stringify(all)}`)
  const want = pick.under

  await typeChars(pick.label[0])
  await sleep(300)
  const narrowed = await tagsUnder()
  ok(narrowed.length < all.length, `打完第一位该只剩这一段(${all.length} → ${narrowed.length})`)
  ok(
    narrowed.every((t) => t.label.startsWith(pick.label[0])),
    `留下的标签该都以「${pick.label[0]}」开头(实际 ${JSON.stringify(narrowed.map((t) => t.label))})`
  )
  eq(narrowed.find((t) => t.under === want)?.done, pick.label[0], '已经打掉的那一位该暗显出来')

  await typeChars(pick.label[1])
  await sleep(400)
  ok(!(await overlay()).there, '打满两位该跳走、浮层消失')
  const f = await focused()
  eq(f?.text, want, `焦点该落在那个诱饵上(实际 ${JSON.stringify(f)})`)

  await api(M.page, () => document.getElementById('avy-probe-decoys')?.remove())
})

// ── A14:正文里的字 ──────────────────────────────────────────────────────────
// 输入框的字不在 DOM 里,位置靠镜像量 —— 标签贴歪了单测看不出来(jsdom 不排版)。
await check('A14', '★ 输入框里的字也跳得到:标签贴在那个字上,光标落到它前面', async () => {
  await M.page.fill('.chat__input[data-active="true"]', '先写周报,再交周报')
  await api(M.page, () => document.querySelector('.chat__input[data-active="true"]')?.focus())
  await sleep(200)
  await pressAvy()
  await sleep(400)
  await M.page.keyboard.type('zb')
  await sleep(400)
  const inField = await api(M.page, () => {
    const box = document.querySelector('.chat__input[data-active="true"]').getBoundingClientRect()
    return [...document.querySelectorAll('.avy__tag')]
      .map((t) => ({ label: t.textContent.trim(), r: t.getBoundingClientRect() }))
      .filter(({ r }) => r.left >= box.left && r.right <= box.right + 20 && r.top >= box.top - 2 && r.top < box.bottom)
      .map(({ label, r }) => ({ label, left: Math.round(r.left), top: Math.round(r.top) }))
  })
  eq(inField.length, 2, `框里该贴两个标签(实际 ${JSON.stringify(inField)})`)
  eq(inField[0].top, inField[1].top, '同一行的两处该一样高')
  ok(inField[1].left - inField[0].left > 30, `两处隔着五个字(实际 ${JSON.stringify(inField)})`)
  await M.page.keyboard.type(inField[1].label)
  await sleep(400)
  const at = await api(M.page, () => {
    const el = document.querySelector('.chat__input[data-active="true"]')
    return { focused: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd }
  })
  eq(at, { focused: true, start: 7, end: 7 }, '光标该落在第二个「周报」前面')
})

// ⚠️ close 必须在 report 之前,而且不能漏(理由见 whichkey-probe.mjs 末尾那段:
// 漏了的话统计照样打印出来,然后 node 永不退出 —— 在 CI 里表现成"跑着跑着挂死了")。
await M.app.close()
process.exit(report() ? 0 : 1)
