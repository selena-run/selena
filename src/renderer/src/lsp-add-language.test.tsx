// @vitest-environment jsdom
//
// 设置 → 语言服务 → 「添加语言」(lsp-settings.tsx 的 `matchesQuery` + 未导出的
// `AddLanguage` 组件)。这份测试补的是 lsp-settings.test.tsx 没碰的那一半 —— 那份测
// 钉的是「三档开关」「装没装」「安装进度」,没有一条用例碰 `known()` / `addServer()` /
// `removeServer()`。
//
// ⚠️ `AddLanguage` **没有 export**。不改产品代码加 export(铁律第 1 条不许动产品代码),
//    改走 `LspSettings`(已导出)把它挂上去 —— 它是 `LspSettings` 渲染树里唯一一处
//    `<AddLanguage onChanged={setSt} />`,点开「添加语言…」面板实际交互到的就是它。
//    这样「组件没导出就只测纯函数」那条退路**没有被用到**:下面 B 节是对着真实组件按
//    真实按钮测的,不是转述代码。
//
// 照 lsp-settings.test.tsx 的路子:文件级 jsdom,window.api.lsp 整个用 vi.fn() 桩住,
// 在 import 被测组件之前把桥立起来;真挂载 createRoot + act(),不引 @testing-library。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type {
  LspInstallProgress,
  LspKnownEntry,
  LspServerSpec,
  LspServerStatus,
  LspStatus
} from '../../shared/lsp'

const status = vi.fn()
const setGlobalEnabled = vi.fn()
const setEnabled = vi.fn()
const setServerEnabled = vi.fn()
const restart = vi.fn()
const install = vi.fn()
const cancelInstall = vi.fn()
const known = vi.fn()
const addServer = vi.fn()
const removeServer = vi.fn()
// ⚠️ 同 lsp-settings.test.tsx 的注释:必须回一个取消订阅函数,回 undefined 的话 React
//    会在卸载时拿 undefined 当清理函数调,报的错和这份测试要钉的东西毫无关系。
const onInstallProgress = vi.fn((_cb: (p: LspInstallProgress) => void) => () => {})

;(window as unknown as { api: unknown }).api = {
  lsp: {
    status, setGlobalEnabled, setEnabled, setServerEnabled, restart,
    install, cancelInstall, onInstallProgress, known, addServer, removeServer
  }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { LspSettings, matchesQuery } = await import('./lsp-settings')

// ───────────────────────────── 工厂:别每条用例手拼整份结构 ─────────────────────────────

function makeEntry(overrides: Partial<LspKnownEntry> = {}): LspKnownEntry {
  return {
    id: 'demo',
    name: 'Demo 语言',
    fileMatch: ['.demo'],
    keywords: [],
    state: 'available',
    ...overrides
  }
}

function makeSpec(overrides: Partial<LspServerSpec> = {}): LspServerSpec {
  return {
    id: 'kt',
    name: 'Kotlin',
    languages: ['kotlin'],
    fileMatch: ['*.kt'],
    rootMarkers: [],
    command: { argv: ['kotlin-language-server'] },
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
    servers: [],
    configErrors: [],
    totalRss: 0,
    budgetBytes: null,
    downloadConsent: null,
    ...overrides
  }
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
  install.mockReset()
  cancelInstall.mockReset()
  known.mockReset()
  addServer.mockReset()
  removeServer.mockReset()
  onInstallProgress.mockReset().mockImplementation((_cb: (p: LspInstallProgress) => void) => () => {})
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
/** AddLanguage 整块都在 `#set-lsp-add` 里,其它 field 用不着也不该出现在这里。 */
const addField = (host: ParentNode): HTMLElement => field(host, 'lsp-add')
const toggleBtn = (host: ParentNode): HTMLButtonElement =>
  [...addField(host).querySelectorAll('button')].find((b) => /添加语言|收起/.test(b.textContent ?? '')) as HTMLButtonElement
const searchInput = (host: ParentNode): HTMLInputElement =>
  addField(host).querySelector('input[type="search"]') as HTMLInputElement
// 显式给泛型:带组合子的选择器(`ul.audit__list > li`)TS 推不出元素类型,会退成 `Element`。
const rows = (host: ParentNode): HTMLLIElement[] => [
  ...addField(host).querySelectorAll<HTMLLIElement>('ul.audit__list > li')
]
/** 按名字找到那一行 —— 单子里的 id 不出现在文案上,名字才是人读的锚点。 */
const rowFor = (host: ParentNode, name: string): HTMLLIElement =>
  rows(host).find((li) => (li.textContent ?? '').includes(name)) as HTMLLIElement

/** 点一下,并把 `.then` 链上的微任务在 act 里冲掉。AddLanguage 这条路比 checkbox 深:
 *  打开面板是 `load()` → `known().then(setList)` 两层;加/移除是
 *  `act(id,how)` → `addServer().then(r => { onChanged(r.status); load() })`,
 *  `load()` 自己又另起一条 `known().then(setList)` —— 一拍冲不干净会把"state update not
 *  wrapped in act"的噪音和真正的断言失败混在一起,所以这里多留几拍。 */
async function clickBtn(el: Element, ticks = 6): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    for (let i = 0; i < ticks; i++) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve()
    }
  })
}

/**
 * 敲进搜索框。⚠️ 必须走 `HTMLInputElement.prototype` 上那个 setter,不能 `el.value = x`——
 * React 给受控节点挂了自己的 value 追踪器,直接赋值会把追踪器一起改掉,`onChange`
 * 压根不触发,表现是"打了字但没筛"(tasks-search.test.tsx 踩过这个坑)。
 */
function type(host: ParentNode, text: string): void {
  const input = searchInput(host)
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

// ═══════════════════════════ A+C. matchesQuery —— 搜索框的分辨力 ═══════════════════════════

describe('matchesQuery', () => {
  it('★ 只有 keywords 命中也要搜得到 —— 防的是"只按名字/id/后缀过滤"那种实现', () => {
    // name/id/fileMatch 里都没有 'c++',只有 keywords 里有。只按名字过滤的实现会让
    // 搜「c++」的人一无所获,然后得出"这里没有 C++"的结论 —— 而条目明明在表里。
    const entry = makeEntry({ id: 'zzz-other', name: '某种完全不相关的名字', fileMatch: ['.zzz'], keywords: ['c++'] })
    expect(matchesQuery(entry, 'c++')).toBe(true)
  })

  it('★ id 单独命中(不靠 name)', () => {
    const entry = makeEntry({ id: 'clangd', name: 'C / C++ / Objective-C', fileMatch: ['.cpp'], keywords: [] })
    expect(matchesQuery(entry, 'clangd')).toBe(true)
  })

  it('★ fileMatch(后缀)单独命中(不靠 name/id/keywords)', () => {
    const entry = makeEntry({ id: 'kt', name: 'Kotlin', fileMatch: ['.kt', '.kts'], keywords: [] })
    expect(matchesQuery(entry, '.kts')).toBe(true)
  })

  it('★ 多个词是「与」,不是「或」—— 防的是把并集当交集倒出来', () => {
    // 这一条只匹配得上 'c',匹配不上 '前端':如果实现是"任一词命中就算"(some 而不是
    // every),这里会错误地返回 true,表现是用户搜"c 前端"却被塞进一堆不相干的 C 系条目。
    const cOnly = makeEntry({ id: 'c', name: 'C', fileMatch: ['.c'], keywords: ['c'] })
    expect(matchesQuery(cOnly, 'c 前端')).toBe(false)

    // 对照组:两个词都命中时必须是 true —— 证明上面那条 false 是"与"语义算出来的,
    // 不是实现压根没认出任何一个词(那样两条都会是 false,分不清是"与"还是"全坏")。
    const cFront = makeEntry({ id: 'c2', name: 'C', fileMatch: ['.c'], keywords: ['c', '前端'] })
    expect(matchesQuery(cFront, 'c 前端')).toBe(true)
  })

  it('★ 大小写不敏感', () => {
    const kotlin = makeEntry({ id: 'kotlin', name: 'Kotlin', fileMatch: ['.kt'], keywords: ['android'] })
    expect(matchesQuery(kotlin, 'KOTLIN')).toBe(true)
    expect(matchesQuery(kotlin, 'kOtLiN')).toBe(true)
  })

  it('空串 / 纯空白 → 全部命中(不是全部落空)', () => {
    const anything = makeEntry({ id: 'x', name: '随便什么', fileMatch: [], keywords: [] })
    expect(matchesQuery(anything, '')).toBe(true)
    expect(matchesQuery(anything, '   ')).toBe(true)
    expect(matchesQuery(anything, '\t\n')).toBe(true)
  })

  it('词之间多个空格、首尾空格都不影响命中', () => {
    const clangd = makeEntry({
      id: 'clangd',
      name: 'C / C++ / Objective-C (clangd)',
      fileMatch: ['.c', '.cpp', '.h'],
      keywords: ['c++', 'objc']
    })
    expect(matchesQuery(clangd, '  c++   objc  ')).toBe(true)
  })

  it('真的搜不到的词 → false(不是恒真的退化实现)', () => {
    const clangd = makeEntry({ id: 'clangd', name: 'C / C++', fileMatch: ['.cpp'], keywords: ['c++'] })
    expect(matchesQuery(clangd, 'rust')).toBe(false)
  })
})

// ═══════════════════════════ B. AddLanguage 组件(经由 LspSettings 挂载) ═══════════════════════════

describe('AddLanguage(经由 LspSettings 挂载,它本身没有 export)', () => {
  it('★ 初始收起,不调 known();展开才调,且只调一次(再收起、再展开不重复拉)', async () => {
    const host = await mount(makeStatus())
    // 分辨力:挡的是"一进设置页就拉这张几十条的单子" —— 懒加载的意义就在没点开之前
    // 一次 IPC 都不发。
    expect(known).not.toHaveBeenCalled()

    known.mockResolvedValueOnce([makeEntry()])
    await clickBtn(toggleBtn(host)) // 展开
    expect(known).toHaveBeenCalledTimes(1)

    await clickBtn(toggleBtn(host)) // 收起
    expect(known).toHaveBeenCalledTimes(1)

    await clickBtn(toggleBtn(host)) // 再展开 —— list 已经缓存,不该再拉一次
    expect(known).toHaveBeenCalledTimes(1)
  })

  it('★ 列表不截断:48 条假数据全部渲染出来(产品决策"宁可滚,也别默默少给")', async () => {
    const many = Array.from({ length: 48 }, (_, i) => makeEntry({ id: `lang-${i}`, name: `Lang ${i}` }))
    known.mockResolvedValueOnce(many)
    const host = await mount(makeStatus())
    await clickBtn(toggleBtn(host))
    // 分辨力:挡的是"只画前 N 条"这类静默截断 —— 真要截断,产品要求必须说出来
    // (见下面"截断要说出来"那条,但这张单子的决策是压根不截断)。
    expect(rows(host)).toHaveLength(48)
  })

  it('计数行:无查询显示总数,有查询显示匹配数', async () => {
    const list = [
      makeEntry({ id: 'a', name: 'Alpha' }),
      makeEntry({ id: 'b', name: 'Beta' }),
      makeEntry({ id: 'c', name: 'Gamma' })
    ]
    known.mockResolvedValueOnce(list)
    const host = await mount(makeStatus())
    await clickBtn(toggleBtn(host))
    expect(addField(host).textContent).toContain('共 3 种')
    expect(addField(host).textContent).not.toContain('匹配')

    type(host, 'beta') // 三条里唯一含 'beta' 的只有 Beta
    expect(addField(host).textContent).toContain('共 3 种')
    expect(addField(host).textContent).toContain('匹配 1 种')
  })

  it('★ 三种 state 画三种不同的东西:available 有「添加」,added 有「移除」,builtin 两个都没有', async () => {
    const list = [
      makeEntry({ id: 'av', name: 'Avail Lang', state: 'available' }),
      makeEntry({ id: 'ad', name: 'Added Lang', state: 'added' }),
      makeEntry({ id: 'bi', name: 'Built Lang', state: 'builtin' })
    ]
    known.mockResolvedValueOnce(list)
    const host = await mount(makeStatus())
    await clickBtn(toggleBtn(host))

    expect(rowFor(host, 'Avail Lang').querySelector('button')?.textContent).toBe('添加')
    expect(rowFor(host, 'Added Lang').querySelector('button')?.textContent).toBe('移除')
    // 分辨力所在:builtin 这一档是"故意不画灰按钮",这里必须**没有任何 button**,
    // 不是一个 disabled 的按钮 —— 画一个灰按钮会让人去猜"为什么点不动"。
    expect(rowFor(host, 'Built Lang').querySelector('button')).toBeNull()
    expect(rowFor(host, 'Built Lang').textContent).toContain('已内置')
  })

  it('★ 零结果的退路文案必须提到 servers.json,不许只说"没有匹配的"', async () => {
    known.mockResolvedValueOnce([makeEntry({ id: 'only', name: '唯一的条目', keywords: [] })])
    const host = await mount(makeStatus())
    await clickBtn(toggleBtn(host))
    type(host, '完全搜不到的词xyz')
    // 分辨力:挡的是"只说没有匹配的" —— 那句话会被读成"Selena 不支持这个语言",
    // 真相是单子装不下所有语言,手写 servers.json 那条退路要被看见。
    expect(addField(host).textContent).toContain('servers.json')
  })

  it('★ 点「添加」:addServer(id) 被调,回包的 status 经 onChanged 传出去 —— 「语言服务器」表立刻多一行', async () => {
    known.mockResolvedValueOnce([makeEntry({ id: 'kt', name: 'Kotlin', state: 'available' })])
    const host = await mount(makeStatus({ servers: [] }))
    await clickBtn(toggleBtn(host))
    expect(field(host, 'lsp-servers').textContent).not.toContain('Kotlin')

    const afterAdd = makeStatus({ servers: [makeServer({ spec: makeSpec({ id: 'kt', name: 'Kotlin' }) })] })
    addServer.mockResolvedValueOnce({ ok: true, status: afterAdd })
    // 加完之后组件会重新 known() 一次刷新这张单子里那一条的 state(添加→已加入)。
    known.mockResolvedValueOnce([makeEntry({ id: 'kt', name: 'Kotlin', state: 'added' })])

    await clickBtn(rowFor(host, 'Kotlin').querySelector('button')!)
    // ⚠️ 第二个参数是 `st.target`(这张表此刻说的那台机器),不是那个「还没表过态」的
    //    undefined —— 加完回的那份 status 必须说**同一台**,否则上面那张表会悄悄换台机器。
    expect(addServer).toHaveBeenCalledWith('kt', 'local')
    // 分辨力:挡的是"AddLanguage 自己关起门来改了内部 state,上面那张「语言服务器」表
    // 没跟着刷新" —— 这句断言特意去**另一个 field**(lsp-servers)里找,证明
    // onChanged(setSt) 真的把新状态递给了整个 LspSettings,不是只在组件内部打了个转。
    expect(field(host, 'lsp-servers').textContent).toContain('Kotlin')
    // 这一条自己的按钮也该跟着变成「移除」(load() 重新问了一次 known())。
    expect(rowFor(host, 'Kotlin').querySelector('button')?.textContent).toBe('移除')
  })

  it('点「移除」:removeServer(id) 被调,参数是这一条的 id', async () => {
    known.mockResolvedValueOnce([makeEntry({ id: 'kt', name: 'Kotlin', state: 'added' })])
    const host = await mount(makeStatus({ servers: [makeServer({ spec: makeSpec({ id: 'kt', name: 'Kotlin' }) })] }))
    await clickBtn(toggleBtn(host))

    removeServer.mockResolvedValueOnce({ ok: true, status: makeStatus({ servers: [] }) })
    known.mockResolvedValueOnce([makeEntry({ id: 'kt', name: 'Kotlin', state: 'available' })])
    await clickBtn(rowFor(host, 'Kotlin').querySelector('button')!)
    expect(removeServer).toHaveBeenCalledWith('kt', 'local')
  })

  it('★ addServer 回 {ok:false, error} → 原话原样出现,不许概括成"失败了"', async () => {
    const list = [makeEntry({ id: 'kt', name: 'Kotlin', state: 'available' })]
    known.mockResolvedValueOnce(list)
    const host = await mount(makeStatus())
    await clickBtn(toggleBtn(host))

    const msg = 'npm ERR! 这条包名拼错了,查一下 package.json'
    addServer.mockResolvedValueOnce({ ok: false, error: msg, status: makeStatus() })
    known.mockResolvedValueOnce(list)
    await clickBtn(rowFor(host, 'Kotlin').querySelector('button')!)
    // 分辨力:挡的是把 npm/主进程的原话概括成"添加失败"这类笼统的话 —— 原话里通常
    // 写着到底是哪个包名拼错了、还是网络不通,这两件事的修法毫无关系。
    expect(addField(host).textContent).toContain(msg)
  })

  it('★ known() reject 不静默退成空单子:屏幕上留一句错误原话', async () => {
    known.mockRejectedValueOnce(new Error('network down'))
    const host = await mount(makeStatus())
    await clickBtn(toggleBtn(host))
    const text = addField(host).textContent ?? ''
    // 分辨力:挡的是"读取失败后 list 悄悄变成 []、界面画出一张空单子" —— 那会被用户
    // 读成"一种语言都没有"。这里必须同时看到"取不到"那句提示和错误原话,两者缺一
    // 都不足以证明这条防线真的接住了 reject(只检查其一,"静默退化成一句通用错误"
    // 也能让测试通过)。
    expect(text).toContain('取不到可挑的语言单子')
    expect(text).toContain('network down')
  })
})
