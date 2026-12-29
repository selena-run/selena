// resume 一段会话时,把步骤清单的累加态从它的 JSONL 里重新折出来,给实时那份累加器垫底。
//
// 控制面(agent.ts、butler-session.ts)和执行节点(headless-query-driver.ts)共用 —— 所以这里
// 只许依赖 `transcript-dir` / `transcript-parse` 这两份已经在节点 bundle 里的东西,不碰 Electron。
// 为什么要垫底见 `replayTaskState` 的头注。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TaskAccum } from './agent-translate'
import { transcriptDirFor } from './transcript-dir'
import { replayTaskState } from './transcript-parse'

const SAFE_ID = /^[A-Za-z0-9._-]+$/

/**
 * 读 `<cwd 的会话目录>/<sessionId>.jsonl`,回放出截至此刻的步骤清单。
 *
 * 读不到 / 没有 / id 不合法 ⇒ 空数组,**永不抛** —— 这是锦上添花,不能因为它让会话开不起来;
 * 最坏情况就退回原来那种「任务 N」占位。
 */
export function resumedTasks(cwd: string, sessionId: string | undefined | null): TaskAccum[] {
  if (!sessionId || !SAFE_ID.test(sessionId) || sessionId.includes('..')) return []
  let raw: string
  try {
    raw = readFileSync(join(transcriptDirFor(cwd), `${sessionId}.jsonl`), 'utf8')
  } catch {
    return []
  }
  try {
    return replayTaskState(raw).tasks
  } catch (err) {
    console.warn('[resume-tasks] 回放步骤清单失败,退回空清单:', err)
    return []
  }
}
