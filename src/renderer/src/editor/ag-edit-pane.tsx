// **helm-ag 的批量编辑**:把命中摊成一块能改的正文,改完一次写回各个文件(原版 `C-c C-e`)。
//
// 每一行就是一条命中;`路径:行号` 画在行号栏里 —— 原版是给那一段文字加只读属性,这里它根本
// 不在正文里,替换和多光标都碰不到。取行、守行数、写回的规矩在 ../ag-edit.ts。
//
// 键照原版:⌃C ⌃C 写回 · ⌃C ⌃K 放弃(改过就先问)· ⌃C ⌃D 标删这一行 · ⌃C ⌃U 取消标删。
// ⌘S 也写回(它在这一层本来是「保存文件」,指的是底下那个编辑器,而人眼前是这一块)。
//
// ⚠️ 这四记在**捕获阶段**截:⌃K / ⌃D 在编辑器里各有本来的意思(删到行尾、删一个字),而
//    Monaco 的 onKeyDown 是逐个广播的,拦不住同一记的下一个监听者。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import monaco from '../monaco'
import {
  describeSkips,
  describeWrite,
  lineBreach,
  touchedRows,
  writeAgEdits,
  type AgEditFs,
  type AgEditSession,
  type AgRow
} from '../ag-edit'
import { CANCEL_LEVEL } from '../cancel-stack'
import { message } from '../echo'
import { useFloater } from '../floater'
import { composingKey } from '../leader-ime'
import { monoFont } from '../skins/read-token'
import { monacoThemeName } from '../skins/monaco-theme'
import { EDITOR_PREFS_EVENT, editorPrefs, isDarkTheme } from '../ui-shared'
import { attachEmacsKeys, clearEditorMark } from './emacs-keys'

/** App 那边够得着的两件事:⌘S 写回;要不要拦着不让另开一块。 */
export interface AgEditHandle {
  commit: () => void
  dirty: () => boolean
}

/** 行号栏最多这么宽;路径更长就从左边省略(文件名和行号在右头,那才是认路要看的)。 */
const GUTTER_MAX = 48

export function gutterLabel(r: Pick<AgRow, 'path' | 'line'>): string {
  const s = `${r.path}:${r.line}`
  return s.length > GUTTER_MAX ? `…${s.slice(s.length - GUTTER_MAX + 1)}` : s
}

export function AgEditPane({
  session,
  hidden,
  fs,
  onDone,
  handleRef
}: {
  session: AgEditSession
  /** 切到别的项目去了:藏着,改到一半的字留着,切回来还在。 */
  hidden: boolean
  fs: AgEditFs
  /** 收掉这一层;给 `next` 就是换成那一份接着改(只写成了一部分)。 */
  onDone: (next?: AgEditSession) => void
  handleRef: { current: AgEditHandle | null }
}): React.JSX.Element {
  const { rows } = session
  const hostRef = useRef<HTMLDivElement | null>(null)
  const edRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  // 正文和标删各有两份:state 只管画,ref 才拿来做决定。
  // ⚠️ 编辑器派发的输入事件对 React 不是离散事件,state 要晚一拍才渲染 —— 打完字紧接着
  //    Esc / ⌘S,读 state 会得到「没有改动」,面板当场关掉,刚打的字就没了。
  const [texts, setTextsState] = useState<readonly string[]>(session.texts)
  const [deleted, setDeletedState] = useState<ReadonlySet<number>>(() => new Set())
  const now = useRef({ texts, deleted })
  const setTexts = (t: readonly string[]): void => {
    now.current = { ...now.current, texts: t }
    setTextsState(t)
  }
  const setDeleted = (d: ReadonlySet<number>): void => {
    now.current = { ...now.current, deleted: d }
    setDeletedState(d)
  }
  const isDirty = (): boolean => touchedRows(rows, now.current.texts, now.current.deleted).length > 0
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const writing = useRef(false)
  const [note, setNote] = useState(() => describeSession(session))
  const prefix = useRef(false)
  const touched = useMemo(() => touchedRows(rows, texts, deleted), [rows, texts, deleted])
  const files = new Set(touched.map((i) => rows[i].path)).size

  const commit = async (): Promise<void> => {
    if (writing.current) return
    const { texts, deleted } = now.current
    if (!isDirty()) {
      message('没有改动')
      onDone()
      return
    }
    writing.current = true
    setBusy(true)
    edRef.current?.updateOptions({ readOnly: true }) // 正在写的时候再打的字没有去处
    const r = await writeAgEdits(rows, texts, deleted, fs)
    if (r.failed.length === 0) {
      message(describeWrite(r))
      onDone()
      return
    }
    // 没写成的留下来接着改 —— 人打的那些字只有这儿有。
    const left = r.failed.map((f) => ({ ...rows[f.index], line: f.line }))
    onDone({
      ...session,
      id: session.id + 1,
      rows: left,
      texts: r.failed.map((f) => texts[f.index]),
      skipped: r.failed.map((f, n) => ({ path: left[n].path, line: f.line, why: f.why })),
      capped: false
    })
    message(`${r.files ? `${describeWrite(r)};` : ''}${r.failed.length} 行没写成,留在面板里`)
  }

  const abandon = (): void => {
    if (writing.current) return
    if (isDirty()) setAsking(true)
    else onDone()
  }

  const mark = (on: boolean): void => {
    const sel = edRef.current?.getSelection()
    if (!sel) return
    const next = new Set(now.current.deleted)
    for (let n = sel.startLineNumber; n <= sel.endLineNumber; n++) {
      if (on) next.add(n - 1)
      else next.delete(n - 1)
    }
    setDeleted(next)
  }

  const live = useRef({ commit, isDirty })
  live.current = { commit, isDirty }
  useEffect(() => {
    handleRef.current = {
      commit: () => void live.current.commit(),
      dirty: () => live.current.isDirty()
    }
    return () => {
      handleRef.current = null
    }
  }, [handleRef])

  const fl = useFloater({
    id: 'agedit',
    open: !hidden,
    layer: { kind: 'region', layer: 'agedit' },
    front: true,
    // 一记 Esc / ⌃G 只退一步,而且**永远不丢改动** —— 丢弃只有 ⌃C ⌃K 一条路。
    cancel: {
      level: CANCEL_LEVEL.OVERLAY,
      run: () => {
        const ed = edRef.current
        if (prefix.current) {
          prefix.current = false
          setNote('')
        } else if (asking) {
          setAsking(false)
          ed?.focus()
        } else if (hostRef.current?.querySelector('.find-widget.visible')) {
          ed?.trigger('ag-edit', 'closeFindWidget', null)
          ed?.focus()
        } else if (ed && clearEditorMark(ed)) {
          // 选中态撤掉了
        } else if (ed && (ed.getSelections()?.length ?? 0) + (ed.getSelection()?.isEmpty() ? 0 : 1) > 1) {
          ed.setPosition(ed.getPosition() ?? { lineNumber: 1, column: 1 })
        } else if (writing.current) {
          // 正在写盘,等它落定
        } else if (isDirty()) setNote('改动还没写回 —— ⌃C ⌃C 写回,⌃C ⌃K 放弃')
        else onDone()
        return true
      }
    }
  })

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const editor = monaco.editor.create(host, {
      value: session.texts.join('\n'),
      language: 'plaintext',
      theme: monacoThemeName(isDarkTheme()),
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: editorPrefs.fontSize,
      fontFamily: monoFont(),
      fontLigatures: true,
      wordWrap: editorPrefs.wordWrap ? 'on' : 'off',
      lineNumbers: (n) => (rows[n - 1] ? gutterLabel(rows[n - 1]) : ''),
      lineNumbersMinChars: Math.max(...rows.map((r) => gutterLabel(r).length)) + 3, // 左边距和右侧色条各占一格
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      folding: false,
      guides: { indentation: false },
      // 行与行没有关系(来自不同文件),补全和拖拽搬字都只会添乱。
      quickSuggestions: false,
      wordBasedSuggestions: 'off',
      dragAndDrop: false,
      unusualLineTerminators: 'off',
      fixedOverflowWidgets: true
    })
    edRef.current = editor
    // 行尾 / 制表宽度不许 Monaco 按内容猜:这几十行来自不同文件,猜出来的谁也不代表。
    const model = editor.getModel()
    model?.updateOptions({ tabSize: 2 })
    let good = session.texts as readonly string[]
    let mending = false
    const sub = editor.onDidChangeModelContent(() => {
      if (!model || mending) return
      const next = model.getLinesContent()
      const breach = lineBreach(good, next)
      if (!breach) {
        good = next
        setTexts(next)
        return
      }
      setNote(breach === 'count' ? '每一行对着一处命中,不能多也不能少 —— 要删掉一行用 ⌃C ⌃D' : '行和行不能换位置')
      // 撤掉这一步。放到微任务里:事件还在派发,这时候改模型会让后面的监听者拿到旧的变更。
      queueMicrotask(() => {
        if (model.isDisposed()) return
        mending = true
        void model.undo()
        // 撤销是按"一串输入"撤的,可能多撤了几个字 —— 补回违规之前的最后一版。
        const now = model.getLinesContent()
        const edits =
          now.length === good.length
            ? good.flatMap((text, i) => (now[i] === text ? [] : [{ range: new monaco.Range(i + 1, 1, i + 1, now[i].length + 1), text }]))
            : [{ range: model.getFullModelRange(), text: good.join('\n') }]
        if (edits.length > 0) {
          model.pushStackElement()
          model.pushEditOperations(null, edits, () => null)
        }
        mending = false
        setTexts(good)
      })
    })
    const emacs = attachEmacsKeys(editor)
    const onTheme = (): void => monaco.editor.setTheme(monacoThemeName(isDarkTheme()))
    const onPrefs = (): void =>
      editor.updateOptions({ fontSize: editorPrefs.fontSize, wordWrap: editorPrefs.wordWrap ? 'on' : 'off' })
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    mq?.addEventListener?.('change', onTheme)
    window.addEventListener('selena:themechange', onTheme)
    window.addEventListener(EDITOR_PREFS_EVENT, onPrefs)
    editor.focus()
    return () => {
      mq?.removeEventListener?.('change', onTheme)
      window.removeEventListener('selena:themechange', onTheme)
      window.removeEventListener(EDITOR_PREFS_EVENT, onPrefs)
      emacs.dispose()
      sub.dispose()
      editor.dispose()
      model?.dispose()
      edRef.current = null
    }
    // 换一份 session 时整块重挂(App 用 session.id 当 key),所以只跑一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 切走再切回来:焦点还给正文。
  useEffect(() => {
    if (!hidden) edRef.current?.focus()
  }, [hidden])

  // 改过的行左边一道色,标了删的划掉。
  const paint = useRef<monaco.editor.IEditorDecorationsCollection | null>(null)
  useEffect(() => {
    const ed = edRef.current
    if (!ed) return
    paint.current ??= ed.createDecorationsCollection()
    paint.current.set(
      touched.map((i) => ({
        range: new monaco.Range(i + 1, 1, i + 1, ed.getModel()?.getLineMaxColumn(i + 1) ?? 1),
        options: deleted.has(i)
          ? { isWholeLine: true, className: 'agedit__delline', inlineClassName: 'agedit__deltext' }
          : { isWholeLine: true, linesDecorationsClassName: 'agedit__changed' }
      }))
    )
  }, [touched, deleted])

  const onKeyCapture = (e: KeyboardEvent<HTMLDivElement>): void => {
    const took = (): void => {
      e.preventDefault()
      e.stopPropagation()
      e.nativeEvent.stopImmediatePropagation()
    }
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key) || composingKey(e.nativeEvent)) return
    if (asking) {
      if (e.key === 'y') onDone()
      else if (e.key === 'n') {
        setAsking(false)
        edRef.current?.focus()
      } else if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ') return // 两颗按钮自己收
      took()
      return
    }
    const letter = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey ? e.key.toLowerCase() : ''
    if (prefix.current) {
      prefix.current = false
      // Esc / ⌃G 已经由取消链在更外层收走了,走不到这儿。
      took()
      setNote('')
      if (letter === 'c') void commit()
      else if (letter === 'k') abandon()
      else if (letter === 'd') mark(true)
      else if (letter === 'u') mark(false)
      else setNote('⌃C 后面接 ⌃C 写回、⌃K 放弃、⌃D 标删这一行、⌃U 取消标删')
      return
    }
    if (letter !== 'c') return
    // 非 mac 上 ⌃C 是复制:选着字、或者焦点在查找框里时让路。
    if (window.api.platform !== 'darwin') {
      const ed = edRef.current
      if (!ed?.hasTextFocus() || ed.getSelections()?.some((s) => !s.isEmpty())) return
    }
    took()
    prefix.current = true
    setNote('⌃C-')
  }

  return (
    <div
      ref={fl.rootRef}
      className={`agedit${hidden ? ' is-hidden' : ''}`}
      role="dialog"
      aria-label="批量编辑"
      style={{ zIndex: fl.zIndex }}
      {...fl.anchorProps}
      onKeyDownCapture={onKeyCapture}
    >
      <div className="agedit__head">
        <span className="agedit__title">批量编辑</span>
        <span className="agedit__count">
          {touched.length > 0
            ? `${touched.length} / ${rows.length} 行有改动 · ${files} 个文件`
            : `${rows.length} 行 · ${new Set(rows.map((r) => r.path)).size} 个文件`}
        </span>
        <span className="agedit__note" role="status">
          {note}
        </span>
        {asking ? (
          <>
            <span className="agedit__ask">放弃这 {touched.length} 行改动?</span>
            <button type="button" className="btn btn--sm btn--confirm" onClick={() => onDone()}>
              放弃 (y)
            </button>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              // 焦点落在不丢东西的那颗上:手快多按一记回车不该把改动扔了。
              autoFocus
              onClick={() => {
                setAsking(false)
                edRef.current?.focus()
              }}
            >
              接着改 (n)
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void commit()}>
              {busy ? '正在写…' : '写回 ⌃C ⌃C'}
            </button>
            <button type="button" className="btn btn--sm btn--ghost" disabled={busy} onClick={abandon}>
              放弃 ⌃C ⌃K
            </button>
          </>
        )}
      </div>
      <div className="agedit__body" ref={hostRef} />
      <div className="agedit__foot">⌃C ⌃D 标删这一行 · ⌃C ⌃U 取消标删 · 行数不能变</div>
    </div>
  )
}

function describeSession(s: AgEditSession): string {
  const parts = [
    s.capped ? '搜索被截断过,这里不是全部命中' : '',
    s.skipped.length > 0 ? `${s.skipped.length} 行改不了:${describeSkips(s.skipped)}` : ''
  ]
  return parts.filter(Boolean).join(' · ')
}
