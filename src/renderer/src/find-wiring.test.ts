// ⌘F 三档载荷在渲染层的**归宿**,以及待办那个落点锚点的契约。
//
// ── 为什么这一份是读源码正则,而不是渲染组件 ──────────────────────────────────
// 要测的东西住在 App.tsx 的 `onFindInPage` 回调里,而那个组件挂起来要一整套 window.api
// 的桥 + 十几个 provider —— 为一条 if 分支立那么大一个夹具,夹具本身会比被测的东西更容易坏。
// 同 close-guard.test.ts 的取舍(那儿也是拿正则读 main/index.ts),理由逐字相同:
// **这条接线的失效是安静的**,而正则至少让"接线被删掉"这件事有人喊一声。
//
// 这一份的直接由来是一个**真发生过的失效**(2026-09-04):把 `setFind` 的函数式更新改写成
// 读 ref 的形状时,`setFind(scope)` 那一句被一起删掉了 —— 于是 ⌘F 在对话和预览里**完全
// 打不开那条栏**。typecheck 绿、307 个测试文件全绿、build 也绿:那一句没有任何一处覆盖到,
// 而这台机器上又起不了 GUI。下面第 ③ 条就是补上的那道闸。
//
// ⚠️ 正则测试的脆性是**知情接受**的:重命名 `setFind` / `focusFindInput` 会让它红。
//    那种红是对的 —— 它逼你回来看一眼这三条归宿还在不在,而这正是它存在的意义。
//    唯一不可接受的是"改了名就顺手把断言里的名字也改了" —— 那时请连同这段注释一起读。
//
// 变异表(2026-09-04 逐条实跑核对,三条全被杀):
//   V `setFind(scope)` 那句删掉      → ★★ 那条 + 穷尽那条 红(**重演的就是当天那个真失效**)
//   W tasks 那条提前 return 删掉     → ★ tasks 那条 + 穷尽那条 红
//   X tasks.tsx 的 data-find-input 删掉 → ★ 锚点那条 红
//   Y `.composer__box` 的 composer 锚点删掉 → ★★ 那条 红(**重演"在输入框里按 ⌘F 没反应"**)
//   Z 给 `send` 补一条 KEYBIND_CHANNELS(裸 `send: {` 写法) → ★★ 投递面那条 红
//   AA layer-report 表里 composer 那行删掉 → 表那条 红
//
// ⚠️ Z 这条变异**当初真的假绿过**:第一版正则写的是 `'${a}': \{ channel:`(只认带引号),
//    而 `send` 在对象字面量里是裸的 —— 三条里最危险的那条恒判"没登记"。写变异表不是仪式,
//    就是为了逮住这种。

import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { KEYBIND_ACTIONS, FIND_SCOPES } from '../../shared/store'
import { deliverOf, layersOf } from '../../shared/commands'

const root = join(__dirname, '..', '..', '..')
const APP = readFileSync(join(root, 'src/renderer/src/App.tsx'), 'utf8')
const TASKS = readFileSync(join(root, 'src/renderer/src/tasks.tsx'), 'utf8')
// P3-2(2026-09-06):Composer 本体(连同 `.composer__box` 的 composer 锚点)搬去
// chat-views.tsx 了(见 设计文档)——下面那道锚点闸
// 跟过去,不然测的是一份已经搬空了的旧文本,静默失效。
const VIEWS = readFileSync(join(root, 'src/renderer/src/chat-views.tsx'), 'utf8')
// P4-8(2026-09-06):KEYBIND_CHANNELS 搬去 shortcut-router.ts 了(见它文件头的说明),
// 这个常量跟过去 —— 不然下面那道闸测的是一份已经空了的旧文本,静默失效。
const MAIN = readFileSync(join(root, 'src/main/shortcut-router.ts'), 'utf8')
const REPORT = readFileSync(join(root, 'src/renderer/src/layer-report.ts'), 'utf8')

/** `onFindInPage(...)` 那个回调的大致范围 —— 从它开始往后 2500 字符,够覆盖整段。 */
function findHandler(): string {
  const at = APP.indexOf('onFindInPage(')
  expect(at, 'App.tsx 里已经没有 onFindInPage 的订阅了 —— ⌘F 整条断了').toBeGreaterThan(-1)
  return APP.slice(at, at + 2500)
}

describe('⌘F:三档载荷在渲染层各有归宿', () => {
  // ① 待办这一档跳进面板自己的搜索框,**不开栏**。
  it("★ 'tasks' 走 focusFindInput,而且是提前 return", () => {
    const h = findHandler()
    expect(h, "待办那一支不见了 —— 表现是'在待办里按 ⌘F,弹出一条搜对话的栏'").toMatch(
      /if \(scope === 'tasks'\)[\s\S]{0,200}focusFindInput\(scope\)[\s\S]{0,80}return/
    )
  })

  // ② 那个落点必须真的存在。锚点是**契约**(不是类名),两头对不上时 focusFindInput 直接
  //    返回 false —— 而它是**静默**的:按 ⌘F 什么都不发生,没有任何报错。
  it('★ 待办的搜索框带着 data-find-input="tasks" 锚点', () => {
    expect(TASKS, 'tasks.tsx 里那个「搜标题」框上的锚点没了').toContain('data-find-input="tasks"')
  })

  it('★ App 查的选择器和那个锚点是同一个属性名', () => {
    // 两头各写各的字符串是这类"约定"最典型的漂法。这条把它们钉在一起。
    expect(APP).toContain('[data-find-input="${scope}"]')
  })

  /**
   * ③ ★★ **其余每一档都要真的把栏开起来**。
   *
   * 这一条守的是 2026-09-04 那个真失效:`setFind(scope)` 被删掉之后,`setFindNonce` 和
   * `setFindTally` 还在,所以"看起来还有一整段接线",而 `find` 恒为 null ⇒ 两处 FindBar
   * 都不渲染 ⇒ ⌘F 在对话和预览里**完全没有反应**。
   */
  it('★★ 非 tasks 那一档调了 setFind(scope) —— 少了它栏永远不出现', () => {
    expect(findHandler(), 'setFind(scope) 没了 —— ⌘F 按下去不会有任何反应').toContain('setFind(scope)')
  })

  // ④ 穷尽:FIND_SCOPES 里每加一档,这里必须有人认领它。
  it('★ FIND_SCOPES 的每一档在 App 里都找得到归宿', () => {
    const h = findHandler()
    for (const s of FIND_SCOPES) {
      // 'tasks' 由第 ① 条那个显式分支认领;其余的由 setFind(scope) 那条统一收 ——
      // 所以判据是"要么被点名,要么落进兜底",而兜底存在本身由第 ③ 条保证。
      const claimed = s === 'tasks' ? h.includes(`scope === '${s}'`) : h.includes('setFind(scope)')
      expect(claimed, `FIND_SCOPES 里的 '${s}' 在 App 的 onFindInPage 里没有归宿`).toBe(true)
    }
  })
})

// ── composer 这一层必须是**活的** ───────────────────────────────────────────────
//
// 「搜会话的时候焦点往往在输入框」—— 那是 ⌘F 最常见的按法,而 2026-09-04 之前它在那儿
// **完全没反应**。根因不在 ⌘F,在 composer 层本身:layer-report 的表里写着它、
// shared/commands.ts 里三条命令声明属于它,而 DOM 里**一个锚点都没有** ⇒ 焦点一进输入框,
// 层栈塌成 ['global'] ⇒ canFire 的第②道闸(isCommandActive)拒掉 find-in-page。
//
// 这个洞憋了很久才冒出来,原因写在下面第 ② 条里 —— 也正是那条让「补上锚点」是安全的。
describe('composer 层:登记了就得真的活着', () => {
  it('★★ 输入框上挂着 data-focus-region="composer"', () => {
    // 少了它 = 这一层永远不进层栈 = ⌘F 在输入框里按不动(2026-09-04 的原始症状)。
    // Composer 本体 P3-2 搬去了 chat-views.tsx,这条认的是它现在住的地方。
    expect(VIEWS, '.composer__box 上的 composer 锚点没了 —— ⌘F 在输入框里会再次哑火').toMatch(
      /composer__box[\s\S]{0,2000}data-focus-region="composer"/
    )
  })

  it('layer-report 的表里认得这个锚点(两头是一对,缺一头都白搭)', () => {
    expect(REPORT).toMatch(/^\s*composer: 'composer',/m)
  })

  /**
   * ★★ ② **这一层里只有 ⌘F 是主进程投递的**。
   *
   * 这条不是凑数 —— 它是「补上锚点」为什么安全的**全部依据**,也解释了这个洞为什么能
   * 憋这么久:composer 层里 34 条命令,31 条是 renderer-local(fireAction 里
   * `!viaLeader → return false` 放行,渲染层自己接),剩下 send / cycle-mode 虽然声明是
   * channel 类,却压根没登记进主进程的 KEYBIND_CHANNELS —— canFire 第①道闸就把它们挡了。
   * 于是"层是死的"一直没有可见后果,而层一活也不会有新的后果。
   *
   * ⚠️ 哪天有人给 `send` 补一条 KEYBIND_CHANNELS,这条会红。**那时候别改这条断言** ——
   *    那意味着主进程开始拦输入框里的裸 Enter(输入法确认候选词、⇧⏎ 换行全没了),
   *    要改的是那一条通道。routeShortcut 的头注里写着同一句话。
   */
  it('★★ composer 层里只有 find-in-page 走主进程通道 —— send / cycle-mode / insert-newline 必须没有', () => {
    // 切**整张表**,不是"往后数 N 个字符":这张表里注释比代码多,数字切法会随便一次
    // 补注释就悄悄把表尾切掉,而切掉的部分一律判成"没登记" —— 那是最典型的假绿。
    // 顶层收尾认 `\n} `:表里的嵌套 `}` 全都带缩进。
    const chanStart = MAIN.indexOf('const KEYBIND_CHANNELS')
    const chanBlock = MAIN.slice(chanStart, MAIN.indexOf('\n}', chanStart))
    // 先证明切对了:表尾那条(toggle-scratch)得在里面。
    expect(chanBlock, 'KEYBIND_CHANNELS 没切全 —— 下面的"没登记"会是假的').toContain('toggle-scratch')
    const inComposer = KEYBIND_ACTIONS.filter((a) => layersOf(a).includes('composer'))
    expect(inComposer.length, 'composer 层空了 —— 那张 CONTEXT_LAYERS 被动过').toBeGreaterThan(30)

    const declaredChannel = inComposer.filter((a) => deliverOf(a) === 'channel')
    // insert-newline(C-j)、composer-history-*(⌥P / ⌥N)和 send/cycle-mode 同类:没进 RENDERER_LOCAL_ACTIONS 那张表,
    // deliverOf 判它 channel,但真正的处理在 chat-views.tsx 的 onKeyDown 里就地做完,
    // 没进 KEYBIND_CHANNELS——下面那个循环会验这一点(只有 find-in-page 该是 true)。
    expect([...declaredChannel].sort()).toEqual([
      'composer-history-next',
      'composer-history-prev',
      'cycle-mode',
      'find-in-page',
      'insert-newline',
      'send',
      'toggle-composer-big'
    ])

    // 声明是 channel ≠ 主进程真给了通道。真给了通道的只该有 ⌘F 和 ⌘E 这两条。
    // ⓘ ⌘E(toggle-composer-big,2026-12-15)是第二条:它带 ⌘,主进程拦它拦不到输入框里的
    //   任何一记打字键 —— 这条测试防的是 send 那种**裸键**被拦,不是"这层不许有通道"。
    for (const a of declaredChannel) {
      // ⚠️ 引号**两种都要认**:表是个对象字面量,`find-in-page` 带连字符必须加引号,
      //    而 `send` / `cycle-mode` 里 send 是合法标识符,写进去会是裸的 `send: {`。
      //    只认带引号的话,这三条里最危险的那条(send)恒判"没登记" —— 假绿。
      const registered = new RegExp(`(^|\\n)\\s*'?${a}'?: \\{ channel:`).test(chanBlock)
      expect(registered, `${a} 在 KEYBIND_CHANNELS 里的登记状态变了 —— 读一遍这条测试上面那段注释`).toBe(
        a === 'find-in-page' || a === 'toggle-composer-big'
      )
    }
  })
})
