// ─────────────────────────────────────────────────────────────────────────────
// 用户自定义子代理(userData/agents.json)——设计文档 §3.P3(第 5 项)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 对应 SDK 的 `Options.agents?: Record<string, AgentDefinition>`(sdk.d.ts:1367)——今天
// "有哪些子代理"完全由 CLI 内置决定,这里补一个用户自己能定义的扩展点。
//
// 只收 UI 能配、且不会带来意外行为的那几个字段:`description`/`prompt`(必填)+
// `model`/`tools`/`disallowedTools`(可选)。`AgentDefinition` 还有 `mcpServers`/`skills`/
// `memory`/`observer`/`background`/`maxTurns` 等——**刻意不收**:这些要么需要额外的 UI
// (`mcpServers` 得挑用户已配的服务器)、要么是更冒险的行为改变(`background`/`maxTurns`),
// 属于"先做能立刻验收的最小集合"的范围裁剪,不是漏做。
//
// 名字复用 `isSkillSlug` 的校验规则(learned-skills.ts)——虽然这里的 name 只是 JSON 对象的
// key、不拼路径,没有路径穿越那层风险,但**同一条正则**排除了 `__proto__`/`constructor` 这类
// 会污染原型链的键(SLUG_RE 的字符集里没有下划线,这类名字天然过不了),没必要为子代理另起
// 一条更宽松的规则。

import { readFileSync, readdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { createWriter } from './store-file'
import { isSkillSlug, parseFrontmatterField } from './learned-skills'

/** UI 收的那部分 `AgentDefinition` 字段,`name` 之外单独存(它是 Record 的 key)。 */
export interface UserAgentDef {
  description: string
  prompt: string
  model?: string
  tools?: string[]
  disallowedTools?: string[]
}
export interface UserAgentView extends UserAgentDef {
  name: string
}

function agentsPath(): string {
  return join(app.getPath('userData'), 'agents.json')
}

function coerceDef(raw: unknown): UserAgentDef | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const description = typeof o['description'] === 'string' ? o['description'].trim() : ''
  const prompt = typeof o['prompt'] === 'string' ? o['prompt'].trim() : ''
  if (!description || !prompt) return null
  const model = typeof o['model'] === 'string' && o['model'].trim() ? o['model'].trim() : undefined
  const strs = (v: unknown): string[] | undefined => {
    if (!Array.isArray(v)) return undefined
    const list = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    return list.length > 0 ? list : undefined
  }
  return { description, prompt, model, tools: strs(o['tools']), disallowedTools: strs(o['disallowedTools']) }
}

// P4-2:原来 readAll()/writeAll() 每次现读现写、无中间态。`syncAgentsFromClaudeCode` 在
// 一次调用里循环读候选、只在结尾 `writeAll` 一次(同 user-hooks.ts 的 syncHooksFromClaudeCode
// 不一样,那个是循环里调 writeUserHook 逐条写)——但 `writeUserAgent`/`removeUserAgent`
// 各自独立调用时,连续两次快速调用(短时间内新建/改两个不同子代理)一样会互相踩掉对方
// 还没落盘的那次改动,补缓存统一解决。
let cache: Record<string, UserAgentDef> | null = null
const writer = createWriter(agentsPath, () => cache ?? {})

function readAll(): Record<string, UserAgentDef> {
  if (cache) return cache
  try {
    const raw = JSON.parse(readFileSync(agentsPath(), 'utf8'))
    const out: Record<string, UserAgentDef> = {}
    if (raw && typeof raw === 'object') {
      for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!isSkillSlug(name)) continue
        const def = coerceDef(v)
        if (def) out[name] = def
      }
    }
    cache = out
  } catch {
    cache = {}
  }
  return cache
}

function writeAll(all: Record<string, UserAgentDef>): void {
  cache = all
  writer.schedule()
}

/** 测试用:丢掉内存缓存,下次 `readAll()` 重新读盘。 */
export function __resetUserAgentsForTest(): void {
  cache = null
}

/** 结构化列出,按名字排序。 */
export function listUserAgents(): UserAgentView[] {
  return Object.entries(readAll())
    .map(([name, def]) => ({ name, ...def }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** 新建或改写一个子代理(同名覆盖,同 user-skills.ts 的理由——改一份是同一条操作)。 */
export function writeUserAgent(name: unknown, raw: unknown): { ok: boolean; reason?: string } {
  if (!isSkillSlug(name)) return { ok: false, reason: 'name' }
  const def = coerceDef(raw)
  if (!def) return { ok: false, reason: 'invalid' }
  const all = readAll()
  all[name] = def
  writeAll(all)
  return { ok: true }
}

/** 删掉一个子代理。 */
export function removeUserAgent(name: unknown): { ok: boolean } {
  if (!isSkillSlug(name)) return { ok: false }
  const all = readAll()
  if (!(name in all)) return { ok: false }
  delete all[name]
  writeAll(all)
  return { ok: true }
}

/**
 * 会话该传给 `Options.agents` 的值。省略(返回 undefined)而不是空对象——和 `sessionPlugins()`
 * 同一条"跟 SDK『没传这个字段』语义保持一致"的纪律,免得空对象和"没配"在某些引擎实现里
 * 表现不同。
 */
export function userAgentsForOptions(): Record<string, UserAgentDef> | undefined {
  const all = readAll()
  return Object.keys(all).length > 0 ? all : undefined
}

// ── 从 Claude Code 同步(同 mcp.ts 的 `syncClaudeCodeServers` 那条常态手动同步,不是升级迁移)──
//
// 真实 Claude Code 的子代理约定:`~/.claude/agents/<name>.md`,YAML frontmatter 带
// `name`/`description`/`tools`(逗号分隔的字符串,不是数组)/`model`,正文是 system prompt。
// 这条约定同 user-commands.ts 文件头那条免责声明的性质——来自公开文档,**没有在 Selena 里
// 跑起来实测过**。frontmatter 解析复用 `parseFrontmatterField`(单行字段,不是真 YAML),
// 读不到的字段一律当空,不因为解析不完整就整份拒收——只有 slug 和 description+正文这两样
// 是硬性门槛(同 `coerceDef`)。

/** 逗号/空白分隔的字符串 → 去空白后的数组;空结果一律 undefined(同 `coerceDef` 的其余字段)。 */
function splitToolsField(v: string): string[] | undefined {
  const list = v
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return list.length > 0 ? list : undefined
}

/** 读 `~/.claude/agents/*.md`,解析出候选定义。永不抛;单份文件解析失败只跳过那一份。 */
function readClaudeCodeAgents(): Array<{ name: string; def: UserAgentDef }> {
  const dir = join(homedir(), '.claude', 'agents')
  const out: Array<{ name: string; def: UserAgentDef }> = []
  let files: string[]
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.md'))
  } catch {
    return []
  }
  for (const f of files) {
    let doc: string
    try {
      doc = readFileSync(join(dir, f), 'utf8')
    } catch {
      continue
    }
    // frontmatter 的 `name` 优先;没写就退回文件名(去掉 .md)——两条路都要过 isSkillSlug。
    const fmName = parseFrontmatterField(doc, 'name')
    const name = fmName || f.slice(0, -3)
    if (!isSkillSlug(name)) continue
    const description = parseFrontmatterField(doc, 'description')
    const prompt = doc.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
    if (!description || !prompt) continue
    const model = parseFrontmatterField(doc, 'model') || undefined
    const tools = splitToolsField(parseFrontmatterField(doc, 'tools'))
    out.push({ name, def: { description, prompt, model, tools } })
  }
  return out
}

/**
 * 点一次「从 Claude Code 同步」做的事:读 `~/.claude/agents/`,把本地 `agents.json` 里还没有
 * 同名记录的那些加进来。已存在同名的一律跳过——**不覆盖用户后续的编辑**,同 MCP 那颗按钮的
 * 幂等承诺,可以放心多点。
 */
export function syncAgentsFromClaudeCode(): { added: string[]; alreadyPresent: string[] } {
  const all = readAll()
  const added: string[] = []
  const alreadyPresent: string[] = []
  for (const { name, def } of readClaudeCodeAgents()) {
    if (name in all) {
      alreadyPresent.push(name)
      continue
    }
    all[name] = def
    added.push(name)
  }
  if (added.length > 0) writeAll(all)
  return { added, alreadyPresent }
}
