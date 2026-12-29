// 前缀键状态机的闸 —— **这是它唯一的自动化防线**。
//
// 主进程数键盘那一路没有 e2e:CDP / Playwright 派发的按键不经过 before-input-event,
// 整套 e2e 里一条快捷键都跑不到(只有 webContents.sendInputEvent 能,而那要真起一次应用)。
// 所以 resolveLeaderKey 的每一条分支都得在这儿被逐条按一遍,红在这里,别红在用户手上。
//
// 分支编号与 leader.ts 里的注释一一对应,改那边记得回来对一遍。

import { describe, expect, it } from 'vitest'
import {
  coerceLeaderKeys,
  DEFAULT_LEADER_KEYS,
  effectiveLeaderKeys,
  IME_PROCESS_KEY,
  isLeaderEligible,
  isValidLeaderPath,
  isValidLeaderStep,
  isLeaderRootSig,
  LEADER_GROUPS,
  LEADER_ROOTS,
  leaderCrumbs,
  leaderLevel,
  leaderPathConflict,
  leaderSteps,
  resolveLeaderKey,
  type LeaderDecision,
  type LeaderPress
} from './leader'
import { DIRECT_ALIASES } from './key-aliases'
import { CONCRETE_LAYER_IDS } from './layers'
import {
  EMACS_POINT_ACTIONS,
  GIT_COMMANDS,
  isCodeAction,
  isLineAction,
  isMxCommand,
  isMinibufferAction,
  KEYBIND_ACTIONS,
  defaultKeybindings,
  keySignature,
  UI_COMMANDS,
  type KeybindAction
} from './store'
import { TRANSIENTS } from './transient'

const LEADER_SIG = 'meta+k'
const CANCEL_SIG = 'ctrl+g'

/** 默认前缀树下的一记按键。`key` 默认跟 sig 走(纯裸键时两者本来就一样)。 */
function press(sig: string, over: Partial<LeaderPress> = {}): LeaderPress {
  return {
    sig,
    key: sig,
    // 默认「不是自动重复」—— 手指按住不放是特例,要测它的用例自己传 repeat: true。
    repeat: false,
    digit: /^[1-9]$/.test(sig) ? Number(sig) : null,
    path: [],
    leaderSig: LEADER_SIG,
    cancelSig: CANCEL_SIG,
    leaderKeys: DEFAULT_LEADER_KEYS,
    // 默认站在一块没有自己局部键位的地方;按层取命令的用例自己传。
    layers: ['global'],
    ...over
  }
}

const keysAt = (path: string[], keys = DEFAULT_LEADER_KEYS): string[] =>
  leaderLevel(path, keys).map((n) => n.key)

describe('路径的形状', () => {
  it('一段可以带修饰键(emacs 的 C-d 那种)', () => {
    for (const s of ['w', '3', ',', 'num', 'ctrl+d', 'meta+w', 'alt+shift+f', 'shift+t']) {
      expect(isValidLeaderStep(s), s).toBe(true)
    }
  })

  it('收 空格、Tab、方向键、⌃⎵,和 ? + { } 这类 shift+标点', () => {
    for (const s of ['space', 'ctrl+space', 'tab', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown']) {
      expect(isValidLeaderStep(s), s).toBe(true)
    }
    for (const s of ['shift+/', 'shift+=', 'shift+[', 'shift+]']) expect(isValidLeaderStep(s), s).toBe(true)
  })

  // 上面那条收的是**签名**。真按键拼出来的签名对不上它,就是「录得进、按不动」。
  it('★ 真按键拼出来的签名就是那几个', () => {
    const at = (key: string, code: string, mods: { ctrl?: boolean; shift?: boolean } = {}): string =>
      keySignature({ key, code, meta: false, alt: false, ctrl: !!mods.ctrl, shift: !!mods.shift })
    // 空格那一记的 key 是字面空格,Tab / 方向键是具名键;`?` 那几个 key 已经是上档字符。
    expect(at(' ', 'Space')).toBe('space')
    expect(at(' ', 'Space', { ctrl: true })).toBe('ctrl+space')
    expect(at('Tab', 'Tab')).toBe('tab')
    expect(at('ArrowLeft', 'ArrowLeft')).toBe('arrowleft')
    expect(at('?', 'Slash', { shift: true })).toBe('shift+/')
    expect(at('+', 'Equal', { shift: true })).toBe('shift+=')
    expect(at('{', 'BracketLeft', { shift: true })).toBe('shift+[')
    expect(at('}', 'BracketRight', { shift: true })).toBe('shift+]')
  })

  // 回车 / 退格 / Esc 在等待态里各有别的意思(或者是留给取消的),不能当路径用。
  it('不收 回车、退格、Esc、多字符、上档字符的字面量', () => {
    for (const s of ['enter', 'backspace', 'escape', 'ww', 'W', '?', ' ', 'f1', '', 'w t']) {
      expect(isValidLeaderStep(s), s).toBe(false)
    }
  })

  it('整条路径逐段验;空串 = 不进前缀空间,算合法', () => {
    for (const p of ['', 'w', 'w t', 'w ctrl+d', 't num']) expect(isValidLeaderPath(p), p).toBe(true)
    for (const p of ['w  t', ' w', 'w ', 'w ?']) expect(isValidLeaderPath(p), p).toBe(false)
  })

  it('leaderSteps 拆段;空串给空数组', () => {
    expect(leaderSteps('w t')).toEqual(['w', 't'])
    expect(leaderSteps('w')).toEqual(['w'])
    expect(leaderSteps('')).toEqual([])
  })
})

describe('DEFAULT_LEADER_KEYS 这棵树', () => {
  const entries = Object.entries(DEFAULT_LEADER_KEYS) as Array<[KeybindAction, string]>

  it('每条路径都合法', () => {
    for (const [a, p] of entries) expect(isValidLeaderPath(p), `${a} 的路径「${p}」`).toBe(true)
  })

  it('只指向能进前缀空间的动作', () => {
    for (const [a] of entries) expect(isLeaderEligible(a), `${a} 不该出现在前缀空间里`).toBe(true)
  })

  it('没有两个动作共用一条路径', () => {
    const seen = new Map<string, KeybindAction>()
    for (const [a, p] of entries) {
      const prev = seen.get(p)
      expect(prev, `路径「${p}」被 ${prev} 和 ${a} 同时占着`).toBeUndefined()
      seen.set(p, a)
    }
  })

  // ★ which-key 语义的核心约束:一个键**要么是组要么是叶子**。若 'w' 是某个动作的完整路径,
  // 同时又是 'w t' 的前缀,那按下 w 到底是执行还是下沉就没有答案了 —— leaderLevel 会先看到
  // 谁就算谁,而那取决于 KEYBIND_ACTIONS 的顺序,是一种看不见的裁决。
  it('★ 没有哪条路径是另一条的前缀(组不能兼任叶子)', () => {
    for (const [a, pa] of entries) {
      for (const [b, pb] of entries) {
        if (a === b) continue
        expect(
          pb.startsWith(`${pa} `),
          `「${pa}」(${a}) 既是叶子又是「${pb}」(${b}) 的前缀 —— 按下它该执行还是该下沉?`
        ).toBe(false)
      }
    }
  })

  it('同一层里没有两个键撞车', () => {
    const walk = (path: string[]): void => {
      const nodes = leaderLevel(path, DEFAULT_LEADER_KEYS)
      const seen = new Set<string>()
      for (const n of nodes) {
        expect(seen.has(n.key), `层「${path.join(' ') || '(顶层)'}」里「${n.key}」出现了两次`).toBe(false)
        seen.add(n.key)
        if (n.kind === 'group') walk([...path, n.key])
      }
    }
    walk([])
  })

  it('每个组都有中文名(没登记的会拿键名兜底,那读起来像坏了)', () => {
    const walk = (path: string[]): void => {
      for (const n of leaderLevel(path, DEFAULT_LEADER_KEYS)) {
        if (n.kind !== 'group') continue
        const prefix = [...path, n.key].join(' ')
        expect(LEADER_GROUPS[prefix], `组「${prefix}」没起名字`).toBeTruthy()
        walk([...path, n.key])
      }
    }
    walk([])
  })

  it('不占用 Esc(它是退出等待态的那一记)', () => {
    for (const [, p] of entries) expect(leaderSteps(p)).not.toContain('escape')
  })

  // ── 这一条盖住上面三条的**整个类别** ────────────────────────────────────────
  //
  // 底下那三条(focus-* / git-* / 界面按钮)各自钉死了"在哪个组里",而它们共同的前提是
  // 同一件事:**默认键是空串 ⇒ 前缀树是唯一入口**。每加一条这样的命令就得记得回来补一条
  // ★ 测试,而"记得"正是本仓反复摔过的那种防线(2026-09-18 加 `close-project` 时,漏了
  // 前缀路径的表现是「设置页里列着、永远按不出来」,全仓没有一处会变红)。
  //
  // 所以这一条不按族、按**判据**扫:凡是 defaultKeybindings 给空串的,一律要求它在树上。
  // 平台取 darwin —— 空串那一栏两个平台是一样的(Linux 只换修饰键,不会把某条变成空)。
  //
  // 例外三种:在连按态里按得出来的(⌥M z x 之后的 + - 0,入口那条自己在这张表里),有附加直接键的(F4),
  // 和说好了不占主键、主要从 M-x 叫的(MX_COMMANDS、CODE_ACTIONS、LINE_ACTIONS —— 要不要让一条进去,是那几张表头注里问的事)。
  it('★ 凡是默认没有直接键的动作,都必须在前缀树上', () => {
    const def = defaultKeybindings('darwin')
    const inTransient = new Set(Object.values(TRANSIENTS).flatMap((t) => t.keys.map((k) => k.action)))
    for (const a of KEYBIND_ACTIONS) {
      if (def[a] !== '' || inTransient.has(a) || DIRECT_ALIASES.some((al) => al.action === a) || isMxCommand(a) || isCodeAction(a) || isLineAction(a)) continue
      expect(
        DEFAULT_LEADER_KEYS[a],
        `${a} 默认键是空串、又不在前缀树上 —— 它在设置页里列着,但键盘永远按不出来`
      ).toBeTruthy()
    }
  })

  // 跳转一族是纯键盘操作的**地基**:它们默认没有直接键(defaultKeybindings 里是空串),
  // 所以前缀树是它们**唯一**的入口 —— 漏配一条 = 那块区域键盘永远进不去,而且不会有任何报错。
  // 例外只有一条且点名:「跳到待办」搬进了待办组 `a`(用户定,见 leader.ts 那段)。
  // 名单写死而不是放宽成"在哪个组都行":再有一条 focus-* 离开 `j`,得回来这里过一次。
  const FOCUS_OUTSIDE_J: Readonly<Record<string, string>> = { 'focus-tasks': 'a' }
  it('★ 每个 focus-* 动作都在跳转组里(focus-tasks 在待办组)', () => {
    for (const a of KEYBIND_ACTIONS) {
      if (!a.startsWith('focus-')) continue
      const path = DEFAULT_LEADER_KEYS[a]
      expect(path, `${a} 没进前缀树 —— 它默认没有直接键,这就等于键盘到不了`).toBeTruthy()
      expect(leaderSteps(path as string)[0], `${a} 不在该在的组里`).toBe(FOCUS_OUTSIDE_J[a] ?? 'j')
    }
  })
  it('待办组:a a 记待办、a j 跳到待办;helm-mini 在 b b', () => {
    expect(DEFAULT_LEADER_KEYS['capture-task']).toBe('a a')
    expect(DEFAULT_LEADER_KEYS['focus-tasks']).toBe('a j')
    // `p` = preview。它没有直接键,这条前缀路径就是默认的唯一入口。
    expect(DEFAULT_LEADER_KEYS['focus-doc']).toBe('j p')
    expect(DEFAULT_LEADER_KEYS['helm-mini']).toBe('b b')
  })

  // 右侧标签组 `v` 与对话标签组 `t` 的**逐条对称**(2026-09-29)。
  //
  // 这一条钉的不是"某条路径等于某个字符串",是**对称这个性质本身** —— 它就是这次改动的
  // 全部目的:按 `⌥M t` 和按 `⌥M v` 之后见到的是同一张表,同一件事在两族里按同一个字母。
  // 有人日后给其中一族挪一记(比如把 `t u` 改成 `t r`)而不管另一族,这里会红,而界面上
  // 只会表现为"我记得是那个键啊" —— 没有任何一处会报错。
  it('★ 右侧标签组 v 与对话标签组 t 逐条对称', () => {
    const PAIRS: ReadonlyArray<readonly [KeybindAction, KeybindAction]> = [
      ['select-tab', 'select-right-tab'],
      ['close-tab', 'close-right-tab'],
      ['reopen-tab', 'reopen-right-tab'],
      ['new-tab', 'new-right-tab'],
      ['next-tab', 'next-right-tab'],
      ['prev-tab', 'prev-right-tab']
    ]
    for (const [chat, right] of PAIRS) {
      const chatPath = DEFAULT_LEADER_KEYS[chat]
      const rightPath = DEFAULT_LEADER_KEYS[right]
      expect(chatPath, `${chat} 不在前缀树上`).toBeTruthy()
      expect(rightPath, `${right} 不在前缀树上`).toBeTruthy()
      const [chatGroup, ...chatRest] = leaderSteps(chatPath as string)
      const [rightGroup, ...rightRest] = leaderSteps(rightPath as string)
      expect(chatGroup, `${chat} 不在对话标签组里`).toBe('t')
      expect(rightGroup, `${right} 不在右侧标签组里`).toBe('v')
      expect(rightRest, `${right} 的组内路径和 ${chat} 的分家了`).toEqual(chatRest)
    }
  })

  // 搬过家就得**真的搬走**:`select-right-tab` 2026-09-29 之前挂在面板组的 `w num` 上。
  // 留一份在原地不是"更宽容",是让同一件事有两条说不通的路(而且 DEFAULT_LEADER_KEYS 是
  // Record<action,string>,真留也留不下 —— 这条钉的是"别有人把它改回去")。
  it('★ 面板组 w 底下不再有 num 那一格', () => {
    for (const [action, path] of Object.entries(DEFAULT_LEADER_KEYS)) {
      if (!path) continue
      const steps = leaderSteps(path)
      if (steps[0] !== 'w') continue
      expect(steps[1], `${action} 又把 w num 占回去了 —— 右侧标签整族已经搬到 v 组`).not.toBe('num')
    }
  })

  // 代码库那七条同理:默认没有直接键,前缀树是**唯一**入口。漏配一条 = 那条命令在设置页里
  // 列着、在提示面板里画着,却永远按不出来 —— 没有任何一处会报错。
  it('★ 每个 git-* 动作都在代码库组里', () => {
    for (const a of GIT_COMMANDS) {
      const path = DEFAULT_LEADER_KEYS[a]
      expect(path, `${a} 没进前缀树 —— 它默认没有直接键,这就等于按不出来`).toBeTruthy()
      expect(leaderSteps(path as string)[0], `${a} 不在代码库组里`).toBe('g')
    }
  })

  // Spacemacs 的 `SPC g s` / `SPC g S`:一个只打开来看,一个问暂存哪些文件。两条只差一记 Shift,
  // 归一化把 Shift 丢了的话,看一眼的那条就会变成动手的那条。
  it('★ ⌥M g s 是看一眼,⌥M g S 是问暂存哪些文件 —— 两条不串', () => {
    const git = (sig: string): unknown => resolveLeaderKey(press(sig, { key: 's', path: ['g'] }))
    expect(git('s')).toMatchObject({ kind: 'fire', action: 'git-stage' })
    expect(git('shift+s')).toMatchObject({ kind: 'fire', action: 'git-stage-files' })
  })

  // 界面按钮那一族(模型 / 用心程度 / 工作方式 / 消息级两条)同理:默认没有直接键。
  // 这里只断言"在树上、而且在 m 或 c 里",不钉死哪条归哪组 —— 分组是可以再调的,
  // 「漏配 = 按不出来」才是不能变的那条。
  it('★ 每个界面按钮命令都在 m 或 c 组里', () => {
    for (const a of UI_COMMANDS) {
      const path = DEFAULT_LEADER_KEYS[a]
      expect(path, `${a} 没进前缀树 —— 它默认没有直接键,这就等于按不出来`).toBeTruthy()
      expect(['m', 'c'], `${a} 落在了别的组里`).toContain(leaderSteps(path as string)[0])
    }
  })
})

// ── 第二个前缀根:`C-x`(2026-08-17)────────────────────────────────────────────
// 主进程那条入口(收到 ctrl+x → leader.enter(['ctrl+x']))没有 e2e,同文件头那段理由。
// 所以这里钉的是**根成立所依赖的四件事**,每一条都对应一种"没有界面痕迹"的坏法。
describe('前缀根 —— LEADER_ROOTS', () => {
  it('每个根的签名都是一段合法的前缀路径(不然它下面的路径根本拼不出来)', () => {
    for (const r of LEADER_ROOTS) expect(isValidLeaderStep(r.sig), r.sig).toBe(true)
  })

  it('★ 终端里让路 —— `C-x` 是 nano 的退出键,吞掉它等于让人退不出编辑器', () => {
    const cx = LEADER_ROOTS.find((r) => r.sig === 'ctrl+x')
    expect(cx, '`C-x` 这个根没了?那「找文件」就按不出来了').toBeTruthy()
    expect(cx?.yieldTo).toContain('terminal')
    // magit 自己就有 C-x o / C-x k / C-x C-s 那一套。
    expect(cx?.yieldTo).toContain('magit')
  })

  it('★ 根底下的路径**不出现在 ⌥M 的顶层** —— 两个入口通向同一处,面板要多一行没人按的东西', () => {
    expect(keysAt([])).not.toContain('ctrl+x')
    expect(isLeaderRootSig('ctrl+x')).toBe(true)
    expect(isLeaderRootSig('w')).toBe(false)
  })

  it('★ 但走进根之后,它底下的东西照常列 —— 「找文件」的唯一入口就是这儿', () => {
    expect(keysAt(['ctrl+x'])).toContain('ctrl+f')
    expect(DEFAULT_LEADER_KEYS['find-file']).toBe('ctrl+x ctrl+f')
    // 按文件名在整个项目里找的那条在项目组里(projectile 的 `SPC p f`)。
    expect(DEFAULT_LEADER_KEYS['quick-open']).toBe('p f')
  })

  it('★ 面包屑抬头是 ⌃X 而不是「⌥M ⌃X」—— 后者读起来像真要连按两个入口', () => {
    expect(leaderCrumbs(LEADER_SIG, ['ctrl+x'])).toEqual({ head: 'ctrl+x', rest: [] })
    expect(leaderCrumbs(LEADER_SIG, ['ctrl+x', 'g'])).toEqual({ head: 'ctrl+x', rest: ['g'] })
    // ⌥M 那棵树一个字没变。
    expect(leaderCrumbs(LEADER_SIG, ['w'])).toEqual({ head: LEADER_SIG, rest: ['w'] })
    expect(leaderCrumbs(LEADER_SIG, [])).toEqual({ head: LEADER_SIG, rest: [] })
  })

  // ⚠️ 2026-08-17 这一条**分成了两条,而中间那道分界就是一次裁决**:「再按一次根 = 关掉」
  //    从 ③ 挪到了 ④ 之后(编号 ⑥b)。于是**这一层精确绑着的东西赢**,绑空了才是关掉。
  //    当事人是 emacs 的 `C-x C-x` —— 三十年的肌肉记忆,而"再按一次关掉"是本仓白送的便利;
  //    何况取消这件事已经有 Esc(一路退到底)和 ⌫(退一层)两条路。
  it('★ ④ 根里再按一次根键、而那条路径**绑着**:执行它,不当成取消', () => {
    expect(resolveLeaderKey(press('ctrl+x', { key: 'x', path: ['ctrl+x'], layers: ['global', 'composer'] }))).toEqual({
      kind: 'fire',
      action: 'exchange-point-and-mark',
      digit: null
    })
  })

  it('★ ⑥b 同一记键、但那条路径没绑:关掉(读作开关,不当成按错了)', () => {
    // 把 `ctrl+x ctrl+x` 从表里摘掉 —— 用户在设置页里清空那一格就是这个状态。
    const keys = { ...DEFAULT_LEADER_KEYS }
    delete (keys as Record<string, string>)['exchange-point-and-mark']
    expect(
      resolveLeaderKey(press('ctrl+x', { key: 'x', path: ['ctrl+x'], leaderKeys: keys }))
    ).toEqual({
      kind: 'exit',
      reason: 'cancel',
      swallow: true,
      retry: false
    })
  })

  it('④ 根里按到叶子:执行', () => {
    expect(resolveLeaderKey(press('ctrl+f', { key: 'f', path: ['ctrl+x'] }))).toEqual({
      kind: 'fire',
      action: 'find-file',
      digit: null
    })
  })
})

describe('leaderLevel —— 这一层能按什么', () => {
  it('顶层给的是组 + 少数叶子', () => {
    const nodes = leaderLevel([], DEFAULT_LEADER_KEYS)
    const groups = nodes.filter((n) => n.kind === 'group').map((n) => n.key)
    // ⚠️ 2026-08-14:`f` 从叶子变成了**文件组**(快速打开挪到 f f,保存文件是 f s)——
    // 分层 keymap 让 context 类进得了前缀树,那条注释里说的「真加了第二个文件操作」到了。
    expect(groups).toEqual(expect.arrayContaining(['w', 't', 'p', 'f']))
    // 顶层现在只剩「设置」这一个叶子。
    expect(nodes.some((n) => n.kind === 'action' && n.key === ',')).toBe(true)
    expect(nodes.some((n) => n.kind === 'group' && n.key === 'f')).toBe(true)
  })

  // 一个单成员的组就是白按一次键。放过的几处都是照抄的 Spacemacs 全路径(`SPC a o C o`、
  // `SPC $ d i`):手指记的是整串,中间那几记不是给人选的。
  const VERBATIM_PATHS = new Set(['a o', 'shift+4', 'shift+4 d'])
  it('没有只装了一个成员的组', () => {
    const walk = (path: string[]): void => {
      for (const n of leaderLevel(path, DEFAULT_LEADER_KEYS)) {
        if (n.kind !== 'group') continue
        const inner = leaderLevel([...path, n.key], DEFAULT_LEADER_KEYS)
        const at = [...path, n.key].join(' ')
        if (!VERBATIM_PATHS.has(at)) {
          expect(inner.length, `组「${at}」只有一个成员,那一层是白按的`).toBeGreaterThan(1)
        }
        walk([...path, n.key])
      }
    }
    walk([])
  })

  it('组带着中文名', () => {
    const w = leaderLevel([], DEFAULT_LEADER_KEYS).find((n) => n.key === 'w')
    expect(w?.kind).toBe('group')
    expect(w?.kind === 'group' && w.name).toBe('面板')
  })

  it('下沉之后给的是这个组里的东西', () => {
    const nodes = leaderLevel(['w'], DEFAULT_LEADER_KEYS)
    const byKey = new Map(nodes.map((n) => [n.key, n]))
    expect(byKey.get('t')?.kind).toBe('action')
    expect(byKey.get('t')?.kind === 'action' && byKey.get('t')).toMatchObject({ action: 'toggle-toolbar' })
    expect([...byKey.keys()]).toEqual(expect.arrayContaining(['t', 'b', 'l', 'r', 'm']))
  })

  it('不在这条路径上的东西不出现', () => {
    expect(keysAt(['w'])).not.toContain('n') // 「新建对话」在 t 组里
    expect(keysAt(['t'])).not.toContain('b') // 「底部终端」在 w 组里
  })

  it('走到不存在的路径给空表', () => {
    expect(leaderLevel(['zzz'], DEFAULT_LEADER_KEYS)).toEqual([])
  })

  it('num 是一个节点,不展开成九个', () => {
    expect(keysAt(['t'])).toContain('num')
    expect(keysAt(['t'])).not.toContain('1')
  })

  it('顺序稳定(面板要的是空间记忆)', () => {
    expect(keysAt([])).toEqual(keysAt([]))
    expect(keysAt(['w'])).toEqual(keysAt(['w']))
  })
})

describe('isLeaderEligible', () => {
  it('前缀键自己、底栏输入框自己的那几条不行,其余都行', () => {
    const no = KEYBIND_ACTIONS.filter((a) => !isLeaderEligible(a))
    expect(no).toEqual(KEYBIND_ACTIONS.filter((a) => a === 'leader' || isMinibufferAction(a)))
    expect(no.length).toBeGreaterThan(1)
  })

  it('移动光标那一族出厂不挂 ⌥M(多按一记前缀比直接键慢)', () => {
    for (const a of EMACS_POINT_ACTIONS) {
      const p = DEFAULT_LEADER_KEYS[a]
      if (p) expect(leaderSteps(p)[0], `${a} 的默认路径「${p}」`).toBe('ctrl+x')
    }
  })

  it('清空的路径读回来还是空的,不会重启之后又长回默认那条', () => {
    expect(coerceLeaderKeys({ 'exchange-point-and-mark': '' })).toEqual({ 'exchange-point-and-mark': '' })
  })
})

describe('resolveLeaderKey —— 等待态里的每一记按键', () => {
  it('① 只按下修饰键本身:留在等待态(而且**不**吞,不能白掐掉 keyUp)', () => {
    // capslock 在 mac 上是切中英的键:前缀按到一半发现在中文里、先切一下,不该把前缀撤了。
    for (const k of ['meta', 'control', 'alt', 'shift', 'capslock', 'fn']) {
      expect(resolveLeaderKey(press(`${k}+${k}`, { key: k })), k).toEqual({
        kind: 'stay',
        swallow: false
      })
    }
  })

  // 中文输入法开着的时候,等待态里按 `w` 到达主进程的根本不是 `w` —— Chromium 对 IME
  // 组字中的 keydown 一律报 `Process`。没有这条分支它会掉到 ⑧「不认识的键 → 退出并吞掉」,
  // 表现就是用户报的「⌥M 面板弹出来了,再按下一个字母面板立刻就没」。
  it('①b 输入法吃掉的那一记:留在等待态,不猜是哪个键、也不吞', () => {
    for (const path of [[], ['w']]) {
      expect(
        resolveLeaderKey(press(IME_PROCESS_KEY, { key: IME_PROCESS_KEY, path })),
        `在层 ${JSON.stringify(path)}`
      ).toEqual({ kind: 'stay', swallow: false })
    }
  })

  // 顺序钉子:①b 必须排在 ⓪ 前面。⓪ 是 swallow: true,而这一记吞掉的话渲染层收不到 keydown,
  // which-key.tsx 那边就判不出 isComposing —— 两边对「当它没发生过」的口径会不一致。
  it('①b/⓪ 的顺序:自动重复的 Process 仍然走 ①b(不吞)', () => {
    expect(
      resolveLeaderKey(press(IME_PROCESS_KEY, { key: IME_PROCESS_KEY, repeat: true }))
    ).toEqual({ kind: 'stay', swallow: false })
  })

  // 这条测的是用户报的那个现场:「leader 面板有时候出不来,频率还挺高」。
  // 手指在 ⌥M 上多按住一会儿(macOS 出厂 ~500ms 就开始重复),自动重复的那记 ⌥M
  // 会走进分支 ③「又按了一次前缀键 = 关掉」,面板刚画出来就被撤掉。
  it('⓪ 按住前缀键不放:自动重复既不退出也不下沉,而且必须吞掉(否则 µ 落进输入框)', () => {
    for (const path of [[], ['w']]) {
      expect(
        resolveLeaderKey(press(LEADER_SIG, { key: 'k', path, repeat: true })),
        `前缀键自身重复,在层 ${JSON.stringify(path)}`
      ).toEqual({ kind: 'stay', swallow: true })
    }
    // 不只前缀键 —— 等待态里任何一记自动重复都没有语义(人正在读面板)。
    expect(resolveLeaderKey(press('w', { repeat: true })), '按住组前缀不放').toEqual({
      kind: 'stay',
      swallow: true
    })
    expect(resolveLeaderKey(press(',', { repeat: true })), '按住叶子不放').toEqual({
      kind: 'stay',
      swallow: true
    })
  })

  // 顺序钉子:⓪ 是 swallow: true,而修饰键那一记吞不得(会连带掐掉整串的 keyUp),
  // 所以 ① 必须排在 ⓪ 前面。macOS 上纯修饰键不自动重复,这条是给别的平台留的闸。
  it('①/⓪ 的顺序:自动重复的纯修饰键仍然走 ①(不吞)', () => {
    expect(resolveLeaderKey(press('alt+alt', { key: 'alt', repeat: true }))).toEqual({
      kind: 'stay',
      swallow: false
    })
  })

  // 多级之后「退一层」听着更体贴,但用户按 Esc 的意思是「算了」—— 让他为了取消连按三下更糟。
  it('② Esc:一路退到底,吞掉', () => {
    const d = resolveLeaderKey(press('escape', { key: 'escape', path: ['w'] }))
    expect(d).toEqual({ kind: 'exit', reason: 'cancel', swallow: true, retry: false })
  })

  // ⌫ 和 Esc 是**两件事**:Esc 是「算了」,⌫ 是「按错了那一记」。
  it('②b ⌫:退一层(深层)', () => {
    expect(resolveLeaderKey(press('backspace', { key: 'backspace', path: ['w'] }))).toEqual({ kind: 'ascend' })
    expect(resolveLeaderKey(press('backspace', { key: 'backspace', path: ['g', 'x'] }))).toEqual({
      kind: 'ascend'
    })
  })

  // ★ 退无可退时把等待态留着,面板会僵在那儿等一记永远不来的键 —— 「按了没反应」里最坏的一种。
  it('★ ②b 顶层的 ⌫ 是取消,不是空操作', () => {
    expect(resolveLeaderKey(press('backspace', { key: 'backspace', path: [] }))).toEqual({
      kind: 'exit',
      reason: 'cancel',
      swallow: true,
      retry: false
    })
  })

  // 路径里带着根,可它「上一层」是还没按 ⌃X,不是 ⌥M 那棵树的顶层。
  it('★ ②b ⌃X 后面的 ⌫ 也是取消,不会掉进 ⌥M 的顶层', () => {
    const bs = (path: string[]): LeaderDecision => resolveLeaderKey(press('backspace', { key: 'backspace', path }))
    expect(bs(['ctrl+x'])).toEqual({ kind: 'exit', reason: 'cancel', swallow: true, retry: false })
    expect(bs(['ctrl+x', 'r'])).toEqual({ kind: 'ascend' })
  })

  it('③ 再按一次前缀键:当开关用,退出并吞掉(在任何一层都是)', () => {
    for (const path of [[], ['w']]) {
      const d = resolveLeaderKey(press(LEADER_SIG, { key: 'k', path }))
      expect(d, `在层 ${JSON.stringify(path)}`).toEqual({
        kind: 'exit',
        reason: 'cancel',
        swallow: true,
        retry: false
      })
    }
  })

  it('④ 按到组:下沉一层', () => {
    expect(resolveLeaderKey(press('w'))).toEqual({ kind: 'descend', key: 'w' })
    expect(resolveLeaderKey(press('t'))).toEqual({ kind: 'descend', key: 't' })
  })

  it('④ 组里按到叶子:执行', () => {
    expect(resolveLeaderKey(press('t', { path: ['w'] }))).toEqual({
      kind: 'fire',
      action: 'toggle-toolbar',
      digit: null
    })
    expect(resolveLeaderKey(press('n', { path: ['t'] }))).toEqual({
      kind: 'fire',
      action: 'new-tab',
      digit: null
    })
  })

  it('④ 顶层的叶子直接执行', () => {
    expect(resolveLeaderKey(press(','))).toEqual({ kind: 'fire', action: 'open-settings', digit: null })
  })

  it('④ num:数字展开成第 N 个', () => {
    expect(resolveLeaderKey(press('3', { path: ['t'] }))).toEqual({
      kind: 'fire',
      action: 'select-tab',
      digit: 3
    })
    expect(resolveLeaderKey(press('2', { path: ['p'] }))).toEqual({
      kind: 'fire',
      action: 'select-project',
      digit: 2
    })
  })

  // 合成一趟的话,「谁排在 KEYBIND_ACTIONS 前面谁赢」这种看不见的顺序依赖就会决定
  // ⌘K t 3 到底是什么意思。
  it('④ 精确绑的数字**优先于** num', () => {
    const keys = { ...DEFAULT_LEADER_KEYS, 'toggle-butler': 't 3' } as Partial<Record<KeybindAction, string>>
    expect(resolveLeaderKey(press('3', { path: ['t'], leaderKeys: keys }))).toEqual({
      kind: 'fire',
      action: 'toggle-butler',
      digit: null
    })
  })

  // ★ 这一步排在「带修饰键就放行」之前,是多级前缀树的关键:emacs 里 C-d / C-v 这类后续键
  // 是常客,先判修饰键就永远轮不到它们。
  it('★ ④ 带修饰键的后续键:只要这一层绑了,就照常命中', () => {
    const keys = { ...DEFAULT_LEADER_KEYS, 'toggle-butler': 'w ctrl+d' } as Partial<Record<KeybindAction, string>>
    expect(resolveLeaderKey(press('ctrl+d', { key: 'd', path: ['w'], leaderKeys: keys }))).toEqual({
      kind: 'fire',
      action: 'toggle-butler',
      digit: null
    })
  })

  // ⚠️ 这里的例子 2026-08-17 从 `ctrl+x m` 换成 `ctrl+d m`:`ctrl+x` 成了**前缀根**
  // (LEADER_ROOTS),而根底下的路径按定义不出现在 ⌥M 的顶层 —— 拿它当"随便一个带修饰键
  // 的组"举例,这条测就变成在测根过滤,而不是在测它本来要测的那件事。
  it('★ ④ 带修饰键的**组**也能下沉', () => {
    const keys = { ...DEFAULT_LEADER_KEYS, 'toggle-butler': 'ctrl+d m' } as Partial<Record<KeybindAction, string>>
    expect(resolveLeaderKey(press('ctrl+d', { key: 'd', leaderKeys: keys }))).toEqual({
      kind: 'descend',
      key: 'ctrl+d'
    })
  })

  // ★ 大小写敏感(用户 2026-08-15 要的)。这台状态机本来就分得开 —— 分支 ④ 是
  // `node.key !== p.sig` 的**精确字符串比较**,而 keySignature 会把 shift 编进签名。
  // 这条测是把那个"本来就成立"钉住:哪天有人想省事把 shift 也塞进分支 ⑦ 的放行条件,
  // 或者在 ④ 之前加一层 toLowerCase,这里会当场红。
  it('★ ④ 同一层的 q 与 ⇧Q 是两条路径,各命中各的', () => {
    const keys = {
      ...DEFAULT_LEADER_KEYS,
      'toggle-toolbar': 'q',
      'toggle-butler': 'shift+q'
    } as Partial<Record<KeybindAction, string>>
    expect(resolveLeaderKey(press('q', { leaderKeys: keys }))).toEqual({
      kind: 'fire',
      action: 'toggle-toolbar',
      digit: null
    })
    expect(resolveLeaderKey(press('shift+q', { key: 'q', leaderKeys: keys }))).toEqual({
      kind: 'fire',
      action: 'toggle-butler',
      digit: null
    })
  })

  // 只有 ⌘ 组合才放行(⑦)。放行意味着那一记按它本来的意思再走一遍,而 ⇧Q 本来的意思就是
  // **往输入框里打一个 Q** —— 「按了前缀键之后莫名其妙多出来一个大写字母」和小写那条是同一种难受。
  it('★ ⑧ 只绑了小写时,⇧Q 不放行 —— 吞掉,别漏一个 Q 进输入框', () => {
    const keys = { ...DEFAULT_LEADER_KEYS, 'toggle-toolbar': 'q' } as Partial<Record<KeybindAction, string>>
    expect(resolveLeaderKey(press('shift+q', { key: 'q', leaderKeys: keys }))).toEqual({
      kind: 'exit',
      reason: 'unknown',
      swallow: true,
      retry: false
    })
  })

  // ⚠️ 大写的**组**也要能下沉 —— 不然大小写敏感只在叶子上成立,`⌥M ⇧G` 开不出第二棵子树。
  it('★ ④ ⇧Q 当组用也能下沉', () => {
    const keys = { ...DEFAULT_LEADER_KEYS, 'toggle-butler': 'shift+q m' } as Partial<Record<KeybindAction, string>>
    expect(resolveLeaderKey(press('shift+q', { key: 'q', leaderKeys: keys }))).toEqual({
      kind: 'descend',
      key: 'shift+q'
    })
  })

  const CANCELLED = { kind: 'exit', reason: 'cancel', swallow: true, retry: false }

  // emacs 的 C-x C-g 只是不要这个前缀了。放行的话它会接着去撤外面一层 —— 关掉浮层、关掉设置页。
  it('★ ⑤ 取消键和 Esc 同等:一路退到底,吞掉,不再走一遍常规路由', () => {
    for (const path of [[], ['w'], ['ctrl+x']]) {
      expect(resolveLeaderKey(press('ctrl+g', { key: 'g', path })), path.join(' ')).toEqual(CANCELLED)
    }
  })

  it('⑤ 认的是**当前绑着的**那一记,改过就用改过的', () => {
    const d = resolveLeaderKey(press('meta+.', { key: '.', cancelSig: 'meta+.' }))
    expect(d).toEqual(CANCELLED)
    expect(resolveLeaderKey(press('ctrl+g', { key: 'g', cancelSig: 'meta+.' }))).toMatchObject({ reason: 'unknown' })
    // 取消键被清空:不能把随便哪一记都当成它。
    expect(resolveLeaderKey(press('q', { cancelSig: '' }))).toMatchObject({ reason: 'unknown' })
  })

  it('⑥ ⌃H 与 ? 都是「把这一层底下的全列出来」', () => {
    for (const path of [['w'], ['ctrl+x']]) {
      expect(resolveLeaderKey(press('ctrl+h', { key: 'h', path }))).toEqual({ kind: 'expand' })
      expect(resolveLeaderKey(press('shift+/', { key: '?', path }))).toEqual({ kind: 'expand' })
    }
  })

  it('顶层的 ? 绑了键位表(Spacemacs 的 `SPC ?`),那儿要展开按 ⌃H', () => {
    expect(resolveLeaderKey(press('shift+/', { key: '?' }))).toMatchObject({ kind: 'fire', action: 'describe-bindings' })
    expect(resolveLeaderKey(press('ctrl+h', { key: 'h' }))).toEqual({ kind: 'expand' })
  })

  // emacs 也是这样:C-x C-g、C-x C-h 真绑了命令就是那条命令。
  it('★ ⑤⑥ 都排在查表后面:这一层真绑了就让给命令', () => {
    const keys = {
      ...DEFAULT_LEADER_KEYS,
      'toggle-butler': 'w ctrl+g',
      'toggle-toolbar': 'w ctrl+h',
      'open-settings': 'w shift+/'
    } as Partial<Record<KeybindAction, string>>
    const fired = (sig: string): string => {
      const d = resolveLeaderKey(press(sig, { path: ['w'], leaderKeys: keys }))
      return d.kind === 'fire' ? d.action : d.kind
    }
    expect(['ctrl+g', 'ctrl+h', 'shift+/'].map(fired)).toEqual(['toggle-butler', 'toggle-toolbar', 'open-settings'])
  })

  it('★ ⑥ 全摊开之后 ⌃N / ⌃P 翻页;没摊开时它们还是「没有绑定」', () => {
    const at = (sig: string, over = {}): unknown => resolveLeaderKey(press(sig, { full: true, ...over }))
    expect(at('ctrl+n')).toEqual({ kind: 'page', by: 1 })
    expect(at('ctrl+p')).toEqual({ kind: 'page', by: -1 })
    expect(at('ctrl+n', { full: false })).toMatchObject({ kind: 'exit', reason: 'unknown', swallow: true })
  })

  it('★ ⑥ ⌃N 在这一层绑了命令就归命令,翻页还有 PageDown / PageUp', () => {
    const leaderKeys = { 'open-settings': 'ctrl+n' }
    expect(resolveLeaderKey(press('ctrl+n', { full: true, leaderKeys }))).toMatchObject({ kind: 'fire', action: 'open-settings' })
    expect(resolveLeaderKey(press('pagedown', { full: true, leaderKeys }))).toEqual({ kind: 'page', by: 1 })
    expect(resolveLeaderKey(press('pageup', { full: true, leaderKeys }))).toEqual({ kind: 'page', by: -1 })
  })

  // 误按了 ⌘K 又反手 ⌘W 的人要的是关掉标签,不是"什么都没发生"。
  it('⑦ 这一层**没绑**的 ⌘ 组合:退出,不吞,按它本来的意思再走一遍', () => {
    for (const sig of ['meta+w', 'meta+alt+r', 'meta+ctrl+f']) {
      const d = resolveLeaderKey(press(sig, { key: sig.split('+').pop() as string }))
      expect(d, sig).toEqual({ kind: 'exit', reason: 'passthrough', swallow: false, retry: true })
    }
  })

  // 放行的话 ⌃X ⌃K 会真的剪掉一行 —— emacs 里那是「C-x C-k is undefined」,一个字都不动。
  it('★ ⑧ 没绑的 ⌃ / ⌥ 组合:退出并**吞掉**', () => {
    for (const sig of ['ctrl+k', 'ctrl+y', 'ctrl+v', 'alt+w', 'ctrl+alt+f', 'alt+shift+,']) {
      const d = resolveLeaderKey(press(sig, { key: sig.split('+').pop() as string, path: ['ctrl+x'] }))
      expect(d, sig).toEqual({ kind: 'exit', reason: 'unknown', swallow: true, retry: false })
    }
  })

  // 放行的话它会落进输入框 —— 表现为「按了 ⌘K 之后莫名其妙多出来一个字母」。
  it('⑧ 不认识的裸键:退出并**吞掉**', () => {
    expect(resolveLeaderKey(press('q'))).toEqual({ kind: 'exit', reason: 'unknown', swallow: true, retry: false })
    // ⚠️ 组内那一记原本用的是 `w z`,**2026-09-04 换成了 `w q`** —— `w z` 被
    //    `maximize-preview`(右侧面板铺满)绑走了。这里要的只是"组里一个没绑过的字母",
    //    换一个即可;真正被钉住的是"不认识 ⇒ exit + 吞掉"这条机制。
    //    挑 `q` 的理由:面板组里 t/b/l/r(四块面板)、f/d/a(布局预设)、m(秘书)、
    //    z(铺满)、num(右侧标签)都有主了,而 q 在这一组里没有任何说得出口的助记。
    expect(resolveLeaderKey(press('q', { path: ['w'] }))).toEqual({
      kind: 'exit',
      reason: 'unknown',
      swallow: true,
      retry: false
    })
  })

  it('⑧ 在组里按顶层才有的键:不认识(层与层之间不串)', () => {
    // ',' 是顶层的「设置」,在 w 组里没有
    expect(resolveLeaderKey(press(',', { path: ['w'] })).kind).toBe('exit')
  })

  // context 动作从前缀树里触发得出来,但只在它自己那几层 —— 别处答「在哪儿能用」,
  // 既不发出去,也不装作没绑(那一记会落成「没有绑定」)。
  it('★ context 动作:在它的层里执行,别处是 elsewhere', () => {
    const at = (...layers: LeaderPress['layers']): LeaderDecision =>
      resolveLeaderKey(press('n', { path: ['f'], layers }))
    expect(at('global', 'editor')).toEqual({ kind: 'fire', action: 'new-file', digit: null })
    expect(at('global', 'filetree')).toEqual({ kind: 'fire', action: 'new-file', digit: null })
    expect(at('global', 'composer')).toEqual({ kind: 'elsewhere', action: 'new-file' })
    expect(at('global')).toEqual({ kind: 'elsewhere', action: 'new-file' })
  })

  it('★ ⌥M x 在待办里:写着字时做得了的照做,做不了的说在哪儿能用;停在清单上一条都不列', () => {
    const at = (sig: string, path: string[], ...layers: LeaderPress['layers']): string => {
      const d = resolveLeaderKey(press(sig, { path, layers }))
      return d.kind === 'fire' || d.kind === 'elsewhere' ? `${d.kind} ${d.action}` : d.kind
    }
    const typing = ['global', 'task-text', 'tasks'] as const
    expect(at('i', ['x', 'i'], ...typing)).toBe('fire inflection-transient')
    expect(at('u', ['x'], ...typing)).toBe('fire downcase-region')
    expect(at('k', ['x', 'l'], ...typing)).toBe('fire kill-back-to-indentation')
    expect(at('a', ['x', 'a'], ...typing)).toBe('elsewhere align')
    expect(at('tab', ['x'], ...typing)).toBe('elsewhere indent-rigidly')
    expect(at('i', ['x', 'i'], 'global', 'tasks')).toBe('elsewhere inflection-transient')
  })

  it('★ 保存文件走前缀路径时哪儿都执行 —— ⌥M F S 的手感不许变', () => {
    for (const l of CONCRETE_LAYER_IDS) {
      expect(resolveLeaderKey(press('s', { path: ['f'], layers: ['global', l] })), l).toEqual({
        kind: 'fire',
        action: 'save-file',
        digit: null
      })
    }
  })

  it('★ 同一串键按层取命令:⌃X K、⌃X ⌃S', () => {
    const fired = (sig: string, ...layers: LeaderPress['layers']): string => {
      const d = resolveLeaderKey(press(sig, { path: ['ctrl+x'], layers }))
      return d.kind === 'fire' ? d.action : d.kind
    }
    for (const l of ['composer', 'chat', 'history'] as const) {
      expect(fired('k', 'global', l), l).toBe('close-tab')
    }
    // 这几块没有标签,关掉的是眼前这一整块。
    for (const l of ['tasks', 'scratch', 'agedit', 'diag', 'butler'] as const) {
      expect(fired('k', 'global', l), l).toBe('close-panel')
    }
    for (const l of ['editor', 'filetree', 'git', 'preview', 'doc', 'right'] as const) {
      expect(fired('k', 'global', l), l).toBe('close-right-tab')
    }
    expect(fired('ctrl+s', 'global', 'scratch')).toBe('scratch-save-junk')
    expect(fired('ctrl+s', 'global', 'editor')).toBe('save-file')
    expect(fired('ctrl+s', 'global', 'chat')).toBe('save-file')
    // 底栏叠在编辑器上:底栏自己没有这一格,往外一层找到编辑器的。
    expect(fired('k', 'global', 'editor', 'minibuffer')).toBe('close-right-tab')
  })

  it('路径被清成空串的动作按不出来', () => {
    const keys = { ...DEFAULT_LEADER_KEYS, 'open-settings': '' } as Partial<Record<KeybindAction, string>>
    expect(resolveLeaderKey(press(',', { leaderKeys: keys })).kind).toBe('exit')
  })
})

describe('coerceLeaderKeys —— 存档不可信', () => {
  it('留下合法路径', () => {
    expect(coerceLeaderKeys({ 'close-tab': 'x y' })).toEqual({ 'close-tab': 'x y' })
  })

  it("★ '' 放行 —— 那是「这条不进前缀空间」,不是坏值", () => {
    expect(coerceLeaderKeys({ 'close-tab': '' })).toEqual({ 'close-tab': '' })
  })

  it('丢掉坏值、非字符串、不认识的 action、以及前缀键自己', () => {
    const out = coerceLeaderKeys({
      'close-tab': 'w ?', // 段不合法
      'new-tab': 42,
      bogus: 'q',
      leader: 'q' // 前缀键自己 —— 它已经是那一记了
    })
    expect(out).toEqual({})
  })

  // ⚠️ 2026-08-14:context 类从"一律丢掉"变成"照常留下"。分层之后它们是合法的前缀树成员
  // (`⌥M f s` 保存文件),存档里出现一条 save-file 的路径不再是脏数据。
  it('★ context 类的路径照常留下(分层之后)', () => {
    expect(coerceLeaderKeys({ 'save-file': 'f s' })).toEqual({ 'save-file': 'f s' })
  })

  it('不是对象就给空表', () => {
    for (const junk of [null, undefined, 'x', 42, []]) {
      expect(coerceLeaderKeys(junk), String(junk)).toEqual({})
    }
  })
})
describe('★ 连按态', () => {
  const at = (path: string[], sig: string, over: Partial<LeaderPress> = {}): LeaderDecision =>
    resolveLeaderKey(press(sig, { path, ...over }))

  it('标了「留下来」的命令带着 stay;普通的 ⌥M t l、⌥M k k 不带', () => {
    expect(at(['t'], '.')).toEqual({ kind: 'fire', action: 'tab-transient', digit: null, stay: 'tabs' })
    expect(at(['w'], ']')).toMatchObject({ action: 'pane-wider', stay: 'pane' })
    expect(at(['w'], 'shift+[')).toMatchObject({ action: 'pane-shorter', stay: 'pane' })
    expect(at(['z'], 'x')).toMatchObject({ action: 'font-transient', stay: 'font' })
    expect(at(['z'], 'f')).toMatchObject({ action: 'zoom-transient', stay: 'zoom' })
    expect(at(['ctrl+x'], 'z')).toMatchObject({ action: 'repeat-last', stay: 'repeat' })
    expect(at(['t'], 'l')).toEqual({ kind: 'fire', action: 'next-tab', digit: null })
  })

  it('同一条命令,从 ⌃X e 按到才留,从 ⌥M k k 按到不留', () => {
    expect(at(['ctrl+x'], 'e')).toEqual({ kind: 'fire', action: 'macro-play', digit: null, stay: 'macro' })
    expect(at(['k'], 'k')).toEqual({ kind: 'fire', action: 'macro-play', digit: null })
  })

  it('停在里面时只对那张小表查:认的接着留,不认的退出并照常执行', () => {
    expect(at([], ']', { staying: 'tabs' })).toEqual({ kind: 'fire', action: 'next-tab', digit: null, stay: 'tabs' })
    expect(at([], '2', { staying: 'tabs', digit: 2 })).toMatchObject({ action: 'select-tab', digit: 2, stay: 'tabs' })
    // `w` 在顶层是一个组 —— 不许在这儿走进去。
    expect(at([], 'w', { staying: 'tabs' })).toEqual({ kind: 'exit', reason: 'passthrough', swallow: false, retry: true })
    expect(at([], 'escape', { staying: 'tabs' })).toEqual({ kind: 'exit', reason: 'cancel', swallow: true, retry: false })
  })

  it('按住不放:认的那几个接着走;单按修饰键和输入法吃掉的那一记不退出', () => {
    expect(at([], ']', { staying: 'pane', repeat: true })).toMatchObject({ kind: 'fire', stay: 'pane' })
    expect(at([], 'shift+shift', { staying: 'pane', key: 'shift' })).toEqual({ kind: 'stay', swallow: false })
    expect(at([], 'process', { staying: 'pane', key: IME_PROCESS_KEY })).toEqual({ kind: 'stay', swallow: false })
  })
})

// 设置页的录制器按它拒绝保存。为什么必须在这儿测而不是在设置页里:这三条正是上面
// 「DEFAULT_LEADER_KEYS 这棵树」那几条闸守的同一批不变式 —— 录制器要是自己另写一套判断,
// 用户就能录出一棵默认树永远不允许的形状,而所有测试照样绿。
describe('leaderPathConflict —— 录制器能不能保存这条路径', () => {
  it('没撞上就给 null', () => {
    expect(leaderPathConflict('q', 'close-tab', DEFAULT_LEADER_KEYS)).toBeNull()
    expect(leaderPathConflict('g z', 'close-tab', DEFAULT_LEADER_KEYS)).toBeNull()
  })

  it('空路径永远放行 —— 那是「把这个动作移出前缀树」', () => {
    expect(leaderPathConflict('', 'close-tab', DEFAULT_LEADER_KEYS)).toBeNull()
  })

  it('same:两个动作抢同一条路径', () => {
    const hit = leaderPathConflict('t n', 'close-tab', DEFAULT_LEADER_KEYS)
    expect(hit?.kind).toBe('same')
    expect(hit?.action).toBe('new-tab')
  })

  // 组不能兼任叶子 —— 两个方向都要拦住。
  it('★ prefix:新路径是别人的前缀(w 会把面板组变成命令)', () => {
    const hit = leaderPathConflict('w', 'close-tab', DEFAULT_LEADER_KEYS)
    expect(hit?.kind).toBe('prefix')
  })

  it('★ prefix:别人是新路径的前缀(在一条已有命令后面再接一记)', () => {
    // `,` 是「打开设置」那条顶层叶子,它后面不能再接。
    // (2026-08-14 之前这里用的是 `f`,但 `f` 已经变成文件组了 —— 组是可以再接的。)
    const hit = leaderPathConflict(', x', 'close-tab', DEFAULT_LEADER_KEYS)
    expect(hit?.kind).toBe('prefix')
    expect(hit?.action).toBe('open-settings')
  })

  // 这一条就是「后续键沿用签名格式」那个决定的具体回报:signaturesConflict('num','3') 已经为真。
  it('★ level:同一层上具体数字撞上 num(整族 1-9 被占着)', () => {
    const hit = leaderPathConflict('t 3', 'close-tab', DEFAULT_LEADER_KEYS)
    expect(hit?.kind).toBe('level')
    expect(hit?.action).toBe('select-tab')
  })

  it('自己不和自己撞(改绑时路径没变也要能保存)', () => {
    expect(leaderPathConflict('t w', 'close-tab', DEFAULT_LEADER_KEYS)).toBeNull()
  })

  // ⚠️ 2026-08-14 **行为改了**。原来断言的是「context 动作不参与比较(它们的路径本来就不生效)」。
  // 分层之后它们的路径**是生效的**,于是必须参与冲突判定 —— 否则录制器会允许用户把
  // 「保存文件」和别的命令录到同一条路径上,而按下去谁赢取决于 KEYBIND_ACTIONS 的排列顺序,
  // 正是这个文件反复在防的那种**看不见的规则**。
  it('★ context 动作照常参与冲突比较(分层之后它们的路径是生效的)', () => {
    const keys = { ...DEFAULT_LEADER_KEYS, 'save-file': 'q' } as typeof DEFAULT_LEADER_KEYS
    const hit = leaderPathConflict('q', 'close-tab', keys)
    expect(hit?.kind).toBe('same')
    expect(hit?.action).toBe('save-file')
  })
})

describe('effectiveLeaderKeys', () => {
  it('用户覆盖盖在默认值上', () => {
    const eff = effectiveLeaderKeys({ 'close-tab': 'x' })
    expect(eff['close-tab']).toBe('x')
    expect(eff['new-tab']).toBe(DEFAULT_LEADER_KEYS['new-tab'])
  })

  it('空覆盖 = 默认树', () => {
    expect(effectiveLeaderKeys({})).toEqual(DEFAULT_LEADER_KEYS)
  })
})
