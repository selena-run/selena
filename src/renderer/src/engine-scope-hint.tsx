// 设置项在别的引擎上管不管用的那行说明。多数设置是随 Claude Agent SDK 的会话选项传下去的;Codex 接上了其中一部分
// (main/harness/codex/codex-user-setup.ts、codex-user-hooks.ts)—— 不写明的话,用别的引擎的人会以为设了就管用。
import type { ReactNode } from 'react'
import { creatableRuntimes, engineLabel } from '../../shared/engines'
import type { HarnessRuntime } from '../../shared/harness'

/** 除 Claude Code(和 `also` 里那些)以外能选的引擎,「Codex」/「Codex、Cursor」;一个都没有时是空串。 */
export function otherEngineNames(also: readonly HarnessRuntime[] = []): string {
  return creatableRuntimes()
    .filter((r) => r !== 'claude-code' && !also.includes(r))
    .map(engineLabel)
    .join('、')
}

/**
 * 「只对 X 的对话生效」。`also` = 除 Claude Code 以外也接上了的引擎;能选的引擎全接上了就什么都不显示。
 * `children` 接在后面,说清别的引擎上实际会怎样;不给就用「不读这项设置」。
 */
export function EngineScopeHint({ also = [], children }: { also?: readonly HarnessRuntime[]; children?: (others: string) => ReactNode }) {
  const others = otherEngineNames(also)
  if (!others) return null
  return (
    <span className="settings__hint" data-engine-scope="">
      只对 {(['claude-code', ...also] as HarnessRuntime[]).map(engineLabel).join('、')} 的对话生效。{children ? children(others) : `${others} 的对话不读这项设置。`}
    </span>
  )
}

/** 这个引擎也读这项设置,但有几处不一样。没有这种引擎可选时不显示。 */
export function EngineDiffHint({ runtime, children }: { runtime: HarnessRuntime; children: ReactNode }) {
  if (!creatableRuntimes().includes(runtime)) return null
  return (
    <span className="settings__hint" data-engine-diff={runtime}>
      {engineLabel(runtime)} 的对话:{children}
    </span>
  )
}
