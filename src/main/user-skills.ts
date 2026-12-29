// ─────────────────────────────────────────────────────────────────────────────
// 用户自己的技能(userData/skills-plugin/skills/)—— 增删改导入。
// 设计文档 §3.P1(b)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 和「她沉淀的」(learned-skills.ts)是两回事:那边有「待过目」的草稿闸,这边没有——用户自己
// 放/建的技能落地即生效(受设置页的 `skillsEnabled` 总开关控制,不在这一层再叠一道)。但
// slug 校验、frontmatter 读写这些**规则本身**是同一套,所以直接复用 learned-skills.ts 导出的
// `isSkillSlug`/`buildSkillDoc`/`parseSkillDesc`/`parseSkillBody`,不重抄一遍正则。
//
// ⚠️ `slug` 一律先过 `isSkillSlug` 才拼路径 —— 它来自渲染层,不挡就是路径穿越
// (照 transcript-dir.ts 的 `SAFE_SESSION_ID` 先例)。

import { existsSync, chmodSync, cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'fs'
import { basename, join } from 'path'
import { app } from 'electron'
import { writeFileAtomic } from './store-file'
import { isSkillSlug, buildSkillDoc, parseSkillDesc, parseSkillBody } from './learned-skills'
import type { LearnedSkill } from './learned-skills'

function skillsDir(): string {
  return join(app.getPath('userData'), 'skills-plugin', 'skills')
}

function skillDir(slug: string): string {
  return join(skillsDir(), slug)
}

function skillDoc(slug: string): string {
  return join(skillDir(slug), 'SKILL.md')
}

/**
 * 结构化列出用户自己放的技能(P1(a))——跟 `listLearnedSkills()` 同一个形状(`LearnedSkill`),
 * 列表组件才能两批技能共用一份渲染。这里没有 'pending' 这一档,恒 `status: 'active'`。
 *
 * 手放进去、还没来得及配 SKILL.md 的空文件夹**跳过**(不是错误)——那是放置过程中的中间态,
 * 不该在列表里冒出一条读不出名字/描述的空行。永不抛。
 */
export function listUserSkills(): LearnedSkill[] {
  const out: LearnedSkill[] = []
  try {
    for (const d of readdirSync(skillsDir(), { withFileTypes: true })) {
      if (!d.isDirectory() || !isSkillSlug(d.name)) continue
      let doc: string
      try {
        doc = readFileSync(skillDoc(d.name), 'utf8')
      } catch {
        continue
      }
      out.push({ slug: d.name, description: parseSkillDesc(doc), status: 'active', body: parseSkillBody(doc) })
    }
  } catch {
    /* 目录还不存在 */
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug))
}

/**
 * 新建或改写一份(两者共用同一个函数——同名覆盖是刻意允许的:「改一份已有技能」本来就该是
 * 同一条操作,不必分成 create/update 两个入口逼渲染层先查一遍"存在吗")。
 */
export function writeUserSkill(slug: unknown, description: unknown, body: unknown): { ok: boolean; reason?: string } {
  if (!isSkillSlug(slug)) return { ok: false, reason: 'slug' }
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) return { ok: false, reason: 'empty' }
  const desc = typeof description === 'string' ? description : ''
  if (!desc.trim()) return { ok: false, reason: 'desc' }
  try {
    mkdirSync(skillDir(slug), { recursive: true })
    // 原子写:半截的 SKILL.md 会被下一次会话原样加载。
    writeFileAtomic(skillDoc(slug), buildSkillDoc(slug, desc, text))
    return { ok: true }
  } catch {
    return { ok: false, reason: 'io' }
  }
}

/** 一份技能里的一个文件(`installSkillFiles` 的入参)。 */
export interface SkillFile {
  /** 技能目录**内**的相对路径,如 `bin/archify.mjs`。 */
  path: string
  data: Buffer
  /** 要不要给可执行位——`bin/*.mjs` 这种是要被 `node`/直接执行的,丢了位技能就跑不起来。 */
  exec: boolean
}

/**
 * 技能目录内的相对路径逐段校验(纯函数,可单测)。合法返回切好的段,非法返回 null。
 *
 * 这是**路径穿越闸**:路径来自 GitHub 的文件列表,不是我们自己拼的。`isSkillSlug` 只挡住了
 * 技能目录这一层的名字,目录里面的每一段同样要挡——`a/../../../.ssh/authorized_keys` 只要
 * 拼进 `join()` 就出去了。这里**不做清洗**(不 strip 掉 `..` 再用),不合法就整份拒。
 */
export function safeSkillRelPath(p: unknown): string[] | null {
  if (typeof p !== 'string' || !p || p.length > 1024) return null
  if (p.includes('\\') || p.startsWith('/')) return null
  const segs = p.split('/')
  for (const s of segs) {
    if (!s || s === '.' || s === '..') return null
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20) return null
  }
  return segs
}

/**
 * 把**一整份**技能(SKILL.md + 它同目录下的 bin/assets/schemas/… 全部附件)写成一个技能目录。
 *
 * 「从 GitHub 安装」走这条,不走 `writeUserSkill`——后者是"用户在设置页手打一份技能"的入口,
 * 它按 `buildSkillDoc` **重建** SKILL.md(只留 name/description,正文截到 `MAX_SKILL_BODY`)。
 * 对从别处搬进来的技能那是**静默毁坏**:archify 的 SKILL.md 有 16KB 正文、frontmatter 还带
 * `license`/`metadata`,重建一遍就只剩半篇手册。这里的文件一律**逐字落盘**。
 *
 * **先写暂存目录再整体 `rename`**:192 个文件下到一半失败,不能留下一个"有 SKILL.md、没有 bin/"
 * 的半份技能——那种技能会出现在清单里、被模型加载、然后在用户面前跑挂。暂存目录名以 `.` 开头,
 * `listUserSkills` 的 `isSkillSlug` 天然过滤掉它,中间态不会冒进列表。
 *
 * 同名已存在**拒绝**而不是覆盖,跟 `importUserSkillDir` 同一条承诺。
 */
export function installSkillFiles(slug: unknown, files: readonly SkillFile[]): { ok: boolean; reason?: string } {
  if (!isSkillSlug(slug)) return { ok: false, reason: 'slug' }
  if (files.length === 0) return { ok: false, reason: 'empty' }
  const dest = skillDir(slug)
  if (existsSync(dest)) return { ok: false, reason: 'exists' }
  const staging = join(skillsDir(), `.staging-${slug}`)
  try {
    rmSync(staging, { recursive: true, force: true })
    for (const f of files) {
      const segs = safeSkillRelPath(f.path)
      if (!segs) return { ok: false, reason: 'path' }
      const abs = join(staging, ...segs)
      if (!writeFileAtomic(abs, f.data)) return { ok: false, reason: 'io' }
      // 显式 chmod:落盘那步的 mode 会被 umask 削掉,而可执行位丢了就等于没装。
      chmodSync(abs, f.exec ? 0o755 : 0o644)
    }
    mkdirSync(skillsDir(), { recursive: true })
    renameSync(staging, dest)
    return { ok: true }
  } catch {
    return { ok: false, reason: 'io' }
  } finally {
    // rename 成功后 staging 已经不存在,force:true 所以这一句两条路径都安全。
    try {
      rmSync(staging, { recursive: true, force: true })
    } catch {
      /* 清不掉暂存目录不该让"装好了"变成"装失败了" */
    }
  }
}

/** 删掉一份(整个技能文件夹,不只是 SKILL.md——附带的素材文件也一并清掉)。 */
export function removeUserSkill(slug: unknown): { ok: boolean } {
  if (!isSkillSlug(slug)) return { ok: false }
  const dir = skillDir(slug)
  if (!existsSync(dir)) return { ok: false }
  try {
    rmSync(dir, { recursive: true, force: true })
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

/**
 * 从本机一个目录导入一份技能(方案里「导入(从目录或 zip)」的目录那一半——**zip 那一半刻意
 * 没做**:仓库里没有任何 zip/tar 库,为这一个入口专门引一个依赖不划算;目录导入已经覆盖
 * "从别处复制一份技能过来"这个主诉求,真有人要 zip 再评估。这是明确的范围裁剪,不是漏做)。
 *
 * `sourceDir` 由 main 自己弹的原生目录选择框给出(见 mcp-ipc.ts 的 `skills:import`),不是
 * 渲染层递过来的字符串——本地文件系统访问,信任级别和 wire 入站不是一回事。
 *
 * slug 优先取源目录 `SKILL.md` 的 frontmatter `name`,没有就退回目录名——两条都要过
 * `isSkillSlug`,过不了就拒(不猜、不做清洗)。同名已存在时**拒绝**而不是静默覆盖:导入是
 * "从别处搬一份进来",想换掉一份已有技能应该先手动删除,或者读出来改用 `writeUserSkill`。
 */
export function importUserSkillDir(sourceDir: string): { ok: boolean; slug?: string; reason?: string } {
  let doc: string
  try {
    doc = readFileSync(join(sourceDir, 'SKILL.md'), 'utf8')
  } catch {
    return { ok: false, reason: 'no-skill-md' }
  }
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(doc)
  const nameLine = fm ? /^name:\s*(.+)$/m.exec(fm[1]) : null
  const candidate = (nameLine?.[1].trim() ?? basename(sourceDir)).replace(/^"|"$/g, '')
  if (!isSkillSlug(candidate)) return { ok: false, reason: 'slug' }
  const dest = skillDir(candidate)
  if (existsSync(dest)) return { ok: false, reason: 'exists' }
  try {
    cpSync(sourceDir, dest, { recursive: true, errorOnExist: true, force: false })
    return { ok: true, slug: candidate }
  } catch {
    return { ok: false, reason: 'io' }
  }
}
