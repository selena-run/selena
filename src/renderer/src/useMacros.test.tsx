// @vitest-environment jsdom
//
// 键盘宏(P3-1 从 App() 拆出来的第一簇)。这份钉的是**状态机**——录制态镜像对不对、
// steps 攒得对不对、宏的四条命令分派对不对,不是画面。照 useVoiceInput.test.tsx 的
// 路子:真挂载 + 一个 Probe 组件把 hook 返回值捞进闭包变量,不引 testing-library。
//
// minibuffer 的 readString/completingRead/readNumber 换成假的——真身开的是浮层 UI,
// 这份只关心"拿到什么答案之后分派对不对"。window.api.shortcuts 也是假的:三条
// onMacroXxx 由测试直接调捕获到的回调触发,不走真 IPC。
//
// ⚠️ useMacros → emacs-keys → ui-shared 这条链在**模块加载时**就读 `window.api.platform`
//    (kbRef 的初值),而静态 import 会被提到文件顶——所以桥必须先立、再动态 import 被测
//    模块。同 emacs-keys.test.ts / menu-nav.test.tsx 的做法。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { MacroNote, MacroReplayReply } from '../../shared/api/shortcuts'
import type { LeaderSignal } from '../../shared/keybinds'
import { COMMANDS } from '../../shared/commands'

vi.mock('./minibuffer', () => ({
  readString: vi.fn(),
  completingRead: vi.fn(),
  readNumber: vi.fn(),
  minibufferOpen: () => false
}))

// 随便一条真实存在的命令 id——只要 isCommandId 认得,具体是哪条无所谓。
const REAL_ID = COMMANDS[0].id

let recordCb: ((on: boolean) => void) | null = null
let stepCb: ((note: MacroNote) => void) | null = null
let commandCb: ((cmd: string) => void) | null = null
/** ⌃U 的参数是进门时统一取的(prefix-arg.ts 的 startCommandArgs),排在界面自己的订阅前面。 */
let takeFirst: (() => void) | null = null
const commandWith = (cmd: string): void => {
  takeFirst?.()
  commandCb?.(cmd)
}
const offRec = vi.fn()
const offStep = vi.fn()
const offCmd = vi.fn()
/** 主进程说「在等下一个键」(按下前缀键、停在连按态里)和「不等了」(null)。 */
const leaderCbs = new Set<(signal: LeaderSignal | null) => void>()
const waitFor = (signal: LeaderSignal | null): void => act(() => leaderCbs.forEach((cb) => cb(signal)))
/** 主进程收到重放的一步:发给界面了 / 归渲染层自己执行 / 此刻执行不了。 */
const replayCommand = vi.fn<(id: string) => Promise<MacroReplayReply>>()
const cancelLeader = vi.fn()

;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  shortcuts: {
    onMacroRecord: (cb: (on: boolean) => void) => {
      recordCb = cb
      return offRec
    },
    onMacroStep: (cb: (note: MacroNote) => void) => {
      stepCb = cb
      return offStep
    },
    onMacroCommand: (cb: (cmd: string) => void) => {
      commandCb = cb
      return offCmd
    },
    onLeader: (cb: (signal: LeaderSignal | null) => void) => {
      leaderCbs.add(cb)
      return () => leaderCbs.delete(cb)
    },
    onDescribeArm: () => () => {},
    onDescribeKey: () => () => {},
    onRepeat: () => () => {},
    cancelLeader,
    replayCommand,
    noteLocalCommand: vi.fn()
  },
  clipboard: { readText: async () => '', writeText: vi.fn() }
}

const { useMacros } = await import('./useMacros')
const { readString, completingRead, readNumber } = await import('./minibuffer')
const { resetEcho, currentMessage } = await import('./echo')
const { cancelStackDepth, resetCancelStack, fireCancel } = await import('./cancel-stack')
const { peekArg, pushDigit, pushUniversal, resetPrefixArg, startCommandArgs, takeOptionalArg } = await import('./prefix-arg')
const { MACRO_MAX_STEPS } = await import('./emacs/kbd-macro')
const { registerLocalRunner } = await import('./local-command')
const { isTextInputParked, useLeaderImePark } = await import('./leader-ime')
type UseMacrosResult = ReturnType<typeof useMacros>

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let latest: UseMacrosResult | null = null

function Probe(): null {
  latest = useMacros()
  useLeaderImePark()
  return null
}

beforeEach(() => {
  recordCb = null
  stepCb = null
  commandCb = null
  offRec.mockClear()
  offStep.mockClear()
  offCmd.mockClear()
  replayCommand.mockReset().mockResolvedValue('sent')
  cancelLeader.mockReset()
  resetPrefixArg()
  startCommandArgs()
  takeFirst = commandCb
  vi.mocked(readString).mockReset()
  vi.mocked(completingRead).mockReset()
  vi.mocked(readNumber).mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
    root.render(<Probe />)
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  // useMacros 会 message(),echo 的 arm() 用 setTimeout(0) 才挂 window 监听、另有 5 秒的收起计时。
  // 用例里说过的话在这儿收掉。⚠️ 这只管「用例结束前已经说了的」—— 用例结束**之后**才说的
  // (重放链的尾巴)它管不到,那个要用例自己等到链跑完,见下面两条重放用例的 `放完了`。
  resetEcho()
})

describe('useMacros · 录制态', () => {
  it('onMacroRecord(true) 打开录制并清空 steps', () => {
    act(() => recordCb?.(true))
    expect(latest?.macroRecording).toBe(true)
    expect(latest?.macroSteps).toEqual([])
  })

  it('录制中 onMacroStep 收到认识的命令 id 就追加', () => {
    act(() => recordCb?.(true))
    act(() => stepCb?.(REAL_ID))
    expect(latest?.macroSteps).toEqual([{ kind: 'command', id: REAL_ID }])
  })

  // ★ isCommandId 是这条订阅唯一的过滤器——漏了它,乱七八糟的字符串会混进 steps,
  //   重放时会拿着一个假 id 去问主进程。
  it('★ 不认识的 id 不追加(isCommandId 挡在 appendStep 之前)', () => {
    act(() => recordCb?.(true))
    act(() => stepCb?.('not-a-real-command-id'))
    expect(latest?.macroSteps).toEqual([])
  })

  it('录满了当场说一句,后面的不记', () => {
    act(() => recordCb?.(true))
    act(() => Array.from({ length: MACRO_MAX_STEPS }, () => stepCb?.(REAL_ID)))
    expect(currentMessage()).toContain('开始录了')
    act(() => stepCb?.(REAL_ID))
    expect(currentMessage()).toContain('录满')
    expect(latest?.macroSteps).toHaveLength(MACRO_MAX_STEPS)
  })

  it('onMacroRecord(false) 关闭录制,不清空已经录到的 steps', () => {
    act(() => recordCb?.(true))
    act(() => stepCb?.(REAL_ID))
    act(() => recordCb?.(false))
    expect(latest?.macroRecording).toBe(false)
    expect(latest?.macroSteps.length).toBe(1)
  })
})

// ⚠️ App() 里那条订阅是 `onMacroCommand((cmd) => { void runMacroCommandRef.current(cmd) })`
//    ——**特意 voided**(IPC 回调本身不能是 async)。所以 `commandCb?.(cmd)` 的返回值不是
//    那个真正的异步链,`await` 它等不到 replayMacro/setMacros 真正跑完。真实通过的只有
//    `vi.waitFor`(轮询到条件成立为止)——这与生产环境里"这条命令的效果什么时候生效"完全
//    是同一件事:调用方(主进程的 IPC)从来就等不到这个 void 掉的 Promise。
/**
 * 等重放链真的跑完。放够了次数**不等于**链跑完 —— 最后一步之后还有一个 rAF
 * 和一句 `message('放完了 N 遍')`。不等的话,这句话会落在用例之后:全量跑负载高时,
 * 2026-12-21 实测(echo.ts 插桩抓到 text="放完了 3 遍",调用栈 replayMacro)它赶在
 * jsdom 拆掉之后 arm() → `window is not defined`,vitest 记 1 个 unhandled error、整趟退出码 1。
 * 单跑这个文件复现不了(没有负载,rAF 早就跑完了)。
 */
async function waitReplayDone(n: number): Promise<void> {
  await vi.waitFor(() => expect(currentMessage()).toBe(`放完了 ${n} 遍`))
}

describe('useMacros · 宏命令分派', () => {
  it('macro-save:没录过东西时不弹起名框,也不写 macros', async () => {
    act(() => commandCb?.('macro-save'))
    expect(readString).not.toHaveBeenCalled()
    expect(latest?.macros).toEqual([])
  })

  it('macro-save:录过东西时起名存下', async () => {
    act(() => recordCb?.(true))
    act(() => stepCb?.(REAL_ID))
    vi.mocked(readString).mockResolvedValue('我的宏')
    act(() => commandCb?.('macro-save'))
    await vi.waitFor(() => expect(latest?.macros.map((m) => m.name)).toEqual(['我的宏']))
  })

  // ★ readString 返回空串 = 起名框按了取消,这条不该把半成品写进 macros。
  it('★ macro-save:起名框取消(空串)不写 macros', async () => {
    act(() => recordCb?.(true))
    act(() => stepCb?.(REAL_ID))
    vi.mocked(readString).mockResolvedValue('')
    act(() => commandCb?.('macro-save'))
    // 等到 readString 那个 await 真的落地过一轮之后再断言"没变"——不然断言的只是
    // "还没来得及变",不是"确实不会变"。
    await vi.waitFor(() => expect(readString).toHaveBeenCalled())
    expect(latest?.macros).toEqual([])
  })

  it('macro-play-saved:放一个存过的宏,按 steps 逐条交给主进程', async () => {
    act(() => recordCb?.(true))
    act(() => stepCb?.(REAL_ID))
    vi.mocked(readString).mockResolvedValue('宏A')
    act(() => commandCb?.('macro-save'))
    await vi.waitFor(() => expect(latest?.macros.length).toBe(1))
    vi.mocked(completingRead).mockResolvedValue('宏A')
    act(() => commandCb?.('macro-play-saved'))
    await vi.waitFor(() => expect(replayCommand).toHaveBeenCalledWith(REAL_ID))
    await waitReplayDone(1)
  })

  it('macro-play-n:读重放次数,按次数放', async () => {
    act(() => recordCb?.(true))
    act(() => stepCb?.(REAL_ID))
    act(() => recordCb?.(false))
    replayCommand.mockClear()
    vi.mocked(readNumber).mockResolvedValue(3)
    act(() => commandCb?.('macro-play-n'))
    await vi.waitFor(() => expect(replayCommand).toHaveBeenCalledTimes(3))
    await waitReplayDone(3)
  })

  // ★ readNumber 返回 null = 按了取消,这条不该放任何一遍。
  it('★ macro-play-n:取消不放', async () => {
    act(() => recordCb?.(true))
    act(() => stepCb?.(REAL_ID))
    act(() => recordCb?.(false))
    replayCommand.mockClear()
    vi.mocked(readNumber).mockResolvedValue(null)
    act(() => commandCb?.('macro-play-n'))
    await vi.waitFor(() => expect(readNumber).toHaveBeenCalled())
    expect(replayCommand).not.toHaveBeenCalled()
  })
})

describe('★ useMacros · ⌃U 的数字', () => {
  const record = (...ids: string[]): void => {
    act(() => recordCb?.(true))
    for (const id of ids) act(() => stepCb?.(id))
    act(() => recordCb?.(false))
  }
  const C_U = (n: number): void => {
    pushUniversal()
    pushDigit(n)
  }

  it('⌃U 3 ⌥M k k 放三遍;不给就是一遍', async () => {
    record(REAL_ID)
    C_U(3)
    act(() => commandWith('macro-play'))
    await waitReplayDone(3)
    expect(replayCommand).toHaveBeenCalledTimes(3)
    act(() => commandWith('macro-play'))
    await waitReplayDone(1)
    expect(replayCommand).toHaveBeenCalledTimes(4)
  })

  it('「重放几遍」已经给了数字就不再问', async () => {
    record(REAL_ID)
    C_U(2)
    act(() => commandWith('macro-play-n'))
    await waitReplayDone(2)
    expect(readNumber).not.toHaveBeenCalled()
  })

  it('录的时候带着的数字也录下来,重放时交还给那一步,下一步拿不到', async () => {
    act(() => recordCb?.(true))
    C_U(5)
    act(() => stepCb?.('next-tab')) // 记账的通知先到,命令后到 —— 这一刻参数还没被取走
    expect(peekArg()).toBe(5)
    takeOptionalArg()
    act(() => stepCb?.('close-tab'))
    act(() => recordCb?.(false))
    expect(latest?.macroSteps).toEqual([
      { kind: 'command', id: 'next-tab', n: 5 },
      { kind: 'command', id: 'close-tab' }
    ])

    const got: [string, number | null][] = []
    replayCommand.mockImplementation(async (id) => {
      got.push([id, takeOptionalArg()])
      return 'sent'
    })
    act(() => commandWith('macro-play'))
    await waitReplayDone(1)
    expect(got).toEqual([
      ['next-tab', 5],
      ['close-tab', null]
    ])
  })

  it('编号那一族连着数字记,重放时原样交还', async () => {
    record('select-tab 3')
    expect(latest?.macroSteps).toEqual([{ kind: 'command', id: 'select-tab', digit: 3 }])
    act(() => commandWith('macro-play'))
    await waitReplayDone(1)
    expect(replayCommand.mock.calls).toEqual([['select-tab 3']])
  })
})

describe('录进来的字和搜索', () => {
  it('连着的字合成一步;「开始搜」不单记一步,记的是搜完那一下', () => {
    act(() => recordCb?.(true))
    for (const note of [
      { kind: 'text', text: 'a' },
      { kind: 'text', text: 'b' },
      'isearch-forward',
      { kind: 'search', text: 'foo', dir: 'forward', n: 2 },
      { kind: 'text', text: '' } // 形状不对的丢掉
    ] as MacroNote[])
      act(() => stepCb?.(note))
    expect(latest?.macroSteps).toEqual([
      { kind: 'text', text: 'ab' },
      { kind: 'search', text: 'foo', dir: 'forward', n: 2 }
    ])
  })
})

describe('★ 出错就停、随时能停', () => {
  const record = (...notes: MacroNote[]): void => {
    act(() => recordCb?.(true))
    for (const note of notes) act(() => stepCb?.(note))
    act(() => recordCb?.(false))
  }
  let ta: HTMLTextAreaElement
  const box = (value: string, at = 0, to = at): void => {
    ta = document.createElement('textarea')
    ta.value = value
    document.body.append(ta)
    ta.focus()
    ta.setSelectionRange(at, to)
  }
  afterEach(() => {
    ta?.remove()
    resetCancelStack()
  })

  it('⌃U 0:一直放到搜不到,说清停在第几遍第几步', async () => {
    box('foo foo foo ')
    record({ kind: 'search', text: 'foo', dir: 'forward', n: 1 }, { kind: 'text', text: '!' })
    pushUniversal()
    pushDigit(0)
    act(() => commandWith('macro-play'))
    await vi.waitFor(() => expect(currentMessage()).toContain('停在第 4 遍第 1 步'))
    expect(currentMessage()).toContain('后面找不到「foo」了')
    expect(ta.value).toBe('foo! foo! foo! ')
  })

  it('主进程说此刻执行不了:停下,后面的不放', async () => {
    replayCommand.mockResolvedValueOnce('sent').mockResolvedValueOnce('refused')
    record('next-tab', 'close-tab', 'next-tab')
    act(() => commandWith('macro-play'))
    await vi.waitFor(() => expect(currentMessage()).toContain('停在第 1 遍第 2 步'))
    expect(replayCommand).toHaveBeenCalledTimes(2)
  })

  it('放到一半按取消:这一步做完就停,排在后面的那段也不放了', async () => {
    record('next-tab', 'close-tab')
    replayCommand.mockImplementation(async () => {
      if (replayCommand.mock.calls.length === 1) expect(fireCancel()).toBe(true)
      return 'sent'
    })
    act(() => commandWith('macro-play'))
    act(() => commandWith('macro-play'))
    await vi.waitFor(() => expect(currentMessage()).toContain('按了取消'))
    await new Promise((r) => setTimeout(r, 50))
    expect(replayCommand).toHaveBeenCalledTimes(1)
    expect(cancelStackDepth(), '取消链上不留东西').toBe(0)
  })

  it('选区里每行放一遍:整行整行地走,放完光标回到原处', async () => {
    box('a\nbb\nccc\nd', 0, 9) // 选到第四行的行首:第四行不算
    record({ kind: 'text', text: '- ' })
    act(() => commandWith('macro-play-lines'))
    await vi.waitFor(() => expect(currentMessage()).toBe('放完了 3 行'))
    expect(ta.value).toBe('- a\n- bb\n- ccc\nd')
  })

  it('每行放一遍:从半行选起的话那一行不算;没选中就说一句', async () => {
    box('aa\nbb\ncc', 1, 8)
    record({ kind: 'text', text: '>' })
    act(() => commandWith('macro-play-lines'))
    await vi.waitFor(() => expect(currentMessage()).toBe('放完了 2 行'))
    expect(ta.value).toBe('aa\n>bb\n>cc')
    ta.setSelectionRange(0, 0)
    act(() => commandWith('macro-play-lines'))
    await vi.waitFor(() => expect(currentMessage()).toContain('先选中几行'))
  })

  // 宏里有一步是关文件(⌃X k):Monaco 的正文一关,再问它什么都抛。
  it('★ 每行放到一半文件关掉了:照样说停在哪一步,下一段也照样放得了', async () => {
    box('')
    let gone = false
    const alive = <T,>(v: T): T => {
      if (gone) throw new Error('Model is disposed!')
      return v
    }
    const off = registerLocalRunner(ta, {
      run: () => 'done',
      text: () => ({
        locked: false,
        text: () => alive('a\nb'),
        at: () => alive(0),
        region: () => alive([0, 3] as const),
        marked: () => alive(false),
        go: () => alive(undefined),
        land: () => alive(undefined),
        type: () => null,
        replace: () => false
      })
    })
    record('next-tab')
    replayCommand.mockImplementation(async () => ((gone = true), 'sent'))
    act(() => commandWith('macro-play-lines'))
    await vi.waitFor(() => expect(currentMessage()).toContain('停在第 1 行第 1 步'))
    act(() => commandWith('macro-play'))
    await vi.waitFor(() => expect(currentMessage()).toBe('放完了 1 遍'))
    off()
  })

  it('按反了各说一句,什么都不放', () => {
    act(() => commandWith('macro-start'))
    expect(currentMessage()).toContain('已经在录了')
    act(() => commandWith('macro-end'))
    expect(currentMessage()).toContain('没有在录宏')
    expect(replayCommand).not.toHaveBeenCalled()
  })
})

describe('★ ⌃X e 之后接着按 e', () => {
  it('按得比放得快也不穿插:上一段放完才放下一段', async () => {
    act(() => recordCb?.(true))
    for (const id of ['next-tab', 'close-tab']) act(() => stepCb?.(id))
    act(() => recordCb?.(false))
    act(() => commandWith('macro-play'))
    act(() => commandWith('macro-play'))
    await vi.waitFor(() => expect(replayCommand).toHaveBeenCalledTimes(4))
    await waitReplayDone(1)
    expect(replayCommand.mock.calls.map(([id]) => id)).toEqual(['next-tab', 'close-tab', 'next-tab', 'close-tab'])
  })

  // 停在「接着按 e」里的时候输入法是摘着的,输入框因此临时只读。放宏不该把它当成真的只读。
  it('★ 光标在输入框里:连按两遍,打字和改字的步子都进得去,输入法照旧摘着', async () => {
    const ta = document.createElement('textarea')
    ta.value = 'x'
    document.body.appendChild(ta)
    ta.focus()
    act(() => recordCb?.(true))
    act(() => stepCb?.({ kind: 'text', text: 'ab' }))
    act(() => stepCb?.('transpose-chars'))
    act(() => stepCb?.({ kind: 'text', text: 'c' }))
    act(() => stepCb?.('undo')) // 撤销自己也会看只读,看到了就不做
    act(() => recordCb?.(false))
    replayCommand.mockResolvedValue('local')

    waitFor({ prefix: 'ctrl+x', path: [], next: [], stay: '放宏' })
    expect(ta.readOnly).toBe(true)
    act(() => commandWith('macro-play'))
    act(() => commandWith('macro-play'))
    await vi.waitFor(() => expect(ta.value).toBe('xbaba'))
    await waitReplayDone(1)
    expect(isTextInputParked()).toBe(true)
    expect(ta.readOnly).toBe(true)

    waitFor(null)
    expect(ta.readOnly).toBe(false)
    ta.remove()
  })

  it('没录过东西:说一句,并且退出「接着按 e」', () => {
    act(() => commandWith('macro-play'))
    expect(currentMessage()).toContain('还没录过东西')
    expect(cancelLeader).toHaveBeenCalledTimes(1)
  })
})

describe('useMacros · 卸载', () => {
  it('卸载时三条订阅都退订恰好一次', () => {
    act(() => root.unmount())
    expect(offRec).toHaveBeenCalledTimes(1)
    expect(offStep).toHaveBeenCalledTimes(1)
    expect(offCmd).toHaveBeenCalledTimes(1)
  })
})
