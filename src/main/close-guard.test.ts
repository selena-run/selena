// ⌘W 这一记归谁 —— 以及关整扇窗之前那句确认。两件事一起守,因为它们是同一次修复的两半。
//
// ── 这条测试在防的那个具体坏结果 ────────────────────────────────────────────
// 「按 ⌘W 想关掉当前标签,整扇窗连着所有对话一起关掉。」2026-08-14 现场踩到
// (当时 ⌘W 上坐着的是 emacs 的「复制区域」,坏得更难看:选中一段字按下去窗就没了)。
//
// 根因不在渲染层:`routeShortcut` 对 renderer-local 那一族走的是「解析得出来但 canFire 为 false
// ⇒ **返回 false 放行**」,而 mac 上「放行」不等于「落回页面」,等于**落进 NSMenu** ——
// Electron 默认菜单的 Window→Close 占着 ⌘W,页面的 keydown 一次都没收到。
//
// ⚠️ 2026-08-15「⌥ 接管 Meta」之后 ⌘W 上换成了 `close-tab`(channel 投递,routeShortcut
//    会 preventDefault,抢得到),`M-w` 搬去了 ⌥W。**但这个文件一条都不撤**:
//    ① 关窗留在 ⇧⌘W 是**用户自己要的防误触**(他原话:「很容易误操作」),和 Meta 归谁无关;
//    ② 上面那条 renderer-local 落进 NSMenu 的机制**照旧成立**,只是眼下没有 renderer-local
//       命令坐在菜单加速键上了(那一族全在 ⌃ 和 ⌥ 上,默认菜单一个都不占)。
//       哪天有人把某条 renderer-local 命令绑到 ⌘ 上,这段话就是现成的诊断书。
//
// ── 为什么只能在源码层守 ────────────────────────────────────────────────────
// 菜单加速键那条路 **e2e 探针够不着**:`e2e/emacs-keys-probe.mjs` 走的是
// `webContents.sendInputEvent`,那是**注进 before-input-event** 的,压根不经过 NSMenu。
// 所以 `npm run e2e:emacs` 十条全绿**不能**证明 ⌘W 在真机上可用 —— 它当时正是全绿的。
// 真要跑一遍只能人手按(见文末那段复现步骤)。范式同 background-window.test.ts。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { RESERVED_SIGNATURES, defaultKeybindings } from '../shared/store'

const MENU = readFileSync(new URL('./menu.ts', import.meta.url), 'utf8')
const INDEX = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
// P4-8(2026-09-06):routeShortcut 整个搬去了 shortcut-router.ts —— 下面两条断言问的是
// "⌘W 那一支在键盘路由里接得对不对",跟过去,不然测的是一份已经空了的旧文本,静默失效。
const SHORTCUT_ROUTER = readFileSync(new URL('./shortcut-router.ts', import.meta.url), 'utf8')
// 2026-08-16:确认框搬进渲染层之后,这个守卫**横跨三个进程**了 —— 主进程发问、preload 架桥、
// 渲染层画框作答。断言跟着过去,否则"改坏了"只在真机上看得见。
const OVERLAYS = readFileSync(
  new URL('../renderer/src/overlays.tsx', import.meta.url),
  'utf8'
)
const APP = readFileSync(new URL('../renderer/src/App.tsx', import.meta.url), 'utf8')
const PRELOAD = readFileSync(new URL('../preload/api/system.ts', import.meta.url), 'utf8')

/**
 * 只留代码,注释全剥掉。
 *
 * 少了这一步,下面那条「不许出现 `role: 'windowMenu'`」会被 menu.ts **文件头**里
 * 「不能用 `{ role: 'windowMenu' }`」那句解释文字打红 —— 一条对着自己的说明文档报警的测试。
 */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
}

const MENU_CODE = codeOnly(MENU)

/** `'Shift+Cmd+W'`(Electron 的写法)→ `'meta+shift+w'`(inputSignature 的规范序)。 */
function acceleratorToSignature(accel: string): string {
  const parts = accel.toLowerCase().split('+')
  const key = parts[parts.length - 1]
  const has = (...names: string[]): boolean => names.some((n) => parts.includes(n))
  let sig = ''
  if (has('cmd', 'command', 'meta', 'super')) sig += 'meta+'
  if (has('ctrl', 'control')) sig += 'ctrl+'
  if (has('alt', 'option')) sig += 'alt+'
  if (has('shift')) sig += 'shift+'
  return sig + key
}

/** menu.ts 里声明的「关闭窗口」加速键。 */
function closeAccelerator(): string {
  const m = /CLOSE_WINDOW_ACCELERATOR\s*=\s*'([^']+)'/.exec(MENU)
  expect(m, 'menu.ts 里没有 CLOSE_WINDOW_ACCELERATOR 了 —— 它改名了就把这个测试一起改').toBeTruthy()
  return m![1]
}

describe('★ ⌘W 归「关闭标签」,不归系统的「关闭窗口」', () => {
  it('★ 关闭窗口的加速键不是 ⌘W', () => {
    // 这一条红了就是那个 bug 回来了:想关一个标签,整扇窗一起关掉。
    expect(acceleratorToSignature(closeAccelerator()), '⌘W 归 close-tab').not.toBe('meta+w')
  })

  it('★ Window 那一档必须手写 —— role: windowMenu 里的 Close 恒是 ⌘W', () => {
    // MenuItem 造好之后 accelerator 是只读的,所以"用 role 再改一下"这条路不存在:
    // 一旦有人图省事把这一档换回 role,⌘W 当场又被系统拿走,而且没有任何报错。
    expect(MENU_CODE).not.toMatch(/role:\s*'windowMenu'/)
    expect(MENU_CODE, '「关闭窗口」那一项必须自带 accelerator').toMatch(
      /label:\s*'关闭窗口'[\s\S]{0,200}accelerator:\s*CLOSE_WINDOW_ACCELERATOR/
    )
  })

  // ── 2026-08-16:「⇧⌘W 没有关闭窗口的效果,但会失焦」──────────────────────────
  // Electron 39.8.10 的 MenuItem#click 逐字是
  //   `execute(role, focusedWindow, focusedWebContents) || (typeof click === 'function' ? click(…) : …)`,
  // 而 Electron 传进去的 focusedWindow 就是 `BrowserWindow.getFocusedWindow()`。
  // 实测(e2e/close-window-probe.mjs)这一项的 `selector` 是 **null** —— 于是窗口一旦不是
  // key window,`execute` 返回 false、selector 那条退路也不存在,整条菜单项就是**彻底的
  // no-op**:不关窗、不报错、没有任何反馈。而下面那个确认框当时是 window-modal sheet,
  // 挂上去的第一件事正是把父窗口从 key window 上踢下来 —— 一按就把自己锁进了这个状态。
  it('★ 关闭窗口那一项走 click,**不许挂 role: close** —— role 那条在窗口非 key 时是 no-op', () => {
    // 2026-08-17 把 role 整个去掉了:留着它,动作就走 roles.execute 那条判定,而上面那段
    // 说的死结让它在没有 key window 时彻底静默。现在 click 是唯一动作 —— 我们自己的代码,
    // 窗口自己找,一定跑得到。
    expect(MENU_CODE, '「关闭窗口」那一项不该再挂 role: close').not.toMatch(/role:\s*'close'/)
    expect(MENU_CODE, '「关闭窗口」那一项必须有 click').toMatch(
      /label:\s*'关闭窗口'[\s\S]{0,400}click:\s*\(/
    )
    // 兜底的意义全在这个链上:传进来的没有就自己找,一个都找不到才放弃。
    expect(MENU_CODE, 'click 里要自己把窗口找出来').toMatch(
      /getFocusedWindow\(\)\s*\?\?\s*BrowserWindow\.getAllWindows\(\)\[0\]/
    )
  })

  // 让位的收款方是谁,2026-08-15 换过一次:08-14 到 08-15 之间是 `kill-ring-save`(M-w),
  // 现在是 `close-tab` —— ⌥ 接过 Meta 之后 M-w 落到了 ⌥W。收款方换人不改变这条测试的作用:
  // 它守的是「⌘W 上必须真的坐着一条 Selena 的命令」,否则关窗让位就成了纯粹的损失。
  it('★ 默认键位里 close-tab 是 meta+w(mac)—— 这才是让位的收款方', () => {
    expect(defaultKeybindings('darwin')['close-tab']).toBe('meta+w')
  })

  // ⌥W 那一头也钉住:M-w 掉回 meta+w 的话,上面那条会先红,但错误信息会指向 close-tab,
  // 查起来绕远路。这一条让「M-w 搬家了」自己报自己的名。
  it('★ kill-ring-save 在 alt+w(mac)—— M-w 的字面对应,不再和 ⌘W 抢', () => {
    expect(defaultKeybindings('darwin')['kill-ring-save']).toBe('alt+w')
  })

  it('meta+w 不在保留键表里 —— 它已经归我们了,再警告就是假警报', () => {
    // 留着的话设置页会对着一个我们自己占着的键说"系统占着呢",而用户按了它确实关标签。
    expect(RESERVED_SIGNATURES.find((r) => r.sig === 'meta+w')).toBeUndefined()
  })

  it('★ 新的关闭窗口键位登记进了保留键表(两处必须同步)', () => {
    // 漏登记的表现就是这次的成因:设置页的撞车检测对它一无所知,默认键位表能大摇大摆
    // 绑上一个系统占着的键 —— ⌘W 当初正是这么绑上去的。
    const sig = acceleratorToSignature(closeAccelerator())
    const hit = RESERVED_SIGNATURES.find((r) => r.sig === sig)
    expect(hit, `menu.ts 用了 ${sig},RESERVED_SIGNATURES 里却没有它`).toBeTruthy()
    expect(hit!.darwin, '菜单只在 darwin 上装').toBe(true)
  })

  // ── 键盘那条路 ──────────────────────────────────────────────────────────────
  // 关窗**不挂在 NSMenu 上**:主进程的 before-input-event 认这一记,菜单项留着当鼠标入口
  // + 键帽提示。菜单那条路 e2e 永远够不着(文件头那段),而 before-input-event 收得到。
  describe('★ 关窗走主进程的键盘路由,不只挂在 NSMenu 上', () => {
    /**
     * ★ 2026-08-17 的回归闸。⇧⌘W **在 Electron 里是一记拿不到的键**:e2e/nsmenu-probe.mjs
     * 用 System Events 发真 CGEvent 量到主进程 before-input-event 收不到、渲染层 keydown
     * 收不到、`mainWindow.on('close')` 不触发,连 `setApplicationMenu(null)` 摘掉整个菜单
     * 之后都照样收不到(同一支探针里 ⌘P/⌘M/⌥M/⌘W/⇧⌘T/⌥⌘W/⌃⌘W 全部收得到,⇧⌘T 那条
     * 排除了"双修饰键发不出去"这种解释)。Chromium 的 reserved 表里 ⇧⌘W = Close Window。
     *
     * ⚠️ 它红了不是"测试过时了",是**有人把一个应用层拦不住的键装回来了**。那个 bug 的
     *    表现是静默的(按下去毫无反馈,或者绕过守卫直接关窗),而除 nsmenu-probe 之外没有
     *    任何一支自动化能发现它 —— 其余全走 sendInputEvent,天然绕过这一截。
     */
    it('★★ 关窗键不许是 ⇧⌘W —— 那一记 Electron 根本收不到(2026-08-17 实测)', () => {
      expect(
        acceleratorToSignature(closeAccelerator()),
        'e2e/nsmenu-probe.mjs 量过:⇧⌘W 主进程/渲染层/close 事件三处全空,摘掉菜单也收不到'
      ).not.toBe('meta+shift+w')
    })

    it('★ 加速键与签名是同一记键 —— 写岔了就是「菜单栏印着键帽,按下去没反应」', () => {
      const m = /CLOSE_WINDOW_SIGNATURE\s*=\s*'([^']+)'/.exec(MENU)
      expect(m, 'menu.ts 里没有 CLOSE_WINDOW_SIGNATURE —— 它改名了就把这个测试一起改').toBeTruthy()
      expect(m![1], `加速键是 ${closeAccelerator()}`).toBe(acceleratorToSignature(closeAccelerator()))
    })

    it('★ routeShortcut 里真的接了这一记 —— 而且是 close() 不是 destroy()', () => {
      // destroy() 会**绕过** close 事件,也就绕过整个守卫 —— 那是"没问就关了",
      // 正是这个文件下半部分守的那件事。
      expect(SHORTCUT_ROUTER, 'routeShortcut 里没有 CLOSE_WINDOW_SIGNATURE 那一支').toMatch(
        /sig === CLOSE_WINDOW_SIGNATURE[\s\S]{0,400}\.close\(\)/
      )
      expect(SHORTCUT_ROUTER, '关窗那一支不许用 destroy(会绕过守卫)').not.toMatch(
        /sig === CLOSE_WINDOW_SIGNATURE[\s\S]{0,400}\.destroy\(\)/
      )
    })

    // 位置纪律:等待态里的 ⇧⌘W 归 resolveLeaderKey 管(它 exit + retry,再掉下来执行)。
    // 排到等待态前面 = 「前缀键按到一半时 ⇧⌘W 仍然关窗」,而那正是 leader 那套要避免的。
    it('★ 排在 leader 等待态之后 —— 前缀键按到一半时这一记该先归 leader', () => {
      const leaderAt = SHORTCUT_ROUTER.indexOf('if (leader.active) {')
      const closeAt = SHORTCUT_ROUTER.indexOf('if (sig === CLOSE_WINDOW_SIGNATURE) {')
      expect(leaderAt).toBeGreaterThan(-1)
      expect(closeAt).toBeGreaterThan(-1)
      expect(closeAt, '关窗那一支跑到等待态前面去了').toBeGreaterThan(leaderAt)
    })
  })

  it('菜单在 createWindow 之前装 —— 晚了那扇窗会先按旧加速键响应一段', () => {
    const menuAt = INDEX.indexOf('installAppMenu(')
    const windowAt = INDEX.indexOf('createWindow()\n')
    expect(menuAt, 'index.ts 里没调 installAppMenu').toBeGreaterThan(-1)
    expect(windowAt).toBeGreaterThan(-1)
    expect(menuAt).toBeLessThan(windowAt)
  })
})

describe('关整扇窗之前问一句', () => {
  /** `close` 处理器的函数体(声明处 → 缩进两格的收尾 `})`)。 */
  function closeBody(): string {
    const start = INDEX.indexOf("mainWindow.on('close', (e)")
    expect(start, "index.ts 里没有 close 守卫了 —— 它搬家了就把这个测试一起搬走").toBeGreaterThan(-1)
    const end = INDEX.indexOf('\n  })', start)
    expect(end).toBeGreaterThan(start)
    return INDEX.slice(start, end)
  }

  /** 兜底那扇**原生**框(`askNative` 的函数体)。 */
  function nativeBody(): string {
    const start = INDEX.indexOf('const askNative = (')
    expect(start, 'index.ts 里没有 askNative 了 —— 原生兜底整个没了?').toBeGreaterThan(-1)
    const end = INDEX.indexOf('\n  }\n', start)
    expect(end).toBeGreaterThan(start)
    return INDEX.slice(start, end)
  }

  /** 收渲染层那句回答的处理器(`onCloseAnswer`)。 */
  function answerBody(): string {
    const start = INDEX.indexOf('const onCloseAnswer = (')
    expect(start, 'index.ts 里没有 onCloseAnswer 了').toBeGreaterThan(-1)
    const end = INDEX.indexOf('\n  }\n', start)
    expect(end).toBeGreaterThan(start)
    return INDEX.slice(start, end)
  }

  it('★ 后台模式直接放行 —— 否则整套 e2e 挂死在一个没人按的弹窗上', () => {
    expect(closeBody()).toMatch(/if\s*\(BACKGROUND_MODE[^)]*\)\s*return/)
  })

  it('★ 退出路上不二次打扰,而且用的是 appQuitting 不是 quitting', () => {
    const body = closeBody()
    expect(body).toMatch(/appQuitting/)
    // `quitting` 是**安卓模拟器**那条路的记号,只在 emulatorRunning() 为真时才置位 ——
    // 拿它当"正在退出"用,没跑模拟器时 ⌘Q 会先被这个守卫拦下弹一个没人看的窗。
    // `\bquitting\b` 抓的是那个**小写开头**的老变量;`appQuitting` 里没有小写 q,抓不到它。
    expect(body, 'quitting 是模拟器那条路的记号,不是"正在退出"').not.toMatch(/\bquitting\b/)
    // 2026-11-07 起 before-quit 第一行是 ⌘Q 那道确认(quit-guard.ts,11-11 起每次都问),appQuitting 紧跟
    // 在它放行之后立。剥掉注释再量,否则中间那段说明文字会把距离撑爆、让这条对着注释长度报警。
    expect(codeOnly(INDEX), 'before-quit 里必须立 appQuitting 这面旗').toMatch(
      // 2026-11-11 中间又多了重装脚本那几行标记检查,距离放到 400;顺序由 quit-guard.test.ts 那条钉死。
      /app\.on\('before-quit'[\s\S]{0,400}appQuitting\s*=\s*true/
    )
  })

  // ── 2026-08-16:「测试过程中关闭窗口会有系统弹窗」──────────────────────────────
  // 用户原话。这句确认在此之前是 dialog.showMessageBox 弹的系统面板(Electron 图标、系统
  // 按钮、系统字体),和 Selena 整套皮完全两回事。现在改成主进程发问、渲染层画框。
  it('★★ 常规路径先问渲染层,不是直接弹系统框', () => {
    const body = closeBody()
    // P4-1(2026-09-06)之后是 CH.closeGuard.ask 引用,不再是字面量,见上面 close-guard.test.ts
    // 顶上「preload 架好了三条通道」那条注释。
    // 2026-11-11 起问题带正文(closeText(),和 ⌘Q 那句同一套计数),原生兜底也吃同一份。
    expect(body, "守卫要把问题发给渲染层,带上正文").toMatch(/wc\.send\(CH\.closeGuard\.ask,\s*text\)/)
    expect(body, '正文要在发问前现算').toMatch(/const text = closeText\(\)/)
    // 这一条才是这次改动的**闸**:守卫自己不许再直接弹原生框。原生框只能从 askNative 出去,
    // 而 askNative 的两个调用点都带着"渲染层不能作答"的前提(见下面两条)。
    expect(body, '常规路径不许出现 showMessageBox —— 它只归 askNative').not.toMatch(
      /showMessageBox/
    )
  })

  it('★ 渲染进程已经不在了 ⇒ 直接走原生兜底(连问都问不出去)', () => {
    expect(closeBody()).toMatch(
      /wc\.isDestroyed\(\)\s*\|\|\s*wc\.isCrashed\(\)[\s\S]{0,200}askNative\(text\)/
    )
  })

  it('★★ 渲染层没应声 ⇒ 计时器到点退回原生框(白屏时唯一的退路)', () => {
    // 没有这一条,渲染层一白屏这扇窗就成了**关不掉、而且连问都问不出来**的死窗 ——
    // 比原来那个系统弹窗糟得多。ack 必须是"框真的画出来了",不是"JS 收到了消息",
    // 那两件事恰好在白屏时分岔(所以 App.tsx 里 showing() 在 effect 里发,见下面那条)。
    const body = closeBody()
    expect(body, '要有兜底计时器').toMatch(/setTimeout\([\s\S]{0,600}askNative\(text\)/)
    expect(body, '计时器的时长要是个具名常量,别埋一个裸数字').toMatch(/CLOSE_ACK_MS/)
    expect(INDEX, 'CLOSE_ACK_MS 得真的定义了').toMatch(/const CLOSE_ACK_MS\s*=\s*\d+/)
    // 超时之后**必须留一笔**:这一句是"我按了 ⇧⌘W,弹出来的却是个系统框"唯一的线索。
    expect(body).toMatch(/console\.(warn|error)\(/)
  })

  it('★★ "正在问"是三态不是布尔 —— 否则迟到的回答会关掉一扇已经被取消的窗', () => {
    // ACK 超时退回原生框之后,渲染层那句迟到的回答仍然会到。两态分不清是谁在问,
    // 就会出现"点了原生框的取消、窗口却被那句迟到的确认关掉"—— 一个没有报错的坏法。
    expect(INDEX).toMatch(/let closeAsking:\s*'renderer'\s*\|\s*'native'\s*\|\s*null/)
    expect(closeBody(), '框已经在问就别再问一次(连按 ⇧⌘W 不该叠出一摞)').toMatch(
      /if\s*\(closeAsking\)\s*return/
    )
    expect(answerBody(), '只认"此刻正在等渲染层"那一档的回答').toMatch(
      /closeAsking\s*!==\s*'renderer'[\s\S]{0,40}return/
    )
  })

  it('确认之后要能真关掉(答案是异步来的)', () => {
    expect(answerBody(), '确认后置 flag 再 close(),否则那一次又会被自己拦住').toMatch(
      /closeConfirmed\s*=\s*true[\s\S]{0,80}mainWindow\.close\(\)/
    )
    expect(nativeBody(), '原生兜底那条路同理').toMatch(
      /closeConfirmed\s*=\s*true[\s\S]{0,80}mainWindow\.close\(\)/
    )
  })

  it('★ 窗口销毁时要把那对 ipcMain 监听摘掉 —— 点 Dock 会再建一扇窗', () => {
    // 不摘的话监听会随着"关窗 → 点 Dock 再开"越堆越多,而旧的那些捏着**已经销毁**的
    // mainWindow —— 表现是关第二扇窗时抛 "Object has been destroyed"。
    const start = INDEX.indexOf("mainWindow.on('closed'")
    expect(start).toBeGreaterThan(-1)
    const body = INDEX.slice(start, INDEX.indexOf('\n  })', start))
    expect(body).toMatch(/removeListener\(CH\.closeGuard\.showing/)
    expect(body).toMatch(/removeListener\(CH\.closeGuard\.answer/)
  })

  // ── 原生框留在这儿,但只剩「兜底」一个身份。下面几条是它原来那批断言,一条没撤 ──────
  it('★ 兜底的原生框不挂在窗口上 —— 挂上就是 sheet,而这扇窗上的 sheet 看不见', () => {
    // 传了 parent 拿到的是 window-modal sheet:从父窗口标题栏下缘滑出、绘制寄生在父窗口
    // 的窗口层上。而这扇窗是 hiddenInset + backgroundColor '#00000000' + vibrancy,
    // 透明无标题栏窗口上挂 sheet 在 macOS 上是已知的脆弱组合 —— 用户看到的就是
    // 「窗口没关掉,但失焦了」(失焦 = sheet 确实挂上并抢走了 key window)。
    // 不传 parent 是一扇独立的应用级模态面板,自己绘制,一定看得见。
    expect(nativeBody(), 'showMessageBox 不许传 mainWindow').not.toMatch(
      /showMessageBox\(\s*mainWindow/
    )
    expect(nativeBody()).toMatch(/showMessageBox\(\{/)
  })

  it('★ 兜底框的默认项是「取消」—— 回车和 Esc 都得落在什么都不发生的那一个上', () => {
    const body = nativeBody()
    // 第二颗的字随平台变(「关闭窗口」/「关闭并退出」,见 quit-guard.test.ts 的 planCloseConfirm),第一颗钉死。
    expect(body).toMatch(/buttons:\s*\['取消',\s*t\.ok\]/)
    expect(body).toMatch(/defaultId:\s*0/)
    expect(body).toMatch(/cancelId:\s*0/)
  })

  it('★★ 确认框弹不出来时什么都别关 —— "没问就关了"比"关不掉"糟得多', () => {
    // 2026-08-16 e2e 抓到的:catch 里原本写着「宁可关掉,也不要一扇关不掉的窗」,
    // 于是 dialog 一 reject,整扇窗一声不吭地消失 —— 所有对话、面板、预览一起没,
    // 而且连那句"要关吗"都没问出口。这正是这个守卫存在的意义所反对的事。
    //
    // 那句担心本身也站不住:⌘Q / Dock 退出 / 菜单栏「退出」走 appQuitting,
    // 守卫**第一行就放行** —— 退路一直都在,从来不存在被锁死。
    // 两害相权:"这一次没关掉"可逆(再按一次),"没问就关了"不可逆。
    const body = nativeBody()
    const catchAt = body.indexOf('.catch(')
    expect(catchAt, 'dialog 的 catch 分支不见了').toBeGreaterThan(-1)
    const tail = body.slice(catchAt)
    expect(tail, 'catch 里不许关窗').not.toMatch(/mainWindow\.close\(\)/)
    expect(tail, 'catch 里不许放行下一次 close(那等于绕过整个守卫)').not.toMatch(
      /closeConfirmed\s*=\s*true/
    )
    // 但必须留下线索:console 已被 log-bus 接管,这一句是"我按了没反应"唯一的凭证。
    expect(tail, '弹不出来要记一笔,否则这条路彻底沉默').toMatch(/console\.(error|warn)\(/)
  })
})

// ── 另外两个进程上的那一半 ────────────────────────────────────────────────────
// 主进程那些断言全绿、而框在真机上根本不出现 —— 这个组合完全可能,因为守卫现在
// **横跨三个进程**。桥断了或者渲染层忘了作答,主进程侧一个字都看不出来。
describe('确认框的渲染层那一半', () => {
  it('★ preload 架好了三条通道(桥断了主进程永远等不到回话)', () => {
    // P4-1(2026-09-06)之后通道名不再是字面量,改成从 shared/api/channels.ts 引用同一个
    // 常量(CH.closeGuard.ask/showing/answer)——这里跟着改成认那个引用,而不是认字面串。
    expect(PRELOAD).toMatch(/closeGuard:\s*\{/)
    expect(PRELOAD).toMatch(/ipcRenderer\.on\(CH\.closeGuard\.ask/)
    expect(PRELOAD).toMatch(/ipcRenderer\.send\(CH\.closeGuard\.showing\)/)
    expect(PRELOAD).toMatch(/ipcRenderer\.send\(CH\.closeGuard\.answer/)
  })

  it('★ App 订阅了发问,并且把框挂上了', () => {
    expect(APP).toMatch(/closeGuard\.onAsk\(/)
    expect(APP, '框要真的渲染出来').toMatch(/<CloseConfirm/)
  })

  it('★★ showing() 在 effect 里发,不在 onAsk 的回调里', () => {
    // 这一条是那声 ack 的全部意义所在。回调里发 = "JS 收到了消息";effect 里发 =
    // "React 确实把框提交上去了"。两者只在**渲染层白屏**时分岔 —— 而那正是 ack 唯一
    // 要防的情况。写回回调里的话兜底计时器会被一个白屏页面骗着撤掉,窗口从此关不掉。
    const at = APP.indexOf('closeGuard.onAsk(')
    expect(at).toBeGreaterThan(-1)
    const line = APP.slice(at, APP.indexOf('\n', at))
    expect(line, 'onAsk 的回调里只该置 state').not.toMatch(/showing\(\)/)
    expect(APP, 'showing() 要挂在 closeAsk 变真的那个 effect 上').toMatch(
      /if\s*\(closeAsk\)\s*window\.api\.closeGuard\.showing\(\)/
    )
  })

  it('★★ 关窗确认要进 modalUp —— 否则右侧原生预览会整个盖住它', () => {
    // 预览是 WebContentsView,**永远画在 DOM 之上**。不让它退场的话,开着预览时按 ⇧⌘W
    // 看到的又是「按了没反应」——2026-08-16 那个 sheet 看不见的形状的翻版,只不过这回
    // 遮住它的是我们自己的预览。
    const at = APP.indexOf('const modalUp =')
    expect(at).toBeGreaterThan(-1)
    const body = APP.slice(at, APP.indexOf('\n  const overlayUp', at))
    expect(body).toMatch(/\bcloseAsk\b/)
    expect(body, '退场那一小段也得算 —— 不然框还在淡,预览已经画回来了').toMatch(
      /closeAskLeaving/
    )
  })

  it('★★ 默认落点是「取消」—— 防误触的闸,和原生框那条 defaultId: 0 是同一条纪律', () => {
    // 2026-11-11 起关窗 / 退出两句确认共用一块卡片(GuardConfirm),纪律长在它身上;
    // 两句都必须经它渲染,否则其中一句会悄悄丢掉这几条。
    for (const name of ['CloseConfirm', 'QuitConfirm']) {
      const i = OVERLAYS.indexOf(`export function ${name}(`)
      expect(i, `overlays.tsx 里没有 ${name} 了`).toBeGreaterThan(-1)
      expect(OVERLAYS.slice(i, OVERLAYS.indexOf('\n}\n', i)), `${name} 要经 GuardConfirm 渲染`).toMatch(/<GuardConfirm\b/)
    }
    const at = OVERLAYS.indexOf('function GuardConfirm(')
    expect(at, 'overlays.tsx 里没有 GuardConfirm 了').toBeGreaterThan(-1)
    const body = OVERLAYS.slice(at, OVERLAYS.indexOf('\n}\n', at))
    // 焦点必须**真的**落在取消上:只让它长得像默认项没有用 —— 焦点不在框里的话,那一记
    // 回车会落回底下的输入框,而人以为自己在回答这个框。
    expect(body, '取消键要拿 ref 并在挂载时 focus()').toMatch(
      /cancelRef[\s\S]{0,200}cancelRef\.current\?\.focus\(\)/
    )
    expect(body, 'ref 要挂在取消那颗上').toMatch(/ref=\{cancelRef\}[\s\S]{0,120}取消/)
    // Esc / ⌃G = 取消(走 cancel-stack 那条统一的链,不自己挂 keydown)。
    expect(body).toMatch(/useCancelable\(\s*CANCEL_LEVEL\.OVERLAY[\s\S]{0,120}onCancel\(\)/)
  })

  it('取消和确认走的是同一条 answer 通道,只差载荷', () => {
    expect(APP).toMatch(/onCancel=\{\(\)\s*=>\s*answerClose\(false\)\}/)
    expect(APP).toMatch(/onConfirm=\{\(\)\s*=>\s*answerClose\(true\)\}/)
  })
})

// ── 人手复现(自动化够不着的那一半)────────────────────────────────────────
// 1. `npm run dev`
// 2. 开两个标签,在其中一个的输入框里打几个字
// 3. 按 ⌘W —— 该只关掉**当前标签**,窗口和另一个标签都还在
// 4. 按 ⇧⌘W —— 该弹出**应用内**的确认框(和界面同一套皮,不是带 Electron 图标的系统面板);
//    回车/Esc 都是取消,选「关闭窗口」才真关。顺带开一个右侧预览再按一次:框必须盖在预览上面。
// 5. 顺带验一遍 M-w 搬家之后那条:⌃⎵ 设标记、⌥F ⌥F 选两个词、⌥W 复制,
//    去别处 ⌘V 粘得出来(⌘V 2026-08-15 已经还给系统的「粘贴」了)
