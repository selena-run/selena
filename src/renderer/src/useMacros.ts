// 键盘宏 —— 从 App() 拆出来的第一簇(P3-1,计划见
// 设计文档)。原来的形状分散在 App() 里五处:
// state 声明、给订阅闭包用的 ref、replay/runCommand 两个函数、mega-effect 里的三条
// onMacroXxx 订阅、状态条里读 macroRecording/macroSteps.length 的 JSX —— 现在收
// 在一个 hook 里,只留 render 那一处消费点在 App() 里(它是 JSX,搬不动)。
//
// ⚠️ 持久化(hydrate 时的 coerceMacros、persistSig 里的 `macros` 字段、save 那条
// useEffect)**没有**跟着搬:那一整块是 App() 里 46 个字段共用同一个 useMemo +
// useEffect 的机制(server 端只认一份 PersistedState),这一簇只贡献 `macros` 一个
// 字段,把它拆过来意味着要在 App() 和这个 hook 之间来回传两次(load 进来 → 交给
// hook 存 → 再从 hook 读出来给那个共用 effect),不比"App() 直接管 macros 这一个
// 字段"简单。`setMacros` 由这个 hook 返回,持久化那段照旧调用它。

import { useEffect, useRef, useState } from 'react'
import { isCommandId, parseRunCommand } from '../../shared/commands'
import type { MacroNote } from '../../shared/api/shortcuts'
import { isIsearchAction } from '../../shared/store'
import {
  MACRO_MAX_REPEAT,
  MACRO_MAX_STEPS,
  appendStep,
  clampRepeat,
  coerceStep,
  fillAnswer,
  describeMacro,
  runMacro,
  saveMacro,
  stepName,
  type Macro,
  type MacroStep
} from './emacs/kbd-macro'
import { CANCEL_LEVEL, registerCancel } from './cancel-stack'
import { message } from './echo'
import { endIsearch, takeSearchStep } from './isearch'
import { answered, asking, lineWalk, playStep, textHandle } from './macro-play'
import { watchMacroInput } from './macro-record'
import { commandArg, peekFullArg } from './prefix-arg'
import { completingRead, readNumber, readString } from './minibuffer'
// 改名躲开这个 hook 里的同名 useState setter(`setMacroRecording`)—— 这一个是**告诉
// emacs-keys 模块**在不在录制(它据此决定发不发记账 IPC),那一个是画状态条用的
// 组件状态,两件事。(与 App.tsx 原来那条注释同一套理由,原样抄过来。)
import { setMacroRecording as setLocalMacroRecording } from './emacs-keys'

export interface UseMacrosResult {
  /** 正在录制吗——主进程说了算(挂钩点在它的 fireAction 上),这里只镜像。 */
  macroRecording: boolean
  /** 录制中攒起来的那一串,状态条要读它的长度。 */
  macroSteps: MacroStep[]
  /** 起过名、落了盘的那些——真正要持久化的只有这一个字段,见文件头注。 */
  macros: Macro[]
  setMacros: React.Dispatch<React.SetStateAction<Macro[]>>
}

/** 主进程报来的一步。字和搜索自带形状;命令是它的 id(编号那一族连着数字)。 */
function stepOf(note: MacroNote): MacroStep | null {
  if (typeof note !== 'string') return coerceStep(note)
  const cmd = parseRunCommand(note)
  // 「开始搜」和搜着的时候按的不单记:搜完落定时另有一步,记的是搜的什么(isearch.ts)。
  if (!cmd || !isCommandId(cmd.id) || isIsearchAction(cmd.id) || cmd.id === 'isearch-toggle-word') return null
  // 这条通知排在命令本身前面到,⌃U 的参数还没被取走 —— 看一眼记下来,重放才走得一样远。
  const { given, n, bare } = peekFullArg()
  return {
    kind: 'command',
    id: cmd.id,
    ...(cmd.digit === null ? {} : { digit: cmd.digit }),
    ...(given ? { n } : {}),
    ...(bare ? { bare } : {})
  }
}

/**
 * 键盘宏(⌥M k 那一路):录制状态镜像、重放、宏的几条命令(存 / 放存过的 / 放 N 遍 /
 * 每行放一遍 / 直接重放上一段)。
 */
export function useMacros(): UseMacrosResult {
  const [macroRecording, setMacroRecording] = useState(false)
  const [macroSteps, setMacroSteps] = useState<MacroStep[]>([])
  const [macros, setMacros] = useState<Macro[]>([])

  /** 重放要读最新的 steps / macros,而订阅那个 effect 是空依赖的 —— 走 ref。 */
  const macroRef = useRef({ steps: macroSteps, saved: macros })
  macroRef.current = { steps: macroSteps, saved: macros }

  /** 按了一次取消就 +1:正在放的那段停下,排在后面还没开始的也不放了。 */
  const stopsRef = useRef(0)

  /** `repeat` 是放几遍,`'lines'` 是选区里每行放一遍。 */
  const playMacro = async (steps: MacroStep[], repeat: number | 'lines', stops: number): Promise<void> => {
    await answered() // 从 M-x 来的:等它收起,焦点还回去
    if (stopsRef.current !== stops) return
    const h = repeat === 'lines' ? textHandle() : null
    const walk = h && !h.locked ? lineWalk(h) : null
    if (repeat === 'lines' && !walk) {
      message(h?.locked === false ? '先选中几行,再每行放一遍' : '光标不在能改的正文里,没有行可以放')
      return
    }
    // sticky:放超过 5 秒也不能自己消失,否则像是已经放完了(echo.ts 文件头)。
    message(`重放中…(${steps.length} 步 × ${repeat === 'lines' ? '每行一' : repeat} 遍,⌃G 停下)`, { sticky: true })
    // 比底栏那句问话还靠里:放到一半问着话时,一记 ⌃G 既收掉那句话,也停下整段宏。
    const off = registerCancel(CANCEL_LEVEL.MINIBUFFER + 1, () => {
      stopsRef.current++
      return !asking()
    })
    const step = async (s: MacroStep): Promise<string | null> => {
      const why = stopsRef.current === stops ? await (walk?.play ?? playStep)(s) : null
      return stopsRef.current === stops ? why : '按了取消'
    }
    const r = await runMacro({ name: '', steps }, walk?.next ?? (repeat as number), step)
    off()
    walk?.home()
    const unit = walk ? '行' : '遍'
    message(
      r.stoppedAt === null
        ? walk && !r.done
          ? '选中的里面没有整行,没放'
          : `放完了 ${r.done} ${unit}${!walk && r.done === MACRO_MAX_REPEAT ? '(到上限了)' : ''}`
        : `停在第 ${r.stoppedRound} ${unit}第 ${r.stoppedAt} 步 ${stepName(steps[r.stoppedAt - 1])}:${r.reason}`
    )
  }

  /** 上一段还没放完又要放(⌃X e 之后连着按 e):排在后面放,两段的步子穿插着走就全乱了。 */
  const playingRef = useRef<Promise<void>>(Promise.resolve())
  const replayMacro = (steps: MacroStep[], repeat: number | 'lines'): Promise<void> => {
    const stops = stopsRef.current
    const go = (): Promise<void> => playMacro(steps, repeat, stops)
    return (playingRef.current = playingRef.current.then(go, go)) // 前一段出了错也照样轮得到这一段
  }

  /**
   * 宏的几条命令(重放 / 重放 N 遍 / 每行放一遍 / 放一个存过的宏 / 起名存下),以及开始、结束按反了的那两句。
   *
   * 走 ref 是因为订阅那个 effect 是**空依赖**的(挂一次),而这个函数要读最新的 steps。
   */
  const runMacroCommandRef = useRef<(cmd: string, n: number | null) => Promise<void>>(async () => {})
  /** `n` 是 ⌃U 的参数 = 放几遍,没给是 null。 */
  runMacroCommandRef.current = async (cmd, n) => {
    const steps = macroRef.current.steps
    // 主进程那边什么都没动,只差说一句。
    if (cmd === 'macro-start' || cmd === 'macro-record') return message('已经在录了 —— F4 或 ⌃X ) 结束')
    if (cmd === 'macro-end') return message('没有在录宏 —— F3 或 ⌃X ( 开始')
    if (cmd === 'macro-save') {
      if (steps.length === 0) {
        message('还没录过东西 —— 先 ⌥M k s 录一段')
        return
      }
      // ⚠️ 2026-08-14 从 `window.prompt` 换成了 minibuffer。原注释给的理由是「它是同步的,
      //    这条路上没有异步状态要维护」—— 那是**当时**的实情,而它换来的代价现在全都到期了:
      //    原生对话框进不了取消链、录不进宏、样式不是这个应用的、而且它**阻塞整个渲染进程**
      //    (agent 正在流式回话时弹出来,那一段就卡住)。
      //    `historyKey` 让「起过的名字」翻得到 —— 宏常常是一个名字改几版。
      const name = await readString({
        prompt: '给这个宏起个名字',
        hint: `${steps.length} 步`,
        okLabel: '存下',
        historyKey: 'macro-name'
      })
      if (!name) return
      // 存下来之后它**自己就成了一条能被 M-x 搜到的东西** —— 这正是 emacs 的
      // name-last-kbd-macro 的意思。(第一版从 M-x 里按名字找到它还没接上,见下面那条注释。)
      setMacros((list) => saveMacro(list, { name, steps }))
      message(`存好了:${name}(${steps.length} 步)`)
      return
    }
    if (cmd === 'macro-play-saved') {
      // 存过的宏和"刚录的这一段"是两码事:哪怕当前一步都没录,存过的照样能放 ——
      // 所以排在下面那句「还没录过东西」前面。
      const saved = macroRef.current.saved
      if (saved.length === 0) {
        message('还没存过宏 —— 先录一段、⌥M k w 存下来')
        return
      }
      const byName = new Map(saved.map((m) => [m.name, m]))
      const name = await completingRead({
        prompt: '放哪个存过的宏',
        candidates: [...byName.keys()],
        requireMatch: true,
        // marginalia 显示"几步 / 大致是什么内容",选之前就能分清同名改了几版的哪一个。
        meta: (n) => {
          const m = byName.get(n)
          return m ? describeMacro(m) : ''
        }
      })
      if (!name) return
      const macro = byName.get(name)
      if (!macro) return
      await replayMacro(macro.steps, clampRepeat(n ?? 1))
      return
    }
    if (steps.length === 0) {
      message('还没录过东西 —— 先 ⌥M k s 录一段')
      window.api.shortcuts.cancelLeader() // 从 ⌃X e 来的正停在「接着按 e」里,而没东西可放
      return
    }
    if (cmd === 'macro-play-lines') return replayMacro(steps, 'lines')
    let repeat = clampRepeat(n ?? 1)
    if (cmd === 'macro-play-n' && n === null) {
      // 直接按 `⌃U N ⌥M k k` 更快,这个框是兜底,给还没上手前缀参数的时候用。
      // `readNumber` 自己把"填了非数字"挡在提交之前。
      const asked = await readNumber({
        prompt: '重放几遍?',
        hint: `最多 ${MACRO_MAX_REPEAT};0 = 放到出错为止`,
        initial: 5,
        historyKey: 'macro-repeat',
        min: 0,
        max: MACRO_MAX_REPEAT
      })
      if (asked === null) return // 按了取消
      repeat = clampRepeat(asked)
    }
    await replayMacro(steps, repeat)
  }

  // ── 订阅(原来挤在 App() 的 mega-effect 里,三条 offMacroXxx 之间互不依赖顺序,
  //    独立成一个 effect 不改变行为)──────────────────────────────────────────
  useEffect(() => {
    let offInput = (): void => {}
    // 录制态由主进程说了算(挂钩点在它的 fireAction 上 —— 直接键与前缀键共用的唯一咽喉)。
    const offMacroRec = window.api.shortcuts.onMacroRecord((on) => {
      // 正搜着就停录:那一趟算在里面。开录的话相反,之前搜的不算。两头都先落定。
      const tail = on ? null : takeSearchStep()
      const n = macroRef.current.steps.length + (tail ? 1 : 0)
      if (tail) setMacroSteps((s) => appendStep(s, tail))
      endIsearch(true)
      setMacroRecording(on)
      // renderer-local 那一族(光标 / 杀死环 / isearch)不经过主进程的 fireAction,
      // 得由渲染层自己捎账回去 —— 而**只在录制中捎**,所以这个闸要跟着录制态走。
      // 不转这一句的表现:宏里录不到任何一记 ⌃N,而且没有任何报错。
      setLocalMacroRecording(on)
      offInput()
      offInput = on ? watchMacroInput() : () => {}
      if (on) {
        setMacroSteps([]) // 开始录 = 从零开始,不接着上一段
        message('开始录了 —— 接下来按的命令、打的字都会记下来')
      } else {
        message(`录完了,共 ${n} 步`)
      }
    })
    const offMacroStep = window.api.shortcuts.onMacroStep((note) => {
      const step = stepOf(note)
      if (!step) return
      if (typeof note !== 'string' && note.late === true) {
        if (step.kind === 'command') setMacroSteps((s) => fillAnswer(s, step))
        return
      }
      const { steps } = macroRef.current
      if (steps.length >= MACRO_MAX_STEPS && !(step.kind === 'text' && steps.at(-1)?.kind === 'text'))
        message(`已经录满 ${MACRO_MAX_STEPS} 步,后面的不记了`)
      const before = takeSearchStep() // 搜到一半来的命令:搜的那一步排在它前面
      setMacroSteps((s) => appendStep(before ? appendStep(s, before) : s, step))
    })
    const offMacroCmd = window.api.shortcuts.onMacroCommand((cmd) => {
      void runMacroCommandRef.current(cmd, commandArg())
    })
    return () => {
      offMacroRec()
      offMacroStep()
      offInput()
      offMacroCmd()
    }
  }, [])

  return { macroRecording, macroSteps, macros, setMacros }
}
