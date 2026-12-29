import { useState } from 'react'
import { IconArrowRightGlyph, IconClockGlyph } from './glyphs'
import { jumpMeta, jumpStepLabel, type JumpCandidate } from './helm-sources'
import { usePreviewPopoverWhile } from './preview-popover'
import { AnchoredPopover, baseName, boundKeyLabel, kbRef, menuNavKeyDown } from './ui-shared'

/** 没设键(用户清掉了)就不写括号,只留一个空格垫在「·」前面。 */
function keyHint(action: 'jump-back' | 'jump-forward'): string {
  const sig = kbRef.current[action]
  return sig ? `(${boundKeyLabel(sig, window.api.platform === 'darwin')})` : ' '
}

/**
 * md 预览工具条上那两颗 ← →、中间那颗钟(点开是**贴着它的小菜单**,右键是 helm 那张大单子)
 * —— 跳转环(renderer/emacs/jump-ring.ts)**唯一的鼠标入口**。键盘那条是 ⌥, / ⌃⌥, / ⌥M j l,
 * 两条路共用 App 里的 `jumpStep` / `jumpTake` / `openJumpRing`,这里只管画。
 *
 * ⚠️ 两颗箭头 `title` 里的键从 `kbRef` 现取:抄一份在这儿,键一换就成了一句骗人的提示。
 *
 * 为什么单独占一个文件、不塞进 ui-shared.tsx:这两颗要用 `IconArrowRightGlyph`,而
 * glyphs.tsx 自己 import 了 ui-shared 的 `Multi`(皮肤分叉那一层)—— 塞进 ui-shared 就是
 * 一个循环 import。(**反过来是通的**:这个文件 import ui-shared 的 `AnchoredPopover`
 * 不成环,ui-shared 不认识 jump-nav。)
 */
export interface JumpNavProps {
  /**
   * 见 App 的 jumpEnds。`back`/`forward` 画那两颗箭头的 disabled —— **只算文件**(箭头走
   * goFileStep,2026-12-15);`history` = 环里有没有别的位置(含对话位置),决定这一组画不画:
   * 两颗箭头都灰、但环里还有对话位置时,中间那颗钟仍然点得开。
   */
  ends: { back: boolean; forward: boolean; history: boolean }
  /** 退一格(= ⌥,)。 */
  back: () => void
  /** 进一格(= ⌃⌥,)。 */
  forward: () => void
  /** 「走过的位置」那张**大单子**(helm,带 follow 预览)。两颗箭头右键、钟右键都是它。 */
  list: () => void
  /**
   * 点钟时**当场**算一次的小菜单。null = 还没走过别的位置(那时退回 `list`,由 App 说那句话)。
   *
   * ⚠️ 为什么是"算一次"而不是一个常驻的数组 prop:环随每次跳转变,而这一组按钮在两块面板
   *    的工具条上常驻 —— 常驻数组意味着每跳一次就要把整张单子重算并往下灌一遍,而它 99%
   *    的时间没人看。更要紧的是 `go` 里那两条纪律(origin / home 抓在**开菜单之前**,见
   *    App 的 openJumpRing 头注):做成"开的时候算一次"才有一个明确的时刻去抓它们。
   */
  menu: () => JumpMenu | null
  /**
   * 「从这块面板跳走了,记一笔**离开的那一处**」—— `from` 是那块面板(EditorPane 的根)。
   * 可选:只有自己会换文件的面板(「代码」tab 的文件树 / 搜索 / Git 列表)才调。
   *
   * ⚠️ 2026-12-09 补的(用户报「前进后退有时莫名不生效」):文件树点开 a 再点开 b,环里一条
   *    都没有 ——「打开文件」只有 ⌘P / 链接 / 跳定义那几条路记过,而最常用的文件树从来没记。
   *    记的位置按 `from` 取(不按焦点):点树的那一刻焦点在树上,按焦点取答的是「文件树」。
   */
  noteFrom?: (from: Element) => void
}

/** 开菜单那一刻的快照:一张单子 + 一个"选中就跳"(它闭包着那一刻的 origin/home)。 */
export interface JumpMenu {
  items: readonly JumpCandidate[]
  go: (c: JumpCandidate) => void
}

/**
 * ⚠️ `onContextMenu` 挂在**外面那层 span** 上,不是挂在两颗按钮上:走到头的那一侧按钮是
 * `disabled`,而 disabled 的按钮**一个鼠标事件都不派发**(contextmenu 一起吞)—— 挂按钮上
 * 的话"退到底了,想看看都走过哪儿"恰好是打不开的那一下。
 *
 * ⚠️ 中间那颗钟是 2026-09-08 补的(用户:「之前想做的是在这两个按钮之间增加一个查看历史
 * 的按钮,怎么没有」)。原先那张单子**只有右键和 ⌥M j l 两个入口** —— 右键是个学不会
 * 也看不见的入口,而这一组本来就是"给鼠标用的那条路"。
 * 它**不需要 disabled**:这一组画出来的前提是环至少一头走得动(见下面那句 return null),
 * 而那等价于摊平列表里至少有两条 ⇒ App 的 openJumpRing 不会落到"还没走过别的位置"那句
 * 提示上。换句话说,它出现的时候就一定点得开。
 *
 * ⚠️ 2026-09-10 用户:「前进后退中间那个历史按钮,点击后弹出一个小菜单选择吧,这样更方便,
 * 当前还要将鼠标移动到下方操作」。**左键改成贴着钟展开的小菜单,helm 那张大单子留在右键**
 * (和 ⌥M j l)。两张都留着不是骑墙:
 *   · 小菜单在钟底下、三五行、点一下就跳 —— 手在预览工具条上,不用把鼠标甩到窗口下沿;
 *   · helm 那张有**打字筛选 + follow 预览**(上下走只是看一眼,回车才真跳)—— 环里攒了
 *     二十条、"我记得那份文档里有句话"的时候要的是它。小菜单给不了这两样(给了它就长成
 *     helm 了)。
 */
export function JumpNav({ ends, back, forward, list, menu }: JumpNavProps) {
  // ⚠️ 存**快照**而不是 boolean:单子和 `go` 都是开菜单那一刻算出来的(见 `menu` 的注释)。
  const [open, setOpen] = useState<JumpMenu | null>(null)
  // ⚠️ 锚点进 state 而不是只用 ref:首帧 ref.current 还是 null,而 `open` 从 null 翻成
  //    快照那一次不会因为 ref 赋值重渲染 ⇒ 浮层要晚一次点击才出得来(同 chat-views 里
  //    TurnHudSlot 上那条注释)。
  const [clock, setClock] = useState<HTMLButtonElement | null>(null)
  // 环两头都是空的(刚开应用、还没跳过任何一次)⇒ 两颗都点不动,那张单子也只剩"此处"
  // 一条 ⇒ **不画**(同 ZoomBadge 在 100% 时返回 null)。第一次跳转之后它就出现了,而那
  // 正好是第一次需要它的时刻。
  // ⓘ 摆在两个 useState 之后:hook 的调用顺序不能被这个分支切断。
  if (!ends.history) return null
  return (
    <span className="jumpnav" onContextMenu={(e) => { e.preventDefault(); setOpen(null); list() }}>
      <button
        className="pane__header-btn"
        type="button"
        disabled={!ends.back}
        title={`回到刚才那个位置${keyHint('jump-back')}· 右键:走过的位置`}
        aria-label="回到刚才那个位置"
        onClick={back}
      >
        <span className="jumpnav__flip">
          <IconArrowRightGlyph size={13} />
        </span>
      </button>
      <button
        className="pane__header-btn"
        type="button"
        ref={setClock}
        aria-haspopup="menu"
        aria-expanded={!!open}
        title="走过的位置 —— 点开挑一条(⌥M j l 是带筛选和预览的那张)"
        aria-label="走过的位置"
        onClick={() => {
          if (open) {
            setOpen(null)
            return
          }
          const m = menu()
          // 只有"此处"一条(或压根没有)⇒ 这张菜单唯一能带你去的地方就是你已经在的地方。
          // 交给 `list`:App 那边有一句说得清的提示,这儿不要再写第二份判断。
          if (!m || m.items.length < 2) {
            list()
            return
          }
          setOpen(m)
        }}
      >
        <IconClockGlyph size={13} />
      </button>
      <button
        className="pane__header-btn"
        type="button"
        disabled={!ends.forward}
        title={`再往前走回去${keyHint('jump-forward')}· 右键:走过的位置`}
        aria-label="再往前走回去"
        onClick={forward}
      >
        <IconArrowRightGlyph size={13} />
      </button>
      {open && clock && <JumpMenuBody anchor={clock} data={open} onClose={() => setOpen(null)} />}
    </span>
  )
}

/**
 * 小菜单本体。
 *
 * ⚠️ 拆成独立组件**只为了** `usePreviewPopoverWhile(true)` —— 挂载即"开着"、卸载自动把原生
 * 预览放回来。理由同 run-popover.tsx 头注:右侧预览是 WebContentsView(原生层,永远画在
 * HTML 之上,z-index 对它无效),而这颗钟在预览工具条上、菜单**向下展开进预览区** ——
 * 不让位的话它会被从上边缘起整块切掉。把"记得让位"焊在组件里,而不是留成调用方的约定。
 *
 * 位置、clamp 进视口、点外面关、Esc(取消链)全在 `AnchoredPopover` 里,这儿一行都不写。
 */
function JumpMenuBody({
  anchor,
  data,
  onClose
}: {
  anchor: HTMLElement
  data: JumpMenu
  onClose: () => void
}) {
  usePreviewPopoverWhile(true)
  // 打开时焦点落在**往回一格**那条上(浏览器长按后退那个下拉也是这个落点):最上面一条
  // 常常是"此处",焦点落在它身上等于开出来就按不动。找不到就落第一条。
  const at = Math.max(0, data.items.findIndex((c) => c.delta === -1))
  return (
    <AnchoredPopover anchor={anchor} onClose={onClose} className="jumpmenu">
      {/* ⚠️ ↑↓ 的处理挂在**这块浮层自己**身上,不能挂在外面那层 `.jumpnav` 上:浮层走
          portal 出去了(整段理由在 AnchoredPopover),`menuNavKeyDown` 是拿
          `e.currentTarget.querySelectorAll` 找项的 —— 挂在 span 上一个也找不到。
          所以配上下面那个 autoFocus:焦点一开始就在浮层里,按键自然落在这儿。 */}
      <div
        className="jumpmenu__list"
        role="menu"
        onKeyDown={(e) => menuNavKeyDown(e, [{ sel: '.jumpmenu__row', axis: 'col' }])}
      >
        {data.items.map((c, i) => (
          <button
            key={c.index}
            type="button"
            role="menuitem"
            // `is-current` 同时是**样式**和 menuNavKeyDown 跨组落点的钩子(那边认这个类名)。
            className={`jumpmenu__row${c.delta === 0 ? ' is-current' : ''}`}
            title={c.title}
            autoFocus={i === at}
            onClick={() => {
              onClose()
              // "此处"那条照样调:`go` 自己会认出"点的就是当前位置"然后什么都不做
              // (App 的 jumpTake)。在这儿再判一次就是第二份真相。
              data.go(c)
            }}
          >
            <span className="jumpmenu__name">{c.file ? baseName(c.file) : c.region}</span>
            <span className="jumpmenu__meta">{jumpMeta(c)}</span>
            <span className="jumpmenu__step">{jumpStepLabel(c)}</span>
          </button>
        ))}
      </div>
    </AnchoredPopover>
  )
}
