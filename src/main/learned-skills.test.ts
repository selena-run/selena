// 沉淀技能。两件事值得钉死:
//   ① **slug 是路径的一部分** —— 白名单挡不住就是任意写文件。
//   ② **过目闸是目录结构** —— 草稿必须落在 skills/ 之外,SDK 才发现不了它;批准 = 挪进去。
// 其余(frontmatter 拼装/解析)是纯函数。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// 每个测试一个干净的 userData —— 真的读写磁盘(这个模块的行为就是文件布局,桩掉 fs 等于不测)。
let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

import {
  MAX_LEARNED_SKILLS,
  MAX_SKILL_BODY,
  MAX_SKILL_DESC,
  approveSkill,
  buildSkillDoc,
  isSkillSlug,
  learnedSkillsPlugin,
  listLearnedSkills,
  parseSkillBody,
  parseSkillDesc,
  removeSkill,
  saveSkillDraft
} from './learned-skills'

const root = (): string => join(userData, 'learned-skills')
const activePath = (slug: string): string => join(root(), 'skills', slug, 'SKILL.md')
const pendingPath = (slug: string): string => join(root(), 'pending', `${slug}.md`)

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-skills-'))
})

describe('isSkillSlug', () => {
  it('接受小写短横线命名', () => {
    expect(isSkillSlug('book-meeting-room')).toBe(true)
    expect(isSkillSlug('a1')).toBe(true)
    expect(isSkillSlug('x')).toBe(true)
  })

  // slug 会被拼进路径。这不是"清洗后使用",是**拒绝**。
  it('拒掉一切能跑出目录的形状', () => {
    for (const bad of ['../etc', 'a/b', './x', '..', 'a\\b', '/abs', 'a b']) {
      expect(isSkillSlug(bad), bad).toBe(false)
    }
  })
  it('拒掉大写、下划线、空格、首尾短横线、超长', () => {
    for (const bad of ['Book', 'a_b', 'a b', '-a', 'a-', '', 'a'.repeat(41), null, 42]) {
      expect(isSkillSlug(bad as unknown), String(bad)).toBe(false)
    }
  })
})

describe('buildSkillDoc / parse', () => {
  it('round-trips description 与正文', () => {
    const doc = buildSkillDoc('book-room', '要订会议室时用', '## 步骤\n1. find_room\n2. create')
    expect(parseSkillDesc(doc)).toBe('要订会议室时用')
    expect(parseSkillBody(doc)).toBe('## 步骤\n1. find_room\n2. create')
  })

  // frontmatter 是 YAML:description 里一个裸换行就能伪造出新字段、或把正文吃进字段里。
  it('description 里的换行被折掉(否则能伪造 frontmatter 字段)', () => {
    const doc = buildSkillDoc('x', '第一行\nname: 别的技能\n第三行', 'body')
    const fm = doc.slice(0, doc.indexOf('---', 4))
    expect(fm.match(/^name:/gm)).toHaveLength(1)
    expect(parseSkillDesc(doc)).toBe('第一行 name: 别的技能 第三行')
  })

  it('description / 正文都限长', () => {
    const doc = buildSkillDoc('x', 'd'.repeat(500), 'b'.repeat(20_000))
    expect(parseSkillDesc(doc)).toHaveLength(MAX_SKILL_DESC)
    expect(parseSkillBody(doc)).toHaveLength(MAX_SKILL_BODY)
  })

  it('没有 frontmatter 时不炸,description 回空串', () => {
    expect(parseSkillDesc('just body')).toBe('')
    expect(parseSkillBody('just body')).toBe('just body')
  })
})

describe('saveSkillDraft', () => {
  it('草稿落在 pending/,**不在** skills/ 下(SDK 因此发现不了它)', () => {
    expect(saveSkillDraft('book-room', '订会议室时用', 'body')).toEqual({ ok: true })
    expect(existsSync(pendingPath('book-room'))).toBe(true)
    expect(existsSync(activePath('book-room'))).toBe(false)
    // 更强的断言:整个 skills/ 目录里一个技能都没有。
    expect(listLearnedSkills().filter((s) => s.status === 'active')).toEqual([])
  })

  it('非法 slug 一律拒,且不落任何文件', () => {
    expect(saveSkillDraft('../escape', 'd', 'b')).toEqual({ ok: false, reason: 'slug' })
    expect(existsSync(join(userData, 'escape.md'))).toBe(false)
    expect(existsSync(join(root(), 'pending'))).toBe(false) // 连目录都没建
  })

  it('空正文 / 空说明拒掉(说明是以后"要不要加载"的唯一依据)', () => {
    expect(saveSkillDraft('a', 'd', '   ')).toEqual({ ok: false, reason: 'empty' })
    expect(saveSkillDraft('a', '  ', 'b')).toEqual({ ok: false, reason: 'desc' })
  })

  it('同名草稿可以覆盖("又踩到同一类坑,把技能改准一点"是正常路径)', () => {
    saveSkillDraft('a', 'd1', 'body1')
    expect(saveSkillDraft('a', 'd2', 'body2')).toEqual({ ok: true })
    expect(parseSkillDesc(readFileSync(pendingPath('a'), 'utf8'))).toBe('d2')
  })

  it('到上限就拒(已批准的才算数)', () => {
    mkdirSync(join(root(), 'skills'), { recursive: true })
    for (let i = 0; i < MAX_LEARNED_SKILLS; i++) {
      mkdirSync(join(root(), 'skills', `s${i}`), { recursive: true })
      writeFileSync(activePath(`s${i}`), buildSkillDoc(`s${i}`, 'd', 'b'), 'utf8')
    }
    expect(saveSkillDraft('one-more', 'd', 'b')).toEqual({ ok: false, reason: 'full' })
  })
})

describe('approveSkill', () => {
  it('把草稿挪进 skills/<slug>/SKILL.md,pending 里不再有', () => {
    saveSkillDraft('book-room', '订会议室时用', 'body')
    expect(approveSkill('book-room')).toEqual({ ok: true })
    expect(existsSync(activePath('book-room'))).toBe(true)
    expect(existsSync(pendingPath('book-room'))).toBe(false)
    expect(listLearnedSkills()).toEqual([
      { slug: 'book-room', description: '订会议室时用', status: 'active', body: 'body' }
    ])
  })

  it('没有草稿 / 非法 slug → 失败,不凭空造目录', () => {
    expect(approveSkill('nope')).toEqual({ ok: false })
    expect(approveSkill('../escape')).toEqual({ ok: false })
    expect(existsSync(join(root(), 'skills', 'nope'))).toBe(false)
  })

  it('批准同名的新草稿会覆盖已生效的那份', () => {
    saveSkillDraft('a', 'd1', 'old')
    approveSkill('a')
    saveSkillDraft('a', 'd2', 'new')
    expect(approveSkill('a')).toEqual({ ok: true })
    const active = listLearnedSkills().filter((s) => s.status === 'active')
    expect(active).toHaveLength(1)
    expect(active[0].body).toBe('new')
  })
})

describe('listLearnedSkills / removeSkill', () => {
  it('两种状态一起列,按 slug 排序', () => {
    saveSkillDraft('zeta', 'dz', 'bz')
    saveSkillDraft('alpha', 'da', 'ba')
    approveSkill('alpha')
    expect(listLearnedSkills().map((s) => `${s.slug}:${s.status}`)).toEqual(['alpha:active', 'zeta:pending'])
  })

  it('目录还不存在时回空数组(而不是抛)', () => {
    expect(listLearnedSkills()).toEqual([])
  })

  it('删掉草稿和已批准的都走同一个入口', () => {
    saveSkillDraft('a', 'd', 'b')
    saveSkillDraft('c', 'd', 'b')
    approveSkill('c')
    expect(removeSkill('a')).toEqual({ ok: true })
    expect(removeSkill('c')).toEqual({ ok: true })
    expect(listLearnedSkills()).toEqual([])
    expect(removeSkill('a')).toEqual({ ok: false }) // 已经没了
    expect(removeSkill('../etc')).toEqual({ ok: false })
  })

  it('忽略手工塞进去的非法目录名(不让它变成一条 slug)', () => {
    mkdirSync(join(root(), 'skills', 'Bad Name'), { recursive: true })
    writeFileSync(join(root(), 'skills', 'Bad Name', 'SKILL.md'), buildSkillDoc('x', 'd', 'b'), 'utf8')
    expect(listLearnedSkills()).toEqual([])
  })
})

describe('learnedSkillsPlugin', () => {
  // **无条件启用**:自沉淀技能是产品功能,不该藏在用户那个默认关的 skillsEnabled 开关后面。
  it('建好目录与 manifest,并带 skipMcpDiscovery(plugin 永远不能偷带 MCP server)', () => {
    const cfg = learnedSkillsPlugin()
    expect(cfg).toEqual({ type: 'local', path: root(), skipMcpDiscovery: true })
    expect(existsSync(join(root(), 'skills'))).toBe(true)
    expect(existsSync(join(root(), 'pending'))).toBe(true)
    const manifest = JSON.parse(readFileSync(join(root(), '.claude-plugin', 'plugin.json'), 'utf8'))
    expect(manifest.name).toBe('selena-learned')
  })

  it('已有 manifest 不被覆盖(用户/以后版本改过的内容要留住)', () => {
    learnedSkillsPlugin()
    const p = join(root(), '.claude-plugin', 'plugin.json')
    writeFileSync(p, JSON.stringify({ name: 'selena-learned', version: '9.9.9' }), 'utf8')
    learnedSkillsPlugin()
    expect(JSON.parse(readFileSync(p, 'utf8')).version).toBe('9.9.9')
  })
})
