// 项目换引擎 / 账号那一下(`project:set-engine`)的进行状态和结果。
//
// 状态按项目存、放在药丸上而不是浮层里:项目在 VM 上时 main 要去问那台机器,没开机的话要好几分钟,
// 等的时候人会关掉浮层、切到别的项目。没人看着的失败要另外说一声,不然就是点了没下文。
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { Harness, LayerSettings, ProjectList } from '../../shared/api'
import type { EnginePick } from '../../shared/engine-binding'
import { engineLabel } from '../../shared/engines'

interface Run {
  busy: boolean
  msg: string
  /** 换完之后这个项目那一层配置。同一个对象只该灌进浮层一次。 */
  done?: { layer: LayerSettings | undefined }
}

export interface EngineSwitch extends Run {
  pick: (to: EnginePick, here: Harness | undefined) => void
  clear: () => void
}

const IDLE: Run = { busy: false, msg: '' }

export function useEngineSwitch(o: {
  projectId: string
  projectName: string
  /** 浮层此刻开着(结果就写在里面)。 */
  open: boolean
  onProjects: (list: ProjectList) => void
  onNotice: (title: string, body: string, level: 'warn' | 'error') => void
}): EngineSwitch {
  const { projectId, projectName, open, onProjects, onNotice } = o
  const [runs, setRuns] = useState<Record<string, Run>>({})
  /** 此刻浮层开在哪个项目上。结果回来时看它,不看发起那一刻的。 */
  const shownRef = useRef<string | null>(null)
  const put = useCallback((id: string, run: Run): void => setRuns((m) => ({ ...m, [id]: run })), [])

  useLayoutEffect(() => {
    if (!open) return
    shownRef.current = projectId
    return () => {
      shownRef.current = null
      // 看过了:下次打开不该还是上回那句。还在等的留着。
      setRuns((m) => (m[projectId] && !m[projectId].busy ? { ...m, [projectId]: IDLE } : m))
    }
  }, [open, projectId])

  const pick = (to: EnginePick, here: Harness | undefined): void => {
    const was = here?.runtime ?? 'claude-code'
    const changing = to.runtime !== was
    const name = engineLabel(to.runtime)
    put(projectId, {
      busy: true,
      msg:
        here?.location === 'remote' && changing
          ? `正在问「${here.name}」那台机器上的 ${name} 能不能用。那台 VM 没开的话会先把它开起来,可能要几分钟。`
          : ''
    })
    const settle = (msg: string, bad: { title: string; level: 'warn' | 'error' } | null, layer?: Run['done']): void => {
      if (shownRef.current === projectId) return put(projectId, { busy: false, msg, ...(layer ? { done: layer } : {}) })
      put(projectId, IDLE)
      if (bad) onNotice(bad.title, msg, bad.level)
    }
    const failed = { title: `项目「${projectName}」没换成 ${name}`, level: 'error' as const }
    void window.api.project.setEngine(projectId, to).then(
      (r) => {
        onProjects(r.projects)
        const done = { layer: r.projects.projects.find((p) => p.id === projectId)?.layer }
        if (r.error) return settle(r.error, failed, done)
        const changed = changing ? `已换成 ${name}。新开的对话用它;已经开着的对话还在 ${engineLabel(was)} 上。` : ''
        settle(changed + (r.gap ?? ''), r.gap ? { title: `项目「${projectName}」的 ${name} 还差一步`, level: 'warn' } : null, done)
      },
      (e: unknown) => settle(`没换成:${e instanceof Error ? e.message : String(e)}`, failed)
    )
  }

  return { ...(runs[projectId] ?? IDLE), pick, clear: () => put(projectId, IDLE) }
}
