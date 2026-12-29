// ─────────────────────────────────────────────────────────────────────────────
// 自定义 slash 命令(userData/commands-plugin/commands/*.md)——设计文档
// §3.P3(第 6 项)。
// ─────────────────────────────────────────────────────────────────────────────
//
// Claude Code 的 plugin 约定里,`commands/<name>.md` 这份文件本身就是一条 `/<name>` 命令
// (frontmatter 的 `description` 给命令一句说明,正文是这条命令展开成的 prompt 模板)——
// 和 `.claude-plugin/skills/<slug>/SKILL.md` 平级的另一种 plugin 内容,同一套发现机制。
// ⚠️ 这条约定来自公开的 Claude Code 插件文档,**没有在 Selena 里跑起来实测过**(同
// 设计文档 开头那条免责声明的性质:静态确认,不是抓包验证)。
//
// 文件规则原样复用 learned-skills.ts:slug 白名单、frontmatter 读写都是同一套 YAML 子集
// 约定,没有理由为命令重抄一遍正则——`buildSkillDoc` 多写的那个 `name:` 字段对命令文件
// 无害(未知 frontmatter 键会被忽略),没必要为了"命令没有 name 字段"这点差异专门分叉。
//
// 不像用户技能(受 `skillsEnabled` 开关控制),自定义命令**无条件启用**——它只是一段预置的
// prompt 文本,风险等级和用户自己在输入框里打字一样,不需要额外的总开关。

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { writeFileAtomic, writeJsonAtomic } from './store-file'
import { isSkillSlug, buildSkillDoc, parseSkillDesc, parseSkillBody } from './learned-skills'

function root(): string {
  return join(app.getPath('userData'), 'commands-plugin')
}
function commandsDir(): string {
  return join(root(), 'commands')
}
function commandDoc(slug: string): string {
  return join(commandsDir(), `${slug}.md`)
}

export interface UserCommand {
  slug: string
  description: string
  body: string
}

/**
 * 保证目录+manifest 就位,返回 plugin 配置。**无条件启用**(不受开关控制,见文件头),但
 * **一份命令都没有时返回 null**——不然每个会话都要为一份空 plugin 走一次发现,还会让
 * "没配任何 P3 扩展点 ⇒ `sessionPlugins()` 是 `undefined`" 这条既有不变式失守(mcp.test.ts
 * 钉的正是这条)。和 `learnedSkillsPlugin()` 的"无条件"不完全一样——那边的"产品功能"
 * 就算暂时零技能,目录本身也代表一个在场的能力;自定义命令没有这层含义,空目录就该是空转。
 */
export function commandsPluginConfig(): { type: 'local'; path: string; skipMcpDiscovery: true } | null {
  try {
    mkdirSync(commandsDir(), { recursive: true })
    const hasAny = readdirSync(commandsDir()).some((f) => f.endsWith('.md') && isSkillSlug(f.slice(0, -3)))
    if (!hasAny) return null
    const manifestDir = join(root(), '.claude-plugin')
    mkdirSync(manifestDir, { recursive: true })
    const manifest = join(manifestDir, 'plugin.json')
    if (!existsSync(manifest)) {
      writeJsonAtomic(manifest, { name: 'selena-commands', description: 'User-defined slash commands', version: '0.0.1' })
    }
    return { type: 'local', path: root(), skipMcpDiscovery: true }
  } catch {
    return null
  }
}

/** 结构化列出用户自己配的命令,按 slug 排序。永不抛。 */
export function listUserCommands(): UserCommand[] {
  const out: UserCommand[] = []
  try {
    for (const f of readdirSync(commandsDir(), { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith('.md')) continue
      const slug = f.name.slice(0, -3)
      if (!isSkillSlug(slug)) continue
      let doc: string
      try {
        doc = readFileSync(join(commandsDir(), f.name), 'utf8')
      } catch {
        continue
      }
      out.push({ slug, description: parseSkillDesc(doc), body: parseSkillBody(doc) })
    }
  } catch {
    /* 目录还不存在 */
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug))
}

/** 新建或改写一条命令(同名覆盖是刻意允许的,同 `writeUserSkill` 的理由)。 */
export function writeUserCommand(slug: unknown, description: unknown, body: unknown): { ok: boolean; reason?: string } {
  if (!isSkillSlug(slug)) return { ok: false, reason: 'slug' }
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) return { ok: false, reason: 'empty' }
  const desc = typeof description === 'string' ? description : ''
  if (!desc.trim()) return { ok: false, reason: 'desc' }
  try {
    mkdirSync(commandsDir(), { recursive: true })
    writeFileAtomic(commandDoc(slug), buildSkillDoc(slug, desc, text))
    return { ok: true }
  } catch {
    return { ok: false, reason: 'io' }
  }
}

/** 删掉一条命令。 */
export function removeUserCommand(slug: unknown): { ok: boolean } {
  if (!isSkillSlug(slug)) return { ok: false }
  const doc = commandDoc(slug)
  if (!existsSync(doc)) return { ok: false }
  try {
    rmSync(doc, { force: true })
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

// ── 从 Claude Code 同步(同 mcp.ts 的 `syncClaudeCodeServers`,常态手动同步,不是升级迁移)──
// 真实 Claude Code 的自定义命令约定:`~/.claude/commands/<name>.md`,frontmatter `description`
// + 正文是 prompt 模板——文件格式和这里的 commands-plugin 是**同一套**(文件头已经点明),
// 所以不需要额外转换,直接读文件名当 slug、`parseSkillDesc`/`parseSkillBody` 原样搬过来。

/**
 * 点一次「从 Claude Code 同步」做的事:读 `~/.claude/commands/`,把本地还没有同名 slug 的
 * 命令写进来。已存在同名的跳过——不覆盖用户后续的编辑,同 MCP/agents 两颗按钮的幂等承诺。
 */
export function syncCommandsFromClaudeCode(): { added: string[]; alreadyPresent: string[] } {
  const dir = join(homedir(), '.claude', 'commands')
  const existing = new Set(listUserCommands().map((c) => c.slug))
  const added: string[] = []
  const alreadyPresent: string[] = []
  let files: string[]
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.md'))
  } catch {
    return { added, alreadyPresent }
  }
  for (const f of files) {
    const slug = f.slice(0, -3)
    if (!isSkillSlug(slug)) continue
    if (existing.has(slug)) {
      alreadyPresent.push(slug)
      continue
    }
    let doc: string
    try {
      doc = readFileSync(join(dir, f), 'utf8')
    } catch {
      continue
    }
    const description = parseSkillDesc(doc)
    const body = parseSkillBody(doc)
    if (!description || !body) continue
    const res = writeUserCommand(slug, description, body)
    if (res.ok) added.push(slug)
  }
  return { added, alreadyPresent }
}
