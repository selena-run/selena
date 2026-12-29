// @vitest-environment jsdom
//
// 「新建/打开项目」那张卡(H4i)。守的是**约定**,不是像素:
//   ① 顺序不能反 —— 先选引擎,选到远程才去问那台机器上的目录(§8 代码跟着执行面走);
//   ② 本机 open 走今天的老路(system 选择器)不改;本机 create 现在要先问一句项目名
//      (不再是直接建、名字由 main 侧顺手编号)——这张卡就是来问事儿的,create 不该例外;
//   ③ 远程分支登记完**要把它设成当前项目** —— addRemoteProject 刻意不切,不补这一步的话
//      "新建了一个项目却没跳过去",和本机两条路径的行为就分叉了;
//   ④ 失败照原文显示 —— 空目录树和「问不出来」在屏幕上长得一样,后者被画成前者,人会得出
//      「那台机器上什么都没有」的错结论,然后手输路径去撞沙箱闸;
//   ⑤ 慢回包不许覆盖新的 —— 第一次连远程要十几秒(推 bundle、起隧道),这段时间人完全可能
//      又点了别处。不作废旧回包的话屏幕上出现的是**上一个**目录,而路径条写着新的。
//
// 跟着 project-toolbar.test.tsx 的做法:文件级 jsdom,**不引 @testing-library**,直接
// react-dom/client。桥必须在 import 之前立好(ui-shared 在模块加载时就读 window.api.platform)。
//
// 变异验证(逐个改 new-project.tsx 一行 → 跑本文件 → 精确还原,五个都真的变红):
//   A 删掉 `.then` 里的 `if (seq !== seqRef.current) return`  → 「慢的那次…丢掉它」红
//   B 删掉 `.catch` 里的同一句                                → 「慢的那次是失败回来的」红
//   C `canSubmit` 里去掉 `!nameBad`                           → 「名字没填/不合法」红
//   D 登记完跳过 `setCurrent` 直接 `onDone(list)`             → 「切成当前项目」+「找不回那条」红
//   E `listDir` 拒答时补一棵空目录树而不是 `setErr`            → 「问不出来 ≠ 什么都没有」红
// ⚠️ 第一版的 A 是**空的**:那条用例拿「远程 → 本机」试,而切回本机后 remote 为 false、整个浏览器区
//    根本不渲染,判据删掉照样全绿。所以它现在用两台**远程**引擎(见那个 describe 里的说明)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Harness, HarnessDirListing, ProjectList } from '../../shared/api'

const LOCAL: Harness = { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local' }
const COLIMA: Harness = { id: 'colima', name: 'Colima 执行节点', runtime: 'claude-code', location: 'remote' }
/** 第二台远程引擎 —— 只有它能试出「慢回包覆盖新选择」那条(切回本机时浏览器整块不渲染,试不出来)。 */
const OTHER: Harness = { id: 'other', name: 'Zeta 执行节点', runtime: 'claude-code', location: 'remote' }
const VM_ROOT = '/home/vm/selena-node/work'
const OTHER_ROOT = '/srv/zeta/work'

/** 一页假目录树。默认根那一页有两个子目录。 */
const page = (dir = VM_ROOT, dirs = ['proj', 'work'], truncated = false): HarnessDirListing => ({
  root: VM_ROOT,
  dir,
  parent: dir === VM_ROOT ? null : VM_ROOT,
  dirs,
  truncated
})

const listOf = (...projects: ProjectList['projects']): ProjectList => ({
  projects,
  currentProjectId: projects[0]?.id ?? ''
})

/** listDir 的回包由每条用例摆(带 id 是为了让两台远程引擎能各答各的)。默认:根那一页。 */
let dirOut: (id: string, dir?: string) => Promise<{ listing: HarnessDirListing | null; reason?: string }> = async (
  _id,
  dir
) => ({ listing: page(dir) })
let addOut: ProjectList | null = null
/** 「选择目录…」这次系统对话框选出来的路径。null = 人点了取消。 */
let pickOut: string | null = '/Volumes/code'

const api = {
  platform: 'darwin',
  harness: {
    listDir: vi.fn((id: string, dir?: string) => dirOut(id, dir)),
    addRemoteProject: vi.fn(async (_dir: string, _id: string, _name?: string) => addOut),
    pickLocalParent: vi.fn(async (_title?: string) => pickOut)
  },
  project: {
    create: vi.fn(async () => listOf({ id: 'pNew', name: '项目', kind: 'managed' as const, dir: '/u/pNew' })),
    openFolder: vi.fn(async (): Promise<ProjectList | null> =>
      listOf({ id: 'pOpen', name: 'repo', kind: 'opened' as const, dir: '/w/repo' })
    ),
    setCurrent: vi.fn(async (id: string) => listOf({ id, name: 'x', kind: 'opened' as const, dir: '/d' }))
  }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { NewProjectDialog, isSaneFolderName, shortPath, sortHarnessesForPicker } = await import('./new-project')

// ── 渲染台 ────────────────────────────────────────────────────────────────────

let host: HTMLDivElement
let root: Root
const onCancel = vi.fn()
const onDone = vi.fn()

type Props = Partial<React.ComponentProps<typeof NewProjectDialog>>

async function mount(props: Props = {}): Promise<void> {
  await act(async () => {
    root.render(
      <NewProjectDialog
        mode="create"
        harnesses={[LOCAL, COLIMA]}
        onCancel={onCancel}
        onDone={onDone}
        {...props}
      />
    )
  })
  await settle()
}

/** 把在飞的 promise 冲干净(listDir / addRemoteProject 都是异步的)。 */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

const q = (sel: string): HTMLElement | null => host.querySelector(sel)
const txt = (sel: string): string => q(sel)?.textContent ?? ''
const dirBtns = (): string[] =>
  [...host.querySelectorAll('[data-npd-dir]')].map((b) => b.getAttribute('data-npd-dir') ?? '')

const click = async (el: Element | null): Promise<void> => {
  if (!el) throw new Error('要点的东西不在')
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await settle()
}

/**
 * 选一台引擎。
 *
 * 派的是 **click** 而不是 change:React 给 radio/checkbox 的 `onChange` 实际挂在 click 上
 * (ChangeEventPlugin 对这两种 input 就是这么接的),手派一个 `new Event('change')` 它压根收不到。
 */
const pick = async (id: string): Promise<void> => {
  const input = host.querySelector(`[data-npd-engine="${id}"] input`) as HTMLInputElement | null
  if (!input) throw new Error(`找不到引擎「${id}」那一项`)
  await click(input)
}

/**
 * 往「新文件夹名」里打字。
 *
 * 不能直接 `input.value = x` —— React 在受控 input 上装了自己的 value 描述符,直接赋值会把它的
 * "上一次的值"一起改掉,于是 input 事件到达时 React 比较发现"没变化"、静默不触发 onChange
 * (症状:屏幕上字有了、state 是空的,主按钮一直灰着)。得走**原型上**那个 setter 绕开它。
 */
const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
const type = async (value: string): Promise<void> => {
  const input = q('[data-npd-name]') as HTMLInputElement | null
  if (!input) throw new Error('没有那个输入框')
  await act(async () => {
    nativeValue?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await settle()
}

beforeEach(() => {
  dirOut = async (_id, dir) => ({ listing: page(dir) })
  addOut = listOf({ id: 'rZ', name: 'work', kind: 'opened', dir: `${VM_ROOT}/work`, harnessId: 'colima' })
  pickOut = '/Volumes/code'
  onCancel.mockClear()
  onDone.mockClear()
  api.harness.listDir.mockClear()
  api.harness.addRemoteProject.mockClear()
  api.harness.pickLocalParent.mockClear()
  api.project.create.mockClear()
  api.project.openFolder.mockClear()
  api.project.setCurrent.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

// ── 纯函数 ────────────────────────────────────────────────────────────────────

describe('纯零件', () => {
  it('引擎排序:本机在前(它是默认),其余按名字', () => {
    const other: Harness = { id: 'z', name: 'A 号远端', runtime: 'claude-code', location: 'remote' }
    expect(sortHarnessesForPicker([COLIMA, other, LOCAL]).map((h) => h.id)).toEqual(['local', 'z', 'colima'])
  })

  it('路径太长从**头**省略(尾巴才是人认得出的那一截)', () => {
    expect(shortPath('/a/b', 10)).toBe('/a/b')
    const cut = shortPath('/very/long/path/to/somewhere/deep/inside', 12)
    expect(cut.startsWith('…')).toBe(true)
    expect(cut.endsWith('inside')).toBe(true)
    expect(cut).toHaveLength(12)
  })

  it('文件夹名只挡「会拼出别的目录」的那几种', () => {
    expect(isSaneFolderName('proj')).toBe(true)
    expect(isSaneFolderName(' proj ')).toBe(true) // 两头空格会被 trim
    expect(isSaneFolderName('我的项目')).toBe(true)
    for (const bad of ['', '   ', '.', '..', 'a/b', '/abs']) expect(isSaneFolderName(bad)).toBe(false)
  })
})

// ── ① 顺序:先引擎,后目录 ────────────────────────────────────────────────────

describe('先选引擎,再挑目录', () => {
  it('默认选中本机 → 一次也不去问远程引擎的目录', async () => {
    await mount()
    expect(api.harness.listDir).not.toHaveBeenCalled()
    expect(q('[data-npd-browser]')).toBeNull()
  })

  it('选到远程引擎 → 立刻拉它的**沙箱根那一页**(不带 dir,根由那头说)', async () => {
    await mount()
    await pick('colima')
    expect(api.harness.listDir).toHaveBeenCalledWith('colima', undefined)
    expect(txt('[data-npd-browser]')).toContain(VM_ROOT)
    expect(dirBtns()).toEqual(['proj', 'work'])
  })

  it('点一个子目录 → 进那一层;「上一级」退回去', async () => {
    await mount()
    await pick('colima')
    await click(q('[data-npd-dir="proj"]'))
    expect(api.harness.listDir).toHaveBeenLastCalledWith('colima', `${VM_ROOT}/proj`)
    const up = q('[data-npd-up]') as HTMLButtonElement
    expect(up.disabled).toBe(false)
    await click(up)
    expect(api.harness.listDir).toHaveBeenLastCalledWith('colima', VM_ROOT)
  })

  it('★ 在根上「上一级」是**禁用**的 —— 不禁用就是一颗点了没反应的按钮(那头会 404)', async () => {
    await mount()
    await pick('colima')
    expect((q('[data-npd-up]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('★ 目录被截断要说出来(不说 = 人翻不到自己那个文件夹,只会以为它不在)', async () => {
    dirOut = async (_id, dir) => ({ listing: page(dir, ['a'], true) })
    await mount()
    await pick('colima')
    expect(q('[data-npd-truncated]')).not.toBeNull()
  })

  it('切回本机 → 目录浏览器整块收掉(那是另一台机器的东西)', async () => {
    await mount()
    await pick('colima')
    expect(q('[data-npd-browser]')).not.toBeNull()
    await pick('local')
    expect(q('[data-npd-browser]')).toBeNull()
  })
})

// ── ② 本机分支 ────────────────────────────────────────────────────────────────

describe('本机引擎', () => {
  it('★ create:名字没填 → 主按钮点不动,一次也不去建', async () => {
    await mount({ mode: 'create' })
    expect((q('[data-npd-ok]') as HTMLButtonElement).disabled).toBe(true)
    await click(q('[data-npd-ok]'))
    expect(api.project.create).not.toHaveBeenCalled()
  })

  it('create:填了名字、没另外挑目录 → project.create(名字, undefined, local);拿到列表就 onDone', async () => {
    await mount({ mode: 'create' })
    await type('我的项目')
    await click(q('[data-npd-ok]'))
    expect(api.project.create).toHaveBeenCalledWith('我的项目', undefined, 'local')
    expect(api.harness.addRemoteProject).not.toHaveBeenCalled()
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ currentProjectId: 'pNew' }))
  })

  it('create:点「选择目录…」→ 用那个目录建(project.create(名字, 目录))', async () => {
    await mount({ mode: 'create' })
    await type('我的项目')
    await click(q('[data-npd-pick-dir]'))
    expect(api.harness.pickLocalParent).toHaveBeenCalled()
    expect(txt('[data-npd-target]')).toContain('/Volumes/code/我的项目')
    await click(q('[data-npd-ok]'))
    expect(api.project.create).toHaveBeenCalledWith('我的项目', '/Volumes/code', 'local')
  })

  it('★ 系统对话框里点了取消(pickLocalParent → null)→ 存放目录不变,照样能建到默认位置', async () => {
    pickOut = null
    await mount({ mode: 'create' })
    await type('我的项目')
    await click(q('[data-npd-pick-dir]'))
    expect(q('[data-npd-target]')).toBeNull() // 还是没另外挑,走默认
    await click(q('[data-npd-ok]'))
    expect(api.project.create).toHaveBeenCalledWith('我的项目', undefined, 'local')
  })

  it('设置里配了默认存放目录 → 这张卡一打开就用它(不用再挑一次)', async () => {
    await mount({ mode: 'create', defaultProjectDir: '/Users/me/code' })
    expect(txt('[data-npd-target]')).toBe('') // 名字还没填,先不画预览
    await type('我的项目')
    expect(txt('[data-npd-target]')).toContain('/Users/me/code/我的项目')
    await click(q('[data-npd-ok]'))
    expect(api.project.create).toHaveBeenCalledWith('我的项目', '/Users/me/code', 'local')
  })

  it('open → project.openFolder()(不问名字,走系统选择器)', async () => {
    await mount({ mode: 'open' })
    await click(q('[data-npd-ok]'))
    expect(api.project.openFolder).toHaveBeenCalledWith('local')
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ currentProjectId: 'pOpen' }))
  })

  // 0-10:卡上选的本机引擎要一路带到主进程。以前 submitLocal 不传 engineId —— 选了本机 Codex
  // 照样建成本机 Claude 的项目,而界面上看不出任何不对。
  it('★ 默认引擎是本机 Codex → 卡一打开就选中它,建/打开都把它的 id 带过去', async () => {
    const cx: Harness = { id: 'cx', name: '本机 Codex', runtime: 'codex', location: 'local', isDefault: true } // 名字排在本机 Claude 后面,才钉得住 isDefault 那一手
    await mount({ mode: 'create', harnesses: [LOCAL, COLIMA, cx] })
    expect((q('[data-npd-engine="cx"] input') as HTMLInputElement).checked).toBe(true)
    await type('我的项目')
    await click(q('[data-npd-ok]'))
    expect(api.project.create).toHaveBeenCalledWith('我的项目', undefined, 'cx')
    act(() => root.unmount())
    root = createRoot(host)
    await mount({ mode: 'open', harnesses: [LOCAL, COLIMA, cx] })
    await click(q('[data-npd-ok]'))
    expect(api.project.openFolder).toHaveBeenCalledWith('cx')
  })

  it('★ 默认是 Codex,但人在卡上改选本机 Claude → 带的是 local(主进程据此不套默认)', async () => {
    const cx: Harness = { id: 'cx', name: '本机 Codex', runtime: 'codex', location: 'local', isDefault: true } // 名字排在本机 Claude 后面,才钉得住 isDefault 那一手
    await mount({ mode: 'create', harnesses: [LOCAL, COLIMA, cx] })
    await pick('local')
    await type('我的项目')
    await click(q('[data-npd-ok]'))
    expect(api.project.create).toHaveBeenCalledWith('我的项目', undefined, 'local')
  })

  it('★ 系统选择器里点了取消(openFolder → null)→ 整张卡一起收掉,不留在屏上等第二次', async () => {
    api.project.openFolder.mockResolvedValueOnce(null)
    await mount({ mode: 'open' })
    await click(q('[data-npd-ok]'))
    expect(onDone).not.toHaveBeenCalled()
    expect(onCancel).toHaveBeenCalled()
  })
})

// ── ③ 远程分支:登记 + 切过去 ─────────────────────────────────────────────────

describe('远程引擎', () => {
  it('create:路径 = 当前这一页 + 新文件夹名,登记后**切成当前项目**', async () => {
    await mount({ mode: 'create' })
    await pick('colima')
    await type('work')
    await click(q('[data-npd-ok]'))
    expect(api.harness.addRemoteProject).toHaveBeenCalledWith(`${VM_ROOT}/work`, 'colima', 'work')
    // ★ 这一步是这条分支的全部要害:addRemoteProject 刻意不切当前项目,不补就"建了却没跳过去"
    expect(api.project.setCurrent).toHaveBeenCalledWith('rZ')
    expect(onDone).toHaveBeenCalled()
  })

  it('create:进一层之后再新建 → 拼的是**那一层**的路径', async () => {
    addOut = listOf({ id: 'rD', name: 'x', kind: 'opened', dir: `${VM_ROOT}/proj/x`, harnessId: 'colima' })
    await mount({ mode: 'create' })
    await pick('colima')
    await click(q('[data-npd-dir="proj"]'))
    await type('x')
    await click(q('[data-npd-ok]'))
    expect(api.harness.addRemoteProject).toHaveBeenCalledWith(`${VM_ROOT}/proj/x`, 'colima', 'x')
  })

  it('open:直接用当前这一页的目录,不带名字', async () => {
    addOut = listOf({ id: 'rP', name: 'proj', kind: 'opened', dir: `${VM_ROOT}/proj`, harnessId: 'colima' })
    await mount({ mode: 'open' })
    await pick('colima')
    await click(q('[data-npd-dir="proj"]'))
    await click(q('[data-npd-ok]'))
    expect(api.harness.addRemoteProject).toHaveBeenCalledWith(`${VM_ROOT}/proj`, 'colima', undefined)
    expect(api.project.setCurrent).toHaveBeenCalledWith('rP')
  })

  it('★ 名字没填/不合法 → 主按钮点不动,一次也不去登记', async () => {
    await mount({ mode: 'create' })
    await pick('colima')
    expect((q('[data-npd-ok]') as HTMLButtonElement).disabled).toBe(true)
    await type('a/b')
    expect((q('[data-npd-ok]') as HTMLButtonElement).disabled).toBe(true)
    await type('ok')
    expect((q('[data-npd-ok]') as HTMLButtonElement).disabled).toBe(false)
  })

  it('★ 登记完在列表里找不回那条 → 说出来,别让人重试(那会建出第二个)', async () => {
    addOut = listOf({ id: 'other', name: '别的', kind: 'opened', dir: '/somewhere/else', harnessId: 'colima' })
    await mount({ mode: 'create' })
    await pick('colima')
    await type('work')
    await click(q('[data-npd-ok]'))
    expect(api.project.setCurrent).not.toHaveBeenCalled()
    expect(txt('[data-npd-err]')).toContain('别重试')
    expect(onDone).not.toHaveBeenCalled()
  })

  it('★ 目录早就登记过、绑的是同一台 VM 上另一个引擎(主进程复用那条)→ 切到它,不说找不回', async () => {
    const vm = (profile: string): Harness['transport'] => ({ kind: 'colima', profile, localPort: 8791 })
    const claude: Harness = { ...COLIMA, transport: vm('default') }
    const codex: Harness = { ...COLIMA, id: 'colima-codex', name: 'Colima · Codex', runtime: 'codex', transport: vm('default') }
    const far: Harness = { ...OTHER, transport: vm('two') }
    addOut = listOf(
      // 另一台 VM 上恰好同名的目录:不是它。
      { id: 'rFar', name: 'work', kind: 'opened', dir: `${VM_ROOT}/work`, harnessId: 'other' },
      { id: 'rOld', name: 'work', kind: 'opened', dir: `${VM_ROOT}/work`, harnessId: 'colima' }
    )
    await mount({ mode: 'create', harnesses: [LOCAL, claude, codex, far] })
    await pick('colima-codex')
    await type('work')
    await click(q('[data-npd-ok]'))
    expect(api.project.setCurrent).toHaveBeenCalledWith('rOld')
    // 打开的不是刚选的那个引擎,得说出来。
    expect(onDone).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/「work」,现在用的是 Claude Code.*没有换成刚才选的 Codex/))
  })

  it('每台节点说明里写着它是哪个引擎 —— 同一台 VM 上可以有两条', async () => {
    await mount({ mode: 'create', harnesses: [LOCAL, COLIMA, { ...COLIMA, id: 'colima-codex', runtime: 'codex' }] })
    expect(txt('[data-npd-engine="colima"] .q-option__desc')).toContain('Claude Code · 远程')
    expect(txt('[data-npd-engine="colima-codex"] .q-option__desc')).toContain('Codex · 远程')
  })

  it('存储层拒了(addRemoteProject → null)→ 报出来,不当成功', async () => {
    addOut = null
    await mount({ mode: 'create' })
    await pick('colima')
    await type('work')
    await click(q('[data-npd-ok]'))
    expect(onDone).not.toHaveBeenCalled()
    expect(q('[data-npd-err]')).not.toBeNull()
  })
})

// ── ④ 失败照原文显示 ─────────────────────────────────────────────────────────

describe('问不出来 ≠ 那儿什么都没有', () => {
  it('★ listDir 拒答 → 原文显示 reason,而且**不画**一棵空目录树', async () => {
    dirOut = async () => ({ listing: null, reason: '节点没起来(看看 colima 在不在跑)。' })
    await mount()
    await pick('colima')
    expect(txt('[data-npd-err]')).toContain('colima 在不在跑')
    expect(dirBtns()).toEqual([]) // 一个目录按钮都不该有
    expect((q('[data-npd-ok]') as HTMLButtonElement).disabled).toBe(true) // 没有目录可选,别让人点
  })

  it('桥断了(reject)→ 也得说话,不是静默一片空白', async () => {
    dirOut = async () => {
      throw new Error('bridge gone')
    }
    await mount()
    await pick('colima')
    expect(q('[data-npd-err]')).not.toBeNull()
  })
})

// ── ⑤ 慢回包不许覆盖新的 ─────────────────────────────────────────────────────

describe('第一次连远程很慢(推 bundle + 起隧道)', () => {
  // ⚠️ 这两条**必须用两台远程引擎**。拿「远程 → 本机」试是空的:切回本机后 remote 为 false,
  //    整个浏览器区根本不渲染,慢回包有没有被丢掉都看不出来(实测:把令牌判据删掉,测试照样全绿)。

  /** colima 那次卡住不回;other 立刻答。返回一个「放行 colima」的开关。 */
  function slowColima(fail = false): () => void {
    let release: () => void = () => {}
    dirOut = (id, dir) => {
      if (id !== 'colima') {
        return Promise.resolve({
          listing: { root: OTHER_ROOT, dir: dir ?? OTHER_ROOT, parent: null, dirs: ['fresh'], truncated: false }
        })
      }
      return new Promise((res, rej) => {
        release = () => (fail ? rej(new Error('tunnel died')) : res({ listing: page(dir, ['stale-page']) }))
      })
    }
    return () => release()
  }

  it('★ 慢的那次回来时人已经切到别的引擎了 → 丢掉它,屏上留着新那台的目录', async () => {
    const release = slowColima()
    await mount({ harnesses: [LOCAL, COLIMA, OTHER] })
    await pick('colima') // 发出去了,卡在那儿
    expect(dirBtns()).toEqual([])
    await pick('other') // 人不等了,换另一台
    expect(dirBtns()).toEqual(['fresh'])
    release() // 十几秒后 colima 那次终于回来
    await settle()
    // 要害:屏上仍是 other 的那一页。否则路径条写 other、列表画 colima —— 这种错位查起来极费劲
    expect(dirBtns()).toEqual(['fresh'])
    expect(txt('[data-npd-browser]')).toContain(OTHER_ROOT)
  })

  it('★ 慢的那次是**失败**回来的 → 同样丢掉,不许往新引擎头上按一句错', async () => {
    const release = slowColima(true)
    await mount({ harnesses: [LOCAL, COLIMA, OTHER] })
    await pick('colima')
    await pick('other')
    release()
    await settle()
    expect(q('[data-npd-err]')).toBeNull()
    expect(dirBtns()).toEqual(['fresh'])
  })

  it('等着的时候有话说(不然那十几秒读起来像卡死了)', async () => {
    dirOut = () => new Promise(() => {})
    await mount()
    await pick('colima')
    expect(txt('[data-npd-browser]')).toContain('正在叫起执行节点')
  })
})
