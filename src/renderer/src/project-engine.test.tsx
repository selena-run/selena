// @vitest-environment jsdom
/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
//
// 工具条最左那颗引擎药丸 + 它的浮层(§6)。守的是**约定**,不是像素:
//   ① 日常工作台不给迁移入口 —— 它恒绑本机(projects.ts 一条硬编码例外),给了下拉也是点一下
//      被拒,而一颗注定失败的控件比没有这颗控件更糟;
//   ② 「会动到已有会话」的账必须摆出来,而且 `sameRuntime: false` 时要明说**搬不了、留在原处**
//      —— 只说一句「已迁移」而实际历史留在原地,人会去翻一个空侧栏;
//   ③ 修坏绑定那颗按钮在**同 id** 时也真的调 setForProject:重新绑到同一台引擎是唯一能让 main
//      把目录搬进沙箱的动作,一道 `if (toId === harnessId) return` 只挡住了修复;
//   ④ 那颗连接灯默认那次 probe **不带 connect** —— 带了就等于"人只是把浮层点开",却顺手把一台
//      VM 叫起来(推 bundle、起 ssh、等 health,首次十几秒);
//   ⑤ 换完引擎要把新的项目表**回灌**上去:渲染层没有「项目变了」的推送通道,不回灌就只改了
//      main 那一半(main 认为项目在 VM 里,标签条还显示老目录)。
//
// 跟着 project-toolbar.test.tsx / new-project.test.tsx 的做法:文件级 jsdom,**不引
// @testing-library**,直接 react-dom/client。桥必须在 import 之前立好(ui-shared 在模块加载时
// 就读 window.api.platform),所以 import 只能是动态的。
//
// 变异验证(逐个改 project-engine.tsx 一行 → 跑本文件 → 精确还原,六个都真的变红):
//   U1 `{ask.info.tree && !ask.info.tree.blocked && (` 去掉 blocked 那半 → 「搬不了就不画那颗按钮」红
//   U2 `{!ask.info.tree?.bindOnlyBreaks && (` 改成恒真                  → 「点了必坏的路不给」红
//   U3 第 4 个 IPC 参数恒传 `{}` 而不是 `undefined`                     → 「没内容时传 undefined」红
//   U4 「只换绑定」那颗也带上 `moveFiles: true`                          → 「默认不搬」红
//   U5 `mb` 的 1000 改成 1024                                          → 「和 Finder 对齐」红
//   U6 `{armed ? (` 改成恒真(删源不再二次确认)                        → 「第一下只上膛」红
//   U7 B5b 那块的出现条件 `setDidMove(f?.ok === true)` 放宽成 `!!r.movedTo` → 「只换绑定不出现」红
//   U8 扫完的默认勾选改成"全勾上"(不按 cls 分档)                      → 「auto 勾上、ask 不勾」红
//   U9 结果账单只画 `d.ok` 的那些                                      → 「冲突那句不许被盖掉」红
//   U10 命令历史那句里的 `h.error` 分支改成恒走"改了 N 行"(B5.1)      → 「没改成要照原文说」红

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ENGINES } from '../../shared/engines'
import type {
  Harness,
  HarnessBindOutcome,
  HarnessProbe,
  PathRefScan,
  PathRewriteDone,
  ProjectList,
  TreeMoveAsk
} from '../../shared/api'

const LOCAL: Harness = { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local' }
const VM: Harness = {
  id: 'colima',
  name: 'Colima 执行节点',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'default', localPort: 8790 }
}

/** 同一台 VM 上的另一条:机器一样,引擎不一样。 */
const VM_CODEX: Harness = { ...VM, id: 'colima-codex', name: 'Colima · Codex', runtime: 'codex' }

/** 引擎表 / probe 回包 / setForProject 回包 —— 每条用例自己摆。 */
let harnesses: Harness[] = [LOCAL, VM]
let probeOut: HarnessProbe = { local: false, live: false, cwdRoot: null }
let bindOut: HarnessBindOutcome = { projects: { projects: [], currentProjectId: '' } }

/** 「挑一个本机落点」那个原生对话框回什么(null = 人按了取消)。 */
let pickOut: string | null = null
/** 「删掉源目录」回什么。 */
let deleteOut: { ok: boolean; error?: string } = { ok: true }
/** B5b:扫路径引用回什么(null = main 那边没有"刚搬过"的记忆)/ 改写回什么。 */
let scanOut: PathRefScan | null = null
let rewriteOut: PathRewriteDone[] = []

const listFn = vi.fn(async () => harnesses)
const probeFn = vi.fn(async (_id: string, _connect?: boolean) => probeOut)
const setForProjectFn = vi.fn(
  async (_p: string, _h: string, _c?: boolean, _o?: { moveFiles?: boolean; exclude?: readonly string[]; localDest?: string }) => bindOut
)
const pickLocalParentFn = vi.fn(async () => pickOut)
const deleteMovedSourceFn = vi.fn(async (_p: string) => deleteOut)
const scanPathRefsFn = vi.fn(async (_p: string) => scanOut)
const rewritePathRefsFn = vi.fn(async (_p: string, _files: string[]) => rewriteOut)

/** §6.6②③ 那几块新数据 —— 账号切换 + MCP 项目层。默认空表:那几块内部逻辑不是这份文件守的
 *  东西(account-store.test.ts / mcp.test.ts 管那边),这里默认只需要 useEffect 里的调用不炸;
 *  「账号切换」「MCP 项目层」那两组 describe 会各自把这几个变量摆成非空的。 */
let accountsOut: Array<{ id: string; name: string; short: string; protocol: 'anthropic' | 'openai'; kind: 'subscription' | 'gateway' }> = []
let modelConfigOut = { accountId: 'sub', permissions: { allow: [] as string[], deny: [] as string[] }, compactWindow: 150000 }
let projectOut: ProjectList['projects'][number] = {
  id: 'p1',
  name: 'functree',
  kind: 'opened',
  dir: '/home/vm/selena-node/work/functree',
  harnessId: 'colima'
}
let mcpServersOut: Array<{ id: string; name: string; enabled: boolean }> = []
// 技能项目层(P0.5)测试用的候选列表——默认空,同 mcpServersOut 的既有规矩(空 → 那一整块不渲染)。
let skillNamesOut: Array<{ name: string; description: string }> = []

const accountListFn = vi.fn(async () => accountsOut)
const modelStatusFn = vi.fn(async () => ({ config: modelConfigOut, hasToken: false, secureStorage: true }))
const projectListFn = vi.fn(async (): Promise<ProjectList> => ({ projects: [projectOut], currentProjectId: projectOut.id }))
// 整层替换,同 main 那边 setProjectLayer 的真实语义(coerceLayerSettings 兜底这里简化成直接收):
// `null` 清掉整层,否则原样替换 `projectOut.layer`。
const setProjectLayerFn = vi.fn(async (_id: string, layer: unknown): Promise<ProjectList> => {
  if (layer === null) delete projectOut.layer
  else projectOut = { ...projectOut, layer: layer as NonNullable<ProjectList['projects'][number]['layer']> }
  return { projects: [projectOut], currentProjectId: projectOut.id }
})
const setEngineFn = vi.fn(async (_id: string, pick: { runtime: string; accountId?: string }): Promise<{ projects: ProjectList; error?: string; gap?: string }> => {
  if (setEngineError) return { projects: { projects: [projectOut], currentProjectId: projectOut.id }, error: setEngineError }
  projectOut = { ...projectOut, layer: { ...projectOut.layer, accountId: pick.accountId ?? '' } }
  return { projects: { projects: [projectOut], currentProjectId: projectOut.id }, ...(setEngineGap ? { gap: setEngineGap } : {}) }
})
let setEngineError = ''
let setEngineGap = ''
const mcpListFn = vi.fn(async () => mcpServersOut)
const listSkillNamesFn = vi.fn(async () => skillNamesOut)

const api = {
  platform: 'darwin',
  harness: {
    list: listFn,
    probe: probeFn,
    setForProject: setForProjectFn,
    pickLocalParent: pickLocalParentFn,
    deleteMovedSource: deleteMovedSourceFn,
    scanPathRefs: scanPathRefsFn,
    rewritePathRefs: rewritePathRefsFn
  },
  account: { list: accountListFn },
  model: { status: modelStatusFn },
  project: { list: projectListFn, setLayer: setProjectLayerFn, setEngine: setEngineFn },
  mcp: { list: mcpListFn, listSkillNames: listSkillNamesFn }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { ProjectEngine, mb, shortDir } = await import('./project-engine')
const { DEFAULT_HARNESS_CAPS, harnessIdForProject } = await import('./harness-caps')

// ── 渲染台 ────────────────────────────────────────────────────────────────────

let host: HTMLDivElement
let root: Root
const onProjects = vi.fn()
const onNotice = vi.fn()

type Props = Partial<React.ComponentProps<typeof ProjectEngine>>

async function mount(props: Props = {}): Promise<void> {
  await act(async () => {
    root.render(
      <ProjectEngine
        projectId="p1"
        projectName="functree"
        projectDir="/home/vm/selena-node/work/functree"
        harnessId="colima"
        isGeneral={false}
        caps={DEFAULT_HARNESS_CAPS}
        onProjects={onProjects}
        onNotice={onNotice}
        {...props}
      />
    )
    await Promise.resolve()
  })
}

/** 点开浮层(药丸是那颗 `.projbar__engine`),并把 probe 那个 promise 冲干净。 */
async function open(): Promise<void> {
  const pill = host.querySelector<HTMLButtonElement>('.projbar__engine')
  expect(pill).toBeTruthy()
  await act(async () => {
    pill!.click()
    await Promise.resolve()
  })
}

/** 浮层走 portal,不在 host 里 —— 一律从 document 找。 */
const pop = (): HTMLElement | null => document.querySelector('.engpop')
const txt = (): string => pop()?.textContent ?? ''
/** 按浮层里第一颗文字匹配的按钮。 */
async function press(label: string): Promise<void> {
  const btn = [...(pop()?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.includes(label))
  expect(btn, `浮层里没有「${label}」这颗按钮`).toBeTruthy()
  await act(async () => {
    ;(btn as HTMLButtonElement).click()
    await Promise.resolve()
  })
}

beforeEach(() => {
  harnesses = [LOCAL, VM]
  probeOut = { local: false, live: false, cwdRoot: null }
  bindOut = { projects: { projects: [], currentProjectId: '' } }
  pickOut = null
  deleteOut = { ok: true }
  scanOut = null
  rewriteOut = []
  scanPathRefsFn.mockClear()
  rewritePathRefsFn.mockClear()
  listFn.mockClear()
  probeFn.mockClear()
  setForProjectFn.mockClear()
  pickLocalParentFn.mockClear()
  deleteMovedSourceFn.mockClear()
  onProjects.mockClear()
  onNotice.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

// ── 药丸本身 ──────────────────────────────────────────────────────────────────

describe('药丸', () => {
  it('引擎表还没回来也照样渲染 —— 工具条高度不许跳', async () => {
    // `.projbar` 的高度钉在 28px,而右侧预览是原生 WebContentsView:这一块先不渲染再冒出来
    // 会让高度跳一次,跳一次预览的 rect 就错一次位。
    listFn.mockImplementationOnce(() => new Promise(() => {})) // 永不 resolve
    await mount()
    expect(host.querySelector('.projbar__engine')).toBeTruthy()
  })

  it('远程引擎描上那道 accent 边 —— 「这句话会跑到另一台机器上」值得常驻提示', async () => {
    await mount()
    expect(host.querySelector('.projbar__engine--remote')).toBeTruthy()
  })

  it('本机引擎不描边', async () => {
    await mount({ harnessId: 'local' })
    expect(host.querySelector('.projbar__engine--remote')).toBeNull()
  })

  it('title 里带完整路径 —— 药丸上那截是收窄过的,完整的只有这一处和浮层', async () => {
    await mount()
    expect(host.querySelector('.projbar__engine')?.getAttribute('title')).toContain(
      '/home/vm/selena-node/work/functree'
    )
  })
})

describe('shortDir', () => {
  it('只留最后两级', () => {
    expect(shortDir('/home/vm/selena-node/work/functree')).toBe('…/work/functree')
  })
  it('两级以内原样给 —— 加个省略号只是白占地方', () => {
    expect(shortDir('/w/functree')).toBe('/w/functree')
    expect(shortDir('/functree')).toBe('/functree')
  })
  it('空路径不炸', () => {
    expect(shortDir('')).toBe('')
  })
})

// ── 浮层 ──────────────────────────────────────────────────────────────────────

describe('浮层', () => {
  it('那一句「在哪」和设置页说的是同一句(harnessWhere)', async () => {
    await mount()
    await open()
    // 端口必须出现:两台引擎撞同一个本地端口时,症状是「连的是 B、活全在 A 上」,
    // 而这一行是唯一能一眼看出来的地方。
    expect(txt()).toContain('8790')
    expect(txt()).toContain('colima:default')
  })

  it('远程项目的完整路径给得出、复制得走', async () => {
    await mount()
    await open()
    expect(pop()?.querySelector('.engpop__path code')?.textContent).toBe('/home/vm/selena-node/work/functree')
    expect(pop()?.querySelector('.engpop__copy')).toBeTruthy()
  })

  it('caps 全绿时关于「关着的那几块」一个字都不说', async () => {
    await mount()
    await open()
    expect(txt()).not.toContain('执行节点上没有')
    expect(pop()?.querySelector('.engpop__off')).toBeNull()
  })

  // ⚠️ 这条用例的条数一路在缩,每次都因为"那条路真的通了":2026-08-25 `run` 出局(命令在
  //    执行节点里跑,main/harness/node-run.ts),2026-08-27 `terminal` 出局(终端那一路 pty
  //    里跑 `ssh -tt`,shell 开在节点里,设计文档 §3.4)。三条 → 两条 → 一条。
  //    判据始终是同一个 `offlinePanels()`,所以这里和工具条右半边不会分叉。
  // ⓘ 预览那条路 2026-08-27 也通了(§3.5),但这一格**没跟着出局**:能力位是节点自己报的,而 VM
  //    里那份节点程序可以比控制面旧 —— 于是这条用例今天覆盖的是「旧节点」那一幕,不是「做不到」。
  it('caps 缺了预览时,文案和工具条右半边同源(OFFLINE_COPY)', async () => {
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, terminal: false, run: false, preview: false } })
    await open()
    expect(pop()?.querySelectorAll('.engpop__off').length).toBe(1)
    // 每条 hint 各自都得提「执行节点」—— 那是 harness-degrade 的硬要求(人得知道东西在哪)。
    for (const off of pop()!.querySelectorAll('.engpop__off')) {
      expect(off.textContent).toContain('执行节点')
    }
  })

  it('fileWrite 关着时明说代码面板是只读的', async () => {
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, fileWrite: false } })
    await open()
    expect(txt()).toContain('只读')
  })
})

// ── ① 日常工作台不给迁移入口 ──────────────────────────────────────────────────

describe('日常工作台', () => {
  it('不渲染下拉,只说一句「恒绑本机,搬不走」', async () => {
    await mount({ projectId: 'general', harnessId: 'local', isGeneral: true, projectDir: '/Users/x' })
    await open()
    // ⚠️ 不能再用裸的 `.engpop__select`——§6.6② 加了账号切换那颗下拉之后,这个类名不再
    //    唯一(账号切换那颗恒渲染,和这里要断言"不存在"的是引擎切换那颗)。按
    //    `aria-label="搬到哪台节点"` 精确指向后者。
    expect(pop()?.querySelector('[aria-label="搬到哪台节点"]')).toBeNull()
    expect(txt()).toContain('恒绑本机')
  })
})

describe('只有一台引擎', () => {
  it('指路设置页,而不是摆一个空下拉', async () => {
    harnesses = [LOCAL]
    await mount({ harnessId: 'local', projectDir: '/w/functree' })
    await open()
    // ⚠️ 不能再用裸的 `.engpop__select`——§6.6② 加了账号切换那颗下拉之后,这个类名不再
    //    唯一(账号切换那颗恒渲染,和这里要断言"不存在"的是引擎切换那颗)。按
    //    `aria-label="搬到哪台节点"` 精确指向后者。
    expect(pop()?.querySelector('[aria-label="搬到哪台节点"]')).toBeNull()
    expect(txt()).toContain('设置')
  })
})

// ── ② 会话账单 ────────────────────────────────────────────────────────────────

/** 选中目标引擎 + 按「搬过去」,把第一趟(只要账单)走完。 */
async function choose(id = 'colima'): Promise<void> {
  await act(async () => {
    const sel = pop()!.querySelector<HTMLSelectElement>('[aria-label="搬到哪台节点"]')!
    sel.value = id
    sel.dispatchEvent(new Event('change', { bubbles: true }))
    await Promise.resolve()
  })
  await press('搬过去')
}

describe('会话迁移的账单', () => {
  // crossMachine: false —— 这一组问的是"会话那笔账怎么显示",所以先摆成"同机、同引擎、能搬"
  // 那种最简单的情形;跨机器那一支单独一条。
  const ask = {
    from: '/Users/x/functree',
    to: '/home/vm/selena-node/work/functree',
    sessions: 465,
    files: 11029,
    hasMemory: true,
    fromEngine: '本机 Claude Code',
    toEngine: 'Colima 执行节点',
    sameRuntime: true,
    crossMachine: false
  }

  it('main 说 needsConfirm 时不吞掉 —— 数字全摆出来,且此刻还没动任何东西', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose()
    const bill = pop()?.querySelector('[data-migrate-ask]')
    expect(bill).toBeTruthy()
    expect(bill!.textContent).toContain('465')
    expect(bill!.textContent).toContain('11029')
    expect(bill!.textContent).toContain('memory')
    // 摆账单这一趟**没带确认位**,而且项目表一个字节没回灌 —— main 那边也没动。
    expect(setForProjectFn).toHaveBeenCalledTimes(1)
    // 第 4 个参数是 `undefined` 而不是 `{}` —— 一个恒定的空对象会让"这次要不要搬文件"在 IPC
    // 日志里读不出差别(而 moveFiles 默认 false 这条纪律全靠它看得见)。
    expect(setForProjectFn.mock.calls[0]).toEqual(['p1', 'colima', false, undefined])
    expect(onProjects).not.toHaveBeenCalled()
  })

  it('按了确认才带 confirmMigration,并把迁移的账原样报出来(kept/failed 必须看得见)', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose()
    bindOut = {
      projects: { projects: [], currentProjectId: '' },
      movedTo: '/home/vm/selena-node/work/functree',
      migrated: { moved: 11000, rewritten: 9000, kept: 20, failed: 9 }
    }
    // 账单里没有 `tree`(这一趟只动会话)⇒ 那颗按钮就该是「就这样切」,而不是「搬过去(N 个文件)」:
    // 后者会让人以为项目文件也跟着走。
    await press('就这样切')
    expect(setForProjectFn).toHaveBeenLastCalledWith('p1', 'colima', true, undefined)
    const m = pop()?.querySelector('.engpop__msg')?.textContent ?? ''
    expect(m).toContain('11000')
    expect(m).toContain('20')
    expect(m).toContain('9')
    // ⑤ 回灌:渲染层没有「项目变了」的推送通道,不回灌就只改了 main 那一半。
    expect(onProjects).toHaveBeenCalledTimes(1)
  })

  // ★ B5.1:命令历史(`~/.claude/history.jsonl`)里那些指向旧目录的行跟着改了多少。
  //   0 行时 main 根本不带这个字段(常态,不值得占一句话),所以这里只测"带了会说清"这一面。
  it('★ 命令历史改了多少行要说出来;读不成 JSON 的那些也得说', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose()
    bindOut = {
      projects: { projects: [], currentProjectId: '' },
      movedTo: '/home/vm/selena-node/work/functree',
      historyFixed: { lines: 249, changed: 71, unparsed: 2 }
    }
    await press('就这样切')
    const m = pop()?.querySelector('.engpop__msg')?.textContent ?? ''
    expect(m).toContain('71 行')
    expect(m).toContain('2 行读不成 JSON') // ← 有几行没跟着走,必须看得见
  })

  it('★ 命令历史没改成 → 照原文说,而且不许再冒出"改了 N 行"那句', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose()
    bindOut = {
      projects: { projects: [], currentProjectId: '' },
      movedTo: '/home/vm/selena-node/work/functree',
      historyFixed: { lines: 249, changed: 71, unparsed: 0, error: '写不回 /Users/x/.claude/history.jsonl(改了 71 行没落盘)' }
    }
    await press('就这样切')
    const m = pop()?.querySelector('.engpop__msg')?.textContent ?? ''
    expect(m).toContain('没落盘')
    expect(m).not.toContain('跟着改到了新目录')
  })

  it('不同种引擎:明说这些历史搬不了、留在原处', async () => {
    bindOut = { projects: null, needsConfirm: { ...ask, sameRuntime: false, toEngine: 'DeepSeek 节点' } }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose()
    const bill = pop()!.querySelector('[data-migrate-ask]')!.textContent ?? ''
    expect(bill).toContain('搬不了')
    expect(bill).toContain('留在原处')
    // 那颗按钮也不许写「搬过去」—— 它根本不搬。
    expect(bill).toContain('就这样切')
  })

  // ★ §5.5:换的是**机器**时,历史一律留在原引擎上(不搬也不删)。这条钉的是那句话真的出现在
  //   屏幕上 —— 少了它,人看到「已切过去」会以为历史跟过来了,然后去翻一个空侧栏。
  it('跨机器:明说历史留在原引擎,切回来还能看到', async () => {
    bindOut = { projects: null, needsConfirm: { ...ask, crossMachine: true } }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose()
    const bill = pop()!.querySelector('[data-session-bill]')!.textContent ?? ''
    expect(bill).toContain('留在原节点')
    expect(bill).toContain('切回来还能看到')
    // 而且不许同时冒出"会批量改写路径"那句(它只属于真搬那一支)
    expect(bill).not.toContain('批量改成')
  })

  it('「算了,别切」把账单收掉,并且真的一个字节没改', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose()
    await press('算了')
    expect(pop()?.querySelector('[data-migrate-ask]')).toBeNull()
    expect(setForProjectFn).toHaveBeenCalledTimes(1)
    expect(onProjects).not.toHaveBeenCalled()
  })

  it('切失败时照原文显示 main 给的理由,不自己编一句', async () => {
    bindOut = { projects: null, reason: '日常工作台得留在本机。' }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose()
    expect(pop()?.querySelector('.engpop__msg')?.textContent).toContain('日常工作台得留在本机。')
    expect(onProjects).not.toHaveBeenCalled()
  })
})

// ── ②' 项目文件那笔账(B5)────────────────────────────────────────────────────
//
// B5 之前这一整块不存在,UI 上只有一句「注意文件不会跟着搬,原来目录里的东西还在原处」——
// 那句话就是那个缺口的墓碑。这一组守的是**它换成了什么**:
//   ① 数字和排除规则摆得出来,而且 `.git` 不在排除规则里这件事说得出口;
//   ② `blocked` 时那颗「搬过去」**直接不出现**(不画成灰色让人猜);
//   ③ `bindOnlyBreaks` 时反过来:不给「只换绑定」那条必坏的路;
//   ④ 真按了「搬过去」才带 `moveFiles: true`(默认 false 是不可撤销操作的唯一护栏);
//   ⑤ 搬完源目录还在时,那颗删除按钮要**二次确认**、而且路径原样写在按钮上。
describe('项目文件的账单', () => {
  const tree: TreeMoveAsk = {
    direction: 'in',
    from: '/Users/x/functree',
    to: '/home/vm/selena-node/work/functree',
    files: 2502,
    bytes: 41_000_000,
    exFiles: 38_000,
    exBytes: 1_200_000_000,
    exDirs: ['node_modules', 'dist'],
    links: 3,
    truncated: false,
    exclude: ['node_modules', '.venv', 'dist', 'build', 'target', '.next', '__pycache__']
  }
  const ask = {
    from: tree.from,
    to: tree.to,
    sessions: 0,
    files: 0,
    hasMemory: false,
    fromEngine: '本机 Claude Code',
    toEngine: 'Colima 执行节点',
    sameRuntime: true,
    crossMachine: true,
    tree
  }

  it('摆出文件数/体积/排掉了什么,并且说清 .git 不在排除规则里', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: tree.from })
    await open()
    await choose()
    const bill = pop()!.querySelector('[data-tree-bill]')!.textContent ?? ''
    expect(bill).toContain('2502')
    expect(bill).toContain('41 MB')
    expect(bill).toContain('node_modules、dist') // 真命中的那几个,不是规则原文
    expect(bill).toContain('38000')
    expect(bill).toContain('1.2 GB')
    expect(bill).toContain('3 个符号链接')
    expect(bill).toContain('.git 不在里面')
    // 会话那块**整块不渲染**(这个项目没有历史)—— 一句「0 条会话」是纯噪声
    expect(pop()!.querySelector('[data-session-bill]')).toBeNull()
  })

  it('★ 按「搬过去」才带 moveFiles: true(默认 false 是这条不可撤销操作的唯一护栏)', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: tree.from })
    await open()
    await choose()
    bindOut = {
      projects: { projects: [], currentProjectId: '' },
      movedTo: tree.to,
      filesMoved: { ok: true, files: 2502, bytes: 41_000_000 },
      sourceLeftAt: tree.from
    }
    await press('搬过去(2502 个文件)')
    expect(setForProjectFn).toHaveBeenLastCalledWith('p1', 'colima', true, { moveFiles: true })
    expect(pop()?.querySelector('.engpop__msg')?.textContent).toContain('2502 个文件(41 MB)已经在那边了')
  })

  it('★ 「只换绑定」那颗不带 moveFiles —— 而且照实说文件没动', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: tree.from })
    await open()
    await choose()
    bindOut = { projects: { projects: [], currentProjectId: '' }, movedTo: tree.to }
    await press('只换绑定')
    expect(setForProjectFn).toHaveBeenLastCalledWith('p1', 'colima', true, undefined)
    expect(pop()?.querySelector('.engpop__msg')?.textContent).toContain('文件没动')
  })

  it('★ blocked:那颗「搬过去」直接不出现,理由照原文显示', async () => {
    bindOut = {
      projects: null,
      needsConfirm: { ...ask, tree: { ...tree, blocked: '目标目录里已经有东西了(/home/vm/x)—— 我不会往里面盖。' } }
    }
    await mount({ harnessId: 'local', projectDir: tree.from })
    await open()
    await choose()
    const bill = pop()!.querySelector('[data-tree-bill]')!.textContent ?? ''
    expect(bill).toContain('我不会往里面盖')
    const labels = [...pop()!.querySelectorAll('button')].map((b) => b.textContent ?? '')
    expect(labels.some((l) => l.includes('搬过去('))).toBe(false)
    expect(labels.some((l) => l.includes('只换绑定'))).toBe(true)
  })

  it('★ bindOnlyBreaks:反过来 —— 不给「只换绑定」那条必坏的路', async () => {
    bindOut = {
      projects: null,
      needsConfirm: { ...ask, tree: { ...tree, bindOnlyBreaks: '只换绑定会让项目指着那台节点上一个空目录。' } }
    }
    await mount({ harnessId: 'local', projectDir: tree.from })
    await open()
    await choose()
    expect(pop()!.querySelector('[data-tree-bill]')!.textContent).toContain('空目录')
    const labels = [...pop()!.querySelectorAll('button')].map((b) => b.textContent ?? '')
    expect(labels.some((l) => l.includes('只换绑定'))).toBe(false)
    expect(labels.some((l) => l.includes('搬过去('))).toBe(true)
    expect(labels.some((l) => l.includes('算了'))).toBe(true) // 退路照旧要有
  })

  it('搬失败时不说「已切过去」,而是把 error 和 stderr 尾巴都给出来', async () => {
    bindOut = { projects: null, needsConfirm: ask }
    await mount({ harnessId: 'local', projectDir: tree.from })
    await open()
    await choose()
    bindOut = {
      projects: { projects: [], currentProjectId: '' },
      movedTo: tree.to,
      filesMoved: { ok: false, files: 0, bytes: 0, error: 'tar 退出码 2', stderr: 'a\ntar: Write error\n' }
    }
    await press('搬过去(2502 个文件)')
    const m = pop()?.querySelector('.engpop__msg')?.textContent ?? ''
    expect(m).toContain('tar 退出码 2')
    expect(m).toContain('Write error')
    expect(m).toContain('东西还在老地方')
  })

  it('★ 源目录还在 → 那颗删除按钮要二次确认,而且完整路径写在按钮上', async () => {
    bindOut = {
      projects: { projects: [], currentProjectId: '' },
      movedTo: tree.to,
      filesMoved: { ok: true, files: 2502, bytes: 41_000_000 },
      sourceLeftAt: tree.from
    }
    await mount({ harnessId: 'local', projectDir: tree.from })
    await open()
    await choose() // 这一趟直接成(main 没要确认)
    const box = pop()!.querySelector('[data-source-left]')!
    expect(box.textContent).toContain(tree.from)
    // 第一下只是"上膛" —— 一个字节都不许删
    await press('删掉源目录')
    expect(deleteMovedSourceFn).not.toHaveBeenCalled()
    // 第二颗按钮把路径写在自己身上:确认删除的那一刻,人看的是按钮而不是上面那段说明
    const armed = [...pop()!.querySelectorAll('button')].find((b) => b.textContent?.includes('确认删除'))!
    expect(armed.textContent).toContain(tree.from)
    await press('确认删除')
    expect(deleteMovedSourceFn).toHaveBeenCalledWith('p1')
    expect(pop()!.querySelector('[data-source-left]')).toBeNull() // 删成了就收掉
  })

  it('删失败:理由照原文显示,而且那一块**不收掉**(东西还在)', async () => {
    bindOut = {
      projects: { projects: [], currentProjectId: '' },
      movedTo: tree.to,
      filesMoved: { ok: true, files: 1, bytes: 1 },
      sourceLeftAt: tree.from
    }
    deleteOut = { ok: false, error: '这个目录不在任何一台节点的沙箱里,不敢删。' }
    await mount({ harnessId: 'local', projectDir: tree.from })
    await open()
    await choose()
    await press('删掉源目录')
    await press('确认删除')
    expect(pop()?.querySelector('.engpop__msg')?.textContent).toContain('不敢删')
    expect(pop()!.querySelector('[data-source-left]')).toBeTruthy()
  })

  it('★ needsLocalDest:不是一句死路,给一颗「挑落点」按钮,挑完立刻重来(不带确认位)', async () => {
    bindOut = { projects: null, reason: '这台 Mac 上没有它,我不知道该把它放哪。', needsLocalDest: true }
    await mount({ projectDir: '/home/vm/selena-node/work/functree' }) // 绑在 colima 上
    await open()
    await choose('local')
    expect(pop()!.querySelector('[data-need-dest]')).toBeTruthy()
    pickOut = '/Users/x/code'
    bindOut = { projects: null, needsConfirm: { ...ask, tree: { ...tree, direction: 'out' } } }
    await press('挑一个本机目录当落点')
    expect(pickLocalParentFn).toHaveBeenCalledTimes(1)
    expect(setForProjectFn).toHaveBeenLastCalledWith('p1', 'local', false, { localDest: '/Users/x/code' })
    // 落点是这一轮账单的**前提**:确认那一趟必须把它再带上,否则又被问一次
    bindOut = { projects: { projects: [], currentProjectId: '' }, movedTo: '/Users/x/code/functree' }
    await press('搬过去(2502 个文件)')
    expect(setForProjectFn).toHaveBeenLastCalledWith('p1', 'local', true, { moveFiles: true, localDest: '/Users/x/code' })
  })

  it('人在选目录时按了取消 → 什么都不做(不带一个空 localDest 去重试)', async () => {
    bindOut = { projects: null, reason: '不知道放哪。', needsLocalDest: true }
    await mount({ projectDir: '/home/vm/selena-node/work/functree' })
    await open()
    await choose('local')
    pickOut = null
    await press('挑一个本机目录当落点')
    expect(setForProjectFn).toHaveBeenCalledTimes(1) // 只有最开始那一趟
  })
})

// ── B5b:文件里写死的旧路径 ────────────────────────────────────────────────────
// 这一块守的是四条:
//  ① 入口**只在真搬成了文件**之后出现(只换绑定 / 搬失败时按下去只能得到一个空结果);
//  ② 不自动扫 —— 扫一遍要把项目里的文件读一遍,那不是"点开药丸顺手做"的量级;
//  ③ 默认勾选按档:auto 勾上、ask 不勾、manual **根本不给勾**;
//  ④ 结果逐文件摆,而且 `truncated` / `error` / 冲突这三种"没做完"必须说出口 —— 一个空清单
//     和"根本没扫成"长得一模一样,那是最坏的沉默。
describe('文件里写死的旧路径(B5b)', () => {
  const OLD = '/Users/x/functree'
  const NEW = '/home/vm/selena-node/work/functree'
  /** 「这一趟真搬成了文件」的回包 —— B5b 那块的出现条件。 */
  const movedOk: HarnessBindOutcome = {
    projects: { projects: [], currentProjectId: '' },
    movedTo: NEW,
    filesMoved: { ok: true, files: 2502, bytes: 41_000_000 }
  }
  const scanFull: PathRefScan = {
    from: OLD,
    to: NEW,
    truncated: false,
    files: [
      { path: 'README.md', cls: 'auto', hits: 2, lines: [{ line: 12, text: `cd ${OLD} && npm run dev` }] },
      { path: '.claude/settings.local.json', cls: 'auto', hits: 1, lines: [{ line: 3, text: `"cwd": "${OLD}"` }] },
      { path: 'Makefile', cls: 'ask', hits: 1, lines: [{ line: 8, text: `ROOT := ${OLD}` }] },
      { path: 'src/a.ts', cls: 'manual', hits: 1, lines: [{ line: 5, text: `const root = '${OLD}'` }] }
    ]
  }

  /** 走一趟「搬过去并且搬成了」,让 B5b 那块亮出来。 */
  async function moveIn(out: HarnessBindOutcome = movedOk): Promise<void> {
    bindOut = out
    await mount({ harnessId: 'local', projectDir: OLD })
    await open()
    await choose()
  }

  const refs = (): HTMLElement | null => pop()?.querySelector<HTMLElement>('[data-path-refs]') ?? null
  const boxes = (): HTMLInputElement[] => [...(refs()?.querySelectorAll<HTMLInputElement>('input[type=checkbox]') ?? [])]

  it('★ 只换绑定 → 这块整个不出现(按下去只会得到一个空结果)', async () => {
    await moveIn({ projects: { projects: [], currentProjectId: '' }, movedTo: NEW })
    expect(refs()).toBeNull()
  })

  it('★ 文件没搬成 → 也不出现(新位置上根本没有可改的文件)', async () => {
    await moveIn({
      projects: { projects: [], currentProjectId: '' },
      movedTo: NEW,
      filesMoved: { ok: false, files: 0, bytes: 0, error: '那头磁盘满了' }
    })
    expect(refs()).toBeNull()
  })

  it('★ 搬成了 → 给一颗按钮,但**不自动扫**(扫一遍要把项目里的文件读一遍)', async () => {
    await moveIn()
    expect(refs()).toBeTruthy()
    expect(scanPathRefsFn).not.toHaveBeenCalled()
  })

  it('扫完:from/to 原样写出,逐文件给出命中数和证据行', async () => {
    scanOut = scanFull
    await moveIn()
    await press('扫一遍旧路径')
    expect(scanPathRefsFn).toHaveBeenCalledWith('p1')
    const t = refs()!.textContent!
    expect(t).toContain(OLD)
    expect(t).toContain(NEW)
    expect(t).toContain('README.md')
    expect(t).toContain('2 处')
    // 证据行:勾之前得看得见"改的到底是哪一句"
    expect(t).toContain('cd /Users/x/functree && npm run dev')
    expect(t).toContain('12:')
  })

  it('★ 默认勾选按档来:auto 勾上、ask 不勾、manual 根本不给勾', async () => {
    scanOut = scanFull
    await moveIn()
    await press('扫一遍旧路径')
    const [readme, claude, makefile, src] = boxes()
    expect(readme.checked).toBe(true)
    expect(claude.checked).toBe(true)
    expect(makefile.checked).toBe(false) // json/Makefile 里那条路径可能是别人机器上的挂载点
    expect(src.checked).toBe(false)
    expect(src.disabled).toBe(true) // 源码:批量替换改坏了不一定当场报错
    expect(makefile.disabled).toBe(false)
  })

  it('★ 只把勾上的那些递下去(按钮上的数字和真递的清单是同一份)', async () => {
    scanOut = scanFull
    rewriteOut = [
      { path: 'README.md', ok: true, replaced: 2 },
      { path: '.claude/settings.local.json', ok: true, replaced: 1 },
      { path: 'Makefile', ok: true, replaced: 1 }
    ]
    await moveIn()
    await press('扫一遍旧路径')
    // 手动把 ask 那档勾上,再取消掉一个 auto —— 递下去的必须正好是这一刻的勾选
    await act(async () => {
      boxes()[2].click() // Makefile
      await Promise.resolve()
    })
    await act(async () => {
      boxes()[1].click() // 取消 .claude/settings.local.json
      await Promise.resolve()
    })
    await press('改这 2 个文件')
    expect(rewritePathRefsFn).toHaveBeenCalledWith('p1', ['README.md', 'Makefile'])
  })

  it('★ 结果逐文件摆:冲突那句不许被一句"改完了"盖掉', async () => {
    scanOut = scanFull
    rewriteOut = [
      { path: 'README.md', ok: true, replaced: 2 },
      { path: '.claude/settings.local.json', ok: false, replaced: 0, reason: '这个文件在扫描之后又被改过了,没有覆盖它。' }
    ]
    await moveIn()
    await press('扫一遍旧路径')
    await press('改这 2 个文件')
    const done = refs()!.querySelector('[data-rewrite-done]')!
    expect(done.textContent).toContain('改了 2 处')
    expect(done.textContent).toContain('又被改过')
  })

  it('★ 命中太多只列了一部分 → 必须说出口(不然人以为改完就干净了)', async () => {
    scanOut = { ...scanFull, truncated: true }
    await moveIn()
    await press('扫一遍旧路径')
    expect(refs()!.textContent).toContain('只列了一部分')
  })

  it('★ 扫描本身出错 → 照原文说,不假装是"一个都没找到"', async () => {
    scanOut = { from: OLD, to: NEW, files: [], truncated: false, error: '搜索没能送到执行节点' }
    await moveIn()
    await press('扫一遍旧路径')
    expect(refs()!.textContent).toContain('搜索没能送到执行节点')
  })

  it('一个都没找到 → 说一句"不用做",而不是留一颗按钮让人反复按', async () => {
    scanOut = { from: OLD, to: NEW, files: [], truncated: false }
    await moveIn()
    await press('扫一遍旧路径')
    expect(refs()!.textContent).toContain('没有文件写死这条旧路径')
    expect([...refs()!.querySelectorAll('button')].some((b) => b.textContent?.includes('改这'))).toBe(false)
  })

  it('★ main 说 null(没有"刚搬过"的记忆)→ 说一句并把整块收掉,不画成"扫过了,干净的"', async () => {
    scanOut = null
    await moveIn()
    await press('扫一遍旧路径')
    expect(refs()).toBeNull()
    expect(pop()?.querySelector('.engpop__msg')?.textContent).toContain('没有')
  })
})

describe('mb', () => {
  it('按 1000 进制(和 Finder 一致 —— 这个数字要拿去和"磁盘还剩多少"比)', () => {
    expect(mb(0)).toBe('0 B')
    expect(mb(999)).toBe('999 B')
    expect(mb(1000)).toBe('1.0 KB')
    expect(mb(41_000_000)).toBe('41 MB')
    expect(mb(1_200_000_000)).toBe('1.2 GB')
  })
  it('负数 / NaN 不炸(账单上的数字宁可显示 0 也不能显示 NaN)', () => {
    expect(mb(-1)).toBe('0 B')
    expect(mb(Number.NaN)).toBe('0 B')
  })
})

// ── ③ 坏绑定 ──────────────────────────────────────────────────────────────────

describe('坏绑定', () => {
  it('绑在远程却是本机路径 → 摆出那一块修法', async () => {
    await mount({ projectDir: '/Users/x/functree' })
    await open()
    expect(pop()?.querySelector('[data-bad-binding]')).toBeTruthy()
  })

  it('远程路径 / 本机引擎都不算坏绑定', async () => {
    await mount()
    await open()
    expect(pop()?.querySelector('[data-bad-binding]')).toBeNull()
    await act(() => root.unmount())
    root = createRoot(host)
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    expect(pop()?.querySelector('[data-bad-binding]')).toBeNull()
  })

  it('那颗修按钮在**同 id** 时也真会调 setForProject', async () => {
    // ★ 这条钉的就是「assign() 里不能有 `toId === harnessId` 的 early return」:重新绑到
    //   同一台引擎是唯一能让 main 把目录搬进沙箱的动作,那道 guard 只挡住了修复。
    await mount({ projectDir: '/Users/x/functree' })
    await open()
    await press('重新绑到这台节点')
    expect(setForProjectFn).toHaveBeenCalledWith('p1', 'colima', false, undefined)
  })
})

// ── ④ 连接灯的零副作用 ────────────────────────────────────────────────────────

describe('连接灯', () => {
  it('浮层打开时那次 probe **不带 connect** —— 一颗看状态的灯不许顺手把 VM 叫起来', async () => {
    await mount()
    await open()
    expect(probeFn).toHaveBeenCalledTimes(1)
    expect(probeFn.mock.calls[0]).toEqual(['colima'])
    // 灰灯写的是「还没连上」,**不是**「连不上」:只读缓存那一次答不了后者。
    expect(txt()).toContain('还没连上')
    expect(txt()).not.toContain('连不上')
  })

  it('本机引擎不摆这颗灯 —— 它就是这个进程,没有「连不连」这件事', async () => {
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    expect(probeFn).not.toHaveBeenCalled()
    expect(pop()?.querySelector('.engpop__conn')).toBeNull()
  })

  it('活着时说「连着」,而且不再给那颗「连一下试试」', async () => {
    probeOut = { local: false, live: true, cwdRoot: '/home/vm/selena-node/work' }
    await mount()
    await open()
    expect(txt()).toContain('连着')
    expect([...pop()!.querySelectorAll('button')].some((b) => b.textContent?.includes('连一下试试'))).toBe(false)
  })

  it('人按了「连一下试试」才带 connect: true,失败的理由照原文显示', async () => {
    await mount()
    await open()
    probeOut = { local: false, live: false, cwdRoot: null, reason: '连不上「Colima 执行节点」—— 看看它的 VM 在不在跑。' }
    await press('连一下试试')
    expect(probeFn).toHaveBeenLastCalledWith('colima', true)
    expect(txt()).toContain('看看它的 VM 在不在跑')
  })
})

// ── ⑤ 账号切换(设计文档 §6.6②)────────────────────────────────

describe('账号切换', () => {
  beforeEach(() => {
    accountsOut = [
      { id: 'sub', name: 'Claude 订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription' },
      { id: 'llm', name: '网关 · 平台组', short: 'litellm', protocol: 'anthropic', kind: 'gateway' },
      // 协议不匹配的账号:候选里必须**直接不出现**(§1.1③),不是灰掉。
      { id: 'oai', name: '某 openai 网关', short: 'oai 网关', protocol: 'openai', kind: 'gateway' }
    ]
    modelConfigOut = { accountId: 'sub', permissions: { allow: [], deny: [] }, compactWindow: 150000 }
    projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/home/vm/selena-node/work/functree', harnessId: 'colima' }
  })

  const select = (): HTMLSelectElement => pop()!.querySelector<HTMLSelectElement>('[aria-label="这个项目用哪个引擎和账号"]')!
  const values = (): string[] => [...select().options].map((o) => o.value)
  const choose = async (value: string): Promise<void> => {
    await act(async () => {
      select().value = value
      select().dispatchEvent(new Event('change', { bubbles: true }))
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
  }

  it('账号还没取回来:下拉禁用,不列半份单子', async () => {
    let give = (): void => {}
    accountListFn.mockImplementationOnce(() => new Promise((res) => (give = () => res(accountsOut))))
    await mount()
    await open()
    expect(select().disabled).toBe(true)
    expect(values()).toEqual(['__inh'])
    expect(txt()).not.toContain('这台节点上跑不了')
    await act(async () => {
      give()
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
    expect(select().disabled).toBe(false)
    expect(values()).toContain('claude-code|llm')
  })

  it('项目在 VM 上:能在 VM 里跑的引擎都列出来,选中就连引擎一起换;核对那台机器的那几秒有话说', async () => {
    await mount()
    await open()
    expect(values()).toEqual(['__inh', 'claude-code|sub', 'claude-code|llm', 'codex|oai', 'codex|'])
    expect(txt()).not.toContain('先把项目搬回本机')
    let give = (): void => {}
    setEngineFn.mockImplementationOnce(() => new Promise((res) => (give = () => res({ projects: { projects: [projectOut], currentProjectId: 'p1' } }))))
    await choose('codex|oai')
    expect(setEngineFn).toHaveBeenCalledWith('p1', { runtime: 'codex', accountId: 'oai' })
    expect(txt()).toContain('正在问「Colima 执行节点」那台机器上的 Codex 能不能用')
    expect(select().disabled).toBe(true)
    await act(async () => {
      give()
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
    expect(txt()).not.toContain('正在问')
    expect(txt()).toContain('已换成 Codex')
  })

  it('★ 换过去了、但那台机器上还没装:两件事都说;只换账号时只说差的那一步', async () => {
    setEngineGap = '那台 VM 上还没有装 Codex。'
    try {
      await mount()
      await open()
      await choose('codex|oai')
      expect(txt()).toContain('已换成 Codex')
      expect(txt()).toContain('那台 VM 上还没有装 Codex。')
      await choose('claude-code|llm')
      expect(txt()).not.toContain('已换成')
      expect(txt()).toContain('那台 VM 上还没有装 Codex。')
    } finally {
      setEngineGap = ''
    }
  })

  it('还不能在 VM 里跑的引擎不列,并说要先搬回本机;项目在本机时照列', async () => {
    const was = { ...ENGINES.codex }
    Object.assign(ENGINES.codex, { remote: false })
    try {
      await mount()
      await open()
      expect(values()).toEqual(['__inh', 'claude-code|sub', 'claude-code|llm'])
      expect(txt()).toContain('Codex 还不能在 VM 里跑。要用它,先把项目搬回本机。')
      act(() => root.unmount())
      root = createRoot(host)
      projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/Users/x/functree' }
      await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
      await open()
      expect(values()).toContain('codex|oai')
    } finally {
      Object.assign(ENGINES.codex, was)
    }
    expect(ENGINES.codex.remote).toBe(true)
  })

  it('项目在 VM 上、用引擎自己的登录:写明是 VM 里那份', async () => {
    harnesses = [LOCAL, VM, VM_CODEX]
    accountsOut = accountsOut.filter((a) => a.id !== 'oai')
    projectOut = { ...projectOut, harnessId: 'colima-codex' }
    await mount({ harnessId: 'colima-codex' })
    await open()
    expect(select().options[0].textContent).toBe('默认账号(VM 里的 ChatGPT 订阅)')
    // 组里那条「用它自己的登录」也是 VM 里那份,钉在它上面同样;key 账号的令牌是这台 Mac 送过去的,不加。
    expect([...select().querySelectorAll('option')].map((o) => o.textContent)).toEqual(
      expect.arrayContaining(['VM 里的 ChatGPT 订阅', 'VM 里的 Claude 订阅', '网关 · 平台组'])
    )
  })

  it('项目钉在引擎自己的登录上(盘上存的是空串):同样写明是 VM 里那份', async () => {
    harnesses = [LOCAL, VM, VM_CODEX]
    projectOut = { ...projectOut, harnessId: 'colima-codex', layer: { accountId: '' } }
    await mount({ harnessId: 'colima-codex' })
    await open()
    expect(select().value).toBe('codex|')
    expect(select().selectedOptions[0]!.textContent).toBe('VM 里的 ChatGPT 订阅')
  })

  // 项目在 VM 上时这一下可能要等几分钟(先开机),人会关掉浮层、切到别的项目。
  describe('等的时候浮层关了', () => {
    type Out = Awaited<ReturnType<typeof setEngineFn>>
    const here = (extra: Partial<Out> = {}): Out => ({ projects: { projects: [projectOut], currentProjectId: 'p1' }, ...extra })
    const drain = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) await Promise.resolve()
    }
    /** 选了 Codex、还没回话。 */
    async function waiting(): Promise<{ give: (r: Out) => Promise<void>; fail: (e: Error) => Promise<void> }> {
      let ok: (r: Out) => void = () => {}
      let bad: (e: Error) => void = () => {}
      setEngineFn.mockImplementationOnce(
        () =>
          new Promise<Out>((res, rej) => {
            ok = res
            bad = rej
          })
      )
      await mount()
      await open()
      await choose('codex|oai')
      return {
        give: (r) => act(async () => (ok(r), drain())),
        fail: (e) => act(async () => (bad(e), drain()))
      }
    }
    const toggle = open

    it('★ 重新打开还看得到在等;没换成就发通知,点名是哪个项目,再打开不留上一次的话', async () => {
      const w = await waiting()
      await toggle()
      expect(pop()).toBeNull()
      await toggle()
      expect(txt()).toContain('正在问「Colima 执行节点」')
      expect(select().disabled).toBe(true)
      await toggle()
      await w.give(here({ error: 'VM 起不来。' }))
      expect(onNotice.mock.calls).toEqual([['项目「functree」没换成 Codex', 'VM 起不来。', 'error']])
      await toggle()
      expect(txt()).not.toContain('VM 起不来')
      expect(select().disabled).toBe(false)
    })

    it('★ 换过去了但那边还差一步:也说;一切顺利就不打扰', async () => {
      const w = await waiting()
      await toggle()
      await w.give(here({ gap: '那台 VM 上还没有装 Codex。' }))
      expect(onNotice).toHaveBeenCalledTimes(1)
      expect(onNotice.mock.calls[0]).toEqual(['项目「functree」的 Codex 还差一步', expect.stringContaining('那台 VM 上还没有装 Codex。'), 'warn'])

      onNotice.mockClear()
      await toggle()
      setEngineFn.mockImplementationOnce(async () => here())
      await choose('codex|')
      expect(onNotice).not.toHaveBeenCalled()
    })

    it('★ 切到别的项目之后才回来:写给原来那个项目,不写进眼前这个的浮层', async () => {
      const w = await waiting()
      await mount({ projectId: 'p2', projectName: 'other' })
      expect(txt()).not.toContain('正在问')
      await w.give(here({ error: 'VM 起不来。' }))
      expect(txt()).not.toContain('VM 起不来')
      expect(onNotice.mock.calls).toEqual([['项目「functree」没换成 Codex', 'VM 起不来。', 'error']])
    })

    it('浮层还开着时抛错:写在里面,下拉放开,不另发通知', async () => {
      const w = await waiting()
      await w.fail(new Error('桥断了'))
      expect(txt()).toContain('没换成:桥断了')
      expect(select().disabled).toBe(false)
      expect(onNotice).not.toHaveBeenCalled()
    })
  })

  it('「搬到别的节点」不列同一台 VM 上的别的引擎(那是换引擎),别的 VM 和本机照列', async () => {
    const other: Harness = { ...VM_CODEX, id: 'vm2-codex', name: 'VM2 · Codex', transport: { kind: 'colima', profile: 'two', localPort: 8792 } }
    harnesses = [LOCAL, VM, VM_CODEX, other]
    await mount()
    await open()
    const to = pop()!.querySelector<HTMLSelectElement>('[aria-label="搬到哪台节点"]')!
    expect([...to.options].map((o) => o.value)).toEqual(['', 'local', 'vm2-codex'])
  })

  it('本机项目:所有已接通引擎的账号都能选,选中就连引擎一起换,并说清已开的对话不变', async () => {
    projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/Users/x/functree' }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    expect(values()).toEqual(['__inh', 'claude-code|sub', 'claude-code|llm', 'codex|oai', 'codex|'])
    expect(txt()).not.toContain('先把项目搬回本机')
    await choose('codex|oai')
    expect(setEngineFn).toHaveBeenCalledWith('p1', { runtime: 'codex', accountId: 'oai' })
    expect(onProjects).toHaveBeenCalled()
    expect(txt()).toContain('已经开着的对话还在 Claude Code 上')
  })

  it('换不了:显示原因,下拉停在原来那个', async () => {
    setEngineError = '账号「x」用不了。'
    projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/Users/x/functree' }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    await choose('codex|oai')
    expect(txt()).toContain('账号「x」用不了。')
    expect(select().value).toBe('__inh')
    setEngineError = ''
  })

  it('没有项目层覆盖时,下拉停在当前引擎那组的「默认账号」,写着是哪个', async () => {
    await mount()
    await open()
    expect(select().value).toBe('__inh')
    expect(select().options[0].textContent).toBe('默认账号(VM 里的 Claude 订阅)')
    expect((select().options[0].parentElement as HTMLOptGroupElement).label).toBe('Claude Code')
    // 没钉过,不该有「改回默认」。
    expect([...pop()!.querySelectorAll('button')].some((b) => b.textContent?.includes('改回默认'))).toBe(false)
  })

  it('按引擎分组:组名是引擎,组里只写账号名', async () => {
    projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/Users/x/functree' }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree' })
    await open()
    const groups = [...select().querySelectorAll('optgroup')].map((g) => [g.label, ...[...g.children].map((o) => o.textContent)])
    expect(groups).toEqual([
      ['Claude Code', '默认账号(Claude 订阅)', 'Claude 订阅', '网关 · 平台组'],
      ['Codex', '某 openai 网关', 'ChatGPT 订阅']
    ])
  })

  it('选同一个引擎的另一个账号:下拉停在选中的那个 + 出现「改回默认」', async () => {
    await mount()
    await open()
    await choose('claude-code|llm')
    expect(setEngineFn).toHaveBeenCalledWith('p1', { runtime: 'claude-code', accountId: 'llm' })
    expect(select().value).toBe('claude-code|llm')
    expect([...pop()!.querySelectorAll('button')].some((b) => b.textContent?.includes('改回默认'))).toBe(true)
  })

  it('「改回默认」= 整层里只删 accountId 这一个字段,不影响旁边的 MCP 覆盖', async () => {
    projectOut = { ...projectOut, layer: { accountId: 'llm', mcp: { feishu: true } } }
    await mount()
    await open()
    await press('改回默认')
    // ⚠️ 传的是「删掉 accountId 之后剩下的那份」,不是 null 整层清空 —— mcp 覆盖必须还在。
    expect(setProjectLayerFn).toHaveBeenCalledWith('p1', { mcp: { feishu: true } })
  })
})

// ── ⑥ MCP 项目层(设计文档 §6.6③/§6.6④)───────────────────────

describe('MCP 项目层', () => {
  beforeEach(() => {
    mcpServersOut = [
      { id: 'feishu', name: '飞书', enabled: true },
      { id: 'pg', name: 'Postgres 只读', enabled: false }
    ]
    projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/home/vm/selena-node/work/functree', harnessId: 'colima' }
  })

  it('没配服务器时整块不渲染', async () => {
    mcpServersOut = []
    await mount()
    await open()
    expect(txt()).not.toContain('默认挂哪些 MCP')
  })

  it('配了服务器:没有项目层覆盖的行显示「跟随全局」,状态和全局 enabled 一致', async () => {
    await mount()
    await open()
    expect(txt()).toContain('跟随全局(开)') // feishu: enabled true
    expect(txt()).toContain('跟随全局(关)') // pg: enabled false
  })

  it('拨一下开关 = 写项目层 mcp 覆盖(整层替换,不是单独一个 mcp store)', async () => {
    await mount()
    await open()
    const sw = pop()!.querySelector<HTMLButtonElement>('.mcprow__sw[aria-label="飞书"]')!
    expect(sw.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      sw.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setProjectLayerFn).toHaveBeenCalledWith('p1', { mcp: { feishu: false } })
  })

  it('「N 项能力受限」吃掉 MCP 缺口(caps.mcpUsable < 配的总数)——本机全绿时不该出现这一条', async () => {
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, mcpUsable: 2 } }) // 2/2,没有缺口
    await open()
    expect(txt()).not.toContain('项能力受限')
  })

  it('★ VM 上一个不差,也不说成「可用」:只说档位许不许,localhost / 只装在 Mac 上的那种不一定连得上', async () => {
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, mcpUsable: 2 } })
    await open()
    expect(txt()).toContain('VM 上允许用 2/2')
    expect(txt()).toContain('地址写 localhost 的、命令只装在 Mac 上的,在 VM 里不一定连得上')
    expect(txt()).not.toContain('可用 2/2')
  })

  it('caps.mcpUsable 比配的总数少 → 折进「N 项能力受限」,判据是能力位不是"是不是远程"', async () => {
    await mount({ caps: { ...DEFAULT_HARNESS_CAPS, mcpUsable: 1 } }) // 1/2:有一个是「运维」档
    await open()
    expect(txt()).toContain('1 项能力受限')
    // ⚠️ 「N 项能力受限」是 `<summary>`,不是 `<button>` —— press() 只找 button,这里直接展开
    // 那个 <details>(点 summary 原生就会切换 open)。
    await act(async () => {
      pop()!.querySelector<HTMLElement>('.engpop__chip--warn')!.click()
      await Promise.resolve()
    })
    expect(txt()).toContain('VM 上允许用的 MCP = 1/2')
    expect(txt()).toContain('差的 1 个是「运维(高危)」档的:在 VM 里一律不让用') // 说清差的是哪几个、为什么
    expect(txt(), '不让用 ≠ 没送过去,这句得说出来').toContain('配置和密钥仍会随对话送过去')
  })

  it('本机的引擎用不上自配的 MCP(ACP):只说个数,不提 VM', async () => {
    projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/Users/x/functree' }
    await mount({ harnessId: 'local', projectDir: '/Users/x/functree', caps: { ...DEFAULT_HARNESS_CAPS, mcpUsable: 0 } })
    await open()
    expect(txt()).toContain('这台节点上可用的 MCP = 0/2')
    expect(txt()).not.toContain('VM')
  })
})

// ── 技能项目层(P0.5,shared/harness.ts `HarnessLayer.skills`)────────────────────

describe('技能项目层', () => {
  beforeEach(() => {
    skillNamesOut = [
      { name: 'pdf-fill', description: '填 PDF 表单' },
      { name: 'brand-voice', description: '按品牌语气改稿' }
    ]
    projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/home/vm/selena-node/work/functree', harnessId: 'colima' }
  })

  // 回归:跟 MCP 项目层不一样,这一节不因为候选是空的就整块消失——空的背后往往是"启用本地
  // 技能"那颗开关(设置→扩展)没打开,而那颗开关不在这个浮层里,用户没法从"整块消失"猜到
  // 该去哪开。所以标题永远在,只是内容换成一句指路的空态提示。
  it('没有候选技能时标题还在,换成一句指路的空态提示,而不是整块消失', async () => {
    skillNamesOut = []
    await mount()
    await open()
    expect(txt()).toContain('默认启用哪些技能')
    expect(txt()).toContain('启用本地技能')
  })

  it('配了候选:没有项目层覆盖的行显示技能说明,不是"跟随全局"这种字样(技能没有全局开关)', async () => {
    await mount()
    await open()
    expect(txt()).toContain('填 PDF 表单')
    expect(txt()).toContain('按品牌语气改稿')
  })

  it('项目用别的引擎时写明这份名单不生效;Claude Code 项目上没有这句', async () => {
    await mount()
    await open()
    expect(txt()).not.toContain('不看这份名单')
    act(() => root.unmount())
    root = createRoot(host)
    harnesses = [LOCAL, { id: 'cx', name: 'Codex', runtime: 'codex', location: 'local' }]
    projectOut = { id: 'p1', name: 'functree', kind: 'opened', dir: '/Users/x/functree', harnessId: 'cx' }
    await mount({ harnessId: 'cx', projectDir: '/Users/x/functree' })
    await open()
    expect(txt()).toContain('不看这份名单')
  })

  it('拨一下开关 = 写项目层 skills 覆盖(整层替换)', async () => {
    await mount()
    await open()
    const sw = pop()!.querySelector<HTMLButtonElement>('.mcprow__sw[aria-label="pdf-fill"]')!
    expect(sw.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      sw.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setProjectLayerFn).toHaveBeenCalledWith('p1', { skills: { 'pdf-fill': false } })
  })

  it('钉过之后再点「✕」= 恢复默认启用,整层里只删这一个技能键', async () => {
    projectOut = { ...projectOut, layer: { accountId: 'llm', skills: { 'pdf-fill': false } } }
    await mount()
    await open()
    expect(txt()).toContain('项目层设的:关')
    const undo = pop()!.querySelector<HTMLButtonElement>('.mcprow__undo[title="恢复默认启用"]')!
    await act(async () => {
      undo.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setProjectLayerFn).toHaveBeenCalledWith('p1', { accountId: 'llm' })
  })

  it('提示文案说清楚只对下一次新会话生效——没有会话层热切换', async () => {
    await mount()
    await open()
    expect(txt()).toContain('只对下一次新开的对话生效')
  })
})

// ── harnessIdForProject ───────────────────────────────────────────────────────

describe('harnessIdForProject', () => {
  const list = (projects: ProjectList['projects']): ProjectList['projects'] => projects

  it('读得出绑定', () => {
    expect(harnessIdForProject('p1', list([{ id: 'p1', name: 'a', kind: 'opened', dir: '/w/a', harnessId: 'colima' }]))).toBe('colima')
  })

  it('缺席 = 本机 —— 老的 projects.json 里没有这一格', () => {
    expect(harnessIdForProject('p1', list([{ id: 'p1', name: 'a', kind: 'opened', dir: '/w/a' }]))).toBe('local')
  })

  it('查不到那条项目也回落本机,不返回 undefined', () => {
    expect(harnessIdForProject('nope', list([{ id: 'p1', name: 'a', kind: 'opened', dir: '/w/a', harnessId: 'colima' }]))).toBe('local')
  })
})
