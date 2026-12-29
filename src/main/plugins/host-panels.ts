// `ctx.panels` 在插件宿主进程里的那一半(方案 设计文档 §3)。每个插件一份。
//
//   定义  插件登记的 appliesTo / render / runAction / on*,函数留在这里,主进程只拿到标题和「有没有」
//   实例  一个面板 × 一个项目,给插件的就是 PanelInstance。主进程说要显示 / 取卡 / 发动作时没有就建
//
// refresh() 和 log().append() 都先攒着,同一个定时器每 100ms 冲一次:日志在前、refresh 在后,
// 所以插件「先写日志再 refresh」时,卡到的时候日志已经在了。
//
// ⚠️ 跑在 utilityProcess 里,import 的规矩同 host-runtime.ts。

import type { PanelActionInput, PanelInstance, PanelProject, PluginPanelDef, PluginPanels } from '../../plugin-api'
import { LOG_LIMITS, LogBatch } from '../../shared/log-lines'
import { isPanelId } from '../../shared/plugins'
import { CALL_PANEL_ACTION, CALL_PANEL_APPLIES, CALL_PANEL_CLOSE, CALL_PANEL_HIDE, CALL_PANEL_RENDER, CALL_PANEL_SHOW, PANELS_PER_PLUGIN } from './protocol'

export interface HostPanelsDeps {
  /** 单向发给主进程(`panels.*`)。 */
  fire(method: string, params: unknown): void
  /** 记进插件日志。 */
  warn(text: string): void
}

export interface HostPanels {
  api: PluginPanels
  call(method: string, p: Record<string, unknown>): Promise<unknown>
  /** 全部收掉:每个实例 onHide(还看得见的)→ onClose,一起等,最多 `ms`。之后 refresh / log 都不再发。 */
  close(ms: number): Promise<void>
}

interface Inst {
  id: string
  panel: string
  project: PanelProject
  visible: boolean
  /** 关了:refresh / log 不再有效。 */
  dead: boolean
  rendering: boolean
  refresh: boolean
  logs: Map<string, LogBatch>
  view: PanelInstance
}

const errText = (e: unknown): string => (e instanceof Error ? e.message || e.name : String(e))

export function createHostPanels(deps: HostPanelsDeps): HostPanels {
  const defs = new Map<string, PluginPanelDef>()
  const insts = new Map<string, Inst>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  function flushSoon(): void {
    if (!timer && !closed) timer = setTimeout(flush, LOG_LIMITS.flushMs)
  }

  function flush(): void {
    timer = null
    const now = Date.now()
    const refresh: string[] = []
    let more = false
    for (const i of insts.values()) {
      for (const [stream, b] of i.logs) {
        const chunk = b.take(now)
        if (chunk) deps.fire('panels.log', { instance: i.id, stream, chunk })
        if (!b.idle) more = true
      }
      if (i.refresh) refresh.push(i.id)
      i.refresh = false
    }
    if (refresh.length) deps.fire('panels.refresh', { instances: refresh })
    if (more) flushSoon()
  }

  function make(id: string, panel: string, project: PanelProject): Inst {
    const i: Inst = { id, panel, project, visible: false, dead: false, rendering: false, refresh: false, logs: new Map(), view: null as unknown as PanelInstance }
    i.view = {
      id,
      get project() {
        return i.project
      },
      get visible() {
        return i.visible
      },
      refresh: () => {
        if (i.dead) return
        i.refresh = true
        flushSoon()
      },
      log: (stream) => {
        if (!isPanelId(stream)) throw new Error(`日志流的名字只能用字母、数字、_ 和 -,最长 40 个字符(现在是 ${JSON.stringify(stream)})`)
        // 关掉以后再拿:给一个什么都不做的,别让收尾代码抛错。
        if (!i.dead && !i.logs.has(stream)) {
          if (i.logs.size >= LOG_LIMITS.streams) throw new Error(`一个面板最多 ${LOG_LIMITS.streams} 条日志流`)
          i.logs.set(stream, new LogBatch(Date.now()))
        }
        return {
          append: (text) => {
            if (i.dead || typeof text !== 'string') return
            i.logs.get(stream)?.append(text)
            flushSoon()
          },
          clear: () => {
            if (i.dead) return
            i.logs.get(stream)?.clear()
            flushSoon()
          }
        }
      }
    }
    insts.set(id, i)
    return i
  }

  function defOf(panel: unknown): PluginPanelDef {
    const d = defs.get(String(panel))
    if (!d) throw new Error(`插件现在没有这个面板:${String(panel)}`)
    return d
  }

  /** 要显示 / 取卡 / 发动作的那个实例;没有就建。项目信息每次都换成最新的(remote 可能刚改过)。 */
  function open(p: Record<string, unknown>): Inst {
    defOf(p.panel)
    const id = String(p.instance)
    const project = Object.freeze(p.project) as unknown as PanelProject
    const i = insts.get(id)
    if (!i) return make(id, String(p.panel), project)
    i.project = project
    return i
  }

  /** onShow / onHide / onClose:出错只记日志。返回的 promise 只有收尾时有人等。 */
  async function hook(i: Inst, name: 'onShow' | 'onHide' | 'onClose'): Promise<void> {
    try {
      await defs.get(i.panel)?.[name]?.(i.view)
    } catch (e) {
      deps.warn(`面板 ${i.panel} 的 ${name}:${errText(e)}`)
    }
  }

  function hide(i: Inst): Promise<void> {
    if (!i.visible) return Promise.resolve()
    i.visible = false
    return hook(i, 'onHide')
  }

  function closeInst(i: Inst): Promise<unknown> {
    insts.delete(i.id)
    // 先标死再叫插件:onHide / onClose 里的 refresh / log 都不该再发出去。
    i.dead = true
    return Promise.all([hide(i), hook(i, 'onClose')])
  }

  async function applies(p: Record<string, unknown>): Promise<{ fit: 'yes' | 'no' | 'manual' | 'unknown'; reason?: string }> {
    const d = defOf(p.panel)
    if (!d.appliesTo) return { fit: 'manual' }
    const v = await d.appliesTo(Object.freeze(p.project) as unknown as PanelProject)
    if (v === true) return { fit: 'yes' }
    if (v === false) return { fit: 'no' }
    const reason = v && typeof v === 'object' ? v.unknown : undefined
    if (typeof reason === 'string') return { fit: 'unknown', reason }
    // 忘了 return 的不能当「不适用」:那会让已经开着的标签悄悄消失。
    throw new Error('appliesTo 要返回 true / false / { unknown: 原因 }')
  }

  const api: PluginPanels = {
    register: (def) => {
      if (!isPanelId(def?.id)) throw new Error(`面板 id 只能用字母、数字、_ 和 -,最长 40 个字符(现在是 ${JSON.stringify(def?.id)})`)
      if (typeof def.title !== 'string' || !def.title || typeof def.glyph !== 'string' || !def.glyph) throw new Error(`面板 ${def.id} 要有 title 和 glyph`)
      if (typeof def.render !== 'function') throw new Error(`面板 ${def.id} 要有 render`)
      if (!defs.has(def.id) && defs.size >= PANELS_PER_PLUGIN) throw new Error(`一个插件最多 ${PANELS_PER_PLUGIN} 个面板`)
      defs.set(def.id, def)
      deps.fire('panels.register', { id: def.id, title: def.title, glyph: def.glyph, auto: !!def.appliesTo })
    },
    recheck: (id) => deps.fire('panels.recheck', id === undefined ? {} : { id })
  }

  return {
    api,
    call: async (method, p) => {
      if (closed) throw new Error('插件正在停')
      switch (method) {
        case CALL_PANEL_APPLIES:
          return applies(p)
        case CALL_PANEL_SHOW: {
          const i = open(p)
          if (!i.visible) {
            i.visible = true
            void hook(i, 'onShow')
          }
          return null
        }
        case CALL_PANEL_HIDE: {
          const i = insts.get(String(p.instance))
          if (i) void hide(i)
          return null
        }
        case CALL_PANEL_CLOSE: {
          const i = insts.get(String(p.instance))
          if (i) void closeInst(i)
          return null
        }
        case CALL_PANEL_RENDER: {
          const d = defOf(p.panel)
          const i = open(p)
          // 主进程等 5 秒就不等了,这一次其实还在跑;再叫一次只会叠起来。
          if (i.rendering) return { busy: true }
          i.rendering = true
          try {
            return { card: await d.render(i.view) }
          } finally {
            i.rendering = false
          }
        }
        case CALL_PANEL_ACTION: {
          const d = defOf(p.panel)
          const i = open(p)
          if (!d.runAction) return { kind: 'error', message: '这个面板不接受动作' }
          return await d.runAction(i.view, String(p.action), p.input as PanelActionInput)
        }
        default:
          throw new Error(`没有这个面板调用:${method}`)
      }
    },
    close: async (ms) => {
      if (closed) return
      closed = true
      if (timer) clearTimeout(timer)
      timer = null
      const all = Promise.all([...insts.values()].map(closeInst))
      let t: ReturnType<typeof setTimeout> | undefined
      await Promise.race([all, new Promise((r) => (t = setTimeout(r, ms)))])
      clearTimeout(t)
    }
  }
}
