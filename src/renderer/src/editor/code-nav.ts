// ─────────────────────────────────────────────────────────────────────────────
// 跳到定义(⌥.)的渲染层这一半 —— 问谁、怎么说、跳哪儿。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档。后端(真 language server)在主进程,
// 这边只做三件事:
//   ① 找到**此刻在编辑哪个文件、光标在哪儿**(下面那张登记表)
//   ② 问一次 `window.api.lsp.definition`
//   ③ 把结果变成屏幕上的一个动作或**一句具体的话**(§11)
//
// ## 为什么要一张登记表,不直接问 `monaco.editor.getEditors()`
//
// Monaco 认得出哪个编辑器有焦点(`hasTextFocus()`),但**认不出它在编辑哪个文件** ——
// `CodeEditor` 建 model 时没给 URI(`monaco.editor.create({value, language})`),于是
// 每个 model 的 uri 都是 `inmemory://model/N`。拿那个去问 LSP 等于问"文件 N 的定义在哪",
// 主进程那头会判成项目外的路径,一次都跳不成。
//
// 所以路径得由建编辑器的那一方自己报上来。表是模块级的 —— 同一时刻屏幕上可能有好几个
// 代码编辑器(「代码」tab 一个、右侧标签条上每个 file 标签各一个)。
//
// ## ⚠️ 这里**不负责**失败时说什么的最终文案以外的任何判断
//
// 「空结果不是失败」这条纪律在 shared/lsp.ts 那张四格真值表里。读那张表再改下面的
// `explain`:把 `locations` 为空一律当成失败,或者把 `problems` 非空一律当成全败,
// 都会让屏幕上说错话 —— 而说错话比不说更坏。

import type {
  LspDefinitionResult,
  LspDiagnostic,
  LspLocation,
  LspProblem,
  LspReference,
  LspSymbol,
  LspTextEdit
} from '../../../shared/lsp'

/** 一个活着的代码编辑器:Monaco 实例 + 它此刻在编辑哪份文件。 */
export interface CodeNavSite {
  /** 1-based 行/列;null = 这个编辑器此刻没有光标(还没挂好)。 */
  position(): { line: number; column: number } | null
  /** 编辑器里**此刻**的内容(§6:送 buffer,不读磁盘 —— 脏 buffer 不处理就是静默跳错行)。 */
  text(): string
  /** 项目相对路径。 */
  path: string
  projectId: string
  /** 这个编辑器此刻有没有文本焦点。 */
  focused(): boolean
  /**
   * 这个 model 是不是这块编辑器的。Monaco 那条入口(⌘点 / F12)用它 —— 那条路拿到的是
   * 一个 `ITextModel`,而**它认不出这个 model 对应哪个文件**(我们建 model 时没给 URI,
   * 全是 `inmemory://model/N`,见文件头)。
   *
   * 可选:只有真 Monaco 编辑器登记时才给得出来。给不出的 site 在那条路上会被跳过,
   * 而 ⌥. 那条路不受影响 —— 它靠的是焦点,不靠 model。
   */
  ownsModel?: (model: unknown) => boolean
  /**
   * **定义就在这份文件里**时,把光标挪过去 —— 不重新打开这个文件。1-based。
   *
   * ⚠️ 这不是一个"优化"。走 `deps.open`(= 编辑器的 `openFile`)重开同一个文件会
   *    **静默吞掉没保存的改动**:`openFile` 拦脏 buffer 的那道闸是
   *    `selRef.current !== rel`(editor/index.tsx:1622)—— **只在换到另一个路径时才拦**,
   *    而 `doOpen` 不管是不是同一个路径都无条件 `setContent(磁盘内容)` + `setDirty(false)`。
   *    2026-10-21 用 e2e/lsp-goto-probe.mjs 的 L4/L5 实测:敲进去的标记文本从编辑器里
   *    消失、磁盘上也从没出现过、**一句提示都没有**,而且**自动保存开着也一样**
   *    (那道闸压根没检查 autoSave,它写在"换文件"那个分支里)。
   *
   * ⚠️ 这也正是 Monaco 自己那条入口(⌘点 / F12)的做法:`registerEditorOpener` 对同文件
   *    `return false`,让 Monaco 走原生路(见 monaco-lsp.ts)。两条入口行为一致,不是巧合。
   *
   * 可选:给不出来的 site(测试替身)退回 `deps.open`,也就是退回旧行为。
   *
   * ⚠️ **`focus` 默认 true,但「单子还开着」的那一档必须给 false。** ⌥. 是按一下就落地,
   *    抢焦点是对的(不抢的话人得再点一次代码区才能接着用键盘)。但 ⌥M j s 的符号单子是
   *    `followAuto` —— 单子一开就自动预览第一条,这一趟 `reveal` 要是抢了焦点,**后面的
   *    ↑↓ 和回车全打到编辑器里去了**,单子看着开着却不听键盘(2026-10-21 e2e 实测,
   *    `document.activeElement` 在单子刚弹出来、一个键都还没按的时候就已经是 Monaco 了)。
   */
  reveal?: (line: number, column: number, opts?: { focus?: boolean }) => void
  /**
   * 把一份改动应用到**这块编辑器的 buffer 里**(改名用)。回 false = 没应用上。
   *
   * ⚠️ 这是改名那条路上「开着的文件」那一半。它存在的理由不是省一次磁盘写:
   *    ① 这份 buffer 可能是**脏的**,而 edits 的行列号正是按它算出来的 —— 去改磁盘上
   *       那份旧内容,改的是**错的位置**,两边都不报错;
   *    ② 走编辑器的 `executeEdits` 之后 **⌘Z 能一次撤回来**。写磁盘撤不回。
   *
   * 可选:给不出来的 site(测试替身)那份文件会退回"走磁盘",也就是带上 ① 那个风险。
   */
  applyEdits?: (edits: readonly LspTextEdit[]) => boolean
  /**
   * 把某个 server 这一组诊断画到这块编辑器上(P3-c2)。**整组覆盖**,不是追加。
   *
   * ⚠️ `serverId` 必须原样当 Monaco 的 marker `owner` 用,**不许合并**:tsserver 和
   *    eslint 会在同一个位置各报一条「变量没用到」,但修法不一样。整段理由在主进程那侧
   *    `lsp/doc-buffers.ts` 的顶注。
   *
   * 可选:给不出来的 site(测试替身、非 Monaco 的预览面板)就是不画 —— 不画是干净的,
   * 画错位置才是灾难。
   */
  setMarkers?: (serverId: string, items: readonly LspDiagnostic[]) => void
  /** 这块编辑器露在屏幕上吗(常驻的那份,右侧换成别的标签时只是藏起来)。 */
  visible?: () => boolean
}

/**
 * 哪些 site 正在编辑这份文件。诊断推送(P3-c2)的唯一入口。
 *
 * ⚠️ 回的是**一组**不是一个:同一份文件可以同时开在两块编辑器里(分屏)。只找第一个的话,
 *    另一块上的红线永远不出现,而且用户会以为"这半边没问题"。
 *
 * ⚠️⚠️ **空串 `''` 是通配,不是一个普通的 id** —— 这是 2026-10-23 真 Electron 探针(D 组)
 *    抓到的,抓到之前整个诊断功能在真应用里**一条红线都画不出来**,而且全链路一声不吭:
 *
 *      · 编辑器这一侧:`FilePreviewPane` 的 `projectId` prop 是可选的(monaco-views.tsx
 *        `projectId ?? ''`)—— 预览面板拿的是 `activeTab.projectId`,给不出来就是 `''`。
 *      · 主进程那一侧:`lsp-ipc.ts` 的 `idForRequest('')` 把它**解析成当前项目的真 id**,
 *        整条请求因此是通的(⌥. 跳转一直好好的,就是这个原因)。
 *      · 回程那一侧:推送里带的是**解析后**的那个 id(`'pA'`),而 site 手上还是 `''`。
 *
 *    于是 `'' === 'pA'` 为假,`matched: 0`,`setMarkers` 一次都没被叫到。失败的形状是
 *    "什么都没发生",没有异常、没有回显、DOM 里连一个节点都不多 —— 单测全绿(替身 site
 *    的 projectId 是测试自己填的,两边天然一致),探针第一次真跑才露出来。
 *
 *    修法是在**这儿**认下 `''` 的语义:它的意思本来就是「当前项目」,和主进程
 *    `idForRequest` 的读法一致。代价说清楚:同时开着另一个项目、而且相对路径一模一样的
 *    第二块编辑器时,`''` 这块会连带吃到那边的红线(整组覆盖,下一包就换回来)。彻底
 *    堵住要让渲染层永远送真 id,那是 FilePreviewPane 调用方的事,不在 c2-1 范围内。
 */
export function sitesForDoc(projectId: string, path: string): CodeNavSite[] {
  const out: CodeNavSite[] = []
  for (const get of sites) {
    const s = get()
    if (s.path !== path) continue
    if (s.projectId !== projectId && s.projectId !== '') continue
    out.push(s)
  }
  return out
}

/** 哪个 site 持有这个 model。Monaco 那条入口(⌘点 / F12)的唯一入口。 */
export function siteForModel(model: unknown): CodeNavSite | null {
  for (const get of sites) {
    const s = get()
    if (s.ownsModel?.(model)) return s
  }
  return null
}

const sites = new Set<() => CodeNavSite>()
/**
 * 最后一个**获得过**文本焦点的编辑器。
 *
 * ⚠️ 不能只认 `focused()`:⌥. 这一记带 focusFirst(主进程会先把焦点抢回渲染层,见
 *    shortcut-router.ts),而"抢回渲染层"落到的是 window / body,**不是**那个编辑器 ——
 *    于是按下那一刻 `hasTextFocus()` 全是 false,一个编辑器都挑不出来,表现是
 *    「按了没反应」。留一个"刚才是谁"兜底。
 */
let lastFocused: (() => CodeNavSite) | null = null

/** 登记一个活着的代码编辑器。回一个注销函数(卸载时必须叫,否则表里会攒死引用)。 */
export function registerCodeNavSite(get: () => CodeNavSite): () => void {
  sites.add(get)
  return () => {
    sites.delete(get)
    if (lastFocused === get) lastFocused = null
  }
}

/** 编辑器拿到焦点时叫一声。见 `lastFocused` 的注释 —— 这是 ⌥. 能挑对人的唯一依据。 */
export function noteCodeNavFocus(get: () => CodeNavSite): void {
  lastFocused = get
}

/** 此刻该问哪个编辑器。先认真有焦点的,再退回"刚才那个",都没有就 null。 */
export function activeCodeNavSite(): CodeNavSite | null {
  for (const get of sites) {
    const s = get()
    if (s.focused()) return s
  }
  if (lastFocused && sites.has(lastFocused)) return lastFocused()
  // 只剩一个编辑器时就是它 —— 「屏幕上只有一个代码编辑器」是最常见的情况,
  // 这时候还因为"没人报过焦点"而拒绝回答,纯属把一个能办的事办砸。
  if (sites.size === 1) return [...sites][0]!()
  return null
}

/** 同上,但只认露在屏幕上的 —— 要把光标送过去的命令用它:光标送不进一块藏着的编辑器,还不报错。 */
export function visibleCodeNavSite(): CodeNavSite | null {
  const live = [...sites].filter((get) => get().visible?.() !== false)
  const pick = live.find((get) => get().focused()) ?? live.find((get) => get === lastFocused) ?? live[0]
  return pick?.() ?? null
}

/** 单测用:把表清空。产品代码别叫。 */
export function __resetCodeNavSites(): void {
  sites.clear()
  lastFocused = null
}

// ── 说人话(§11 那张表) ────────────────────────────────────────────────────────

/**
 * 一条 problem → 屏幕上的一句话。
 *
 * ⚠️ 每一行都是**不同的一句话**,这是 §11 整节的全部意义。合并任意两行的代价是:用户看到
 *    一句放之四海而皆准的「跳不过去」,而他本来可以从那句话里知道该装什么、该开什么开关、
 *    还是该去看 server 的 stderr。
 *
 * ⚠️ 不说「失败」「错误」这类词 —— 其中好几行根本不是错误(没装、没开),说成错误会让人
 *    去查一个不存在的故障。
 */
export function explainProblem(p: LspProblem, keyHint = '⌥.'): string {
  switch (p.kind) {
    case 'globally-disabled':
      return '语言服务总开关是关着的 —— 设置 → 语言服务里打开'
    case 'project-disabled':
      // 和上一条的差别是**去哪儿开**:那条要开的是全局那一档,这条只关这个项目。
      // 说成同一句的话,用户会去把全局那个本来就开着的开关再开一遍。
      return '这个项目关掉了语言服务 —— 设置 → 语言服务里可以单独给它开回来'
    case 'no-spec':
      return `${p.ext} 还没有配语言服务 —— 在项目的 .selena/lsp.json 里加一条就能用`
    case 'not-installed':
      return p.install?.kind === 'system'
        ? `${p.serverName} 还没装 —— ${p.install.hint}`
        : `${p.serverName} 还没装 —— 设置 → 语言服务里可以装`
    case 'needs-opt-in':
      // ⚠️ 问得**具体**:说的是「这个项目的 <server 名>」,不是「这个项目的语言服务」。
      //    后者让人没法回答 —— 他不知道代价落在哪儿、会起几个进程。
      //
      // ⚠️ `keyHint` 必须是**用户刚才按的那一记**。写死 ⌥. 的话,按 ⌥⇧/ 找引用的人
      //    会被告知去按 ⌥. —— 而 ⌥. 那一记确实也能开,但开完跳的是定义,他要的列表
      //    没出来,于是看起来像"照着提示做了,还是没用"。确认那条路也只认同一个动作
      //    (见 `pendingOptIn` 的 `action`),两处必须说同一件事。
      return `这个项目还没开 ${p.serverName} —— 再按一次 ${keyHint} 就开(会起一个后台进程)`
    case 'disabled':
      return `${p.serverId} 在这个项目上是关着的 —— 设置 → 语言服务里可以开回来`
    // ⚠️ 这一条**没有修法**,所以一个"去装 / 去开 / 去加一条"都不许有(整段理由在
    //    `LspProblem.rename-unsupported` 的注释里)。指一个方向会让人白忙一趟:
    //    它已经装好了、开着、正跑着,只是这个 server 不提供改名这件事。
    case 'rename-unsupported':
      return `${p.serverName} 不提供改名 —— 这个语言的服务没有这项能力`
    case 'spawn-failed':
      return `${p.serverId} 起不来(退出码 ${p.exitCode ?? '—'})${tail(p.stderr)}`
    case 'handshake-timeout':
      return `${p.serverId} 起来了但 ${Math.round(p.ms / 1000)} 秒内没回话 —— 大工程第一次要久一点,再按一次试试`
    // ⚠️ 和上面那句的区别是**要不要再按一次**:超时值得再试,被拒不值得 —— 它已经
    //    给了确定的答案。所以这里一个字的"再试试"都不能有,而要把它说的原话摆出来。
    case 'handshake-rejected':
      return `${p.serverId} 拒绝了握手(${p.code}):${p.message.slice(0, 160)}`
    case 'request-timeout':
      return `${p.serverId} ${Math.round(p.ms / 1000)} 秒内没给出定义 —— 它可能还在建索引`
    case 'crashed':
      return `${p.serverId} 崩了(退出码 ${p.exitCode ?? '—'})${tail(p.stderr)}`
    case 'no-root':
      return `${p.serverId} 判不出工程根 —— 找过 ${p.tried.join(' / ') || '(没有标记文件)'};在 .selena/lsp.json 里指一个`
    // ⚠️ 这句话的落点是**「它答了,答案是空的」**,不是「它没起来」。所以措辞必须
    //    先否掉人最可能的那个猜测(「是不是没装好」),再给那条命令 —— 否则他会去
    //    重装一个已经装好、正跑着的东西(整段在 LspProblem 的 'no-compile-db')。
    case 'no-compile-db':
      return `${p.serverName} 起来了,但这个工程根下没有 ${p.wanted.join(' / ')} —— 没有编译参数它只能看单个文件,跨文件跳不过去。生成一份:${p.hint}`
    // ⚠️ 四种分开说。它们的修法毫无关系(`LspProblem.remote-failed` 的注释里有全表),
    //    最常见的 `stale-node` 要是混进一句笼统的「远程跳转失败」,人会去重启 VM ——
    //    而真正要做的只是断开重连一次,让控制面把新 bundle 推上去。
    case 'remote-failed':
      switch (p.why) {
        case 'unreachable':
          return `连不上节点「${p.harnessId}」—— 代码在那台机器上,先把它开起来`
        case 'stale-node':
          return `节点「${p.harnessId}」上的程序比这边旧,还不认识语言服务 —— 断开重连一次会自动推新的`
        case 'refused':
          return `节点「${p.harnessId}」拒绝了这次请求${p.detail ? `:${p.detail.slice(0, 120)}` : ''}`
        default:
          return `节点「${p.harnessId}」回的东西形状不对 —— 两边版本对不上,日志里有细节`
      }
  }
}

/** stderr 的头一行。§11 要的就是这个 —— 起不来的原因基本都在第一行。 */
function tail(stderr: string): string {
  const first = stderr.split('\n').find((l) => l.trim())
  return first ? `:${first.trim().slice(0, 120)}` : ''
}

/**
 * 整个结果 → 一句回显(null = 没什么可说的,别占那条回显栏)。
 *
 * 四格真值表(shared/lsp.ts)在这儿落地:
 *  · 有结果、没问题 → **不说话**。跳过去了,屏幕上本来就看得见
 *  · 有结果、有问题 → 部分成功,跳了,但把问题提一句
 *  · 没结果、没问题 → **「这里没有定义」**,这不是错误
 *  · 没结果、有问题 → 逐条说
 */
export function explain(r: LspDefinitionResult): string | null {
  return explainAsked(r, r.locations.length, { empty: '这里没有定义' })
}

/**
 * 四格真值表的通用版 —— definition / references / symbols 三条路共用。
 *
 * ⚠️ 空结果那一格的话**每条路都不一样**,所以 `empty` 是必填的:
 *    「这里没有定义」/「没有谁用到它」/「这份文件里没有符号」—— 说成同一句
 *    (比如一律说「没有结果」)就把三件完全不同的事抹平了。
 *
 * @param found 这次拿到几条结果(0 = 空)
 */
export function explainAsked(
  r: { asked: string[]; problems: LspProblem[] },
  found: number,
  opts: { empty: string; keyHint?: string }
): string | null {
  const words = r.problems.map((p) => explainProblem(p, opts.keyHint))
  if (found > 0) return words.length > 0 ? words.join(';') : null
  if (words.length > 0) return words.join(';')
  // 问过了,它说没有。和"压根没问"是两句话 —— 所以这里要看 `asked` 而不是 problems 为空。
  return r.asked.length > 0 ? opts.empty : '没有能回答这个文件的语言服务'
}

// ── 跳 ──────────────────────────────────────────────────────────────────────────

export interface GotoDeps {
  /** 回显一句话。 */
  message: (s: string) => void
  /** 跳之前把"此刻在哪儿"推进跳转环 —— ⌥, 跳回来靠的就是它。 */
  pushJump: () => void
  /** 真正落到那儿。`path` 是项目相对路径(`outside` 的那种不会走到这儿)。 */
  open: (path: string, line: number, projectId: string) => void
  /** 多个候选时让用户挑。不给就退回"跳第一条"。 */
  choose?: (locs: LspLocation[]) => void
  /** 用户对某个 server 表态(就地开)。 */
  optIn?: (serverId: string, projectId: string) => Promise<void>
  /** 没有定义可跳时再问一次:这一行里有没有「路径:行号」(注释、日志、md 源码里常有)。
   *  `at` = 光标在行里的第几个字符(0 起)。开了就回 true。 */
  openRef?: (line: string, at: number) => boolean
}

/**
 * Monaco 那条入口(⌘点 / F12)要用的那三个口子。
 *
 * 为什么要一张**模块级**的寄存表,而不是像 ⌥. 那样由 App 直接传参:装 Monaco 那套
 * (`editor/monaco-lsp.ts`)必须 `import` monaco 本体 —— 而 App.tsx **刻意不 import monaco**
 * (那是个 12MB 的 chunk,只有预览面板展开时才拉,见 App.tsx 里 `.pane--preview` 那段注释)。
 * App 静态 import monaco-lsp 就等于把那 12MB 拉回启动路径上,一个 LSP 功能换掉整个懒加载。
 *
 * 于是反过来:App 把口子**放进这张表**(这文件不碰 monaco),monaco-views 建第一块编辑器时
 * 再去装 —— 装的时刻必定在 monaco chunk 已经加载之后。
 */
export interface CodeNavDeps {
  message: (s: string) => void
  pushJump: () => void
  open: (path: string, line: number, projectId: string) => void
}

let navDeps: CodeNavDeps | null = null

/** App 启动时放一次。 */
export function setCodeNavDeps(d: CodeNavDeps | null): void {
  navDeps = d
}

/**
 * 取口子。**每次用之前现取**,不要在 install 的时候取一次存起来 ——
 * 装 Monaco 那套发生在"第一块代码编辑器挂上来"的时刻,而 App 放口子发生在它自己的
 * effect 里,两者的先后没有保证。install 时取一次存住,快的那次就会永远存着 null。
 */
export function codeNavDeps(): CodeNavDeps | null {
  return navDeps
}

/**
 * 「刚才那一记 ⌥. 提出要开哪个 server」。按第二下时用它 —— 这是本仓既有的
 * 「再按一次就真的跑」惯用法(App.tsx 里确认类命令同一套)。
 *
 * ⚠️ 带上 `projectId` 和 `path`:不带的话,在 A 项目按一下 ⌥. 看到提示、切到 B 项目再按
 *    一下,就会在 B 项目上把 A 想开的那个 server 开了 —— 一次无声的越权。
 *
 * ⚠️ 还要带上**光标位置**。只认 projectId+path 的话,同一个文件里还有一条越权路径:
 *    在符号 A 上按 ⌥. 看到「再按一次就开」,用户**没打算答应**,把光标挪到符号 B 上想查 B ——
 *    这一下会被当成"答应了",server 就这么起来了。确认的语义是「在**刚才那个地方**再按一次」,
 *    光标挪了就不是同一个问题了。
 *
 * ⚠️ 还要带上**是哪一记键**(`action`)。三条路(⌥. 跳定义 / ⌥⇧/ 找引用 / ⌥M j s 跳符号)
 *    共用这一个格子,不带 action 的话:按 ⌥. 看到「再按一次就开」、**没打算答应**,
 *    转手按 ⌥⇧/ 想干别的 —— 那一下会被当成对上一个问题的"是"。确认的语义是
 *    「**把刚才那一记**再按一次」,换了一记键就不是同一个问题了。
 */
let pendingOptIn: {
  serverId: string
  projectId: string
  path: string
  line: number
  column: number
  action: NavAction
} | null = null

/** 单测用。 */
export function __resetPendingOptIn(): void {
  pendingOptIn = null
}

/** 四条键盘入口。`pendingOptIn` 的确认、提示文案里那一记键,都按它分。 */
export type NavAction = 'definition' | 'references' | 'symbols' | 'rename'

/**
 * 提示里要让用户"再按一次"的那一记键。
 *
 * ⚠️ 必须和 `shared/store.ts` 的默认键位一致。用户改过键位的话这里就说错了 ——
 *    已知缺口,代价是一句提示指向一个他没绑的键。要修得把 keybinds 的当前值传进来,
 *    那会让 code-nav 依赖整个设置 store;现在不值得,但别假装它没问题。
 */
const KEY_HINT: Record<NavAction, string> = {
  definition: '⌥.',
  references: '⌥⇧/',
  symbols: '⌥M j s',
  rename: '⌥⇧R'
}

/**
 * 三条路共用的开场:挑出该问哪个编辑器 → 拿光标 → 处理「这一下是不是在答应上一次的提问」。
 *
 * 返回 null = 已经说过话了,调用方直接收工。
 */
async function prelude(
  action: NavAction,
  deps: { message: (s: string) => void; optIn?: (serverId: string, projectId: string) => Promise<void> },
  needsPosition: boolean
): Promise<{ site: CodeNavSite; line: number; column: number } | null> {
  const site = activeCodeNavSite()
  if (!site) {
    // 焦点不在任何代码编辑器上。**说一句**而不是静默 —— 在聊天框里按这几记是很自然的
    // 误触,一声不吭会被读成"这个键坏了"。
    deps.message(`${KEY_HINT[action]} 要在代码编辑器里按 —— 先点一下代码那一侧`)
    return null
  }
  const pos = site.position()
  if (!pos && needsPosition) {
    deps.message('编辑器里还没有光标 —— 先在要查的符号上点一下')
    return null
  }
  // 不要位置的那条路(跳符号问的是整份文件)用 0/0 占位 —— 它和下面确认时用的是
  // 同一个值,所以"光标挪了就不算同一个问题"那条纪律在它身上自然退化成"文件没换就算",
  // 这正是它该有的语义。
  const line = pos?.line ?? 0
  const column = pos?.column ?? 0

  // 第二下:用户对上一条 needs-opt-in 说了"开"。
  const pend = pendingOptIn
  pendingOptIn = null
  if (
    pend &&
    pend.action === action &&
    pend.projectId === site.projectId &&
    pend.path === site.path &&
    pend.line === line &&
    pend.column === column &&
    deps.optIn
  ) {
    await deps.optIn(pend.serverId, pend.projectId)
    // 开完**立刻重问一次**,不要求用户再按第三下 —— 他按第二下的意图就是"开了然后看结果"。
  }
  return { site, line, column }
}

/**
 * 记下"下一记同样的键要开谁"。
 *
 * 只认**第一条** needs-opt-in:一个文件被三个 server 认领、三个都没表过态时,
 * 一次问三个等于没问 —— 一条一条来,每次都是一个能回答的问题。
 */
function notePendingOptIn(
  action: NavAction,
  problems: readonly LspProblem[],
  site: CodeNavSite,
  line: number,
  column: number
): LspProblem | undefined {
  const ask = problems.find((p) => p.kind === 'needs-opt-in')
  if (ask && ask.kind === 'needs-opt-in') {
    pendingOptIn = { serverId: ask.serverId, projectId: site.projectId, path: site.path, line, column, action }
  }
  return ask
}

/**
 * ⌥. 的全部。
 *
 * 返回值只给单测看 —— 产品路径上该发生的事(跳 / 回显 / 开开关)都已经在里面做完了。
 */
export async function gotoDefinition(deps: GotoDeps): Promise<'jumped' | 'asked' | 'said' | 'nowhere'> {
  const at = await prelude('definition', deps, true)
  if (!at) return 'nowhere'
  const { site, line, column } = at

  const res = await window.api.lsp.definition({
    path: site.path,
    line,
    column,
    text: site.text(),
    projectId: site.projectId
  })

  const ask = notePendingOptIn('definition', res.problems, site, line, column)
  const word = explain(res)

  if (res.locations.length === 0) {
    // 正在问「要不要开这个 server」时不抢:那句话等着他再按一次来答应。
    if (!ask && deps.openRef?.(site.text().split('\n')[line - 1] ?? '', column - 1)) return 'jumped'
    if (word) deps.message(word)
    return ask ? 'asked' : 'said'
  }

  // 够不着的那些(项目外)不能当成落点 —— 但**也不能丢掉**(§11)。
  const reachable = res.locations.filter((l) => !l.outside)
  if (reachable.length === 0) {
    const first = res.locations[0]!
    deps.message(`定义在项目外:${first.path}:${first.line} —— 这儿够不到(文件沙箱只认项目内)`)
    return 'said'
  }

  // ⚠️ `pushJump` 必须在 `open` **之前** —— 推的是"我刚才在哪儿",open 之后再推
  //    推进去的是目的地,于是 ⌥, 跳回来会跳到自己身上(一个看起来像"返回失效"的 bug)。
  deps.pushJump()

  if (reachable.length > 1 && deps.choose) deps.choose(reachable)
  else {
    const t = reachable[0]!
    // 定义就在这份文件里 ⇒ 就地挪光标,**不重开文件**。理由在 `CodeNavSite.reveal` 的
    // 注释里(重开会静默吞掉没保存的改动,实测过)。`reveal` 给不出来时退回旧行为 ——
    // 退回去是"有这个 bug",不是"崩掉",这个取舍对测试替身是必要的。
    if (t.path === site.path && site.reveal) site.reveal(t.line, t.column)
    else deps.open(t.path, t.line, site.projectId)
  }
  if (word) deps.message(word)
  return 'jumped'
}

// ── 找引用(⌥⇧/) ───────────────────────────────────────────────────────────────

export interface ReferencesDeps {
  message: (s: string) => void
  pushJump: () => void
  open: (path: string, line: number, projectId: string) => void
  /** 引用列表进 helm 单子。给不出来时只回显一句计数 —— 能用,只是用不顺。 */
  list?: (refs: LspReference[], truncated?: number) => void
  optIn?: (serverId: string, projectId: string) => Promise<void>
}

/**
 * ⌥⇧/ 的全部(emacs 的 `M-?` = xref-find-references)。
 *
 * ⚠️ **拿到一条也开单子,不直接跳过去。** 这跟 ⌥. 是相反的取舍,因为问的问题不一样:
 *    ⌥. 问的是"它定义在哪"(导航),一条就是答案;⌥⇧/ 问的是"都有谁在用它"(查看),
 *    而「只有一处」恰恰是一个**重要的答案** —— 多半就是定义自己,意思是没人用它了。
 *    直接把人跳到那一处,他看到的是"跳到了定义",而不是"这个符号没人用" ——
 *    同一个事实,读出来是两件事。
 */
export async function findReferences(deps: ReferencesDeps): Promise<'listed' | 'asked' | 'said' | 'nowhere'> {
  const at = await prelude('references', deps, true)
  if (!at) return 'nowhere'
  const { site, line, column } = at

  const res = await window.api.lsp.references({
    path: site.path,
    line,
    column,
    text: site.text(),
    projectId: site.projectId
  })

  const ask = notePendingOptIn('references', res.problems, site, line, column)
  const word = explainAsked(res, res.references.length, {
    empty: '没有谁用到它',
    keyHint: KEY_HINT.references
  })

  if (res.references.length === 0) {
    if (word) deps.message(word)
    return ask ? 'asked' : 'said'
  }

  // ⚠️ 截断了就**必须说出来**,而且要在这儿说 —— 单子本身没地方放这句话。
  //    不说的话用户会把「500 处」读成「一共 500 处」,然后据此下一个错结论。
  //    见 `LspReferencesResult.truncated` 的注释。
  const words = [
    ...(word ? [word] : []),
    ...(res.truncated ? [`共 ${res.truncated} 处,只列出前 ${res.references.length} 处`] : [])
  ]

  // 推环在开单子**之前** —— 同 ⌥.:单子上 follow 一走人就已经被滚到别处了,
  // 那之后再推,推进去的是候选的位置而不是"我刚才在哪儿"。
  deps.pushJump()

  if (deps.list) deps.list(res.references, res.truncated)
  else {
    // 没有单子时的退路:至少别把人扔在原地不知道发生了什么。
    words.push(`${res.references.length} 处引用(这儿列不出来)`)
  }
  if (words.length > 0) deps.message(words.join(';'))
  return 'listed'
}

// ── 文件内跳符号(⌥M j s) ───────────────────────────────────────────────────────

export interface SymbolsDeps {
  message: (s: string) => void
  pushJump: () => void
  open: (path: string, line: number, projectId: string) => void
  /**
   * 符号表进 helm 单子。
   *
   * `reveal` 是**落点** —— 调用方拿它去跳,不要自己去 `open` 那份文件:符号全在
   * **当前这份**文件里,而重开当前文件会静默吞掉没保存的改动(见 `CodeNavSite.reveal`)。
   *
   * ⚠️ **单子还开着的那一趟(follow / followAuto)要传 `{ focus: false }`**,不然焦点被
   *    编辑器抢走,↑↓ 和回车全打到代码里去 —— 见 `CodeNavSite.reveal` 的第二条 ⚠️。
   *    回车真跳那一趟(`go`)才用默认的抢焦点。
   */
  list?: (
    symbols: LspSymbol[],
    reveal: (line: number, column: number, opts?: { focus?: boolean }) => void
  ) => void
  optIn?: (serverId: string, projectId: string) => Promise<void>
}

/**
 * ⌥M j s 的全部(emacs 里这叫 imenu)。
 *
 * ⚠️ 和另外两条的形状差异:**它不看光标**,问的是整份文件。所以在一份刚打开、还没点过
 *    的文件上按它也该管用 —— `prelude` 的 `needsPosition` 给 false 就是为了这个。
 */
export async function gotoSymbol(deps: SymbolsDeps): Promise<'listed' | 'asked' | 'said' | 'nowhere'> {
  const at = await prelude('symbols', deps, false)
  if (!at) return 'nowhere'
  const { site, line, column } = at

  const res = await window.api.lsp.symbols({
    path: site.path,
    text: site.text(),
    projectId: site.projectId
  })

  const ask = notePendingOptIn('symbols', res.problems, site, line, column)
  const word = explainAsked(res, res.symbols.length, {
    empty: '这份文件里没有符号',
    keyHint: KEY_HINT.symbols
  })

  if (res.symbols.length === 0) {
    if (word) deps.message(word)
    return ask ? 'asked' : 'said'
  }

  deps.pushJump()

  // 落点:就地挪光标。`reveal` 给不出来(测试替身)才退回重开文件 —— 退回去是
  // "带着那个脏 buffer 的 bug",不是"崩掉",这个取舍对替身是必要的。
  const reveal = (l: number, c: number, opts?: { focus?: boolean }): void => {
    if (site.reveal) site.reveal(l, c, opts)
    else deps.open(site.path, l, site.projectId)
  }

  if (deps.list) deps.list(res.symbols, reveal)
  else deps.message(`${res.symbols.length} 个符号(这儿列不出来)`)
  if (word) deps.message(word)
  return 'listed'
}

// ── 改名(⌥⇧R) ─────────────────────────────────────────────────────────────────
//
// 五步。**每一步都可能半路停下,而且停下来的理由各不相同** —— 这是这条路和另外三条
// 最大的差别:那三条最坏是"没跳成",这一条最坏是**改了一半**。
//
//   ① prepareRename  这儿能不能改、输入框预填什么
//   ② ask            问新名字(用户可以取消)
//   ③ rename         问出一份还没落盘的清单(可能是空的:server 说这儿没什么可改)
//   ④ confirm        把清单给人看一眼(可选;#79 的 helm 预览)
//   ⑤ apply          开着的走 executeEdits、没开的走磁盘 —— **两条路**

export interface RenameDeps {
  message: (s: string) => void
  /** 预览单子上那一条时的落点(别的文件);当前这份文件由 `renameSymbol` 自己就地挪光标。 */
  open: (path: string, line: number, projectId: string) => void
  /**
   * 问新名字。回 null = 用户取消(**什么都别做,也别说话** —— 他自己按的 esc)。
   *
   * ⚠️ `initial` 是 server 给的 `placeholder`,不是从 buffer 里切的那段字。两者可能
   *    不一样(Rust 的 `r#type`),切出来的那段带着语法噪声,用户得先删掉才能打字。
   */
  ask: (opts: { title: string; initial: string }) => Promise<string | null>
  /**
   * 改动清单给人看一眼。回 false = 他反悔了。**给不出来就直接改** —— 退回去是
   * "少了一道预览",不是"崩掉"。
   */
  confirm?: (
    edits: readonly LspTextEdit[],
    info: {
      by: string | null
      newName: string
      /** 这个路径此刻开着没 —— 单子上要把"撤得回来 / 撤不回来"画出来。 */
      isOpen: (path: string) => boolean
      /** 看一眼那一处。当前文件就地挪光标(**不重开**,否则吃掉脏 buffer),别的文件才开。 */
      preview: (path: string, line: number, column: number) => void
    }
  ) => Promise<boolean>
  optIn?: (serverId: string, projectId: string) => Promise<void>
}

/**
 * ⌥⇧R 的全部(emacs 的 `M-x lsp-rename`)。
 *
 * 返回值只给单测看。`'renamed'` 的意思是**至少写成了一处**,不是"全成了" ——
 * 部分失败也会走到那一支,而那时候回显里已经把哪几份没改成说出来了。
 */
export async function renameSymbol(
  deps: RenameDeps
): Promise<'renamed' | 'asked' | 'said' | 'nowhere' | 'cancelled'> {
  const at = await prelude('rename', deps, true)
  if (!at) return 'nowhere'
  const { site, line, column } = at
  const req = { path: site.path, line, column, text: site.text(), projectId: site.projectId }

  // ── ① 这儿能不能改 ──
  const pre = await window.api.lsp.prepareRename(req)
  const preAsk = notePendingOptIn('rename', pre.problems, site, line, column)
  // `canRename: false` 是**唯一**真正的"停"—— 它的来源只有一个:server 明确回了 null。
  if (!pre.canRename) {
    deps.message('这儿改不了名字 —— 把光标放到要改的那个符号上')
    return 'said'
  }
  // ⚠️ 「一个 server 都没答上」**不是**停下来的理由,这是这条路上最容易写错的一格:
  //    `prepareRename` 是一项**独立于 `rename` 的能力**,一大批 server 只报
  //    `renameProvider: true`(没有 `prepareProvider`)—— 它们改得了名,只是答不了
  //    "这儿能不能改"这一问。在这儿收工的话,那些语言的改名**整条路永远不通**,
  //    而屏幕上说的是「没有能回答这个文件的语言服务」,一句彻底的假话。
  //
  //    分得开的判据是 `problems`:闸拦下来的(总开关、没装、没表过态)必定留下一条,
  //    "这个 server 没有 prepareRename"则什么都不留 —— 后者继续往下走,输入框空着开。
  if (pre.asked.length === 0 && pre.problems.length > 0) {
    const word = explainAsked(pre, 0, { empty: '这儿改不了名字', keyHint: KEY_HINT.rename })
    if (word) deps.message(word)
    return preAsk ? 'asked' : 'said'
  }

  // ── ② 问新名字 ──
  // ⚠️ `placeholder` 给不出来时退回"从 buffer 里按 range 切一刀",再不行就空串。
  //    空串不是失败:用户自己打字就是了。
  const initial = pre.placeholder ?? sliceRange(site.text(), pre.range) ?? wordAt(site.text(), line, column) ?? ''
  const next = await deps.ask({ title: '改成什么名字', initial })
  // ⚠️ null 和空串都算取消,而且**一句话都不说**。他刚按了 esc,再回显一句
  //    「取消了」是在告诉他一件他比谁都清楚的事。
  if (next === null || next === '' || next === initial) return 'cancelled'

  // ── ③ 问出清单 ──
  const res = await window.api.lsp.rename({ ...req, newName: next })
  const ask = notePendingOptIn('rename', res.problems, site, line, column)
  const word = explainAsked(res, res.edits.length, {
    empty: '这个符号没有可改的地方',
    keyHint: KEY_HINT.rename
  })
  if (res.edits.length === 0) {
    if (word) deps.message(word)
    return ask ? 'asked' : 'said'
  }

  // ── ④ 看一眼 ──
  if (deps.confirm) {
    const info = {
      by: res.by,
      newName: next,
      isOpen: (path: string): boolean => sitesFor(path, site.projectId).length > 0,
      preview: (path: string, l: number, c: number): void => {
        // 当前这份文件**就地挪光标**。重开它会吞掉没保存的改动(`CodeNavSite.reveal`
        // 的注释里有实测),而此刻那个脏 buffer 正是这份清单算出来的依据 —— 吃掉它
        // 等于让下一步的 edits 落在一份不一样的内容上。
        if (path === site.path && site.reveal) site.reveal(l, c, { focus: false })
        else deps.open(path, l, site.projectId)
      }
    }
    if (!(await deps.confirm(res.edits, info))) return 'cancelled'
  }

  // ── ⑤ 两条落盘路 ──
  const done = await applyRenameEdits(res.edits, site.projectId)

  // ⚠️ 被拒掉的那两类**必须说**,哪怕改成功了 —— 说的正是"这一刀没改全"。
  //    见 `LspRenameResult.refusedFileOps` / `refusedOutside` 的注释。
  const words = [
    ...(word ? [word] : []),
    ...(res.refusedFileOps > 0
      ? [`${res.by ?? '语言服务'}还要求改 ${res.refusedFileOps} 处文件名/新建文件,没有执行 —— 那几处要手工改`]
      : []),
    ...(res.refusedOutside > 0 ? [`有 ${res.refusedOutside} 处改动落在项目外,没有执行`] : []),
    ...done.words
  ]
  if (words.length > 0) deps.message(words.join(';'))
  return done.written > 0 ? 'renamed' : 'said'
}

/**
 * 按「这个文件此刻开着没」把清单分成两摞,各走各的路。
 *
 * ⚠️ 分法是**按 site 查**,不是按"我猜它开着" —— `sites` 那张表是渲染层唯一知道
 *    哪些 buffer 活着的地方。查不到就当没开,走磁盘。
 */
async function applyRenameEdits(
  edits: readonly LspTextEdit[],
  projectId: string
): Promise<{ written: number; words: string[] }> {
  const inEditor = new Map<string, LspTextEdit[]>()
  const onDisk: LspTextEdit[] = []
  for (const e of edits) {
    const open = sitesFor(e.path, projectId)
    if (open.length === 0) {
      onDisk.push(e)
      continue
    }
    const list = inEditor.get(e.path)
    if (list) list.push(e)
    else inEditor.set(e.path, [e])
  }

  const words: string[] = []
  let written = 0

  // 开着的那摞:走 `executeEdits`(⌘Z 撤得回来,脏 buffer 不被吃掉)。
  // ⚠️ 同一份文件可能同时开在两块编辑器里(「代码」tab 一块、右侧标签条上一块),
  //    它们各有各的 model 和内容 —— **两块都要改**。只改一块的话,另一块里还是旧
  //    名字,而谁后保存谁赢:用户会看到自己刚改好的名字又变回去了。
  for (const [path, list] of inEditor) {
    const ok = sitesFor(path, projectId)
      .map((s) => s.applyEdits?.(list) ?? false)
      .some(Boolean)
    if (ok) written += 1
    else onDisk.push(...list) // 那块编辑器给不出 applyEdits ⇒ 退回磁盘那条路
  }

  // 没开的那摞:主进程写磁盘(fs.write + expectMtime,冲突检测在那一层)。
  if (onDisk.length > 0) {
    const r = await window.api.lsp.applyRename({ projectId, edits: onDisk })
    written += r.written.length
    // ⚠️ 两类分开说(修法不同,见 `LspApplyRenameResult.conflicts` 的注释)。
    if (r.conflicts.length > 0) {
      words.push(`${r.conflicts.length} 份文件在这期间被改过,没有写:${r.conflicts.slice(0, 3).join('、')}`)
    }
    if (r.failed.length > 0) {
      words.push(`${r.failed.length} 份文件写不进去:${r.failed.slice(0, 3).join('、')}`)
    }
  }
  if (written > 0 && words.length === 0) words.push(`改好了,动了 ${written} 份文件`)
  return { written, words }
}

/** 这个路径此刻开在哪几块编辑器里。 */
function sitesFor(path: string, projectId: string): CodeNavSite[] {
  const out: CodeNavSite[] = []
  for (const get of sites) {
    const s = get()
    if (s.path === path && s.projectId === projectId) out.push(s)
  }
  return out
}

/**
 * 从 buffer 里按 range 切一段 —— **只在 server 没给 `placeholder` 时**用。
 *
 * 跨行的 range 直接回 null:改名的选区跨行基本不存在,切出来的那坨多行文本塞进
 * 单行输入框是一个比空串更坏的起点。
 */
function sliceRange(
  text: string,
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | null
): string | null {
  if (!range || range.startLine !== range.endLine) return null
  const line = text.split('\n')[range.startLine - 1]
  if (line === undefined) return null
  const s = range.startColumn - 1
  const e = range.endColumn - 1
  if (s < 0 || e > line.length || e < s) return null
  return line.slice(s, e) || null
}

/**
 * 光标底下那个词 —— **最后一档**预填来源(server 既没给 placeholder 也没给 range 时)。
 *
 * ⚠️ 这是一条写死的"标识符长什么样"的规则,而这个仓库的纪律是**不在控制面猜语言的
 *    语法**(见 `LspRenameRequest.newName`)。它能留在这儿只因为用途是**预填**:
 *    猜窄了用户补两个字符,猜宽了他删两个字符 —— 两种都不会让他改错东西。
 *    这条规则**绝不能**拿去做"这个名字合不合法"的校验,那就是在替语言下结论了。
 */
function wordAt(text: string, line: number, column: number): string | null {
  const row = text.split('\n')[line - 1]
  if (row === undefined) return null
  const isWord = (ch: string): boolean => /[\p{L}\p{N}_$]/u.test(ch)
  let s = Math.min(Math.max(column - 1, 0), row.length)
  let e = s
  while (s > 0 && isWord(row[s - 1]!)) s -= 1
  while (e < row.length && isWord(row[e]!)) e += 1
  return e > s ? row.slice(s, e) : null
}
