// 「此刻焦点在哪块区域」→ **活跃的 keymap 层**,报给主进程。
//
// 主进程按层解析每一记按键(shared/keymap.ts),但它看不见 DOM —— 这个文件就是那半句话。
// 分层 keymap 为什么需要它,见 shared/leader.ts 的 isLeaderEligible 那段。
//
// ── 认锚点,不认类名 ────────────────────────────────────────────────────────
// 读的是 `data-focus-region="<id>"`,和前缀键 j 组的 focusRegion(ui-shared.tsx:397)
// **是同一套锚点**。那儿写着理由:「类名会因为改样式而改」。多立一套选择器意味着改版式时
// 有一半会忘记同步,而这种失效**没有任何报错** —— 只表现为"某个键在这块面板里有时候不好使"。
//
// 复用它还有一层好处:`⌥M j e` 能把焦点送进去的地方,和"送进去之后哪些键生效"从定义上
// 就是同一块区域。两者用同一个锚点,它们永远不会各说各话。
//
// ── 尽力而为 ────────────────────────────────────────────────────────────────
// 报漏了 / 报晚了,主进程那边退化成 `['global']`,行为等同分层之前。所以这里**不做重试、
// 不做校验、不抛** —— 它不是一条要保证送达的消息。

import { normalizeStack, type LayerStack } from '../../shared/keymap'
import { isConcreteLayer } from '../../shared/keymap'
import type { ConcreteLayerId } from '../../shared/layers'
import { isTextField } from './undo-ring'

/**
 * `data-focus-region` 的取值 → keymap 层。
 *
 * ⚠️ **两边的名字刻意没有强行统一。** 锚点那套 id 是给"跳到哪儿"用的(它比分层早很多),
 * 而层是给"这一记键是谁"用的;硬把其中一套改名去迁就另一套,会动到 magit / 编辑器 /
 * 待办三个面板的 DOM 与既有 e2e。这张表就是那道翻译,**它是唯一允许知道两套名字的地方**。
 *
 * 表里没有的锚点 = 那块区域还没有自己的层,当作只有全局层 —— 那是安全的降级,不是 bug。
 */
const REGION_TO_LAYER: Readonly<Record<string, string>> = {
  chat: 'chat',
  // 改动列表(「代码」tab 左列那块)。
  git: 'git',
  // magit 那整块界面。和改动列表各报各的:它的键位表按 Emacs 走,⌃X 归它自己
  // (shared/leader.ts 的 yieldTo),而改动列表里 ⌃X 仍是前缀键。
  magit: 'magit',
  editor: 'editor',
  agedit: 'agedit',
  // 「代码」tab 右边那块 Monaco(源码 / diff 两档)。和左列文件树**同一层**,锚点名却要
  // 分开 —— 理由在 editor/index.tsx 挂 `data-focus-region="code"` 那处(focusRegion 取第一个
  // 锚点,同名会让跳转环把焦点送进文件树)。
  code: 'editor',
  // 文件树。**嵌在 `editor` 那个锚点里面**,只在"文件"模式下渲染 —— 于是切到搜索 / Git
  // 时它自动不报(那两块各有自己的契约),不需要任何"如果不是文件模式就跳过"的反向规则。
  // 与 Git 面板那个锚点是对称的:两块都嵌在 .editor__tree 里,谁渲染谁报自己的层。
  filetree: 'filetree',
  history: 'history',
  tasks: 'tasks',
  terminal: 'terminal',
  // 主对话的输入框。锚点挂在 `.composer__box` 上(App.tsx),**2026-09-04 才补上** ——
  // 在那之前这一行是死的:表里有、DOM 里没有,焦点一进输入框层栈就塌成 ['global']。
  // 症状为什么憋了这么久才冒出来、以及为什么挂在 box 不挂在 footer,都写在那个锚点旁边。
  composer: 'composer',
  // 秘书自己的聊天区域,独立 WebContentsView(butler-standalone.tsx)。锚点字面是
  // `butler-chat`(见 butler-hub.tsx `.butler-drawer__sheet` 上的 data-focus-region),
  // 不是 `butler` —— 后者是 2026-10-04 之前留的死键,从没被真实 DOM 命中过(cancel-stack
  // 那边的区域提升锚点一直用的就是 `butler-chat`,这里只是迟到的对齐)。
  'butler-chat': 'butler',
  // 权限确认卡。它**嵌在 `chat` 那个锚点里面**(内联形态就长在时间线末尾),而 closest
  // 只认最近的一个 —— 于是焦点在卡上时报 perm、离开卡回到时间线时自动报回 chat,
  // 不需要任何"卡开着的时候别报 chat"的反向规则。同文件树嵌在 editor 里那条。
  perm: 'perm',
  ask: 'ask', // 提问卡,也嵌在 chat 里面
  notif: 'notif',
  // 草稿纸浮层。**它和 M-x 那种 minibuffer 不同**:那个问一句就走、不该改变活跃层
  // (走 data-layer-transparent);这张纸是可以长时间待着、有自己局部键位的地方 ——
  // 它**该**是一层,⌘S 在这儿是「存成文件」而不是「保存文件」全靠它。
  scratch: 'scratch',
  // 嵌在草稿纸里面,`closest` 取最近的一个,于是焦点一进抽屉就报它自己。
  'scratch-result': 'scratch-result',
  // 右面板里那份文档(md 文件预览的 `.editor`、方案的 `.planview`、html 预览的
  // `.editor__doc`)。**三块界面共用这一个锚点**:
  // 它们是右面板同一个槽的互斥分支,而「这一记 ⌘F 该搜哪儿」对三者是同一个答案。
  // ⚠️ 只挂在**真有正文可搜**的那一档上 —— 图片 / pdf / 音视频 / 源码档一律不挂。挂上去的
  //    表现是"栏开出来了,搜什么都是 0/0"。
  // ⚠️ html 那一档**底下不是同一套机制**:它是 sandbox iframe(不透明源),渲染层碰不到
  //    它的 DOM,找在注进去的桥脚本里做、战果 postMessage 回来(find-html.ts)。锚点共用是
  //    对的 —— 分歧收在 driver 里,而不是多一层只有它自己认得的层。
  doc: 'doc'
}

/**
 * 从一个 DOM 元素往上找最近的锚点,算出该报哪个层栈。
 *
 * **纯函数、只读 DOM**,所以它能被 jsdom 单测直接开一遍 —— 这条链上唯一容易写错的就是它
 * (closest 找错、锚点名写错、栈序反了),而它一旦错,表现是"快捷键偶尔失灵",没有报错。
 *
 * 只找**最近的一个**,不往上收集多层:今天的锚点互不嵌套(编辑器不套在待办里)。
 * 哪天真出现嵌套区域,这里改成一路往上收集即可 —— normalizeStack 已经会去重、会把
 * 'global' 沉到底,调用方一个字都不用动。
 */
export function layersForElement(el: Element | null): LayerStack | null {
  // ── minibuffer 不改变当前 keymap ────────────────────────────────────────────
  // 带 `data-layer-transparent` 的浮层(M-x 命令面板那种)**对分层是透明的**:焦点进了它
  // 的输入框,活跃层栈仍然是"你从哪儿把它叫出来的"。
  //
  // 这是 emacs 的语义 —— `M-x` 在**你来的那个 buffer** 里执行命令,minibuffer 自己不是一层。
  // 而且不这么做的话有个当场就能看见的坏结果(e2e 的 C11 抓到过):面板一弹出来,autoFocus
  // 把焦点吸进输入框 → 层栈塌回 ['global'] → 面板只列得出全局命令,**而且主进程那边
  // canFire 也会跟着拒掉**「保存文件」这类局部命令。等于这个面板永远调不动局部命令。
  //
  // `null` = 「这一记不算数,别动层栈」,和 `['global']`(「真的什么区域都不在」)是两件事。
  if (el?.closest?.('[data-layer-transparent]')) return null

  const anchor = el?.closest?.('[data-focus-region]') ?? null
  const region = anchor?.getAttribute('data-focus-region') ?? ''
  const layer = REGION_TO_LAYER[region]
  // isConcreteLayer 再验一道:上面那张表是手写的,写错一个字不该变成"报了个主进程不认识
  // 的层"(主进程的 coerceLayerStack 会把它丢掉,于是这块区域**静默地**退回全局层)。
  //
  // ⚠️ 它同时挡住**抽象层**(`text` / `list`,见 shared/layers.ts):往上面那张表里写
  // `text` 语法上完全合法,但那会让一整族命令在这块区域里被报成可用,而它们一个执行器
  // 都不在这儿。`data-focus-region` 只回答"我是界面上的哪一块",不回答"我是哪一类"。
  // 待办里还要分清是停在清单上,还是在备注、标题、录入框里写字(见 layers.ts 的 `task-text`)。
  if (layer === 'tasks' && typesText(el)) return normalizeStack(['task-text', 'tasks'])
  if (layer && isConcreteLayer(layer)) return normalizeStack([layer])
  // 没有自己那一层的地方,还要问一句在哪块面板里:右侧面板(`right`)、终端旁边的诊断页(`diag`)。
  // 用单独一个属性,不用 data-focus-region:那套锚点还管着跳转和按区域取消,整块面板挂上去会把
  // 里头各块自己的归属盖掉。
  const panel = el?.closest?.('[data-layer]')?.getAttribute('data-layer')
  return normalizeStack(panel && isConcreteLayer(panel) ? [panel] : [])
}

const typesText = (el: Element | null): boolean => isTextField(el) || !!el?.closest('[contenteditable="true"]')

/** 两个层栈一样吗 —— 去重用。栈很短(今天最多两层),逐项比就够,不值得上序列化。 */
export function sameStack(a: LayerStack, b: LayerStack): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * 挂上焦点监听,把层栈报给主进程。返回取消订阅。
 *
 * `focusin` 而不是 `focus`:focus 不冒泡,挂在 document 上收不到。
 *
 * ⚠️ **`focusout` 也要挂 —— 之前这里的注释断言"多余"是错的。** 焦点离开一个区域,
 * 正常情况确实要么进了另一个区域(focusin 会来)、要么掉回 body 时也来一记 focusin
 * (target 是 body)。**但持有焦点的节点被卸载(面板关闭)是第三种情况**:浏览器把
 * `document.activeElement` 收回 body,但不派发任何焦点事件 —— focusin 监听器完全看不见
 * 这一刻,层栈就会卡在旧值上。见 设计文档,
 * `_cxcf-probe.mjs` 证死过:开一次终端再关掉,层栈卡在 `['terminal']`,`C-x` 因为
 * `shared/leader.ts` 的 `yieldTo`(终端、magit 里归它们自己)被原样放走、前缀根不亮,没有任何报错。
 *
 * 用 `queueMicrotask` 而不是 `requestAnimationFrame`:拿 `_focusout-timing-probe.mjs`
 * 量过,节点被卸载时 `document.activeElement` 在 focusout 触发那一刻**已经**同步落定成
 * body,微任务、rAF、setTimeout(0) 三档量出来都是 body —— 不存在"微任务太早读到旧值"
 * 这回事,选微任务只是图它比 rAF 更早、更贴近"下一拍"这个诉求,不是必须。
 *
 * `e.relatedTarget !== null` 时直接跳过:焦点进了另一个可聚焦区域,focusin 会同步跟上,
 * 这里不用管,免得和 focusin 那次调用重复。
 *
 * ⚠️ **在这一层去重**(sameStack),不是让主进程去判。焦点变化很频繁(每次点击、每次 Tab、
 * Monaco 内部还会自己倒腾焦点),不去重的话这条通道会变成每几十毫秒一条 IPC 的噪音,
 * 而它承载的信息量只有"变了没有"。这也是为什么 focusout 分支多调一次 report 是安全的:
 * report 本身是幂等的纯读 + 去重,同一次交互里被 focusin 和 focusout 各调一次,
 * 只要算出来的层栈一样,第二次调用会在 `sameStack` 那行原地返回,不会重复 send/onChange。
 */
// ── 叠加层(push,不是替换)──────────────────────────────────────────────────
//
// 上面那套是「焦点在哪块区域」;这一套是「**此刻还额外多长了一层**」。今天唯一的用户是
// minibuffer:它开着的时候层栈是 `[global, 你来的那层, minibuffer]`,而不是把你来的那层
// 换掉 —— 那正是 emacs 的语义(`M-x` 在你来的那个 buffer 里执行命令)。
//
// ⚠️ **为什么不能用 data-layer-transparent 那条路解决**:那条是「别动层栈」,而这里要的是
// 「在原来的基础上再加一层」。两者的区别只有在**同一记签名两层都绑着**时才看得见 ——
// ⌘P 在 minibuffer 里是翻历史、在外面是快速打开。用 transparent 的话主进程永远看不见
// minibuffer 那一层,于是问分支名的时候按 ⌘P 会弹出文件搜索框。
//
// ⚠️ 数组而不是单值:两个 push 嵌套时(以后 isearch 开在 minibuffer 里)要按压入顺序叠。
const pushed: ConcreteLayerId[] = []
/** 报一次(由 startLayerReporting 装上;没启动时是空操作 —— 组件单测就是这种情况)。 */
let repush: () => void = () => {}
/** 屏幕上的东西变了、焦点却没动的时候(收起一块光标不在里头的面板),由调用方叫一声。 */
export const refreshLayers = (): void => repush()

/**
 * 往层栈上**叠**一层,返回撤销函数。
 *
 * ⚠️ 撤销函数按**身份**摘除(lastIndexOf),不是按名字弹栈:同一层被叠两次时
 * 先撤的那个不该把后叠的那个也带走。同 emacs-scroll.ts 的注册栈。
 */
export function pushLayer(layer: ConcreteLayerId): () => void {
  pushed.push(layer)
  repush()
  let done = false
  return () => {
    if (done) return
    done = true
    const i = pushed.lastIndexOf(layer)
    if (i >= 0) pushed.splice(i, 1)
    repush()
  }
}

/** 清空(单测用)。 */
export function resetPushedLayers(): void {
  pushed.length = 0
}

// ── 人此刻站在哪儿 ────────────────────────────────────────────────────────
//
// 焦点算出来的那一段,**不含叠加层**。要记住它,不能每次现算:焦点进了底栏、M-x 这类
// layer-transparent 的浮层时 `layersForElement` 给 null,而那时人仍然站在原来那块地方。
// 主进程收到的栈(下面的 report)和渲染层自己问的(use-keymap 的 currentLayer)都从这一份出,
// 两边不会对同一刻给出两个答案。
//
// 锚点跟着记一格:那块地方中途卸载了、浮层还开着的话,一问 isConnected 就知道,不会对着
// 一块不在屏幕上的面板作答。
let base: LayerStack = ['global']
let baseAnchor: Element | null = null
/**
 * 焦点从右侧面板里掉到 body 之后,人仍然站在那边 —— 关掉一枚右侧标签,焦点所在的那一枚跟着没了,
 * 就是这样掉下去的。照实报 ['global'] 的话,接着按的那记 ⌃X k 关掉的是对话。
 *
 * 记的是面板本身:焦点去了别处、面板收起、人点了面板外头,三样有一样就不再算。
 */
let rightPane: Element | null = null

/** 焦点所在那块区域的层栈(浮层开着时 = 你从哪儿把它叫出来的)。纯读,自省面板在渲染里就问它。 */
export function focusLayers(): LayerStack {
  return baseAnchor && !baseAnchor.isConnected ? ['global'] : base
}

/**
 * 键盘进了右侧那块原生网页(主进程报的)。它不在 DOM 里,`document.activeElement` 还停在原处 ——
 * 把焦点放到右侧面板自己身上,编号、提示、之后按的键才都算在右侧。
 *
 * 焦点已经在右侧、或者在底栏 / 搜索面板里(它还等着人打字)就不动。
 */
export function landOnRightPane(): void {
  const pane = document.querySelector<HTMLElement>('[data-layer="right"]')
  const at = document.activeElement
  if (!pane || pane.contains(at) || at?.closest('[data-layer-transparent]')) return
  pane.focus({ preventScroll: true })
}

export function startLayerReporting(
  send: (layers: readonly string[]) => void = (l) => window.api.shortcuts.setLayers(l as never),
  /**
   * 顺带把层栈告诉渲染层自己。
   *
   * M-x 面板要按层筛命令(`commandsInStack`),而它就住在渲染层 —— 让它自己再算一遍
   * `layersForElement` 是可以的,但**那样就有两个地方在回答同一个问题**,而它们迟早分岔。
   * 这里多给一个回调,面板读到的和主进程收到的**逐字是同一份**。
   *
   * ⚠️ 它在 focusin 里同步调用,所以**不要在里面做重活**(setState 是可以的,去重已经
   * 挡在前面了 —— 只有层真的变了才会走到这儿)。
   */
  onChange?: (layers: LayerStack) => void
): () => void {
  let last: LayerStack | null = null
  base = ['global']
  baseAnchor = null
  rightPane = null
  const homeless = (): boolean => !document.activeElement || document.activeElement === document.body
  const report = (): void => {
    const active = document.activeElement
    const from = layersForElement(active)
    // null = 焦点进了一块**对分层透明**的浮层(见 layersForElement)。**底座不动** ——
    // 那正是 transparent 的意思。(叠加层仍然要算进去,所以这里不能直接 return。)
    if (from !== null) {
      if (!homeless()) rightPane = active?.closest('[data-layer="right"]') ?? null
      const still = homeless() && rightPane?.isConnected ? rightPane : null
      base = still ? normalizeStack(['right']) : from
      baseAnchor = still ?? active?.closest('[data-focus-region], [data-layer]') ?? null
    }
    const next = normalizeStack([...focusLayers(), ...pushed])
    // 去重:焦点在两块 transparent 浮层之间跳、或者 pushLayer 撤销后回到原状,
    // 算出来都和上次一样 —— 一条多余的 IPC 都不该发。
    if (last && sameStack(last, next)) return
    last = next
    send(next)
    onChange?.(next)
  }
  repush = report
  // 先报一次当前状态:挂上监听那一刻焦点已经在某处了,等下一次 focusin 才报的话,
  // 中间那段时间主进程会按 ['global'] 路由 —— 表现是"刚启动那会儿有的键不好使"。
  report()
  document.addEventListener('focusin', report)
  const onFocusOut = (e: FocusEvent): void => {
    if (e.relatedTarget !== null) return
    queueMicrotask(report)
  }
  document.addEventListener('focusout', onFocusOut)
  // ⚠️ **焦点进 iframe 的那一拍只有 window 的 blur 看得见**(2026-12-04,html 预览 ⌘F 没反应)。
  // 鼠标从 doc 外壳点进 html 预览的 sandbox iframe(OOPIF)时,父文档的事件序是:
  //   focusout(div, relatedTarget=null) —— 这一拍 activeElement 还是 **body**,上面那支
  //     微任务照实报了 ['global'];
  //   window.blur —— 这一拍 activeElement 才变成那个 <iframe>,而**之后不再有 focusin**。
  // 于是层栈卡在 ['global'],`find-in-page` 只在 chat/doc/… 几层可发 → 主进程放行 → 这记 ⌘F
  // 落进 iframe 什么都不发生(`e2e/labs/_html-find-mac-probe.mjs` 量的时间线)。
  // 在 blur 上重算一次正好补上:真·窗口失焦(切到别的 app)时 activeElement 不变,
  // report 在 sameStack 那行原地返回 —— 「窗口失焦不清空」那条语义不受影响。
  window.addEventListener('blur', report)
  const onPointerDown = (e: Event): void => {
    if (!rightPane || (e.target instanceof Node && rightPane.contains(e.target))) return
    rightPane = null
    // 焦点还在面板里的话不用报:它这就要离开,那一拍自己会报。
    if (homeless()) report()
  }
  document.addEventListener('pointerdown', onPointerDown, true)
  return () => {
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('focusin', report)
    document.removeEventListener('focusout', onFocusOut)
    window.removeEventListener('blur', report)
    repush = () => {}
  }
}
