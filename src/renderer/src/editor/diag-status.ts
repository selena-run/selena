// ─────────────────────────────────────────────────────────────────────────────
// 「此刻有没有人在替这份文件看病」—— 底部面板 tab 条右端那一行字(§17.7)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §17.7。
//
// 七条读请求都有「他按一下」那个时刻,所以失败可以当场顶一张卡。**诊断没有那个时刻** ——
// 它是自己冒出来的。于是每一种失败的表现都和「你的代码没问题」逐像素一样:
//
//   · 全局关着 / 这个项目关着        → 屏幕干净
//   · 这个后缀压根没有条目            → 屏幕干净
//   · 认领了但用户还没表过态(opt-in) → 屏幕干净
//   · 搭便车没搭上(决策 ㉓:只往**已经活着**的实例送,不替诊断起进程)→ 屏幕干净
//   · 远程档够不到那台机器            → 屏幕干净
//   · 真的没问题                      → 屏幕干净
//
// 最后一行才是好事。**一张会消失的 toast 守不住一个"什么都没有"的状态** —— 用户是在
// 第 30 秒才开始纳闷的,那时候 toast 早没了。所以这儿要的是一行**常驻**的字。
//
// ⚠️ **数由渲染层自己数,不从线上带。** 主进程报的是「处境」(谁认领了、开关什么样、
//    远程通不通),红线有几条由这边数自己画上去的那些 marker。两边各报一份的下场是
//    两个数对不上,而对不上的时候没有任何办法判断哪个是真的。
//
// ⚠️ 这个文件**不 import monaco,也不 import react**:那行字的全部判断力在 `describeDoc`
//    这个纯函数里,它要能被不 mock 任何东西的单测逐格验到。

import type { LspDiagnostic, LspDiagnosticsPush, LspDocState } from '../../../shared/lsp'
import { activeCodeNavSite } from './code-nav'

/** 一个 server 在这份文件上画了多少条。 */
export interface DiagCount {
  errors: number
  warnings: number
  /** 剩下的(info/hint)。单独记一格,免得"只有 hint"被算成"没有问题"。 */
  others: number
}

/**
 * 一个 server 在这份文件上画的那几条本身 —— 底部「诊断」tab 那张详情表的料(§18.2 的 A2)。
 *
 * ⚠️ **和 `seen` 在同一句里写、同一句里删**(`recordDiagnostics`),所以两张表的键永远
 *    一模一样。这是「顶栏说 3 个错误、点开是 2 条」不可能发生的唯一保证 —— 从 Monaco 的
 *    marker 仓读回来(A1)做不到这一点:`recordDiagnostics` 刻意不看此刻有没有编辑器,
 *    存在「计数有、marker 没有」的那一刻。
 */
export interface DiagList {
  /** 按行号排好的前 {@link DETAIL_CAP} 条。 */
  items: LspDiagnostic[]
  /** 这一包**真实**有多少条。`> items.length` 时面板要说出「还有 N 条没列」,不许默默截断。 */
  total: number
}

/**
 * 每个 `(文件, server)` 在渲染层多留几条原文。决策 ⑥/㉖ 那一档:**实现时量,不拍脑袋**,
 * 量的是详情面板一次画这么多行的代价(读数在方案 §18)。计数**不受**这个封顶影响 ——
 * 三个数是从整包数出来的,封顶只管留多少条原文。
 */
export const DETAIL_CAP = 500

export interface DocStatus {
  /** 主进程说的处境。`null` = 它还没说过(这份文件根本没走过 `didOpen`)。 */
  state: LspDocState | null
  /** 收到过推送的 server → 它这一包的计数。**键的存在本身**就是"这个 server 说过话"。 */
  seen: Map<string, DiagCount>
  /** 和 `seen` 同键的原文。见 {@link DiagList}。 */
  lists: Map<string, DiagList>
  /**
   * 推送解析出来的真项目 id。只有键是通配 `''` 的条目才用得上(见 `entriesForPush`):
   * 详情面板要按项目列「此刻开着的文件」,而 `''` 这条键本身说不出它属于谁。
   */
  owner?: string
}

type Listener = () => void

const docs = new Map<string, DocStatus>()
const listeners = new Set<Listener>()

/** `projectId\0path`。和 `code-nav` 那套键同形,不共用是因为那边的值是编辑器实例。 */
export function docKey(projectId: string, path: string): string {
  return `${projectId}\u0000${path}`
}

/**
 * 给 `useSyncExternalStore` 的那个快照。
 *
 * ⚠️ **必须是个每次变化都换值的标量。** 这张表里的 `DocStatus` 是**原地改**的(`seen` 是
 *    同一个 Map),所以拿它当快照的话对象引用一动不动 —— React 会判定"没变"然后一帧都
 *    不重画。表现是诊断全到了、那行字永远停在"还没有结果"。
 */
let version = 0

function emit(): void {
  version++
  for (const l of listeners) l()
}

export function docStatusVersion(): number {
  return version
}

export function subscribeDocStatus(l: Listener): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

/**
 * 焦点在编辑器之间换了 —— 那行字说的是**另一份文件**了,重画一下。
 *
 * 这张表本身没变,但 {@link currentDocStatus} 的读数变了。不叫这一声的代价:切到另一块
 * 编辑器之后,那行字还挂着上一份文件的结论,要等下一包诊断才换过来 —— 而"没有问题"
 * 顶在一份有错误的文件上,比不显示坏得多。
 */
export function noteDocFocusChanged(): void {
  emit()
}

/**
 * 此刻屏幕上那份文件的记账。
 *
 * ⚠️ 挑人用的是 `activeCodeNavSite()`,和 ⌥. 挑人用的是**同一个函数**。另起一套"最后
 *    open 的那份"会在常驻面板上判错:一个项目可以同时挂着编辑器面板和右侧文件预览,
 *    两块各 open 各的,谁最后挂载谁赢 —— 而赢的那块多半是藏着的。
 */
export function currentDocStatus(): DocStatus | null {
  const site = activeCodeNavSite()
  return site ? docStatusOf(site.projectId, site.path) : null
}

export function docStatusOf(projectId: string, path: string): DocStatus | null {
  return docs.get(docKey(projectId, path)) ?? null
}

/**
 * 主进程推来的那包(`setDocState` / `recordDiagnostics`)该落到哪几条上。
 *
 * ⚠️⚠️ **空串 `''` 是通配** —— 和 `sitesForDoc` 认的是**同一条**规则,理由也是同一条
 *    (整段在 `code-nav.ts` 的 `sitesForDoc` 上面)。一句话:`CodeEditor` 的 `projectId`
 *    prop 是可选的,而「代码」tab 里那块主编辑器(`editor/index.tsx` 的 `<CodeEditor>`)
 *    **根本不传** —— 于是 `docSync.open` 建的条目键是 `'\0path'`,而主进程推回来的是
 *    `idForRequest` 解析后的真 id(`'pA'`)。两边对不上,`docs.get` 一次都不命中。
 *
 *    这件事的表现是:那行字在**主编辑器上永远不画**。而"不画"和"一切正常"在屏幕上是
 *    同一件事 —— 正是 §17.7 要消灭的那种病,整条 c2-3 会静悄悄地等于没做。
 *
 *    这儿和 marker 那张表认同一条规则,是为了让两张表**同进同退**:红线画得到的地方,
 *    那行字就说得出话。少认一边的下场是"有红线但那行字说没人管",比两边都不认更糟。
 *
 *    代价和 `sitesForDoc` 的那条一模一样:同时开着另一个项目、相对路径又一模一样时,
 *    `''` 这条会连带吃到那边的计数(下一包整组覆盖,会换回来)。
 */
function entriesForPush(projectId: string, path: string): DocStatus[] {
  const out: DocStatus[] = []
  const exact = docs.get(docKey(projectId, path))
  if (exact) out.push(exact)
  // `projectId` 本身就是 `''` 时上面那句已经把它取走了,别推两遍。
  if (projectId !== '') {
    const wild = docs.get(docKey('', path))
    if (wild) {
      wild.owner = projectId
      out.push(wild)
    }
  }
  return out
}

function entry(key: string): DocStatus {
  let e = docs.get(key)
  if (!e) {
    e = { state: null, seen: new Map(), lists: new Map() }
    docs.set(key, e)
  }
  return e
}

/**
 * 这份文件被打开了(`docSync.open` 的同一刻)。
 *
 * ⚠️ **把 `seen` 清掉。** 不清的话,关掉再打开同一个文件会接着用上一次的计数 —— 而
 *    这中间 server 可能已经没了。表现是一行"没有问题"顶在一个此刻根本没人管的文件上。
 */
export function noteDocOpen(projectId: string, path: string): void {
  const e = entry(docKey(projectId, path))
  e.seen.clear()
  e.lists.clear()
  emit()
}

/** 这份文件关掉了。整条丢掉 —— 这张表只替**屏幕上开着的**文件记账。 */
export function noteDocClose(projectId: string, path: string): void {
  if (docs.delete(docKey(projectId, path))) emit()
}

/**
 * 主进程推来的处境。
 *
 * ⚠️ **只更新已有条目,不新建。** 建条目的唯一入口是 {@link noteDocOpen}(屏幕上真开着)。
 *    这儿也建的话,一份刚关掉的文件会被路上那条迟到的推送重新种回表里 —— 没人会再来
 *    删它(`noteDocClose` 已经跑过了),于是这张表随着开关文件只增不减。
 */
export function setDocState(projectId: string, path: string, state: LspDocState): void {
  const es = entriesForPush(projectId, path)
  if (!es.length) return
  for (const e of es) e.state = state
  emit()
}

/**
 * 一包诊断过了一趟。
 *
 * ⚠️ **`items: []` 也要记一笔。** 它是「这个 server 认为这份文件干净了」的唯一说法,
 *    恰恰是最该被记下来的一种:记了,那行字才敢说"没有问题";不记,它和"这个 server
 *    从来没说过话"在这张表里一模一样,而后者该说的是"还没有结果"。
 *
 * ⚠️ **除非它带着 `cleared`。** 那一包长得和上面那句一模一样,意思却是相反的:
 *    「这个 server 没了,把它画的收走」。此时要**删掉**那一笔而不是记成零 ——
 *    记成零的话,关掉总开关的那一秒屏幕上会写「没有问题」,绿的。
 *    2026-10-23 真 Electron 探针逮到的就是这个(E0)。
 */
export function recordDiagnostics(p: LspDiagnosticsPush): void {
  const es = entriesForPush(p.projectId, p.path)
  // 没开着的文件就不记:推送在路上、文件已经关了,是常态,不是失败。
  if (!es.length) return
  if (p.cleared) {
    for (const e of es) {
      e.seen.delete(p.serverId)
      e.lists.delete(p.serverId)
    }
    emit()
    return
  }
  let errors = 0
  let warnings = 0
  let others = 0
  for (const d of p.items) {
    if (d.severity === 'error') errors++
    else if (d.severity === 'warning') warnings++
    else others++
  }
  // 排一次、截一次,多条条目共用这一份**只读**数组 —— 它从来不被原地改(下一包是整组替换)。
  // ⚠️ 先排后截:server 送来的顺序不保证按行号,先截的话留下的是"它先报的那 500 条",
  //    而不是"文件最上面那 500 条"。
  const items = [...p.items].sort((a, b) => a.line - b.line || a.column - b.column).slice(0, DETAIL_CAP)
  // 每条各拿一份自己的计数对象 —— 共用一个的话,下一包改到其中一条会连带改另一条。
  for (const e of es) {
    e.seen.set(p.serverId, { errors, warnings, others })
    e.lists.set(p.serverId, { items, total: p.items.length })
  }
  emit()
}

/**
 * 详情面板要列的:这个项目此刻开着的每一份文件。
 *
 * ⚠️ **只有开着的文件。** 推送模型下 server 只分析 `didOpen` 过的文档,没打开过的文件不是
 *    "还没算",是根本没人算(方案 §18.1)。这儿没有、也不该有一条"整个项目"的路。
 *
 * 通配 `''` 的条目按 `owner`(推送解析出来的真 id)认领;还没收到过任何推送的 `''` 条目
 * 说不出自己属于谁,不列 —— 它此刻也没有 `state`,列出来也只是一行「不知道」。
 */
export function openDocsOf(projectId: string): Array<{ path: string; status: DocStatus }> {
  const out: Array<{ path: string; status: DocStatus }> = []
  const seenPaths = new Set<string>()
  for (const [key, status] of docs) {
    const cut = key.indexOf('\u0000')
    const pid = key.slice(0, cut)
    const path = key.slice(cut + 1)
    if (pid !== projectId && !(pid === '' && status.owner === projectId)) continue
    // 同一份文件可能同时有真 id 那条和 `''` 那条(主编辑器 + 预览面板各开一块)。
    // 两条吃的是**同一包**推送(entriesForPush),内容一样 —— 列两遍就是把一个错误数成两个。
    if (seenPaths.has(path)) continue
    seenPaths.add(path)
    out.push({ path, status })
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * 顶栏那一枚 / dock 那条 tab 说的话 —— **项目级**,汇总这个项目此刻开着的每一份文件。
 *
 * ⚠️ 为什么不直接用 `describeDoc(currentDocStatus())`(底部那行字原来的口径):顶栏是一条
 *    **项目级**的条,而点开的详情列的是**所有**开着的文件。顶栏只报当前文件的话,「3」点开
 *    是 5 条 —— 方案 §18.5 那条「详情表里的条数 == 顶栏那个数」就破了。
 *
 * ⚠️ 汇总只认 `describeDoc(…).counts`,**不直接加 `seen`**。`describeDoc` 前面那几道闸
 *    (关着 / 够不到 …)成立时它不给 `counts` —— 够不到那台机器时 `seen` 里留着的是**过期**
 *    计数,直接加 `seen` 就是拿一份旧结论冒充现状。详情面板认的是同一道闸(`panelDocs`)。
 */
export interface ProjectDiag {
  dots: DiagDot[]
  title: string
}

export function describeProject(projectId: string): ProjectDiag | null {
  const rows = panelDocs(projectId)
  const first = rows[0]
  if (!first) return null
  let errors = 0
  let warnings = 0
  let others = 0
  let counted = false
  for (const r of rows) {
    if (!r.line.counts) continue
    counted = true
    errors += r.line.counts.errors
    warnings += r.line.counts.warnings
    others += r.line.counts.others
  }
  // 一份能数的都没有:空点的颜色取**当前文件**那一份(你眼前那份的处境才是你在纳闷的那件事),
  // 当前文件不是这个项目的就取第一份。
  const site = activeCodeNavSite()
  const cur =
    (site && (site.projectId === projectId || site.projectId === '') && rows.find((r) => r.path === site.path)) ||
    first
  const dots = counted
    ? diagDots({ tone: 'ok', text: '', title: '', counts: { errors, warnings, others } })
    : diagDots(cur.line)
  const MAX = 8
  const lines = rows.slice(0, MAX).map((r) => `${r.path}:${r.line.text}`)
  if (rows.length > MAX) lines.push(`…还有 ${rows.length - MAX} 份`)
  return {
    dots,
    title: `代码诊断 · ${rows.length} 份开着的文件(点开看详情)\n${lines.join('\n')}\n\n${DIAG_SCOPE_NOTE}`
  }
}

/** 详情面板的一行文件:路径 + 它那行话 + (有结论时)按行号排好的条目。 */
export interface PanelDoc {
  path: string
  line: DiagLine
  /** 只有 `line.counts` 在的时候才有内容 —— 同 {@link describeProject} 那道闸。 */
  items: Array<LspDiagnostic & { serverId: string }>
  /** 被 {@link DETAIL_CAP} 截掉、没列出来的条数。 */
  hidden: number
}

/**
 * 详情面板的全部料。纯读,不 import react/monaco —— 判断力全在这儿,面板只管画。
 *
 * `describeDoc` 回 null 的文件(主进程还没说过它的处境)不列:那一行只能写「不知道」。
 */
export function panelDocs(projectId: string): PanelDoc[] {
  const out: PanelDoc[] = []
  for (const { path, status } of openDocsOf(projectId)) {
    const line = describeDoc(status)
    if (!line) continue
    const items: PanelDoc['items'] = []
    let hidden = 0
    if (line.counts) {
      for (const [serverId, l] of status.lists) {
        for (const it of l.items) items.push({ ...it, serverId })
        hidden += l.total - l.items.length
      }
      items.sort((a, b) => a.line - b.line || a.column - b.column)
    }
    out.push({ path, line, items, hidden })
  }
  return out
}

/** 单测用。 */
export function __resetDocStatus(): void {
  docs.clear()
  listeners.clear()
}

// ── 那行字 ────────────────────────────────────────────────────────────────────

/**
 * `tone` 决定那行字的颜色,`text` 是那行字,`title` 是鼠标停上去的全文。
 *
 * - `off` —— 关着 / 没有条目。**不是错误**,是用户自己的选择或者客观事实,用最淡的那档。
 * - `wait` —— 还没有结果。这是 §17.7 真正要救的那一档。
 * - `bad` —— 够不到那台机器,或者文件里有错误。
 * - `ok` —— 有人在看,而且它说没问题。
 */
export type DiagTone = 'off' | 'wait' | 'bad' | 'ok'

export interface DiagLine {
  tone: DiagTone
  text: string
  title: string
  /**
   * 只有「有人看过、有结论」那几档才有(`counted()`)。顶栏和 dock tab 的「点 + 数」
   * 只认这一格 —— 没有它就是「此刻没有能数的东西」,只画一个按 `tone` 上色的空点。
   *
   * ⚠️ 不许拿 `text` 去反解数字。那是给人读的,措辞改一个字就静默坏掉。
   */
  counts?: DiagCount
}

/**
 * 「点 + 数」的料(用户 2026-10-26 定:错误 / 警告 / 提示三类各一枚,**只有颜色不同**)。
 *
 * - 数是 0 的那类**不画** —— 三枚里两枚写着 0,读的人要先把 0 过滤掉才看得见那个 3。
 * - 三个数全是 0(「没有问题」)画一枚 `ok` 的点、**不带数**:要是一枚都不画,它就和
 *   「不知道」(`describeDoc` 回 null)长成同一张脸 —— §17.7 整节要消灭的那张。
 * - 没有 `counts` 的那几档(关着 / 还没有结果 / 够不到)同理,一枚按 `tone` 上色的空点。
 */
export type DiagDotKind = 'error' | 'warning' | 'notice' | DiagTone
export interface DiagDot {
  kind: DiagDotKind
  /** `null` = 只画点,不带数。 */
  n: number | null
}

export function diagDots(line: DiagLine | null): DiagDot[] {
  if (!line) return []
  const c = line.counts
  if (!c) return [{ kind: line.tone, n: null }]
  const out: DiagDot[] = []
  if (c.errors) out.push({ kind: 'error', n: c.errors })
  if (c.warnings) out.push({ kind: 'warning', n: c.warnings })
  if (c.others) out.push({ kind: 'notice', n: c.others })
  return out.length ? out : [{ kind: 'ok', n: null }]
}

/**
 * 口径声明(用户 2026-10-26 定:放进 tooltip,不占面板)。顶栏那一枚和 dock 那条 tab 的
 * `title` 都要带上 —— 少一处,那一处的「3」就会被读成整个项目的账(方案 §18.1)。
 */
export const DIAG_SCOPE_NOTE = '只统计此刻开着的文件 —— 没打开过的文件不会被分析。'

const nameList = (ids: readonly string[]): string => ids.join('、')

/**
 * 处境 + 计数 → 那一行字。**纯函数**,这是整条 c2-3 的全部判断力所在。
 *
 * 回 `null` = 这一格什么都不画(我**不知道**这份文件的情况)。
 *
 * ⚠️ **一行字只能说一句话,但 `title` 要说全。** `LspDocState` 刻意是平的不是 union,
 *    因为几件事会同时成立(ts 开着、eslint 还没表态)。挑一个当正文是排版的无奈,
 *    但挑的那一刻另一件就被藏了 —— 所以被挤下去的那些必须在 `title` 里逐条列出来。
 *
 * ⚠️ 排序不是按"严重",是按**它挡住了下一件事没有**:关着 → 没有条目 → 够不到 →
 *    没启用 → 还没有结果 → 有几条。前面那些成立的时候,后面那些的读数根本没有意义
 *    (一个关着的 LSP 报"没有问题"是一句彻底的假话)。
 */
export function describeDoc(st: DocStatus | null): DiagLine | null {
  if (!st || !st.state) return null
  const s = st.state

  if (s.disabled === 'global') {
    return { tone: 'off', text: '诊断已关', title: '代码诊断在设置里被整个关掉了 —— 这份文件不会有红线。' }
  }
  if (s.disabled === 'project') {
    return { tone: 'off', text: '本项目已关', title: '这个项目的代码诊断被关掉了 —— 这份文件不会有红线。' }
  }
  if (s.noSpec) {
    return {
      tone: 'off',
      text: `${s.noSpec} 无语言服务`,
      title: `没有哪条语言服务认领 ${s.noSpec} 文件。在设置 → 语言服务里可以加一条。`
    }
  }
  if (s.remote?.status === 'unreachable') {
    return {
      tone: 'bad',
      text: `够不到 ${s.remote.harnessId}`,
      title: `这份文件在 ${s.remote.harnessId} 上,而此刻够不到那台机器 —— 屏幕上没有红线**不代表**代码没问题。`
    }
  }

  // 「谁该说话」这件事,本机档和远程档的来源**不一样**,下面所有分支都踩在这个差别上:
  //   · 本机:主进程逐条查过 catalog 和开关,`ready` 就是名单。
  //   · 远程:控制面**根本不知道**那边有哪些条目(§12.5 的红线 —— 条目是节点自己查的),
  //     `ready`/`needsOptIn` 永远是空的。唯一的证据是 `seen`:谁真的送回过一包。
  // 把远程档也按 `ready.length` 判的下场见下面 `remote` 那一支的 ⚠️。
  const silent = s.ready.filter((id) => !st.seen.has(id))

  /**
   * 被正文挤下去的那些,逐条进 title。
   *
   * ⚠️ **三件事要并列,不能二选一。** 这儿原先写的是 `quiet || tail` —— 只要有一条 server
   *    还没出声,"还没启用的是谁"就整句消失。表现是:ts 干净、eslint 压根没开,那行字
   *    说「没有问题」,鼠标停上去说「ts 看过了,没有发现问题」—— 用户读到的是"全都查过
   *    了",而真相是有一半根本没人看。这正是本节 ⚠️ 里「`title` 要说全」那一句。
   */
  const note = (opts?: { skipSilent?: boolean }): string => {
    const parts: string[] = []
    if (s.needsOptIn.length) parts.push(`还没启用:${nameList(s.needsOptIn)}`)
    if (silent.length && !opts?.skipSilent) parts.push(`${nameList(silent)} 还没有结果`)
    if (s.remote) parts.push(`在 ${s.remote.harnessId} 上`)
    return parts.length ? `\n(${parts.join(';')})` : ''
  }

  /** 数 `seen` 里的那几包 → 那一行。本机和远程走的是**同一段**,只有署名不同。 */
  const counted = (who: string): DiagLine => {
    let errors = 0
    let warnings = 0
    let others = 0
    for (const c of st.seen.values()) {
      errors += c.errors
      warnings += c.warnings
      others += c.others
    }
    const tail = note()
    const counts = { errors, warnings, others }
    // ⚠️ 警告用的是 `bad` 不是 `wait`。`wait` 这一档被 §17.7 专门留给「还没有结果」——
    //    同一个颜色再拿去表示"有 2 个警告",学会"黄=还在等"的人会把一个**已经出结果**的
    //    文件读成还在转圈。错误和警告同色是早先就定下的(`bad` 取的是 `--warn`,刻意不红),
    //    两者的区别由正文的字负责。
    if (errors) {
      return {
        tone: 'bad',
        text: `${errors} 个错误${warnings ? ` · ${warnings} 个警告` : ''}`,
        title: `${who} 的结论。${tail}`,
        counts
      }
    }
    if (warnings) return { tone: 'bad', text: `${warnings} 个警告`, title: `${who} 的结论。${tail}`, counts }
    if (others) {
      return { tone: 'ok', text: `${others} 条提示`, title: `${who} 的结论:没有错误,也没有警告。${tail}`, counts }
    }
    return { tone: 'ok', text: '没有问题', title: `${who} 看过了,没有发现问题。${tail}`, counts }
  }

  // ⚠️ 「没启用」**压在远程那一支前面**,两档共用。远程档今天报不出 needsOptIn(上面那段:
  //    条目是节点自己查的),所以这一支现在只有本机档走得到 —— 但顺序必须是这个:哪天节点
  //    把开关表报上来了,「eslint 没启用」是用户**能动手解决**的一件事,而「正在问 vm」只是
  //    让他干等。把远程支放前面的话,那条可操作的提示会被一句等待信息盖掉。
  if (!s.ready.length && s.needsOptIn.length) {
    return {
      tone: 'wait',
      text: `${s.needsOptIn.length} 个语言服务没启用`,
      title: `${nameList(s.needsOptIn)} 认领了这份文件,但还没启用 —— 在设置 → 语言服务里打开。`
    }
  }

  /**
   * 远程档整条自成一支,**在 `ready.length` 那个判断之前**。
   *
   * ⚠️ 这儿原先只有一支「正在问 X」,而且进不进这一支只看 `s.remote` 在不在 —— 根本没读
   *    `status`。于是第一趟 `lsp.docSync` 回来、状态翻成 `'ok'` 之后,`onRemoteStatus` 推的
   *    那包 `ready` 仍然是空的(见上面那段:远程档的 `ready` 永远空),那行字就**永远**停在
   *    「正在问 vm」。连带的第二个后果更糟:远程那几条红线明明已经画到屏幕上了,计数却
   *    一条都进不了总数 —— 用户看得见红线、看得见"正在问",两句话互相打脸。
   */
  if (s.remote) {
    if (s.remote.status === 'pending') {
      return {
        tone: 'wait',
        text: `正在问 ${s.remote.harnessId}`,
        title: `正在把这份文件送到 ${s.remote.harnessId} 上分析。远程档最坏要 ≈2s 才见第一条红线。`
      }
    }
    if (!st.seen.size) {
      return {
        tone: 'wait',
        text: '还没有结果',
        title:
          `${s.remote.harnessId} 收下了这份文件,但还没有任何语言服务送回诊断。` +
          '远程档是轮询(最坏 ≈2s),而多数语言服务要等到第一次真用上它才启动 —— ' +
          '按一次 ⌥. (跳定义)就会把它拉起来。'
      }
    }
    return counted(`${s.remote.harnessId} 上的 ${nameList([...st.seen.keys()])}`)
  }

  if (!s.ready.length) return { tone: 'off', text: '没人管这份文件', title: '没有哪条已装的语言服务认领这个后缀。' }

  if (silent.length === s.ready.length) {
    return {
      tone: 'wait',
      text: '还没有结果',
      title:
        `${nameList(silent)} 已启用,但还没送回过诊断。` +
        '多数语言服务要等到第一次真用上它才启动 —— 按一次 ⌥. (跳定义)就会把它拉起来。' +
        // 正文已经把 `silent` 整个念了一遍,再进括号就是复读。
        note({ skipSilent: true })
    }
  }

  return counted(nameList(s.ready))
}
