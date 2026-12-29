// 要续接的那段对话是不是这个引擎写的、是不是现在登着的这个账号开的。零 electron。
//
// 引擎那一问本机(ipc-context)和执行节点(node/headless-driver)各判各的盘;账号那一问只有本机问。
//
// 项目换过引擎之后,标签页里存的还是旧引擎的会话 id。远程的会话记录在 VM 上,控制面答不出来,
// 所以把 id 原样送过去、由节点判。
//
// 认得出是别家写的 ⇒ 开新会话并说明。谁都认不出(记录删了、项目从别的机器搬来)⇒ 照样拿去续,由引擎报
// 「接不上」:悄悄换成新会话的话,他不会知道前面聊的都不在了。

import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentEvent } from '../shared/agent'
import { engineSwitchedText } from '../shared/engines'
import type { HarnessRuntime } from '../shared/harness'
import { localTranscriptPath, readTail } from './bg-note-live'
import { codexHomeDir } from './codex-rollouts'
import type { SessionConfig } from './harness/driver'
import { extraStoreOwning } from './session-store'
import { claudeHomeDir, SAFE_SESSION_ID, sessionFileExists } from './transcript-dir'

/**
 * 盘上有没有这个 id 的 Codex 会话日志(`sessions/年/月/日/rollout-<时间>-<id>.jsonl`)。
 * 不问 app-server:建会话是同步的,而它的索引要先起进程拉一次才有东西(启动时也只拉最近的 200 段)。
 */
function codexRolloutExists(id: string, env: NodeJS.ProcessEnv): boolean {
  const home = codexHomeDir(env)
  return ['sessions', 'archived_sessions'].some((top) => {
    try {
      return (readdirSync(join(home, top), { recursive: true }) as string[]).some((n) => n.endsWith(`-${id}.jsonl`))
    } catch {
      return false
    }
  })
}

function claudeFileExists(cwd: string, id: string): boolean {
  if (sessionFileExists(cwd, id)) return true
  try {
    return sessionFileExists(realpathSync(cwd), id)
  } catch {
    return false
  }
}

function ownerOf(cwd: string, id: string, env: NodeJS.ProcessEnv): HarnessRuntime | null {
  if (!SAFE_SESSION_ID.test(id) || id.includes('..')) return null
  const extra = extraStoreOwning(cwd, id)?.runtime
  if (extra) return extra
  if (claudeFileExists(cwd, id)) return 'claude-code'
  return codexRolloutExists(id, env) ? 'codex' : null
}

/**
 * 这段会话该拿哪个 id 去续;换成新会话时先发一条说明,回 undefined。
 * `env` = 起 codex 用的那份环境(它的日志目录看那里面的 CODEX_HOME)。
 */
export function settleResume(
  s: Pick<SessionConfig, 'cwd' | 'runId' | 'resume'>,
  runtime: HarnessRuntime,
  env: NodeJS.ProcessEnv,
  emit: (event: AgentEvent) => void
): string | undefined {
  if (!s.resume) return undefined
  const owner = ownerOf(s.cwd, s.resume, env)
  if (owner === null || owner === runtime) return s.resume
  emit({ kind: 'notice', runId: s.runId, level: 'info', text: engineSwitchedText(owner, runtime) })
  return undefined
}

/** 账号 + 组织:同一个人换到另一个组织,历史也是换了一家看得到。 */
interface LoginId {
  accountUuid: string
  organizationUuid: string
}
function loginId(o: unknown): LoginId | null {
  const r = (o ?? {}) as Record<string, unknown>
  if (typeof r['accountUuid'] !== 'string' || !r['accountUuid']) return null
  return { accountUuid: r['accountUuid'], organizationUuid: typeof r['organizationUuid'] === 'string' ? r['organizationUuid'] : '' }
}

/** 会话日志里最后一条 `session-owner`。CLI 会反复把它补到文件末尾(量过 220 份大日志,都在最后 34KB 内),读尾巴就够。 */
function recordedOwner(path: string): LoginId | null {
  const lines = readTail(path)?.text.split('\n') ?? []
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (!line.startsWith('{"type":"session-owner"')) continue
    try {
      return loginId(JSON.parse(line))
    } catch {
      return null
    }
  }
  return null
}

/**
 * 这段 Claude 对话是不是用**别的账号**开的 —— 和此刻登着的订阅账号比。网关开的那种,CLI 记的归属是
 * `ANTHROPIC_AUTH_TOKEN`,自然也对不上。
 *
 * 为什么要自己判:CLI 只在它自己的命令行和官方客户端里拦,经 SDK 起的会话照发(SDK 0.3.356 实测),
 * 而续接会把整段历史发给现在这个账号所在的组织。拦不拦由调用方按设置定(ModelConfig.crossAccountResume)。
 *
 * 看不出来的一律答「不是」:日志里没有归属(旧 CLI 写的)、没登录、用环境变量里的令牌登录(那是谁的,这里不知道)。
 */
export function startedByOtherLogin(cwd: string, sessionId: string): boolean {
  if (!SAFE_SESSION_ID.test(sessionId) || process.env['CLAUDE_CODE_OAUTH_TOKEN']) return false
  const path = localTranscriptPath(cwd, sessionId)
  const owner = path && recordedOwner(path)
  if (!owner) return false
  let now: LoginId | null = null
  try {
    now = loginId((JSON.parse(readFileSync(join(claudeHomeDir(), '.claude.json'), 'utf8')) as Record<string, unknown>)['oauthAccount'])
  } catch {
    /* 没登录过 */
  }
  if (!now) return false
  if (owner.accountUuid !== now.accountUuid) return true
  return !!owner.organizationUuid && !!now.organizationUuid && owner.organizationUuid !== now.organizationUuid
}
