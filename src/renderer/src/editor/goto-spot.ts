// **代码编辑器里的「去哪儿」:转到行(⌥G g)、上次改动的地方(⌥G l)。** 怎么跳、选中态怎么带着走
// 在 emacs-keys.ts,这儿只算落点:行号怎么念,改过的地方怎么记、怎么一处处往前翻。

import type * as monacoNs from 'monaco-editor'

/** 「120」「120:8」,全角的冒号逗号也认。念不出来给 null;列不写是行首。 */
export function parseLineSpec(text: string): { line: number; column: number } | null {
  const m = /^\s*(\d+)\s*(?:[:,\uFF1A\uFF0C]\s*(\d+)\s*)?$/.exec(text)
  return m && { line: Number(m[1]), column: Number(m[2] ?? 1) }
}

/** 一份文件最多记多少处。 */
const MAX_SPOTS = 50

/**
 * 每份文件改过的地方(第几个字),新的在后。按文件记不按编辑器记:同一个实例会换文件,换回来还要认得。
 *
 * ⚠️ 只在这个窗口开着的这阵子有,不落盘 —— 重开之后文件多半已经被别处改过,记着的位置是错的。
 */
const spotsOf = new Map<string, number[]>()

type Change = Pick<monacoNs.editor.IModelContentChange, 'rangeOffset' | 'rangeLength' | 'text'>

/**
 * 又改了一下。记着的旧位置跟着字挪;同一行、上下挨着的行算同一处(接着打的一段字、连着敲的几行),
 * 不然往前翻一步只退一个字。
 */
export function addSpot(
  spots: readonly number[],
  changes: readonly Change[],
  lineOf: (offset: number) => number
): number[] {
  // 一次改好几处(多光标)的几段,位置都是照改之前那份给的,所以每一段的增减各算各的、加起来就是。
  const moved = (at: number): number =>
    changes.reduce((to, c) => {
      const end = c.rangeOffset + c.rangeLength
      if (end <= at) return to + c.text.length - c.rangeLength
      return c.rangeOffset < at ? to + c.rangeOffset + c.text.length - at : to
    }, at)
  const [c] = changes
  if (!c) return [...spots]
  const fresh = moved(c.rangeOffset + c.rangeLength)
  const line = lineOf(fresh)
  return [...spots.map(moved).filter((s) => Math.abs(lineOf(s) - line) > 1), fresh].slice(-MAX_SPOTS)
}

/** 往前(`n` 为负是往后)数第 `n` 处。光标正停在其中一处上就接着数,不然从最近那处数起。没有了给 null。 */
export function stepSpot(spots: readonly number[], at: number, n: number): number | null {
  const here = spots.lastIndexOf(at)
  return spots[(here < 0 ? spots.length : here) - n] ?? null
}

/** 一个编辑器记自己改过的地方。`doc` 给出此刻是哪份文件;没有文件的(批量编辑)就只记在这个实例上。 */
export function trackSpots(
  editor: monacoNs.editor.IStandaloneCodeEditor,
  doc: () => string | null
): { spots: () => readonly number[]; dispose: () => void } {
  let own: number[] = []
  const get = (): number[] => {
    const key = doc()
    return key === null ? own : (spotsOf.get(key) ?? [])
  }
  const set = (to: number[]): void => {
    const key = doc()
    if (key === null) own = to
    else spotsOf.set(key, to)
  }
  const sub = editor.onDidChangeModelContent((e) => {
    const model = editor.getModel()
    if (!model) return
    // 整份换掉(换了文件、盘上被改了重载)不是在这儿改的。记着的那几处可能已经超出去了,收回末尾以内。
    if (e.isFlush) return set([...new Set(get().map((at) => Math.min(at, model.getValueLength())))])
    set(addSpot(get(), e.changes, (at) => model.getPositionAt(at).lineNumber))
  })
  return { spots: get, dispose: () => sub.dispose() }
}
