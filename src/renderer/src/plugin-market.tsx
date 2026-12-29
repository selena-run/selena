// 「插件管理」里和市场有关的几块:源的显示名、没取到的源那几条提示、「插件源」子页。
// 列表来自主进程按源取来的索引(main/plugins/market.ts);装 / 升级走插件管理同一张同意卡、同一个 commit ——
// 市场只多了「下载 + 核 sha256」那一步,在主进程里。
//
// 方案 B(比稿页,12-21 定):市场不再单独一页,并进插件管理的统一列表;
// 插件源是从列表点进去的子页(像 JetBrains 管理插件仓库)。样式:一行 = `.mcp__row`。
//
// 这个文件不 import plugins-settings.tsx(那边 import 这边),免得成环。

import { useEffect, useState } from 'react'
import type { MarketSource, MarketSourceView, MarketView } from '../../shared/plugin-market'

function api(): typeof window.api.plugins | null {
  return typeof window !== 'undefined' && window.api?.plugins ? window.api.plugins : null
}

export const kb = (n: number): string => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`)

export const hostOf = (u: string): string => {
  try {
    return new URL(u).host
  } catch {
    return u
  }
}

/** 源的显示名:索引里的 `name`,没有就用主机名。不让手改(改了和源自己说的对不上)。 */
export const sourceName = (view: MarketView | null, url: string): string => view?.sources.find((s) => s.url === url)?.name ?? hostOf(url)

const when = (ms: number): string => new Date(ms).toLocaleString('zh-CN', { hour12: false })

function Raw({ text }: { text?: string }): React.JSX.Element | null {
  if (!text) return null
  return (
    <details className="settings__hint">
      <summary>原文</summary>
      <pre className="mcp__cmd" style={{ whiteSpace: 'pre-wrap' }}>
        {text}
      </pre>
    </details>
  )
}

/** 列表里「市场上还有」那一节上方:每个这次没取到的源一条。 */
export function SourceErrorBanners({ view, onOpenSources }: { view: MarketView; onOpenSources: () => void }): React.JSX.Element {
  return (
    <>
      {view.sources
        .filter((s) => s.enabled && s.error)
        .map((s) => (
          <span key={s.url} className="settings__hint settings__hint--bad" data-market-error={s.url}>
            「{sourceName(view, s.url)}」这次没取到:{s.error}。别的源照常;
            {s.fetchedAt ? `它的条目用的是 ${when(s.fetchedAt)} 取到的旧列表。` : '它上面的插件这次列不出来。'}{' '}
            <button className="mcp__edit" type="button" onClick={onOpenSources}>
              看插件源
            </button>
          </span>
        ))}
    </>
  )
}

/**
 * 「插件源」子页。改动一律整张表交给主进程(marketSetSources),主进程校验、存盘、清掉删了的源的缓存;
 * 校验的话(只认 https、不带用户名密码、不重复、最多 20 个、默认源不能删)由主进程说,这里原样显示。
 */
export function SourcesPage({
  view,
  installedName,
  loading,
  onBack,
  onRefresh,
  onChanged
}: {
  view: MarketView
  /** 插件 id → 本机显示名(删源确认里点名「从它装的 X 留着」)。 */
  installedName: (id: string) => string | undefined
  loading: boolean
  onBack: () => void
  onRefresh: () => void
  /** 存好了:重新读一次视图(新加 / 改了地址的源没有缓存,主进程会去取;别的源用缓存)。 */
  onChanged: () => void
}): React.JSX.Element {
  /** null = 没在编辑;'new' = 底下的添加框;其它 = 正在改的那条源的地址。 */
  const [form, setForm] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [ask, setAsk] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 点下去当场照新表画(开关翻、行换位置),主进程存好、视图重读回来再换成真的 —— 不然开关要等一个
  // 往返才翻,读起来像没点上(同插件行的 `want`)。存失败当场退回。
  const [optimistic, setOptimistic] = useState<MarketSource[] | null>(null)
  useEffect(() => setOptimistic(null), [view])
  const list: MarketSource[] = optimistic ?? view.sources.map((s) => ({ url: s.url, enabled: s.enabled }))
  const known = new Map(view.sources.map((s) => [s.url, s]))
  const rows: MarketSourceView[] = list.map(
    (x) => ({ ...(known.get(x.url) ?? { url: x.url, builtin: false, fetchedAt: null, count: 0, skipped: [] }), enabled: x.enabled })
  )

  const save = (next: MarketSource[], after?: () => void): void => {
    const a = api()
    if (!a) return
    setBusy(true)
    setErr(null)
    setOptimistic(next)
    void a.marketSetSources(next).then((r) => {
      setBusy(false)
      if (!r.ok) {
        setOptimistic(null)
        return setErr(r.message)
      }
      after?.()
      onChanged()
    })
  }
  const move = (i: number, d: -1 | 1): void => {
    const next = [...list]
    const j = i + d
    const a = next[i]
    const b = next[j]
    if (!a || !b) return
    next[i] = b
    next[j] = a
    save(next)
  }
  const openForm = (key: string, value: string): void => {
    setForm(key)
    setDraft(value)
    setErr(null)
    setAsk(null)
  }
  const submit = (): void => {
    const u = draft.trim()
    const next = form === 'new' ? [...list, { url: u, enabled: true }] : list.map((s) => (s.url === form ? { ...s, url: u } : s))
    save(next, () => setForm(null))
  }

  const editor = (
    <div className="mcp__edit-form" data-source-form={form ?? ''}>
      <input
        className="settings__input"
        type="url"
        spellCheck={false}
        autoFocus
        placeholder="https://…/index.json"
        value={draft}
        aria-label="插件源地址"
        onChange={(ev) => setDraft(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.key === 'Enter') submit()
        }}
        style={{ width: '100%', fontFamily: 'var(--font-mono)' }}
      />
      {err && (
        <span className="settings__hint settings__hint--bad" data-source-err>
          {err}
        </span>
      )}
      <div className="mcp__add-actions">
        <button className="btn btn--ghost" type="button" onClick={() => (setForm(null), setErr(null))}>
          取消
        </button>
        <button className="btn" type="button" disabled={busy || !draft.trim()} data-source-save onClick={submit}>
          {form === 'new' ? '添加并取一次列表' : '保存'}
        </button>
      </div>
    </div>
  )

  return (
    <div className="settings__field" id="set-plugin-sources-page" data-plugin-sources>
      <div className="mcp__row-head">
        <button className="mcp__edit" type="button" data-plugins-back onClick={onBack}>
          ‹ 全部插件
        </button>
        <span className="mcp__spacer" />
        {rows.some((s) => s.enabled) && (
          <button className="mcp__edit" type="button" disabled={loading} data-market-refresh onClick={onRefresh}>
            {loading ? '刷新中…' : '刷新'}
          </button>
        )}
      </div>
      <span className="settings__label">插件源</span>
      <span className="settings__hint">
        每个源是一个 index.json 的地址,只认 https。同一个插件几个源都有时,排在上面的源说了算;从市场装的插件记住装它的源,以后只从那里升级。只在打开插件管理、点「刷新」、点「安装 /
        升级」时联网,不带任何凭据、不上传任何东西。
      </span>
      {rows.length === 0 && form !== 'new' && <div className="mcp__empty empty-state">还没有插件源。</div>}
      {rows.map((s, i) => {
        const from = Object.entries(view.origin)
          .filter(([, u]) => u === s.url)
          .map(([id]) => installedName(id))
          .filter((n): n is string => !!n)
        const state = !s.enabled ? 'off' : s.error ? 'error' : s.fetchedAt ? 'ok' : 'never'
        return (
          <div key={s.url} className={`mcp__row${form === s.url ? ' is-open' : ''}`} data-market-source={s.url} data-source-state={state}>
            <div className="mcp__row-head">
              <label className="mcp__toggle" title={s.enabled ? '停用这个源' : '启用这个源'}>
                <input
                  type="checkbox"
                  checked={s.enabled}
                  disabled={busy}
                  onChange={(ev) => save(list.map((x) => (x.url === s.url ? { ...x, enabled: ev.target.checked } : x)))}
                />
                <span className="mcp__name">{sourceName(view, s.url)}</span>
              </label>
              {s.builtin && <span className="mcp__tier">默认</span>}
              <span className="mcp__tier" data-source-status>
                {!s.enabled
                  ? '已停用'
                  : s.error
                    ? '这次没取到'
                    : s.fetchedAt
                      ? `${s.count} 个插件 · ${when(s.fetchedAt)}`
                      : loading
                        ? '正在取…'
                        : '还没取到过'}
              </span>
              <span className="mcp__spacer" />
              <button className="mcp__edit" type="button" disabled={busy || i === 0} data-source-up aria-label="往上挪" title="往上挪:同一个插件几个源都有时优先用它" onClick={() => move(i, -1)}>
                ↑
              </button>
              <button className="mcp__edit" type="button" disabled={busy || i === rows.length - 1} data-source-down aria-label="往下挪" title="往下挪" onClick={() => move(i, 1)}>
                ↓
              </button>
              {!s.builtin && (
                <>
                  <button className="mcp__edit" type="button" disabled={busy} data-source-edit onClick={() => openForm(s.url, s.url)}>
                    编辑
                  </button>
                  <button className="mcp__del" type="button" disabled={busy} data-source-del onClick={() => (setAsk(s.url), setForm(null))}>
                    删除
                  </button>
                </>
              )}
            </div>
            <div className="mcp__cmd">{s.url}</div>
            {s.enabled && s.error && (
              <>
                <span className="settings__hint settings__hint--bad" data-source-error>
                  {s.error}
                  {s.fetchedAt ? `。用的是 ${when(s.fetchedAt)} 取到的旧列表。` : '。'}
                </span>
                <Raw text={`GET ${s.url}\n${s.error}`} />
              </>
            )}
            {s.skipped.length > 0 && (
              <details className="settings__hint" data-market-skipped>
                <summary>源上有 {s.skipped.length} 条格式不对,没列出来</summary>
                <pre className="mcp__cmd" style={{ whiteSpace: 'pre-wrap' }}>
                  {s.skipped.join('\n')}
                </pre>
              </details>
            )}
            {form === s.url && editor}
            {ask === s.url && (
              <div className="mcp__add-actions" data-source-ask>
                <span className="settings__hint">
                  删掉「{sourceName(view, s.url)}」?
                  {from.length ? `从它装的 ${from.join('、')} 留着,只是以后按顺序从别的源找升级。` : '从它装的插件不受影响。'}
                </span>
                <button className="btn btn--ghost" type="button" onClick={() => setAsk(null)}>
                  取消
                </button>
                <button
                  className="btn"
                  type="button"
                  disabled={busy}
                  data-source-del-yes
                  onClick={() =>
                    save(
                      list.filter((x) => x.url !== s.url),
                      () => setAsk(null)
                    )
                  }
                >
                  删除
                </button>
              </div>
            )}
          </div>
        )
      })}
      {form === 'new' ? (
        <div className="mcp__row is-open">{editor}</div>
      ) : (
        <div className="mcp__add-row">
          <button className="mcp__add-btn" type="button" data-source-new disabled={busy} onClick={() => openForm('new', '')}>
            + 添加插件源
          </button>
        </div>
      )}
      {err && form === null && (
        <span className="settings__hint settings__hint--bad" data-source-err>
          {err}
        </span>
      )}
    </div>
  )
}
