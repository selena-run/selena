// Selena 记的 Cursor 会话记录在哪、有哪些 —— 用量账两头共用(本机 usage-ledger.ts、节点 harness/node/usage-scan-cursor.ts)。
// **零 Electron**:节点 bundle 里没有它。目录怎么摆见 harness/cursor/cursor-log.ts 文件头;怎么算出摘要在 usage-scan.ts。

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

export interface CursorLogFile {
  path: string
  /** 这段会话的目录。日志正文里没有,在旁边的 meta.json 里。 */
  cwd?: string
  mtimeMs: number
  size: number
}

/** `root` 底下每段会话的 log.ndjson。读不到目录就是空。 */
export async function listCursorLogs(root: string): Promise<CursorLogFile[]> {
  let ids: string[]
  try {
    ids = await readdir(root)
  } catch {
    return []
  }
  const out: CursorLogFile[] = []
  for (const id of ids) {
    const path = join(root, id, 'log.ndjson')
    try {
      const st = await stat(path)
      const cwd = await cwdIn(join(root, id, 'meta.json'))
      out.push({ path, ...(cwd ? { cwd } : {}), mtimeMs: st.mtimeMs, size: st.size })
    } catch {
      /* 还没说过话 / 刚被删掉 —— 跳过 */
    }
  }
  return out
}

async function cwdIn(meta: string): Promise<string | undefined> {
  try {
    const cwd = (JSON.parse(await readFile(meta, 'utf8')) as { cwd?: unknown }).cwd
    return typeof cwd === 'string' && cwd ? cwd : undefined
  } catch {
    return undefined
  }
}
