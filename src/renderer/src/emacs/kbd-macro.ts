// **键盘宏** —— emacs 的 `F3` 录 / `F4` 放 / `C-u 100 F4` 放一百次。
//
// 「有 AI 了还要宏干嘛」这个疑问值得先答掉:**宏是确定的、零成本、离线,agent 是不确定的、
// 要钱、要等**。重复二十次同样的界面操作,宏完胜。而且它反过来是命令层的**完备性压力测试**
// —— 一个能力如果没做成命令,就录不进宏。
//
// ── 录的是命令序列,不是按键 ────────────────────────────────────────────────
// emacs 录的是**按键**,然后重放时再过一遍 keymap。本仓不这么做,两条理由:
//  ① 键位可改绑 —— 录按键的话,用户在设置里改一次绑定,他所有的宏就全废了;
//  ② 命令层有明确的边界和返回值,**能判断"这一步失败了"→ 停下**(emacs 的宏遇错也停)。
//
// 录制的挂钩点因此只有一个:主进程的 `fireAction`(直接键与前缀键两条路共用的那个咽喉)。
// 渲染层自己执行的那些(光标、改字、发送……)执行完捎一步过去,步序仍由它说了算。
//
// ── 打的字和搜索是另外两种步子 ──────────────────────────────────────────────
// 命令之外只多这两种。**打的字**连着的合成一步,组字只记上屏的结果;退格和往后删也算在里面
// (见 {@link MacroStep})。**搜索**记的是「找什么、往哪边、第几处」,不记中间按了几下 ⌃S。
// 录在 macro-record.ts / isearch.ts / text-swoop.ts,放在 macro-play.ts。
//
// 录不进来的:面板里的单键、点鼠标、拖放、底栏里答的话(放到那一步会停下来等人答;⌥Z 除外,
// 它问的那个字跟着命令一起记)。

import { isCommandId, type CommandId } from '../../../shared/commands'
import { KEYBIND_SHORT } from '../../../shared/keybinds'
import { PREFIX_ARG_MAX } from './prefix-arg'

/**
 * 宏里的一步。想让某个能力录得进宏,去把它做成命令 —— 不要在这儿开新的步骤类型。
 *
 * 命令的 `digit` = 编号那一族的第几个(⌘3 的 3);`n` = 按的时候带着的 ⌃U 参数,`bare` = 那是光一个 ⌃U,
 * 没打数字(`⌃U ⌃Y` 和 `⌃U 4 ⌃Y` 是两回事);`text` = 它问的话当时答的什么(⌥Z、⌥M x a r)。没带就没有这一格。
 *
 * 打的字里 `\b` 是一次退格、`\x7f` 是一次往后删 —— 它们和字的先后要紧,拆成单独的步子就得在录的
 * 时候猜哪几步该合起来撤销。
 *
 * 搜索的 `n` 从光标起数;`start` = 落在那一处的开头(swoop),没有就是 isearch 的规矩:往后找停在
 * 末尾,往前找停在开头。`mark` = 当时放着 ⌃⎵,选区跟着拉过去。
 */
export type MacroStep =
  | { kind: 'command'; id: CommandId; digit?: number; n?: number; bare?: true; text?: string }
  | { kind: 'text'; text: string }
  | SearchStep

export interface SearchStep {
  kind: 'search'
  text: string
  dir: 'forward' | 'backward'
  n: number
  start?: true
  mark?: true
}

export interface Macro {
  /** 用户起的名字。空串 = 还没命名(「刚录的那个」)。 */
  name: string
  steps: MacroStep[]
}

/** 一个宏最多多少步。防的是"忘了停止录制"——那会录出一个没人想重放的巨兽。 */
export const MACRO_MAX_STEPS = 500
/** 存几个具名宏。够用就行,更多只是让列表变得难找。 */
export const MACRO_MAX = 20
/** 一次最多重放几遍。`⌃U 0`(放到出错为止)也停在这儿 —— 有的宏永远不会出错。 */
export const MACRO_MAX_REPEAT = 1000

/**
 * 往录制中的序列里追加一步。纯函数、返回新数组 —— 调用方拿它更新状态。
 *
 * **命令不去重**:连按两次同一条命令就是两步,那正是用户的意图(「新建三个标签」)。
 * 打的字接着上一段打的字往后写;退格紧跟着字,就当那个字没打过。
 */
export function appendStep(steps: readonly MacroStep[], step: MacroStep): MacroStep[] {
  const last = steps[steps.length - 1]
  if (step.kind === 'text' && last?.kind === 'text') {
    const text = joinTyped(last.text, step.text)
    return text ? [...steps.slice(0, -1), { kind: 'text', text }] : steps.slice(0, -1)
  }
  if (steps.length >= MACRO_MAX_STEPS) return [...steps]
  return [...steps, step]
}

/** 主进程记下的那一步当时还没有答案:答了之后补上去。找不到(被数量顶掉了)就不管。 */
export function fillAnswer(steps: readonly MacroStep[], { id, text }: MacroStep & { kind: 'command' }): MacroStep[] {
  const at = steps.findLastIndex((s) => s.kind === 'command' && s.id === id && s.text === undefined)
  return steps.map((s, i) => (i === at ? { ...s, text } as MacroStep : s))
}

function joinTyped(before: string, more: string): string {
  const out = [...before]
  for (const ch of more) {
    const prev = out[out.length - 1]
    if (ch === '\b' && prev !== undefined && prev !== '\b' && prev !== '\x7f') out.pop()
    else out.push(ch)
  }
  return out.join('')
}

const clip = (s: string): string => {
  const flat = s.split('\n').join('⏎').split('\b').join('⌫').split('\x7f').join('⌦')
  return [...flat].length > 16 ? `${[...flat].slice(0, 16).join('')}…` : flat
}

/** 一步叫什么。 */
export function stepName(s: MacroStep): string {
  if (s.kind === 'text') return `打字「${clip(s.text)}」`
  if (s.kind === 'search') return `${s.dir === 'forward' ? '往下' : '往上'}找「${clip(s.text)}」`
  const text = s.text === undefined ? '' : `「${clip(s.text)}」`
  const arg = s.bare ? '(⌃U)' : s.n === undefined ? '' : ` ×${s.n}`
  return `「${KEYBIND_SHORT[s.id]}」${text}${s.digit === undefined ? '' : ` ${s.digit}`}${arg}`
}

/** 一句话说清这个宏干什么 —— 列表里每行显示它。 */
export function describeMacro(m: Macro): string {
  if (m.steps.length === 0) return '空的'
  return m.steps.slice(0, 3).map(stepName).join(' → ') + (m.steps.length > 3 ? ` → …(共 ${m.steps.length} 步)` : '')
}

const wholeIn = (v: unknown, min: number, max: number): v is number =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max

/** 一步(存档里的,或者录的时候跨进程来的,都不可信)。形状不对给 null。 */
export function coerceStep(raw: unknown): MacroStep | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o.kind === 'text') return typeof o.text === 'string' && o.text ? { kind: 'text', text: o.text } : null
  if (o.kind === 'search') {
    if (typeof o.text !== 'string' || !o.text || !wholeIn(o.n, 1, 1e6)) return null
    if (o.dir !== 'forward' && o.dir !== 'backward') return null
    return {
      kind: 'search',
      text: o.text,
      dir: o.dir,
      n: o.n,
      ...(o.start === true ? { start: true } : {}),
      ...(o.mark === true ? { mark: true } : {})
    }
  }
  if (o.kind !== 'command' || !isCommandId(o.id)) return null
  // 数字不对的也整条丢:走错步数的宏和少一步的宏一样,会安安静静地跑完。
  if (o.digit !== undefined && !wholeIn(o.digit, 1, 99)) return null
  if (o.n !== undefined && !wholeIn(o.n, -PREFIX_ARG_MAX, PREFIX_ARG_MAX)) return null
  // 空着回车也是一种答法(⌥M x a r:对齐每一段空白);⌥Z 问的是一个字,空的说明存坏了。
  if (o.text !== undefined && (typeof o.text !== 'string' || (!o.text && o.id !== 'align-repeat'))) return null
  return {
    kind: 'command',
    id: o.id,
    ...(o.digit === undefined ? {} : { digit: o.digit }),
    ...(o.n === undefined ? {} : { n: o.n }),
    ...(o.bare === true && o.n !== undefined ? { bare: true } : {}),
    ...(o.text === undefined ? {} : { text: o.text })
  }
}

/**
 * 存档里的宏(不可信)。
 *
 * ⚠️ **一步不认识就整条丢掉**,不是"跳过那一步继续"。宏是个序列,少一步的宏跑出来的结果
 * 和用户当初录的**不是同一件事** —— 而它会安安静静地跑完,没有任何报错。这正是本仓一直在
 * 防的那种失效。(改过版本、某条命令被删掉时就会走到这里。)
 */
export function coerceMacros(raw: unknown): Macro[] {
  if (!Array.isArray(raw)) return []
  const out: Macro[] = []
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const o = m as Record<string, unknown>
    if (typeof o.name !== 'string' || !Array.isArray(o.steps)) continue
    const steps: MacroStep[] = []
    let broken = false
    for (const s of o.steps) {
      const step = coerceStep(s)
      if (!step) {
        broken = true
        break
      }
      steps.push(step)
    }
    if (broken || steps.length === 0) continue
    out.push({ name: o.name, steps: steps.slice(0, MACRO_MAX_STEPS) })
    if (out.length >= MACRO_MAX) break
  }
  return out
}

/** 给宏起名后存进列表(同名覆盖,最新的排前面)。纯函数。 */
export function saveMacro(list: readonly Macro[], m: Macro): Macro[] {
  const name = m.name.trim()
  if (!name) return [...list]
  return [{ ...m, name }, ...list.filter((x) => x.name !== name)].slice(0, MACRO_MAX)
}

/** 重放次数收进合法范围。0 = 放到出错为止(emacs 的 `C-u 0 F4`),也就是放满上限。负数 / NaN 当 1。 */
export function clampRepeat(n: unknown): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.floor(n) : 1
  if (v < 0) return 1
  return v === 0 ? MACRO_MAX_REPEAT : Math.min(v, MACRO_MAX_REPEAT)
}

/**
 * 重放一个宏的结果。
 *
 * `stoppedAt` 是**从 1 开始**的步号(给人看的),`null` = 全跑完了。
 * emacs 的宏遇错就停,这里一样 —— 而且要说清停在第几步、哪一遍,不能静默跑完
 * (「一半生效一半没生效」而用户以为全做了,是这功能最坏的失效)。
 */
export interface MacroRunResult {
  /** 完整跑完的遍数。 */
  done: number
  /** 停在第几遍(1 起),null = 没停。 */
  stoppedRound: number | null
  /** 停在那一遍的第几步(1 起),null = 没停。 */
  stoppedAt: number | null
  /** 为什么停。 */
  reason: string | null
}

/**
 * 跑一个宏。**执行器由调用方注入**(它要碰 IPC / DOM,这里保持纯)。
 *
 * `repeat` 给数字就是放几遍;给函数就每一遍开始前问它「还有下一处吗」(选区里每行放一遍)。
 * `run` 做成了返回 null,没做成返回为什么 → 当场停下。
 */
export async function runMacro(
  macro: Macro,
  repeat: number | (() => boolean),
  run: (step: MacroStep) => Promise<string | null> | string | null
): Promise<MacroRunResult> {
  const more = typeof repeat === 'function' ? repeat : null
  const times = more ? Infinity : clampRepeat(repeat)
  let round = 1
  for (; round <= times && (!more || more()); round++) {
    for (let i = 0; i < macro.steps.length; i++) {
      let why: string | null
      try {
        why = await run(macro.steps[i])
      } catch {
        why = '执行时出错了'
      }
      if (why !== null) return { done: round - 1, stoppedRound: round, stoppedAt: i + 1, reason: why }
    }
  }
  return { done: round - 1, stoppedRound: null, stoppedAt: null, reason: null }
}

// ── 搜索那一步 ──────────────────────────────────────────────────────────────

/** 从光标 `from` 起、往 `dir` 那边的各处,近的在前。录的时候拿它数第几处,放的时候拿它找第几处。 */
export function hitsAhead(hits: readonly number[], from: number, step: Omit<SearchStep, 'kind' | 'n'>): number[] {
  const { dir, start, text } = step
  if (dir === 'forward') return hits.filter((h) => (start ? h > from : h >= from))
  return hits.filter((h) => (start ? h : h + text.length) <= from && h !== from).reverse()
}

/**
 * 从光标 `from` 搜到了 `at` 那一处,停在它的开头还是末尾:该记成往哪边、第几处。
 * 说不出来的给 null(绕回文首才找到的、和别的命中叠着的)。
 */
export function searchStep(
  text: string,
  hits: readonly number[],
  from: number,
  at: number,
  edge: 'start' | 'end'
): SearchStep | null {
  const ways: Omit<SearchStep, 'n'>[] =
    edge === 'end'
      ? [{ kind: 'search', text, dir: 'forward' }]
      : [
          { kind: 'search', text, dir: 'backward' },
          { kind: 'search', text, dir: 'forward', start: true },
          { kind: 'search', text, dir: 'backward', start: true }
        ]
  for (const way of ways) {
    const n = hitsAhead(hits, from, way).indexOf(at) + 1
    if (n) return { ...way, n }
  }
  return null
}

// ── 每行放一遍时跟着字走的位置 ──────────────────────────────────────────────

/**
 * 正文从 `was` 改成 `now`,原来在 `at` 的那个位置现在在哪儿(emacs 的 marker)。`caret` = 改之前
 * 光标在哪儿。
 *
 * 先认「它后面的字一个没变」:宏改的是眼前这一行,记着的下一行在它后面。正好在它那儿插的字归它
 * 后面(跟着挪的话,下一行就从半截开始)。改动把它盖住了的,停在改动的末尾。
 */
export function shiftMark(was: string, now: string, at: number, caret: number): number {
  const tail = was.length - at
  if (caret === at && now.length > was.length && now.startsWith(was.slice(0, at))) return at
  if (now.endsWith(was.slice(at))) return now.length - tail
  if (now.startsWith(was.slice(0, at))) return at
  let same = 0
  while (same < tail && same < now.length && was[was.length - 1 - same] === now[now.length - 1 - same]) same++
  return now.length - same
}
