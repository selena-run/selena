// ─────────────────────────────────────────────────────────────────────────────
// 用户自定义 hook 的存储(userData/hooks.json)——设计文档 §3.P3(第 7 项)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这个文件只管"落盘在 mac 上的哪个文件"——把一条 hook 描述变成真正会跑的 `HookCallback`
// 那部分逻辑是 ELECTRON-FREE 的(`headless-query-driver.ts` 也要用,VM 里没有 `electron`
// 模块),独立在 `hook-shell.ts` 里,同 permission-core.ts / permission.ts 那条分层理由。

import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { createWriter } from './store-file'
import { buildHooksFromList, isHookEvent } from './hook-shell'
import type { HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk'

/** 命令行本身的长度上限——纯粹防手滑粘贴了一整份脚本正文进这个理应是"一条命令"的字段。 */
const MAX_COMMAND_LEN = 4000

export interface UserHook {
  id: string
  event: HookEvent
  /** 工具名匹配(仅 PreToolUse/PostToolUse 一类事件有意义;其余事件里 SDK 会忽略它)。 */
  matcher?: string
  command: string
}

function hooksPath(): string {
  return join(app.getPath('userData'), 'hooks.json')
}

function coerce(raw: unknown): UserHook | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = typeof o['id'] === 'string' && o['id'] ? o['id'] : ''
  const event = o['event']
  const command = typeof o['command'] === 'string' ? o['command'].trim() : ''
  if (!id || !isHookEvent(event) || !command || command.length > MAX_COMMAND_LEN) return null
  const matcher = typeof o['matcher'] === 'string' && o['matcher'].trim() ? o['matcher'].trim() : undefined
  return { id, event, matcher, command }
}

// P4-2:原来 readAll()/writeAll() 每次现读现写、无中间态。`syncHooksFromClaudeCode` 会在
// 一次调用里循环调 `writeUserHook`(内部即 readAll→改→writeAll),接 createWriter 的去抖
// 之后若不补缓存,同一循环里后一次 `readAll()` 会读到磁盘上还没落盘的旧数组,把前一次刚加的
// 那条挤掉。补的这层缓存让循环内的读写全部命中同一份内存态。
let cache: UserHook[] | null = null
const writer = createWriter(hooksPath, () => cache ?? [])

function readAll(): UserHook[] {
  if (cache) return cache
  try {
    const arr = JSON.parse(readFileSync(hooksPath(), 'utf8'))
    cache = Array.isArray(arr) ? arr.map(coerce).filter((h): h is UserHook => h !== null) : []
  } catch {
    cache = []
  }
  return cache
}

function writeAll(hooks: UserHook[]): void {
  cache = hooks
  writer.schedule()
}

/** 测试用:丢掉内存缓存,下次 `readAll()` 重新读盘。 */
export function __resetUserHooksForTest(): void {
  cache = null
}

export function listUserHooks(): UserHook[] {
  return readAll()
}

/** 新建(`id` 为 null)或改写(`id` 命中已有条目)一条 hook。 */
export function writeUserHook(id: unknown, event: unknown, matcher: unknown, command: unknown): { ok: boolean; reason?: string } {
  if (!isHookEvent(event)) return { ok: false, reason: 'event' }
  const cmd = typeof command === 'string' ? command.trim() : ''
  if (!cmd) return { ok: false, reason: 'empty' }
  if (cmd.length > MAX_COMMAND_LEN) return { ok: false, reason: 'too-long' }
  const m = typeof matcher === 'string' && matcher.trim() ? matcher.trim() : undefined
  const all = readAll()
  if (typeof id === 'string' && id) {
    const idx = all.findIndex((h) => h.id === id)
    if (idx < 0) return { ok: false, reason: 'not-found' }
    all[idx] = { id, event, matcher: m, command: cmd }
  } else {
    all.push({ id: `hook-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, event, matcher: m, command: cmd })
  }
  writeAll(all)
  return { ok: true }
}

export function removeUserHook(id: unknown): { ok: boolean } {
  if (typeof id !== 'string' || !id) return { ok: false }
  const all = readAll()
  const next = all.filter((h) => h.id !== id)
  if (next.length === all.length) return { ok: false }
  writeAll(next)
  return { ok: true }
}

/**
 * 会话该传给 `Options.hooks` 的那一部分(还要跟 `permissionOptions()` 的 `PreToolUse`、
 * `makePreCompactHook` 那些用 `mergeHooks()` 并起来,见 `permission-core.ts`)。
 * 没有配置任何用户 hook 时返回 `{}`(空对象参与 `mergeHooks` 是幺元,不影响其它来源)。
 */
export function userHooksForOptions(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return buildHooksFromList(readAll())
}

// ── 从 Claude Code 同步(同 mcp.ts 的 `syncClaudeCodeServers`,常态手动同步,不是升级迁移)──
//
// 真实 Claude Code 的 hooks 落在 `~/.claude/settings.json` 的 `hooks` 字段,形状是
// `{ [event]: [ { matcher?, hooks: [ { type:'command', command, ... } ] } ] }`——**嵌套的
// 事件 → 匹配组 → 命令列表**,跟这里存的**扁平** `{event, matcher, command}[]` 不是一回事,
// 同步时要拍平。只认 `type:'command'`(SDK 的 hooks 联合体目前也只有这一种);`args`/`if`/
// `shell` 等字段——这些是"exec 形式不过 shell / 按条件过滤"这类更精细的控制,`hook-shell.ts`
// 的执行模型只有"一条 shell 命令"这一种,同步不进来的字段就丢,不是漏做。
//
// 只读**全局用户级** `~/.claude/settings.json`,不读项目 / local 那两层——跟 MCP 那颗按钮
// 只读 `~/.claude.json`(全局)而不管 `.mcp.json`(项目级)是同一个"同步的是全局 Claude Code
// 装机,不是当前项目"的范围。

/** `~/.claude/settings.json` 的 `hooks` 字段拍平成的一条。永不抛;单条解析失败跳过。 */
function readClaudeCodeHooks(): Array<{ event: string; matcher?: string; command: string }> {
  const out: Array<{ event: string; matcher?: string; command: string }> = []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'))
  } catch {
    return []
  }
  const hooks = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['hooks'] : undefined
  if (!hooks || typeof hooks !== 'object') return []
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (!isHookEvent(event) || !Array.isArray(groups)) continue
    for (const g of groups) {
      if (!g || typeof g !== 'object') continue
      const group = g as Record<string, unknown>
      const matcher = typeof group['matcher'] === 'string' && group['matcher'].trim() ? group['matcher'].trim() : undefined
      const cmds = group['hooks']
      if (!Array.isArray(cmds)) continue
      for (const h of cmds) {
        if (!h || typeof h !== 'object') continue
        const hh = h as Record<string, unknown>
        if (hh['type'] !== 'command') continue // exec 形式(args,无 shell)这里跑不了,跳过
        const command = typeof hh['command'] === 'string' ? hh['command'].trim() : ''
        if (!command || command.length > MAX_COMMAND_LEN) continue
        out.push({ event, matcher, command })
      }
    }
  }
  return out
}

// 用 JSON 数组而不是拼字符串当去重键——拼接分隔符(哪怕是空格)在 command 本身含分隔符时会
// 撞键(event="A" matcher="" command="B C" 和 event="A" matcher="B" command="C" 拼出同一个
// 字符串),JSON.stringify 保留了字段边界,不会有这个问题。
function hookDedupeKey(h: { event: string; matcher?: string; command: string }): string {
  return JSON.stringify([h.event, h.matcher ?? '', h.command])
}

/**
 * 点一次「从 Claude Code 同步」做的事:读 `~/.claude/settings.json` 的 `hooks`,把本地还没有
 * 完全一样一条(`event`+`matcher`+`command` 三者都相同)的加进来。hooks 没有天然的名字能当
 * 判重的键,只能按内容去重——同一条 CC 那边改了命令文本,会被当成"新的一条"加进来而不是覆盖
 * 旧的(旧的还在,需要自己删)——比误覆盖用户已经改过的本地副本更安全。
 */
export function syncHooksFromClaudeCode(): { added: number; alreadyPresent: number } {
  const existing = readAll()
  const seen = new Set(existing.map(hookDedupeKey))
  let added = 0
  let alreadyPresent = 0
  for (const h of readClaudeCodeHooks()) {
    const key = hookDedupeKey(h)
    if (seen.has(key)) {
      alreadyPresent++
      continue
    }
    seen.add(key)
    const res = writeUserHook(null, h.event, h.matcher, h.command)
    if (res.ok) added++
  }
  return { added, alreadyPresent }
}
