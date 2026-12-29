// @vitest-environment jsdom
//
// 设置 → 语言服务 面板(lsp-settings.tsx)的组件测试。被测对象文件头讲的是三档开关
// (①全局 ②项目 ③项目×server)不能合并 —— 合并成一个 `enabled: 全局 && 项目` 的实现,
// 用户看到的是"关着,点开却还是关着"。这份测的核心就是拿**两组互相矛盾的读数**去钉
// "这真的是三个独立字段",而不是从同一个布尔算出来的三张脸。
//
// 跟着 model-settings.test.tsx / useProjects.test.tsx 的路子:文件级 jsdom,不引
// @testing-library(这仓库没装这个包 —— package.json 里搜不到 testing-library,是本仓的
// 既有写法,不是这份测漏装),真挂载 createRoot + act(),window.api.lsp 整个用 vi.fn() 桩住,
// 在 import 被测组件之前把桥立起来。
//
// ⚠️ 组件 mount 时异步 `status()`,渲染前先显示「读取中…」—— 所以每条用例都走
//    `mount()`,它内部用 `vi.waitFor` 等首帧的「读取中…」被真实渲染换掉,不直接拿
//    `getBy*` 断言首帧(那样只会读到 loading 态)。
//
// ⚠️ 组件在 useEffect 里只挂一次 `refresh`(deps 是 `useCallback` 出来的稳定引用),
//    同一个 root 上第二次 `render(<LspSettings />)` 不会重新触发 `status()`。要在同一条
//    `it` 里对比两种状态(比如「全局开/项目关」vs「全局关/项目开」),必须各开一个全新的
//    host+root,不能复用——`mount()` 因此每次都新建一棵树,返回对应的 host 供断言用。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type {
  LspDownloadAsk,
  LspDownloadAsset,
  LspDownloadConsent,
  LspInstallProgress,
  LspInstallSpec,
  LspRuntimeNeed,
  LspRuntimeTrouble,
  LspServerSpec,
  LspServerStatus,
  LspStatus
} from '../../shared/lsp'
import { runtimeTroubleLine } from '../../shared/lsp'

const status = vi.fn()
const setGlobalEnabled = vi.fn()
const setEnabled = vi.fn()
const setServerEnabled = vi.fn()
const restart = vi.fn()
const install = vi.fn()
const cancelInstall = vi.fn()
const allowDownloads = vi.fn()
/**
 * ⚠️ 这个桩必须**回一个取消订阅函数**:组件在 useEffect 里 `return` 它,回 undefined
 *    的话 React 会在卸载时拿 undefined 当清理函数调,报的错和安装功能本身毫无关系。
 *
 * ⚠️ 形参要写出来(哪怕用不上):`vi.fn(() => …)` 的 `mock.calls` 推成 `[][]`,
 *    下面那条「把订阅到的回调拿回来手动喂一拍」会在 tsc 上报 TS2493(0 长元组没有 [0]),
 *    而 vitest 照跑不误 —— 只跑测试不跑 typecheck 的话发现不了。
 */
const onInstallProgress = vi.fn((_cb: (p: LspInstallProgress) => void) => () => {})

;(window as unknown as { api: unknown }).api = {
  lsp: {
    status, setGlobalEnabled, setEnabled, setServerEnabled, restart,
    install, cancelInstall, allowDownloads, onInstallProgress
  }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { LspSettings, howToInstall, installWord, canInstall, versionAtLeast, fmtDay, runtimeVerdict } = await import('./lsp-settings')

// ───────────────────────────── 工厂:别每条用例手拼整份结构 ─────────────────────────────

function makeSpec(overrides: Partial<LspServerSpec> = {}): LspServerSpec {
  return {
    id: 'typescript',
    name: 'TypeScript',
    languages: ['typescript'],
    fileMatch: ['*.ts', '*.tsx'],
    rootMarkers: ['package.json'],
    command: { argv: ['typescript-language-server', '--stdio'] },
    install: { kind: 'system', hint: 'brew install typescript-language-server' },
    ...overrides
  }
}

function makeServer(overrides: Partial<LspServerStatus> = {}): LspServerStatus {
  return {
    spec: makeSpec(),
    resolvedPath: null,
    enabled: true,
    running: [],
    ...overrides
  }
}

/** 默认值是「全局开、项目开、本地项目、一个 server、没装、没错」的中间态,每条用例按需 override。 */
function makeStatus(overrides: Partial<LspStatus> = {}): LspStatus {
  return {
    globalEnabled: true,
    projectEnabled: true,
    projectName: '测试项目',
    remote: false,
    // §16.4 的目标机器三件套。默认 = 本机,而且 `target === projectHarnessId`
    // (= 正在看这个项目自己那台)—— 这是最常见的那一态。
    target: 'local',
    projectHarnessId: 'local',
    targets: [{ id: 'local', name: '本机', remote: false }],
    targetPlatform: 'linux-x64',
    servers: [makeServer()],
    configErrors: [],
    totalRss: 0,
    budgetBytes: null,
    // 默认 = **还没同意过**(出厂态)。想测"同意之后"的用例自己 override ——
    // 反过来默认成"已同意"的话,那张权限卡在所有用例里都不会出现,而它正是要测的东西。
    downloadConsent: null,
    ...overrides
  }
}

/**
 * 远程项目那一态。§16.4 的三件套必须**一致**:`target` = `projectHarnessId` = 那台引擎。
 *
 * ⚠️ 只翻 `remote: true` 而不动 `target`,造出来的是一个**现实中不存在**的态
 *    (「项目跑在 VM 上,而我正在看本机那张表」),于是测到的也不是用户会看到的那句话。
 */
function remoteStatus(id: string, over: Partial<LspStatus> = {}): LspStatus {
  return makeStatus({
    remote: true,
    harnessId: id,
    target: id,
    projectHarnessId: id,
    targets: [
      { id: 'local', name: '本机', remote: false },
      { id, name: id, remote: true }
    ],
    ...over
  })
}

/** 权限卡(§4)要问的那四件事,默认值互不相同、互不是对方的子串 —— 断言用完整
 *  字符串比对时,不会因为两个字段凑巧共享一段文本而假装"命中"。 */
function makeAsk(overrides: Partial<LspDownloadAsk> = {}): LspDownloadAsk {
  return {
    serverId: 'taplo',
    serverName: 'TOML (Taplo)',
    url: 'https://github.com/tamasfe/taplo/releases/download/0.9.3/taplo-linux-x86_64-0.9.3.gz',
    sha256: '0123456789abcdef'.repeat(4), // 64 位,真实 sha256 的长度
    targetName: '本机',
    ...overrides
  }
}

/** 和一个 `LspDownloadAsk` 对得上号的 server 条目:id/name 跟 ask 一致,
 *  install 是 download 档且在 `linux-x64`(makeStatus 默认的 targetPlatform)上有产物 ——
 *  这样 canInstall() 才会真的画出"安装"按钮,点得到。 */
function serverForAsk(ask: LspDownloadAsk, overrides: Partial<LspServerStatus> = {}): LspServerStatus {
  return makeServer({
    spec: makeSpec({
      id: ask.serverId,
      name: ask.serverName,
      install: {
        kind: 'download',
        assets: { 'linux-x64': { url: ask.url, sha256: ask.sha256, unpack: 'tar.gz' } }
      }
    }),
    resolvedPath: null,
    ...overrides
  })
}

// ───────────────────────────── 挂载 + 选择器 ─────────────────────────────

let hosts: HTMLDivElement[] = []
let roots: Root[] = []

beforeEach(() => {
  status.mockReset()
  setGlobalEnabled.mockReset().mockResolvedValue(makeStatus())
  setEnabled.mockReset().mockResolvedValue(makeStatus())
  setServerEnabled.mockReset().mockResolvedValue(makeStatus())
  restart.mockReset().mockResolvedValue(makeStatus())
  // ⚠️ `install` 不给默认落点(每条用例自己 mockResolvedValueOnce)——不像上面那四个
  // 查/改状态的桩,"没配置就回当前 makeStatus()"对它是错的默认值:安装到底成没成,
  // 不该有一个静默的缺省答案。只 `mockReset()` 清调用记录,不补 `mockResolvedValue`。
  install.mockReset()
  // 同 `install`:同不同意没有一个静默的缺省答案,每条用例自己 mockResolvedValueOnce。
  allowDownloads.mockReset()
  hosts = []
  roots = []
})

afterEach(() => {
  for (let i = 0; i < roots.length; i++) {
    act(() => roots[i].unmount())
    hosts[i].remove()
  }
})

/** 挂一棵全新的树,等首帧「读取中…」被换掉再把 host 交出去。 */
async function mount(initial: LspStatus): Promise<HTMLDivElement> {
  status.mockResolvedValueOnce(initial)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  hosts.push(host)
  roots.push(root)
  act(() => {
    root.render(<LspSettings />)
  })
  expect(host.textContent).toContain('读取中')
  await vi.waitFor(() => {
    expect(host.textContent).not.toContain('读取中')
  })
  return host
}

const field = (host: ParentNode, anchor: string): HTMLElement => host.querySelector(`#set-${anchor}`) as HTMLElement
const textOf = (host: ParentNode, anchor: string): string => field(host, anchor).textContent ?? ''
const checkboxesIn = (host: ParentNode, anchor: string): HTMLInputElement[] => [
  ...field(host, anchor).querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
]
const globalCheckbox = (host: ParentNode): HTMLInputElement => checkboxesIn(host, 'lsp')[0]
const projectCheckbox = (host: ParentNode): HTMLInputElement => checkboxesIn(host, 'lsp')[1]
const serverCheckboxes = (host: ParentNode): HTMLInputElement[] => checkboxesIn(host, 'lsp-servers')
/** 「安装」按钮——用文案挑出来,不是靠位置:这一区还有个「全部重启」按钮,
 *  位置取法(比如"第一个 button")在加字段的那天会悄悄指错对象。 */
const installButtons = (host: ParentNode): HTMLButtonElement[] =>
  [...field(host, 'lsp-servers').querySelectorAll<HTMLButtonElement>('button')].filter((b) =>
    (b.textContent ?? '').includes('安装')
  )
/** 权限卡(§4)本体,或者 null —— 用 class 挑,不用文案:卡上好几句话里都有「下载」
 *  两个字,靠文案挑容易连带选中别的元素。 */
const consentCard = (host: ParentNode): HTMLElement | null => host.querySelector('.lsp__consent')
const consentButton = (host: ParentNode, word: string): HTMLButtonElement =>
  [...(consentCard(host)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) =>
    (b.textContent ?? '').includes(word)
  ) as HTMLButtonElement
const allowBtn = (host: ParentNode): HTMLButtonElement => consentButton(host, '允许')
const declineBtn = (host: ParentNode): HTMLButtonElement => consentButton(host, '先不要')

/** 点一下,并把事件处理里发出的那个 then(setSt) 微任务在 act 里冲掉,免得留一条
 *  "state update not wrapped in act" 的假警告。 */
async function click(el: HTMLInputElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
}

/** 同 `click`,但给按钮用,而且多冲几拍微任务 —— `doInstall` 的 `.then` 链比一个
 *  checkbox 的 `onChange` 深一层(install() 落定 → setFailed/refresh() → status() 落定
 *  → setSt → finally setBusy),一拍冲不干净会留下"state update not wrapped in act"的
 *  假警告,把真正的断言失败淹没在噪音里。 */
async function clickBtn(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** 挂一棵树,点一下「安装」,让 `install()` 回 `needsConsent`,等卡出现。
 *  后面每条权限卡用例都从这张卡开始,不重新摆一遍这三步。 */
async function mountWithConsentCard(ask: LspDownloadAsk): Promise<HTMLDivElement> {
  const host = await mount(makeStatus({ servers: [serverForAsk(ask)] }))
  install.mockResolvedValueOnce({ serverId: ask.serverId, ok: false, needsConsent: ask })
  await clickBtn(installButtons(host)[0]!)
  return host
}

describe('LspSettings', () => {
  // ───────────────────────── A. 三档开关是三个开关 ─────────────────────────

  it('⭐ 全局开关和项目开关是两个不同的 checkbox,各自绑各自的字段,两组读数必须不一样', async () => {
    const a = await mount(makeStatus({ globalEnabled: true, projectEnabled: false }))
    expect(globalCheckbox(a).checked).toBe(true)
    expect(projectCheckbox(a).checked).toBe(false)

    const b = await mount(makeStatus({ globalEnabled: false, projectEnabled: true }))
    expect(globalCheckbox(b).checked).toBe(false)
    expect(projectCheckbox(b).checked).toBe(true)
  })

  it('点全局那个 checkbox → setGlobalEnabled 被调,参数是取反后的值;setEnabled 不被调', async () => {
    const host = await mount(makeStatus({ globalEnabled: true, projectEnabled: true }))
    await click(globalCheckbox(host))
    expect(setGlobalEnabled).toHaveBeenCalledTimes(1)
    expect(setGlobalEnabled).toHaveBeenCalledWith(false, undefined)
    expect(setEnabled).not.toHaveBeenCalled()
  })

  it('点项目那个 checkbox → setEnabled 被调;setGlobalEnabled 不被调', async () => {
    const host = await mount(makeStatus({ globalEnabled: true, projectEnabled: true }))
    await click(projectCheckbox(host))
    expect(setEnabled).toHaveBeenCalledTimes(1)
    expect(setEnabled).toHaveBeenCalledWith(false, undefined)
    expect(setGlobalEnabled).not.toHaveBeenCalled()
  })

  it('⭐ 全局关着时,项目那个 checkbox 是 disabled 的,且旁边那句话里出现「总开关」字样', async () => {
    const host = await mount(makeStatus({ globalEnabled: false, projectEnabled: true }))
    expect(projectCheckbox(host).disabled).toBe(true)
    expect(textOf(host, 'lsp')).toContain('总开关')
  })

  it('server 那一行的 checkbox 在「全局关」「项目关」两种情况下都是 disabled', async () => {
    const globalOff = await mount(makeStatus({ globalEnabled: false, projectEnabled: true }))
    expect(serverCheckboxes(globalOff).length).toBeGreaterThan(0)
    expect(serverCheckboxes(globalOff).every((c) => c.disabled)).toBe(true)

    const projectOff = await mount(makeStatus({ globalEnabled: true, projectEnabled: false }))
    expect(serverCheckboxes(projectOff).every((c) => c.disabled)).toBe(true)
  })

  // ───────────────────────── B. 远程项目 ─────────────────────────

  // ⚠️ 2026-10-21 之前这条测的是「远程项目整页开关 disabled + 说第一期不支持」。
  //    那一期的限制已经没有了(§12:server 跑在节点里)。现在要守的是**另一件事**:
  //    这张表说的是哪台机器 —— 不标出来,用户会拿 VM 里的「装没装」去对照本机的 which。
  it('⭐ 远程项目:说出是哪台引擎、且表说的是那台机器;开关照常可拨', async () => {
    const remote = await mount(
      remoteStatus('vm-ubuntu', { globalEnabled: true, projectEnabled: true })
    )
    const word = textOf(remote, 'lsp')
    expect(word).toContain('vm-ubuntu') // ← 「远程」不够,得说是哪台
    expect(word).toContain('那台机器')
    // 分辨力:开关要是还 disabled 着,用户在 VM 项目里就只能靠 ⌥. 那条路开/关 server,
    // 这张「事后反悔」的表对他是死的。
    expect(projectCheckbox(remote).disabled).toBe(false)
    expect(serverCheckboxes(remote).every((c) => c.disabled)).toBe(false)

    const local = await mount(makeStatus({ remote: false, globalEnabled: true, projectEnabled: true }))
    expect(textOf(local, 'lsp')).not.toContain('那台机器')
    expect(projectCheckbox(local).disabled).toBe(false)
    expect(serverCheckboxes(local).every((c) => c.disabled)).toBe(false)
  })

  it('⭐ 远程那一趟没说成话 → 说出缘由,且点明空表不是"那边什么都没有"', async () => {
    const host = await mount(
      remoteStatus('vm-ubuntu', {
        remoteProblem: { kind: 'remote-failed', harnessId: 'vm-ubuntu', why: 'unreachable' },
        servers: []
      })
    )
    const word = textOf(host, 'lsp')
    // 分辨力:不说的话,下面那张空表会被读成「那台机器上一个条目都没有」,用户会跑去
    // VM 里装 server —— 而真相是 VM 没开机。
    expect(word).toContain('vm-ubuntu')
    expect(word).toContain('先把它开起来')
    expect(word).toContain('不是')
  })

  // ───────────────────────── C. §11 的"说出来" ─────────────────────────

  it('server 没装(resolvedPath: null)且 install.kind === "system" → 原样出现 install.hint', async () => {
    const hint = 'brew install typescript-language-server'
    const host = await mount(
      makeStatus({
        servers: [makeServer({ resolvedPath: null, spec: makeSpec({ install: { kind: 'system', hint } }) })]
      })
    )
    expect(textOf(host, 'lsp-servers')).toContain(hint)
  })

  it('install.kind 为 npm → 出现包名;为 download → 出现 url;三种文案互不相同', async () => {
    const sysHost = await mount(
      makeStatus({
        servers: [
          makeServer({ spec: makeSpec({ install: { kind: 'system', hint: '自己去装 foo' } }) })
        ]
      })
    )
    const npmHost = await mount(
      makeStatus({
        servers: [
          makeServer({
            spec: makeSpec({ install: { kind: 'npm', pkg: 'typescript-language-server', version: '4.0.0' } })
          })
        ]
      })
    )
    const downloadHost = await mount(
      makeStatus({
        servers: [
          makeServer({
            spec: makeSpec({
              install: {
                kind: 'download',
                assets: {
                  'linux-x64': {
                    url: 'https://example.com/lsp.tar.gz',
                    sha256: 'b'.repeat(64),
                    unpack: 'tar.gz'
                  }
                }
              }
            })
          })
        ]
      })
    )
    const sysText = textOf(sysHost, 'lsp-servers')
    const npmText = textOf(npmHost, 'lsp-servers')
    const downloadText = textOf(downloadHost, 'lsp-servers')

    expect(npmText).toContain('typescript-language-server')
    expect(downloadText).toContain('https://example.com/lsp.tar.gz')
    // 三种文案两两不同(system 的不该出现在 npm/download 里,反之亦然)
    expect(new Set([sysText, npmText, downloadText]).size).toBe(3)
  })

  it('装了(resolvedPath 非空)→ 页面上出现那个绝对路径本身', async () => {
    const path = '/usr/local/bin/typescript-language-server'
    const host = await mount(
      makeStatus({ servers: [makeServer({ resolvedPath: path, resolvedFrom: 'global' })] })
    )
    expect(textOf(host, 'lsp-servers')).toContain(path)
  })

  it('⭐ configErrors 非空 → 每一条都出现在页面上', async () => {
    const errors = ['userData/lsp/servers.json 第 7 行少个逗号', '.selena/lsp.json 不是合法 JSON']
    const host = await mount(makeStatus({ configErrors: errors }))
    const text = textOf(host, 'lsp')
    for (const e of errors) expect(text).toContain(e)
  })

  it('projectName 出现在项目那一档开关的文字里', async () => {
    const host = await mount(makeStatus({ projectName: '比稿网站' }))
    const label = projectCheckbox(host).closest('label')
    expect(label?.textContent ?? '').toContain('比稿网站')
  })

  // ───────────────────────── D. 运行中的实例 ─────────────────────────

  it('running 里有一条 → 出现 pid、root;running 为空 → 不出现 pid 那一行', async () => {
    const withRun = await mount(
      makeStatus({
        servers: [
          makeServer({
            running: [
              { root: '/Users/x/project', pid: 4242, ready: true, rss: 1024, peakRss: 2048, startupMs: 120, lastUsedAt: Date.now() }
            ]
          })
        ]
      })
    )
    expect(textOf(withRun, 'lsp-servers')).toContain('4242')
    expect(textOf(withRun, 'lsp-servers')).toContain('/Users/x/project')

    const noRun = await mount(makeStatus({ servers: [makeServer({ running: [] })] }))
    expect(textOf(noRun, 'lsp-servers')).not.toContain('pid')
  })

  it('budgetBytes === null → 出现「没有设上限」那句(而不是显示一个假的 0)', async () => {
    const noBudget = await mount(makeStatus({ budgetBytes: null, totalRss: 123456 }))
    expect(textOf(noBudget, 'lsp-servers')).toContain('没有设上限')

    const withBudget = await mount(makeStatus({ budgetBytes: 500 * 1024 * 1024, totalRss: 123456 }))
    expect(textOf(withBudget, 'lsp-servers')).not.toContain('没有设上限')
    expect(textOf(withBudget, 'lsp-servers')).toContain('上限')
  })

  // ───────────────────────── E. 装一个 server(§4) ─────────────────────────

  it('⭐ 安装按钮只在「npm 且没装」那一档出现:system 只有 hint,已装那一档按钮消失', async () => {
    const npmHost = await mount(
      makeStatus({
        servers: [
          makeServer({ resolvedPath: null, spec: makeSpec({ install: { kind: 'npm', pkg: 'typescript-language-server' } }) })
        ]
      })
    )
    expect(installButtons(npmHost)).toHaveLength(1)

    const systemHost = await mount(
      makeStatus({
        servers: [makeServer({ resolvedPath: null, spec: makeSpec({ install: { kind: 'system', hint: '自己装 brew install x' } }) })]
      })
    )
    // 分辨力:挡的是"画一个点了必然失败的按钮"——这一档 Selena 装不了,只能画
    // 那句能照抄的命令,按钮必须**不存在**(不是存在但 disabled)。
    expect(installButtons(systemHost)).toHaveLength(0)
    expect(textOf(systemHost, 'lsp-servers')).toContain('自己装 brew install x')

    const installedHost = await mount(
      makeStatus({
        servers: [
          makeServer({
            resolvedPath: '/usr/local/bin/typescript-language-server',
            resolvedFrom: 'global',
            spec: makeSpec({ install: { kind: 'npm', pkg: 'typescript-language-server' } })
          })
        ]
      })
    )
    expect(installButtons(installedHost)).toHaveLength(0)
  })

  it('⭐ 远程项目的安装按钮写明装到哪台引擎,本地项目不出现这句话', async () => {
    const remoteHost = await mount(
      remoteStatus('vm-1', {
        servers: [
          makeServer({ resolvedPath: null, spec: makeSpec({ install: { kind: 'npm', pkg: 'typescript-language-server' } }) })
        ]
      })
    )
    const remoteBtns = installButtons(remoteHost)
    expect(remoteBtns).toHaveLength(1)
    // 分辨力:挡的是"用户在 VM 项目的设置页点了安装,跑去 mac 上找那个目录"——
    // 这句话必须出现在**按钮本身**上,不是页面别处随便一行提过算数。
    expect(remoteBtns[0]!.textContent).toContain('vm-1')

    const localHost = await mount(
      makeStatus({
        remote: false,
        servers: [
          makeServer({ resolvedPath: null, spec: makeSpec({ install: { kind: 'npm', pkg: 'typescript-language-server' } }) })
        ]
      })
    )
    const localBtns = installButtons(localHost)
    expect(localBtns).toHaveLength(1)
    // 本机项目 + 正在看它自己那台 = 没有歧义,按钮就是「安装」两个字。
    // 分辨力:这儿写 `not.toContain('引擎')` 不够 —— 「安装到「本机」」也能过,
    // 而那句话在本机项目上是纯噪音。
    expect(localBtns[0]!.textContent).toBe('安装')
  })

  it('点安装按钮 → window.api.lsp.install 被调,参数是这个 server 的 id', async () => {
    const st = makeStatus({
      servers: [
        makeServer({
          spec: makeSpec({ id: 'typescript', install: { kind: 'npm', pkg: 'typescript-language-server' } }),
          resolvedPath: null
        })
      ]
    })
    const host = await mount(st)
    install.mockResolvedValueOnce({ serverId: 'typescript', ok: true, resolvedPath: '/managed/bin/typescript-language-server' })
    // doInstall 成功之后会 refresh() 再问一次 status() —— 不配的话那一次调用落在
    // mockReset() 之后的空实现上,`.then` 会直接炸在 undefined 上。
    status.mockResolvedValueOnce(st)
    await clickBtn(installButtons(host)[0]!)
    // ⚠️ 第三个参数是 `undefined` 而**不是** `'local'`:没动过选择器 = 「跟着项目走」,
    //    那句解释归主进程。在这儿替它填一个 'local',远程项目的用户什么都没点,
    //    安装就被悄悄打到本机去了。
    expect(install).toHaveBeenCalledWith('typescript', undefined, undefined)
  })

  it('⭐ 进度订阅真的画出来:喂一拍 installing,页面上出现「正在装」和那行 note', async () => {
    const host = await mount(
      makeStatus({ servers: [makeServer({ spec: makeSpec({ id: 'typescript' }) })] })
    )
    // 这条不靠点按钮触发——真实场景里远程那一档的进度是节点轮询推回来的,和点没点
    // 「安装」按钮无关;订阅本身对不对,只看 onInstallProgress 的回调接没接到状态上。
    const cb = onInstallProgress.mock.calls.at(-1)?.[0] as
      | ((p: { serverId: string; phase: string; note?: string }) => void)
      | undefined
    expect(typeof cb).toBe('function')
    act(() => {
      cb!({ serverId: 'typescript', phase: 'installing', note: 'npm 在跑' })
    })
    const text = textOf(host, 'lsp-servers')
    // 分辨力:挡的是"点了安装之后屏幕上 21 秒什么都不动,和卡死没区别"——这两句必须
    // 真的出现在 DOM 里,不是组件内部状态变了但没画出来。
    expect(text).toContain('正在装')
    expect(text).toContain('npm 在跑')
  })

  it('⭐ 失败的原话原样显示,不被概括成一句笼统的话', async () => {
    const errMsg = 'npm ERR! 404 没有这个包'
    const st = makeStatus({
      servers: [
        makeServer({
          spec: makeSpec({ id: 'typescript', install: { kind: 'npm', pkg: 'typescript-language-server' } }),
          resolvedPath: null
        })
      ]
    })
    const host = await mount(st)
    install.mockResolvedValueOnce({ serverId: 'typescript', ok: false, error: errMsg })
    status.mockResolvedValueOnce(st)
    await clickBtn(installButtons(host)[0]!)
    // 分辨力:npm 的错误原话里通常写着到底是网络不通、源不对、还是包真的不存在,
    // 把它概括成「安装失败」会把这几件修法毫无关系的事变成同一句看不出区别的话。
    expect(textOf(host, 'lsp-servers')).toContain(errMsg)
  })

  // ───────────────────────── F. 目标机器下拉框(§16.4) ─────────────────────────

  it('⭐ options 数等于 st.targets 的长度,选中值是 st.target', async () => {
    const targets = [
      { id: 'local', name: '本机', remote: false },
      { id: 'vm-1', name: 'VM 一号', remote: true },
      { id: 'vm-2', name: 'VM 二号', remote: true }
    ]
    const host = await mount(makeStatus({ target: 'vm-1', projectHarnessId: 'local', targets }))
    const select = field(host, 'lsp').querySelector('select[aria-label="目标机器"]') as HTMLSelectElement
    expect(select).toBeTruthy()
    // 分辨力:挡的是"画了一个写死三个选项的下拉框"——选项数必须跟着 targets 的长度走。
    expect(select.querySelectorAll('option')).toHaveLength(targets.length)
    expect(select.value).toBe('vm-1')
  })

  it('⭐ 换一个值 → window.api.lsp.status 被用那个 id 再调一次 —— 这是这个下拉框唯一的作用', async () => {
    const targets = [
      { id: 'local', name: '本机', remote: false },
      { id: 'vm-2', name: 'VM 二号', remote: true }
    ]
    const host = await mount(makeStatus({ target: 'local', projectHarnessId: 'local', targets }))
    const select = field(host, 'lsp').querySelector('select[aria-label="目标机器"]') as HTMLSelectElement

    status.mockResolvedValueOnce(makeStatus({ target: 'vm-2', projectHarnessId: 'local', targets }))
    await act(async () => {
      select.value = 'vm-2'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
      await Promise.resolve()
    })
    // 分辨力:不验这条就是没测——这个下拉框除了"切换后带着新 id 再问一次 status"
    // 没有任何别的职责,只验"画出了几个 option"测不到它是不是真的接上了状态。
    expect(status).toHaveBeenLastCalledWith(undefined, 'vm-2')
  })

  it('⭐ st.target !== st.projectHarnessId → 说出"不是这个项目跑的那台",安装按钮上带着目标机器的名字', async () => {
    const targets = [
      { id: 'local', name: '本机', remote: false },
      { id: 'vm-side', name: '备用 VM', remote: true }
    ]
    const host = await mount(
      makeStatus({
        target: 'vm-side',
        projectHarnessId: 'local', // 项目自己其实在本机,用户只是把下拉框切到了另一台备着
        targets,
        remote: false,
        servers: [makeServer({ resolvedPath: null, spec: makeSpec({ install: { kind: 'npm', pkg: 'x' } }) })]
      })
    )
    const word = textOf(host, 'lsp')
    expect(word).toContain('备用 VM')
    expect(word).toContain('不是')
    expect(word).toContain('这个项目跑的那台')
    // 分辨力:这句话必须出现在**按钮本身**上,不是页面别处随便一行提过算数——用户在
    // VM 项目的设置页点了"安装"两个字,会跑去 mac 上找那个目录。
    const btns = installButtons(host)
    expect(btns).toHaveLength(1)
    expect(btns[0]!.textContent).toContain('备用 VM')
  })

  // ───────────────────────── G. 下载许可卡(§4,方案 B) ─────────────────────────
  //
  // 方案 B:只在第一次下载时问一次,之后记住。这组测要钉的是"这次点击到底算不算
  // 知情同意"——卡上的事实必须和将要发生的一致、必须完整,「允许」必须真的先
  // 落盘再下载,「先不要」必须真的什么都不做。
  //
  // 变异验证(2026-10-22 真跑,下面是实际读数):
  //   ① 把 `doInstall` 里 `if (out.needsConsent)` 那一支停掉(退回按失败处理)→
  //      这组 5 条红。注意**「准备中…」那条照样绿** —— 走失败那一支也会把进度撤掉,
  //      所以它单独立不住,靠的是①里另外几条。
  //   ② 把 `allowAndInstall` 改成先 `doInstall` 再 `allowDownloads`(先下载后问)→
  //      只有验顺序那一条红。`toHaveBeenCalledWith` 两条都还绿 —— 这就是为什么那条
  //      用例要额外比 `invocationCallOrder`,只验"两个都调过"挡不住先斩后奏。

  it('⭐ 点安装 → 主进程回 needsConsent ⇒ 卡出现;install 没有被第二次调用', async () => {
    const ask = makeAsk()
    const host = await mountWithConsentCard(ask)
    expect(consentCard(host)).toBeTruthy()
    // 分辨力:挡的是"卡一出现就顺手把安装继续跑下去"——用户还没点"允许",
    // 一个字节都不许下。如果 needsConsent 分支里偷偷又调了一次 install,
    // 这里的调用次数会从 1 变成 2。
    expect(install).toHaveBeenCalledTimes(1)
  })

  it('⭐ 卡上原样、完整印着 url / 校验和 / 目标机器名 / server 名 —— 断言用完整字符串,不验前缀', async () => {
    const ask = makeAsk({
      url: 'https://github.com/tamasfe/taplo/releases/download/0.9.3/taplo-linux-x86_64-0.9.3.gz',
      sha256: 'abcdef0123456789'.repeat(4),
      targetName: '备用 VM',
      serverName: 'TOML (Taplo)'
    })
    const host = await mountWithConsentCard(ask)
    const text = consentCard(host)!.textContent ?? ''
    // 分辨力:这张卡的全部意义就是让人能核对。随便截一段前缀、换成省略号都能让
    // "卡上有 url" 这条过,只有拿完整字符串去比对才能挡住"截断成域名"这种实现。
    expect(text).toContain(ask.url)
    expect(text).toContain(`sha256:${ask.sha256}`)
    expect(text).toContain(ask.targetName)
    expect(text).toContain(ask.serverName)
  })

  it('⭐ 卡上明确说"不会再问第二次",而且点名虚拟机和以后才加进单子里的也算', async () => {
    const host = await mountWithConsentCard(makeAsk())
    const text = consentCard(host)!.textContent ?? ''
    // 分辨力:这是方案 B 的代价。这次点击的真实含义不是"允许下载这一条",而是
    // "允许以后任何一次下载"——漏掉这句话,卡片字面意思变成了只问这一条,
    // 而程序的真实行为是以后再也不问,两者对不上就不算知情同意。
    expect(text).toContain('不会再问第二次')
    expect(text).toContain('虚拟机')
    expect(text).toContain('以后才加进单子里的')
  })

  it('⭐ 点「先不要」⇒ 卡消失,allowDownloads 一次都没调,install 也没有被再调一次;屏幕上不出现"没装上"', async () => {
    const host = await mountWithConsentCard(makeAsk())
    await clickBtn(declineBtn(host))
    expect(consentCard(host)).toBeNull()
    expect(allowDownloads).not.toHaveBeenCalled()
    // 分辨力:挡的是"先不要"被接成了"重试安装"——install 的调用次数必须停在
    // 点「安装」那一次,不能因为点了"先不要"又多出第二次。
    expect(install).toHaveBeenCalledTimes(1)
    // 分辨力:这一趟什么都没发生,不是失败——「没装上」是 failed[id] 专用的
    // 失败文案,它不该因为用户婉拒许可而冒出来,那会把"什么都没发生"读成"失败了"。
    expect(textOf(host, 'lsp-servers')).not.toContain('没装上')
  })

  it('⭐ 回了 needsConsent 之后,那条 server 下面不许还留着"准备中…"', async () => {
    const host = await mountWithConsentCard(makeAsk())
    // 分辨力:挡的是"乐观的准备中没被撤掉"——卡摆在屏幕上、下面还写着准备中,
    // 读起来像是不管点不点那张卡,安装都已经在跑了。
    expect(textOf(host, 'lsp-servers')).not.toContain('准备中')
  })

  it('⭐ 点「允许,开始下载」⇒ 先调 allowDownloads(参数核对),然后才又调一次 install(同一个 serverId);顺序要验', async () => {
    const ask = makeAsk()
    const host = await mountWithConsentCard(ask)

    const consent: LspDownloadConsent = { at: Date.now(), serverId: ask.serverId, url: ask.url }
    allowDownloads.mockResolvedValueOnce(consent)
    install.mockResolvedValueOnce({ serverId: ask.serverId, ok: true, resolvedPath: '/managed/bin/taplo' })
    status.mockResolvedValueOnce(makeStatus({ servers: [serverForAsk(ask)], downloadConsent: consent }))

    // 这条链比 `clickBtn` 覆盖的还深一层:allowDownloads() 落定 → doInstall()
    // 里的 install() 落定 → refresh() 里的 status() 落定 → setSt。少冲几拍会在
    // 链跑到一半时断言,读到的是中间态而不是终态。
    await act(async () => {
      allowBtn(host).dispatchEvent(new MouseEvent('click', { bubbles: true }))
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })

    expect(allowDownloads).toHaveBeenCalledWith({ serverId: ask.serverId, url: ask.url })
    // 分辨力:install 必须正好被再调一次(总共两次:第一次拿 needsConsent,
    // 第二次才是真的装),参数里的 serverId 要和当初那条一致。
    expect(install).toHaveBeenCalledTimes(2)
    expect(install).toHaveBeenNthCalledWith(2, ask.serverId, undefined, undefined)
    // 分辨力:顺序要验,不能只验"两个都被调过"——如果实现把两件事反过来
    // (先装再问,或者并发发出而不是等 allowDownloads 落盘),用户会在同意
    // 之前就已经把字节下到了本地,这正是方案 B 要守住的底线。
    expect(allowDownloads.mock.invocationCallOrder[0]).toBeLessThan(install.mock.invocationCallOrder[1]!)
  })

  it('⭐ downloadConsent 非 null ⇒ 出现「已允许」那一行,带年份的日期 + 那条 server 的显示名(不是 id),且有撤销按钮;点撤销会调 allowDownloads(null)', async () => {
    const at = new Date(2026, 9, 15, 9, 0).getTime()
    const host = await mount(
      makeStatus({
        servers: [makeServer({ spec: makeSpec({ id: 'taplo', name: 'TOML (Taplo)' }) })],
        downloadConsent: { at, serverId: 'taplo', url: 'https://example.com/taplo.gz' }
      })
    )
    const text = textOf(host, 'lsp-servers')
    expect(text).toContain('已允许')
    expect(text).toContain('2026-10-15')
    // 分辨力:挡的是"直接显示 serverId"——id('taplo')和 name('TOML (Taplo)')
    // 刻意选得不一样,真显示 name 的话这条才会真的命中,显示 id 的话会落空。
    expect(text).toContain('TOML (Taplo)')

    const revokeBtn = [...field(host, 'lsp-servers').querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      (b.textContent ?? '').includes('撤销')
    )
    expect(revokeBtn).toBeTruthy()
    allowDownloads.mockResolvedValueOnce(null)
    await clickBtn(revokeBtn!)
    expect(allowDownloads).toHaveBeenCalledWith(null)
  })

  it('⭐ downloadConsent 为 null ⇒ 「已允许」那一行整个不存在(撤销按钮也不该单独留着)', async () => {
    const host = await mount(makeStatus({ downloadConsent: null }))
    const text = textOf(host, 'lsp-servers')
    // 分辨力:挡的是"画一句在解释没发生过的事"——这一行不是"内容为空",
    // 是整段 JSX 都不该挂进 DOM。
    expect(text).not.toContain('已允许')
    expect(text).not.toContain('撤销')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// howToInstall / canInstall —— download 档的三态平台判断(直接测导出的纯函数,
// 不必经过整棵组件树。这两个函数是 §16.4 那个真 bug 的现场:`platform === null`
// (问出来了,但这台机器不在支持的四种里)和 `platform === undefined`(压根没问出来,
// 比如那台引擎连不上、或者它的节点太旧)如果被合并成一句话,「VM 没开机」会被读成
// 「这台机器永远装不了」。
// ─────────────────────────────────────────────────────────────────────────────

describe('howToInstall —— download 档四种处境,四句话互不相同', () => {
  const dlSpec: LspInstallSpec = {
    kind: 'download',
    assets: {
      'linux-x64': { url: 'https://example.com/pkg-linux-x64.tar.gz', sha256: 'c'.repeat(64), unpack: 'tar.gz' }
    },
    hint: '自己装:brew install fake-tool'
  }

  it('⭐ 有产物 / 上游没出这个平台 / platform===null / platform===undefined,两两不同', () => {
    const withAsset = howToInstall(dlSpec, 'linux-x64')
    const noAssetForThisPlatform = howToInstall(dlSpec, 'darwin-arm64')
    const unsupportedMachine = howToInstall(dlSpec, null)
    const notAskedYet = howToInstall(dlSpec, undefined)

    // 分辨力:url 必须原样出现——确认"有产物"这一支真的把 asset.url 带出来了,
    // 不是四句随便一句命中了关键词就凑巧过了。
    const asset = dlSpec.assets['linux-x64'] as LspDownloadAsset
    expect(withAsset).toContain(asset.url)
    expect(noAssetForThisPlatform).toContain('上游不出')

    // ⚠️ 这条是任务要求钉死的那一条:null(认出来了,但不支持)和 undefined(没问出来)
    // 必须是两句不同的话。
    expect(unsupportedMachine).not.toBe(notAskedYet)
    // 四句两两不同,不止是"后两句不一样"这一条弱断言。
    expect(new Set([withAsset, noAssetForThisPlatform, unsupportedMachine, notAskedYet]).size).toBe(4)
  })

  it('hint 在"上游没这个平台"和"机器不支持"两句里都带着 —— 那是用户仅剩的退路', () => {
    expect(howToInstall(dlSpec, 'darwin-arm64')).toContain('brew install fake-tool')
    expect(howToInstall(dlSpec, null)).toContain('brew install fake-tool')
  })
})

describe('canInstall —— download 档要两件事同时成立:问出了平台 + 上游真有这个平台的产物', () => {
  const dlSpec: LspInstallSpec = {
    kind: 'download',
    assets: { 'linux-x64': { url: 'https://example.com/x.tar.gz', sha256: 'd'.repeat(64), unpack: 'tar.gz' } }
  }
  const notInstalled = (install: LspInstallSpec | undefined): LspServerStatus =>
    makeServer({ resolvedPath: null, spec: makeSpec({ install }) })

  it('⭐ platform === undefined(没问出来)⇒ 不给按钮', () => {
    // 分辨力:挡的是"缺省当这台机器顶上"——那会给 VM 没开机的用户画一个点了必然
    // 失败的按钮。只验 `!platform` 的实现这里也会过(undefined 同样是 falsy),
    // 所以这条必须和下面 null 那条一起看,各自占住自己的位置。
    expect(canInstall(notInstalled(dlSpec), undefined)).toBe(false)
  })

  it('platform === null(问出来了,但不是支持的四种)⇒ 不给按钮', () => {
    expect(canInstall(notInstalled(dlSpec), null)).toBe(false)
  })

  it('platform 有值但上游没这个平台的产物 ⇒ 不给按钮', () => {
    expect(canInstall(notInstalled(dlSpec), 'darwin-arm64')).toBe(false)
  })

  it('★ platform 有值且上游真有这个平台的产物 ⇒ 给按钮(别的三条都是 false,这条必须是 true)', () => {
    expect(canInstall(notInstalled(dlSpec), 'linux-x64')).toBe(true)
  })

  it('已经装好了(resolvedPath 非空)⇒ 不管平台,一律不给按钮', () => {
    const installed = makeServer({ resolvedPath: '/bin/x', spec: makeSpec({ install: dlSpec }) })
    expect(canInstall(installed, 'linux-x64')).toBe(false)
  })
})

describe('installWord —— 没装的那一支原样转述 howToInstall 按三态给出的话', () => {
  it('platform===undefined 时,"没装"的措辞里带着 howToInstall 那句"没问出来"', () => {
    const dlSpec: LspInstallSpec = {
      kind: 'download',
      assets: { 'linux-x64': { url: 'https://example.com/y.tar.gz', sha256: 'e'.repeat(64), unpack: 'tar.gz' } }
    }
    const notInstalled = makeServer({ resolvedPath: null, spec: makeSpec({ install: dlSpec }) })
    const word = installWord(notInstalled, undefined)
    expect(word).toContain('没装')
    expect(word).toContain('还没问出目标机器是什么平台')
  })
})

describe('fmtDay —— 「已允许」那一行的日期,必须带年份', () => {
  it('⭐ 输出带年份,不是只有"10-22"这种月-日 —— 这次同意没有有效期,一年后还得答得出是哪年', () => {
    const d = new Date(2026, 9, 22, 10, 30) // 月份是 0-based,9 = 十月
    expect(fmtDay(d.getTime())).toBe('2026-10-22')
  })

  it('月、日两位数字都补零(1 月 1 号不能写成 "2026-1-1")', () => {
    const d = new Date(2026, 0, 1, 0, 0)
    expect(fmtDay(d.getTime())).toBe('2026-01-01')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// A′ 档(P5-d):产物有了、平台也对,但**那台机器上没有能跑它的运行时**。
//
// 这一档和上面所有"装不了"的区别在于:下载**会成功**。所以这里钉两件事 ——
// ① 按钮在装之前就不画;② 那四句话互不相同(用户得看得出自己该去装什么)。
// ─────────────────────────────────────────────────────────────────────────────

describe('howToInstall —— A′ 档的四句话互不相同', () => {
  const kt: LspInstallSpec = {
    kind: 'download',
    assets: {
      'linux-x64': { url: 'https://example.com/server.zip', sha256: 'f'.repeat(64), unpack: 'zip' }
    },
    needsRuntime: { runtime: 'jvm', min: '11', hint: 'apt install default-jre' },
    hint: 'brew install kotlin-language-server'
  }

  it('⭐ 没问出来 / 没有 Java / 版本低 / 够了 —— 四句两两不同', () => {
    const notAsked = howToInstall(kt, 'linux-x64', undefined, undefined)
    const noJava = howToInstall(kt, 'linux-x64', undefined, {})
    const tooOld = howToInstall(kt, 'linux-x64', undefined, { jvm: '8' })
    const fine = howToInstall(kt, 'linux-x64', undefined, { jvm: '21.0.5' })

    expect(new Set([notAsked, noJava, tooOld, fine]).size).toBe(4)
    // 分辨力:不是"四句不一样"就够了,每句得说对自己那件事。
    expect(notAsked).toContain('还没问出')
    expect(noJava).toContain('没有 Java')
    expect(fine).toContain('https://example.com/server.zip')
  })

  it('★★ "版本低"那句必须把**两个版本号都摆出来**', () => {
    const tooOld = howToInstall(kt, 'linux-x64', undefined, { jvm: '8' })
    // 分辨力:这是唯一一种"用户看着自己明明装了 java 却被拒"的情形。少了哪一个数字,
    // 他都没法判断我们是对的 —— 只会认为这个按钮坏了,然后自己去手动装一遍。
    expect(tooOld).toContain('8')
    expect(tooOld).toContain('11')
  })

  it('三句"起不来"里都带着 needsRuntime.hint —— 那是用户唯一的下一步', () => {
    for (const r of [undefined, {}, { jvm: '8' }]) {
      expect(howToInstall(kt, 'linux-x64', undefined, r)).toContain('apt install default-jre')
    }
  })

  it('★ 运行时够了也不能把话说成"装不了" —— 这一支要带 url', () => {
    expect(howToInstall(kt, 'linux-x64', undefined, { jvm: '11' })).toContain('https://example.com/server.zip')
  })

  it('对照组:没有 needsRuntime 的 download 档不受这一关影响', () => {
    const plain: LspInstallSpec = {
      kind: 'download',
      assets: { 'linux-x64': { url: 'https://example.com/plain.tar.gz', sha256: '0'.repeat(64), unpack: 'tar.gz' } }
    }
    // runtimes 给 `{}`(探过了,什么都没有)也照样该说"可以下载安装"。
    expect(howToInstall(plain, 'linux-x64', undefined, {})).toContain('https://example.com/plain.tar.gz')
  })
})

describe('canInstall —— A′ 档:平台有产物 **而且** 运行时够', () => {
  const kt: LspInstallSpec = {
    kind: 'download',
    assets: { 'linux-x64': { url: 'https://example.com/server.zip', sha256: 'f'.repeat(64), unpack: 'zip' } },
    needsRuntime: { runtime: 'jvm', min: '11', hint: 'apt install default-jre' }
  }
  const notInstalled = makeServer({ resolvedPath: null, spec: makeSpec({ install: kt }) })

  it('★★ 平台对但没有 Java ⇒ 不画按钮', () => {
    // 这条是整个 P5-d 的那句话:少了它,表现是进度条跑满、装好了、然后 ⌥. 什么都不回来,
    // 而设置页会写着「Selena 装的 · <绝对路径>」—— 一句完全正确又毫无用处的话。
    expect(canInstall(notInstalled, 'linux-x64', undefined, {})).toBe(false)
  })

  it('★ 有 Java 但版本低 ⇒ 不画', () => {
    expect(canInstall(notInstalled, 'linux-x64', undefined, { jvm: '8' })).toBe(false)
  })

  it('★ 运行时没问出来 ⇒ 不画(缺省参数也一样)', () => {
    expect(canInstall(notInstalled, 'linux-x64', undefined, undefined)).toBe(false)
    expect(canInstall(notInstalled, 'linux-x64')).toBe(false)
  })

  it('★ 两关都过 ⇒ 画(上面三条都是 false,这条必须是 true)', () => {
    expect(canInstall(notInstalled, 'linux-x64', undefined, { jvm: '21' })).toBe(true)
  })

  it('运行时够但上游不出这个平台 ⇒ 还是不画(and,不是 or)', () => {
    expect(canInstall(notInstalled, 'darwin-arm64', undefined, { jvm: '21' })).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2026-10-24:运行时前提不是 download 档专用的 —— toolchain 档(ruby-lsp)同样要问
// (§16.11 ⑤)。那台 mac 上 `gem` 在、系统 ruby 2.6.10,按钮画出来,点下去转 470 秒才失败。
// ─────────────────────────────────────────────────────────────────────────────

describe('runtimeVerdict —— 四态各一条', () => {
  const need: LspRuntimeNeed = { runtime: 'ruby', min: '3.0', hint: 'brew install ruby' }

  it('★ ok:没声明前提(need 缺席)⇒ ok,不管 runtimes 是什么(含 undefined)', () => {
    expect(runtimeVerdict(undefined, undefined).kind).toBe('ok')
    expect(runtimeVerdict(undefined, {}).kind).toBe('ok')
  })

  it('★ ok:声明了、版本够 ⇒ ok,并带着 need 和 have(「够」那句话要用)', () => {
    expect(runtimeVerdict(need, { ruby: '3.3.0' })).toEqual({ kind: 'ok', need, have: '3.3.0' })
    // 边界:相等算够。
    expect(runtimeVerdict(need, { ruby: '3.0' }).kind).toBe('ok')
  })

  it('★ unknown:声明了、runtimes === undefined(没问出来)⇒ unknown —— 不是 missing', () => {
    expect(runtimeVerdict(need, undefined)).toEqual({ kind: 'unknown', need })
  })

  it('★ missing:声明了、探过了({})但没有那一门 ⇒ missing —— 不是 unknown', () => {
    expect(runtimeVerdict(need, {})).toEqual({ kind: 'missing', need })
    // 别的运行时够也顶不了。
    expect(runtimeVerdict(need, { jvm: '21' })).toEqual({ kind: 'missing', need })
  })

  it('★ old:有但版本不够 ⇒ old,带着 have(两个版本号都要摆得出来)', () => {
    expect(runtimeVerdict(need, { ruby: '2.6.10' })).toEqual({ kind: 'old', need, have: '2.6.10' })
  })

  it('四态两两不同(别让两种"不过"被写成同一个 kind)', () => {
    const kinds = [
      runtimeVerdict(need, { ruby: '3.3.0' }).kind,
      runtimeVerdict(need, undefined).kind,
      runtimeVerdict(need, {}).kind,
      runtimeVerdict(need, { ruby: '2.6.10' }).kind
    ]
    expect(new Set(kinds).size).toBe(4)
  })
})

describe('canInstall —— toolchain 档:工具链在 **而且** 运行时够', () => {
  const rb: LspInstallSpec = {
    kind: 'toolchain',
    tool: 'gem',
    pkg: 'ruby-lsp',
    needsRuntime: { runtime: 'ruby', min: '3.0', hint: 'brew install ruby' }
  }
  const notInstalled = makeServer({ resolvedPath: null, spec: makeSpec({ install: rb }) })

  it('★★ gem 在、ruby 2.6.10 ⇒ false;同一条换 ruby 3.3.0 ⇒ true', () => {
    expect(canInstall(notInstalled, 'darwin-arm64', ['gem'], { ruby: '2.6.10' })).toBe(false)
    expect(canInstall(notInstalled, 'darwin-arm64', ['gem'], { ruby: '3.3.0' })).toBe(true)
  })

  it('★ runtimes === undefined(没问出来)⇒ false,保守侧;缺省参数也一样', () => {
    expect(canInstall(notInstalled, 'darwin-arm64', ['gem'], undefined)).toBe(false)
    expect(canInstall(notInstalled, 'darwin-arm64', ['gem'])).toBe(false)
  })

  it('★ 探过了但没有 ruby({})⇒ false', () => {
    expect(canInstall(notInstalled, 'darwin-arm64', ['gem'], {})).toBe(false)
  })

  it('★ 两种 false 不是同一个原因:运行时够但工具链不在 ⇒ false;放开工具链 ⇒ true', () => {
    expect(canInstall(notInstalled, 'darwin-arm64', [], { ruby: '3.3.0' })).toBe(false)
    expect(canInstall(notInstalled, 'darwin-arm64', undefined, { ruby: '3.3.0' })).toBe(false)
    expect(canInstall(notInstalled, 'darwin-arm64', ['gem'], { ruby: '3.3.0' })).toBe(true)
  })

  it('回归:没声明 needsRuntime 的 toolchain 条目不看 runtimes', () => {
    const plain = makeServer({
      resolvedPath: null,
      spec: makeSpec({ install: { kind: 'toolchain', tool: 'cargo', pkg: 'x' } })
    })
    expect(canInstall(plain, 'darwin-arm64', ['cargo'], undefined)).toBe(true)
    expect(canInstall(plain, 'darwin-arm64', ['cargo'], {})).toBe(true)
  })
})

describe('howToInstall —— toolchain 缺运行时那三句,和 download 档对应的三句**不是同一句话**', () => {
  const tcNeed: LspRuntimeNeed = { runtime: 'ruby', min: '3.0', hint: 'brew install ruby' }
  const tc: LspInstallSpec = { kind: 'toolchain', tool: 'gem', pkg: 'ruby-lsp', needsRuntime: tcNeed }
  // download 那边用**同一份 need**,这样两边任何差异都只能来自"档"本身。
  const dl: LspInstallSpec = {
    kind: 'download',
    assets: { 'darwin-arm64': { url: 'https://example.com/r.zip', sha256: 'e'.repeat(64), unpack: 'zip' } },
    needsRuntime: tcNeed
  }

  const tcUnknown = howToInstall(tc, 'darwin-arm64', ['gem'], undefined)
  const tcMissing = howToInstall(tc, 'darwin-arm64', ['gem'], {})
  const tcOld = howToInstall(tc, 'darwin-arm64', ['gem'], { ruby: '2.6.10' })
  const dlUnknown = howToInstall(dl, 'darwin-arm64', undefined, undefined)
  const dlMissing = howToInstall(dl, 'darwin-arm64', undefined, {})
  const dlOld = howToInstall(dl, 'darwin-arm64', undefined, { ruby: '2.6.10' })

  it('★★ 三对逐一不相等', () => {
    expect(tcUnknown).not.toBe(dlUnknown)
    expect(tcMissing).not.toBe(dlMissing)
    expect(tcOld).not.toBe(dlOld)
  })

  it('★★ 失败形状各说各的:toolchain 说「几分钟之后才失败」,download 说「起不来」,互不串味', () => {
    // 分辨力:合并成一句的实现,两边必有一边说错话 —— toolchain 那边并不是"装完起不来",
    // 是"包管理器空转几分钟",而他正在屏幕前等着。
    expect(tcOld).toContain('几分钟')
    expect(tcOld).not.toContain('起不来')
    expect(dlOld).toContain('起不来')
    expect(dlOld).not.toContain('几分钟')
    // missing 那句:toolchain 是"装到一半会失败",download 是"装了也起不来"。
    expect(tcMissing).toContain('装到一半会失败')
    expect(tcMissing).not.toContain('起不来')
    expect(dlMissing).toContain('起不来')
    expect(dlMissing).not.toContain('装到一半')
  })

  it('★ toolchain 那三句各说各的:没问出来 / 没有 / 版本低 两两不同,且各自带着该带的东西', () => {
    expect(new Set([tcUnknown, tcMissing, tcOld]).size).toBe(3)
    expect(tcUnknown).toContain('还没问出')
    expect(tcMissing).toContain('没有 Ruby')
    // 「版本低」把两个版本号都摆出来 —— 唯一一种"用户看着自己明明装了却被拒"的情形。
    expect(tcOld).toContain('2.6.10')
    expect(tcOld).toContain('3.0')
    expect(tcOld).toContain('gem')
    // 三句里 hint 都在 —— 那是他唯一的下一步。
    for (const t of [tcUnknown, tcMissing, tcOld]) expect(t).toContain('brew install ruby')
  })

  it('★ 工具链不在时,那句话仍是工具链的,不被运行时那几句抢走(先问工具链、再问运行时)', () => {
    const noGem = howToInstall(tc, 'darwin-arm64', [], { ruby: '2.6.10' })
    expect(noGem).toContain('gem')
    expect(noGem).not.toContain('2.6.10')
    expect(noGem).not.toBe(tcOld)
  })

  it('运行时够了 ⇒ 可以装的那句,带着包名和「要 Ruby 3.0+,这台机器上是 3.3.0」;没声明前提的条目不带这段', () => {
    const ok = howToInstall(tc, 'darwin-arm64', ['gem'], { ruby: '3.3.0' })
    expect(ok).toContain('ruby-lsp')
    expect(ok).toContain('3.0')
    expect(ok).toContain('3.3.0')
    expect(ok).not.toContain('几分钟')
    const plain = howToInstall({ kind: 'toolchain', tool: 'gem', pkg: 'ruby-lsp' }, 'darwin-arm64', ['gem'], {})
    expect(plain).toContain('ruby-lsp')
    expect(plain).not.toContain('Ruby')
  })

  it('extraPkgs 摆在「可以装」那句里(cmake 的 pygls<2),缺省时没有「 + 」', () => {
    const cm: LspInstallSpec = { kind: 'toolchain', tool: 'python3', pkg: 'cmake-language-server', extraPkgs: ['pygls<2'] }
    expect(howToInstall(cm, 'darwin-arm64', ['python3'], undefined)).toContain('cmake-language-server + pygls<2')
    expect(howToInstall({ ...cm, extraPkgs: undefined }, 'darwin-arm64', ['python3'], undefined)).not.toContain(' + ')
  })
})

describe('versionAtLeast —— 渲染层这一份和主进程那一份必须同进同出', () => {
  // ⚠️ 渲染层不能 import 主进程的 `lsp/install.ts`(那边 import 了 node:child_process),
  //    所以这套规则在仓库里有**两份实现**。这段语料是两边共用的那张表:主进程那份的
  //    单测里钉着同一组,哪天有人只改一边,两边各红一半。
  const CORPUS: Array<[string, string, boolean]> = [
    ['9', '11', false],
    ['11', '9', true],
    ['21', '9', true],
    ['21.0.5', '11', true],
    ['11', '11', true],
    ['11.0.0', '11', true],
    ['11', '11.0.0', true],
    ['11', '11.0.1', false],
    ['11.0.1', '11', true],
    ['', '11', false],
    ['abc', '11', false],
    ['11-ea', '11', false]
  ]

  it('★★ 语料逐条', () => {
    for (const [have, min, want] of CORPUS) {
      expect(versionAtLeast(have, min), `${have} >= ${min}`).toBe(want)
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2026-10-24 §16.12 ④:第五种"不过"——`broken`(有 Java,但 JAVA_HOME 指着空壳)。
//
// 那台 mac 上 PATH 的 java 是 25.0.3,`runtimes` 里是有 jvm 的;但 jvm 若在 `runtimes` 里
// 缺席(主进程不退回 PATH ⇒ 探不到版本),它和「没装 Java」在数据上长得一模一样。
// 区别只在 `problems` 那一格 —— 所以判断顺序和措辞是这一节要钉的。
// ─────────────────────────────────────────────────────────────────────────────

describe('runtimeVerdict —— broken(JAVA_HOME 坏了)', () => {
  const need: LspRuntimeNeed = { runtime: 'jvm', min: '11', hint: 'apt install default-jre' }
  const trouble: LspRuntimeTrouble = { problem: 'home-invalid', detail: '/Users/x/.jenv/versions/system' }

  it('★★ broken 优先于 missing:runtimes 里没有 jvm + problems 里有 ⇒ broken,带着 need 和 trouble', () => {
    // 红的时候说明:两个分支被调了个个儿。坏掉的那台在 `runtimes` 里也是「没有那一格」,先判
    // `!have` 的话 JAVA_HOME 那句永远说不出口 —— 用户被劝去装一个他已经装着的 JDK。
    expect(runtimeVerdict(need, {}, { jvm: trouble })).toEqual({ kind: 'broken', need, trouble })
    // 对照:同样的 runtimes、没有 problems ⇒ 仍是 missing(上面那条红,是 problems 在起作用)。
    expect(runtimeVerdict(need, {}, {}).kind).toBe('missing')
    expect(runtimeVerdict(need, {}).kind).toBe('missing')
  })

  it('★ problems 缺席 / 为空 ⇒ 行为和以前完全一样(五态回归:ok / unknown / missing / old 一个字没变)', () => {
    const rb: LspRuntimeNeed = { runtime: 'ruby', min: '3.0', hint: 'brew install ruby' }
    for (const problems of [undefined, {}] as const) {
      expect(runtimeVerdict(undefined, undefined, problems)).toEqual({ kind: 'ok' })
      expect(runtimeVerdict(rb, { ruby: '3.3.0' }, problems)).toEqual({ kind: 'ok', need: rb, have: '3.3.0' })
      expect(runtimeVerdict(rb, undefined, problems)).toEqual({ kind: 'unknown', need: rb })
      expect(runtimeVerdict(rb, {}, problems)).toEqual({ kind: 'missing', need: rb })
      expect(runtimeVerdict(rb, { ruby: '2.6.10' }, problems)).toEqual({ kind: 'old', need: rb, have: '2.6.10' })
    }
  })

  it('★ problems 是按运行时分格的:别的运行时的 problem 不影响这一门(jvm 坏了不让 ruby 变 broken)', () => {
    const rb: LspRuntimeNeed = { runtime: 'ruby', min: '3.0', hint: 'brew install ruby' }
    expect(runtimeVerdict(rb, { ruby: '3.3.0' }, { jvm: trouble }).kind).toBe('ok')
    expect(runtimeVerdict(rb, {}, { jvm: trouble }).kind).toBe('missing')
  })

  it('★ 没声明 needsRuntime 的条目不受 problems 影响(JAVA_HOME 坏了不该连累 npm 档的条目)', () => {
    expect(runtimeVerdict(undefined, {}, { jvm: trouble })).toEqual({ kind: 'ok' })
  })
})

describe('JAVA_HOME 坏了:canInstall / howToInstall / installWord', () => {
  const trouble: LspRuntimeTrouble = { problem: 'home-invalid', detail: '/Users/x/.jenv/versions/system' }
  const jvmNeed: LspRuntimeNeed = { runtime: 'jvm', min: '11', hint: 'apt install default-jre' }
  const dl: LspInstallSpec = {
    kind: 'download',
    assets: { 'linux-x64': { url: 'https://example.com/server.zip', sha256: 'f'.repeat(64), unpack: 'zip' } },
    needsRuntime: jvmNeed
  }
  // toolchain 档要 jvm 是合成的(真实条目里 toolchain 档要的是 ruby)—— 这里要的只是
  // 「同一份 need、同一份 problems,两档各自怎么说」,所以两档共用 jvmNeed,差异只来自档本身。
  const tc: LspInstallSpec = { kind: 'toolchain', tool: 'gem', pkg: 'x', needsRuntime: jvmNeed }
  const dlServer = makeServer({ resolvedPath: null, spec: makeSpec({ install: dl }) })
  const tcServer = makeServer({ resolvedPath: null, spec: makeSpec({ install: tc }) })

  it('★★ canInstall:broken 下 false —— download 档、toolchain 档各一条(含 runtimes 里有够新 jvm 的组合)', () => {
    // 红的时候说明:画了一个点了必然失败(或装完必然起不来)的按钮 —— 2026-10-24 的原样。
    expect(canInstall(dlServer, 'linux-x64', undefined, {}, { jvm: trouble })).toBe(false)
    expect(canInstall(tcServer, 'linux-x64', ['gem'], {}, { jvm: trouble })).toBe(false)
    // 更狠的一组:runtimes 里**有**够新的 jvm(远程档可能就是这个形状),problems 仍然说了算。
    expect(canInstall(dlServer, 'linux-x64', undefined, { jvm: '25.0.3' }, { jvm: trouble })).toBe(false)
    expect(canInstall(tcServer, 'linux-x64', ['gem'], { jvm: '25.0.3' }, { jvm: trouble })).toBe(false)
  })

  it('★★ 对照组:同样的 spec、同样的 runtimes,problems 换成 {}/缺席 ⇒ 画 —— 上面的 false 是 problems 造成的', () => {
    for (const problems of [undefined, {}] as const) {
      expect(canInstall(dlServer, 'linux-x64', undefined, { jvm: '25.0.3' }, problems)).toBe(true)
      expect(canInstall(tcServer, 'linux-x64', ['gem'], { jvm: '25.0.3' }, problems)).toBe(true)
    }
  })

  it('★★ howToInstall 两档:都含路径、「比 PATH 优先」、unset JAVA_HOME;且不再劝他去装 Java(没有 hint)', () => {
    const d = howToInstall(dl, 'linux-x64', undefined, {}, { jvm: trouble })
    const t = howToInstall(tc, 'linux-x64', ['gem'], {}, { jvm: trouble })
    for (const [name, txt] of [['download', d], ['toolchain', t]] as const) {
      expect(txt, name).toContain('/Users/x/.jenv/versions/system')
      expect(txt, name).toContain('比 PATH 优先')
      expect(txt, name).toContain('unset JAVA_HOME')
      // 红的时候说明:说成了「这台机器上没有 Java」——用户会去装一个他已经装着的 JDK。
      expect(txt, name).not.toContain('这台机器上没有 Java')
      expect(txt, name).not.toContain('apt install default-jre')
    }
  })

  it('★★ 两档后果不同、两句不能是同一句:download 说「装了也起不来」,toolchain 说「装下去也跑不到它」,互不串味', () => {
    const d = howToInstall(dl, 'linux-x64', undefined, {}, { jvm: trouble })
    const t = howToInstall(tc, 'linux-x64', ['gem'], {}, { jvm: trouble })
    // 红的时候说明:两档被合并成了一句 —— 合并的话总有一种被说错。download 档下载会成功、装完
    // 是个哑巴;toolchain 档是包管理器会跑、但装出来的东西跑不到那个 Java。
    expect(d).not.toBe(t)
    expect(d).toContain('装了也起不来')
    expect(d).not.toContain('装下去也跑不到它')
    expect(t).toContain('装下去也跑不到它')
    expect(t).not.toContain('装了也起不来')
    // toolchain 那句点名了那个包管理器(他在屏幕前等的就是它)。
    expect(t).toContain('gem')
  })

  it('★ toolchain 档:工具链不在时仍先说工具链(broken 不抢工具链那一关的话)', () => {
    const noGem = howToInstall(tc, 'linux-x64', [], {}, { jvm: trouble })
    expect(noGem).not.toContain('JAVA_HOME')
    expect(noGem).toContain('gem')
  })

  it('★ installWord 把 problems 一路转述到「没装 —— …」那一行', () => {
    const w = installWord(dlServer, 'linux-x64', undefined, {}, { jvm: trouble })
    // 红的时候说明:`installWord` 漏接了末位参数 —— 设置页那一行会继续说「没有 Java」,
    // 而按钮那边(canInstall)已经按 broken 藏了,两处对同一台机器说两件事。
    expect(w).toBe(`没装 —— ${howToInstall(dl, 'linux-x64', undefined, {}, { jvm: trouble })}`)
    expect(w).toContain('unset JAVA_HOME')
  })

  it('回归:problems 缺席时,两档的 missing 措辞和以前一字不差', () => {
    expect(howToInstall(dl, 'linux-x64', undefined, {})).toBe(howToInstall(dl, 'linux-x64', undefined, {}, {}))
    expect(howToInstall(dl, 'linux-x64', undefined, {})).toContain('没有 Java')
    expect(howToInstall(tc, 'linux-x64', ['gem'], {})).toContain('没有 Java')
  })
})

describe('runtimeTroubleLine —— 远程档没有 detail 时', () => {
  it('★ 没有 detail ⇒ 说「指着一个不存在的目录」,不拼出 undefined;仍然和「没有 Java」分得开', () => {
    const line = runtimeTroubleLine('jvm', { problem: 'home-invalid' })
    // 红的时候说明:`${detail}` 直接拼进去了 —— 远程档(detail 恒被丢)满屏「JAVA_HOME 指着 undefined」。
    expect(line).toContain('指着一个不存在的目录')
    expect(line).not.toContain('undefined')
    expect(line).toContain('JAVA_HOME')
    expect(line).toContain('比 PATH 优先')
    // 分辨力:它说的不是「没装」。
    expect(line).not.toContain('没有 Java')
  })

  it('对照组:有 detail 时说的是那个具体路径,而不是泛泛的那句(两种说法确实不同)', () => {
    const local = runtimeTroubleLine('jvm', { problem: 'home-invalid', detail: '/opt/gone' })
    const remote = runtimeTroubleLine('jvm', { problem: 'home-invalid' })
    expect(local).toContain('/opt/gone')
    expect(local).not.toContain('一个不存在的目录')
    expect(local).not.toBe(remote)
  })

  it('★ 远程档(没有 detail)走完整条 howToInstall 也成句:含「比 PATH 优先」「unset JAVA_HOME」,不含 undefined', () => {
    const dl: LspInstallSpec = {
      kind: 'download',
      assets: { 'linux-x64': { url: 'https://example.com/s.zip', sha256: 'f'.repeat(64), unpack: 'zip' } },
      needsRuntime: { runtime: 'jvm', min: '11', hint: 'apt install default-jre' }
    }
    const txt = howToInstall(dl, 'linux-x64', undefined, {}, { jvm: { problem: 'home-invalid' } })
    expect(txt).toContain('指着一个不存在的目录')
    expect(txt).toContain('unset JAVA_HOME')
    expect(txt).not.toContain('undefined')
    expect(txt).not.toContain('这台机器上没有 Java')
  })
})
