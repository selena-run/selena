/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
// 主对话那一屏:先是一份对话列表,点进去看一段。
//
// 两层而不是一层,因为手机屏幕放不下"标签条 + 时间线 + 输入框"—— 桌面那套 Chrome 风多标签
// 在 4 寸屏上只会挤成一排看不清的小方块。列表 → 详情是手机上的常识形状。
//
// **行的样子和秘书那一屏共用 `@shared/chat-lines`** —— 冷底稿、实时事件、两个屏幕,
// 四条路只有一套转换。不然同一轮对话在不同地方长得不一样,而没人说得清哪个对。
//
// 几条定稿(2026-08-03 经原型逐轮拍板):
//  · **在列表页说话/打字 = 开一段新的**。原型阶段那一层刻意只有语音球("在列表上打字没有
//    收件人"),2026-08-04 用户拍板加回输入框 —— 收件人其实是确定的(新开一段),而
//    "只能说话不能打字"在开会时、在安静的地方就等于这一屏用不了。落在哪个项目由占位符
//    (`composeHint()`)说出来,所以那件事仍然没有悄悄发生。
//  · **项目切换在右上角**,含「全部」。⚠️ 它只切**手机自己看哪个**,不动电脑那边的当前项目:
//    你人在电脑前时,手机上一点就把桌面的项目切走很吓人;你不在电脑前时,切不切桌面没区别。
//  · **开一段新的只有一条路:底下那个输入框**(2026-08-10 用户拍板)。列表顶上那颗
//    「＋ 新对话」拆了 —— 它和输入框是同一件事的两个入口(都是"开一段并且说第一句"),
//    而那颗键开出来的是一段**空对话**:手机上开完还得再打一次字,中间那步没有价值。
//    落在哪个项目仍然跟着顶栏走:筛到某个项目 ⇒ 就开在那儿;停在「全部」⇒ **按发送时
//    弹一张单子让你挑**(默认勾着最上面那个),所以那件事从来不会悄悄发生。
//  · **项目的先后 = 屏幕上那几节的先后**(见 `orderedProjects`):顶栏下拉、发送时那张
//    单子、"默认开在哪"三处读同一份顺序 —— 不然"最上面那个"会有三种答案。

import { pushEvent, type ChatSummary, type Line } from '@shared/chat-lines'
import type { ChatHistoryEntry, OpenedChat } from '@shared/remote-proto'
import { groupByProject, orderProjects, sortGroups, type ProjectGroup } from './chat-order'
import { modelRows } from './chat-opts'
import { CHAT_MORE_PAGE as MORE_PAGE, type ChatOptions, type HarnessBrief, type PhoneProject } from '@shared/remote'
import { LOCAL_CLAUDE_HARNESS_ID } from '@shared/harness'
import type { Conn } from './net'
import type { ModelChoice } from '@shared/agent'
import { wireCopy } from './copy'
import { hydrateImages } from './img'
import { hydrateMermaid } from './mermaid'
import { mdHtml } from './md'
import { resolveMention } from '@shared/file-mention'
import { isQueued } from './outbox'
import { ageText } from './snapshot'
import { wireSwipeRows, type SwipeRows } from './swipe-row'

/**
 * 会话列表里的一行。**形状由 `@shared/chat-lines` 说了算** —— 这儿原来另抄了一份同名字段的
 * interface(同下面 `Proj` 那条的老规矩:手写两遍改了一边,另一边静默读到 undefined)。
 */
type Summary = ChatSummary

/**
 * 打开着的那一段。
 *
 * **线上那部分由 `@shared/remote-proto` 的 `OpenedChat` 说了算**,这儿只往上加`earlier`
 * 那摊 —— 它们是**纯本地**的:服务端不知道你翻到哪儿了,也不该知道。
 */
interface Opened extends OpenedChat {
  /**
   * 往前翻出来的那些行,**排在 `lines` 前面**。
   *
   * ⚠️ 为什么单独放一份、不直接 unshift 进 `lines`:`pushEvent` 每收一条实时事件都会把
   * 数组砍回 `MAX_LINES`(砍最老的)—— 混在一起的话,她说两句就把你刚翻出来的历史又砍没了,
   * 而且屏幕上看不出发生过这件事。这一份**只增不减**,也不参与那条流水线。
   */
  earlier: Line[]
  /** 正在翻上一页 —— 那颗按钮上要说出来(不然点了像没反应)。 */
  loadingEarlier?: boolean
  /** 上一次往前翻失败的原因。**画出来** —— "点了没反应"是这条链上最常见的坏法。 */
  earlierErr?: string
  /**
   * `earlier` 那一段的**终点**(打开这一段时第一页的起点)。翻过之后就冻在那儿。
   *
   * 拿它和重取回来的第一页起点比:她这期间又说了不少的话,第一页的起点会往后挪,
   * 于是 `earlier` 的末尾和 `lines` 的开头之间**缺了一截**。见 `earlierGap`。
   */
  seam?: number
  /**
   * 上面那一截真的缺了。**必须画出来** —— 一段接不上的记录看着和连续的一模一样,
   * 而"以为看到了全部"是这条链路上最坏的失效(同 `gap` 那条)。
   */
  earlierGap?: boolean
}
/**
 * 项目下拉里的一行。**形状由 `@shared/remote` 说了算**(2026-08-23 起)——
 * 这儿原来另写了一份同名字段的 interface,而给它加 `harnessId` 那一下正撞上仓里那条老规矩:
 * 手写两遍改了一边,另一边**静默读到 undefined**。
 */
type Proj = PhoneProject

/** 「全部」不是一个项目,是"不筛"。用一个不可能撞上的 id 表示。 */
export const ALL = ' all'

export interface Chrome {
  title: string
  back: boolean
  /** 项目切换器上显示什么;null = 这一层不给切(进了某段对话之后项目已经定了)。 */
  proj: string | null
}
// ⚠️ 这儿原来还有 `duty`/`work` 两个字段和一个 `dutyClass()`(顶栏那条「正在办…」胶囊)。
//    2026-08-05 用户拍板拆掉:太占地方,"她正在工作"改由品牌条带的流光表达 —— 判据从
//    "你看的这段在不在跑"升成全局的"她在不在忙"(src/mobile/src/busy.ts)。
//    **这一段在跑**这件事在这一屏仍然有用,但它的出口是那颗「停一下」按钮(见 renderOne),
//    那是个能动手的东西,不是一行占着 34px 的字。

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/**
 * 一行的 HTML。图**先画占位**(灰底 + 一张图的比例),取回来再换背景 ——
 * 见 img.ts:`<img src>` 设不了 Authorization,所以只能 fetch 成 blob。
 */
/**
 * 「刚刚 / N 分钟前 / N 天前」—— **和电脑端左侧「历史」一个算法**
 * (renderer/history-sidebar 的 `relTime`),两块屏对同一段对话不该说出两个不同的时间。
 *
 * 0 / 认不出来的时间返回空串:那一格就空着 —— 不知道就别显示,显示成 1970 或「刚刚」
 * 都是在编。
 */
function relTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return ''
  const d = (Date.now() - ms) / 1000
  if (d < 0) return '刚刚' // 电脑和手机的钟差一点,不该显示成"-3 分钟前"
  if (d < 60) return '刚刚'
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`
  if (d < 86_400) return `${Math.floor(d / 3600)} 小时前`
  if (d < 86_400 * 7) return `${Math.floor(d / 86_400)} 天前`
  return `${Math.floor(d / 86_400 / 7)} 周前`
}

/**
 * 展开过的工具卡(按 toolUseId 记)。
 *
 * ⚠️ **必须记在这儿,不能只靠 DOM 上的类名** —— 流式期间每个 token 都会重画整块
 * `innerHTML`,DOM 上的展开态一秒钟被抹掉好几次(那正是"点开了又自己合上"的做法)。
 */
const openTools = new Set<string>()

/**
 * 给整块对话区挂一次展开/收起。**用委托** —— 重画会把里面的节点全换掉。
 *
 * 认两种卡:工具卡(键是 toolUseId)和清单卡(键从内容算,见 todosHtml)。`data-tool`
 * 在这儿的含义是「这张卡的展开键」,不再只是工具。
 */
export function wireToolToggles(box: HTMLElement): void {
  if (box.dataset.wired === '1') return
  box.dataset.wired = '1'
  box.addEventListener('click', (e) => {
    const card = (e.target as HTMLElement | null)?.closest('.tl--tool, .tl--todos') as HTMLElement | null
    const id = card?.dataset.tool
    if (!card || !id) return
    if (openTools.has(id)) openTools.delete(id)
    else openTools.add(id)
    card.classList.toggle('is-open', openTools.has(id))
  })
}

/**
 * 正文里那些「看着像文件名」的行内码 → 真正落到一条**她这段会话碰过的**绝对路径上;
 * 落不到的,标成「点了让电脑现查」而不是就此撒手。
 *
 * 这是文件提及的第二段(第一段是 md.ts 的 `markMentions`,那段进了 mdHtml 的缓存)。
 * 分两段的理由写在那边:索引会变,不能进缓存。
 *
 * ## 索引直接从 DOM 上读,不从 `lines` 里算
 *
 * 已知路径 = 这一屏上那些工具卡文件行的 `data-file`。看着绕(明明 `this.open.lines` 里就有),
 * 但它让不变式**在结构上**成立而不是靠约定:从屏幕上读,「已知」这句话就没有第二种可能 ——
 * 以后谁改了工具卡的渲染条件(比如折叠掉一部分文件行),这儿会跟着一起变。
 *
 * ⚠️ **2026-09:落不到路径上不再是「什么都不做」。** 老注释在这儿写的是「这是刻意的,比点空
 * 更好」——那条取舍被用户翻掉了(已配对设备本来就信任,见 shared/remote.ts 的
 * `'mention.resolve'`)。现在落不到时打上 `data-chat`(而不是 `data-file`),照样加 `is-file`:
 * 点了不是直接开文件,是让 file-view.ts 发一条 `mention.resolve` 去问电脑「这个项目根里
 * 真有没有这个文件」,查到了才开。视觉上和「已知」那档**刻意做成一样**(见 style.css)——
 * 用户不需要、也不该被要求分辨"哪一种更安全点"。
 */
export function hydrateMentions(box: HTMLElement, chatId: string): void {
  const marks = Array.from(box.querySelectorAll<HTMLElement>('[data-mention]'))
  if (!marks.length) return
  const known = Array.from(box.querySelectorAll<HTMLElement>('.tl__file[data-file]'))
    .map((e) => e.dataset.file)
    .filter((p): p is string => !!p)
  for (const el of marks) {
    const raw = el.dataset.mention ?? ''
    const abs = known.length ? resolveMention(raw, known) : null
    if (abs) {
      // `data-file` 就是浮层认的那个把手(file-view.ts 委托在壳上认的是它,不是某个 class)
      // —— 打上就自动可点,不需要再挂一遍监听。
      el.dataset.file = abs
      if (el.dataset.mentionLine) el.dataset.line = el.dataset.mentionLine
      if (el.dataset.mentionEndLine) el.dataset.lineEnd = el.dataset.mentionEndLine
      if (el.dataset.mentionLines) el.dataset.lines = el.dataset.mentionLines
    } else {
      // 这段会话没碰过这个文件,但格式像 —— 一样可点,点了让 file-view.ts 拿 chatId 去问
      // 电脑现查(mention.resolve)。`data-chat` 是它和「已知」那档唯一的结构区别。
      el.dataset.chat = chatId
    }
    el.classList.add('is-file')
  }
}

const pre = (cls: string, text: string): string => `<pre class="${cls}">${esc(text)}</pre>`

/**
 * 长路径只留尾巴(前面加省略号)。
 *
 * ⚠️ **不要用 CSS 的 `direction: rtl` 那个老把戏** —— 它会把开头那个 `/` 甩到末尾,
 * 于是路径显示成 `…/src/mobile/src/style.css/`(实测截图抓到的,多出来一个斜杠会让人
 * 以为那是个目录)。截字符串是确定的。
 */
const MAX_PATH = 34
const tailPath = (p: string): string => (p.length > MAX_PATH ? '…' + p.slice(-MAX_PATH) : p)

/**
 * 几行 `-`/`+`/` `/`@` → 红绿/默认色。和电脑端那张红绿卡同一个读法(只是没有并排)。
 *
 * ⚠️ 行首现在会带真实的上下文(` ` 前缀)和多 hunk 分隔(`@` 前缀,见 shared/chat-lines.ts
 *    的 `diffFromHunks`)——这两种都**不是** `is-del`。之前只判 `+`、其余一律当删除,
 *    上下文行和分隔行会被染成一片误导人的红。
 */
const diffHtml = (diff: string): string =>
  `<pre class="tl__diff">${diff
    .split('\n')
    .map((l) => `<span class="${l.startsWith('+') ? 'is-add' : l.startsWith('-') ? 'is-del' : ''}">${esc(l)}</span>`)
    .join('\n')}</pre>`

/**
 * 文件行右边那半句 —— 这一下**对这个文件做了什么**。
 *
 * Read 的那句尤其不能省:有文件行时整张卡就不印 argSummary 了(见下面 `sub` 的 ⚠️),
 * 而 Read 的 argSummary 正是「App.tsx (lines 12-40)」—— 不在这儿把行号说回来,
 * 「读了哪一段」就在手机上彻底消失了。整份读完的没有行号,那时候空着才是对的
 * (硬凑一句「读了整份」只是噪音)。
 */
type FileRow = NonNullable<NonNullable<Line['tool']>['files']>[number]

export function fileHint(f: FileRow): string {
  if (f.created) return '新建'
  if (f.hunks) return `改了 ${f.hunks} 处`
  if (f.startLine && f.endLine) return `第 ${f.startLine}–${f.endLine} 行`
  if (f.startLine) return `第 ${f.startLine} 行起`
  return ''
}

/**
 * 一张工具卡。**用户点名要的是"bash 命令、改了哪个文件"**,所以那两样在最上面、不折叠;
 * diff 和输出可能很长,超了就夹住,点一下展开(状态见 `openTools`)。
 */
function toolHtml(t: NonNullable<Line['tool']>): string {
  // `data-file` 是**点开看这个文件**的把手(file-view.ts 委托在壳上认的就是它)——
  // 手机上能打开的恰好就是这里画得出来的那些行,那条不变式由主进程的 session-files 保证。
  // ⚠️ 用 `<button>` 而不是给 `<div>` 挂 role:这一行现在是可以按的,而系统的"这是个按钮"
  //    该由标签本身说(VoiceOver、以及 iOS 的点按高亮都认标签)。
  // `data-line`/`data-line-end` 只有 Read 带 —— 浮层拿它把视口落到她读的那一段
  // (file-view.ts 的 `Focus`)。没有它的话,点开一个五千行的文件看到的永远是开头,
  // 而她读的是第 4200 行:**"打开了"和"看得到"是两件事**。
  const files = (t.files ?? [])
    .map(
      (f) =>
        `<button class="tl__file" type="button" data-file="${esc(f.path)}"${
          f.startLine ? ` data-line="${f.startLine}"` : ''
        }${f.endLine ? ` data-line-end="${f.endLine}"` : ''}>${esc(
          f.path.split('/').pop() ?? f.path
        )}<span class="tl__hint">${esc(fileHint(f))}</span><span class="tl__path">${esc(tailPath(f.path))}</span></button>`
    )
    .join('')
  // ⚠️ 有文件行时**不再显示 argSummary** —— Edit 的 argSummary 就是那个文件名,两处一起印
  //    等于同一件事说两遍(实测截图里「style.css」出现了两次)。
  const sub = t.brief || (t.files?.length ? '' : t.argSummary) || ''
  return `<div class="tl tl--tool${t.running ? ' is-run' : ''}${t.isError ? ' is-err' : ''}${
    openTools.has(t.id) ? ' is-open' : ''
  }" data-tool="${esc(t.id)}">
    <i class="tl__node"></i>
    <div class="tl__body">
      <div class="tl__head">${esc(t.label)}<span class="tl__name">${esc(t.name)}</span></div>
      ${sub ? `<div class="tl__sub">${esc(sub)}</div>` : ''}
      ${t.command ? pre('tl__cmd', t.command) : ''}
      ${files}
      ${t.diff ? diffHtml(t.diff) : ''}
      ${t.output ? pre(`tl__out${t.isError ? ' is-err' : ''}`, t.output) : ''}
    </div>
  </div>`
}

/**
 * 清单里那三种状态各画一个符号 —— 颜色之外还有形状(色盲也读得出)。
 * 三个都是**同一族的圆**(空 → 半 → 实):进度只由"填了多少"表达,一眼就能连成一条线;
 * 完成态之前用的是 `✓`,那是另一套字形语言(勾/圈混用),读的时候要在脑子里换一次算子。
 */
const TODO_MARK: Record<string, string> = { completed: '●', in_progress: '◐', pending: '○' }

/** 先摊这么多条,剩下的点一下看全。 */
const TODO_SHOWN = 8

/**
 * 清单快照(TodoWrite)。电脑端是一张完整的卡,手机上先摊前 `TODO_SHOWN` 条。
 *
 * ⚠️ **折叠只发生在这一层**。数据是全的(chat-lines.ts 的 MAX_TODOS 现在是纯防御值)——
 *    2026-08-13 之前那里砍到 8 条,于是「21/22」在手机上印成「8/8」:少几行还能忍,
 *    一个假的完成度是骗人。所以分子分母一律用**全量**算,夹住的只是下面那些行。
 */
function todosHtml(todos: NonNullable<Line['todos']>): string {
  const done = todos.filter((t) => t.status === 'completed').length
  const hidden = Math.max(0, todos.length - TODO_SHOWN)
  // 展开键**从内容来**,不用行索引:`lines` 到了 MAX_LINES 会砍最老的,索引整体平移一格,
  // 展开态就串到隔壁那张卡上了。同一份快照重复出现时共享展开态 —— 无害(它们本来就一样)。
  const key = `todos:${todos.length}:${done}:${todos[0]?.text.slice(0, 24) ?? ''}`
  const open = !hidden || openTools.has(key)
  return `<div class="tl tl--todos${open ? ' is-open' : ''}" data-tool="${esc(key)}">
    <i class="tl__node"></i>
    <div class="tl__body">
      <div class="tl__head">更新了清单<span class="tl__name">${done}/${todos.length}</span></div>
      ${todos
        .map(
          (t, n) =>
            // 记号和文字**各自成段**:办完那一条只把文字划掉,圆点不能被线穿过 —— 所以
            // 删除线必须画在文字这一段上(写在整行上是撤不掉的,见 style.css 的 .tl__todo-t)。
            // `is-more` = 收起时藏起来的那些(用类名标,不用 `nth-child` —— 那个数着数着
            // 就会被卡里多出来的一个节点顶歪)。
            `<div class="tl__todo${t.status === 'completed' ? ' is-done' : ''}${
              n >= TODO_SHOWN ? ' is-more' : ''
            }">` +
            `<span class="tl__todo-m">${TODO_MARK[t.status] ?? '○'}</span>` +
            `<span class="tl__todo-t">${esc(t.text)}</span></div>`
        )
        .join('')}
      ${hidden ? `<div class="tl__todo-more">还有 ${hidden} 条 · 点一下看全</div>` : ''}
    </div>
  </div>`
}

/**
 * 一行 → 一个顶层元素的 HTML。
 *
 * ⚠️ **只由这一行的内容决定**,不掺它在数组里的位置。`syncRows` 拿这段字符串本身当指纹来
 *    对账,而对话满了之后每来一句就整体左移一格 —— 只要 HTML 里带了下标(以前复制键上那个
 *    `data-i`),左移那一下就等于"每一行都变了",增量重画立刻退化回整片重建。
 *    谁在第几行由 `rowIndex` 从 DOM 上数。
 *
 * ⚠️ **恰好一个顶层元素**(每个分支都是单个 `<div>`)。`syncRows` 按"第 n 行 ↔ 第 n 个子
 *    元素"对齐,一行吐两个节点会让后面全部错位。
 */
export function msgHtml(l: Line): string {
  if (l.who === 'tool' && l.tool) return toolHtml(l.tool)
  if (l.who === 'todos') return todosHtml(l.todos ?? [])
  // 图是**真 `<img>`**(不是背景图):这样才能"高度固定、宽度按比例"—— 背景图给不出原始
  // 宽高比,只能靠 cover 裁掉一部分(用户要求和电脑端一致:那边是 height 固定 + width:auto)。
  // ⚠️ 刻意**不写 `src`**:图要带 Authorization 取,所以先留空(空的 `src=""` 会触发一次
  //    失败请求并画出破图标),等 img.ts 取回 blob 再塞进去。
  // `data-img` 同时是**点开看大图**的把手(lightbox.ts 委托在壳上认的就是它)——
  // 64px 只够看出"是张截图",看不出写了什么。
  const imgs = (l.images ?? []).map((id) => `<img class="shot" alt="图" data-img="${esc(id)}">`).join('')
  const shots = imgs ? `<span class="shots">${imgs}</span>` : ''
  // 我说的仍是右侧气泡(它是"我的话",不是时间线上的一个节点);其余全部进时间线 ——
  // 于是那条竖轨在**每一轮**里连着走,到用户下一句自然断开,和电脑端一致。
  //
  // ⚠️ **我说的那句不过 markdown**(和电脑端 `case 'user'` 一致):那是我自己敲进去的原文,
  //    里面的 `*`、`#`、下划线该长什么样就长什么样,替我"排版"一遍等于改我的话。
  if (l.who === 'me') return `<div class="msg msg--me">${esc(l.text)}${shots}</div>`
  const cls = `tl tl--${l.who}${l.live ? ' is-run' : ''}${l.who === 'result' && l.ok === false ? ' is-err' : ''}`
  // 只有**她说的**和**一轮结束的小结**是 markdown(和电脑端那两处 `ReactMarkdown` 一一对应)。
  // `note`/`think`/`meta` 是我们自己拼的一行状态字,过 markdown 只会有坏处:一句
  // 「恢复点 · 3 个文件」里的 `*`、`_` 会被当成排版记号吃掉。
  const md = l.who === 'her' || l.who === 'result'
  // 她整条回话的复制键。**流式期间不给**(同电脑端的 `!item.streaming`):半截话复制走没有
  // 用,而那颗键会在每个 token 的重画里一直跳。
  //
  // ⚠️ 复制的是**原始 markdown**(那一行的 `text`),不是渲染完的纯文本 —— 和电脑端
  //    `getText={() => item.text}` 一致。所以这颗键上**什么都不带**:正文抄进 `data-` 属性
  //    等于这段 HTML 整整大一倍,而下标会毁掉增量重画(见 msgHtml 头上那条)。按下去时
  //    由 `rowIndex` 数出它在第几行。
  const copy =
    md && !l.live && l.text.trim()
      ? `<button class="msgcopy" type="button" data-copy="msg" aria-label="复制"></button>`
      : ''
  // 「这段只有你看得见」——一轮断在半路,留在屏幕上但没进上下文的那段正文(见 Line.orphan)。
  // 和电脑端 `.msg__orphan` 同一句话、同一档灰:它是注脚,不是报错(报错另有 note 行在下面)。
  const orphan = l.orphan ? `<div class="msg__orphan">这段只有你看得见 —— 没进上下文,她不知道自己说过</div>` : ''
  return `<div class="${cls}">
    <i class="tl__node"></i>
    <div class="tl__body"><div class="msg msg--${l.who}${md ? ' md' : ''}${l.live ? ' is-run' : ''}">${
      md ? mdHtml(l.text) : esc(l.text)
    }${orphan}${shots}${copy}</div></div>
  </div>`
}

/**
 * 一颗按钮在第几行 —— 从 DOM 上数,不从属性里读(理由见 `msgHtml` 头上那条 ⚠️)。
 *
 * "第 n 行 ↔ 容器的第 n 个子元素"这条对齐是 `msgHtml` 保证的(一行恰好一个顶层元素),
 * 也正是 `syncRows` 赖以工作的同一条不变式 —— 两处一起成立或一起坏,不会各错各的。
 */
export function rowIndex(box: HTMLElement, el: HTMLElement): number {
  const row = el.closest('.tl, .msg--me') as HTMLElement | null
  if (!row || row.parentElement !== box) return -1
  return Array.prototype.indexOf.call(box.children, row)
}

/**
 * 把容器里的行**对到** `html` 上,只动真的变了的那几个节点。
 *
 * ## 为什么不能继续 `innerHTML = lines.map(msgHtml).join('')`
 *
 * 那一句在流式期间是**每个 token 跑一次**的:一段 200 行的对话意味着每秒钟把上千个 DOM
 * 节点拆了重建十几遍。它之所以一直没出事,只是因为 `MAX_LINES` 卡在 200 —— 也就是说
 * "手机上翻不到更早的对话"和"她输出时手机发烫"是同一件事的两面。要抬上限,就得先让重画的
 * 代价只和**变了多少**有关,而不是和这段对话有多长有关。
 *
 * ## 对账的三步
 *
 * ① **头部平移**:数组满了之后每来一行,整份就左移一格。认出这一下(在旧的里找新的第一行),
 *    删掉开头那几个节点 —— 不认的话"每一行都对不上",直接退化成整片重建。
 * ② **公共前缀**:前面那些定稿了的行逐字相同,一个都不碰。流式时通常只有最后一行在长。
 * ③ **尾巴**:从第一个不一样的地方起全部丢掉重插。
 *
 * 正确性不依赖 ① 猜得准:哪怕平移认错了(两行内容一模一样时 `indexOf` 会找到前一个),
 * ②③ 也会把余下的全部重建 —— 最坏情况就是退回今天的行为,不会画错。
 *
 * @param prev 上一次画出去的那批 HTML(和容器里的子元素一一对应)。
 * @returns 这次插进去的那些节点 —— 调用方只需要对它们做 hydrate。
 */
export function syncRows(box: HTMLElement, html: readonly string[], prev: readonly string[]): HTMLElement[] {
  // ⓪ 往前翻:老的那些原封不动地留在**末尾**,只是前面多出来一截。逐字比一遍(几百次字符串
  //    比较)换掉"整段重建"—— 而且屏幕上那些节点不动,滚动位置才补得准(见 loadEarlier)。
  if (prev.length && html.length > prev.length) {
    const head = html.length - prev.length
    let tailSame = true
    for (let i = 0; i < prev.length && tailSame; i++) tailSame = html[head + i] === prev[i]
    if (tailSame) {
      box.insertAdjacentHTML('afterbegin', html.slice(0, head).join(''))
      return Array.from(box.children).slice(0, head) as HTMLElement[]
    }
  }

  // ① 头部平移。`indexOf` 从 1 开始找:0 号位相同的话根本没平移。
  let drop = 0
  const head = html[0]
  if (head !== undefined && prev.length && prev[0] !== head) {
    const at = prev.indexOf(head, 1)
    if (at > 0) drop = at
  }
  for (let n = 0; n < drop && box.firstElementChild; n++) box.firstElementChild.remove()
  const kept = drop ? prev.slice(drop) : prev

  // ② 公共前缀 —— 这些行一个字节都不碰。
  let same = 0
  while (same < kept.length && same < html.length && kept[same] === html[same]) same++

  // ③ 尾巴重建。⚠️ 用 `lastElementChild` 而不是 `lastChild`:拼接产生的空白文本节点不是行,
  //    按 childNodes 数会把它当成一行删/留,于是索引整体错一位。
  while (box.children.length > same && box.lastElementChild) box.lastElementChild.remove()
  if (same >= html.length) return []
  const from = box.children.length
  box.insertAdjacentHTML('beforeend', html.slice(same).join(''))
  return Array.from(box.children).slice(from) as HTMLElement[]
}

/**
 * 视口顶边此刻压着的是**第几行** —— 传进来的是行数和"第 i 行的下沿在哪"。
 *
 * 行自上而下排 ⇒ 下沿单调递增 ⇒ 二分,一帧只问 log₂N 次 rect(800 行也就 10 次)。
 * 全在视口上方(整段都滚过去了)⇒ -1。
 *
 * ⚠️ **纯函数,单测钉的是它**:jsdom 里所有 rect 都是 0,拿 DOM 测这段等于什么都没测。
 */
export function anchorAt(n: number, bottomOf: (i: number) => number, viewTop: number): number {
  if (n <= 0 || bottomOf(n - 1) <= viewTop) return -1
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (bottomOf(mid) > viewTop) hi = mid
    else lo = mid + 1
  }
  return lo
}

/**
 * 内容区是不是已经贴在底部附近(松一点的判据:差这么多以内都算)。
 *
 * ⚠️ **纯函数,单测钉的是它** —— 流式期间每来一个 token 都要问一次"该不该跟着滚"。
 */
export const BOTTOM_SLACK = 80
export function nearBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK
}

/** 重画之前:记下视口顶边压着的那一行(第几行 + 它此刻在屏幕上的位置)。 */
function holdRow(box: HTMLElement, pane: HTMLElement): { i: number; top: number } | null {
  const rows = box.children
  const viewTop = pane.getBoundingClientRect().top
  const i = anchorAt(rows.length, (n) => rows[n]!.getBoundingClientRect().bottom, viewTop)
  return i < 0 ? null : { i, top: rows[i]!.getBoundingClientRect().top }
}

/**
 * 重画之后:把那一行挪回它原来在屏幕上的位置。
 *
 * 它这一帧在数组里的**新下标**靠内容找 —— 砍掉最老那几行之后整份会左移,按老下标去拿就是
 * 拿到了别人。找不到(那一行自己变了 = 她正在说的那一句)就不补:那种情况下人本来就在看它。
 */
function releaseRow(
  box: HTMLElement,
  pane: HTMLElement,
  held: { i: number; top: number },
  before: readonly string[],
  after: readonly string[]
): void {
  const mine = before[held.i]
  if (mine === undefined) return
  // 三步找它这一帧在第几个:原地 → 整份平移了几格(砍最老的 = 左移,往前翻 = 右移)→ 逐个找。
  // ⚠️ 前两步不只是快:两行字一模一样时 `indexOf` 会找到**前一个**(同 syncRows 的头部平移),
  //    先按平移量猜一次,常见的两种形变就都不靠 indexOf 了。
  const shift = held.i + (after.length - before.length)
  const j = after[held.i] === mine ? held.i : after[shift] === mine ? shift : after.indexOf(mine)
  const row = j >= 0 ? (box.children[j] as HTMLElement | undefined) : undefined
  if (row) pane.scrollTop += row.getBoundingClientRect().top - held.top
}

/** 历史会话列表里的一行。**形状由 `@shared/remote-proto` 说了算**(同上面的 `Summary`)。 */
type Hist = ChatHistoryEntry

export class ChatView {
  private list: Summary[] = []
  /**
   * 这份 `list` 是**什么时候拿到的** —— 从盘上捞出来时是它当初落盘的那个数,从网上拉回来
   * 时是此刻。0 = 还什么都没有。
   *
   * ⚠️ 它**跟着数据走,不跟着落盘走**:你在某一段对话里待一小时,期间每次 `refresh()` 刷的
   *    是那段对话、列表没动过,这个数就该一直停在一小时前。见 snapshot.ts 的 `Stamped`。
   */
  private listAt = 0
  /**
   * 这份 `list` 是**从盘上捞出来的旧的**。
   *
   * 冷启动那一瞬网还没连上,先把上次的清单画出来免得整屏空白 —— 但**必须让人看得出来它是
   * 旧的**,否则一份三天前的清单和刚拉回来的长得一模一样。一次成功的列表 `refresh()` 清掉它。
   */
  private listStale = false
  /**
   * **历史会话** —— 和上面那份"电脑上开着的标签页"是两回事(桌面上也是标签条 vs 左侧
   * 「历史」两个地方)。混成一份只会更糊涂,所以分两节,而且历史那节只读。
   */
  private hist: Hist[] = []
  private histOpen = false
  /** 'idle' | 'loading' | 'done' | 错误原文 —— 历史那一节自己的状态,不影响上面的列表。 */
  private histState = 'idle'
  /** 已经要到第几屏 —— 一个项目就可能有两百多段,不能一次全拉。 */
  private histLimit = 30
  /** 已经翻到底了(或者电脑那头还是旧版本给不出更多)—— 别再挂一颗点了不动的按钮。 */
  private histDone = false
  /** 要了更多却一条没多 —— 多半是电脑那头还没重启,别说成"就这些了"。 */
  private histStuck = false
  private projects: Proj[] = []
  /**
   * 这台电脑上有哪些执行引擎(H6)—— **只是一张 id → 名字的单子**,拉一次就存着。
   *
   * ⚠️ 空数组有两种意思,而两种的表现刻意一样(画 harnessId 本身):这台电脑还没答上来 /
   *    电脑那头是旧版本不认 `harness.list`。绝不能因此把徽标**藏掉** —— "这段活儿跑在别的
   *    机器上"是解释权限卡里那些陌生路径的唯一线索,而藏掉它读作"它跑在本机"。
   */
  private harnesses: HarnessBrief[] = []
  /**
   * 项目在两节里各自的先后 —— **上一次画出去的那一份**,也就是此刻屏幕上的样子。
   *
   * 它是 `orderProjects` 那道 5 分钟闸门的底稿:没有这份记忆,"要不要动"就无从谈起
   * (每次都从零排 = 每次都按时间重排 = 该防的抖动一次没防住)。
   *
   * ⚠️ 两节**各记一份**:同一个项目"最近动过"在两节里根本不是同一件事 —— 上面那节是
   *    电脑上开着的标签页,下面那节是磁盘上的会话记录(翻出更早的一页就会变)。共用一份的话,
   *    展开一次历史就能把上面那几张卡重排一遍。
   */
  private tabOrder: string[] = []
  private histOrder: string[] = []
  private proj = ALL
  private open: Opened | null = null
  /** 打开的是历史那一段吗 —— 它只读,而且 id 是 sessionId 不是 tabId。 */
  private openIsHistory = false
  /**
   * 此刻这一屏的骨架属于哪一段对话(`id + 是不是历史`)。空 = 现在画着的是列表。
   *
   * 它存在只为一件事:**renderOne 里那次 `host.innerHTML = …` 只在真的换了一段时才做**。
   * 同一段对话的重画一律走增量,否则每次 render()(重连、切回这一屏、她开始/结束干活)
   * 都会把滚动位置连同 `painted` 一起清掉 = 跳到最新。
   */
  private shell = ''
  private err = ''
  private sending = false
  /**
   * 这份 `lines` **已经吃到哪个广播序号为止** —— 接缝。序号不比它大的实时事件已经在里面了,
   * 必须丢掉(`pushEvent` 不幂等)。
   *
   * ⚠️ 这道门是**必需**的,不是保险:`chat.open` 的响应和 WS 上的实时事件是两股各自到达的流,
   *   没有共同坐标时同一条就会被折两遍 —— 用户 2026-08-19 截图里那两条一模一样的紫气泡。
   *   秘书那一屏 2026-08-04 栽过同一个坑(`butler-view.ts` 的 `histSeq`),主对话这条一直漏着。
   *
   * ⚠️ **实时事件也要推进它**(2026-09-02)。原来只在 `chat.open` 的回包里写一次,于是它只挡
   *   "打底 vs 实时"这一种重叠,**挡不住同一条实时事件到两遍** —— 那次是 `net.ts` 漏出了
   *   第二条 socket(服务端按 deviceId 把广播发给该设备全部活着的 socket),一个页面收两份,
   *   两份带着同一个 `seq`、又都大于当时的 `histSeq`,于是两条都过门:两条紫气泡 + 两句
   *   「已停止。」(用户 2026-09-02 截图)。根因修在 `net.ts` 的 `open()` 单飞,这儿是**第二道
   *   门** —— 序号是全局单调的,"同一个 seq 只吃一次"这条不变式该由吃它的人自己守住,而不是
   *   假定投递方不会重发。
   *
   * `-1` = 还没打过底 / 电脑给不出 `seq`(老版本)⇒ 谁都拦不住,退回旧行为。
   */
  private histSeq = -1
  /**
   * `chat.open` 还在路上时收到的实时事件(连同序号)。
   *
   * **两件事都要做**:照常折进当前 `lines` 让屏幕别死着,同时在这儿留一份 —— 等回包把
   * `lines` 整个换掉之后,按 `seq > 回包的 seq` 筛一遍重放上去。只做前者,那几条会被回包抹掉;
   * 只做后者,这一次往返里屏幕是僵的。
   */
  private duringOpen: Array<{ ev: Record<string, unknown>; seq: number }> | null = null
  /**
   * 此刻正在 `chat.open` 的那一段。**打开的那一趟往返里,它的事件也得收** ——
   * 分派原本只认 `openedId()`(= 已经开着的那一段),于是新开一段的那几百毫秒里,
   * 属于它的事件谁都不要:回包补齐到 `seq` 为止,而回包发出之后、赋值之前到达的那几条
   * 序号更大、又没人收,**永久缺一截**(且屏幕上看不出来)。
   */
  private openingId = ''
  /** 下一次重画**强制**贴底(刚打开一段对话时那一次)。见 paintChat。 */
  private jumpToEnd = false
  /**
   * 上一次画出去的每一行 HTML —— `syncRows` 拿它和这一帧对账。
   *
   * ⚠️ **`#chat` 那个容器一旦被整屏重画换掉,这里必须一起清空**(见 renderOne)。不清的话
   * 它记着的是上一个容器里的东西,而新容器是空的 —— 对账会以为"前面那些还在",于是只补个
   * 尾巴:界面上就是**打开一段对话只看见最后几行**。
   */
  private painted: string[] = []
  /**
   * 点进某一段之前,列表滚到哪儿了。
   *
   * ⚠️ **两层共用同一个滚动容器**(`.pane`),所以点进去那一下 `scrollTop` 会被对话那一屏
   * 接着用(打开时还强制贴了底,见 paintChat 的 jumpToEnd)。返回时列表虽然重画了,
   * 浏览器只会把 `scrollTop` 夹进新的 `scrollHeight` —— 于是列表开局停在**底部**附近,
   * 而不是你点走的那一行。存一份、返回时还回去。
   */
  private listScroll = 0
  /** 下一次画列表要还原到哪儿;null = 不还原(在列表里的普通重画不该跳)。 */
  private restoreScroll: number | null = null
  /**
   * 此刻有卡停在那儿等你答的那几段(按 runId)。
   *
   * 2026-08-09 起提问弹窗**只在那一段的详情页里弹**(不再盖住整个手机),所以列表这一层
   * 必须自己说出"哪一段在等你" —— 否则你根本不知道要点进哪儿去,而 agent 就那么停着。
   * 表达方式和电脑端标签条一致:琥珀色 + 呼吸(见 styles.css 的 `tab-moon-breathe`)。
   */
  private waiting = new Set<string>()
  /**
   * 行内左滑露出「关闭」的手势(见 swipe-row.ts)。
   *
   * **挂在 host 上,只挂一次** —— 列表是整片 `innerHTML` 重画的,挂在行上的话每次重画都得
   * 重接;挂在这一层则一次到位,靠 `data-swipe` 委托找行。⚠️ 但每次重画之后要 `reset()`:
   * 它记着的那一行已经被换掉了,不清的话"什么都没敞着,点标题的第一下却被吞掉"。
   */
  private swipe: SwipeRows | null = null
  /**
   * 能选哪些模型 —— 问一次就存着(它是**账号级**的,和你在看哪一段没关系)。
   *
   * `null` = 还没问过。刻意不在冷启动时预取:那要一次往返,而绝大多数时候你打开手机是为了
   * 看她干到哪儿了,不是为了换模型。第一次点开那张面板时才去问(见 `models()`)。
   */
  private modelList: ModelChoice[] | null = null

  constructor(
    private readonly host: HTMLElement,
    private readonly conn: () => Conn | null,
    private readonly onChrome: (c: Chrome) => void
  ) {}

  /** 当前打开的是哪一段(推话键要知道说给谁)。 */
  openedId(): string | null {
    return this.open?.id ?? null
  }

  /**
   * 哪几段在等你答卡(main.ts 从 PromptSheet 的队列里灌进来)。
   *
   * ⚠️ **只在真变了的时候重画** —— 每来一张卡/答掉一张都会调它,而列表那一层重画会把
   * 滚动位置以外的东西全换掉。相等就当没发生。
   */
  setWaiting(ids: readonly string[]): void {
    const next = new Set(ids)
    if (next.size === this.waiting.size && [...next].every((id) => this.waiting.has(id))) return
    this.waiting = next
    // 详情页那一层不画这个记号(卡本来就在你眼前),所以只有在列表上才值得重画。
    if (!this.open) this.render()
  }

  /**
   * 引擎清单 —— **拉到一次就不再问**(它是注册表数据,不像会话数那样一直在变)。
   *
   * 拿不到就**不缓存这次失败**(同 `models()` 那条):下次刷新再问一遍,那时电脑可能已经
   * 升上来了。⚠️ 它**永远不 reject** —— 调用方把它塞在对话列表那趟 `Promise.all` 里,
   * 抛出去就等于"引擎名问不到 ⇒ 一段对话都看不见"。
   */
  private async loadHarnesses(): Promise<void> {
    if (this.harnesses.length) return
    try {
      const got = (await this.conn()?.ask('harness.list')) as HarnessBrief[] | undefined
      if (Array.isArray(got)) this.harnesses = got
    } catch {
      // 老版本的电脑不认这条 op —— 那就退回画 harnessId(见 `harnesses` 字段上那条)。
    }
  }

  /**
   * 这个项目跑在哪台引擎上,画在徽标里的那几个字。**就地那台一律空串** ——
   * 它是常态,给每一行都挂一枚「本机 Claude Code」等于把徽标办成背景噪音,
   * 而这枚徽标存在的全部意义是"这一个跟别的不一样"。
   *
   * 查不到名字时**画 id 本身**(`colima`),不画空:见 `harnesses` 字段上那条 ——
   * 藏掉徽标读作"它在本机",那是这里唯一不能出的错。
   */
  private engineOf(harnessId: string | undefined): string {
    if (!harnessId || harnessId === LOCAL_CLAUDE_HARNESS_ID) return ''
    return this.harnesses.find((h) => h.id === harnessId)?.name ?? harnessId
  }

  /** 这个项目 id 对应的引擎徽标(项目单子里查不到这个 id 时空串)。 */
  private engineOfProject(projectId: string): string {
    return this.engineOf(this.projects.find((p) => p.id === projectId)?.harnessId)
  }

  /**
   * 顶栏此刻筛在一个**认得出来的**项目上。
   *
   * ⚠️ 判据带上"这个 id 还在单子里":项目在电脑那头被移出去之后 `proj` 会指向一个不存在的
   * 项目 —— 那时既不能拿它当去处,也不能让默认值悄悄落到别的项目上,得退回"问一句"。
   */
  private pinned(): boolean {
    return this.proj !== ALL && this.projects.some((p) => p.id === this.proj)
  }

  /**
   * 「全部对话」那一节此刻的几张卡。**屏幕和 `orderedProjects` 读的是同一次计算。**
   *
   * ⚠️ 有副作用:它会把算出来的先后记进 `tabOrder`,而那份记忆正是下一次"要不要动"的底稿
   *    (见 chat-order 的 `orderProjects`)。所以**只在「全部」时更新** —— 筛到某个项目时
   *    列表里只剩那一个,拿它去更新记忆等于把别的项目从先后里抹掉,回到「全部」时就会
   *    重排一次(而人什么都没做)。
   */
  private tabGroups(): Array<ProjectGroup<Summary>> {
    const rows = this.list.filter((s) => this.proj === ALL || s.projectId === this.proj)
    const groups = groupByProject(rows)
    if (this.proj !== ALL) return groups
    this.tabOrder = orderProjects(groups, this.tabOrder)
    return sortGroups(groups, this.tabOrder)
  }

  /**
   * 项目的先后 —— **和「全部」时屏幕上那几张卡的先后一模一样**(2026-08-10 用户要的)。
   *
   * 那个先后由 `tabGroups()` 算(各自最新那一段的时间,带 5 分钟的闸门,见 chat-order),
   * 这里**只是把同一份结果拿过来用**,不自己再算一遍 —— 算一遍就等于把那条规矩抄了第二份,
   * 两份迟早分叉,而分叉的表现是"下拉里的第一个"和"屏幕上的第一张卡"不是同一个项目。
   *
   * ⚠️ 列表里没出现过的项目(电脑上一段都没开着)按注册表原序缀在后面 —— `sort` 是稳定的,
   *    并列的那些保持原样。它们在屏幕上本来也没有自己那张卡,只在「以前的对话」里混着。
   *
   * ⚠️ 这里读的是**没筛过的**整份 `list`,而且**不更新记忆**:顶栏那个下拉在筛着某个项目时
   *    照样要摆出全部项目,那时它的先后必须还是「全部」时那一份 —— 拿筛剩的一个项目去算,
   *    下拉就会退回注册表原序,于是"最上面那个"在两个地方指着两个项目。
   */
  private orderedProjects(): Proj[] {
    const rank = new Map(sortGroups(groupByProject(this.list), this.tabOrder).map((g, i) => [g.id, i]))
    return [...this.projects].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
  }

  /**
   * 新对话默认开在哪个项目。
   *
   * 顶栏选了具体项目就是它(你正看着那个项目的对话,开一段新的当然在那儿);停在「全部」时
   * 是**最上面那个**(2026-08-09 用户拍板)——"最上面"现在读的是 `orderedProjects()`,
   * 也就是**屏幕上第一节**那个项目,而不是注册表里排第一的日常工作台。
   *
   * 拿不到项目单子(还没取回来)时给空串:那就退回老路,由 main 自己兜底成日常工作台。
   */
  private defaultProjectId(): string {
    if (this.pinned()) return this.proj
    return this.orderedProjects()[0]?.id ?? ''
  }

  /**
   * 这一句发出去之前要不要先问"开在哪个项目"。
   *
   * 只有三件事同时成立才问:**在列表上**(详情页里收件人就是那一段)、停在「全部」(筛过了
   * 就别把同一个决定要两遍)、而且项目单子**真的拿到了**(空单子弹出来是一张点不动的纸,
   * 那时退回老路让 main 兜底)。
   */
  needsProjectPick(): boolean {
    return !this.open && this.projects.length > 0 && !this.pinned()
  }

  /**
   * 发送时那张单子上有哪几行(main 负责画,见 main.ts 的 `openSendProj`)。
   *
   * `engine` 是引擎徽标(空串 = 就地那台,不画)。**这张单子最该有它**:你正在决定这句话
   * 派给谁,而"派进 colima 那台 VM"和"在这台 mac 上跑"是两件后果不同的事(能碰到的文件
   * 不是同一批)。
   */
  projectPicks(): Array<{ id: string; name: string; def: boolean; engine: string }> {
    const def = this.defaultProjectId()
    return this.orderedProjects().map((p) => ({
      id: p.id,
      name: p.name,
      def: p.id === def,
      engine: this.engineOf(p.harnessId)
    }))
  }

  /**
   * 列表页输入框里的占位符 —— 说清"这句话会开在哪"。
   *
   * 在列表上打字/说话都是**开一段新的**,而"开在哪"跟着顶栏走 —— 这句提示就是那条规矩的
   * 出口(`needsProjectPick` / `defaultProjectId`),两处不能各说各的。
   *
   * 三种说法对着三种状态:
   *  · 筛到某个项目 ⇒ 去处是**确定**的,直说开在哪;
   *  · 停在「全部」⇒ 按下发送会**弹一张单子**,那就提前把这件事说出来(说成"默认开在 X"
   *    是在骗人:那一下不会直接发出去,而是先问你一句);
   *  · 项目单子还没拿到 ⇒ 谁都不提,由 main 兜底(那时确实不知道会落在哪)。
   *
   * ★ 打开的是**历史**那一段时也说一句 —— 这一屏上唯一"永远在眼前"的地方就是输入框,
   *   而那条只读横幅在对话末尾(见 renderOne),往上翻两页就滚走了。这儿说的是**后果**
   *   而不是"发不出去":在历史里按下发送,`say()` 真的会另开一段新的(接不上上文)——
   *   同"在列表上说一句 = 开一段新的"那条老规矩,只是换了个入口,一样不能悄悄发生。
   */
  composeHint(): string {
    if (this.openIsHistory) return '在这儿说话会另开一段新的'
    if (this.open) return ''
    if (this.needsProjectPick()) return '说点什么,发送时挑项目'
    const def = this.projects.find((p) => p.id === this.defaultProjectId())
    return def ? `说点什么,开在「${def.name}」` : '说点什么,开一段新的'
  }

  /**
   * 拿盘上那份旧清单先把列表画出来(冷启动,网还没连上)。见 snapshot.ts。
   *
   * ⚠️ **已经有真数据就不覆盖**。这一下和 `refresh()` 是在赛跑:本地读是同步的、网络那趟
   *    是几百毫秒,正常情况下这边先到;但重连那条路会再走一次 `start()`,那时 `list` 里
   *    装的是刚拉回来的 —— 用三天前的盖掉它就是界面自己往回退。
   */
  seed(chats: Summary[], at: number): void {
    // ⚠️ 空的那份**不画**(同 TasksView.seed 那条):满屏空白加一句「这是 1 小时前的清单」,
    //    只会让人以为电脑上真的一段对话都没开着。
    if (!chats.length) return
    if (this.list.length || this.open) return
    this.list = chats
    this.listAt = at
    this.listStale = true
    this.render()
  }

  /**
   * 此刻列表里这几段 **和它们是什么时候拿到的** —— 给 snapshot 落盘用。`null` = 还没有。
   *
   * ⚠️ 时间跟着数据一起交出去,调用方**无从**把它改成"现在"(见 snapshot.ts 的 `Stamped`)。
   *    从盘上捞出来的那一份照样交(它带着当初那个 `at`),所以"只刷了对话、没刷列表"的那一次
   *    落盘不会把列表洗掉,也不会把它说年轻。
   */
  summaries(): { at: number; rows: Summary[] } | null {
    return this.list.length ? { at: this.listAt, rows: this.list } : null
  }

  async refresh(): Promise<void> {
    const c = this.conn()
    if (!c) return
    try {
      if (this.open) {
        // 历史那段是只读快照,没必要反复重取(而且它的 id 是 sessionId,chat.open 不认)。
        if (!this.openIsHistory) {
          const was = this.open
          // 重取的这一趟里,这一段的实时事件照样在流 —— 攒着,回来按序号重放(同 openOne)。
          // 不攒的话,这几百毫秒里她说的那几句会被回包整个抹掉。
          const buffered: Array<{ ev: Record<string, unknown>; seq: number }> = []
          this.openingId = was.id
          this.duringOpen = buffered
          // ⚠️ 回来的这份是 `OpenedChat`,**不是** `Opened` —— 电脑那头不知道 `earlier`
          //    那摊的存在。原来写的是 `as Opened`,于是下面那段"把人翻出来的历史接回去"
          //    在类型上看起来像可有可无的保险,而它其实是必须的。
          let got: OpenedChat
          try {
            got = await c.ask('chat.open', { id: was.id })
          } finally {
            // ⚠️ 失败那一路也要摘 —— 留着的话下一条实时事件会往一个再也不会被消费的数组里攒。
            this.duringOpen = null
            this.openingId = ''
          }
          // ⚠️ **回来的时候你可能已经不在那一段了。** 这一趟最长等 10 秒,而返回列表、点进另一段
          //    是一下的事 —— 不掉头的话下面那句 `this.open = …` 会把**另一段**的内容装进屏幕
          //    (标题、档位、时间线整份换成 A 段),读起来就是"它自己跳回去了";顺带还会把
          //    `histSeq` 退回 A 段那个接缝。同 `setOptions` / `loadHistory` 里那两处检查。
          if (this.open !== was) return
          const seq = typeof got.seq === 'number' ? got.seq : -1
          const replay = buffered.filter((x) => x.seq > seq)
          const fresh = replay.reduce((acc, x) => pushEvent(acc, x.ev), got.lines)
          // 接缝取"回包那个和重放过的那几条里最大的"—— 理由见 openOne 里同一句。
          this.histSeq = replay.reduce((m, x) => Math.max(m, x.seq), seq)
          // ⚠️ **重取回来的那份没有 `earlier`** —— 直接赋值等于把人刚翻出来的历史抹掉,
          //    而屏幕上只会看到"它自己滚回去了"。往前翻的那几样一律接着用。
          const seam = was.earlier.length ? (was.seam ?? 0) : (got.cursor ?? 0)
          this.open = {
            ...got,
            lines: fresh,
            earlier: was.earlier,
            // 游标也保留:它记的是"人翻到哪儿了",而 got.cursor 说的是新的第一页从哪儿起。
            cursor: was.earlier.length ? was.cursor : got.cursor,
            seam,
            loadingEarlier: false,
            earlierErr: was.earlierErr,
            // 这期间她又说了不少 ⇒ 第一页的起点往后挪了,接缝处**真的缺了一截**。
            // 一旦缺过就一直标着(下一次重新打开这一段才清)。
            earlierGap: was.earlierGap || (was.earlier.length > 0 && (got.cursor ?? 0) > seam)
          }
        }
      } else {
        // ⚠️ **只取列表和项目**。历史(`chat.history`)要给每个项目**解析**一遍会话文件,
        //    那儿可能有几百段 —— 放进同一个 Promise.all 的后果是:它一慢,`ask` 的
        //    10 秒超时就把**整个对话列表**一起拖红(用户实测「等超时了」)。
        //    历史改成点开才拉,而且失败只影响它自己那一节。
        //    (`chat.projects` 只数文件个数、不读内容,所以它可以在这儿。)
        //
        // ⚠️ 项目那份**每次都重取**,不缓存:里面带着每个项目的会话总量,而那个数一直在变
        //    (聊完一段就多一段)。原来是"拉一次就再也不更新",于是下拉里那些数字过一会儿
        //    就全是旧的 —— 而一个不动的数字比没有数字更容易让人相信。
        //
        // ⚠️ 引擎清单也在这一趟里,但它**自己吞掉失败**(见 `loadHarnesses`):老版本的电脑
        //    不认那条 op,而一个 reject 混进 `Promise.all` 会把**整份对话列表**一起拖红 ——
        //    同上面历史那条的教训。它是主进程里的一次查表(不读盘),而且只在头一次真的问。
        const [list, projs] = await Promise.all([c.ask('chat.list'), c.ask('chat.projects'), this.loadHarnesses()])
        this.list = (list ?? []) as Summary[]
        // 真数据到了 ⇒ 那条「这是 N 分钟前的」横幅该下去了,时间戳也换成此刻。
        // ⚠️ 只在**这一支**里动(列表那条路)。上面那支刷的是打开着的那一段,列表没动过 ——
        //    在那儿也顺手把时间推到现在的话,一小时前拉的列表会自称刚拿到。
        this.listAt = Date.now()
        this.listStale = false
        // ⚠️ **默认「全部」**(所以这里刻意不读回包里的 `current`)。曾经默认跟着电脑那边的
        //    当前项目,结果是"手机上看不到电脑上的历史会话"(用户实测):你的对话散在好几个
        //    项目里,而手机只显示其中一个。手机是**找东西**的地方,不是干活的地方 ——
        //    先都摆出来,要收窄再点。
        this.projects = (projs as { projects?: Proj[] } | undefined)?.projects ?? []
      }
      this.err = ''
    } catch (e) {
      // ⚠️ 读不到 ≠ 没有对话。空列表和"连不上"在屏幕上长得一模一样,必须分开说。
      this.err = (e as Error).message
    }
    this.render()
  }

  /** 实时事件(runId 已由调用方过滤成"当前打开的这一段")。 */
  /**
   * 吃一条广播来的 `agent:event`(`runId` 已由调用方过滤成这一段)。
   *
   * `seq` 是它的全局广播序号 —— **打底已经吃过的那些必须挡在门外**(见 `histSeq`)。
   * 缺省 `MAX_SAFE_INTEGER` 是为了让不带序号的调用方(单测、老路径)一律当"最新的",
   * 而不是被这道门静默吃掉 —— 同 butler-view 里那条。
   */
  onEvent(ev: Record<string, unknown>, seq = Number.MAX_SAFE_INTEGER): void {
    // 打底在路上:先留一份,等回包把 `lines` 换掉之后按序号重放(见 duringOpen)。
    // ⚠️ 判的是 `openingId` 而**不是**"此刻在不在打开中" —— 换一段时上一段可能还在跑,
    //    它的事件混进这份缓冲会被重放进新那一段的时间线里。
    if (this.openingId && ev['runId'] === this.openingId) this.duringOpen?.push({ ev, seq })
    // ⚠️ 归属在**这儿**再判一次,不能只靠调用方:分派现在按 `wants()` 走(打开中的那一段也算),
    //    而那一段还没成为 `this.open` —— 不判的话它的事件会折进上一段的时间线里。
    if (!this.open || ev['runId'] !== this.open.id) return
    // 这条已经吃过了。⚠️ 判据是**序号**,不是"文字一样就算重复":同一句话说两次是常事,
    // 按文字去重会把第二次真说的那句吃掉。
    if (seq <= this.histSeq) return
    // 接缝往前挪 —— 这条从此算"已经吃过"。**同一个 seq 只吃一次**这条不变式由吃它的人守住,
    // 不假定投递方不会重发(见 histSeq 上那段 2026-09-02)。
    //
    // ⚠️ 缺省那个哨兵(`MAX_SAFE_INTEGER`)**不能**写进接缝:写进去之后每一条真事件都会被
    //    自己这道门吃掉,而那条路上的调用方(单测、不带序号的老路径)整条哑掉、还不报错。
    // ⚠️ 放在这儿而不是 pushEvent 之后:`pushEvent` 认不出的 kind 会原样返回,那也是**吃过了**
    //    —— 只在"画出来了"时才推进的话,一条不认识的事件会把接缝永久卡在它前面。
    if (seq < Number.MAX_SAFE_INTEGER) this.histSeq = seq
    if (ev['kind'] === 'busy') {
      this.open.busy = ev['busy'] === true
      // ⚠️ 这一句以前会把整屏推倒重画并强制吸底(renderOne 无条件 `innerHTML=` + `jumpToEnd`)
      //    —— 于是"她开始干活/干完了"这条纯状态事件会把正在读历史的人一把拽到最新。
      //    现在 renderOne 对同一段对话走增量(见它头上那条 ⚠️),这一句只换那颗「停一下」。
      this.render()
      return
    }
    const next = pushEvent(this.open.lines, ev)
    if (next === this.open.lines) return
    this.open.lines = next
    this.paintChat()
  }

  back(): void {
    this.open = null
    this.openIsHistory = false
    // 回到点走时那一行(见 listScroll)。**只此一处置位** —— 在列表里的其它重画
    // (换项目、展开历史、重连后重拉)都不该把视口拽走。
    this.restoreScroll = this.listScroll
    void this.refresh()
  }

  /**
   * 顶栏那个项目下拉的内容(展开时由 main.ts 取)。
   *
   * `n` 是那个项目**一共**有多少段会话 —— 它比这一屏上面那节("电脑上开着的")多得多,
   * 剩下的在「以前的对话」那一节里。原来这个数是"开着的标签页数",而那在用户眼里就是错的
   * (一个项目 231 段,写着「3 段」)。
   *
   * ⚠️ 行的先后走 `orderedProjects()`(= 屏幕上那几节的先后),不是注册表顺序:下拉里排第一的
   *    必须就是「全部」时最上面那一节,否则"最上面那个"在两处指的是两个项目。
   */
  projectMenu(): Array<{ id: string; name: string; n: number | null; on: boolean; sep: boolean; engine: string }> {
    return [
      // 「全部」排最前,底下隔一道 —— 它和下面那些不是同一类东西(一个是"不筛",其余是"筛哪个")。
      // 它**没有引擎**:「全部」不是一个项目,而横跨几台引擎的那一格上挂谁的名字都是错的。
      {
        id: ALL,
        name: '全部',
        // ⚠️ 有任何一个项目数不出来(它的引擎读不到)⇒ 整个「全部」也是 null。把 null 当 0
        //    加进去的话,这一格会给出一个**看起来精确、实际偏小**的总数,而屏幕上看不出缺了谁。
        n: this.projects.some((p) => p.chats === null) ? null : this.projects.reduce((s, p) => s + (p.chats ?? 0), 0),
        on: this.proj === ALL,
        sep: true,
        engine: ''
      },
      ...this.orderedProjects().map((p) => ({
        id: p.id,
        name: p.name,
        n: p.chats,
        on: this.proj === p.id,
        sep: false,
        engine: this.engineOf(p.harnessId)
      }))
    ]
  }

  pickProject(id: string): void {
    if (id === this.proj) return
    this.proj = id
    // ⚠️ **换了项目就把历史那一节整个作废**(不只是筛一遍显示)。它是按项目在电脑那头翻的
    //    ——手上这份是上一个项目的,留着渲染就是把 A 的历史挂在 B 的名下。分页游标
    //    (`histLimit`)和"翻到底了"也一起归零:那两个数只对上一个项目成立。
    this.hist = []
    this.histState = 'idle'
    this.histLimit = 30
    this.histDone = false
    this.histStuck = false
    this.render()
    // 展开着就当场重拉;收起来的话等你点开再拉(同"历史点开才取"那条)。
    if (this.histOpen) void this.loadHistory()
  }

  /** 历史单独拉,**它慢/失败都不该碰上面那份列表**。 */
  private async loadHistory(): Promise<void> {
    const before = this.hist.length
    const forProject = this.proj
    this.histState = 'loading'
    this.render()
    try {
      // 选了某个项目就**只翻那一个** —— 这条筛在电脑那头做(见 phone-chat 的 listHistory):
      // 分页是按条数给的,拿全部再自己筛的话,前 30 条里可能只有 3 条是这个项目的。
      const arg = { limit: this.histLimit, ...(this.proj === ALL ? {} : { projectId: this.proj }) }
      const rows = ((await this.conn()?.askSlow('chat.history', arg)) ?? []) as Hist[]
      // ⚠️ 回来的时候可能已经换过项目了(这一趟最长等 60 秒,而切项目是一下的事)——
      //    那就把这份丢掉,别让慢回来的旧结果盖掉新的那一节。
      if (forProject !== this.proj) return
      this.hist = rows
      this.histState = 'done'
      // ⚠️ **要到的比要的少 = 没有更多了**,得说出来 —— 不说的话按钮还挂在那儿,
      //    点一下什么都不变,读作"点了没反应"。
      //
      // 但「点了「再翻」却一条都没多」**是另一回事**:分页整条在主进程里,而手机页面
      //    刷新只换手机端 —— 电脑上的 Selena 没重启的话它压根不认 limit,永远回 30 条。
      //    两种情况说同一句「就这些了」就是在骗人(真相可能是几百段)。
      this.histStuck = before > 0 && this.hist.length === before
      this.histDone = this.histStuck || this.hist.length < this.histLimit
    } catch (e) {
      if (forProject !== this.proj) return
      this.histState = (e as Error).message
    }
    this.render()
  }

  /**
   * 一张卡 = 一个项目。**两节共用**(上面开着的、下面以前的)—— 一屏上两种卡片长得不一样
   * 是这一屏最容易长歪的地方,所以卡片这一层只有这一处。
   *
   * 项目名是**卡上的一枚标签**,不是每行重复一遍(2026-08-10 定的);筛到某个项目时连标签
   * 也不出 —— 顶栏已经写着是哪个了。
   */
  private cardHtml<T>(g: ProjectGroup<T>, row: (item: T) => string): string {
    // 引擎徽标跟着项目名走(空串 = 就地那台,不画)—— 浏览时的那一处出口,同下拉和发送单子
    // 读的是同一个 `engineOf`。筛到某个项目时整枚标签都不出,那时引擎在顶栏下拉里写着。
    const eng = this.engineOfProject(g.id)
    const tag =
      this.proj === ALL
        ? `<div class="card__tag">${esc(g.name)}${eng ? `<span class="card__eng">${esc(eng)}</span>` : ''}</div>`
        : ''
    return `<div class="chatgrp"><div class="card">${tag}${g.items.map(row).join('')}</div></div>`
  }

  /**
   * 「以前的对话」里的一行。
   *
   * ⚠️ 结构必须是 `.crow > .crow__go` **两层**,不能把 `.crow` 直接挂在那颗 `<button>` 上 ——
   * `.crow` 是个 `display:flex` 的横排容器(它得摆下"跟手层 + 动作区"),标题行和副行挂进去
   * 就被**并排**摆成两列,而且少了 `.crow__go` 那份 `padding`,整行贴着卡片边框。
   * 2026-08-13 用户报的"历史会话列表样式有点丑"就是这个:同一个 class,两种用法,只有一种
   * 是对的。现在它和上面那节走同一套骨架,只是不带滑动关闭(历史是只读的,没什么可关)。
   *
   * 副行**空着**:历史那份数据没有 preview(`listHistory` 只给 id/title/项目/时间),
   * 而项目名已经在卡上的标签里了 —— 每行再印一遍是纯噪音。
   */
  private histRowHtml(h: Hist): string {
    return `<div class="crow">
      <button class="crow__go" data-hopen="${esc(h.id)}">
        <div class="crow__h">
          <span class="crow__t">${esc(h.title)}</span>
          <span class="crow__at">${esc(relTime(h.at))}</span>
        </div>
      </button>
    </div>`
  }

  /**
   * 「以前的对话」那一节此刻的几张卡 —— 同上面那节的规矩(一个项目一张,先后带 5 分钟闸门)。
   *
   * ⚠️ 记忆是**自己那一份**(`histOrder`):这一节的"最近"读的是磁盘上的会话记录,和上面那节
   *    (电脑上开着的标签页)根本不是同一件事;共用一份的话,展开一次历史就能把上面那几张卡
   *    重排一遍。
   */
  private histGroups(): Array<ProjectGroup<Hist>> {
    const groups = groupByProject(this.hist)
    if (this.proj !== ALL) return groups
    this.histOrder = orderProjects(groups, this.histOrder)
    return sortGroups(groups, this.histOrder)
  }

  /**
   * 列表里的一行。
   *
   * ⚠️ 外层是 `<div>` 而不是 `<button>`:那颗「关闭」是**并排的第二颗按钮**,而按钮不能套按钮
   * (HTML 会把内层甩到外面去,表现是"点标题也会关掉这一段")。整行可点这件事由里面那颗
   * `.crow__go` 撑满来实现。
   *
   * ⚠️ 「关闭」**藏在右边、要左滑才露出来**(2026-08-09 用户要的,iOS 列表的习惯)。它原来
   * 常驻在行右边,而"关掉这一段"和"点进这一段"只隔着几毫米 —— 单手滑列表时拇指擦过去就
   * 关掉了一段。手势那一层在 swipe-row.ts,这里只负责摆出它认的三个 data 属性;
   * `data-swipe-slide` 那层是跟手平移的,`data-swipe-act` 是被它盖住的动作区。
   */
  private rowHtml(s: Summary): string {
    const wait = this.waiting.has(s.id)
    return `<div class="crow${wait ? ' is-wait' : ''}" data-swipe>
      <div class="crow__slide" data-swipe-slide>
        <button class="crow__go" data-open="${esc(s.id)}">
          <div class="crow__h">
            ${wait ? '<span class="crow__wait" aria-label="她在等你答一句"></span>' : ''}
            <span class="crow__t">${esc(s.title)}</span>
            <span class="crow__at">${esc(relTime(s.at))}</span>
          </div>
          <div class="crow__s">${esc(s.preview || '还没聊过')}</div>
        </button>
      </div>
      <!-- 关掉这一段 = 电脑上关那个标签页。**不是删** —— 记录还在,「以前的对话」那一节
           里翻得到(所以这里刻意不做二次确认:滑开之后那一下已经是有意的了)。 -->
      <div class="crow__act" data-swipe-act>
        <button class="crow__x" data-close="${esc(s.id)}" aria-label="关掉这段对话">关闭</button>
      </div>
    </div>`
  }

  /**
   * 关掉一段(等同电脑上关标签页)。
   *
   * **先从屏幕上拿掉再发请求**:这一下在人眼里是"关掉",而一次往返几十毫秒里那一行还杵着
   * 会读成没生效、于是再点一次。失败就放回去并说出来 —— 静默回滚比不回滚更莫名其妙。
   */
  private async closeOne(id: string): Promise<void> {
    const before = this.list
    this.list = this.list.filter((s) => s.id !== id)
    this.waiting.delete(id)
    this.render()
    try {
      await this.conn()?.ask('chat.close', { id })
    } catch (e) {
      this.list = before
      this.err = `没关掉:${(e as Error).message}`
      this.render()
    }
  }

  /**
   * 从**外面**打开某一段(现在唯一的用处:点开推送通知,要落到那张卡上)。
   *
   * ⚠️ 已经开着同一段就**什么都不做** —— 否则会白跑一次 `chat.open`,而那一趟会重置滚动位置
   * 和刚画好的这一屏(点通知时那一段本来就常常正开着:她卡住的就是你刚在看的那段)。
   *
   * 打不开(这一段被别的设备关掉了、id 过期)时,`openOne` 会把原因写进 `this.err` 并画出来 ——
   * 刻意不静默:一条点了没反应的通知比一句"这段已经不在了"糟得多。
   */
  async openById(id: string): Promise<void> {
    if (!id || this.openedId() === id) return
    await this.openOne(id)
  }

  private async openOne(id: string, history = false): Promise<void> {
    // 记下列表停在哪儿 —— **在这儿记**,因为这一刻屏幕上还是列表(后面那句 await 一回来
    // 就要换成对话了)。新开一段(create → openOne)也走这条,所以那条路回来一样在原位。
    this.listScroll = this.host.scrollTop
    this.openIsHistory = history
    // 这一趟往返里属于**这一段**的事件先攒着(见 duringOpen / openingId)。
    // `histSeq` 归零:接缝属于上一段,留着会把新这一段的实时事件挡在门外。
    this.openingId = id
    this.duringOpen = []
    this.histSeq = -1
    try {
      // ⚠️ 这儿原来是 `this.conn()?.ask(…) as Opened` —— 那个 `as` 一口气抹掉了**两件**事:
      //    没连上时 `got` 其实是 `undefined`(靠下面 `got.seq` 抛出去再被 catch 接住,
      //    屏幕上是一句 "Cannot read properties of undefined"),以及回包里压根没有 `earlier`。
      const c = this.conn()
      if (!c) throw new Error('还没连上')
      const got = await c.ask(history ? 'chat.open-session' : 'chat.open', { id })
      const seq = typeof got.seq === 'number' ? got.seq : -1
      // 打底,再把这一趟里**比打底更新的**那几条重放回去。⚠️ 顺序不能反(先重放再赋值等于没打底),
      // 筛的判据必须是 `> seq` 而不是全部重放:序号不比它大的**已经在 got.lines 里**了。
      const replay = this.duringOpen.filter((x) => x.seq > seq)
      const lines = replay.reduce((acc, x) => pushEvent(acc, x.ev), got.lines)
      // `earlier` 是**本端的东西**,电脑那边不知道它 —— 每次打开都从空的开始
      // (往前翻是这一次浏览的事,不该跨着一次次打开攒下去)。
      this.open = { ...got, lines, earlier: [], seam: got.cursor ?? 0 }
      // 接缝 = 这份 `lines` 真正吃到的最大序号 = 回包那个 **和重放过的那几条**里最大的。
      // ⚠️ 只写 `seq` 是错的:重放上去的那几条序号更大,不算进来的话它们下一次还能过门再折一遍。
      this.histSeq = replay.reduce((m, x) => Math.max(m, x.seq), seq)
      this.err = ''
    } catch (e) {
      this.err = (e as Error).message
    } finally {
      this.duringOpen = null
      this.openingId = ''
    }
    this.render()
  }

  /** 这条 `runId` 的事件要不要给我 —— 已经开着的那一段,**外加正在打开的那一段**。 */
  wants(runId: string): boolean {
    return !!runId && (runId === this.open?.id || runId === this.openingId)
  }

  /**
   * 这一段此刻的档位;`null` = 这一层不给改。
   *
   * 三种情况都是 `null`:停在列表上(没有收件人)、打开的是**历史**那一段(只读,改了也没有
   * 会话可落)、以及电脑那头还是旧版本给不出 `options`(那时**不画**那颗胶囊 —— 画一颗永远
   * 显示默认档、点了还报错的键比没有它糟得多)。
   */
  options(): ChatOptions | null {
    if (!this.open || this.openIsHistory) return null
    return this.open.options ?? null
  }

  /**
   * 能选哪些模型。**只在第一次真要用时问一次**,之后走缓存。
   *
   * 取不到 / 电脑那边一段活会话都没有(回 null)⇒ 退回内置那份单子,而且**不缓存这次失败** ——
   * 下次点开面板再问一遍,那时可能就有活会话了。
   *
   * ⚠️ 2026-10-23:以前这里还并发问一条 `chat.default-model`,把「默认」那一行改写成
   *    「默认(Sonnet)」。那层合成整个删掉了(真单子一个字不改,见 `@shared/agent-choices`
   *    文件头),所以这条 op 在手机端不再有消费者 —— **协议那条 op 没删**(`chat.default-model`
   *    还在 remote.ts 上),只是这儿不问了。
   */
  async models(): Promise<ModelChoice[]> {
    if (this.modelList) return this.modelList
    const got = await (async (): Promise<ModelChoice[] | null> => {
      try {
        return ((await this.conn()?.ask('chat.models', {})) ?? null) as ModelChoice[] | null
      } catch {
        // 老版本的电脑不认这条 op —— 那就用内置的单子,不报错(它和真单子的差别只是订阅差异)。
        return null
      }
    })()
    const rows = modelRows(got)
    if (got && got.length) this.modelList = rows
    return rows
  }

  /**
   * 改这一段的档位。**先改屏上再发请求**(同 `closeOne` 那条):一次往返几十毫秒里胶囊
   * 还写着旧档会读成"点了没反应",于是人再点一次。失败就放回去 **并且说出来** ——
   * 静默回滚比不回滚更莫名其妙,而"我以为已经调到尽力了"正是这条链路上最坏的失效。
   *
   * ⚠️ 只发**这次改的那一样**:主进程那边缺席 = 别动它。
   */
  async setOptions(patch: Partial<ChatOptions>): Promise<void> {
    const o = this.open
    const before = o?.options
    if (!o || !before || this.openIsHistory) return
    o.options = { ...before, ...patch }
    try {
      await this.conn()?.ask('chat.set-options', { id: o.id, ...patch })
    } catch (e) {
      // 回来的时候可能已经翻页了 —— 那就只是别改回去,不往别的地方写字。
      if (this.open !== o) return
      o.options = before
      o.lines = [...o.lines, { who: 'note', text: `档位没改成:${(e as Error).message}` }]
      this.paintChat()
      throw e
    }
  }

  /**
   * 说一句(可以带图)。
   *
   * `imageIds` 是**已经传上去**的那几张的 content-id(见 attach.ts:字节走 `POST /img`,
   * 不进 WS)。⚠️ **只有图没有字也发得出去** —— 「就这张图,你看」是最常见的一句话。
   */
  async say(text: string, imageIds: string[] = []): Promise<void> {
    const t = text.trim()
    if ((!t && imageIds.length === 0) || this.sending) return
    this.sending = true
    try {
      // 历史是只读的 —— 在那儿说话就开一段新的,而不是往一段读不回去的记录里发。
      if (this.openIsHistory) {
        this.open = null
        this.openIsHistory = false
      }
      // 在列表上说一句(或打一句)= **开一段新的并把它发出去**。路上想起一件事时,那是
      // 唯一不用先想"点哪儿"的路径。
      if (!this.open) await this.create(t, imageIds)
      // 刻意不乐观上屏:main 的 `user` 事件回来时会画一条(远程发的没有 echoId),
      // 手机上一次往返几十毫秒,等它回来反而更准。
      else if (isQueued(await this.conn()?.ask('chat.send', { id: this.open.id, text: t, imageIds }))) {
        // ⚠️ **断线排队时那条广播不会来**,所以"等它回来"这条规矩在这一支里不成立 ——
        //    什么都不画的话,屏幕上就是"我打的那句凭空消失了",而那恰恰是发件箱要治的病。
        //
        //    画的是一条 **note、不是气泡**:气泡和已经发出去的那些长得一模一样,读作"发了"。
        //    而把原话**带在这句里**同时解决两件事:字还在屏幕上看得见,而且真发出去之后
        //    广播来的那条 `me` 气泡和它长得不一样 —— 不需要去重,也不会看成说了两遍。
        this.open.lines = [...this.open.lines, { who: 'note', text: `还没连上,这句留着了,连上就发:「${t}」` }]
        this.paintChat()
      }
    } catch (e) {
      if (this.open) {
        this.open.lines = [...this.open.lines, { who: 'note', text: `没送出去:${(e as Error).message}` }]
        this.paintChat()
      } else {
        this.err = (e as Error).message
        this.render()
      }
    }
    this.sending = false
  }

  /**
   * 新开一段。`first` 有值时顺手把它发出去(语音那条路);图跟着那一句一起走。
   *
   * `projectId` 是发送时那张单子上点的那个(main.ts 的 `openSendProj`);不给就走默认
   * (见 defaultProjectId —— 顶栏筛着谁就是谁)。
   */
  async create(first?: string, imageIds: string[] = [], projectId?: string): Promise<void> {
    const c = this.conn()
    if (!c) return
    const want = projectId ?? this.defaultProjectId()
    const arg = want ? { projectId: want } : {}
    const r = (await c.ask('chat.new', arg)) as { id: string; projectName: string } | undefined
    if (!r) return
    await this.openOne(r.id)
    if (this.open && this.open.lines.length === 0) {
      // 落在哪个项目里要**说出来** —— 「全部」时它由 main 兜底成日常工作台,不能悄悄发生。
      this.open.lines = [{ who: 'note', text: `新对话 · 在「${r.projectName}」里` }]
      this.paintChat()
    }
    // 只选了图、一个字没打也要发得出去 —— 那一句的正文是空的,但这一趟不是空的。
    if (first || imageIds.length) await c.ask('chat.send', { id: r.id, text: first ?? '', imageIds })
  }

  /**
   * 发件箱里那句话最后**没发出去** —— 说清楚(见 outbox.ts 的 `FlushResult.dropped`)。
   *
   * 两条落点,取决于那段对话此刻在不在眼前:
   *  · 正打开着 ⇒ 插进那段对话的时间线,紧跟在你说那句话的位置附近;
   *  · 没打开(常见:`failed` 的原因恰恰就是那段对话在电脑上被关了)⇒ 落到列表屏的横幅上。
   *    **不能悄悄丢** —— 屏幕上那条「还没连上,这句留着了」是个承诺,不兑现就得说。
   *
   * 原话带在这句里:没有它,人根本不知道是哪句话没发出去。
   */
  notSent(id: string, text: string, why: 'stale' | 'failed'): void {
    const tail = why === 'stale' ? '断得太久了,就没再发' : '电脑那边没收(那段对话可能已经关了)'
    const say = `这句没发出去 —— ${tail}:「${text}」`
    if (this.open && this.open.id === id) {
      this.open.lines = [...this.open.lines, { who: 'note', text: say }]
      this.paintChat()
      return
    }
    this.err = say
    if (!this.open) this.render()
  }

  private async stop(): Promise<void> {
    if (!this.open) return
    try {
      await this.conn()?.ask('chat.interrupt', { id: this.open.id })
    } catch {
      /* 停不下来就算了,下一条 busy 会纠正显示 */
    }
  }

  render(): void {
    const o = this.open
    this.onChrome({
      title: o ? o.title : '对话',
      back: !!o,
      // 项目切换器只在列表那一层出现(进了某一段之后,它属于哪个项目已经定了)。
      proj: o ? null : (this.projects.find((p) => p.id === this.proj)?.name ?? '全部')
    })
    if (o) return this.renderOne(o)
    // 回列表了 ⇒ 骨架作废(下面那句 innerHTML 会把它整个换掉)。不清的话,再点进同一段
    // 对话时 renderOne 会以为骨架还在,而 `#chat` 早就没了。
    this.shell = ''

    // 「全部」时一个项目一张卡(先后见 chat-order);选了具体项目就只有一张、也不贴标签 ——
    // 顶栏已经写着是哪个了。
    const groups = this.tabGroups()
    const rows = groups.reduce((n, g) => n + g.items.length, 0)

    this.host.innerHTML = `
      ${this.err ? `<div class="banner banner--bad">${esc(this.err)}</div>` : ''}
      ${this.listStale ? `<div class="banner banner--warn">还没连上 —— 这是${esc(ageText(this.listAt, Date.now()))}存在这台手机上的清单。</div>` : ''}
      <!-- ⚠️ 这一行右边原来有颗「＋ 新对话」(和它摊出来的那张「开在哪个项目」)——
           2026-08-10 用户拍板整个拆掉:开一段新的**只走底下那个输入框**。那颗键开出来的是
           一段空对话,手机上开完还得再打一次字;而"开在哪"这个问题输入框那条路照样会问
           (停在「全部」时按发送弹单子,见 main.ts 的 openSendProj)。
           (这段注释刻意不用反引号:它在一个模板字符串里。) -->
      <!-- 节头只有**一层**:「全部对话」/「以前的对话」。项目名不再是第二层节头(两层原来
           长得一模一样,2026-08-10 用户实测"大小基本一致"),它改成**贴在那张卡上的一枚
           标签**(.card__tag,见样式表)—— 这样这一屏的节头仍然和待办/秘书那两屏共用同一个
           .sec__head,不用为了分层把一级调重。
           (这段注释刻意不用反引号:它在一个模板字符串里。) -->
      <div class="sec__head"><span>全部对话</span></div>
      ${groups.map((g) => this.cardHtml(g, (s) => this.rowHtml(s))).join('')}
      ${rows === 0 && !this.err ? '<p class="empty">这个项目里还没有对话。<br />按住下面那颗球就能开一段。</p>' : ''}
      <div id="histsec">
        <div class="sec__head">
          <span>以前的对话</span>
          <button data-hist>${this.histOpen ? '收起' : '展开'}</button>
        </div>
        ${
          !this.histOpen
            ? ''
            : // ⚠️ `idle` 也走"正在翻" —— 它是**还没取过**,不是出错了。少了这一支的话,
              // 「展开」和"换项目"那一瞬(状态刚归零、请求还没发出)会渲染成一条红字
              // 「没读到以前的对话:idle」,把内部状态名当错误原文摆给用户看。
              this.histState === 'loading' || this.histState === 'idle'
              ? '<p class="empty">正在翻…电脑上的记录多的话要几秒。</p>'
              : this.histState !== 'done'
                ? // ⚠️ 读不到 ≠ 没有历史。说清是哪一种,并且给条重试的路。
                  `<div class="banner banner--bad">没读到以前的对话:${esc(this.histState)}<button data-hretry style="border:0;background:none;color:inherit;text-decoration:underline;margin-left:8px">再试一次</button></div>`
                : this.hist.length
                  ? `${this.histGroups()
                      .map((g) => this.cardHtml(g, (h) => this.histRowHtml(h)))
                      .join('')}
                      ${
                        // 拿满了就说明还有 —— 给条往下翻的路,而不是让人以为"就这些"。
                        !this.histDone && this.histLimit < 300
                          ? `<button class="btn btn--ghost" data-hmore>再翻 30 段</button>`
                          : `<p class="empty" style="padding:14px 0">${
                              this.histStuck
                                ? '没翻出更多 —— 电脑上的 Selena 可能还没重启(分页在它那边)。'
                                : this.hist.length >= 300
                                  ? '只翻这么多 —— 更早的在电脑上看。'
                                  : `就这 ${this.hist.length} 段了。`
                            }</p>`
                      }`
                  : '<p class="empty">没有以前的对话。</p>'
        }
      </div>`

    for (const el of Array.from(this.host.querySelectorAll('[data-close]'))) {
      el.addEventListener('click', () => void this.closeOne((el as HTMLElement).dataset.close!))
    }
    // 左滑露出「关闭」。**接线在这儿、状态每次重画都清**(见 swipe 那个字段上的注释)。
    this.swipe ??= wireSwipeRows(this.host)
    this.swipe.reset()
    this.host.querySelector('[data-hist]')?.addEventListener('click', () => {
      this.histOpen = !this.histOpen
      this.render()
      if (this.histOpen && this.histState === 'idle') void this.loadHistory()
    })
    this.host.querySelector('[data-hmore]')?.addEventListener('click', () => {
      this.histLimit = Math.min(300, this.histLimit + 30)
      void this.loadHistory()
    })
    this.host.querySelector('[data-hretry]')?.addEventListener('click', (e) => {
      e.stopPropagation()
      this.histState = 'idle'
      void this.loadHistory()
    })
    for (const el of Array.from(this.host.querySelectorAll('[data-hopen]'))) {
      el.addEventListener('click', () => void this.openOne((el as HTMLElement).dataset.hopen!, true))
    }
    for (const el of Array.from(this.host.querySelectorAll('[data-open]'))) {
      el.addEventListener('click', () => void this.openOne((el as HTMLElement).dataset.open!))
    }

    // 从某一段返回 ⇒ 回到点它时那个位置。**在这儿做而不是在 back() 里**:back() 要等一趟
    // 网络(refresh)才画得出列表,那时才有高度可滚 —— 早设一秒会被 innerHTML 抹掉。
    // 越界不用自己夹,浏览器会按新的 scrollHeight 收(列表变短时就停在能到的最底下)。
    if (this.restoreScroll !== null) {
      this.host.scrollTop = this.restoreScroll
      this.restoreScroll = null
    }
  }

  /**
   * 画一整段对话。
   *
   * ⚠️ **要说的话一律在对话下面,不在上面** —— 「停一下」那颗 2026-08-06 拍板时就是这条
   *    理由,2026-08-13 两条横幅跟着搬下来(用户实测原话:"提示放在最上面,打开是看不到了,
   *    得划了对话的最顶端才能看到")。
   *
   *    这一整块都在滚动区里,而**刚打开一段/她正在输出时,视口都是贴着底的**(下面第一行的
   *    `jumpToEnd`、`paintChat` 的 stick)。放最上面就等于:只有已经往回滚了一整屏的人才
   *    看得见 —— 而那恰恰是正安心读着内容的人;真要被拦住、被告知的那一个,眼睛就落在
   *    最后一句和输入框之间。放在末尾,它们一打开就在眼前。
   *
   *    三块都刻意**没做常驻 sticky**:这一屏是来**读**的,一条永远压着最后一行的横幅每翻
   *    一页都要绕过去一次,而这些话看一遍就够。真需要"永远在眼前"的那一份挂在输入框的
   *    占位符上(见 `composeHint`)。
   */
  private renderOne(o: Opened): void {
    // ⚠️ **壳只在真的换了一段对话时才重建**。以前是每次 render() 都把 host.innerHTML 整个
    //    换掉、`painted` 清零、`jumpToEnd = true` —— 于是任何一次 render() 都等于"跳到最新":
    //      · `refresh()`(切回这一屏、重连、下拉刷新)每次都会走到这儿;
    //      · `onEvent` 收到一条 `busy`(她开始/结束干活)也走这儿。
    //    人正往上翻着读历史,她一开口屏幕就被拽到底 —— 这是用户 2026-08-31 报的那件事里
    //    最狠的一条。现在同一段对话的重画走增量(paintEarlier / paintChat / paintTail),
    //    滚动位置由 paintChat 自己钉住。
    const shell = `${o.id} ${this.openIsHistory ? 'h' : ''}`
    if (this.shell !== shell) {
      this.shell = shell
      // 刚把**另一段**对话画出来 —— 这一次必须贴底(之后就交给"人在不在底部"那条判断)。
      this.jumpToEnd = true
      // ⚠️ 下面这一句会把 `#chat` 连同里面的行整个换掉 —— 对账的底稿必须跟着清零,
      //    否则新容器是空的、`painted` 却记着旧的一屏,`syncRows` 只会补个尾巴。
      this.painted = []
      this.host.innerHTML = `
        ${
          // 「再往前」那颗:在对话**上面**(顺着"往上就是更早"这条方向读),而且**在 #chat
          // 外面** —— 那个容器里每一个子元素都得是一行(syncRows 按"第 n 行 ↔ 第 n 个子元素"
          // 对齐,里面多一个节点后面就全错位了)。
          '<div id="earlier"></div>'
        }
        <div class="chat" id="chat"></div>
        ${
          // 三条尾巴(缺了一截 / 只读 / 停一下)都在这里面,由 paintTail 增量重画。
          // ⚠️ 同样**在 #chat 外面**,理由同上。
          '<div id="tail"></div>'
        }`
    }
    this.paintEarlier()
    // 尾巴排在 paintChat **前面**:它的高度变化(那颗「停一下」来去 ~44px)要算进
    // paintChat 那一问"人是不是在看底部"里,不然贴着底的人会被这 44px 挤成"不在底部"。
    this.paintTail(o)
    this.paintChat()
  }

  /**
   * 对话下面那三条(缺了一截 / 这是只读的 / 停一下)。**独立增量重画**,理由同 paintEarlier:
   * 一个字节没变就别碰 DOM,而监听只在真的换了节点时挂(节点没换却又挂一遍 = 点一次办两次)。
   *
   * ⚠️ 三块都在对话**下面**(2026-08-06 用户拍板,2026-08-13 两条横幅跟着搬下来)。这一整块
   *    都在滚动区里,而刚打开一段/她正在输出时视口是贴着底的 —— 放最上面就等于:只有已经
   *    往回滚了一整屏的人才看得见,而那恰恰是正安心读着内容的人;真要被拦住、被告知的那一个,
   *    眼睛就落在最后一句和输入框之间。「停一下」尤其:想停的时候恰恰是最急的时候。
   *    三块都刻意**没做常驻 sticky**:这一屏是来读的,一条永远压着最后一行的横幅每翻一页
   *    都要绕过去一次。真需要"永远在眼前"的那一份挂在输入框的占位符上(见 composeHint)。
   */
  private paintTail(o: Opened): void {
    const box = this.host.querySelector('#tail') as HTMLElement | null
    if (!box) return
    const next =
      (o.gap ? '<div class="banner banner--warn">有一小段实时内容没能补上,完整的在电脑上。</div>' : '') +
      (this.openIsHistory
        ? '<div class="banner banner--warn">这是以前的对话,只能看。在这儿说话会另开一段新的(接不上上文);要接着这段聊,回电脑上点「继续」。</div>'
        : '') +
      (o.busy ? '<div class="sec__head"><span></span><button data-stop style="color:var(--bad)">停一下</button></div>' : '')
    if (box.innerHTML === next) return
    box.innerHTML = next
    box.querySelector('[data-stop]')?.addEventListener('click', () => void this.stop())
  }

  /**
   * 屏幕上这一段对话的全部行 = **翻出来的更早那些 + 活跃那些**。
   *
   * 中间那条「缺了一截」是**一个 Line**,不是额外插进 DOM 的节点 —— 容器里"一行一个子元素"
   * 那条对齐是 `syncRows` 和 `rowIndex` 共同的地基(复制键取原文靠的就是它)。
   */
  private allLines(o: Opened): Line[] {
    if (!o.earlier.length) return o.lines
    const seam: Line[] = o.earlierGap
      ? [{ who: 'meta', text: '中间有一段没显示 —— 你翻历史的时候她又说了些话。完整的在电脑上。' }]
      : []
    return [...o.earlier, ...seam, ...o.lines]
  }

  /**
   * 「再往前」那一小块。**独立重画**,不跟着 `paintChat` 走 —— 它每个 token 调一次,而这颗
   * 按钮跟着重建的话,手指按下到抬起之间那个节点已经被换掉了(`click` 要求按下和抬起落在
   * 同一个元素上),于是「点了没反应」。同 butler-view 那颗「停一下」。
   */
  private paintEarlier(): void {
    const box = this.host.querySelector('#earlier') as HTMLElement | null
    const o = this.open
    if (!box || !o) return
    const more = (o.cursor ?? 0) > 0
    const html = o.loadingEarlier
      ? '<div class="earlier__note">正在翻…</div>'
      : more
        ? `<button class="earlier__btn" type="button" data-earlier>再往前 ${MORE_PAGE} 条</button>`
        : // 翻到头了**说出来**:没有任何提示的话,"前面没有了"和"这功能坏了"长得一样。
          o.earlier.length
          ? '<div class="earlier__note">这段对话从这儿开始</div>'
          : ''
    const err = o.earlierErr ? `<div class="earlier__err">没翻成:${esc(o.earlierErr)}</div>` : ''
    const next = html + err
    // 一个字节都没变就别碰 DOM —— 这一块也在每次 render 里过一遍。
    // ⚠️ 监听**只在真的换了节点时挂**:节点没换却又挂一遍,就是同一下点击办两次
    //    (点一次翻两页,而第二页会拿着已经变了的游标去要)。
    if (box.innerHTML === next) return
    box.innerHTML = next
    box.querySelector('[data-earlier]')?.addEventListener('click', () => void this.loadEarlier())
  }

  /**
   * 往前翻一页。
   *
   * ⚠️ 翻回来的行**放进 `o.earlier`,不并进 `o.lines`** —— 后者每收一条实时事件都会被
   *    `pushEvent` 砍回 `MAX_LINES`(砍最老的),并进去的话她说两句就把你刚翻出来的又砍没了。
   */
  private async loadEarlier(): Promise<void> {
    const o = this.open
    const c = this.conn()
    if (!o || !c || o.loadingEarlier || !(o.cursor ?? 0)) return
    o.loadingEarlier = true
    o.earlierErr = ''
    this.paintEarlier()
    try {
      const got = await c.ask('chat.earlier', { id: o.id, cursor: o.cursor, history: this.openIsHistory })
      // 还在看同一段吗 —— 这一趟网络期间人可能已经返回列表、或点进了别的对话。
      if (this.open !== o) return
      o.earlier = [...got.lines, ...o.earlier]
      o.cursor = got.cursor
    } catch (e) {
      if (this.open !== o) return
      o.earlierErr = (e as Error).message
    }
    // ⚠️ **看着的那一行不能动**。往上插了几百行之后,同一个 `scrollTop` 指向的已经是别的
    //    地方了 —— 不补这一下,点完那颗按钮屏幕会"啪"地跳到几百行之前(而人正想接着往上读)。
    //
    // 基准是**原来最上面那一行自己的位置**,不是容器高度差:高度差算不进「再往前」那一块
    // 自己的变化(那颗按钮换成一行小字就矮了 300px,实测),于是补偿会多补出那么多 ——
    // 而屏幕上的表现恰恰就是"跳了 300px"。盯着一个真实的节点问它挪了多远,才是"眼睛看到的"
    // 那个量。老节点没被重建是 `syncRows` 那条头部插入的快路径保证的(它也正是为此而写)。
    const pane = this.host.closest('.pane') as HTMLElement | null
    const box = this.host.querySelector('#chat') as HTMLElement | null
    const anchor = box?.firstElementChild as HTMLElement | null
    const top0 = anchor?.getBoundingClientRect().top ?? 0
    const high0 = pane?.scrollHeight ?? 0
    o.loadingEarlier = false
    this.paintEarlier()
    this.paintChat()
    if (!pane) return
    // ⚠️ 2026-08-31 起 `paintChat` 自己也钉住了视口顶边那一行(见它里面的 holdRow/releaseRow),
    //    所以走快路径时这一下通常已经是 0 —— 留着不是冗余:它盯的是**原来最上面那一行**,
    //    而那一行常常在视口上方(往上翻着读的人),两者管的不是同一格。
    // 走了慢路径(整段重建,比如翻页那一趟里她又说了话)时锚点已经不在了 —— 退回按高度差补,
    // 那时补得不完美,但绝不能不补。
    pane.scrollTop += anchor?.isConnected
      ? anchor.getBoundingClientRect().top - top0
      : pane.scrollHeight - high0
  }

  /**
   * 只重画对话那一块 —— 流式每个 token 都会调它,重画整屏会把输入框里的字和光标弄丢。
   *
   * 而这一块内部**也是增量的**(`syncRows`):代价只跟"这一帧变了几行"有关,不跟这段对话有
   * 多长有关。那正是 `MAX_LINES` 能从 200 抬上来的前提 —— 在那之前,每个 token 都要把整段
   * 对话的 DOM 拆了重建一遍。
   */
  private paintChat(): void {
    const box = this.host.querySelector('#chat') as HTMLElement | null
    if (!box || !this.open) return
    const pane = this.host.closest('.pane') as HTMLElement | null
    // ⚠️ **重画之前**先问"人是不是在看底部" —— 重画之后 scrollHeight 已经变了,那时再问
    //    就永远是"不在底部"。
    const stick = this.jumpToEnd || !pane || nearBottom(pane)
    const html = this.allLines(this.open).map(msgHtml)
    // ⚠️ 不贴底 ⇒ **钉住眼睛盯着的那一行**。不钉的话,人往上翻着读历史时每来一条实时事件
    //    屏幕都会自己挪一点(用户 2026-08-31 报的「被往下拉一些」)。两个来源:
    //      ① `lines` 满了 `MAX_LINES`(800)之后,每来一行就砍掉最老的一行 —— syncRows 把
    //         开头那几个节点删掉,底下整段往上平移,同一个 scrollTop 指的就不是同一处了;
    //      ② 尾巴那几行重建时先短后长(markdown/图片各有各的时机)。
    //    这和 `loadEarlier` 里那一下补偿是同一件事、同一个理由,只是那儿补的是往前翻。
    const before = this.painted
    const held = !stick && pane ? holdRow(box, pane) : null
    const fresh = syncRows(box, html, this.painted)
    this.painted = html
    // 落位**紧跟着 syncRows**:再往后就轮到 hydrate 那几趟异步的了,而这一下要的是同一帧里
    // 的"刚才/现在"两个 rect。
    if (held && pane) releaseRow(box, pane, held, before, html)
    // 取图是异步的、渲染是同步的 —— 先画占位,取回来再换上,不让整段对话等着图。
    // **只喂新插进来的那几行**:老行上的图早就换好了,再扫一遍纯属白干(而这是每 token 一次)。
    for (const el of fresh) hydrateImages(el)
    // ```mermaid → 图。同样只喂新行,而且流式那条消息里的**不画**(判据在 hydrateMermaid
    // 里:`.is-run` 一律跳过)—— 半截的图每帧换一次节点,还得在流式中途去拉那 1.1MB 的包。
    for (const el of fresh) void hydrateMermaid(el, () => el.isConnected)
    // 正文里的文件名能不能点,要看这一屏上画出了哪些文件行 —— 所以在**重画之后**现算,
    // 而且**要看整屏**:她这一句里提到的文件,那张工具卡可能在几十行之前。
    if (fresh.length) hydrateMentions(box, this.open.id)
    wireToolToggles(box)
    // 取原文走**函数**而不是把 lines 抓进闭包:那个数组每个 token 都是新的一份。
    // ⚠️ 数的是**屏幕上那份**(翻出来的更早那些也在里面),不是 `o.lines` —— 用后者的话,
    //    往前翻过之后每一颗复制键都会偏移整整 `earlier.length` 行。
    wireCopy(box, (btn) => (this.open ? this.allLines(this.open)[rowIndex(box, btn)]?.text : undefined))
    // 贴底**只在本来就贴着底时才做**。她一边输出一边把屏幕拽到底,人就没法往上翻历史
    // (用户实测:"看历史信息时会受到影响")。`jumpToEnd` 是刚打开这一段时的那一次例外 ——
    // 打开一段对话看的当然是最新那句。
    if (pane && stick) pane.scrollTop = pane.scrollHeight
    this.jumpToEnd = false
  }
}
