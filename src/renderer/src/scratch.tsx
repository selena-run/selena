// **草稿纸** —— emacs 的 `*scratch*`。
//
// 他 .spacemacs 里那四条设置就是这块面板的规格书:
//   `dotspacemacs-scratch-mode 'text-mode`          → 纯文本,**不上 Monaco**
//   `dotspacemacs-scratch-buffer-persistent nil`    → 不落盘(崩溃恢复是另一件事,见 main/scratch.ts)
//   `dotspacemacs-scratch-buffer-unkillable nil`    → 关得掉
//   `dotspacemacs-initial-scratch-message nil`      → **不要欢迎语**,空就是空
//
// 设计意图是「**默认零承诺,想留时有一记键升级**」,不是"一个自动保存的记事本"。
// 升级路径在这张纸的**局部键位**上(⌘S)—— 它只在这儿是这个意思,出了这张纸回到原本的
// 含义(⌘S 在编辑器里仍然是保存文件)。那正是分层 keymap 的意义。
//
// 第二条局部键位 ⌘K:选中一段文字,呼出 JSON / 计算 / 编码 / 文本那张工具菜单,选一项
// 原地替换选区(见下面 openToolsAt/runTool,算法在 scratch-tools.ts)。这条不是"升级"——
// 它没有让这张纸变得更持久,只是让随手写下的东西能就地算一遍、转一遍格式。
//
// 这张菜单(2026-09-10)贴着调用的地方弹:⌘K 贴光标(caret-rect.ts 的镜子 div 量出来的
// 屏幕坐标),右键一段选区贴鼠标落点(onContextMenu,没选东西时放行给原生菜单)。
// 条目按 1-9/a-z 编了号(TOOL_HOTKEYS),按对应键直达;Enter 执行,全程 DOM 焦点留在
// textarea 上,见 ToolsMenu 组件文件头那段。
// `kind:'view'` 的工具(目前只有「JSON 可视化」)不再弹一块盖住纸面的浮层,改成原地撑开
// 的一条抽屉(`.scratch__resultdrawer`),默认收起/不存在,来一条新结果自动展开一次。贴在
// 纸的下半截还是右半截(2026-10-18)由纸面此刻的宽高比决定,不是写死的,见 styles.css
// 里 `@container scratchbox` 那段。
//
// 2026-09-11:菜单改成**多列网格**(尽量用满横向空间,37 条工具单列要滚老远)——
// ↑↓/⌃N⌃P 按列走上下行,←→/⌃F⌃B 走打平的上一条/下一条,⌃V/⌥V 翻页(复用系统的
// page-down/page-up 键位),Tab 在"只看适用"和"全部"之间切换,见 ToolsMenu 文件头那段
// 和下面 onKeyDown 里 `if (tools)` 那一段。同一次改动还给每条工具接了 `canApply`
// (scratch-tools.ts):菜单默认只显示「像」这段选区能用的那些(JSON 工具只在选中的是合法
// JSON 时出现、CIDR 计算只在选中的像网段时出现……),没有结构性前提的工具(哈希、编码、
// 大小写……)恒当作适用 —— 见 `displayed` 那个 useMemo 和 scratch-tools.ts 里 `ScratchTool`
// 接口 `canApply` 字段上的注释。
//
// 第三条局部键位 ⌘⇧F(2026-09-10,2026-10-18 改成三态,同一天第四轮把循环顺序从
// 「铺满→右半→左半」倒成「铺满→左半→右半」,用户直接指名的顺序):铺满 → 左半屏 →
// 右半屏 → 铺满循环,抬头那颗按钮是它的鼠标入口。默认**铺满**(2026-10-18 之前默认是
// 右半屏)——草稿纸现在挂在 `.workarea` 里、盖不到标题栏
// (见 App.tsx 挂载处的注释),没理由再把默认态让一半屏幕出来;真要照着另半屏的报错/代码
// 抄,再按 ⌘⇧F 切到左半或右半屏。
//
// 这张纸也接了**全套 emacs 光标/杀死环/行内编辑/增量搜索**(见下面 onKeyDown 里那一段)——
// 之前它只接了自己这三条局部命令,⌃N/⌃P/⌃A/⌃E/⌃K/⌃W/⌥F/⌥B 等等全部原样落给浏览器、
// 大多数按下去毫无反应,而 shared/layers.ts 里 `scratch` 早就挂在 text-edit/text-line
// 底下(这几族命令的层归属从一开始就包含这张纸),只是这个文件一直没接线。
//
// 语法高亮是**自动**的,没有键位、没有开关:每次改动都拿 detectLanguage 猜一眼这段文字
// 像哪种语言(JSON/YAML/Shell/SQL/Python/JS/HTML/Markdown),猜不出来就是纯文本原样显示——
// 见下面的 lang/tokenLines 与 scratch-highlight.ts 文件头那段「为什么不是 Monaco」。
//
// ── 为什么是浮层不是面板 ────────────────────────────────────────────────────
// 零摩擦要的就是**不动布局**:弹出来就能写,Esc 收起、内容留着。四个方向的面板都占满了,
// 而且"随手记一笔"不该把预览或代码挤走。

import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { caretClientRect } from './caret-rect'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { message } from './echo'
import {
  consumeArgDigit,
  emacsCommandFor,
  isearchCommandFor,
  noteMacroStep,
  runEmacsInField,
  noteMacroText
} from './emacs-keys'
import { useFloater } from './floater'
import { isearchBy } from './isearch'
import { listNavKey, moveActive, moveGridVertical, rowNavKey } from './list-nav'
import { takeFullArg } from './prefix-arg'
import { evalInScratch } from './scratch-eval'
import { indentInField } from './scratch-indent'
import { clearSaved, keepScratch, resumeScratch } from './scratch-keep'
import { cycleScratchLayout, NEXT_LAYOUT, useScratchLayout, type ScratchLayout } from './scratch-layout'
import { openScratchSwoop } from './scratch-swoop'
import { detectLanguage, highlightLines, SCRATCH_LANG_LABELS } from './scratch-highlight'
import { ResultDrawer, type ResultMode } from './scratch-result'
import { SCRATCH_TOOLS, type ScratchTool } from './scratch-tools'
import { startSashDrag } from './sash'
import { newlineIndent, replaceIn } from './text-edit'
import { boundKeyLabel, eventSignature, kbRef, PopoverPortal } from './ui-shared'
import { useDismiss } from './use-dismiss'
import type { KeybindAction } from '../../shared/store'

/** 光标此刻在第几行第几列(都是 1-based,人话计数不是数组下标)。选中一段时另带上长度。 */
function posLabel(text: string, start: number, end: number): string {
  const before = text.slice(0, start)
  const line = before.split('\n').length
  const col = before.length - before.lastIndexOf('\n')
  return end > start ? `${line}:${col} · 选中 ${end - start}` : `${line}:${col}`
}

/**
 * 工具菜单的按键提示:1-9 再 a-z,按**当前显示**的那份列表(过滤之后,见下面 `items` prop)
 * 从头发,不是按 `SCRATCH_TOOLS` 原始顺序 —— 过滤过一遍之后条数通常远小于 35,反而更容易
 * 全部有单键;切回「全部」时才可能撞到上限。
 *
 * ⚠️ 37 条工具全显示时最后两条分不到单字符键,只能用 ↑↓/⌃N⌃P/⌃F⌃B/⌃V 走过去或者鼠标点 ——
 *    见下面 `onKeyDown` 里 `if (tools)` 那段。**没有**改用 `emacs/avy.ts` 的 `assignAvyLabels`
 *    把全部 37 条统一发成两字符:那样谁都要多按一记,恰恰不是这次要的"按一下数字/字母直达"。
 */
const TOOL_HOTKEYS = '123456789abcdefghijklmnopqrstuvwxyz'

/** 抬头按钮上显示的是**当前**状态(不是下一个)—— 和它下面的 `aria-label` 一致。 */
const LAYOUT_LABEL: Record<ScratchLayout, string> = {
  full: '铺满',
  right: '右半屏',
  left: '左半屏'
}

/**
 * ⌃V/⌥V「翻页」一次跨几行 —— 这张菜单是个小浮层,量不出"一屏是几行"这种概念(那是
 * 真正的滚动容器才有的量),固定跳几行是够用的近似:比一行(↑↓)明显快一截,又不会
 * 一下子跳过整份列表看不清跳到哪儿了。
 */
const TOOLS_PAGE_ROWS = 6

/**
 * 工具菜单的壳:贴着 `x`/`y` 弹(⌘K 贴光标、右键贴鼠标落点),量完真实尺寸再贴边夹回视口 ——
 * 同 editor/git.tsx 的 `ScmMenu`,同一个套路,这里没有抽出公共组件(只有这一处用,现在
 * 抽出来是给将来的自己猜"两处是不是必须长一样"这种麻烦)。点外面 / Esc 收起走
 * use-dismiss.ts,和旧实现(固定贴右下角那版)是同一份逻辑,只是壳从贴边角换成贴坐标。
 *
 * ⚠️ **真实 DOM 焦点不落进这张菜单** —— 和 `ScmMenu`(`autoFocus` 到第一项,靠
 *    `menuNavKeyDown` 在 DOM 焦点间挪)不同:导航/数字字母/Enter 全部在 textarea 的
 *    `onKeyDown` 里接管(见 scratch.tsx 里 `if (tools)` 那段),这个组件只管画和接鼠标。
 *    原因是这张纸的键位设计前提就是"焦点一直在 textarea 上,选区是呼出那一刻拍的快照"——
 *    键盘呼出时若把焦点移进菜单、鼠标呼出(右键)时又不该移,两条路径行为就不一致了,
 *    统一"焦点不动"最简单也最一致。
 *
 * 2026-09-11 起改成**多列网格**(尽量用满横向空间,37 条工具原来单列要滚老远)—— 列数由
 * CSS `grid-template-columns: repeat(auto-fill, ...)` 按容器宽度自动算,**没有一个能提前
 * 写死的"每行 N 个"常数**,所以每次渲染完都拿真实 DOM(每个工具按钮的 `offsetTop`)量一遍
 * 「第几行有哪几条」,报给父组件存进 `gridRef`(不进 state,纯用来给 onKeyDown 查,查的时候
 * 才需要最新值,变了不必触发重渲染)——↑↓/⌃N⌃P/⌃V/⌥V 那几个"跨行"的键全靠这份数据才知道
 * "同一列的下一行是哪一条"(见 list-nav.ts 的 `moveGridVertical` 和它文件头那段注释)。
 * ←→/⌃F⌃B 不需要量:就是打平的上一条/下一条(`moveActive`),阅读顺序天然等于"往右一格"。
 */
function ToolsMenu({
  x,
  y,
  items,
  total,
  showAll,
  activeIdx,
  onHover,
  onRun,
  onToggleShowAll,
  onGrid,
  onClose
}: {
  x: number
  y: number
  /** 当前显示的工具(已经按选区过滤过,或者 `showAll` 时就是 `SCRATCH_TOOLS` 原样)。 */
  items: readonly ScratchTool[]
  /** `SCRATCH_TOOLS.length` —— 头部"N/总数"那行要用,不在这个组件里重新 import 一遍菜单表。 */
  total: number
  showAll: boolean
  activeIdx: number
  onHover: (i: number) => void
  onRun: (t: ScratchTool) => void
  onToggleShowAll: () => void
  /** 量出来的网格行——见上面文件头那段,每次量完就报一次,父组件存起来给 onKeyDown 用。 */
  onGrid: (rows: number[][]) => void
  onClose: () => void
}): React.JSX.Element {
  // coversPreview:true —— 这张纸是屏幕右边的浮层,和右侧原生预览(WebContentsView,
  // 永远画在 DOM 之上)同一块地方,菜单开着期间得让预览让位,否则会被预览盖住
  // (原样搬自旧实现同一条注释,行为没变,只是壳换了)。
  const ref = useDismiss<HTMLDivElement>(true, onClose, true)
  const [pos, setPos] = useState({ left: x, top: y })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    // 贴边夹回视口 —— 这张菜单现在更宽了(多列),贴在屏幕右侧/边缘弹出来时
    // 按原样 (x, y) 画会有一截落在窗口外面。
    setPos({
      left: Math.max(6, Math.min(x, window.innerWidth - r.width - 6)),
      top: Math.max(6, Math.min(y, window.innerHeight - r.height - 6))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ref 是稳定对象,不必进依赖
  }, [x, y])
  useEffect(() => {
    ref.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 同上
  }, [activeIdx])
  // 量网格——items 变了(过滤/切换全部)之后列数、行数都可能跟着变,重新量一遍。不监听
  // window resize:菜单本来就是"开一下用一下"的浮层,开着期间用户去拖窗口宽度是极端情况,
  // 真遇到了 ↑↓ 顶多按旧的行布局走一步,不是错误,只是没跟手,不值得为这个挂一个 resize 监听。
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rows: number[][] = []
    let lastTop = Number.NaN
    for (const btn of el.querySelectorAll<HTMLElement>('[data-tool-idx]')) {
      const idx = Number(btn.dataset.toolIdx)
      const top = btn.offsetTop
      if (rows.length === 0 || top !== lastTop) {
        rows.push([idx])
        lastTop = top
      } else {
        rows[rows.length - 1].push(idx)
      }
    }
    onGrid(rows)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ref/onGrid 是稳定引用,不必进依赖
  }, [items])
  return (
    <PopoverPortal>
      <div
        className="scratch__toolsmenu"
        ref={ref}
        role="menu"
        aria-label="草稿纸工具"
        style={{ left: pos.left, top: pos.top }}
        // 光标一直留在正文里:菜单认的键全由正文那个框接,点一下就把它带走的话,菜单一收光标哪儿都不在了。
        onMouseDown={(e) => e.preventDefault()}
      >
        <div className="scratch__toolshead">
          <span>{showAll ? `全部 ${total} 条` : `适用 ${items.length}/${total} 条`}</span>
          <span className="scratch__spacer" />
          <button
            type="button"
            className="scratch__toolstoggle"
            title="Tab 也能切换"
            onClick={onToggleShowAll}
          >
            {showAll ? '只看适用' : '看全部'}
          </button>
        </div>
        {items.map((t, i) => (
          <Fragment key={t.id}>
            {/* 分组标题横跨整行(CSS `grid-column: 1 / -1`)——CSS Grid 的自动排布规则下,
                跨列的元素会占满当前行,下一个工具按钮自然换到新的一行,不需要额外的换行逻辑。
                这也是这两处 JSX 不能再套一层 wrapper div 的原因:分组标题和按钮必须是网格容器
                的**直接子元素**,才会各自按网格规则参与排布,包一层就成了"网格里一个格子",
                标题不再跨列、按钮也不再对齐列 —— Fragment 不引入 DOM 节点,刚好绕开这一条。 */}
            {(i === 0 || items[i - 1].group !== t.group) && (
              <div className="scratch__toolgroup">{t.group}</div>
            )}
            <button
              type="button"
              data-tool-idx={i}
              className={`scratch__toolitem${i === activeIdx ? ' is-active' : ''}`}
              onMouseEnter={() => onHover(i)}
              onClick={() => onRun(t)}
            >
              {/* 键位提示:1-9 再 a-z,超出 35 条之后(只有「看全部」才可能)不画标 ——
                  说清「没有」好过画一个空徽标让人以为漏渲染了(见 TOOL_HOTKEYS 上的注释)。 */}
              {TOOL_HOTKEYS[i] && <span className="scratch__toolkey">{TOOL_HOTKEYS[i]}</span>}
              {t.label}
            </button>
          </Fragment>
        ))}
      </div>
    </PopoverPortal>
  )
}

export function ScratchPad({
  bindings,
  mac,
  leaving,
  onClose
}: {
  bindings: Record<KeybindAction, string>
  mac: boolean
  /** 正在演退场那一小段(App 的 useLeave 给)。期间它还挂在 DOM 上,但**已经不算一层了**——
   *  见下面 useCancelable 与 data-focus-region 两处。 */
  leaving?: boolean
  onClose: () => void
}) {
  /**
   * **这块浮层的四件事一次登记**(floater.ts):它是哪一层、Esc 排第几、谁盖在谁上面、
   * 收起后焦点还给谁。原先这四条分别写在本文件的四处,每处一段注释各自解释 ——
   * 而第四条(焦点)是 2026-09-21 才发现**压根没接**的:在待办搜索框里打着字开出这张纸、
   * Esc 收起,焦点掉在 body 上,层栈塌成 `['global']`,于是 `findScopeFor` 走默认那条,
   * 再按 ⌘F 弹出来的是**对话查找栏**,而不是回到待办自己那个搜索框。
   *
   * ⚠️ `open` 传 `!leaving` 而不是"挂载着":退场那 0.18s 里这张纸还在屏幕上淡出,但它
   *    已经不该是一层、不该再吃 Esc、不该再占 z 序,而焦点**正是这一拍**该还回去的
   *    (等卸载的话那段时间焦点一直悬在 body 上,期间按任何局部键位都是哑的)。
   *    这一个开关顶掉了原来三处各写一遍的 `!leaving` / `leaving ? undefined : …`。
   *
   * ⚠️ **语义是「收起并保留内容」,不是丢弃**(cancel-stack.ts 文件头点名了这一条)。
   *    谁哪天想"统一语义"把它改成清空,那就是把用户写了一半的东西删了。
   */
  const fl = useFloater({
    id: 'scratch',
    open: !leaving,
    layer: { kind: 'region', layer: 'scratch' },
    // PANEL 而不是 OVERLAY —— 这张纸是可以长时间待着的地方,叠在它上面的浮层(M-x、
    // 链接菜单)该先被撤掉,它排在那些后面。
    cancel: {
      level: CANCEL_LEVEL.PANEL,
      run: () => {
        onClose()
        return true
      }
    },
    // 和待办 / magit 三者里谁最近打开、谁最近拿到焦点,谁就盖在最上面 —— 不再是草稿纸
    // 写死 `--z-modal + 1` 永远最高(2026-09-20 用户实测报的)。
    front: true
  })
  const rootRef = fl.rootRef

  const [text, setText] = useState('')
  /** 打开时从主进程取回来的那一份。每打开一次换一个新的,摆光标的那一步认它。 */
  const [fetched, setFetched] = useState<{ text: string; recovered: boolean } | null>(null)
  /** 上次没退干净时的一句提示。用户一动键盘就消掉 —— 它是通知不是状态。 */
  const [recovered, setRecovered] = useState(false)
  /** 铺满(默认)/ 左半屏 / 右半屏 —— ⌘⇧F(`scratch-fullscreen`)或抬头那颗按钮在三者间循环。
   *  存在 scratch-layout.ts:⌃X 1 也要改它。 */
  const layout = useScratchLayout()

  /**
   * 左/右半屏时,四周留白要「恰好等于顶部面板(标题栏+项目工具条)的高度」(2026-10-18
   * 第四轮用户直接指名的尺寸,不是美观上的巧合)——这个高度本身不是常数:换皮(标题栏
   * 47/48/47/40 四档实测)、开关项目工具条(`toggle-toolbar`)都会改它。
   *
   * 量法不去挑"标题栏多高 + 工具条多高"这两样分别是什么(以后顶部要是再加一块东西,这里
   * 就要跟着改),而是量 `.workarea`(App.tsx,顶部面板底下那一块)的顶边离窗口顶边多远,
   * 不管顶部到底由几块东西拼成。
   * ⚠️ 别拿两者的**高度**相减:终端开着时它占的那一截也不在 `.workarea` 里,会一起算进留白,
   *   半张纸被上下两道留白挤得一点不剩。
   *
   * 写进一个 CSS 变量(`--scratch-pad`,挂在下面 `rootRef` 这个根节点上)而不是 state,
   * 省一次「测完再渲染」的额外帧——其余同类测量(`butler-hanger.tsx`/`motion.ts`)也是这个
   * 写法。 */
  useLayoutEffect(() => {
    const el = rootRef.current
    const app = document.querySelector('.app')
    const workarea = document.querySelector('.workarea')
    if (!el || !app || !workarea) return
    const measure = (): void => {
      const h = workarea.getBoundingClientRect().top - app.getBoundingClientRect().top
      el.style.setProperty('--scratch-pad', `${Math.max(0, Math.round(h))}px`)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(app)
    ro.observe(workarea)
    return () => ro.disconnect()
  }, [rootRef])

  /** 光标此刻在第几行第几列,画在抬头上(见下面 `.scratch__pos`)。初值 `1:1` 就是
   *  空文档时光标真实所在的位置,不是一个"还没量出来"的占位。 */
  const [pos, setPos] = useState('1:1')
  const taRef = useRef<HTMLTextAreaElement>(null)
  /** 高亮背景层 —— 见下面 `.scratch__hl`,滚动跟着 textarea 走(手动同步,它自己没有滚动条)。 */
  const hlRef = useRef<HTMLPreElement>(null)

  /**
   * 从 DOM 现读一次光标/选区,刷进 `pos`。
   *
   * ⚠️ **不放在 `onChange` 里就够**:光标会动而文字不变的时候太多了(方向键、点一下、
   * 工具菜单替换完选区又落回选中态)——只挂在文字变化上会让这一行长期显示上一次的位置。
   * 所以调用点是 `onSelect`(键盘/鼠标改动选区都会触发,Chromium 对 textarea 是这样实现的)
   * 外加每处**程序化**挪动光标之后手动补一次(工具菜单替换、恢复内容时把光标放到末尾)——
   * 那些不保证会派发 `select` 事件。
   */
  const syncPos = (): void => {
    const ta = taRef.current
    if (!ta) return
    setPos(posLabel(ta.value, ta.selectionStart, ta.selectionEnd))
  }

  // 每次改动都重新猜一遍语言、切一遍词 —— 纸上这点文字量,猜错的代价只是颜色,
  // 重新猜一遍的代价可以忽略,不值得为这个引入防抖。
  const lang = useMemo(() => detectLanguage(text), [text])
  const tokenLines = useMemo(() => highlightLines(text, lang), [text, lang])

  // 高亮层没有自己的滚动条(overflow:hidden,见 CSS)——textarea 滚到哪儿,它跟到哪儿。
  // 光靠 onScroll 事件不够:程序化地改文字(比如工具菜单替换选区)可能让内容变短、
  // 触发一次隐式的回弹,不一定会派发 scroll 事件,所以每次渲染后也顺手同步一次。
  useEffect(() => {
    const ta = taRef.current
    const hl = hlRef.current
    if (!ta || !hl) return
    hl.scrollTop = ta.scrollTop
    hl.scrollLeft = ta.scrollLeft
  })

  /**
   * 工具菜单开不开、开的时候对着哪段选区、贴在屏幕哪个点。
   *
   * ⚠️ 选区(连带 `selection` 这段文字本身)在**呼出那一刻拍下来存进 state**,不是每次用都
   * 现读 `taRef.current.selectionStart`—— 鼠标点一下菜单项,焦点会先离开 textarea。DOM 上
   * selectionStart/End 其实焦点丢了也还在,但那是浏览器实现细节,不该拿来赌;拍一份快照
   * 才是这段区间的真凭据。`selection` 这份文字快照另有一个用处:菜单「按内容动态过滤」
   * (见下面 `displayed`)拿它挨个问每条工具的 `canApply`,同样不现读 —— 过滤这一刻的判断
   * 不该因为菜单开着期间(哪怕它已经吞掉了所有按键)文字某种方式变了而悄悄跟着变。
   *
   * `x`/`y` 是这张菜单贴哪儿:⌘K 贴光标(`caretClientRect`,见 caret-rect.ts),右键贴鼠标
   * 落点(原生 contextmenu 事件自带 clientX/clientY)—— 两条路径算法不一样,但落进同一个
   * state,画的时候(下面的 `ToolsMenu`)不分谁开的。
   */
  const [tools, setTools] = useState<{
    start: number
    end: number
    x: number
    y: number
    selection: string
  } | null>(null)
  /** 菜单里高亮到第几条 —— ↑↓/⌃N⌃P/⌃F⌃B/⌃V/鼠标悬停都改它,Enter 或数字/字母键执行它指的
   *  那条。真实 DOM 焦点全程留在 textarea 上(下面 `onKeyDown` 里 `if (tools)` 那段的注释),
   *  这是这张菜单唯一的落点,和 helm.tsx 的 `active` 是同一个模型。下标落在**当前显示**的
   *  那份列表(`displayed`)上,不是 `SCRATCH_TOOLS` 原始下标 —— 过滤之后条数变了,两套
   *  下标不通用。 */
  const [activeIdx, setActiveIdx] = useState(0)
  /** 菜单默认只显示 `canApply` 判为适用的工具,这个开关切到「全部」——菜单里的按钮或 Tab 键
   *  都会翻它。每次重新呼出菜单都重置回 false(见 openToolsAt):"上次看过全部"不该带到
   *  下一次呼出,不然会有"明明选区变了,菜单却还是老样子"的错觉。 */
  const [toolsShowAll, setToolsShowAll] = useState(false)
  /**
   * 菜单量出来的网格「第几行有哪几个下标」——只给 `onKeyDown` 里的 ↑↓/⌃N⌃P/⌃V/⌥V 查,查的
   * 时候才需要最新值。**故意不用 state**:这份数据只在按键那一刻才被读,变了不需要触发任何
   * 重渲染,包进 state 反而会在每次 `ToolsMenu` 量完之后多打一轮无意义的渲染。
   */
  const toolsGridRef = useRef<number[][]>([])

  /**
   * `kind:'view'` 工具(目前只有「JSON 可视化」)开出来的只读树,画在这张纸**下半截或右半截**
   * (`.scratch__resultdrawer`,方向按宽高比决定,见 styles.css)——原地展开的抽屉,不再是
   * 盖住半张纸的浮层。默认收起/不存在
   * (`viewOpen` 初值 false),来一条新结果就自动展开一次(见下面 runTool),平时半个像素
   * 都不占,呼应"随手记一笔"不该被一块常驻的结果区顶掉手感。
   */
  const [view, setView] = useState<{ label: string; data: unknown } | null>(null)
  /** 抽屉此刻是不是撑开的 —— 和 `view` 分开一个 state:收起抽屉不等于扔掉上一条结果,
   *  重新点开「结果」那颗按钮还看得见,直到下一条结果把它替换掉。 */
  const [viewOpen, setViewOpen] = useState(false)
  /** 结果抽屉里「树形 / 图形」两种画法切换,不跟着 `view` 换结果重置 —— 用户选过一次画法,
   *  大概率下一条结果也想用同一种看。 */
  const [viewMode, setViewMode] = useState<ResultMode>('tree')
  /** 抽屉占 `.scratch__body` 主轴的百分比 —— 用户拖过分隔条才有值,null = 用 CSS 默认
   *  (贴右 50%,贴底 min(45%,360px))。贴右/贴底**各存一份**:方向是 CSS 容器查询按宽高比
   *  定的,同一个百分比在两个方向上意思完全不同(宽的一半 vs 高的一半),混成一份会让
   *  拖窗口改了方向之后抽屉突然变形。双击分隔条清掉这一份,回到默认。 */
  const [drawerPct, setDrawerPct] = useState<{ row: number | null; col: number | null }>(() => {
    const read = (k: string): number | null => {
      const n = Number(localStorage.getItem(k))
      return n > 0 ? n : null
    }
    return { row: read('selena.scratchDrawerW'), col: read('selena.scratchDrawerH') }
  })
  const bodyRef = useRef<HTMLDivElement>(null)
  function onDrawerSashDown(e: ReactPointerEvent<HTMLElement>): void {
    const body = bodyRef.current
    if (!body) return
    // 方向读真实的 computed style,不自己再算一遍宽高比 —— 以 CSS 容器查询的判定为准。
    const isRow = getComputedStyle(body).flexDirection === 'row'
    const rect = body.getBoundingClientRect()
    const axis: 'row' | 'col' = isRow ? 'row' : 'col'
    let pct = 0
    startSashDrag(e, {
      cursor: isRow ? 'col-resize' : 'row-resize',
      onMove: (ev) => {
        // 抽屉在右/在下 ⇒ 它的尺寸 = 主轴终点 − 指针位置。两头各留 15%,不让任何一边被拖没。
        const raw = isRow
          ? (rect.right - ev.clientX) / rect.width
          : (rect.bottom - ev.clientY) / rect.height
        pct = Math.round(Math.min(85, Math.max(15, raw * 100)) * 10) / 10
        setDrawerPct((p) => ({ ...p, [axis]: pct }))
      },
      onEnd: () => {
        if (pct > 0)
          localStorage.setItem(isRow ? 'selena.scratchDrawerW' : 'selena.scratchDrawerH', String(pct))
      }
    })
  }
  function resetDrawerSize(): void {
    const isRow = bodyRef.current && getComputedStyle(bodyRef.current).flexDirection === 'row'
    localStorage.removeItem(isRow ? 'selena.scratchDrawerW' : 'selena.scratchDrawerH')
    setDrawerPct((p) => ({ ...p, [isRow ? 'row' : 'col']: null }))
  }
  /** 收起抽屉。光标原来在里头的话跟着回正文 —— 它待的那块地方没了。 */
  const closeDrawer = (): void => {
    const inside = document.activeElement?.closest('.scratch__resultdrawer')
    setViewOpen(false)
    if (inside) taRef.current?.focus({ preventScroll: true })
  }
  // Esc 收起抽屉(OVERLAY 层,比整张纸的 PANEL 层更内侧 —— 抽屉是眼前更小的那一层,该先被
  // 这一下 Esc 处理掉)。不用 useDismiss:抽屉不再是盖住内容的浮层,点旁边接着打字是常态,
  // 不该被判成"点外面",于是没有点外面自动关这回事,只有 Esc、抽屉里的 q 和那颗 ✕。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!viewOpen) return false
    closeDrawer()
    return true
  })

  const openToolsAt = (start: number, end: number, x: number, y: number): void => {
    if (start === end) {
      // 说清楚而不是悄悄不开 —— 呼出键按下去毫无反应,人会以为它坏了。
      message('先选中一段文字,再呼出工具菜单')
      return
    }
    setActiveIdx(0)
    setToolsShowAll(false) // 每次重新呼出都回到"只看适用"——见上面那个 state 上的注释
    setTools({ start, end, x, y, selection: text.slice(start, end) })
  }

  /**
   * 菜单此刻该显示哪些工具 —— `toolsShowAll` 时原样给 `SCRATCH_TOOLS`,否则按选区文字过滤
   * 一遍(`canApply` 没写就是万能,见 scratch-tools.ts 里 `ScratchTool` 接口那段注释)。
   * 顺带兜个底:万一过滤完一条都不剩(理论上不会 —— 大写/小写/哈希这些万能工具总在),
   * 就退回全部,总不能弹出一张空菜单。
   */
  const displayed = useMemo((): readonly ScratchTool[] => {
    if (!tools || toolsShowAll) return SCRATCH_TOOLS
    const applicable = SCRATCH_TOOLS.filter((t) => !t.canApply || t.canApply(tools.selection))
    return applicable.length ? applicable : SCRATCH_TOOLS
  }, [tools, toolsShowAll])

  const runTool = async (t: ScratchTool): Promise<void> => {
    if (!tools) return
    const { start, end } = tools
    setTools(null)
    // 哈希那两条要 await Web Crypto —— 多数工具是同步的,await 一个非 Promise 值等于立刻拿到它。
    const r = await t.run(text.slice(start, end))
    if (!r.ok) {
      message(`没弄成 —— ${r.error}`)
      return
    }
    if (t.kind === 'view') {
      // 「可视化」不改文字 —— 选区原样留着(下面 push 那条替换逻辑对这类工具不适用),
      // 收起抽屉之后接着写就是接着写,不会发现选中的那段字被换掉了。
      setView({ label: t.label, data: r.view })
      setViewOpen(true) // 新结果**自动展开一次**——弹出来却要再点一下才看得见等于白弹。
      return
    }
    const value = r.value ?? ''
    // 拼接用**此刻文档框里最新**的正文,不是调用这条工具那一刻捕获的 `text` —— 异步工具等待
    // 期间用户完全可能已经在别处继续打字了,拿旧快照拼接会把那几个字悄悄吃掉。
    // 走 replaceIn(它派的 input 会经 onChange 走到 push):⌃/ 一步撤回原文,再撤还能接着往前走。
    const ta = taRef.current
    if (ta) replaceIn(ta, start, end, value)
    else push(text.slice(0, start) + value + text.slice(end))
    // 结果**留在选中态**而不是把光标丢在末尾:日常这类操作常常是接力的
    // (Base64 解出来再格式化一遍 JSON),选中着才能直接按下一记工具键。
    requestAnimationFrame(() => {
      const next = taRef.current
      if (!next) return
      next.focus()
      next.setSelectionRange(start, start + value.length)
      syncPos() // 程序化挪的光标,`select` 事件不保真 —— 手动补一次(见 syncPos 上面的注释)。
    })
  }

  // 工具菜单「点外面收 / Esc 收」并在下面的 `ToolsMenu` 组件自己那句 useDismiss 里
  // (2026-09-10 起它换成贴光标/贴鼠标弹出,壳跟着挪进了那个组件,原理不变:P2-3)。
  // 结果抽屉的 Esc 在上面单独收了一条(它不再是浮层,没有「点外面」这回事,见那条注释)。

  // 打开时把正文取回来。正文住主进程(全局唯一一份、要跨窗口、要能崩溃恢复),
  // 所以这里每次打开都读一次 —— 它很短,一趟 IPC 不值得优化。
  //
  // ⚠️ **退场期间一个字都不做**(`leaving` 那一支)。看着像多余的防御,其实是一条真实的路:
  //    App 那边的渲染条件是 `{(scratchOpen || scratchLeaving) && <ScratchPad/>}`,而
  //    `useLeave` 是在 `useLayoutEffect` 里才把 `leaving` 置真的 —— 于是「收起」那一刻
  //    React 先把这个组件**卸载**掉(两个条件同时为假),紧接着又**挂载一个新实例**
  //    (leaving=true)。新实例会把下面这个 effect 从头跑一遍,rAF 里那句 `ta.focus()`
  //    就把光标从刚刚还回去的地方**又抢回**一块正在淡出的纸上 —— 0.18s 后它卸载,
  //    焦点掉在 body 上。2026-09-21 接焦点归还时被 `_focus-stack-probe.mjs` 当场量到:
  //    ④ 那一步焦点是 BODY,而归还其实已经跑成了。
  useEffect(() => {
    if (leaving) return
    let alive = true
    void window.api.scratch.get().then((r) => {
      if (!alive) return
      setText(r.text)
      setRecovered(r.recovered)
      setFetched(r)
    })
    return () => {
      alive = false
    }
  }, [leaving])

  /** 正文取回来、光标摆好了吗。没摆好就收了的话,这张纸还是白的,不能拿它盖掉上次记下的样子。 */
  const settled = useRef(false)
  // 取回来的字已经画进 textarea 了(layout effect 在提交之后跑),摆光标和滚动。
  useLayoutEffect(() => {
    const ta = taRef.current
    if (!fetched || !ta) return
    // 不让浏览器替人滚:焦点一进去它会先把光标滚进来,离开时看的那一屏就没了。
    ta.focus({ preventScroll: true })
    // 接着离开时的样子。接不上就把光标放到末尾:捡回来的内容多半是要接着写的,
    // 而默认的 0 位置会让人先按一下 ⌘↓。
    if (fetched.recovered || !resumeScratch(ta)) {
      ta.setSelectionRange(fetched.text.length, fetched.text.length)
      ta.scrollTop = ta.scrollHeight
    }
    settled.current = true
    syncPos()
  }, [fetched])

  // 离开的那一拍记下样子。挂在 layout effect 的清理上:带退场的(`leaving` 变真)和直接卸掉的
  // (少动效那一档)都走这儿,而且 textarea 都还在页面上,滚动量得出来。
  useLayoutEffect(() => {
    const ta = taRef.current
    if (leaving || !ta) return
    return () => {
      if (settled.current) keepScratch(ta)
      settled.current = false
    }
  }, [leaving])

  const push = (next: string): void => {
    setText(next)
    setRecovered(false)
    // 单向,不等回执 —— 跟着打字走(落盘在主进程那边去抖 5s)。
    window.api.scratch.set(next)
  }

  /**
   * 存成 junk 文件。
   *
   * ⚠️ 回执走**回显区**(echo.ts),不再是纸上那条 note(2026-08-16)。它是"说一句就完"的
   * 东西 —— 而纸上那条位置属于「这张纸此刻是什么状态」(上次没退干净)。混在一处的坏处很
   * 具体:存完纸就空了,那条回执却还挂在一张空纸的抬头下面,读起来像"这张空纸有点问题"。
   * 放回显区之后它和别处所有一次性的话在**同一行**出现,而那正是 emacs 的 echo area。
   */
  const saveJunk = async (): Promise<void> => {
    const ta = taRef.current
    if (!ta) return
    const sent = ta.value
    const r = await window.api.scratch.saveAsJunk()
    // ⚠️ 失败必须**说出来**:用户按这一记就是不想丢东西,而"存了但其实没存"是最坏的失效。
    if (!r.ok) return message(`没存成 —— ${r.error}`)
    // 存完草稿纸就清空 —— 「这张纸我要留着」的意思就是它不再是草稿了(同主进程那边)。
    const cleared = clearSaved(ta, sent)
    // 等回执的工夫纸已经收了:记下的样子也得跟着变成清空之后的,再打开才接得上、撤得回来。
    if (!settled.current) keepScratch(ta)
    if (!cleared) return message(`存好了:${r.path}。存的时候字又改了,纸上的没清`)
    const undo = kbRef.current.undo
    message(`存好了:${r.path}${undo ? `,${boundKeyLabel(undo, mac)} 拿回来` : ''}`)
  }

  const cap = (a: KeybindAction): string => boundKeyLabel(bindings[a], mac)

  // 「存成文件」/「工具菜单」/「半屏切换」三条**局部命令**在渲染层自己匹配 ——
  // 和 Monaco 认 `save-file` 是**同一个套路**(见 editor/monaco-views.tsx:比对
  // 当前生效的签名,而不是写死 ⌘S,这样用户在设置里改绑之后立刻生效)。
  //
  // 主进程那边:它会把这几记解析成这三条(草稿层赢),但它们都没有投递通道
  // ⇒ canFire false ⇒ 原样放行到这儿。焦点不在这张纸上时,同一记 ⌘S 在主进程
  // 解析成 save-file 并**被它发走**,压根到不了这里。
  //
  // 结果抽屉也是这张纸的一部分,焦点在那儿时走的是同一份。
  const runPadKey = (e: ReactKeyboardEvent): boolean => {
    const sig = eventSignature(e.nativeEvent)
    const cmd = (['scratch-tools', 'scratch-save-junk', 'scratch-fullscreen'] as const).find((c) => sig === kbRef.current[c])
    const ta = taRef.current
    if (!sig || !cmd || !ta) return false
    e.preventDefault()
    e.stopPropagation()
    noteMacroStep(cmd, 1)
    if (cmd === 'scratch-fullscreen') cycleScratchLayout()
    else if (cmd === 'scratch-save-junk') void saveJunk()
    else {
      // 菜单开着的时候按键全由正文那个框接,焦点得在它上面。
      ta.focus({ preventScroll: true })
      // ⌘K 贴光标 —— 选区活的那一头(selectionEnd)通常正是眼睛盯着的地方,
      // caretClientRect 只求它的屏幕坐标,往下让半行给光标本身留出空间。
      const r = caretClientRect(ta, ta.selectionEnd)
      openToolsAt(ta.selectionStart, ta.selectionEnd, r.x, r.y + r.lineHeight + 4)
    }
    return true
  }

  return (
    // 这块浮层的身份(哪一层 / Esc 排第几 / z 序 / 焦点还给谁)全在上面那一处 useFloater 里,
    // 下面只负责把它给的东西挂上去。
    // ⚠️ **没有 onMouseDown={onClose}**(2026-08-16 去掉的,别写回来):遮罩撤了之后,点这张
    //    纸外面是要跟底下那屏交互 —— 顺手把纸关掉是意外,而且关掉的是他正在照着抄的上下文。
    //    收起走 Esc(上面那条 cancel)。
    <div
      ref={rootRef}
      className={`scratch${layout !== 'full' ? ` is-${layout}` : ''}${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-label="草稿纸"
      style={{ zIndex: fl.zIndex }}
    >
      <div
        className={`scratch__box${layout === 'full' ? ' is-full' : ' is-half'}`}
        // 锚点挂在 **box** 上而不是最外层:最外层是铺满屏幕的定位壳,焦点进不去它。
        // 这一份 `data-focus-region="scratch"` 让下面那三条局部键位(⌘S / ⌘K / ⌘⇧F)
        // 在这一层里活着;退场那 0.18s 里 useFloater 自动把它摘掉(`open: !leaving`)——
        // 留着的话它们会在一块看不见的纸上多活一瞬。
        {...fl.anchorProps}
      >
        <div className="scratch__head">
          <span className="scratch__title">草稿纸</span>
          {/* 空的时候说「空」不说「0 字」—— 规格书里那条 `initial-scratch-message nil`
              的意思就是空就是空,而 `0 字` 是个要人去读才知道"没事"的数字。 */}
          <span className="scratch__count">{text.length === 0 ? '空' : `${text.length} 字`}</span>
          {/* 语言徽章:自动猜的,没有开关。猜不出来(纯文本)就不显示 —— 沉默好过硬凑一个。 */}
          {lang !== 'text' && <span className="scratch__lang">{SCRATCH_LANG_LABELS[lang]}</span>}
          {/* 光标位置 —— 之前这张纸没有任何地方说得出"我此刻在哪儿"。 */}
          <span className="scratch__pos">{pos}</span>
          <span className="scratch__spacer" />
          {/* 「结果」抽屉的开关 —— 只在弹过至少一条结果(`view` 非空)才画出来,没弹过的时候
              这颗按钮本身也不占地方,呼应"默认底部是收起来或者不显示的"这条要求的后半句。 */}
          {view && (
            <button
              type="button"
              className="scratch__resulttoggle"
              aria-pressed={viewOpen}
              title={`${view.label} 的结果`}
              onClick={() => (viewOpen ? closeDrawer() : setViewOpen(true))}
            >
              {viewOpen ? '收起结果' : '结果'}
            </button>
          )}
          <button
            type="button"
            className="scratch__fsbtn"
            aria-label={`${LAYOUT_LABEL[layout]} —— 按 ${cap('scratch-fullscreen')} 切到${LAYOUT_LABEL[NEXT_LAYOUT[layout]]}`}
            title={`${cap('scratch-fullscreen')} 铺满 ⇄ 左半屏 ⇄ 右半屏`}
            onClick={() => {
              cycleScratchLayout()
              taRef.current?.focus()
            }}
          >
            {LAYOUT_LABEL[layout]}
          </button>
          {/* 键位写在抬头上 —— 这张纸的局部命令在别处不存在,不说出来没人猜得到。 */}
          <span className="scratch__keys">
            <span className="kbd">{cap('scratch-save-junk')}</span> 存成文件 ·{' '}
            <span className="kbd">{cap('scratch-tools')}</span> / 右键选区 工具 ·{' '}
            <span className="kbd">{cap('scratch-fullscreen')}</span> 铺满/左半/右半 ·{' '}
            <span className="kbd kbd--wide">Esc</span> 收起
          </span>
        </div>
        {recovered ? <div className="scratch__note">上次没退干净 —— 这是恢复回来的内容</div> : null}
        {tools && (
          <ToolsMenu
            x={tools.x}
            y={tools.y}
            items={displayed}
            total={SCRATCH_TOOLS.length}
            showAll={toolsShowAll}
            activeIdx={activeIdx}
            onHover={setActiveIdx}
            onRun={(t) => void runTool(t)}
            onToggleShowAll={() => {
              setToolsShowAll((v) => !v)
              setActiveIdx(0) // 同 onKeyDown 里 Tab 分支那句注释:显示的条数变了,回到第一条
            }}
            onGrid={(rows) => {
              toolsGridRef.current = rows
            }}
            onClose={() => setTools(null)}
          />
        )}
        {/* 正文 + 结果抽屉的共同容器——`.scratch__head` 不在里面,抬头永远横在最上面不跟着转向。
            `.scratch__box` 给它挂了 `container-type:size`,这一层的 `flex-direction` 按纸面
            自己的宽高比在 styles.css 里用 `@container` 决定(宽≥高就改左右分栏),不是 JS 量的。
            2026-10-18 新增,此前 `.scratch__tawrap`/`.scratch__resultdrawer` 是 `.scratch__box`
            的直接子节点,上下分栏写死在 `.scratch__resultdrawer` 的 CSS 里。 */}
        <div
          className="scratch__body"
          ref={bodyRef}
          style={
            {
              ...(drawerPct.row != null && { '--scratch-drawer-w': `${drawerPct.row}%` }),
              ...(drawerPct.col != null && { '--scratch-drawer-h': `${drawerPct.col}%` })
            } as CSSProperties
          }
        >
          <div className="scratch__tawrap">
            {/* 高亮背景层:aria-hidden + pointer-events:none(CSS 里),真正吃鼠标/键盘的是
                下面那个 textarea——它的文字被设成透明,用户看到的字其实全是这一层画出来的。
                这就是「不上 Monaco」也能有语法高亮的办法,见文件头与 scratch-highlight.ts。 */}
            <pre className="scratch__hl" aria-hidden ref={hlRef}>
              {tokenLines.map((tokens, li) => (
                <span key={li}>
                  {tokens.map((t, ti) =>
                    t.cls ? (
                      <span key={ti} className={`shl-${t.cls}`}>
                        {t.text}
                      </span>
                    ) : (
                      t.text
                    )
                  )}
                  {li < tokenLines.length - 1 ? '\n' : null}
                </span>
              ))}
            </pre>
            <textarea
              ref={taRef}
              className="scratch__ta"
              value={text}
              // 不要 placeholder —— `initial-scratch-message nil`,空就是空。
              spellCheck={false}
              onChange={(e) => {
                push(e.target.value)
                syncPos() // 打字也会挪光标(哪怕只是往后移一格),抬头那行得跟着变。
              }}
              onSelect={syncPos}
              onClick={syncPos}
              onKeyUp={syncPos}
              onScroll={(e) => {
                const hl = hlRef.current
                if (!hl) return
                hl.scrollTop = e.currentTarget.scrollTop
                hl.scrollLeft = e.currentTarget.scrollLeft
              }}
              onContextMenu={(e) => {
                // 右键也能呼出工具菜单 —— **只在有选区的时候**接管:没选东西时右键的意思
                // 十有八九是"粘贴"或"全选",原生菜单本来就管这个,截胡了反而少一条路。
                // 贴的是鼠标落点(原生事件自带 clientX/clientY),不用算 caretClientRect。
                const ta = e.currentTarget
                if (ta.selectionStart === ta.selectionEnd) return
                e.preventDefault()
                openToolsAt(ta.selectionStart, ta.selectionEnd, e.clientX, e.clientY)
              }}
              onKeyDown={(e) => {
                // 工具菜单开着的时候,这个 textarea 的 onKeyDown **整个被菜单接管**——
                // 无论 ⌘K 还是右键呼出的,DOM 焦点全程留在这儿不动(见 tools state 和
                // ToolsMenu 组件上的两处注释),这段必须排在**最前面**:不然下面 emacs 那
                // 一族会把 ↓ 当成"下一行"、把字母当成正常输入,谁都不知道菜单还开着。
                if (tools) {
                  // 再按一次呼出键 = 关掉 —— 呼出键本来就该是它自己的开关,而不是"按了
                  // 没反应"(何况菜单开着时下面数字/字母热键那条本可能把 ⌘K 的 K 误当成
                  // 热键 'k',所以这一条也必须排在热键判断之前)。
                  if (eventSignature(e.nativeEvent) === kbRef.current['scratch-tools']) {
                    e.preventDefault()
                    e.stopPropagation()
                    setTools(null)
                    return
                  }
                  if (e.key === 'Escape') return // 交给 ToolsMenu 自己的取消链(useDismiss)
                  // Tab 切换「只看适用 / 全部」—— 显示的条数变了,活跃项跟着回到第一条,
                  // 不然旧下标可能落到一个现在压根不存在(全部→适用)或者指错(适用→全部,
                  // 同一个下标在两份列表里对不上号)的工具上。
                  if (e.key === 'Tab') {
                    e.preventDefault()
                    setToolsShowAll((v) => !v)
                    setActiveIdx(0)
                    return
                  }
                  // ↑↓ 或 emacs 的 ⌃N/⌃P —— **按列**走到上/下一行(多列网格,见 ToolsMenu
                  // 文件头那段),行是量出来的真实布局(`toolsGridRef`),不是靠数学算的。
                  const nav = listNavKey(e.nativeEvent)
                  if (nav) {
                    e.preventDefault()
                    setActiveIdx((i) => moveGridVertical(i, nav, toolsGridRef.current))
                    return
                  }
                  // ←→ 或 emacs 的 ⌃F/⌃B —— 打平的上一条/下一条(`moveActive`),阅读顺序
                  // 天然就是"往右一格":不需要量网格,列表本来就是按这个顺序摆的。
                  const rowNav = rowNavKey(e.nativeEvent)
                  if (rowNav) {
                    e.preventDefault()
                    setActiveIdx((i) => moveActive(i, rowNav, displayed.length))
                    return
                  }
                  // ⌃V/⌥V(mac)或 ⌥V/⌥⇧V(其它平台)—— 复用系统既有的 page-down/page-up
                  // 键位(emacs-scroll.ts 那套,设置里能改绑),翻一次相当于跨 TOOLS_PAGE_ROWS
                  // 行,而不是翻一整"屏"——这张菜单是个小浮层,量不出"一屏是几行"这种概念,
                  // 固定跳几行是够用的近似(见 TOOLS_PAGE_ROWS 定义处的注释)。
                  if (eventSignature(e.nativeEvent) === kbRef.current['page-down']) {
                    e.preventDefault()
                    setActiveIdx((i) => moveGridVertical(i, 'next', toolsGridRef.current, TOOLS_PAGE_ROWS))
                    return
                  }
                  if (eventSignature(e.nativeEvent) === kbRef.current['page-up']) {
                    e.preventDefault()
                    setActiveIdx((i) => moveGridVertical(i, 'prev', toolsGridRef.current, TOOLS_PAGE_ROWS))
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void runTool(displayed[activeIdx])
                    return
                  }
                  // 数字/字母键直达对应工具 —— 但只认**裸键**(同 use-keymap.ts 里"按键前
                  // 先确认没按着修饰键"的纪律):按着 ⌘/⌃/⌥ 的组合键,哪怕字面上也是个
                  // 字母(比如再按一次 ⌘K 的 K),绝不能被这里误判成菜单热键。
                  if (!e.metaKey && !e.ctrlKey && !e.altKey) {
                    const hi = TOOL_HOTKEYS.indexOf(e.key.toLowerCase())
                    if (hi >= 0 && hi < displayed.length) {
                      e.preventDefault()
                      void runTool(displayed[hi])
                      return
                    }
                  }
                  // 别的键一律吞掉,不落给下面这一大段编辑逻辑 —— 菜单开着时正常打字会把
                  // 这段选区(菜单正操作的东西)悄悄改掉,而用户这一刻的注意力在菜单上。
                  e.preventDefault()
                  return
                }
                // Escape 走统一的取消链(见下面的 useCancelable)。
                // ⚠️ 那条 cancel 的语义是「**收起并保留内容**」,不是丢弃 —— 别"统一"成清空。
                if (runPadKey(e)) return
                // ── emacs 那一族(2026-09-10)────────────────────────────────────────
                // 这张纸此前**一条 emacs 键都没接**——⌃N/⌃P/⌃A/⌃E/⌃K/⌃W/⌥F/⌥B… 全部原样
                // 落给浏览器(大多数根本不是浏览器的默认绑定,所以按下去什么都不发生)。
                // 而 shared/layers.ts 早就把 `scratch` 挂在 `text-edit`/`text-line` 底下 ——
                // 三族命令的**层归属**从一开始就包含这张纸,只是 scratch.tsx 这边一直没接线。
                // 接法和 composer/minibuffer/helm 那几处**一模一样**(同一套 emacs-keys.ts),
                // 顺序也一样:先吃前缀参数的数字,再问 isearch,最后才是移动/杀死环/行内编辑。
                // TAB 在这儿是缩进,不是「下一站」:抬头的按钮有各自的键,结果抽屉走 ⌃X o。
                // 排在下面那步之前:它不认识 TAB,会把 ⌃U 给的数收走。
                if (e.key === 'Tab' && !(e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing)) {
                  e.preventDefault()
                  indentInField(e.currentTarget, e.shiftKey ? -1 : 1)
                  syncPos()
                  return
                }
                // 算一行出厂只有 C-x C-e;自己给它绑了直接键的话在这儿接,同样要赶在收走 ⌃U 之前。
                const sig = eventSignature(e.nativeEvent)
                if (sig && sig === kbRef.current['scratch-eval']) {
                  e.preventDefault()
                  const arg = takeFullArg()
                  noteMacroStep('scratch-eval', 1, arg)
                  evalInScratch(e.currentTarget, arg)
                  syncPos()
                  return
                }
                if (consumeArgDigit(e.nativeEvent)) {
                  e.preventDefault()
                  return
                }
                const find = isearchCommandFor(e.nativeEvent, 'scratch')
                // ⌃S = 在这张纸上 swoop(2026-12-25 用户要的);⌃R 仍是一次一个命中的 isearch。
                if (find === 'isearch-forward' && hlRef.current) {
                  e.preventDefault()
                  openScratchSwoop(e.currentTarget, hlRef.current, syncPos)
                  return
                }
                if (find) {
                  if (isearchBy(find, { kind: 'field', el: e.currentTarget })) e.preventDefault()
                  return
                }
                // `C-j`:换行并缩进(裸回车只换行)。
                if (eventSignature(e.nativeEvent) === kbRef.current['insert-newline'] && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  const ta = e.currentTarget
                  const nl = newlineIndent(ta.value, ta.selectionStart)
                  replaceIn(ta, ta.selectionStart, ta.selectionEnd, nl)
                  noteMacroText(nl)
                  syncPos()
                  return
                }
                const cmd = emacsCommandFor(e.nativeEvent, 'scratch')
                if (cmd && runEmacsInField(cmd, e.currentTarget)) {
                  e.preventDefault()
                  syncPos() // 移动/杀死环那几族都改了光标或选区,同步一次。
                }
              }}
            />
          </div>
          {/* 结果抽屉 —— 挤占 `.scratch__tawrap` 的空间(`.scratch__body` 是 flex 列或行,这一块
              `flex:0 0 auto`),不是盖住它的浮层:默认不出现(`view` 还没弹过东西),弹过一条
              之后跟着 `viewOpen` 收起/展开,收起时结果还留着,不是被丢弃(见上面 view/viewOpen
              两个 state 上的注释)。 */}
          {view && viewOpen && (
            <ResultDrawer
              label={view.label}
              data={view.data}
              mode={viewMode}
              onMode={setViewMode}
              onClose={closeDrawer}
              onPadKey={runPadKey}
              onSashDown={onDrawerSashDown}
              onSashReset={resetDrawerSize}
            />
          )}
        </div>
      </div>
    </div>
  )
}
