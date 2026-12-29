// emacs 基础键位 —— 端到端。
//
// 上面两层测不到、只有真起一次应用才验得到的四件事:
//   ① **⌃Y 粘得到系统剪贴板** —— 单测里剪贴板是 mock 的,而真正要验的是那条
//      `clipboard:read` IPC 通到主进程的 Electron clipboard;
//   ② **终端里一条都没被抢**(⌃S 是 XOFF、⌃A 是行首)—— 单测只能验"层里没登记",
//      验不了主进程的 before-input-event 真的放行了;
//   ③ **⌃N 在对话记录里走的是一行**、⌃⎵ 之后移动真的长出选区 —— 那要真实排版;
//   ④ **⌘ 那半边真的还回去了**(E4 / E7 / E8)—— 主进程有没有吞掉一记键,只有在
//      before-input-event 那一层才看得见。
//
// ⚠️ **2026-08-15 这个探针整体翻了一次面。** 此前 ⌘ 扮演 Emacs 的 Meta,于是这里有一批
//    「⌘V 不再粘贴」「⌘W 不再关标签」式的用例 —— 它们量的是**代价如实生效**。⌥ 接过
//    Meta 之后那批代价全部撤销,同一批用例跟着**反过来**:现在量的是「那些键真的还回来了」。
//    判据的形状没变(还是"主进程吞没吞"),变的是期望值。
//
// ⚠️ 有一件事这里**验不到**:⌘V / ⌘C / ⌘X 的真正落点是 macOS 的 NSMenu(menu.ts 的
//    `{ role: 'editMenu' }`),而 sendInputEvent **不经过 NSMenu**。所以 E4 能证明的只有
//    「主进程不再抢这记键」,证明不了「粘贴真的发生了」—— 后者只能真机手按。别把 E4 绿了
//    当成粘贴可用。
//
// ⚠️ 按键必须走 `webContents.sendInputEvent` —— CDP / Playwright 派发的按键**不经过**
//    before-input-event,整条快捷键路由在那条路上根本不会被触发
//    (harness.mjs 文件头那六条铁律之外的第七条,memory 里也记着)。
//
// 跑法:node e2e/emacs-keys-probe.mjs

import { launchApp, api, group, check, report, ok, eq, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('emacs 基础键位')

const LOG = [
  { id: 1, kind: 'user', text: '帮我看看这段', rewindUuid: 'u-1' },
  {
    id: 2,
    kind: 'assistant',
    // ⚠️ 用**空行分段**(markdown 的 `\n\n`)而不是单个 `\n`:后者变不变成 `<br>` 取决于
    //    marked 的 `breaks` 配置,而这条用例的前提是"这个气泡真的有好几行"——
    //    前提依赖一个可配置项就不该写(探针第一版栽在这儿:单 `\n` 被折成了一行,
    //    于是第二记 ⌃N 直接走出了气泡,断言红在一个和被测功能无关的原因上)。
    //    空行分段一定会生成好几个 <p>,和 breaks 无关。
    text: '第一段内容在这里。\n\n第二段内容在这里。\n\n第三段内容在这里。\n\n第四段内容在这里。'
  }
]

  // 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'selena-state.json': {
      version: 1,
      tabs: [
        {
          id: 't1',
          title: '对话 1',
          model: '',
          effort: 'medium',
          mode: 'manual',
          projectId: 'general',
          sessionId: null,
          log: LOG
        }
      ],
      activeTabId: 't1',
    }
  }
})

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

/** 一记带修饰键的按键(按下 + 松开)。 */
async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(40)
}

/** 往系统剪贴板里塞一段(走主进程的 Electron clipboard —— 和应用读的是同一份)。 */
const setClipboard = (text) =>
  M.app.evaluate(({ clipboard }, t) => clipboard.writeText(t), text)
const getClipboard = () => M.app.evaluate(({ clipboard }) => clipboard.readText())

// ─────────────────────────────────────────────────────────────────────────────
// E1 对照组 —— 注入通道本身通不通
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一条红了说明 sendInputEvent 那条路本身有问题(种子不对、窗口没起来、快捷键表变了),
// 而**不是**新功能坏了。永远放第一条。
// ⚠️ 对照组 2026-08-17 从 ⌘P 换成 **⌥X(M-x)**:⌘P 已经解绑(「找文件」搬去了 `C-x C-f`),
//    拿一个没人绑的键当"通道是通的"的证据,这条会永远红 —— 而它红的时候读起来像
//    "注入通道坏了",会把每一次排查都带偏。
await check('E1', '对照组:⌥X 弹出 M-x', async () => {
  await press('x', 'KeyX', ['alt'])
  await sleep(200)
  // ⚠️ 选择器 2026-08-17 从 `.cmdp` 换成 `.helm` —— M-x 那块自己的面板删了,
  //    它现在是 helm 的一个源(renderer/helm-sources.ts 的 commandSource)。
  const w = await api(M.page, () => {
    const el = document.querySelector('.helm')
    return el ? Math.round(el.getBoundingClientRect().width) : 0
  })
  ok(w > 0, `.helm 的宽度是 ${w} —— 注入通道不通,下面每一条都不用看了`)
  await press('escape', 'Escape')
  await sleep(150)
})

// ─────────────────────────────────────────────────────────────────────────────
// E1b ★ 第二个前缀根:`C-x C-f`(2026-08-17)
// ─────────────────────────────────────────────────────────────────────────────
//
// 主进程那条根入口(收到 ctrl+x → 进等待态,path 从 ['ctrl+x'] 起步)**只有这里守得住** ——
// shared/leader.test.ts 能把状态机逐条按一遍,但"主进程真的会为 ctrl+x 进等待态"是
// main/index.ts 里的一段 if,单测碰不到它。
await check('E1b', '★ C-x C-f 开出 helm 的「找文件」', async () => {
  await press('x', 'KeyX', ['control'])
  await sleep(250)
  await press('f', 'KeyF', ['control'])
  await sleep(400)
  const w = await api(M.page, () => {
    const el = document.querySelector('.helm')
    return el ? Math.round(el.getBoundingClientRect().width) : 0
  })
  ok(w > 0, `.helm 的宽度是 ${w}`)
  await press('escape', 'Escape')
  await sleep(150)
})

// ─────────────────────────────────────────────────────────────────────────────
// E2 ★ 终端里一条都没被抢
// ─────────────────────────────────────────────────────────────────────────────
//
// 终端里 ⌃S 是 XOFF(冻住输出)、⌃A 是行首、⌃K/⌃W/⌃Y 是 readline 的键。
// 主进程一旦替终端接管其中任何一记,表现就是"终端里这个键坏了" —— 没有任何报错。
//
// ── 判据:**这一记有没有到达渲染层** ─────────────────────────────────────────
// 主进程接管一记快捷键的动作就是 `preventDefault()`,而那正好意味着**渲染层收不到它**。
// 所以在 window 的捕获阶段挂一个记账器,把焦点送进终端、逐记按过去,再数收到了几条。
// 这比"看终端有没有反应"可靠得多:后者要真起一个 shell 再读它的输出,又慢又脆,
// 而且 xterm 吃掉按键之后屏幕上未必有变化(⌃S 的效果恰恰是**什么都不再变**)。
//
// ⚠️ 记账器必须挂在**捕获阶段**:xterm 自己会在冒泡前把按键收掉。
await check('E2', '★ 终端拿着焦点时,emacs 那两族一记都没被主进程吞掉', async () => {
  // ⌥M j t —— 把底部终端摆出来(前缀键的 j 组)。
  // ⚠️ 前缀键 2026-08-15 起是 **⌥M**(此前 ⌘M)。keyCode 写 `m` 而不是合成字形 `µ`:
  //    sendInputEvent 不做字形合成,而 keySignature 在 alt 下本来就从 `code` 取键名。
  await press('m', 'KeyM', ['alt'])
  await sleep(250)
  await press('j', 'KeyJ')
  await sleep(150)
  await press('t', 'KeyT')
  // 终端要挂载 xterm + 起 pty,比别的面板慢不少。
  await M.page.waitForSelector('.terminal__host', { timeout: 15_000 })
  await sleep(800)

  // ⚠️ 认 `.terminal__host`。它现在**同时**是 `[data-focus-region="terminal"]` 的宿主 ——
  //    两个选择器指同一个元素,用哪个都行,留 class 是因为这条用例更早。
  //
  //    这里原本记着一件事:2026-08-14 这个探针挖出「那个锚点在 DOM 里根本不存在」——
  //    layer-report.ts 的 REGION_TO_LAYER 给 terminal / composer / butler 都留了位置,
  //    却没有任何元素挂着它们,于是那三层**永远进不了活跃层栈**。
  //    **terminal 那一格 2026-08-17 补上了**(editor/terminal.tsx),因为 `C-x` 成了前缀根、
  //    它在终端里要让路,而让路规则查的就是层栈 —— 锚点不接上,规则写了也是死的。
  //    composer / butler 两格**仍然空着**,不是这一批的事。
  //
  // ⚠️ 焦点自己点一次,不指望 ⌥M j t 送:onFocusTerminal 刻意只开面板、不调 focusRegion
  //    (注释写着"xterm 自己管焦点"),而后台起的窗口里那一步不一定成立。
  //    这条用例要验的**不是**"⌥M j t 会不会送焦点",而是"焦点在终端里时那些键有没有被
  //    主进程吞掉" —— 两件事,别混进一条判据。
  await M.page.click('.terminal__host')
  await sleep(300)

  const inTerm = await api(M.page, () => {
    window.__seen = []
    window.__tap = (e) => {
      if (e.ctrlKey !== e.altKey && !e.metaKey) window.__seen.push(e.code)
    }
    window.addEventListener('keydown', window.__tap, true)
    // xterm 把焦点放在它自己那个隐藏的 helper textarea 上,那东西在 .terminal__host 里面。
    return !!document.activeElement?.closest?.('.terminal__host')
  })
  ok(inTerm, '焦点没落进终端 —— 这条用例的前提不成立,下面数出来的东西没有意义')

  const KEYS = [
    ['s', 'KeyS'],
    ['a', 'KeyA'],
    ['e', 'KeyE'],
    ['k', 'KeyK'],
    ['w', 'KeyW'],
    ['y', 'KeyY'],
    ['u', 'KeyU'],
    ['n', 'KeyN'],
    ['p', 'KeyP'],
    ['l', 'KeyL'],
    ['o', 'KeyO'],
    ['q', 'KeyQ'], // XON,⌃S 冻住之后靠它解冻
    // ⌃X:2026-08-17 起它是**前缀根**(`C-x C-f` 找文件)。终端里必须让路 —— nano 的
    // 退出就是 ⌃X,吞掉它等于让人退不出编辑器。这一格由 LEADER_ROOTS 的 `yieldTo` 声明,
    // 而"声明了到底管不管用"只有这条量得到(主进程那段 if 单测碰不到)。
    ['x', 'KeyX']
  ]
  // ⌥. 是取上一条命令的参数。⌥ 系里只有 ⌥M ⌥X ⌥⇧/ 还归 Selena(commands.ts 的 TERMINAL_ALT_ACTIONS)。
  const ALT = [
    ['r', 'KeyR'], // readline 的 revert-line
    ['.', 'Period'],
    [',', 'Comma'],
    ['/', 'Slash']
  ]
  for (const [k, c] of KEYS) await press(k, c, ['control'])
  for (const [k, c] of ALT) await press(k, c, ['alt'])
  await sleep(200)

  const seen = await api(M.page, () => {
    window.removeEventListener('keydown', window.__tap, true)
    return window.__seen
  })
  const missing = [...KEYS, ...ALT].map(([, c]) => c).filter((c) => !seen.includes(c))
  eq(
    missing.join('、'),
    '',
    `这几记在终端里被主进程吞掉了(⌃S 是 XOFF、⌃A 是行首、⌃K/⌃W/⌃Y 是 readline 的)`
  )
  // ⚠️ 跑完**把终端收起来**:它是底部面板,开着会把输入框挤下去,而后面 E3/E4 要往那儿打字。
  //    探针第三版就红在这个上面(E3 忽然从绿变红,而它一个字都没改)。
  await press('b', 'KeyB', ['meta', 'alt'])
  await sleep(400)
})

// ─────────────────────────────────────────────────────────────────────────────
// E3 ★ ⌃Y 粘得到系统剪贴板(kill-ring 和系统剪贴板是同一份)
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ 2026-08-15 之前这条的标题是「⌘V 让位之后唯一的粘贴路」—— ⌘V 已经还回去了,
//    ⌃Y 不再是救命条款。但 `adoptClipboard`(kill-ring.ts)本身没删也不该删:它是
//    「从别的应用复制的东西,⌃Y 也拿得到」这条不变式,和 ⌘V 在不在没关系。
await check('E3', '★ 外部复制的东西,⌃Y 粘得进输入框', async () => {
  const MARK = '从别的应用复制过来的一段话'
  await setClipboard(MARK)
  // ⚠️ **直接点进输入框,不走 ⌘I**。原先用 ⌘I(focus-input),结果这条用例**时灵时不灵**:
  //    它跑在 E2 后面,而 E2 会开关底部终端 —— 面板收回去那一下会重排布局,⌘I 送焦点
  //    与重排撞在一起时焦点落不进去。而这条用例要验的是"⌃Y 粘不粘得到系统剪贴板",
  //    **不是**"⌘I 送不送得到焦点"。让一条断言的成败取决于另一件事,就是在制造 flaky。
  await M.page.click('.composer textarea, textarea')
  await sleep(150)
  const focused = await api(M.page, () => document.activeElement?.tagName === 'TEXTAREA')
  ok(focused, '焦点没落进输入框 —— 这条用例的前提不成立')
  await press('y', 'KeyY', ['control'])
  // 读剪贴板要走一趟 IPC,再加一次 React 重渲染 —— 给足两帧。
  await sleep(300)
  const v = await api(M.page, () => {
    const el = document.querySelector('.composer textarea, textarea')
    return el ? el.value : '(没找到输入框)'
  })
  ok(v.includes(MARK), `输入框里是「${v}」—— ⌃Y 没把系统剪贴板里那份粘进来`)
})

// ─────────────────────────────────────────────────────────────────────────────
// E4 ★ ⌘V 还回去了 —— 主进程不再抢它
// ─────────────────────────────────────────────────────────────────────────────
//
// **这条 2026-08-15 翻了个面。** 原文是「⌘V 不再粘贴(代价如实生效)」—— 那时 `page-up`
// 占着 `meta+v`,store.ts 把它记成「这一整套键位里最重的一笔」。⌥ 接过 Meta 之后
// `page-up` 搬去了 `alt+v`,⌘V 整个还给了系统粘贴。
//
// ── 判据:**这一记有没有到达渲染层** ─────────────────────────────────────────
// 和 E2 同一套手法,理由也同一个:主进程接管一记键的动作就是 `preventDefault()`,
// 那正好意味着渲染层收不到它。⌘V 现在没人绑 ⇒ 它该原样穿过去。
//
// ⚠️ **不能**直接断言"剪贴板里那段被粘进来了":⌘V 的真正落点是 NSMenu 的 `{ role:
//    'editMenu' }`,而 sendInputEvent 不经 NSMenu(见文件头)。真机手按才验得到粘贴本身。
//    这里量的是**必要条件**:主进程放行了。放行不了,粘贴一定不可能发生。
//
// 自带对照组 ⌘I(`focus-input`,走 channel 投递)—— 它**该**被吞掉。少了它,「⌘V 收到了」
// 这个断言在记账器坏掉时会变成永远成立的废话。
await check('E4', '★ ⌘V 不再被主进程吞掉(它还给了系统粘贴)', async () => {
  await api(M.page, () => {
    window.__seen = []
    window.__tap = (e) => window.__seen.push(e.code)
    window.addEventListener('keydown', window.__tap, true)
  })
  await press('i', 'KeyI', ['meta']) // 对照组:该被吞
  await sleep(150)
  await press('v', 'KeyV', ['meta']) // 被测的那记:该放行
  await sleep(250)
  const seen = await api(M.page, () => {
    window.removeEventListener('keydown', window.__tap, true)
    return window.__seen
  })
  ok(
    !seen.includes('KeyI'),
    `对照组:⌘I 该被主进程吞掉(它是 focus-input)。收到了 ${seen.join('、') || '空'} —— ` +
      `记账器或注入通道坏了,下面那条不算数`
  )
  ok(
    seen.includes('KeyV'),
    `⌘V 没到渲染层 —— 说明主进程还在抢它(page-up 那条该已经搬到 ⌥V 了)。实际收到 ${seen.join('、') || '空'}`
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// E5 ★ 对话记录里 ⌃N 走的是**一行**,不是一个气泡
// ─────────────────────────────────────────────────────────────────────────────
await check('E5', '★ ⌃N 在对话里走一行(不是一个气泡)', async () => {
  // ⌥M j c —— 跳进对话记录。
  await press('m', 'KeyM', ['alt'])
  await sleep(250)
  await press('j', 'KeyJ')
  await sleep(150)
  await press('c', 'KeyC')
  await sleep(250)
  const where = () =>
    api(M.page, () => {
      const s = getSelection()
      if (!s || s.rangeCount === 0) return null
      const r = s.getRangeAt(0)
      const el = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer
      return {
        row: el?.closest?.('[data-row]')?.getAttribute('data-row') ?? null,
        off: r.startOffset,
        // ⚠️ 只报 offset **分不清**「没动」和「动到了下一段的开头」—— 两者的 offset 都是 0,
        //    只是落在不同的文本节点上。探针第二版就被这个骗过一次。把落点那段文字也带上。
        at: (r.startContainer.textContent ?? '').slice(0, 12)
      }
    })

  // 先到最上面。⚠️ 那儿是**提问气泡**,而它只有一行 —— 从它身上按 ⌃N 当然会跨到下一个气泡
  //    (探针第一版就是这么写错的:把"一行的气泡里走不动"当成了"跨气泡是 bug")。
  //    所以要先 ⌃N 一次落进下面那个**四行**的回答气泡,再从那儿量。
  //
  // ⚠️ `M-<`(缓冲区开头)2026-08-15 起是 **⌥⇧,** 而不是 ⌘⇧, —— 整个 Meta 半边搬到了 ⌥。
  await press(',', 'Comma', ['alt', 'shift'])
  await sleep(150)
  await press('n', 'KeyN', ['control'])
  await sleep(150)
  const before = await where()
  ok(before !== null, '⌥⇧, + ⌃N 之后没有光标 —— 点光标压根没落下来')

  await press('n', 'KeyN', ['control'])
  await sleep(150)
  const after = await where()
  ok(after !== null, '⌃N 之后光标没了')
  ok(
    after.row === before.row && (after.off !== before.off || after.at !== before.at),
    `⌃N 从 ${JSON.stringify(before)} 走到了 ${JSON.stringify(after)} —— 一个四行的气泡里,` +
      `⌃N 该在它内部走一行,跨气泡是 ⌥} 的活`
  )

  // 反过来钉一遍:**跨气泡是 `⌥{` / `⌥}` 的活**(2026-08-15 之前写作 ⌘{ / ⌘})。
  // ⚠️ 这儿用**往回**那一记(⌥{),不用 ⌥}:种子里只有两个气泡,而光标此刻在**最后一个**上,
  //    ⌥} 无处可去(runPointCommand 里"到头了就原地不动"是对的行为)。探针第四版
  //    就红在这个上面 —— 断言红了,可红的是用例的前提,不是被测的东西。
  await press('[', 'BracketLeft', ['alt', 'shift'])
  await sleep(150)
  const jumped = await where()
  ok(
    jumped !== null && jumped.row !== after.row,
    `⌥{ 之后还在 ${JSON.stringify(jumped)} —— 它该跨到上一个气泡(⌃N 走行,⌥{/⌥} 走气泡)`
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// E6 ★ ⌃⎵ 之后移动就是选中,⌥W 拿得走
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ `M-w` 2026-08-15 起落在 **⌥W**(此前占着 ⌘W)。sendInputEvent 不做字形合成,
//    所以 keyCode 照写 `w`,不写 ⌥W 的合成字形 `∑`。
await check('E6', '★ ⌃⎵ 设标记 → ⌃N → ⌥W 复制到剪贴板', async () => {
  await setClipboard('(还没复制)')
  await press('space', 'Space', ['control'])
  await sleep(120)
  await press('n', 'KeyN', ['control'])
  await sleep(120)
  await press('e', 'KeyE', ['control'])
  await sleep(120)
  const picked = await api(M.page, () => String(getSelection() ?? ''))
  ok(picked.length > 0, '⌃⎵ 之后移动没有长出选区')
  await press('w', 'KeyW', ['alt'])
  await sleep(250)
  const clip = await getClipboard()
  eq(clip, picked, `剪贴板里是「${clip}」,选中的是「${picked}」`)
})

// ─────────────────────────────────────────────────────────────────────────────
// E7 ★ ⌘W 关标签 —— 2026-08-15 从 `M-w` 手里拿回来的
// ─────────────────────────────────────────────────────────────────────────────
//
// **这条也翻了个面。** 原文是「⌘W 不再关闭对话标签(它成了「复制区域」)」。⌥ 接过 Meta
// 之后 `kill-ring-save` 搬去 ⌥W(见 E6),⌘W 整个还给了「关闭当前对话」—— 浏览器惯例。
// 关**窗**仍然是 ⇧⌘W(menu.ts 那道防误触没动,那是用户自己要的)。
//
// ⚠️ 先建一个再关:`closeTab` 里有一条「同项目里至少留一个」(App.tsx),只剩一个时关掉会
//    当场补一个空的 —— 那时标签数**不变**,这条断言会红在一个和键位无关的原因上。
await check('E7', '★ ⌘W 关掉当前对话标签(那条键位拿回来了)', async () => {
  const n0 = await api(M.page, () => document.querySelectorAll('.tabbar .tab').length)
  // ⌥M t n = 新建对话
  await press('m', 'KeyM', ['alt'])
  await sleep(250)
  await press('t', 'KeyT')
  await sleep(150)
  await press('n', 'KeyN')
  await sleep(500)
  const n1 = await api(M.page, () => document.querySelectorAll('.tabbar .tab').length)
  eq(n1, n0 + 1, '前提:⌥M t n 该新建一个对话标签')

  await press('w', 'KeyW', ['meta'])
  await sleep(400)
  const n2 = await api(M.page, () => document.querySelectorAll('.tabbar .tab').length)
  eq(n2, n0, `⌘W 没把标签关掉 —— 它还没从 M-w 手里拿回来(实际 ${n1} → ${n2})`)
})

// ─────────────────────────────────────────────────────────────────────────────
// E8 ★ ⌥X 弹出 M-x 命令面板(⌘X 还给了剪切)
// ─────────────────────────────────────────────────────────────────────────────
//
// `run-command` 就是 emacs 的 `M-x`,2026-08-15 起落在 **⌥X**(此前 ⌘X)。
// 反面那半先按:⌘X 不该再弹面板 —— 它归 NSMenu 的「剪切」。同 E4 的免责声明,这里
// 证不了"剪切真的发生了"(sendInputEvent 不经 NSMenu),只证得了**主进程不再抢它**。
await check('E8', '★ ⌥X 弹出 M-x 命令面板(⌘X 不再是它)', async () => {
  await press('x', 'KeyX', ['meta'])
  await sleep(250)
  const stolen = await api(M.page, () => !!document.querySelector('.helm'))
  ok(!stolen, '⌘X 还在弹 M-x 面板 —— run-command 没让出这记键(它该搬到 ⌥X 了)')

  await press('x', 'KeyX', ['alt'])
  await sleep(250)
  const w = await api(M.page, () => {
    const el = document.querySelector('.helm')
    return el ? Math.round(el.getBoundingClientRect().width) : 0
  })
  ok(w > 0, `.helm 的宽度是 ${w}`)
  await press('escape', 'Escape')
  await sleep(150)
})

// ─────────────────────────────────────────────────────────────────────────────
// E9 ⌃U 的等待态**看得见**
// ─────────────────────────────────────────────────────────────────────────────
//
// 它会吃掉裸数字键 —— 吃掉按键的状态不画出来,表现就是"键盘突然不好使了"。
await check('E9', '★ ⌃U 5 的等待态画在状态条上', async () => {
  await press('i', 'KeyI', ['meta']) // 回到输入框
  await sleep(200)
  await press('u', 'KeyU', ['control'])
  await sleep(150)
  await press('5', 'Digit5')
  await sleep(200)
  const hint = await api(M.page, () => document.querySelector('.macrobar__arg')?.textContent ?? '')
  ok(hint.includes('5'), `状态条上是「${hint}」—— 等待态没画出来`)
  await press('g', 'KeyG', ['control']) // ⌃G 取消
  await sleep(200)
  const gone = await api(M.page, () => document.querySelector('.macrobar__arg')?.textContent ?? '')
  eq(gone, '', `⌃G 之后还留着「${gone}」`)
})

// ─────────────────────────────────────────────────────────────────────────────
// E10 ★★ minibuffer 是**叠**上去的一层 —— 底栏开着时 ⌥P 是「翻历史」
// ─────────────────────────────────────────────────────────────────────────────
//
// **这条 2026-08-15 换了见证。** 原文量的是「minibuffer 开着时 ⌘P 不弹快速打开」——
// 那时 `minibuffer-history-prev` 占着 `meta+p`,和 `quick-open`(⌘P)**同签名、不同层**,
// 于是"层栈有没有通到主进程"能被一条断言直接看见。⌥ 接过 Meta 之后它搬去了 `alt+p`,
// 而 `alt+p` 在别的层里没人绑 ⇒ **那个跨层冲突的见证没有了**。
//
// ⚠️ 原文这儿记着一个**真实退化**:「底栏开着时按 ⌘P 会弹出快速打开」(emacs 那边
//    `enable-recursive-minibuffers` 默认是关的,正确行为是压住)。2026-08-17 之后**这个
//    现场没了** —— ⌘P 解绑,「找文件」搬去 `C-x C-f`。
//    但那个洞**没修**,只是换了记键:此刻底栏开着时按 `C-x C-f` 仍然会开出 helm。
//    真正拦它的是主进程 fire 分支里的 blockedByMinibuffer(见 shared/commands.ts 的
//    READS_MINIBUFFER_ACTIONS —— quick-open 在里面),所以这条路**现在是拦得住的**;
//    拦不住的是「不读输入的那些面板类命令」,那条要动主进程路由,仍然超出键位改造的范围。
//    **minibuffer 分层本身不撤**:它仍然是 ⌥P/⌥N 在底栏里被解析成"翻历史"的原因,
//    也就是下面这条量的东西。
//
// 链条和原来一样长,只是换了个出口:
//   渲染层 pushLayer('minibuffer') → IPC 上报层栈 → 主进程 resolveKey 从内往外查 →
//   命中 minibuffer-history-prev(renderer-local)→ **不投递、不 preventDefault** →
//   原样放行回渲染层 → minibuffer 的 onKey 按签名认出它 → 翻出上一次起的名字。
// 这条链上任何一环断了,底栏里按 ⌥P 就什么都翻不出来。
//
// 用「⌥M k w(给宏起名字)」把底栏叫出来,是因为它是最短的一条路:录一段宏就够,不需要
// 一个 git 仓库(magit 那 40 处走的是同一个 readString),而且它是带 `historyKey` 的。
await check('E10', '★★ 底栏开着时 ⌥P 翻得出上一次起的名字', async () => {
  const leader = async (...seq) => {
    await press('m', 'KeyM', ['alt'])
    await sleep(220)
    for (const [k, c] of seq) {
      await press(k, c)
      await sleep(200)
    }
  }
  // ⌥M k s 开始录 → ⌥M t n 记一步 → ⌥M k s 停
  await leader(['k', 'KeyK'], ['s', 'KeyS'])
  await leader(['t', 'KeyT'], ['n', 'KeyN'])
  await leader(['k', 'KeyK'], ['s', 'KeyS'])

  // 第一次起名字:打 "aaa" 回车 —— 这一下把它写进 `macro-name` 那个历史环。
  // ⚠️ 打字和回车走 Playwright 的键盘(CDP),**不是** sendInputEvent:CDP 那条路不经
  //    before-input-event,而往输入框里塞字本来就不需要它。真正要量主进程路由的是下面
  //    那一记 ⌥P,**那记必须用 press()**。
  await leader(['k', 'KeyK'], ['w', 'KeyW'])
  await sleep(350)
  ok(
    await api(M.page, () => !!document.querySelector('.minibuf')),
    '底栏第一次没弹出来 —— 这条用例的前提不成立'
  )
  await M.page.keyboard.type('aaa')
  await sleep(150)
  await M.page.keyboard.press('Enter')
  await sleep(400)
  ok(!(await api(M.page, () => !!document.querySelector('.minibuf'))), '回车没把底栏收掉')

  // 第二次起名字。存下之后 `macroRef.current.steps` 并没有被清掉,所以不用重录一遍。
  await leader(['k', 'KeyK'], ['w', 'KeyW'])
  await sleep(350)
  const open = await api(M.page, () => ({
    there: !!document.querySelector('.minibuf'),
    v: document.querySelector('.minibuf__input')?.value ?? null
  }))
  ok(open.there, '底栏第二次没弹出来 —— 这条用例的前提不成立')
  eq(open.v, '', `底栏一开就是「${open.v}」—— 这条用例要的是个空起点`)

  // ★ 核心断言:⌥P 翻出上一次那个名字。
  await press('p', 'KeyP', ['alt'])
  await sleep(300)
  const after = await api(M.page, () => ({
    v: document.querySelector('.minibuf__input')?.value ?? null,
    still: !!document.querySelector('.minibuf')
  }))
  eq(
    after.v,
    'aaa',
    `⌥P 之后框里是「${after.v}」—— minibuffer 那一层没进主进程的层栈,或者这记键在半路被谁吞了`
  )
  ok(after.still, '底栏被 ⌥P 挤掉了')

  // Esc 走取消链的最内一档,收干净(不然后面的用例会踩在它上面)。
  await press('escape', 'Escape')
  await sleep(250)
  const gone = await api(M.page, () => !!document.querySelector('.minibuf'))
  ok(!gone, 'Esc 没关掉底栏')
})

// ⚠️ close 必须在 report 之前,而且不能漏 —— report() 不接参数、也不关应用(它只统计)。
await M.app.close()
process.exit(report() ? 0 : 1)
