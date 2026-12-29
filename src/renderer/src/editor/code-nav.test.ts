// @vitest-environment jsdom
//
// code-nav.ts 的三件事分开测:
//   A. 登记表怎么挑人(activeCodeNavSite / noteCodeNavFocus / 注销)
//   B. explainProblem —— §11 那张表,11 种 kind 必须是 11 句不同的话
//   C. explain —— shared/lsp.ts 那张四格真值表怎么落地
//   D. gotoDefinition —— 串起来的入口,含"就地开"两步走 + 越权防护
//
// 照 src/main/lsp/pool.test.ts 的规矩:每条断言写"它的分辨力在哪、实现怎么写错会让它红",
// 不写"测试 xxx 正常工作"。

import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  registerCodeNavSite,
  noteCodeNavFocus,
  activeCodeNavSite,
  visibleCodeNavSite,
  explainProblem,
  explain,
  gotoDefinition,
  findReferences,
  gotoSymbol,
  renameSymbol,
  __resetCodeNavSites,
  __resetPendingOptIn,
  type CodeNavSite,
  type GotoDeps,
  type ReferencesDeps,
  type SymbolsDeps,
  type RenameDeps
} from './code-nav'
import type {
  LspDefinitionResult,
  LspLocation,
  LspProblem,
  LspReferencesResult,
  LspSymbolsResult,
  LspPrepareRenameResult,
  LspRenameResult,
  LspApplyRenameResult,
  LspTextEdit
} from '../../../shared/lsp'
import type { SelenaApi } from '../../../shared/api'

function site(over: Partial<CodeNavSite> = {}): CodeNavSite {
  return {
    position: () => ({ line: 1, column: 1 }),
    text: () => '',
    path: 'src/a.ts',
    projectId: 'p1',
    focused: () => false,
    ...over
  }
}

function loc(over: Partial<LspLocation> = {}): LspLocation {
  return { path: 'src/a.ts', line: 1, column: 1, serverId: 'ts', ...over }
}

/**
 * 单测用:把 `window.api.lsp` 换成假实现。
 *
 * ⚠️ 六个端点(definition/references/symbols/prepareRename/rename/applyRename)
 *    **一起**铺默认的 `vi.fn()`,不是只铺调用方传的那个 —— 各自的用例也要跑在同一张表上,
 *    只铺其中几个的话另外那些端点在别的用例里会是 `undefined`,调用直接炸。
 */
function stubLsp(
  over: Partial<
    Pick<SelenaApi['lsp'], 'definition' | 'references' | 'symbols' | 'prepareRename' | 'rename' | 'applyRename'>
  > = {}
): void {
  window.api = {
    lsp: {
      definition: vi.fn(),
      references: vi.fn(),
      symbols: vi.fn(),
      prepareRename: vi.fn(),
      rename: vi.fn(),
      applyRename: vi.fn(),
      ...over
    }
  } as unknown as SelenaApi
}

/** 单测用:只换 definition(老用例的形状不用动)。 */
function stubDefinition(impl: SelenaApi['lsp']['definition']): void {
  stubLsp({ definition: impl })
}

beforeEach(() => {
  __resetCodeNavSites()
  __resetPendingOptIn()
  stubLsp()
})

// ── A. 登记表 / 挑谁 ──────────────────────────────────────────────────────────

describe('activeCodeNavSite —— 登记表挑人', () => {
  it('有焦点的那个优先:两个 site,第二个 focused() 回 true → 挑中第二个', () => {
    registerCodeNavSite(() => site({ path: 'a.ts', focused: () => false }))
    registerCodeNavSite(() => site({ path: 'b.ts', focused: () => true }))
    expect(activeCodeNavSite()?.path).toBe('b.ts')
  })

  it('都没焦点时退回 noteCodeNavFocus 记过的那个(它不是登记表里第一个)', () => {
    const getA = () => site({ path: 'a.ts' })
    const getB = () => site({ path: 'b.ts' })
    registerCodeNavSite(getA) // 先注册的是 a
    registerCodeNavSite(getB)
    noteCodeNavFocus(getB) // 记住的是 b —— 不是插入顺序里第一个
    // 分辨力:「挑第一个」的实现在这里也会选出一个 site,但选的是 a 不是 b;
    // 只有真的去查 lastFocused 才会挑中 b。
    expect(activeCodeNavSite()?.path).toBe('b.ts')
  })

  it('都没焦点、也没人报过焦点、但只有一个 site → 挑它', () => {
    registerCodeNavSite(() => site({ path: 'only.ts' }))
    expect(activeCodeNavSite()?.path).toBe('only.ts')
  })

  it('注销之后不再被挑中;若它正是 lastFocused,lastFocused 也要被清掉', () => {
    const getA = () => site({ path: 'a.ts' })
    const dispose = registerCodeNavSite(getA)
    noteCodeNavFocus(getA)
    dispose()
    // 分辨力:这里故意不留任何其他 site —— sites.size 现在是 0,"只剩一个"那档
    // 兜底碰不到。如果 dispose 没把 lastFocused 清掉(或者 activeCodeNavSite 没有
    // 验证 lastFocused 是否还在表里),这里会把这个已卸载的 getter 错误地叫出来当答案,
    // 表现正是注释里说的"挑中一个已卸载的编辑器"。
    expect(activeCodeNavSite()).toBeNull()
  })
})

describe('visibleCodeNavSite —— 跳诊断只认露在屏幕上的那块', () => {
  it('★ 最后用过的那块藏起来了(右侧换成了别的标签):挑露着的那块;一块都没露 → null', () => {
    const getHidden = () => site({ path: 'hidden.ts', visible: () => false })
    const offHidden = registerCodeNavSite(getHidden)
    noteCodeNavFocus(getHidden)
    expect(visibleCodeNavSite()).toBeNull()
    registerCodeNavSite(() => site({ path: 'shown.ts', visible: () => true }))
    expect(visibleCodeNavSite()?.path).toBe('shown.ts')
    offHidden()
  })

  it('露着好几块:有焦点的 → 最后用过的 → 头一块', () => {
    let at = ''
    const get = (path: string) => () => site({ path, visible: () => true, focused: () => at === path })
    const [a, b] = [get('a.ts'), get('b.ts')]
    registerCodeNavSite(a)
    registerCodeNavSite(b)
    expect(visibleCodeNavSite()?.path).toBe('a.ts')
    noteCodeNavFocus(b)
    expect(visibleCodeNavSite()?.path).toBe('b.ts')
    at = 'a.ts'
    expect(visibleCodeNavSite()?.path).toBe('a.ts')
  })
})

// ── B. explainProblem —— §11 那张表 ──────────────────────────────────────────

const PROBLEMS: LspProblem[] = [
  { kind: 'globally-disabled' },
  { kind: 'no-spec', ext: '.rs' },
  {
    kind: 'not-installed',
    serverId: 'gopls',
    serverName: 'Go',
    install: { kind: 'system', hint: 'brew install gopls' }
  },
  { kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' },
  { kind: 'disabled', serverId: 'ts' },
  { kind: 'spawn-failed', serverId: 'ts', exitCode: 1, stderr: 'first line\nsecond line' },
  { kind: 'handshake-timeout', serverId: 'ts', ms: 5000 },
  // ⚠️ 2026-10-22 新增。和上一条必须是两句不同的话:超时值得"再按一次",被拒不值得 ——
  //    真实样本就是 vim-language-server 的这一条(62ms 内明确拒的,不是慢)。
  {
    kind: 'handshake-rejected',
    serverId: 'vimscript',
    code: -32603,
    message: "Request initialize failed with message: Cannot read properties of null (reading 'isNeovim')"
  },
  { kind: 'request-timeout', serverId: 'ts', ms: 3000 },
  { kind: 'crashed', serverId: 'ts', exitCode: 139, stderr: 'segfault\nmore detail' },
  { kind: 'no-root', serverId: 'ts', tried: ['package.json', 'tsconfig.json'] },
  { kind: 'project-disabled' },
  // ⚠️ 2026-10-21 这里原本是一条 `remote-unsupported`(「远程项目不支持跳转」)。那一期的
  //    限制没有了,换成这四条 —— 它们**必须是四句不同的话**:修法毫无关系,最常见的
  //    `stale-node` 混进一句笼统的「远程跳转失败」会让人去重启 VM,而真正要做的只是重连。
  { kind: 'remote-failed', harnessId: 'vm-1', why: 'unreachable' },
  { kind: 'remote-failed', harnessId: 'vm-1', why: 'stale-node', detail: 'lsp.definition' },
  { kind: 'remote-failed', harnessId: 'vm-1', why: 'refused', detail: '越界' },
  { kind: 'remote-failed', harnessId: 'vm-1', why: 'malformed' },
  // ⚠️ 2026-10-22 新增,⌥⇧R 改名专属的一种。和别的 kind 不一样:它**没有修法**,
  //    一个"去装 / 去开 / 去加一条"都不许出现 —— 见 code-nav.ts 里这一条分支上面的注释。
  { kind: 'rename-unsupported', serverId: 'vimscript', serverName: 'Vim Script' }
]

describe('explainProblem —— §11 那张表', () => {
  it('17 条样本各一句话,两两不同 —— 合并任意两行就红', () => {
    expect(PROBLEMS).toHaveLength(17) // 先钉住样本数,别悄悄漏一种
    // ⚠️ 不能写成 `.map(explainProblem)`:`explainProblem` 2026-10-21 加了第二个参数
    //    `keyHint`,裸传给 map 会把**数组下标**喂进去当那一记键的名字。
    const words = PROBLEMS.map((p) => explainProblem(p))
    expect(new Set(words).size).toBe(17)
  })

  it('14 种 kind 一个不少地出现在样本里 —— 新增一种而忘了补样本就红', () => {
    // 分辨力:`explainProblem` 是穷尽 switch,漏一种**编译期**就红;但「漏一种没进样本」
    // 编译器管不着,上面那条 Set 比较也照样绿。这条专门钉这个缺口。
    const KINDS: LspProblem['kind'][] = [
      'globally-disabled',
      'project-disabled',
      'no-spec',
      'not-installed',
      'needs-opt-in',
      'disabled',
      'spawn-failed',
      'handshake-timeout',
      'handshake-rejected',
      'request-timeout',
      'crashed',
      'no-root',
      'remote-failed',
      'rename-unsupported'
    ]
    expect(new Set(PROBLEMS.map((p) => p.kind))).toEqual(new Set(KINDS))
  })

  it('rename-unsupported 不说"去装/去开/去加一条"—— 这条没有修法,指一个方向就是让人白忙一趟', () => {
    const w = explainProblem({ kind: 'rename-unsupported', serverId: 'vimscript', serverName: 'Vim Script' })
    expect(w).toContain('Vim Script')
    expect(w).not.toContain('装')
    expect(w).not.toContain('开')
    expect(w).not.toContain('加一条')
  })

  it('needs-opt-in 的文案里带 serverName,不是 serverId —— 问得具体才能回答', () => {
    const w = explainProblem({ kind: 'needs-opt-in', serverId: 'ts-internal-id', serverName: 'TypeScript 真名' })
    expect(w).toContain('TypeScript 真名')
    expect(w).not.toContain('ts-internal-id')
  })

  it('disabled 和 needs-opt-in 是不同的两句话(§9:前者已经说过不要,后者才该当场问)', () => {
    const disabled = explainProblem({ kind: 'disabled', serverId: 'ts' })
    const needsOptIn = explainProblem({ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' })
    expect(disabled).not.toBe(needsOptIn)
  })

  it('not-installed 两种安装方式的文案不同:system 原样说出 hint,其余(npm/download)说"设置里可以装"', () => {
    const system = explainProblem({
      kind: 'not-installed',
      serverId: 'gopls',
      serverName: 'Go',
      install: { kind: 'system', hint: 'brew install gopls' }
    })
    const npm = explainProblem({
      kind: 'not-installed',
      serverId: 'ts',
      serverName: 'TypeScript',
      install: { kind: 'npm', pkg: 'typescript-language-server' }
    })
    // 分辨力:system 这支必须原样带出 hint(那条能抄的命令);npm/download 没有命令可抄,
    // 说的是"设置 → 语言服务里可以装"。合并成一句话会让 system 用户失去那条命令。
    expect(system).toContain('brew install gopls')
    expect(npm).not.toContain('brew install gopls')
    expect(npm).toContain('设置 → 语言服务里可以装')
    expect(system).not.toBe(npm)
  })

  // ⚠️ download 档的产物是**按机器分**的,而这条回显发生在编辑器里 —— 它手上没有
  //    「目标机器是哪一档」那个事实(那是 `LspStatus.targetPlatform`,设置页才有)。
  //    所以它只能把人指到设置页,由那边说实话。在这儿猜一句「可以装」或者「装不了」
  //    都会有一半的时候是错的。
  it('not-installed 的 download 那支和 npm 同一句("设置里可以装"),没有命令可抄', () => {
    const download = explainProblem({
      kind: 'not-installed',
      serverId: 'rust-analyzer',
      serverName: 'Rust Analyzer',
      install: {
        kind: 'download',
        assets: {
          'linux-x64': { url: 'https://example.com/ra.tar.gz', sha256: 'a'.repeat(64), unpack: 'tar.gz' }
        }
      }
    })
    expect(download).toContain('设置 → 语言服务里可以装')
  })

  it('spawn-failed 带退出码 + stderr 第一行,多行 stderr 只取第一行', () => {
    const w = explainProblem({
      kind: 'spawn-failed',
      serverId: 'ts',
      exitCode: 127,
      stderr: 'command not found\n(一大段堆栈,不该出现在这句话里)'
    })
    expect(w).toContain('127')
    expect(w).toContain('command not found')
    expect(w).not.toContain('一大段堆栈')
  })

  it('crashed 同样带退出码 + stderr 第一行,多行 stderr 只取第一行', () => {
    const w = explainProblem({
      kind: 'crashed',
      serverId: 'ts',
      exitCode: 139,
      stderr: 'segfault at 0x0\n(core dumped,这行不该出现)'
    })
    expect(w).toContain('139')
    expect(w).toContain('segfault at 0x0')
    expect(w).not.toContain('core dumped')
  })
})

// ── C. explain —— 四格真值表 ─────────────────────────────────────────────────

describe('explain —— shared/lsp.ts 那张四格真值表', () => {
  it('locations 非空 + problems 空 → null(不说话,跳过去了屏幕上本来就看得见)', () => {
    const r: LspDefinitionResult = { locations: [loc()], asked: ['ts'], problems: [] }
    expect(explain(r)).toBeNull()
  })

  it('locations 非空 + problems 非空 → 非空一句话(部分成功,跳了但把问题提一句)', () => {
    const r: LspDefinitionResult = {
      locations: [loc()],
      asked: ['ts', 'eslint'],
      problems: [{ kind: 'crashed', serverId: 'eslint', exitCode: 1, stderr: 'boom' }]
    }
    const w = explain(r)
    expect(w).not.toBeNull()
    expect(w!.length).toBeGreaterThan(0)
  })

  it('locations 空 + problems 空 + asked 非空 → "这里没有定义",不带"失败"/"错误"字样', () => {
    const r: LspDefinitionResult = { locations: [], asked: ['ts'], problems: [] }
    const w = explain(r)!
    expect(w).toBe('这里没有定义')
    // §11:这不是错误 —— server 正常回了个空。说错了会让人去查一个不存在的故障。
    expect(w).not.toContain('失败')
    expect(w).not.toContain('错误')
  })

  it('locations 空 + problems 空 + asked 空 → 和上面不同的一句话("问过了没有" vs "压根没问")', () => {
    const asked: LspDefinitionResult = { locations: [], asked: ['ts'], problems: [] }
    const notAsked: LspDefinitionResult = { locations: [], asked: [], problems: [] }
    expect(explain(notAsked)).not.toBe(explain(asked))
    expect(explain(notAsked)).toBe('没有能回答这个文件的语言服务')
  })
})

// ── D. gotoDefinition ────────────────────────────────────────────────────────

describe('gotoDefinition', () => {
  it('没有任何 site → 调 message,不调 window.api.lsp.definition', async () => {
    const definitionMock = vi.fn()
    stubDefinition(definitionMock)
    const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

    const result = await gotoDefinition(deps)

    expect(result).toBe('nowhere')
    expect(deps.message).toHaveBeenCalledWith('⌥. 要在代码编辑器里按 —— 先点一下代码那一侧')
    expect(definitionMock).not.toHaveBeenCalled()
  })

  it('site 在但 position() 回 null(编辑器还没挂好光标)→ "nowhere" + 那句具体回显,definition 一次都不调', async () => {
    const definitionMock = vi.fn()
    stubDefinition(definitionMock)
    registerCodeNavSite(() => site({ focused: () => true, position: () => null }))
    const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

    const result = await gotoDefinition(deps)

    expect(result).toBe('nowhere')
    expect(deps.message).toHaveBeenCalledWith('编辑器里还没有光标 —— 先在要查的符号上点一下')
    // 分辨力:这条和"没有任何 site"那条的回显文案不同 —— 合并两条分支会让其中一句消失,
    // 这里专门钉住是哪一句,以及 definition 真的没被问过(不是"问了但没结果")。
    expect(definitionMock).not.toHaveBeenCalled()
  })

  it('没有定义可跳 → 拿光标那一行问一次「路径:行号」;开了就不再说「没有定义」', async () => {
    registerCodeNavSite(() =>
      site({ focused: () => true, text: () => 'const a = 1\n// 见 b.ts:7\n', position: () => ({ line: 2, column: 4 }) })
    )
    stubDefinition(vi.fn().mockResolvedValue({ locations: [], asked: ['ts'], problems: [] } satisfies LspDefinitionResult))
    const deps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), openRef: vi.fn(() => true) }

    expect(await gotoDefinition(deps)).toBe('jumped')
    // 行是 1 起、列也是 1 起,而 openRef 要的是行里第几个字符(0 起)。
    expect(deps.openRef).toHaveBeenCalledWith('// 见 b.ts:7', 3)
    expect(deps.message).not.toHaveBeenCalled()

    // 那一行也没有 ⇒ 原来那句话一个字不少。
    deps.openRef.mockReturnValue(false)
    expect(await gotoDefinition(deps)).toBe('said')
    expect(deps.message).toHaveBeenCalledTimes(1)
  })

  it('跳得到定义 → 不问「路径:行号」', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubDefinition(
      vi.fn().mockResolvedValue({ locations: [loc()], asked: ['ts'], problems: [] } satisfies LspDefinitionResult)
    )
    const openRef = vi.fn(() => true)
    await gotoDefinition({ message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), openRef })
    expect(openRef).not.toHaveBeenCalled()
  })

  it('正常一条结果 → pushJump 在 open 之前被调用', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubDefinition(
      vi.fn().mockResolvedValue({
        locations: [loc({ path: 'src/a.ts', line: 10 })],
        asked: ['ts'],
        problems: []
      } satisfies LspDefinitionResult)
    )
    const order: string[] = []
    const deps: GotoDeps = {
      message: vi.fn(),
      pushJump: vi.fn(() => order.push('pushJump')),
      open: vi.fn(() => order.push('open'))
    }

    const result = await gotoDefinition(deps)

    expect(result).toBe('jumped')
    // 分辨力:只断言"两个都被调了"是废断言 —— 顺序反了(先 open 后 pushJump)会让
    // ⌥, 跳回来跳到目的地自己身上,必须用顺序数组才抓得到。
    expect(order).toEqual(['pushJump', 'open'])
  })

  describe('多条可达结果', () => {
    function multiRes(): LspDefinitionResult {
      return {
        locations: [loc({ path: 'a.ts', line: 1 }), loc({ path: 'b.ts', line: 2 })],
        asked: ['ts'],
        problems: []
      }
    }

    it('给了 choose → 调 choose,不调 open', async () => {
      registerCodeNavSite(() => site({ focused: () => true }))
      stubDefinition(vi.fn().mockResolvedValue(multiRes()))
      const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), choose: vi.fn() }

      await gotoDefinition(deps)

      expect(deps.choose).toHaveBeenCalledTimes(1)
      expect(deps.open).not.toHaveBeenCalled()
    })

    it('没给 choose → 跳第一条', async () => {
      registerCodeNavSite(() => site({ focused: () => true, projectId: 'p1' }))
      stubDefinition(vi.fn().mockResolvedValue(multiRes()))
      const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

      await gotoDefinition(deps)

      expect(deps.open).toHaveBeenCalledWith('a.ts', 1, 'p1')
    })
  })

  it('结果全是 outside:true → 不跳(不调 open/pushJump),但 message 里出现那个路径', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubDefinition(
      vi.fn().mockResolvedValue({
        locations: [loc({ path: '/abs/outside/x.ts', line: 7, outside: true })],
        asked: ['ts'],
        problems: []
      } satisfies LspDefinitionResult)
    )
    const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

    const result = await gotoDefinition(deps)

    expect(result).toBe('said')
    expect(deps.open).not.toHaveBeenCalled()
    expect(deps.pushJump).not.toHaveBeenCalled()
    // §11:够不到也要说出来,不能把它丢掉。
    expect(deps.message).toHaveBeenCalledWith(expect.stringContaining('/abs/outside/x.ts'))
  })

  it('就地开两下:第一次 needs-opt-in → message 不跳;第二次先 optIn 再重问一次', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1' }))
    const calls: string[] = []
    let n = 0
    stubDefinition(
      vi.fn(async () => {
        n++
        calls.push(`definition#${n}`)
        if (n === 1) {
          return {
            locations: [],
            asked: ['ts'],
            problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
          } satisfies LspDefinitionResult
        }
        return { locations: [loc({ path: 'a.ts', line: 1 })], asked: ['ts'], problems: [] } satisfies LspDefinitionResult
      })
    )
    const optIn = vi.fn(async (serverId: string, projectId: string) => {
      calls.push(`optIn:${serverId}:${projectId}`)
    })
    const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }

    const first = await gotoDefinition(deps)
    expect(first).toBe('asked')
    expect(deps.open).not.toHaveBeenCalled()
    expect(optIn).not.toHaveBeenCalled()

    const second = await gotoDefinition(deps)
    expect(second).toBe('jumped')
    // 分辨力:顺序必须是 optIn 夹在两次 definition 之间 —— 先问一次原始请求、
    // 拿到 needs-opt-in 后开关、再重问,而不是"开完就算数不重问"或"先重问再开"。
    expect(calls).toEqual(['definition#1', 'optIn:ts:p1', 'definition#2'])
  })

  it('越权防护:A 项目拿到 needs-opt-in,换到另一个 projectId 的 site 再按 → 不许调 optIn', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'pA' }))
    const definitionMock = vi
      .fn()
      .mockResolvedValueOnce({
        locations: [],
        asked: ['ts'],
        problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
      } satisfies LspDefinitionResult)
      .mockResolvedValueOnce({ locations: [], asked: ['ts'], problems: [] } satisfies LspDefinitionResult)
    stubDefinition(definitionMock)
    const optIn = vi.fn(async () => {})
    const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }

    await gotoDefinition(deps) // 第一次:在 A 项目上拿到 needs-opt-in,记进 pendingOptIn

    // 换人也换项目 —— 这正是"在 A 项目看到提示、切到 B 项目再按一下"的现场。
    __resetCodeNavSites()
    registerCodeNavSite(() => site({ focused: () => true, path: 'b.ts', projectId: 'pB' }))

    await gotoDefinition(deps) // 第二次:在 B 项目上按

    expect(optIn).not.toHaveBeenCalled()
  })

  describe('越权防护:同一个文件里光标挪过 —— 确认认的是光标位置,不只是 projectId+path', () => {
    // server 没真的被 optIn 之前,每次问都还是同一条 needs-opt-in(它不记"问过一次"这种状态)——
    // 真正让第二下变成 'jumped' 的,只能是 gotoDefinition 自己在确认匹配时先调了 optIn。
    function needsOptInResult(): LspDefinitionResult {
      return {
        locations: [],
        asked: ['ts'],
        problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
      }
    }

    function run() {
      const definitionMock = vi.fn().mockResolvedValue(needsOptInResult())
      stubDefinition(definitionMock)
      // optIn 一叫,后续的 definition 就改口说已经能跳了 —— 和真实 server 的行为一致。
      const optIn = vi.fn(async () => {
        definitionMock.mockResolvedValue({
          locations: [loc({ path: 'a.ts', line: 1 })],
          asked: ['ts'],
          problems: []
        } satisfies LspDefinitionResult)
      })
      const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }
      let current = { line: 1, column: 1 }
      registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1', position: () => current }))
      return { deps, optIn, setPos: (p: { line: number; column: number }) => (current = p) }
    }

    it('光标没动(两次 position 一样)→ 第二下调 optIn', async () => {
      const { deps, optIn } = run()

      await gotoDefinition(deps) // 第一下:符号 A 上,拿到 needs-opt-in
      const second = await gotoDefinition(deps) // 第二下:还在同一个符号 A 上

      expect(optIn).toHaveBeenCalledTimes(1)
      expect(second).toBe('jumped')
    })

    it('光标挪了(同 projectId、同 path,只有 line/column 变了)→ 第二下不调 optIn,重新落到 needs-opt-in 的回显', async () => {
      const { deps, optIn, setPos } = run()

      await gotoDefinition(deps) // 第一下:在符号 A(1,1)上,拿到 needs-opt-in
      setPos({ line: 5, column: 3 }) // 挪到同文件里的符号 B,想查 B —— 不是在答应开 server
      const second = await gotoDefinition(deps) // 第二下:在符号 B 上按

      // 分辨力:如果确认只认 projectId+path(不认 pos),这里 optIn 会被调、second 会是
      // 'jumped' —— 和"光标没动"那条读数完全一样,断言就没有分辨力。这里 optIn 必须是 0 次、
      // second 必须退回 'asked'(重新问了一次,又拿到同一条 needs-opt-in 回显)。
      expect(optIn).not.toHaveBeenCalled()
      expect(second).toBe('asked')
    })
  })
})

// ── E. pendingOptIn 的 action 隔离(跨 ⌥. / ⌥⇧/ / ⌥M j s 三条路) ────────────────
//
// 这三条路共用一个 pendingOptIn 格子(见 code-nav.ts 里 `pendingOptIn` 的注释)。
// 下面两条钉的是「把刚才那一记再按一次」这句话里的**那一记**:换了键就不是同一个问题。

describe('pendingOptIn 的 action 隔离', () => {
  it('⌥. 拿到 needs-opt-in,转手按 ⌥⇧/(同文件同位置)→ optIn 不被调用', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1' }))
    stubLsp({
      definition: vi.fn().mockResolvedValue({
        locations: [],
        asked: ['ts'],
        problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
      } satisfies LspDefinitionResult),
      references: vi.fn().mockResolvedValue({ references: [], asked: ['ts'], problems: [] } satisfies LspReferencesResult)
    })
    const optIn = vi.fn(async () => {})
    const defDeps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }
    const refDeps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }

    await gotoDefinition(defDeps) // 记下 pendingOptIn{action:'definition'}
    await findReferences(refDeps) // 转手按的是 ⌥⇧/,不是「再按一次 ⌥.」

    // 分辨力:删掉 prelude 里 `pend.action === action` 这个条件之后,这里会误把
    // ⌥⇧/ 当成对上一条 definition 提问的「是」,optIn 被调一次 —— 这条就会变红。
    expect(optIn).not.toHaveBeenCalled()
  })

  it('反向:⌥⇧/ 拿到 needs-opt-in,转手按 ⌥.(同文件同位置)→ optIn 不被调用', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1' }))
    stubLsp({
      references: vi.fn().mockResolvedValue({
        references: [],
        asked: ['ts'],
        problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
      } satisfies LspReferencesResult),
      definition: vi.fn().mockResolvedValue({ locations: [], asked: ['ts'], problems: [] } satisfies LspDefinitionResult)
    })
    const optIn = vi.fn(async () => {})
    const refDeps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }
    const defDeps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }

    await findReferences(refDeps)
    await gotoDefinition(defDeps)

    expect(optIn).not.toHaveBeenCalled()
  })

  it('references 自己那条「再按一次」照常成立 —— 同一个 action 第二下要真的 optIn', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1' }))
    let n = 0
    const referencesMock = vi.fn(async () => {
      n++
      if (n === 1) {
        return {
          references: [],
          asked: ['ts'],
          problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
        } satisfies LspReferencesResult
      }
      return {
        references: [{ path: 'a.ts', line: 2, column: 1, serverId: 'ts' }],
        asked: ['ts'],
        problems: []
      } satisfies LspReferencesResult
    })
    stubLsp({ references: referencesMock })
    const optIn = vi.fn(async () => {})
    const deps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn, list: vi.fn() }

    await findReferences(deps)
    const second = await findReferences(deps)

    expect(optIn).toHaveBeenCalledTimes(1)
    expect(second).toBe('listed')
  })

  it('symbols 自己那条「再按一次」照常成立', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1' }))
    let n = 0
    const symbolsMock = vi.fn(async () => {
      n++
      if (n === 1) {
        return {
          symbols: [],
          asked: ['ts'],
          problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
        } satisfies LspSymbolsResult
      }
      return {
        symbols: [{ name: 'foo', kind: 12, line: 1, column: 1, serverId: 'ts', depth: 0 }],
        asked: ['ts'],
        problems: []
      } satisfies LspSymbolsResult
    })
    stubLsp({ symbols: symbolsMock })
    const optIn = vi.fn(async () => {})
    const deps: SymbolsDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn, list: vi.fn() }

    await gotoSymbol(deps)
    const second = await gotoSymbol(deps)

    expect(optIn).toHaveBeenCalledTimes(1)
    expect(second).toBe('listed')
  })

  it('越权防护(references):A 项目拿到 needs-opt-in,切到另一个 projectId 的 site 再按 → 不许调 optIn', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'pA' }))
    const referencesMock = vi
      .fn()
      .mockResolvedValueOnce({
        references: [],
        asked: ['ts'],
        problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
      } satisfies LspReferencesResult)
      .mockResolvedValueOnce({ references: [], asked: ['ts'], problems: [] } satisfies LspReferencesResult)
    stubLsp({ references: referencesMock })
    const optIn = vi.fn(async () => {})
    const deps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }

    await findReferences(deps)
    __resetCodeNavSites()
    registerCodeNavSite(() => site({ focused: () => true, path: 'b.ts', projectId: 'pB' }))
    await findReferences(deps)

    expect(optIn).not.toHaveBeenCalled()
  })

  it('越权防护(symbols):同项目但换了文件路径再按 → 不许调 optIn', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1' }))
    const symbolsMock = vi
      .fn()
      .mockResolvedValueOnce({
        symbols: [],
        asked: ['ts'],
        problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
      } satisfies LspSymbolsResult)
      .mockResolvedValueOnce({ symbols: [], asked: ['ts'], problems: [] } satisfies LspSymbolsResult)
    stubLsp({ symbols: symbolsMock })
    const optIn = vi.fn(async () => {})
    const deps: SymbolsDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), optIn }

    await gotoSymbol(deps)
    __resetCodeNavSites()
    registerCodeNavSite(() => site({ focused: () => true, path: 'b.ts', projectId: 'p1' }))
    await gotoSymbol(deps)

    expect(optIn).not.toHaveBeenCalled()
  })
})

// ── F. findReferences —— 拿到一条也开单子,不直接跳 ────────────────────────────

describe('findReferences —— 拿到一条也开单子', () => {
  it('references 回 1 条 → deps.list 被调用、deps.open 没有被调用,返回 listed', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubLsp({
      references: vi.fn().mockResolvedValue({
        references: [{ path: 'a.ts', line: 5, column: 1, serverId: 'ts' }],
        asked: ['ts'],
        problems: []
      } satisfies LspReferencesResult)
    })
    const list = vi.fn()
    const deps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), list }

    const result = await findReferences(deps)

    // 分辨力:把 findReferences 改成"只有一条就直接 deps.open 跳过去"之后,list 不会被调、
    // open 会被调、返回值大概率也不是 'listed' —— 三条断言任何一条都能抓到这个改动。
    expect(result).toBe('listed')
    expect(list).toHaveBeenCalledTimes(1)
    expect(deps.open).not.toHaveBeenCalled()
  })
})

// ── G. truncated 必须被说出来 ──────────────────────────────────────────────────

describe('findReferences —— truncated 必须说出来', () => {
  it('truncated 有值 → message 里同时出现总数和列出的条数', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubLsp({
      references: vi.fn().mockResolvedValue({
        references: [{ path: 'a.ts', line: 1, column: 1, serverId: 'ts' }],
        asked: ['ts'],
        problems: [],
        truncated: 500
      } satisfies LspReferencesResult)
    })
    const deps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), list: vi.fn() }

    await findReferences(deps)

    expect(deps.message).toHaveBeenCalledTimes(1)
    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string
    // 总数(500)和列出的条数(1)都要在同一句话里。
    expect(msg).toContain('500')
    expect(msg).toContain('1')
  })

  it('truncated 是 undefined → 那句"共 N 处"不许出现,即便 message 因为别的原因被调用', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubLsp({
      references: vi.fn().mockResolvedValue({
        references: [{ path: 'a.ts', line: 1, column: 1, serverId: 'ts' }],
        asked: ['ts', 'eslint'],
        // 用一个无关的 problem 逼 message 被调用,确保这条测的是"没提截断"而不是
        // "压根没说话"。
        problems: [{ kind: 'crashed', serverId: 'eslint', exitCode: 1, stderr: 'boom' }]
      } satisfies LspReferencesResult)
    })
    const deps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), list: vi.fn() }

    await findReferences(deps)

    expect(deps.message).toHaveBeenCalledTimes(1)
    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string
    expect(msg).not.toMatch(/共\s*\d+\s*处/)
  })
})

// ── H. gotoSymbol —— 落点是 reveal,不是 open ──────────────────────────────────

describe('gotoSymbol —— 落点是 reveal', () => {
  it('site 给得出 reveal → deps.list 收到的 reveal 回调调用后,site.reveal 被调,deps.open 没被调', async () => {
    const revealFn = vi.fn()
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1', reveal: revealFn }))
    stubLsp({
      symbols: vi.fn().mockResolvedValue({
        symbols: [{ name: 'foo', kind: 12, line: 10, column: 3, serverId: 'ts', depth: 0 }],
        asked: ['ts'],
        problems: []
      } satisfies LspSymbolsResult)
    })
    let revealCb: ((line: number, column: number) => void) | undefined
    const list: NonNullable<SymbolsDeps['list']> = vi.fn((_symbols, reveal) => {
      revealCb = reveal
    })
    const deps: SymbolsDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), list }

    await gotoSymbol(deps)
    expect(list).toHaveBeenCalledTimes(1)
    revealCb!(10, 3)

    // 分辨力:把 reveal 实现改成无条件 deps.open(...) 之后,revealFn(site.reveal)
    // 不会被调,而 deps.open 会被调 —— 只断言"list 被调用"抓不到这个改动(改坏之后
    // list 照样被调),必须断言 reveal 回调真正调到了谁。
    expect(revealFn).toHaveBeenCalledWith(10, 3, undefined)
    expect(deps.open).not.toHaveBeenCalled()
  })

  // ⚠️ 这条钉的是 2026-10-21 用 e2e 挖出来的一个真 bug:符号单子是 `followAuto`,
  //    单子一弹出来就自动预览第一条,而那一趟 `reveal` 会 `editor.focus()` ——
  //    焦点当场离开单子的输入框,后面的 ↑↓ 和回车**全打进代码里**。单子看着开着、
  //    内容也对,就是不听键盘;e2e 里的症状是「按了 ↓ 之后高亮还停在第一条」。
  //    修法是让 `reveal` 收一个 `{ focus }`,预览那一趟传 false。
  //
  //    ★ 这一层(code-nav)能钉的只有**转发**:opts 必须原样递到 site.reveal。
  //      「预览传的是 false」在 App.tsx,「false 时真的不 focus」在 monaco-views ——
  //      三段各自有各自的量具,别指望这一条把三段都盖住。
  it('★ reveal 的 opts 原样转给 site.reveal —— 单子还开着的那一趟靠它不抢焦点', async () => {
    const revealFn = vi.fn()
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1', reveal: revealFn }))
    stubLsp({
      symbols: vi.fn().mockResolvedValue({
        symbols: [{ name: 'foo', kind: 12, line: 10, column: 3, serverId: 'ts', depth: 0 }],
        asked: ['ts'],
        problems: []
      } satisfies LspSymbolsResult)
    })
    let revealCb: Parameters<NonNullable<SymbolsDeps['list']>>[1] | undefined
    const list: NonNullable<SymbolsDeps['list']> = vi.fn((_symbols, reveal) => {
      revealCb = reveal
    })
    await gotoSymbol({ message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), list })

    revealCb!(10, 3, { focus: false })
    revealCb!(20, 1)

    // 分辨力:转发那一行写成 `site.reveal(l, c)`(把 opts 吞掉)的实现,第一条会读到
    // undefined —— 而"单子不抢焦点"这件事在界面上没有任何报错,只有键盘失灵。
    expect(revealFn).toHaveBeenNthCalledWith(1, 10, 3, { focus: false })
    expect(revealFn).toHaveBeenNthCalledWith(2, 20, 1, undefined)
  })

  it('site 给不出 reveal(测试替身)→ 退回 deps.open', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'a.ts', projectId: 'p1' })) // 没有 reveal
    stubLsp({
      symbols: vi.fn().mockResolvedValue({
        symbols: [{ name: 'foo', kind: 12, line: 10, column: 3, serverId: 'ts', depth: 0 }],
        asked: ['ts'],
        problems: []
      } satisfies LspSymbolsResult)
    })
    let revealCb: ((line: number, column: number) => void) | undefined
    const list: NonNullable<SymbolsDeps['list']> = vi.fn((_symbols, reveal) => {
      revealCb = reveal
    })
    const deps: SymbolsDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn(), list }

    await gotoSymbol(deps)
    revealCb!(10, 3)

    expect(deps.open).toHaveBeenCalledWith('a.ts', 10, 'p1')
  })
})

// ── I. gotoSymbol 不看光标,findReferences / gotoDefinition 要看 ───────────────

describe('gotoSymbol 不看光标', () => {
  it('position() 回 null 的 site 上,gotoSymbol 仍然正常发请求', async () => {
    registerCodeNavSite(() => site({ focused: () => true, position: () => null }))
    const symbolsMock = vi.fn().mockResolvedValue({ symbols: [], asked: [], problems: [] } satisfies LspSymbolsResult)
    stubLsp({ symbols: symbolsMock })
    const deps: SymbolsDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

    const result = await gotoSymbol(deps)

    // 分辨力:断言"发了请求",不是"没报错" —— 把 prelude('symbols', deps, false) 的
    // false 改成 true 之后,gotoSymbol 会在这种 site 上提前 return 'nowhere',
    // symbolsMock 一次都不会被调用,这条就会变红。
    expect(symbolsMock).toHaveBeenCalledTimes(1)
    expect(result).not.toBe('nowhere')
  })

  it('同样的 site(position() 回 null)上,findReferences 要回 nowhere 且不发请求', async () => {
    registerCodeNavSite(() => site({ focused: () => true, position: () => null }))
    const referencesMock = vi.fn()
    stubLsp({ references: referencesMock })
    const deps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

    const result = await findReferences(deps)

    expect(result).toBe('nowhere')
    expect(referencesMock).not.toHaveBeenCalled()
    expect(deps.message).toHaveBeenCalledWith('编辑器里还没有光标 —— 先在要查的符号上点一下')
  })

  it('同样的 site 上,gotoDefinition 也要回 nowhere 且不发请求(对照组)', async () => {
    registerCodeNavSite(() => site({ focused: () => true, position: () => null }))
    const definitionMock = vi.fn()
    stubLsp({ definition: definitionMock })
    const deps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

    const result = await gotoDefinition(deps)

    expect(result).toBe('nowhere')
    expect(definitionMock).not.toHaveBeenCalled()
  })
})

// ── J. 空结果的那句话每条路都不同 ──────────────────────────────────────────────

describe('explainAsked 落地到三条路 —— 空结果的话各不相同', () => {
  it('definition 空 → "这里没有定义";references 空 → "没有谁用到它";symbols 空 → "这份文件里没有符号";三句两两不同', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubLsp({
      definition: vi.fn().mockResolvedValue({ locations: [], asked: ['ts'], problems: [] } satisfies LspDefinitionResult)
    })
    const defDeps: GotoDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }
    await gotoDefinition(defDeps)

    __resetCodeNavSites()
    registerCodeNavSite(() => site({ focused: () => true }))
    stubLsp({
      references: vi.fn().mockResolvedValue({ references: [], asked: ['ts'], problems: [] } satisfies LspReferencesResult)
    })
    const refDeps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }
    await findReferences(refDeps)

    __resetCodeNavSites()
    registerCodeNavSite(() => site({ focused: () => true }))
    stubLsp({
      symbols: vi.fn().mockResolvedValue({ symbols: [], asked: ['ts'], problems: [] } satisfies LspSymbolsResult)
    })
    const symDeps: SymbolsDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }
    await gotoSymbol(symDeps)

    expect(defDeps.message).toHaveBeenCalledWith('这里没有定义')
    expect(refDeps.message).toHaveBeenCalledWith('没有谁用到它')
    expect(symDeps.message).toHaveBeenCalledWith('这份文件里没有符号')
    // 分辨力:把 explainAsked 三处调用点的 `empty` 都改成同一句(比如"没有结果")之后,
    // 上面三条 toHaveBeenCalledWith 会先变红;这条 Set 断言是双保险,防止三句话
    // 恰好被改成了另一种三者仍不同但错位的组合。
    const words = [
      (defDeps.message as ReturnType<typeof vi.fn>).mock.calls[0]![0],
      (refDeps.message as ReturnType<typeof vi.fn>).mock.calls[0]![0],
      (symDeps.message as ReturnType<typeof vi.fn>).mock.calls[0]![0]
    ]
    expect(new Set(words).size).toBe(3)
  })
})

// ── K. KEY_HINT 进了 needs-opt-in 的提示文案 ───────────────────────────────────

describe('needs-opt-in 的提示带的是用户刚才按的那一记键', () => {
  it('按 ⌥⇧/ 时提示里说的是 ⌥⇧/,不是 ⌥.', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubLsp({
      references: vi.fn().mockResolvedValue({
        references: [],
        asked: ['ts'],
        problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
      } satisfies LspReferencesResult)
    })
    const deps: ReferencesDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

    await findReferences(deps)

    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string
    expect(msg).toContain('⌥⇧/')
    expect(msg).not.toContain('⌥.')
  })

  it('按 ⌥M j s 时提示里说的是 ⌥M j s,不是 ⌥.', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubLsp({
      symbols: vi.fn().mockResolvedValue({
        symbols: [],
        asked: ['ts'],
        problems: [{ kind: 'needs-opt-in', serverId: 'ts', serverName: 'TypeScript' }]
      } satisfies LspSymbolsResult)
    })
    const deps: SymbolsDeps = { message: vi.fn(), pushJump: vi.fn(), open: vi.fn() }

    await gotoSymbol(deps)

    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string
    expect(msg).toContain('⌥M j s')
    expect(msg).not.toContain('⌥.')
  })
})

// ── L. renameSymbol —— ⌥⇧R ──────────────────────────────────────────────────
//
// 五步:prepareRename → ask(新名字) → rename → confirm(可选) → 两条落盘路。
// 每一步都可能半路停下,而且理由各不相同 —— 下面按步骤分组,每组钉的是
// "停在这儿" vs "继续往下走"的那条分界线,不是"流程跑完了"。

function prepRes(over: Partial<LspPrepareRenameResult> = {}): LspPrepareRenameResult {
  return { range: null, placeholder: null, canRename: true, by: null, asked: ['ts'], problems: [], ...over }
}

function renRes(over: Partial<LspRenameResult> = {}): LspRenameResult {
  return { edits: [], by: 'ts', refusedFileOps: 0, refusedOutside: 0, asked: ['ts'], problems: [], ...over }
}

function edit(over: Partial<LspTextEdit> = {}): LspTextEdit {
  return { path: 'src/a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar', ...over }
}

function applyRes(over: Partial<LspApplyRenameResult> = {}): LspApplyRenameResult {
  return { ok: true, written: [], conflicts: [], failed: [], ...over }
}

/** 铺好一个最小能走到底的三件套(prepare 能改、ask 给新名、rename 回一条编辑)。 */
function stubHappyRename(overrides: {
  prepare?: Partial<LspPrepareRenameResult>
  rename?: Partial<LspRenameResult>
} = {}): void {
  stubLsp({
    prepareRename: vi.fn().mockResolvedValue(prepRes(overrides.prepare)),
    rename: vi.fn().mockResolvedValue(renRes({ edits: [edit()], ...overrides.rename })),
    applyRename: vi.fn().mockResolvedValue(applyRes({ written: ['src/a.ts'] }))
  })
}

describe('renameSymbol —— ① canRename:false 是唯一真正的"停"', () => {
  it('canRename:false → 不问新名字(ask 不被调)、不调 rename,message 说"改不了名字"', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    const renameMock = vi.fn()
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ canRename: false })),
      rename: renameMock
    })
    const ask = vi.fn()
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask }

    const result = await renameSymbol(deps)

    expect(result).toBe('said')
    expect(deps.message).toHaveBeenCalledWith('这儿改不了名字 —— 把光标放到要改的那个符号上')
    // 分辨力:把这条判断换成"问过的 server 都没说能改"(误读 asked/problems)会让下面
    // 的"没问到任何 server"用例(asked 空、problems 空)也走到这一支,而这里专门钉
    // "ask 一次都不被调" —— 继续走的实现会让 ask 被调一次,这条立刻能抓到。
    expect(ask).not.toHaveBeenCalled()
    expect(renameMock).not.toHaveBeenCalled()
  })
})

describe('renameSymbol —— ① "没问到任何 server" 不是停下来的理由(prepareRename 是独立能力)', () => {
  it('asked 空 + problems 非空(真被闸拦下)→ 停,说那条 problem 的话,不调 ask', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    const ask = vi.fn()
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(
        prepRes({ asked: [], problems: [{ kind: 'globally-disabled' }] })
      )
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask }

    const result = await renameSymbol(deps)

    expect(result).toBe('said')
    expect(ask).not.toHaveBeenCalled()
    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string
    expect(msg).toContain('语言服务总开关是关着的')
  })

  it('对照组:asked 空 + problems 也空(server 只是没有 prepareProvider)→ 继续往下问新名字', async () => {
    registerCodeNavSite(() => site({ focused: () => true }))
    stubHappyRename({ prepare: { asked: [], problems: [] } })
    const ask = vi.fn().mockResolvedValue(null) // 随便取消,只看它有没有被调到
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask }

    const result = await renameSymbol(deps)

    // 分辨力:这组和上一组唯一的差别是 problems 是不是空。如果实现只看 `asked.length===0`
    // 就收工(漏掉"还要同时有 problems"这个条件),这里 ask 不会被调、result 会是
    // 'said',而不是 'cancelled' —— 那正是文件头注释里说的"整条路永远不通"的那个 bug。
    expect(ask).toHaveBeenCalledTimes(1)
    expect(result).toBe('cancelled')
  })
})

describe('renameSymbol —— ② 预填三档回退(placeholder → range 切一刀 → 光标底下的词)', () => {
  it('server 给了 placeholder → initial 用它,不切 buffer', async () => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    const ask = vi.fn().mockResolvedValue(null)
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(
        prepRes({ placeholder: 'r#type', range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 } })
      )
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask }

    await renameSymbol(deps)

    // 分辨力:range 切出来的会是 'foo'(5~7 列),如果实现忽略 placeholder 优先用
    // range,这里的 initial 会是 'foo' 而不是 'r#type'。
    expect(ask).toHaveBeenCalledWith({ title: '改成什么名字', initial: 'r#type' })
  })

  it('没有 placeholder,但有 range → 从 buffer 按 range 切一刀', async () => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    const ask = vi.fn().mockResolvedValue(null)
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(
        prepRes({ placeholder: null, range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 } })
      )
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask }

    await renameSymbol(deps)

    expect(ask).toHaveBeenCalledWith({ title: '改成什么名字', initial: 'foo' })
  })

  it('placeholder 和 range 都没有 → 退到光标底下的词(wordAt)', async () => {
    registerCodeNavSite(
      () => site({ focused: () => true, text: () => 'let foo = 1', position: () => ({ line: 1, column: 6 }) })
    )
    const ask = vi.fn().mockResolvedValue(null)
    stubLsp({ prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: null, range: null })) })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask }

    await renameSymbol(deps)

    // 光标在第 6 列(f-o-o 中间),wordAt 应该切出整个 'foo'。
    expect(ask).toHaveBeenCalledWith({ title: '改成什么名字', initial: 'foo' })
  })
})

describe('renameSymbol —— ② 取消语义:null / 空串 / 和 initial 相同,都是"什么都别做"', () => {
  it.each([
    ['null(按 esc)', null],
    ['空串', ''],
    ['和 initial 一模一样', 'foo']
  ])('ask 回 %s → cancelled,不调 rename,也不调 message', async (_label, returned) => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    const renameMock = vi.fn()
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: renameMock
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue(returned) }

    const result = await renameSymbol(deps)

    expect(result).toBe('cancelled')
    // 分辨力:三种取消各不相同的实现路径(=== null、=== ''、=== initial)——
    // 只测其中一种测不出另外两种被漏掉的 `||` 分支。这里用同一个 initial('foo')
    // 把三种触发条件都走一遍。
    expect(renameMock).not.toHaveBeenCalled()
    expect(deps.message).not.toHaveBeenCalled()
  })

  it('对照组:ask 回一个和 initial 不同、非空、非 null 的新名字 → 继续往下调 rename', async () => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    stubHappyRename({ prepare: { placeholder: 'foo' } })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    await renameSymbol(deps)

    expect(window.api.lsp.rename).toHaveBeenCalledTimes(1)
  })
})

describe('renameSymbol —— ③ rename 回空 edits —— "这个符号没有可改的地方",不是失败', () => {
  it('edits 为空 → message 说"没有可改的地方",不调 confirm,不调 applyRename', async () => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    const applyRenameMock = vi.fn()
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [] })),
      applyRename: applyRenameMock
    })
    const confirm = vi.fn()
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar'), confirm }

    const result = await renameSymbol(deps)

    expect(result).toBe('said')
    expect(deps.message).toHaveBeenCalledWith('这个符号没有可改的地方')
    expect(confirm).not.toHaveBeenCalled()
    expect(applyRenameMock).not.toHaveBeenCalled()
  })
})

describe('renameSymbol —— ④ confirm 的三种给法', () => {
  it('没给 confirm → 直接落盘,applyRename 照样被调', async () => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    stubHappyRename({ prepare: { placeholder: 'foo' } })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }
    // 没有 confirm 字段

    const result = await renameSymbol(deps)

    expect(result).toBe('renamed')
    expect(window.api.lsp.applyRename).toHaveBeenCalledTimes(1)
  })

  it('confirm 回 false(反悔)→ cancelled,applyRename 一次都不调', async () => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    const applyRenameMock = vi.fn()
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [edit()] })),
      applyRename: applyRenameMock
    })
    const confirm = vi.fn().mockResolvedValue(false)
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar'), confirm }

    const result = await renameSymbol(deps)

    expect(result).toBe('cancelled')
    expect(applyRenameMock).not.toHaveBeenCalled()
  })

  it('confirm 回 true → 继续落盘,applyRename 被调', async () => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    stubHappyRename({ prepare: { placeholder: 'foo' } })
    const confirm = vi.fn().mockResolvedValue(true)
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar'), confirm }

    const result = await renameSymbol(deps)

    expect(result).toBe('renamed')
    expect(window.api.lsp.applyRename).toHaveBeenCalledTimes(1)
  })

  it('confirm 收到的 info.by 就是 rename 结果里的 by,newName 就是用户刚打的那个', async () => {
    registerCodeNavSite(() => site({ focused: () => true, text: () => 'let foo = 1' }))
    stubHappyRename({ prepare: { placeholder: 'foo' }, rename: { by: 'rust-analyzer' } })
    let seenInfo: { by: string | null; newName: string } | undefined
    const confirm = vi.fn((_edits, info) => {
      seenInfo = info
      return Promise.resolve(true)
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar'), confirm }

    await renameSymbol(deps)

    expect(seenInfo?.by).toBe('rust-analyzer')
    expect(seenInfo?.newName).toBe('bar')
  })

  describe('confirm.info.isOpen / info.preview', () => {
    it('isOpen(path) 对"此刻开着的文件"回 true,对没开的回 false —— 查的是 sites 表,不是猜', async () => {
      registerCodeNavSite(() => site({ focused: () => true, path: 'src/open.ts', projectId: 'p1' }))
      stubLsp({
        prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
        rename: vi.fn().mockResolvedValue(renRes({ edits: [edit({ path: 'src/open.ts' })] })),
        applyRename: vi.fn().mockResolvedValue(applyRes({ written: ['src/open.ts'] }))
      })
      let seenIsOpen: ((path: string) => boolean) | undefined
      const confirm = vi.fn((_edits, info) => {
        seenIsOpen = info.isOpen
        return Promise.resolve(true)
      })
      const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar'), confirm }

      await renameSymbol(deps)

      expect(seenIsOpen!('src/open.ts')).toBe(true)
      expect(seenIsOpen!('src/not-open.ts')).toBe(false)
    })

    it('preview(当前文件, l, c) → 就地 site.reveal,不调 deps.open(重开会吞脏 buffer)', async () => {
      const revealFn = vi.fn()
      registerCodeNavSite(
        () => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1', reveal: revealFn })
      )
      stubHappyRename({ prepare: { placeholder: 'foo' } })
      let seenPreview: ((path: string, l: number, c: number) => void) | undefined
      const confirm = vi.fn((_edits, info) => {
        seenPreview = info.preview
        return Promise.resolve(true)
      })
      const openMock = vi.fn()
      const deps: RenameDeps = { message: vi.fn(), open: openMock, ask: vi.fn().mockResolvedValue('bar'), confirm }

      await renameSymbol(deps)
      seenPreview!('src/a.ts', 3, 2)

      // 分辨力:focus 必须是 false —— 预览不该抢编辑器焦点(单子还开着要接着听键盘,
      // 理由同 gotoSymbol 的 reveal opts 那条)。
      expect(revealFn).toHaveBeenCalledWith(3, 2, { focus: false })
      expect(openMock).not.toHaveBeenCalled()
    })

    it('preview(别的文件, l, c) → 调 deps.open,不是 site.reveal', async () => {
      const revealFn = vi.fn()
      registerCodeNavSite(
        () => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1', reveal: revealFn })
      )
      stubHappyRename({ prepare: { placeholder: 'foo' } })
      let seenPreview: ((path: string, l: number, c: number) => void) | undefined
      const confirm = vi.fn((_edits, info) => {
        seenPreview = info.preview
        return Promise.resolve(true)
      })
      const openMock = vi.fn()
      const deps: RenameDeps = { message: vi.fn(), open: openMock, ask: vi.fn().mockResolvedValue('bar'), confirm }

      await renameSymbol(deps)
      seenPreview!('src/other.ts', 9, 1)

      expect(openMock).toHaveBeenCalledWith('src/other.ts', 9, 'p1')
      expect(revealFn).not.toHaveBeenCalled()
    })
  })
})

describe('renameSymbol —— ⑤ 两条落盘路:开着的走 applyEdits,没开的走磁盘', () => {
  it('这份文件此刻没开(sitesFor 查不到)→ 不调 site.applyEdits,走 window.api.lsp.applyRename', async () => {
    // 唯一的 site 对的是 b.ts,改动落在 a.ts —— sitesFor('src/a.ts', ...) 查不到任何 site。
    registerCodeNavSite(() => site({ focused: () => true, path: 'src/b.ts', projectId: 'p1' }))
    const applyRenameMock = vi.fn().mockResolvedValue(applyRes({ written: ['src/a.ts'] }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [edit({ path: 'src/a.ts' })] })),
      applyRename: applyRenameMock
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    const result = await renameSymbol(deps)

    expect(result).toBe('renamed')
    expect(applyRenameMock).toHaveBeenCalledWith({ projectId: 'p1', edits: [edit({ path: 'src/a.ts' })] })
  })

  it('这份文件此刻开着、site 给得出 applyEdits → 调它,window.api.lsp.applyRename 一次都不调', async () => {
    const applyEditsFn = vi.fn().mockReturnValue(true)
    registerCodeNavSite(
      () => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1', applyEdits: applyEditsFn })
    )
    const applyRenameMock = vi.fn()
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [edit({ path: 'src/a.ts' })] })),
      applyRename: applyRenameMock
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    const result = await renameSymbol(deps)

    expect(result).toBe('renamed')
    expect(applyEditsFn).toHaveBeenCalledWith([edit({ path: 'src/a.ts' })])
    expect(applyRenameMock).not.toHaveBeenCalled()
  })

  it('同一份文件开在两块编辑器里(「代码」tab + 右侧标签条各一块)→ 两块的 applyEdits 都要被调', async () => {
    const applyA = vi.fn().mockReturnValue(true)
    const applyB = vi.fn().mockReturnValue(true)
    registerCodeNavSite(
      () => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1', applyEdits: applyA })
    )
    registerCodeNavSite(() => site({ focused: () => false, path: 'src/a.ts', projectId: 'p1', applyEdits: applyB }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [edit({ path: 'src/a.ts' })] })),
      applyRename: vi.fn()
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    const result = await renameSymbol(deps)

    // 分辨力:如果实现在"两块里有一块成功"就收工(比如 .find 而不是全量 .map),
    // 另一块的 applyEdits 不会被调 —— 那块的 buffer 里还留着旧名字,表现正是
    // "谁后保存谁赢,用户看到自己刚改好的名字又变回去了"(见产品代码里这条的注释)。
    expect(result).toBe('renamed')
    expect(applyA).toHaveBeenCalledTimes(1)
    expect(applyB).toHaveBeenCalledTimes(1)
  })

  it('开着的那块 applyEdits 回 false(给不出改法)→ 退回磁盘那条路', async () => {
    const applyEditsFn = vi.fn().mockReturnValue(false)
    registerCodeNavSite(
      () => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1', applyEdits: applyEditsFn })
    )
    const applyRenameMock = vi.fn().mockResolvedValue(applyRes({ written: ['src/a.ts'] }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [edit({ path: 'src/a.ts' })] })),
      applyRename: applyRenameMock
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    const result = await renameSymbol(deps)

    expect(result).toBe('renamed')
    // 分辨力:applyEdits 回 false 之后,如果实现当它成功了(忽略返回值),
    // window.api.lsp.applyRename 不会被调 —— 这条专门钉"失败了要退回磁盘路"。
    expect(applyRenameMock).toHaveBeenCalledWith({ projectId: 'p1', edits: [edit({ path: 'src/a.ts' })] })
  })

  it('site 给不出 applyEdits(测试替身)→ 直接走磁盘,不报错', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1' })) // 没有 applyEdits
    const applyRenameMock = vi.fn().mockResolvedValue(applyRes({ written: ['src/a.ts'] }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [edit({ path: 'src/a.ts' })] })),
      applyRename: applyRenameMock
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    const result = await renameSymbol(deps)

    expect(result).toBe('renamed')
    expect(applyRenameMock).toHaveBeenCalledWith({ projectId: 'p1', edits: [edit({ path: 'src/a.ts' })] })
  })
})

describe('renameSymbol —— refusedFileOps / refusedOutside 非 0 时必须出现在回显里', () => {
  it('refusedFileOps > 0 → message 里带着那个数字和"手工改"', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(
        renRes({ edits: [edit({ path: 'src/a.ts' })], refusedFileOps: 2, by: 'jdtls' })
      ),
      applyRename: vi.fn().mockResolvedValue(applyRes({ written: ['src/a.ts'] }))
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    await renameSymbol(deps)

    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string
    expect(msg).toContain('2')
    expect(msg).toContain('手工改')
  })

  it('refusedOutside > 0 → message 里带着那个数字和"项目外"', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(
        renRes({ edits: [edit({ path: 'src/a.ts' })], refusedOutside: 3 })
      ),
      applyRename: vi.fn().mockResolvedValue(applyRes({ written: ['src/a.ts'] }))
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    await renameSymbol(deps)

    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string
    expect(msg).toContain('3')
    expect(msg).toContain('项目外')
  })

  it('对照组:两者都是 0 → message 里不出现"手工改"也不出现"项目外"', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1' }))
    stubHappyRename({ prepare: { placeholder: 'foo' } })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    await renameSymbol(deps)

    const calls = (deps.message as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as string)
    expect(calls.every((m) => !m.includes('手工改') && !m.includes('项目外'))).toBe(true)
  })

  it('conflicts 非空 → message 里说"被改过"和冲突的文件名,和 failed 是不同的话', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [edit({ path: 'src/a.ts' })] })),
      applyRename: vi.fn().mockResolvedValue(applyRes({ written: [], conflicts: ['src/a.ts'] }))
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    const result = await renameSymbol(deps)

    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string
    expect(msg).toContain('被改过')
    expect(msg).toContain('src/a.ts')
    expect(msg).not.toContain('写不进去')
    // 冲突但没写成功 → written 是 0,这一条的返回值该是 'said' 不是 'renamed'。
    expect(result).toBe('said')
  })

  it('failed 非空 → message 里说"写不进去",和 conflicts 是不同的话', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(renRes({ edits: [edit({ path: 'src/a.ts' })] })),
      applyRename: vi.fn().mockResolvedValue(applyRes({ written: [], failed: ['src/a.ts'] }))
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    const result = await renameSymbol(deps)

    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string
    expect(msg).toContain('写不进去')
    expect(msg).not.toContain('被改过')
    expect(result).toBe('said')
  })
})

describe('renameSymbol —— 返回值语义:written > 0 就是 renamed,哪怕没全成', () => {
  it('两处改动,一处写成功一处 failed → written > 0 → 返回 renamed,同时 message 里仍然报 failed 那一处', async () => {
    registerCodeNavSite(() => site({ focused: () => true, path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      prepareRename: vi.fn().mockResolvedValue(prepRes({ placeholder: 'foo' })),
      rename: vi.fn().mockResolvedValue(
        renRes({ edits: [edit({ path: 'src/a.ts' }), edit({ path: 'src/b.ts' })] })
      ),
      applyRename: vi.fn().mockResolvedValue(applyRes({ written: ['src/a.ts'], failed: ['src/b.ts'] }))
    })
    const deps: RenameDeps = { message: vi.fn(), open: vi.fn(), ask: vi.fn().mockResolvedValue('bar') }

    const result = await renameSymbol(deps)

    expect(result).toBe('renamed')
    const msg = (deps.message as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string
    expect(msg).toContain('写不进去')
  })
})
