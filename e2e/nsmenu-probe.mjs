// 「真键盘链」探针 —— 被测的那几记键一律**不用 sendInputEvent**。
//
// 为什么非要单开一支:其余所有探针发键都走 `webContents.sendInputEvent`(CDP 那条也一样),
// 那是**注进 Electron 内部**的合成事件 —— 它绕过了 macOS 键盘链最前面的一大截:
//
//   真机:  CGEvent → NSApplication sendEvent → **NSMenu performKeyEquivalent** → web contents
//   探针:                                                    ↑ 从这儿注入
//
// 于是「这一记键在到达我们的代码之前就被吃掉了」这一类失效,现成那几支**结构上就测不到**。
// 这支用 System Events 发真 CGEvent,把那一截补上。
//
// ★ 它第一次跑就抓到了一条查了三轮没查出来的东西:**⇧⌘W 在 Electron 里根本收不到** ——
//   主进程 before-input-event 空、渲染层 keydown 空、`close` 事件不触发,摘掉整个应用菜单
//   之后照样收不到。而在此之前,「关窗搬到 before-input-event」那次改动是**全绿**通过的
//   (close-window-probe 9/9),因为那一支用 sendInputEvent,量不到这一截。
//   ⇒ 教训:一条断言绿,只说明它量到的那一段是对的。缺的那一段不会自己举手。
//
// 三段:N0–N5 关窗和前缀键;N6–N8 系统菜单或 mac 自己也认的那几记,各走一步还是各撤一次;
// N9 问键时那几记危险的只给说明。⌘Q 在最后一条 —— 它失败的样子就是应用没了。
// 被测的那一记才用真键,摆光标、放 mark、报数字这些布景走合成键:它们自己有别的探针管。
//
// ⚠️ 代价:它要求窗口**真的在前台**(SELENA_E2E_FOREGROUND=1),会抢一次焦点,而且依赖
//    「辅助功能」权限。所以它不进 `npm run e2e` 那一串,是手动跑的诊断探针。发键前的闸、
//    输入源和剪贴板的存还见 realkeys.mjs。
// ⚠️ 全程切在 ABC 上:这支量的是菜单那一截,输入法那一截归 ime-keys-probe。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/nsmenu-probe.mjs
// 在 Linux 上排练脚本本身:SELENA_E2E_REHEARSE=1 SELENA_E2E_XVFB=1 xvfb-run -a node e2e/nsmenu-probe.mjs

process.env.SELENA_E2E_FOREGROUND = '1'

import { writeFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, clickPanelToggle, report, ok, eq, skip, sleep, until, macOnly } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'
import { ABC, openStage, REHEARSE } from './realkeys.mjs'

// 这支**整个存在的理由**就是那截 macOS 键盘链(CGEvent → NSApplication → NSMenu),
// 而它是靠 osascript / System Events 发真事件量到的。Linux 上既没有 NSMenu 也没有
// System Events —— 搬不动,也没有对应的东西可搬。2026-08-31 在 colima VM 里实测 1/7。
if (!REHEARSE) macOnly('靠 osascript / System Events 发真 CGEvent 去量 NSMenu 那一截键盘链 —— Linux 上没有这层')

/** 应用内那句「关掉整扇窗口?」(renderer/overlays.tsx 的 CloseConfirm)。 */
const CONFIRM = '[data-close-confirm]'
const CONFIRM_CANCEL = '[data-close-confirm-cancel]'
const MAGIT = '.magit-overlay__panel'
const WHICHKEY = '.whichkey'

group('真键盘链(CGEvent):⌥⌘W、⌥M g s、撤销菜单、mac 自己认的 ⌃ 键、问键')

const stage = await openStage({ seconds: 150, cap: 280, report })
stage.source?.select(ABC)

const G = gitProject()
for (const id of ['N6', 'N7']) writeFileSync(join(G.dir, `undo-${id}.ts`), 'const a = 1\n')
const log = Array.from({ length: 160 }, (_, i) => ({ id: i + 1, kind: i % 8 ? 'assistant' : 'user', text: `第 ${i} 段,垫高对话用。` }))
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log }],
      activeTabId: 't1'
    }
  }
})
// Monaco 认 ⌘ 还是 Ctrl 看的是 UA。排练时要它也按 mac 来。
if (REHEARSE) await M.page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: navigator.userAgent.replace('X11; Linux', 'Macintosh; Intel') }))
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pG'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(600)

const kb = await stage.keyboard(M)

/** Electron 眼里此刻有没有 key window —— 菜单 role 能不能执行全看它。 */
const focusedWin = () => M.app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id ?? null)

/** 此刻屏幕上有什么 + 还剩几扇窗。窗口没了的话 page 已经废了,单独兜住。 */
const shot = async () => {
  const wins = await M.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  let dom = { confirm: false, magit: false, whichkey: false, editor: false }
  try {
    dom = await M.page.evaluate(
      ([c, m, w]) => ({
        confirm: !!document.querySelector(c),
        magit: !!document.querySelector(m),
        whichkey: !!document.querySelector(w),
        editor: !!document.querySelector('.editor')
      }),
      [CONFIRM, MAGIT, WHICHKEY]
    )
  } catch {
    /* 窗口已经没了 —— dom 保持全 false,由 wins 说话 */
  }
  return { wins, ...dom }
}

await check('N0', '起手:一扇窗、没有确认框、没有 magit', async () => {
  const s = await shot()
  console.log(`   起手: ${JSON.stringify(s)}`)
  eq(s.wins, 1, '该有一扇窗')
  ok(!s.confirm, '没有确认框')
})

// ── 旁路记录:主进程到底收没收到这一记 ──────────────────────────────────────────
// 只监听不干预(主进程自己那个监听照跑)。它回答的是整支探针最要命的那个问题:
// 「⇧⌘W 是被 routeShortcut 处理错了,还是**压根没走到** before-input-event」。
await M.app.evaluate(({ BrowserWindow }) => {
  globalThis.__keys = []
  const wc = BrowserWindow.getAllWindows()[0].webContents
  wc.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return
    globalThis.__keys.push(
      `${input.meta ? 'M-' : ''}${input.control ? 'C-' : ''}${input.alt ? 'A-' : ''}${input.shift ? 'S-' : ''}${input.code}`
    )
  })
})
const keysSeen = () => M.app.evaluate(() => globalThis.__keys.splice(0))

// ⚠️ **对照组先行。** 没有它,「⇧⌘W 什么都没发生」有两种同形的解释:一是它真的被谁吞了,
//    二是 osascript 压根发不出带 ⌘ 的组合键。⌘P(快速打开)不占任何菜单项,它到得了
//    before-input-event 就说明发键这条路本身是通的 —— 那时 ⇧⌘W 的静默才算得上证据。
await check('N0b', '对照组:真 ⌘P 到得了主进程(证明 ⌘ 组合发得出去)', async () => {
  await keysSeen()
  await kb.press('meta+p')
  const seen = await keysSeen()
  console.log(`   ⌘P 之后主进程收到: ${JSON.stringify(seen)}`)
  ok(seen.some((k) => k.includes('KeyP')), `主进程该收到这一记 ⌘P(实际 ${JSON.stringify(seen)})`)
  await M.page.keyboard.press('Escape')
  await sleep(300)
})

// ★★ 这一条是整支探针存在的理由。2026-08-17 之前关窗在 ⇧⌘W,而**那一记键在 Electron 里
//    根本收不到**:主进程 before-input-event 空、渲染层 keydown 空、`close` 事件不触发,
//    连 `setApplicationMenu(null)` 摘掉整个应用菜单之后照样收不到(Chromium 的 reserved
//    表里 ⇧⌘W = Close Window)。同一轮里 ⌘P/⌘M/⌥M/⌘W/⇧⌘T/⌥⌘W/⌃⌘W 全部收得到 ——
//    ⇧⌘T 那条是双修饰键的对照组,排除了"osascript 发不出双修饰键"这种解释。
//    于是关窗换到了 ⌥⌘W。**这一条红了,先怀疑键位又被换回了某个 reserved 组合。**
await check('N1', '★★ 真 ⌥⌘W ⇒ 弹确认框,而且**窗口还在**', async () => {
  console.log(`   发键前 getFocusedWindow(): ${JSON.stringify(await focusedWin())}`)
  await kb.press('meta+alt+w', { danger: true })
  await sleep(800)
  const s = await shot()
  console.log(`   ⌥⌘W 之后: ${JSON.stringify(s)}`)
  console.log(`   主进程收到的键: ${JSON.stringify(await keysSeen())}`)
  // 两条断言分工不同:窗口还在 = 守卫拦住了 close;框在 = 拦住之后真的问出了口。
  // 只验后者会漏掉「框弹了但窗口也关了」,只验前者会漏掉「拦住了却没问,窗口关不掉」。
  eq(s.wins, 1, '窗口不该被关掉 —— close 守卫要先问一句')
  ok(s.confirm, '应用内那句「关掉整扇窗口?」该出现')
})

await check('N2', '点「取消」⇒ 框收走,窗口留着', async () => {
  await M.page.click(CONFIRM_CANCEL)
  await sleep(600)
  const s = await shot()
  eq(s.wins, 1, '取消之后窗口当然还在')
  ok(!s.confirm, '框该收走了')
})

await check('N3', '再按一次 ⇒ 还能弹(不是一次性的)', async () => {
  await kb.press('meta+alt+w', { danger: true })
  await sleep(800)
  const s = await shot()
  eq(s.wins, 1, '窗口还在')
  ok(s.confirm, '框该再出来一次')
  await M.page.click(CONFIRM_CANCEL)
  await sleep(400)
})

await check('N4', '真 ⌥M ⇒ which-key 出来(前缀键在真键盘链上也活着)', async () => {
  await kb.press('alt+m')
  await sleep(400)
  const s = await shot()
  console.log(`   ⌥M 之后: ${JSON.stringify(s)}`)
  ok(s.whichkey, 'which-key 面板该出来 —— 没出来说明 ⌥M 在真机上被谁抢走了')
})

await check('N5', '★★ 真 ⌥M g s ⇒ magit 弹出来', async () => {
  await kb.press('g')
  await kb.press('s')
  await sleep(1800)
  const s = await shot()
  console.log(`   g s 之后: ${JSON.stringify(s)}`)
  // magit 是 App 根上独立的一层,右侧面板不该被它顺手带开(magit-leader-probe 的 L3 同一条)。
  ok(!s.editor, '右侧面板不该被顺手打开')
  ok(s.magit, `magit 那一层该弹出来(此刻 whichkey=${s.whichkey})`)
})

// ── 布景 ────────────────────────────────────────────────────────────────────

await kb.synth('q') // magit
await M.page.waitForSelector(MAGIT, { state: 'detached' })

const page = M.page
const COMPOSER = '.chat__input[data-active="true"]'
const PAD = '.scratch__ta'
const ONE = '#probe-in'
const PW = '#probe-pw'
await page.evaluate(() =>
  document.body.insertAdjacentHTML(
    'beforeend',
    '<div style="position:fixed;top:60px;left:0;z-index:9999"><input id="probe-in" style="width:420px"><input id="probe-pw" type="password"></div>'
  )
)
/** 换一段内容(外部写值,撤销历史从这儿重新开始),光标摆好。 */
const reset = async (sel, text = '', caret = text.length) => {
  await page.evaluate(
    ([s, t, c]) => {
      const el = document.querySelector(s)
      Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set.call(el, t)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.focus()
      el.setSelectionRange(c, c)
    },
    [sel, text, caret]
  )
  await sleep(120)
  await put(sel, caret) // React 提交时会把光标冲到末尾
}
const put = (sel, at) => page.evaluate(([s, a]) => document.querySelector(s).setSelectionRange(a, a), [sel, at])
const value = (sel) => page.evaluate((s) => document.querySelector(s).value, sel)
/** 选中的那一段 [起, 止];没选就是光标,两个数一样。 */
const span = (sel) => page.evaluate((s) => ((el) => [el.selectionStart, el.selectionEnd])(document.querySelector(s)), sel)
const caret = async (sel) => (await span(sel))[0]

const padUp = async () => {
  if (await page.locator(PAD).count()) return
  for (const k of ['alt+m', 'b', 's']) {
    await kb.synth(k)
    await sleep(250)
  }
  await page.waitForSelector(PAD)
  await sleep(300)
}
const padDown = async () => {
  await reset(PAD)
  await kb.synth('escape')
  await page.waitForSelector(PAD, { state: 'detached' })
}

// ── ⌘Z / ⌘⇧Z 与菜单 ──────────────────────────────────────────────────────────
//
// 页面先看到 ⌘Z,没人接才轮到菜单;菜单那一项点了走 IPC。要量的是两头会不会各撤一次 ——
// 所以先造出两步历史,撤一步、两步的样子各不相同,多一步少一步都看得出来。

/** 四处各造两步历史:`steps` 是一步步撤回去时该看到的样子,第一格是起点。 */
const PLACES = [
  ...[['输入框', COMPOSER], ['草稿纸', PAD]].map(([name, sel]) => ({
    name,
    open: sel === PAD ? padUp : undefined,
    close: sel === PAD ? padDown : undefined,
    async make() {
      await reset(sel)
      await page.keyboard.type('alpha beta')
      await put(sel, 5)
      await kb.synth('ctrl+k')
      await page.keyboard.type('XY')
    },
    read: () => value(sel),
    steps: ['alphaXY', 'alpha', 'alpha beta']
  })),
  {
    name: '代码编辑器',
    async open(id) {
      if (!(await page.locator('.pane--preview').count())) await clickPanelToggle(page, '展开预览')
      await page.click(`.ftree__row:has-text("undo-${id}.ts")`)
      await page.waitForSelector(`.editor__monaco[data-doc-path$="undo-${id}.ts"] .monaco-editor .view-line`, { timeout: 20_000 })
      await sleep(800)
      await page.locator('.editor__monaco .view-line').first().click()
    },
    async make() {
      await kb.synth('alt+shift+,')
      await kb.synth('ctrl+k')
      await page.keyboard.type('x')
    },
    read: () => page.evaluate(() => document.querySelector('.editor__monaco .view-line').textContent.replaceAll('\u00a0', ' ').trim()),
    steps: ['x', '', 'const a = 1']
  },
  {
    // 密码框的历史归浏览器管。打完两个字挪一下光标再打,它才算两步。
    name: '密码框',
    native: true,
    async make() {
      await reset(PW)
      await page.keyboard.type('ab')
      await put(PW, 1)
      await page.keyboard.type('cd')
    },
    read: () => value(PW),
    steps: ['acdb', 'ab', '']
  }
]
const WAYS = {
  N6: { name: '真 ⌘Z / ⌘⇧Z', undo: () => kb.press('meta+z'), redo: () => kb.press('meta+shift+z') },
  N7: { name: '点菜单栏 Edit → Undo / Redo', undo: () => kb.menu('Edit', 'Undo'), redo: () => kb.menu('Edit', 'Redo') }
}
for (const [id, way] of Object.entries(WAYS))
  for (const p of PLACES) {
    const name = `★ ${p.name} · ${way.name}:一次只走一步`
    // 密码框的 ⌘Z 页面不接,落到系统菜单上;排练没有菜单。
    if (REHEARSE && id === 'N6' && p.native) {
      skip(id, name, '排练没有系统菜单')
      continue
    }
    await check(id, name, async () => {
      await p.open?.(id)
      try {
        await p.make()
        await sleep(100) // 代码编辑器下一帧才画
        const seen = [await p.read()]
        for (const cmd of ['undo', 'undo', 'redo', 'redo']) {
          await way[cmd]()
          seen.push(await p.read())
        }
        const [a, b, c] = p.steps
        eq(seen, [a, b, c, b, a], '做完 → 撤 → 撤 → 重做 → 重做')
      } finally {
        await p.close?.()
      }
    })
  }

// ── mac 自己认的 ⌃ 键 ───────────────────────────────────────────────────────
//
// 平时 ⌃F ⌃B ⌃N ⌃P ⌃A ⌃E 在文本框里不归 Selena:mac 自己就认,Selena 再走一遍就是两步,都不走
// 就是零步。放着 mark(⌃⎵)或报了数字(⌃U)时反过来归 Selena,mac 那一步得拦住。

/** 排练没有 mac,用效果相同的键顶上 —— 验的是下面怎么读光标,不是谁在走。 */
const STAND_IN = { 'ctrl+f': 'arrowright', 'ctrl+b': 'arrowleft', 'ctrl+n': 'arrowdown', 'ctrl+p': 'arrowup', 'ctrl+a': 'home', 'ctrl+e': 'end' }
const native = (sig) => kb.press(REHEARSE ? STAND_IN[sig] : sig)

/** 光标此刻在屏幕上的第几行(软折的也算一行)。照着框的字体和宽度另排一份,量光标前后那个字落在哪。 */
const row = (sel) =>
  page.evaluate((s) => {
    const el = document.querySelector(s)
    const cs = getComputedStyle(el)
    const box = document.createElement('div')
    for (const k of ['font', 'letterSpacing', 'wordSpacing', 'lineHeight', 'tabSize', 'textIndent', 'wordBreak', 'overflowWrap', 'lineBreak']) box.style[k] = cs[k]
    Object.assign(box.style, { position: 'fixed', top: 0, left: 0, visibility: 'hidden', whiteSpace: 'pre-wrap', width: `${el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)}px` })
    box.textContent = 'x'
    document.body.append(box)
    const line = box.getBoundingClientRect().height
    box.textContent = `${el.value}\u200b`
    const at = el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd
    const r = document.createRange()
    r.setStart(box.firstChild, at)
    r.setEnd(box.firstChild, at + 1)
    const y = r.getBoundingClientRect().top - box.getBoundingClientRect().top
    const n = Math.round(y / line)
    box.remove()
    return n
  }, sel)

const FAMILY = '👨‍👩‍👧'
/** 一家三口那个 emoji 占 8 个位置,该一步跨过去。后面垫到软折好几行,再跟一行短的。 */
const LEAD = `ab${FAMILY}cd `
const LONG = `${LEAD}${'word '.repeat(80)}`.trimEnd()
const LAST = '\nlast line'
const FIELDS = [
  { name: '输入框', sel: COMPOSER, many: true },
  { name: '草稿纸', sel: PAD, many: true, open: padUp, close: padDown },
  { name: '单行框', sel: ONE }
]
const E = 2 + FAMILY.length // emoji 后面那个位置

for (const { name, sel, many, open, close } of FIELDS) {
  const text = many ? LONG + LAST : LEAD + 'tail'
  await open?.()
  const at = (n) => reset(sel, text, n)

  await check('N8', `★ ${name}:真 ⌃F ⌃B 一次一个字,拼接的 emoji 算一个`, async () => {
    await at(0)
    const seen = []
    for (const k of ['f', 'f', 'f', 'f', 'b', 'b', 'b', 'b']) {
      await native(`ctrl+${k}`)
      seen.push(await caret(sel))
    }
    eq(seen, [1, 2, E, E + 1, E, 2, 1, 0], '光标')
  })

  if (many)
    await check('N8', `★ ${name}:真 ⌃N ⌃P 一次一行,软折的也算`, async () => {
      await at(2)
      const seen = [await row(sel)]
      for (const k of ['n', 'n', 'p', 'n', 'p', 'p']) {
        await native(`ctrl+${k}`)
        seen.push(await row(sel))
      }
      eq(seen, [0, 1, 2, 1, 2, 1, 0], '第几行')
    })
  // 单行框的 ⌃N ⌃P Selena 不碰:很多单行框拿它们选候选。

  await check('N8', `★ ${name}:真 ⌃A ⌃E 到这一行的头和尾`, async () => {
    // 多行的框停在最后那一行短的上:软折的那段,mac 走到整段的头尾,别的平台走到屏幕上这一行的。
    const start = many ? LONG.length + 1 : 0
    await at(start + 3)
    await native('ctrl+a')
    eq(await caret(sel), start, '⌃A')
    await native('ctrl+e')
    eq(await caret(sel), text.length, '⌃E')
  })

  await check('N8', `★ ${name}:真 ⌃D ⌃T ⌃K ⌃Y 只做一次,⌃H 一个字都不删`, async () => {
    const line = 'abcdef gh'
    const run = async (sig, from, wait) => {
      await reset(sel, line, from)
      await kb.press(sig, { sure: true, ...(wait && { wait }) })
      return value(sel)
    }
    eq(await run('ctrl+d', 1), 'acdef gh', '⌃D')
    eq(await run('ctrl+t', 2), 'acbdef gh', '⌃T')
    eq(await run('ctrl+k', 6), 'abcdef', '⌃K')
    eq(await run('ctrl+y', 0, 600), ` gh${line}`, '⌃Y 粘的是刚剪的那段')
    eq(await run('ctrl+h', 3, 1100), line, '⌃H')
    ok(await page.locator(WHICHKEY).count(), '⌃H 之后该有提示面板')
    await kb.synth('escape')
    await sleep(250)
    eq(await value(sel), line, '取消之后')
  })

  // 单行框不接 ⌃U 和 ⌃⎵。
  if (!many) continue

  await check('N8', `★ ${name}:报了数字的 ⌃F ⌃B 走五步(⌃U 5),⌃N ⌃P 走两行(⌃U 2)`, async () => {
    const times = async (n, sig) => {
      await kb.synth('ctrl+u')
      await kb.synth(String(n))
      await kb.press(sig, { sure: true })
    }
    await at(E)
    await times(5, 'ctrl+f')
    eq(await caret(sel), E + 5, '⌃U 5 ⌃F')
    await times(5, 'ctrl+b')
    eq(await caret(sel), E, '⌃U 5 ⌃B')
    await times(2, 'ctrl+n')
    eq(await row(sel), 2, '⌃U 2 ⌃N')
    await times(2, 'ctrl+p')
    eq(await row(sel), 0, '⌃U 2 ⌃P')
    eq(await value(sel), text, '数字没打进正文')
  })

  await check('N8', `★ ${name}:放了 mark(⌃⎵)再走,选中的正好是走过的那段`, async () => {
    // 两行一样:⌃N 按屏幕上的横坐标找落点,字不一样宽就差一格。
    await reset(sel, 'abcdef\nabcdef', 2)
    await kb.synth('ctrl+space')
    const seen = []
    for (const k of ['f', 'b', 'f', 'n', 'p', 'e', 'a']) {
      await kb.press(`ctrl+${k}`, { sure: true })
      seen.push((await span(sel)).join('-'))
    }
    eq(seen, ['2-3', '2-2', '2-3', '2-10', '2-3', '2-6', '0-2'], '选中的范围')
    await kb.synth('ctrl+g')
  })
  await close?.()
}

await check('N8', '★ 输入框:真 ⌃V 只翻一屏对话,光标不动', async () => {
  await reset(COMPOSER, 'abc', 1)
  const body = page.locator('.chat__body', { has: page.locator('.chat__log[data-focus-region="chat"]') })
  const top = () => body.evaluate((el) => [el.scrollTop, el.clientHeight])
  await body.evaluate((el) => void (el.scrollTop = 0))
  await sleep(300)
  const [from, page1] = await top()
  await kb.press('ctrl+v', { sure: true, wait: 900 })
  const moved = (await top())[0] - from
  ok(moved > page1 * 0.4 && moved <= page1, `该翻一屏以内(一屏 ${page1},实际走了 ${moved})`)
  eq(await span(COMPOSER), [1, 1], '光标')
})

// ── 问键 ────────────────────────────────────────────────────────────────────
//
// ⌥M h k 之后按的那一记只问不做。⌘W ⌘C ⌘H ⌘Q 都挂在系统菜单上,页面和主进程拦晚一步就真执行了。

const state = () =>
  M.app.evaluate(async ({ app, BrowserWindow, clipboard }) => ({
    windows: BrowserWindow.getAllWindows().map((w) => w.isVisible() && !w.isMinimized()),
    hidden: app.isHidden?.() ?? false,
    clipboard: await clipboard.readText()
  }))
const tabs = () => page.locator('.pane--chat .tabbar .tab').count()
const ask = async (sig) => {
  await M.app.evaluate(({ clipboard }) => clipboard.writeText('别动我'))
  await reset(COMPOSER, 'selected')
  await page.evaluate((s) => document.querySelector(s).select(), COMPOSER)
  for (const k of ['alt+m', 'h', 'k']) {
    await kb.synth(k)
    await sleep(250)
  }
  await page.waitForSelector('.descr__prompt')
  const before = await tabs()
  await kb.press(sig, { danger: true, wait: 600 })
  const s = await state()
  eq(s, { windows: [true], hidden: false, clipboard: '别动我' }, '窗口在、没藏、剪贴板没动')
  eq(await tabs(), before, '标签一个没少')
  const said = await until(() => page.evaluate(() => document.querySelector('.descr__title')?.textContent), { label: '说明卡' })
  console.log(`   ${sig}:「${said}」`)
  // Esc 先放掉选中的字,再收说明卡。
  await put(COMPOSER, 0)
  await kb.synth('escape')
  await page.waitForSelector('.descr__title', { state: 'detached' })
}
await check('N9', '★ 问键时按真 ⌘W:只给说明,标签没关', () => ask('meta+w'))
await check('N9', '★ 问键时按真 ⌘C:只给说明,没有复制', () => ask('meta+c'))
await check('N9', '★ 问键时按真 ⌘H:只给说明,窗口没藏', () => ask('meta+h'))
// 失败的样子是应用退出,所以它是最后一条。
await check('N9', '★ 问键时按真 ⌘Q:只给说明,应用还在', () => ask('meta+q'))

await stage.close()
process.exit(report() ? 0 : 1)
