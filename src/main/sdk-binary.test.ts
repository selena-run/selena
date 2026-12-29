import { describe, it, expect, vi } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

vi.mock('electron', () => ({ app: { getAppPath: () => ROOT } }))

const { nativePkgCandidates, claudeCodeExecutable, resetClaudeCodeExecutableCache } = await import('./sdk-binary')

describe('原生 claude 二进制的定位', () => {
  it('glibc 机器先试非 musl 变体,musl 机器反过来', () => {
    const glibc = nativePkgCandidates({ platform: 'linux', arch: 'x64', musl: false })
    expect(glibc[0]).toBe('@anthropic-ai/claude-agent-sdk-linux-x64')
    expect(glibc[1]).toBe('@anthropic-ai/claude-agent-sdk-linux-x64-musl')
    const musl = nativePkgCandidates({ platform: 'linux', arch: 'x64', musl: true })
    expect(musl[0]).toBe('@anthropic-ai/claude-agent-sdk-linux-x64-musl')
    expect(musl[1]).toBe('@anthropic-ai/claude-agent-sdk-linux-x64')
  })

  // 顺序不是摆设:两个变体在开发机上是同时装着的(npm 没按 libc 过滤 optionalDependencies),
  // 挑错了会 spawn 一个跑不起来的二进制。
  it('非 Linux 只有一个候选(没有 musl 这回事)', () => {
    expect(nativePkgCandidates({ platform: 'darwin', arch: 'arm64', musl: false })).toEqual([
      '@anthropic-ai/claude-agent-sdk-darwin-arm64'
    ])
  })

  it('解析出来的要么是 undefined,要么是盘上真实存在的那个文件', () => {
    resetClaudeCodeExecutableCache()
    const p = claudeCodeExecutable()
    if (p === undefined) return // 这台机器没装对应平台的可选依赖 —— SDK 自己兜底,不算红
    expect(existsSync(p)).toBe(true)
    expect(path.basename(p)).toMatch(/^claude(\.exe)?$/)
  })

  it('只算一次(算它一次要读 /proc/self/maps + 走模块解析,不该每个 query 都来一遍)', () => {
    resetClaudeCodeExecutableCache()
    const a = claudeCodeExecutable()
    const b = claudeCodeExecutable()
    expect(b).toBe(a)
  })
})

// ── 扫源码的闸 ────────────────────────────────────────────────────────────────
//
// 漏传 `pathToClaudeCodeExecutable` 不会报错、不会红,只会让**那一条路径**每次 `query()` 都
// 白冻 1.7~3.6 秒(SDK 用 `process.report.getReport()` 分辨 glibc/musl,见 sdk-binary.ts 文件头)。
// 这种"只会变慢、不会变错"的回归没人会发现,所以只能拿一条静态扫描钉住。

/** 把注释抹成等长空白 —— 长度不变,报出来的行号才还是源文件里的行号。 */
function blankComments(src: string): string {
  const blank = (s: string): string => s.replace(/[^\n]/g, ' ')
  return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[^:])\/\/.*$/gm, (m, p1: string) => p1 + blank(m.slice(p1.length)))
}

/** 从 `from` 处那个 `{` 开始,返回配平到对应 `}` 为止的这一段(含两端)。 */
function balanced(src: string, from: number): string {
  let depth = 0
  for (let i = from; i < src.length; i++) {
    const c = src[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return src.slice(from, i + 1)
    }
  }
  return src.slice(from)
}

function mainSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) mainSources(p, out)
    else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** 合格 = 这一段里自己写了路径,或者展开了 `sdkEnvOptions()`(它内部带)。 */
const OK = /pathToClaudeCodeExecutable|sdkEnvOptions\(/

/**
 * `query({ prompt, options })` 这种把选项收在一个变量里的写法很常见,所以往回追**一跳**:
 * 块里出现的每个裸标识符,去同一份文件里找 `const <它> … = {`,再验那一段。只追一跳是刻意的
 * —— 再深就得写个真解析器了,而漏判的代价只是"这条闸没拦住",不是误报。
 */
function satisfied(src: string, block: string, ok: RegExp = OK): boolean {
  return withOneHop(src, block).some((b) => ok.test(b))
}

/** 这一段本身 + 它里面每个裸标识符往回追一跳找到的 `const <它> = { … }`(见 {@link satisfied})。 */
function withOneHop(src: string, block: string): string[] {
  const out = [block]
  for (const id of new Set(block.match(/\b[A-Za-z_$][\w$]*\b/g) ?? [])) {
    const decl = new RegExp(`\\b(?:const|let|var)\\s+${id}\\b[^=]*=\\s*\\{`).exec(src)
    if (decl) out.push(balanced(src, decl.index + decl[0].length - 1))
  }
  return out
}

describe('每个 query() 都带上了二进制路径', () => {
  it('src/main 里没有漏网的 query() 调用点', () => {
    const missing: string[] = []
    let seen = 0
    for (const file of mainSources(path.join(ROOT, 'src/main'))) {
      // `harness/node/**` 是**在 VM 里跑的那一半**(远程引擎的执行节点),那是个裸 node 进程:
      // 同一句 `getReport()` 实测 4.7ms,不是这里要治的病。
      if (file.includes(path.join('harness', 'node'))) continue
      const src = blankComments(readFileSync(file, 'utf8'))
      for (const m of src.matchAll(/\bquery\(\{/g)) {
        seen++
        if (satisfied(src, balanced(src, m.index + 'query('.length))) continue
        missing.push(`${path.relative(ROOT, file)}:${src.slice(0, m.index).split('\n').length}`)
      }
    }
    expect(seen).toBeGreaterThan(0) // 正则失配时别装作全绿
    expect(missing).toEqual([])
  })
})

// ── MCP 定义不上命令行 ────────────────────────────────────────────────────────
//
// SDK 默认 `mcpServersDelivery: 'argv'`:外部 MCP server 整份塞进 `--mcp-config`,`buildMcpServers`
// 解出来的密钥(env/headers)就在子进程命令行上,同机任何用户 `ps` 都读得到。漏一处不会报错、
// 不会红、功能完全正常 —— 又是只能拿静态扫描钉住的那一类。理由与实测见 model-config.ts 的
// `sdkEnvOptions` 文档。

describe('带 mcpServers 的 query() 都走 initialize', () => {
  it('sdkEnvOptions() 自己带着 mcpServersDelivery: initialize(下一条闸认它,它就得真带)', () => {
    const src = blankComments(readFileSync(path.join(ROOT, 'src/main/model-config.ts'), 'utf8'))
    const at = src.indexOf('export function sdkEnvOptions(')
    expect(at).toBeGreaterThanOrEqual(0)
    // 跳过参数表里那个 `= {}` 默认值,从返回类型之后的函数体 `{` 开始配平。
    const body = balanced(src, src.indexOf('{', src.indexOf('>', at) + 1))
    expect(body).toMatch(/mcpServersDelivery:\s*'initialize'/)
  })

  it('src/main(含 harness/node)里每个传了 mcpServers 的 query() 都声明了 initialize', () => {
    const DELIVERY = /mcpServersDelivery:\s*'initialize'|sdkEnvOptions\(/
    const missing: string[] = []
    let withMcp = 0
    for (const file of mainSources(path.join(ROOT, 'src/main'))) {
      const src = blankComments(readFileSync(file, 'utf8'))
      for (const m of src.matchAll(/\bquery\(\{/g)) {
        const parts = withOneHop(src, balanced(src, m.index + 'query('.length))
        if (!parts.some((b) => /\bmcpServers\s*:/.test(b))) continue
        withMcp++
        if (parts.some((b) => DELIVERY.test(b))) continue
        missing.push(`${path.relative(ROOT, file)}:${src.slice(0, m.index).split('\n').length}`)
      }
    }
    // 会话 / 能力探测 / 秘书 / 节点 driver 至少这四处;数不到说明正则或追溯失配了,别装作全绿。
    expect(withMcp).toBeGreaterThanOrEqual(4)
    expect(missing).toEqual([])
  })
})

// ── 内联 settings 也不上命令行 ──────────────────────────────────────────────────
//
// 0.3.345 起 `settingsDelivery` 不设置即 deprecated,将来默认就换成 'initialize'。显式写上,
// 换默认值那天行为才不会悄悄变。理由见 model-config.ts 的 `sdkEnvOptions` 文档。

describe('带内联 settings 的 query() 都走 initialize', () => {
  it('sdkEnvOptions() 自己带着 settingsDelivery: initialize', () => {
    const src = blankComments(readFileSync(path.join(ROOT, 'src/main/model-config.ts'), 'utf8'))
    const at = src.indexOf('export function sdkEnvOptions(')
    expect(at).toBeGreaterThanOrEqual(0)
    const body = balanced(src, src.indexOf('{', src.indexOf('>', at) + 1))
    expect(body).toMatch(/settingsDelivery:\s*'initialize'/)
  })

  it('src/main(含 harness/node)里每个传了 settings 的 query() 都声明了 initialize', () => {
    const DELIVERY = /settingsDelivery:\s*'initialize'|sdkEnvOptions\(/
    const missing: string[] = []
    let withSettings = 0
    for (const file of mainSources(path.join(ROOT, 'src/main'))) {
      const src = blankComments(readFileSync(file, 'utf8'))
      for (const m of src.matchAll(/\bquery\(\{/g)) {
        const parts = withOneHop(src, balanced(src, m.index + 'query('.length))
        if (!parts.some((b) => /(?<![\w.])settings\s*:/.test(b))) continue
        withSettings++
        if (parts.some((b) => DELIVERY.test(b))) continue
        missing.push(`${path.relative(ROOT, file)}:${src.slice(0, m.index).split('\n').length}`)
      }
    }
    // agent.ts 两处(能力探测 / 会话)+ 节点 driver;数不到说明正则或追溯失配了。
    expect(withSettings).toBeGreaterThanOrEqual(3)
    expect(missing).toEqual([])
  })
})
