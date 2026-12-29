// **⌥M x 那一组命令怎么落到正文上。** 输入框(text-ops-field.ts)和代码编辑器(editor/text-ops-editor.ts)
// 各递进来一个 TextHost,改什么照 emacs/text-ops.ts,次序、撤销、接着按的那几件事都只在这儿。
//
// ── 整块挪缩进的那一段 ────────────────────────────────────────────────────────
// ⌥M x ⇥ 之后一格一格地挪,选区一直亮着,从头到尾算一步撤销;换按别的键就到此为止,高亮收起来,那个键照常
// 生效(Emacs 就是这样)。主进程管着「接着按」,而高亮和撤销在这边,所以这边自己记着是不是还在挪(rigid):
// 等待收场了(onLeader 给 null)、别的键到了页面上、别的命令要跑了,三样有一样就算完。

import { BARE_MOD } from '../../shared/leader'
import type { TextAction } from '../../shared/store'
import { message } from './echo'
import { repeatRule, type Rule } from './emacs/align'
import type { EditPatch } from './emacs/edit-ops'
import type { Arg } from './emacs/prefix-arg'
import { isPicked, written, type Sel, type TextEnv, type TextResult } from './emacs/text-op'
import { isRigid, isTextEntry, textOp } from './emacs/text-ops'
import { pressingForCommand } from './prefix-arg'

/** 一块写得了字的地方,此刻的样子和怎么往里写。 */
export interface TextHost {
  /** 它是谁。同一个框、同一个编辑器每次都给同一个。 */
  owner: object
  /** 改不了的话,为什么。 */
  locked: string
  /** 正文、选区和外情,现读。 */
  read: () => { text: string; sels: readonly Sel[]; env: TextEnv }
  /** 正文此刻的版本:变了就不相等。 */
  stamp: () => unknown
  /** 这儿写不下的话,为什么(单行框里放不进换行)。 */
  refuses: (r: TextResult) => string
  /**
   * 写进去。`keep` = 选区还亮着;`join` = 和上一次写的算同一步撤销;`more` = 这一步后面还可能接着写。
   * 返回写成了没有。
   */
  write: (r: TextResult, how: { keep: boolean; join: boolean; more: boolean }) => boolean
  /** 光标、选区摆到这几处。真选中了东西的,标记也激活。 */
  select: (sels: readonly Sel[]) => void
  /** 说了 `more` 而后面不写了。`release` = 高亮也收起来,光标各停在原处。 */
  settle: (release: boolean) => void
  /** 对调词那份算法(text-edit.ts)。 */
  swap: (v: string, at: number, n: number) => EditPatch | null
  /** 还在页面上吗。问完话回来时要看一眼。 */
  alive: () => boolean
}

interface Left {
  stamp: unknown
  sels: readonly Sel[]
}

/** 正在挪的那一块。`wrote` = 已经挪过至少一下,后面的并到那一步里。 */
let rigid: (Left & { host: TextHost; wrote: boolean }) | null = null
/** 上一次挪完停在哪儿。高亮已经收了,而 ⌃X z、宏里接着挪的还是那一块(Emacs 的 mark 失活了照样算数)。 */
const shifted = new WeakMap<object, Left>()
/** 上一次换写法写上去的那几段:`foo-bar` 里的减号是我们写的,接着换时整段算一个名字。 */
const inflected = new WeakMap<object, { stamp: unknown; ranges: [number, number][] }>()

const sameSels = (a: readonly Sel[], b: readonly Sel[]): boolean =>
  a.length === b.length && a.every((s, i) => s.at === b[i].at && s.mark === b[i].mark)

/** 不接着挪了。选区还是我们留下的那样才去收:人已经用鼠标点到别处的,那是新的选区。 */
export function endRigid(): void {
  const was = rigid
  if (!was) return
  rigid = null
  window.removeEventListener('keydown', onKey, true)
  if (was.host.alive()) was.host.settle(was.stamp === was.host.stamp() && sameSels(was.sels, was.host.read().sels))
}

function onKey(e: KeyboardEvent): void {
  if (!BARE_MOD.has(e.key.toLowerCase()) && !pressingForCommand()) endRigid()
}

let listening = false

function startRigid(host: TextHost, wrote: boolean): void {
  if (!rigid) window.addEventListener('keydown', onKey, true)
  rigid = { host, wrote, stamp: host.stamp(), sels: host.read().sels }
  if (listening) return
  listening = true
  window.api.shortcuts.onLeader?.((signal) => {
    if (!signal) endRigid()
  })
}

/** 没得接着按了:态是主进程先进的,这儿做不成就让它退出来,不然提示面板挂着,按什么都没用。 */
const leave = (): void => window.api.shortcuts.cancelLeader?.(true)

const refuse = (why: string): void => {
  message(why)
  leave()
}

/** 跑一条。做没做成都看得出来:改了字的画面上看得见,没改成的底栏说为什么。`rule` 是 align-repeat 问来的。 */
export function runTextOp(host: TextHost, cmd: TextAction, arg: Arg, rule?: Rule): void {
  const shifts = isRigid(cmd)
  if (!shifts || rigid?.host.owner !== host.owner) endRigid()
  if (host.locked) return refuse(host.locked)
  if (isTextEntry(cmd)) return
  const now = host.read()
  const stamp = host.stamp()
  const left = shifts ? shifted.get(host.owner) : undefined
  const again = !!left && !now.sels.some(isPicked) && left.stamp === stamp && left.sels.every((s, i) => s.at === now.sels[i]?.at)
  const sels = again ? left.sels : now.sels
  const last = inflected.get(host.owner)
  // ⌥M x ⇥ 本身不动字,只是开始挪(带了 ⌃U n 的直接挪完,不留在态里)。挪不挪得动先问一声。
  const entry = cmd === 'indent-rigidly' && !arg.given
  const r = textOp(now.text, sels, entry ? 'indent-rigidly-right' : cmd, now.env, {
    arg,
    rule,
    swap: host.swap,
    last: last && last.stamp === stamp ? last.ranges : undefined
  })
  if (entry && r.cuts.length) {
    if (again) host.select(sels)
    return startRigid(host, false)
  }
  if (cmd === 'indent-rigidly' || (shifts && !sels.some(isPicked))) leave()
  const wont = host.refuses(r)
  if (wont || r.say) message(wont || r.say)
  if (wont) return
  if (!r.cuts.length) {
    // 字没变、光标走了:和旁边一模一样的行、词对换。
    if (!r.say && r.sels !== sels) host.select(r.sels)
    return
  }
  const more = shifts && !!rigid
  const join = more && !!rigid?.wrote && rigid.stamp === stamp
  if (!host.write(r, { keep: r.keep && (!shifts || more), join, more })) return
  if (shifts) shifted.set(host.owner, { stamp: host.stamp(), sels: r.sels })
  if (more) startRigid(host, true)
  if (cmd.startsWith('string-inflection')) inflected.set(host.owner, { stamp: host.stamp(), ranges: written(r.cuts) })
}

/** align-repeat 要的那条正则,从人打的字来。不对的当场说,给 null。`⌃U` = 空白补在后面。 */
export function ruleFrom(typed: string, arg: Arg): Rule | null {
  const rule = repeatRule(typed, arg.given, typed ? `「${typed}」` : '空白')
  if (!rule) message(`「${typed}」不是合法的正则`)
  return rule
}
