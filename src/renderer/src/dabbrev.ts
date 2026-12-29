// **⌥/ 按前文补全**(emacs 的 `dabbrev-expand`):一轮从哪儿找、连着按怎么换下一个、什么时候算完。
// 怎么认词在 emacs/dabbrev.ts;代码编辑器里字怎么写回去在 editor/emacs-keys.ts。
//
// ── 候选的次序 ──────────────────────────────────────────────────────────────
// 手上这份正文(光标前由近及远,再往后)→ 这条对话,新的在前 → 开着的编辑器 → 别的打开着的文件 →
// 项目里的文件名。前三样就在内存里,按下去当场就补;后两样要读盘,轮到它们才去读。
//
// ── 一轮 ────────────────────────────────────────────────────────────────────
// 接着换下一个的条件和 ⌥Y 一样(kill-ring.ts 的 Spot):上一条就是 ⌥/,而且字和光标都没动过。
// 换的时候先撤回补全前的样子再写一遍,于是一整轮在撤销里只有一步,⌃/ 一次回到没补的时候。

import { filesLike, stemBefore, wordsAround, wordsLike } from './emacs/dabbrev'
import { message } from './echo'
import { landed, noteOtherCommand, stillExpanded, yankPending, type Spot } from './kill-ring'
import { withTextInput } from './leader-ime'
import { localRunners } from './local-command'
import { activeEnd, clearTextMark } from './point'
import { replaceIn, writeValue } from './text-edit'
import { computeUndo, lastStep } from './undo-ring'

/** 能补全的一处正文。 */
export interface DabbrevField {
  /** 整份正文,和光标在第几个字。 */
  look: () => { text: string; at: number } | null
  /** 是文件的话,哪一份 —— 找别的文件时跳过它。 */
  path?: string | null
  spot: () => Spot | undefined
  /** 光标前那半个词换成 `word`,算一步撤销。没写成(只读)返回 false,话由它自己说。 */
  put: (stem: string, word: string) => boolean
  /** 退回上一次 `put` 之前。 */
  undo: () => void
}

interface Sources {
  /** 这条对话里的话,新的在前。 */
  chat: () => string[]
  /** 当前项目和它打开着的文件。没有项目给 null。 */
  project: () => { id: string; open: readonly string[] } | null
}

let sources: Sources = { chat: () => [], project: () => null }

/** 对话和文件住在 App 里,由它注进来(同 isearch 的 configureIsearch)。 */
export function configureDabbrev(from: Sources): void {
  sources = from
}

interface Round {
  stem: string
  /** 补过的,不再给第二遍。 */
  seen: Set<string>
  next: Iterator<string>
  /** 要读盘的那些读了没有。 */
  disk: 'todo' | 'reading' | 'done'
  /** 正文里此刻是补出来的词,不是原来那半个。 */
  shown: boolean
}
let round: Round | null = null

/** 刚才那一下 ⌥/ 补出东西了没有 —— 放宏时一轮走空了要停(macro-play.ts)。 */
export const expanded = (): boolean => !!round?.shown

/**
 * 每份正文轮到了才去翻:头一个候选多半就在眼前这几行里。
 *
 * 手上这一份不翻第二遍(读盘那边也是):光标后面还连着字的时候(`zeb|x`),上一个候选和它拼出来的
 * `zebrax` 会被当成一个新词。
 */
function* nearby(text: string, at: number, stem: string, mine?: string | null): Generator<string> {
  yield* wordsAround(text, at, stem)
  for (const said of sources.chat()) {
    yield* wordsLike(said, stem)
      .map((w) => w.word)
      .reverse()
  }
  for (const [, runner] of localRunners()) {
    const path = runner.where?.()?.path
    if (path && path !== mine) yield* wordsLike(runner.text?.()?.text() ?? '', stem).map((w) => w.word)
  }
}

/** 读不到的(没权限、远程断了)当它没有:补全少几个候选,不该连累已经找到的。 */
async function fromDisk(stem: string, mine?: string | null): Promise<string[]> {
  const project = sources.project()
  if (!project) return []
  const { fs } = window.api
  const [names, ...files] = await Promise.all([
    fs.listAllFiles(project.id).catch(() => []),
    ...project.open.filter((path) => path !== mine).map((path) => fs.read(path, project.id).catch(() => null))
  ])
  return [...files.flatMap((f) => (f ? wordsLike(f.content, stem).map((w) => w.word) : [])), ...filesLike(names, stem)]
}

/** 换上 `word`;null = 走空了,还原,说一声。 */
function show(field: DabbrevField, r: Round, word: string | null): void {
  const was = r.shown
  if (was) field.undo()
  r.shown = word !== null && field.put(r.stem, word)
  const spot = field.spot()
  if (r.shown && spot) landed('expand', spot)
  else noteOtherCommand() // 下一次 ⌥/ 从头再来一轮
  if (word === null) message(was ? `「${r.stem}」没有别的可补了,已经还原` : `没找到「${r.stem}」开头的词`)
}

/** 按了一次 ⌥/。`n` = ⌃U 的数字:往后跳几个。 */
export function expand(field: DabbrevField, n: number): void {
  const going = stillExpanded(field.spot()) ? round : null
  if (going?.disk === 'reading') return // 还在读上一下要的那些,读完就补上
  noteOtherCommand()
  const now = field.look()
  const stem = going?.stem ?? (now ? stemBefore(now.text, now.at) : '')
  if (!now || !stem) {
    round = null
    return message('光标前面没有写到一半的词')
  }
  const r = (round = going ?? {
    stem,
    seen: new Set(),
    next: nearby(now.text, now.at, stem, field.path),
    disk: 'todo',
    shown: false
  })
  const pick = (): string | null => {
    for (let at = r.next.next(); !at.done; at = r.next.next()) {
      if (r.seen.has(at.value)) continue
      r.seen.add(at.value)
      if (--n < 1) return at.value
    }
    return null
  }
  const word = pick()
  if (word !== null || r.disk === 'done') return show(field, r, word)
  r.disk = 'reading'
  const spot = field.spot()
  if (spot) landed('expand', spot)
  yankPending(
    fromDisk(stem, field.path).then((more) => {
      r.disk = 'done'
      r.next = more.values()
      // 读的工夫里打了字、挪了光标、按了别的命令:这一下就算了。
      // 这时输入框可能正临时只读着(⌃X z 接着按、按了 ⌥M),撤销会拒绝只读的框,得先还回去。
      if (stillExpanded(field.spot())) withTextInput(() => show(field, r, pick()))
    })
  )
}

/** 在输入框里按了一次。 */
export function expandInField(el: HTMLTextAreaElement | HTMLInputElement, n: number): void {
  if (el.readOnly || el.disabled) return message('这份内容是只读的,改不了')
  expand(
    {
      look: () => ({ text: el.value, at: activeEnd(el) }),
      spot: () =>
        el.isConnected
          ? { on: lastStep(el) ?? el, look: `${el.selectionStart},${el.selectionEnd}\n${el.value}` }
          : undefined,
      put: (stem, word) => {
        const at = activeEnd(el)
        clearTextMark(el)
        replaceIn(el, at - stem.length, at, word)
        return true
      },
      undo: () => {
        const was = computeUndo(el)
        if (was) writeValue(el, was.value, was.selectionStart, was.selectionEnd)
      }
    },
    n
  )
}
