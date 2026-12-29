// 插件面板在主进程里的那一半(方案 设计文档 §3)。两张表:
//
//   判断  插件 × 面板 × 打开的项目 → 适用 / 不适用 / 还不知道
//   实例  开着的面板:哪些窗口正看着、最后一张卡、日志。关掉就释放
//
// 插件进程随时会整个重启:定义和判断留着(标签不该闪一下没了又回来),实例留着但插件那头是空的,
// 等它重新登记后把「看得见」补发过去。
//
// 不碰 electron:窗口一律是 `webContents.id`,往哪儿发由 deps 决定。

import type { PanelProject } from '../../plugin-api'
import type { IntegActionRequest, IntegActionResult, IntegDialog } from '../../shared/integrations'
import { isPanelGlyph } from '../../shared/glyph-slots'
import { LOG_LIMITS, LogBuffer, type LogChunk, type LogView } from '../../shared/log-lines'
import {
  isPanelId,
  panelInstanceId,
  type PanelFit,
  type PluginCapability,
  type PluginPanelAt,
  type PluginPanelCard,
  type PluginPanelLog,
  type PluginPanelShown,
  type PluginPanelView
} from '../../shared/plugins'
import type { ProjectRemotes } from '../git-ipc/project-remotes'
import type { ApiTable } from './capabilities'
import { CALL_PANEL_ACTION, CALL_PANEL_APPLIES, CALL_PANEL_CLOSE, CALL_PANEL_HIDE, CALL_PANEL_RENDER, CALL_PANEL_SHOW, PANEL_TIMEOUT_MS, PANELS_PER_PLUGIN } from './protocol'

/** 主进程别处给的。`id` 都是项目 id。 */
export interface PanelHost {
  /** 没有这个项目、或者它是「日常」(没有面板)= null。 */
  project(id: string): { id: string; name: string; remote: boolean } | null
  remotes(id: string): Promise<ProjectRemotes>
  /** 标签条上开着的项目,不含「日常」。 */
  openProjects(): string[]
  /** 名单变了(渲染层重取)。 */
  changed(): void
  dirty(to: number[], at: PluginPanelAt): void
  log(to: number[], e: PluginPanelLog): void
}

export interface PanelsDeps {
  call(plugin: string, method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<unknown>
  capsOf(plugin: string): readonly PluginCapability[] | null
  /** 插件的名字;卸载了 = null。 */
  nameOf(plugin: string): string | null
  warn(plugin: string, text: string): void
  /** 插件交来的卡 / 动作结果按白名单重建,并盖上实例 id。 */
  fixDialog(plugin: string, raw: unknown, where: string, instance: string): IntegDialog
  fixResult(plugin: string, raw: unknown, instance: string): IntegActionResult
  host: PanelHost
}

/** `recheck` 攒多久一起判。 */
const RECHECK_MS = 300
/** 同一个面板两次「来取新卡」至少隔多久。 */
const DIRTY_MS = 500

interface Def {
  id: string
  title: string
  glyph: string
  /** 写了 appliesTo:要问插件才知道适不适用。 */
  auto: boolean
  /** 插件这一代登记过它。 */
  live: boolean
}

interface Plug {
  /** 激活完了,能调它了。登记和激活走两条通道,先后不定。 */
  up: boolean
  defs: Map<string, Def>
  recheck: { timer: ReturnType<typeof setTimeout>; ids: Set<string> } | null
}

interface Verdict {
  fit: PanelFit
  reason?: string
  running: boolean
  again: boolean
}

interface Inst extends PluginPanelAt {
  id: string
  /** 正看着它的窗口。空 = 对插件来说不可见。 */
  visible: Set<number>
  /** 插件那头以为自己看得见。 */
  told: boolean
  /** 插件这一代里有没有这个实例(有才需要收尾)。 */
  known: boolean
  closed: boolean
  syncing: Promise<void> | null
  card?: IntegDialog
  stale: boolean
  rendering: Promise<PluginPanelCard> | null
  /** 取卡途中插件又说有新内容。 */
  again: boolean
  dirtyAt: number
  dirtyTimer: ReturnType<typeof setTimeout> | null
  logs: Map<string, { buf: LogBuffer; subs: Set<number> }>
}

const errText = (e: unknown): string => (e instanceof Error ? e.message || e.name : String(e))
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
/** 一个字或一个 emoji(emoji 可能由好几个码位拼成,不能按字符切)。 */
const firstGlyph = (s: string): string => new Intl.Segmenter().segment(s)[Symbol.iterator]().next().value?.segment ?? ''
/** 内置图标的名字原样留着,别的只留一个字。 */
const glyphOf = (s: string): string => (isPanelGlyph(s) ? s : firstGlyph(s))
const FITS = new Set<unknown>(['yes', 'no', 'manual', 'unknown'])

export type PluginPanelsMain = ReturnType<typeof createPanels>

export function createPanels(deps: PanelsDeps) {
  const { host } = deps
  const plugs = new Map<string, Plug>()
  const verdicts = new Map<string, Verdict>()
  const insts = new Map<string, Inst>()
  /** 刚关掉、收尾还没送到插件的:同一个面板马上又打开时,要等它先走。 */
  const closing = new Map<string, Promise<void>>()
  const remotes = new Map<string, { p: Promise<ProjectRemotes>; done?: ProjectRemotes }>()

  const keyOf = (a: PluginPanelAt): string => `${a.plugin}\n${panelInstanceId(a.panel, a.projectId)}`
  const atOf = (a: PluginPanelAt): PluginPanelAt => ({ plugin: a.plugin, panel: a.panel, projectId: a.projectId })
  const plug = (id: string): Plug => {
    let p = plugs.get(id)
    if (!p) plugs.set(id, (p = { up: false, defs: new Map(), recheck: null }))
    return p
  }
  function live(plugin: string, panel: string): boolean {
    const p = plugs.get(plugin)
    return !!p?.up && !!p.defs.get(panel)?.live
  }

  // ── 项目信息 ──

  function remotesOf(id: string): Promise<ProjectRemotes> {
    const hit = remotes.get(id)
    if (hit) return hit.p
    const e: { p: Promise<ProjectRemotes>; done?: ProjectRemotes } = { p: host.remotes(id).catch((err: unknown) => ({ ok: false as const, error: `没取到 git remote:${errText(err)}` })) }
    remotes.set(id, e)
    void e.p.then((r) => (e.done = r))
    return e.p
  }

  /** 交给插件的那份。没声明 `project.read` 的只有 id 和名字。 */
  async function projectFor(plugin: string, id: string): Promise<PanelProject | null> {
    const base = host.project(id)
    if (!base) return null
    if (!deps.capsOf(plugin)?.includes('project.read')) return { id: base.id, name: base.name } as PanelProject
    const r = await remotesOf(id)
    return { ...base, ...(r.ok ? { remotes: r.remotes, subdir: r.subdir } : { remotes: [], subdir: '', remotesError: r.error }) }
  }

  // ── 适不适用 ──

  async function ask(at: PluginPanelAt, def: Def): Promise<{ fit: PanelFit; reason?: string } | null> {
    if (!def.auto) return { fit: 'manual' }
    const project = await projectFor(at.plugin, at.projectId)
    if (!project) return null
    // 没取到 ≠ 没有:这时去问插件,它只会看见空名单、答「不适用」。
    if (project.remotesError) return { fit: 'unknown', reason: project.remotesError }
    try {
      const r = obj(await deps.call(at.plugin, CALL_PANEL_APPLIES, { panel: at.panel, project }, { timeoutMs: PANEL_TIMEOUT_MS }))
      if (!FITS.has(r.fit)) throw new Error('插件回了认不出的结果')
      return { fit: r.fit as PanelFit, ...(typeof r.reason === 'string' && r.reason ? { reason: r.reason.slice(0, 200) } : {}) }
    } catch (e) {
      // 插件停了,不是它判断失败:保留上次的结论,等它回来再判。
      if (!live(at.plugin, at.panel)) return null
      deps.warn(at.plugin, `面板 ${at.panel} 判断适不适用时出错:${errText(e)}`)
      return { fit: 'unknown', reason: errText(e).slice(0, 200) }
    }
  }

  async function judge(at: PluginPanelAt): Promise<void> {
    const key = keyOf(at)
    let v = verdicts.get(key)
    if (!v) verdicts.set(key, (v = { fit: 'checking', running: false, again: false }))
    if (v.running) {
      v.again = true
      return
    }
    v.running = true
    do {
      v.again = false
      const def = plugs.get(at.plugin)?.defs.get(at.panel)
      if (!def || !live(at.plugin, at.panel)) break
      const r = await ask(at, def)
      // 项目关了(或关了又开、已经是另一条):这一次不算数。
      if (verdicts.get(key) !== v) return
      if (r && (r.fit !== v.fit || r.reason !== v.reason)) {
        v.fit = r.fit
        v.reason = r.reason
        host.changed()
      }
    } while (v.again)
    v.running = false
  }

  /** 上次没取到 git remote 的重新取;取到了的留着,由 projectSelected / remotesChanged 负责作废。 */
  function judgeAll(match: (at: PluginPanelAt) => boolean = () => true): void {
    for (const [id, e] of remotes) if (e.done && !e.done.ok) remotes.delete(id)
    const open = host.openProjects()
    for (const [plugin, p] of plugs)
      for (const panel of p.defs.keys())
        for (const projectId of open) {
          const at = { plugin, panel, projectId }
          if (match(at)) void judge(at)
        }
  }

  // ── 实例 ──

  /** 让插件那头的「看得见」跟上 `visible`。中途又变了就接着对,所以同时只跑一份。 */
  function sync(i: Inst): Promise<void> {
    return (i.syncing ??= (async () => {
      await closing.get(keyOf(i))
      while (!i.closed && live(i.plugin, i.panel) && i.told !== i.visible.size > 0) {
        const p = plugs.get(i.plugin)
        const on = !i.told
        const project = on ? await projectFor(i.plugin, i.projectId) : undefined
        if (project === null) return
        if (i.closed || !live(i.plugin, i.panel) || on !== i.visible.size > 0) continue
        // 先记账再调:超时了消息也已经在路上,插件迟早会收到。停机会把这两个清掉。
        i.told = on
        if (on) i.known = true
        try {
          await deps.call(i.plugin, on ? CALL_PANEL_SHOW : CALL_PANEL_HIDE, { panel: i.panel, instance: i.id, ...(on ? { project } : {}) }, { timeoutMs: PANEL_TIMEOUT_MS })
        } catch (e) {
          if (p?.up) deps.warn(i.plugin, `面板 ${i.panel} ${on ? '显示' : '收起'}时:${errText(e)}`)
        }
      }
    })().finally(() => {
      i.syncing = null
      // 循环退出到这里之间又变了。
      if (!i.closed && live(i.plugin, i.panel) && i.told !== i.visible.size > 0 && host.project(i.projectId)) void sync(i)
    }))
  }

  function closeInst(i: Inst): void {
    const key = keyOf(i)
    i.closed = true
    insts.delete(key)
    if (i.dirtyTimer) clearTimeout(i.dirtyTimer)
    const p = (async () => {
      await i.syncing
      if (!i.known || !live(i.plugin, i.panel)) return
      await deps.call(i.plugin, CALL_PANEL_CLOSE, { panel: i.panel, instance: i.id }, { timeoutMs: PANEL_TIMEOUT_MS }).catch((e: unknown) => {
        deps.warn(i.plugin, `面板 ${i.panel} 关闭时:${errText(e)}`)
      })
    })().finally(() => {
      if (closing.get(key) === p) closing.delete(key)
    })
    closing.set(key, p)
  }

  function pushDirty(i: Inst): void {
    if (!i.visible.size || i.dirtyTimer || i.closed) return
    const wait = i.dirtyAt + DIRTY_MS - Date.now()
    if (wait <= 0) {
      i.dirtyAt = Date.now()
      host.dirty([...i.visible], atOf(i))
      return
    }
    i.dirtyTimer = setTimeout(() => {
      i.dirtyTimer = null
      pushDirty(i)
    }, wait)
  }

  function stream(i: Inst, name: string): { buf: LogBuffer; subs: Set<number> } | null {
    let s = i.logs.get(name)
    if (!s && i.logs.size < LOG_LIMITS.streams) i.logs.set(name, (s = { buf: new LogBuffer(), subs: new Set() }))
    return s ?? null
  }

  function pushLog(i: Inst, name: string, s: { buf: LogBuffer; subs: Set<number> }): void {
    // 没人订也要取走:快照和下一条增量得接得上。
    const delta = s.buf.takeDelta()
    if (delta && s.subs.size) host.log([...s.subs], { ...atOf(i), stream: name, delta })
  }

  async function doRender(i: Inst): Promise<PluginPanelCard> {
    try {
      // 先让 onShow 到:插件多半在那里起头取数。
      await i.syncing
      const project = await projectFor(i.plugin, i.projectId)
      if (!project || i.closed) return { ok: false, error: '这个面板已经关了' }
      if (!live(i.plugin, i.panel)) return { ok: false, error: '插件没在运行' }
      i.again = false
      i.stale = false
      i.known = true
      const r = obj(await deps.call(i.plugin, CALL_PANEL_RENDER, { panel: i.panel, instance: i.id, project }, { timeoutMs: PANEL_TIMEOUT_MS }))
      if (r.busy === true) {
        i.stale = true
        return { ok: false, error: '插件还在画上一次,没有响应' }
      }
      const card = deps.fixDialog(i.plugin, r.card, `面板 ${i.panel}`, i.id)
      delete card.wide
      i.card = card
      return { ok: true, card }
    } catch (e) {
      i.stale = true
      return { ok: false, error: errText(e) }
    }
  }

  const find = (at: PluginPanelAt): Inst | undefined => insts.get(keyOf(at))

  /** 插件登记好、也激活好了(两件事谁后到谁触发)。 */
  function cameLive(plugin: string, panel: string): void {
    judgeAll((at) => at.plugin === plugin && at.panel === panel)
    for (const i of insts.values()) {
      if (i.plugin !== plugin || i.panel !== panel) continue
      i.stale = true
      void sync(i)
      pushDirty(i)
    }
  }

  const api: ApiTable = {
    'panels.register': {
      cap: 'ui.panel',
      run: async (plugin, params) => {
        const o = obj(params)
        if (!isPanelId(o.id) || typeof o.title !== 'string' || !o.title.trim() || typeof o.glyph !== 'string' || !o.glyph.trim()) throw new Error('panels.register: 要有 id / title / glyph')
        const p = plug(plugin)
        const old = p.defs.get(o.id)
        if (!old?.live && [...p.defs.values()].filter((d) => d.live).length >= PANELS_PER_PLUGIN) throw new Error(`一个插件最多 ${PANELS_PER_PLUGIN} 个面板`)
        p.defs.set(o.id, { id: o.id, title: o.title.trim().slice(0, 20), glyph: glyphOf(o.glyph.trim()), auto: o.auto === true, live: true })
        host.changed()
        if (p.up) cameLive(plugin, o.id)
        return null
      }
    },
    'panels.recheck': {
      cap: 'ui.panel',
      run: async (plugin, params) => {
        const id = obj(params).id
        const p = plug(plugin)
        p.recheck ??= {
          ids: new Set(),
          timer: setTimeout(() => {
            const ids = p.recheck?.ids
            p.recheck = null
            if (ids && p.up) judgeAll((at) => at.plugin === plugin && ids.has(at.panel))
          }, RECHECK_MS)
        }
        for (const d of p.defs.keys()) if (id === undefined || id === d) p.recheck.ids.add(d)
        return null
      }
    },
    'panels.refresh': {
      cap: 'ui.panel',
      run: async (plugin, params) => {
        const ids = obj(params).instances
        for (const id of Array.isArray(ids) ? ids : []) {
          const i = insts.get(`${plugin}\n${String(id)}`)
          if (!i) continue
          i.stale = true
          // 正在取的那一张多半还是旧的;等它回来再请界面来取。
          if (i.rendering) i.again = true
          else pushDirty(i)
        }
        return null
      }
    },
    'panels.log': {
      cap: 'ui.panel',
      run: async (plugin, params) => {
        const o = obj(params)
        const c = obj(o.chunk)
        const i = insts.get(`${plugin}\n${String(o.instance)}`)
        if (!i || !isPanelId(o.stream)) return null
        const s = stream(i, o.stream)
        if (!s) return null
        const chunk: LogChunk = { text: typeof c.text === 'string' ? c.text : '' }
        if (c.clear === true) chunk.clear = true
        if (typeof c.lost === 'number' && c.lost > 0) chunk.lost = Math.floor(c.lost)
        s.buf.push(chunk)
        pushLog(i, o.stream, s)
        return null
      }
    }
  }

  return {
    api,

    /** 插件说的「我的哪个面板、哪个项目」。不是它登记过的、或没有这个项目 = null。 */
    target(plugin: string, panel: unknown, projectId: unknown): PluginPanelAt | null {
      if (!isPanelId(panel) || !plugs.get(plugin)?.defs.get(panel)?.live) return null
      return typeof projectId === 'string' && host.project(projectId) ? { plugin, panel, projectId } : null
    },

    up(plugin: string): void {
      const p = plug(plugin)
      p.up = true
      const ids = [...p.defs.values()].filter((d) => d.live).map((d) => d.id)
      if (ids.length) host.changed()
      for (const id of ids) cameLive(plugin, id)
    },

    down(plugin: string): void {
      const p = plugs.get(plugin)
      if (!p) return
      p.up = false
      if (p.recheck) clearTimeout(p.recheck.timer)
      p.recheck = null
      for (const d of p.defs.values()) d.live = false
      for (const i of insts.values()) {
        if (i.plugin !== plugin) continue
        i.told = false
        i.known = false
        i.stale = true
        for (const [name, s] of i.logs) {
          s.buf.clear()
          pushLog(i, name, s)
        }
      }
      if (p.defs.size) host.changed()
    },

    views(): PluginPanelView[] {
      const out: PluginPanelView[] = []
      const open = host.openProjects()
      for (const [plugin, p] of plugs) {
        // 卸载了的(停用的还查得到名字)。
        const name = deps.nameOf(plugin)
        if (name === null) continue
        for (const d of p.defs.values())
          for (const projectId of open) {
            const v = verdicts.get(keyOf({ plugin, panel: d.id, projectId }))
            out.push({
              plugin,
              panel: d.id,
              projectId,
              title: d.title,
              glyph: d.glyph,
              name,
              fit: v?.fit ?? 'checking',
              ...(v?.reason ? { reason: v.reason } : {}),
              live: live(plugin, d.id)
            })
          }
      }
      return out
    },

    /** 标签条上的项目变了:新开的判一遍;关掉的,结论和没人看着的面板一起收。 */
    projectsChanged(): void {
      const open = new Set(host.openProjects())
      const known = new Set<string>()
      for (const key of [...verdicts.keys()]) {
        const id = key.slice(key.indexOf('@') + 1)
        if (open.has(id)) known.add(key)
        else verdicts.delete(key)
      }
      for (const id of [...remotes.keys()]) if (!open.has(id)) remotes.delete(id)
      for (const i of [...insts.values()]) if (!open.has(i.projectId) && !i.visible.size) closeInst(i)
      judgeAll((at) => !known.has(keyOf(at)))
      host.changed()
    },

    /** 切到了这个项目:remote 可能在外面改过,机器可能刚连上。 */
    projectSelected(id: string): void {
      if (remotes.get(id)?.done) remotes.delete(id)
      judgeAll((at) => at.projectId === id)
    },

    /** Selena 自己动过某个仓库的 remote。不分是哪个:很少发生,全部重取一遍最不容易漏。 */
    remotesChanged(): void {
      remotes.clear()
      judgeAll()
    },

    setVisible(at: PluginPanelAt, sender: number, on: boolean): PluginPanelShown {
      let i = find(at)
      if (!i) {
        if (!on || !isPanelId(at.panel) || !host.project(at.projectId)) return { stale: true }
        i = {
          ...atOf(at),
          id: panelInstanceId(at.panel, at.projectId),
          visible: new Set(),
          told: false,
          known: false,
          closed: false,
          syncing: null,
          stale: true,
          rendering: null,
          again: false,
          dirtyAt: 0,
          dirtyTimer: null,
          logs: new Map()
        }
        insts.set(keyOf(i), i)
      }
      if (on) i.visible.add(sender)
      else i.visible.delete(sender)
      void sync(i)
      return { ...(i.card ? { card: i.card } : {}), stale: i.stale || !!i.rendering }
    },

    /** 取一张新卡。同一个面板同时只取一次,后来的共用。 */
    render(at: PluginPanelAt): Promise<PluginPanelCard> {
      const i = find(at)
      if (!i) return Promise.resolve({ ok: false, error: '这个面板已经关了' })
      return (i.rendering ??= doRender(i).finally(() => {
        i.rendering = null
        if (i.again) {
          i.again = false
          i.stale = true
          pushDirty(i)
        }
      }))
    },

    async action(req: IntegActionRequest): Promise<IntegActionResult> {
      const i = insts.get(`${req.integrationId}\n${req.panel ?? ''}`)
      if (!i) return { kind: 'error', message: '这个面板已经关了' }
      const project = await projectFor(i.plugin, i.projectId)
      if (!project || i.closed) return { kind: 'error', message: '这个面板已经关了' }
      if (!live(i.plugin, i.panel)) return { kind: 'error', message: '插件没在运行' }
      i.known = true
      const input = { ...(req.dialogId ? { dialogId: req.dialogId } : {}), values: req.values ?? {}, input: req.input ?? {} }
      const r = deps.fixResult(i.plugin, await deps.call(i.plugin, CALL_PANEL_ACTION, { panel: i.panel, instance: i.id, project, action: req.actionId, input }), i.id)
      // 就是面板自己那张:记下来,切走再回来看到的是动作之后的样子。
      if (r.kind === 'dialog' && i.card && r.dialog.id === i.card.id) {
        delete r.dialog.wide
        i.card = r.dialog
      }
      return r
    },

    /** 这个窗口把标签关了。别的窗口还看着就不动。 */
    close(at: PluginPanelAt, sender: number): void {
      const i = find(at)
      if (!i) return
      i.visible.delete(sender)
      for (const s of i.logs.values()) s.subs.delete(sender)
      if (i.visible.size) return
      closeInst(i)
    },

    /** 订阅一条日志流,回它此刻的全部内容。重复订阅没有副作用。面板没开着 = null。 */
    logOpen(at: PluginPanelAt, name: string, sender: number): LogView | null {
      const i = find(at)
      const s = i && isPanelId(name) ? stream(i, name) : null
      if (!s) return null
      s.subs.add(sender)
      return s.buf.snapshot()
    },

    logClose(at: PluginPanelAt, name: string, sender: number): void {
      find(at)?.logs.get(name)?.subs.delete(sender)
    },

    /** 窗口没了或者重新加载了:它看着的、订着的都算没有了。实例不关 —— 重载完标签还在。 */
    windowGone(sender: number): void {
      for (const i of insts.values()) {
        for (const s of i.logs.values()) s.subs.delete(sender)
        if (i.visible.delete(sender)) void sync(i)
      }
    }
  }
}
