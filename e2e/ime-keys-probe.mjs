// 开着中文输入法时,前缀键和「等着你按下一记」的那些键还好不好使;拼音打到一半按的键是不是全归输入法。
//
// 为什么非要真键:macOS 的输入法在 NSView 那一层就把按键收走了,早过主进程的 before-input-event。
// sendInputEvent 和 CDP 都从它后面注进去,于是「前缀键后面那个字母变成了拼音」在别的探针里
// 结构上就测不到。Selena 的对策是等着下一记的那段时间把输入法摘掉(renderer/leader-ime.ts),
// 摘没摘干净,只有开着真输入法、发真 CGEvent 才知道。
//
// ⚠️ **先校准**:真按 n、i,这一处得真的开始组字。不组字(输入法停在英文状态、没启用)的话,后面每条
//    都会绿,而那是假绿 —— 一个能组字的输入法都找不到就整支报「没验成」,非零退出。
// ⚠️ 看的是两样:正文一个字没多;从按第一记到收尾没有开始过组字。只看正文会漏:候选框弹出来、
//    那一记白按了,正文也可以是干净的。
// ⚠️ 要选字的那几条(I6–I9)不写死选出来的是哪个字:那由他的词库定。认的是「不是字母」,位置和前后的字一个不差。
// ⚠️ 要选字的音一律 z 开头。鼠须管里拼音途中的 ⌃K 是「删掉这个候选的用户词频」,会真的改他攒的词库;而他用的
//    五笔拼音混输写明 z 开头的码不用用户词库(disable_user_dict_for_patterns),候选只从拼音表里来。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/ime-keys-probe.mjs
// 在 Linux 上排练脚本本身:SELENA_E2E_REHEARSE=1 SELENA_E2E_XVFB=1 xvfb-run -a node e2e/ime-keys-probe.mjs

process.env.SELENA_E2E_FOREGROUND = '1'

import { writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, clickPanelToggle, eq, group, launchApp, macOnly, ok, report, skip, sleep, until } from './harness.mjs'
import { openStage, parseKey, REHEARSE } from './realkeys.mjs'
import { defaultSeed, gitProject, tasks } from './seeds.mjs'

if (!REHEARSE) macOnly('量的是 macOS 输入法有没有在前缀键后面把字母收走,要开着真输入法、发真 CGEvent —— Linux 上没有这层')

group('开着中文输入法:前缀键、⌘J、⌃U 5 ⌃N、逐个替换里的 y;拼音途中的 ⌃N ⌃K、录宏、切走窗口再回来')

const stage = await openStage({ seconds: 135, cap: 280, report })

// ⌘J 只找看得见的字,而输入框只有两行高,所以那两个字母放在第二行。
const LINES = (pair) => ['one', `two ${pair}`, 'three', 'four', 'five', 'six', 'seven', 'eight'].join('\n')
const G = gitProject()
/**
 * 三处各用两个自己独有的字母:⌘J 打完就直接跳,不用再挑。顶栏写着临时目录的路径,里面有一截是随机的,撞上的不用。
 * 都带 v:⌘J 也认拼音首字母,而没有哪个字的拼音以 v 开头。
 */
const PAIRS = [...'qxzwkj'].map((c) => `${c}v`).filter((two) => !G.dir.toLowerCase().includes(two))
writeFileSync(join(G.dir, 'ime.txt'), LINES(PAIRS[2]))
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    'tasks.json': tasks(),
    'selena-state.json': {
      version: 1,
      // 得有一条对话记录:空对话停在首页,那儿的在线资讯每次都不一样,⌘J 要跳的两个字母会撞上它。
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log: [{ kind: 'user', id: 'u1', text: 'hello' }] }],
      activeTabId: 't1'
    }
  }
})
const page = M.page
await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pG'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(600)
const kb = await stage.keyboard(M)

// ── 组字记录 ────────────────────────────────────────────────────────────────

await page.evaluate(() => {
  window.__ime = { started: 0, on: false }
  const start = () => {
    window.__ime.started++
    window.__ime.on = true
  }
  const end = () => (window.__ime.on = false)
  window.addEventListener('compositionstart', start, true)
  window.addEventListener('compositionend', end, true)
  // 代码编辑器的组字事件发在 EditContext 对象上,不经过 DOM。摘输入法的那段时间它可能是空的,
  // 所以焦点一到就挂,一个对象只挂一次。
  const heard = new WeakSet()
  const hear = () => {
    const c = document.activeElement?.editContext
    if (!c || heard.has(c)) return
    heard.add(c)
    c.addEventListener('compositionstart', start)
    c.addEventListener('compositionend', end)
  }
  window.addEventListener('focusin', hear)
  hear()
})
const ime = () => page.evaluate(() => ({ ...window.__ime }))

const cdp = await page.context().newCDPSession(page)

/**
 * 排练里的输入法。字母先当拼音递进去,收不收由 Blink 自己答:输入法摘着的框不收组字,那一记才落回普通的键 ——
 * 真机上就是这个次序。组字途中的键全归它,页面只看到一记 keyCode 229。
 *
 * 焦点不在能打字的地方时(代码编辑器里一处一处问的时候,焦点垫在一块 div 上)不递:真机上 Chromium 报的输入
 * 类型是 0,键不经过输入法;而调试协议不看这个,照样发一份组字事件,还没有结束的那一半。
 */
let spelling = ''
let candidate = 0
const typable = () => page.evaluate(() => ((el) => !!el.editContext || el.isContentEditable || el.matches('input, textarea'))(document.activeElement))
const compose = (text) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
const rehearsed = async (sig, { wait = 200 } = {}) => {
  const { key, code, mods } = parseKey(sig)
  const letter = /^[a-z]$/.test(sig)
  if (spelling) {
    const modifiers = mods.reduce((n, m) => n + { alt: 1, ctrl: 2, meta: 4, shift: 8 }[m], 0)
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, modifiers, windowsVirtualKeyCode: 229 })
    if (sig === 'arrowdown') candidate++
    else if (sig === 'space') {
      spelling = ''
      await cdp.send('Input.insertText', { text: ['在', '再'][candidate] })
    } else if (letter || sig === 'backspace') await compose((spelling = letter ? spelling + sig : spelling.slice(0, -1)))
  } else {
    const { started } = await ime()
    if (letter && (await typable())) await compose(sig)
    if ((await ime()).started > started) [spelling, candidate] = [sig, 0]
    else await kb.synth(sig)
  }
  await sleep(wait)
}
const press = REHEARSE ? rehearsed : kb.press
const type = async (keys) => {
  for (const k of keys) await press(k)
}

/** 真按 n、i,看这一处开没开始组字;看完退掉,退不干净的由调用方重摆正文。 */
const composes = async () => {
  const { started } = await ime()
  await type('ni')
  await sleep(300)
  const hit = (await ime()).started > started
  await dropComposition()
  return hit
}
/** 退掉没打完的拼音:用退格,不用 Esc —— 没在组字的时候 Esc 会把面板关掉。 */
const dropComposition = async () => {
  for (let i = 0; i < 9 && (await ime()).on; i++) await press('backspace')
}
/** 选中此刻高亮的那个候选,等它上屏。 */
const choose = async () => {
  await press('space')
  await until(async () => !(await ime()).on, { timeout: 3000, interval: 50, label: '选的字上屏' })
}

// ── 四处能打字的地方 ─────────────────────────────────────────────────────────

const COMPOSER = '.chat__input[data-active="true"]'
const PAD = '.scratch__ta'
const NOTE = '.tv-note .tv-mdx-body[contenteditable="true"]'
const steps = async (...sigs) => {
  for (const s of sigs) {
    await kb.synth(s)
    await sleep(250)
  }
}

/** 普通输入框:输入框、草稿纸。 */
const field = (name, sel, pair, open) => ({
  name,
  pair,
  text: LINES(pair),
  replaced: LINES('OK'),
  open,
  async reset() {
    await page.evaluate(
      ([s, t]) => {
        const el = document.querySelector(s)
        Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set.call(el, t)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.focus()
      },
      [sel, LINES(pair)]
    )
    await sleep(150)
    await page.evaluate((s) => {
      const el = document.querySelector(s)
      el.setSelectionRange(0, 0)
      el.scrollTop = 0
    }, sel)
  },
  read: () => page.evaluate((s) => document.querySelector(s).value, sel),
  line: () => page.evaluate((s) => ((el) => el.value.slice(0, el.selectionStart).split('\n').length)(document.querySelector(s)), sel)
})

const PLACES = [
  field('输入框', COMPOSER, PAIRS[0], async () => {}),
  field('草稿纸', PAD, PAIRS[1], async () => {
    await steps('alt+m', 'b', 's')
    await page.waitForSelector(PAD)
    await sleep(300)
  }),
  {
    name: '代码编辑器',
    pair: PAIRS[2],
    text: LINES(PAIRS[2]),
    replaced: LINES('OK'),
    async open() {
      await steps('escape') // 收起草稿纸
      await page.waitForSelector(PAD, { state: 'detached' })
      if (!(await page.locator('.pane--preview').count())) await clickPanelToggle(page, '展开预览')
      await page.click('.ftree__row:has-text("ime.txt")')
      await page.waitForSelector('.editor__monaco[data-doc-path$="ime.txt"] .monaco-editor .view-line', { timeout: 20_000 })
      await sleep(800)
      await page.locator('.editor__monaco .view-line').first().click()
    },
    async reset() {
      for (let i = 0; i < 6 && (await this.read()) !== this.text; i++) await steps('ctrl+/')
      eq(await this.read(), this.text, '布景:正文撤不回原样')
      await steps('alt+shift+,')
    },
    // 行在 DOM 里不按先后排,按画在哪儿排。
    read: () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.editor__monaco .view-line')]
          .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
          .map((l) => l.textContent.replaceAll('\u00a0', ' ').trimEnd())
          .join('\n')
      ),
    line: async () => Number(await page.locator('.editor__monaco .line-numbers.active-line-number').first().textContent())
  },
  {
    // 富文本:⌘J、⌃U 和逐个替换不在这儿量,只看前缀键后面那个字母。
    name: '待办备注',
    text: 'note',
    async open() {
      await M.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', { kind: 'tasks', taskId: 't-a' }))
      await page.waitForSelector('.tv-detail .tv-fields-toggle', { timeout: 15_000 })
      await page.locator(NOTE).click()
      await page.keyboard.type('note')
      await sleep(300)
    },
    reset: () => page.locator(NOTE).focus(),
    read: () => page.evaluate((s) => document.querySelector(s).textContent, NOTE)
  }
]

// ── 找一个真能组字的输入法 ──────────────────────────────────────────────────

/** 先试他现在用的,再试鼠须管,最后系统自带的拼音、五笔(没启用的临时打开,跑完关上)。 */
const CANDIDATES = ['im.rime.inputmethod.Squirrel.Hans', 'com.apple.inputmethod.SCIM.ITABC', 'com.apple.inputmethod.SCIM.WBX']
const pick = async () => {
  if (REHEARSE) return (await composes()) ? '排练:组字是 CDP 装出来的' : ''
  const from = stage.source.from
  for (const id of new Set([...(from.startsWith('com.apple.keylayout.') ? [] : [from]), ...CANDIDATES])) {
    try {
      stage.source.select(id)
    } catch (e) {
      console.log(`  · ${id}:切不过去(${String(e.stderr || e.message).trim().split('\n').at(-1)})`)
      continue
    }
    await sleep(400)
    await kb.refocus()
    await PLACES[0].reset()
    if (await composes()) return id
    console.log(`  · ${id}:按了 n、i 没有组字(停在英文状态?)`)
  }
  return ''
}
await PLACES[0].reset()
const using = await pick()
if (!using) await stage.abort('没验成:找不到一个按 n、i 会组字的输入法,后面每一条都不作数')
console.log(`  · 输入法:${using}`)

// ── 逐处验 ──────────────────────────────────────────────────────────────────

for (const p of PLACES) {
  await p.open()
  await p.reset()

  let calibrated = false
  await check('I0', `校准 · ${p.name}:真按 n、i,输入法真的开始组字`, async () => {
    calibrated = await composes()
    ok(calibrated, '没验成:这一处按 n、i 没有组字,下面几条不作数')
  })

  const test = (id, what, run) => {
    const name = `★ ${p.name}:${what}`
    return calibrated ? check(id, name, () => run().finally(dropComposition)) : skip(id, name, '没验成:这一处没校准上')
  }
  /** 按完之后:该发生的发生了,正文还是 `want`,全程没有组过字。 */
  const round = (id, what, run, want = p.text) =>
    test(id, what, async () => {
      await p.reset()
      const { started } = await ime()
      await run()
      await dropComposition()
      eq({ 正文: await p.read(), 组字: (await ime()).started - started }, { 正文: want, 组字: 0 }, '按完之后')
    })
  const helmUp = async () => {
    await page.waitForSelector('.helm', { timeout: 3000 }).catch(() => {})
    const title = await page.evaluate(() => document.querySelector('.helm')?.textContent.slice(0, 40) ?? '')
    await steps('escape')
    if (!title) await steps('ctrl+g') // 前缀还在等下一记的话,撤掉
    await page.waitForSelector('.helm', { state: 'detached' })
    ok(title, '搜索面板没有出来')
  }

  await round('I1', '⌥M b b 打开搜索面板', async () => {
    for (const k of ['alt+m', 'b', 'b']) await press(k, { wait: 300 })
    await helmUp()
  })
  await round('I2', '⌃X b 打开搜索面板', async () => {
    for (const k of ['ctrl+x', 'b']) await press(k, { wait: 300 })
    await helmUp()
  })
  if (!p.pair) continue

  await round('I3', '⌘J 再打两个字母,光标跳到那儿', async () => {
    for (const k of ['meta+j', ...p.pair]) await press(k, { wait: 300 })
    // 没直接跳 = 屏幕上不止一处,把写着这两个字母的都报出来。
    const left = await page.evaluate((two) => {
      const box = document.querySelector('.avy')
      if (!box) return ''
      const own = (el) => [...el.childNodes].map((n) => (n.nodeType === 3 ? n.data : '')).join('')
      const has = [...document.querySelectorAll('body *')].flatMap((el) => {
        const said = [el.value, own(el), el.title, el.getAttribute('aria-label')].find((t) => typeof t === 'string' && t.toLowerCase().includes(two))
        return said && !el.closest('.avy') ? [`${el.tagName.toLowerCase()}.${el.className}「${said}」`] : []
      })
      return [box.textContent, ...has].join('\n')
    }, p.pair)
    if (left) await steps('escape')
    eq({ 光标在第几行: await p.line(), 还等着: left }, { 光标在第几行: 2, 还等着: '' }, '跳完之后')
  })
  await round('I4', '⌃U 5 ⌃N 往下走五行,5 没打进正文', async () => {
    for (const k of ['ctrl+u', '5', 'ctrl+n']) await press(k, { wait: 250 })
    eq(await p.line(), 6, '光标在第几行')
  })
  await round(
    'I5',
    '逐个替换里按 y 就换掉',
    async () => {
      const asking = () => page.evaluate(() => !!document.querySelector('.echobar__note')?.textContent.includes('1/1'))
      const prompt = (says) => until(() => page.evaluate((s) => document.querySelector('.minibuf__prompt')?.textContent.includes(s), says), { label: `底栏问「${says}」` })
      await kb.synth('ctrl+alt+shift+5')
      await prompt('换掉什么')
      await page.keyboard.type(p.pair)
      await page.keyboard.press('Enter')
      await prompt('换成')
      await page.keyboard.type('OK')
      await page.keyboard.press('Enter')
      await until(asking, { label: '问第一处' })
      await press('y', { wait: 400 })
      if (await asking()) await steps('ctrl+g') // y 没到,还停在问那儿
    },
    p.replaced
  )
  if (p.name !== '代码编辑器') continue

  // ── 拼音打到一半 ──
  // 光标停在 on|e:后面有字可剪,下面有行可走。
  const start = async () => {
    await p.reset()
    await steps('ctrl+f', 'ctrl+f')
  }
  const [, BELOW] = /^one(\n.*)$/s.exec(p.text)
  /** 打进去的是哪几个字。别处动了一点,连实际的正文一起报。 */
  const landed = async () => {
    const text = await p.read()
    const word = /^on(\P{ASCII}+)e/u.exec(text)?.[1] ?? '〈选的字〉'
    eq(text, `on${word}e${BELOW}`, '选完字的正文')
    return word
  }
  /** 打 zi,途中按 `mid`,再选字。回选出来的字。 */
  const pickAfter = async (...mid) => {
    await start()
    await type(['z', 'i', ...mid])
    eq({ 还在选字: (await ime()).on, 光标在第几行: await p.line() }, { 还在选字: true, 光标在第几行: 1 }, `按完 ${['zi', ...mid].join('、')}、还没选字`)
    await choose()
    return landed()
  }
  // 「归输入法」拿 ↓ 验:它换得动候选。⌃N 只看正文 —— 他的鼠须管写着 ⌃N 当 ↓ 用,可候选横着排的时候
  // 按了也不换(2026-12-26 在输入框和代码编辑器里各按过一遍,一样)。
  await test('I6', '拼音打到一半按 ⌃N、↓:都归输入法(↓ 换了候选),光标不动,选的字落在原处', async () => {
    const [first, ctrlN, down] = [await pickAfter(), await pickAfter('ctrl+n'), await pickAfter('arrowdown')]
    console.log(`     不按选出「${first}」,按 ⌃N 选出「${ctrlN}」,按 ↓ 选出「${down}」`)
    ok(first !== down, `↓ 没有换候选:两回选出来的都是「${first}」`)
  })
  await test('I7', '按完 ⌃N 再按 ⌃K:光标后面的字一个不少,照样选字上屏', () => pickAfter('ctrl+n', 'ctrl+k'))

  await test('I8', '录一段打中文的宏(⌃X ( … ⌃X )),⌃X e 放一遍:多出来的正好是那几个字', async () => {
    const recording = () => page.evaluate(() => !!document.querySelector('.macrobar__dot'))
    const chord = async (...keys) => {
      for (const k of keys) await press(k, { wait: 300 })
    }
    await start()
    try {
      await chord('ctrl+x', 'shift+9')
      ok(await recording(), '⌃X ( 之后没有在录')
      // 打错一个字母再退掉:这一记退格要是录了进去,放的时候会吃掉前面的字。
      await type([...'zaijiam', 'backspace', 'n'])
      await choose()
      const word = await landed()
      await chord('ctrl+x', 'shift+0')
      ok(!(await recording()), '⌃X ) 之后还在录')
      await chord('ctrl+x', 'e')
      await sleep(500)
      eq(await p.read(), `on${word}${word}e${BELOW}`, `放完一遍(录的是「${word}」)`)
    } finally {
      if (await recording()) await steps('ctrl+x', 'shift+0')
      await steps('ctrl+g') // 停在「接着按 e」里
    }
  })
}

// ── 切走窗口再回来 ───────────────────────────────────────────────────────────
// 放在最后:切窗口出了岔子整支就停,别把前面的也赔进去。

{
  const [p] = PLACES
  await page.locator('.titlebar__tasks').click() // 收起待办页:它盖着输入框,⌘J 只认看得见的字
  await until(async () => !(await page.locator('.tasks-stage:not(.is-hidden)').count()), { label: '收起待办页' })
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
  await page.evaluate(() => {
    window.__focus = []
    for (const type of ['blur', 'focus']) window.addEventListener(type, () => window.__focus.push(type))
  })
  await check('I9', `★ ${p.name}:⌘J 开着时切去访达再回来,接着打的字母还是给 ⌘J 的;跳完照常打中文`, async () => {
    await p.reset()
    await press('meta+j', { wait: 300 })
    await page.waitForSelector('.avy')
    await page.evaluate(() => (window.__focus = []))
    await kb.away()
    const seen = await page.evaluate(() => window.__focus)
    ok(seen.includes('blur') && seen.at(-1) === 'focus', `没验成:页面该先失焦再得焦,实际收到 ${JSON.stringify(seen)}`)
    const { started } = await ime()
    const [a, b] = p.pair
    await press(a, { wait: 300 })
    const got = await page.evaluate(() => document.querySelector('.avy__hint .kbd')?.textContent ?? '')
    await press(b, { wait: 300 })
    eq(
      { '⌘J 收到的': got, 光标在第几行: await p.line(), 草稿: await p.read(), 组字: (await ime()).started - started },
      { '⌘J 收到的': a, 光标在第几行: 2, 草稿: p.text, 组字: 0 },
      '回来之后打两个字母'
    )
    await type('zi')
    await choose()
    const text = await p.read()
    const word = /two (\P{ASCII}+)/u.exec(text)?.[1] ?? '〈选的字〉'
    eq(text, p.text.replace(p.pair, word + p.pair), '跳完接着打中文')
  })
}

await stage.close()
process.exit(report() ? 0 : 1)
