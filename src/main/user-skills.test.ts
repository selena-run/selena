// 用户自己的技能(skills-plugin/skills/)。两件事值得钉死:
//   ① slug 一路都要过校验(它拼进路径)——列出/写入/删除/导入四个入口都测到。
//   ② 导入不静默覆盖同名、也不瞎猜 slug(读不到合法 name 就拒,不退化成"随便编一个")。
// 其余(结构化列表的形状)照 learned-skills.test.ts 的打法。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

import { buildSkillDoc } from './learned-skills'
import { importUserSkillDir, installSkillFiles, listUserSkills, removeUserSkill, safeSkillRelPath, writeUserSkill } from './user-skills'

const skillsRoot = (): string => join(userData, 'skills-plugin', 'skills')
const docPath = (slug: string): string => join(skillsRoot(), slug, 'SKILL.md')

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-user-skills-'))
})

describe('writeUserSkill / listUserSkills', () => {
  it('新建一份,列表读得到,形状跟 LearnedSkill 一致(status 恒 active)', () => {
    expect(writeUserSkill('book-room', '订会议室时用', 'body')).toEqual({ ok: true })
    expect(listUserSkills()).toEqual([{ slug: 'book-room', description: '订会议室时用', status: 'active', body: 'body' }])
  })

  it('同名可以覆盖("改一份已有技能"不该走另一个入口)', () => {
    writeUserSkill('a', 'd1', 'body1')
    expect(writeUserSkill('a', 'd2', 'body2')).toEqual({ ok: true })
    expect(listUserSkills()[0].body).toBe('body2')
  })

  it('非法 slug 一律拒,且不落任何文件', () => {
    expect(writeUserSkill('../escape', 'd', 'b')).toEqual({ ok: false, reason: 'slug' })
    expect(existsSync(skillsRoot())).toBe(false)
  })

  it('空正文 / 空说明拒掉', () => {
    expect(writeUserSkill('a', 'd', '  ')).toEqual({ ok: false, reason: 'empty' })
    expect(writeUserSkill('a', ' ', 'b')).toEqual({ ok: false, reason: 'desc' })
  })

  it('目录还不存在时列表回空数组(不抛)', () => {
    expect(listUserSkills()).toEqual([])
  })

  it('手放的空文件夹(还没配 SKILL.md)跳过,不是一条空白行', () => {
    mkdirSync(join(skillsRoot(), 'half-done'), { recursive: true })
    expect(listUserSkills()).toEqual([])
  })

  it('忽略非法目录名(不让它变成一条 slug)', () => {
    mkdirSync(join(skillsRoot(), 'Bad Name'), { recursive: true })
    writeFileSync(join(skillsRoot(), 'Bad Name', 'SKILL.md'), buildSkillDoc('x', 'd', 'b'), 'utf8')
    expect(listUserSkills()).toEqual([])
  })

  it('按 slug 排序', () => {
    writeUserSkill('zeta', 'dz', 'bz')
    writeUserSkill('alpha', 'da', 'ba')
    expect(listUserSkills().map((s) => s.slug)).toEqual(['alpha', 'zeta'])
  })
})

describe('removeUserSkill', () => {
  it('删掉整个文件夹(附带素材一起清)', () => {
    writeUserSkill('a', 'd', 'b')
    mkdirSync(join(skillsRoot(), 'a', 'assets'), { recursive: true })
    writeFileSync(join(skillsRoot(), 'a', 'assets', 'x.txt'), 'x', 'utf8')
    expect(removeUserSkill('a')).toEqual({ ok: true })
    expect(existsSync(join(skillsRoot(), 'a'))).toBe(false)
  })

  it('不存在 / 非法 slug → 失败', () => {
    expect(removeUserSkill('nope')).toEqual({ ok: false })
    expect(removeUserSkill('../etc')).toEqual({ ok: false })
  })
})

describe('importUserSkillDir', () => {
  let src = ''
  beforeEach(() => {
    src = mkdtempSync(join(tmpdir(), 'selena-import-src-'))
  })

  it('从源目录的 frontmatter 读 slug,复制整份进 skills-plugin', () => {
    writeFileSync(join(src, 'SKILL.md'), buildSkillDoc('imported-one', '导入的技能', 'body'), 'utf8')
    mkdirSync(join(src, 'assets'), { recursive: true })
    writeFileSync(join(src, 'assets', 'x.txt'), 'x', 'utf8')
    expect(importUserSkillDir(src)).toEqual({ ok: true, slug: 'imported-one' })
    expect(readFileSync(docPath('imported-one'), 'utf8')).toContain('导入的技能')
    expect(existsSync(join(skillsRoot(), 'imported-one', 'assets', 'x.txt'))).toBe(true)
  })

  it('源目录没有 SKILL.md → 拒', () => {
    expect(importUserSkillDir(src)).toEqual({ ok: false, reason: 'no-skill-md' })
  })

  it('frontmatter 里的 name 不合法(比如带大写/空格)→ 退回目录名,目录名也不合法就拒', () => {
    writeFileSync(join(src, 'SKILL.md'), '---\nname: Not Valid\n---\n\nbody', 'utf8')
    // 目录名是 mkdtemp 生成的随机串,通常也不合法(含大写/下划线之类)—— 断言"拒绝"而不是猜哪种
    const r = importUserSkillDir(src)
    if (r.ok) {
      // 极少数情况下随机目录名恰好合法:那也必须落在 slug 上,不是伪造的名字
      expect(r.slug).toBe(basenameOf(src))
    } else {
      expect(r.reason).toBe('slug')
    }
  })

  it('同名已存在 → 拒绝,不静默覆盖', () => {
    writeUserSkill('dup', 'd', 'old')
    writeFileSync(join(src, 'SKILL.md'), buildSkillDoc('dup', 'd', 'new'), 'utf8')
    expect(importUserSkillDir(src)).toEqual({ ok: false, reason: 'exists' })
    expect(readFileSync(docPath('dup'), 'utf8')).toContain('old')
  })
})

function basenameOf(p: string): string {
  return p.split('/').pop() ?? p
}

// ── installSkillFiles(「从 GitHub 安装」整目录落盘的唯一入口)─────────────────
//
// 这一组的存在理由:第一版「从 GitHub 安装」只写了一个 SKILL.md,把带 bin/ 的技能装成了坏的。
// 这里钉的是"落盘"那一半——路径穿越挡得住、可执行位留得住、写一半不留半份。

describe('safeSkillRelPath', () => {
  it('正常的相对路径切成段', () => {
    expect(safeSkillRelPath('bin/archify.mjs')).toEqual(['bin', 'archify.mjs'])
    expect(safeSkillRelPath('SKILL.md')).toEqual(['SKILL.md'])
  })
  it('★ 穿越 / 绝对路径 / 反斜杠 / 空段一律拒——不清洗,直接拒', () => {
    for (const bad of ['../evil', 'a/../../evil', '/etc/passwd', 'a//b', 'a/./b', 'a\\b', '', '.', '..']) {
      expect(safeSkillRelPath(bad)).toBeNull()
    }
  })
  it('非字符串 / 超长 一律拒', () => {
    expect(safeSkillRelPath(123)).toBeNull()
    expect(safeSkillRelPath(null)).toBeNull()
    expect(safeSkillRelPath('a'.repeat(2000))).toBeNull()
  })
})

describe('installSkillFiles', () => {
  const f = (path: string, text: string, exec = false): { path: string; data: Buffer; exec: boolean } => ({
    path,
    data: Buffer.from(text, 'utf8'),
    exec
  })

  it('★ 整个目录树落盘,子目录自动建,可执行位按 exec 给', () => {
    expect(installSkillFiles('archify', [f('SKILL.md', 'doc'), f('bin/x.mjs', 'run', true), f('schemas/a.json', '{}')])).toEqual({ ok: true })
    expect(readFileSync(join(skillsRoot(), 'archify', 'bin', 'x.mjs'), 'utf8')).toBe('run')
    expect(statSync(join(skillsRoot(), 'archify', 'bin', 'x.mjs')).mode & 0o111).toBeTruthy()
    expect(statSync(join(skillsRoot(), 'archify', 'schemas', 'a.json')).mode & 0o111).toBe(0)
    expect(listUserSkills().map((s) => s.slug)).toEqual(['archify'])
  })

  it('★ 中间有一个路径不合法 → 整份不落盘,暂存目录也清掉', () => {
    expect(installSkillFiles('x', [f('SKILL.md', 'doc'), f('../../evil', 'pwned')])).toEqual({ ok: false, reason: 'path' })
    expect(existsSync(join(skillsRoot(), 'x'))).toBe(false)
    expect(existsSync(join(skillsRoot(), '.staging-x'))).toBe(false)
    expect(existsSync(join(userData, 'evil'))).toBe(false)
  })

  it('slug 不合法 → 拒(它是要拼进路径的)', () => {
    expect(installSkillFiles('../evil', [f('SKILL.md', 'doc')])).toEqual({ ok: false, reason: 'slug' })
    expect(installSkillFiles('__proto__', [f('SKILL.md', 'doc')])).toEqual({ ok: false, reason: 'slug' })
  })

  it('一个文件都没有 → 拒,不建空目录', () => {
    expect(installSkillFiles('empty', [])).toEqual({ ok: false, reason: 'empty' })
    expect(existsSync(join(skillsRoot(), 'empty'))).toBe(false)
  })

  it('同名已存在 → 拒,不覆盖用户改过的那份', () => {
    writeUserSkill('dup', 'd', 'mine')
    expect(installSkillFiles('dup', [f('SKILL.md', 'theirs')])).toEqual({ ok: false, reason: 'exists' })
    expect(readFileSync(docPath('dup'), 'utf8')).toContain('mine')
  })

  it('暂存目录以 . 开头,所以就算残留也不会冒进技能列表', () => {
    mkdirSync(join(skillsRoot(), '.staging-leftover'), { recursive: true })
    writeFileSync(join(skillsRoot(), '.staging-leftover', 'SKILL.md'), buildSkillDoc('leftover', 'd', 'b'), 'utf8')
    expect(listUserSkills()).toEqual([])
  })
})
