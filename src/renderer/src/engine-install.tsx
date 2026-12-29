// 「由 Selena 装」的引擎(Cursor 的 SDK)在设置里怎么装:按一下开始,装着的时候问进度。
//
// 两处用:节点卡的检测那一行(engine-detect-row.tsx)、「引擎和账号」(engine-accounts.tsx)。安装在主进程里跑,
// 关掉设置页也会继续,再打开时接着显示进度。装好之后登录状态也变了,两处的登录行靠 `onEngineInstalled` 重新问一次。
import { useCallback, useEffect, useState } from 'react'
import type { EngineInstall } from '../../shared/engine-detect'
import { ENGINES } from '../../shared/engines'
import type { HarnessRuntime } from '../../shared/harness'

const POLL_MS = 1500

const listeners = new Set<(runtime: HarnessRuntime) => void>()

/** 某个引擎刚装好。返回撤销函数。 */
export function onEngineInstalled(cb: (runtime: HarnessRuntime) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export interface EngineInstallCtl {
  installing: boolean
  /** 装着 / 装完 / 没装成时给人看的那句;没什么可说 → null。 */
  note: { text: string; bad?: boolean } | null
  start: () => Promise<void>
}

export function useEngineInstall(runtime: HarnessRuntime): EngineInstallCtl {
  const self = ENGINES[runtime].selfInstall === true
  const [install, setInstall] = useState<EngineInstall | null>(null)
  /** 这次打开之后看着装的:几天前装好的不用再报一次喜。 */
  const [watched, setWatched] = useState(false)
  const [why, setWhy] = useState('')
  const installing = install?.phase === 'installing'

  useEffect(() => {
    if (!self) return
    let alive = true
    void window.api.harness.engineInstallState(runtime).then(
      (s) => {
        if (!alive || !s) return
        setInstall(s)
        if (s.phase === 'installing') setWatched(true)
      },
      () => {}
    )
    return () => {
      alive = false
    }
  }, [runtime, self])

  useEffect(() => {
    if (!installing) return
    let alive = true
    const timer = setInterval(() => {
      void window.api.harness.engineInstallState(runtime).then(
        (s) => {
          if (!alive || !s || s.phase === 'installing') return
          setInstall(s)
          if (s.phase === 'done') for (const cb of [...listeners]) cb(runtime)
        },
        () => {}
      )
    }, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [installing, runtime])

  const start = useCallback(async (): Promise<void> => {
    setWhy('')
    setWatched(true)
    try {
      setInstall(await window.api.harness.engineInstall(runtime))
    } catch (e) {
      setWhy(`安装没跑起来:${e instanceof Error ? e.message : String(e)}`)
    }
  }, [runtime])

  const { label } = ENGINES[runtime]
  const note = why
    ? { text: why, bad: true }
    : installing
      ? { text: `正在用 npm 下载 ${label} 组件,几十秒到几分钟。关掉设置也会继续。` }
      : install?.phase === 'failed'
        ? { text: `没装成:${install.error}`, bad: true }
        : install?.phase === 'done' && watched
          ? { text: `${label} 组件装好了(${install.version})。` }
          : null
  return { installing, note, start }
}
