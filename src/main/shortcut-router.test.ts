// 快捷键路由(./shortcut-router.ts)里**只有真跑一遍才看得出来**的那几件事。
//
// 查表那半边(谁解析到谁、前缀树长什么样)归 shared/keymap.test.ts 和 shared/leader.test.ts;
// 这儿守的是「解析到了,然后呢」—— 发不发得出去,只有把真的 routeShortcut 和一扇假窗接起来
// 才看得见。两条失效都没有任何报错:
//   ① 提示面板少列一行 —— 盲按有效,面板上却没有它;
//   ② M-x 列得出来、按了回车什么都不发生。

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import { CH } from '../shared/api/channels'
import { layersOf, numberedCommand, readsMinibuffer, refusedCommand, type CommandId } from '../shared/commands'
import type { LeaderPush } from './leader'
import { commandsInStack, isCommandActive, type PressedKeys } from '../shared/keymap'
import { RIGHT_TAB_LAYERS, TABLESS_LAYERS } from '../shared/focus-tabs'
import { CONCRETE_LAYER_IDS, type ConcreteLayerId } from '../shared/layers'
import { DEFAULT_LEADER_KEYS, LEADER_ROOTS, LEADER_TIMEOUT_MS, leaderLevel } from '../shared/leader'
import { aliasLayers, DIRECT_ALIASES, PATH_ALIASES, pickByLayer } from '../shared/key-aliases'
import {
  APP_COMMANDS,
  defaultKeybindings,
  isEmacsEditAction,
  isEmacsKillAction,
  isEmacsPointAction,
  isEmacsUndoAction,
  isIsearchAction,
  type KeybindAction
} from '../shared/store'
import { PANELS } from '../shared/panels'
import { TRANSIENT_ENTRIES } from '../shared/transient'

const h = vi.hoisted(() => ({
  on: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  leaderOn: true,
  /** 用户改过的键,盖在出厂那份上面。 */
  rebound: {} as Partial<Record<KeybindAction, string>>,
  leaderRebound: {} as Record<string, string>,
  /** 拿着焦点的那个页面;`null` = 哪个都不是。 */
  focused: null as unknown,
  toSystem: [] as string[]
}))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  webContents: { getFocusedWebContents: () => h.focused },
  Menu: { sendActionToFirstResponder: (action: string) => void h.toSystem.push(action) },
  ipcMain: {
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => h.on.set(channel, fn),
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => h.on.set(channel, fn)
  }
}))
vi.mock('./menu', () => ({ CLOSE_WINDOW_SIGNATURE: 'meta+alt+w' }))
vi.mock('./store', () => ({
  effectiveKeybindings: () => ({ ...defaultKeybindings('darwin'), ...h.rebound }),
  effectiveLeaderKeys: () => ({ ...DEFAULT_LEADER_KEYS, ...h.leaderRebound }),
  leaderEnabled: () => h.leaderOn
}))

const {
  editFromMenu,
  handleButlerInput,
  handlePreviewInput,
  handleWindowInput,
  notePreviewFocus,
  onWindowBlurOrHide,
  registerShortcutIpc,
  setUiRenderer,
  trackModsFor
} = await import('./shortcut-router')

/** 一扇假窗:记下推给它的每一条。 */
const sent: [channel: string, ...args: unknown[]][] = []
/** 「最近按过的键」那条通道单独收:它每一记都响,混在上面的话每条断言都得先剔它。 */
const pressedLog: PressedKeys[] = []
let zoomLevel = 0
const wc = {
  id: 7,
  isDestroyed: () => false,
  focus: () => {},
  getZoomLevel: () => zoomLevel,
  setZoomLevel: (n: number) => void (zoomLevel = n),
  send: (channel: string, ...args: unknown[]) =>
    void (channel === CH.shortcut.lossage ? pressedLog.push(args[0] as PressedKeys) : sent.push([channel, ...args]))
} as unknown as WebContents

const ipc = (channel: string, ...args: unknown[]): void => void h.on.get(channel)!({ sender: wc }, ...args)
const layers = (...l: ConcreteLayerId[]): void => ipc(CH.shortcut.layers, l)
const mx = (raw: unknown): void => ipc(CH.shortcut.runCommand, raw)
/** 宏放出来的一步。 */
const replay = (raw: unknown): unknown => h.on.get(CH.shortcut.replay)!({ sender: wc }, raw)
/** 录宏录下来的那些。 */
const steps = (): unknown[] => sent.filter(([ch]) => ch === CH.shortcut.macroStep).map((s) => s[1])

const PUNCT_CODE: Record<string, string> = {
  '/': 'Slash',
  '\\': 'Backslash',
  ';': 'Semicolon',
  '-': 'Minus',
  '=': 'Equal',
  ',': 'Comma',
  '[': 'BracketLeft',
  ']': 'BracketRight'
}

/** 按一记。`code` 是 alt / shift 按着时签名的来源;`into` 是焦点所在的那个 view,默认主窗口。 */
function press(
  sig: string,
  into = (input: Electron.Input): boolean => handleWindowInput(input, wc),
  held = false
): boolean {
  const parts = sig.split('+')
  const key = parts.pop()!
  return into({
    type: 'keyDown',
    key,
    code: /^[a-z]$/.test(key)
      ? `Key${key.toUpperCase()}`
      : /^\d$/.test(key)
        ? `Digit${key}`
        : (PUNCT_CODE[key] ?? ''),
    isAutoRepeat: held,
    meta: parts.includes('meta'),
    control: parts.includes('ctrl'),
    alt: parts.includes('alt'),
    shift: parts.includes('shift')
  } as Electron.Input)
}

const lastPush = (): LeaderPush | null =>
  sent.filter(([ch]) => ch === CH.shortcut.leader).at(-1)?.[1] as LeaderPush | null

beforeEach(() => {
  registerShortcutIpc()
  setUiRenderer(wc)
  layers('global')
  h.leaderOn = true
  h.rebound = {}
  h.leaderRebound = {}
  zoomLevel = 0
  sent.length = 0
  pressedLog.length = 0
  onPlatform('darwin') // 键位表用的也是 mac 那一份
})
afterEach(() => onWindowBlurOrHide(wc))
const realPlatform = process.platform
const onPlatform = (p: NodeJS.Platform): void => void Object.defineProperty(process, 'platform', { value: p, configurable: true })
afterAll(() => onPlatform(realPlatform))

// ── ① 提示面板 ──────────────────────────────────────────────────────────────

describe('★ 提示面板列全当前前缀下的每一个键', () => {
  /** 默认前缀表里走得到的每一层:从根起步,逐组下钻。 */
  function levels(from: readonly string[]): (readonly string[])[] {
    const groups = leaderLevel(from, DEFAULT_LEADER_KEYS).filter((n) => n.kind === 'group')
    return [from, ...groups.flatMap((g) => levels([...from, g.key]))]
  }
  /** 按层隐藏的不算漏:「新建文件」、⌥M x 那组改字的,此刻(只有全局层)按不动,列出来才是撒谎。 */
  const usable = (path: readonly string[]): string[] =>
    leaderLevel(path, DEFAULT_LEADER_KEYS)
      .filter((n) => (n.kind === 'group' ? usable([...path, n.key]).length > 0 : pickByLayer(n.candidates, ['global']) !== null))
      .map((n) => n.key)
  const roots = [
    { name: '⌥M', enter: 'alt+m', path: [] as string[] },
    ...LEADER_ROOTS.map((r) => ({ name: r.sig, enter: r.sig, path: [r.sig] }))
  ]

  for (const root of roots) {
    it(`${root.name} 底下每一层,推出去的键 = 前缀表那一层该有的`, () => {
      let keys = 0
      for (const path of levels(root.path)) {
        press(root.enter)
        for (const step of path.slice(root.path.length)) press(step)
        const want = usable(path)
        expect(lastPush()?.next.map((n) => n.key), `「${path.join(' ')}」这一层`).toEqual(want)
        keys += want.length
        onWindowBlurOrHide(wc)
      }
      expect(keys, '一个键都没核对到,上面那条断言是空的').toBeGreaterThan(0)
    })
  }

  it('⌥M h 列着 k(按一记键问它是什么),⌥M k 列着 s(录宏)', () => {
    press('alt+m')
    press('h')
    expect(lastPush()?.next).toContainEqual({ kind: 'action', key: 'k', action: 'describe-key' })
    press('escape')
    press('alt+m')
    press('k')
    expect(lastPush()?.next).toContainEqual({ kind: 'action', key: 's', action: 'macro-record' })
  })
})

// ── ② M-x ───────────────────────────────────────────────────────────────────

/** 不列进 M-x 的(见 helm-sources.ts):面板一关它就没有东西可撤了。 */
const NOT_IN_MX: readonly CommandId[] = ['cancel']

describe('★ M-x 选中的每一条都真的发出点什么', () => {
  // 逐层来:命令在哪些层列得出来各不相同,只测全局层就漏掉了输入框、草稿纸那几条。
  // 底栏那层不测:它开着时 M-x 自己就开不出来(READS_MINIBUFFER_ACTIONS)。
  for (const layer of CONCRETE_LAYER_IDS.filter((l) => l !== 'minibuffer')) {
    it(`从「${layer}」这一层叫出来`, () => {
      layers(layer)
      // 助理那一层的「发送」「停下回答」投给它自己那一页 —— 那一页这里也由这扇假窗顶着。
      if (layer === 'butler') press('shift', (input) => handleButlerInput(input, wc))
      const silent: string[] = []
      for (const c of commandsInStack([layer])) {
        if (NOT_IN_MX.includes(c.id)) continue
        sent.length = 0
        mx(c.id)
        const [first] = sent
        if (!first || first[1] === refusedCommand(c.id)) silent.push(c.id)
        // 录宏是个开关,复位 —— 不然后面每一条都多发一趟记账,「发出过东西」就成了假的。
        if (c.id === 'macro-record' || c.id === 'macro-start') mx('macro-end')
        onWindowBlurOrHide(wc)
      }
      expect(silent, '选中之后什么都没发生').toEqual([])
    })
  }

  it('两条自己处理的命令照常进入各自的态', () => {
    mx('describe-key')
    expect(sent).toContainEqual([CH.shortcut.describeArm, []])
    press('meta+w') // 答掉那一问,别带进下一条用例
    mx('macro-record')
    expect(sent).toContainEqual([CH.shortcut.macroRecord, true])
    mx('macro-record')
    expect(sent).toContainEqual([CH.shortcut.macroRecord, false])
  })

  it('从 M-x 开始录宏之后,后面的命令真的记得下来;重放出来的不记', () => {
    mx('macro-record')
    sent.length = 0
    mx('close-tab')
    expect(replay('new-tab')).toBe('sent')
    mx('git-push')
    mx('macro-record')
    expect(steps()).toEqual(['close-tab', 'git-push'])
  })

  it('下一个 / 上一个项目:挑一步就提交,不进按住 ⌘ 的预览', () => {
    mx('toggle-workspace')
    expect(sent).toEqual([
      [CH.shortcut.projectSwitch, { kind: 'step', delta: 1 }],
      [CH.shortcut.projectSwitch, { kind: 'commit' }]
    ])
    sent.length = 0
    mx('cycle-project-back')
    expect(sent).toEqual([
      [CH.shortcut.projectSwitch, { kind: 'step', delta: -1 }],
      [CH.shortcut.projectSwitch, { kind: 'commit' }]
    ])
  })

  it('没有通道的那几条交给渲染层就地执行', () => {
    layers('composer')
    for (const id of ['send', 'cycle-mode', 'insert-newline', 'composer-history-prev']) mx(id)
    layers('scratch')
    for (const id of ['scratch-save-junk', 'scratch-tools', 'scratch-fullscreen', 'scratch-eval']) mx(id)
    expect(sent.map((s) => s.slice(0, 2))).toEqual(
      ['send', 'cycle-mode', 'insert-newline', 'composer-history-prev', 'scratch-save-junk', 'scratch-tools', 'scratch-fullscreen', 'scratch-eval'].map(
        (id) => [CH.shortcut.localCommand, id]
      )
    )
  })

  it('编号那一族:没给数字就让渲染层问一句,给了数字就直接切', () => {
    mx('select-tab')
    expect(sent).toEqual([[CH.shortcut.localCommand, 'select-tab']])
    sent.length = 0
    mx(numberedCommand('select-tab', 3))
    mx(numberedCommand('select-project', 12))
    expect(sent).toEqual([
      [CH.shortcut.selectTab, 3],
      [CH.shortcut.selectProject, 12]
    ])
  })

  it('「前缀键」这一条 = 按了一下 ⌥M', () => {
    mx('leader')
    expect(lastPush()?.path).toEqual([])
    expect(lastPush()?.next.length).toBeGreaterThan(5)
  })
})

describe('★ 执行不了时要说出来,不能静默', () => {
  it('层不对 / 底栏正问着话 / 前缀键关着 / 压根没有这条命令', () => {
    layers('chat')
    mx('save-file') // 只在编辑器那几层
    layers('global', 'minibuffer')
    mx('quick-open') // 它自己也要问一句,而底栏正开着
    layers('global')
    h.leaderOn = false
    mx('leader')
    mx('no-such-command')
    expect(sent).toEqual(
      ['save-file', 'quick-open', 'leader', 'no-such-command'].map((id) => [
        CH.shortcut.localCommand,
        refusedCommand(id)
      ])
    )
  })

  it('底栏开着时盲按 ⌥M p f:那一记吞掉,但要说一声', () => {
    layers('global', 'minibuffer')
    press('alt+m')
    press('p')
    expect(press('f')).toBe(true)
    expect(sent).toContainEqual([CH.shortcut.localCommand, refusedCommand('quick-open')])
  })
})

// ── ③ 前缀按到一半 ───────────────────────────────────────────────────────────

/** 这一串按完之后推给渲染层的「没有绑定」(签名串),没推就是空数组。 */
const undefinedKeys = (): unknown[] =>
  sent.filter(([ch]) => ch === CH.shortcut.leaderUndefined).map((s) => s[1])
/** 除了等待态自己那几条,还发出去过什么 —— 用来断言「只退了前缀,别的什么都没做」。 */
const others = (): unknown[] =>
  sent.filter(([ch]) => ![CH.shortcut.leader, CH.shortcut.modsFamily].includes(ch as never))

describe('★ 前缀按到一半的取消键', () => {
  for (const root of ['alt+m', 'ctrl+x']) {
    it(`${root} 之后按 ⌃G:只退前缀,这一记到不了外面那层`, () => {
      press(root)
      expect(lastPush()).not.toBeNull()
      expect(press('ctrl+g'), '放行的话它会接着去关底下的浮层 / 设置页').toBe(true)
      expect(lastPush()).toBeNull()
      expect(others()).toEqual([])
    })
  }

  it('取消键改过就认改过的那一记,⌃G 退回成一记没绑的键', () => {
    h.rebound = { cancel: 'ctrl+\\' }
    press('alt+m')
    expect(press('ctrl+\\')).toBe(true)
    expect(others()).toEqual([])
    press('alt+m')
    expect(press('ctrl+g')).toBe(true)
    expect(undefinedKeys()).toEqual(['alt+m ctrl+g'])
  })
})

describe('★ 前缀后面按了没绑的键', () => {
  it('⌃X ⌃K:吞掉、退出、把整串报给底栏 —— 不许退化成单独一记 ⌃K 去剪行', () => {
    layers('global', 'composer')
    press('ctrl+x')
    expect(press('ctrl+k')).toBe(true)
    expect(lastPush()).toBeNull()
    expect(others()).toEqual([[CH.shortcut.leaderUndefined, 'ctrl+x ctrl+k']])
  })

  it('走深一层再按错,报的也是完整的一串;裸字母同一个待遇', () => {
    press('alt+m')
    press('p')
    press('alt+q')
    press('alt+m')
    press('shift+q')
    expect(undefinedKeys()).toEqual(['alt+m p alt+q', 'alt+m shift+q'])
  })

  it('⌘ 组合照旧放行:⌥M 之后反手 ⌘W 仍然关标签,不报错', () => {
    press('alt+m')
    expect(press('meta+w')).toBe(true)
    expect(lastPush()).toBeNull()
    expect(others()).toEqual([[CH.shortcut.closeTab]])
  })
})

describe('★ ⌃H / ? 把这一层底下的命令全摊开', () => {
  it('列的是整棵子树、键是一整串,等待态还在', () => {
    press('alt+m')
    press('p')
    expect(press('ctrl+h')).toBe(true)
    const full = lastPush()
    expect(full?.full).toBe(true)
    expect(full?.path).toEqual(['p'])
    // 分母:p 底下的每一条(主路径和附加路径),此刻(只有全局层)按得动的都得在。
    const want = [
      ...Object.entries(DEFAULT_LEADER_KEYS).map(([a, path]) => ({ a: a as KeybindAction, path })),
      ...PATH_ALIASES.filter((x) => !x.layers).map((x) => ({ a: x.action, path: x.path }))
    ]
      .filter(({ a, path }) => path.startsWith('p ') && isCommandActive(a, ['global']))
      .map(({ path }) => path.slice(2))
    expect(want.length).toBeGreaterThan(5)
    expect(full?.next.map((n) => n.key).sort()).toEqual(want.sort())
    // 摊开之后接着按,还是从 p 这一层走。
    press('f')
    expect(others()).toEqual([[CH.shortcut.quickOpen]])
  })

  it('★ 摊开之后 ⌃N / ⌃P 翻页:还在这一层,不当成没绑的键退出去', () => {
    press('alt+m')
    press('p')
    press('ctrl+h')
    expect(press('ctrl+n')).toBe(true)
    expect(press('pagedown')).toBe(true)
    expect(press('ctrl+p')).toBe(true)
    expect(lastPush()).toMatchObject({ path: ['p'], full: true, page: 1 })
    press('f')
    expect(others()).toEqual([[CH.shortcut.quickOpen]])
  })

  it('从根上摊开:嵌在组里的也在,组本身不占行', () => {
    press('alt+m')
    press('ctrl+h')
    const next = lastPush()?.next ?? []
    expect(next.every((n) => n.kind === 'action')).toBe(true)
    expect(next).toContainEqual({ kind: 'action', key: 'p f', action: 'quick-open' })
  })
})

// ── ③b 同一串键按层取命令、一条命令好几个键(shared/key-aliases.ts) ──────────

/** 从唤醒键起按一整串。`num` 按成 3。 */
function pressPath(path: string): void {
  const steps = path.split(' ')
  for (const s of LEADER_ROOTS.some((r) => r.sig === steps[0]) ? steps : ['alt+m', ...steps]) press(s === 'num' ? '3' : s)
}
/** 这一串按完,命令真的发出去了吗(拒绝和「没有绑定」都不算)。 */
const dispatched = (): boolean =>
  others().some((m) => {
    const [ch, arg] = m as [string, unknown]
    return ch !== CH.shortcut.leaderUndefined && !(ch === CH.shortcut.localCommand && String(arg).startsWith('!'))
  })

describe('★ 出厂的每一条前缀路径都发得出去', () => {
  // 前缀根在让开的那几层里归别人(终端里归终端,magit 交回来的那几串另有用例),底栏开着时要问话的命令不发。
  const applies = (id: KeybindAction, path: string, l: ConcreteLayerId): boolean =>
    !LEADER_ROOTS.some((r) => path.startsWith(`${r.sig} `) && r.yieldTo.includes(l)) && !(l === 'minibuffer' && readsMinibuffer(id))

  for (const [id, path] of Object.entries(DEFAULT_LEADER_KEYS) as [KeybindAction, string][]) {
    if (!path) continue
    it(`${path} → ${id}`, () => {
      const ok = CONCRETE_LAYER_IDS.filter((l) => {
        sent.length = 0
        layers('global', l)
        pressPath(path)
        // 只为进连按态的那几条自己什么都不发,进得去就算。
        const fired = id in TRANSIENT_ENTRIES ? !!lastPush()?.stay : dispatched()
        // 两条开关 / 待命复位,别带进下一层。
        if (id === 'macro-record' || id === 'macro-start') mx('macro-end')
        if (id === 'describe-key' || id === 'describe-key-briefly') press('meta+w')
        onWindowBlurOrHide(wc)
        return fired
      })
      expect(ok.length, '在哪一层都发不出去').toBeGreaterThan(0)
      if (!layersOf(id).includes('global') && id !== 'save-file') return
      expect(ok, '全局命令该在每一层都发得出去').toEqual(CONCRETE_LAYER_IDS.filter((l) => applies(id, path, l)))
    })
  }
})

describe('★ 出厂的每一条附加路径也都发得出去', () => {
  for (const al of PATH_ALIASES) {
    it(`${al.path} → ${al.action}`, () => {
      layers('global', aliasLayers(al)[0]!)
      pressPath(al.path)
      expect(al.stay || al.action in TRANSIENT_ENTRIES ? !!lastPush()?.stay || dispatched() : dispatched()).toBe(true)
      onWindowBlurOrHide(wc)
    })
  }
})

describe('★ ⌥M g s 与 ⌥M g S', () => {
  it('只差一记 Shift,送过去的是两条不同的命令', () => {
    pressPath('g s')
    pressPath('g shift+s')
    expect(others()).toEqual([
      [CH.shortcut.gitCommand, 'git-stage'],
      [CH.shortcut.gitCommand, 'git-stage-files']
    ])
  })

  it('底栏正问着话时按 g S:不再开一个问话框,说一句', () => {
    layers('global', 'minibuffer')
    pressPath('g shift+s')
    expect(others()).toEqual([[CH.shortcut.localCommand, refusedCommand('git-stage-files')]])
  })
})

describe('★ 换块那一族(WINDOW_COMMANDS)与落点在 App 手里的那一族(APP_COMMANDS)', () => {
  it('各走一条通道,后面都带着按键那一刻最里面那一层', () => {
    layers('global', 'editor')
    pressPath('f y y')
    pressPath('w d')
    layers('global', 'terminal')
    pressPath('f y shift+y')
    expect(others()).toEqual([
      [CH.shortcut.appCommand, 'copy-path', 'editor'],
      [CH.shortcut.windowCommand, 'close-panel', 'editor'],
      [CH.shortcut.appCommand, 'copy-path-relative', 'terminal']
    ])
  })

  it('每一条都有键(前缀路径或者直接键)、都发得出去(漏接一条 = 按了没反应)', () => {
    const direct = defaultKeybindings('darwin')
    for (const c of APP_COMMANDS) {
      sent.length = 0
      const path = DEFAULT_LEADER_KEYS[c]
      if (path) pressPath(path)
      else press(direct[c])
      expect(others(), c).toEqual([[CH.shortcut.appCommand, c, 'global']])
    }
  })

  it('⌥M 1–9 第几块面板;* 是带着词的项目搜索', () => {
    pressPath('2')
    pressPath('shift+8')
    expect(others()).toEqual([
      [CH.shortcut.selectPanel, 2],
      [CH.shortcut.helmCommand, 'helm-ag-at-point']
    ])
  })
})

describe('★ 同一串键按所在的层取命令', () => {
  it('⌃X K:右半边关右侧标签,待办收起整块,别处关对话标签 —— 面板上列的就是会执行的那条', () => {
    for (const [l, id, out] of [
      ['composer', 'close-tab', [CH.shortcut.closeTab]],
      ['tasks', 'close-panel', [CH.shortcut.windowCommand, 'close-panel', 'tasks']],
      ['editor', 'close-right-tab', [CH.shortcut.rightTabCommand, 'close-right-tab']],
      ['right', 'close-right-tab', [CH.shortcut.rightTabCommand, 'close-right-tab']]
    ] as const) {
      sent.length = 0
      layers('global', l)
      press('ctrl+x')
      expect(lastPush()?.next, l).toContainEqual({ kind: 'action', key: 'k', action: id })
      expect(lastPush()?.next.filter((n) => n.key === 'k'), `${l}:同一格列了两条`).toHaveLength(1)
      expect(press('k'), l).toBe(true)
      expect(others()[0], l).toEqual(out)
    }
  })

  it('换块 / 收起 / 占满 / 打开右侧:带上按键那一刻在哪一层', () => {
    for (const [key, id] of [['o', 'other-panel'], ['0', 'close-panel'], ['1', 'toggle-maximize'], ['3', 'open-right-panel']] as const) {
      sent.length = 0
      layers('global', 'filetree')
      pressPath(`ctrl+x ${key}`)
      expect(others(), key).toEqual([[CH.shortcut.windowCommand, id, 'filetree']])
    }
  })

  it('回上一块、往四个方向走:方向键和 h j k 是同一条,都带着按键那一刻在哪一层', () => {
    for (const [path, id] of [
      ['w tab', 'last-panel'],
      ['w arrowleft', 'panel-left'],
      ['w h', 'panel-left'],
      ['w j', 'panel-down'],
      ['w arrowup', 'panel-up'],
      ['w arrowright', 'panel-right']
    ] as const) {
      sent.length = 0
      layers('global', 'preview')
      pressPath(path)
      expect(others(), path).toEqual([[CH.shortcut.windowCommand, id, 'preview']])
    }
  })

  it('⌥M 0 去文件树;最近打开的、搜开着的、搜这个目录走 helm 那条通道', () => {
    for (const [path, out] of [
      ['0', [CH.shortcut.focusEditor]],
      ['p r', [CH.shortcut.helmCommand, 'recent-files']],
      ['s b', [CH.shortcut.helmCommand, 'search-open-files']],
      ['s d', [CH.shortcut.helmCommand, 'search-dir']]
    ] as const) {
      sent.length = 0
      layers('global', 'composer')
      pressPath(path)
      expect(others(), path).toEqual([out])
    }
  })

  it('另存为 / 文件历史:人在哪儿都发得出去', () => {
    for (const [path, id] of [['ctrl+x ctrl+w', 'write-file'], ['ctrl+x v l', 'file-history']] as const) {
      sent.length = 0
      layers('global', 'composer')
      pressPath(path)
      expect(others(), path).toEqual([[CH.shortcut.fileCommand, id]])
    }
  })

  it('⌃X ⌃S:草稿纸里存草稿(渲染层就地执行),别处存文件', () => {
    layers('global', 'scratch')
    pressPath('ctrl+x ctrl+s')
    layers('global', 'tasks')
    pressPath('ctrl+x ctrl+s')
    expect(others()).toEqual([[CH.shortcut.localCommand, 'scratch-save-junk'], [CH.shortcut.saveFile]])
  })

  it('绑着但这儿用不上:吞掉、退出、说在哪儿能用,不说「没有绑定」', () => {
    layers('global', 'tasks')
    press('alt+m')
    press('f')
    expect(lastPush()?.next.map((n) => n.key), '用不上的不列').not.toContain('n')
    expect(press('n')).toBe(true)
    expect(lastPush()).toBeNull()
    expect(others()).toEqual([[CH.shortcut.localCommand, refusedCommand('new-file')]])
  })

  it('一组里此刻一条都按不动:组也不列', () => {
    h.leaderRebound = { 'new-file': 'q n' }
    press('alt+m')
    expect(lastPush()?.next.map((n) => n.key)).not.toContain('q')
    press('escape')
    layers('global', 'editor')
    press('alt+m')
    expect(lastPush()?.next).toContainEqual({ kind: 'group', key: 'q', name: 'q' })
  })

  it('用户把 ⌃X K 录给了别的:在哪一层都是他那条', () => {
    h.leaderRebound = { 'toggle-butler': 'ctrl+x k' }
    for (const l of ['composer', 'editor'] as const) {
      sent.length = 0
      layers('global', l)
      press('ctrl+x')
      expect(lastPush()?.next.find((n) => n.key === 'k')).toMatchObject({ action: 'toggle-butler' })
      press('k')
      expect(others(), l).toHaveLength(1)
      expect(others()[0], l).not.toEqual([CH.shortcut.closeTab])
      expect(others()[0], l).not.toEqual([CH.shortcut.rightTabCommand, 'close-right-tab'])
    }
  })
})

// 网页预览和秘书各是一个 view。前缀键一按,焦点就被抢回主窗口(面板才看得见),所以**后面那一记是从
// 主窗口送来的** —— 主窗口报的层是它自己上次停在哪儿,和人在哪儿按的 ⌃X 没有关系。
describe('★ 在别的 view 里按的前缀键,后面几记按起手那处取命令', () => {
  beforeEach(() => layers('global', 'composer'))

  it('网页预览里 ⌃X K:关右侧标签,和面板上列的是同一条', () => {
    expect(press('ctrl+x', handlePreviewInput)).toBe(true)
    expect(lastPush()?.next).toContainEqual({ kind: 'action', key: 'k', action: 'close-right-tab' })
    expect(press('k')).toBe(true)
    expect(others()).toEqual([[CH.shortcut.rightTabCommand, 'close-right-tab']])
  })

  it('网页预览里 ⌃X O:报的是预览,不是主窗口上次停的那处', () => {
    press('ctrl+x', handlePreviewInput)
    expect(press('o')).toBe(true)
    expect(others()).toEqual([[CH.shortcut.windowCommand, 'other-panel', 'preview']])
  })

  it('⌥M b s 说得出人在不在主窗口里:从预览、助理按来的,主窗口停着的焦点不算', () => {
    const butler = { ...wc, id: 8 } as unknown as WebContents
    h.on.get(CH.shortcut.layers)!({ sender: butler }, ['global'])
    layers('global', 'scratch')
    for (const [into, away] of [
      [undefined, false],
      [handlePreviewInput, true],
      [(input: Electron.Input) => handleButlerInput(input, butler), true]
    ] as const) {
      sent.length = 0
      press('alt+m', into)
      press('b')
      press('s')
      expect(others()).toEqual([[CH.shortcut.toggleScratch, away]])
    }
  })

  it('退一层、全摊开也还是那一处的表', () => {
    h.leaderRebound = { 'find-in-page': 'q f' }
    press('ctrl+x', handlePreviewInput)
    press('shift+/')
    expect(lastPush()?.next).toContainEqual({ kind: 'action', key: 'k', action: 'close-right-tab' })
    press('escape')
    sent.length = 0
    press('alt+m', handlePreviewInput)
    press('q')
    press('f')
    expect(others(), '在预览里起手,搜的就是预览').toEqual([[CH.shortcut.findInPage, 'preview']])
  })

  it('秘书里起手:主窗口停在编辑器也不关右侧标签,收的是秘书自己', () => {
    const butler = { ...wc, id: 8 } as unknown as WebContents
    h.on.get(CH.shortcut.layers)!({ sender: butler }, ['global', 'butler'])
    layers('global', 'editor')
    press('ctrl+x', (input) => handleButlerInput(input, butler))
    expect(lastPush()?.next).toContainEqual({ kind: 'action', key: 'k', action: 'close-panel' })
    press('k')
    expect(others()).toEqual([[CH.shortcut.windowCommand, 'close-panel', 'butler']])
  })

  it('不带到下一趟:在主窗口重新起手就按主窗口的层', () => {
    press('ctrl+x', handlePreviewInput)
    press('escape')
    sent.length = 0
    pressPath('ctrl+x k')
    expect(others()).toEqual([[CH.shortcut.closeTab]])
  })
})

describe('★ ⌘1–9 / ⌘W / ⇧⌘T 跟着焦点走', () => {
  const butler = { ...wc, id: 8 } as unknown as WebContents
  const inButler = (input: Electron.Input): boolean => handleButlerInput(input, butler)
  const three = (into?: (input: Electron.Input) => boolean): unknown[] => {
    sent.length = 0
    for (const k of ['meta+2', 'meta+w', 'meta+shift+t']) press(k, into)
    return others()
  }
  const RIGHT = [
    [CH.shortcut.selectRightTab, 2],
    [CH.shortcut.rightTabCommand, 'close-right-tab'],
    [CH.shortcut.rightTabCommand, 'reopen-right-tab']
  ]

  it('对话那一边:选、关、重开的都是对话', () => {
    for (const l of ['composer', 'chat', 'history'] as const) {
      layers('global', l)
      expect(three(), l).toEqual([[CH.shortcut.selectTab, 2], [CH.shortcut.closeTab], [CH.shortcut.reopenTab]])
    }
  })

  it('右侧的每一层:三记都是右侧的', () => {
    for (const l of RIGHT_TAB_LAYERS) {
      layers('global', l)
      expect(three(), l).toEqual(RIGHT)
    }
  })

  it('没有标签的每一块:关 = 收起它,带着是哪一块;选和重开仍是对话', () => {
    for (const l of TABLESS_LAYERS.filter((x) => x !== 'butler')) {
      layers('global', l)
      expect(three(), l).toEqual([
        [CH.shortcut.selectTab, 2],
        [CH.shortcut.windowCommand, 'close-panel', l],
        [CH.shortcut.reopenTab]
      ])
    }
  })

  it('原生网页里按的算右侧,不管主窗口的光标停在哪', () => {
    layers('global', 'composer')
    expect(three(handlePreviewInput)).toEqual(RIGHT)
  })

  it('助理里按的:⌘W 收起助理,光标在它哪一格都一样;主窗口停在编辑器也不碰右侧', () => {
    layers('global', 'editor')
    for (const at of [['global'], ['global', 'butler'], ['global', 'butler', 'composer']] as ConcreteLayerId[][]) {
      h.on.get(CH.shortcut.layers)!({ sender: butler }, at)
      expect(three(inButler), at.join(' › ')).toEqual([
        [CH.shortcut.selectTab, 2],
        [CH.shortcut.windowCommand, 'close-panel', 'butler'],
        [CH.shortcut.reopenTab]
      ])
    }
  })

  it('明确的入口不看焦点:⌥M t …、⌥M v …、⌃⇧W、M-x', () => {
    layers('global', 'editor')
    sent.length = 0
    pressPath('t 2')
    pressPath('t w')
    mx('close-tab')
    expect(others()).toEqual([[CH.shortcut.selectTab, 2], [CH.shortcut.closeTab], [CH.shortcut.closeTab]])
    layers('global', 'composer')
    sent.length = 0
    pressPath('v 2')
    press('ctrl+shift+w')
    expect(others()).toEqual([
      [CH.shortcut.selectRightTab, 2],
      [CH.shortcut.rightTabCommand, 'close-right-tab']
    ])
  })

  it('用户把 ⌘W 换成别的键,新的那一记照样跟着焦点', () => {
    h.rebound = { 'close-tab': 'meta+shift+k' }
    layers('global', 'doc')
    sent.length = 0
    press('meta+shift+k')
    expect(others()).toEqual([[CH.shortcut.rightTabCommand, 'close-right-tab']])
  })

  it('数字那一记不拦(松手还得收得到);从网页里按的先把键盘要回来', () => {
    let focused = 0
    const main = { ...wc, focus: () => void focused++ } as unknown as WebContents
    setUiRenderer(main)
    layers('global', 'editor')
    expect(press('meta+2')).toBe(false)
    expect(focused).toBe(0)
    expect(press('meta+2', handlePreviewInput)).toBe(false)
    expect(focused).toBe(1)
  })

  it('「最近按过的键」记的是真跑了的那条', () => {
    layers('global', 'editor')
    press('meta+2')
    press('meta+w')
    layers('global', 'terminal', 'minibuffer')
    press('meta+w')
    expect(pressedLog.map((p) => p.action)).toEqual(['select-right-tab', 'close-right-tab', 'close-panel'])
  })

  it('键盘进了原生网页:告诉主窗口', () => {
    notePreviewFocus()
    expect(sent).toEqual([[CH.shortcut.previewFocus]])
  })
})

describe('★ 按住修饰键时亮哪一排编号', () => {
  const mods = (sig: string, up = false): Electron.Input =>
    ({
      type: up ? 'keyUp' : 'keyDown',
      key: 'Meta',
      code: 'MetaLeft',
      meta: sig.includes('meta'),
      control: sig.includes('ctrl'),
      alt: sig.includes('alt'),
      shift: false
    }) as Electron.Input
  const lit = (): unknown[] => sent.filter(([ch]) => ch === CH.shortcut.modsFamily).map((s) => s[1])
  const hold = (sig: string): void => void handleWindowInput(mods(sig), wc)
  const release = (): void => void handleWindowInput(mods('', true), wc)

  it('焦点在哪边亮哪边', () => {
    for (const [l, fam] of [['composer', 'chat'], ['editor', 'right'], ['terminal', 'chat']] as const) {
      layers('global', l)
      sent.length = 0
      hold('meta')
      release()
      expect(lit(), l).toEqual([fam, ''])
    }
  })

  it('按住不放时焦点换了边:当场换一排亮', () => {
    layers('global', 'composer')
    hold('meta')
    layers('global', 'editor')
    layers('global', 'doc')
    layers('global', 'composer')
    release()
    layers('global', 'editor')
    expect(lit(), '松手之后焦点再动也不许亮回来').toEqual(['chat', 'right', 'chat', ''])
  })

  it('一记键被接走之后不许再亮:那之后松手收不到了', () => {
    layers('global', 'composer')
    hold('meta')
    expect(press('meta+w')).toBe(true)
    layers('global', 'editor')
    expect(lit()).toEqual(['chat', ''])
  })

  it('原生网页里按住:亮右侧;助理里按住:亮对话', () => {
    layers('global', 'composer')
    trackModsFor(mods('meta'), { id: 99, kind: 'preview' })
    trackModsFor(mods('', true), { id: 99, kind: 'preview' })
    layers('global', 'editor')
    trackModsFor(mods('meta'), { id: 8, kind: 'butler' })
    expect(lit()).toEqual(['right', '', 'chat'])
  })

  it('右侧那排出厂没有自己的键:光按 ⌃ 什么都不亮;绑了就亮', () => {
    layers('global', 'editor')
    hold('ctrl')
    release()
    expect(lit()).toEqual([])
    h.rebound = { 'select-right-tab': 'ctrl+num' }
    layers('global', 'composer')
    hold('ctrl')
    expect(lit()).toEqual(['right'])
  })
})

describe('★ 附加直接键', () => {
  // 渲染层自己接键的命令里,只有走 emacsCommandFor / isearchCommandFor 的那几族认得附加键;
  // 其余(发送、草稿纸那几条)拿主键直接比,写进表里就是一记哑键。
  it('每一条都有人接:主进程发得出去,或者原样放行给认得它的渲染层', () => {
    const RENDERER = [isEmacsPointAction, isEmacsKillAction, isEmacsEditAction, isEmacsUndoAction, isIsearchAction]
    for (const al of DIRECT_ALIASES) {
      for (const l of aliasLayers(al)) {
        sent.length = 0
        layers('global', l)
        const handled = press(al.key)
        if (RENDERER.some((is) => is(al.action))) expect(handled, `${al.key} 在 ${l} 被主进程吞了`).toBe(false)
        else expect(others().length, `${al.key} 在 ${l} 没人接`).toBeGreaterThan(0)
      }
    }
  })
})

describe('★ 键盘宏:录全', () => {
  afterEach(() => mx('macro-end'))

  it('⌘1–9、切面板、前缀 / M-x 切标签都记,编号带着第几个', () => {
    h.rebound = { 'select-right-tab': 'ctrl+num' }
    mx('macro-start')
    press('meta+3')
    layers('global', 'editor') // 焦点到了右侧:同一记说的是右侧那排
    press('meta+2')
    layers('global', 'composer')
    press('meta+alt+b')
    mx('select-tab') // 还不知道第几个 —— 渲染层问完,带着数字再走一遍
    mx(numberedCommand('select-tab', 2))
    mx('new-tab')
    const panel = PANELS.find((p) => defaultKeybindings('darwin')[p.action as KeybindAction] === 'meta+alt+b')!.action
    expect(steps()).toEqual(['select-tab 3', 'select-right-tab 2', panel, 'select-tab 2', 'new-tab'])
  })

  it('「去叫一条命令」的那几下不记:M-x、前缀键、问键、⌃U、只为进连按态的入口', () => {
    mx('macro-start')
    for (const id of ['run-command', 'leader', 'universal-argument', 'digit-argument', 'negative-argument', 'tab-transient', 'zoom-transient'] as const)
      mx(id)
    for (const id of ['describe-key', 'describe-key-briefly'] as const) {
      mx(id)
      press('meta+w')
    }
    expect(steps()).toEqual([])
  })

  it('⌘/ 松手落定才记,走了几格记几步;Esc 取消的、转一圈回到原地的不记', () => {
    const release = (): void => void handleWindowInput({ type: 'keyUp', key: 'Meta', code: 'MetaLeft' } as Electron.Input, wc)
    mx('macro-start')
    press('meta+/')
    press('meta+/')
    expect(steps(), '还在挑').toEqual([])
    release()
    expect(steps()).toEqual(['toggle-workspace', 'toggle-workspace'])
    sent.length = 0
    press('meta+shift+/')
    release()
    expect(steps()).toEqual(['cycle-project-back'])
    sent.length = 0
    press('meta+/')
    press('Escape')
    release()
    press('meta+/')
    press('meta+shift+/')
    release()
    expect(steps()).toEqual([])
  })

  it('渲染层自己执行的都捎得回来:光标、发送、打的字;没在录、有通道的命令混进来的不收', () => {
    ipc(CH.shortcut.localNote, 'next-line')
    expect(steps()).toEqual([])
    mx('macro-start')
    const text = { kind: 'text', text: '你好' }
    for (const note of ['next-line', 'send', text, 'close-tab', 'macro-play', 'nope', null, 3]) ipc(CH.shortcut.localNote, note)
    expect(steps().filter(Boolean)).toEqual(['next-line', 'send', text])
  })

  it('重放带着数字的那一步,落到同一个编号上', () => {
    expect(replay('select-tab 3')).toBe('sent')
    expect(others()).toEqual([[CH.shortcut.selectTab, 3]])
  })
})

describe('★ 键盘宏:F3 F4、⌃X ( 与 ⌃X )', () => {
  const rec = (on: boolean): unknown[] => [CH.shortcut.macroRecord, on]
  const say = (id: KeybindAction): unknown[] => [CH.shortcut.macroCommand, id]
  afterEach(() => mx('macro-end'))

  for (const [start, end, by] of [
    ['f3', 'f4', press],
    ['ctrl+x shift+9', 'ctrl+x shift+0', pressPath]
  ] as const) {
    it(`${start} 开始、${end} 结束;录着又按开始只说一句,录好的不丢`, () => {
      by(start)
      by(start)
      by(end)
      expect(others()).toEqual([rec(true), say('macro-start'), rec(false)])
    })
  }

  it('没在录:⌃X ) 只说一句,F4 是重放', () => {
    pressPath('ctrl+x shift+0')
    press('f4')
    expect(others()).toEqual([say('macro-end'), say('macro-play')])
  })

  it('录到一半按 ⌃X e:先收住再放', () => {
    press('f3')
    sent.length = 0
    pressPath('ctrl+x e')
    expect(others()).toEqual([rec(false), say('macro-play')])
  })

  it('录到一半放存过的宏也先收住 —— 里头的步子一条都记不进来,接着录就少一截', () => {
    press('f3')
    sent.length = 0
    mx('macro-play-saved')
    expect(others()).toEqual([rec(false), say('macro-play-saved')])
  })

  it('终端里 F3 F4 归里面的程序(htop、mc 都有自己的用处)', () => {
    layers('global', 'terminal')
    expect([press('f3'), press('f4')]).toEqual([false, false])
    expect(others()).toEqual([])
  })
})

describe('★ 键盘宏:经附加键按到的命令录得进、放得出', () => {
  it('记的是命令不是键 —— 同一串 ⌃X K 在哪儿录的就是哪一条', () => {
    mx('macro-record')
    sent.length = 0
    layers('global', 'editor')
    pressPath('ctrl+x k')
    layers('global', 'chat')
    pressPath('ctrl+x k')
    pressPath('ctrl+x ctrl+s')
    layers('global', 'scratch')
    pressPath('ctrl+x ctrl+s')
    // ⌃⇧- 由渲染层就地执行,做完了自己报一声。
    ipc(CH.shortcut.localNote, 'undo')
    const got = steps()
    mx('macro-record')
    expect(got).toEqual(['close-right-tab', 'close-tab', 'save-file', 'scratch-save-junk', 'undo'])
  })

  it.each([
    ['tasks', 'next-line'], // 列表自己走的行
    ['composer', 'page-down'], // 翻屏处处能按
    ['git', 'kill-line'] // 提交信息框里打的字
  ] as const)('%s 里录下的 %s:做不做得成由渲染层说,不拿命令的层挡', (l, id) => {
    layers('global', l)
    expect(replay(id)).toBe('local')
  })

  it('终端里照旧挡:替人按的那一记会原样喂给 shell', () => {
    layers('global', 'terminal')
    expect([replay('page-down'), replay('yank'), replay('terminal-copy-mode')]).toEqual(['refused', 'refused', 'local'])
  })

  it('在对话里录下的 ⌃X ⌃S,在对话里放得出来;手动从 M-x 选仍按命令自己的层', () => {
    layers('global', 'chat')
    expect(replay('save-file')).toBe('sent')
    expect(others()).toEqual([[CH.shortcut.saveFile]])
    sent.length = 0
    mx('save-file')
    expect(others()).toEqual([[CH.shortcut.localCommand, refusedCommand('save-file')]])
    sent.length = 0
    expect(replay('new-file'), '别的命令没有这份宽限').toBe('refused')
    expect(others(), '没成的那句由放宏的那头说,主进程不插嘴').toEqual([])
  })
})

// ── ③c 连按态(shared/transient.ts)、⌃X z、调大小 ─────────────────────────────

/** 渲染层就地执行的命令是经这条通道请它做的。 */
const local = (id: KeybindAction): unknown[] => [CH.shortcut.localCommand, id]
const again = (id: string): unknown[] => [CH.shortcut.repeat, id]
/** 清掉「上一条命令」:在网页预览里打一个字。 */
const type = (key = 'x'): void => void press(key, handlePreviewInput)

describe('★ 连按态', () => {
  const stay = (): string | undefined => lastPush()?.stay

  it('⌥M t . 进去什么都不做,接着 ] [ 数字 d 一直切,面板一直在', () => {
    pressPath('t .')
    expect(others()).toEqual([])
    expect(stay()).toBe('对话标签')
    for (const k of [']', 'p', '3', 'd']) expect(press(k), k).toBe(true)
    expect(others()).toEqual([
      [CH.shortcut.stepTab, 'next-tab'],
      [CH.shortcut.stepTab, 'prev-tab'],
      [CH.shortcut.selectTab, 3],
      [CH.shortcut.closeTab]
    ])
    expect(stay()).toBe('对话标签')
    expect(sent.filter(([ch, v]) => ch === CH.shortcut.leader && v === null), '中途推过一次退出').toEqual([])
  })

  it('不认的键:退出,那一记照常执行;字原样落进输入框', () => {
    pressPath('t .')
    expect(press('meta+t')).toBe(true)
    expect(lastPush()).toBeNull()
    expect(others()).toEqual([[CH.shortcut.newTab]])
    pressPath('t .')
    expect(press('x'), '打的字不许吞').toBe(false)
    expect(lastPush()).toBeNull()
  })

  it('⌃G、Esc、q、失焦、渲染层来说一声:都退出,只退出', () => {
    for (const out of ['ctrl+g', 'escape', 'q']) {
      pressPath('t .')
      expect(press(out), out).toBe(true)
      expect(lastPush(), out).toBeNull()
    }
    for (const leave of [() => onWindowBlurOrHide(wc), () => ipc(CH.shortcut.leaderCancel)]) {
      pressPath('t .')
      leave()
      expect(lastPush()).toBeNull()
      expect(press(']'), '退出之后 ] 是一个字').toBe(false)
    }
    expect(others()).toEqual([])
  })

  it('★ 改字的态:命令照发给渲染层,它做不成就收掉自己的态,别人的态不归它收', () => {
    layers('global', 'composer')
    pressPath('x tab')
    expect([stay(), others()]).toEqual(['挪缩进', [local('indent-rigidly')]])
    expect(press('arrowright')).toBe(true)
    expect(others()).toEqual([local('indent-rigidly'), local('indent-rigidly-right')])
    ipc(CH.shortcut.leaderCancel, true)
    expect(lastPush()).toBeNull()
    pressPath('t .')
    ipc(CH.shortcut.leaderCancel, true)
    expect(stay()).toBe('对话标签')
  })

  it('入口从 M-x 选中也一样进', () => {
    mx('zoom-transient')
    expect(stay()).toBe('界面缩放')
    press('shift+=')
    expect(others()).toEqual([[CH.shortcut.zoomed, 110]])
  })

  it('面板上列的就是认的那几个键', () => {
    pressPath('w ]')
    expect(lastPush()?.next).toEqual([
      { kind: 'action', key: ']', action: 'pane-wider' },
      { kind: 'action', key: '[', action: 'pane-narrower' },
      { kind: 'action', key: 'shift+]', action: 'pane-taller' },
      { kind: 'action', key: 'shift+[', action: 'pane-shorter' }
    ])
  })

  it('⌃X e e 接着放宏;⌥M k k 放完就退', () => {
    pressPath('ctrl+x e')
    press('e')
    expect(others()).toEqual([
      [CH.shortcut.macroCommand, 'macro-play'],
      [CH.shortcut.macroCommand, 'macro-play']
    ])
    expect(stay()).toBe('重放宏')
    press('escape')
    pressPath('k k')
    expect(lastPush()).toBeNull()
  })

  it('★ 宏的最后一步开出一个要打字的框:退出,打的第一个 e 不许再放一遍', () => {
    for (const top of ['minibuffer', 'helm'] as const) {
      layers('global')
      pressPath('ctrl+x e')
      layers('global', top)
      expect([lastPush(), press('e')], top).toEqual([null, false])
    }
    // 本来就是在底栏里按进来的,不算新冒出来的。
    layers('global', 'minibuffer')
    pressPath('w ]')
    layers('global', 'composer', 'minibuffer')
    expect(stay()).toBe('调宽高')
  })

  it('没人理它 10 秒自己退;每按一记重新算', () => {
    vi.useFakeTimers()
    try {
      pressPath('t .')
      vi.advanceTimersByTime(LEADER_TIMEOUT_MS - 1)
      press(']')
      vi.advanceTimersByTime(LEADER_TIMEOUT_MS - 1)
      expect(stay()).toBe('对话标签')
      vi.advanceTimersByTime(1)
      expect(lastPush()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

// ── ⌥M u 就是 ⌃U ────────────────────────────────────────────────────────────

describe('★ ⌥M u 和 ⌃U 一样', () => {
  beforeEach(() => layers('global', 'composer'))

  it('发给页面的就是那一条,面板当场收掉;后面的数字和命令一个都不拦', () => {
    pressPath('u')
    expect(others()).toEqual([local('universal-argument')])
    expect(lastPush()).toBeNull()
    expect(['5', '-', 'ctrl+n', 'ctrl+f'].map((k) => press(k))).toEqual([false, false, false, false])
  })

  it('数字算它的参数,不算在打字:⌃X z 重复的是后面那条命令', () => {
    press('ctrl+n')
    pressPath('u')
    press('5')
    sent.length = 0
    pressPath('ctrl+x z')
    expect(others()).toEqual([again('next-line'), local('next-line')])
  })

  it('能打字、能走的地方都叫得出来', () => {
    for (const l of ['composer', 'scratch', 'editor', 'chat', 'git', 'tasks'] as const) {
      layers('global', l)
      sent.length = 0
      pressPath('u')
      expect(others(), l).toEqual([local('universal-argument')])
    }
  })
})

describe('★ 这一批编辑键按下去归谁', () => {
  const NEW = ['ctrl+o', 'ctrl+q', 'alt+r', 'ctrl+alt+r', 'ctrl+alt+t', 'ctrl+alt+w']

  it('主进程一个都不拦:渲染层自己接', () => {
    for (const l of ['composer', 'scratch', 'editor', 'chat', 'tasks'] as const) {
      layers('global', l)
      for (const k of NEW) expect(press(k), `${k} @ ${l}`).toBe(false)
    }
    expect(others()).toEqual([])
  })

  it('⌥M x t s / p / e 对调句、段、括号,⌥M ; 注释', () => {
    layers('global', 'editor')
    for (const [path, id] of [
      ['x t s', 'transpose-sentences'],
      ['x t p', 'transpose-paragraphs'],
      ['x t e', 'transpose-sexps'],
      [';', 'comment-line']
    ] as const) {
      sent.length = 0
      pressPath(path)
      expect(others(), path).toEqual([local(id)])
    }
  })
})

describe('★ ⌃X z 重复上一条命令', () => {
  beforeEach(() => layers('global', 'composer'))

  it('渲染层自己做的那些也记得住:⌃K ⌃X z z,之后只按 z', () => {
    expect(press('ctrl+k')).toBe(false)
    pressPath('ctrl+x z')
    press('z')
    expect(others()).toEqual([again('kill-line'), local('kill-line'), again('kill-line'), local('kill-line')])
    expect(lastPush()?.stay).toBe('重复上一条')
  })

  it('★ ⌃U 4 ⌥M x ⇥ 也一直重复得下去:渲染层挪完来收态,收不掉「接着按 z」', () => {
    pressPath('x tab')
    ipc(CH.shortcut.leaderCancel, true)
    sent.length = 0
    pressPath('ctrl+x z')
    ipc(CH.shortcut.leaderCancel, true)
    expect(press('z'), '第二个 z 打进正文了').toBe(true)
    expect(others()).toEqual([again('indent-rigidly'), local('indent-rigidly'), again('indent-rigidly'), local('indent-rigidly')])
    expect(lastPush()?.stay).toBe('重复上一条')
  })

  it('直接键按的、从前缀键按的、从 M-x 选的,都算上一条', () => {
    const ways: [KeybindAction, () => void][] = [
      ['next-tab', () => void press(defaultKeybindings('darwin')['next-tab'])],
      ['reopen-tab', () => pressPath('t u')],
      ['jump-back', () => mx('jump-back')]
    ]
    for (const [id, run] of ways) {
      sent.length = 0
      run()
      const once = others()
      expect(once, id).toHaveLength(1)
      sent.length = 0
      pressPath('ctrl+x z')
      expect(others(), id).toEqual([again(id), ...once])
      press('escape')
    }
  })

  it('★ 推送、关标签不重复:只说一声,也不停在「接着按 z」里', () => {
    for (const [path, id] of [['g p', 'git-push'], ['t w', 'close-tab']] as const) {
      pressPath(path)
      sent.length = 0
      pressPath('ctrl+x z')
      expect(others(), id).toEqual([again(id)])
      expect(lastPush(), id).toBeNull()
    }
  })

  it('打字不是命令;⌃U 和它后面的数字、单按修饰键、底栏里按的键都不算', () => {
    type()
    pressPath('ctrl+x z')
    expect(others()).toEqual([again('')])
    expect(lastPush()).toBeNull()

    press('ctrl+n')
    press('ctrl+u')
    press('4')
    press('shift+Shift')
    layers('global', 'composer', 'minibuffer')
    press('x')
    layers('global', 'composer')
    sent.length = 0
    pressPath('ctrl+x z')
    expect(others()).toEqual([again('next-line'), local('next-line')])
    press('escape')

    // 没有 ⌃U 打头的数字就是在打字。
    press('ctrl+n')
    press('4')
    sent.length = 0
    pressPath('ctrl+x z')
    expect(others()).toEqual([again('')])
  })

  // ⌃Q 打了头一位数字,页面就把快捷键还回来(quoted-insert.ts),后面几位和收尾的 ⏎ 都到得了这儿。
  it('★ ⌃Q 的编码是它的一部分,不是在打字;插完再打的字才是', () => {
    const again1 = (): unknown => {
      sent.length = 0
      pressPath('ctrl+x z')
      const got = others()
      press('escape')
      return got
    }
    const quoted = [again('quoted-insert'), local('quoted-insert')]
    const quote = (...rest: string[]): void => {
      press('ctrl+q')
      ipc(CH.shortcut.capture, true)
      press(rest[0])
      ipc(CH.shortcut.capture, false)
      for (const k of rest.slice(1)) press(k)
    }
    quote('x')
    expect(again1()).toEqual(quoted)
    quote('1', '0', '1', 'enter')
    expect(again1()).toEqual(quoted)
    quote('x', '1')
    expect(again1()).toEqual([again('')])
    quote('1', '0', '1', 'enter', '1')
    expect(again1()).toEqual([again('')])
    quote('1', '0', '1', 'ctrl+n')
    expect(again1()).toEqual([again('next-line'), local('next-line')])
  })

  it('连按态里做的也算:⌥M w ] ] 之后 ⌃X z 接着加宽', () => {
    pressPath('w ]')
    press(']')
    sent.length = 0
    pressPath('ctrl+x z')
    expect(others()).toEqual([again('pane-wider'), [CH.shortcut.resize, 'pane-wider', 'composer']])
  })

  it('换到用不上那条的地方:说一声,不停在里面', () => {
    press('ctrl+k')
    layers('global', 'tasks')
    pressPath('ctrl+x z')
    expect(others()).toEqual([again('kill-line'), local(refusedCommand('kill-line') as KeybindAction)])
    expect(lastPush()).toBeNull()
  })

  it('在助理面板里跳到最前,⌃X z 不许把主窗口也滚上去', () => {
    const butler = { ...wc, id: 8 } as unknown as WebContents
    const into = (input: Electron.Input): boolean => handleButlerInput(input, butler)
    h.on.get(CH.shortcut.layers)!({ sender: butler }, ['global', 'butler'])
    layers('global', 'chat')
    press('alt+shift+,', into)
    press('ctrl+x', into)
    press('z')
    expect(others()).toEqual([again('beginning-of-buffer'), local(refusedCommand('beginning-of-buffer') as KeybindAction)])
  })

  it('录宏录的是被重复的那条;宏放出来的每一步不算「上一条」', () => {
    press('ctrl+n')
    mx('macro-record')
    press('ctrl+n')
    sent.length = 0
    pressPath('ctrl+x z')
    expect(others().filter((m) => (m as unknown[])[0] === CH.shortcut.macroStep)).toEqual([[CH.shortcut.macroStep, 'next-line']])
    mx('macro-record')
    mx('next-tab')
    expect(replay('next-line'), '归渲染层自己执行').toBe('local')
    sent.length = 0
    pressPath('ctrl+x z')
    expect(others()[0]).toEqual(again('next-tab'))
  })
})

describe('★ 调大小', () => {
  it('带上按键那一刻最里面的那一层;从网页预览里按的就是预览', () => {
    layers('global', 'editor')
    pressPath('w [')
    expect(others()).toEqual([[CH.shortcut.resize, 'pane-narrower', 'editor']])
    press('escape')
    sent.length = 0
    press('alt+m', handlePreviewInput)
    press('w')
    press('shift+]')
    press('[')
    expect(others()).toEqual([
      [CH.shortcut.resize, 'pane-taller', 'preview'],
      [CH.shortcut.resize, 'pane-narrower', 'preview']
    ])
  })

  it('界面缩放:半格一走、0 还原、报百分数,到 Chromium 的头就停', () => {
    pressPath('z f')
    for (const k of ['=', 'shift+=', '-', '0', '-']) press(k)
    expect(others()).toEqual([110, 120, 110, 100, 91].map((n) => [CH.shortcut.zoomed, n]))
    for (let i = 0; i < 30; i++) press('-', undefined, true)
    expect(zoomLevel).toBe(-7.5)
    for (let i = 0; i < 60; i++) press('=', undefined, true)
    expect(zoomLevel).toBe(8.5)
  })
})

// ── ④ magit 与终端:⌃X 归它们自己 ────────────────────────────────────────────

describe('★ ⌃X 的归属', () => {
  it('终端和 magit 里放行,不进等待态', () => {
    for (const layer of ['terminal', 'magit'] as const) {
      layers('global', layer)
      expect(press('ctrl+x'), layer).toBe(false)
      expect(lastPush(), layer).toBeUndefined()
    }
  })

  it('经典改动列表没有自己的 ⌃X,照旧是前缀', () => {
    layers('global', 'git')
    expect(press('ctrl+x')).toBe(true)
    expect(lastPush()?.path).toEqual(['ctrl+x'])
  })

  it('magit 上面开着 M-x / 搜索面板时,键归上面那层', () => {
    for (const top of ['helm', 'minibuffer'] as const) {
      layers('global', 'magit', top)
      expect(press('ctrl+x'), top).toBe(true)
      onWindowBlurOrHide(wc)
    }
  })

  it('⌥M 在 magit 里照旧可用', () => {
    layers('global', 'magit')
    press('alt+m')
    press('p')
    press('f')
    expect(others()).toEqual([[CH.shortcut.quickOpen]])
  })
})

describe('★ ⌃H / ⌃C / ⌥G / ⌥S 的归属', () => {
  const opens = (root: string, ...l: ConcreteLayerId[]): boolean => {
    layers('global', ...l)
    const swallowed = press(root)
    const entered = lastPush()?.path[0] === root
    onWindowBlurOrHide(wc)
    sent.length = 0
    expect(swallowed, `${root} @ ${l.join()}`).toBe(entered)
    return entered
  }

  it('输入框、编辑器、对话里都开得出来;终端和 magit 里放行', () => {
    for (const { sig } of LEADER_ROOTS) {
      for (const l of ['composer', 'editor', 'chat', 'tasks', 'doc'] as const) expect(opens(sig, l), `${sig} @ ${l}`).toBe(true)
      for (const l of ['terminal', 'magit'] as const) expect(opens(sig, l), `${sig} @ ${l}`).toBe(false)
    }
  })

  it('搜索面板和批量编辑自己有一组 ⌃C,别的根照开', () => {
    for (const l of ['helm', 'agedit'] as const) {
      expect(LEADER_ROOTS.filter((r) => !opens(r.sig, l)).map((r) => r.sig), l).toEqual(['ctrl+c'])
    }
  })

  it('★ ⌃C 只在 mac 上是前缀:别的平台它是复制', () => {
    expect(opens('ctrl+c', 'composer')).toBe(true)
    onPlatform('linux')
    expect(opens('ctrl+c', 'composer')).toBe(false)
    expect(opens('ctrl+h', 'composer')).toBe(true)
  })

  it('★ 组字中的那一记归输入法,哪个根都不抢', () => {
    layers('global', 'composer')
    for (const { sig } of LEADER_ROOTS) {
      expect(press(sig, (input) => handleWindowInput({ ...input, isComposing: true }, wc)), sig).toBe(false)
      expect(lastPush(), sig).toBeUndefined()
    }
  })
})

describe('★ ⌃H 是前缀,按到一半的 ⌃H 仍是「全列出来」', () => {
  it.each(['alt+m', 'ctrl+x', 'ctrl+h', 'ctrl+c', 'alt+g', 'alt+s'])('%s ⌃H 摊开这一层,不另开一棵树', (root) => {
    press(root)
    expect(press('ctrl+h')).toBe(true)
    expect(lastPush()).toMatchObject({ path: root === 'alt+m' ? [] : [root], full: true })
    expect(lastPush()!.next.length).toBeGreaterThan(0)
  })

  it('⌃H ? 也是', () => {
    press('ctrl+h')
    press('shift+/')
    expect(lastPush()).toMatchObject({ path: ['ctrl+h'], full: true })
  })

  it('⌃H k 问的是哪一记;⌃H c 的答案带着「只要一行」', () => {
    const answers = (): unknown[] => sent.filter(([ch]) => ch === CH.shortcut.describeKey).map((s) => s[1])
    pressPath('ctrl+h k')
    pressPath('ctrl+c c')
    pressPath('ctrl+h c')
    pressPath('ctrl+h ctrl+h')
    expect(answers()).toMatchObject([
      { seq: ['ctrl+c', 'c'], desc: { kind: 'command', id: 'capture-task' } },
      { seq: ['ctrl+h', 'ctrl+h'], desc: { kind: 'prefix', does: 'expand' }, brief: true }
    ])
    expect(answers()[0]).not.toHaveProperty('brief')
  })
})

describe('★ 最近按过的键(⌃H l)', () => {
  it('记前缀的一整串和带修饰的单记,各自跑了什么', () => {
    layers('global', 'composer')
    pressPath('p f')
    press('meta+,')
    pressPath('p alt+q')
    press('ctrl+x')
    press('ctrl+g')
    expect(pressedLog).toEqual([
      { seq: ['alt+m', 'p', 'f'], action: 'quick-open', end: 'ran' },
      { seq: ['meta+,'], action: 'open-settings', end: 'ran' },
      { seq: ['alt+m', 'p', 'alt+q'], action: null, end: 'undefined' },
      { seq: ['ctrl+x', 'ctrl+g'], action: null, end: 'cancel' }
    ])
  })

  it('★ 打的字一个都不进来:字母、数字、回车、mac 上打得出 ø € 的 ⌥ 组合', () => {
    layers('global', 'composer')
    for (const s of ['h', 'shift+i', '1', 'enter', 'alt+o', 'alt+shift+2']) press(s)
    expect(pressedLog).toEqual([])
  })

  it('连按那一档里的单键记那一记;打别的字退出来,那个字不记', () => {
    layers('global', 'composer')
    pressPath('z f')
    press('=')
    press('b')
    expect(pressedLog.map((p) => p.seq.join(' '))).toEqual(['alt+m z f', '='])
  })

  it('终端里一概不记,网页里没被接走的也不记', () => {
    layers('global', 'terminal')
    press('ctrl+c')
    press('meta+,')
    pressPath('p f')
    press('ctrl+f', handlePreviewInput)
    expect(pressedLog).toEqual([])
  })

  it('组字中的、按住不放的不记', () => {
    layers('global', 'composer')
    press('ctrl+f', (input) => handleWindowInput({ ...input, isComposing: true }, wc))
    press('ctrl+f', undefined, true)
    expect(pressedLog).toEqual([])
  })
})

// 攒数字的活在渲染层(prefix-arg.ts)。主进程这儿守四件事:那一记放得过去、不被当成别的命令,
// 「最近按过的键」和「重复上一条」认得它,以及它在哪儿不是它。
describe('★ 带着 ⌃ 的数字参数(⌃5 / ⌃-)', () => {
  /** 这一记放回给页面了,也没有推出去任何命令。 */
  const falls = (sig: string, code?: string): void => {
    sent.length = 0
    const into = (input: Electron.Input): boolean => handleWindowInput(code ? { ...input, code } : input, wc)
    expect(press(sig, into), sig).toBe(false)
    expect(others(), sig).toEqual([])
  }
  const last = (): PressedKeys | undefined => pressedLog.at(-1)

  it('输入框、清单、底栏、搜索面板里:0–9 和 - 都放回给页面,认得是哪一条', () => {
    for (const layer of ['composer', 'editor', 'scratch', 'chat', 'filetree', 'tasks', 'history', 'notif', 'magit', 'minibuffer', 'helm'] as const) {
      layers('global', layer)
      for (const k of ['1', '5', '9', '0']) {
        falls(`ctrl+${k}`)
        expect(last(), `${layer} ⌃${k}`).toEqual({ seq: [`ctrl+${k}`], action: 'digit-argument', end: 'ran' })
      }
      falls('ctrl+-')
      expect(last(), layer).toMatchObject({ action: 'negative-argument' })
    }
  })

  it('★ 自己绑过的照旧优先:整族归右侧标签、单独一记归那条命令', () => {
    layers('global', 'composer')
    h.rebound = { 'select-right-tab': 'ctrl+num' }
    press('ctrl+5')
    expect(others()).toEqual([[CH.shortcut.selectRightTab, 5]])
    sent.length = 0
    h.rebound = { 'new-tab': 'ctrl+3' }
    expect(press('ctrl+3')).toBe(true)
    expect(others()).toHaveLength(1)
    falls('ctrl+4')
    expect(last()?.action).toBe('digit-argument')
  })

  it('★ 终端里归 shell,小键盘的数字不算,右侧标签一次都不切', () => {
    layers('global', 'terminal')
    for (const k of ['ctrl+5', 'ctrl+0', 'ctrl+-']) falls(k)
    expect(pressedLog).toEqual([])
    layers('global', 'composer')
    falls('ctrl+5', 'Numpad5')
    expect(last()?.action).not.toBe('digit-argument')
  })

  it('★ 不是 mac:Ctrl+数字 照旧切对话,Ctrl+⇧+数字 没有人要', () => {
    onPlatform('linux')
    h.rebound = defaultKeybindings('linux')
    layers('global', 'composer')
    press('ctrl+5')
    expect(others()).toEqual([[CH.shortcut.selectTab, 5]])
    falls('ctrl+shift+5')
    expect(last()?.action ?? null).toBeNull()
  })

  it('⌃5、它后面的数字、⌃- 都不算「上一条命令」', () => {
    layers('global', 'composer')
    press('ctrl+n')
    for (const k of ['ctrl+1', '2', 'ctrl+-', 'ctrl+3']) press(k)
    sent.length = 0
    pressPath('ctrl+x z')
    expect(others()).toEqual([again('next-line'), local('next-line')])
  })

  it('M-x 选中的也发得到渲染层,已经知道是几的连数字一起', () => {
    layers('global', 'composer')
    for (const raw of ['digit-argument', numberedCommand('digit-argument', 5), 'negative-argument']) mx(raw)
    expect(others()).toEqual([local('digit-argument'), [CH.shortcut.localCommand, 'digit-argument 5'], local('negative-argument')])
  })

  it('查键:答是数字参数和按的哪个数;终端里答归 shell', () => {
    const ask = (...keys: string[]): unknown => {
      mx('describe-key')
      sent.length = 0
      for (const k of keys) expect(press(k), k).toBe(true)
      return sent.filter(([ch]) => ch === CH.shortcut.describeKey).map((s) => s[1]).at(-1)
    }
    layers('global', 'composer')
    for (const d of [5, 0]) {
      expect(ask(`ctrl+${d}`)).toEqual({ seq: [`ctrl+${d}`], desc: { kind: 'family', id: 'digit-argument', digit: d } })
    }
    expect(ask('ctrl+-')).toMatchObject({ desc: { kind: 'command', id: 'negative-argument', active: true } })
    layers('global', 'terminal')
    expect(ask('ctrl+5')).toMatchObject({ desc: { kind: 'terminal', id: 'digit-argument' } })
    layers('global', 'right')
    expect(ask('ctrl+5')).toMatchObject({ desc: { kind: 'command', id: 'digit-argument', active: false } })
  })
})

describe('★ magit 交回来的 ⌃X 串', () => {
  const walk = (path: unknown): void => ipc(CH.shortcut.leaderWalk, path)
  beforeEach(() => layers('global', 'magit'))

  it('⌃X ⌃F:和在别处按出来的是同一条命令', () => {
    walk('ctrl+x ctrl+f')
    expect(others()).toEqual([[CH.shortcut.helmCommand, 'find-file']])
    expect(lastPush()).toBeNull()
  })

  it('⌃X B / ⌃X ⌃S:附加路径也接着走', () => {
    walk('ctrl+x b')
    walk('ctrl+x ctrl+s')
    expect(others()).toEqual([[CH.shortcut.helmCommand, 'helm-mini'], [CH.shortcut.saveFile]])
  })

  it('哪边都没有的:底栏说一句,不留等待态', () => {
    walk('ctrl+x ctrl+k')
    expect(undefinedKeys()).toEqual(['ctrl+x ctrl+k'])
    expect(press('f'), '等待态还活着').toBe(false)
  })

  // `?`、⌫ 只在前缀面板亮着时有「全列出来 / 退一层」的意思。magit 里没有那块面板,emacs 里这几串
  // 就是没绑 —— 弹出 Selena 那一半、或者悄悄停在 Selena 的树上,后面的键就全归错了地方。
  it('★ 最后一记是 ? 或 ⌫:按没绑说,不进等待态', () => {
    for (const s of ['ctrl+x shift+/', 'ctrl+x backspace', 'ctrl+x r backspace', 'ctrl+x 4 backspace', 'ctrl+x 4 shift+/']) {
      sent.length = 0
      walk(s)
      expect(sent, s).toEqual([[CH.shortcut.leaderUndefined, s]])
      expect(press('o'), `${s} 之后等待态还活着`).toBe(false)
    }
  })

  // magit 没有而 Selena 有的那一组:走进去,后面的键归 Selena,面板也得画出来。
  it('最后一记是 Selena 的一个组:停在那一层接着等', () => {
    h.leaderRebound = { 'toggle-butler': 'ctrl+x r b' }
    walk('ctrl+x r')
    expect(undefinedKeys()).toEqual([])
    expect(lastPush()?.path).toEqual(['ctrl+x', 'r'])
  })

  it('前缀键在设置里关着:没有树可走,也要说一句', () => {
    h.leaderOn = false
    walk('ctrl+x ctrl+f')
    expect(sent).toEqual([[CH.shortcut.leaderUndefined, 'ctrl+x ctrl+f']])
  })

  it('不是前缀根开头的一律不认(跨进程载荷不可信)', () => {
    for (const bad of [undefined, 7, '', 'p f', 'meta+w']) walk(bad)
    expect(sent).toEqual([])
  })
})

// ── 直接键那条路一个字都不许跟着变 ──────────────────────────────────────────

describe('直接键照旧', () => {
  /** 解析到了却没有通道 ⇒ 放行,落回渲染层自己那套。吞掉的话输入框里的每一记回车都没了。 */
  it('输入框里的裸回车、⇧Tab、⌃J、⌥P / ⌥N 原样放行,主进程一条都不发', () => {
    layers('composer')
    const kb = defaultKeybindings('darwin')
    const ids: KeybindAction[] = ['send', 'cycle-mode', 'insert-newline', 'composer-history-prev', 'composer-history-next']
    for (const id of ids) {
      expect(kb[id], `${id} 没有默认键,这条测不到东西`).not.toBe('')
      expect(press(kb[id]), id).toBe(false)
    }
    expect(sent.filter(([ch]) => ch !== CH.shortcut.modsFamily)).toEqual([])
  })

  it('⌘/ 仍然只挪一步,不当场提交', () => {
    press('meta+/')
    const steps = sent.filter(([ch]) => ch === CH.shortcut.projectSwitch).map((s) => s[1])
    expect(steps).toEqual([{ kind: 'step', delta: 1 }])
  })

  // 面板那一族在路由里有自己的一支,不经过 resolveKey —— 让键的规矩得在那儿也算数。
  // 不是 mac 的话这就是出厂键(⌃⌥B);mac 上要用户自己把它从「往前一段括号」手里改过来才会撞上。
  it('开关面板的键没带 ⌘ 时,终端里归 shell;「这记键是什么」答的和它一致', () => {
    h.rebound = { 'toggle-terminal': 'ctrl+alt+b', 'backward-sexp': '' }
    const toggles = (): number => sent.filter(([ch]) => ch === CH.shortcut.togglePanel).length
    layers('editor')
    expect(press('ctrl+alt+b')).toBe(true)
    expect(toggles()).toBe(1)
    layers('terminal')
    expect(press('ctrl+alt+b')).toBe(false)
    expect(toggles()).toBe(1)
    press('alt+m')
    press('h')
    press('k')
    press('ctrl+alt+b')
    expect(sent.filter(([ch]) => ch === CH.shortcut.describeKey).at(-1)?.[1]).toMatchObject({
      desc: { kind: 'terminal', id: 'toggle-terminal' }
    })
    // 带 ⌘ 的照旧。
    h.rebound = {}
    expect(press('meta+alt+b')).toBe(true)
    expect(toggles()).toBe(2)
  })
})

// ── ⑥ 查键 ──────────────────────────────────────────────────────────────────
// 读的是一整串(emacs 的 `C-h k C-x C-f`)。最要紧的是**只问不做**:中途每一记都被吞掉,
// 走到底的那条命令一个字都不许发出去。

describe('查键:前缀一直读到底,只问不做', () => {
  const answers = (): unknown[] => sent.filter(([ch]) => ch === CH.shortcut.describeKey).map((s) => s[1])
  const waits = (): unknown[] => sent.filter(([ch]) => ch === CH.shortcut.describeArm).map((s) => s[1])
  /** 问一串,答案给回来。每一记都得被吞掉。 */
  const ask = (...keys: string[]): unknown => {
    mx('describe-key')
    sent.length = 0
    for (const k of keys) expect(press(k), `${k} 没被吞掉`).toBe(true)
    return answers().at(-1)
  }

  it('★ 查 ⌥M g p 不会真推送', () => {
    expect(ask('alt+m', 'g', 'p')).toEqual({
      seq: ['alt+m', 'g', 'p'],
      desc: { kind: 'command', id: 'git-push', layers: ['global'], active: true, alsoIn: [] }
    })
    // 中途只报「读到哪儿了」,前缀面板的等待态一次都没进。
    expect(waits()).toEqual([['alt+m'], ['alt+m', 'g']])
    expect(new Set(sent.map(([ch]) => ch))).toEqual(new Set([CH.shortcut.describeArm, CH.shortcut.describeKey]))
    // 答完就回到平常:下一记照旧执行。
    sent.length = 0
    press('meta+w')
    expect(answers()).toEqual([])
    expect(sent.length).toBeGreaterThan(0)
  })

  it('⌃X 那棵树也读到底;同一格按人在哪儿答不同的命令', () => {
    layers('editor')
    expect(ask('ctrl+x', 'ctrl+s')).toMatchObject({ seq: ['ctrl+x', 'ctrl+s'], desc: { id: 'save-file', active: true } })
    layers('chat')
    expect(ask('ctrl+x', 'k')).toMatchObject({ desc: { id: 'close-tab', active: true } })
    layers('right')
    expect(ask('ctrl+x', 'k')).toMatchObject({ desc: { id: 'close-right-tab', active: true } })
  })

  it('这儿用不上的说在哪儿能用;整串没绑的答整串没绑', () => {
    layers('chat')
    expect(ask('alt+m', 'f', 'n')).toMatchObject({ desc: { kind: 'command', id: 'new-file', active: false } })
    expect(ask('ctrl+x', 'ctrl+y')).toEqual({ seq: ['ctrl+x', 'ctrl+y'], desc: { kind: 'none' } })
  })

  it('数字那一格认成整族', () => {
    expect(ask('alt+m', 't', '3')).toMatchObject({ desc: { kind: 'family', id: 'select-tab', digit: 3 } })
  })

  // 真 Emacs 里没有「取消查键」这一记:`C-h k C-g` 答的是 keyboard-quit,前缀中途也一样。
  it('★ ⌃G / Esc 也是被问的键,不是取消', () => {
    expect(ask('ctrl+g')).toMatchObject({ seq: ['ctrl+g'], desc: { id: 'cancel' } })
    expect(ask('escape')).toEqual({ seq: ['escape'], desc: { kind: 'none' } })
    for (const k of ['escape', 'ctrl+g']) {
      expect(ask('ctrl+x', k)).toEqual({ seq: ['ctrl+x', k], desc: { kind: 'prefix', does: 'cancel' } })
    }
    expect(ask('alt+m', 'g', 'backspace')).toMatchObject({ desc: { kind: 'prefix', does: 'back' } })
    expect(ask('alt+m', 'g', 'shift+/')).toMatchObject({ desc: { kind: 'prefix', does: 'expand' } })
    expect(ask('alt+m', 'shift+/')).toMatchObject({ desc: { id: 'describe-bindings' } })
  })

  it('前缀后面反手一记 ⌘ 组合:前缀作废,答的是那一记自己', () => {
    expect(ask('alt+m', 'meta+w')).toMatchObject({ seq: ['meta+w'], desc: { id: 'close-tab', active: true } })
  })

  it('按住不放的重复、单独的修饰键、输入法吃掉的那一记都不算', () => {
    mx('describe-key')
    sent.length = 0
    const raw = (key: string, more: Partial<Electron.Input> = {}): boolean =>
      handleWindowInput({ type: 'keyDown', key, code: '', isAutoRepeat: false, meta: false, control: false, alt: false, shift: false, ...more } as Electron.Input, wc)
    expect(raw('k', { isAutoRepeat: true })).toBe(true)
    expect(raw('Meta', { meta: true })).toBe(false)
    expect(raw('Process')).toBe(false)
    expect(answers()).toEqual([])
    press('ctrl+x')
    expect(raw('x', { control: true, isAutoRepeat: true })).toBe(true)
    expect(raw('Process')).toBe(false)
    press('b')
    expect(answers()).toMatchObject([{ seq: ['ctrl+x', 'b'], desc: { id: 'helm-mini' } }])
  })

  it('前缀关掉之后不再往下读,那一记照实答', () => {
    h.leaderOn = false
    expect(ask('alt+m')).toEqual({ seq: ['alt+m'], desc: { kind: 'leader' } })
    expect(ask('ctrl+x')).toEqual({ seq: ['ctrl+x'], desc: { kind: 'none' } })
  })

  it('终端和 Git 状态页自己收键的地方,说清归谁', () => {
    layers('terminal')
    expect(ask('ctrl+x')).toMatchObject({ desc: { kind: 'terminal', id: null } })
    for (const k of ['ctrl+o', 'ctrl+q', 'alt+r', 'ctrl+alt+t']) expect(ask(k), k).toMatchObject({ desc: { kind: 'terminal' } })
    expect(ask('alt+m', 't', 'w')).toMatchObject({ desc: { id: 'close-tab', active: true } })
    layers('magit')
    expect(ask('ctrl+x')).toMatchObject({ desc: { kind: 'magit' } })
    expect(ask('s')).toMatchObject({ desc: { kind: 'magit' } })
  })

  // 面板开着时这几记主进程放行(helmOwnsKey),在外面几层上绑着的那条命令一条都不会跑。
  it('★ 搜索面板自己的键答「归它」,不答外面那层的命令', () => {
    layers('global', 'chat', 'helm')
    for (const k of ['ctrl+n', 'alt+shift+r', 'ctrl+v']) {
      expect(press(k), k).toBe(false)
      expect(ask(k), k).toEqual({ seq: [k], desc: { kind: 'helm' } })
    }
    expect(ask('meta+w'), '不归它的照旧').toMatchObject({ desc: { id: 'close-tab', active: true } })
  })

  it('⌥⌘W 恒是关窗,录给别的命令也盖不掉', () => {
    h.rebound = { 'new-tab': 'meta+alt+w' }
    expect(ask('meta+alt+w')).toEqual({ seq: ['meta+alt+w'], desc: { kind: 'none' } })
  })

  // 提示一亮焦点就回了主窗口,被问的那一记从主窗口送来 —— 可人问的是「在这儿按会怎样」。
  it('★ 在网页预览 / 助理里起手问的,按那一处答', () => {
    layers('global', 'composer')
    press('alt+m', handlePreviewInput)
    press('h')
    press('k')
    press('ctrl+x')
    press('k')
    expect(answers()).toMatchObject([{ seq: ['ctrl+x', 'k'], desc: { id: 'close-right-tab', active: true } }])

    const butler = { ...wc, id: 8 } as unknown as WebContents
    h.on.get(CH.shortcut.layers)!({ sender: butler }, ['global', 'butler'])
    layers('global', 'right')
    sent.length = 0
    press('alt+m', (input) => handleButlerInput(input, butler))
    press('h')
    press('k')
    press('ctrl+x')
    press('k')
    expect(answers()).toMatchObject([{ seq: ['ctrl+x', 'k'], desc: { id: 'close-panel', active: true } }])
  })

  it('问到一半在主窗口里换了地方:按新的那处答,也不带到下一趟', () => {
    layers('global', 'composer')
    press('alt+m', handlePreviewInput)
    press('h')
    press('k')
    layers('global', 'chat')
    press('ctrl+x')
    press('k')
    expect(answers()).toMatchObject([{ desc: { id: 'close-tab' } }])
    layers('global', 'editor')
    expect(ask('ctrl+x', 'ctrl+s')).toMatchObject({ desc: { id: 'save-file', active: true } })
    // 预览里问完一次,Git 状态页那边接着交过来一串(不经过「按一记键」那一步):也按主窗口的层。
    h.leaderRebound = { 'new-file': 'ctrl+x 9 n' }
    press('alt+m', handlePreviewInput)
    press('h')
    press('k')
    press('meta+w')
    ipc(CH.shortcut.leaderWalk, 'ctrl+x 9', true)
    press('n')
    expect(answers().at(-1)).toMatchObject({ desc: { id: 'new-file', active: true } })
  })

  it('★ Git 状态页的 C-h k 把 ⌃X 串交过来问:答出来,同样不执行', () => {
    layers('magit')
    const q = (s: string): void => ipc(CH.shortcut.leaderWalk, s, true)
    q('ctrl+x ctrl+s')
    expect(sent).toEqual([
      [CH.shortcut.describeKey, { seq: ['ctrl+x', 'ctrl+s'], desc: expect.objectContaining({ id: 'save-file', active: true }) }]
    ])
    sent.length = 0
    q('ctrl+x shift+/')
    expect(answers()).toEqual([{ seq: ['ctrl+x', 'shift+/'], desc: { kind: 'none' } }])
    sent.length = 0
    h.leaderOn = false
    q('ctrl+x ctrl+s')
    expect(answers()).toEqual([{ seq: ['ctrl+x', 'ctrl+s'], desc: { kind: 'none' } }])
  })

  it('Git 状态页交过来的那串停在一个组上:接着读下一记', () => {
    h.leaderRebound = { 'git-pull': 'ctrl+x 9 p' }
    layers('magit')
    ipc(CH.shortcut.leaderWalk, 'ctrl+x 9', true)
    expect(sent).toEqual([[CH.shortcut.describeArm, ['ctrl+x', '9']]])
    press('p')
    expect(answers()).toMatchObject([{ seq: ['ctrl+x', '9', 'p'], desc: { id: 'git-pull' } }])
  })
})

describe('★ 助理面板里的「发送」和「停下回答」:落在助理那一页,主窗口的对话不受牵连', () => {
  /** 助理那一页收到的,和它被要回焦点的次数。 */
  const got: unknown[][] = []
  let focused = 0
  let gone = false
  const butler = {
    id: 8,
    isDestroyed: () => gone,
    send: (channel: string, ...args: unknown[]) => void got.push([channel, ...args])
  } as unknown as WebContents
  const into = (input: Electron.Input): boolean => handleButlerInput(input, butler, () => void focused++)
  const reports = (...l: ConcreteLayerId[]): void => void h.on.get(CH.shortcut.layers)!({ sender: butler }, l)
  /** 在助理里起手。前缀一亮焦点就回了主窗口,后面几记是从那儿送来的。 */
  const inButler = (path: string): void => path.split(' ').forEach((k, i) => press(k, i ? undefined : into))
  /** 从助理里叫出 M-x,选一条。选单开在主窗口里,选中的那句话也是主窗口说的。 */
  const mxInButler = (id: string): void => {
    inButler('alt+x')
    mx(id)
  }

  beforeEach(() => {
    got.length = 0
    focused = 0
    gone = false
    reports('global', 'butler')
    layers('global', 'composer')
    sent.length = 0
  })

  // 收着的时候(默认就是收着的,底下那条输入框照样能打字)它只报得出最外面那一层。
  for (const at of [['global', 'butler'], ['global']] as ConcreteLayerId[][]) {
    it(`⌃C ⌃C / ⌃C ⌃K(它报的是 ${at.join(' › ')}):交给助理,焦点也还回去`, () => {
      reports(...at)
      inButler('ctrl+c ctrl+c')
      inButler('ctrl+c ctrl+k')
      expect(got).toEqual([local('send'), local('stop-answer')])
      expect(focused).toBe(2)
      expect(others(), '主窗口一条都不该收到').toEqual([])
    })
  }

  it('主窗口里按的照旧归主窗口', () => {
    pressPath('ctrl+c ctrl+c')
    pressPath('ctrl+c ctrl+k')
    expect(others()).toEqual([local('send'), [CH.shortcut.mxCommand, 'stop-answer']])
    expect(got).toEqual([])
  })

  it('给「停下回答」绑了直接键,在助理里按也是停助理的;「发送」的直接键不归主进程,留给那一页的输入框', () => {
    h.rebound = { 'stop-answer': 'ctrl+alt+k', send: 'ctrl+alt+m' }
    expect(press('ctrl+alt+k', into)).toBe(true)
    expect(press('ctrl+alt+m', into)).toBe(false)
    expect(got).toEqual([local('stop-answer')])
    expect(others()).toEqual([])
  })

  it('M-x 从助理里叫出来的归助理,键盘也还回去(单子还盖着时怎么还,见 butler-view.test.ts)', () => {
    mxInButler('stop-answer')
    mxInButler('send')
    expect(got).toEqual([local('stop-answer'), local('send')])
    expect(focused).toBe(2)
    expect(others().filter((m) => (m as unknown[])[0] !== CH.shortcut.commandPalette)).toEqual([])
  })

  it('M-x 里又叫了一次 M-x,还算从助理里来的;之后在主窗口里叫的不算', () => {
    mxInButler('run-command')
    mx('stop-answer')
    expect(got).toEqual([local('stop-answer')])
    got.length = 0
    sent.length = 0
    press('alt+x')
    mx('stop-answer')
    expect(got).toEqual([])
    expect(sent).toContainEqual([CH.shortcut.mxCommand, 'stop-answer'])
  })

  it('从助理里叫出来、选的是别的命令:照旧在主窗口里做', () => {
    mxInButler('next-tab')
    expect(sent).toContainEqual([CH.shortcut.stepTab, 'next-tab'])
    expect(got).toEqual([])
  })

  // 做事的是主窗口,而它那边还剩着一个光标:不说清楚,打开的、改的就是那一处。
  it('★ 要光标处东西的那几条,投给主窗口时说清人在助理 / 网页里;M-x 叫出来再选的也一样', () => {
    const app = (id: string, layer: string): unknown => [CH.shortcut.appCommand, id, layer]
    const apps = (): unknown[] => others().filter((m) => (m as unknown[])[0] === CH.shortcut.appCommand)
    // 助理里头的输入框、提问卡是它自己的事。
    reports('global', 'butler', 'ask')
    inButler('alt+m x o')
    expect(apps()).toEqual([app('link-open-at-point', 'butler')])
    sent.length = 0
    mxInButler('string-edit')
    expect(apps()).toEqual([app('string-edit', 'butler')])
    sent.length = 0
    press('alt+x', handlePreviewInput)
    mx('look-up-word')
    expect(apps()).toEqual([app('look-up-word', 'preview')])
    sent.length = 0
    press('alt+x')
    mx('look-up-word')
    expect(apps()).toEqual([app('look-up-word', 'composer')])
  })

  it('那一页已经没了:底栏说做不了,绝不改去停主窗口的', () => {
    inButler('ctrl+c')
    gone = true
    press('ctrl+k')
    expect(others()).toEqual([local(refusedCommand('stop-answer') as KeybindAction)])
    expect(got).toEqual([])
  })

  it('录宏的时候不记:宏在主窗口里重放,记下来放的就是主窗口那条对话', () => {
    mx('macro-record')
    inButler('ctrl+c ctrl+k')
    pressPath('ctrl+c ctrl+k')
    mx('macro-record')
    expect(steps()).toEqual(['stop-answer'])
  })

  it('别的平台上 ⌃C 在助理里也还是复制', () => {
    onPlatform('linux')
    expect(press('ctrl+c', into)).toBe(false)
    expect(got).toEqual([])
    expect(sent).toEqual([])
  })
})

describe('「编辑」菜单里的撤销 / 重做', () => {
  it('★ 自家的页面自己定撤哪份历史;网页预览直接撤它的;系统的框交给系统', () => {
    const undone: string[] = []
    const page = (id: number): unknown => ({
      id,
      send: (ch: string, cmd: string) => undone.push(`${id} ${ch} ${cmd}`),
      undo: () => undone.push(`${id} undo`),
      redo: () => undone.push(`${id} redo`)
    })
    h.focused = page(7) // 主窗口,报过层栈(beforeEach)
    editFromMenu('undo')
    h.focused = page(99)
    editFromMenu('redo')
    h.focused = null
    editFromMenu('undo')
    expect(undone).toEqual([`7 ${CH.shortcut.editUndo} undo`, '99 redo'])
    expect(h.toSystem).toEqual(['undo:'])

    const ask = (what: unknown): void => void h.on.get(CH.shortcut.nativeUndo)!({ sender: page(7) }, what)
    undone.length = 0
    ask('redo')
    ask('close')
    expect(undone).toEqual(['7 redo'])
  })
})
