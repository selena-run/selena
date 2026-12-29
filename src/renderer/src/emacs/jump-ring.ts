// **跳转 / 返回栈** —— emacs 的 mark-ring / global-mark-ring / `M-,`(xref-pop)。
//
// 用户配置里最能说明这件事的是他给 `s-b` 绑的东西:go-mode 里是 `xref-go-back`、
// org-mode 里是 `org-mark-ring-goto` —— **同一记键、同一个语义「回去」、不同实现**。
// 他二十年都在按它。
//
// ⚠️ **本仓的键位不是 `s-b`**,是 xref 那一对:`M-,` / `C-M-,`(⌥, / ⌃⌥,)。2026-08-15「⌥ 接管 Meta」
//    之前这儿确实照搬了他的 `s-b`/`s-f`(那会儿他 `mac-option-modifier 'super`,`s-` 按
//    的就是 ⌥),⌥ 改扮 Meta 之后 alt+b / alt+f 必须让给 `backward-word` / `forward-word`。
//    绑定是 `jump-back` / `jump-forward`;下面注释里一律写 ⌥, / ⌃⌥, —— 真值以
//    keybind-defaults.ts 为准。
//
// 本仓在这之前每一次跳转都是**单向**的:avy 跳过去、⌘P 打开文件、点通知跳过去、
// 从改动列表跳进编辑器 —— 一个「回到我刚才那儿」都没有。这是纯键盘操作最疼的一件事。
//
// ── 两条 emacs 学来的纪律 ──────────────────────────────────────────────────
//  ① **连续同一个位置不重复入栈**(emacs `push-mark` 的去重)。漏了它,"回去"会变成
//     原地踏步:按三下 ⌥, 还在同一行,因为栈里堆了三个一模一样的点。
//  ② **不持久化**。emacs 的 mark-ring 也不跨会话 —— 昨天的光标位置对今天没有意义,
//     而恢复一个指向已经被删掉的文件的跳转点只会报错。
//  ③ **一个项目一个环**(2026-09-09)。emacs 里 `mark-ring` 是 **buffer-local** 的,
//     `global-mark-ring` 才是那条全局的 —— 本仓只做前者那一档,粒度取"项目"。
//     这之前是一整条全局环,而本仓的跳转入口多得是(⌘P、点通知、从改动列表进编辑器、
//     文档里点链接),于是切过一次项目之后往回按两下就掉到**上一个项目**的文件里,还连带
//     `switchProject` 一趟 IPC 把整块界面换掉 —— 那不是"回到我刚才那儿"。
//     分桶的钥匙是 {@link JumpSite.projectId},桶住在 App 的 `jumpRef`(一个 Map);
//     这一层的三个口子是 {@link ringOf} / {@link pushJumpFor} / {@link withRing}。

import { diffLines } from '../../../shared/diff-lines'
import type { PointAddr } from '../point'

/** 一个跳转点。字段全是**跨面板稳定**的东西 —— 不放 DOM 节点,那玩意儿一重渲染就没了。 */
export interface JumpSite {
  /** 哪块区域(data-focus-region 的取值,和 keymap 的层名是同一套翻译,见 layer-report)。 */
  region: string
  /**
   * 哪个项目 —— 也就是这条位置**住在哪个桶**里(见文件头的 ③ 与 {@link pushJumpFor})。
   *
   * ⚠️ 这个字段的差事 2026-09-09 换过一次。原先它承诺的是"切项目之后再按 ⌥,,要能先把
   * 项目切回去",而那件事现在**不该发生**:环按项目分桶之后,⌥, 走到的位置和你此刻在的
   * 项目天然是同一个。App 的 `landOnSite` 里那句 `switchProject` 因此降级成一道兜底
   * (真跨了项目就先切回去,好过在后台项目的编辑器里打开文件、屏幕上一动不动)。
   */
  projectId: string
  /** 哪个对话(只有对话相关的跳转有)。 */
  tabId?: string
  /** 编辑器里的文件(项目相对路径)。 */
  file?: string
  /**
   * 代码编辑器里光标在第几行(1 起)。那份文件在离开期间被改过,它跟着改动挪 ——
   * 见 {@link shiftSites};没跟踪上的(文件没开着时改的)落地时夹到有效范围。
   */
  line?: number
  /** 第几列(1 起)。**不参与 {@link sameSite}**:同一行里挪几格还是那儿。 */
  column?: number
  /**
   * md 预览里**停在哪一节** —— 那个标题的 slug(= 正文里 `<h2 id="…">` 的 id)。
   *
   * 两件事都靠它,缺一件都会让文档里的跳转安静地不好用:
   *  ① **进得了栈。** {@link sameSite} 不比 scrollTop(理由见那儿),于是同一份文档里
   *     §3 → §7 两次锚点跳转会被判成"同一个地方",`pushJump` 的去重当场吞掉 ——
   *     文档内跳转一条都进不了栈。slug 是这两个位置**唯一**稳定的区别。
   *  ② **回得准。** 恢复只靠 scrollTop 在 md 预览里是不稳的:捏合缩放(mdZoom)、mermaid
   *     异步渲染成 SVG、换皮肤改字号,都会让同一个像素值指到别处。有 slug 就能重新
   *     `scrollIntoView` 到那个标题,scrollTop 只当兜底。
   *
   * 只有**文档**位置有;代码编辑器那边的位置靠 `file` + `line`。
   */
  anchor?: string
  /**
   * 对话记录里光标在哪个气泡的第几个字(地址的形状和理由见 point.ts 的 PointAddr)。
   * 和 line / anchor 是一回事 —— 「哪一句」,所以参与 {@link sameSite}:不参与的话一条对话
   * 不管跳了几处,环里永远只有「对话记录」一格。那会儿没有光标(只是在读)就没有这个字段。
   */
  point?: PointAddr
  /** 输入框里光标 / 选区的两头。不参与 {@link sameSite} —— 输入框就是一个地方。 */
  caret?: readonly [number, number]
  /** 那块区域的滚动位置。**回去时不恢复它就等于没回去** —— 行对了但视口在别处。 */
  scrollTop?: number
}

/** 栈深上限。照 emacs 的 `mark-ring-max`(16)—— 再深就没人记得了。 */
export const JUMP_RING_MAX = 16

export interface JumpRing {
  /** 已经走过的路,最近的在**最后**。⌥, 从这儿弹。 */
  back: JumpSite[]
  /** ⌥, 弹出来的那些,⌃⌥, 从这儿往回走。**任何一次新跳转都会把它清空**(同 undo/redo)。 */
  forward: JumpSite[]
}

export const emptyRing = (): JumpRing => ({ back: [], forward: [] })

/**
 * 两个跳转点算不算"同一个地方"。
 *
 * 只比**位置**,不比 scrollTop —— 同一行但视口差几像素仍然是同一个地方,
 * 把它算成两个点的话去重就形同虚设(滚动是随时在变的)。
 */
export function sameSite(a: JumpSite | undefined, b: JumpSite | undefined): boolean {
  if (!a || !b) return false
  return (
    a.region === b.region &&
    a.projectId === b.projectId &&
    a.tabId === b.tabId &&
    a.file === b.file &&
    a.line === b.line &&
    // ★ anchor **要**参与:它和 line 是一回事(文档里的"第几节" = 代码里的"第几行"),
    //   不算进来的话同一份文档里的锚点跳转全被去重吞掉。见 JumpSite.anchor 的 ①。
    a.anchor === b.anchor &&
    a.point?.row === b.point?.row &&
    a.point?.offset === b.point?.offset
  )
}

/**
 * 跳走之前把**当前位置**记下来。
 *
 * ⚠️ 记的是「你**离开**的那个点」,不是「你要去的那个点」—— 这是整件事最容易搞反的地方。
 * ⌥, 的语义是"回到我刚才那儿",所以栈里存的必须是**来处**。
 *
 * 新的一次跳转会**清空 forward**(同 undo/redo:改了历史就没有"重做"可言了)。
 */
export function pushJump(ring: JumpRing, from: JumpSite): JumpRing {
  // ① 连续同一个位置不重复入栈 —— 漏了它,"回去"会变成原地踏步。
  //    留的是**新**的那条:不参与比较的那几样(列、滚动、输入框光标)以最后离开时为准。
  const same = sameSite(ring.back[ring.back.length - 1], from)
  const back = [...(same ? ring.back.slice(0, -1) : ring.back), from]
  // 超了从**最早的**那头砍 —— 最近的才是有用的。
  return { back: back.slice(-JUMP_RING_MAX), forward: [] }
}

// ── 一个项目一个环 ────────────────────────────────────────────────────────────
// 文件头的 ③。上面那些函数一个都不用改 —— 分桶是**外面加一层**,不是把项目塞进环里:
// 环自己仍然只懂"一串位置",于是 goTo / goBack / goForward 的那套等价关系原样成立。

/** 项目 id ↦ 那个项目自己的环。**不持久化**(同 ②),所以桶数就是这次会话里逛过的项目数。 */
export type JumpRings = ReadonlyMap<string, JumpRing>

/**
 * 那个项目的环(没有就是个空环)。
 *
 * 给的是**新的**空环而不是一个共享常量:调用方拿到它就会往里 push,共享一份的话
 * 空环会被写成非空,下一个还没跳过的项目一开局就"有历史"。
 */
export function ringOf(rings: JumpRings, projectId: string): JumpRing {
  return rings.get(projectId) ?? emptyRing()
}

/** 把某个项目那一桶换成新的 ——(浅拷一份 Map:桶数是个位数,不值得为它引一个可变容器)。 */
export function withRing(rings: JumpRings, projectId: string, ring: JumpRing): JumpRings {
  return new Map(rings).set(projectId, ring)
}

/**
 * 记下一条位置 —— **按 `from.projectId` 落桶**,不是按"此刻在哪个项目"。
 *
 * 两者通常是同一个,但**刻意问位置自己**:isearch 那条路记的是"开始搜索那一刻"的位置
 * (App 的 configureIsearch 上写着理由),而那一刻和 push 那一刻之间项目是可能已经换过的。
 * 位置属于它自己所在的那个项目,这一条不该由调用时机来定。
 */
export function pushJumpFor(rings: JumpRings, from: JumpSite): JumpRings {
  return withRing(rings, from.projectId, pushJump(ringOf(rings, from.projectId), from))
}

// ── 文件在离开期间被改了 ──────────────────────────────────────────────────────
// 行号是死的,而他跳走之后最常见的事就是**这份文件被改了**(助理在写、或者他自己在上头加了
// 几行 import)。emacs 的 mark 是 marker,跟着字走;这儿照办:每次改动把环里指着这份文件的
// 位置挪一遍。
//
// 为什么不用 Monaco 的 decoration(它也会跟着字走):本仓换文件、磁盘重载走的都是
// `editor.setValue`,而它会把 model 上的 decoration **全部清掉** —— 最该跟的那一档恰好跟丢。

/** 一处改动。坐标是**改之前**的(1 起、右开),`text` 是换进来的字。形状就是 Monaco 的 change。 */
export interface SiteEdit {
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
  text: string
}

function shiftPos(line: number, column: number, e: SiteEdit): [line: number, column: number] {
  const before = line < e.startLine || (line === e.startLine && column <= e.startColumn)
  // 整行地插在行首正上方(`x\n`)是例外:人记的是「那一行」,它被顶下去了就跟着下去。
  const pushed =
    line === e.startLine &&
    column === 1 &&
    e.startColumn === 1 &&
    e.endLine === e.startLine &&
    e.endColumn === 1 &&
    e.text.endsWith('\n')
  if (before && !pushed) return [line, column]
  const added = e.text.split('\n')
  const last = added.length - 1
  // 换进来那段字的末尾在哪儿。
  const endLine = e.startLine + last
  const endColumn = (last ? 1 : e.startColumn) + added[last]!.length
  if (line > e.endLine) return [line + endLine - e.endLine, column]
  if (line === e.endLine && column >= e.endColumn) return [endLine, endColumn + column - e.endColumn]
  // 夹在被换掉的那段里:新的那段够长就留在对应的那一行,不够就停在它末尾。
  const rel = line - e.startLine
  if (rel > last || (rel === last && column > endColumn)) return [endLine, endColumn]
  return [line, column]
}

/** 一个「第几行第几列」过完这几处改动落在哪儿。没挪就**原样**交回;没有行号的(对话、输入框)不动。 */
export function shiftSpot<T extends { line?: number; column?: number }>(spot: T, edits: readonly SiteEdit[]): T {
  if (!spot.line || !edits.length) return spot
  let line = spot.line
  let column = spot.column ?? 1
  // 从下往上套:一批改动的坐标全是改之前的,先套下面的就不会弄歪上面那些。
  for (const e of [...edits].sort((a, b) => b.startLine - a.startLine || b.startColumn - a.startColumn)) {
    ;[line, column] = shiftPos(line, column, e)
  }
  return line === spot.line && column === (spot.column ?? 1) ? spot : { ...spot, line, column }
}

/**
 * `projectId` 里的 `file` 改了这几处 ⇒ 环里指着它的位置跟着挪。没有一条要挪就把 `rings`
 * **原样**交回(每敲一个字都会来一趟,别白拷一份 Map)。
 */
export function shiftSites(rings: JumpRings, projectId: string, file: string, edits: readonly SiteEdit[]): JumpRings {
  const ring = rings.get(projectId)
  if (!ring) return rings
  let moved = false
  const shift = (s: JumpSite): JumpSite => {
    const to = s.file === file ? shiftSpot(s, edits) : s
    if (to !== s) moved = true
    return to
  }
  const next = { back: ring.back.map(shift), forward: ring.forward.map(shift) }
  return moved ? withRing(rings, projectId, next) : rings
}

/**
 * 整份换掉(磁盘重载)时没有现成的改动清单 —— 按行比一遍新旧两份,拼成同一种形状。
 * 两份差得太多时 diffLines 自己会退成「中间整段换掉」,位置那时按段落里的相对行数落。
 */
export function editsBetween(oldText: string, newText: string): SiteEdit[] {
  const { rows } = diffLines(oldText, newText, { context: Infinity, fold: false })
  const out: SiteEdit[] = []
  let line = 1
  for (let i = 0; i < rows.length; ) {
    if (rows[i]!.t === 'ctx') {
      line++
      i++
      continue
    }
    const startLine = line
    let text = ''
    for (; i < rows.length && rows[i]!.t !== 'ctx'; i++) {
      if (rows[i]!.t === 'del') line++
      else text += `${rows[i]!.text}\n`
    }
    out.push({ startLine, startColumn: 1, endLine: line, endColumn: 1, text })
  }
  return out
}

/**
 * 那两颗箭头还走不走得动 —— 只给画 disabled 用(App 的 `jumpEnds`)。
 *
 * 单拎出来是因为它有**两个**调用点:环变过之后,以及**切项目之后** —— 后者环一个字节都
 * 没动,但眼前换成了另一个桶,那两颗按钮的死活跟着变。
 */
export function ringEnds(ring: JumpRing): { back: boolean; forward: boolean } {
  return { back: ring.back.length > 0, forward: ring.forward.length > 0 }
}

/**
 * 整个环摊平成**一条能列出来的线**:最早的在前,当前位置夹在中间,再往后是 ⌃⌥, 的去处。
 *
 * `forward` 在环里是"最近的在最后"(⌃⌥, 从末尾弹),摊到线上要**倒过来** ——
 * 线上是按时间先后排的,而 forward 栈是按"离当前多远"排的。搞反的表现是列表里
 * 前进那半截顺序颠倒,而且点第一条会跳到最远的那个位置。
 *
 * 当前位置的下标恒等于 `ring.back.length`(见 {@link currentIndex})。
 */
export function ringList(ring: JumpRing, current: JumpSite): JumpSite[] {
  return [...ring.back, current, ...[...ring.forward].reverse()]
}

/** 当前位置在 {@link ringList} 里的下标。 */
export function currentIndex(ring: JumpRing): number {
  return ring.back.length
}

/**
 * **跳到摊平列表里的第 index 条** —— 「往回/往前走 N 步」,一次走完。
 *
 * ⚠️ 语义是**等价于连按 N 次 ⌥,(或 ⌃⌥,)**,不是"当前位置入栈然后跳过去"。后者是书签
 * 语义:forward 会被清空,于是从列表里跳一次之后就再也回不到原来那一头 —— 而这个入口
 * 存在的全部理由是"不必一格格按",它必须和一格格按走到同一个终局。单测里钉的就是这条
 * 等价关系(`goTo(k)` ≡ 连按 `back.length - k` 次 goBack)。
 *
 * 原地(index 就是当前位置)和越界都给 null —— 同 goBack 空栈那条:调用方据此说一句话,
 * 而不是做一次什么都没变的"跳转"(那会白白 openFile + 抢焦点一次)。
 */
export function goTo(
  ring: JumpRing,
  current: JumpSite,
  index: number
): { ring: JumpRing; to: JumpSite } | null {
  const here = currentIndex(ring)
  const list = ringList(ring, current)
  if (index < 0 || index >= list.length || index === here) return null
  if (index < here) {
    // 往回:第 index 条是新的落点,它**之后**那些(连同当前位置)全进 forward。
    // 进 forward 的顺序:先是当前位置,再是从近到远地把跨过去的那几个补上 ——
    // 也就是 back 里被跨过的那一段**倒序**,这样 ⌃⌥, 一格格按能原路走回来。
    const skipped = ring.back.slice(index + 1).reverse()
    return {
      ring: {
        back: ring.back.slice(0, index),
        forward: [...ring.forward, current, ...skipped].slice(-JUMP_RING_MAX)
      },
      to: list[index]
    }
  }
  // 往前:跨过去的那几个(连同当前位置)进 back,顺序就是它们在线上的先后。
  const steps = index - here
  const crossed = [...ring.forward].reverse().slice(0, steps - 1)
  return {
    ring: {
      back: [...ring.back, current, ...crossed].slice(-JUMP_RING_MAX),
      forward: ring.forward.slice(0, ring.forward.length - steps)
    },
    to: list[index]
  }
}

/**
 * 往回走一步。
 *
 * `current` 是**此刻在哪儿** —— 它要进 forward,否则 ⌃⌥, 回不来。
 * 栈空时给 null:调用方据此说一句"没有更早的位置了",而不是静默无反应。
 *
 * 实现是 {@link goTo} 的特例,**刻意不另写一份**:一格格按和从列表里跳必须走到同一个
 * 终局,而保证这件事最省事的办法就是让它们是同一段代码。
 */
export function goBack(
  ring: JumpRing,
  current: JumpSite
): { ring: JumpRing; to: JumpSite } | null {
  return goTo(ring, current, currentIndex(ring) - 1)
}

/** 往前走一步(撤销一次 ⌥,)。语义与 goBack 完全对称,同样是 {@link goTo} 的特例。 */
export function goForward(
  ring: JumpRing,
  current: JumpSite
): { ring: JumpRing; to: JumpSite } | null {
  return goTo(ring, current, currentIndex(ring) + 1)
}

/**
 * {@link ringEnds} 的「只算文件」版 —— 预览工具条那两颗箭头的 disabled 按它画(它们走的是
 * {@link goFileStep})。按 ringEnds 画的话,那一侧只剩对话位置时箭头亮着、点下去走不动。
 */
export function ringFileEnds(ring: JumpRing): { back: boolean; forward: boolean } {
  return { back: ring.back.some((s) => !!s.file), forward: ring.forward.some((s) => !!s.file) }
}

/**
 * 只在**有文件**的那几格上走一步 —— 预览上横扫、预览工具条那两颗箭头用(2026-12-15)。
 *
 * 用户报:「在图片上右扫,会触发切换对话 tab」。环里混着两类位置:文件/文档(落在项目级的
 * 编辑器面板里)和纯区域(「对话记录」「输入框」—— 带着 `tabId`,落地要切到那条对话)。
 * 横扫的意图是"这块预览翻回上一份",而一格格走会撞上后一类,于是对话被切走了。
 *
 * 跨过去的那些**不丢**:走的是 {@link goTo},等价于连按几次 ⌥, —— 跨过的纯区域位置照样
 * 进 forward/back,键盘 ⌥, / ⌃⌥, 一格格按仍然走得到它们。
 * 那个方向上一份文件都没有 ⇒ null(调用方说"没有更早的位置了")。
 *
 * ⚠️ **落点和眼前一模一样的格子也跨过去**(同一份文件、同一节/行、滚动差不到几像素)。
 *   实测出来的:「代码」tab 里看图 → 摊成右侧标签,环里记下的离开处就是**同一张图**;
 *   右侧标签上点 ← 落到它,restoreSite 见那份文档已经摊在眼前(showingSite)就什么都不做
 *   —— 第一下 ← 屏幕纹丝不动。它和眼前只差 tabId/region,对"这块预览翻回上一份"毫无意义。
 */
export function goFileStep(
  ring: JumpRing,
  current: JumpSite,
  dir: -1 | 1
): { ring: JumpRing; to: JumpSite } | null {
  const list = ringList(ring, current)
  for (let i = currentIndex(ring) + dir; i >= 0 && i < list.length; i += dir) {
    if (list[i].file && !samePlace(list[i], current)) return goTo(ring, current, i)
  }
  return null
}

/**
 * 落过去屏幕会不会动 —— 同项目同文件同一节,滚动差在 {@link SAME_PLACE_PX} 以内。
 * 行号不问:它是光标,而这一问要的是**画面** —— 光标换了行、画面没动,横扫看着就是原地不动。
 */
function samePlace(a: JumpSite, b: JumpSite): boolean {
  return (
    a.projectId === b.projectId &&
    a.file === b.file &&
    a.anchor === b.anchor &&
    Math.abs((a.scrollTop ?? 0) - (b.scrollTop ?? 0)) <= SAME_PLACE_PX
  )
}
/** 文档预览整数取整、图片外壳滚动有亚像素抖动;一行字都不到的差别算原地。 */
const SAME_PLACE_PX = 8

/**
 * 一句话说清这个点在哪 —— 「没有更早的位置了」之外,回去时也报一句;历史列表那一行的
 * 悬停原文(HelmRow.title)也是它。
 *
 * 三支的优先级:行号(代码)→ 锚点(文档)→ 光文件名。`file:12` 和 `file#§11-实施顺序`
 * 两种写法都是能**贴回搜索框**的东西,这是选它们而不选"a.ts 第 3 节"的理由。
 */
export function describeSite(site: JumpSite, regionName: (r: string) => string): string {
  if (site.file) {
    if (site.line) return `${site.file}:${site.line}`
    return site.anchor ? `${site.file}#${site.anchor}` : site.file
  }
  return regionName(site.region)
}
