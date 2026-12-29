// APP_COMMANDS 那一族(shared/store.ts)按下去做什么。
//
// 手上的是哪个文件、光标在哪一行,这儿自己问焦点;只有 App 拿得到的(标签、面板、正在跑的命令)
// 由 App 摆成一份 AppCommandHost 递进来。没东西可做的一律说一句 —— 按了没反应分不清是没按到。

import {
  isCopyPathCommand,
  pathText,
  pathWithLines,
  stepDiag,
  type CopyPathCommand,
  type DiagSpot,
  type FileAtHand
} from './app-commands'
import { chatBookmark, jumpBookmark, listBookmarks, setBookmark, type BookmarkHost } from './bookmark-commands'
import { lineText, type BookmarkAt } from './bookmarks'
import { keydownFor } from './context-commands'
import { NOT_A_FILE_HERE } from './cover-yield'
import { message } from './echo'
import { fromMainProcess, runLocalCommandAtFocus } from './emacs-keys'
import { killText, noteOtherCommand } from './kill-ring'
import { isLinkCommand, runLinkCommand, type LinkHost } from './link-hints'
import { commandFocus, currentPlace, localRunnerAt } from './local-command'
import { lookUpWord } from './look-up-word'
import { viewLossage } from './lossage'
import { fullCommandArg } from './prefix-arg'
import { queryReplace } from './query-replace'
import { quickRun, type QuickHost } from './quick-run'
import { stringAtPoint, type StringEdit } from './string-edit'
import { wordAt } from './swoop'
import { fmtDuration } from './task-types'
import { replaceIn } from './text-edit'
import { baseName } from './ui-shared'
import type { AppCommand } from '../../shared/store'

type Spot = Omit<DiagSpot, 'message'>

export interface AppCommandHost extends Pick<QuickHost, 'saveOpen' | 'runNow'> {
  projectId: string
  /** 项目的绝对目录;不知道就是空串。 */
  projectDir: string
  /** 绝对路径在项目里就换成相对的,不在就原样。 */
  toRel: (path: string) => string
  /** 右侧开着的那个文件。`root` 只有不从项目根写起的(验证镜像)才给。 */
  openFile: () => { path: string; dirty: boolean; root: string | null } | null
  /** 眼前是草稿纸、待办这种不是文件的(cover-yield.ts):右侧那个盖在底下,说的不是它。 */
  covered: () => boolean
  /** 右侧此刻露着的就是 `openFile` 那份吗。 */
  fileShown: () => boolean
  rename: (rel: string) => void
  trash: (rel: string) => void
  /** 复制一份到问来的新路径。项目外的是绝对路径。 */
  copy: (path: string) => void
  /** 项目的文件在另一台机器上(这台的程序打不开它们)。 */
  remote: boolean

  composer: () => HTMLTextAreaElement | null
  attach: (path: string, isDir: boolean) => void
  /** 要把光标挪走了,记下此刻这一处,好让 ⌥, 回得来。 */
  noteJump: () => void

  /** 切回这个项目里上一个待过的对话。false = 只开着这一个。 */
  lastTab: () => boolean
  /** false = 没有可以撤回的。 */
  undoPanels: () => boolean

  diagnostics: () => DiagSpot[]
  /** 光标在代码里的哪一处。 */
  codeSpot: () => Spot | null
  jumpTo: (spot: DiagSpot) => void
  /** 摊开「诊断」那一页并把光标送进去。false = 没有这一页。 */
  showDiagnostics: () => boolean

  /** 本项目正在跑的命令(工具条、快捷键起的那种)。 */
  running: { id: string; label: string }[]
  /** AI 起的那种还有在跑的吗 —— 它们不归这条命令停。 */
  aiRunning: boolean
  stop: (id: string) => void
  /** 好几条在跑,挑哪一条停。 */
  pickToStop: () => void
  /** false = 这个窗口打开之后,这个项目还没跑过命令。 */
  rerun: () => boolean

  clock: { taskId: string; title: string } | null
  gotoClock: () => void
  clockIn: () => void
  /** 先问一句,再停表、不留这段记录。 */
  clockCancel: () => void

  bookmarks: BookmarkHost
  links: LinkHost
  editString: (edit: StringEdit) => void
}

/** 认「手上是哪个文件」要用的那几样。 */
type FileScene = Pick<AppCommandHost, 'projectDir' | 'toRel' | 'openFile' | 'covered'>

/** 文件树上光标那一行。 */
function rowAtHand(h: FileScene): FileAtHand | null {
  const row = commandFocus()?.closest<HTMLElement>('.ftree__row[data-rel]')
  if (!row) return null
  return {
    path: row.dataset.rel!,
    root: row.closest<HTMLElement>('[data-root]')?.dataset.root ?? h.projectDir,
    isDir: row.classList.contains('ftree__row--dir'),
    line: null,
    column: null,
    selection: null
  }
}

/**
 * 光标所在的那份代码;光标不在代码里就是右侧开着的那个文件(没有行号)。
 *
 * 光标在一段没有文件的字里(工具详情、批量编辑)、或者眼前是草稿纸这一类,就是没有:右侧那个这时
 * 人看不见,不能替他去动。
 */
function openAtHand(h: FileScene): FileAtHand | null {
  const here = currentPlace()
  if (here ? here.path === null : h.covered()) return null
  const open = h.openFile()
  const path = here?.path ?? open?.path
  if (!path) return null
  return {
    path: h.toRel(path),
    root: (open?.path === path && open.root) || h.projectDir,
    isDir: false,
    line: here?.line ?? null,
    column: here?.column ?? null,
    selection: here?.selection ?? null
  }
}

const NOT_A_FILE = '光标这儿的内容对不上这个项目里的哪个文件'
const whyNoFile = (h: FileScene): string =>
  currentPlace() ? NOT_A_FILE : h.covered() ? NOT_A_FILE_HERE : '没有打开的文件'
const noFile = (h: FileScene): void => message(whyNoFile(h))
const isOurs = (f: FileAtHand, h: FileScene): boolean => f.root === h.projectDir && !f.path.startsWith('/')

/** ⌥M s d 搜哪个目录(空串 = 整个项目)。树上光标停在一个目录上就是它,别的都是装着那个文件的那一层。 */
export function searchDirAtHand(h: FileScene): { dir: string } | { note: string } {
  const f = rowAtHand(h) ?? openAtHand(h)
  if (!f) return { note: whyNoFile(h) }
  if (!isOurs(f, h)) return { note: `「${baseName(f.path)}」不是这个项目里的文件,没法在它那儿搜` }
  return { dir: f.isDir ? f.path : f.path.slice(0, Math.max(0, f.path.lastIndexOf('/'))) }
}

/** 光标在这几块里(或者哪块都不在),说的就是眼前这条对话。 */
const CHAT_REGIONS = new Set<string | undefined>([undefined, 'chat', 'composer', 'perm', 'ask'])

/** ⌃X r m 该记哪一处:文件树上那一行、代码里那一行、右侧那份文档,都不是就是对话。一句话 = 记不了,为什么。 */
function placeAtHand(h: AppCommandHost): BookmarkAt | string {
  const el = commandFocus()
  const row = rowAtHand(h)
  if (row?.isDir) return '目录记不成书签 —— 把光标放到文件上'
  const here = row ? null : currentPlace()
  if (here && here.path === null) return NOT_A_FILE
  const onRight = !!el?.closest('[data-layer="right"]')
  const doc = onRight && !row && !here ? h.bookmarks.docAtHand() : null
  const path = row?.path ?? here?.path ?? doc?.path
  if (!path) {
    const region = onRight ? 'right' : el?.closest<HTMLElement>('[data-focus-region]')?.dataset.focusRegion
    return CHAT_REGIONS.has(region) ? chatBookmark(h.bookmarks.chatAtHand()) : '书签记得住的是文件、文档和对话,这儿都不是'
  }
  const open = h.openFile()
  if (row ? row.root !== h.projectDir : open?.path === path && open.root)
    return `「${baseName(path)}」在验证镜像里,下次同步就换掉了,记不住`
  const rel = h.toRel(path)
  if (here) {
    return { kind: 'code', path: rel, line: here.line, text: lineText(localRunnerAt(el)?.text?.()?.text() ?? '', here.line) }
  }
  const anchor = doc?.anchor ?? ''
  const heading = anchor && [...document.querySelectorAll('[data-doc-path] [id]')].find((n) => n.id === anchor)?.textContent
  return { kind: 'file', path: rel, anchor, heading: heading?.trim() || anchor }
}

/** 手上选中的字,没选就是光标处的词。 */
export function textAtHand(): string {
  const place = currentPlace()
  if (place) return place.text
  const el = commandFocus()
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    const { value, selectionStart: from, selectionEnd: to } = el
    return from === null || to === null ? '' : from < to ? value.slice(from, to) : wordAt(value, from)
  }
  return window.getSelection()?.toString() ?? ''
}

function copyPath(cmd: CopyPathCommand, f: FileAtHand): void {
  const text = pathText(cmd, f)
  if (!text) return message(`不知道这个项目在哪个目录,拼不出「${baseName(f.path)}」的绝对路径`)
  // 前后各断一次:连着 ⌃K 的两段会接成一条,这条路径哪边都不该接。
  noteOtherCommand()
  killText(text)
  noteOtherCommand()
  const wantsLine = cmd.startsWith('copy-path-line') || cmd === 'copy-path-relative-line'
  message(`已复制 ${text}${wantsLine && f.line === null ? '(光标不在代码里,没有行号)' : ''}`)
}

/** 预览、回答里选中的那段归「选中评论」。它认不认由它自己答(text-comment.tsx 听的那一记)。 */
function commentOnSelection(): boolean {
  const el = commandFocus() ?? document.body
  const key = keydownFor(window.api.platform === 'darwin' ? 'meta+shift+m' : 'ctrl+shift+m')
  return !fromMainProcess(() => el.dispatchEvent(key))
}

/** 交给主进程的那条路径:镜像里的给绝对的,它不从项目根写起。 */
const forMain = (f: FileAtHand, h: AppCommandHost): string => (f.root === h.projectDir ? f.path : `${f.root}/${f.path}`)

async function revealInFinder(h: AppCommandHost): Promise<void> {
  const f = rowAtHand(h) ?? openAtHand(h)
  if (!f) return noFile(h)
  const mirror = f.root !== h.projectDir
  if (h.remote && !mirror) return message('这个项目的文件在执行节点上,这台机器的访达里没有它')
  if (mirror && f.isDir) return message(`「${f.path}」是镜像里的文件夹,显示不了 —— 挑里面的一个文件`)
  const shown = await window.api.fs.reveal(forMain(f, h), h.projectId).catch(() => false)
  message(shown ? `在访达里显示 ${f.path}` : `盘上找不到「${f.path}」,访达里显示不了`)
}

function copyFile(h: AppCommandHost): void {
  const f = rowAtHand(h) ?? openAtHand(h)
  if (!f) return noFile(h)
  if (f.isDir) return message(`「${f.path}」是目录 —— 整个复制用文件树右键的「复制副本」`)
  if (f.root !== h.projectDir) return message(`「${baseName(f.path)}」在验证镜像里 —— 先打开它,再用「另存为」存进项目`)
  h.copy(f.path)
}

function openExternally(h: AppCommandHost): void {
  const f = rowAtHand(h) ?? openAtHand(h)
  if (!f) return noFile(h)
  const mirror = f.root !== h.projectDir
  if (h.remote && !mirror) return message('这个项目的文件在执行节点上,这台机器打不开它')
  // 项目外的绝对路径主进程只认文件(fs-core.ts 的 resolveExternalFile),交个文件夹过去它一声不响。
  if (mirror && f.isDir) return message(`「${f.path}」是镜像里的文件夹,打不开 —— 挑里面的一个文件`)
  window.api.fs.openInApp(forMain(f, h), h.projectId)
  const open = h.openFile()
  const stale = open?.dirty && h.toRel(open.path) === f.path ? ' —— 有没存的改动,打开的是盘上那份' : ''
  message(`用系统的程序打开 ${f.path}${stale}`)
}

function sendToChat(h: AppCommandHost): void {
  const row = rowAtHand(h)
  if (!row && !currentPlace() && commentOnSelection()) return
  const box = h.composer()
  if (!box) return message('这里没有输入框可以放')
  const f = row ?? openAtHand(h)
  if (!f) return currentPlace() || h.covered() ? noFile(h) : message('没有选中的字,也没有打开的文件')
  if (f.root !== h.projectDir) return message(`「${baseName(f.path)}」在验证镜像里,AI 读不到`)
  h.noteJump()
  const what = f.selection ? pathWithLines(f.path, f) : f.path
  if (f.selection) {
    const at = box.selectionEnd
    replaceIn(box, at, at, `${at > 0 && !/\s/.test(box.value[at - 1]) ? ' ' : ''}${what} `)
  } else h.attach(f.path, f.isDir)
  // 等附件那一枚画出来再送光标,免得它一露面又把光标挤走。
  requestAnimationFrame(() => box.focus())
  const open = h.openFile()
  const stale = open?.dirty && h.toRel(open.path) === f.path ? ' —— 有没存的改动,AI 读到的是盘上那份' : ''
  message(`${f.selection ? '已写进输入框' : '已附加'} ${what}${stale}`)
}

/** 打开一个文件最多等多久。过了光标还在原处,那就是人自己回来的。 */
const OPEN_WAIT_MS = 2000
/** 上一次跳去的那一处。光标当场没到(要等那个文件打开)才有 `waiting`:它这会儿还停在哪、等到几时。 */
let lastJump: { spot: DiagSpot; waiting: { from: Spot | null; until: number } | null } | null = null
const sameLine = (a: Spot | null, b: Spot | null): boolean => a?.path === b?.path && a?.line === b?.line
const sameSpot = (a: Spot | null, b: Spot | null): boolean => sameLine(a, b) && a?.column === b?.column

function jumpToError(h: AppCommandHost, n: number): void {
  const spots = h.diagnostics()
  if (spots.length === 0) return message('没有可跳的诊断 —— 只有开着的、接了语言服务的文件才有')
  const here = h.codeSpot()
  // 跳去别的文件要等它打开,而且只落得到行。这两种时候光标都还不在那一处上,接着数要从那一处数起。
  const waiting = lastJump?.waiting
  const onItsWay = !!waiting && Date.now() < waiting.until && sameSpot(here, waiting.from)
  const to = stepDiag(spots, lastJump && (onItsWay || sameLine(here, lastJump.spot)) ? lastJump.spot : here, n)
  if (!to) return message(n > 0 ? '后面没有诊断了' : '前面没有诊断了')
  h.noteJump()
  h.jumpTo(to)
  lastJump = { spot: to, waiting: sameLine(h.codeSpot(), to) ? null : { from: here, until: Date.now() + OPEN_WAIT_MS } }
  message(`诊断 ${spots.indexOf(to) + 1}/${spots.length} · ${to.message.split('\n')[0]}`)
}

function stopRunning(h: AppCommandHost): void {
  const [one, more] = h.running
  if (more) return h.pickToStop()
  if (one) {
    h.stop(one.id)
    return message(`已停掉「${one.label}」`)
  }
  message(h.aiRunning ? '在跑的是 AI 起的那条 —— 到终端里它那一页上点 × 停' : '这个项目没有正在跑的命令')
}

async function clockOut({ clock }: AppCommandHost): Promise<void> {
  if (!clock) return message('现在没有在计时')
  const entry = await window.api.tasks.clockOut(clock.taskId).catch(() => null)
  if (!entry) return message(`「${clock.title}」的计时没停下来`)
  message(`停了「${clock.title}」的计时${entry.end ? `,这次 ${fmtDuration(Date.parse(entry.end) - Date.parse(entry.start))}` : ''}`)
}

function runFileAtHand(h: AppCommandHost): void {
  const row = rowAtHand(h)
  const f = row ?? openAtHand(h)
  if (!f) return noFile(h)
  // 问得出来不等于看得见:网页、方案露着的时候,藏在底下的「代码」照样答得出它手上那份。
  if (!row && !h.fileShown()) return message(`「${baseName(f.path)}」没露在眼前 —— 先切到它再跑`)
  void quickRun(f, f.selection ? textAtHand() : null, h)
}

/** `n` 是 ⌃U 的参数,没给是 1。 */
export function runAppCommand(cmd: AppCommand, n: number, h: AppCommandHost): void {
  if (isCopyPathCommand(cmd)) {
    const f = rowAtHand(h) ?? openAtHand(h)
    if (f) copyPath(cmd, f)
    else noFile(h)
    return
  }
  if (isLinkCommand(cmd)) return runLinkCommand(cmd, h.links)
  switch (cmd) {
    case 'last-tab':
      if (!h.lastTab()) message('这个项目只开着这一个对话')
      return
    case 'layout-undo':
      if (!h.undoPanels()) message('没有可以撤回的面板变动')
      return
    case 'rename-file':
    case 'delete-file': {
      const f = rowAtHand(h) ?? openAtHand(h)
      if (!f) return noFile(h)
      if (!isOurs(f, h)) return message(`「${baseName(f.path)}」不是这个项目里的文件`)
      return cmd === 'rename-file' ? h.rename(f.path) : h.trash(f.path)
    }
    case 'send-to-chat':
      return sendToChat(h)
    case 'open-externally':
      return openExternally(h)
    case 'reveal-in-finder':
      return void revealInFinder(h)
    case 'copy-file':
      return copyFile(h)
    case 'view-lossage':
      return viewLossage()
    case 'describe-at-point':
      if (runLocalCommandAtFocus(cmd, null) === 'unknown') message('先把光标放到代码里 —— 说明的是光标处的那个名字')
      return
    case 'query-replace':
      return queryReplace(true)
    case 'complete-at-point':
      if (runLocalCommandAtFocus(cmd, null) === 'unknown') message('先把光标放到代码里 —— 补的是光标处的那个名字')
      return
    // 给没给数字要分得开(没给、或者光一个 ⌃U 的在底栏问),所以不用 `n`。
    case 'goto-line':
      if (runLocalCommandAtFocus(cmd, fullCommandArg()) === 'unknown') message('先把光标放到代码里 —— 转的是那份代码的第几行')
      return
    case 'goto-last-change':
      if (runLocalCommandAtFocus(cmd, n) === 'unknown') message('先把光标放到代码里 —— 回的是那份代码上次改动的地方')
      return
    case 'next-error':
      return jumpToError(h, n)
    case 'previous-error':
      return jumpToError(h, -n)
    case 'list-errors':
      if (!h.showDiagnostics()) message('没有诊断可列 —— 只有开着的、接了语言服务的文件才有')
      return
    case 'rerun-command':
      if (!h.rerun()) message('没有可以重跑的 —— 这次打开之后,这个项目还没跑过命令')
      return
    case 'stop-command':
      return stopRunning(h)
    case 'clock-out':
      return void clockOut(h)
    case 'clock-in':
      return h.clockIn()
    case 'clock-cancel':
      return h.clockCancel()
    case 'clock-goto':
      if (h.clock) h.gotoClock()
      else message('现在没有在计时')
      return
    case 'bookmark-set':
      return void setBookmark(h.bookmarks, placeAtHand(h))
    case 'bookmark-jump':
      return void jumpBookmark(h.bookmarks)
    case 'bookmark-list':
      return listBookmarks(h.bookmarks)
    case 'quickrun':
      return runFileAtHand(h)
    case 'look-up-word':
      return void lookUpWord(h.links.from)
    case 'string-edit': {
      const s = h.links.from ? `${h.links.from}里头的字改不了` : stringAtPoint()
      return typeof s === 'string' ? message(s) : h.editString(s)
    }
  }
}
