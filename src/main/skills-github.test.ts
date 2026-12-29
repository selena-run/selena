// 从 GitHub 快装技能。要钉死的事:
//   ① parseGithubRepoRef 认得 owner/repo、owner/repo@branch、完整 URL(带/不带 /tree/branch)。
//   ② discoverGithubSkills 只读两个端点(trees API + raw content),仓库/分支解析失败、
//      限流、网络错误都归一成 { ok:false },永不抛;解析出来的 slug/description/body 对得上,
//      而且**装之前就报得出**这份技能有几个文件、多少字节。
//   ③ installGithubSkills 装的是**一整个目录**——bin/assets/schemas 全都要在,`bin/*` 的可执行位
//      要在,SKILL.md 要**逐字**落盘(不是 buildSkillDoc 重建出来的截断版)。这条是 2026-09-03
//      修的那个真 bug 的回归闸:第一版只写一个 SKILL.md,拿 tt-a1i/archify 装出来的技能是坏的。
//   ④ 一个文件下不下来 = 整份不装(不留半份);同名跳过、不覆盖。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

import { discoverGithubSkills, ensureFrontmatterName, installGithubSkills, parseGithubRepoRef } from './skills-github'
import { listUserSkills } from './user-skills'

const skillPath = (...p: string[]): string => join(userData, 'skills-plugin', 'skills', ...p)

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-skills-github-'))
})

describe('parseGithubRepoRef', () => {
  it('owner/repo', () => {
    expect(parseGithubRepoRef('vercel-labs/agent-skills')).toEqual({ owner: 'vercel-labs', repo: 'agent-skills', branch: undefined })
  })
  it('owner/repo@branch', () => {
    expect(parseGithubRepoRef('owner/repo@dev')).toEqual({ owner: 'owner', repo: 'repo', branch: 'dev' })
  })
  it('完整 URL,不带 /tree', () => {
    expect(parseGithubRepoRef('https://github.com/owner/repo')).toEqual({ owner: 'owner', repo: 'repo', branch: undefined })
  })
  it('完整 URL,带 /tree/branch', () => {
    expect(parseGithubRepoRef('https://github.com/owner/repo/tree/main')).toEqual({ owner: 'owner', repo: 'repo', branch: 'main' })
  })
  it('末尾 .git 会被去掉', () => {
    expect(parseGithubRepoRef('https://github.com/owner/repo.git')).toEqual({ owner: 'owner', repo: 'repo', branch: undefined })
  })
  it('认不出来的一律 null', () => {
    expect(parseGithubRepoRef('not a repo ref')).toBeNull()
    expect(parseGithubRepoRef('')).toBeNull()
    expect(parseGithubRepoRef(123)).toBeNull()
  })
})

describe('ensureFrontmatterName', () => {
  const doc = '---\nname: old\nlicense: MIT\nmetadata:\n  version: "2.17"\n---\n\n正文\n'
  it('name 对得上就一个字都不动(license/metadata 原样留着)', () => {
    expect(ensureFrontmatterName(doc.replace('name: old', 'name: keep'), 'keep')).toContain('metadata:')
    expect(ensureFrontmatterName(doc.replace('name: old', 'name: keep'), 'keep')).toBe(doc.replace('name: old', 'name: keep'))
  })
  it('name 对不上就只改那一行,其余字段不动', () => {
    const out = ensureFrontmatterName(doc, 'newname')
    expect(out).toContain('name: newname')
    expect(out).toContain('license: MIT')
    expect(out).toContain('version: "2.17"')
    expect(out).toContain('正文')
  })
  it('压根没写 name 就补一行在最前面', () => {
    const out = ensureFrontmatterName('---\ndescription: d\n---\n\n正文\n', 'slug')
    expect(out).toBe('---\nname: slug\ndescription: d\n---\n\n正文\n')
  })
})

// ── 假 fetch:按 URL 前缀分发 ─────────────────────────────────────────────────
type Route = { status?: number; json?: unknown; text?: string; bytes?: Buffer; throw?: unknown }
let routes: Array<[RegExp, Route]> = []
let fetched: string[] = []

function install(): void {
  fetched = []
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(String(url))
    const hit = routes.find(([re]) => re.test(String(url)))
    const r = hit?.[1]
    if (r?.throw) throw r.throw
    const status = r?.status ?? 200
    const body = r?.bytes ?? Buffer.from(r?.text ?? '', 'utf8')
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => r?.json ?? {},
      text: async () => body.toString('utf8'),
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
    }
  })
}

const SKILL_DOC = (name: string, desc: string, body: string): string => `---\nname: ${name}\ndescription: ${JSON.stringify(desc)}\n---\n\n${body}\n`

/** trees API 的一条。`mode` 不给就是普通文件。 */
const blob = (path: string, size = 10, mode = '100644'): Record<string, unknown> => ({ type: 'blob', path, size, mode })

describe('discoverGithubSkills', () => {
  beforeEach(() => {
    routes = []
    install()
  })

  it('★ ref 解析不出来直接拒,不发请求', async () => {
    expect(await discoverGithubSkills('not a repo')).toEqual({ ok: false, reason: 'ref' })
    expect(fetched).toEqual([])
  })

  it('★ 一个仓库挂两个技能,frontmatter name/description/正文都读对,附件数也算对', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [
        /git\/trees\/main/,
        {
          json: {
            tree: [
              blob('skills/a/SKILL.md', 100),
              blob('skills/a/bin/run.mjs', 200, '100755'),
              blob('skills/b/SKILL.md', 50),
              blob('README.md', 999),
              { type: 'tree', path: 'skills/a' }
            ]
          }
        }
      ],
      [/raw\.githubusercontent\.com\/owner\/repo\/main\/skills\/a\/SKILL\.md/, { text: SKILL_DOC('skill-a', '技能 A 的说明', '技能 A 正文') }],
      [/raw\.githubusercontent\.com\/owner\/repo\/main\/skills\/b\/SKILL\.md/, { text: SKILL_DOC('skill-b', '技能 B 的说明', '技能 B 正文') }]
    ]
    const res = await discoverGithubSkills('owner/repo')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.skills).toEqual([
      {
        path: 'skills/a/SKILL.md',
        slug: 'skill-a',
        description: '技能 A 的说明',
        body: '技能 A 正文',
        dir: 'skills/a',
        owner: 'owner',
        repo: 'repo',
        branch: 'main',
        fileCount: 2,
        byteCount: 300
      },
      {
        path: 'skills/b/SKILL.md',
        slug: 'skill-b',
        description: '技能 B 的说明',
        body: '技能 B 正文',
        dir: 'skills/b',
        owner: 'owner',
        repo: 'repo',
        branch: 'main',
        fileCount: 1,
        byteCount: 50
      }
    ])
  })

  it('嵌套技能:里层那份的文件不算进外层(否则两份互相把对方的文件也装一遍)', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { tree: [blob('SKILL.md'), blob('helper.md'), blob('sub/SKILL.md'), blob('sub/bin/x.mjs')] } }],
      [/raw\.githubusercontent\.com\/owner\/repo\/main\/SKILL\.md/, { text: SKILL_DOC('outer', 'd', 'p') }],
      [/raw\.githubusercontent\.com\/owner\/repo\/main\/sub\/SKILL\.md/, { text: SKILL_DOC('inner', 'd', 'p') }]
    ]
    const res = await discoverGithubSkills('owner/repo')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.skills.map((s) => [s.slug, s.dir, s.fileCount])).toEqual([
      ['outer', '', 2],
      ['inner', 'sub', 2]
    ])
  })

  it('symlink(mode 120000)不算文件——照抓会把"链接目标那行字"当文件写下去', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { tree: [blob('s/SKILL.md'), blob('s/link', 8, '120000')] } }],
      [/raw\.githubusercontent\.com/, { text: SKILL_DOC('s', 'd', 'p') }]
    ]
    const res = await discoverGithubSkills('owner/repo')
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.skills[0].fileCount).toBe(1)
  })

  it('trees 被 GitHub 截断(truncated)→ 失败,不装一份不知道缺了什么的技能', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { truncated: true, tree: [blob('s/SKILL.md')] } }]
    ]
    expect(await discoverGithubSkills('owner/repo')).toEqual({ ok: false, reason: 'too-big' })
  })

  it('frontmatter 没写 name 就退回所在目录名', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { tree: [blob('skills/frontend-design/SKILL.md')] } }],
      [/raw\.githubusercontent\.com/, { text: '---\ndescription: 前端设计规范\n---\n\n正文' }]
    ]
    const res = await discoverGithubSkills('owner/repo')
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.skills[0].slug).toBe('frontend-design')
  })

  it('单文件挂在仓库根目录时退回仓库名当 slug', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { tree: [blob('SKILL.md')] } }],
      [/raw\.githubusercontent\.com/, { text: '---\ndescription: d\n---\n\n正文' }]
    ]
    const res = await discoverGithubSkills('owner/repo')
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.skills[0].slug).toBe('repo')
  })

  it('slug 不合法 / description 或正文缺一个 → 跳过那一条,不是整体失败', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { tree: [blob('skills/__proto__/SKILL.md'), blob('skills/no-desc/SKILL.md'), blob('skills/good/SKILL.md')] } }],
      [/skills\/__proto__\/SKILL\.md/, { text: '---\ndescription: d\n---\n\np' }],
      [/skills\/no-desc\/SKILL\.md/, { text: '正文但没 frontmatter' }],
      [/skills\/good\/SKILL\.md/, { text: SKILL_DOC('good', 'd', 'p') }]
    ]
    const res = await discoverGithubSkills('owner/repo')
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.skills.map((s) => s.slug)).toEqual(['good'])
  })

  it('显式给了 @branch 就不查 default_branch', async () => {
    routes = [[/git\/trees\/dev/, { json: { tree: [] } }]]
    const res = await discoverGithubSkills('owner/repo@dev')
    expect(res).toEqual({ ok: true, skills: [] })
    expect(fetched.some((u) => /api\.github\.com\/repos\/owner\/repo$/.test(u))).toBe(false)
  })

  it('仓库不存在(拿不到 default_branch)→ not-found', async () => {
    routes = [[/api\.github\.com\/repos\/owner\/nope$/, { status: 404 }]]
    expect(await discoverGithubSkills('owner/nope')).toEqual({ ok: false, reason: 'not-found' })
  })

  it('trees API 403 → rate-limited', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { status: 403 }]
    ]
    expect(await discoverGithubSkills('owner/repo')).toEqual({ ok: false, reason: 'rate-limited' })
  })

  it('网络异常 → network', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { throw: new Error('boom') }]
    ]
    expect(await discoverGithubSkills('owner/repo')).toEqual({ ok: false, reason: 'network' })
  })

  it('仓库里一个 SKILL.md 都没有 → 空列表而不是失败', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { tree: [blob('README.md')] } }]
    ]
    expect(await discoverGithubSkills('owner/repo')).toEqual({ ok: true, skills: [] })
  })
})

// ── 安装 ─────────────────────────────────────────────────────────────────────

/** archify 的形状:SKILL.md + 可执行的 bin/ + assets/ + 一个子目录里的 schema。 */
const ARCHIFY_DOC = SKILL_DOC('archify', '画图', '跑 `node bin/archify.mjs`,读 `schemas/` 里的 schema')
function archifyRoutes(extra: Array<[RegExp, Route]> = []): Array<[RegExp, Route]> {
  return [
    ...extra,
    [/api\.github\.com\/repos\/tt-a1i\/archify$/, { json: { default_branch: 'main' } }],
    [
      /git\/trees\/main/,
      {
        json: {
          tree: [
            blob('README.md', 500),
            blob('archify/SKILL.md', ARCHIFY_DOC.length),
            blob('archify/bin/archify.mjs', 20, '100755'),
            blob('archify/assets/template.html', 30),
            blob('archify/schemas/architecture.schema.json', 40)
          ]
        }
      }
    ],
    [/main\/archify\/SKILL\.md$/, { text: ARCHIFY_DOC }],
    [/main\/archify\/bin\/archify\.mjs$/, { text: '#!/usr/bin/env node\n' }],
    [/main\/archify\/assets\/template\.html$/, { bytes: Buffer.from([0x00, 0x01, 0x02, 0xff]) }],
    [/main\/archify\/schemas\/architecture\.schema\.json$/, { text: '{}' }]
  ]
}

async function discoverArchify(): Promise<Array<Record<string, unknown>>> {
  const res = await discoverGithubSkills('tt-a1i/archify')
  if (!res.ok) throw new Error(`discover failed: ${res.reason}`)
  return res.skills as unknown as Array<Record<string, unknown>>
}

describe('installGithubSkills', () => {
  beforeEach(() => {
    routes = []
    install()
  })

  it('★ 装的是一整个目录:bin/assets/schemas 全在,可执行位在,SKILL.md 逐字落盘', async () => {
    routes = archifyRoutes()
    const picked = await discoverArchify()
    const r = await installGithubSkills(picked, new Set())

    expect(r.added).toEqual(['archify'])
    expect(r.failed).toEqual([])
    expect(r.installed['archify'].files).toBe(4)

    // ① 附件真的在盘上——这一条就是那个 bug 的回归闸(第一版这里只有 SKILL.md)。
    expect(readdirSync(skillPath('archify')).sort()).toEqual(['SKILL.md', 'assets', 'bin', 'schemas'])
    expect(readFileSync(skillPath('archify', 'schemas', 'architecture.schema.json'), 'utf8')).toBe('{}')
    // ② 二进制附件逐字节保留(不是按 utf8 转过一手)。
    expect([...readFileSync(skillPath('archify', 'assets', 'template.html'))]).toEqual([0x00, 0x01, 0x02, 0xff])
    // ③ 可执行位保留——bin/ 里的脚本是要被执行的。
    expect(statSync(skillPath('archify', 'bin', 'archify.mjs')).mode & 0o111).toBeTruthy()
    expect(statSync(skillPath('archify', 'schemas', 'architecture.schema.json')).mode & 0o111).toBe(0)
    // ④ SKILL.md 逐字,不是 buildSkillDoc 重建的。
    expect(readFileSync(skillPath('archify', 'SKILL.md'), 'utf8')).toBe(ARCHIFY_DOC)
    // ⑤ 仓库根目录的 README.md 不属于这份技能,不该被拖进来。
    expect(existsSync(skillPath('archify', 'README.md'))).toBe(false)

    expect(listUserSkills().map((s) => s.slug)).toEqual(['archify'])
  })

  it('★ SKILL.md 正文超过 MAX_SKILL_BODY 也不截断(第一版在这儿把 16KB 手册砍成 8000 字)', async () => {
    const long = 'x'.repeat(20000)
    const doc = SKILL_DOC('big', 'd'.repeat(500), long)
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { tree: [blob('big/SKILL.md', doc.length)] } }],
      [/raw\.githubusercontent\.com/, { text: doc }]
    ]
    const res = await discoverGithubSkills('owner/repo')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    await installGithubSkills(res.skills, new Set())
    const onDisk = readFileSync(skillPath('big', 'SKILL.md'), 'utf8')
    expect(onDisk).toBe(doc)
    expect(onDisk).toContain(long)
  })

  it('★ 有一个文件下不下来 → 整份不装,盘上一个字节都不留', async () => {
    routes = archifyRoutes([[/main\/archify\/bin\/archify\.mjs$/, { status: 404 }]])
    const picked = await discoverArchify()
    const r = await installGithubSkills(picked, new Set())
    expect(r.added).toEqual([])
    expect(r.failed).toEqual([{ slug: 'archify', reason: 'partial' }])
    expect(existsSync(skillPath('archify'))).toBe(false)
    // 暂存目录也不留。
    expect(existsSync(skillPath('.staging-archify'))).toBe(false)
    expect(listUserSkills()).toEqual([])
  })

  it('文件太大 → too-big,整份拒(不截断成半份)', async () => {
    routes = archifyRoutes([
      [
        /git\/trees\/main/,
        { json: { tree: [blob('archify/SKILL.md', 100), blob('archify/huge.bin', 9 * 1024 * 1024)] } }
      ]
    ])
    const picked = await discoverArchify()
    const r = await installGithubSkills(picked, new Set())
    expect(r.failed).toEqual([{ slug: 'archify', reason: 'too-big' }])
    expect(existsSync(skillPath('archify'))).toBe(false)
  })

  it('同名已存在 → 跳过,不覆盖,也不发下载请求', async () => {
    routes = archifyRoutes()
    const picked = await discoverArchify()
    await installGithubSkills(picked, new Set())
    const before = readFileSync(skillPath('archify', 'SKILL.md'), 'utf8')

    install() // 重置 fetched
    routes = archifyRoutes()
    const r = await installGithubSkills(picked, new Set(['archify']))
    expect(r).toEqual({ added: [], skipped: ['archify'], failed: [], installed: {} })
    expect(readFileSync(skillPath('archify', 'SKILL.md'), 'utf8')).toBe(before)
    expect(fetched).toEqual([])
  })

  it('同一批候选里出现重复 slug——第二条按已存在处理,不会自己覆盖自己刚写的那份', async () => {
    routes = archifyRoutes()
    const picked = await discoverArchify()
    const r = await installGithubSkills([picked[0], picked[0]], new Set())
    expect(r.added).toEqual(['archify'])
    expect(r.skipped).toEqual(['archify'])
  })

  it('同一个仓库的多份技能只拉一次 trees(api.github.com 匿名 60 次/小时)', async () => {
    routes = [
      [/api\.github\.com\/repos\/owner\/repo$/, { json: { default_branch: 'main' } }],
      [/git\/trees\/main/, { json: { tree: [blob('a/SKILL.md'), blob('b/SKILL.md')] } }],
      [/main\/a\/SKILL\.md$/, { text: SKILL_DOC('a', 'd', 'p') }],
      [/main\/b\/SKILL\.md$/, { text: SKILL_DOC('b', 'd', 'p') }]
    ]
    const res = await discoverGithubSkills('owner/repo')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    install()
    routes = [
      [/git\/trees\/main/, { json: { tree: [blob('a/SKILL.md'), blob('b/SKILL.md')] } }],
      [/main\/a\/SKILL\.md$/, { text: SKILL_DOC('a', 'd', 'p') }],
      [/main\/b\/SKILL\.md$/, { text: SKILL_DOC('b', 'd', 'p') }]
    ]
    const r = await installGithubSkills(res.skills, new Set())
    expect(r.added).toEqual(['a', 'b'])
    expect(fetched.filter((u) => /git\/trees/.test(u))).toHaveLength(1)
  })

  it('候选被改过(owner/branch 不是能拼进 URL 的形状)→ 拒,不发请求', async () => {
    routes = archifyRoutes()
    const picked = await discoverArchify()
    fetched = [] // 只看"安装阶段"发了什么;查找阶段本来就要读 SKILL.md
    const r = await installGithubSkills(
      [
        { ...picked[0], owner: '../../evil' },
        { ...picked[0], slug: 'other', branch: 'a b' },
        { ...picked[0], slug: '../../../etc' }
      ],
      new Set()
    )
    expect(r.added).toEqual([])
    expect(r.failed.map((f) => f.reason)).toEqual(['ref', 'ref', 'ref'])
    expect(fetched.filter((u) => /raw\.githubusercontent/.test(u))).toEqual([])
  })

  it('候选说的目录在树里已经没了 → not-found,不静默装个空技能', async () => {
    routes = archifyRoutes()
    const picked = await discoverArchify()
    const r = await installGithubSkills([{ ...picked[0], dir: 'gone' }], new Set())
    expect(r.failed).toEqual([{ slug: 'archify', reason: 'not-found' }])
  })

  it('形状不对的候选(缺字段/非对象)记成 failed 而不是无声吞掉', async () => {
    const r = await installGithubSkills([null, 'garbage', { slug: 1 }], new Set())
    expect(r.added).toEqual([])
    expect(r.failed.map((f) => f.reason)).toEqual(['ref', 'ref', 'ref'])
  })

  it('不是数组 → 空报告,不抛', async () => {
    expect(await installGithubSkills('not an array', new Set())).toEqual({ added: [], skipped: [], failed: [], installed: {} })
  })
})
