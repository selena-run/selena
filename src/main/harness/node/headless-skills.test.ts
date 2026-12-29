// ─────────────────────────────────────────────────────────────────────────────
// P0′(设计文档 §3.P0′)——节点侧的**执行**证明:技能内容真的从
// `SessionConfig.skills`(清单)+ 进程级 blob 缓存(内容)装配成了 `Options.plugins` 指向的
// 临时目录 + `Options.skills:'all'`,而不只是字段里躺着没人读;越界相对路径(wire 入站
// UNTRUSTED)真的被拒绝;可执行位真的补上;`end()` 真的清理。
// ─────────────────────────────────────────────────────────────────────────────
//
// 打法照抄 headless-gateway-mcp.test.ts:mock 掉 SDK 的 `query`,扣下它收到的 options。
//
// ── A+B(2026-09-03)之后这个文件变了什么 ──────────────────────────────────────
// `plugin.files` 从 `{rel: 内容字符串}` 变成 `{rel: {sha,size,exec}}`,内容改由 `skills-blobs`
// 帧先送进 skill-blob-cache。所以每条用例都要先 `putSkillBlob` 再 `start()` —— 这个"先灌内容
// 再开会话"的顺序正是真实链路的顺序(见 remote-client 的 createSession)。
//
// 还有一条**行为变更**要在这儿钉住:任何一个文件装不上(越界 / 缺块 / 写失败),这一份 plugin
// **整个不挂**。之前是"只跳过那一个文件,其余照挂" —— 那正是 archify 装到 VM 里只剩 SKILL.md
// 的病根:模型照着说明去调一个不存在的脚本,失败得莫名其妙。少挂一个是明面上的缺失。

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { SessionConfig, WireSkillFile, WireSkillPlugin } from '../driver'
import { clearSkillBlobCache, putSkillBlob } from './skill-blob-cache'

const box = vi.hoisted(() => ({ options: null as unknown }))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...real,
    query: ({ options }: { options: unknown }) => {
      box.options = options
      return {
        [Symbol.asyncIterator]: async function* () {},
        interrupt: async () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        applyFlagSettings: async () => {},
        supportedModels: async () => []
      }
    }
  }
})

import { createHeadlessSession } from './headless-query-driver'

let CWD = ''
beforeAll(() => {
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-skills-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})

/** 收集这段会话发出的事件 —— 「整份没挂」那条 notice 是本轮新增的可见性,要断言它真的发了。 */
let events: Array<{ kind: string; level?: string; text?: string; detail?: string }> = []
/** 节点回给控制面的「这几块我没有」。 */
let missing: string[][] = []

const HANDLERS = {
  onEvent: (e: { kind: string; level?: string; text?: string; detail?: string }) => {
    events.push(e)
  },
  requestPermission: async () => ({ behavior: 'deny' as const }),
  requestAnswer: async () => ({ kind: 'cancel' as const }),
  onSkillsMissing: (shas: string[]) => {
    missing.push(shas)
  }
}

beforeEach(() => {
  events = []
  missing = []
  clearSkillBlobCache()
})
afterEach(() => {
  clearSkillBlobCache()
})

function start(config: Partial<SessionConfig> = {}) {
  box.options = null
  return createHeadlessSession({ cwd: CWD, runId: 'run-1', ...config }, HANDLERS as never)
}

/**
 * 把一段内容灌进 blob 缓存(模拟 `skills-blobs` 帧先到),返回它在清单里的那一格。
 * `exec:true` 时才写 exec 字段 —— 和 mcp.ts 那侧一致(缺席 = 否)。
 */
function blob(content: string | Buffer, exec = false): WireSkillFile {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  const sha = createHash('sha256').update(data).digest('hex')
  expect(putSkillBlob(sha, data.toString('base64'))).toBe(true)
  return { sha, size: data.length, ...(exec ? { exec: true } : {}) }
}

/** 只算 sha、**不**灌缓存 —— 用来造"清单里有、缓存里没有"的缺块场景。 */
function ghost(content: string): WireSkillFile {
  const data = Buffer.from(content, 'utf8')
  return { sha: createHash('sha256').update(data).digest('hex'), size: data.length }
}

function demoPlugin(): WireSkillPlugin {
  return {
    name: 'selena-skills',
    files: {
      '.claude-plugin/plugin.json': blob('{"name":"selena-skills"}'),
      'skills/demo/SKILL.md': blob('---\nname: demo\n---\n\n正文')
    }
  }
}

function pluginsOf(opts: Options): Array<{ type: string; path: string; skipMcpDiscovery: boolean }> {
  return (opts.plugins ?? []) as Array<{ type: string; path: string; skipMcpDiscovery: boolean }>
}

/** 「整份没挂」那条 notice(延到下一个 tick 才发,见 headless-query-driver 里那段 ⚠️)。 */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('节点侧的技能 plugin(P0′,设计文档 §3.P0′)', () => {
  it('config.skills + blob 缓存 → 落成临时目录,指给 Options.plugins + Options.skills:"all"', () => {
    const s = start({ skills: [demoPlugin()] })
    const opts = box.options as Options
    expect(opts.skills).toBe('all')
    const plugins = pluginsOf(opts)
    expect(plugins).toHaveLength(1)
    expect(plugins[0].skipMcpDiscovery).toBe(true)
    const dir = plugins[0].path
    expect(readFileSync(join(dir, 'skills/demo/SKILL.md'), 'utf8')).toContain('正文')
    expect(readFileSync(join(dir, '.claude-plugin/plugin.json'), 'utf8')).toContain('selena-skills')
    s.end()
  })

  it('没有 config.skills → plugins/skills 两个键都不出现(逐字节等于 P0′ 之前)', () => {
    const s = start({})
    const opts = box.options as Options
    expect(opts.plugins).toBeUndefined()
    expect(opts.skills).toBeUndefined()
    s.end()
  })

  it('★ end() 之后临时目录被清掉 —— 技能内容不落 VM 常驻盘(§6 第 4 条拍板)', () => {
    const s = start({ skills: [demoPlugin()] })
    const pluginDir = pluginsOf(box.options as Options)[0].path
    expect(existsSync(pluginDir)).toBe(true)
    s.end()
    expect(existsSync(pluginDir)).toBe(false)
  })

  it('★ 二进制内容逐字节还原(base64 往返不损),不再有 looksBinary 那道闸', () => {
    const bin = Buffer.from([0, 1, 2, 0xff, 0xfe, 0, 7])
    const s = start({
      skills: [
        {
          name: 'binny',
          files: { 'skills/b/SKILL.md': blob('---\nname: b\n---\n\n正文'), 'skills/b/icon.bin': blob(bin) }
        }
      ]
    })
    const dir = pluginsOf(box.options as Options)[0].path
    expect(readFileSync(join(dir, 'skills/b/icon.bin')).equals(bin)).toBe(true)
    s.end()
  })

  it('★ exec:true 的文件落地是 0755,不带的是 0644 —— archify 的 bin/*.mjs 就靠这一位', () => {
    const s = start({
      skills: [
        {
          name: 'execy',
          files: {
            'skills/e/SKILL.md': blob('---\nname: e\n---\n\n正文'),
            'skills/e/bin/run.mjs': blob('console.log(1)\n', true)
          }
        }
      ]
    })
    const dir = pluginsOf(box.options as Options)[0].path
    expect(statSync(join(dir, 'skills/e/bin/run.mjs')).mode & 0o777).toBe(0o755)
    expect(statSync(join(dir, 'skills/e/SKILL.md')).mode & 0o777).toBe(0o644)
    s.end()
  })

  it('★ 缓存里缺一块 → 这份 plugin 整个不挂(宁可不挂,也不挂个缺文件的)', async () => {
    const s = start({
      skills: [
        {
          name: 'holey',
          files: { 'skills/h/SKILL.md': blob('---\nname: h\n---\n\n正文'), 'skills/h/bin/run.mjs': ghost('缺的那块') }
        }
      ]
    })
    const opts = box.options as Options
    expect(opts.plugins).toBeUndefined()
    expect(opts.skills).toBeUndefined()
    await flush()
    // 可见性:对话里有一条说得清的 warn,详情里带上"为什么"。
    const notice = events.find((e) => e.kind === 'notice' && e.level === 'warn')
    expect(notice?.text).toContain('holey')
    expect(notice?.detail).toContain('缺')
    s.end()
  })

  it('★ 缺块的 sha 回给控制面(下一段会话据此补送)', async () => {
    const gone = ghost('缺的那块')
    const s = start({
      skills: [{ name: 'holey', files: { 'skills/h/SKILL.md': blob('x'), 'skills/h/b': gone } }]
    })
    await flush()
    expect(missing.flat()).toEqual([gone.sha])
    s.end()
  })

  it('★ 一份 plugin 缺块不连坐另一份 —— 好的那份照挂', async () => {
    const s = start({
      skills: [
        demoPlugin(),
        { name: 'holey', files: { 'skills/h/SKILL.md': ghost('没灌进缓存') } }
      ]
    })
    const plugins = pluginsOf(box.options as Options)
    expect(plugins).toHaveLength(1)
    expect(plugins[0].path.endsWith('selena-skills')).toBe(true)
    await flush()
    expect(missing.flat()).toHaveLength(1)
    s.end()
  })

  it('★ 越界相对路径(含 ..)→ 整份 plugin 不挂,而且那个文件确实没落地', async () => {
    const s = start({
      skills: [
        {
          name: 'evil',
          files: { '../escape.txt': blob('不该落地'), 'skills/ok/SKILL.md': blob('---\nname: ok\n---\n\n正常') }
        }
      ]
    })
    expect((box.options as Options).plugins).toBeUndefined()
    await flush()
    expect(events.find((e) => e.kind === 'notice' && e.level === 'warn')?.detail).toContain('越界')
    s.end()
  })

  it('★ 绝对路径的 key 也被拒(即便 join 之后其实仍落在 pluginRoot 内,照样按 UNTRUSTED 处理)', () => {
    const s = start({
      skills: [
        {
          name: 'evil2',
          files: { '/etc/passwd': blob('不该落地'), 'skills/ok/SKILL.md': blob('---\nname: ok\n---\n\n正常') }
        }
      ]
    })
    expect((box.options as Options).plugins).toBeUndefined()
    s.end()
  })

  it('一个文件都没有的 plugin → 不纳入', () => {
    const s = start({ skills: [{ name: 'empty', files: {} }] })
    const opts = box.options as Options
    expect(opts.plugins).toBeUndefined()
    expect(opts.skills).toBeUndefined()
    s.end()
  })

  it('多个 plugin 各自落自己的子目录,互不覆盖', () => {
    const s = start({
      skills: [
        demoPlugin(),
        { name: 'selena-learned', files: { 'skills/foo/SKILL.md': blob('---\nname: foo\n---\n\n第二个') } }
      ]
    })
    const plugins = pluginsOf(box.options as Options)
    expect(plugins).toHaveLength(2)
    expect(readFileSync(join(plugins[0].path, 'skills/demo/SKILL.md'), 'utf8')).toContain('正文')
    expect(readFileSync(join(plugins[1].path, 'skills/foo/SKILL.md'), 'utf8')).toContain('第二个')
    s.end()
  })

  it('★ 两个 plugin 引用同一块内容(同 sha)→ 各自都拿得到,缓存只存一份', () => {
    const shared = blob('两边共用的内容')
    const s = start({
      skills: [
        { name: 'a', files: { 'skills/x/SKILL.md': shared } },
        { name: 'b', files: { 'skills/y/SKILL.md': shared } }
      ]
    })
    const plugins = pluginsOf(box.options as Options)
    expect(plugins).toHaveLength(2)
    expect(readFileSync(join(plugins[0].path, 'skills/x/SKILL.md'), 'utf8')).toBe('两边共用的内容')
    expect(readFileSync(join(plugins[1].path, 'skills/y/SKILL.md'), 'utf8')).toBe('两边共用的内容')
    s.end()
  })

  it('★ 内容跨会话复用 —— 第二段会话不用再灌一次缓存', () => {
    const p = demoPlugin()
    const s1 = start({ skills: [p] })
    s1.end()
    // 不再 putSkillBlob:缓存是进程级的,第二段会话直接从里面装配。
    const s2 = start({ skills: [p], runId: 'run-2' })
    const dir = pluginsOf(box.options as Options)[0].path
    expect(readFileSync(join(dir, 'skills/demo/SKILL.md'), 'utf8')).toContain('正文')
    s2.end()
  })
})
