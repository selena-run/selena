// ─────────────────────────────────────────────────────────────────────────────
// 把跳定义接进 Monaco 自己那套 —— ⌘点 / F12 / 悬停预览。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §10 + 决策 ⑩。
//
// 这条路和 ⌥.(editor/code-nav.ts)**共用同一个 IPC**,语义不许分叉 —— 同一个符号,
// 两种按法跳到同一个地方。分叉的代价不是"两套代码",是用户发现"⌘点能跳、⌥. 跳不了"
// 之后再也不信任其中任何一个。
//
// ## ⚠️ §10 实测过的两件事,写之前必须知道
//
// ① **standalone Monaco 的跨文件跳定义会静默失败。** provider 回一个指向别的文件的
//    Location,Monaco 什么都不做 —— 不报错、不弹框、控制台一个字没有。原因是它内部
//    要去"打开"那个 resource,而 standalone 版没有编辑器服务可以打开别的文件。
//    逃生口是 `monaco.editor.registerEditorOpener`(公开 API),下面那半就是它。
//
// ② **opener 连同文件的跳转也会拦。** 探针实测 `openerCalls: 4` 而不是 2 —— 也就是说
//    跳到当前这份文件里的另一行**也会**经过 opener。所以 opener 里必须判出"这就是
//    当前这个 model",并 `return false` 把它还给 Monaco 自己处理(它的原生行为更好:
//    保持编辑器不动、带高亮、进 ⌘点的 peek)。不判的话,同文件跳转会被我们当成
//    "打开另一个文件"重走一遍 openInEditor —— 编辑器整个重载,光标位置、滚动、
//    撤销历史全丢。
//
// ## 为什么 provider 里**不**把每个问题都喊出来
//
// Monaco 在**悬停**(⌘ 按着移动鼠标)时就会调 provider,一秒能调好几次。每次都往回显区
// 写一句的话,鼠标划过一段代码就是一串刷屏。
//
// 但完全不说又违背 §11 —— ⌘点一个 server 没装的文件,Monaco 只会说一句
// 「No definition found」,而真相是"那个 server 根本没起来"。
//
// 取舍:**只在有 problem 时说,而且同一个问题 10 秒内只说一次**。正常工作的 server 一个字
// 都不说(problems 是空的),而"没装 / 没开"这类会说一次 —— 说的正是此刻该知道的事。
//
// ## P1(2026-10-20 方案)加的三个 Monaco 原生入口:找引用 / 大纲 / 悬停
//
// 三个都走 `siteForModel()`(见 code-nav.ts),拿不到 site 一律返回空结果,不瞎猜路径 ——
// 理由和 definition provider 一样:Monaco 手里只有一个没带 URI 的 `ITextModel`。
//
// ⚠️ **CancellationToken 这三个新 provider 都接了,definition provider 没接**(它的签名
//    里压根没写 `token` 这个参数,见上面 `provideDefinition(model, position)`)——这是改
//    这个文件之前就有的缺口,P1 没有顺手补,原样留着。鼠标划词这条路(hover,尤其是
//    references 这种一等就可能是几百条)不接 token 的后果最明显:鼠标早移走了,Monaco
//    已经不关心这次请求,这时候还把结果吐回去,会让一个**已经不在那儿**的 tooltip /
//    peek 列表弹出来。所以这三个新 provider 在 `await` 之后、返回结果之前都先查一次
//    `token.isCancellationRequested`。
//
// ⚠️ **hover 的失败语义和另外两个不一样**(shared/lsp.ts 的 `LspHoverResult` 注释已经写
//    清楚):鼠标划过就触发,一次移动打十几次,`problems` 绝不能走 `codeNavDeps()?.message`
//    那条回显 —— 那是给 definition/references 这种"按键触发、用户在等答案"的场景用的,
//    hover 这边只配 `console.debug`。

// ⚠️ 从 `../monaco` 拿,**不是** `'monaco-editor'`。那个 barrel 会把 TS 语言服务那一包
//    (~10MB 的 TypeScript 编译器)一起拽进来 —— `../monaco` 整个文件头都在讲为什么不要它。
import monaco from '../monaco'
import type { LspDefinitionResult, LspSymbol } from '../../../shared/lsp'
import { codeNavDeps, explain, siteForModel } from './code-nav'

/**
 * 我们自己的 URI 方案。
 *
 * 为什么非要自己编一个:provider 回的 Location 必须带一个 URI,而我们的目标文件
 * **在 Monaco 里根本没有 model**(它是磁盘上另一个文件,还没被打开)。拿一个假的
 * `file://` URI 的话,Monaco 会去它自己的 model 表里找、找不到、然后静默放弃 ——
 * 正是 §10 ① 那个失效。换成一个它不认识的 scheme,`registerEditorOpener` 就能稳稳接住。
 */
const SCHEME = 'selena-code'

/**
 * `selena-code://<projectId>/<项目相对路径>`。
 *
 * ⚠️ projectId 放 **authority** 而不是拼进路径:拼进去的话 `p1/src/a.ts` 要靠"第一段是
 *    项目 id"这个约定去拆,而项目相对路径里第一段叫什么完全是用户的自由 —— 撞上就是
 *    把文件打到另一个项目里去。authority 和 path 是 URI 自己就分开的两个字段,不用约定。
 */
function encodeTarget(projectId: string, rel: string): monaco.Uri {
  return monaco.Uri.from({ scheme: SCHEME, authority: encodeURIComponent(projectId), path: '/' + rel })
}

/** 回 null = 这不是我们的 URI(别的来源,交还给 Monaco)。 */
export function decodeTarget(uri: { scheme: string; authority: string; path: string }): { projectId: string; path: string } | null {
  if (uri.scheme !== SCHEME) return null
  return { projectId: decodeURIComponent(uri.authority), path: uri.path.replace(/^\//, '') }
}

// ── 回显去抖 ────────────────────────────────────────────────────────────────────

/** 同一句话在这段时间内不重复说。见文件头"为什么不把每个问题都喊出来"。 */
const SAY_AGAIN_MS = 10_000
const saidAt = new Map<string, number>()

/** 说过了就别再说。**导出是给单测**用的(时间相关的逻辑要能被拨)。 */
export function shouldSay(word: string, now: number): boolean {
  const last = saidAt.get(word)
  if (last !== undefined && now - last < SAY_AGAIN_MS) return false
  saidAt.set(word, now)
  return true
}

/** 单测用。 */
export function __resetSaid(): void {
  saidAt.clear()
}

// ── 文件内符号(Monaco 的大纲面板) ─────────────────────────────────────────────

/**
 * LSP 的 `SymbolKind` → Monaco 的 `languages.SymbolKind`。
 *
 * ⚠️⚠️ 见 shared/lsp.ts 里 `LspSymbol.kind` 的注释:LSP 这套是 **1-based**
 *    (File=1 … TypeParameter=26),Monaco 这套是 **0-based**(File=0 … TypeParameter=25),
 *    两套枚举**整体差 1**。直接把 `LspSymbol.kind` 塞给 Monaco 的 provider,画出来的
 *    每一个图标都会变成"邻居那个"(类画成接口、函数画成常量)——而且**不会报错**,
 *    排查时第一反应是去怀疑图标表,根本想不到是差了 1。转换**只在这一处做**,
 *    别的地方再写一遍就是在复刻同一个坑。
 *
 * 顺手把越界值夹到 `[1,26]`:协议之外以后新加的 `SymbolKind`、或者某个 server 给的
 * 脏数据,减 1 之后可能是负数或 ≥26——Monaco 按 kind 当下标去查图标表,越界下标不会
 * 报错,只是**那一个符号**的图标画不出来,同样是"安安静静地错",夹一下更安全。
 */
export function toMonacoSymbolKind(lspKind: number): monaco.languages.SymbolKind {
  const clamped = Math.min(Math.max(Math.trunc(lspKind), 1), 26)
  return (clamped - 1) as monaco.languages.SymbolKind
}

/**
 * 拿 line/column 这一个点,造一个起止都是它自己的退化 range。
 *
 * ⚠️ 这是一个**明确的降级**,不是偷懒:{@link LspSymbol} 带得出整个符号从哪儿到哪儿
 *    (`range`,⌃⌥A 那三条用),但交给 Monaco 就不只是大纲的事了 —— 编辑器顶上粘着的那几行
 *    (sticky scroll)会改成照它画,那是看得见的变化,要单独拿主意。代价是光标**永远不在**
 *    任何符号的 range 里,面包屑(breadcrumb)要是哪天开了,会一直空着。
 */
function pointRange(s: LspSymbol): monaco.IRange {
  return { startLineNumber: s.line, startColumn: s.column, endLineNumber: s.line, endColumn: s.column }
}

/**
 * 扁平数组(带 depth/container,见 {@link LspSymbol} 的注释)→ Monaco 要的树(带 children)。
 *
 * 选了"按 depth 折树",没选"全摊平成顶层 + containerName 兜底":Monaco 的大纲面板靠
 * `children` 做缩进和折叠,摊平的话一个类底下几十个方法会和顶层函数混成一条平的单子,
 * `depth` 这份信息就白瞎了。`container` 依然原样写进每个节点的 `containerName`
 * (`toDocumentSymbol` 里)留着当兜底,但树形这条主线不靠它。
 *
 * 算法是维护一条"祖先栈":新符号来的时候,把栈里 depth >= 它的那些全弹掉,剩下的
 * 栈顶就是它的父节点(栈空 ⇒ 顶层)。这样即使 server 给的 depth 跳着来(比如中间有一层
 * 没有任何符号),也总能找到"离它最近、depth 比它小"的那个当父节点,不会因为一次
 * 不连续就把后面全折错位置。
 */
function toDocumentSymbol(s: LspSymbol): monaco.languages.DocumentSymbol {
  const range = pointRange(s)
  return {
    name: s.name,
    detail: '',
    kind: toMonacoSymbolKind(s.kind),
    tags: [],
    containerName: s.container,
    range,
    selectionRange: range,
    children: []
  }
}

/** 单测用:导出这个折树逻辑,免得只能靠 IPC mock 间接验证。 */
export function toDocumentSymbolTree(flat: LspSymbol[]): monaco.languages.DocumentSymbol[] {
  const roots: monaco.languages.DocumentSymbol[] = []
  const stack: { depth: number; node: monaco.languages.DocumentSymbol }[] = []
  for (const s of flat) {
    const node = toDocumentSymbol(s)
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= s.depth) stack.pop()
    const parent = stack.at(-1)?.node
    if (parent) {
      parent.children ??= []
      parent.children.push(node)
    } else {
      roots.push(node)
    }
    stack.push({ depth: s.depth, node })
  }
  return roots
}

// ── 安装 ────────────────────────────────────────────────────────────────────────

/**
 * 装上 provider + opener。回一个卸载函数。
 *
 * 三个口子(回显 / 推跳转环 / 打开)从 `code-nav.ts` 的寄存表现取,不从参数来 ——
 * 见那边 `codeNavDeps` 的注释(App 不能 import 这个文件,它会把 monaco 拉进启动路径)。
 *
 * **只该装一次** —— 两个 provider 都登记上去的话,Monaco 会把两份结果合起来,于是每条
 * 定义在 peek 列表里出现两遍(而且两遍长得一模一样,看起来像是真有两处定义)。
 * 调用方那个 `installedOnce` 旗子不是防御性编程,是这条。
 */
export function installMonacoLsp(): () => void {
  const say = (res: LspDefinitionResult): void => {
    // 没有 problem 就一个字都不说 —— 正常工作的 server 不该在悬停时刷屏。
    if (res.problems.length === 0) return
    const word = explain(res)
    if (word && shouldSay(word, Date.now())) codeNavDeps()?.message(word)
  }

  const provider = monaco.languages.registerDefinitionProvider(
    // `'*'` = 所有语言。按语言逐个登记是错的:哪些语言有 server 由**主进程的条目表**
    // 说了算(用户可以在 .selena/lsp.json 里加任意语言),渲染层这边写死一张语言名单
    // 就等于"装了 server 也跳不了",而且没有任何报错。
    '*',
    {
      async provideDefinition(model, position) {
        const site = siteForModel(model)
        // 认不出这个 model 属于哪个文件 ⇒ 不问。这不是失败,是"这块编辑器没登记过"
        // (比如 diff 视图里那两块)。
        if (!site) return []
        const res = await window.api.lsp.definition({
          path: site.path,
          line: position.lineNumber,
          column: position.column,
          // ⚠️ 送 **model 里此刻的内容**,不是磁盘上那份(§6)。不送脏 buffer 的后果
          //    不是跳不过去,是**静默跳错行** —— 用户刚加了十行,定义的行号全偏了。
          text: model.getValue(),
          projectId: site.projectId
        })
        say(res)
        return res.locations
          // 项目外的够不到(fs 沙箱)。这条路上没法像 ⌥. 那样说一句具体的话,
          // 但也不能把它变成一个会跳到空白处的候选 —— 滤掉,由上面 `say` 那半交代。
          .filter((l) => !l.outside)
          .map((l) => ({
            // 同一份文件里的跳转 → 回**当前 model 自己的 uri**,让 Monaco 走它的原生路
            // (保持编辑器、带高亮、支持 peek)。见文件头 ② —— 走我们这条会把编辑器重载。
            uri: l.path === site.path ? model.uri : encodeTarget(site.projectId, l.path),
            range: {
              startLineNumber: l.line,
              startColumn: l.column,
              endLineNumber: l.line,
              endColumn: l.column
            }
          }))
      }
    }
  )

  const opener = monaco.editor.registerEditorOpener({
    openCodeEditor(_source, resource, selectionOrPosition) {
      const t = decodeTarget(resource)
      // 不是我们编的 URI(含**同文件跳转**那一种:那时 uri 是 inmemory://)⇒ 还给 Monaco。
      // 见文件头 ② —— 这个 `return false` 不是兜底,是同文件跳转的正路。
      if (!t) return false
      // `IPosition`(只有 lineNumber)和 `IRange`(有 startLineNumber)两种形状都可能来。
      const line =
        selectionOrPosition && 'startLineNumber' in selectionOrPosition
          ? selectionOrPosition.startLineNumber
          : (selectionOrPosition?.lineNumber ?? 1)
      const deps = codeNavDeps()
      // 口子还没放进来(App 的 effect 还没跑)⇒ `return false` 把它还给 Monaco。
      // 回 true 等于说"我打开了"而其实什么都没发生 —— 那是一次静默失败。
      if (!deps) return false
      // ⚠️ 推环在打开**之前** —— 之后推的是目的地,⌥, 会跳到自己身上。
      deps.pushJump()
      deps.open(t.path, line, t.projectId)
      return true
    }
  })

  // ── 找引用(⌘⇧F12 的 Monaco 原生入口;产品键位是 ⌥⇧/,两条共用这同一个 IPC) ──────
  const referenceProvider = monaco.languages.registerReferenceProvider('*', {
    async provideReferences(model, position, context, token) {
      const site = siteForModel(model)
      if (!site) return []
      const res = await window.api.lsp.references({
        path: site.path,
        line: position.lineNumber,
        column: position.column,
        text: model.getValue(),
        projectId: site.projectId,
        includeDeclaration: context.includeDeclaration
      })
      // 这一下可能等了一阵子 —— 光标挪开 / 切了符号,Monaco 已经 cancel 了这次请求。
      // 还塞结果回去,peek 列表里显示的就是一份"已经不对应当前位置"的答案。
      if (token.isCancellationRequested) return []
      if (res.truncated !== undefined) {
        // ⚠️ Monaco 的 peek 面板没地方塞"服务端还有 N 条没给出来"这种话 —— 不说这一句,
        //    用户会把"前 200 条"读成"一共就 200 条",然后拿它去下一个错结论(见
        //    shared/lsp.ts 的 `LspReferencesResult.truncated` 注释)。
        console.warn(
          `[lsp] 找引用被截断:${site.path}:${position.lineNumber}:${position.column} 这个符号 server 一共给了 ${res.truncated} 条,这里只显示了前 ${res.references.length} 条`
        )
      }
      return res.references
        // 项目外的够不到(fs 沙箱),同 definition 那条 —— 放进去就是几行点了没反应的候选。
        .filter((r) => !r.outside)
        .map((r) => ({
          uri: r.path === site.path ? model.uri : encodeTarget(site.projectId, r.path),
          range: {
            startLineNumber: r.line,
            startColumn: r.column,
            endLineNumber: r.line,
            endColumn: r.column
          }
        }))
    }
  })

  // ── 文件内符号(outline 面板 / ⌘⇧O) ────────────────────────────────────────────
  const documentSymbolProvider = monaco.languages.registerDocumentSymbolProvider('*', {
    async provideDocumentSymbols(model, token) {
      const site = siteForModel(model)
      if (!site) return []
      const res = await window.api.lsp.symbols({
        path: site.path,
        text: model.getValue(),
        projectId: site.projectId
      })
      if (token.isCancellationRequested) return []
      return toDocumentSymbolTree(res.symbols)
    }
  })

  // ── 悬停说明(鼠标,没有键位) ──────────────────────────────────────────────────
  const hoverProvider = monaco.languages.registerHoverProvider('*', {
    async provideHover(model, position, token) {
      const site = siteForModel(model)
      if (!site) return undefined
      const res = await window.api.lsp.hover({
        path: site.path,
        line: position.lineNumber,
        column: position.column,
        text: model.getValue(),
        projectId: site.projectId
      })
      // 鼠标多半已经移走了 —— 这是三个新 provider 里最容易撞上 cancel 的一条
      // (hover 本来就是"划过就打一次"),见文件头那段注释。
      if (token.isCancellationRequested) return undefined
      // ⚠️ problems 不许走 `say()` / `codeNavDeps()?.message` 那条回显 —— 一次鼠标移动
      //    打十几次,弹出来就是骚扰。shared/lsp.ts 的 `LspHoverResult` 注释原话是
      //    "只记日志,不往屏幕上弹",所以这里最多 console.debug。
      for (const p of res.problems) console.debug('[lsp hover]', p)
      if (res.hovers.length === 0) return undefined
      return {
        // 每个 server 一项,**不拼成一段 markdown** —— 两个 server 给的话可能互相矛盾,
        // 拼在一起会读成一句自相矛盾的说明(`LspHoverResult.hovers` 注释原话)。
        contents: res.hovers.map((h) => ({ value: h.markdown }))
      }
    }
  })

  return () => {
    provider.dispose()
    opener.dispose()
    referenceProvider.dispose()
    documentSymbolProvider.dispose()
    hoverProvider.dispose()
  }
}

let installed = false

/**
 * 全局只装一次,**而且装上就不卸**。
 *
 * provider / opener 是 Monaco 的**全局**注册表,跟某一块编辑器的生死无关 —— 挂在某个
 * 组件的 effect 上并在卸载时 dispose,后果是:右侧标签条上关掉一个文件标签,整个 app 的
 * ⌘点就全哑了(另一块还开着的编辑器也跟着没了定义)。
 *
 * 所以这儿是"第一块代码编辑器出现时装上,此后一直在"。泄漏的量是五个 disposable
 *(definition/opener + P1 新加的 reference/documentSymbol/hover),
 * 和一个开着的编辑器比可以忽略。
 */
export function installMonacoLspOnce(): void {
  if (installed) return
  installed = true
  installMonacoLsp()
}
