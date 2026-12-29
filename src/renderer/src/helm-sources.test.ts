// @vitest-environment jsdom
//
// **具体的 helm 源** —— 候选怎么筛、一行怎么画、能对它做什么。
//
// 这里测的三件事,共同点是**错了都不会报错**:
//   ① 筛选走的是不是共用的那套打分(自己再写一套的表现是"同一个查询串在这个源里命中、
//      在那个源里不命中",而两个源就并排画在同一块面板上);
//   ② 截断有没有报数(`overflow`)—— 不报的话抬头上那个数看着就是全部,而那是句假话;
//   ③ 动作串立不立得住(assertSource:空动作 = 回车没反应,重复键 = 按了没反应)。
//
// 面板那半边(⌃Z 换成动作、⇥ 看一眼、⌃⎵ 标记、⌃O 跳源)在 renderer/emacs/helm.test.ts 与 e2e/helm-probe.mjs,
// 这个文件一行 DOM 都不碰。

import { describe, it, expect, vi } from 'vitest'
import type { MergedCommand } from '../../shared/run-commands'
import { agHighlights, parseAgQuery } from '../../shared/ag-query'
import { numberOf, type Given } from './emacs/prefix-arg'

// window.api:`复制` 那几条动作要 clipboard,commandSource 的 render 要 platform。
// 在 import 源模块**之前**装好 —— fileSource 的工厂在被调用时就会摸 window.api.fs。
const clipboard = { writeText: vi.fn() }
// ⚠️ 是个 `vi.fn` 而不是裸函数:`fixed` 那一支的纪律之一就是**一趟 IPC 都不发**,
//    而"没发"只有数调用次数才看得见(发了也一样出结果,单测照样绿)。
const listAllFiles = vi.fn(() => Promise.resolve(['a/b.ts', 'c.ts']))
// 索引满没满(⌘P 抬头那半句)。默认 null = 说不清 —— 抬头不加东西。
const indexStatus = vi.fn((): Promise<unknown> => Promise.resolve(null))
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard,
  fs: { listAllFiles, indexStatus }
}

const {
  agSource,
  agWide,
  buildCommandSourceDeps,
  closedTabSource,
  commandHistorySource,
  commandSource,
  mxSession,
  commandKeyHint,
  newTabSource,
  splitTabQuery,
  fileSource,
  indexCapNote,
  jumpSource,
  projectSource,
  referenceSource,
  runCommandSource,
  sessionSource,
  symbolSource,
  tabSource,
  IDLE_MAX
} = await import('./helm-sources')
const { assertSource } = await import('./emacs/helm')
const { dropUsedArg, pushDigitKey, takeFullArg } = await import('./prefix-arg')
const { defaultKeybindings } = await import('../../shared/store')
const { DEFAULT_LEADER_KEYS } = await import('../../shared/leader')
const { commandById } = await import('../../shared/commands')

// ── 共用的注入 ──────────────────────────────────────────────────────────────

/**
 * 下面这四个源都是**同步**的(候选就在内存里,一次按键不许有 await)—— 这个小工具把
 * `candidates` 那个联合类型收窄,顺带把这件事钉住:哪天谁把它们改成异步的,这里当场炸。
 * (只有「文件」源是异步的,它要等主进程那份全量索引。)
 */
function sync<T>(r: readonly T[] | Promise<readonly T[]>): readonly T[] {
  if (r instanceof Promise) throw new Error('这个源不该是异步的 —— 一次按键不许有 await')
  return r
}

const cmdDeps = (over: Partial<Parameters<typeof commandSource>[0]> = {}) => ({
  layers: ['global'] as const,
  bindings: defaultKeybindings('darwin'),
  leaderKeys: DEFAULT_LEADER_KEYS,
  leaderSig: 'alt+m',
  recent: [],
  mac: true,
  run: vi.fn(),
  ...over
})

const tabs = [
  { id: 't1', title: '改 git 面板', running: true, nth: 1, messages: 12 },
  { id: 't2', title: 'helm 方案', running: false, nth: 2, messages: 3 },
  { id: 't3', title: '新对话', running: false, nth: 12, messages: 0 }
]

// ── 每个源都立得住 ──────────────────────────────────────────────────────────

describe('每个源都过 assertSource', () => {
  // 这三条是**开发期**的手误闸(空动作 / 动作键重复),而它们的运行期表现都是
  // "回车没反应 / 按了那记字母没反应" —— 最难查的一类。
  it('四个源都有动作,而且动作键不重复', () => {
    const noop = vi.fn()
    expect(() => assertSource(tabSource(tabs, { mac: true, select: noop, close: noop }))).not.toThrow()
    expect(() => assertSource(closedTabSource([], { reopen: noop }))).not.toThrow()
    expect(() => assertSource(sessionSource([], { resume: noop }))).not.toThrow()
    expect(() => assertSource(commandSource(cmdDeps()))).not.toThrow()
    expect(() => assertSource(projectSource([], { open: noop, mac: true }))).not.toThrow()
    expect(() => assertSource(runCommandSource([], { run: noop, running: new Set() }))).not.toThrow()
  })
})

// ── 打开的对话 ──────────────────────────────────────────────────────────────

describe('tabSource', () => {
  const noop = vi.fn()
  const src = tabSource(tabs, { mac: true, select: noop, close: noop })

  it('空查询串:一条不筛,顺序就是标签条的顺序(空间记忆)', () => {
    expect(sync(src.candidates('')).map((t) => t.id)).toEqual(['t1', 't2', 't3'])
  })

  it('★ 中文子串筛得出来', () => {
    expect(sync(src.candidates('git')).map((t) => t.id)).toEqual(['t1'])
    expect(sync(src.candidates('方案')).map((t) => t.id)).toEqual(['t2'])
  })

  it('★ 拼音也筛得出来 —— 走的是共用的那套打分,不是这个源自己写的', () => {
    // 「helm 方案」的「方案」拼音首字母 fa。命中靠 rankCandidates 的兜底档。
    expect(sync(src.candidates('fa')).map((t) => t.id)).toEqual(['t2'])
  })

  it('★ `@词` 按对话内容筛,和标题那几个字是"都要"', () => {
    const body = vi.fn(() => '先做迁移,再做回滚')
    const src = tabSource(tabs.map((t) => (t.id === 't2' ? { ...t, body } : t)), { mac: true, select: noop, close: noop })
    expect(sync(src.candidates('方案'))).toHaveLength(1)
    expect(body).not.toHaveBeenCalled() // 没打 @ 就不取正文
    expect(sync(src.candidates('@迁移 @回滚')).map((t) => t.id)).toEqual(['t2'])
    expect(sync(src.candidates('git @迁移'))).toEqual([])
    expect(splitTabQuery('方案 @A @')).toEqual({ title: '方案', body: ['a'] })
  })

  it('★ 「新建对话」只在没有同名的时候给', () => {
    const src = newTabSource(tabs, { create: noop })
    expect(sync(src.candidates('完全没有的名字'))).toEqual(['完全没有的名字'])
    expect(sync(src.candidates(tabs[0].title))).toEqual([])
    expect(sync(src.candidates(''))).toEqual([])
    expect(sync(src.candidates('@迁移'))).toEqual([])
  })

  it('在跑的那条 meta 写「在跑」,空标签写「空的」', () => {
    expect(src.render(tabs[0], '').meta).toBe('在跑')
    expect(src.render(tabs[1], '').meta).toBe('3 条消息')
    expect(src.render(tabs[2], '').meta).toBe('空的')
  })

  it('★ 第 10 条起不画键帽 —— ⌘1–9 只到 9,画个占位符等于说它按得出来', () => {
    expect(src.render(tabs[0], '').key).toBe('⌘1')
    expect(src.render(tabs[2], '').key).toBe('')
  })

  it('★ 「切过去」一次只能对一条,「关掉」可以批量', () => {
    expect(src.actions[0].label).toBe('切过去')
    expect(src.actions[0].bulk).toBe(false)
    expect(src.actions[1].bulk).not.toBe(false)
  })

  it('★ 没有 follow —— ⌃J 对一条对话的唯一含义是"切过去",那是执行不是预览', () => {
    expect(src.follow).toBeUndefined()
  })
})

// ── 走过的位置 ──────────────────────────────────────────────────────────────

describe('jumpSource', () => {
  // 摊平的环:两份文档 + 一个没有文件的区域位置,当前位置(delta 0)在中间。
  const items = [
    { index: 0, file: 'docs/plans/arch.md', anchor: '11-实施顺序', region: '代码', delta: -2, title: 'arch.md#11-实施顺序' },
    { index: 1, region: '对话记录', delta: -1, title: '对话记录' },
    { index: 2, file: 'README.md', region: '代码', delta: 0, title: 'README.md' },
    { index: 3, file: 'src/renderer/src/App.tsx', line: 872, region: '代码', delta: 1, title: 'App.tsx:872' }
  ]
  const deps = { preview: vi.fn(), go: vi.fn() }
  const src = jumpSource(items, deps)

  it('立得住,而且空查询串时**原样**返回 —— 那个顺序(最近的在最上)本身就是信息', () => {
    expect(() => assertSource(src)).not.toThrow()
    expect(sync(src.candidates('')).map((c) => c.index)).toEqual([0, 1, 2, 3])
  })

  it('打了字之后按文件名筛;没有文件的那条拿区域名去比', () => {
    expect(sync(src.candidates('arch')).map((c) => c.index)).toEqual([0])
    expect(sync(src.candidates('对话')).map((c) => c.index)).toEqual([1])
  })

  it('★ 键位那列画的是**相对步数**,不是 ⌥, —— 非 mac 上那记键叫 Alt', () => {
    expect(src.render(items[0], '').key).toBe('←2')
    expect(src.render(items[2], '').key).toBe('此处')
    expect(src.render(items[3], '').key).toBe('→1')
  })

  it('★ meta 优先「哪一节」—— 同一份文档里的几条只靠它分得开', () => {
    expect(src.render(items[0], '').meta).toBe('§ 11-实施顺序')
    expect(src.render(items[3], '').meta).toBe('第 872 行')
    // 既没有锚点也没有行号:退到目录(README.md 在根上 ⇒ 空)
    expect(src.render(items[2], '').meta).toBe('')
  })

  it('★ 没有文件的那条按**一句人话**画(mainProse),不是按路径', () => {
    expect(src.render(items[1], '').main).toBe('对话记录')
    expect(src.render(items[1], '').mainProse).toBe(true)
    // 文件那几条画的是 basename,图标按文件名挑
    expect(src.render(items[0], '').main).toBe('arch.md')
    expect(src.render(items[0], '').icon).toBe('arch.md')
    expect(src.render(items[1], '').icon).toBeUndefined()
  })

  it('★ follow 是自动的(高亮走到哪就摆出哪),而 markable 关掉 —— 标记三个位置再跳没有意义', () => {
    expect(src.followAuto).toBe(true)
    expect(src.markable).toBe(false)
    src.follow?.(items[0])
    expect(deps.preview).toHaveBeenCalledWith(items[0])
  })

  it('回车就是「跳过去」,而且一次只能一条(纪律 ②:actions[0] 就是回车)', () => {
    expect(src.actions[0].label).toBe('跳过去')
    expect(src.actions[0].bulk).toBe(false)
    src.actions[0].run([items[3]])
    expect(deps.go).toHaveBeenCalledWith(items[3])
  })
})

// ── 最近关掉的 ──────────────────────────────────────────────────────────────

describe('closedTabSource', () => {
  const items = [
    { id: 'c1', title: '探针欠的两笔账', messages: 8, hasDraft: false },
    { id: 'c2', title: '助理静音按钮', messages: 4, hasDraft: true }
  ]
  const src = closedTabSource(items, { reopen: vi.fn() })

  it('★ 有没发出去的字要写在 meta 上 —— ⌘⇧T 存在的理由就是别再吃掉任何人的字', () => {
    expect(src.render(items[0], '').meta).toBe('8 条')
    expect(src.render(items[1], '').meta).toContain('有没发出去的字')
  })

  it('回车就是「重新打开」(纪律 ②:actions[0] 就是回车)', () => {
    expect(src.actions[0].label).toBe('重新打开')
  })
})

// ── 历史对话 ────────────────────────────────────────────────────────────────

describe('sessionSource', () => {
  const items = [
    { id: 's1', title: '裸键泛化到三块面板', when: '昨天' },
    { id: 's2', title: 'tabnum 探针', when: '3 天前' }
  ]
  const src = sessionSource(items, { resume: vi.fn() })

  it('★ 刻意没有「删掉」—— 侧栏那条是先确认再删的,键盘不该比鼠标更容易误删', () => {
    expect(src.actions.map((a) => a.label)).toEqual(['接着聊', '复制标题'])
  })

  it('「接着聊」一次只能一条(它要开一个新标签)', () => {
    expect(src.actions[0].bulk).toBe(false)
  })

  it('复制标题:多条一行一条 —— 那正是要粘出去的形状', () => {
    clipboard.writeText.mockClear()
    src.actions[1].run(items)
    expect(clipboard.writeText).toHaveBeenCalledWith('裸键泛化到三块面板\ntabnum 探针')
  })
})

// ── 项目 ────────────────────────────────────────────────────────────────────

describe('projectSource', () => {
  const noop = vi.fn()
  const projs = [
    { id: 'general', name: '日常工作台', dir: '/home/me/日常', open: true, current: false, busy: false, nth: 1 },
    { id: 'pA', name: '路人日记皮肤', dir: '/w/journal', open: true, current: true, busy: false, nth: 2 },
    { id: 'pB', name: '待办自动打标签', dir: '/w/autotag', open: true, current: false, busy: true, nth: 3 },
    { id: 'pC', name: '归档的老项目', dir: '/w/old', open: false, current: false, busy: false, nth: 4 }
  ]
  const src = projectSource(projs, { open: noop, mac: true })

  // ★ 这一条是这个源**存在的理由**:⌘/ ⌘⇧/ 只在标签条上那几个之间绕,关掉的项目
  //   键盘上再也回不去。漏掉它的话这块面板和那对直接键就是同一个东西。
  it('★ 关着的项目也在候选里 —— 它是 `p d` 关掉之后唯一的键盘回头路', () => {
    const ids = sync(src.candidates('')).map((p) => p.id)
    expect(ids).toContain('pC')
    // 「日常」也在 —— 标签条上它单独钉着,但键盘入口没有"钉住"这回事。
    expect(ids).toContain('general')
  })

  it('按名字筛,走的是共用那套打分(拼音兜底一起)', () => {
    expect(sync(src.candidates('日记')).map((p) => p.id)).toEqual(['pA'])
    expect(sync(src.candidates('lrrj')).map((p) => p.id)).toEqual(['pA'])
  })

  // 最右那一列四种写法,只有「编号」那一支是键帽,其余三支是**字**。少了 keyProse
  // 的话「已关闭」三个字会被套进一个键帽框里画出来。
  it('最右那列:当前 / 在跑 / 已关闭画成字,只有编号画成键帽', () => {
    const row = (id: string) => src.render(projs.find((p) => p.id === id)!, '')
    expect(row('pA').key).toBe('当前')
    expect(row('pB').key).toBe('在跑')
    expect(row('pC').key).toBe('已关闭')
    expect(row('general').key).toBe('⌘⌥1')
    for (const id of ['pA', 'pB', 'pC']) expect(row(id).keyProse, id).toBe(true)
    expect(row('general').keyProse).toBe(false)
  })

  // ★ 回车必须调 openProject 而不是 switchProject —— 后者对一个关着的项目会"切过去了、
  //   标签条上却没有它"。这个源里**大多数**候选恰好就是关着的那一类。
  it('★ 回车只带一个项目过去(bulk 关掉了 —— 一次切两个项目没有意义)', () => {
    const go = vi.fn()
    const s = projectSource(projs, { open: go, mac: true })
    expect(s.actions[0].bulk).toBe(false)
    s.actions[0].run([projs[3]])
    expect(go).toHaveBeenCalledWith('pC')
  })
})

// ── 运行命令(p T / p c / p u)─────────────────────────────────────────────────

describe('runCommandSource', () => {
  const cmd = (over: Partial<MergedCommand> & { id: string; label: string }): MergedCommand => ({
    source: 'npm',
    name: over.label,
    cwdRel: '',
    exec: `npm run ${over.id}`,
    body: '',
    doc: '',
    labelLocked: false,
    kind: 'test',
    target: 'nonprod',
    confirm: false,
    pinned: false,
    hidden: false,
    missing: false,
    isNew: false,
    ...over
  })
  const cmds = [
    cmd({ id: 'test', label: '跑单测', exec: 'vitest run' }),
    cmd({ id: 'test:e2e', label: '真机探针', exec: 'node e2e/probes.mjs' }),
    cmd({ id: 'test:cov', label: '覆盖率', exec: 'vitest run --coverage', confirm: true, cwdRel: 'packages/core' })
  ]
  const running = new Set(['test:e2e'])
  const src = runCommandSource(cmds, { run: vi.fn(), running })

  it('搜的是显示名,不是那行 shell', () => {
    expect(sync(src.candidates('单测')).map((c) => c.id)).toEqual(['test'])
    // 拼音兜底和别的源同一套。
    expect(sync(src.candidates('fgl')).map((c) => c.id)).toEqual(['test:cov'])
    // ★ `vitest` 只在 exec 里出现 —— 搜得到就说明这个源把 shell 也当搜索面了,
    //   而 `npm run` 这种词每条都有,那等于筛不动。
    expect(sync(src.candidates('vitest'))).toHaveLength(0)
  })

  it('★ meta 那列画的是真要执行的那行 —— 同一档里几条的区别常常只在这儿', () => {
    expect(src.render(cmds[0], '').meta).toBe('vitest run')
    // 有 cwdRel 的带上目录:monorepo 里两条同名脚本靠它分辨。
    expect(src.render(cmds[2], '').meta).toBe('packages/core/ · vitest run --coverage')
  })

  it('最右那列:在跑 / 要确认,而且永远是字不是键帽(命令没有自己的键位)', () => {
    expect(src.render(cmds[0], '').key).toBe('')
    expect(src.render(cmds[1], '').key).toBe('在跑')
    expect(src.render(cmds[2], '').key).toBe('要确认')
    for (const c of cmds) expect(src.render(c, '').keyProse, c.id).toBe(true)
  })

  // ★ 这个源**不判**"要不要先确认一次" —— 它把候选原样交回 App 的 runOne,
  //   那边一处判。在这儿自己跑掉的话,用户亲手勾上的那个确认就被一记字母绕过去了。
  it('★ 回车把命令原样交出去(bulk 关掉 —— 一次起两个进程没有意义)', () => {
    const run = vi.fn()
    const s = runCommandSource(cmds, { run, running })
    expect(s.actions[0].bulk).toBe(false)
    s.actions[0].run([cmds[2]])
    expect(run).toHaveBeenCalledWith(cmds[2])
  })
})

// ── 命令(M-x)────────────────────────────────────────────────────────────────

describe('commandSource', () => {
  it('★ 不列「取消」—— 面板一关它就没有东西可撤,选中等于空按', () => {
    const deps = cmdDeps({ recent: ['cancel', 'git-push'] })
    const ids = (src: ReturnType<typeof commandSource>): string[] => sync(src.candidates('')).map((c) => c.id)
    expect(ids(commandSource(deps))).not.toContain('cancel')
    expect(ids(commandHistorySource(deps)), '「命令历史」那一档也一样').toEqual(['git-push'])
  })

  it('★ 只列此刻真能执行的 —— 层栈说了算', () => {
    const global = sync(commandSource(cmdDeps()).candidates(''))
    const inEditor = sync(commandSource(cmdDeps({ layers: ['global', 'editor'] })).candidates(''))
    expect(inEditor.length).toBeGreaterThan(global.length)
    // 「保存文件」是 context 类、只在 editor 层活着 —— 全局那份里不该有它。
    expect(global.some((c) => c.id === 'save-file')).toBe(false)
    expect(inEditor.some((c) => c.id === 'save-file')).toBe(true)
  })

  it('★ 抬头里带着「此刻可执行 N」—— 那个数是这块面板与「找文件」最本质的差别', () => {
    const src = commandSource(cmdDeps())
    expect(src.title).toMatch(/^命令 · 此刻可执行 \d+$/)
    expect(src.title).toContain(String(sync(src.candidates('')).length))
  })

  it('★ 空查询串给了 idleLimit 就截,而且**报出截了几条**(静默截断是句假话)', () => {
    const src = commandSource(cmdDeps(), IDLE_MAX)
    const idle = sync(src.candidates(''))
    expect(idle).toHaveLength(IDLE_MAX)
    expect(src.overflow).toBeGreaterThan(0)
    // 打了字之后那个上限就不该再生效 —— 它管的是"还没打字",不是"命中太多"。
    const typed = sync(src.candidates('git'))
    expect(typed.length).toBeGreaterThan(0)
    expect(src.overflow).toBe(0)
  })

  it('最近用过的排最前', () => {
    const src = commandSource(cmdDeps({ recent: ['git-push'] }))
    expect(sync(src.candidates(''))[0].id).toBe('git-push')
  })

  it('★ M-x 两档:历史按跑的先后;下面那档不提前、但照样列着它', () => {
    const deps = cmdDeps({ recent: ['git-push', 'quick-open', 'save-file'] })
    // save-file 此刻(global 层)跑不了,不进历史
    expect(sync(commandHistorySource(deps).candidates('')).map((c) => c.id)).toEqual(['git-push', 'quick-open'])
    const all = sync(commandSource(deps, undefined, false).candidates('')).map((c) => c.id)
    expect(all).toContain('git-push')
    expect(all[0]).not.toBe('git-push')
  })

  it('⇥ 是说明:名字、中文、怎么按', () => {
    const src = commandSource(cmdDeps())
    const step = src.persist?.(commandById('find-file')!, '')
    expect(step).toEqual({ say: expect.stringMatching(/^find-file —— 找文件.*⌃X ⌃F/) })
  })

  it('英文 id 在主列、中文退成 meta(2026-08-14 用户要求的次序)', () => {
    const cmd = commandById('git-push')!
    const row = commandSource(cmdDeps()).render(cmd, 'push')
    expect(row.main).toBe('git-push')
    expect(row.meta).toBe(cmd.label)
    expect(row.mainHits?.length).toBeGreaterThan(0)
  })

  it('★ 「执行」一次只能对一条;「复制命令名」可以批量', () => {
    const src = commandSource(cmdDeps())
    expect(src.actions[0].label).toBe('执行')
    expect(src.actions[0].bulk).toBe(false)
    expect(src.actions[1].bulk).not.toBe(false)
  })

  it('执行**不自己干活**,把 id 交回去', () => {
    const run = vi.fn()
    const src = commandSource(cmdDeps({ run }))
    src.actions[0].run([commandById('git-push')!])
    expect(run).toHaveBeenCalledWith('git-push')
  })

  it('★ ⌃U 5 M-x:数字只归选中的那一条,用掉、取消之后再开回来都不带着,名字上也不写', () => {
    const got: (number | null)[] = []
    const open = (given: Given): ReturnType<typeof mxSession> =>
      mxSession(given, (arg) => cmdDeps({ run: () => got.push(numberOf(arg())) }))
    const pick = (s: ReturnType<typeof mxSession>): void => void s.sources[1].actions[0].run([commandById('git-push')!])
    // helm-resume 就是把整份摊开再开一次(helm.tsx 的 resumeHelm)。
    const resumed = (s: ReturnType<typeof mxSession>): string => ({ ...s }).name

    const s = open(5)
    expect(s.name).toBe('5 M-x')
    pick(s)
    expect(resumed(s)).toBe('M-x')
    pick(s)
    const dropped = open(5)
    dropped.onCancel?.()
    expect(resumed(dropped)).toBe('M-x')
    pick(dropped)
    expect(got).toEqual([5, null, null])
    expect(open(null).name).toBe('M-x')
    // 面板里又按了 ⌃7 再回车:后说的那个算(真 helm 的 `(or helm-current-prefix-arg …)`)。
    pushDigitKey(7)
    takeFullArg()
    pick(open(5))
    dropUsedArg()
    expect(got.at(-1)).toBe(7)
    got.pop()
    // 光一个 ⌃U 不写成「4」:它对有的命令不是「四次」。
    expect(open({ n: 4, given: true, bare: true }).name).toBe('C-u M-x')
    expect(open(-3).name).toBe('-3 M-x')
  })
})

// ── 项目全文搜索(helm-ag)──────────────────────────────────────────────────

describe('helm-ag 命中行的高亮(agHighlights)', () => {
  // **不要**用 matchRanges:后者命中不了就退化成逐字符的子序列匹配,在一行代码上会把
  // 散落各处的单个字母全点亮 —— 看起来像坏了。
  const hl = (q: string, text: string) => agHighlights(parseAgQuery(q), text)
  it('★ 一行里出现几次就亮几处,全小写时不区分大小写', () => {
    //                       ↓8                  ↓24
    expect(hl('point', 'recenterPoint(scope) // point')).toEqual([
      [8, 13],
      [24, 29]
    ])
  })

  it('★ 匹配不上就一处都不亮 —— **不退化成子序列**', () => {
    // 'pnt' 的三个字母在这行里都找得到、顺序也对 —— 子序列匹配会点亮三处散点。
    expect(hl('pnt', 'recenterPoint(scope)')).toEqual([])
  })

  it('空查询串给空', () => {
    expect(hl('  ', 'whatever')).toEqual([])
  })
})

describe('agSource', () => {
  const hits = [
    { path: 'src/a.ts', line: 3, preview: 'const point = 1' },
    { path: 'src/a.ts', line: 9, preview: '  return point' },
    { path: 'src/deep/b.ts', line: 41, preview: 'import { point }' }
  ]
  const deps = { open: vi.fn(), attach: vi.fn(), narrow: vi.fn(), edit: vi.fn() }

  it('★★ 一张平铺的单子,顺序就是后端给的顺序(不按命中条数重排、不按文件截)', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ path: 'src/big.ts', line: i + 1, preview: `point ${i}` }))
    const src = agSource([...hits, ...many], deps)
    expect(() => assertSource(src)).not.toThrow()
    expect(sync(src.candidates('point'))).toHaveLength(33)
    expect(src.title).toBe('命中 · 3 个文件')
  })

  it('★ 身份带路径 —— 不带的话两个文件的同一行号会被当成同一条候选(标记就串了)', () => {
    const src = agSource([hits[0], { ...hits[2], line: 3 }], deps)
    expect(new Set(sync(src.candidates('')).map(src.keyOf)).size).toBe(2)
  })

  it('★ ← / → 按文件跳', () => {
    const src = agSource(hits, deps)
    expect(hits.map((h) => src.groupOf?.(h))).toEqual(['src/a.ts', 'src/a.ts', 'src/deep/b.ts'])
  })

  it('★ `路径:行号` 在主列、命中那行正文在 meta,亮的是命中那几处', () => {
    const row = agSource(hits, deps).render(hits[0], 'point')
    expect(row.main).toBe('src/a.ts:3')
    expect(row.meta).toBe('const point = 1')
    expect(row.metaHits).toEqual([[6, 11]])
    expect(row.title).toBe('src/a.ts:3  const point = 1')
  })

  it('★ 三个宽度才搜,汉字算两个', () => {
    expect(['ab', '会', 'a b'].map(agWide)).toEqual([false, false, false])
    expect(['abc', '会议', '会a', 'a bc'].map(agWide)).toEqual([true, true, true, true])
  })

  it('★★ candidates 不再本地筛一遍 —— 筛已经由后端做完了', () => {
    // 拿一个和任何 preview 都对不上的查询串:本地再筛一层的话这里会变成 0 条,
    // 而屏幕上的表现是"面板列出来的比真实命中少",没有任何报错。
    const src = agSource(hits, deps)
    expect(sync(src.candidates('完全对不上的东西'))).toHaveLength(3)
  })

  it('★ 不自动跟随 —— follow 走的是编辑器的 openFile,方向键不该去踩「有未保存改动」那道关卡', () => {
    const src = agSource(hits, deps)
    expect(typeof src.follow).toBe('function')
    expect(src.followAuto).toBe(false)
  })

  it('★ 「跳过去」一次只能一处(编辑器只有一个光标),后面几条可以批量', () => {
    const src = agSource(hits, deps)
    expect(src.actions.map((a) => a.label)).toEqual(['跳过去', '@ 进对话', '复制 路径:行号', '只搜这个目录', '批量编辑'])
    expect(src.actions[0].bulk).toBe(false)
    expect(src.actions[1].bulk).not.toBe(false)
    expect(src.actions[3].bulk).toBe(false)
  })

  it('★ 「跳过去」把**行号**一起交出去 —— 只给路径的话它就退化成一个更难用的「找文件」', () => {
    deps.open.mockClear()
    const src = agSource(hits, deps)
    src.actions[0].run([hits[1]])
    expect(deps.open).toHaveBeenCalledWith('src/a.ts', 9)
  })

  it('★ @ 进对话:同一个文件里标了两处只挂一次(附件的单位是文件)', () => {
    deps.attach.mockClear()
    const src = agSource(hits, deps)
    src.actions[1].run([hits[0], hits[1]])
    expect(deps.attach).toHaveBeenCalledTimes(1)
    expect(deps.attach).toHaveBeenCalledWith('src/a.ts')
  })

  it('★ 批量编辑:⌃C ⌃E,没标记就吃整个源,整串命中原样交出去', () => {
    deps.edit.mockClear()
    const a = agSource(hits, deps).actions[4]
    expect(a.chord).toBe('ctrl+c ctrl+e')
    expect(a.whole).toBe(true)
    a.run([hits[0], hits[2]])
    expect(deps.edit).toHaveBeenCalledWith([hits[0], hits[2]])
  })

  it('复制的是 `路径:行号` —— 那是能直接粘进对话的形状', () => {
    clipboard.writeText.mockClear()
    const src = agSource(hits, deps)
    src.actions[2].run([hits[0], hits[2]])
    expect(clipboard.writeText).toHaveBeenCalledWith('src/a.ts:3\nsrc/deep/b.ts:41')
  })

  it('★ 「只搜这个目录」交出去的是**目录**,不是那个文件', () => {
    deps.narrow.mockClear()
    agSource(hits, deps).actions[3].run([hits[2]])
    expect(deps.narrow).toHaveBeenCalledWith('src/deep')
  })
})

// P3-1 从 App.tsx 挪过来的装配函数——除了 `run`,都是纯计算,钉的是两处派生:
// `leaderSig` 是不是真的从 `bindings['leader']` 读(而不是要调用方另传一份、
// 两处各传一份迟早对不上),`leaderKeys` 是不是真的过了 effectiveLeaderKeys
// (调用方传原始覆盖表就该拿到套完默认值的那份,不是覆盖表本身)。
describe('buildCommandSourceDeps', () => {
  const bindings = defaultKeybindings('darwin')

  it('leaderSig 从 bindings.leader 派生', () => {
    const deps = buildCommandSourceDeps({
      layers: ['global'],
      bindings,
      rawLeaderKeys: {},
      recent: [],
      mac: true,
      run: vi.fn()
    })
    expect(deps.leaderSig).toBe(bindings['leader'])
  })

  it('★ leaderKeys 套了 effectiveLeaderKeys——传空覆盖表也拿到默认值,不是空表本身', () => {
    const deps = buildCommandSourceDeps({
      layers: ['global'],
      bindings,
      rawLeaderKeys: {},
      recent: [],
      mac: true,
      run: vi.fn()
    })
    expect(deps.leaderKeys).toEqual(DEFAULT_LEADER_KEYS)
  })

  it('用户覆盖能盖掉默认值', () => {
    const deps = buildCommandSourceDeps({
      layers: ['global'],
      bindings,
      rawLeaderKeys: { 'git-push': 'g p x' },
      recent: [],
      mac: true,
      run: vi.fn()
    })
    expect(deps.leaderKeys?.['git-push']).toBe('g p x')
  })

  it('layers/recent/mac/run 原样透传', () => {
    const run = vi.fn()
    const deps = buildCommandSourceDeps({
      layers: ['global', 'editor'],
      bindings,
      rawLeaderKeys: {},
      recent: ['git-push'],
      mac: false,
      run
    })
    expect(deps.layers).toEqual(['global', 'editor'])
    expect(deps.recent).toEqual(['git-push'])
    expect(deps.mac).toBe(false)
    expect(deps.run).toBe(run)
  })
})

describe('commandKeyHint', () => {
  const base = { bindings: defaultKeybindings('darwin'), leaderKeys: DEFAULT_LEADER_KEYS, leaderSig: 'alt+m', mac: true }

  it('★ 直接键和前缀路径两样都有就都画,只有一样就画那一样', () => {
    expect(commandKeyHint(commandById('save-file')!, base)).toEqual(['⌘S', '⌥M f s'])
    // 找文件只有 C-x C-f 这一条路。
    expect(commandKeyHint(commandById('find-file')!, base)).toEqual(['⌃X ⌃F'])
    expect(commandKeyHint(commandById('quick-open')!, base)).toEqual(['⌥M p f'])
  })

  it('主键和主路径都清空了,才轮到附加键;附加键也被人占走就什么都不画', () => {
    const save = commandById('save-file')!
    const bindings = { ...base.bindings, 'save-file': '' }
    const leaderKeys = { ...base.leaderKeys, 'save-file': '' }
    expect(commandKeyHint(save, { ...base, leaderKeys }), '有主键就不轮到附加键').toEqual(['⌘S'])
    expect(commandKeyHint(save, { ...base, bindings })).toEqual(['⌥M f s'])
    expect(commandKeyHint(save, { ...base, bindings, leaderSig: '' }), '前缀键清空了,那条路径按不出来').toEqual(['⌃X ⌃S'])
    expect(commandKeyHint(save, { ...base, bindings, leaderKeys })).toEqual(['⌃X ⌃S'])
    const taken = { ...leaderKeys, 'git-push': 'ctrl+x ctrl+s', 'git-pull': 'ctrl+x s' }
    expect(commandKeyHint(save, { ...base, bindings, leaderKeys: taken })).toEqual([])
    expect(commandKeyHint(commandById('undo')!, { ...base, bindings: { ...bindings, undo: '' } })).toEqual(['⌃⇧-'])
  })

  it('终端里归 shell 的那几记不画,退到前缀路径;还归 Selena 的照画', () => {
    const inTerm = { ...base, layers: ['global', 'terminal'] as const }
    expect(commandKeyHint(commandById('goto-definition')!, inTerm)).toEqual(['⌥M j d'])
    expect(commandKeyHint(commandById('run-command')!, inTerm)[0]).toBe('⌥X')
    expect(commandKeyHint(commandById('select-tab')!, inTerm)).toEqual(commandKeyHint(commandById('select-tab')!, base))
    expect(commandKeyHint(commandById('goto-definition')!, { ...base, layers: ['global', 'editor'] })).toEqual(['⌥.', '⌥M j d'])
  })

  it('前缀键关着:走前缀的一条都不画', () => {
    expect(commandKeyHint(commandById('save-file')!, { ...base, leaderKeys: null })).toEqual(['⌘S'])
    expect(commandKeyHint(commandById('find-file')!, { ...base, leaderKeys: null })).toEqual([])
  })

  it('★ 两者都没有时给空的,**不画占位符** —— "没有键位"本来就该看起来什么都没有', () => {
    expect(commandKeyHint(commandById('git-fetch')!, { ...base, leaderKeys: {} })).toEqual([])
  })
})

// ── 文件源的 `fixed` 那一支 ──────────────────────────────────────────────────
//
// 正文里 `skins/{selena,mint,ink}.css` 那种一名多指的写法,点下去时**哪几个文件真的
// 存在已经算出来了**(file-mentions.ts 的 ⓪)。这一支就是"把那个结论原样摆出来"——
// 它和 ⌘P 的区别不在长相,在**信息量**:⌘P 是"你自己找",这个是"就这几条"。
//
// 这三条钉的都是**错了不会报错**的事:发了 IPC 一样出结果、池子被换成全量索引也一样出
// 结果(只是混进一堆邻居文件)、顺序错了更是一声不响。
describe('fileSource —— 给了 fixed 就只在这几条里挑', () => {
  const deps = () => ({ open: vi.fn(), attach: vi.fn() })
  // 正文里写的顺序:selena 在 mint 前面(`{selena,ink,mint}` 那种写法里 ink 不存在)。
  const fixed = ['src/renderer/src/skins/selena.css', 'src/renderer/src/skins/mint.css']

  it('★ 候选恒定是给的那几条,顺序照原样,而且一趟 IPC 都不发', () => {
    listAllFiles.mockClear()
    const src = fileSource('p1', deps(), undefined, fixed)
    // 用 `sync` 是断言的一部分:fixed 那支没有"等索引回来"这回事 —— 面板一进去
    // 这两条就在眼前,不该先闪一下「正在找…」。
    expect(sync(src.candidates(''))).toEqual(fixed)
    expect(listAllFiles).not.toHaveBeenCalled()
  })

  it('仍然按查询串筛/排,只是池子小', () => {
    const src = fileSource('p1', deps(), undefined, fixed)
    expect(sync(src.candidates('mint'))).toEqual(['src/renderer/src/skins/mint.css'])
    // 池子里没有的东西不许冒出来 —— 全量索引里有 `a/b.ts`,这儿必须一条都不给。
    expect(sync(src.candidates('b.ts'))).toEqual([])
  })

  it('不给 fixed 还是走全量索引(⌘P 那条老路一个字没变)', async () => {
    listAllFiles.mockClear()
    const src = fileSource('p1', deps())
    expect(await src.candidates('')).toEqual(['a/b.ts', 'c.ts'])
    expect(listAllFiles).toHaveBeenCalledTimes(1)
  })

  it('动作串还是同一份(纪律 ③:换个入口不许换动作)', () => {
    const d = deps()
    const src = fileSource('p1', d, undefined, fixed)
    assertSource(src)
    src.actions[0].run([fixed[0]])
    expect(d.open).toHaveBeenCalledWith(fixed[0])
  })
})

// ── 文件源的**分档装配**(`⌥M p f` 的「新文件」/「最近打开」/「文件」)────────────
//
// 三档是**同一个源**的三次装配(FileSourceOpts),不是三个源 —— 所以这一组盯的是那几个
// 旋钮:抬头/id 换得掉、上限拦得住、去重减得对、相对时间画在第 5 列而且**不是键帽**。
// 全都是错了不会报错的事:id 撞了只表现成"标记会连带点亮另一档的同一行"。
describe('fileSource —— 分档那几个旋钮', () => {
  const deps = () => ({ open: vi.fn(), attach: vi.fn() })
  const table = ['docs/plans/a.md', 'src/App.tsx', 'src/styles.css']

  it('id / title 换得掉 —— 同一面板里两档不许同 id(标记的身份就是 id + 候选)', () => {
    const src = fileSource('p1', deps(), undefined, table, { id: 'file-fresh', title: '新文件' })
    expect([src.id, src.title]).toEqual(['file-fresh', '新文件'])
    // 不给就还是老样子(⌘P 那条老路一个字没变)。
    const plain = fileSource('p1', deps(), undefined, table)
    expect([plain.id, plain.title]).toEqual(['file', '文件'])
  })

  it('★ 收着只发生在空串那一屏 —— 一打字就把命中**全部**列出来,一条都不许藏', () => {
    // 用户 2026-09-08:「最近打开和新方案我不希望隐藏」。分档那两档如果打了字还有上限,
    // 就会出现"命中 3 条、这档画 2 条,剩 1 条又被「文件」档的 exclude 减掉" —— 那个文件
    // 在整块面板上哪儿都不在。所以这两档的数走 idleLimit,不是硬上限。
    const src = fileSource('p1', deps(), 2, table)
    expect(sync(src.candidates(''))).toHaveLength(2)
    expect(src.overflow, '空串收着,但照实报还有 1 条').toBe(1)
    // 'src' 命中 App.tsx 与 styles.css 两条(都在 src/ 下),空串那个 2 不再拦。
    expect(sync(src.candidates('src'))).toHaveLength(2)
    expect(src.overflow, '打了字就没有截断可报了').toBe(0)
  })

  it('exclude 把上面几档画过的减掉', () => {
    const src = fileSource('p1', deps(), undefined, table, {
      exclude: new Set(['docs/plans/a.md'])
    })
    expect(sync(src.candidates(''))).toEqual(['src/App.tsx', 'src/styles.css'])
  })

  it('★ when 画在第 5 列,而且带 keyProse —— 少了它那句中文会被画成一枚键帽', () => {
    const src = fileSource('p1', deps(), undefined, table, {
      when: (p) => (p === 'src/App.tsx' ? '12 分钟前' : undefined)
    })
    const row = src.render('src/App.tsx', '')
    expect(row.key).toBe('12 分钟前')
    expect(row.keyProse, 'helm.tsx 那一列默认按键帽画').toBe(true)
    // 没时间的行留空 —— **不画占位符**(同 HelmRow.key 那条)。
    expect(src.render('src/styles.css', '').key).toBeUndefined()
  })

  it('★ idlePool:空串列「最近碰过的那几条」,一打字就回到全量索引', async () => {
    const src = fileSource('p1', deps(), IDLE_MAX, undefined, { idlePool: ['c.ts'] })
    // 先把索引等回来(工厂里那趟 IPC),否则第一次 candidates 是个 Promise。
    await src.candidates('')
    expect(sync(src.candidates('')), '空串给的是最近那份').toEqual(['c.ts'])
    expect(sync(src.candidates('b')), '打了字就回到 a/b.ts + c.ts 那个池子').toEqual(['a/b.ts'])
  })

  it('★ 走 idlePool 时"还有几条没列"的分母是**整个索引** —— 否则抬头读作「这项目只有 1 个文件」', async () => {
    const src = fileSource('p1', deps(), IDLE_MAX, undefined, { idlePool: ['c.ts'] })
    await src.candidates('')
    expect(sync(src.candidates(''))).toHaveLength(1)
    // 索引里 2 条(a/b.ts + c.ts),这一屏画了 1 条 → 还有 1 条没列。
    // ⚠️ 分母是**画了几行**,不是那个上限 —— 上限 6 而只画了 1 行时,按上限算就少报 5 条。
    expect(src.overflow).toBe(1)
  })

  it('★ idlePool 是空数组(还没碰过任何文件)时回落到索引 —— 不然整个「文件」源从面板上消失', async () => {
    const src = fileSource('p1', deps(), IDLE_MAX, undefined, { idlePool: [] })
    await src.candidates('')
    // 改前:`[]` 是 truthy,空串那一屏量的是空池 → 0 行 → 渲染层 return null。
    expect(sync(src.candidates('')), '空池不换,列索引本身').toEqual(['a/b.ts', 'c.ts'])
    expect(src.overflow).toBe(0)
  })

  it('recent 只在同档内排序(弱信号)—— 详细边界在 shared/path-match.test.ts', () => {
    const src = fileSource('p1', deps(), undefined, table, { recent: ['src/styles.css'] })
    // 'sr' 在 App.tsx / styles.css 两条的路径里都是连续命中(1 档),同档 → 最近那条在前。
    expect(sync(src.candidates('src'))[0]).toBe('src/styles.css')
  })
})

// ── 文件源:索引满了要在抬头上说出来(2026-12-11)────────────────────────────
//
// 索引 5 万条封顶。满了之后,封顶之外的文件在这个面板里搜不到 —— 而"搜不到"和"不存在"
// 在界面上长得一模一样。所以满了就必须说,没满 / 问不到就什么都不加。
describe('fileSource —— 索引满了的提示', () => {
  const deps = () => ({ open: vi.fn(), attach: vi.fn() })
  const full = { source: 'git', capped: true, cap: 50_000, nestedRepos: 478, nestedListed: 412 }

  it('indexCapNote:没满 / null 不说;满了写封顶和嵌套仓库收了几个;没有嵌套仓库就写"其余没收"', () => {
    expect(indexCapNote(null)).toBe('')
    expect(indexCapNote({ ...full, capped: false } as never)).toBe('')
    expect(indexCapNote(full as never)).toBe('索引满 5 万条,嵌套仓库收了 412/478 个')
    expect(indexCapNote({ source: 'walk', capped: true, cap: 50_000, nestedRepos: 0, nestedListed: 0 })).toBe('索引满 5 万条,其余没收')
    // 不是整万的封顶(测试里调小过)照原数写,不写成「0.005 万」。
    expect(indexCapNote({ ...full, cap: 50 } as never)).toBe('索引满 50 条,嵌套仓库收了 412/478 个')
  })

  it('★ 满了:候选回来那一刻抬头已经带上提示(面板画这一档的第一帧读的就是 title)', async () => {
    indexStatus.mockImplementationOnce(() => Promise.resolve(full))
    const src = fileSource('p1', deps(), undefined, undefined, { title: '文件' })
    expect(src.title).toBe('文件')
    expect(await src.candidates('')).toEqual(['a/b.ts', 'c.ts'])
    expect(src.title).toBe('文件 · 索引满 5 万条,嵌套仓库收了 412/478 个')
    expect(indexStatus).toHaveBeenLastCalledWith('p1')
  })

  it('★ 问状态失败(老节点不认这条 op / IPC 抛)不赔上列表', async () => {
    indexStatus.mockImplementationOnce(() => Promise.reject(new Error('不认识的 op')))
    const src = fileSource('p1', deps())
    expect(await src.candidates('')).toEqual(['a/b.ts', 'c.ts'])
    expect(src.title).toBe('文件')
  })

  it('fixed 那一支连状态也不问(一趟 IPC 都不发)', () => {
    indexStatus.mockClear()
    fileSource('p1', deps(), undefined, ['x.ts'])
    expect(indexStatus).not.toHaveBeenCalled()
  })

  it('★ 截掉几条照实报 —— 走 rankIndex 的 total 之后,命中 > 上限时 overflow = 总数 − 画了几行', async () => {
    const many = Array.from({ length: 250 }, (_, i) => `src/f${i}.ts`)
    listAllFiles.mockImplementationOnce(() => Promise.resolve(many))
    const src = fileSource('p1', deps())
    const got = await src.candidates('f')
    expect(got).toHaveLength(100)
    expect(src.overflow).toBe(150)
    // 同一个源连着打字(递增收窄那条路):结果仍然对。
    expect(sync(src.candidates('f1'))).toEqual(
      ['src/f1.ts', ...many.filter((p) => /\/f1\d/.test(p)).sort((a, b) => a.length - b.length || many.indexOf(a) - many.indexOf(b))].slice(0, 100)
    )
  })
})

// ── 引用(⌥⇧/)────────────────────────────────────────────────────────────────

describe('referenceSource', () => {
  const items = [
    { file: 'src/main/foo.ts', line: 10, column: 2, serverId: 'ts', preview: 'export function foo() {}' },
    // 没有 preview(读不到那一行文本的退路)。
    { file: 'src/renderer/bar.ts', line: 20, column: 1, serverId: 'ts2' }
  ]
  const deps = { preview: vi.fn(), go: vi.fn() }
  const src = referenceSource(items, deps)

  it('立得住(有动作、动作键不重复)', () => {
    expect(() => assertSource(src)).not.toThrow()
  })

  it('★ 主文本是 preview 那一行代码,不是文件名', () => {
    expect(src.render(items[0], '').main).toBe('export function foo() {}')
    // 分辨力:如果主文本改成文件名,这里就会读成 'bar.ts' 而不是磁盘上那一行代码。
    expect(src.render(items[0], '').main).not.toBe('foo.ts')
  })

  it('★ preview 缺席时退回「第 N 行」,不是空串 —— 空的主文本在单子上是一行看不见的东西', () => {
    const row = src.render(items[1], '')
    expect(row.main).toBe('第 20 行')
    expect(row.main).not.toBe('')
  })

  it('★ 排序字符串里带整条路径 —— 输目录名能筛到,输代码内容也能筛到', () => {
    // 只有 items[0] 在 'src/main' 目录下。
    expect(sync(src.candidates('src/main')).map((c) => c.file)).toEqual(['src/main/foo.ts'])
    // 只有 items[0] 的 preview 含这几个字。
    expect(sync(src.candidates('export function')).map((c) => c.file)).toEqual(['src/main/foo.ts'])
  })

  it('★ 键里带 serverId —— 同一处位置两个 server 各给一条时不许被当成同一条', () => {
    const a = { file: 'a.ts', line: 1, column: 1, serverId: 'ts' }
    const b = { file: 'a.ts', line: 1, column: 1, serverId: 'eslint' }
    expect(src.keyOf(a)).not.toBe(src.keyOf(b))
  })

  it('markable 关掉,follow 自动预览,回车只能跳一条(同 definitionSource 的取舍)', () => {
    expect(src.markable).toBe(false)
    expect(src.followAuto).toBe(true)
    expect(src.actions[0].bulk).toBe(false)
    src.actions[0].run([items[0]])
    expect(deps.go).toHaveBeenCalledWith(items[0])
  })
})

// ── 文件内的符号(⌥M j s)──────────────────────────────────────────────────────

describe('symbolSource', () => {
  const deps = { preview: vi.fn(), go: vi.fn() }

  it('立得住(有动作、动作键不重复)', () => {
    const src = symbolSource(
      [{ name: 'foo', kind: 12, line: 1, column: 1, serverId: 'ts', depth: 0 }],
      deps
    )
    expect(() => assertSource(src)).not.toThrow()
  })

  it('★ keyOf 带 serverId —— 两个 server 给同名符号时是两条,不是一条', () => {
    const a = { name: 'foo', kind: 12, line: 1, column: 1, serverId: 'ts', depth: 0 }
    const b = { name: 'foo', kind: 12, line: 1, column: 1, serverId: 'eslint', depth: 0 }
    const src = symbolSource([a, b], deps)
    // 分辨力:去掉 keyOf 里的 serverId 之后,这两条的键会完全一样 —— 它们在
    // name/line/column/depth 上本来就相同,唯一能分开的就是 serverId。
    expect(src.keyOf(a)).not.toBe(src.keyOf(b))
  })

  it('★ symbolIndent 用全角空格(U+3000)缩进,depth 封到 4 层', () => {
    const src = symbolSource(
      [
        { name: 'top', kind: 12, line: 1, column: 1, serverId: 'ts', depth: 0 },
        { name: 'nested', kind: 6, line: 5, column: 1, serverId: 'ts', depth: 2 },
        { name: 'waydeep', kind: 6, line: 9, column: 1, serverId: 'ts', depth: 9 }
      ],
      deps
    )
    expect(src.render({ name: 'top', kind: 12, line: 1, column: 1, serverId: 'ts', depth: 0 }, '').main).toBe('top')
    // 两层缩进 = 两个全角空格,不是两个半角空格。
    const nestedMain = src.render({ name: 'nested', kind: 6, line: 5, column: 1, serverId: 'ts', depth: 2 }, '').main
    expect(nestedMain).toBe('　　nested')
    expect(nestedMain).not.toBe('  nested') // 半角空格版本会长这样,必须不是
    // depth 9 被封到 4 层,不是画 9 层缩进。
    const deepMain = src.render({ name: 'waydeep', kind: 6, line: 9, column: 1, serverId: 'ts', depth: 9 }, '').main
    expect(deepMain).toBe('　　　　waydeep')
  })

  // ⚠️ 「排序字符串不带缩进」本来想用全角空格去查来证明 —— 但 `rankCandidates` 在
  //    query trim 之后就短路成"空查询串原样返回全部"(JS `trim()` 本身就会吃掉
  //    U+3000,这条全角空格永远到不了 rankPath 那一层)。继续查下去发现:对不含 '/'
  //    的候选,`rankPath` 的 base/full-path 两档本来就是同一次 `includes` 判断,
  //    缩进是不是前缀不影响子串匹配的有无。也就是说"排序文本带不带缩进"在
  //    **当前这套打分算法下**是黑盒等价的,写不出有分辨力的用例 —— 老实记一笔,不留一条看着像验证、实际点不中任何改动的假阳性用例。
  it('带缩进的深层符号仍然能用纯符号名筛到(不依赖缩进字符)', () => {
    const src = symbolSource([{ name: 'deepfn', kind: 12, line: 3, column: 1, serverId: 'ts', depth: 2 }], deps)
    expect(sync(src.candidates('deepfn'))).toHaveLength(1)
  })

  it('markable 关掉,follow 自动预览,回车只能跳一条(落点是就地挪光标,不是开新文件)', () => {
    const go = vi.fn()
    const src = symbolSource([{ name: 'foo', kind: 12, line: 1, column: 1, serverId: 'ts', depth: 0 }], {
      preview: vi.fn(),
      go
    })
    expect(src.markable).toBe(false)
    expect(src.followAuto).toBe(true)
    expect(src.actions[0].bulk).toBe(false)
    src.actions[0].run([{ name: 'foo', kind: 12, line: 1, column: 1, serverId: 'ts', depth: 0 }])
    expect(go).toHaveBeenCalledTimes(1)
  })
})

describe('文件动作(ops)', () => {
  const ops = { trash: vi.fn(), rename: vi.fn(), copy: vi.fn(), ag: vi.fn() }
  const attach = vi.fn()
  const src = fileSource('p', { open: vi.fn(), attach, ops })

  it('★ 四条都带组合键,改名和搜目录一次只能对一条', () => {
    expect(() => assertSource(src)).not.toThrow()
    const by = Object.fromEntries(src.actions.filter((a) => a.chord).map((a) => [a.chord, a.bulk !== false]))
    expect(by).toEqual({ 'ctrl+s': false, 'alt+shift+r': false, 'alt+shift+c': true, 'alt+shift+d': true })
  })

  it('★ 「在这个目录里搜」给的是目录;项目根不许删', () => {
    src.actions.find((a) => a.chord === 'ctrl+s')?.run(['src/a.ts'])
    expect(ops.ag).toHaveBeenCalledWith('src')
    const del = src.actions.find((a) => a.chord === 'alt+shift+d')
    del?.run([''])
    expect(ops.trash).not.toHaveBeenCalled()
    del?.run(['a.ts', 'b.ts'])
    expect(ops.trash).toHaveBeenCalledWith(['a.ts', 'b.ts'])
  })
})
