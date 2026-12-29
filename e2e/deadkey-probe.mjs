// 「⌥ + 字母的合字与 dead key」探针 —— 约束③ 的真机那一半。
//
// **它要回答的问题只有一个:那记 ⌥U 有没有在输入框里留下一个 `¨`。**
//
// 为什么单测答不了:合字(⌥C → ç)和 dead key(⌥U → ¨、⌥N → ˜、⌥E → ´)是
// **macOS 的输入法在键盘链里做的事**,发生在 keydown 之后、beforeinput 之前。
// jsdom 里没有输入法,`sendInputEvent` 注进去的合成事件也不经过输入法 ——
// 也就是说这条失效在上面两层**结构上就测不到**,和 nsmenu-probe 那条同一个道理:
//
//   真机:  CGEvent → **输入法(TSM/IME)** → keydown → 我们的 handler → beforeinput → 插字
//   现成探针:                                  ↑ 从这儿注入,输入法那一格是空的
//
// 失效长什么样(2026-08-17 之前 minibuffer / helm 两处就是这样):渲染层认得出这记键、
// 命令也跑了,但 handler 没有 `preventDefault()`,于是输入法照样把 `¨` 塞进框里 ——
// 屏幕上是「大写了,但多了个小圆点」,或者更坏:进了 dead key 组合态,**下一个字母被吃掉
// 变成 ü**。两种都不会报错。
//
// ⚠️ 混合发键,这是刻意的:面板的开合、打字走 `sendInputEvent` / CDP(那些只是布景),
//    **只有被测的那一记 ⌥ 键走真 CGEvent(press-key.swift)** —— 输入法只认得真的那一记。
//    前缀键序列用真键会脆得没法用(每记都要等前台、等 400ms),而它们不是这里的被测对象。
//
// ⚠️ 代价同 nsmenu-probe:要求窗口**真的在前台**、依赖「辅助功能」权限、会抢一次焦点。
//    所以它不进 `npm run e2e` 那一串,是手动跑的诊断探针。
//    ⚠️ 它还会**临时把系统键盘输入源切到 ABC**(跑完自动切回,见 realkeys.mjs)。
//    这一步不是方便,是**正确性前提**:系统输入法是中文时 ⌥U 根本不产生 `¨`,九条会
//    全绿 —— 而那是假绿,量到的是"这台机器此刻不产生死键"。2026-08-17 在 Rime 下踩过。
//
// D5 量的是同一件事的反面:终端里 ⌥ 当 Meta,字形不该出现,该送出去的是 ESC 加那个字母。D5b 另问一句:
// 送完之后输入法里还留没留着那个 `˜` —— 单看 ESC n 送没送到,漏的那半边看不见。
// D6 / D7 是代码编辑器和待办备注:两处都不是 input / textarea,摘组合态的办法各不相同,红了先看
// alt-glyph-guard.ts 管不管得到那一处,别先怀疑探针。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/deadkey-probe.mjs
// 在 Linux 上排练脚本本身:SELENA_E2E_REHEARSE=1 SELENA_E2E_XVFB=1 xvfb-run -a node e2e/deadkey-probe.mjs

process.env.SELENA_E2E_FOREGROUND = '1'

import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, clickPanelToggle, openSettings, report, ok, eq, skip, sleep, until, macOnly } from './harness.mjs'
import { ABC, inputSourceTool, openStage, parseKey, REHEARSE } from './realkeys.mjs'
import { defaultSeed, gitProject, tasks } from './seeds.mjs'

// 被测的那一格是 **macOS 的输入法(TSM/IME)** —— 合字 ⌥C→ç、dead key ⌥U→¨ 都由它做,
// 所以这支才要绕开 sendInputEvent、发真 CGEvent(见文首那张链路图)。
// Linux 上这一格是空的:没有那套输入法,也没有 CGEvent。2026-08-31 在 VM 里整支抛。
if (!REHEARSE) macOnly('量的是 macOS 输入法在键盘链里做的事(⌥U→¨ 这类 dead key),靠发真 CGEvent —— Linux 上这一格不存在')

// 前提:系统键盘输入源必须是拉丁布局,而且要在应用起来之前就切好。
const stage = await openStage({ seconds: 120, cap: 280, report })
stage.source?.select(ABC)
const isTool = REHEARSE ? null : inputSourceTool()

/** 这几个字形一个都不许出现在输入框里 —— 它们就是"输入法插进来的那个东西"本身。 */
const GLYPHS = ['¨', '˜', '´', 'ˆ', 'ç', 'ƒ', '†', '∂', '¬', '∫']
const hasGlyph = (s) => GLYPHS.filter((g) => s.includes(g))

group('⌥ 的合字 / dead key(真 CGEvent + 真输入法)')

// ── D-1 前提自检 ─────────────────────────────────────────────────────────────
//
// **这条一红,后面八条不管绿红都不作数。** 它把「我们吞住了字形」和「这台机器根本不产生
// 字形」分开 —— 后者是 2026-08-17 那轮九条里五绿四红的真正原因(系统是 Rime 鼠须管)。
//
// 两个判据缺一不可:
//   ① current 必须是 `com.apple.keylayout.*` 本身,不是某个 IME —— 中文输入法会盖在
//      布局上面,把无修饰字母吃进编码区(那轮 `主进程收到 []` 就是这么来的);
//   ② 该布局本身要有死键和合字 —— 拿 UCKeyTranslate 纯查询问,不发键。
const D_1 = '前提:系统键盘输入源是拉丁布局,且该布局真有死键/合字'
if (REHEARSE) skip('D-1', D_1, '排练没有系统输入源')
else await check('D-1', D_1, async () => {
  const cur = isTool('current')
  ok(
    cur.startsWith('com.apple.keylayout.'),
    `当前输入源是「${cur}」—— 不是纯键盘布局,IME 会盖在上面,后面每一条都不作数`
  )
  eq(isTool('alt', '32'), 'dead', `${cur} 布局下 ⌥U 不是死键`)
  eq(isTool('alt', '8'), 'ç', `${cur} 布局下 ⌥C 不是 ç`)
})

const G = gitProject()
const NOTE = 'alpha beta. gamma delta.'
for (const f of ['dead', 'sweep']) writeFileSync(join(G.dir, `${f}.txt`), NOTE)
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    // 终端那几条要往登录 shell 里打字。家目录里一份 zsh 配置都没有的话,zsh 可能先弹新用户向导,把字吃掉。
    '.zshrc': '',
    'projects.json': G.registry,
    'tasks.json': tasks(),
    'selena-state.json': {
      version: 1,
      tabs: [
        {
          id: 't1',
          title: '对话 1',
          model: '',
          effort: 'medium',
          mode: 'manual',
          projectId: 'pG',
          sessionId: null,
          log: []
        }
      ],
      activeTabId: 't1',
    }
  }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pG'])))
await M.page.reload()
await M.page.waitForSelector('.composer textarea, textarea', { timeout: 15_000 })
await sleep(500)

const kb = await stage.keyboard(M)

/**
 * 发一记**真**键(走输入法),并**核实页面确实看到了它**;没看到就重发。
 *
 * ⚠️ 投递确认不是洁癖 —— 是量出来的。连跑 5 轮时有 2 轮红,红的形状全是「那一记键像没发过」:
 *    对照组 D0 的 helm 没弹出来、⌥U 之后框里一个字符没多、⌥U 没触发命令。**没有一条**红的
 *    实际值里出现 `¨`/`ü`/`ç` —— 也就是说被测的那件事(死键组合态)是干净的,红的是投递。
 *    真键是"发完就算",前台切换、窗口激活、CGEvent 派发中间任何一环
 *    慢一拍这一记就丢了,而丢键和"被组合态吃掉"在断言上**完全同形**。
 *
 * 判据用页面的 keydown 旁路而不是主进程:死键在主进程那侧也看得到,但只有页面收到才说明它
 * 走完了整条链路、能被我们的 handler 处理。用**捕获最前端**的 `__kdCap`(不是冒泡的 `__kd`)
 * —— 理由见那个记录器上面的 ⚠️。
 *
 * ⚠️ 重发有极小的双投风险(第一记其实到了、只是记录器慢过 600ms)。轮询窗口给到 600ms 就是
 *    为了把它压到可以忽略 —— keydown 的记录和派发是同步的,慢 600ms 意味着页面整个卡住了。
 */
const realKey = async (sig, confirm) => {
  const { code, mods } = parseKey(sig)
  for (let attempt = 1; attempt <= 3; attempt++) {
    const from = await api(M.page, () => window.__kdCap.length)
    await kb.press(sig, { wait: 0 })
    for (let i = 0; i < 12; i++) {
      await sleep(50)
      const hit = confirm
        ? await confirm()
        : await api(M.page, ([f, c]) => window.__kdCap.slice(f).includes(c), [from, code])
      // 到了之后还要沉淀:命令要跑、React 要提交、marked text 要被丢弃(见 PARK_MS)。
      if (hit) return void (await sleep(mods.includes('alt') ? 400 : 300))
    }
    console.log(`   ⚠️ 真键 ${sig} 第 ${attempt} 次没到页面,重发`)
  }
  throw new Error(`真键 ${sig} 连发 3 次页面都没收到 —— 投递不可靠,这一条不作数`)
}

/**
 * 一记**真** ⌥+字母(走输入法)。
 *
 * `confirm` 是可替换的投递判据。默认判据(页面捕获到这个 code)对**主进程消费掉的键不成立**
 * —— ⌥X 是 `globalShortcut`,在主进程就被吃了,渲染层一辈子收不到那记 keydown。第一版没分开,
 * 于是 D0/D2c 稳定红成"连发 3 次都没收到",而 helm 其实每次都开出来了。这种键要拿**它的效果**
 * 当信号。
 */
const altReal = (letter, confirm) => realKey(`alt+${letter}`, confirm)

/** ⌥X(M-x)的投递信号:helm 开出来了。 */
const helmShown = () => api(M.page, () => !!document.querySelector('.helm'))

/**
 * 一记**真**的普通字母。
 *
 * ⚠️ 这里不能图省事用 `page.keyboard.type()`:CDP 那条路**不经过输入法**,dead key 的
 *    组合态对它不起作用 —— 于是"⌥U 之后打 u"永远拿到 u,那条断言会变成一条假绿。
 *    要量组合态,后面那一记也必须是真的。
 */
const realType = (letter) => realKey(letter)

/** 一记合成键(布景用:开面板、走前缀键)。 */
const press = async (keyCode, code, modifiers = []) => {
  await M.app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, { type: 'keyDown', keyCode, code, modifiers })
  await M.app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, { type: 'keyUp', keyCode, code, modifiers })
  await sleep(60)
}

/** 读某个输入框的值 + 光标位置。 */
const readField = (sel) =>
  api(M.page, (s) => {
    const el = window.__pick(s)
    return el ? { v: el.value, at: el.selectionStart, focused: document.activeElement === el } : null
  }, sel)

/**
 * 把焦点和光标摆到某个输入框的指定位置(布景,不走键盘)。
 *
 * ⚠️ 写值必须走**原型上的原生 setter** 再派发 input:直接 `el.value = …` 会被 React 的
 *    value tracker 判成"没变化",事件整个丢掉。
 * ⚠️ 写完要**等一帧再等 React 提交**(下面那 250ms)。不等的话紧接着的真键会和 React 的
 *    异步提交撞上,提交时用旧 state 把刚打进去的字**覆盖掉** —— 探针第二版就栽在这儿:
 *    「⌥U 之后打 u」拿到的是空串,读起来像 dead key 吃了那一记,其实是布景把它擦了。
 */
const seedField = async (sel, text, at) => {
  for (let round = 0; round < 5; round++) {
    const done = await api(M.page, ([s, t, a]) => {
      const el = window.__pick(s)
      if (!el) return false
      el.focus()
      const set = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set
      set.call(el, t)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.setSelectionRange(a, a)
      return true
    }, [sel, text, at])
    if (!done) return false
    await sleep(250)
    // ⚠️ **回读**,别只靠上面那 250ms。React 提交时会按 state 重渲染 textarea,而重渲染
    //    **会把光标冲到末尾** —— 值对了、光标没了。那时 `upcase-word` 在末尾无词可动、
    //    返回 false、一个字都不改,于是 D1 红成「⌥U 之后还是 hello world」,读起来像
    //    "命令根本没绑上",其实是布景把光标弄丢了。250ms 多数时候够,不够的那几次就是
    //    这条用例的偶发红。
    const settled = await api(M.page, ([s, t, a]) => {
      const el = window.__pick(s)
      return el ? el.value === t && el.selectionStart === a && el.selectionEnd === a : false
    }, [sel, text, at])
    if (settled) return true
  }
  return false
}

/**
 * 只摆光标,不碰值 —— 没有任何受控竞态,所以"再打一个字母"那一档用它。
 * 返回焦点**是否真的落在了那个框上**。
 *
 * ⚠️ 一次 `focus()` 不够,而且必须回读 `document.activeElement` 确认。上一条用例关掉
 *    minibuffer / helm 之后,那两块面板还原焦点是异步的 —— 会把刚 focus 好的框again抢走。
 *    第一版只 focus 不回读,于是 D4 红成「⌥N 之后框里没多出字符」,读起来和"被组合态吃了"
 *    一模一样,实际是焦点压根不在框上、那一记 n 掉进了 body。
 */
const caretToEnd = async (sel) => {
  for (let i = 0; i < 5; i++) {
    const got = await api(M.page, (s) => {
      const el = window.__pick(s)
      if (!el) return false
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
      return document.activeElement === el
    }, sel)
    if (got) return true
    await sleep(200)
  }
  // 抢不回来时把现场端出来 —— 选错框和焦点被抢走的表象一模一样,不列出候选就只能靠猜。
  console.log(
    '     现场:' +
      JSON.stringify(
        await api(M.page, (s) => ({
          picked: (() => {
            const el = window.__pick(s)
            return el ? `${el.tagName}.${el.className}` : null
          })(),
          all: [...document.querySelectorAll('textarea')].map(
            (t) => `${t.className || '(无 class)'}${t.offsetParent ? '' : ' 隐藏'}${t.readOnly ? ' 只读' : ''}`
          ),
          active: document.activeElement?.tagName + '.' + document.activeElement?.className
        }), sel)
      )
  )
  return false
}

const TA = '.composer textarea, textarea'

// ── 旁路记录:主进程到底收没收到这一记 ──────────────────────────────────────────
//
// 只监听不干预。它把两种同形的失败分开:「这记真键压根没发出去」(权限/前台) 和
// 「键到了、被谁吃了」。没有它,每一条红都要重跑三遍去猜是哪一种。
await M.app.evaluate(({ BrowserWindow }) => {
  globalThis.__keys = []
  BrowserWindow.getAllWindows()[0].webContents.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return
    globalThis.__keys.push(`${input.alt ? 'A-' : ''}${input.control ? 'C-' : ''}${input.meta ? 'M-' : ''}${input.code}«${input.key}»`)
  })
})
const keysSeen = () => M.app.evaluate(() => globalThis.__keys.splice(0))

// ── 渲染层那一侧的旁路记录 ────────────────────────────────────────────────────
//
// 上面那个记的是**主进程**收到什么,这个记的是**页面**看到什么。两个都要:三种同形的失败
// 靠它们才分得开 —— 键没发出去(主进程也是空的)、键到了但没人接(prevented:false)、
// 有人接了但命令没动作(prevented:true 而值没变)。
// 挂**冒泡末端**:那时 park(捕获阶段)已经跑过、各层 handler 也表过态了。
await api(M.page, () => {
  window.__kd = []
  window.addEventListener('keydown', (e) => {
    window.__kd.push(
      `${e.altKey ? 'A-' : ''}${e.code}«${e.key}»` +
        `${e.isComposing ? ' 组字中' : ''}${e.defaultPrevented ? ' 被接住' : ' ❗没人接'}` +
        `${document.activeElement?.readOnly ? ' 框只读' : ''}`
    )
  })
  return 'ok'
})
const kdSeen = () => api(M.page, () => window.__kd.splice(0))

// 再挂一个**捕获最前端**的,只做一件事:投递确认(「这一记键到底进没进页面」)。
//
// ⚠️ 不能拿上面那个冒泡的当投递判据 —— 第一版就栽在这儿:D0(⌥X 开 M-x)和 helm/minibuffer
//    里的 ⌥U 都被**捕获阶段**的 handler `stopPropagation` 吃掉了,冒泡末端根本轮不到,
//    于是"重发 3 次都没收到"连报五条,而那几记键其实每一记都到了。捕获最前端是唯一
//    谁都拦不掉的位置(window 之前没有别的节点)。
await api(M.page, () => {
  window.__kdCap = []
  window.addEventListener('keydown', (e) => window.__kdCap.push(e.code), true)
  return 'ok'
})

// ── 挑框:一律挑**可见**的那个 ────────────────────────────────────────────────
//
// ⚠️ 页面里会同时挂着多个同类输入框:D3 的录宏布景里有一记 `⌥M t n`(新开标签页),于是
//    有两个 `.chat__input`,老那个的祖先 `display:none` 但**还在 DOM 里**。
//    `querySelector` 按**文档顺序**返回第一个 —— 正好是隐藏的那个。`focus()` 对隐藏元素
//    无效,读它的 value 也读不到用户看见的内容。第一版栽在这儿:D4 红成「⌥N 之后框里没
//    多出字符」,和"被组合态吃了"完全同形,其实是在对着一个看不见的框做断言。
await api(M.page, () => {
  window.__pick = (sel) => {
    const all = [...document.querySelectorAll(sel)]
    return all.find((el) => el.offsetParent !== null) ?? all[0] ?? null
  }
  return 'ok'
})

// ── D0 对照组:真键发得出去,而且到得了我们的代码 ────────────────────────────────
//
// 没有这一条,「⌥U 之后框里没有 ¨」有两种同形的解释:一是闸拦住了,二是**这记键压根没发出去**
// (osascript 权限没给、窗口没到前台)。而后者会让整支探针一片绿 —— 最坏的那种假绿。
await check('D0', '对照组:真 ⌥X 弹出 M-x(证明真键这条路是通的)', async () => {
  await altReal('x', helmShown)
  const w = await api(M.page, () => {
    const el = document.querySelector('.helm')
    return el ? Math.round(el.getBoundingClientRect().width) : 0
  })
  ok(w > 0, `.helm 宽度 ${w} —— 真键没到,下面每一条都不用看了(检查「辅助功能」权限)`)
  await press('escape', 'Escape')
  await sleep(200)
})

// ── D1 输入框(composer)──────────────────────────────────────────────────────
await check('D1', '★ composer:真 ⌥U 大写一个词,框里没有 ¨', async () => {
  ok(await seedField(TA, 'hello world', 0), '布景:值和光标摆不稳 —— 这一条的结果不作数')
  await altReal('u')
  const f = await readField(TA)
  // ⚠️ 现场**只在失败时**读。这两次 evaluate 各是一次 IPC 往返,读在成功路径上就会给
  //    紧跟着的 D1b 白送几十毫秒延迟 —— 而 D1b 要量的恰恰是"⌥U 之后那段窗口"。
  if (f.v !== 'HELLO world' || hasGlyph(f.v).length) {
    console.log(`   D1 现场:主进程 ${JSON.stringify(await keysSeen())}  页面 ${JSON.stringify(await kdSeen())}`)
  }
  eq(f.v, 'HELLO world', `⌥U 之后是「${f.v}」`)
  eq(hasGlyph(f.v).join(''), '', `框里混进了输入法的字形:${JSON.stringify(hasGlyph(f.v))}`)
})

await check('D1b', '★ composer:真 ⌥C 首字母大写,框里没有 ç', async () => {
  // ⚠️ **这一条紧挨着 D1,别在中间插任何多余的 evaluate。** 它同时是"⌥C 不漏 ç"和
  //    "D1 的 ⌥U 没留下悬着的组合态"两件事的判据 —— 后者只有在两记键**贴着**发时才量得到。
  //    定位那次红时往这儿插了两行 readField(两次 IPC 往返、几十毫秒),D1b 立刻就绿了:
  //    加进去的只有时间。那正是 alt-glyph-guard.ts 里 PARK_MS 要覆盖的那段窗口。
  ok(await seedField(TA, 'hello world', 0), '布景:值和光标摆不稳 —— 这一条的结果不作数')
  await altReal('c')
  const f = await readField(TA)
  eq(f.v, 'Hello world', `⌥C 之后是「${f.v}」`)
  eq(hasGlyph(f.v).join(''), '', `框里混进了 ${JSON.stringify(hasGlyph(f.v))}`)
})

/**
 * 「⌥X 之后再打一个字母,拿到的是那个字母本身」—— dead key 那一档的判据。
 *
 * ★ **dead key 的坏法不在被按的那一记,在下一记**:⌥U 进了组合态时框里可能什么都不显示
 *   (或显示一个高亮的 ¨),而**下一个字母被吃掉**变成 ü。只断言"⌥U 之后框里没有 ¨"
 *   漏得掉这一档,所以这个判据必须单独有。
 *
 * ⚠️ 判据是 **before + 字母**,而不是"框里就等于那个字母" —— 别改回去。
 *    这两块面板都是 React 受控组件:`seedField` 那一下写值 + 派发 input 之后,React 的
 *    state 更新是异步的,读回来可能已经是空的、下一帧又被写回来。探针第一版按"清空再断言
 *    等于 'u'"写,于是拿到 `un`、`unu` 这种值 **红在一个和被测功能无关的原因上**。
 *    只看"多出来的是哪一个字符"就完全绕开了那个竞态。
 */
const deadKeyRound = async (sel, letter, label) => {
  ok(await caretToEnd(sel), `${label}:焦点抢不回这个框 —— 布景没搭好,这一条的结果不作数`)
  await keysSeen()
  const before = (await readField(sel)).v
  await altReal(letter)
  const mid = await readField(sel)
  ok(mid, `${label}:这一记键把面板挤掉了`)
  await realType(letter)
  const after = await readField(sel)
  // ⚠️ `focused` 一定要打出来。「框里没多出字符」有两种同形的解释:一是那一记被组合态吃了
  //    (被测的失败),二是**焦点根本不在这个框上**(布景的失败)—— 后者在 D4 上真发生过。
  console.log(
    `   ${label} ⌥${letter}:「${before}」→「${mid?.v}」→「${after?.v}」` +
      ` 焦点 ${mid?.focused ? '在' : '❗不在'}→${after?.focused ? '在' : '❗不在'}` +
      ` 主进程收到 ${JSON.stringify(await keysSeen())}`
  )
  eq(
    after.v,
    mid.v + letter,
    `${label}:⌥${letter.toUpperCase()} 之后打 ${letter},框里从「${mid.v}」变成「${after.v}」` +
      `—— 多出来的不是一个干净的 ${letter} 就说明进了 dead key 组合态(起手是「${before}」)`
  )
  eq(hasGlyph(after.v).join(''), '', `${label}:框里混进了 ${JSON.stringify(hasGlyph(after.v))}`)
}

await check('D2', '★★ composer:⌥U 之后再打一个 u,拿到的是 u 不是 ü', async () => {
  await deadKeyRound(TA, 'u', 'composer')
})

// ── D2c helm:2026-08-17 补上的两个缺口之一 ───────────────────────────────────
//
// ⚠️ 这块面板和底栏的 onKey **开头就 `e.stopPropagation()`**,而全局那道闸挂在 window 的
//    冒泡末端(React 17+ 的事件又都挂在根容器上)—— 于是闸**够不着**这两处的按键。
//    补法是让它们各自在 handler 末尾调同一个 `shouldSwallowAltGlyph`。
//    这条红了,先去看 helm.tsx / minibuffer.tsx 的 onKey 收尾还在不在。
//
// ⚠️ 开面板用**真** ⌥X:D0 已经证明这条路开得出来。探针第一版这儿用的是合成键 ⌥X,
//    而那一记在录过宏、开合过底栏之后就打不开 helm 了(合成键不改前台焦点)——
//    又是一条红在布景上的用例。
await check('D2c', '★★ helm:真 ⌥U 是它自己的「全不标」,查询词不动,框里没有 ¨', async () => {
  await altReal('x', helmShown)
  ok(await api(M.page, () => !!document.querySelector('.helm')), 'helm 没开出来 —— 前提不成立')

  ok(await seedField('.helm__input', 'hello', 0), '布景:helm 里值和光标摆不稳')
  await altReal('u')
  const f = await readField('.helm__input')
  ok(f, 'helm 被这一记键关掉了')
  eq(f.v, 'hello', `⌥U 之后 helm 里是「${f.v}」`)
  eq(hasGlyph(f.v).join(''), '', `helm 里混进了 ${JSON.stringify(hasGlyph(f.v))}`)
})

await check('D2d', '★ helm:⌥U 之后再打一个 u,拿到的是 u', async () => {
  await deadKeyRound('.helm__input', 'u', 'helm')
  await press('escape', 'Escape')
  await sleep(250)
})

// ── D3 minibuffer:另一个缺口。放在最后,因为它要先录一段宏,留的状态最多 ────────
await check('D3', '★★ minibuffer:真 ⌥U 大写,框里没有 ¨', async () => {
  // 用「⌥M k w(给宏起名字)」把底栏叫出来 —— 它是最短的一条 readString(录一段空宏就够,
  // 不需要 git 仓库)。这几记走合成键:它们是布景,不是被测对象。
  const leader = async (...seq) => {
    await press('m', 'KeyM', ['alt'])
    await sleep(200)
    for (const [k, c] of seq) {
      await press(k, c)
      await sleep(180)
    }
  }
  await leader(['k', 'KeyK'], ['s', 'KeyS'])
  await leader(['t', 'KeyT'], ['n', 'KeyN'])
  await leader(['k', 'KeyK'], ['s', 'KeyS'])
  await leader(['k', 'KeyK'], ['w', 'KeyW'])
  await sleep(400)
  ok(await api(M.page, () => !!document.querySelector('.minibuf')), '底栏没弹出来 —— 这条用例的前提不成立')

  ok(await seedField('.minibuf__input', 'hello', 0), '布景:底栏里值和光标摆不稳')
  await altReal('u')
  const f = await readField('.minibuf__input')
  ok(f, '底栏被这一记键挤掉了')
  eq(f.v, 'HELLO', `⌥U 之后底栏里是「${f.v}」`)
  eq(hasGlyph(f.v).join(''), '', `底栏里混进了 ${JSON.stringify(hasGlyph(f.v))}`)
})

await check('D3b', '★ minibuffer:⌥U 之后再打一个 u,拿到的是 u', async () => {
  await deadKeyRound('.minibuf__input', 'u', 'minibuffer')
  await press('escape', 'Escape')
  await sleep(250)
  ok(!(await api(M.page, () => !!document.querySelector('.minibuf'))), 'Esc 没关掉底栏')
})

// ── D5 终端:⌥ 当 Meta ────────────────────────────────────────────────────────
//
// `cat -v` 把收到的字节写成看得见的样子:ESC b 是 `^[b`。∫ 要看它上面那行回显 —— `cat -v` 会把
// 不是英文的字节也拆开写。
const screen = () => api(M.page, () => [...document.querySelectorAll('.terminal__host .xterm-rows > div')].map((r) => r.textContent.trimEnd()).filter(Boolean))
/** 按完这几记再回车:终端回显的那一行,和 `cat -v` 吐出来的那一行。 */
const typed = async (...sigs) => {
  for (const sig of sigs) await realKey(sig)
  await M.page.keyboard.press('Enter')
  await sleep(300)
  const [echo, got] = (await screen()).slice(-2)
  return { echo, got }
}
const inTerminal = async () => {
  await M.page.click('.terminal__host')
  await until(() => api(M.page, () => !!document.activeElement?.closest('.terminal__host')), { label: '焦点在终端里' })
}

await check('D5', '★ 终端:真 ⌥B ⌥F ⌥D ⌥. ⌥N 送出去的是 ESC 加那个字母', async () => {
  for (const k of ['alt+m', 'j', 't']) {
    await kb.synth(k)
    await sleep(180)
  }
  await M.page.waitForSelector('.terminal__host .xterm-rows', { timeout: 15_000 })
  await sleep(1500) // 等 shell 的提示符
  await inTerminal()
  await M.page.keyboard.type('cat -v\n')
  await sleep(500)
  eq((await typed('alt+b', 'alt+f', 'alt+d', 'alt+.', 'alt+n')).got, '^[b^[f^[d^[.^[n', '终端里收到的')
})

await check('D5b', '★ 终端:死键 ⌥N 之后再打一个 n,拿到的是 n', async () => {
  eq((await typed('alt+n', 'n')).got, '^[nn', '终端里收到的')
})

const D5C = '★ 终端:关掉「把 ⌥ 当 Meta 键」⌥B 打出 ∫,再打开立刻又是 ESC b(同一个终端,没重开)'
if (await api(M.page, () => window.api.platform !== 'darwin')) skip('D5c', D5C, '这一格设置只有 Mac 上才有')
else
  await check('D5c', D5C, async () => {
    const flip = async (on) => {
      await openSettings(M.page, '输入')
      await M.page.locator('.settings__field', { hasText: '终端里的 ⌥ 键' }).locator('input[type="checkbox"]').setChecked(on)
      await M.page.keyboard.press('Escape')
      await M.page.waitForSelector('.settings__navitem', { state: 'detached' })
      await inTerminal()
    }
    await flip(false)
    const off = (await typed('alt+b')).echo
    await flip(true)
    const on = (await typed('alt+b')).got
    // 排练的键不经过键盘布局,出不来 ∫。
    eq([REHEARSE ? '∫' : off, on], ['∫', '^[b'], '关着 / 打开之后')
  })

// ── D6 / D7 代码编辑器、待办备注 ──────────────────────────────────────────────
await clickPanelToggle(M.page, '底部终端') // 收起来,不然挡着备注

/** 正文里不是普通英文字符的那些(种进去的全是英文)。不间断空格写成看得见的样子。 */
const odd = (text) => [...text].filter((c) => c.charCodeAt(0) > 126).map((c) => (c === '\u00a0' ? '不间断空格' : c)).join(' ')

/** `end()` 把光标放到正文末尾 —— 这几条命令在那儿都没东西可改,多出来的字只能是漏进去的。 */
const deadKeys = async ({ read, end }) => {
  const seen = {}
  const want = {}
  for (const k of ['u', 'e', 'n']) {
    await end()
    const before = await read()
    await altReal(k)
    await realType(k)
    const after = await read()
    seen[k] = after.startsWith(before) ? after.slice(before.length) : `正文变了:${after}`
    want[k] = k
  }
  eq(seen, want, '⌥字母 + 字母 之后,正文多出来的')
}

/** 逐条按一遍会合成字形的那几记,每记之后正文里不许多出不是英文的字。 */
const SWEEP = ['alt+space', 'alt+a', 'alt+k', 'alt+h', 'alt+q', 'alt+;', 'alt+\\', 'alt+/', 'alt+shift+5', 'alt+shift+6']
const sweep = async ({ read, middle }) => {
  const leaked = []
  for (const sig of SWEEP) {
    await middle()
    await realKey(sig)
    const bad = odd(await read())
    if (!bad) continue
    leaked.push(`${sig} → ${bad}`)
    for (const _ of bad.split(' ')) await M.page.keyboard.press('Backspace')
  }
  eq(leaked, [], '漏进正文的字形')
}

/** 编辑器的正文从盘上读:屏幕上那份把普通空格也画成不间断空格,分不出来。 */
const editor = (file) => ({
  async open() {
    if (!(await M.page.locator('.pane--preview').count())) await clickPanelToggle(M.page, '展开预览')
    await M.page.click(`.ftree__row:has-text("${file}")`)
    await M.page.waitForSelector(`.editor__monaco[data-doc-path$="${file}"] .monaco-editor .view-line`, { timeout: 20_000 })
    await sleep(800)
    await M.page.locator('.editor__monaco .view-line').first().click()
  },
  async read() {
    await kb.synth('meta+s')
    await sleep(400)
    return readFileSync(join(G.dir, file), 'utf8').trimEnd()
  },
  async end() {
    await kb.synth('ctrl+g')
    await kb.synth('alt+shift+,')
    await kb.synth('end')
  },
  async middle() {
    await kb.synth('ctrl+g')
    await kb.synth('alt+shift+,')
    for (let i = 0; i < 8; i++) await kb.synth('arrowright')
  }
})

await check('D6', '★★ 代码编辑器:⌥U ⌥E ⌥N 之后再打同一个字母,拿到的是字母本身', async () => {
  const E = editor('dead.txt')
  await E.open()
  await deadKeys(E)
})
await check('D6b', '★ 代码编辑器:⌥⎵ 等十记会合成字形的键,正文里一个字形都没多', async () => {
  const E = editor('sweep.txt')
  await E.open()
  await sweep(E)
})

const BODY = '.tv-note .tv-mdx-body[contenteditable="true"]'
/** 直接摆选区:⌃G 在这儿是收起详情,合成的 Home / End 在 mac 上又只滚动不挪光标。 */
const noteCaret = async (at) => {
  await api(M.page, ([s, n]) => {
    const texts = document.createTreeWalker(document.querySelector(s), NodeFilter.SHOW_TEXT)
    let last = null
    while (texts.nextNode()) last = texts.currentNode
    if (last) getSelection().collapse(last, Math.min(n, last.length))
  }, [BODY, at])
  await sleep(80)
}
const note = (taskId) => ({
  async open() {
    await M.app.evaluate(({ BrowserWindow }, t) => BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', t), { kind: 'tasks', taskId })
    await M.page.waitForSelector('.tv-detail .tv-fields-toggle', { timeout: 15_000 })
    await M.page.locator(BODY).click()
    await M.page.keyboard.type(NOTE)
    await sleep(300)
  },
  read: () => api(M.page, (s) => document.querySelector(s).textContent, BODY),
  end: () => noteCaret(Infinity),
  middle: () => noteCaret(8)
})
await check('D7', '★★ 待办备注:⌥U ⌥E ⌥N 之后再打同一个字母,拿到的是字母本身', async () => {
  const N = note('t-a')
  await N.open()
  await deadKeys(N)
})
await check('D7b', '★ 待办备注:⌥⎵ 等十记会合成字形的键,正文里一个字形都没多', async () => {
  const N = note('t-b')
  await N.open()
  await sweep(N)
  // 走回对话,最后那条要用输入框。
  await M.page.keyboard.press('Escape')
})

// ── D4 接住了却一个字都不改的死键 ────────────────────────────────────────────
//
// ⌥N 在 composer 里是「下一条发过的话」。这里框里就是草稿、往下没得翻,命令只在底栏说一句,
// **不写值** —— 于是带走那个 `˜` 的只有 useAltGlyphGuard 那道摘组合态的闸,没有命令写值帮忙。
//
// ⚠️ **它必须排在最后。** 探针第三版把它放在中间,于是后面那条「⌥X 开 helm」莫名其妙地
//    打不开面板 —— 一记没被任何命令处理的死键会把输入法留在组合态里,下一记键就被它吃掉。
//    这不是布景问题,是这条用例真实的副作用;把它隔离在末尾比在每条用例前"清一下"诚实。
await check('D4', '★ composer:没得翻的 ⌥N 也不留字形、也不进组合态', async () => {
  await deadKeyRound(TA, 'n', 'composer')
})

await stage.close()
process.exit(report() ? 0 : 1)
