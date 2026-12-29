// 名单规则(`Bash(curl*)`、`mcp__github__*`)对一次工具调用的匹配 —— 从 permission-core 拆出来的
// (2026-11-15),好让 bash-rules 也能用而不和 permission-core 互相 import。对外照旧从
// permission-core / permission 导出。

import { mcpToolToken } from '../shared/mcp'

/**
 * Does one allow/deny rule match a tool name? Exact match (case-insensitive), or a
 * trailing-`*` prefix wildcard (`mcp__github__*`).
 *
 * Shared by BOTH permission surfaces — the butler's three tiers
 * ({@link ./butler-permissions.ts}, which re-exports this) and (per
 * MODEL-CONFIG-BACKLOG §5) the main chat's persistent allow/deny lists. One matcher,
 * so a rule the user types in either settings panel behaves identically. The rule
 * strings themselves are shaped/limited by `shared/perm-rules.ts`.
 *
 * A rule may also be ARGUMENT-SCOPED: `Bash(curl*)` matches only Bash calls whose
 * command starts with `curl`. Without this, "always allow curl" could only be
 * expressed as a bare `Bash` rule — i.e. every future command — which is exactly the
 * blanket approval the whole design refuses to hand out on one click. An
 * argument-scoped rule NEVER matches when the caller passes no `arg` (fail-closed:
 * a surface that doesn't know the command can't be talked into approving one).
 */
export function matchesToolRule(name: string, rule: string, arg?: string): boolean {
  const r = rule.trim().toLowerCase()
  if (!r) return false
  const scoped = /^([^()]+)\((.*)\)$/.exec(r)
  if (scoped) {
    if (typeof arg !== 'string') return false
    if (!matchesToolRule(name, scoped[1]))
      return false
    return matchesPattern(arg.replace(/\s+/g, ' ').trim().toLowerCase(), scoped[2].trim())
  }
  const n = name.toLowerCase()
  return n.startsWith('mcp__') && r.startsWith('mcp__') ? matchesMcpRule(n, r) : matchesPattern(n, r)
}

/**
 * 同一台服务器,Claude Code 报 `mcp__cc_gitlab__x`,Codex 报 `mcp__cc:gitlab__x`(见 shared/mcp.ts 的 `mcpToolToken`)。
 * 规则照着哪一种写的都得认,不然「永不允许」到了另一家就不作数。
 *
 * 两边都是原样的写法就照原样比:`cc:my.app` 和 `cc:my_app` 换过字符是同名的,一换就分不清了。
 */
function matchesMcpRule(name: string, rule: string): boolean {
  const star = rule.endsWith('*') ? '*' : ''
  const body = star ? rule.slice(0, -1) : rule
  const [n, r] = [name, body].map(mcpToolToken)
  return n !== name && r !== body ? matchesPattern(name, rule) : matchesPattern(n, r + star)
}

/** Exact match, or trailing-`*` prefix wildcard. Both sides already lowercased. */
function matchesPattern(value: string, pattern: string): boolean {
  if (!pattern) return false
  return pattern.endsWith('*') ? value.startsWith(pattern.slice(0, -1)) : value === pattern
}

/** Does any rule in the list match? (Absent/garbage list → no match.) */
export function matchesAnyToolRule(name: string, rules: string[] | undefined, arg?: string): boolean {
  return Array.isArray(rules) && rules.some((r) => matchesToolRule(name, r, arg))
}
