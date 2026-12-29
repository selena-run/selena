// 设置 → 插件管理。只读主进程给的快照(window.api.plugins),渲染层不加载任何插件代码。
//
// 已装的和市场上的并成**一张列表**(12-21 方案 B,比稿页):没起来 → 有更新 →
// 已安装 → 市场上还有;顶上一个搜索框 + 筛选;点名字下钻进详情页(‹ 返回);装目录 / .tgz、本地开发目录、
// 插件源、刷新、重启插件进程这些低频动作收进 ⋯ 菜单;插件进程的状态落在页底。没有「全部升级」。
//
// 行怎么写、怎么排是 12-24 的方案甲(比稿页):每个插件一句话,已安装的按用途分组;
// 正常的不标状态,只标没起来的和有更新的;同 id 几份只占一行,没在用的那份写进详情。排序和去重在 plugin-list.ts。
//
// 行 / 确认卡在 plugins-parts.tsx,详情页在 plugin-detail.tsx,插件源子页在 plugin-market.tsx。样式是 styles.css 的
// `.plg__*`,只用现成 token,不给皮挖洞(设计文档);⋯ 菜单 = `.gitmenu`。⋯ 菜单不用抬层级:AnchoredPopover
// portal 到 body,设置弹窗的 --z-modal 封在 `.app` 的 isolation 里,菜单天然在它上面(styles.css `.ptabs-picker` 那条注释)。
//
// 联网:只在这一页挂载时(各个启用的源,10 分钟内取过就用缓存)、点「刷新」、点「安装 / 升级」时发生。

import { useEffect, useRef, useState } from 'react'
import type { PluginOpResult } from '../../shared/api/plugins'
import type { MarketEntryView, MarketView } from '../../shared/plugin-market'
import type { PluginInfo, PluginInstallPreview, PluginPanelView, PluginPickResult, PluginsSnapshot } from '../../shared/plugins'
import { fieldId } from './settings-shared'
import { Segmented } from './settings-controls'
import type { PluginLanding, SettingsCat } from './settings-table'
import { AnchoredPopover } from './ui-shared'
import { PluginDetail } from './plugin-detail'
import { categoryName, dedupe, failedIds, groupByCategory, marketStatus, mineOf as pickMine, newerProblem } from './plugin-list'
import { SourceErrorBanners, SourcesPage } from './plugin-market'
import { ConsentCard, Detail, HOST_NAME, InstalledRow, KIND_NAME, MarketRow } from './plugins-parts'

type Filter = 'all' | 'upd' | 'inst' | 'mkt'
const FILTERS: { id: Filter; name: string }[] = [
  { id: 'all', name: '全部' },
  { id: 'upd', name: '有更新' },
  { id: 'inst', name: '已安装' },
  { id: 'mkt', name: '可安装' }
]
/** 列表 / 某个插件的详情 / 插件源子页。 */
type At = null | { kind: 'detail'; id: string } | { kind: 'sources' }
/** 一条提示。`id` = 挂在哪个插件那一行 / 详情页底下;没有(或那一行不在眼前)就挂在列表顶上。 */
type Msg = { id?: string; text: string; detail?: string; bad: boolean }

function api(): typeof window.api.plugins | null {
  return typeof window !== 'undefined' && window.api?.plugins ? window.api.plugins : null
}

/** 确认卡 / 提示。出现时滚到眼前 —— 列表一长,点了「安装」那张卡可能在屏幕外。 */
function Tail({
  preview,
  msg,
  onDone
}: {
  preview: PluginInstallPreview | null
  msg: Msg | null
  onDone: (r: PluginOpResult | null) => void
}): React.JSX.Element | null {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (preview || msg) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [preview, msg])
  if (!preview && !msg) return null
  return (
    <div ref={ref}>
      {preview && <ConsentCard p={preview} onDone={onDone} />}
      {msg && (
        <>
          <span className={`settings__hint${msg.bad ? ' settings__hint--bad' : ''}`} data-plugin-msg>
            {msg.text}
          </span>
          <Detail text={msg.detail} />
        </>
      )}
    </div>
  )
}

const matches = (q: string, ...xs: (string | undefined)[]): boolean => {
  const k = q.trim().toLowerCase()
  return !k || xs.some((x) => x?.toLowerCase().includes(k))
}

export function PluginsSettings({
  pages,
  onOpenPage,
  landing,
  panels,
  onOpenPanel
}: {
  /** 插件 id → 它自己那一页(settings.tsx 从设置页表里拼)。 */
  pages?: ReadonlyMap<string, SettingsCat>
  onOpenPage?: (cat: SettingsCat) => void
  /** 直接开在哪个插件的详情页、底下写什么。 */
  landing?: PluginLanding
  /** 当前项目的插件面板。 */
  panels?: readonly PluginPanelView[]
  onOpenPanel?: (view: PluginPanelView) => void
} = {}): React.JSX.Element {
  const [snap, setSnap] = useState<PluginsSnapshot | null>(null)
  const [view, setView] = useState<MarketView | null>(null)
  const [loading, setLoading] = useState(false)
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [at, setAt] = useState<At>(null)
  const [preview, setPreview] = useState<PluginInstallPreview | null>(null)
  const [msg, setMsg] = useState<Msg | null>(null)
  const [landed, setLanded] = useState<PluginLanding | undefined>(undefined)
  if (landing && landed !== landing) {
    setLanded(landing)
    setAt({ kind: 'detail', id: landing.id })
    setMsg({ id: landing.id, text: landing.note, bad: false })
  }
  const [busyId, setBusyId] = useState<string | null>(null)
  const [restarting, setRestarting] = useState(false)
  const [menu, setMenu] = useState<HTMLElement | null>(null)
  const topRef = useRef<HTMLDivElement>(null)
  // 「没起来」要看上一份快照才判得准(见 failedIds),所以存成状态,快照变了当场跟着算。
  const [failed, setFailed] = useState<{ of: PluginsSnapshot | null; ids: ReadonlySet<string> }>({ of: null, ids: new Set() })
  if (snap && failed.of !== snap) setFailed({ of: snap, ids: failedIds(failed.ids, snap.plugins) })

  const load = (refresh: boolean): void => {
    const a = api()
    if (!a) return
    setLoading(true)
    void a.marketView(refresh).then((v) => {
      setView(v)
      setLoading(false)
    })
  }

  useEffect(() => {
    const a = api()
    if (!a) return
    let live = true
    void a.list().then((s) => live && setSnap(s))
    load(false)
    const off = a.onChanged((s) => setSnap(s))
    return () => {
      live = false
      off()
    }
  }, [])

  // 换页(下钻 / 返回 / 进插件源)回到面板顶上,不然停在上一页滚到的位置。
  useEffect(() => {
    topRef.current?.closest('.settings__panel')?.scrollTo({ top: 0 })
  }, [at])

  const mineOf = (id: string): PluginInfo | undefined => pickMine(snap?.plugins ?? [], id)
  const entryOf = (id: string): MarketEntryView | undefined => view?.entries.find((e) => e.id === id)

  // 详情页里的插件没了(卸载 / 移除了,市场上也没有):回列表。市场视图还没到的时候不判,免得误退。
  const detailId = at?.kind === 'detail' ? at.id : null
  const detailGone = !!detailId && !!snap && !!view && !mineOf(detailId) && !entryOf(detailId)
  useEffect(() => {
    if (detailGone) setAt(null)
  }, [detailGone])

  const onResult = (r: PluginOpResult | null, id?: string): void => {
    if (!r) return setMsg(null)
    setMsg(r.ok ? null : { ...(id ? { id } : {}), text: r.message, ...(r.detail ? { detail: r.detail } : {}), bad: true })
  }

  const pick = (kind: 'dir' | 'archive' | 'dev'): void => {
    const a = api()
    if (!a) return
    setMsg(null)
    void a.pick(kind).then((r: PluginPickResult) => {
      if (r.kind === 'canceled') return
      if (r.kind === 'error') return setMsg({ text: r.message, ...(r.detail ? { detail: r.detail } : {}), bad: true })
      setPreview(r.preview)
    })
  }

  const install = (id: string): void => {
    const a = api()
    if (!a) return
    setMsg(null)
    setPreview(null)
    setBusyId(id)
    void a.marketInstall(id).then((r) => {
      setBusyId(null)
      if (r.kind === 'error') setMsg({ id, text: r.message, ...(r.detail ? { detail: r.detail } : {}), bad: true })
      else if (r.kind === 'preview') setPreview(r.preview)
    })
  }

  const onConsentDone = (r: PluginOpResult | null): void => {
    const p = preview
    setPreview(null)
    if (!r || !p) return setMsg(null)
    const id = p.manifest.id
    if (r.ok) {
      setMsg({ id, text: `${KIND_NAME[p.kind]}好了:${p.manifest.name} ${p.manifest.version}`, bad: false })
      // 「装它的源」是 commit 时主进程记的 —— 重读一次视图(缓存还新,不联网)。
      load(false)
    } else setMsg({ id, text: r.message, ...(r.detail ? { detail: r.detail } : {}), bad: true })
  }

  const restart = (): void => {
    setRestarting(true)
    void api()
      ?.restartHost()
      .then((r) => {
        setRestarting(false)
        onResult(r)
      })
  }

  if (!snap)
    return (
      <div className="settings__field" id={fieldId('plugins')}>
        <span className="settings__hint">读取中…</span>
      </div>
    )

  // ── 合并:没起来 → 有更新 → 已安装 → 市场上还有 ──────────────────────────
  const plugins = dedupe(snap.plugins)
  const upgradeOf = (p: PluginInfo): string | undefined => {
    const e = entryOf(p.id)
    return e && marketStatus(e, p).update ? e.pick?.version : undefined
  }
  // 没起来的点进去也只会看到「已经停了」,不给「设置」。
  const pageOf = (p: PluginInfo): SettingsCat | undefined => (p.state === 'active' && !p.problem ? pages?.get(p.id) : undefined)
  const hit = plugins.filter((p) => matches(q, p.name, p.id, p.description, categoryName(p.manifest)))
  const down = hit.filter((p) => failed.ids.has(p.id))
  const updates = hit.filter((p) => !failed.ids.has(p.id) && upgradeOf(p))
  const installed = hit.filter((p) => !failed.ids.has(p.id) && !upgradeOf(p))
  const market = (view?.entries ?? []).filter((e) => !mineOf(e.id))
  const more = market.filter((e) => matches(q, e.name, e.id, e.description, e.author, categoryName(e)))
  const liveSources = view?.sources.filter((s) => s.enabled) ?? []
  const nFailedSrc = liveSources.filter((s) => s.error).length
  const nMore = market.length
  // 市场上有更新的版本、但这台用不了的:不算「有更新」,「有更新」那一页空着时点名说一声。
  const stuck = plugins.filter((p) => {
    const e = entryOf(p.id)
    return e && p.source !== 'dev' && newerProblem(e, p)
  })
  const count: Record<Filter, number | null> = { all: null, upd: plugins.filter(upgradeOf).length, inst: plugins.length, mkt: nMore }
  const show = (f: Filter): boolean => filter === 'all' || filter === f
  // 有更新的、没起来的也都是装着的,「已安装」里照样列;没起来但有更新的,在「有更新」里也要找得到。
  const shownDown = show('inst') ? down : show('upd') ? down.filter(upgradeOf) : []
  const shownUpd = show('upd') || show('inst') ? updates : []

  // 确认卡 / 提示挂在哪:那个插件的行(或详情页)在眼前就挂它底下,否则挂列表顶上。
  const onScreen = new Set<string>(
    at?.kind === 'detail'
      ? [at.id]
      : at
        ? []
        : [...shownDown, ...shownUpd, ...(show('inst') ? installed : [])].map((p) => p.id).concat(show('mkt') ? more.map((e) => e.id) : [])
  )
  const tailFor = (id: string): React.ReactNode => {
    const pv = preview?.manifest.id === id ? preview : null
    const m = msg?.id === id ? msg : null
    return pv || m ? <Tail preview={pv} msg={m} onDone={onConsentDone} /> : null
  }
  const topPreview = preview && !onScreen.has(preview.manifest.id) ? preview : null
  const topMsg = msg && !(msg.id && onScreen.has(msg.id)) ? msg : null

  const h = snap.host
  const hostBad = h.state === 'stopped' || h.state === 'restarting'
  const footer = (
    <div className="settings__field" id={fieldId('plugin-host')}>
      <div className="plg__foot">
        <span className={hostBad ? 'plg__bad' : undefined} data-plugin-host={h.state}>
          插件进程{h.state === 'running' ? '运行中。开关插件会重启它,不影响对话。' : `:${HOST_NAME[h.state]}。`}
          {h.crashes ? `这一段崩过 ${h.crashes} 次。` : ''}
        </span>
        {h.state !== 'safe-mode' && (
          <button className="plg__link" type="button" disabled={restarting} data-plugins-restart onClick={restart}>
            {restarting ? '重启中…' : '重启插件进程'}
          </button>
        )}
      </div>
      {h.lastExit && (
        <>
          <span className="settings__hint">
            上次意外退出:{new Date(h.lastExit.at).toLocaleString('zh-CN', { hour12: false })},退出码 {h.lastExit.code ?? '无'}
          </span>
          <Detail text={h.lastExit.stderrTail} />
        </>
      )}
    </div>
  )

  if (at?.kind === 'sources')
    return (
      <div ref={topRef}>
        {view ? (
          <SourcesPage
            view={view}
            installedName={(id) => mineOf(id)?.name}
            loading={loading}
            onBack={() => setAt(null)}
            onRefresh={() => load(true)}
            onChanged={() => load(false)}
          />
        ) : (
          <span className="settings__hint">读取中…</span>
        )}
      </div>
    )

  if (at?.kind === 'detail') {
    const mine = mineOf(at.id)
    const entry = entryOf(at.id)
    const page = mine ? pageOf(mine) : undefined
    return (
      <div ref={topRef} className="plg">
        {(mine || entry) && (
          <PluginDetail
            id={at.id}
            {...(mine ? { mine } : {})}
            snap={snap}
            {...(entry ? { entry } : {})}
            view={view}
            installing={busyId === at.id}
            {...(page ? { page } : {})}
            {...(onOpenPage ? { onOpenPage } : {})}
            panels={(panels ?? []).filter((v) => v.plugin === at.id)}
            {...(onOpenPanel ? { onOpenPanel } : {})}
            onResult={(r) => onResult(r, at.id)}
            onInstall={() => install(at.id)}
            onBack={() => {
              setAt(null)
              // 落地时那句说明不跟回列表;出错的那句照旧留着。
              setMsg((m) => (m?.bad ? m : null))
            }}
            tail={tailFor(at.id)}
          />
        )}
        {/* 没起来的提示会叫人点「重启插件进程」,那颗按钮得在这一页上。 */}
        {(hostBad || mine?.problem) && footer}
      </div>
    )
  }

  const drill = (id: string): void => {
    setMenu(null)
    setAt({ kind: 'detail', id })
  }
  const head = (title: string, n: number, extra?: React.ReactNode): React.JSX.Element => (
    <div className="plg__sec-head">
      <span className="settings__label">
        {title} <span className="plg__n">{n}</span>
      </span>
      <span className="mcp__spacer" />
      {extra}
    </div>
  )
  const row = (p: PluginInfo): React.JSX.Element => {
    const page = pageOf(p)
    const up = upgradeOf(p)
    return (
      <InstalledRow
        key={p.id}
        p={p}
        all={snap.plugins}
        {...(up ? { upgradeTo: up } : {})}
        installing={busyId === p.id}
        {...(page ? { page } : {})}
        {...(onOpenPage ? { onOpenPage } : {})}
        onResult={(r) => onResult(r, p.id)}
        onInstall={() => install(p.id)}
        onDrill={() => drill(p.id)}
        tail={tailFor(p.id)}
      />
    )
  }
  const sourcesLink = (
    <button className="plg__link" type="button" id={fieldId('plugin-sources')} data-open-sources onClick={() => setAt({ kind: 'sources' })}>
      {liveSources.length ? `${liveSources.length} 个源${nFailedSrc ? `(${nFailedSrc} 个没取到)` : ''} ›` : '插件源 ›'}
    </button>
  )
  const anyShown = shownDown.length + shownUpd.length > 0 || (show('inst') && installed.length > 0) || (show('mkt') && more.length > 0)
  const empty =
    q && !anyShown && filter !== 'mkt'
      ? '没有符合的插件。'
      : filter === 'upd' && !anyShown
        ? stuck.length
          ? `没有这台能装的更新。${stuck.map((p) => p.name).join('、')}在市场上有更新的版本,但这台用不了,原因写在详情页的「版本」那一行。`
          : '装着的插件都是最新的,或者市场上没有它们。'
        : (filter === 'all' || filter === 'inst') && !plugins.length && !q
          ? '还没有装插件。'
          : null

  return (
    <div ref={topRef} className="plg">
      <div className="settings__field plg__top" id={fieldId('plugins')}>
        <div className="plg__find">
          <input
            className="settings__input"
            type="search"
            spellCheck={false}
            placeholder="搜索已安装和市场"
            aria-label="搜索插件"
            data-plugins-search
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <button
            className="settings__btn"
            type="button"
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={!!menu}
            data-plugins-more
            onClick={(e) => setMenu(menu ? null : e.currentTarget)}
          >
            ⋯
          </button>
        </div>
        {menu && (
          <AnchoredPopover anchor={menu} className="gitmenu" align="right" role="menu" onClose={() => setMenu(null)}>
            {(
              [
                ['dir', '从目录安装…'],
                ['archive', '从 .tgz 安装…'],
                ['dev', '添加本地开发目录…']
              ] as const
            ).map(([k, t]) => (
              <button
                key={k}
                type="button"
                role="menuitem"
                className="gitmenu__item"
                data-plugins-menu={k}
                onClick={() => {
                  setMenu(null)
                  pick(k)
                }}
              >
                {t}
              </button>
            ))}
            <div className="gitmenu__sep" />
            <button type="button" role="menuitem" className="gitmenu__item" data-plugins-menu="sources" onClick={() => {
                setMenu(null)
                setAt({ kind: 'sources' })
              }}
            >
              插件源…({liveSources.length ? `${liveSources.length} 个` : '没有'})
            </button>
            <button
              type="button"
              role="menuitem"
              className="gitmenu__item"
              data-plugins-menu="refresh"
              disabled={loading || !liveSources.length}
              onClick={() => {
                setMenu(null)
                load(true)
              }}
            >
              {loading ? '正在刷新市场列表…' : '刷新市场列表'}
            </button>
            {h.state !== 'safe-mode' && (
              <>
                <div className="gitmenu__sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="gitmenu__item"
                  data-plugins-menu="restart"
                  disabled={restarting}
                  onClick={() => {
                    setMenu(null)
                    restart()
                  }}
                >
                  重启插件进程
                </button>
              </>
            )}
          </AnchoredPopover>
        )}
        <Segmented label="筛选插件" value={filter}>
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="radio"
              aria-checked={filter === f.id}
              data-plugins-filter={f.id}
              className={`segmented__btn${filter === f.id ? ' is-active' : ''}`}
              onClick={() => setFilter(f.id)}
            >
              {f.name}
              {count[f.id] ? ` ${count[f.id]}` : ''}
            </button>
          ))}
        </Segmented>
        {(topPreview || topMsg) && <Tail preview={topPreview} msg={topMsg} onDone={onConsentDone} />}
        {empty && <div className="mcp__empty empty-state">{empty}</div>}
      </div>

      {shownDown.length > 0 && (
        <div className="settings__field plg__sec" data-plugins-section="down">
          {head('没起来', shownDown.length)}
          <div className="plg__card">{shownDown.map(row)}</div>
        </div>
      )}
      {shownUpd.length > 0 && (
        <div className="settings__field plg__sec" data-plugins-section="upd">
          {head('有更新', shownUpd.length)}
          <div className="plg__card">{shownUpd.map(row)}</div>
        </div>
      )}
      {show('inst') && installed.length > 0 && (
        <div className="settings__field plg__sec" data-plugins-section="inst">
          {head('已安装', installed.length)}
          {groupByCategory(installed).map((g) => (
            <div key={g.name}>
              <div className="plg__cat">{g.name}</div>
              <div className="plg__card">{g.list.map(row)}</div>
            </div>
          ))}
        </div>
      )}
      {show('mkt') && (
        <div className="settings__field plg__sec" id={fieldId('plugin-market')} data-plugins-section="mkt">
          {head(
            '市场上还有',
            more.length,
            <>
              {sourcesLink}
              {liveSources.length > 0 && (
                <button className="plg__link" type="button" disabled={loading} data-market-refresh onClick={() => load(true)}>
                  {loading ? '刷新中…' : '刷新'}
                </button>
              )}
            </>
          )}
          {!view ? (
            <span className="settings__hint">读取中…</span>
          ) : !liveSources.length ? (
            <div className="mcp__empty empty-state" data-market-empty>
              {view.sources.length ? '插件源都停用了' : '还没有插件源'},所以看不到市场上的插件。插件源是一个 index.json 的地址,只认 https。{' '}
              <button className="mcp__add-btn" type="button" onClick={() => setAt({ kind: 'sources' })}>
                {view.sources.length ? '去插件源…' : '添加插件源…'}
              </button>
            </div>
          ) : (
            <>
              <SourceErrorBanners view={view} onOpenSources={() => setAt({ kind: 'sources' })} />
              {more.length === 0 && <span className="settings__hint">{q ? '市场上没有符合的。' : '源上的插件都装上了,或者源上还没有插件。'}</span>}
              {more.length > 0 && (
                <div className="plg__card">
                  {more.map((e) => (
                    <MarketRow
                      key={e.id}
                      e={e}
                      view={view}
                      multi={liveSources.length > 1}
                      installing={busyId === e.id}
                      onInstall={() => install(e.id)}
                      onDrill={() => drill(e.id)}
                      tail={tailFor(e.id)}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {footer}
    </div>
  )
}
