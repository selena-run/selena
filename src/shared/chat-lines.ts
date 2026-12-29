// 手机上一段对话长什么样。
//
// **冷底稿(磁盘上的 `tabs[].log`)和实时事件走同一套转换** —— 两处各写一遍的话,同一轮对话
// 在"刚发生"和"重启后"会显示成两个样子,而没人说得清哪个对。这个文件是那唯一一套。
//
// 行的种类:我说的 / 她说的 / 一行状态 / **一张工具卡**。
//
// ⚠️ **「工具卡一概不上」那条已被用户推翻(2026-08-05)**:原话是"我希望可以看到操作详情,
//    比如 bash 命令、修改的文件等详情。展示效果与电脑端一致,节点之间有连接线"。所以这里
//    现在给出**结构化的**工具行(命令 / 改了哪个文件 / 输出),由手机端画成带连接线的时间线,
//    和桌面 `.tl` 那套读法一致。2026-08-05 又按用户要求补齐了**思考 / 清单快照 / 一轮结束 /
//    恢复点 / 换模型 / 整理上下文** —— 电脑端时间线上有的,手机端现在都有。
//    **仍然不上**的只剩 token 计数:它不回答"她刚对我的代码做了什么"。
//
// 纯层:不 import electron / DOM,主进程和手机都用它。

// 只借它的 `kind` 联合类型做穷尽性检查(`pushEvent` 的 P1-3 改造),不引入任何运行时依赖——
// `import type` 在编译产物里整条擦掉,不违反上面那条"纯层"的红线。
import type { AgentEvent } from './agent-events'
import { bgNotePhoneLine, coerceBgNotes } from './bg-note'
import { diffLines } from './diff-lines'

/** 一张工具卡上要显示的东西 —— 只留手机上真读得过来的那几样。 */
export interface ToolLine {
  /** `toolUseId`。done 事件靠它找回 start 那一行(而不是"往回猜最后一条")。 */
  id: string
  /** 原始工具名(Bash / Edit / mcp__…)。专家眼里这一列才是真相。 */
  name: string
  /** 人话的那句(main 给的 `label`)。 */
  label: string
  /** 模型自己那句一行描述(Bash/Task 的 `description`)。 */
  brief?: string
  /** 入参摘要(Read → "App.tsx (lines 12-40)")。 */
  argSummary?: string
  /** Bash 的命令原文。**这是用户点名要的东西**,所以单独一列,不混进 argSummary。 */
  command?: string
  /**
   * 她碰过哪些文件 —— 改的(Edit/Write/MultiEdit)**和读的**(Read)。
   *
   * ⚠️ 这一列不只是展示:手机端把每一条画成一个 `data-file` 按钮,点开就能看正文
   * (file-view.ts)。而「手机能打开的恰好是这里画得出来的」这条不变式,是靠主进程
   * 那份授权集合(session-files.ts)兜住的 —— 它同时收 `change.filePath` 和
   * `fileRef.filePath`。**少收一边,那一边的文件就是"看得见点不开"**。
   *
   * `startLine`/`endLine` 只有 Read 带(1-based 闭区间)。有文件行时手机不再印
   * argSummary(那句就是文件名,会重复),所以「读了哪一段」得由它们说。
   */
  files?: Array<{ path: string; created?: boolean; hunks?: number; startLine?: number; endLine?: number }>
  /**
   * 这次改动的真 diff —— 行首一个字符标角色:` `(上下文)/`-`(删)/`+`(加)/
   * `@`(折叠提示,或者多个 hunk 之间的分隔)。算法见 `diffFromHunks`,和桌面红绿卡
   * (`diffLines`,本文件同目录的 `diff-lines.ts`)同一套真 LCS,不是"旧的全标 -、
   * 新的全标 +"那种一眼就能戳破的假 diff。
   */
  diff?: string
  /**
   * "查看完整 diff" 那张上滑面板用的 —— 和 `diff`(时间线预览:按 hunk 分别跑、留 2 行
   * 上下文、折叠 ≥7 行未变段)**不是同一份数据**。这里照抄桌面端 `buildToolDetail`
   * (`chat-views.tsx`)的做法:把所有 hunk 的 oldText/newText 各自拼成一整段「改之前」
   * 「改之后」,一次性跑同一套 `diffLines`,但不裁上下文、不折叠未变段 —— 桌面端那边
   * 接的是 Monaco(整份文件逐行对比),这里给不了整份文件,但至少做到"hunk 覆盖到的
   * 范围里,一行都不少、一行都不折"。行首前缀和 `diff` 同一套。
   */
  diffFull?: string
  /**
   * `diff`/`diffFull` 是算出来的字符串 —— 这份才是原文(每个 hunk 的 oldText/newText)。
   *
   * ⚠️ **落盘这份,不是只落算出来的字符串**(2026-10-18,docs 里那次"桌面 +174 行、iOS 还有
   * N 行"排查的根因修复):`coerceTool`(`line-log.ts`)每次从磁盘读回来都拿这份原文重新跑
   * `diffFromHunks`/`diffFullFromHunks` —— 哪天这两个函数本身被修对了,**已经落盘的历史对话
   * 重启一次就跟着治好**,不用专门写一次性迁移脚本。只存最终字符串的话,字符串在"算的那一刻"
   * 就被永久冻结:即便后来代码修对了、应用也重启了,这张卡还是显示旧 bug 算出来的那个数,
   * 因为没人会在历史行上重新跑一遍算法。
   *
   * 没有原文的旧日志(这次改动之前写的)读回来这个字段是 undefined —— 退回去读盘上冻结的
   * `diff`/`diffFull` 字符串,没法追溯修复,这是能接受的代价(原文从一开始就没存过)。
   */
  rawHunks?: Array<{ oldText: string; newText: string }>
  /** 工具结果(Bash/MCP 的输出;出错时一定有)。 */
  output?: string
  isError?: boolean
  /** 还在跑 —— 点要脉冲。 */
  running?: boolean
}

/** 清单里的一条(TodoWrite 的快照)。只留手机上读得过来的两样。 */
export interface TodoLine {
  text: string
  /** `pending` | `in_progress` | `completed`(照 SDK 的原值,渲染层自己映射成符号)。 */
  status: string
}

export interface Line {
  /**
   * 节点种类。⚠️ **和电脑端时间线一一对应**(2026-08-05 用户要求"电脑端有的手机端也要有"):
   * `her`=她说的、`tool`=工具卡、`think`=思考、`todos`=清单快照、`result`=一轮结束、
   * `note`=状态行、`meta`=恢复点/换模型/整理上下文这类元信息、`me`=你说的(不进时间线)。
   * **仍然不上**的只有 token 计数(它不回答"她做了什么")。
   */
  who: 'me' | 'her' | 'note' | 'tool' | 'think' | 'todos' | 'result' | 'meta'
  text: string
  /** 流式中的那一条,还会长(定稿后清掉)。 */
  live?: boolean
  /**
   * `who === 'her'` 时:**这段话只有屏幕上有,模型那头没有**(电脑端 ChatItem 上的
   * `orphaned`,那里有完整由来)。一轮断在半路时权威版本永远不来,那段正文进不了 jsonl ——
   * 而下一轮的上下文正是从 jsonl 重建的。
   *
   * 两条来源都得标,否则同一段话在两块屏上说法不一样:冷底稿从 `orphaned` 读;实时这一路
   * 靠 notice 封口那一下认出来(没等到 `assistant-text` 就被封口 = 权威版本没来,判据和
   * 电脑端 `sealItem` 是同一个)。
   */
  orphan?: boolean
  /**
   * 这一条带的图(content-id)。
   *
   * 冷底稿从 `imageData[].id` 来;实时事件从 `imageIds` 来(2026-08-05 补的 —— 在那之前
   * 事件里只有**张数**,所以刚发出去的那张只能显示成「🖼 N 张图」,用户报的"手机上看不到图"
   * 有一半是这个)。两条路都拿不到 id 时才退回张数那句话。
   */
  images?: string[]
  /** `who === 'tool'` 时的正主。 */
  tool?: ToolLine
  /** `who === 'todos'` 时的清单快照。 */
  todos?: TodoLine[]
  /** `who === 'result'` 时:这一轮成没成(决定那颗点是绿还是红)。 */
  ok?: boolean
  /**
   * `who === 'meta'` 时:这一条是**会话分隔线**,以及分的是哪一种(`new` = 上面那些话她
   * 已经不记得了 / `resumed` = 这一段接着上面继续)。
   *
   * ⚠️ 判据必须是这个字段,**不能按 text 认**:文案改一个字,分隔线就在所有已经落盘的历史里
   * 悄悄退化成一行普通状态字,而没有任何地方会报错。
   */
  boundary?: 'new' | 'resumed'
  /**
   * `who === 'note'` 时:那句话背后的**机器原文**(notice 事件的 `detail` —— CLI 的原始报错、
   * stderr 尾巴、重试计数之类)。
   *
   * 2026-11-24 用户要的:出口网络被拦(HTTP 403)在手机上只显示成一句「请求本身被判成不合法 ……
   * 通常是 Selena 这边的 bug」,而把真相说清楚的那句英文原文只在电脑端的「详情」里。
   * ⚠️ 和电脑端不同,这里**随手机行一起落盘**:手机上的报错多半不是当场看的,不落盘的话
   *    重开这个会话详情就没了,等于没给。封顶见 `MAX_OUT`。
   */
  detail?: string
}

/**
 * 一行最多留这么多字。
 *
 * ⚠️ 这个数原来是 **4000**,理由写的是"手机上再长也读不完" —— 但它撞上的不是"读不完的废话",
 * 是**一条正常长度的回复**。用户 2026-10-22 报的那条:电脑上完整,手机上表格最后一行断在
 * `` `qui ``(一个没闭合的行内代码)、表格后面三段全没了。切点就是这儿的第 4000 个码元。
 *
 * 这个数现在是量出来的:扫本机 640 段会话里的 4961 条助手回复,p99 = 2283 字、
 * **最长 4800 字**,>8000 的一条都没有。16000 留了三倍余量,而代价近似为零 ——
 * 这是上限不是预分配,真实长度才占内存/带宽(p50 只有 91 字)。
 *
 * 真要再撞上,下面的 `CLIPPED_TAIL` 保证它**说得出来**:静默丢内容才是上一版真正的问题
 * (用户看到的是"表格坏了",不是"内容被截了")。
 */
export const MAX_LINE = 16000

/**
 * 撞上 `MAX_LINE` 时接在末尾的交代 —— 和 diff 那条「@⋯ 还有改动没显示完」同一个脾气。
 *
 * ⚠️ 必须对**反复追加幂等**:`assistant-delta` 每来一个 token 都会把整行重拼一遍,
 * 一旦超限,`open.text` 末尾已经带着这句了。`clipBody` 是先切到 `MAX_LINE - 这句的长度`
 * 再接 —— 上一轮那句的起点正好落在切点上,于是被切掉、再原样补回来,不会越堆越多。
 * (语料里 `clip:续写也要封顶` 那条钉的就是这件事。)
 */
export const CLIPPED_TAIL = '\n\n⋯ 这条太长,手机这儿截断了 —— 到电脑上看完整的'
/**
 * 一段对话最多留这么多行。超了砍最老的。
 *
 * 这个数是**两头夹出来的**:
 *  - 上头是过网络的那一下。实测(2026-08-13,拿本机最长那段 4300 条的对话量的)每行序列化
 *    之后约 380 字节 —— 800 行 ≈ 300KB。这条路是 WS 出站,不过 `MAX_WS_FRAME` 那道闸
 *    (那是服务端**收**手机帧的上限,见 phone-server 的 maxPayload),所以 256KB 不是墙;
 *    但再往上就该做游标分页了,一次几 MB 没有意义。
 *  - 下头是手机画得动多少。⚠️ 原来是 **200**,理由写的是"手机上翻不动更多" —— 真正的原因
 *    其实在渲染:那时 `paintChat` 是**每个 token** `innerHTML = lines.map(msgHtml)`,
 *    200 行已经是每秒钟拆建上千个节点。2026-08-13 那一版改成了增量对账(`syncRows`),
 *    重画的代价只跟"这一帧变了几行"有关,才腾出空间把这个数抬上来。
 *    **别在没有 syncRows 的地方照抄这个数。**
 *
 * 用户 2026-08-13 报的是"PWA 上翻不到出问题时的记录":一段 4300 条的对话只给最后 200 条
 * (4.7%)。800 条仍然只是一小截 —— 真要翻到几千条之前,得给 `chat.open` 加游标分页。
 */
export const MAX_LINES = 800

/**
 * 取前 `n` 个 UTF-16 码元,但**不把代理对切成两半**(切在中间就少给那半个字)。
 *
 * ⚠️ 本文件所有封顶都必须走它,不能裸 `slice(0, n)`:emoji 是代理对,正好切在中间会留下
 *    一个孤立的高位代理项,`JSON.stringify` 把它写成 `"\ud83d"`,而 iOS 的 `JSONDecoder`
 *    遇到不配对的代理项**整个回包**都解不开(DecodingError.dataCorrupted —— 界面上是
 *    "The data couldn't be read because it isn't in the correct format")。2026-12-20 用户截图:
 *    一张工具卡的 `output` 在第 800 个码元切开了一个 emoji,翻页翻到那一页就永远翻不过去。
 */
export function cutUnits(s: string, n: number): string {
  if (s.length <= n) return s
  const t = s.slice(0, n)
  const last = t.charCodeAt(t.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? t.slice(0, -1) : t
}

/** 短字段(工具名、标签、id …)的封顶 —— 这些超不了 `MAX_LINE`,封顶纯粹是防御,不加交代。 */
const clip = (s: unknown): string => (typeof s === 'string' ? cutUnits(s, MAX_LINE) : '')

/**
 * **给人读的整段正文**的封顶 —— 用户正文、她的回复、笔记、收尾摘要都走这个。
 * 和 `clip` 的差别只有一处:切了就说一声(见 `CLIPPED_TAIL`)。
 */
const clipBody = (s: unknown): string => {
  const t = typeof s === 'string' ? s : ''
  return t.length <= MAX_LINE ? t : cutUnits(t, MAX_LINE - CLIPPED_TAIL.length) + CLIPPED_TAIL
}

/** 工具卡上每一段的上限。手机上再多也读不完,而每条都要过网络。 */
const MAX_CMD = 600
const MAX_OUT = 800
/** diff 最多摊这么多行 —— 够装下绝大多数真实改动;再大的那种(整段重写)本来就该回电脑上看。 */
const MAX_DIFF_ROWS = 200
/** 单行最多这么多字符 —— 防一行压缩代码把体积顶爆。 */
const MAX_DIFF_ROW_CHARS = 240

const clipTo = (s: unknown, n: number): string => (typeof s === 'string' ? cutUnits(s, n) : '')

/** 状态行。实时(notice 事件)和冷底稿(notice ChatItem)共用 —— 两条路各写一遍,`detail`
 *  迟早只在其中一条上有。空白的 detail 不带(agent-events 上那条纪律:点开什么都没有的详情
 *  比没有更糟)。 */
function noteLine(text: unknown, detail: unknown): Line {
  const d = clipTo(detail, MAX_OUT).trim()
  return { who: 'note', text: clipBody(text), ...(d ? { detail: d } : {}) }
}

const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x).slice(0, 12) : []

/**
 * `{oldText,newText}` 那串 hunk → 一段真 diff(行首前缀见 `ToolLine.diff` 的注释)。
 *
 * ⚠️ 这里**曾经**是"旧的全标 `-`、新的全标 `+`"外加"只取前 3 个 hunk、最多 10 行" ——
 * 两条都在制造"看着不完整":前者是假 diff(`diff-lines.ts` 文件头记录过同一个坑在桌面端
 * 踩出来的事故:中间插 3 行,预览画出 6 行红 + 9 行绿,那 6 行根本没动),后者是真的被砍了。
 * 现在复用桌面红绿卡同一套 `diffLines`(真 LCS + 折叠未变段),封顶也挪到这儿一次算总账
 * (200 行/每行 240 字)而不是按 hunk 数砍 —— 时间线上那张卡自己会再裁一轮摘要
 * (`ChatCell.tool` 的 `DiffRowsView`)。超过这个封顶的部分显式说清楚省了多少,不悄悄截断。
 *
 * ⚠️ **这份是预览,不是"查看完整 diff"用的那份**。2026-10-18 之前上滑面板点开画的也是
 * 这同一个字段(只是没再截一轮)——用户指出那不是真正的完整 diff,"整像是桌面端会话里的
 * 预览 diff"。现在"查看完整 diff"改走下面的 `diffFullFromHunks`(`ToolLine.diffFull`):
 * 不折叠未变段、不限 2 行上下文,照抄桌面端 `buildToolDetail` 的拼接方式。
 */
export function diffFromHunks(raw: unknown): string {
  if (!Array.isArray(raw)) return ''
  const out: string[] = []
  let truncated = false
  for (const h of raw) {
    if (truncated) break
    if (!h || typeof h !== 'object') continue
    const o = h as Record<string, unknown>
    const oldText = typeof o['oldText'] === 'string' ? o['oldText'] : ''
    const newText = typeof o['newText'] === 'string' ? o['newText'] : ''
    const { rows } = diffLines(oldText, newText)
    if (!rows.length) continue
    if (out.length) {
      if (out.length >= MAX_DIFF_ROWS) {
        truncated = true
        break
      }
      out.push('@⋯') // 多个 hunk 之间的分隔(比如 MultiEdit 改了文件里不相邻的几处)。
    }
    for (const r of rows) {
      if (out.length >= MAX_DIFF_ROWS) {
        truncated = true
        break
      }
      const mark = r.t === 'add' ? '+' : r.t === 'del' ? '-' : r.t === 'gap' ? '@' : ' '
      out.push(mark + cutUnits(r.text, MAX_DIFF_ROW_CHARS))
    }
  }
  if (truncated) out.push('@⋯ 还有改动没显示完,到电脑上看完整 diff')
  return out.join('\n')
}

/** "查看完整 diff" 的上限 —— 比预览宽得多,真撞到说明是整文件重写那个量级。 */
const MAX_DIFF_FULL_ROWS = 4000
const MAX_DIFF_FULL_ROW_CHARS = 2000

/**
 * 同一批 hunk → `ToolLine.diffFull`。
 *
 * 和 `diffFromHunks`(按 hunk 分别跑、留 2 行上下文、折叠 ≥7 行未变段,给时间线预览和
 * 上滑面板**曾经**共用)不是一回事 —— 这里照抄桌面端 `buildToolDetail`
 * (`chat-views.tsx`,Monaco 详情弹窗那条路)的做法:把所有 hunk 的 oldText/newText
 * 分别拼成一整段「改之前」「改之后」,一次性跑 `diffLines`,`context: Infinity` 保留
 * 全部未变的行、`fold: false` 不折叠。"查看完整 diff" 用这份,不再用 `diffFromHunks`
 * 那份折叠+封顶过的预览数据 —— 否则"点开看完整"只是一句空话(2026-10-18 用户报的:
 * 点开看到的还是预览那套折叠规则)。
 */
export function diffFullFromHunks(raw: unknown): string {
  if (!Array.isArray(raw)) return ''
  const olds: string[] = []
  const news: string[] = []
  for (const h of raw) {
    if (!h || typeof h !== 'object') continue
    const o = h as Record<string, unknown>
    olds.push(typeof o['oldText'] === 'string' ? o['oldText'] : '')
    news.push(typeof o['newText'] === 'string' ? o['newText'] : '')
  }
  if (!olds.length) return ''
  const { rows } = diffLines(olds.join('\n'), news.join('\n'), { context: Infinity, fold: false })
  const out: string[] = []
  let truncated = false
  for (const r of rows) {
    if (out.length >= MAX_DIFF_FULL_ROWS) {
      truncated = true
      break
    }
    const mark = r.t === 'add' ? '+' : r.t === 'del' ? '-' : r.t === 'gap' ? '@' : ' '
    out.push(mark + cutUnits(r.text, MAX_DIFF_FULL_ROW_CHARS))
  }
  if (truncated) out.push('@⋯ 还有改动没显示完,到电脑上看完整 diff')
  return out.join('\n')
}

/**
 * 清单最多带这么多条 —— **纯防御**(和 MAX_LINES 一个性质),不是"手机上显示几条"。
 *
 * ⚠️ 这里原来是 8,理由写的是"手机上再多也读不完"。那是错的:砍掉的不只是看不完的那几行,
 *    连**总数**一起砍了 —— 渲染层的 `done/total` 是在截断后的数组上算的,于是一份
 *    22 条做完 21 条的清单在手机上印成「8/8」(用户 2026-08-13 报的:电脑端 21/22,
 *    PWA 8/8)。一个骗人的进度比一份长清单坏得多。
 *    读不完是**显示**的问题,交给手机端折叠(chat-view.ts 的 todosHtml:摊前 8 条,
 *    剩下的点一下看全);数据这一层给全的。
 */
const MAX_TODOS = 200

/** 未知形状一律扔掉(盘上/网络上的东西都不可信)。 */
function todoList(raw: unknown): TodoLine[] {
  if (!Array.isArray(raw)) return []
  const out: TodoLine[] = []
  for (const t of raw) {
    if (out.length >= MAX_TODOS) break
    if (!t || typeof t !== 'object') continue
    const o = t as Record<string, unknown>
    const text = clipTo(o['content'] ?? o['text'] ?? o['activeForm'], 120)
    if (text) out.push({ text, status: clipTo(o['status'], 20) })
  }
  return out
}

/** `change.hunks` 的原始形状 → 校验过的 `{oldText,newText}[]`,空/野数据一律 `[]`。 */
function rawHunksOf(raw: unknown): Array<{ oldText: string; newText: string }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ oldText: string; newText: string }> = []
  for (const h of raw) {
    if (!h || typeof h !== 'object') continue
    const o = h as Record<string, unknown>
    out.push({
      oldText: typeof o['oldText'] === 'string' ? o['oldText'] : '',
      newText: typeof o['newText'] === 'string' ? o['newText'] : ''
    })
  }
  return out
}

/** 一条 `tool` 事件(status=start)→ 工具卡。冷底稿那一支的形状略有不同,单独一个函数。 */
function toolFromEvent(id: string, ev: Record<string, unknown>): ToolLine {
  const name = clip(ev['tool'])
  const change = ev['change'] as Record<string, unknown> | undefined
  // 两个字段各管一半的工具:`change` 是改过的(Edit/Write/MultiEdit),`fileRef` 是读过的
  // (Read)。**两边都要认** —— 只认 change 的后果不是少画一行字,而是 Read 那张卡上
  // 压根没有可点的把手,于是"她读的那个文件"在手机上永远打不开(授权层早就放行了,
  // 见 session-files.ts;缺的只是这一行)。
  const ref = ev['fileRef'] as Record<string, unknown> | undefined
  const changed = change && typeof change['filePath'] === 'string' ? change['filePath'] : ''
  const read = !changed && ref && typeof ref['filePath'] === 'string' ? ref['filePath'] : ''
  const path = changed || read
  const num = (k: string): number | undefined => (read && typeof ref?.[k] === 'number' ? (ref[k] as number) : undefined)
  return {
    id,
    name,
    label: clip(ev['label']) || name,
    running: true,
    ...(clip(ev['brief']) ? { brief: clip(ev['brief']) } : {}),
    ...(clip(ev['argSummary']) ? { argSummary: clip(ev['argSummary']) } : {}),
    // Bash 的命令在 `detail` 里。**只对 Bash 认它** —— 别的工具那一栏是原始入参,
    // 拿它冒充"命令"会让人以为她跑了一条根本不存在的命令。
    ...(name === 'Bash' && clipTo(ev['detail'], MAX_CMD) ? { command: clipTo(ev['detail'], MAX_CMD) } : {}),
    ...(path
      ? {
          files: [
            {
              path,
              ...(change?.['created'] === true ? { created: true } : {}),
              ...(Array.isArray(change?.['hunks']) ? { hunks: (change!['hunks'] as unknown[]).length } : {}),
              ...(num('startLine') != null ? { startLine: num('startLine') } : {}),
              ...(num('endLine') != null ? { endLine: num('endLine') } : {})
            }
          ]
        }
      : {}),
    ...(diffFromHunks(change?.['hunks']) ? { diff: diffFromHunks(change?.['hunks']) } : {}),
    ...(diffFullFromHunks(change?.['hunks']) ? { diffFull: diffFullFromHunks(change?.['hunks']) } : {}),
    ...(rawHunksOf(change?.['hunks']).length ? { rawHunks: rawHunksOf(change?.['hunks']) } : {})
  }
}

/**
 * 发给手机之前把 `rawHunks` 摘掉 —— **那是主进程自己读盘时现算 diff 用的原文**
 * (`ToolLine.rawHunks` 的注释),手机只认已经算好的 `diff`/`diffFull` 字符串,没有任何代码
 * 路径会去读这个字段。不摘的话,历史翻页/打开会话会把改前改后两份整段文件内容又传一遍 ——
 * 体积大致翻倍,传一份手机压根用不上的东西。`phone-chat.ts` 每一处把 `Line[]` 塞进线上
 * 响应之前都要过一遍这个函数。
 */
export function stripRawHunks(lines: Line[]): Line[] {
  return lines.map((l) => {
    if (!l.tool?.rawHunks) return l
    const { rawHunks: _drop, ...tool } = l.tool
    return { ...l, tool }
  })
}

function trim(lines: Line[], maxLines: number = MAX_LINES): Line[] {
  return lines.length > maxLines ? lines.slice(lines.length - maxLines) : lines
}

/**
 * 还开着的那条流式行在哪 —— 没有就 -1。
 *
 * ⚠️ **不能只看最后一行**。她说到一半你在电脑上插话,main 会把那句作为 `user` 事件广播过来
 *    (手机端刻意不乐观上屏,见 chat-view 的 send),于是 `me` 行插在她那条还在流的正文后面。
 *    只看最后一行的后果和电脑端是同一个(chat-log.ts 的 `openStreamAt`,2026-09-21 在一条长会话
 *    那条会话上真发生了):后面的 delta 另起一行,前半截永远停在 `live` 上 —— 不走 markdown,
 *    还会被随后的 notice 标成 `orphan`,而那段话其实**进了 jsonl**。
 *    插话不是内容块的边界,跨过去。别的不跨:工具行意味着那个 text block 到头了。
 */
function openLiveAt(lines: Line[], who: 'her' | 'think'): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    if (!l || l.who === 'me') continue
    return l.who === who && l.live ? i : -1
  }
  return -1
}

/**
 * 吃一条 `AgentEvent`,吐出新的行列表。
 *
 * ⚠️ **不幂等** —— 同一条事件放两遍会多出一行。所以补齐时绝不能"多补一点保险"
 * (见 event-ring 的 `since`)。
 *
 * P1-3(设计文档)——`if (kind===…)` 链改 `switch` +
 * 穷尽性检查:`AgentEvent['kind']` 一共 25 种,这里真正起作用的 13 种(`thinking` 是这次
 * 顺手补上的,见它自己的 case 注释),剩下 12 种显式列了空 case 并逐条写清理由;以后
 * 新增的任何一种 kind 忘了来这儿接,靠 tsc 在 `check` 那行报错来兜,不是靠人记得回来翻这个
 * 文件——同 §1.3 的教训:`tool` 事件曾经因为判错字段名(`phase` vs `status`)整整一段时间
 * **一条工具行都没画出来过**,而那种"新 kind 没人接"的失效是同一种性质,只是连报错都没有。
 *
 * ⚠️ `ev` 仍然是 `Record<string, unknown>`,不是 `AgentEvent`——这层是纯层,吃的是**不可信**
 * 数据(旧日志、手写种子、跨版本回放都可能带一个不在当前联合里的 `kind`)。`kind as
 * AgentEvent['kind']` 这个断言只用来让 tsc 做穷尽性检查,不代表运行时真信了它;`default`
 * 分支对**运行时真的不认识的 kind**(包括本该被 tsc 拦下、但骗过了断言的旧/坏数据)照旧是
 * "当没这回事"("return lines"),不抛错——和这个文件其余分支的容错风格一致。
 */
export function pushEvent(lines: Line[], ev: Record<string, unknown>, maxLines: number = MAX_LINES): Line[] {
  const kind = ev['kind'] as AgentEvent['kind']
  const cap = (ls: Line[]): Line[] => trim(ls, maxLines)

  switch (kind) {
    case 'user': {
      const ids = strList(ev['imageIds'])
      const n = typeof ev['images'] === 'number' ? ev['images'] : 0
      const text = clipBody(ev['text'])
      return cap([
        ...lines,
        {
          who: 'me',
          // 有 id 就画真图,所以不再需要那句「🖼 N 张图」;拿不到 id 时它仍是唯一的交代。
          text: text || (ids.length ? '' : n ? `🖼 ${n} 张图` : ''),
          ...(ids.length ? { images: ids } : {})
        }
      ])
    }

    case 'assistant-delta': {
      const text = clipBody(ev['text'])
      const at = openLiveAt(lines, 'her')
      const open = at >= 0 ? lines[at] : undefined
      if (open) {
        return [...lines.slice(0, at), { ...open, text: clipBody(open.text + text) }, ...lines.slice(at + 1)]
      }
      return cap([...lines, { who: 'her', text, live: true }])
    }

    case 'assistant-text': {
      // 权威版本 —— 定稿刚才那条流式气泡(内容以它为准,别在末尾再追一条重复的)。
      const text = clipBody(ev['text'])
      const at = openLiveAt(lines, 'her')
      if (at >= 0) return [...lines.slice(0, at), { who: 'her', text }, ...lines.slice(at + 1)]
      return cap([...lines, { who: 'her', text }])
    }

    case 'tool': {
      // ⚠️ 事件里这个字段叫 **`status`**(`'start' | 'done'`),不叫 `phase` —— 手机端此前
      //    判的是 `phase`,那个字段压根不存在,所以**一条工具行都没画出来过**(表现就是
      //    "手机上看不到她在做什么")。
      const id = clip(ev['toolUseId'])
      const done = ev['status'] === 'done'
      if (!id) return lines
      const at = lines.findIndex((l) => l.tool?.id === id)
      if (done) {
        // 收尾:补上输出/错误,并把脉冲停掉。**找不到 start 那一行也要留一行** ——
        // 补齐时可能只拿到后半截,悄悄丢掉等于那件事没发生过。
        const prev = at >= 0 ? lines[at]!.tool! : { id, name: clip(ev['tool']), label: clip(ev['label']) }
        const next: Line = {
          who: 'tool',
          text: '',
          tool: {
            ...prev,
            running: false,
            ...(clipTo(ev['output'], MAX_OUT) ? { output: clipTo(ev['output'], MAX_OUT) } : {}),
            ...(ev['isError'] === true ? { isError: true } : {})
          }
        }
        return at >= 0 ? [...lines.slice(0, at), next, ...lines.slice(at + 1)] : cap([...lines, next])
      }
      if (at >= 0) return lines // 同一条 start 来了两遍(补齐 + 实时交叉)—— 别画第二张
      return cap([...lines, { who: 'tool', text: '', tool: toolFromEvent(id, ev) }])
    }

    case 'notice': {
      // 先给还在流的正文封口 —— 桌面端的 'notice' 分支头一件事也是 `sealStreaming`
      // (chat-log.ts:731):时间线上插进来一句系统的话,就说明上一条正文到此为止了。
      // ⚠️ 不封口的代价不只是多一个「正在跑」的样式:`live` 的行**不走 markdown**
      //    (chat-view.ts:377)。断流那一路(assistant 的 `<synthetic>` 报错占位改走 notice
      //    之后,见 agent-translate 那段注释)正文会一直停在 live 上,于是她写的表格和代码块
      //    永远以裸文本留在手机上。
      // 只封 `her`:`think` 那行的收尾归 thinking-stop(它会把「思考中…」换成「思考完了」),
      // 在这儿摘 live 只会留下一个不动的「思考中…」。
      //
      // 封的同时打 `orphan`:走到这儿说明**没等到 `assistant-text` 就被封口了** —— 权威版本
      // 没来,这段话进不了 jsonl,模型下一轮看不见它(判据和电脑端 `sealItem` 是同一个)。
      const at = openLiveAt(lines, 'her')
      const open = at >= 0 ? lines[at] : undefined
      const sealed = open ? [...lines.slice(0, at), { who: open.who, text: open.text, orphan: true }, ...lines.slice(at + 1)] : lines
      return cap([...sealed, noteLine(ev['text'], ev['detail'])])
    }

    // ── 思考 ────────────────────────────────────────────────────────────────
    // ⚠️ **思考正文拿不到**(CLI 把它藏了),所以这个节点只说"在想 / 想过了"。实时这条路也
    //    **给不出时长** —— 事件里没有时间戳,而这个文件是纯层(不许读时钟:那会让同一串事件
    //    在两次回放里给出不同的行,补齐就再也对不上了)。时长只有冷底稿有(渲染层落盘时算好的)。
    case 'thinking-start':
      if (openLiveAt(lines, 'think') >= 0) return lines // 一轮里连着来两条,别画两个点
      return cap([...lines, { who: 'think', text: '思考中…', live: true }])

    case 'thinking-stop': {
      const at = openLiveAt(lines, 'think')
      if (at < 0) return lines
      return [...lines.slice(0, at), { who: 'think', text: '思考完了' }, ...lines.slice(at + 1)]
    }

    case 'todos': {
      const todos = todoList(ev['todos'])
      // 空清单不起节点 —— 一个空卡片只会让人以为"清单被清空了"。
      return todos.length ? cap([...lines, { who: 'todos', text: '', todos }]) : lines
    }

    case 'result': {
      const ok = ev['ok'] !== false
      return cap([...lines, { who: 'result', text: clipBody(ev['summary']) || (ok ? '这一轮完了' : '这一轮没跑完'), ok }])
    }

    // 恢复点 / 整理上下文:**只做标记,不给动作**。手机上一键回滚文件是不可逆的一下,
    // 而这里是手指最常划到的地方(同"秘书屏不放解除配对"那条)。要回滚回电脑上做。
    case 'checkpoint': {
      const n = typeof ev['fileCount'] === 'number' ? ev['fileCount'] : 0
      return cap([...lines, { who: 'meta', text: n ? `恢复点 · ${n} 个文件` : '恢复点' }])
    }

    case 'compacted':
      return cap([...lines, { who: 'meta', text: '整理过上下文' }])

    // 会话分隔线。**一段全新的会话不该以一条线开头** —— 空对话上面横一条"新会话"读作
    // "上面还有东西,只是没显示出来"。所以没有任何行时不落这一条(重启后的第一段就是这个情形)。
    case 'boundary': {
      if (lines.length === 0) return lines
      const resumed = ev['mode'] === 'resumed'
      return cap([...lines, { who: 'meta', text: resumed ? '接着上面这段继续' : '新会话', boundary: resumed ? 'resumed' : 'new' }])
    }

    // 后台任务回报 —— 电脑上是一枚小铃铛,手机上是一行系统话(🔔 + 标题 · 描述),逐条明细折在
    // 「详情」里。一个事件一行(插队型一次可能带好几条,合并成一行),同冷底稿那边的口径。
    case 'bg-note': {
      const l = bgNotePhoneLine(coerceBgNotes(ev['notes']))
      return l ? cap([...lines, noteLine(l.text, l.detail)]) : lines
    }

    // ── 以下 15 种手机端刻意不接 ─────────────────────────────────────────────
    // `session`/`title`:纯元数据(会话 id、标题刷新),不是时间线上的一个事件。
    case 'session':
    case 'title':
      return lines

    // `busy`:桌面顶栏的"正在想"指示灯,手机端没有对应的常驻 UI 位置——`thinking-start`
    // 已经在时间线里画了"思考中…",不需要再来一条重复信号。
    case 'busy':
      return lines

    // `thinking-delta`:正文本来就看不到(CLI 把内容藏了),一个字一个字地累加只会让这个
    // 节点抖,不如干脆不接(思考正文永远只有"思考中…"/"思考完了"两态)。
    case 'thinking-delta':
      return lines

    // `usage`:token 计数。文件头注早说明白了——它不回答"她刚对我的代码做了什么",
    // 是本文件唯一"仍然不上"的東西(其余 2026-08-05 那批都按用户要求补齐了)。
    case 'usage':
      return lines

    // `rewindPoint`:桌面"回退到这一步"UI 的锚点数据。手机上一键回滚文件是不可逆的一下,
    // 这里只做标记不给动作(同 `checkpoint`),而 `rewindPoint` 连"标记"都不需要——
    // `checkpoint` 事件已经在时间线上画出了那个点,`rewindPoint` 只是桌面回退菜单要用的
    // 额外定位数据,手机端没有那个菜单。
    case 'rewindPoint':
      return lines

    // `subtask`:嵌套子代理的开场事件。手机端目前不渲染子代理树,
    // 子代理内部的实际工作仍会通过其父工具卡的 `subagent` 事件之外的其余事件露出概要。
    case 'subtask':
      return lines

    // `bg-tasks`:此刻还有几件活在后台跑(电平)。它喂的是**桌面标签上那颗状态点**,
    // 手机端没有标签条;而且它是一个会反复变的电平,不是一句能播出来的话 —— 当成内容
    // 播的话,一次子代理起落就会在对话里插两条噪音。
    case 'bg-tasks':
      return lines

    // `tool-heartbeat`:长时间运行工具的存活心跳,只用于桌面刷新"已运行 Ns"这类文案。
    // 手机端的工具卡不显示运行时长,没有对应的可变状态可刷新。
    case 'tool-heartbeat':
      return lines

    // `retract`:撤回一条已经发出的 assistant 消息(配合 `assistant-text` 的 `uuid`)。
    // 手机端这条时间线目前没有实现"事后从列表里摘掉一行"的能力——补上之前,撤回后手机上
    // 仍会看到那条已撤回的话,这是已知的、未排期的差距,不是本次改动要顺手做的范围。
    case 'retract':
      return lines

    // `subagent`:嵌套在父工具卡下面的子代理消息(见 `SubagentEntry`)。和 `subtask` 同一个
    // 理由——手机端不渲染子代理树。
    case 'subagent':
      return lines

    // `compacting`:整理上下文**进行中**(区别于 `compacted`——那条是"整理完了"才接的)。
    // 手机端只关心结果,不关心过程中的这个瞬间状态。
    case 'compacting':
      return lines

    // `auth-required`:需要重新鉴权。手机端不是发起交互式登录的地方(那本该在桌面上做),
    // 这里没有能放这条提示的位置。
    case 'auth-required':
      return lines

    // `commands`:这段会话能用哪些斜杠命令。它是**输入框补全菜单的数据源**,不是一句话 ——
    // 手机端没有那个菜单,更不该把一串命令名当成对话内容播出来。
    case 'commands':
      return lines

    // `prompt-suggestion`:桌面输入框里那行灰字的数据源,只活到用户开口为止 —— 不是对话内容。
    // iOS 在进 pushEvent 之前就截走了(`ChatModel.suggestion` → 输入框上方的胶囊)。
    case 'prompt-suggestion':
      return lines

    // `turn-snapshot`:一轮首尾的工作区快照 sha,桌面「逐块看这一轮的 diff」的数据源。
    // 不是对话内容,手机上也没有那个视图。
    case 'turn-snapshot':
      return lines

    // `session-allow-all`:全放行开关的**状态**(画在导航栏 / 列表行的摩托上,不是对话内容)。
    // 时间线上的留痕是同时发的那条 notice,它走上面 `notice` 那一支。
    case 'session-allow-all':
      return lines

    // `rate-limited`:主进程内部信号,本来就不广播;`auto-resume`:到点续跑的**状态**(桌面画成
    // 输入框上方那条倒计时)。两者给人看的那句话都是同时发的 notice,走上面 `notice` 那一支。
    case 'rate-limited':
    case 'auto-resume':
      return lines

    // `context-ceiling`:桌面「记忆」条的分母,数字不是对话内容。手机上没有那根条。
    case 'context-ceiling':
      return lines

    // `thinking`:这条本来被上一版注释当成"只有冷底稿会有,实时事件流不会产出"——写这条
    // switch 的时候顺手去查了 `translateSdkMessage`(main/agent-translate.ts:782),发现
    // 判断是错的:非流式/续读路径(整段 thinking 内容块一次性到达,不走 thinking-start/delta/
    // stop 那条流式分支)确实会派发一条 `{ kind: 'thinking', text, uuid }`,而这里之前是漏接
    // 的——和文件头那句"`tool` 事件曾经因为判错字段名一条工具行都没画出来过"是同一种性质的
    // 静默丢事件,只是这次是穷尽性检查自己把它揪出来的。修法比照 `thinking-stop`:正文依旧
    // 不露(这个文件通篇的政策是思考正文不上屏,`linesFromLog` 读冷底稿时也只说时长,不说
    // 内容),但至少把"她想过"这件事画出来,不再整段静默消失。
    case 'thinking': {
      const at = openLiveAt(lines, 'think')
      if (at >= 0) return [...lines.slice(0, at), { who: 'think', text: '思考完了' }, ...lines.slice(at + 1)]
      return cap([...lines, { who: 'think', text: '思考完了' }])
    }

    default: {
      // 运行时真的走到这里,说明 `ev['kind']` 不在当前 `AgentEvent['kind']` 里(旧日志、
      // 手写种子、或者跨版本的事件流)——纯层的规矩是"认不出就当没这回事",不抛错。
      // `check` 这一行只有编译期意义:上面 25 个 case 但凡漏了 AgentEvent 联合里的一种,
      // 这里就该报 "Type '...' is not assignable to type 'never'"。
      const check: never = kind
      void check
      return lines
    }
  }
}

/**
 * 冷底稿(渲染层持久化的 `ChatItem[]`)→ 行。
 *
 * ⚠️ 这里读的是**渲染层的形状**,不是 AgentEvent —— 两者的 `kind` 不一样
 * (那边是 `assistant`,事件流里是 `assistant-text`)。把它们混起来的后果是整段历史空白,
 * 而界面上看着就像"这段对话本来就没内容"。
 */
export function linesFromLog(log: readonly unknown[]): Line[] {
  const out: Line[] = []
  for (const raw of log) {
    if (!raw || typeof raw !== 'object') continue
    const it = raw as Record<string, unknown>
    const kind = it['kind']
    if (kind === 'user') {
      const n = typeof it['images'] === 'number' ? it['images'] : 0
      const text = clipBody(it['text'])
      // 持久化之后 `imageData` 里只剩 `{mediaType,id}` 引用(base64 被 sealLog 丢掉了)——
      // 那个 id 正是远程 `/img/<id>` 要的东西。
      const ids = Array.isArray(it['imageData'])
        ? (it['imageData'] as Array<Record<string, unknown>>).map((x) => x?.['id']).filter((x): x is string => typeof x === 'string')
        : []
      out.push({
        who: 'me',
        text: text || (ids.length || n ? `🖼 ${ids.length || n} 张图` : ''),
        ...(ids.length ? { images: ids } : {})
      })
    } else if (kind === 'assistant') {
      // ⚠️ **`streaming` 在磁盘上永远是 false,别指望这里能标出 `live`。** 渲染层落盘走
      //   `sealLog`,它对每条流式中的 assistant/thinking 写死 `streaming: false`
      //   (chat-log.ts —— 那么做是对的:重启后不该有个气泡闪着光标)。这个判断只对**内存里**
      //   传进来的日志有意义,盘上那条半截线在这儿一律读成"定了稿"。
      //   接缝真正的修法在 `openChat` 的 `reopenTail`(main/phone-chat.ts):它按
      //   "水位线之后第一条事件是不是在续写尾部"来重新开那一行。2026-08-17 那版只改这里,
      //   所以半截+完整两张卡照旧(2026-08-19 用户又拍了同一张截图)。
      out.push({
        who: 'her',
        text: clipBody(it['text']),
        ...(it['streaming'] === true ? { live: true } : {}),
        // 「只有你看得见」跟着冷底稿走(电脑端 sealItem 打的标)—— 不带过来的话,同一段话
        // 在电脑上标着、手机上不标,而手机正是最容易在这儿接着往下问的那块屏。
        ...(it['orphaned'] === true ? { orphan: true } : {})
      })
    } else if (kind === 'notice') {
      out.push(noteLine(it['text'], it['detail']))
    } else if (kind === 'tool') {
      // 落盘的形状和事件几乎一样(见 chat-types.ts 的 ChatItem),差别只有 `done` vs `status`。
      //
      // ⚠️ **缺 `toolUseId` 也要画**(补一个按位置的 id)。类型上它是必填,但盘上的东西一律
      //    UNTRUSTED —— 旧日志、手写的种子都可能没有它,而"少一个字段就整行不画"正是这个仓
      //    最忌的那种静默失效(界面上看着就像那一轮什么都没做)。冷底稿是一次性读完的,
      //    位置就够当 id;实时那条路不能这么退(done 要靠真 id 找回 start)。
      const id = clip(it['toolUseId']) || `log-${out.length}`
      out.push({
        who: 'tool',
        text: '',
        tool: {
          ...toolFromEvent(id, it),
          running: it['done'] !== true,
          ...(clipTo(it['output'], MAX_OUT) ? { output: clipTo(it['output'], MAX_OUT) } : {}),
          ...(it['isError'] === true ? { isError: true } : {})
        }
      })
    } else if (kind === 'thinking') {
      // 冷底稿**有时长**(渲染层落盘时算好的),所以这里说得比实时那条具体。
      const sec = typeof it['seconds'] === 'number' ? Math.round(it['seconds']) : 0
      out.push({
        who: 'think',
        text: it['streaming'] === true ? '思考中…' : sec ? `思考了 ${sec} 秒` : '思考完了',
        ...(it['streaming'] === true ? { live: true } : {})
      })
    } else if (kind === 'todos') {
      out.push({ who: 'todos', text: '', todos: todoList(it['todos']) })
    } else if (kind === 'result') {
      const ok = it['ok'] !== false
      out.push({ who: 'result', text: clipBody(it['summary']) || (ok ? '这一轮完了' : '这一轮没跑完'), ok })
    } else if (kind === 'summary') {
      out.push({ who: 'meta', text: clipBody(it['text']) })
    } else if (kind === 'checkpoint') {
      const n = typeof it['fileCount'] === 'number' ? it['fileCount'] : 0
      out.push({ who: 'meta', text: n ? `恢复点 · ${n} 个文件` : '恢复点' })
    } else if (kind === 'model-switch') {
      out.push({ who: 'meta', text: `换成 ${clipTo(it['model'], 60) || '别的模型'}` })
    } else if (kind === 'bgnote') {
      const l = bgNotePhoneLine(coerceBgNotes(it['notes']))
      if (l) out.push(noteLine(l.text, l.detail))
    }
    // 只剩 token 计数不显示:它不回答"她刚对我的代码做了什么"。
  }
  // ⚠️ 工具行的 `text` 恒为空(内容都在 `tool` 里)—— 不把它加进这个条件,
  //    冷底稿里的工具卡会被这一行**全部筛掉**(而界面看着就像那一轮什么都没做)。
  // ⚠️ `tool` / `todos` 两种的 `text` 恒为空(内容在别的字段里)—— 不列进来会被整条筛掉。
  return trim(out.filter((l) => l.text || l.images?.length || l.tool || l.todos?.length))
}

/**
 * 冷底稿里**最后 `n` 行**是从第几条开始折出来的 —— 分页接缝(§7)要的就是这个数。
 * 返回值是条目下标:`[返回值, log.length)` 这一段正好折出那 `n` 行,`[0, 返回值)` 是
 * 还没给过的部分,可以直接当 `chat.earlier` 的冷空间游标用。
 *
 * ━━ 为什么不能相减 ━━
 *
 * 权威日志存的是**行**(`Line[]`),冷底稿存的是**条目**(`ChatItem[]`),而 `linesFromLog`
 * 一条条目**最多**折一行、还会把空行筛掉(token 计数、空 assistant 都折不出行)⇒
 * **条数 ≥ 行数,而且差多少只能数,不能算**。
 *
 * 原来那版接缝写的是 `coldLen - 日志行数`,拿行数当条数用 ⇒ 偏大 ⇒ 把日志已经给过的
 * 那一截在冷底稿里**再给一遍**。实测(phone-chat.test.ts 那条"一行都不重复")一段
 * 2500 条的对话重了 472 行,而 `pushEvent` 不幂等,重了不会自愈。
 *
 * ⚠️ 数不满 `n`(日志比冷底稿还新 —— 落盘有去抖,最后几行可能还没进冷底稿)⇒ 回 `0`,
 *    也就是**一条都不再给**。宁可少给几行(它们下次落盘就进冷底稿了)也不能重复。
 *
 * ⚠️ 这里靠的是「一条条目最多折一行」这条不变式(靠 `linesFromLog([一条])` 的长度现问,
 *    而不是复刻一份判据 —— 复刻的那份一定会漂)。哪天折叠改成一条吐多行,这里要跟着改。
 */
export function coldIndexForLastLines(log: readonly unknown[], n: number): number {
  if (n <= 0) return log.length
  let seen = 0
  for (let i = log.length; i > 0; i--) {
    if (!linesFromLog([log[i - 1]]).length) continue
    seen++
    if (seen >= n) return i - 1
  }
  return 0
}

/** 一段对话在列表里的样子。 */
export interface ChatSummary {
  id: string
  title: string
  projectId: string
  /**
   * 这段对话属于哪个项目(给人看的名字)。
   *
   * ⚠️ **必须显示出来。** 电脑上的标签条只显示**当前项目**那几条,而手机这张是平列表 ——
   * 不说项目的话,你在手机上点开一段别的项目的对话,回到电脑上会发现"打不开"
   * (2026-08-03 用户实测报的就是这个)。
   */
  projectName: string
  /** 是不是电脑此刻停在的那个项目 —— 列表里排在前面,别的标出项目名。 */
  current: boolean
  /** 最后一句是谁说的什么 —— 列表里那行副标题。 */
  preview: string
  /** 冷底稿里有几条。0 = 还没聊过。 */
  count: number
  /**
   * 最后动过的时间(epoch ms),来自会话记录文件的 mtime。**0 = 不知道** ——
   * 界面那一格就空着,别显示成 1970,更别拿"现在"顶上。
   *
   * 拿不到的两种情形都是真的:刚从手机开出来还没落盘的那段,以及从没跑过一轮的空标签页。
   */
  at: number
  /**
   * 会话级「全放行」开着(设计文档)—— 列表那一行标题前一辆摩托。
   * **只在开着时出现**,关着就缺席(几十行列表不为一个几乎总是 false 的字段多发几十个键)。
   * 之后的变化走 `agent:event` 的 `session-allow-all`,不靠重拉列表。
   */
  allowAll?: true
}
