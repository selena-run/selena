// ─────────────────────────────────────────────────────────────────────────────
// 沉淀技能(procedural memory)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 「办完一件多步的事,把这次学到的规矩写成一份文档,下次遇到相似的事再加载回来」——
// Hermes 的 procedural 层。落地方式是标准的 Claude Code 技能文件,由 SDK 的 `plugins` 加载:
//
//   userData/learned-skills/
//     .claude-plugin/plugin.json     ← 让 SDK 认这是个 plugin
//     skills/<slug>/SKILL.md         ← **已批准**,会被加载
//     pending/<slug>.md              ← 待你过目,SDK 压根发现不了(见下)
//
// 三条刻意的设计:
//
// ① **和用户自己的 `skills-plugin` 分开**。那个是用户的扩展点(设置里的 skillsEnabled 开关,
//    默认关);自沉淀技能是产品功能,不该因为用户没打开那个开关就静默失效。两个 plugin 一起传
//    给 query() 即可(`plugins` 是数组)。
//
// ② **过目闸做成目录结构,不是状态字段**。待批准的草稿写在 `pending/` —— 它不在 `skills/`
//    下面,所以 SDK 的技能发现**根本看不到它**;批准就是把文件挪进去。比"加一个 status 字段然后
//    记得到处过滤"可靠:漏写一次过滤就等于让未审的文本进了她的上下文。
//
// ③ **`plugins` 与 `settingSources` 无关**,所以给秘书加技能不用动那条「秘书恒 settingSources:[]」
//    的拍板(她没有确认弹窗,`permissions.allow` 进来会穿过权限档)。
//
// ⚠️ 技能正文是**她自己写的文本**,批准后会进上下文 —— 所以正文有大小上限、slug 有严格白名单
// (路径穿越闸,同 images.ts 的 isImageId),而"要不要生效"永远是用户点的。

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'fs'
import { writeFileAtomic, writeJsonAtomic } from './store-file'
import { join } from 'path'
import { app } from 'electron'

/** 技能目录名。**严格白名单** —— 它会被拼进路径,`../` 之类一律拒(不是"清洗后使用")。 */
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/

/** 最多沉淀几个技能。技能会进她的上下文清单,几十个就开始互相干扰了。 */
export const MAX_LEARNED_SKILLS = 50
/** 单份技能正文上限。一份技能是"这类事怎么做"的操作手册,不是文档库。 */
export const MAX_SKILL_BODY = 8000
/** description 上限(它是模型决定"要不要加载这个技能"的唯一依据,进的是每次会话的清单)。 */
export const MAX_SKILL_DESC = 300

/** 一份技能的对外形状(设置页/秘书面板渲染它)。 */
export interface LearnedSkill {
  slug: string
  description: string
  /** 'active' 已批准(会被加载)| 'pending' 等你过目(SDK 看不到) */
  status: 'active' | 'pending'
  /** 正文(设置页展开时看)。 */
  body: string
}

/** 目录名合法吗(纯函数,可单测)。 */
export function isSkillSlug(v: unknown): v is string {
  return typeof v === 'string' && SLUG_RE.test(v)
}

/**
 * 拼一份 SKILL.md(YAML frontmatter + 正文)。`name`/`description` 是 SDK 认技能的必需字段。
 *
 * description 里的换行会被折掉:frontmatter 是 YAML,一个裸换行就能把后面的正文吃成字段,
 * 或者反过来伪造出新字段。
 */
export function buildSkillDoc(slug: string, description: string, body: string): string {
  const desc = description.replace(/\s+/g, ' ').trim().slice(0, MAX_SKILL_DESC)
  return `---\nname: ${slug}\ndescription: ${JSON.stringify(desc)}\n---\n\n${body.trim().slice(0, MAX_SKILL_BODY)}\n`
}

/**
 * 从 YAML frontmatter 里读回**某一个单行字段**(读不到回空串)。纯函数,可单测。
 *
 * 只认单行 `key: value`——不是一个真正的 YAML 解析器,块折叠(`|`/`>`)、多行值、嵌套结构一律
 * 读不到。够用是因为 Selena 自己写的 frontmatter(`buildSkillDoc`)从不产出这些形状;读**别处
 * 写的**文件(§见 `syncAgentsFromClaudeCode` 等"从 Claude Code 同步"入口)时按 UNTRUSTED
 * 处理,读不到就是空,调用方自己决定要不要因此跳过这一份——不在这里硬解析升级成真 YAML。
 */
export function parseFrontmatterField(doc: string, key: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(doc)
  if (!fm) return ''
  const re = new RegExp(`^${key}:\\s*(.+)$`, 'm')
  const line = re.exec(fm[1])
  if (!line) return ''
  const raw = line[1].trim()
  if (raw.startsWith('"')) {
    try {
      return String(JSON.parse(raw))
    } catch {
      return raw.replace(/^"|"$/g, '')
    }
  }
  return raw
}

/** 从 SKILL.md 里读回 description(读不到回空串)。纯函数,可单测。 */
export function parseSkillDesc(doc: string): string {
  return parseFrontmatterField(doc, 'description')
}

/** 正文(去掉 frontmatter)。 */
export function parseSkillBody(doc: string): string {
  return doc.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
}

// ── 目录 ─────────────────────────────────────────────────────────────────────

function root(): string {
  return join(app.getPath('userData'), 'learned-skills')
}

function skillsDir(): string {
  return join(root(), 'skills')
}

function pendingDir(): string {
  return join(root(), 'pending')
}

/**
 * 保证目录与 manifest 就位,返回 plugin 配置(失败回 null —— 加载不了技能不该让会话起不来)。
 *
 * **无条件启用**(不看 skillsEnabled):见文件头 ①。`skipMcpDiscovery` 让这个 plugin 永远不能
 * 偷带 MCP server 进来(MCP 的所有权留在 Selena 的 §4.2 管线里)。
 */
export function learnedSkillsPlugin(): { type: 'local'; path: string; skipMcpDiscovery: true } | null {
  try {
    mkdirSync(skillsDir(), { recursive: true })
    mkdirSync(pendingDir(), { recursive: true })
    const manifestDir = join(root(), '.claude-plugin')
    mkdirSync(manifestDir, { recursive: true })
    const manifest = join(manifestDir, 'plugin.json')
    if (!existsSync(manifest)) {
      writeJsonAtomic(manifest, { name: 'selena-learned', description: 'Skills Selena distilled from past work', version: '0.0.1' })
    }
    return { type: 'local', path: root(), skipMcpDiscovery: true }
  } catch {
    return null
  }
}

// ── 读 ───────────────────────────────────────────────────────────────────────

function readDoc(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** 已批准 + 待过目的全部技能(设置页/过目区)。永不抛。 */
export function listLearnedSkills(): LearnedSkill[] {
  const out: LearnedSkill[] = []
  try {
    for (const d of readdirSync(skillsDir(), { withFileTypes: true })) {
      if (!d.isDirectory() || !isSkillSlug(d.name)) continue
      const doc = readDoc(join(skillsDir(), d.name, 'SKILL.md'))
      if (!doc) continue
      out.push({ slug: d.name, description: parseSkillDesc(doc), status: 'active', body: parseSkillBody(doc) })
    }
  } catch {
    /* 目录还不存在 */
  }
  try {
    for (const f of readdirSync(pendingDir(), { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith('.md')) continue
      const slug = f.name.slice(0, -3)
      if (!isSkillSlug(slug)) continue
      const doc = readDoc(join(pendingDir(), f.name))
      if (!doc) continue
      out.push({ slug, description: parseSkillDesc(doc), status: 'pending', body: parseSkillBody(doc) })
    }
  } catch {
    /* 目录还不存在 */
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug))
}

/** 已批准的技能数(上限判定用)。 */
function activeCount(): number {
  try {
    return readdirSync(skillsDir(), { withFileTypes: true }).filter((d) => d.isDirectory() && isSkillSlug(d.name)).length
  } catch {
    return 0
  }
}

// ── 写 ───────────────────────────────────────────────────────────────────────

/**
 * 她写一份技能草稿(`save_skill` 工具)。**永远只写进 `pending/`** —— 生效要用户点头。
 *
 * 同名覆盖是刻意允许的:"这次又踩到同一类坑,把那份技能改准一点"是正常路径。已批准的同名技能
 * 不会被直接改掉(草稿另存在 pending),用户批准时才覆盖。
 */
export function saveSkillDraft(slug: unknown, description: unknown, body: unknown): { ok: boolean; reason?: string } {
  if (!isSkillSlug(slug)) return { ok: false, reason: 'slug' }
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) return { ok: false, reason: 'empty' }
  const desc = typeof description === 'string' ? description : ''
  if (!desc.trim()) return { ok: false, reason: 'desc' }
  if (activeCount() >= MAX_LEARNED_SKILLS) return { ok: false, reason: 'full' }
  try {
    mkdirSync(pendingDir(), { recursive: true })
    // 原子写:半截的 SKILL.md 会被注进**之后每一次**会话的提示里。
    writeFileAtomic(join(pendingDir(), `${slug}.md`), buildSkillDoc(slug, desc, text))
    return { ok: true }
  } catch {
    return { ok: false, reason: 'io' }
  }
}

/** 批准一份草稿:`pending/<slug>.md` → `skills/<slug>/SKILL.md`(从此会被加载)。 */
export function approveSkill(slug: unknown): { ok: boolean } {
  if (!isSkillSlug(slug)) return { ok: false }
  const from = join(pendingDir(), `${slug}.md`)
  if (!existsSync(from)) return { ok: false }
  if (activeCount() >= MAX_LEARNED_SKILLS && !existsSync(join(skillsDir(), slug))) return { ok: false }
  try {
    const dir = join(skillsDir(), slug)
    mkdirSync(dir, { recursive: true })
    renameSync(from, join(dir, 'SKILL.md'))
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

/** 删掉一份技能(草稿或已批准的都走这里 —— 用户在设置里点的)。 */
export function removeSkill(slug: unknown): { ok: boolean } {
  if (!isSkillSlug(slug)) return { ok: false }
  let hit = false
  for (const target of [join(pendingDir(), `${slug}.md`), join(skillsDir(), slug)]) {
    if (!existsSync(target)) continue
    try {
      rmSync(target, { recursive: true, force: true })
      hit = true
    } catch {
      /* best-effort */
    }
  }
  return { ok: hit }
}
