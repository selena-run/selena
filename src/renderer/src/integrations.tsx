// 外部集成的**通用插槽**(外部集成插槽的设计,§8.3)。
//
// 这份文件只认 shared/integrations.ts 的视图模型,不认任何一家集成:文案、按钮、表单、确认卡
// 全部由主进程里的集成拼好发过来,这里照着画,点了把按钮 id 送回 `integrations:run-action`。
// ⚠️ 所以这里**不许出现任何一家集成的名字** —— 拔掉一家,渲染层一行都不用改;接下一家同理。
//
// 对外的几块:
//  · IntegrationsHost   挂在 App 根上一次:模态卡、底部提示条、等授权时的轮询。
//  · runIntegAction     任何一颗集成按钮都走它(结果是卡就开卡 / 原地换,是 close 就回显一句)。
//  · TaskIntegBadges    清单行上的角标。
//  · TaskIntegrations   待办详情里各集成的那一节。
//  · IntegSettingsPage  设置左栏「插件」组里各插件自己的那一页。
//  · useIntegBulkActions   多选底栏多出来的那几颗。
//  · useIntegLayers + IntegLayerBand  排期看板顶上的只读图层。
//  · IntegAttentionAction 秘书面板「需要你关注」里集成条目的主按钮。

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type {
  IntegActionRequest,
  IntegBadge,
  IntegBlock,
  IntegBulkAction,
  IntegButton,
  IntegDialog,
  IntegLayer,
  IntegLayerBar,
  IntegPrompt,
  IntegTone,
  IntegValues,
  IntegrationInfo
} from '../../shared/integrations'
import type { AttentionInteg } from '../../shared/butler'
import { parsePanelInstanceId, type PluginsSnapshot } from '../../shared/plugins'
import { message } from './echo'
import { useEscClose } from './floater'
import { LogBlock } from './log-block'
import { integCardId } from './settings-table'
import { buttonInput, cardButtons, confirmKey, dialogIdent, initialValues, knownAfterSend, mergeValues, secondsLeft } from './integ-values'
import { DropBlock, FieldBlock, groupInline, ImageBlock, IntegBtn, ListBlock, NoteParts, ProgressBlock, SectionBlock, TagsBlock } from './integ-blocks'
import { AskLine, LanesBlock, PaneBlock, PatchBlock, SayBlock, StepsBlock, TrendBlock } from './panel-blocks'

const api = (): typeof window.api.integrations => window.api.integrations
/** 单测 / 探针里那份假的 window.api 不一定带这一块 —— 没有就整个插槽不出声,不炸宿主组件。 */
const has = (): boolean => !!(window as { api?: { integrations?: unknown } }).api?.integrations

// ── 变更节拍 + 角标缓存 ────────────────────────────────────────────────────
// 主进程在任何一次动作、回读、本地排期变化之后发一次 `changed`(150ms 合并,带这一拍变了的集成 id)。
// 要跟着变的东西都只盯节拍,各自重拉 —— 不在渲染层维护任何同步状态。汇总类(角标、详情那一节、
// 图层、多选底栏)盯总节拍;设置卡只盯自己那一家:别家的变化不该把你正在填的表单换掉。

let tick = 0
/** 「说不清是谁变了」的次数 —— 每一家的节拍都算上它。 */
let tickAll = 0
const tickOf = new Map<string, number>()
let badges: Record<string, IntegBadge[]> = {}
const subs = new Set<() => void>()
let wired = false

function notify(): void {
  for (const f of subs) f()
}

function loadBadges(): void {
  if (!has()) return
  void api()
    .badges()
    .then((b) => {
      badges = b
      notify()
    })
    .catch(() => {})
}

function wire(): void {
  if (wired || !has()) return
  wired = true
  api().onChanged((ids) => {
    tick++
    if (ids === null) tickAll++
    else for (const id of ids) tickOf.set(id, (tickOf.get(id) ?? 0) + 1)
    loadBadges()
    notify()
  })
  loadBadges()
}

function subscribe(f: () => void): () => void {
  wire()
  subs.add(f)
  return () => subs.delete(f)
}

/** 主进程说「变了」就换一个值。拿它当 effect 依赖 = 跟着重拉。给了 id = 只在那一家变了时换。 */
export function useIntegTick(integrationId?: string): string {
  return useSyncExternalStore(subscribe, () => (integrationId === undefined ? String(tick) : `${tickAll}:${tickOf.get(integrationId) ?? 0}`))
}

const NO_BADGES: IntegBadge[] = []

export function TaskIntegBadges({ taskId }: { taskId: string }): React.JSX.Element | null {
  const list = useSyncExternalStore(subscribe, () => badges[taskId] ?? NO_BADGES)
  if (list.length === 0) return null
  return (
    <>
      {list.map((b) => (
        <span key={b.integrationId} className={`integ-badge integ-tone--${b.tone}`} title={b.title ?? b.text}>
          <span className="integ-glyph">{b.glyph}</span>
          {b.text}
        </span>
      ))}
    </>
  )
}

// ── 动作 ──────────────────────────────────────────────────────────────────
// 结果是一张卡时去哪儿:先看有没有组件「原地」认领这个卡 id(详情那一节 = `section:<taskId>`、
// 设置页 = `settings`),认领了就原地换;没人认领就开模态。这样主进程不用知道渲染层摆成什么样。

type Sink = (d: IntegDialog) => void
const inPlace = new Map<string, Sink>()
/** 原地认领一张卡(`dialogIdent`):动作回来的还是它就交给 `sink`,不开弹窗。回一个取消函数。 */
export function claimInPlace(ident: string, sink: Sink): () => void {
  inPlace.set(ident, sink)
  return () => {
    if (inPlace.get(ident) === sink) inPlace.delete(ident)
  }
}

/** 从这张卡上发请求时带的来处:哪家、哪张卡、哪个面板实例、哪条待办。结果按它认回来。 */
const originOf = (d: IntegDialog, taskId?: string): Pick<IntegActionRequest, 'integrationId' | 'dialogId' | 'panel' | 'taskId'> => ({
  integrationId: d.integrationId,
  dialogId: d.id,
  ...(d.panel ? { panel: d.panel } : {}),
  ...(taskId ? { taskId } : {})
})

/** 每张卡最近一趟请求的序号:刷新的回包晚到、后面又发过请求了(不管那一趟回没回来),就是过时的。
 *  不删 —— 删了的话「后面那趟先回来」之后就认不出前面这趟过时了;条目数 = 点过的卡数,可以忽略。 */
const latestReq = new Map<string, number>()
let reqSeq = 0
/** 发出请求的那张卡还在不在(原地认领着,或者就是开着的模态)。 */
const shown = (key: string): boolean => inPlace.has(key) || openModal === key

/** 卡上的「取消」:忙的时候也能按(不然插件卡住就只能等超时)。 */
export const CANCEL_ACTION = 'dialog.close'

let hostOpen: ((d: IntegDialog, taskId?: string) => void) | null = null
let hostClose: ((ident: string) => void) | null = null

export async function runIntegAction(req: IntegActionRequest): Promise<void> {
  if (!has()) return
  const origin = req.dialogId ? dialogIdent({ integrationId: req.integrationId, id: req.dialogId, ...(req.panel ? { panel: req.panel } : {}) }) : null
  const seq = ++reqSeq
  if (origin) latestReq.set(origin, seq)
  let r
  try {
    r = await (req.panel ? window.api.plugins.panelAction(req) : api().runAction(req))
  } catch (e) {
    message(`没做成:${e instanceof Error ? e.message : String(e)}`)
    return
  }
  if (r.kind === 'dialog') {
    if (origin) {
      // 同一张卡后来又发过请求:这一趟刷新的结果已经过时,盖上去会把后来的状态倒回去。
      // (按钮的结果不丢 —— 那是一次提交,结果可能是另一张卡。)
      if (req.actionId === 'dialog.refresh' && latestReq.get(origin) !== seq) return
      // 发出这一趟的那张卡已经不在了(模态被关掉、那一节换走了):结果不再弹出来。
      if (!shown(origin)) return
    }
    const sink = inPlace.get(dialogIdent(r.dialog))
    // 从模态里点出来的结果一律换在模态里(哪怕这个 id 也被某块原地认领了 —— 不然模态停在旧内容上),
    // 认领的那块顺手也换成新的;不是从模态来的,有人认领就原地换,没人认领才开模态。
    const fromModal = origin !== null && openModal === origin
    if (fromModal || !sink) hostOpen?.(r.dialog, req.taskId)
    sink?.(r.dialog)
    return
  }
  if (r.kind === 'close') {
    if (origin) hostClose?.(origin)
    if (r.toast) message(r.toast)
    return
  }
  message(r.reauth ? `${r.message}。去${await settingsPageOf(req.integrationId)}重新连接。` : r.message)
}

/** 这家集成自己那一页在哪(页名和设置左栏同一条规则:`page.name` 优先,没有就用名字)。问不到名字就说位置。 */
async function settingsPageOf(id: string): Promise<string> {
  const info = await api()
    .list()
    .then((l) => l.find((i) => i.id === id && i.settings))
    .catch(() => undefined)
  return info ? `「设置 → ${info.page?.name || info.name}」` : '设置左栏「插件」组里它自己那一页'
}

/** 开着的模态是哪张卡(`dialogIdent`)。 */
let openModal: string | null = null

// ── 一张卡怎么画 ──────────────────────────────────────────────────────────

const toneCls = (t?: IntegTone): string => (t ? ` integ-tone--${t}` : '')

export function IntegDialogView({
  dialog,
  framed,
  taskId,
  onDismiss
}: {
  dialog: IntegDialog
  /** true = 模态卡(带抬头的外框);false = 嵌在详情 / 设置页里。 */
  framed: boolean
  taskId?: string
  /** 模态右上那颗 ×。 */
  onDismiss?: () => void
}): React.JSX.Element {
  const [values, setValues] = useState<IntegValues>(() => initialValues(dialog))
  const [busy, setBusy] = useState(false)
  /** 展开着确认的是哪一颗(`confirmKey`)。一张卡同时只展开一颗。 */
  const [confirming, setConfirming] = useState<string | null>(null)
  const valuesRef = useRef(values)
  valuesRef.current = values
  /** 主进程上次知道的表单值(合并规则见 integ-values.ts)。 */
  const knownRef = useRef(values)
  const identRef = useRef(dialogIdent(dialog))
  // 新卡到了:换了一张卡就整个重来;同一张卡(刷新、别处触发的重拉)和手上正在填的合并 ——
  // 不然在文本框里打到一半,任何一次重拉都会把它清掉。
  useEffect(() => {
    const ident = dialogIdent(dialog)
    const next = ident === identRef.current ? mergeValues(knownRef.current, valuesRef.current, dialog) : initialValues(dialog)
    identRef.current = ident
    knownRef.current = initialValues(dialog)
    valuesRef.current = next
    setValues(next)
    // 展开着的确认对不上新卡上任何一颗按钮了:收起(画面上这一帧已经不画它了,这里是别让它以后又冒出来)。
    setConfirming((k) => (k && cardButtons(dialog).some((x) => confirmKey(ident, x) === k) ? k : null))
  }, [dialog])

  /** 后台跑着的按钮(`background`):只这几颗显示忙,不锁整张卡。 */
  const [bgBusy, setBgBusy] = useState<ReadonlySet<string>>(new Set())
  const act = async (actionId: string, input?: Record<string, unknown>, vals?: IntegValues, background = false): Promise<void> => {
    // 字段改了回传(dialog.refresh)不进忙态:它每次都带全部 values,重复发无害;而忙态会把
    // 正拿着焦点的那个 select / 勾选框变 disabled,焦点就被挪走了(同下面 button 那段注释)。
    const blocking = actionId !== 'dialog.refresh'
    const sent = vals ?? valuesRef.current
    // 提交出去的值主进程就知道了:回来的卡要是把它清掉(「加一条」之后清空输入框),照它。
    // 字段刷新只算带 refresh 的那几格(插件夹过 / 弹回去的值要显示出来),见 integ-values.ts。
    knownRef.current = knownAfterSend(knownRef.current, sent, dialog, blocking)
    const locks = blocking && actionId !== CANCEL_ACTION && !background
    if (locks) setBusy(true)
    if (background) setBgBusy((x) => new Set(x).add(actionId))
    try {
      await runIntegAction({
        ...originOf(dialog, taskId),
        actionId,
        values: sent,
        ...(input ? { input } : {})
      })
    } finally {
      if (locks) setBusy(false)
      if (background)
        setBgBusy((x) => {
          const n = new Set(x)
          n.delete(actionId)
          return n
        })
    }
  }

  const set = (name: string, val: string | boolean, refresh = false): void => {
    const next = { ...valuesRef.current, [name]: val }
    valuesRef.current = next
    setValues(next)
    if (refresh) void act('dialog.refresh', undefined, next)
  }

  // 搜索框:停手 300ms 再回主进程重查,不是每敲一个字查一次。
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (searchTimer.current) clearTimeout(searchTimer.current)
  }, [])
  const setSearch = (name: string, val: string): void => {
    const next = { ...valuesRef.current, [name]: val }
    valuesRef.current = next
    setValues(next)
    if (searchTimer.current) clearTimeout(searchTimer.current)
    searchTimer.current = setTimeout(() => void act('dialog.refresh', undefined, valuesRef.current), 300)
  }

  const ident = dialogIdent(dialog)
  const button = (b: IntegButton, extra?: { itemId: string }): React.JSX.Element => {
    const input = buttonInput(b, extra?.itemId)
    const running = bgBusy.has(b.id)
    const ck = confirmKey(ident, { b, input })
    return (
      <IntegBtn
        key={extra ? `${b.id}:${extra.itemId}` : b.id}
        b={b}
        className={b.tone === 'link' ? `integ-link${b.active ? ' is-on' : ''}` : `btn btn--sm${b.tone === 'ghost' || !b.tone ? ' btn--ghost' : b.tone === 'danger' ? ' btn--danger' : ''}`}
        // 后台按钮只被自己那一趟锁(卡忙不锁它,它忙也不锁卡);「取消」永远能按。
        locked={b.id === CANCEL_ACTION ? false : b.background ? running : busy}
        running={running}
        confirming={ck !== null && ck === confirming}
        setConfirming={(on) => setConfirming(on ? ck : null)}
        fire={() => {
          // 「取消」忙的时候也能按:模态当场收起(不等插件 —— 卡住的正是它),同时告诉插件扔掉这张卡;
          // 先前那一趟的结果回来时卡已经不在了,不会再弹出来(runIntegAction 的 shown 判断)。
          if (b.id === CANCEL_ACTION) {
            void act(b.id, input)
            onDismiss?.()
          } else if (b.href) window.api.browser.openExternal(b.href)
          else void act(b.id, input, undefined, b.background === true)
        }}
      />
    )
  }
  /** 输入框回车 = 按那个动作。卡上同名的按钮要确认 / 还没到点的,回车也不能绕过去:展开确认,或者什么都不做。 */
  const submit = (actionId: string): void => {
    const same = cardButtons(dialog).filter((x) => x.b.id === actionId)
    if (same.some((x) => secondsLeft(x.b.enableAt, Date.now()) > 0)) return
    const ask = same.find((x) => x.b.confirm)
    if (ask) setConfirming(confirmKey(ident, ask))
    else void act(actionId)
  }
  const actFwd = (id: string, input?: Record<string, unknown>): void => void act(id, input)

  const inst = parsePanelInstanceId(dialog.panel)
  const logAt = inst && { plugin: dialog.integrationId, ...inst }
  const block = (b: IntegBlock, i: number): React.ReactNode => {
    switch (b.kind) {
      case 'rows':
        return (
          <dl key={i} className="integ-rows">
            {b.rows.map((r, j) => (
              <div key={j} className="integ-rows__r">
                <dt>{r.k}</dt>
                <dd className={toneCls(r.tone).trim() || undefined}>
                  {r.from && (
                    <>
                      <s className="integ-from">{r.from}</s>
                      <span className="integ-arrow"> → </span>
                    </>
                  )}
                  {r.v}
                  {r.sub && <span className="integ-sub">{r.sub}</span>}
                </dd>
              </div>
            ))}
          </dl>
        )
      case 'note':
        return (
          <p key={i} className={`integ-note${toneCls(b.tone)}`}>
            {b.parts ? <NoteParts parts={b.parts} /> : b.text}
          </p>
        )
      case 'code':
        return (
          <div key={i} className="integ-code">
            <code>{b.text}</code>
            {b.hint && <span className="integ-sub">{b.hint}</span>}
          </div>
        )
      case 'tabs':
        return (
          <div key={i} className="segmented integ-tabs" role="radiogroup">
            {b.options.map((o) => (
              <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={values[b.name] === o.value}
                className={`segmented__btn${values[b.name] === o.value ? ' is-active' : ''}`}
                disabled={busy || o.disabled}
                onClick={() => set(b.name, o.value, true)}
              >
                {o.label}
              </button>
            ))}
          </div>
        )
      case 'field':
        return <FieldBlock key={i} b={b} v={values[b.name]} busy={busy} set={set} act={actFwd} submit={submit} />
      case 'search':
        return (
          <input
            key={i}
            className="settings__input integ-input integ-search"
            type="search"
            value={typeof values[b.name] === 'string' ? (values[b.name] as string) : ''}
            {...(b.placeholder ? { placeholder: b.placeholder } : {})}
            onChange={(e) => setSearch(b.name, e.target.value)}
          />
        )
      case 'choices': {
        const empty = b.groups.every((g) => g.items.length === 0)
        return (
          <div key={i} className="integ-choices" role="radiogroup">
            {empty && <p className="integ-note integ-tone--muted">{b.empty ?? '没有可选的'}</p>}
            {b.groups.map((g, gi) => (
              <div key={gi} className="integ-choices__g">
                <div className="integ-choices__h">
                  {g.title}
                  {g.sub && <span className="integ-sub">{g.sub}</span>}
                </div>
                {g.items.map((o) => (
                  <label key={o.value} className={`integ-choice${o.disabled ? ' is-off' : ''}${values[b.name] === o.value ? ' is-on' : ''}`}>
                    <input
                      type="radio"
                      name={`${dialog.id}:${b.name}`}
                      checked={values[b.name] === o.value}
                      disabled={busy || o.disabled}
                      onChange={() => set(b.name, o.value, b.refresh)}
                    />
                    <span className="integ-choice__t">{o.label}</span>
                    {(o.hint ?? o.sub) && <span className="integ-sub">{o.hint ?? o.sub}</span>}
                  </label>
                ))}
              </div>
            ))}
          </div>
        )
      }
      case 'table':
        return (
          <div key={i} className="integ-table-wrap">
            <table className="integ-table">
              <thead>
                <tr>
                  <th aria-label="选中" />
                  {b.columns.map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((r) => {
                  const on = values[`row:${r.id}:on`] === true
                  return (
                    <tr key={r.id} className={on ? undefined : 'is-off'}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={r.title}
                          checked={on}
                          disabled={busy || r.disabled}
                          onChange={(e) => set(`row:${r.id}:on`, e.target.checked)}
                        />
                      </td>
                      <td className="integ-table__t">{r.title}</td>
                      <td>{r.action}</td>
                      <td>
                        {r.target ? (
                          <select
                            className="integ-input integ-input--cell"
                            value={String(values[`row:${r.id}:target`] ?? r.target.value)}
                            disabled={busy || !on}
                            onChange={(e) => set(`row:${r.id}:target`, e.target.value)}
                          >
                            {r.target.options.map((o) => (
                              <option key={o.value} value={o.value} disabled={o.disabled}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          r.targetText ?? '—'
                        )}
                      </td>
                      <td>
                        {r.range ? (
                          <span className="integ-range">
                            <input
                              className="integ-input integ-input--cell"
                              type="date"
                              value={String(values[`row:${r.id}:start`] ?? '')}
                              disabled={busy || !on}
                              onChange={(e) => set(`row:${r.id}:start`, e.target.value)}
                            />
                            <span className="integ-arrow">–</span>
                            <input
                              className="integ-input integ-input--cell"
                              type="date"
                              value={String(values[`row:${r.id}:end`] ?? '')}
                              disabled={busy || !on}
                              onChange={(e) => set(`row:${r.id}:end`, e.target.value)}
                            />
                          </span>
                        ) : (
                          r.rangeText ?? '—'
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )
      case 'results':
        return (
          <ul key={i} className="integ-results">
            {b.items.map((it, j) => (
              <li key={j}>
                <span className={`integ-dot${toneCls(it.tone)}`} aria-hidden="true" />
                <span className="integ-results__l">{it.label}</span>
                <span className="integ-sub">{it.text}</span>
              </li>
            ))}
          </ul>
        )
      case 'buttons':
        return (
          <div key={i} className="integ-acts">
            {b.buttons.map((x) => button(x))}
          </div>
        )
      case 'section':
        return <SectionBlock key={i} b={b} integrationId={dialog.integrationId} />
      case 'progress':
        return <ProgressBlock key={i} b={b} />
      case 'image':
        return <ImageBlock key={i} b={b} />
      case 'list':
        return <ListBlock key={i} b={b} button={button} />
      case 'tags':
        return <TagsBlock key={`${i}:${b.name}`} b={b} busy={busy} act={actFwd} />
      case 'drop':
        return <DropBlock key={i} b={b} busy={busy} act={actFwd} />
      case 'say':
        return <SayBlock key={i} b={b} />
      case 'lanes':
        return <LanesBlock key={i} b={b} />
      case 'steps':
        return <StepsBlock key={i} b={b} />
      case 'trend':
        return <TrendBlock key={i} b={b} />
      case 'patch':
        return <PatchBlock key={i} b={b} />
      case 'pane':
        return <PaneBlock key={i} b={b} />
      case 'log':
        // 只有面板的卡带得了日志(别处的在 integ-sanitize 就丢了)。key 用流的名字:换卡时它在卡里的
        // 位置变了,也不该重新订一遍、丢掉正看着的位置。
        return logAt && <LogBlock key={`log:${b.id}`} at={logAt} id={b.id} title={b.title} height={b.height} />
    }
  }


  return (
    <div className={`integ-card${framed ? ' is-framed' : ''}${dialog.wide ? ' is-wide' : ''}`} aria-busy={busy}>
      <div className="integ-card__h">
        {dialog.glyph && <span className="integ-glyph">{dialog.glyph}</span>}
        <span className="integ-card__title">{dialog.title}</span>
        {dialog.picker && (
          <select
            className="integ-picker"
            aria-label={dialog.picker.label}
            value={String(values[dialog.picker.name] ?? '')}
            onChange={(e) => set(dialog.picker!.name, e.target.value, true)}
          >
            {dialog.picker.options.map((o) => (
              <option key={o.value} value={o.value} disabled={o.disabled}>
                {o.label}
              </option>
            ))}
          </select>
        )}
        {dialog.status?.text && <span className={`integ-pill${toneCls(dialog.status.tone)}`}>{dialog.status.text}</span>}
        <span className="integ-sp" />
        {onDismiss && (
          <button type="button" className="integ-x" aria-label="关掉" title="关掉(Esc)" onClick={onDismiss}>
            ×
          </button>
        )}
      </div>
      {dialog.subtitle && <p className="integ-card__sub">{dialog.subtitle}</p>}
      <div className="integ-card__body">{groupInline(dialog.blocks, block)}</div>
      {(dialog.buttons.length > 0 || dialog.footnote) && (
        <div className="integ-card__foot">
          {dialog.footnote && <span className="integ-card__note">{dialog.footnote}</span>}
          <span className="integ-sp" />
          {dialog.buttons.map((x) => button(x))}
        </div>
      )}
      {dialog.ask && <AskLine key={ident} ask={dialog.ask} send={(text) => void act(dialog.ask!.action, { text }, undefined, true)} />}
    </div>
  )
}

/** 卡上带 pollMs 时,隔这么久自己回主进程刷新一次(等浏览器那边授权)。 */
export function usePoll(d: IntegDialog | null, run: () => void): void {
  const runRef = useRef(run)
  runRef.current = run
  useEffect(() => {
    if (!d?.pollMs) return
    const t = setTimeout(() => runRef.current(), d.pollMs)
    return () => clearTimeout(t)
  }, [d])
}

// ── 全局宿主:模态 + 提示条 ───────────────────────────────────────────────

/** 提示条不是卡,给它一个不会和任何卡撞上的身份(只用来认确认)。 */
const promptIdent = (p: IntegPrompt): string => `prompt\u0000${p.integrationId}\u0000${p.id}`

export function IntegrationsHost(): React.JSX.Element | null {
  const [modal, setModal] = useState<{ d: IntegDialog; taskId?: string } | null>(null)
  const [prompts, setPrompts] = useState<IntegPrompt[]>([])
  /** 提示条上展开着确认的那一颗。同一条被新的顶掉、按钮变了,钥匙就对不上,自己收起。 */
  const [confirming, setConfirming] = useState<string | null>(null)

  useEffect(() => {
    hostOpen = (d, taskId) => {
      openModal = dialogIdent(d)
      setModal({ d, ...(taskId ? { taskId } : {}) })
    }
    hostClose = (id) => {
      if (openModal !== id) return
      openModal = null
      setModal(null)
    }
    if (!has()) return
    const off = api().onPrompt((p) => setPrompts((ps) => [...ps.filter((x) => x.id !== p.id), p].slice(-3)))
    wire()
    return () => {
      hostOpen = null
      hostClose = null
      off()
    }
  }, [])

  // 提示条带 ttl 的到点自己收起。
  useEffect(() => {
    const timers = prompts
      .filter((p) => p.ttlMs)
      .map((p) => setTimeout(() => setPrompts((ps) => ps.filter((x) => x.id !== p.id)), p.ttlMs))
    return () => timers.forEach(clearTimeout)
  }, [prompts])

  const close = (): void => {
    openModal = null
    setModal(null)
  }
  usePoll(modal?.d ?? null, () => {
    if (!modal) return
    void runIntegAction({ ...originOf(modal.d, modal.taskId), actionId: 'dialog.refresh' })
  })

  const promptBar =
    prompts.length > 0 ? (
      <div className="integ-prompts" role="status">
        {prompts.map((p) => (
          <div key={p.id} className="integ-prompt">
            <span className="integ-glyph">{p.glyph}</span>
            <span className="integ-prompt__t">{p.text}</span>
            {p.buttons.map((b) => {
              const ck = confirmKey(promptIdent(p), { b, input: b.input })
              return (
                <IntegBtn
                  key={b.id}
                  b={b}
                  className={`btn btn--sm${b.tone === 'primary' ? '' : ' btn--ghost'}`}
                  confirming={ck !== null && ck === confirming}
                  setConfirming={(on) => setConfirming(on ? ck : null)}
                  fire={() => {
                    setPrompts((ps) => ps.filter((x) => x.id !== p.id))
                    if (b.href) window.api.browser.openExternal(b.href)
                    else
                      void runIntegAction({
                        integrationId: p.integrationId,
                        actionId: b.id,
                        ...(p.taskId ? { taskId: p.taskId } : {}),
                        ...(b.input ? { input: b.input } : {})
                      })
                  }}
                />
              )
            })}
            <button
              type="button"
              className="integ-x"
              aria-label="收起"
              onClick={() => setPrompts((ps) => ps.filter((x) => x.id !== p.id))}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    ) : null

  return createPortal(
    <>
      {promptBar}
      {modal && <IntegModal d={modal.d} {...(modal.taskId ? { taskId: modal.taskId } : {})} onClose={close} />}
    </>,
    document.body
  )
}

/** 模态本体单独成组件:挂载即开、卸载即还焦点(useEscClose 走 useFloater 那一套,Esc 在 OVERLAY 档)。 */
function IntegModal({ d, taskId, onClose }: { d: IntegDialog; taskId?: string; onClose: () => void }): React.JSX.Element {
  const ref = useEscClose('integ-modal', onClose)
  return (
    <div className="integ-scrim" onMouseDown={onClose}>
      <div ref={ref} role="dialog" aria-label={d.title} onMouseDown={(e) => e.stopPropagation()}>
        <IntegDialogView dialog={d} framed {...(taskId ? { taskId } : {})} onDismiss={onClose} />
      </div>
    </div>
  )
}

// ── 待办详情里的那一节 ──────────────────────────────────────────────────

export function TaskIntegrations({ taskId }: { taskId: string }): React.JSX.Element | null {
  const t = useIntegTick()
  const [secs, setSecs] = useState<IntegDialog[]>([])
  useEffect(() => {
    if (!has()) return
    let live = true
    void api()
      .section(taskId)
      .then((s) => {
        if (live) setSecs(s)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [taskId, t])
  // 原地认领 `section:<taskId>`:这一节里点出来的结果(刷新、改完)换在原处,不弹模态。
  useEffect(() => {
    const keys = secs.map(dialogIdent)
    for (const k of keys)
      inPlace.set(k, (d) => setSecs((ss) => ss.map((s) => (dialogIdent(s) === k ? d : s))))
    return () => keys.forEach((k) => inPlace.delete(k))
  }, [secs])
  if (secs.length === 0) return null
  return (
    <div className="integ-sections">
      {secs.map((s) => (
        <IntegDialogView key={`${s.integrationId}:${s.id}`} dialog={s} framed={false} taskId={taskId} />
      ))}
    </div>
  )
}

// ── 设置左栏「插件」组里各插件自己的那一页 ──────────────────────────────────

function IntegSettingsOne({ info }: { info: IntegrationInfo }): React.JSX.Element {
  const t = useIntegTick(info.id)
  const [d, setD] = useState<IntegDialog | null>(null)
  const [n, setN] = useState(0)
  useEffect(() => {
    let live = true
    void api()
      .settings(info.id)
      .then((x) => {
        if (live) setD(x)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [info.id, t, n])
  useEffect(() => {
    if (!d) return
    const k = dialogIdent(d)
    inPlace.set(k, setD)
    return () => {
      inPlace.delete(k)
    }
  }, [d])
  usePoll(d, () => setN((x) => x + 1))
  return (
    <div className="settings__field" id={integCardId(info.id)}>
      {d ? <IntegDialogView dialog={d} framed={false} /> : <span className="settings__hint">读取中…</span>}
    </div>
  )
}

/** 主进程登记着的集成(设置左栏 / 搜索要用)。`null` = 还没问到。跟着 integrations:changed 重拉。 */
export function useIntegrationInfos(): IntegrationInfo[] | null {
  const t = useIntegTick()
  const [list, setList] = useState<IntegrationInfo[] | null>(null)
  useEffect(() => {
    if (!has()) return setList([])
    void api().list().then(setList).catch(() => setList([]))
  }, [t])
  return list
}

/**
 * 跟着宿主一起停掉的插件 id。`null` = 宿主没停(或快照还没到)。
 *
 * 判据是主进程标的 `problem.kind === 'host'`,不是「装着就算」:用户关掉的(`disabled`)、因为依赖没开 /
 * 版本不符起不来的,重启插件进程也回不来;卸载了的根本不在快照里。
 */
export function lostWithHost(s: PluginsSnapshot): ReadonlySet<string> | null {
  if (s.host.state !== 'stopped') return null
  return new Set(s.plugins.filter((p) => p.enabled && p.problem?.kind === 'host').map((p) => p.id))
}

/** 插件宿主连崩之后停掉了(等人点「重启插件进程」)时,跟着它停的是哪些插件。见 {@link lostWithHost}。 */
export function usePluginsLostWithHost(): ReadonlySet<string> | null {
  const [lost, setLost] = useState<ReadonlySet<string> | null>(null)
  useEffect(() => {
    const p = window.api?.plugins
    if (!p?.list || !p.onChanged) return
    let alive = true
    p.list()
      .then((s) => alive && setLost(lostWithHost(s)))
      .catch(() => undefined)
    const off = p.onChanged((s) => setLost(lostWithHost(s)))
    return () => {
      alive = false
      off()
    }
  }, [])
  return lost
}

/** 这一次运行里见过的、带设置页的集成(按 id)。宿主停掉时它们被注销,左栏靠这份把页留成占位(0-11)。 */
const seenPages = new Map<string, IntegrationInfo>()

/**
 * 左栏用的集成表:宿主停掉时,把见过的、这回跟着宿主停的那几页补回来 —— 页面本身画占位
 * ({@link IntegSettingsPage} 拿到的 info 仍是 undefined)。以前它们直接从左栏消失,只在日志里留一行。
 * `lost`(集成 id 就是插件 id)里没有的不补:那是手动关掉 / 卸载的,或者宿主正在重启、马上会回来。
 */
export function withStoppedPages(infos: readonly IntegrationInfo[], lost: ReadonlySet<string> | null): readonly IntegrationInfo[] {
  for (const i of infos) if (i.settings) seenPages.set(i.id, i)
  if (!lost) return infos
  const have = new Set(infos.map((i) => i.id))
  const ghosts = [...seenPages.values()].filter((i) => lost.has(i.id) && !have.has(i.id))
  return ghosts.length ? [...infos, ...ghosts] : infos
}

/** 插件自己占的那一页:只画它一家的设置卡。插件停了 → 说清楚为什么、去哪儿恢复,不留空白页。 */
export function IntegSettingsPage({
  info,
  loading,
  hostStopped = false,
  onOpenPlugins
}: {
  info: IntegrationInfo | undefined
  loading: boolean
  hostStopped?: boolean
  onOpenPlugins?: () => void
}): React.JSX.Element {
  if (info) return <IntegSettingsOne info={info} />
  if (loading)
    return (
      <div className="settings__field">
        <span className="settings__hint">读取中…</span>
      </div>
    )
  return (
    <div className="settings__field" data-integ-page-gone={hostStopped ? 'host-stopped' : 'gone'}>
      <span className={`settings__hint${hostStopped ? ' settings__hint--bad' : ''}`}>
        {hostStopped
          ? '插件进程短时间内连续崩溃,已停止自动重启,这一页的插件跟着停了。到「插件管理」看上次退出的原因,点「重启插件进程」恢复。'
          : '这一页的插件已经停了或卸掉了。'}
      </span>
      {onOpenPlugins && (
        <div className="mcp__add-row">
          <button className="mcp__add-btn" type="button" onClick={onOpenPlugins}>
            去插件管理
          </button>
        </div>
      )}
    </div>
  )
}

// ── 多选底栏 ─────────────────────────────────────────────────────────────

export function useIntegBulkActions(): IntegBulkAction[] {
  const t = useIntegTick()
  const [list, setList] = useState<IntegBulkAction[]>([])
  useEffect(() => {
    if (!has()) return
    void api().bulkActions().then(setList).catch(() => setList([]))
  }, [t])
  return list
}

export function runIntegBulk(a: IntegBulkAction, taskIds: string[]): Promise<void> {
  return runIntegAction({ integrationId: a.integrationId, actionId: a.id, input: { taskIds } })
}

// ── 秘书面板「需要你关注」里的主按钮 ──────────────────────────────────────

export function IntegAttentionAction({ integ }: { integ: AttentionInteg }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  return (
    <button
      className="butler__attn-act"
      type="button"
      aria-disabled={busy || undefined}
      onClick={() => {
        if (busy) return
        setBusy(true)
        void runIntegAction({
          integrationId: integ.integrationId,
          actionId: integ.actionId,
          ...(integ.taskId ? { taskId: integ.taskId } : {})
        }).finally(() => setBusy(false))
      }}
    >
      {integ.label}
    </button>
  )
}

// ── 排期看板的图层(只读) ────────────────────────────────────────────────

/** 本地日 → YYYY-MM-DD(集成那边的排期只到天,两边都按本地日历日比)。 */
export function dayKey(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function useIntegLayers(start: string, end: string): IntegLayer[] {
  const t = useIntegTick()
  const [layers, setLayers] = useState<IntegLayer[]>([])
  useEffect(() => {
    if (!has()) return
    let live = true
    void api()
      .layer(start, end)
      .then((l) => {
        if (live) setLayers(l)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [start, end, t])
  return layers
}

const TONE_TEXT: Record<IntegLayerBar['tone'], string> = {
  linked: '已关联',
  mine: '未关联',
  overdue: '逾期',
  others: '别人的'
}

/**
 * 一周那一行顶上的图层带。它是看板网格里横跨整行的一格(`grid-column: 1 / -1`),内部用 subgrid
 * 沿用同一套列宽,所以横条和下面的日列天然对齐。
 *
 * `cols[i]` = 第 i 列盖住哪几天(周末收起时最后一列盖周六 + 周日)。
 */
export function IntegLayerBand({
  layers,
  cols,
  onOpenTask
}: {
  layers: IntegLayer[]
  cols: number[][]
  onOpenTask: (taskId: string) => void
}): React.JSX.Element {
  // ⚠️ 哪怕这周一条都没有也要占住这一格:看板按「每周 = 图层一行 + 日列一行」写死了行模板,
  //    这儿返回 null 的话,这一周的日列会被自动排进图层那一行(矮的那行)。
  const keys = cols.map((c) => c.map(dayKey))
  const first = keys[0]?.[0] ?? ''
  const last = keys[keys.length - 1]?.at(-1) ?? ''
  const colOf = (k: string): number => keys.findIndex((c) => c.includes(k))
  const items: Array<{ layer: IntegLayer; bar: IntegLayerBar; from: number; to: number }> = []
  const errors: string[] = []
  for (const l of layers) {
    if (l.error) errors.push(`${l.name}:${l.error}`)
    for (const b of l.bars) {
      if (!first || b.end < first || b.start > last) continue
      const s = b.start < first ? first : b.start
      const e = b.end > last ? last : b.end
      // 起止那天可能落在没画出来的日子里(不会:cols 盖满一整周),兜底按两端算。
      const from = Math.max(0, colOf(s))
      const toIdx = colOf(e)
      const to = toIdx < 0 ? cols.length - 1 : toIdx
      items.push({ layer: l, bar: b, from, to })
    }
  }
  return (
    <div className={`integ-band${items.length === 0 && errors.length === 0 ? ' is-empty' : ''}`} style={{ gridColumn: '1 / -1' }}>
      {errors.map((e) => (
        <div key={e} className="integ-band__err" style={{ gridColumn: '1 / -1' }}>
          {e}
        </div>
      ))}
      {items.map(({ layer, bar, from, to }) => (
        <button
          key={`${layer.integrationId}:${bar.id}`}
          type="button"
          className={`integ-bar integ-bar--${bar.tone}`}
          style={{ gridColumn: `${from + 1} / ${to + 2}` }}
          title={`${layer.name} · ${TONE_TEXT[bar.tone]} · ${bar.start} – ${bar.end}${bar.sub ? `\n${bar.sub}` : ''}`}
          onClick={() => {
            if (bar.taskId) onOpenTask(bar.taskId)
            else if (bar.buttons?.length)
              hostOpen?.({
                integrationId: layer.integrationId,
                id: `bar:${bar.id}`,
                title: bar.title,
                ...(bar.sub ? { subtitle: bar.sub } : {}),
                glyph: layer.glyph,
                status: { text: `${TONE_TEXT[bar.tone]} · ${bar.start} – ${bar.end}`, tone: bar.tone === 'overdue' ? 'overdue' : 'muted' },
                blocks: [],
                buttons: bar.buttons
              })
          }}
        >
          <span className="integ-glyph">{layer.glyph}</span>
          {bar.taskId && <span aria-label="已关联">🔗 </span>}
          {bar.title}
          {bar.sub && <span className="integ-bar__sub"> · {bar.sub}</span>}
        </button>
      ))}
    </div>
  )
}
