// ─────────────────────────────────────────────────────────────────────────────
// 目录信不信任,由用户在终端里定,Selena 不替他点
// ─────────────────────────────────────────────────────────────────────────────
//
// 仓库自带的 `.codex/`(config.toml 里的 MCP、hooks.json、命令规则)只有目录受信任时才生效。终端里的 codex
// 会先问「Trust this folder?」。经 app-server 走不问:实测 0.180.0(12-24,真二进制 + 隔离 CODEX_HOME),
//   · `thread/start` 带 `sandbox: workspace-write` ⇒ **立刻**往 config.toml 写 `trust_level = "trusted"`,
//     仓库自带的 MCP 命令当场执行 —— 打开一个陌生仓库说一句话就够了;
//   · `thread/start` 带 `read-only`、第一轮 `turn/start` 再带可写的 `sandboxPolicy` ⇒ 不写,MCP 不执行,发给模型的
//     权限说明照样是可写。AGENTS.md 和技能不受影响,早就受信任的目录也不变;
//   · `thread/resume` / `thread/fork` 带哪种沙箱都不写。
// 所以开线程一律用 CODEX_START_SANDBOX,可写的沙箱由第一轮带(codex-session 的 turnSettings)。
//
// 没生效的时候 Codex 会发一条 configWarning,但那条不带 threadId,认不出是哪段对话的。这里自己问一次再说。
//
// R7:不许 import electron。

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CodexEngine } from './codex-engine'
import type { SandboxMode, SandboxPolicy } from './codex-protocol.gen'

/** 开新线程用的沙箱,不分模式。⚠️ 换成可写的,等于替用户把目录点成受信任(见文件头)。 */
export const CODEX_START_SANDBOX: SandboxMode = 'read-only'

export const CODEX_UNTRUSTED_NOTICE =
  '这个项目自带 Codex 配置(.codex 里的 MCP、hook、子代理或命令规则),但你还没让 Codex 信任这个目录,所以没有生效。要用的话,在这个目录里开一次终端里的 codex,选信任,之后新开的对话就会带上。技能和 AGENTS.md 不受影响。'

/** config/read 的回包里只用这几格(完整的类型很大,不进 gen)。 */
interface ConfigLite {
  config?: { sandbox_workspace_write?: { network_access?: boolean; exclude_tmpdir_env_var?: boolean; exclude_slash_tmp?: boolean } | null } | null
}
interface ConfigLayersLite {
  layers?: Array<{ name?: { type?: string; dotCodexFolder?: string }; disabledReason?: string | null; config?: Record<string, unknown> | null }> | null
}

/**
 * 可写沙箱的那几个开关,照用户在 config.toml 的 `[sandbox_workspace_write]` 里配的填(没配 / 问不出来 = Codex 的默认)。
 * 逐轮带的策略是整份覆盖:写死的话,他配了 `network_access = true` 的,新对话从第一句起就断网;配了不许写 /tmp 的反而
 * 能写了。`writable_roots` 不用带,Codex 自己会并进去。没受信任的仓库自己写的不算 —— 回的是生效的那份。
 */
export async function codexWritablePolicy(engine: CodexEngine, cwd: string): Promise<SandboxPolicy> {
  const r = await engine.request<ConfigLite>('config/read', { cwd }).catch(() => null)
  const c = r?.config?.sandbox_workspace_write
  return {
    type: 'workspaceWrite',
    writableRoots: [],
    networkAccess: c?.network_access === true,
    excludeTmpdirEnvVar: c?.exclude_tmpdir_env_var === true,
    excludeSlashTmp: c?.exclude_slash_tmp === true
  }
}

/** 一台引擎里同一个目录只说一次。 */
const told = new WeakMap<CodexEngine, Set<string>>()

/**
 * 这个目录自带的 Codex 配置因为没受信任而没生效 ⇒ 回要说的那句;没有配置、已经受信任、说过了、问不出来 ⇒ undefined。
 * 只有技能的 `.codex` 不算:技能不看信任。他明着标过 `untrusted` 的也不说:已经表过态了,而且终端里的 codex 对
 * 标过的目录不再问,照着提示做走不通(0.180.0 真 TUI 实测)。
 */
export async function codexUntrustedNotice(engine: CodexEngine, cwd: string): Promise<string | undefined> {
  const seen = told.get(engine) ?? new Set<string>()
  if (seen.has(cwd)) return undefined
  try {
    const { layers } = await engine.request<ConfigLayersLite>('config/read', { cwd, includeLayers: true })
    const off = (layers ?? []).some((l) => {
      if (l.name?.type !== 'project' || !l.disabledReason || l.disabledReason.includes('marked as untrusted')) return false
      const dir = l.name.dotCodexFolder
      // 回包里只有 config.toml 的键;hook、规则、子代理是另外的文件。
      return Object.keys(l.config ?? {}).length > 0 || (!!dir && ['hooks.json', 'rules', 'agents'].some((f) => existsSync(join(dir, f))))
    })
    if (!off || seen.has(cwd)) return undefined
    told.set(engine, seen.add(cwd))
    return CODEX_UNTRUSTED_NOTICE
  } catch {
    return undefined
  }
}
