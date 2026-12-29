// 命令里的密钥 / sudo 怎么判 —— Codex(codex-secrets.ts)和 Cursor(cursor-secrets.ts)共用的那几句。
// 值怎么送进命令各引擎不一样,判法和说法要一样。R7:不许 import electron。
import { sudoCommandSites, sudoTargetOf, stripsEnvironment } from '../../shared/sudo-target'
import { placeholdersIn, SECRET_ENV_PREFIX } from '../../shared/secret-handles'
import { bashSecretRefs, REQUEST_HINT, type SecretVault } from '../secret-vault'

/** 弹管理员密码卡(并记审计)。 */
export type SudoPassword = (command: string, attempt: number, maxAttempts: number, signal: AbortSignal) => Promise<string | null>

/** 本机命令位置上的裸 sudo(beginAskpassSession 会接的那种)。 */
export function isLocalSudo(command: string): boolean {
  return sudoTargetOf(command)?.scope === 'local' && !stripsEnvironment(command) && sudoCommandSites(command).length > 0
}

/** 这条命令引用的密钥现在给不给得出来。给不出 → 说给模型听的原因;用户选过「记住」的当场激活。 */
export function secretProblem(vault: SecretVault, runId: string, command: string): string | null {
  const placeholder = placeholdersIn(command)[0]
  if (placeholder) return `命令里不要写 {{secret:${placeholder}}},改成 "$${SECRET_ENV_PREFIX}${placeholder}"(加双引号)—— 值由 Selena 在执行时注入环境变量。`
  const missing = bashSecretRefs(command).filter((n) => vault.get(runId, n) === undefined && !vault.activateRemembered(runId, n))
  return missing.length > 0 ? `密钥 ${missing.join('、')} 还没有提供。${REQUEST_HINT}` : null
}
