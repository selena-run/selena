// ─────────────────────────────────────────────────────────────────────────────
// MCP server registry + secrets — MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// The authoritative MCP config. Specs live in `userData/mcp.json`; secret env values
// are encrypted with Electron `safeStorage` in `userData/mcp-secrets.json` and NEVER
// leave the main process (the renderer sees only which secret NAMES are set). Servers
// are injected explicitly into query()'s `mcpServers` — with `settingSources:[]` +
// `strictMcpConfig:true`, only these explicit servers load (no disk/allow-rule bleed).
//
// Transports: stdio (local servers like Trilium) + SSE/HTTP (remote, url + headers;
// secret values are injected into headers). The claude.ai connector proxy (OAuth'd
// hosted MCP) remains a follow-up.

import { homedir } from 'os'
import { createHash, randomBytes } from 'crypto'
import { writeJsonAtomic } from './store-file'
import { mkdirSync, readdirSync, readFileSync, statSync, type Dirent } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { secretBox } from './secret-box'
import { createSecretStore } from './secret-store'
import type { McpSdkServerConfigWithInstance, McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import type { McpFlags, McpServerInput, McpServerView, McpSyncResult, McpTransport, McpTrustTier } from '../shared/mcp'
import { findMcpServer, resolveSessionMcp } from '../shared/mcp'
import { resolveProjectSkill } from '../shared/harness'
import { integrationByMcpKey, integrationMcpServers } from './integrations/registry'
import { createButlerToolsServer, type ButlerToolsCtx } from './butler-tools'
import { learnedSkillsPlugin, listLearnedSkills } from './learned-skills'
import { commandsPluginConfig } from './user-commands'
import { listUserSkills } from './user-skills'
import { supersederOf } from './mcp-supersede'
import { projectLayer } from './projects'
import type { WireMcpServer, WireSkillFile, WireSkillPlugin } from './harness/driver'

interface McpServerSpec extends McpServerInput {
  id: string
}

const TIERS = new Set<McpTrustTier>(['readonly', 'office', 'ops'])
const TRANSPORTS = new Set<McpTransport>(['stdio', 'sse', 'http'])

function specsPath(): string {
  return join(app.getPath('userData'), 'mcp.json')
}

// ── spec persistence (plain JSON, coerced fail-safe) ──────────────────────────
function coerceSpec(raw: unknown): McpServerSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = typeof o['id'] === 'string' ? o['id'] : ''
  const name = typeof o['name'] === 'string' ? o['name'] : ''
  const command = typeof o['command'] === 'string' ? o['command'] : ''
  const url = typeof o['url'] === 'string' ? o['url'] : ''
  const tp: McpTransport = TRANSPORTS.has(o['transport'] as McpTransport) ? (o['transport'] as McpTransport) : 'stdio'
  // Require id+name, plus a command (stdio) or a url (sse/http).
  if (!id || !name || (tp === 'stdio' ? !command : !url)) return null
  const args = Array.isArray(o['args']) ? o['args'].filter((x): x is string => typeof x === 'string') : []
  const secretEnvNames = Array.isArray(o['secretEnvNames'])
    ? o['secretEnvNames'].filter((x): x is string => typeof x === 'string')
    : []
  const strMap = (v: unknown): Record<string, string> => {
    const out: Record<string, string> = {}
    if (v && typeof v === 'object') for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string') out[k] = val
    return out
  }
  const trustTier: McpTrustTier = TIERS.has(o['trustTier'] as McpTrustTier) ? (o['trustTier'] as McpTrustTier) : 'ops'
  return {
    id,
    name,
    transport: tp,
    command,
    args,
    url,
    env: strMap(o['env']),
    headers: strMap(o['headers']),
    secretEnvNames,
    trustTier,
    enabled: o['enabled'] === true
  }
}

function readSpecs(): McpServerSpec[] {
  try {
    const arr = JSON.parse(readFileSync(specsPath(), 'utf8'))
    if (!Array.isArray(arr)) return []
    return arr.map(coerceSpec).filter((s): s is McpServerSpec => s !== null)
  } catch {
    return []
  }
}

function writeSpecs(specs: McpServerSpec[]): void {
  writeJsonAtomic(specsPath(), specs)
}

// ── secrets (secret-box-encrypted; key = `${serverId}::${envName}`) ───────────
// path/available/read/write/decrypt 这一层下沉到了 `secret-store.ts`(P2-5);这里只留
// `${serverId}::${envName}` 这个复合键形状。
const secrets = createSecretStore('mcp-secrets.json')

function readSecrets(): Record<string, string> {
  return secrets.read()
}
/** false = 拒写(密钥文件读不出来,覆写会抹掉别的密钥 —— 见 secret-store 的 write)或写盘失败。 */
function writeSecrets(map: Record<string, string>): boolean {
  return secrets.write(map)
}
function secretKey(id: string, name: string): string {
  return `${id}::${name}`
}

export function secretsAvailable(): boolean {
  return secrets.available()
}

function getSecret(id: string, name: string): string | null {
  return secrets.decrypt(readSecrets()[secretKey(id, name)])
}
function hasSecret(id: string, name: string): boolean {
  return Boolean(readSecrets()[secretKey(id, name)])
}

// ── public API (called by ipc.ts) ────────────────────────────────────────────
function toView(s: McpServerSpec): McpServerView {
  return { ...s, secretsSet: s.secretEnvNames.filter((n) => hasSecret(s.id, n)) }
}

export function listServers(): McpServerView[] {
  return readSpecs().map(toView)
}

function normalizeInput(raw: unknown): McpServerInput | null {
  // Validate via coerceSpec with a placeholder id, then drop the id.
  const s = raw && typeof raw === 'object' ? coerceSpec({ ...(raw as object), id: '__x' }) : null
  if (!s) return null
  const { id: _drop, ...input } = s
  void _drop
  return input
}

export function addServer(raw: unknown): McpServerView[] {
  const input = normalizeInput(raw)
  if (input) {
    const specs = readSpecs()
    // ⚠️ 光靠 `Date.now()` 当 id 会撞:两次 addServer 落在同一毫秒(测试里很容易踩到,快速
    // 连点"添加"在真实使用里也不是不可能)就会造出两条同 id 的记录——`removeServer`/
    // `updateServer` 按 id 过滤时会把**两条都当中**,表现为"删一个、两个都没了"(2026-08-30
    // 在 P4 的回归里现场抓到)。补一段随机尾巴,碰撞概率降到可忽略。
    specs.push({ ...input, id: `mcp-${Date.now()}-${randomBytes(4).toString('hex')}` })
    writeSpecs(specs)
  }
  return listServers()
}

export function updateServer(id: unknown, raw: unknown): McpServerView[] {
  const input = normalizeInput(raw)
  if (typeof id === 'string' && input) {
    writeSpecs(readSpecs().map((s) => (s.id === id ? { ...input, id } : s)))
  }
  return listServers()
}

export function removeServer(id: unknown): McpServerView[] {
  if (typeof id === 'string') {
    writeSpecs(readSpecs().filter((s) => s.id !== id))
    // Drop its secrets too.
    const secrets = readSecrets()
    let changed = false
    for (const k of Object.keys(secrets))
      if (k.startsWith(`${id}::`)) {
        delete secrets[k]
        changed = true
      }
    if (changed) writeSecrets(secrets)
  }
  return listServers()
}

export function toggleServer(id: unknown, enabled: unknown): McpServerView[] {
  if (typeof id === 'string') {
    writeSpecs(readSpecs().map((s) => (s.id === id ? { ...s, enabled: enabled === true } : s)))
  }
  return listServers()
}

/** Store (or clear) an encrypted secret value. Returns false if secure storage is unavailable or the store refused the write (unreadable file). */
export function setSecret(id: unknown, name: unknown, value: unknown): boolean {
  if (typeof id !== 'string' || typeof name !== 'string' || typeof value !== 'string') return false
  const secrets = readSecrets()
  const key = secretKey(id, name)
  if (value === '') {
    delete secrets[key]
    return writeSecrets(secrets)
  }
  if (!secretsAvailable()) return false
  try {
    secrets[key] = secretBox.encryptString(value).toString('base64')
    return writeSecrets(secrets)
  } catch {
    return false
  }
}

// ── global flags(ops mode;`inheritCc` 已砍,§10 第 4 条拍板 (a)——见文件尾的迁移函数)──
function flagsPath(): string {
  return join(app.getPath('userData'), 'mcp-flags.json')
}
export function getFlags(): McpFlags {
  try {
    const o = JSON.parse(readFileSync(flagsPath(), 'utf8'))
    return { opsMode: o?.opsMode === true, skillsEnabled: o?.skillsEnabled === true }
  } catch {
    return { opsMode: false, skillsEnabled: false }
  }
}
export function setFlags(raw: unknown): McpFlags {
  const cur = getFlags()
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const next: McpFlags = {
    opsMode: typeof o['opsMode'] === 'boolean' ? (o['opsMode'] as boolean) : cur.opsMode,
    skillsEnabled: typeof o['skillsEnabled'] === 'boolean' ? (o['skillsEnabled'] as boolean) : cur.skillsEnabled
  }
  writeJsonAtomic(flagsPath(), next, false)
  return next
}
export function opsModeEnabled(): boolean {
  return getFlags().opsMode
}

/**
 * Selena's local skills plugin dir (userData/skills-plugin). Users drop skill folders
 * under skills/ inside it (standard Claude Code skill layout). Returns the plugin
 * config for query() when enabled, else null. Created on demand with a minimal
 * manifest so the SDK accepts it; skipMcpDiscovery keeps MCP ownership with Selena
 * (a plugin can never smuggle servers past the §4.2 pipeline).
 */
export function skillsPluginConfig(): { type: 'local'; path: string; skipMcpDiscovery: true } | null {
  if (!getFlags().skillsEnabled) return null
  const dir = join(app.getPath('userData'), 'skills-plugin')
  try {
    mkdirSync(join(dir, 'skills'), { recursive: true })
    const manifest = join(dir, '.claude-plugin', 'plugin.json')
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    try {
      readFileSync(manifest, 'utf8')
    } catch {
      writeJsonAtomic(manifest, { name: 'selena-skills', description: 'Selena local skills', version: '0.0.1' })
    }
    return { type: 'local', path: dir, skipMcpDiscovery: true }
  } catch {
    return null
  }
}

/**
 * 一个会话该加载哪些 plugin。**两处会话(主对话、秘书)+ 能力探测共用同一份** —— 否则「能力总览」
 * 报的不是真话,或者秘书拿不到主对话有的技能。
 *
 * 三个来源刻意分开:
 *  - `skillsPluginConfig()`  用户自己的扩展点(userData/skills-plugin),受 `skillsEnabled` 开关控制
 *  - `learnedSkillsPlugin()` 她自己沉淀的技能,**无条件启用**(产品功能,不该藏在一个默认关的
 *    开关后面;未批准的草稿在 pending/ 里,SDK 发现不了 —— 见 learned-skills.ts 文件头)
 *  - `commandsPluginConfig()` 用户自定义的 slash 命令(P3,设计文档 §3.P3
 *    第 6 项),**无条件启用**(同 learned-skills:只是预置的一段 prompt 文本,风险等级不需要
 *    单独一个总开关)——秘书会话也走这个函数,所以自定义命令对秘书同样生效,这是刻意的
 *    (不像子代理/hooks/工具白名单,那三项只接进主对话,见 agent.ts)。
 *
 * 三者都带 `skipMcpDiscovery`:plugin 永远不能偷带 MCP server 绕过 §4.2 管线。
 * 返回 undefined(而不是空数组)是为了和 SDK 的"没传这个字段"语义一致。
 */
export function sessionPlugins(): Array<{ type: 'local'; path: string; skipMcpDiscovery: true }> | undefined {
  const list = [skillsPluginConfig(), learnedSkillsPlugin(), commandsPluginConfig()].filter(
    (p): p is { type: 'local'; path: string; skipMcpDiscovery: true } => p !== null
  )
  return list.length > 0 ? list : undefined
}

/**
 * 会话里**可能**被加载的全部技能名——`slug`,和 `buildSkillDoc` 写进 frontmatter 的 `name`
 * 是同一个字符串(`Options.skills` 按这个匹配)。只列真的会被加载的那些:用户自己的技能受
 * `skillsEnabled` 开关控制(关着就是一份都没有),她沉淀的技能只算 `status:'active'`
 * 那批(草稿在 `pending/`,SDK 本来就发现不了)。
 */
export function listAllSkillNames(): Array<{ name: string; description: string }> {
  const out: Array<{ name: string; description: string }> = []
  if (getFlags().skillsEnabled) {
    for (const s of listUserSkills()) out.push({ name: s.slug, description: s.description })
  }
  for (const s of listLearnedSkills()) {
    if (s.status === 'active') out.push({ name: s.slug, description: s.description })
  }
  return out
}

/**
 * 会话该传什么 `skills`。**主对话、秘书、能力探测三处共用**——理由和上面 `sessionPlugins()`
 * 一样:分叉了就会静默漂开(设计文档 §3.P0 就是核出这条分叉才补的)。
 *
 * 省略这个键**不等于**关技能——SDK 原话:"omitted (default): no SDK auto-configuration.
 * The CLI's own defaults still apply, so this is not 'skills off.'"——但等于让主对话跟着
 * CLI 默认值走,而秘书/探测显式传了 `'all'`,两边配置不保证一致。
 *
 * 默认(没有 `ctx.projectId`,或项目层一个技能都没关)仍是 `'all'`(设计文档
 * §6 第 2 条那次拍板延续下来的行为)。**只有项目层关了至少一个技能**时才切换成显式白名单
 * (`listAllSkillNames()` 减去被关掉的那些)——用户在项目工具条那颗药丸(project-engine.tsx)
 * 里勾选,省的是"模型要看一遍每份技能的 frontmatter"这份 token(sdk.d.ts 的用量明细按
 * `skillFrontmatter` 逐份计价,不是零成本)。⚠️ 只在**建会话那一刻**生效——SDK 没有给
 * `skills` 配一个像 `setMcpServers` 那样的控制协议方法,中途在这儿改了不会热推给正在跑的
 * 会话,得等下一次新开对话(shared/harness.ts `HarnessLayer.skills` 的文档已经说明这条)。
 * `skills` 也不是沙箱,是上下文过滤器:不在清单里的技能只是模型看不见、Skill 工具拒绝调,
 * 文件仍在盘上、仍能被 Read/Bash 读到。
 */
export function sessionSkills(ctx: { projectId?: string } = {}): string[] | 'all' {
  const projLayer = ctx.projectId ? projectLayer(ctx.projectId) : undefined
  if (!projLayer?.skills) return 'all'
  const all = listAllSkillNames()
  const enabled = all.filter((s) => resolveProjectSkill(s.name, projLayer))
  return enabled.length === all.length ? 'all' : enabled.map((s) => s.name)
}

// ── P0′ 主体:技能内容过 wire 给执行节点(设计文档 §3.P0′、§6 第 4 条拍板)──

/**
 * 单次 `buildSkillsForWire()` 总共愿意过 wire 的**原始**字节数上限(base64 之后再涨 33%)。
 *
 * ⚠️ **2 MiB → 32 MiB(2026-09-03)。** 老注释写的是「技能是纯文本,体积比 MCP 密钥大但仍是
 * 小量」——这个前提对**带附件的技能**已经不成立了,而它失效的方式是静默的:`tt-a1i/archify`
 * 一份技能 192 个文件 / 6.93 MiB,在 2 MiB 预算下只有 58 个文件上得了车,`schemas/` 7 个只活
 * 下来 1 个,而 SKILL.md 通篇在说「读 schemas/ 里的 schema」。32 MiB 和 skills-github.ts 的
 * `MAX_SKILL_BYTES` 是**同一个数**:一份技能能装多大只该有一个答案,两头对不上就会出现
 * "本机装得进、远程用不了"这种查不动的差异。
 */
const SKILLS_WIRE_BUDGET_BYTES = 32 * 1024 * 1024

/**
 * 单个文件的上限。超过的**跳过并记账**(不截断:半个 .mjs 比没有更坏)。
 * 和 wire 那一侧对齐:8 MiB 原始 ≈ 11.2 MiB base64,仍在节点 ws 单帧上限(16 MiB)之内。
 */
const SKILLS_WIRE_FILE_MAX_BYTES = 8 * 1024 * 1024

/** 清单 + 内容,`buildSkillsForWire()` 的产物。 */
export interface SkillsWire {
  /** 过 wire 的清单(`create` 随身带,小)。 */
  plugins: WireSkillPlugin[]
  /** 内容,`sha256(hex) → base64`。**全集**——这一次真要送哪几个由 remote-client 按连接决定。 */
  blobs: Record<string, string>
  /** 没上车的文件(超单文件上限 / 超总预算 / 读不出来),相对路径。调用方负责让它可见。 */
  skipped: string[]
}

/**
 * 递归读一个 plugin 目录下 `subdirs` 列出的那几个子目录,填清单 + 内容。**永不抛**——读盘
 * 失败的单个文件当跳过处理(记进 `budget.skipped`),不影响其余文件。
 *
 * ⚠️ **不再跳二进制、不再按 utf8 读**(2026-09-03)。老实现两条都错在同一个假设上:「技能=一篇
 * 文本」。带附件的技能里有字体、图标、模板、`.png` 素材,`looksBinary()` 跳掉它们等于装了个
 * 缺件的技能;而对**文本**文件按 utf8 读再按 utf8 写,遇到 CRLF 之外的东西也未必逐字节还原。
 * 现在一律 `readFileSync` 成 Buffer、按 sha256 内容寻址、base64 过 wire —— 二进制和文本走
 * 同一条路,没有"哪一类会被悄悄漏掉"这回事。
 *
 * 只读点名的 `subdirs`(`.claude-plugin`/`skills`),不是整个 plugin 目录:learned-skills 的
 * `pending/` 就躺在同一个根下(草稿,SDK 发现不了,见 learned-skills.ts 文件头②)——沙箱内
 * 那份没必要跟着过 wire,漏读不是 bug 是刻意的。
 *
 * `skipSkillDir`(可选):`skills/` 这个子目录**直接子层**的目录名(=技能 slug)如果命中它,
 * 整个技能目录连内容都不读——远程会话没有 `Options.skills` 这种建会话之后能改的过滤器
 * (见 `sessionSkills` 文档),项目层关掉的技能只能靠"根本不把内容送上 VM"来省 token 和
 * wire 字节。只在遍历 `skills`(不含 `.claude-plugin`)这一层的直接子目录时生效。
 */
function readSkillPluginFiles(
  dir: string,
  subdirs: string[],
  budget: { left: number; skipped: string[]; blobs: Record<string, string> },
  skipSkillDir?: (slug: string) => boolean
): Record<string, WireSkillFile> {
  const out: Record<string, WireSkillFile> = {}
  const walk = (abs: string, rel: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of entries) {
      const childAbs = join(abs, d.name)
      const childRel = `${rel}/${d.name}`
      if (d.isDirectory()) {
        if (rel === 'skills' && skipSkillDir?.(d.name)) continue
        walk(childAbs, childRel)
        continue
      }
      // symlink 不是 isFile(),天然落在这一句外面 —— 和 skills-github.ts 那侧剔 mode 120000
      // 同一个理由(照读会把"链接目标那行字"当文件内容送过去)。
      if (!d.isFile()) continue
      try {
        const st = statSync(childAbs)
        if (st.size > SKILLS_WIRE_FILE_MAX_BYTES || st.size > budget.left) {
          budget.skipped.push(childRel)
          continue
        }
        const data = readFileSync(childAbs)
        const sha = createHash('sha256').update(data).digest('hex')
        // 同一份内容在两个 plugin 里各有一份(或同一份技能里重复的素材)时只送一次 —— 内容
        // 寻址顺手带来的去重,不是刻意优化。预算也只扣一次。
        if (!(sha in budget.blobs)) {
          budget.blobs[sha] = data.toString('base64')
          budget.left -= st.size
        }
        const exec = (st.mode & 0o111) !== 0
        out[childRel] = { sha, size: st.size, ...(exec ? { exec: true } : {}) }
      } catch {
        budget.skipped.push(childRel)
      }
    }
  }
  for (const sub of subdirs) walk(join(dir, sub), sub)
  return out
}

/**
 * 该会话过 wire 给执行节点的 plugin 内容(P0′,设计文档 §3.P0′;
 * P3 第 6 项把自定义命令也搭上了同一趟车——见下)。**只有远程 driver 调**——本机走
 * `sessionPlugins()` 直接指真实目录,不需要读内容。
 *
 * 名字仍叫「Skills」是历史遗留(P0′ 首切时只有技能),`SessionConfig.skills` 这个 wire 字段
 * 的形状(`WireSkillPlugin[]`,一个 plugin 一份 `{name, files}`)本来就跟"是不是技能"无关,
 * 犯不着为了改个名字牵一遍 driver.ts/headless-query-driver.ts 的文档和字段名——两边都已经
 * 更新成"技能 plugin **与自定义命令 plugin**"的说法。
 *
 * 三个来源与 `sessionPlugins()` 同一套判据(开关/无条件启用),各自读自己的一个内容子目录
 * (技能读 `skills/`,命令读 `commands/`)。**只有真的含至少一份内容文件才纳入**——用户没配
 * 任何技能/命令时,不必为一份只有清单、没有内容的空 plugin 建一次 wire 往返和节点侧的临时目录。
 *
 * 项目层关掉的技能(`ctx.projectId` → `HarnessLayer.skills`)**整个目录都不读**,不是读完
 * 了再靠 VM 侧的 `Options.skills` 过滤——远程 driver 一直硬编码 `skills: 'all'`
 * (headless-query-driver.ts),没有对应 `sessionSkills()` 白名单的那条路,唯一能省下这份
 * token/wire 字节的办法就是让内容压根不上车。命令(`commands/`)不受这个过滤——项目层的
 * `skills` 只管技能,不管自定义命令。
 */
export function buildSkillsForWire(ctx: { projectId?: string } = {}): SkillsWire {
  const projLayer = ctx.projectId ? projectLayer(ctx.projectId) : undefined
  const skipSkillDir = projLayer?.skills ? (slug: string): boolean => !resolveProjectSkill(slug, projLayer) : undefined
  const budget = { left: SKILLS_WIRE_BUDGET_BYTES, skipped: [] as string[], blobs: {} as Record<string, string> }
  const sources: Array<{ name: string; plugin: { path: string } | null; contentDir: string; skip?: (slug: string) => boolean }> = [
    { name: 'selena-skills', plugin: skillsPluginConfig(), contentDir: 'skills', skip: skipSkillDir },
    { name: 'selena-learned', plugin: learnedSkillsPlugin(), contentDir: 'skills', skip: skipSkillDir },
    { name: 'selena-commands', plugin: commandsPluginConfig(), contentDir: 'commands' }
  ]
  const plugins: WireSkillPlugin[] = []
  for (const { name, plugin, contentDir, skip } of sources) {
    if (!plugin) continue
    const files = readSkillPluginFiles(plugin.path, ['.claude-plugin', contentDir], budget, skip)
    if (Object.keys(files).some((p) => p.startsWith(`${contentDir}/`))) plugins.push({ name, files })
  }
  if (budget.skipped.length > 0) {
    console.warn(
      `[mcp] 技能/命令过 wire 时跳过了 ${budget.skipped.length} 个文件(单份超 ${SKILLS_WIRE_FILE_MAX_BYTES} 字节,或超出 ${SKILLS_WIRE_BUDGET_BYTES} 字节总预算):`,
      budget.skipped
    )
  }
  // ⚠️ blobs 里可能有清单**没引用**的块吗?不会:每一块都是某个 out[childRel] 的 sha。反过来
  //    "清单引用了但 blobs 里没有"也不会 —— 两者在同一次循环里写。这条不变式是节点侧
  //    "缺块就整份不挂"那条降级的前提,别在这里引入第三条路径破坏它。
  return { plugins, blobs: budget.blobs, skipped: budget.skipped }
}

/**
 * 读到的形状总是 stdio/sse/http 三档之一,**不会**是 `McpServerConfig` 里 SDK 那第四档
 * (`type:'sdk'`,in-process、带一个不可序列化的 instance)——`readInheritedCc` 自己的逻辑
 * 从没构造过那一档。类型上单独声明一份(不用完整的 `McpServerConfig`),否则下游按
 * `config.type === 'stdio'` 判完之后,另一支还是"三选一里可能是 sdk 那档"的宽类型,访问
 * `url`/`headers` 会被判成"不是所有分支都有"。
 */
type InheritedMcpConfig =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'sse' | 'http'; url: string; headers: Record<string, string> }

/** Read the user's local Claude Code MCP servers (~/.claude.json `mcpServers`). Entries
 *  are already SDK-shaped configs; keyed `cc:<name>` and treated as office-tier.
 *  故意读**系统**的 `homedir()/.claude.json`,不是 Selena 自己的 `claudeHomeDir()`。 */
function readInheritedCc(): Array<{ key: string; name: string; config: InheritedMcpConfig }> {
  try {
    const raw = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8'))
    const servers = raw?.mcpServers
    if (!servers || typeof servers !== 'object') return []
    const out: Array<{ key: string; name: string; config: InheritedMcpConfig }> = []
    for (const [name, cfg] of Object.entries(servers as Record<string, unknown>)) {
      if (!cfg || typeof cfg !== 'object') continue
      const c = cfg as Record<string, unknown>
      // Claude Code's stdio entries usually OMIT `type` (just command/args/env). The
      // SDK's config union tolerates a missing stdio type, but sse/http MUST carry it;
      // normalize so every inherited entry is unambiguous regardless of CC's shorthand.
      let config: InheritedMcpConfig
      if (typeof c['url'] === 'string') {
        config = { type: c['type'] === 'sse' ? 'sse' : 'http', url: c['url'] as string, headers: (c['headers'] as Record<string, string>) ?? {} }
      } else if (typeof c['command'] === 'string') {
        config = { type: 'stdio', command: c['command'] as string, args: (c['args'] as string[]) ?? [], env: (c['env'] as Record<string, string>) ?? {} }
      } else {
        continue // neither url nor command → not a usable server
      }
      out.push({ key: `cc:${name}`, name, config })
    }
    return out
  } catch {
    return []
  }
}

// ── 从 Claude Code 同步(§10 第 11 条,推翻第 4 条拍板 (a) 里"升级时一次性固化")──────────
//
// 「继承 Claude Code 的 MCP」这条自动路早砍了:配置真相只有 mcp.json 一处,`~/.claude.json`
// 平时改什么都不会自动影响 Selena。这里补的是一个**常态、随时能点、可以点很多次**的手动
// 同步工具(设置/扩展页一个按钮),不是升级时才跑一次的迁移——想什么时候从本机 Claude Code
// 里再捞一遍新增的服务器,自己点一下就行,不用等下次升级、也不需要落一个"提示文件"下次开
// 设置页才读到(点了直接拿到结果,同步返回)。

/**
 * 点一次「从 Claude Code 同步」按钮做的事:读 `~/.claude.json` 里的 `mcpServers`,把这台机器
 * mcp.json 里还没有的那些(按 `cc:<name>` 这个 id 判重)加进来,默认开启。已经在表里的(不管
 * 是上次同步带过来的还是用户自己手动加的同名 id)原样跳过——**不覆盖用户后续的编辑**,同一台
 * 服务器同步 N 次只在第一次真的写盘,天然幂等,可以放心让用户随手多点。
 */
export function syncClaudeCodeServers(): McpSyncResult {
  // 插件用 `tools.supersede` 声明取代了的不同步(mcp-supersede.ts)—— 同步进来只是徒增一条打不通的服务器。
  const specs = readSpecs()
  const existingIds = new Set(specs.map((s) => s.id))
  const added: string[] = []
  const alreadyPresent: string[] = []
  const skipped: McpSyncResult['skipped'] = []
  for (const { key, name, config } of readInheritedCc()) {
    const by = supersederOf(name)
    if (by) {
      skipped.push({ name, ...by })
      continue
    }
    if (existingIds.has(key)) {
      alreadyPresent.push(name)
      continue
    }
    const spec: McpServerSpec =
      config.type === 'stdio'
        ? { id: key, name, transport: 'stdio', command: config.command, args: config.args, url: '', env: config.env, headers: {}, secretEnvNames: [], trustTier: 'office', enabled: true }
        : { id: key, name, transport: config.type, command: '', args: [], url: config.url, env: {}, headers: config.headers, secretEnvNames: [], trustTier: 'office', enabled: true }
    specs.push(spec)
    added.push(name)
  }
  if (added.length > 0) writeSpecs(specs)
  return { added, alreadyPresent, skipped, servers: specs.map(toView) }
}

/** Build the `mcpServers` map for query() (secrets decrypted here; inherited CC merged). */
/**
 * 一个会话该注入哪些 MCP server。**每建一个会话调一次**,所以 `ctx` 里的东西是这个会话自己的。
 *
 * `projectId`:进程内的 selena server 用它决定 `remember(scope:'project')` 写到哪个项目。
 * ⚠️ **必须是参数,不能在工具体里读 `currentProjectId()`** —— 那是"屏幕上那个项目",而后台项目的
 * 会话照样能调工具,于是记忆会落到错误的项目下(这正是多项目那轮立的规矩:项目是请求参数)。
 * 秘书不传 —— 她不属于任何项目,`scope:'project'` 对她会被如实拒掉。
 *
 * `overrides`(§6.5.7 的会话层):`serverId → true|false`,缺席就往上问项目层(`ctx.projectId`
 * 对应的 `projLayer.mcp`),项目层也没写就用这台 server 自己的全局 `enabled`——会话 → 项目 →
 * 全局同一份判据是 `resolveSessionMcp`(shared/mcp.ts),别在这儿另写一份。**只用于本机
 * driver 建会话 / 热切换时重建"想要的全集"**——两处调用都需要同一份算法(否则「开会话那一刻
 * 的名单」和「后来热切换出来的名单」对同一份覆盖表会给出两个不同的答案)。`selena` 那颗进程内
 * server 不受它影响 —— 它不是用户能关的东西,漏了它秘书工具会当场消失(§6.5.5 的 ⚠️ 那条实测)。
 */
/**
 * `buildMcpServers` 的**用户定义那部分**,剪成过 wire 到执行节点的形状(P4,§6.5.3/§8)。
 *
 * 只挑用户自己在 mc.json 里配的 stdio/sse/http 三档——扔掉 `'selena'`(in-process 函数,
 * 没法 JSON 序列化,而且那本来就是"这台机器自己的"能力,VM 有它自己的宿主执行 server)
 * 和 `inheritCc` 继承来的那些(本机 Claude Code 的配置,VM 里没有对应的东西,而且那条
 * 继承路本身就在 §8 的待办里等着被砍——不值得现在费劲往 VM 上搬一份)。
 *
 * ⚠️ 密钥已经解出来在 `config.env`/`config.headers` 里——和 `buildMcpServers` 完全一样的
 * 判据(P4 拍板过:VM 端不落盘,只进这段会话的进程内存,见 `driver.ts` 的 `WireMcpServer`
 * 文档)。多带的 `name`/`trustTier` 是给节点侧权限门用的(同一处文档)。
 */
export function buildMcpServersForWire(
  ctx: { projectId?: string } = {},
  overrides: Record<string, boolean> = {}
): Record<string, WireMcpServer> {
  // §6.5.3 交集链的「项目」这一级从这儿接进来 —— `ctx.projectId` 之前被 `void` 掉,项目层
  // 关掉的服务器于是在真实会话里"又跟随全局开了"(2026-09-01 真 bug)。`resolveSessionMcp`
  // 是会话→项目→全局同一份判据,和会话 MCP 列表 UI(`App.tsx` 的 `McpChip`)共用,不再各写一份。
  const projLayer = ctx.projectId ? projectLayer(ctx.projectId) : undefined
  const out: Record<string, WireMcpServer> = {}
  for (const s of readSpecs()) {
    if (!resolveSessionMcp(s, projLayer, { mcp: overrides })) continue
    if (s.transport === 'stdio') {
      const env: Record<string, string> = { ...s.env }
      for (const name of s.secretEnvNames) {
        const v = getSecret(s.id, name)
        if (v) env[name] = v
      }
      out[s.id] = { name: s.name, trustTier: s.trustTier, config: { type: 'stdio', command: s.command, args: s.args, env } }
    } else {
      const headers: Record<string, string> = { ...s.headers }
      for (const name of s.secretEnvNames) {
        const v = getSecret(s.id, name)
        if (v) headers[name] = v
      }
      out[s.id] = { name: s.name, trustTier: s.trustTier, config: { type: s.transport, url: s.url, headers } }
    }
  }
  return out
}

export function buildMcpServers(
  ctx: ButlerToolsCtx = {},
  overrides: Record<string, boolean> = {}
): Record<string, McpServerConfig> {
  // `WireMcpServer.config` 和 `McpServerConfig` 的 stdio/http/sse 三档逐字段同形——结构兼容,
  // 这里只是抽掉外层包的 name/trustTier(那两个是 wire 那一半专属的,SDK 类型没有也不需要)。
  const out: Record<string, McpServerConfig> = {}
  for (const [id, w] of Object.entries(buildMcpServersForWire(ctx, overrides))) out[id] = w.config
  // 继承 Claude Code 的 MCP(`~/.claude.json`)那条自动路已经砍掉了(§10 第 4 条拍板 (a))——
  // 配置真相现在只有 mcp.json 这一处。想同步进来的服务器由用户在设置页点「从 Claude Code
  // 同步」手动带过来(`syncClaudeCodeServers()`,§10 第 11 条,写进这张表,真实的 spec,走
  // 上面这个循环),不需要现读 `~/.claude.json` 这一步。
  // Selena's OWN in-process tool layer (the 秘书 tools). An `sdk`-type server that runs in
  // THIS process and calls Selena's native functions directly — no subprocess, no transport,
  // never in ~/.claude.json. Always present; classified `builtin` in the permission pipeline.
  for (const [k, v] of Object.entries(buildInProcessMcpServers(ctx))) if (!(k in out) || k === 'selena') out[k] = v
  return out
}

/**
 * 只要进程内的那几台(`selena` + 已连接的集成),每次现造新实例。Codex / ACP 会话经 McpHttpBridge
 * 用的就是这一份(多引擎 P3):用户自配的 stdio / http 不在里面,见 harness/session-mcp.ts 的说明。
 */
export function buildInProcessMcpServers(ctx: ButlerToolsCtx = {}): Record<string, McpSdkServerConfigWithInstance> {
  const out: Record<string, McpSdkServerConfigWithInstance> = { selena: createButlerToolsServer(ctx) }
  // 外部集成(插件)的进程内 server。只挂已连接的;秘书那台只挂作者标了 butler 的(见 ButlerToolsCtx.integrationWrites)。
  for (const [k, v] of Object.entries(integrationMcpServers({ butler: !ctx.integrationWrites, session: ctx.session, projectId: ctx.projectId }))) if (!(k in out)) out[k] = v
  return out
}

/** Resolve an MCP server key (the `mcp__<key>__tool` segment) to name + trust tier.
 *  Inherited CC servers → office (always confirm). Unknown key → null → strictest.
 *  `key` 是从工具名里切出来的就把 `tool` 也带上(见 {@link findMcpServer})。 */
export function getMcpServerMeta(key: string, tool?: string): { name: string; trustTier: McpTrustTier } | null {
  // Selena's own in-process tools — reversible local actions on Selena's own data.
  if (key === 'selena') return { name: '助理', trustTier: 'builtin' }
  // 外部集成:按 office 档登记(兜底 = 写要问);读 / 写的细分由 permission-core 的 gate.toolClass 按工具判。
  // 刻意不报 readonly:秘书那边 readonly 档是整台 server 放行(butler-permissions),会把写工具也放过去。
  const integ = integrationByMcpKey(key)
  if (integ) return { name: integ.name, trustTier: 'office' }
  const s = findMcpServer(readSpecs(), key, tool)
  if (s) return s
  if (key.startsWith('cc:')) return { name: `${key.slice(3)}(本机 CC)`, trustTier: 'office' }
  return null
}
