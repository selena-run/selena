// 设置 → 插件管理的零件:列表里的一行(已装 / 市场上的)、安装确认卡、开关操作,以及列表 / 详情 / 确认卡
// 共用的小块(「会连哪里」、提醒、状态名)。总页面在 plugins-settings.tsx,详情页在 plugin-detail.tsx。
// 这里不持有任何页面级状态。

import { useState, useSyncExternalStore } from 'react'
import type { PluginOpResult } from '../../shared/api/plugins'
import type { MarketEntryView, MarketView } from '../../shared/plugin-market'
import { CAPABILITY_LABEL, type PluginEgress, type PluginInfo, type PluginInstallPreview, type PluginsSnapshot, type PluginWebLogin } from '../../shared/plugins'
import { SKIN_CONSENT_NOTE } from '../../shared/skin-plugin'
import { pluginRowId, type SettingsCat } from './settings-table'
import { sourceName } from './plugin-market'
import { mineOf } from './plugin-list'

export const HOST_NAME: Record<PluginsSnapshot['host']['state'], string> = {
  idle: '没在运行,因为没有启用的插件',
  running: '运行中',
  restarting: '崩了,正在重启',
  stopped: '连续崩溃,已停止自动重启',
  'safe-mode': '安全模式(SELENA_NO_PLUGINS=1),不加载任何插件'
}
export const KIND_NAME: Record<PluginInstallPreview['kind'], string> = { install: '安装', upgrade: '升级', reinstall: '重装', dev: '添加本地目录' }

function api(): typeof window.api.plugins | null {
  return typeof window !== 'undefined' && window.api?.plugins ? window.api.plugins : null
}

export function Detail({ text }: { text?: string }): React.JSX.Element | null {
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

/** 名字对应一个值的小表。`rows` 里的假值跳过。 */
export function KV({ rows, ...rest }: { rows: (false | null | undefined | '' | [string, React.ReactNode])[] } & React.HTMLAttributes<HTMLDListElement>): React.JSX.Element {
  return (
    <dl className="plg__kv" {...rest}>
      {rows.map((r) =>
        r ? (
          <div key={r[0]}>
            <dt>{r[0]}</dt>
            <dd>{r[1]}</dd>
          </div>
        ) : null
      )}
    </dl>
  )
}

/** 清单里的 `when`:几种时机一行一种。 */
export const whenLines = (e: PluginEgress): string[] => e.when.split('\n').filter((x) => x.trim())

/** 网页登录(能力 `web.login`)去哪、取什么。 */
export function WebLoginText({ w }: { w: PluginWebLogin }): React.JSX.Element {
  return (
    <>
      打开 <code>{new URL(w.url).host}</code> 的登录页,登录后取走 <code>{w.cookie}</code>:{w.why}
    </>
  )
}

/** 「谁 + 地址」。没写 who 的老插件只有 host。 */
export function EgressHead({ e }: { e: PluginEgress }): React.JSX.Element {
  return (
    <>
      {e.who && <div className="plg__who">{e.who}</div>}
      <div className="plg__host">
        <code>{e.host}</code>
        {e.via ? ` · ${e.via}` : ''}
      </div>
    </>
  )
}

/** 皮能盖住整个界面、包括确认卡(12-21 决定不设保护区),所以明说。 */
export function SkinNote(): React.JSX.Element {
  return (
    <div className="lsp__consent-warn" data-plugin-skin-note="">
      {SKIN_CONSENT_NOTE}
    </div>
  )
}

/** 安装 / 升级的确认卡。从目录、.tgz、本地开发目录、市场来的包都过这同一张。 */
export function ConsentCard({ p, onDone }: { p: PluginInstallPreview; onDone: (r: PluginOpResult | null) => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const m = p.manifest
  const upgrade = p.kind === 'upgrade' || p.kind === 'reinstall'
  const codeless = !m.main
  // 升级时只在新增 ui.skin 时提醒。
  const skin = (upgrade ? p.addedCapabilities : m.capabilities).includes('ui.skin')
  return (
    <div className="lsp__consent plg__consent" role="group" aria-label="安装插件" data-plugin-consent={m.id}>
      <div>
        <div className="lsp__consent-head">
          要{KIND_NAME[p.kind]} {m.name} {m.version} 吗?
        </div>
        {m.description && <div className="plg__line">{m.description}</div>}
      </div>
      <KV
        rows={[
          !upgrade && !!m.setup?.length && ['用之前', m.setup.map((x) => <div key={x}>{x}</div>)],
          [
            upgrade ? '新增出口' : '会连哪里',
            <>
              {p.addedEgress.map((e) => (
                <div key={e.host + e.when} className="plg__consent-net">
                  <EgressHead e={e} />
                  <div>{whenLines(e).join(';')}</div>
                  <div>{e.why}</div>
                </div>
              ))}
              {!p.addedEgress.length && (upgrade ? '没有新增' : codeless ? '' : '它声明不联网。')}
              {codeless && <div data-plugin-codeless="">{upgrade || p.addedEgress.length ? '不含代码。' : '不联网,也不含代码。'}</div>}
            </>
          ],
          [
            upgrade ? '新增能力' : '能用到',
            <div key="caps" data-consent-caps={p.addedCapabilities.join(' ')}>
              {p.addedCapabilities.length
                ? p.addedCapabilities.map((c) => CAPABILITY_LABEL[c]).join(';') + '。'
                : upgrade
                  ? '没有新增'
                  : '不调 Selena 的任何 API。'}
              {p.addedCapabilities.length > 0 && (
                <div className="plg__host">
                  <code>{p.addedCapabilities.join(', ')}</code>
                </div>
              )}
              {skin && <SkinNote />}
            </div>
          ],
          !!m.webLogin && p.addedCapabilities.includes('web.login') && ['网页登录', <WebLoginText key="login" w={m.webLogin} />],
          // 只在有的时候列:绝大多数插件只开 http(s),多一行「无」只是噪音。
          p.addedSchemes.length > 0 && [
            upgrade ? '新增协议' : '外部协议',
            <div key="schemes" data-plugin-consent-schemes>
              {p.addedSchemes.map((s) => (
                <div key={s.scheme}>
                  <code>{s.scheme}://</code>:{s.why}
                </div>
              ))}
              <div className="plg__host">它能把这些协议的链接交给系统,由本机注册了这个协议的程序打开。</div>
            </div>
          ],
          !!p.previousVersion && ['已装', p.previousVersion],
          ['来源', <code key="from">{p.from}</code>],
          ['id', <code key="id">{m.id}</code>]
        ]}
      />
      {p.warnings.map((w) => (
        <span key={w} className="settings__hint settings__hint--bad">
          {w}
        </span>
      ))}
      <div className="lsp__consent-scope">
        装了就是信任它:插件代码以你的权限跑在 Selena 的插件进程里,能读写你能读写的文件、连任何地址。上面的能力只约束它调 Selena
        自己的 API,出口只是它的声明,Selena 不拦。插件只在本机会话里可用,远程节点上的会话用不到。
      </div>
      <div className="lsp__consent-acts">
        <button
          className="btn btn--ghost"
          type="button"
          disabled={busy}
          onClick={() => {
            void api()?.discard(p.token)
            onDone(null)
          }}
        >
          取消
        </button>
        <button
          className="btn"
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void (api()?.commit(p.token) ?? Promise.resolve<PluginOpResult>({ ok: false, message: '没有桥' })).then(onDone)
          }}
        >
          {busy ? '安装中…' : KIND_NAME[p.kind]}
        </button>
      </div>
    </div>
  )
}

/**
 * 一个插件的开关 / 卸载 / 移除。列表那一行和详情页各用一份(开关两处都有)。
 * 开关点下去当场翻:主进程要等插件进程整个重启完才回新快照(几百毫秒),框不跟手读起来像没点上。
 */
export function usePluginOps(p: PluginInfo, all: PluginInfo[], onResult: (r: PluginOpResult) => void) {
  const [ask, setAsk] = useState<null | 'disable' | 'uninstall'>(null)
  const [busy, setBusy] = useState(false)
  const [want, setWant] = useState<boolean | null>(null)
  const liveDependents = p.dependents.filter((d) => mineOf(all, d)?.enabled)
  // 卸掉在用的这份,同 id 还有一份能接上:依赖它的不受影响。
  const heir = all.some((x) => x.id === p.id && x.shadowed?.next && !x.problem)
  const names = (ids: string[]): string => ids.map((d) => mineOf(all, d)?.name ?? d).join('、')
  const run = (f: () => Promise<PluginOpResult> | undefined): void => {
    const pr = f()
    if (!pr) return
    setBusy(true)
    void pr.then((r) => {
      setBusy(false)
      setWant(null)
      setAsk(null)
      onResult(r)
    })
  }
  const setOn = (on: boolean): void => {
    setWant(on)
    run(() => api()?.setEnabled(p.id, on))
  }
  const toggle = (on: boolean): void => {
    if (!on && liveDependents.length) return setAsk('disable')
    setOn(on)
  }
  const checked = want ?? p.enabled
  const confirm =
    ask === 'disable' ? (
      <div className="mcp__add-actions">
        <span className="settings__hint settings__hint--bad">关掉它,依赖它的 {names(liveDependents)} 也会跟着起不来。</span>
        <button className="btn btn--ghost" type="button" onClick={() => setAsk(null)}>
          取消
        </button>
        <button className="btn" type="button" disabled={busy} onClick={() => setOn(false)}>
          照样关
        </button>
      </div>
    ) : ask === 'uninstall' ? (
      <div className="mcp__add-actions">
        <span className="settings__hint">
          卸载会删掉插件目录。它存的数据和密钥留着(重装回来还在)。
          {liveDependents.length && !heir ? ` 依赖它的 ${names(liveDependents)} 会起不来。` : ''}
        </span>
        <button className="btn btn--ghost" type="button" onClick={() => setAsk(null)}>
          取消
        </button>
        <button className="btn" type="button" disabled={busy} onClick={() => run(() => api()?.uninstall(p.dir))}>
          卸载
        </button>
      </div>
    ) : null
  return { busy, checked, toggle, run, setAsk, confirm }
}

/** 出了问题的一句话。没起来的才标红;清单无效但关着的、依赖没开的,只陈述。 */
function problemText(p: PluginInfo): React.JSX.Element | null {
  if (!p.problem) return null
  return (
    <span className={p.state === 'failed' ? 'plg__bad' : 'plg__line'} data-plugin-problem={p.problem.kind}>
      {p.state === 'failed' ? '没起来。' : ''}
      {p.problem.message}
    </span>
  )
}

/** 详情页用的那份:多一段原文。(列表那一行整块是按钮,里面放不了能展开的东西。) */
export function Problem({ p }: { p: PluginInfo }): React.JSX.Element | null {
  if (!p.problem) return null
  return (
    <div>
      {problemText(p)}
      <Detail text={p.problem.detail} />
    </div>
  )
}

/** 当前界面风格的 id。换风格 / 关掉风格插件时根节点上的 data-skin 会变,跟着它走。 */
function watchSkin(fn: () => void): () => void {
  const mo = new MutationObserver(fn)
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-skin'] })
  return () => mo.disconnect()
}
const useSkinId = (): string | undefined => useSyncExternalStore(watchSkin, () => document.documentElement.dataset.skin)

/** 外观插件名字后面的小色块:它每种明暗的底色。 */
function Swatch({ p }: { p: PluginInfo }): React.JSX.Element | null {
  const s = p.manifest?.skins?.[0]
  if (!s) return null
  return (
    <span className="plg__sw" aria-hidden="true">
      {s.modes.map((m) => (
        <i key={m} style={{ background: s.bootBg[m] }} />
      ))}
    </span>
  )
}

/** 行尾的「›」。点名字那一块也进详情,读屏和 Tab 只留那一个入口。 */
function Go({ onDrill }: { onDrill: () => void }): React.JSX.Element {
  return (
    <button className="plg__link plg__go" type="button" tabIndex={-1} aria-hidden="true" onClick={onDrill}>
      ›
    </button>
  )
}

/** 列表里已装的一行。正常的不标状态,只标没起来的、有更新的、本地目录的;版本、来源、卸载都在详情页里。 */
export function InstalledRow({
  p,
  all,
  upgradeTo,
  installing,
  page,
  onOpenPage,
  onResult,
  onInstall,
  onDrill,
  tail
}: {
  p: PluginInfo
  all: PluginInfo[]
  /** 市场上能升级到的版本。 */
  upgradeTo?: string
  installing: boolean
  page?: SettingsCat
  onOpenPage?: (cat: SettingsCat) => void
  onResult: (r: PluginOpResult) => void
  onInstall: () => void
  onDrill: () => void
  tail: React.ReactNode
}): React.JSX.Element {
  const ops = usePluginOps(p, all, onResult)
  const skin = useSkinId()
  const inUse = p.state === 'active' && !!p.manifest?.skins?.some((s) => s.id === skin)
  return (
    <div className={`plg__row${ops.checked ? '' : ' is-off'}`} id={pluginRowId(p.id)} data-plugin-id={p.id} data-plugin-state={p.state}>
      <input
        type="checkbox"
        aria-label={`启用${p.name}`}
        checked={ops.checked}
        disabled={ops.busy}
        onChange={(e) => ops.toggle(e.target.checked)}
      />
      <button className="plg__main" type="button" data-plugin-detail={p.id} onClick={onDrill}>
        <span className="plg__name">
          <span>{p.name}</span>
          <Swatch p={p} />
          {inUse && <span className="plg__tag">正在用</span>}
          {p.source === 'dev' && <span className="plg__tag">本地目录</span>}
          {upgradeTo && (
            <span className="plg__tag">
              {p.version} → {upgradeTo}
            </span>
          )}
        </span>
        {p.description && <span className="plg__line plg__line--clamp">{p.description}</span>}
        {problemText(p)}
      </button>
      <span className="plg__acts">
        {page && onOpenPage && (
          <button className="plg__link" type="button" data-plugin-open-page={p.id} onClick={() => onOpenPage(page)}>
            设置
          </button>
        )}
        {upgradeTo && (
          <button className="settings__btn settings__btn--primary" type="button" data-market-install={p.id} disabled={installing} onClick={onInstall}>
            {installing ? '下载中…' : '升级'}
          </button>
        )}
        <Go onDrill={onDrill} />
      </span>
      {(ops.confirm || tail) && (
        <div className="plg__tail">
          {ops.confirm}
          {tail}
        </div>
      )}
    </div>
  )
}

/** 列表里市场上还有(本机没装)的一行。 */
export function MarketRow({
  e,
  view,
  multi,
  installing,
  onInstall,
  onDrill,
  tail
}: {
  e: MarketEntryView
  view: MarketView
  /** 启用的源不止一个:标出这一条来自哪个源。 */
  multi: boolean
  installing: boolean
  onInstall: () => void
  onDrill: () => void
  tail: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="plg__row plg__row--mkt" data-market-id={e.id}>
      <button className="plg__main" type="button" data-market-detail={e.id} onClick={onDrill}>
        <span className="plg__name">
          <span>{e.name}</span>
          {multi && (
            <span className="plg__tag" data-market-row-source>
              {sourceName(view, e.source)}
            </span>
          )}
        </span>
        {e.description && <span className="plg__line plg__line--clamp">{e.description}</span>}
        {e.incompatible && <span className="plg__bad">{e.incompatible}</span>}
      </button>
      <span className="plg__acts">
        {e.pick && (
          <button className="settings__btn" type="button" data-market-install={e.id} disabled={installing} onClick={onInstall}>
            {installing ? '下载中…' : '安装'}
          </button>
        )}
        <Go onDrill={onDrill} />
      </span>
      {tail && <div className="plg__tail">{tail}</div>}
    </div>
  )
}
