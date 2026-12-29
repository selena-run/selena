// **裸键分发器** —— 一块面板声明「我是哪一层」+「这些动作我会做」,剩下的归这里。
//
// 它兑现的是方案里那条**两条独立解析链**:
//   · 键 → 动作:走 renderer/emacs/bare-keys.ts 的表 + shared/layers.ts 的家谱(纯函数,可单测)
//   · 动作 → 实现:**就近注册**,由焦点所在那块提供实现的面板接住
//
// 第二条是这套东西能省下四张表的原因。`next-row` 只有一个名字,待办、历史、文件树各自
// 提供自己的实现;换成"每块面板一条命令"的话,设置页会出现四行「下一行」,而人心里
// 想的只有一件事(renderer/emacs/bare-keys.ts 文件头讲的是同一件事)。
//
// ── 三条纪律落在哪儿 ────────────────────────────────────────────────────────
// ① **裸键永不进主进程** —— 这个文件整个活在渲染层,主进程一行都不碰。
// ② **输入态让路** —— 收在 `shouldYield` 一处,不让每块面板自己记得。
// ③ **⌥ 合字** —— 裸键**定义上就不认任何修饰键**(⌥/⌘/⌃ 一个都不带),所以那个坑在
//    这条路上根本不存在,不需要 alt-glyph-guard。⇧ 是唯一的例外,而它多半已经在 `e.key` 里
//    体现了(`G` 就是 `G`);`key` 不变的那几个(⇧Tab、⇧空格、⇧←)在表里写成 `S-Tab` / `S- ` / `S-ArrowLeft`,
//    由 bareActionFor 单问一句。
//    带修饰键的有两条路,各走各的:`M-<` / `M->`(见 onKeyDown 里那段,`emacsCommandFor` 走的是
//    eventSignature,alt/shift 按着时一律从 `code` 取键),和表里写成 `M-` 打头的那几行 —— 只许方向键
//    和数字,前者 ⌥ 按着 `key` 不变,后者由 bareActionFor 从 `code` 取。

import { useCallback, useEffect, useMemo, useRef } from 'react'
import { bareActionFor, bareKeysFor, type BareAction, type BareKey, type BareView } from './emacs/bare-keys'
import { consumeListArg, emacsCommandFor } from './emacs-keys'
import { focusLayers } from './layer-report'
import { takeOptionalArg } from './prefix-arg'
import { parentChain, type ConcreteLayerId } from '../../shared/layers'

/**
 * 一块面板提供的动作实现。没提供的动作 = 这块面板不做这件事,那一记键原样放行。
 *
 * **返回 `false` = 「这件事我做,但此刻做不了」** —— 那一记键同样原样放行,不被吞掉。
 * 典型是「打开这一行」而焦点根本不在任何一行上:此时 Enter 该落给它本来的去处
 * (焦点在按钮上就按按钮),而不是变成一记什么都不发生的哑键。
 *
 * 这和「没提供实现」是两件不同的事,只是处置相同 —— 同主进程那条
 * 「解析得出来 ≠ 发得出去,发不出去就返回 false 放行」。返回 `undefined` 算接住了。
 *
 * `n` 是 ⌃U 的参数,没给是 1。走行那几条拿它当步数,别的不用理会 —— 它已经被取走了。
 * 翻屏那种「没给」和「给了 1」是两回事的看 `given`,没给是 null。
 * `key` 是按下的那一记,给一行登记了好几记、而且按哪一记不一样的用(提问卡的 1–9)。
 */
type BareImpl = (n: number, given: number | null, key: string) => void | boolean
export type BareImpls = Readonly<Partial<Record<BareAction, BareImpl>>>

/**
 * 此刻真的**有实现**的那些裸键 —— 自省面板读的就是它。
 *
 * ⚠️ **不是** `bareKeysFor(layer)`。那张表说的是"这一层**能**有哪些裸键",而面板要回答的是
 * 「我此刻按下去**真的有反应**的是哪些」。两者的差在于:一块面板可能只实现了 list 层的
 * 一半动作(比如历史会话没有"在这块面板里找")。照静态表画的话,那一行就是句谎话 ——
 * 本仓反复写的那句「面板撒谎比面板不存在更糟」在这儿是字面意思。
 */
export interface LiveKeymap {
  layer: ConcreteLayerId
  /** 有实现的那些行,顺序 = 家谱顺序(这一层自己的在最前)。 */
  rows: readonly BareKey[]
  /** 答案出自的那一份**还挂着没有**。自省面板靠它决定要不要跟着收。 */
  alive: () => boolean
}

// ── 注册栈 ──────────────────────────────────────────────────────────────────
//
// 先例是 emacs-scroll.ts 的滚动容器注册栈,这里照抄它的形状:后挂载的排在后面。
// ⚠️ **挂载的先后只在同一层里算数**(那一层挂着两份时取后来的)。跨层得看焦点在哪儿 ——
//    文件树整天开着,谁最后挂上和人此刻站在哪儿没有关系,见 currentLayer。
//
// ⚠️ 用**数组存注册项对象**而不是 Map<layer, impls>:同一层可以同时挂着两块
// (比如主对话和秘书对话都是 composer),按身份摘除才不会互相踩(同 pushLayer 的理由)。
interface Registration {
  layer: ConcreteLayerId
  impls: BareImpls
  /** 此刻是清单还是看板。只有一种样子的面板不报。 */
  view?: BareView | undefined
}
const stack: Registration[] = []

/** 注册表变了 —— 通知自省面板重画。 */
const listeners = new Set<() => void>()
function notify(): void {
  for (const fn of listeners) fn()
}

/** 订阅"谁挂着"的变化。自省面板开着的时候用得上(底下那块走了它得跟着收)。 */
export function subscribeKeymaps(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

// ── `?` 由框架统一接住 ──────────────────────────────────────────────────────
//
// `panel-help` 是唯一一个**不要求面板自己实现**的动作:它对每块面板都是同一件事
// (「把此刻能按的列出来」),而那件事这个文件比面板更清楚 —— 它手里就有注册栈。
//
// 让每块面板各写一遍的话,漏掉的那块表现是"别处按 ? 有反应、这儿没有",
// 而这种不一致恰恰是最伤的:用户会以为这块面板压根没有键位。
let helpOpener: (() => void) | null = null

/** 自省面板挂载时把自己的开关登记进来。App 侧调一次即可。 */
export function setPanelHelpOpener(fn: (() => void) | null): void {
  helpOpener = fn
}

/**
 * 此刻焦点所在的那一层。哪块区域都不在 = 'global'。
 *
 * 读的就是报给主进程的那一份(layer-report 的 focusLayers),不在这儿另认一套:同一刻 M-x 按一块
 * 地方列命令、「这儿能按什么」却说另一块,人没法判断该信谁。底栏、M-x、「这记键是什么」是**叠上来**
 * 的,焦点进了它们的输入框,答的仍然是原来那块地方。
 */
export function currentLayer(): ConcreteLayerId {
  return focusLayers().at(-1) ?? 'global'
}

/**
 * 焦点**所在那一层**的面板此刻的活键表。那一层没有面板注册时给 null ——
 * 那时自省面板该说"这块地方没有单键",而不是拿别处的面板顶上。
 */
export function liveKeymap(): LiveKeymap | null {
  const layer = currentLayer()
  const reg = stack.findLast((r) => r.layer === layer)
  if (!reg) return null
  const rows = bareKeysFor(layer).filter((bk) => (!bk.on || bk.on === reg.view) && implFor(reg, bk.action))
  if (rows.length === 0) return null
  return { layer, rows, alive: () => stack.includes(reg) }
}

/**
 * 这块面板此刻对这个动作的实现。`panel-help` 走框架那份(见 helpOpener)。
 *
 * ⚠️ 面板**可以覆盖** `panel-help`(自己的实现优先)—— magit 那块就有自己的总菜单,
 * 将来要接进来的话不该被框架这份顶掉。
 */
function implFor(reg: Registration, action: string): BareImpl | null {
  const own = reg.impls[action]
  if (own) return own
  if (action === 'panel-help' && helpOpener) return helpOpener
  return null
}

/**
 * M-x、前缀键、宏送来的「到最上面 / 到最下面」:没有按键可冒泡,由焦点所在那块面板的
 * `first-row` / `last-row` 接。返回有没有接住 —— 正文那几层有光标可走,归 emacs-keys.ts。
 */
export function runPanelEdge(id: string): boolean {
  if (id !== 'beginning-of-buffer' && id !== 'end-of-buffer') return false
  const layer = currentLayer()
  if (parentChain(layer).includes('text')) return false
  const reg = stack.findLast((r) => r.layer === layer)
  const run = reg && implFor(reg, id === 'beginning-of-buffer' ? 'first-row' : 'last-row')
  return !!run && run(1, null, '') !== false
}

/**
 * 这一记按键该让给别人吗 —— **输入态一律让路**。
 *
 * 判据是"焦点在能打字的地方",不是"事件从哪儿冒上来的":`e.target` 在输入框里时,
 * 按 `d` 就是想打一个 d。三类都要认,漏一类的表现是"某种输入框里打不出某个字母"——
 * 而那种失效没有任何报错(tasks.tsx 原先那行只认了前两类,contenteditable 漏着)。
 *
 * 勾选框和单选框也算 input,照样让路:空格是它自己的。面板要拿它们当光标用(提问卡的选项),
 * 就在上面写 `data-bare-keys` —— 等于说「这几记我都接了」。
 */
export function shouldYield(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement) return !target.hasAttribute('data-bare-keys')
  if (target instanceof HTMLTextAreaElement) return true
  // contenteditable。`isContentEditable` 会一路看祖先,所以富文本里的 <b> 也算数。
  if (target.isContentEditable === true) return true
  // ⚠️ **jsdom 不实现 isContentEditable**(它返回 undefined)。只靠上面那句的话,这道闸
  //    在**所有组件单测里都是假的** —— 测试全绿,而真实浏览器里对不对没人验过。
  //    `closest` 那条两边都成立,所以它才是这里真正管用的一句。
  //    `:not([contenteditable="false"])` 不能省:那个值是"明确不可编辑",嵌在富文本里
  //    用来挖只读洞的,把它算成"在打字"会让洞里的裸键全失灵。
  return target.closest('[contenteditable]:not([contenteditable="false"])') !== null
}

/**
 * 一块面板接进裸键体系。
 *
 * @param layer 这块面板是哪一层。**由调用方声明,不猜** —— 同 list-nav.ts 那条
 *              「轴是调用方的事实」。
 * @param impls 这块面板会做的动作。**没提供的那些会原样放行**,不是报错:
 *              「历史会话不支持在面板里找」是一个合法的事实,不是一个漏洞。
 *
 * @param enabled 这一份此刻算不算数。默认 true。
 *
 *   ⚠️ 它存在的原因很具体:**对话记录每个标签都渲染一份**(不活跃的用 `display:none`
 *   藏着,见 App.tsx 的 `.chat__log`)。它们都是 chat 层,无条件注册的话答的会是最后挂载的
 *   那一份 —— 而那多半是个藏起来的标签,于是 `?` 面板照着一块看不见的面板作答。
 *
 *   为什么不写成"在调用处 if 一下":Hook 不能条件调用。也不能靠传空 impls 糊弄 ——
 *   那样它照样排在最后,`liveKeymap()` 只会返回 null,面板会说"这块地方没有专属键位",
 *   而活跃的那一份明明就在栈里更靠前的位置。**得让它根本不进栈。**
 *
 * @param view 这块面板此刻是清单还是看板。只管**列出来**的那几处(`?`、「这记键是什么」):另一边专用的键
 *   不列。按下去照样会问到实现 —— 由面板自己说一句「去那边按」,比没反应强。
 *
 * @returns `onKeyDown` —— 挂到面板那个带 `data-focus-region` 的容器上。
 */
export function useKeymap(layer: ConcreteLayerId, impls: BareImpls, enabled = true, view?: BareView): {
  onKeyDown: (e: React.KeyboardEvent) => void
} {
  // impls 每次渲染都是新对象(调用处写的是对象字面量),塞进依赖数组会让注册每帧重来一遍。
  // 用 ref 存最新的一份,注册项本身保持稳定 —— 同 kbRef 的路数。
  const implsRef = useRef(impls)
  implsRef.current = impls
  const viewRef = useRef(view)
  viewRef.current = view

  // 注册项对象的身份要稳定(摘除靠身份)。impls 走一个 getter 转发到 ref,
  // 于是"注册项不变"和"实现是最新的"两件事同时成立。
  const reg = useMemo<Registration>(
    () => ({ layer, get impls() { return implsRef.current }, get view() { return viewRef.current } }),
    [layer]
  )

  useEffect(() => {
    if (!enabled) return
    stack.push(reg)
    notify()
    return () => {
      // 按**身份**摘除(lastIndexOf),不是弹栈:同一层挂着两块时,先卸载的那块
      // 不该把后挂的那块也带走(同 layer-report.ts 的 pushLayer)。
      const i = stack.lastIndexOf(reg)
      if (i >= 0) stack.splice(i, 1)
      notify()
    }
  }, [reg, enabled])

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // 没进栈的那一份也不处理按键。藏起来的标签本来就收不到事件,但两件事得说同一句话 ——
      // 「不在栈里」和「不响应」分开的话,以后谁把 enabled 用在别的地方就会踩到。
      if (!enabled) return
      // 已经被别人处理掉了就别抢(比如面板里嵌的某个组件先接了)。
      if (e.defaultPrevented) return
      // ⚠️ **输入态那道闸提到了最前面**(2026-09-14,原先排在修饰键判断后面)。两条路都要过它,
      //    而它对裸键那条的效果一字未变(两道闸互相独立,谁先问结果相同)。
      if (shouldYield(e.target)) return

      // ⌃U 和它后面的数字,每块列表都一样,也由框架接。排在最前面:等着的时候 `3` 是参数的
      // 一位,不是哪块面板的单键。
      if (consumeListArg(e.nativeEvent, layer)) {
        e.preventDefault()
        return
      }

      // ── `M-<` / `M->`:框架统一接住的第二个动作 ──────────────────────────────
      //
      // 理由和 `panel-help`(`?`)逐字相同:它对每块列表面板都是**同一件事** ——「跳到
      // 第一行 / 最后一行」,而这两件事每块面板**早就实现好了**(裸键 `g` / `G` 的
      // `first-row` / `last-row`)。让每块面板各接一遍的话,漏掉的那块表现是"别处按
      // ⌥⇧, 有反应、这儿没有",而这种不一致恰恰是最伤的。
      //
      // ⚠️ **`g`/`G` 与 `M-<`/`M->` 是同一个动作的两条键路,不是两份实现** —— 这正是
      //    emacs 的样子(`beginning-of-buffer` 在 magit / dired 里既绑 `g` 也绑 `M-<`)。
      // ⚠️ 落到哪些层**不在这儿判**:`emacsCommandFor` 内部按 `layersOf` 过滤,而那两条
      //    命令的层集是 POINT_EDGE_LAYERS(shared/commands.ts)。于是 `perm` 那种一个父
      //    都不认的层在这儿恒为 null,不必在这里写"除了 perm"之类的反向规则。
      // ⚠️ 排在裸键那道修饰键闸**之前**(⌥⇧, 带 alt,会被那一行放走),并且自己 return ——
      //    两条路不共用任何判断,纪律 ③ 对裸键那条原样成立。
      const edge = emacsCommandFor(e.nativeEvent, layer)
      if (edge === 'beginning-of-buffer' || edge === 'end-of-buffer') {
        const jump = implFor(reg, edge === 'beginning-of-buffer' ? 'first-row' : 'last-row')
        // 没实现就原样放行,同下面裸键那条 ★ ——「这块面板没有'行'可跳」是合法的事实。
        if (!jump) return
        const n = takeOptionalArg()
        if (jump(n ?? 1, n, e.key) === false) return
        e.preventDefault()
        return
      }

      // 裸键 = 一个修饰键都不带。⇧ 不算修饰键;⌥ 只认表里 `M-` 打头的那几行(都见 bareActionFor)。
      if (e.metaKey || e.ctrlKey) return
      // 组字中的键归输入法(输入法开头的那一记只有 229,isComposing 还是假的)。
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
      const action = bareActionFor(e, layer)
      if (!action) return
      const run = implFor(reg, action)
      // ★ 表里有、这块面板没实现 —— **原样放行,不 preventDefault**。
      //   吞掉的话那一记键会变成哑键(按下去什么都不发生,也没有任何提示),
      //   而放行至少让它落到浏览器默认行为上。这条同主进程那句
      //   「解析得出来 ≠ 发得出去,发不出去就返回 false 放行」。
      if (!run) return
      // 先跑再决定吞不吞 —— 实现返回 false 表示「此刻接不住」(见 BareImpls)。
      // 顺序不能反:要知道接没接住,只能问它。
      const n = takeOptionalArg()
      if (run(n ?? 1, n, e.key) === false) return
      e.preventDefault()
    },
    [layer, reg, enabled]
  )

  return { onKeyDown }
}
