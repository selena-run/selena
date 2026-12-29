// 开着的对话此刻各跑在哪个引擎上。
//
// 项目换了引擎,已经开着的对话还留在原来那个上,而标签上的 `runtime` 只记得**上回**是谁写的:会话还在不在(关过
// 项目、重新登录过、进程自己退了、界面重新载入过)只有主进程知道。所以不在这边记一份「还活着」,要用的时候问。
//
// 只在「标签上回的引擎」和「项目现在绑的引擎」不是同一个时才问 —— 其余的答案是什么都不影响界面
// (见 capsForTab 和下面的 engineOfNextTurn)。

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Harness, HarnessRuntime } from '../../shared/harness'
import type { Tab } from './chat-types'
import { harnessIdForProject, runtimeForHarness } from './harness-caps'

export type LiveEngines = ReadonlyMap<string, HarnessRuntime>

/** 没有要问的,或者还没问到(用 `===` 认,问到一张空表是另一个对象)。 */
const NONE: LiveEngines = new Map()

/**
 * 这段对话的**下一句**由哪个引擎跑。
 *
 * · `same`     没换过引擎,或者还没聊过。
 * · `still`    项目换了引擎,但这段的会话还开着:照旧在 `runtime` 上。
 * · `handover` 项目换了引擎,这段的会话已经不在(重启过、被回收):下一句由项目现在的引擎开一段新对话
 *              (主进程 `runTurn` 建会话取的就是它,旧 id 由 resume-owner.ts 认出来丢掉)。
 * · `asking`   换过,会话还在不在没问到。先按原来那个引擎显示。
 */
export interface NextTurnEngine {
  state: 'same' | 'still' | 'handover' | 'asking'
  runtime: HarnessRuntime
  /** 之前是哪个引擎聊的。 */
  was: HarnessRuntime
}

export function engineOfNextTurn(tab: Pick<Tab, 'id' | 'sessionId' | 'runtime'>, project: HarnessRuntime, live: LiveEngines): NextTurnEngine {
  const was = tab.runtime ?? 'claude-code'
  if (!tab.sessionId || was === project) return { state: 'same', runtime: project, was: project }
  if (live === NONE) return { state: 'asking', runtime: was, was }
  const running = live.get(tab.id)
  return running && running !== project ? { state: 'still', runtime: running, was } : { state: 'handover', runtime: project, was }
}

/** 哪几段对话值得问,连同会让答案变的那几样;没有就是空串。没归项目的标签按当前项目算(同 Composer)。 */
export function engineDrift(
  tabs: ReadonlyArray<Pick<Tab, 'id' | 'projectId' | 'runtime' | 'running'>>,
  projects: ReadonlyArray<{ id: string; harnessId?: string }>,
  harnesses: ReadonlyArray<Pick<Harness, 'id' | 'runtime'>>,
  currentProjectId: string
): string {
  return tabs
    .filter((t) => (t.runtime ?? 'claude-code') !== runtimeForHarness(harnessIdForProject(t.projectId || currentProjectId, projects), harnesses))
    .map((t) => `${t.id}:${t.runtime ?? ''}:${t.running}`)
    .join()
}

/**
 * 切到别的项目 / 对话就重新问一次:会话可能是没看着它的时候没的。
 * `refresh` 给「会话被拆了、标签上却什么都没变」的地方用(重新登录)。
 */
export function useLiveEngines(
  tabs: Parameters<typeof engineDrift>[0],
  projects: Parameters<typeof engineDrift>[1],
  harnesses: Parameters<typeof engineDrift>[2],
  currentProjectId: string,
  activeTabId: string
): { live: LiveEngines; refresh: () => void } {
  const [live, setLive] = useState(NONE)
  const drift = engineDrift(tabs, projects, harnesses, currentProjectId)
  const driftRef = useRef(drift)
  driftRef.current = drift
  const asked = useRef(0)
  const refresh = useCallback((): void => {
    const n = ++asked.current
    // 没有要问的就清掉:对话在新引擎上重建之后,旧答案还留着就又错了。
    if (!driftRef.current) return setLive(NONE)
    void window.api.agent
      .liveSessions()
      .then((list) => n === asked.current && setLive(new Map(list.map((s) => [s.runId, s.runtime]))))
      .catch((err: unknown) => {
        console.warn('[live-engines] 没问到哪些会话还开着,按项目的引擎显示:', err)
        // 一次都没问到过也得有个说法,不然 `asking` 一直挂着、模型单子永远不去问。
        if (n === asked.current) setLive((prev) => (prev === NONE ? new Map() : prev))
      })
  }, [])
  useEffect(refresh, [drift, currentProjectId, activeTabId, refresh])
  return { live, refresh }
}
