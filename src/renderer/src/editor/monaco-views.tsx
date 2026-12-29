// Monaco-backed editors/viewers — extracted from editor/index.tsx as part of the pure
// code split. Lazy-loaded via editor/index so Monaco stays out of the main bundle.
import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import monaco, { monacoLangFor } from '../monaco'
import { attachEmacsKeys } from './emacs-keys'
import { openEditorSwoop } from './editor-swoop'
import { EDITOR_PREFS_EVENT, editorPrefs, eventSignature, formatSignature, isDarkTheme, isDiffDark, kbRef } from '../ui-shared'
import { monacoThemeName } from '../skins/monaco-theme'
import { monoFont } from '../skins/read-token'
import { shouldTakeFocus } from './focus-guard'
import { useProjectGit, useProjectId } from './project-scope'
import { fmtBytes, READ_CAP, type FsImage, type FsReadResult } from '../../../shared/fs'
import { fileKind, isCsvPath, type FileKind } from '../../../shared/file-kind'
import { baseName, MarkdownView, useDocRegion } from '../ui-shared'
import { JumpNav, type JumpNavProps } from '../jump-nav'
import { toRepoPath, type GitFileDiff } from '../../../shared/git'
import { DocCommentLayer } from '../doc-comment'
import { useDocKeys } from '../doc-keys'
import { usePreviewPaper } from './preview-paper'
import { PreviewThemeButton, usePreviewTheme, type PreviewThemeKind } from './preview-theme'
import { useWheelZoom, ZoomBadge } from './preview-zoom'
import { ImageView } from './image-view'
import { DOC_FULL_CLASS, DocFullscreenButton, useDocFullscreen } from './doc-fullscreen'
import { CsvView } from './csv-view'
import { docLookAttrs, useHtmlDocBridge, type DocLook } from './html-doc-bridge'
import {
  DOC_ANCHOR_ATTR,
  DOC_GOTO_EVENT,
  DOC_SCROLL_ATTR,
  captureDocPosition,
  noteDocEdited,
  noteDocText,
  restoreSite,
  type DocGoto
} from '../jump-sites'
import { shiftSpot } from '../emacs/jump-ring'
import { landAt, listenScrollOther } from './code-site'
import { carryPoint } from './editor-mark'
import { registerCodeNavSite, noteCodeNavFocus, type CodeNavSite } from './code-nav'
import { installMonacoLspOnce } from './monaco-lsp'
import { createDocSync, installDiagnosticsOnce, toMarkers } from './diagnostics'
import { noteDocFocusChanged } from './diag-status'
import { fireSwipeNav, registerTapZoom } from '../gesture-zoom'
import { feedSwipeWheel, newSwipeWheelState } from '../swipe-wheel'
import { IconEyeGlyph, IconCodeGlyph, IconPencilGlyph, IconEditModeGlyph } from '../glyphs'
// iframe 里点了另一份文件时的落点(见下面 bridgeRef 那处的 ⚠️:这块面板换不了自己的 path)。
import { openFileMention } from '../file-mentions'
import type { FilePreviewGuard } from './save-report'
import { useSaveOnUnmount } from './save-on-unmount'

/** 「编辑器里装的是哪一份」的钥匙。 */
const openKeyOf = (n: { projectId: string; path: string }): string => `${n.projectId}\u0000${n.path}`

/** 落下之后多久以内,晚到的重开 / 磁盘重载还算同一次跳转(见 landedRef)。 */
const LAND_AGAIN_MS = 1500

/** Monaco editor for the drawer. Created ONCE; the model's value/language are swapped on
 *  file switch / external reload (docVersion) so keystrokes never recreate the editor. */
function CodeEditor({
  path,
  projectId,
  value,
  docVersion,
  readOnly,
  gotoLine,
  gotoEndLine,
  gotoLines,
  gotoSeq,
  onChange,
  onSave,
  onBlur
}: {
  path: string
  /**
   * 这份文件属于哪个项目 —— 跳定义(⌥.)要它。
   *
   * ⚠️ 可选是为了不逼着每个调用点改,但**不给就等于这块编辑器上按 ⌥. 没反应**:
   *    主进程那头要靠 projectId 把相对路径解析成绝对路径。新调用点一律要传。
   */
  projectId?: string
  value: string
  docVersion: number
  readOnly: boolean
  /** Reveal + place the cursor on this 1-based line after a (re)load (e.g. a search hit). */
  gotoLine?: number
  /** When set (≥ gotoLine), SELECT the whole gotoLine..gotoEndLine span (a Read's range). */
  gotoEndLine?: number
  /** 逗号写法(`file.go:37,88`)落下来的那批**不连续**行号 —— 全部用装饰高亮,不做选区
   *  (和 gotoEndLine 的"选中一段"不是一回事,两者互斥地来自 parseFileMention 的两种形状,
   *  但这里不假设互斥,只是各自独立生效)。 */
  gotoLines?: number[]
  /**
   * 「有人**要求**跳转」的计数器 —— 每一次 doOpen 都 +1,而磁盘重载(docVersion)不动它。
   * goto 必须挂在这个上面,不能挂 docVersion:gotoLine/gotoEndLine 是粘住的 state,而她改
   * 项目里**任何**一个文件都会让 docVersion +1(fs 的那一跳不带路径,见 project-scope),
   * 于是「点过一次带行号的文件名」之后,她每写一次文件这里就重跳一次 —— 滚动位置被拉走、
   * 选区被重置、焦点被抢。用户报的就是这个。
   */
  gotoSeq: number
  onChange: (v: string) => void
  onSave: () => void
  /** Editor lost focus (auto-save hook). */
  onBlur?: () => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const edRef = useRef<ReturnType<typeof monaco.editor.create> | null>(null)
  // Latest props read inside the imperative editor callbacks (avoids stale closures).
  const valueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)
  const onBlurRef = useRef(onBlur)
  // True while we programmatically replace the document, so the resulting change event
  // isn't mistaken for a user edit (which would spuriously mark the file dirty).
  const applyingRef = useRef(false)
  valueRef.current = value
  onChangeRef.current = onChange
  onSaveRef.current = onSave
  onBlurRef.current = onBlur
  // Latest goto target, read by applyGoto so both effects below apply the CURRENT range
  // (no stale closure). swapRanRef lets the swap effect skip its first run — see below.
  const gotoRef = useRef<{ line?: number; endLine?: number; lines?: number[] }>({
    line: gotoLine,
    endLine: gotoEndLine,
    lines: gotoLines
  })
  gotoRef.current = { line: gotoLine, endLine: gotoEndLine, lines: gotoLines }
  const gotoRanRef = useRef(false)
  // 跳定义要的那两样(**哪个文件**、哪个项目)。放 ref 里是因为下面那个挂载 effect 的
  // deps 是 `[]`(编辑器只建一次),直接闭包 path/projectId 会永远停在首帧那一份 ——
  // 切了文件之后 ⌥. 会去问**上一个**文件的定义,而且不报错。
  const navRef = useRef({ path, projectId: projectId ?? '' })
  navRef.current = { path, projectId: projectId ?? '' }
  // mark 和「上次改动」按它分账:「代码」那一档没给 projectId,而每个项目的编辑器都常驻着,只认路径的话
  // 两个项目里同名的文件会串。跟着 context 走的那份恒有。
  const scopeId = useProjectId()
  const scopeRef = useRef('')
  scopeRef.current = projectId ?? scopeId
  // 诊断(P3-c2)往下推 buffer 的那一半。`useState` 的惰性初始化而不是在 effect 里建:
  // 挂载 effect 和换文件 effect 要用**同一个**(一个负责开/改,另一个负责换文件时重开),
  // 而且它得在第一帧就存在 —— 换文件那个 effect 挂载时就要用。
  const [docSync] = useState(() => createDocSync(() => window.api?.lsp ?? null))
  /** 上一次 `docSync.open` 开的是哪一份(`projectId\0path`)。见下面换文件 effect 的 ⚠️。
   *  它也就是「编辑器里此刻装的是哪一份」—— `data-doc-path` 比内容先换(见 landRef)。 */
  const openedRef = useRef<string | null>(null)
  /**
   * 跳转环要的落点,等编辑器真能落的时候再落。早一步都白放:
   *  · 换文件那一次提交里 `data-doc-path` 已经是新的了,内容还是上一份的 —— 随后的 setValue
   *    把光标打回 1:1;
   *  · 刚建好的 Monaco 也会把光标异步打回 1:1(见下面 gotoRaf 那段)。
   */
  const landRef = useRef<DocGoto | null>(null)
  const settledRef = useRef(false)
  /**
   * 刚落下的那一处(`line` = 当初要的行号)。后面还会有晚到的把光标打回去:这块面板藏着同一份
   * 文件时,跳回来既当场给落点、又带着行号重开一遍(过一趟读盘才到),露面时还补一次磁盘重载。
   * 那两下之后照它再落一次。只管这一小会儿 —— 再往后的重载不该把人拽回来。
   */
  const landedRef = useRef<{ line?: number; to: DocGoto; until: number } | null>(null)
  function landGoto(): void {
    const editor = edRef.current
    const d = landRef.current
    if (!editor || !d || !settledRef.current || openedRef.current !== openKeyOf(navRef.current)) return
    landRef.current = null
    // 焦点那一下已经给过了,再落时不碰它。
    if (landedRef.current?.to !== d) {
      landedRef.current = { line: d.line, to: { ...d, focus: false }, until: performance.now() + LAND_AGAIN_MS }
    }
    landAt(editor, d)
  }
  const justLanded = (): { line?: number; to: DocGoto } | null =>
    landedRef.current?.to.line && performance.now() < landedRef.current.until ? landedRef.current : null
  /** 「代码」tab 那块不给 `projectId`(见 navRef),它属于哪个项目写在面板根上。 */
  const projectHere = (): string =>
    navRef.current.projectId || (hostRef.current?.closest('[data-project]')?.getAttribute('data-project') ?? '')
  /**
   * 现取内容和版本号,**不取快照** —— 整段理由在 `createDocSync` 的第二条 ⚠️。
   *
   * ⚠️ `typeof` 守一下,理由同下面 reportScroll 那条:测试那份 monaco 替身是个万能 Proxy,
   *    它回的不是字符串也不是数字,直接送出去会在 IPC 那头被形状校验原样丢掉 —— 而丢掉
   *    的表现是"这个文件从来没有红线",一个字都不报。
   */
  const docSyncDoc = useCallback(
    () => ({
      projectId: navRef.current.projectId,
      path: navRef.current.path,
      text: () => {
        const v = edRef.current?.getModel()?.getValue()
        return typeof v === 'string' ? v : valueRef.current
      },
      version: () => {
        const v = edRef.current?.getModel()?.getVersionId()
        return typeof v === 'number' ? v : 1
      }
    }),
    []
  )
  // 多行高亮的装饰句柄 —— 每次 applyGoto 先清掉上一次的,再按当前这批行号重画。**不能**
  // 靠"重新创建编辑器"来清(编辑器本来就是只建一次的,见函数头注释),所以装饰的生命周期
  // 自己在这个 ref 上管。
  const decosRef = useRef<ReturnType<ReturnType<typeof monaco.editor.create>['createDecorationsCollection']> | null>(
    null
  )
  // Reveal + (for a Read span) SELECT the goto range. Split out so BOTH the create effect
  // (fresh mount, when the click had to OPEN the panel first) and the goto effect (a new
  // open request while already mounted) can apply it against the current editor/model.
  function applyGoto(editor: ReturnType<typeof monaco.editor.create>): void {
    const model = editor.getModel()
    if (!model) return
    const { line, endLine, lines } = gotoRef.current
    // 不连续的那批行号:清掉上一次的装饰,按这一批重画(isWholeLine 整行涂色,不占选区、
    // 不抢 Cmd+F 的高亮通道)。**先做这一段**,不管下面 line 是否为空 —— 否则上一次点开的
    // 高亮会在下一次「只有 line、没有 lines」的跳转里赖着不走。
    decosRef.current?.clear()
    if (lines?.length) {
      decosRef.current = editor.createDecorationsCollection(
        lines
          .filter((n) => n >= 1 && n <= model.getLineCount())
          .map((n) => ({
            range: new monaco.Range(n, 1, n, 1),
            options: { isWholeLine: true, className: 'mention-hl-line' }
          }))
      )
    }
    if (!line || line <= 0) {
      // 没有单行/区间目标,但有离散行号时仍要滚到第一行,不然人点了却什么都没跳。
      if (lines?.length) editor.revealLineInCenter(Math.min(...lines))
      return
    }
    // A Read span (endLine ≥ line) selects the whole range; otherwise just place the caret.
    // Clamp the end to the model so an over-long limit can't throw.
    const end = endLine && endLine >= line ? Math.min(endLine, model.getLineCount()) : null
    editor.revealLineInCenter(line)
    if (end) {
      editor.setSelection({
        startLineNumber: line,
        startColumn: 1,
        endLineNumber: end,
        endColumn: model.getLineMaxColumn(end)
      })
    } else {
      editor.setPosition({ lineNumber: line, column: 1 })
    }
    // 人正在别处打字(聊天输入框、树上的重命名框)就只滚动 + 选中,不抢焦点 —— 见 focus-guard。
    // 代价只有一处退化:焦点在输入框里时点正文的 `file.ts:123`,编辑器滚到那一行但不获焦,想用
    // 键盘接着看得先点一下代码区 —— 比被抢走焦点后敲的字替换掉选中那段代码便宜太多。
    if (shouldTakeFocus(hostRef.current)) editor.focus()
  }

  useEffect(() => {
    // Reset the goto-effect's first-run guard on every real (re)mount: this create effect
    // runs before the goto effect in the same commit, so setting it false here makes the
    // goto effect skip its mount run and leave the initial goto to us (below).
    gotoRanRef.current = false
    const host = hostRef.current
    if (!host) return
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const editor = monaco.editor.create(host, {
      value: valueRef.current,
      language: monacoLangFor(path),
      theme: monacoThemeName(isDarkTheme()),
      readOnly,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: editorPrefs.fontSize,
      // 2026-09-09 起显式给字体。不给的话 Monaco 用它自带的默认栈(mac 上是 Menlo),
      // 于是 `--font-mono` 换成 Fira Code Retina 之后,编辑器会是全 app 唯一还在 Menlo
      // 的代码面 —— 打开一个文件、旁边聊天里贴同一段代码,两种字体。
      fontFamily: monoFont(),
      // 连字**开**:这是"想要 Fira Code"的主场景。注意 Monaco 的默认是 false,
      // 不显式给就等于白换字体的一半价值。diff 编辑器那边刻意相反,见那一处。
      fontLigatures: true,
      wordWrap: editorPrefs.wordWrap ? 'on' : 'off',
      lineNumbersMinChars: 3,
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      tabSize: 2,
      fixedOverflowWidgets: true
    })
    edRef.current = editor
    // Apply the initial goto for THIS mount. When the click had to open the panel first,
    // the editor is created right now and the goto effect (which normally does the goto)
    // runs too early in the same commit: a just-created Monaco editor asynchronously
    // finalizes its viewport and resets the cursor to 1:1, clobbering a synchronously-set
    // selection — so the clicked line range was being lost. Apply once now (best effort)
    // and again next frame, after Monaco has settled, so the selection sticks.
    applyGoto(editor)
    settledRef.current = false
    const gotoRaf = requestAnimationFrame(() => {
      applyGoto(editor)
      settledRef.current = true
      landGoto()
      // 首屏可见行同步着色(公开 API `ICodeEditor.handleInitialized`)。standalone Monaco 从不
      // 调它,刚建好、没滚动过的编辑器视口启发式着色根本不跑,首屏颜色全靠不带 timeout 的
      // rIC —— 而 Chromium 滚动后 2s 内会扣住这种 rIC(设计文档)。
      // 放 rAF 里、applyGoto 之后:布局已定,可见行按跳转后的位置算。只算可见行，大文件不贵。
      // 换文件那条路(下面的 setValue)不缺这一下：内容一变,Monaco 自己的 50ms 视口着色就会跑。
      editor.handleInitialized?.()
    })
    const sub = editor.onDidChangeModelContent((e) => {
      if (!applyingRef.current) {
        const text = editor.getValue()
        // 当场就记上:上一帧画完、下面写回编辑器的那个 effect 还没跑,这时打的字会被它拿旧正文盖掉。
        valueRef.current = text
        onChangeRef.current(text)
        // 环里指着这份文件的位置跟着这几处改动挪(整份换掉那一档在下面换文件的 effect 里报)。
        noteDocEdited(
          projectHere(),
          navRef.current.path,
          (Array.isArray(e?.changes) ? e.changes : []).map(({ range: r, text }) => ({
            startLine: r.startLineNumber,
            startColumn: r.startColumn,
            endLine: r.endLineNumber,
            endColumn: r.endColumn,
            text
          })),
          text
        )
      }
      // ⚠️ **不**包在 `applyingRef` 里。那个旗子的意思是"这次是我自己灌进去的,别往 React
      //    上报",而外部重载(她改了文件、watcher 一跳)恰恰是 server 最需要知道的一次
      //    内容变化 —— 包上的话重载完红线会停在旧内容的位置上,一直到下次击键。
      docSync.changed()
    })
    // Save shortcut: match the REBINDABLE 'save-file' signature (设置→快捷键) against
    // the raw browser event — onKeyDown (disposable, reads kbRef live) instead of a
    // fixed addCommand, so re-recording applies to an already-open editor.
    const keySub = editor.onKeyDown((e) => {
      if (eventSignature(e.browserEvent) === kbRef.current['save-file']) {
        e.preventDefault()
        e.stopPropagation()
        onSaveRef.current()
      }
    })
    const blurSub = editor.onDidBlurEditorWidget(() => onBlurRef.current?.())
    // emacs 那两族(移动 / 标记 / 杀死环)。同一个模式:读活的 kbRef,所以设置里改绑
    // 对已经打开的编辑器立刻生效。表在 ./emacs-keys.ts —— 大部分转给 Monaco 自己的实现。
    const emacsSub = attachEmacsKeys(editor, {
      swoop: () => openEditorSwoop(editor, () => navRef.current.path),
      path: () => navRef.current.path,
      doc: () => `${scopeRef.current}\u0000${navRef.current.path}`
    })
    // Follow theme changes while open — OS flips (auto) and the manual switch alike.
    const onTheme = (): void => monaco.editor.setTheme(monacoThemeName(isDarkTheme()))
    // Follow 设置→代码编辑器 (字号 / 自动换行) without recreating the editor.
    const onPrefs = (): void =>
      editor.updateOptions({ fontSize: editorPrefs.fontSize, wordWrap: editorPrefs.wordWrap ? 'on' : 'off' })
    mq?.addEventListener?.('change', onTheme)
    window.addEventListener('selena:themechange', onTheme)
    window.addEventListener(EDITOR_PREFS_EVENT, onPrefs)
    // 跳转环那座桥(2026-09-30)——理由记在 jump-sites.ts 的 DOC_ANCHOR_ATTR 头上:Monaco 自己
    // 管虚拟滚动,`host.scrollTop` 恒 0,`currentSite` 那套"原生 scrollTop"读法在这儿读不到
    // 数。做法和 html 那座桥同一套契约,只是同文档不用 postMessage:自己把 getScrollTop() 镜
    // 到 DOC_SCROLL_ATTR 上,`DOC_ANCHOR_ATTR` 常年置空串(代码没有"标题"这个概念;光标由
    // attachEmacsKeys 登记的那一格答),`DOC_GOTO_EVENT` 来了就先放光标再滚(见 landAt)。
    host.setAttribute(DOC_ANCHOR_ATTR, '')
    // `typeof` 守一下:测试那份 monaco 替身(file-preview-pane.test.tsx 的 `anything()`)是个
    // 万能 Proxy,`getScrollTop()` 回的不是数字 —— 真拿去 String() 会在原始值转换那步直接抛
    // 出来,把整个挂载效果炸掉(连带这个组件其余跟 monaco 无关的断言一起挂)。
    const reportScroll = (): void => {
      const top = editor.getScrollTop()
      if (typeof top === 'number') host.setAttribute(DOC_SCROLL_ATTR, String(top))
    }
    reportScroll()
    const scrollSub = editor.onDidScrollChange(reportScroll)
    const onGoto = (e: Event): void => {
      landRef.current = (e as CustomEvent<DocGoto>).detail
      landGoto()
    }
    host.addEventListener(DOC_GOTO_EVENT, onGoto)
    // 横扫落到这儿(2026-10-01)—— 跟上面的位置桥是同一个根因的另一半:gesture-zoom.ts 的
    // `swipeHitsPreview`(三指横扫走的 NSEvent 那条)和 swipe-wheel.ts 的监听器(触控板双指 /
    // Magic Mouse 单指横扫走的那条)都只认在 `registerTapZoom` 登记过的容器,而以前只有 md/html
    // 预览的 `.editor__xxxzoom` 登记过 —— CodeEditor 从来没登记,纯文本/代码文件(yaml 这一类)
    // 因此鼠标手势后退"无效"跟按钮不画是同一件事的两种症状。不借 `useWheelZoom()` 整套(它还带
    // ctrl+wheel 捏合 + 双指轻点放大,要找 `data-zoom-layer` 去 `transform:scale`——Monaco 自己
    // 管布局,套上去点击定位会算错地方),只登记横扫要的两件事:登记表里占一个 `kind:'preview'`
    // 位置(单为了让 `swipeHitsPreview` 认得这儿),双指轻点给空实现(代码视图上没有"放大"这回
    // 事,不是坏了,是没这个功能);wheel 路自己接,横向进度问 Monaco 自己的 API —— host 没有
    // 原生 scrollLeft(和纵向 scrollTop 那座桥是同一个病因)。
    const untapZoom = registerTapZoom({ el: host, label: '预览', kind: 'preview', toggle: () => 1 })
    const swipeState = newSwipeWheelState()
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey) return
      // `num()` 的理由同上面 `reportScroll`:测试那份 monaco 替身是个万能 Proxy,拿它去跟
      // 数字比大小会在原始值转换那一步直接抛(而这条路上抛出来就是"横扫整个失效",没报错)。
      const num = (v: unknown): number => (typeof v === 'number' ? v : 0)
      const scrollLeft = num(editor.getScrollLeft())
      const canScrollLeft = scrollLeft > 1
      const canScrollRight = scrollLeft < num(editor.getScrollWidth()) - num(editor.getLayoutInfo().contentWidth) - 1
      const nav = feedSwipeWheel(swipeState, {
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        now: e.timeStamp,
        canScrollLeft,
        canScrollRight
      })
      if (!nav) return
      e.preventDefault()
      fireSwipeNav(nav, e.timeStamp, host)
    }
    // ⚠️ **必须是捕获阶段。**(2026-10-04 的第二轮:上面那版挂在冒泡阶段,于是 json / yaml
    //    这些纯代码档上横扫**仍旧**一动不动 —— 根因不在登记表,在 Monaco 自己:
    //    `scrollbar.alwaysConsumeMouseWheel` 默认就是 `true`(monaco 0.56 的
    //    `editorOptions.js` 里那一行),而 `scrollableElement.js` 在 consume 的那一支上是
    //    `e.preventDefault(); e.stopPropagation()` —— **每一条** wheel 都被它就地掐死,
    //    host 上冒泡阶段的监听器一条都收不到。捕获阶段在 Monaco 之前跑,它拦不掉。
    //    只在真认出横扫的那一下 `preventDefault()`,其余照旧往下传给 Monaco 自己滚。
    host.addEventListener('wheel', onWheel, { passive: false, capture: true })
    // ── 跳定义(⌥.)的登记 ─────────────────────────────────────────────────────
    // 为什么要登记而不是让 ⌥. 自己去问 `monaco.editor.getEditors()`:整段理由在
    // editor/code-nav.ts 的文件头 —— 一句话是 Monaco 认得出"谁有焦点",但认不出
    // "它在编辑哪个文件"(我们建 model 时没给 URI,uri 全是 inmemory://model/N)。
    //
    // ⚠️ `typeof` 守一下 getPosition / getValue 的返回,理由同上面 reportScroll 那条:
    //    测试那份 monaco 替身是个万能 Proxy,它回的不是数字也不是字符串,直接拿去用会
    //    在原始值转换那一步抛出来,把整个挂载效果炸掉(连带本组件其余断言一起红)。
    const getSite = (): CodeNavSite => ({
      path: navRef.current.path,
      projectId: navRef.current.projectId,
      position: () => {
        const p = editor.getPosition()
        return p && typeof p.lineNumber === 'number' && typeof p.column === 'number'
          ? { line: p.lineNumber, column: p.column }
          : null
      },
      text: () => {
        const v = editor.getModel()?.getValue()
        // 拿不到 model 时退回 React 手里那份 —— 它和编辑器里的内容是同步的(onChange
        // 推上去的),比送一个空串强得多:空串送给 server = 整份文件被判成空,
        // 跳转必然落空,而且一个字的交代都没有。
        return typeof v === 'string' ? v : valueRef.current
      },
      focused: () => editor.hasTextFocus?.() === true,
      ownsModel: (m) => editor.getModel() === m,
      // 定义就在这份文件里时的落点 —— **不走 openFile**(那条路会重读磁盘,把没保存的
      // 改动静默吞掉;整段理由在 CodeNavSite.reveal 的注释里)。
      //
      // ⚠️ 这里**默认要抢焦点**,和上面 applyGoto 那条「人正在别处打字就不抢」不一样:⌥. 是
      //    用户**此刻按下的键**,而且主进程已经为它做过一次 focusFirst(shortcut-router)。
      //    按了跳定义却得再点一下代码区才能接着用键盘,是把一记明确的意图办成了半件事。
      //
      // ⚠️ 但 `opts.focus === false` 那一档必须老实不抢:符号单子(⌥M j s)是开着单子预览,
      //    抢了焦点等于把单子的 ↑↓ 和回车全送进代码里。整段理由在 `CodeNavSite.reveal`。
      reveal: (line, column, opts) => {
        const model = editor.getModel()
        if (!model) return
        // 夹到模型范围内:server 回的行号可能指向一份**更新过的**文件(我们送的是脏
        // buffer,但 server 自己可能还按它上一次索引的版本答),越界会让 setPosition 抛。
        const l = Math.max(1, Math.min(line, model.getLineCount()))
        const c = Math.max(1, Math.min(column, model.getLineMaxColumn(l)))
        editor.revealLineInCenter(l)
        carryPoint(editor, { lineNumber: l, column: c })
        if (opts?.focus !== false) editor.focus()
      },
      // 改名(⌥⇧R)落在**这份开着的 buffer** 上那一半。整段理由在 `CodeNavSite.applyEdits`:
      // 一句话是 ⌘Z 撤得回来,而且不会拿磁盘上那份旧内容去套按脏 buffer 算出来的偏移量。
      //
      // ⚠️ **不**包 `applyingRef`。那个旗子的用途是"这次内容变化是我自己灌进去的,别往
      //    上报" —— 用在 setValue(外部重载)那条路上。改名恰恰相反:这是一次**用户发起的
      //    编辑**,必须让 onDidChangeModelContent 往上报,React 那边才会把 buffer 标脏、
      //    自动保存才会接手。包上的话,编辑器里字变了、而程序认为文件没改过 —— 关掉标签
      //    的时候一声不吭就没了。
      applyEdits: (edits) => {
        const model = editor.getModel()
        if (!model || edits.length === 0) return false
        // `pushEditOperations` 不行(它要一个 beforeCursorState,而且不进 undo 栈的那一支
        // 很容易写错)。`executeEdits` 的 source 串会出现在 undo 栈的标签上。
        return (
          editor.executeEdits?.(
            'lsp-rename',
            edits.map((e) => ({
              range: {
                startLineNumber: e.startLine,
                startColumn: e.startColumn,
                endLineNumber: e.endLine,
                endColumn: e.endColumn
              },
              text: e.newText,
              forceMoveMarkers: true
            }))
          ) === true
        )
      },
      // 诊断往屏幕上画的那一半(P3-c2)。`serverId` 原样当 marker 的 `owner`:**整组覆盖**,
      // 不同 server 各占一组,谁都不会把别人那组抹掉。为什么**不**去重,整段理由在主进程
      // 那侧 `lsp/doc-buffers.ts` 的顶注。
      setMarkers: (serverId, items) => {
        const model = editor.getModel()
        if (!model) return
        monaco.editor.setModelMarkers?.(model, serverId, toMarkers(items))
      },
      visible: () => !host.closest('.is-hidden')
    })
    const unregisterNav = registerCodeNavSite(getSite)
    noteCodeNavFocus(getSite)
    // 焦点换人 = 底部那行诊断状态说的是另一份文件了,得重画一下(见 noteDocFocusChanged)。
    const navFocusSub = editor.onDidFocusEditorText?.(() => {
      noteCodeNavFocus(getSite)
      noteDocFocusChanged()
    })
    // 诊断的订阅是**全局一次**的(见 installDiagnosticsOnce),和下面那句装 provider 一样
    // 放在这儿,因为只有这条路上必定已经在 monaco 那个 chunk 里了。
    // ⚠️ 这儿**不**叫 `docSync.open` —— 下面那个 `[path, docVersion]` effect 挂载时也会跑
    //    一趟,两边都开就是同一份文档 didOpen 两次。真正该在这儿的只有这句全局订阅。
    if (window.api?.lsp) installDiagnosticsOnce(window.api.lsp)
    // Monaco 自己那条入口(⌘点 / F12)装在这儿而不是 App.tsx 里 —— 它要 import monaco 本体,
    // 而 App 刻意不碰 monaco(12MB chunk 的懒加载)。这儿必定已经在 monaco chunk 里了。
    installMonacoLspOnce()
    return () => {
      cancelAnimationFrame(gotoRaf)
      mq?.removeEventListener?.('change', onTheme)
      window.removeEventListener('selena:themechange', onTheme)
      window.removeEventListener(EDITOR_PREFS_EVENT, onPrefs)
      host.removeEventListener(DOC_GOTO_EVENT, onGoto)
      host.removeEventListener('wheel', onWheel, { capture: true })
      untapZoom()
      unregisterNav()
      // 关掉:主进程那张表会把它摘掉,server 那边也收到 didClose。不关的话这份文档会
      // 一直占着名额(上限 48),而且 server 还按它早已不在屏幕上的内容继续分析。
      docSync.close()
      navFocusSub?.dispose?.()
      scrollSub.dispose()
      sub.dispose()
      keySub.dispose()
      blurSub.dispose()
      emacsSub.dispose()
      editor.dispose()
      edRef.current = null
      decosRef.current = null // 编辑器本身没了,别再拿它去 .clear() 一个已销毁的集合
    }
    // Create once — content/language/readOnly are synced by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Swap document + language on file switch / external reload (NOT on each keystroke).
  // ⚠️ 这里**不做** goto:外部重载(她改了文件,watcher 一跳)也走这条路,而重载不是「有人要求
  //    跳转」—— 跳转归下面那个 effect,它只看 gotoSeq。
  useEffect(() => {
    const editor = edRef.current
    const model = editor?.getModel()
    if (!editor || !model) return
    const openKey = openKeyOf(navRef.current)
    const old = model.getValue()
    const reload = openedRef.current === openKey
    if (!reload) {
      landedRef.current = null
      noteDocText(projectHere(), path, valueRef.current)
    }
    if (old !== valueRef.current) {
      // 同一份文件的磁盘重载(多半是助理刚改过它):setValue 不给改动清单,自己比一遍。
      if (reload && typeof old === 'string') {
        const edits = noteDocText(projectHere(), path, valueRef.current, old)
        const landed = justLanded()
        if (landed) {
          landed.to = shiftSpot(landed.to, edits)
          landRef.current ??= landed.to
        }
      }
      applyingRef.current = true
      try {
        editor.setValue(valueRef.current)
      } finally {
        applyingRef.current = false
      }
    }
    monaco.editor.setModelLanguage(model, monacoLangFor(path))
    // 换了文件 —— 重新开一次。`open` 自己会先把上一份 close 掉。
    //
    // ⚠️ 必须在 `setModelLanguage` **之后**:languageId 是按 path 算的,反过来的话
    //    这一趟 didOpen 带着上一个文件的语言发出去,server 会按错的语言分析整份文件。
    //
    // ⚠️ **只在路径真的变了的时候开**,不能每次这个 effect 跑都开:它的 deps 里有
    //    `docVersion`,而**她改项目里任何一个文件**都会让 docVersion +1(fs 那一跳不带
    //    路径,见上面 gotoSeq 那段注释)—— 挂在它上面的话,每一次 fs tick 都会把这份
    //    文件的**全文**重发一遍 IPC。外部重载那一档不走这儿:`setValue` 会触发
    //    `onDidChangeModelContent`,那边的 `docSync.changed()`(节流)已经接住了。
    if (openedRef.current !== openKey) {
      openedRef.current = openKey
      docSync.open(docSyncDoc())
    }
  }, [path, docVersion, docSync, docSyncDoc])

  // A NEW open request (gotoSeq bumped) → reveal + select + (maybe) focus. Keyed on the
  // request counter alone, so a disk reload of the same file leaves the cursor, the scroll
  // position and the focus exactly where the user left them.
  useEffect(() => {
    const editor = edRef.current
    if (!editor) return
    // This effect ALSO runs on mount, before Monaco has settled — there the create effect
    // owns the (deferred) initial goto, so skip the first run to avoid a too-early apply.
    // Later runs are real open requests while already mounted: the editor is laid out, so
    // apply immediately.
    if (!gotoRanRef.current) {
      gotoRanRef.current = true
      return
    }
    applyGoto(editor)
    const landed = justLanded()
    if (landed && landed.line === gotoRef.current.line) landRef.current ??= landed.to
    // ⚠️ deps 只有 gotoSeq,**故意的**:gotoLine/gotoEndLine/applyGoto 都不许进来。它们一进来,
    //    磁盘重载引起的重渲染就又能触发跳转,这个修复就白做了。
  }, [gotoSeq])

  // 跳转环的落点排在上面两个**之后**:内容换好了、带行号的打开也跳过了,最后以它为准。
  useEffect(() => landGoto(), [path, docVersion, gotoSeq])

  // Reflect read-only toggles without recreating the editor.
  useEffect(() => {
    edRef.current?.updateOptions({ readOnly })
  }, [readOnly])

  // `data-doc-path`:跳转环的采集点(jump-sites.ts 的 currentSite/docHostNear)。挂这里而不是
  // FilePreviewPane 外面那层 —— 这个 div 才是那座桥(见上面挂 DOC_ANCHOR_ATTR 那处)的宿主。
  return <div className="editor__monaco" ref={hostRef} data-doc-path={path} />
}

/**
 * A read-only Monaco side-by-side diff of two strings, theme-following. Recreated when
 * the inputs change (they only change on file/commit switches, not per keystroke).
 *
 * `themeMode` picks WHICH theme to follow:
 *  - 'app' (default) — the code tab's diffs are part of the right panel and must match
 *    the surrounding UI, exactly like the editor next to them;
 *  - 'diff' — the chat's tool-detail popup, which follows the 文件改动 diff 偏好 (dark by
 *    default) so it matches the timeline's inline red/green blocks.
 *
 * NOTE: Monaco's theme is a single PAGE-GLOBAL service (verified in
 * standaloneCodeEditor.js: `create({theme})` calls themeService.setTheme) — there is no
 * per-instance theme. A 'diff' host therefore repaints every open editor while it lives,
 * which is fine because that host is a full-screen modal; on unmount it restores the app
 * theme so the code tab behind it doesn't stay flipped.
 *
 * ⚠️ 主题名现在由 `skins/monaco-theme.ts` 给,不再是写死的 'vs'/'vs-dark' —— 定义了整套
 *    `--code-*` 的皮(今天只有点阵皮)会拿到一个 defineTheme 出来的名字。**页面全局**这件事
 *    因此更要紧了:这个弹窗关掉时的那次 setTheme 必须也走 monacoThemeName(),不然它会把
 *    背后的代码标签"还"成 vs-dark。 */
function MonacoDiffHost({
  before,
  after,
  path,
  place = path,
  themeMode = 'app'
}: {
  before: string
  after: string
  path: string
  /** 光标在这儿时算哪个文件(⌥M f y / f d / c i 拿的就是它):项目相对路径,项目外的给绝对路径,对不上给 null。
   *  `path` 来自 git 的那几处必须给 —— git 的路径从仓库根算起,子目录项目里照抄就是另一个同名文件。 */
  place?: string | null
  themeMode?: 'app' | 'diff'
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  // Created ONCE (like CodeEditor); the models/view-model are swapped on file switch and
  // updated in place on same-file content changes — see the two effects below.
  const edRef = useRef<ReturnType<typeof monaco.editor.createDiffEditor> | null>(null)
  const modelsRef = useRef<{
    original: ReturnType<typeof monaco.editor.createModel>
    modified: ReturnType<typeof monaco.editor.createModel>
    vm: ReturnType<ReturnType<typeof monaco.editor.createDiffEditor>['createViewModel']>
  } | null>(null)
  // Latest content read by the file-switch effect (which is keyed on `path` only).
  const liveRef = useRef({ before, after, place })
  liveRef.current = { before, after, place }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    // Hidden from the very first frame — the file-switch effect below (same commit, no paint
    // in between) decides whether to keep it masked until the diff is folded, or reveal now.
    host.style.transition = 'none'
    host.style.opacity = '0'
    const wantDark = (): boolean => (themeMode === 'diff' ? isDiffDark() : isDarkTheme())
    const editor = monaco.editor.createDiffEditor(host, {
      readOnly: true,
      automaticLayout: true,
      theme: monacoThemeName(wantDark()),
      minimap: { enabled: false },
      fontSize: editorPrefs.fontSize,
      fontFamily: monoFont(),
      // ⚠️ 连字**关**,和普通编辑器那边相反(那边是 true)。diff 是逐字符对照的场景:
      // `!=` 连成 `≠`、`===` 连成一条长横之后,你看到的字形不再等于文件里的字节,
      // 而"这一行到底改了哪个字符"正是 diff 唯一要回答的问题。同理见 `.diffcard__body`。
      fontLigatures: false,
      wordWrap: editorPrefs.wordWrap ? 'on' : 'off',
      renderSideBySide: true,
      // Keep the true side-by-side layout (one gutter per side) even in a narrow panel.
      // Without this, Monaco auto-collapses to the inline/unified view below ~900px, which
      // shows BOTH the original and modified line numbers as two adjacent gutter columns.
      useInlineViewWhenSpaceIsLimited: false,
      // Collapse long unchanged stretches (GitHub-style folds) so a tiny hunk buried in a
      // huge file (e.g. package-lock.json) doesn't force scrolling through thousands of
      // identical lines — and the overview ruler / scrollbar then track the visible diff.
      hideUnchangedRegions: { enabled: true, revealLineCount: 20, minimumLineCount: 4, contextLineCount: 3 }
    })
    edRef.current = editor
    // 左右两边各是一个完整的编辑器,光标在哪边命令就归哪边 —— 各挂一份 emacs 层。装在弹窗里时,
    // Esc / ⌃G 先收查找框、再关弹窗,靠的也是它。
    const emacsSubs = [editor.getOriginalEditor(), editor.getModifiedEditor()].map((side) =>
      attachEmacsKeys(side as ReturnType<typeof monaco.editor.create>, { path: () => liveRef.current.place })
    )
    // 从对话那边滚它时说不出要滚哪一边:两边本来就是锁在一起滚的,交给改后的那一边。
    const offScroll = listenScrollOther(host, editor.getModifiedEditor())
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const onTheme = (): void => monaco.editor.setTheme(monacoThemeName(wantDark()))
    const onPrefs = (): void =>
      editor.updateOptions({ fontSize: editorPrefs.fontSize, wordWrap: editorPrefs.wordWrap ? 'on' : 'off' })
    mq?.addEventListener?.('change', onTheme)
    window.addEventListener('selena:themechange', onTheme)
    window.addEventListener(EDITOR_PREFS_EVENT, onPrefs)
    return () => {
      mq?.removeEventListener?.('change', onTheme)
      window.removeEventListener('selena:themechange', onTheme)
      window.removeEventListener(EDITOR_PREFS_EVENT, onPrefs)
      // The global theme service means a 'diff' host repainted every other open editor;
      // hand them back the app theme as this one goes away.
      if (themeMode === 'diff') monaco.editor.setTheme(monacoThemeName(isDarkTheme()))
      for (const s of emacsSubs) s.dispose()
      offScroll()
      editor.dispose()
      edRef.current = null
      const m = modelsRef.current
      modelsRef.current = null
      m?.vm.dispose()
      m?.original.dispose()
      m?.modified.dispose()
    }
    // Create once — content is synced by the effects below.
  }, [themeMode])

  // File switch: fresh models for the new file, masked until the diff is COMPUTED.
  useEffect(() => {
    const editor = edRef.current
    const host = hostRef.current
    if (!editor || !host) return
    const { before: b, after: a } = liveRef.current
    const lang = monacoLangFor(path)
    const original = monaco.editor.createModel(b, lang)
    const modified = monaco.editor.createModel(a, lang)
    // Own the view model ourselves so we can await its diff (`waitForDiff`) — the plain
    // setModel({original, modified}) form builds one internally and doesn't expose it.
    const vm = editor.createViewModel({ original, modified })
    const prev = modelsRef.current
    modelsRef.current = { original, modified, vm }
    editor.setModel(vm)
    prev?.vm.dispose()
    prev?.original.dispose()
    prev?.modified.dispose()

    // hideUnchangedRegions can only fold once the diff has been computed off-thread, so the
    // editor first lays out BOTH models fully expanded and collapses afterwards — the visible
    // "full file → fold" jump. Mask the host until the diff is actually in, then fade in the
    // already-collapsed view. Use opacity (not display:none) so the box keeps its size and
    // automaticLayout still measures correctly while masked.
    //
    // The gate must be `vm.waitForDiff()`, NOT the first `onDidUpdateDiff`: that event is
    // wired to an observable that also fires the moment the model is attached with NO diff
    // computed yet, so revealing on it uncovered exactly the expanded frame we mean to hide.
    // The mask must drop INSTANTLY (transition only on the way back in). Fading it out
    // measured ~230ms during which the expanded, not-yet-folded file was plainly visible —
    // the very flash this is here to hide, made worse by dimming into it.
    const shouldMask = b !== a
    host.style.transition = 'none'
    host.style.opacity = shouldMask ? '0' : '1'
    let revealed = !shouldMask
    let raf = 0
    let gone = false
    const reveal = (): void => {
      if (revealed || gone) return
      revealed = true
      host.style.transition = 'opacity 120ms ease'
      host.style.opacity = '1'
    }
    void vm.waitForDiff().then(() => {
      // One extra frame so the fold-applied layout has painted before we uncover it.
      if (!gone && !raf)
        raf = requestAnimationFrame(() => {
          // 显示之前先把**可见行**同步着色(公开 API `IDiffEditor.handleInitialized`)。
          // Monaco 的视口启发式着色只在 scrollTop 变化、内容变化或这一下时才跑；setModel 换模型、
          // 不滚动的话，首屏颜色就全靠 rIC 后台着色了。而 Chromium 在滚动后 2s 内会故意扣住
          // 不带 timeout 的 rIC,弹窗就成了"先亮后暗"(设计文档)。
          // 放在折叠生效之后：可见行要按折好的视口来算。它只算可见行，大文件也不会贵。
          editor.handleInitialized()
          reveal()
        })
    })
    // Never-stuck guard, in case the diff computation is cancelled and never resolves.
    const safety = shouldMask ? window.setTimeout(reveal, 2000) : 0
    return () => {
      gone = true
      if (raf) cancelAnimationFrame(raf)
      if (safety) clearTimeout(safety)
    }
    // Content changes are handled in place by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, themeMode])

  // Same file, new content (the working diff's fs-watch tick while the AI edits): update the
  // models in place. No editor/model recreation, so the collapsed regions, scroll position
  // and selection survive and the view never blinks — Monaco just recomputes the diff.
  useEffect(() => {
    const m = modelsRef.current
    if (!m) return
    if (m.original.getValue() !== before) m.original.setValue(before)
    if (m.modified.getValue() !== after) m.modified.setValue(after)
  }, [before, after])

  return (
    <div className="editor__monaco editor__diff">
      <div className="editor__diff-host" ref={hostRef} />
    </div>
  )
}

/** Read-only Monaco viewer for plain text (Bash/MCP IN+OUT in the tool-detail modal).
 *  Word-wrap on — tool output is often long unbroken lines. Recreated on value change. */
function MonacoTextHost({ value, language }: { value: string; language: string }) {
  const hostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const editor = monaco.editor.create(host, {
      value,
      language,
      theme: monacoThemeName(isDarkTheme()),
      readOnly: true,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: editorPrefs.fontSize,
      // Always wrapped regardless of the pref: tool output is long unbroken lines.
      wordWrap: 'on',
      lineNumbers: 'on',
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      // ⚠️ 关掉两类 unicode 高亮,工具输出里中文多,它们框出来的全是噪音:
      //    · ambiguousCharacters —— 防同形字攻击用的,把全角 （）：； 当成"冒充 ASCII"框黄;
      //    · invisibleCharacters —— 它的表里有全角空格 U+3000,中文 md 里很常见。
      //    代价:输出里真有零宽字符时也不框了(用户认过,2026-11-19)。
      unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false }
    })
    // 这块是**只读**的工具输出,但 emacs 层照样挂:移动、⌃⎵ 设标记、⌥W 复制在这儿
    // 恰恰最有用(从一坨 Bash 输出里精确取一段)。改内容的那几条 Monaco 自己会拒
    // (executeEdits 在 readOnly 下无效),不用在这儿加判断。
    const emacsSub = attachEmacsKeys(editor)
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const onTheme = (): void => monaco.editor.setTheme(monacoThemeName(isDarkTheme()))
    const onPrefs = (): void => editor.updateOptions({ fontSize: editorPrefs.fontSize })
    mq?.addEventListener?.('change', onTheme)
    window.addEventListener('selena:themechange', onTheme)
    window.addEventListener(EDITOR_PREFS_EVENT, onPrefs)
    return () => {
      mq?.removeEventListener?.('change', onTheme)
      window.removeEventListener('selena:themechange', onTheme)
      window.removeEventListener(EDITOR_PREFS_EVENT, onPrefs)
      emacsSub.dispose()
      editor.dispose()
    }
  }, [value, language])
  return <div className="editor__monaco" ref={hostRef} />
}

/**
 * The scrollable body of the chat's tool-detail modal (「点击展开」), rendered with
 * Monaco so long IN/OUT / diffs get syntax highlighting, find (Cmd+F) and their own
 * isolated scroll. Diff variant → side-by-side Monaco diff (before/after reconstructed
 * from the edit hunks); io variant → read-only text viewer. Lazy-loaded from App so
 * Monaco stays in the editor chunk, out of the main bundle.
 */
export function ToolDetailView({
  variant,
  path,
  before,
  after,
  inText,
  inLanguage,
  outText,
  outView = 'raw'
}: {
  variant: 'diff' | 'io'
  path?: string
  before?: string
  after?: string
  inText?: string
  inLanguage?: string
  outText?: string
  /** OUT 显示原文(Monaco)还是渲染成 md(MarkdownView)。判没判成 md 由调用方管。 */
  outView?: 'raw' | 'md'
}) {
  // themeMode="diff": this popup belongs to the CONVERSATION, so it follows the 文件改动
  // diff 偏好 (dark by default) like the timeline's inline red/green blocks. The code
  // tab's diffs deliberately don't — they follow the app theme (see MonacoDiffHost).
  if (variant === 'diff')
    return <MonacoDiffHost before={before ?? ''} after={after ?? ''} path={path ?? ''} themeMode="diff" />
  return (
    <div className="tooldetail__io">
      {inText && (
        <div className="tooldetail__in">
          <span className="toolio__tag tooldetail__tag" aria-hidden="true">
            IN
          </span>
          <ColorizedCode text={inText} language={inLanguage ?? 'plaintext'} />
        </div>
      )}
      {/* 只有 IN、没有 OUT 时(失败 Edit 的报错那种只有 OUT,反过来也有)不挂 OUT 标签。 */}
      {inText && (
        <span className="toolio__tag tooldetail__tag tooldetail__tag--out" aria-hidden="true">
          OUT
        </span>
      )}
      {!outText ? (
        <div className="tooldetail__empty">(没有输出)</div>
      ) : outView === 'md' ? (
        <MarkdownView className="editor__mdview markdown-body tooldetail__md" text={outText} />
      ) : (
        <MonacoTextHost value={outText} language="plaintext" />
      )}
    </div>
  )
}

/**
 * IN(命令 / 参数)的着色块。用 `monaco.editor.colorize` 出 HTML 而不是再开一个 Monaco 实例:
 *   · 它是几行字,不需要编辑器的滚动/光标/行号 —— 嵌一个编辑器就多一个和 OUT 抢滚轮的滚动区;
 *   · 原生文本,拖选复制就是浏览器的选区,不用经过 emacs 层。
 * 着色和编辑器同一套 token → 同一套 `--code-*` 色(skins/monaco-theme.ts)。
 *
 * ⚠️ colorize 用的是 Monaco **全局**当前主题,而对话里的 diff 弹窗会把全局主题换成「文件改动
 *    diff 偏好」那套 —— 所以这里先按 app 主题 setTheme 一次(和 MonacoTextHost 创建时同一个值)。
 * ⚠️ colorize 的输出已经转义过(Monaco 的 tokenizeToString 逐字转 `<` `&`),可以直接 innerHTML。
 */
function ColorizedCode({ text, language }: { text: string; language: string }) {
  const [html, setHtml] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const run = (): void => {
      monaco.editor.setTheme(monacoThemeName(isDarkTheme()))
      void monaco.editor.colorize(text, language, { tabSize: 4 }).then(
        // ⚠️ colorize 把每个空格写成不换行空格(U+00A0 / &nbsp; / &#160;)—— 复制出来贴进终端,
        //    命令就成了一串带 NBSP 的"同形字",shell 不认。换回普通空格:外面的 <pre> 是
        //    pre-wrap,空格本来就原样保留,用不着 NBSP。(e2e TD2 当场抓到的。)
        (h) => alive && setHtml(h.replace(/\u00a0|&nbsp;|&#160;/g, ' ')),
        () => alive && setHtml(null)
      )
    }
    run()
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    mq?.addEventListener?.('change', run)
    window.addEventListener('selena:themechange', run)
    return () => {
      alive = false
      mq?.removeEventListener?.('change', run)
      window.removeEventListener('selena:themechange', run)
    }
  }, [text, language])
  return html == null ? (
    <pre className="tooldetail__in-code">{text}</pre>
  ) : (
    <pre className="tooldetail__in-code" dangerouslySetInnerHTML={{ __html: html }} />
  )
}

/** 要向主进程换一张 `selena-preview://` 票才看得见的那几种(见 shared/api/fs 的
 *  previewUrl)。svg 用**读到的正文**直接拼 data URI,位图走 fs:read-image 的 base64 ——
 *  两者都不用等这张票。和 editor/index.tsx 里同名的私有函数逐字一致,没抽共享是因为那份
 *  是那个文件的内部实现细节,不值得为一个调用点跨文件公开。 */
function needsPreviewSrc(kind: FileKind): boolean {
  return kind === 'html' || kind === 'pdf' || kind === 'video' || kind === 'audio'
}

/**
 * 这个类型**既有渲染出来的样子、又有源码可看** ⇒ 摊开的文件标签上给一颗「渲染 / 源码」切换。
 *
 * 名单是收着列的,不是"除了 xxx 都算":
 *  · **不含** pdf / video / audio —— 它们**没有源码那一侧**(`fs.read` 回来就是 `binary`),
 *    给一颗按钮点过去只能看到一句"二进制,看不了源码",那是骗人点一下。
 *  · **不含** text —— CodeEditor 本身就是它唯一的展示形式,没有第二种视图可切。
 *  · **不含** image —— 同理,而且它走的是 `readImage` 那条路,手上压根没有文本。
 */
function hasBothViews(kind: FileKind): boolean {
  return kind === 'markdown' || kind === 'svg' || kind === 'html'
}

/**
 * 一个文件单独摊开成右侧标签(拖到标签条 / 右键「在新标签页中打开」——见 App.tsx 的
 * `openFileAsTab`)。**只读**,而且**不复用** EditorPane 的 `doOpen`:那一整套自动保存 /
 * 冲突检测 / git 面板是给"打开当前项目正在改的文件"用的状态机,这里只是"顺手摊开看一眼",
 * 没有编辑态要维护 —— 复用等于把一堂无关的机器焊在一个只读视图上。
 *
 * 两条不算"退化"的取舍反而是特意做的:
 *  ① **默认是渲染视图**,但**留一颗「源码」切换**(2026-08-27 补,见下)——
 *    markdown/html/svg/pdf/video/audio 这些「看得出样子」的类型打开就是样子;要看源码就地切,
 *    要**改**才需要头上那颗「在编辑器中打开」跳到「代码」tab。`text` 类型天然没有渲染这一说,
 *    CodeEditor 本身就是它唯一的展示形式,不受这条影响。
 *
 *    ⚠️ 原来这里是"**不留**切换开关,要看源码去「代码」tab"。改掉它的理由是两条,**都跟远程
 *    无关**(本机项目上一模一样):
 *      · 头上那个写着「预览」的灰色 `editor__note` 紧挨着「在编辑器中打开」那颗真按钮,
 *        **长得就是一颗禁用的按钮** —— 人读到的不是"这里只有预览一种视图",是"这里本该能切
 *        但坏了"。这一条是用户 2026-08-27 补的截图定的性(他的原话:「预览是灰色的」)。
 *      · "去「代码」tab"是笔不划算的账:为了**只读一眼**源码,要离开这个标签、把整块右侧面板
 *        换成一个**可编辑**的编辑器、并且丢掉刚才那个渲染视图。就地切一颗只读开关便宜得多。
 *    (用户 2026-08-26 报的 2.4;手测单 设计文档 2.4 记的是同一条。)
 *
 *    ⚠️⚠️ **别再写"「代码」tab 对远程项目不存在"** —— 2026-08-27 我在方案里写过这句,是错的,
 *    用户当场指出来了。`fs-ipc.ts:184` 的 `fs:list` 有远程分支(`op:'fs.list'` 走节点 RPC),
 *    `fs.read/write/create/rename/search/listAll` 全都有,所以远程项目的「代码」tab 那棵树
 *    **就是 VM 里的树**;而这个面板的 `path` 是**项目相对路径**、`onOpenInEditor` 又是
 *    `openInEditor(path, …, activeTab.projectId)`(App.tsx:6078),同项目同相对路径,那条出口
 *    对远程项目**照样通**。这颗按钮是个人机工程改动,不是远程能力补洞。
 *  ② **跟着磁盘刷新**——不新起一个 `fs.watch()`:那是按 `senderId:projectId` 的单例
 *    watcher(非引用计数,见 fs-ipc.ts 的 watchKey/startWatch/stopWatch),这个面板通常
 *    是和已经在跑 watcher 的「代码」tab 同时存在,再调一次 watch/unwatch 只会撬动那一份
 *    引用计数、甚至把它提前关掉。改用 `fs.onChanged` 全局订阅,按 projectId 过滤后重新读
 *    ——谁在跑 watcher 无所谓,这里只借事件,不管生命周期。
 *
 * 图片走 `readImage`(和 EditorPane 同一条 IPC),文本/markdown/svg 走 `read`,
 * html/pdf/video/audio 额外换一张 `previewUrl` 票;二进制 / 读不到都给一句人话,不留一块
 * 空白让人以为坏了(同 undiffableNote 的纪律)。
 */
/** `"projectId path"` → 上次卸载前那份文档停在哪儿(见下面的位置记忆 effect)。模块级 ——
 *  组件重挂时 React state 会清空,这张表必须活在组件之外才扛得住那一下。故意不用 Map<>
 *  以外的容器:不落盘,进程重启 / 刷新窗口就丢,这是特意的(同 jump-ring 的"不持久化")。 */
const previewPositionMemo = new Map<string, NonNullable<ReturnType<typeof captureDocPosition>>>()

export function FilePreviewPane({
  projectId,
  path,
  onOpenInEditor,
  jump,
  findBar,
  autoSave,
  guardRef
}: {
  projectId: string
  /** 项目相对路径。 */
  path: string
  /** 头上那颗「在编辑器中打开」—— 切到可编辑的「代码」tab,继续在那儿改。 */
  onOpenInEditor: () => void
  /** md 预览工具条上那两颗 ←→(跳转环的鼠标入口,见 jump-nav.tsx)。环住在 App 里,所以
   *  这一整包从上面递下来;和「代码」tab 里 EditorPane 拿的是同一份。 */
  jump?: JumpNavProps
  /**
   * ⌘F 那条查找栏(md 那一档才画)。**由上面递进来的节点,不是这里自己长的一条栏** ——
   * 它要读 App 里的 `find` / `findDriver` 状态,而那份状态是全局唯一的(同一时刻只有
   * 一块容器开着栏)。
   *
   * ⚠️ 它必须画在**这块 `.editor` 里面**(下面 md 分支那一处),不能由 App 摆在外面:
   *    栏一开,`autoFocus` 把光标送进输入框 —— 输入框要是落在 `data-focus-region="doc"`
   *    的**外面**,层栈当场就从 doc 掉回 global,于是"栏开着时再按一记 ⌘F"会被判成 chat,
   *    表现是这条栏原地消失、会话面板上另开一条。
   */
  findBar?: ReactNode
  /**
   * 自动保存开关(2026-09-30,「预览页可编辑」阶段 2)。和「代码」tab 的 `EditorPane` 共用
   * App.tsx 里那一份 `editorAutoSave`(localStorage `selena.editorAutoSave`)——两块面板对
   * "要不要自动存"这件事只有一份用户偏好,不另开一档设置。
   */
  autoSave: boolean
  /**
   * 「切走这个标签之前先问一句这块面板」的命令式出口。这块面板是**按标签存在**的(不像
   * `EditorPane` 那样按项目常驻),切标签 / 关标签是父组件直接把它整个卸载 —— 它自己拦不住
   * 那一下,所以闸得让父组件在卸载**之前**去问。父组件在真正切走/关掉这个标签之前
   * `await guardRef.current?.trySwitchAway()`:不脏 → true;脏 → 无条件尝试保存,存成功
   * → true,因写盘冲突失败 → false(同时把冲突横幅摆出来,这块面板留在屏幕上等用户处理,
   * 父组件那边就不该真的切走)。见 `useRightPane.ts` 的 `closeRightTab`。
   *
   * 赋值方式同这个文件 `cmdRef`/`gitCmdRef` 那一组的约定(`editor/index.tsx`):父组件持有
   * ref,子组件在 effect 里把最新闭包钉上去、卸载时清空 —— 不需要额外套一层 `forwardRef`。
   *
   * `save` 是保存命令(⌘S / ⌥M F S / ⌃X ⌃S)落到这块面板的那一条,报存的是哪个、有没有东西可存。
   */
  guardRef?: MutableRefObject<FilePreviewGuard | null>
}) {
  const kind = fileKind(path)
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'image'; img: FsImage }
    | { kind: 'text'; read: FsReadResult; previewSrc: string }
  >({ kind: 'loading' })
  // 只用来判断"这次刷新磁盘内容真的变了没",不进 state —— 变了才换 previewKey,没变
  // (比如别的文件改动触发的 onChanged 广播)就不折腾 iframe/video/audio 重新加载。
  const mtimeRef = useRef(0)
  const [previewKey, setPreviewKey] = useState(0)
  /** 这颗开关切的是"这一眼看渲染还是看源码"。换文件时归位到渲染(见下面 effect 里那行)。 */
  const [source, setSource] = useState(false)
  /** 图片的原图像素尺寸(`320×240`),由 `ImageView` 量到之后回报 —— 「这枚图标是 16 还是 64」
   *  在图标预览里是首要信息,而它只有图 load 完才知道。量不到(无固有尺寸的 SVG)就是空串。 */
  const [natural, setNatural] = useState('')
  // 图片 / svg 那两档的缩放由 `ImageView` 自己持有(它连工具条一起管,见 image-view.tsx);
  // 这里只剩 html 与 markdown 两份。
  const htmlZoom = useWheelZoom()
  // markdown 预览那一份(2026-09-04),同 editor/index.tsx 的 mdZoom。
  const mdZoom = useWheelZoom()
  // md 渲染档与 html 预览档都是「右面板那份文档」—— ⌘F 的落点锚点(整段在 ui-shared 的
  // useDocRegion 上)。两档互斥,所以共用这一个 ref 不会打架。
  // key 给 `path`:这块面板按标签 id 重挂,同一个实例不会换文件,但传着无害而且和
  // 「代码」tab 那处(那儿是常驻的,非传不可)写法一致。
  const docRef = useDocRegion<HTMLDivElement>(path)
  // html 预览那座桥的父侧,同 editor/index.tsx 的 bridgeRef(整段在 html-doc-bridge.ts)。
  // ⚠️ 那张票必须传进去当依赖:这块面板换文件时只改 `src`、不换元素(previewKey 只跟着
  // mtime 走),ref 回调不会再被调一次 —— 整段在 useHtmlDocBridge 的 `@param src` 上。
  //
  // ⚠️ 第二个参数(iframe 里点了另一份文件)这里走 `openFileMention`,**不是原地换** ——
  //    这块面板的 `path` 是 prop,由 App 那条右侧标签持有,它自己换不了。而 openFileMention
  //    对 .html 是"另开一个文件标签",**和这块面板里 md 正文点相对链接的现有行为一致**
  //    (link-open.tsx 那条),旧标签也还留着。「代码」tab 那块能原地换(它自己就是那份
  //    state 的主人),所以那边传的是 doOpen —— 两处刻意不同,不是漏抄。
  // 第三个参数:页面底色 / 字色,全屏阅读时工具条跟它走(同 editor/index.tsx)。
  const [htmlLook, setHtmlLook] = useState<DocLook | null>(null)
  const bridgeRef = useHtmlDocBridge(
    state.kind === 'text' ? state.previewSrc : '',
    (rel) => openFileMention(rel),
    setHtmlLook
  )
  // 预览那张「纸」等文档画出来再铺(preview-paper.ts)。`state` 是联合类型,previewSrc 只在
  // 'text' 那一支上有 —— 取不到就当空串,反正那几支根本不画 iframe。
  const paper = usePreviewPaper(`${previewKey}:${state.kind === 'text' ? state.previewSrc : ''}`)
  // 预览配色(editor/preview-theme.tsx):默认档 ?? 这个文件钉的那档。同 editor/index.tsx,两份
  // 无条件取,不是这类文件时传空路径。和「代码」tab 共用同一张覆盖表 —— 两边同时开着同一个
  // 文件时,一边切了另一边同一帧跟上。
  const htmlTheme = usePreviewTheme(projectId, kind === 'html' ? path : '', 'html')
  const mdTheme = usePreviewTheme(projectId, kind === 'markdown' ? path : '', 'markdown')
  // md 正文里相对路径的图从哪读(见 ui-shared.tsx 的 MarkdownView @param readImage)。useCallback
  // 不是优化:MarkdownView 是 memo 的,新建的函数会让它每次重渲染都重写 innerHTML。
  const readMdImage = useCallback((p: string) => window.api.fs.readImage(p, projectId), [projectId])
  // ```plotly 的 src(csv / json),同上要引用稳定
  const readMdText = useCallback((p: string) => window.api.fs.read(p, projectId), [projectId])

  // ── 可编辑的那份缓冲区(2026-09-30,「预览页可编辑」阶段 2)── 和 `state.read.content` 分开
  // 放,道理同 editor/index.tsx 的 `content`/`read`:`state.read` 是"磁盘读回来的原始形状"
  // (含 truncated/binary/bytes),`content` 是**正在编辑的那份**,两者只在每次真正的磁盘重载
  // 那一刻才同步一次;打字过程中 `state.read` 不动,`content` 才动。
  const [content, setContent] = useState('')
  const [dirty, setDirty] = useState(false)
  // 写盘冲突(mtime 对不上,= 磁盘上那份不是这块面板最后一次读到的那份,多半是 AI 也改了它)。
  const [conflict, setConflict] = useState(false)
  // 同 `CodeEditor` 头上那句注释:model 只在这个数变了才会被外部内容替换,打字本身不许触发
  // (`readOnly` 时代 `docVersion` 恒为 0 从不出事,现在真能打字了必须真的管起来)。
  const [docVersion, setDocVersion] = useState(0)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const contentRef = useRef(content)
  contentRef.current = content
  /** 同 editor/index.tsx 的 mdCommitRef。 */
  const mdCommitRef = useRef<(() => void) | null>(null)
  /** 正在路上的那次写盘。 */
  const writingRef = useRef<Promise<unknown> | null>(null)

  /** 保存这份文件。`force` 跳过 mtime 校验(冲突横幅的「用我的覆盖」用)。 */
  async function save(force = false): Promise<boolean> {
    if (!dirtyRef.current || (state.kind === 'text' && state.read.truncated)) return true
    const text = contentRef.current
    const going = window.api.fs.write(path, text, force ? 0 : mtimeRef.current, projectId)
    writingRef.current = going
    const r = await going
    if (r.ok) {
      mtimeRef.current = r.mtime
      // 写盘那一会儿里又敲了字的话,新敲的还没存。
      if (contentRef.current === text) {
        dirtyRef.current = false
        setDirty(false)
      }
      setConflict(false)
      return true
    }
    if (r.conflict) setConflict(true)
    return false
  }
  /** 冲突横幅的「重新加载(丢弃我的改动)」—— 拿磁盘上此刻的内容盖掉本地缓冲区。 */
  async function reloadFromDisk(): Promise<void> {
    const r = await window.api.fs.read(path, projectId)
    if (!r) return
    setContent(r.content)
    setState((s) => (s.kind === 'text' ? { ...s, read: r } : s))
    mtimeRef.current = r.mtime
    setDirty(false)
    setConflict(false)
    setDocVersion((v) => v + 1)
  }
  /** 源码里敲了一笔,md 渲染档双击/单击块编辑的落点(见 ui-shared.tsx 的 `MarkdownView` @param onEdit)。 */
  const onEdit = useCallback((next: string): void => {
    // ref 当场就跟上,理由同 editor/index.tsx 那份。
    contentRef.current = next
    dirtyRef.current = true
    setContent(next)
    setDirty(true)
  }, [])
  // 自动保存:800ms 防抖,同 editor/index.tsx 那一份。冲突横幅摆着时暂停 —— 重试只会立刻
  // 再失败一次,得等用户在横幅上做出选择。
  useEffect(() => {
    if (!autoSave || !dirty || conflict || (state.kind === 'text' && state.read.truncated)) return
    const t = setTimeout(() => {
      void save()
    }, 800)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSave, dirty, content, conflict])
  useSaveOnUnmount(async () => {
    await writingRef.current?.catch(() => {})
    if (!dirtyRef.current || (state.kind === 'text' && state.read.truncated)) return null
    return { path, result: (await save()) ? 'saved' : 'failed' }
  }, mdCommitRef)
  // 「切走这个标签之前先问一句」—— 见上面 @param guardRef。每次渲染重新钉一遍最新闭包
  // (同 editor/index.tsx 的 `cmdRef`/`gitCmdRef` 那组约定),卸载时清空。
  useEffect(() => {
    if (!guardRef) return
    guardRef.current = {
      trySwitchAway: () => {
        mdCommitRef.current?.()
        return save()
      },
      save: async () => {
        mdCommitRef.current?.()
        // 截断的那种 save() 不会写就回 true,同 editor/index.tsx 的 saveRef。
        if (!dirtyRef.current || (state.kind === 'text' && state.read.truncated)) return { path, result: 'clean' }
        return { path, result: (await save()) ? 'saved' : 'failed' }
      },
      doc: () => ({
        path,
        // 用到时才读,理由同 editor/index.tsx 的 openDocRef。
        get text() {
          return state.kind === 'text' && !state.read.truncated ? contentRef.current : null
        },
        dirty,
        root: null,
        settled: () => {
          dirtyRef.current = false
          setDirty(false)
        }
      })
    }
    return () => {
      guardRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guardRef, dirty, content, conflict, state, path, projectId])

  useEffect(() => {
    let alive = true
    mtimeRef.current = 0
    // ⚠️ 换文件要归位:停在源码视图上打开下一个 md,第一眼是一屏 `#` 号,和"预览坏了"没区别。
    // 放在 effect 里(而不是 onClick 里)才连"标签被复用去指另一个文件"那条路一起管住。
    setSource(false)
    setNatural('')
    // 同理:换文件也要把上一份页面缩坏的倍率还原,不然打开下一份第一眼就是 300%。
    // (图片那档归位在 `ImageView` 自己的 `src` effect 里,连档位一起清。)
    htmlZoom.reset()
    mdZoom.reset()
    // 换文件 = 换一份全新的缓冲区,上一份文件的脏/冲突状态不该带过来。
    setDirty(false)
    setConflict(false)
    const notFound =`打不开「${path}」—— 可能刚被删掉或移走了。`

    const load = async (first: boolean) => {
      if (kind === 'image') {
        const img = await window.api.fs.readImage(path, projectId)
        if (alive) setState(img ? { kind: 'image', img } : { kind: 'error', message: notFound })
        return
      }
      const r = await window.api.fs.read(path, projectId)
      if (!alive) return
      if (!r) {
        setState({ kind: 'error', message: notFound })
        return
      }
      // 不是第一次读(= 这次是 `fs.onChanged` 广播触发的重载)、而且用户正在改这份文件 ——
      // 别用磁盘上(可能还是旧的)内容盖掉正在编辑的缓冲区。同 editor/index.tsx 的
      // `refreshFromDisk` 那道 `dirtyRef` 判断,理由逐字相同:请求在路上的这段时间里,
      // 人完全可能已经又改了一笔。
      if (!first && dirtyRef.current) return
      const changed = r.mtime !== mtimeRef.current
      mtimeRef.current = r.mtime
      const previewSrc = !r.binary && needsPreviewSrc(kind) ? ((await window.api.fs.previewUrl(path, projectId)) ?? '') : ''
      if (!alive || (!first && dirtyRef.current)) return
      if (previewSrc && !first && changed) setPreviewKey((k) => k + 1)
      setState({ kind: 'text', read: r, previewSrc })
      setContent(r.content)
      setConflict(false)
      if (!first) setDocVersion((v) => v + 1)
    }

    setState({ kind: 'loading' })
    void load(true)
    // 同项目里任何文件的改动都会广播一次(见 fs.onChanged 的签名:只给 projectId,不给
    // 具体路径),所以每次都重新读一遍这份文件 —— 读到的内容没变的话上面 changed 判定为
    // false,不会白白重载 iframe/播放器。
    const off = window.api.fs.onChanged((changedId) => {
      if (changedId === projectId) void load(false)
    })
    return () => {
      alive = false
      off()
    }
    // `imgZoom`/`htmlZoom` 本身故意不进这份依赖:那两个对象每次 scale 变(=用户正在捏合缩放)
    // 就换一次身份,若把整个对象放进来,这个 effect 会跟着每一帧 wheel 事件重跑一遍、
    // 里面的 `.reset()` 把刚捏出来的倍率立刻按回 100% —— 变成"捏不动"。只挂 `.reset` 本身:
    // 它是 preview-zoom.tsx 用 `useCallback(fn, [])` 钉死的稳定引用,不随 scale 变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, path, kind, htmlZoom.reset, mdZoom.reset])

  // 这一份文件"两种视图都有"吗。图片 / 二进制 / 纯文本都是 false ⇒ 那颗按钮压根不画出来,
  // 而不是画一颗点了没反应的。
  // csv 另算(它不是一个 FileKind,见 shared/file-kind.ts 的 isCsvPath),而且超过读取上限时
  // 不给 —— 那时正文是空串,切过去只会看到一张「空文件」。
  const csvTable = isCsvPath(path) && state.kind === 'text' && !state.read.truncated
  const canSwitch = state.kind === 'text' && !state.read.binary && (hasBothViews(kind) || csvTable)
  // 这一份文件到这个点为止**可编辑**吗——二进制 / 超过只读上限的截断读取都不行,理由同
  // editor/index.tsx 的 `truncated`(改了也不会落盘,屏幕上勾着、磁盘上没变,是最坏的
  // "看起来成功了")。
  const editable = state.kind === 'text' && !state.read.binary && !state.read.truncated
  // 全屏阅读(doc-fullscreen.tsx)。这块面板按标签挂载、切走就整棵卸载,所以不用传「还在不在」——
  // 卸载即退出。铺满的是根上那个 `.editor`:下面每一档 return 的根都是同一个位置的 div,React
  // 复用同一个节点,于是在全屏里切源码 / 渲染不会掉出来。
  // 图片 2026-12-15 加进来(同 EditorPane 的 canDocFull)。
  const canDocFull =
    state.kind === 'image' ||
    (!source &&
      state.kind === 'text' &&
      !state.read.binary &&
      (kind === 'markdown' ||
        kind === 'svg' ||
        csvTable ||
        (!!state.previewSrc && (kind === 'html' || kind === 'pdf'))))
  const docFull = useDocFullscreen(true, !!canDocFull)
  const rootCls = `editor${docFull.full ? ` ${DOC_FULL_CLASS}` : ''}`
  // md 那一档的根同时是 ⌘F 的区域锚点(docRef),两个 ref 合成一个。
  const docFullRef = docFull.ref
  const mdRootRef = useCallback(
    (el: HTMLDivElement | null) => {
      docRef(el)
      docFullRef(el)
    },
    [docRef, docFullRef]
  )
  const docKeys = useDocKeys(
    !source &&
      state.kind === 'text' &&
      !state.read.binary &&
      (kind === 'markdown' || (kind === 'html' && !!state.previewSrc))
  )
  // 编辑模式(2026-09-30,「预览页可编辑」阶段 2):开着的时候单击就能进块编辑,不必双击;
  // 链接跳转 / 任务框打勾暂时失效。整段取舍见 ui-shared.tsx 的 MarkdownView @param editMode。
  const [editMode, setEditMode] = useState(false)

  // 位置记忆(2026-09-30,右侧预览两个优化的第 2 条)。这块面板是按标签存在的(见头上
  // guardRef 那段),父组件切标签 / 切走再切回来是直接把它整个卸载重挂——`useState` 里的
  // scrollTop、Monaco 的视口全部归零。真正常驻(像 EditorPane 那样 display:none 藏着)要动
  // 父组件的挂载策略,代价是把 guardRef 的"卸载前问一句"契约也牵动了;这里换一个便宜得多的
  // 办法:卸载前把这份文档此刻停在哪儿记进一张**模块级**的表(必须是模块级——组件自己的
  // state 在重挂那一刻跟着清空,活不过卸载),下次同一把钥匙(项目 + 路径)挂出来再摆回去。
  // 复用的是跳转环那整套"锚点优先、scrollTop 兜底"的落点逻辑(jump-sites.ts),不必再发明
  // 一遍;不落盘、进程重启就丢,同 jump-ring 的"不持久化"是一个分寸。
  useEffect(() => {
    // JSON 编码而不是拼字符串接 —— 路径里可能带空格(`jump-sites.test.ts` 那份 fixture 就是
    // "proj/a b.html"),拼接会在 projectId/path 的分界上产生歧义碰撞。
    const key = JSON.stringify([projectId, path])
    const saved = previewPositionMemo.get(key)
    if (saved) {
      // openFile 传空函数:这块面板自己就在加载这份文件,不需要外部再触发一次「打开」；
      // focus:false ——回来的是内容,不该抢走用户刚点别处的焦点。
      restoreSite({ region: '', projectId, file: path, ...saved }, () => {}, { focus: false })
    }
    return () => {
      const pos = captureDocPosition(path)
      if (pos) previewPositionMemo.set(key, pos)
      else previewPositionMemo.delete(key)
    }
  }, [projectId, path])

  // 写盘冲突横幅——原样照抄 editor/index.tsx 的那一段(`.editor__guard.editor__guard--warn`,
  // CSS 类已经存在),三处可编辑分支(md 渲染档、源码档、纯代码档)共用同一份。
  const conflictBanner = conflict && (
    <div className="editor__guard editor__guard--warn" role="alertdialog" aria-label="文件被改动">
      <span className="editor__guard-text">AI 也改了「{baseName(path)}」— 你的改动还没保存</span>
      <button className="pane__header-btn" type="button" onClick={() => void save(true)}>
        用我的覆盖
      </button>
      <button className="pane__header-btn" type="button" onClick={() => void reloadFromDisk()}>
        重新加载(丢弃我的改动)
      </button>
    </div>
  )

  const bar = (
    /** 读数。给 `{ short, full }` = 工具条上写短的、不折行,全称进 title(图片那一档,同 EditorPane)。 */
    note: string | { short: string; full: string },
    zoom?: { scale: number; reset: () => void },
    showJump = false,
    /** 这一档在画渲染结果(md 正文 / html iframe)⇒ 给「预览配色」那颗。调用点显式给,理由同 showJump。 */
    themeKind?: PreviewThemeKind
  ) => (
    <div className="editor__bar">
      <span className="editor__path" title={path}>
        {path}
        {/* 同 EditorPane 那颗 dirty 点(editor/index.tsx)——没有它,这块面板"存没存"全靠猜。 */}
        {dirty ? ' •' : ''}
      </span>
      <span className="editor__spacer" />
      {typeof note === 'string' ? (
        <span className="editor__note">{note}</span>
      ) : (
        <span className="editor__note editor__note--nowrap" title={note.full}>
          {note.short}
        </span>
      )}
      {zoom && <ZoomBadge scale={zoom.scale} reset={zoom.reset} />}
      {/* 跳转环那两颗 ←→。**由调用点显式给**,不在这儿重猜(2026-10-01 之前在这儿按
          kind 猜过一遍,漏了纯代码那一档——用户报的「从 md 点进 yaml 没有回退按钮」就是这么
          来的)。CodeEditor 现在也接了位置桥(见它的 mount effect),所以只要这一屏画的是
          markdown 渲染、html 预览 iframe、或者 CodeEditor 本身(源码切换档 + 纯代码档),
          都该画。图片和 svg 渲染档 2026-12-15 也给了(ImageView 挂 data-doc-path,位置 = 哪张图 +
          滚到哪儿)。二进制 / 视频音频 pdf 这几档没有"位置"这回事,调用点不传 = 默认 false。 */}
      {showJump && jump && <JumpNav {...jump} />}
      {themeKind && <PreviewThemeButton projectId={projectId} path={path} kind={themeKind} />}
      {canSwitch && (
        // 图标跟 EditorPane 那几颗同一个约定:**画的是当前视图**(源码画 </>、预览画眼睛)。
        // 2026-10-29 用户统一成「多态按钮一律画当前状态」,此前画的是点下去会变成什么。
        <button
          className={`pane__header-btn${source ? ' is-active' : ''}`}
          type="button"
          title="渲染出来的样子 / 文件本身的源码"
          aria-label="渲染出来的样子 / 文件本身的源码"
          onClick={() => setSource((v) => !v)}
        >
          {source ? <IconCodeGlyph size={13} /> : <IconEyeGlyph size={13} />}
        </button>
      )}
      {/* 编辑模式(2026-09-30):开着的时候单击正文任意一块就直接进块编辑,不必先双击;
          链接跳转 / 任务框打勾暂时失效(整段取舍见 ui-shared.tsx 的 MarkdownView @param
          editMode)。只在这一档本来就能编辑时画出来 —— 二进制 / 只读上限截断的文件不画。
          图标是箭头指针 + 小旗子(`IconEditModeGlyph`),不是铅笔:这张工具条已经有一颗
          「在编辑器中打开」用了铅笔图标(`IconPencilGlyph`),两颗都画铅笔会被当成同一个
          按钮;指针在语义上也更贴"单击就能改"而不是"另开一个编辑器"。 */}
      {editable && !source && kind === 'markdown' && (
        <button
          className={`pane__header-btn${editMode ? ' is-active' : ''}`}
          type="button"
          title="编辑模式:开着时单击正文就能直接改,不必双击;链接和任务框暂时失效"
          aria-label="编辑模式"
          onClick={() => setEditMode((v) => !v)}
        >
          <IconEditModeGlyph size={13} />
        </button>
      )}
      {(canDocFull || docFull.full) && (
        <DocFullscreenButton
          full={docFull.full}
          onToggle={docFull.toggle}
          keyHint={formatSignature(kbRef.current['doc-fullscreen'], window.api.platform === 'darwin')}
        />
      )}
      <button
        className="pane__header-btn"
        type="button"
        title="在编辑器中打开"
        aria-label="在编辑器中打开"
        onClick={onOpenInEditor}
      >
        <IconPencilGlyph size={13} />
      </button>
    </div>
  )

  if (state.kind === 'loading') return <div className={`${rootCls} editor__empty`} ref={docFull.ref}>载入中…</div>
  if (state.kind === 'error') return <div className={`${rootCls} editor__empty`} ref={docFull.ref}>{state.message}</div>
  if (state.kind === 'image')
    return (
      <div className={rootCls} ref={docFull.ref}>
        {/* 2026-12-15 和「代码」tab 的图片工具条一起补齐:← 🕘 → + 全屏(比稿选的 B)。
            ← → 采「当前位置」靠下面 ImageView 挂的 data-doc-path。 */}
        {bar(
          {
            short: `${natural ? `${natural} · ` : ''}${fmtBytes(state.img.size)}`,
            full: `图片${natural ? ` · ${natural}` : ''} · ${fmtBytes(state.img.size)}`
          },
          undefined,
          true
        )}
        <ImageView
          src={`data:${state.img.mime};base64,${state.img.dataBase64}`}
          alt={path}
          onNatural={setNatural}
          docPath={path}
        />
      </div>
    )
  if (state.read.binary)
    return (
      <div className={rootCls} ref={docFull.ref}>
        {bar(`二进制 · ${fmtBytes(state.read.bytes)}`)}
        <div className="editor__empty">这个文件是二进制的,标签页里看不了源码。</div>
      </div>
    )

  // 切到源码:放在所有渲染分支**之前**,一处就把 markdown / svg / html 三种都接住了。
  // 2026-09-30 起这一档不再硬只读——`content` 才是这份文件此刻正在编辑的那份缓冲区,和
  // 渲染视图共用同一份状态,`state.read.content` 只在磁盘重载那一刻才被同步进 `content`。
  if (source && canSwitch)
    return (
      <div className={rootCls} ref={docFull.ref}>
        {conflictBanner}
        {bar(editable ? '源码' : '源码 · 只读', undefined, true)}
        <CodeEditor
          path={path}
          projectId={projectId}
          value={content}
          docVersion={docVersion}
          readOnly={!editable}
          gotoSeq={0}
          onChange={onEdit}
          onSave={() => void save()}
          onBlur={() => {
            if (autoSave) void save()
          }}
        />
      </div>
    )

  if (csvTable)
    return (
      <div className={rootCls} ref={docFull.ref}>
        {conflictBanner}
        {bar('表格 · 只读')}
        <CsvView text={content} path={path} />
      </div>
    )
  if (kind === 'svg')
    return (
      <div className={rootCls} ref={docFull.ref}>
        {conflictBanner}
        {/* ← → 给:ImageView 挂了 data-doc-path,跳转环认得这张图(同上面图片那一支)。 */}
        {bar(natural ? `预览 · ${natural}` : '预览', undefined, true)}
        <ImageView
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`}
          alt={path}
          onNatural={setNatural}
          docPath={path}
        />
      </div>
    )
  if (state.previewSrc)
    return (
      <div
        className={rootCls}
        ref={docFull.ref}
        // 全屏时工具条跟页面底色走,理由同 editor/index.tsx 的 `.editor__main` 那处。
        {...docLookAttrs(docFull.full && kind === 'html' && htmlTheme.effective !== 'skin' ? htmlLook : null)}
        // 毛玻璃顶条,同 editor/index.tsx 那处:html 不让位,iframe 从最顶上铺起。
        data-doc-glass={docFull.full && kind === 'html' ? '' : undefined}
      >
        {/* pdf 不接缩放:PDFium 自己的阅读器已经有一套捏合缩放,叠一层我们自己的只会打架。
            video/audio 同理没有"缩放画面"这回事,直接用原来的裸元素。 */}
        {bar(
          '预览',
          kind === 'html' ? htmlZoom : undefined,
          kind === 'html' && !!state.previewSrc,
          kind === 'html' ? 'html' : undefined
        )}
        {kind === 'video' ? (
          <video key={previewKey} className="editor__mediaview" src={state.previewSrc} controls />
        ) : kind === 'audio' ? (
          <audio key={previewKey} className="editor__mediaview" src={state.previewSrc} controls />
        ) : kind === 'html' ? (
          // 外面这层 `.editor__doc` 是 ⌘F 的区域锚点 + 那条查找栏的落点,和上面 md 那一枝
          // 同一套(整段在 index.tsx 的 docRef 上)。**只有 html 这一枝有** —— pdf / 音视频
          // 没有"一份可搜的正文"这回事,给它们挂上等于让 ⌘F 开出一条恒 0/0 的栏。
          // 套在 `.editor__htmlzoom` **外面**而不是替换它:`data-doc-path`(跳转栈的采集点)
          // 和缩放那个 ref 认的都是"真正在滚的那一层",挪一层就都不对了。
          <div className="editor__doc" data-focus-region="doc" tabIndex={-1} ref={docRef} onKeyDown={docKeys}>
            {findBar}
            <div
              className="editor__htmlzoom"
              ref={htmlZoom.containerRef}
              data-doc-path={path}
              data-preview-theme={htmlTheme.effective}
            >
              <iframe
                key={previewKey}
                ref={bridgeRef}
                // `is-paper` = 纸已经铺上(preview-paper.ts:纸等文档)。这块面板是"不看就
                // 卸载"的一档,所以不用传 active —— 每次回来都是一次全新的挂载 + 加载。
                className={`editor__htmlview${paper.paperOn ? ' is-paper' : ''}`}
                src={state.previewSrc}
                title={`预览 ${path}`}
                // allow-popups(2026-12-16):页面里的 window.open / 具名 target 开得出来,去哪由主进程
                // 的路由表定(main/web-surfaces.ts)。**不给** allow-popups-to-escape-sandbox —— 子窗
                // 继承这里的不透明源。file-peek 的缩略图刻意不加(那是一张图,不该开出窗来)。
                sandbox="allow-scripts allow-popups"
                onLoad={paper.onLoad}
                data-zoom-layer=""
                style={
                  htmlZoom.scale !== 1
                    ? { transform: `scale(${htmlZoom.scale})`, transformOrigin: '0 0' }
                    : undefined
                }
              />
            </div>
          </div>
        ) : (
          // pdf:完全不带 sandbox,理由见 editor/index.tsx 同一处 2026-08-19 的实测注释。
          <iframe
            key={previewKey}
            className={`editor__htmlview${paper.paperOn ? ' is-paper' : ''}`}
            src={state.previewSrc}
            title={`预览 ${path}`}
            onLoad={paper.onLoad}
            // 没有 `.editor__htmlzoom` 那层壳,配色属性盖在自己身上;只跟默认档(见 index.tsx 同处)。
            data-preview-theme={htmlTheme.effective}
          />
        )}
      </div>
    )
  if (kind === 'markdown')
    return (
      /* `data-focus-region="doc"` + `tabIndex={-1}`:这两个必须**成对**出现,少哪个 ⌘F 都
         会安静地落回会话面板 —— 整段判据在 ui-shared 的 useDocRegion 上。
         ⚠️ 只有 md 这一档挂。图片 / html / 视频 / 二进制 / 代码那几档**不挂**:html 是
            `sandbox="allow-scripts"` 的不透明源(渲染层碰不到它的 DOM)、代码那档是 Monaco
            自己的查找。挂上去的表现是"栏开出来了,搜什么都是 0/0"。 */
      <div
        className={rootCls}
        data-focus-region="doc"
        tabIndex={-1}
        ref={mdRootRef}
        onKeyDown={docKeys}
        // 全屏时工具条跟纸走,理由同 editor/index.tsx 的 `.editor__main` 那处。
        data-md-theme={docFull.full && mdTheme.effective !== 'skin' ? mdTheme.effective : undefined}
        // 毛玻璃顶条,同 editor/index.tsx 那处(冲突横幅挂着时由 CSS 自己退掉)。
        data-doc-glass={docFull.full ? '' : undefined}
      >
        {conflictBanner}
        {bar('预览', mdZoom, true, 'markdown')}
        {/* 查找栏摆在工具条与正文之间(同预览容器那条的位置),正文因此矮一点 ——
            不做成浮层,理由同对话那条:会和正文右上角的东西打架。 */}
        {findBar}
        {/* 捏合缩放的监听点 —— 整段理由在 editor/index.tsx 同一处(一句话:正文里的图带着
            `max-width: 100%`,窄面板下是被**压小**了,而 transform 放大内联 SVG 是真清晰)。 */}
        <div className="editor__mdzoom" ref={mdZoom.containerRef} data-md-theme={mdTheme.effective}>
          <MarkdownView
            className="editor__mdview markdown-body"
            path={path}
            colorMode={mdTheme.effective === 'skin' ? undefined : mdTheme.effective}
            text={content}
            // 同 editor/index.tsx 那处:这也是一份**文件**的预览(只是走的是分栏那条路)。
            toc
            zoom={mdZoom.scale}
            // 预览里双击/单击块编辑直接改源文件(2026-09-30,「预览页可编辑」阶段 2)。
            // `truncated` 时不传:改了也存不下去,宁可这份文件整体只读也不要"看起来能改"。
            onEdit={editable ? onEdit : undefined}
            editMode={editMode}
            commitRef={mdCommitRef}
            readImage={readMdImage}
            readText={readMdText}
          />
          {/* 选中一段就地评论,同 editor/index.tsx 那处 */}
          <DocCommentLayer path={path} text={content} />
        </div>
      </div>
    )
  return (
    <div className={rootCls} ref={docFull.ref}>
      {conflictBanner}
      {bar(editable ? '源码' : '只读预览', undefined, true)}
      <CodeEditor
        path={path}
        projectId={projectId}
        value={content}
        docVersion={docVersion}
        readOnly={!editable}
        gotoSeq={0}
        onChange={onEdit}
        onSave={() => void save()}
        onBlur={() => {
          if (autoSave) void save()
        }}
      />
    </div>
  )
}

/**
 * 这个文件**为什么没法逐行对比** —— 能比就返回空串(那才画 Monaco)。
 *
 * ⚠️ 它存在的理由是一次**静默失效**:二进制文件(图片、字体、压缩包)两边都拿不到正文 ——
 * HEAD 那半是一坨 utf8 解出来的乱码、工作区那半 `fs.read` 直接给空串 —— 于是对比视图挂一个
 * 左右全白的 Monaco,和"这文件没改动"长得一模一样,一个字的解释都没有(用户 2026-08-12 报的
 * 就是这个)。「读不到 ≠ 没有」得说出口。
 *
 * 顺序有讲究:先说二进制(那是**这个文件的性质**,换台机器、改多大的上限都一样),再说超限
 * (那是**我们这边的闸**,是个能商量的数)。反过来的话,一张 5 MB 的 PNG 会被说成"太大了",
 * 让人以为把上限调大就能看见图。
 *
 * 两个视图共用一份(工作区改动列表的 WorkingDiffView 在 git.tsx,编辑器的「对比改动」在下面),
 * 各写一份的话措辞迟早分叉,而这几句话正是这次修复的**全部产出**。
 */
export function undiffableNote(
  head: GitFileDiff,
  work: Pick<FsReadResult, 'truncated' | 'binary' | 'bytes'> | null
): string {
  if (head.blocked === 'binary' || work?.binary)
    return `这是二进制文件(图片、字体、压缩包这类),没法逐行对比 —— git 自己也只记「变了」,不记变了哪几行。${
      work && work.bytes > 0 ? `当前这份 ${fmtBytes(work.bytes)}。` : ''
    }`
  if (head.blocked === 'too-big')
    return `上次提交的那一版有 ${fmtBytes(head.headBytes)},超过 2 MB 的对比上限,不展开。`
  if (work?.truncated) return `当前这份有 ${fmtBytes(work.bytes)},超过编辑器 ${fmtBytes(READ_CAP)} 的读取上限,不展开对比。`
  return ''
}

/** Compare-changes view: the file's git HEAD version vs its current content, in a
 *  Monaco side-by-side diff (read-only). Snapshot of `content` at mount / file switch.
 *  `read` = 这份内容是怎么读回来的(二进制 / 超限时 `content` 是空串,那时要画提示而不是空对比)。
 *  `refreshKey` = 仓库变过(提交 / 切分支)—— 左边那半是 HEAD,不跟着重读的话,提交完这里
 *  还会拿旧的 HEAD 和一模一样的当前内容比,满屏红绿而其实早就提交干净了。
 *  `path` 是**项目相对**的(编辑器手上那份);`repoPrefix` 是 GitRepoStatus.prefix —— git 通道
 *  要仓库根相对路径,两者一拼才是。null = 编辑器还没拿到那一帧 status,这里自己问一次。 */
function DiffView({
  path,
  repoPrefix = null,
  content,
  read,
  refreshKey
}: {
  path: string
  repoPrefix?: string | null
  content: string
  read?: Pick<FsReadResult, 'truncated' | 'binary' | 'bytes'>
  refreshKey?: number
}) {
  const git = useProjectGit()
  const [head, setHead] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [status, setStatus] = useState<'loading' | 'ready' | 'norepo' | 'new' | 'undiffable'>('loading')
  const pathRef = useRef(path)
  useEffect(() => {
    let alive = true
    // 只有**换文件**才退回 loading。仓库变了那次是原地换掉左半边(几毫秒的本地 git),中间插一帧
    // 空状态会把 Monaco 拆掉重建 —— 白闪一下,还丢掉滚动位置。
    if (pathRef.current !== path) {
      pathRef.current = path
      setStatus('loading')
    }
    // ⚠️ 前缀没到时不拿空串顶:子目录项目里空串 = 拿仓库根那份同名文件的 HEAD 来比,
    //    对比视图会画出一份**看着很像**、其实是别的文件的 diff。
    // `?? ''`:旧主进程不回这一格(dev 下只热更了渲染层),同 editor/index.tsx 那条。
    const prefix = repoPrefix !== null ? Promise.resolve(repoPrefix) : git.status().then((s) => s.prefix ?? '')
    void prefix.then((p) => git.fileDiff(toRepoPath(p, path))).then((r) => {
      if (!alive) return
      if (!r.isRepo) return setStatus('norepo')
      const why = undiffableNote(r, read ?? null)
      // ⚠️ 比「未跟踪」先判:一个刚拖进来的 PNG 两条都成立,而"新文件,没有历史版本可比"会让人
      // 以为提交之后就能看见对比 —— 提交之后它照样比不了。
      if (why) {
        setNote(why)
        return setStatus('undiffable')
      }
      if (!r.tracked) return setStatus('new')
      setHead(r.head)
      setStatus('ready')
    })
    return () => {
      alive = false
    }
  }, [path, repoPrefix, refreshKey, read?.truncated, read?.binary, read?.bytes])
  if (status === 'ready' && head !== null) return <MonacoDiffHost before={head} after={content} path={path} />
  return (
    <div className="editor__monaco editor__diff">
      {status === 'norepo' && <div className="editor__empty">当前项目不是 git 仓库,无法对比改动。</div>}
      {status === 'new' && <div className="editor__empty">这是一个新文件(尚未提交),没有可对比的历史版本。</div>}
      {status === 'undiffable' && <div className="editor__empty">{note}</div>}
    </div>
  )
}

export { CodeEditor, MonacoDiffHost, MonacoTextHost, DiffView }

