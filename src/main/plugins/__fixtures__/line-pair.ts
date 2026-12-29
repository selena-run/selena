// 单测用的插件专线:进程内一对假端口,行为照 MessageChannelMain —— 异步投递、过一遍 structuredClone、
// close 之后两头都不再收。
import type { HostLine } from '../host-runtime'
import type { MainLine } from '../host-session'

export function linePair(): { main: MainLine; host: HostLine } {
  let closed = false
  const toMain: Array<(m: never) => void> = []
  const toHost: Array<(m: never) => void> = []
  const deliver = (cbs: Array<(m: never) => void>, m: unknown): void => {
    if (closed) return
    const copy = structuredClone(m) as never
    setImmediate(() => !closed && cbs.forEach((f) => f(copy)))
  }
  const close = (): void => {
    closed = true
  }
  return {
    main: { post: (m) => deliver(toHost, m), onMessage: (cb) => void toMain.push(cb as (m: never) => void), close },
    host: { post: (m) => deliver(toMain, m), onMessage: (cb) => void toHost.push(cb as (m: never) => void), close }
  }
}
