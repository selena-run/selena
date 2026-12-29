// @vitest-environment jsdom
//
// 工具条的闸。守的是**约定**,不是像素:
//   ① 生产部署要两步确认,而且 4 秒不动、切项目都要撤销 —— 三条各对应一种真会发生的误发;
//   ② 浮层开着时原生预览必须让位,否则症状是「点了没反应」(浮层其实渲染了,只是被盖住);
//   ③ 空态不能是 0 高 —— 用户按了 ⌘⌥T 却什么都没出现,只会以为快捷键坏了;
//   ④ 条上只放钉住的:隐藏 / 消失 / 已经是预览命令的都不上(最后一条是防两个入口起同一个
//      dev server 抢端口)。
//
// 跟着 task-row.test.tsx 的做法:文件级 docblock 单独开 jsdom,**不引 @testing-library**,
// 直接 react-dom/client。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { MergedCommand } from '../../shared/run-commands'
import type { GitRepoStatus } from '../../shared/git'

// ⚠️ ui-shared 在**模块加载时**就读 window.api.platform,所以桥必须在 import 之前立好 ——
// 静态 import 会被提到文件顶,只能动态 import。
let list: MergedCommand[] = []
/** 这一轮 `run.list` 要不要带一句「读不到那台节点」。空 = 这份表是完整的。 */
let listError = ''
/**
 * 「这排按钮在哪儿跑」。**null = 本机项目**(main 不给这个字段),那时候条上不该有这枚开关。
 * 远程项目一律有,`hostExecReady` 决定它是不是灰的。
 */
let hostChoice: { remote: boolean; onHost: boolean; hostExecReady: boolean } | null = null
/** 左侧那条状态读到的仓库。默认干净 —— 大多数用例根本不关心它。 */
let repo: GitRepoStatus = {
  isRepo: true,
  branch: 'main',
  unborn: false,
  files: [],
  ahead: 0,
  behind: 0,
  hasUpstream: true,
  stashes: 0,
  prefix: ''
}
const api = {
  platform: 'darwin',
  run: {
    // ⚠️ 这两条回的是 `{ list, error? }` 三态(shared/api/run.ts):远程项目读不到引擎时
    // 要能和「这个项目确实没有命令」分开说。`listError` 那一路用例直接改这个返回值。
    list: vi.fn(async () => ({ list, ...(listError ? { error: listError } : {}), ...(hostChoice ? { host: hostChoice } : {}) })),
    refresh: vi.fn(async () => ({ list, ...(listError ? { error: listError } : {}), ...(hostChoice ? { host: hostChoice } : {}) })),
    // main 是这枚开关的**唯一权威**:它回什么开关就显示什么(渲染层不做乐观翻转)。
    // 桩照那条规则来 —— 通道关着时把 true 打回 false,和 run-ipc 里 hostChoiceFor 一样。
    setOnHost: vi.fn(async (_pid: string, value: boolean) => {
      if (!hostChoice) return null
      hostChoice = { ...hostChoice, onHost: value && hostChoice.hostExecReady }
      return hostChoice
    }),
    markSeen: vi.fn(async () => undefined),
    setOverride: vi.fn(async () => list),
    setOrder: vi.fn(async () => list),
    forget: vi.fn(async () => list),
    autoName: vi.fn(async () => list)
  },
  fs: { onChanged: vi.fn(() => () => undefined) },
  git: { status: vi.fn(async () => repo), onChanged: vi.fn(() => () => undefined) },
  // 最左那颗引擎药丸(ProjectEngine)挂载时就去问一次引擎表。这里给空表 = 「只有本机」,
  // 工具条自己的用例一个都不关心它 —— 但**桥必须有**:`window.api.harness` 不存在的话
  // 那个 useEffect 会同步抛 TypeError,把整棵树带崩,而报错读起来跟工具条毫无关系。
  harness: { list: vi.fn(async () => []) }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { ProjectToolbar } = await import('./project-toolbar')
const { useProjectCommands } = await import('./useProjectCommands')
const { usePreviewPopover } = await import('./preview-popover')
const { DEFAULT_HARNESS_CAPS } = await import('./harness-caps')

// ── 造数据 ────────────────────────────────────────────────────────────────────

function cmd(p: Partial<MergedCommand> & { id: string; label: string }): MergedCommand {
  return {
    source: 'make',
    name: p.id.split(':').pop() ?? '',
    cwdRel: '',
    exec: `make ${p.id.split(':').pop() ?? ''}`,
    body: '',
    doc: '',
    labelLocked: false,
    kind: 'deploy',
    target: 'nonprod',
    confirm: false,
    pinned: true,
    hidden: false,
    missing: false,
    isNew: false,
    ...p
  }
}

const PROD = cmd({ id: 'make::deploy', label: '部署线上机', target: 'prod', confirm: true })
const DEV = cmd({ id: 'make::deploy-dev', label: '部署开发机' })

// ── 渲染台 ────────────────────────────────────────────────────────────────────

let host: HTMLDivElement
let root: Root
const onRun = vi.fn()
const onStop = vi.fn()
const onOpenGit = vi.fn()
const onOpenDiag = vi.fn()
const onProjects = vi.fn()

/** 探针:把「原生预览此刻让位了吗」渲染成一行文本,好在断言里读。 */
function PreviewProbe(): React.JSX.Element {
  return <i data-probe="ceded">{usePreviewPopover() ? 'yes' : 'no'}</i>
}

type Props = Partial<React.ComponentProps<typeof ProjectToolbar>>

/**
 * 命令表 2026-09-18 搬去了 App 层(renderer/useProjectCommands.ts),工具条改吃 prop ——
 * 所以这里套一层壳把那颗 hook 挂上,底下那些用例(读不到节点 / 空表 / 「在哪儿跑」开关)
 * 验的仍然是同一条路:`run.list` 的回包怎么变成屏幕上的字。
 */
function Bar(props: Props): React.JSX.Element {
  const commands = useProjectCommands(props.projectId ?? 'p1', props.isGeneral ?? false)
  return (
    <ProjectToolbar
      projectId="p1"
      projectName="functree"
      projectDir="/w/functree"
      isGeneral={false}
      harnessId="local"
      caps={DEFAULT_HARNESS_CAPS}
      onProjects={onProjects}
      onNotice={vi.fn()}
      running={new Set()}
      outcomes={{}}
      onOpenGit={onOpenGit}
      onOpenDiag={onOpenDiag}
      onRun={onRun}
      onStop={onStop}
      {...props}
      commands={props.commands ?? commands}
    />
  )
}

function draw(props: Props = {}): void {
  act(() => {
    root.render(
      <>
        <PreviewProbe />
        <Bar {...props} />
      </>
    )
  })
}

/** 挂载并把 `run.list()` 那个 promise 冲干净。 */
async function mount(props: Props = {}): Promise<void> {
  draw(props)
  await act(async () => {
    await Promise.resolve()
  })
}

/**
 * 「全部 N」那颗的可访问名。
 *
 * ⚠️ 它**必须包含可见文字**(屏幕上写的是「全部 2」)—— 原先 aria-label 是「全部命令」,
 * 和可见文字没有交集,于是 macOS 语音控制两种说法都点不到(WCAG 2.5.3 Label in Name)。
 * 所以这里带上数字:测试跟着可见文字走,而不是反过来让代码去迁就测试。
 */
const ALL_BTN = '全部 2 条命令' // 2 = 下面固定装置里的命令条数(PROD + DEV)

const btn = (name: string): HTMLButtonElement | null =>
  [...host.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name) ?? null
const need = (name: string): HTMLButtonElement => {
  const b = btn(name)
  if (!b) throw new Error(`找不到按钮「${name}」,当前有:${[...host.querySelectorAll('button')].map((x) => x.textContent).join(' / ')}`)
  return b
}
const click = async (el: Element): Promise<void> => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}
const ceded = (): string => host.querySelector('[data-probe]')?.textContent ?? ''

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  list = [PROD, DEV]
  listError = ''
  hostChoice = null
  repo = { isRepo: true, branch: 'main', unborn: false, files: [], ahead: 0, behind: 0, hasUpstream: true, stashes: 0, prefix: '' }
  onRun.mockClear()
  onStop.mockClear()
  onOpenGit.mockClear()
  api.run.markSeen.mockClear()
  api.run.setOnHost.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

// ── ① 两步确认 ───────────────────────────────────────────────────────────────

describe('两步确认', () => {
  it('打生产的先变「确认…」,再点一下才真跑', async () => {
    await mount()
    await click(need('部署线上机'))
    expect(onRun).not.toHaveBeenCalled()
    await click(need('确认部署线上机'))
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'make::deploy' }))
  })

  it('非生产的一点就跑', async () => {
    await mount()
    await click(need('部署开发机'))
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'make::deploy-dev' }))
  })

  it('★ 4 秒不动自己撤销 —— 一排按钮里留一颗停在确认态,下一次误点就是发生产', async () => {
    await mount()
    await click(need('部署线上机'))
    expect(btn('确认部署线上机')).not.toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(4100)
    })
    expect(btn('确认部署线上机')).toBeNull()
    expect(btn('部署线上机')).not.toBeNull()
  })

  it('★ 切项目立刻撤销 —— 在 A 点了部署、切到 B 再点一下 = 发了 B 的生产', async () => {
    await mount()
    await click(need('部署线上机'))
    expect(btn('确认部署线上机')).not.toBeNull()
    await mount({ projectId: 'p2', projectName: '别的项目', projectDir: '/w/other' })
    expect(btn('确认部署线上机')).toBeNull()
    expect(onRun).not.toHaveBeenCalled()
  })

  it('tooltip 说得出在哪个项目 —— 发错项目比发错命令更常见', async () => {
    await mount()
    const t = need('部署线上机').getAttribute('title') ?? ''
    expect(t).toContain('functree')
    expect(t).toContain('/w/functree')
    expect(t).toContain('生产发布')
  })
})

// ── ② 运行态 ─────────────────────────────────────────────────────────────────

describe('运行态', () => {
  it('长驻的跑起来变「停止」,点它走 onStop 而不是 onRun', async () => {
    list = [cmd({ id: 'npm::dev', label: '开发', kind: 'dev' })]
    await mount({ running: new Set(['npm::dev']) })
    await click(need('停止开发'))
    expect(onStop).toHaveBeenCalled()
    expect(onRun).not.toHaveBeenCalled()
  })

  it('跑完必须说一句 —— 用户很可能没开终端,不说的话和"点了没反应"长得一样', async () => {
    await mount({ outcomes: { 'make::deploy-dev': { ok: false, code: 2 } } })
    expect(host.textContent).toContain('✕ 2')
  })

  it('生产那颗常驻一枚 ⚠,不让颜色单独承担', async () => {
    await mount()
    expect(need('部署线上机').textContent).toContain('⚠')
    expect(need('部署开发机').textContent).not.toContain('⚠')
  })
})

// ── ③ 空态与浮层 ─────────────────────────────────────────────────────────────

describe('空态与浮层', () => {
  it('★ 没有命令时说一句,而不是渲染成 0 高', async () => {
    list = []
    await mount()
    expect(host.textContent).toContain('还没发现可运行的命令')
    expect(host.querySelector('.projbar')).not.toBeNull()
    // ★ 空态下**不许**再渲染右边那颗「全部 0」:它和左边那句说的是同一件事,一整条 28px 的行
    // 用两句话说一遍同一个信息 = 信息量为零。留下的空间归「添加」那颗按钮。
    expect(host.querySelector('.projbar__more')).toBeNull()
    expect(host.textContent).not.toContain('全部 0')
  })

  // ── 远程项目(§8.2 / H7):`caps.run` 恒是 false,但按钮照画 ────────────────────
  //
  // ⚠️ 这一条**在 2026-08-25 翻过来了**(原先是两条)。原先的语义是「通道开着才画按钮,关着就说『让她代跑』」,
  //    判据是 `caps.hostExec`。现在远程项目的按钮默认就在那台 VM 里跑(main/harness/node-run.ts),
  //    引擎开不开宿主执行通道只决定「能不能切到在这台 mac 上跑」—— 也就是那枚开关灰不灰。
  it('★ 项目在执行节点上、宿主执行通道也关着:按钮照画(默认就在那台 VM 里跑)', async () => {
    hostChoice = { remote: true, onHost: false, hostExecReady: false }
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, run: false, hostExec: false } })
    expect(btn('部署线上机')).not.toBeNull()
    // 那句「让她代跑」不该再出现:她代跑仍然可以,但按钮已经不是跑不了了。
    expect(host.textContent).not.toContain('让她代跑')
  })

  it('★ 读不到那台节点:说的是那句话,不是"这个项目没有命令"(下一步动作相反)', async () => {
    list = []
    listError = '读不到那台执行节点,命令表暂时列不出来。'
    hostChoice = { remote: true, onHost: false, hostExecReady: true }
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, run: false, hostExec: true } })
    expect(host.textContent).toContain('读不到那台执行节点')
    expect(host.textContent).not.toContain('还没发现可运行的命令')
  })

  it('★ 日常工作台:命令/仓库状态/在哪儿跑开关都不渲染,但节点/账号药丸还在', async () => {
    // 2026-08-31 用户指出的真问题:整条工具条(连账号药丸)之前都被这道闸一起藏了——
    // 日常工作台因此没有任何入口能看/改它烧谁的额度。命令列表对日常工作台确实没有意义
    // (它没有 Makefile、没有 git 仓库、恒在本机),继续不渲染;账号入口不该陪葬。
    await mount({ isGeneral: true })
    expect(host.querySelector('.projbar')).not.toBeNull()
    expect(host.querySelector('.projbar__engine')).not.toBeNull()
    expect(btn('部署线上机')).toBeNull()
  })

  it('★ 浮层一开原生预览就让位,关掉再放回来', async () => {
    await mount()
    expect(ceded()).toBe('no')
    await click(need(ALL_BTN))
    expect(ceded()).toBe('yes')
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(ceded()).toBe('no')
  })

  it('★ 浮层**关掉时**才写 seen —— 打开就清会让"扫一眼没细看"变成永远错过', async () => {
    list = [{ ...PROD, isNew: true }, DEV]
    await mount()
    await click(need(ALL_BTN))
    expect(api.run.markSeen).not.toHaveBeenCalled()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(api.run.markSeen).toHaveBeenCalledWith(['make::deploy'], 'p1')
  })

  it('有新命令时「全部」上冒一枚小圆点', async () => {
    list = [{ ...PROD, isNew: true }, DEV]
    await mount()
    expect(need(ALL_BTN).querySelector('.projbar__dot')).not.toBeNull()
  })
})

// ── ③′「在哪儿跑」那枚开关 ────────────────────────────────────────────────────
//
// 它控制的是一件**看不见后果**的事:同一颗按钮,要么在那台 VM 里跑(默认,代码就在那儿),
// 要么在这台 mac 上的验证镜像里跑(rsync 出来的一份快照 —— 改了代码不会热更新)。所以:
//   ① 本机项目上一个字都不多(main 不回 host,条上就不该有这个东西);
//   ② 文字必须说清**现在在哪边**,不能只靠一个滑块的位置 —— 那是这条最容易被"优化"掉的;
//   ③ 渲染层**不做乐观翻转**:main 是唯一权威(它可能把 true 打回 false)。乐观翻转会让
//      「点了变 Mac、下一帧又跳回 VM」,用户读成"点了没反应"或者更糟:以为切过去了。
//
// ⚠️ 这枚开关是 `role="switch"` 且**故意没有 aria-label**(可访问名必须来自可见文字,
//    WCAG 2.5.3),所以 `btn()` 按 textContent 就能找到它。

describe('「在哪儿跑」开关', () => {
  const sw = (): HTMLButtonElement | null => host.querySelector<HTMLButtonElement>('.projbar__where')

  it('★ 本机项目上不画 —— 本机没有"两个地方"这回事', async () => {
    hostChoice = null
    await mount()
    expect(sw()).toBeNull()
  })

  it('远程项目默认是关的,文字说的是「VM 里跑」', async () => {
    hostChoice = { remote: true, onHost: false, hostExecReady: true }
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, run: false, hostExec: true } })
    expect(btn('VM 里跑')).not.toBeNull()
    expect(sw()?.getAttribute('aria-checked')).toBe('false')
    expect(sw()?.disabled).toBe(false)
  })

  it('★ 点一下:调 setOnHost(pid, true),文字跟着变「Mac 上跑」', async () => {
    hostChoice = { remote: true, onHost: false, hostExecReady: true }
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, run: false, hostExec: true } })
    await click(need('VM 里跑'))
    expect(api.run.setOnHost).toHaveBeenCalledWith('p1', true)
    expect(btn('Mac 上跑')).not.toBeNull()
    expect(sw()?.getAttribute('aria-checked')).toBe('true')
  })

  it('开着时再点一下回到 VM(传 false,不是 toggle 到别的东西)', async () => {
    hostChoice = { remote: true, onHost: true, hostExecReady: true }
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, run: false, hostExec: true } })
    await click(need('Mac 上跑'))
    expect(api.run.setOnHost).toHaveBeenCalledWith('p1', false)
    expect(btn('VM 里跑')).not.toBeNull()
  })

  it('★ 引擎的宿主执行通道关着时是灰的,而且说得出去哪儿开', async () => {
    hostChoice = { remote: true, onHost: false, hostExecReady: false }
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, run: false, hostExec: false } })
    expect(sw()?.disabled).toBe(true)
    expect(btn('VM 里跑')).not.toBeNull()
    // 灰按钮不解释 = 用户在条上反复点它。指路必须落在「设置 → 节点」。
    expect(sw()?.getAttribute('title') ?? '').toContain('设置')
  })

  it('★ main 把 true 打回 false 时,界面跟 main 走(没有乐观翻转留下的假开态)', async () => {
    hostChoice = { remote: true, onHost: false, hostExecReady: false }
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, run: false, hostExec: false } })
    // 绕过 disabled 直接发 click(一个没跟上的旧界面/脚本照样能点到):main 说 false 就是 false。
    await click(sw()!)
    expect(btn('Mac 上跑')).toBeNull()
    expect(btn('VM 里跑')).not.toBeNull()
  })

  it('渲染在那排命令按钮**之前** —— 位置反了的话切换文字就会把按钮挪走(误点的来源)', async () => {
    hostChoice = { remote: true, onHost: false, hostExecReady: true }
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, run: false, hostExec: true } })
    const all = [...host.querySelectorAll('.projbar__where, .projbar__btn')]
    expect(all[0]?.classList.contains('projbar__where')).toBe(true)
  })
})

// ── ③″ 切项目时的陈旧回包 ────────────────────────────────────────────────────
//
// 现场(2026-08-26):一个**本机**项目的工具条上凭空长出「VM 里跑」开关 + 一句「读不到那台
// 执行引擎」。真因不在 main —— main 那侧按路径判得好好的(本机项目根本不回 `host` 字段),
// 是渲染层 `reload()` 在 await 之后无条件写 state:切走一个引擎连不上的远程项目时,它那趟
// `run.list` 要等满 15s(remote-fs 的 FAST_MS),回包落地时人早换项目了。
//
// 开关只是**看得见**的那一半。看不见的那一半更贵:回包成功时画上去的是**另一个项目的
// 命令按钮**,而 `activate()` 用的是当前 projectId ⇒ 点下去就是拿 A 的命令在 B 上跑。

describe('切项目时的陈旧回包', () => {
  /** 一趟"永远不回"的 `run.list`,直到调 `land()`。模拟引擎连不上的那 15 秒。 */
  function stallOnce(): () => void {
    let land = (): void => undefined
    const p = new Promise<{ list: MergedCommand[]; error?: string; host?: NonNullable<typeof hostChoice> }>((res) => {
      land = () =>
        res({
          list: [],
          error: '读不到那台执行节点,命令表暂时列不出来。',
          host: { remote: true, onHost: false, hostExecReady: true }
        })
    })
    api.run.list.mockImplementationOnce(() => p)
    return () => land()
  }

  it('★ 远程项目的回包晚到:不许画到当前这个本机项目上', async () => {
    const land = stallOnce()
    await mount({ projectId: 'pA', projectName: '项目 12', projectDir: '/home/x/work/p12' })
    // 切到本机项目 B —— 它的回包(默认桩)立刻落地。
    await mount({ projectId: 'pB', projectName: 'selena', projectDir: '/w/selena' })
    expect(btn('部署线上机')).not.toBeNull()

    // A 的回包这才落地。它属于**上一个**项目,一个字都不该上屏。
    await act(async () => {
      land()
      await Promise.resolve()
    })
    expect(host.textContent).not.toContain('读不到那台执行节点')
    expect(host.querySelector('.projbar__where')).toBeNull()
    expect(btn('部署线上机')).not.toBeNull() // B 的表还在,没被 A 的空表冲掉
  })

  it('★ 还没拿到表的那一段说的是「正在读取」,不是「这个项目没有命令」(下一步动作不同)', async () => {
    const land = stallOnce()
    await mount({ projectId: 'pA' })
    expect(host.textContent).toContain('正在读取')
    expect(host.textContent).not.toContain('还没发现可运行的命令')
    // 收尾:别把一个 pending 的 promise 留给下一条用例。
    await act(async () => {
      land()
      await Promise.resolve()
    })
  })

  it('★ 上一个项目的按钮不许留在条上 —— 点下去是拿 A 的命令在 B 上跑', async () => {
    await mount({ projectId: 'pA' })
    expect(btn('部署线上机')).not.toBeNull()
    stallOnce() // 切过去的这一趟卡住:B 的表还没到
    await mount({ projectId: 'pB' })
    expect(btn('部署线上机')).toBeNull()
    expect(host.textContent).toContain('正在读取')
  })
})

// ── ④ 上条的挑选规则 ─────────────────────────────────────────────────────────

describe('上条的挑选规则', () => {
  // 原先这条还有第四种"不上条"的:被指为预览命令的那条(入口只留「实时预览」一个)。
  // I4 之后那个入口没了,dev 命令**必须**上条 —— 点它才有服务,有服务才有预览标签。
  it('只上钉住的;没钉 / 隐藏 / 消失都不上', async () => {
    list = [
      PROD,
      cmd({ id: 'make::a', label: '没钉', pinned: false }),
      cmd({ id: 'make::b', label: '隐藏了', hidden: true }),
      cmd({ id: 'make::c', label: '不在了', missing: true }),
      cmd({ id: 'make::d', label: '开发服务', kind: 'dev' })
    ]
    await mount()
    expect(btn('部署线上机')).not.toBeNull()
    expect(btn('开发服务')).not.toBeNull()
    for (const gone of ['没钉', '隐藏了', '不在了']) {
      expect(btn(gone), gone).toBeNull()
    }
  })

  it('超过 6 颗就截断,不换行(换行会让面板高度跳变,原生预览的 rect 要跟着 resync)', async () => {
    list = Array.from({ length: 9 }, (_, i) => cmd({ id: `make::c${i}`, label: `命令${i}` }))
    await mount()
    expect(host.querySelectorAll('.projbar__btn')).toHaveLength(6)
  })
})

// ── ⑤ 左半:仓库状态 ─────────────────────────────────────────────────────────
//
// 「显示什么」在 project-status.test.ts 里守。这儿只守**它在条上的位置和行为** —— 三条都
// 是在界面上看得见、但一改就会悄悄坏掉的约定。

describe('仓库状态', () => {
  it('渲染在按钮**之前** —— 位置反了的话改动数一变长就会把按钮挪走(误点的来源)', async () => {
    await mount()
    const bar = host.querySelector('.projbar')!
    const kids = [...bar.children]
    const at = (sel: string): number => kids.findIndex((k) => k.matches(sel))
    expect(at('.projbar__status')).toBeGreaterThanOrEqual(0)
    expect(at('.projbar__status')).toBeLessThan(at('.projbar__spacer'))
    // 按钮在弹簧的另一侧,所以它们右对齐、位置恒定。
    expect(at('.projbar__spacer')).toBeLessThan(kids.findIndex((k) => k.matches('.projbar__btn')))
  })

  it('点一下 → 打开代码库管理(条上写着「N 改动」,点了却落在文件树上是明显的落空)', async () => {
    repo = { ...repo, files: [{ path: 'a.ts', status: 'M', staged: false }] }
    await mount()
    await click(host.querySelector('.projbar__status')!)
    expect(onOpenGit).toHaveBeenCalledTimes(1)
  })

  it('不是 git 仓库就整块不渲染,而条的高度**不变**(高度一跳原生预览的 rect 就错位)', async () => {
    repo = { ...repo, isRepo: false, branch: '' }
    await mount()
    expect(host.querySelector('.projbar__status')).toBeNull()
    // 高度钉在 .projbar 上,状态区只让出横向空间 —— 弹簧和按钮都还在。
    expect(host.querySelector('.projbar__spacer')).not.toBeNull()
    expect(host.querySelectorAll('.projbar__btn').length).toBeGreaterThan(0)
  })

  it('两条变更信号都订上了 —— 只订 git 的话改个源文件「N 改动」纹丝不动', async () => {
    await mount()
    expect(api.git.onChanged).toHaveBeenCalled()
    expect(api.fs.onChanged).toHaveBeenCalled()
  })
})
