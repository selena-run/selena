// Codex 的会话日志在哪、有哪些 —— 用量账两头共用。**零 Electron**:节点上的那一份(harness/node/usage-scan-codex.ts)
// 也 import 它,而节点 bundle 里没有 electron。怎么从一份日志算出摘要在 usage-scan.ts 的 `scanCodexRollout`。

import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 日志根目录。`env` 要给「起 codex 时用的那份环境」:它往哪儿写,看的是那一份里的 CODEX_HOME。 */
export function codexHomeDir(env: NodeJS.ProcessEnv): string {
  return env['CODEX_HOME'] || join(homedir(), '.codex')
}

export interface CodexRollout {
  path: string
  mtimeMs: number
  size: number
}

/** CODEX_HOME 下所有 rollout:`sessions/` 按年/月/日分了三层,`archived_sessions/` 是平的。 */
export async function listCodexRollouts(base: string): Promise<CodexRollout[]> {
  const out: CodexRollout[] = []
  for (const top of ['sessions', 'archived_sessions']) {
    let names: string[]
    try {
      names = await readdir(join(base, top), { recursive: true })
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const path = join(base, top, name)
      try {
        const st = await stat(path)
        out.push({ path, mtimeMs: st.mtimeMs, size: st.size })
      } catch {
        /* 刚被删掉 / 刚归档走 / 权限不够 —— 跳过 */
      }
    }
  }
  return out
}
