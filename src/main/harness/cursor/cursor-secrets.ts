// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的密钥注入 / 遮挡 + sudo 密码卡(主进程这头)
// ─────────────────────────────────────────────────────────────────────────────
//
// 命令要跑之前引擎必来问一次。判完是「批」的时候,这里把值、改写后的命令和遮挡规则打成一份 `CursorShellGrant`
// 随答复带给宿主,由它送进那一条命令(host/shell-secrets.ts)。值只走两个进程之间的管道,不落盘。
//
// 管不到的:Cursor 自己的读文件 / 搜索工具在工作区里不来问,输出也没有改的口子,所以用它们去读一份写过密钥的文件,
// 值会原样进对话。提示词里讲了不要这么做(session-prompt.ts);工作区外的读会来问,那种拒掉。
//
// R7:不许 import electron。

import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { SECRET_ENV_PREFIX, sortKeep } from '../../../shared/secret-handles'
import type { BrokerOutcome } from '../../approval-broker'
import { analyzeCall, namesOf, type SecretVault } from '../../secret-vault'
import { beginAskpassSession } from '../../sudo-askpass'
import { isLocalSudo, secretProblem, type SudoPassword } from '../shell-secrets'
import type { CursorShellGrant } from './cursor-protocol'

export interface CursorSessionSecrets {
  vault: SecretVault
  /** askpass 帮助脚本放在哪个目录。 */
  helperDir: string
  /** 缺席 = 不接 sudo。 */
  sudoPassword?: SudoPassword
}

export interface CursorSecretGate {
  /** 引用的密钥给不出来 → 说给模型听的原因。判之前、判之后各问一次(等卡的时候密钥可能被清掉)。 */
  problem(command: string): string | null
  /** 这个文件里写过密钥,不能让引擎自己读 → 原因。 */
  readProblem(path: string): string | null
  /** 批了:这条命令要带什么。普通命令 → undefined。做不成就抛。 */
  grant(toolCallId: string | undefined, command: string, outcome: BrokerOutcome): CursorShellGrant | undefined
  /** 命令跑完了,或者不会跑了。 */
  ended(toolCallId: string): void
  dispose(): void
}

export function createCursorSecretGate(opts: CursorSessionSecrets & { runId: string; cwd: string }): CursorSecretGate {
  const { vault, runId, cwd } = opts
  /** 开着的 sudo 密码通道。 */
  const open = new Map<string, () => void>()

  const ended = (id: string): void => {
    const close = open.get(id)
    open.delete(id)
    close?.()
  }

  return {
    problem: (command) => secretProblem(vault, runId, command),
    readProblem(path) {
      const hit = vault.secretFiles(runId).some(([p]) => resolve(cwd, p.replace(/^~(?=\/)/, homedir())) === resolve(cwd, path))
      return hit ? '这个文件里写过密钥,用读文件工具读会把值带进对话。要看就用 shell 命令(输出里的值会被遮住)。' : null
    },
    grant(toolCallId, command, outcome) {
      const use = analyzeCall('Bash', { command }, vault.secretFiles(runId))
      const names = namesOf(use)
      // 只认「允许」这一档,同 agent.ts:名单 / 「总是允许」放行的不替他弹密码框。
      const ask = outcome.behavior === 'allow' && outcome.via === 'card' && outcome.card?.behavior === 'allow' && outcome.forceAsk ? opts.sudoPassword : undefined
      const sudo = ask && isLocalSudo(command) ? ask : undefined
      if (names.length === 0 && !sudo) return undefined
      if (!toolCallId) throw new Error('Grok Build 没说这是哪一次命令,密钥和密码送不进去。')

      let run = command
      if (sudo) {
        ended(toolCallId)
        const life = new AbortController()
        const s = beginAskpassSession({ runId, command, signal: life.signal, helperDir: opts.helperDir, onPasswordNeeded: (attempt, max) => sudo(command, attempt, max, life.signal) })
        open.set(toolCallId, () => {
          // 命令结束了密码卡还挂着就撤掉。
          life.abort()
          s.dispose()
        })
        run = s.command
      }
      if (names.length === 0) return { original: command, command: run }
      for (const w of use.writes) vault.noteSecretFile(runId, w, use.refs)
      return {
        original: command,
        // Cursor 的 shell 会把变量和函数带到下一条:放进子 shell,命令里拿值另存的变量跟着它一起没。
        command: `(\n${run}\n)`,
        env: { ...Object.fromEntries(use.refs.map((n) => [`${SECRET_ENV_PREFIX}${n}`, vault.get(runId, n) ?? ''])), [`${SECRET_ENV_PREFIX}NAMES`]: use.refs.join(' ') },
        mask: vault.rulesFor(runId, names).map((r) => [r.needle, r.mark]),
        keep: sortKeep(use.keep)
      }
    },
    ended,
    dispose() {
      for (const id of [...open.keys()]) ended(id)
    }
  }
}
