// 设置 → 插件管理 → 一个插件的详情页。顺序是给要决定「装不装、开不开」的人看的:
// 能做什么 → 用之前 → 会连哪里 → 能用到 Selena 的 → 它实际加进来的工具 / 提示 / 策略 → 技术信息。
// 前几节来自清单(shared/plugins.ts 的 PluginAbout);老插件没写的那几节就不出现。

import type { PluginOpResult } from '../../shared/api/plugins'
import type { MarketEntryView, MarketView } from '../../shared/plugin-market'
import {
  apiNeedText,
  CAPABILITY_LABEL,
  IMPLEMENTED_CAPABILITIES,
  type PluginAbout,
  type PluginCapability,
  type PluginContributions,
  type PluginEgress,
  type PluginExternalScheme,
  type PluginInfo,
  type PluginPanelView,
  type PluginsSnapshot,
  type PluginWebLogin
} from '../../shared/plugins'
import { credentialKindLabel } from '../../shared/sudo-target'
import { kb, sourceName } from './plugin-market'
import { marketStatus, mineOf, newerProblem, shadowedNote } from './plugin-list'
import { Detail, EgressHead, KV, Problem, SkinNote, usePluginOps, WebLoginText, whenLines } from './plugins-parts'
import type { SettingsCat } from './settings-table'

const STATE_NAME: Record<PluginInfo['state'], string> = { active: '运行中', starting: '启动中', disabled: '已关闭', failed: '没起来' }
const SOURCE_NAME: Record<PluginInfo['source'], string> = { builtin: 'Selena 自带', installed: '已安装', dev: '本地目录' }
const TOOL_CLASS_NAME = { read: '只读', write: '写外部系统,每次都问你', local: '只改 Selena 这边' } as const
const PROMPT_SLOT_NAME = { tasks: '待办规矩', inbox: '待裁决来源', sources: '外部来源' } as const
const PLATFORM_NAME: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

function api(): typeof window.api.plugins | null {
  return typeof window !== 'undefined' && window.api?.plugins ? window.api.plugins : null
}

function Section({ title, children, ...rest }: { title: string } & React.HTMLAttributes<HTMLElement>): React.JSX.Element {
  return (
    <section {...rest}>
      <div className="plg__h">{title}</div>
      {children}
    </section>
  )
}

const List = ({ items }: { items: string[] }): React.JSX.Element => (
  <ul className="plg__ul">
    {items.map((x) => (
      <li key={x}>{x}</li>
    ))}
  </ul>
)

/** 这一页要讲的那份:装着的看它自己的清单,没装的看市场上那一版。 */
interface Facts extends PluginAbout {
  capabilities: readonly PluginCapability[]
  egress: readonly PluginEgress[]
  externalSchemes?: readonly PluginExternalScheme[]
  webLogin?: PluginWebLogin
  engines: { selena: string }
  platforms?: readonly string[]
  requires?: readonly string[]
  /** 不含代码。市场索引里没有这一项,不知道就不说。 */
  codeless?: boolean
  /** 只有市场上那份会有:要更新 Selena 才能装,而且写了这个 Selena 认不出的内容。 */
  unread?: readonly string[]
}

function factsOf(mine: PluginInfo | undefined, entry: MarketEntryView | undefined): Facts | null {
  if (mine) return mine.manifest ? { ...mine.manifest, codeless: !mine.manifest.main } : null
  if (!entry) return null
  const { category, features, setup } = entry
  return { ...(entry.pick ?? entry.latest), category, features, setup }
}

function Egress({ f }: { f: Facts }): React.JSX.Element {
  // 认不出的那几条也可能是联网的,不能替它说「不联网」。
  if (!f.egress.length && f.unread) return <div className="plg__p">认得出的内容里没有联网出口。</div>
  if (!f.egress.length) return <div className="plg__p">{f.codeless ? <span data-plugin-codeless="">不联网,也不含代码。</span> : '它声明不联网。'}</div>
  return (
    <>
      {f.egress.map((e) => (
        <div key={e.host + e.when} className="plg__net">
          <EgressHead e={e} />
          <KV rows={[['什么时候', whenLines(e).map((w) => <div key={w}>{w}</div>)], ['做什么', e.why]]} />
        </div>
      ))}
    </>
  )
}

const capText = (c: PluginCapability): string => CAPABILITY_LABEL[c] + (IMPLEMENTED_CAPABILITIES.includes(c) ? '' : '(这一版还没开放)')

/** 它此刻实际加进 Selena 的东西:会话工具、注入提示的原文、权限策略。只有在跑的插件才有。 */
function Contributions({ c }: { c: PluginContributions }): React.JSX.Element {
  return (
    <>
      {c.tools.length > 0 && (
        <Section title="加进对话的工具" data-plugin-contrib="tools">
          <ul className="plg__ul">
            {c.tools.map((t) => (
              <li key={t.name}>
                <code>{t.name}</code>({TOOL_CLASS_NAME[t.class]}
                {t.butler && t.class !== 'write' ? ',助理也能用' : ''})
              </li>
            ))}
          </ul>
        </Section>
      )}
      {c.prompt.length > 0 && (
        <Section title="加进助理提示的原文" data-plugin-contrib="prompt">
          {c.prompt.map((f, i) => (
            <div key={i}>
              <span className="plg__line">
                {PROMPT_SLOT_NAME[f.slot]}
                {f.whenTool ? `(仅当能用 ${f.whenTool} 时)` : ''}
                {f.unlessTool ? `(仅当不能用 ${f.unlessTool} 时)` : ''}
              </span>
              <pre className="mcp__cmd" style={{ whiteSpace: 'pre-wrap' }}>
                {f.lines.join('\n')}
              </pre>
            </div>
          ))}
        </Section>
      )}
      {c.policy && (
        <Section title="权限策略" data-plugin-contrib="policy">
          <span className="plg__line">只能让权限更严:命中就多问一次、卡上多一句话、或者多要一样输入。远程会话不受影响。</span>
          <ul className="plg__ul">
            {c.policy.redlines.map((r) => (
              <li key={`r-${r.id}`} data-policy-kind="redline">
                强制确认 · {r.when}:{r.text}
              </li>
            ))}
            {c.policy.notes.map((r) => (
              <li key={`n-${r.id}`} data-policy-kind="note">
                卡上加一句 · {r.when}:{r.text}
              </li>
            ))}
            {c.policy.askpass.map((r) => (
              <li key={`a-${r.id}`} data-policy-kind="askpass">
                要{credentialKindLabel(r.kind)} · {r.when}(<code>{r.env}_HELPER</code>)
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  )
}

/** 来源那一格:自带 / 从哪个源装的 / 本地目录;没装的写市场上的源。 */
function Source({ mine, entry, view }: { mine?: PluginInfo; entry?: MarketEntryView; view: MarketView | null }): React.JSX.Element {
  const origin = mine?.source === 'installed' ? view?.origin[mine.id] : undefined
  return (
    <>
      {mine ? SOURCE_NAME[mine.source] : entry && sourceName(view, entry.source)}
      {mine && origin && (
        <span data-market-origin={mine.id}>
          ,来自「{sourceName(view, origin)}」
          {entry?.movedFrom ? `。这个源这次用不了,升级会改从「${sourceName(view, entry.source)}」下,确认卡上会再提醒` : ',以后也只从这里升级'}
        </span>
      )}
      {entry && entry.alsoIn.length > 0 && (
        <div className="plg__host">
          市场上用的是「{sourceName(view, entry.source)}」那一条;{entry.alsoIn.map((u) => `「${sourceName(view, u)}」`).join('、')}也有同一个 id,按源的顺序排在后面。
        </div>
      )}
    </>
  )
}

/** 同 id 没在用的那一份:为什么没用它、怎么换回它。自带的赢了的时候,装过的那份只能从这里卸。 */
function OtherCopy({ p, mine, all, onResult }: { p: PluginInfo; mine: PluginInfo; all: PluginInfo[]; onResult: (r: PluginOpResult) => void }): React.JSX.Element {
  // 依赖它的插件跟着在用的那份走,卸这份影响不到它们。
  const ops = usePluginOps({ ...p, dependents: [] }, all, onResult)
  return (
    <div data-plugin-other={p.source}>
      {SOURCE_NAME[p.source]}的{p.manifest ? ` ${p.version} ` : '那份'}没在用。{shadowedNote(p, mine, all)}
      {p.source === 'installed' && (
        <button className="plg__link" type="button" disabled={ops.busy} onClick={() => ops.setAsk('uninstall')}>
          卸载
        </button>
      )}
      <div className="plg__host">
        <code>{p.dir}</code>
      </div>
      <Detail text={p.problem?.detail} />
      {ops.confirm}
    </div>
  )
}

function Tech({
  id,
  mine,
  all,
  entry,
  view,
  f,
  snap,
  onResult
}: {
  id: string
  mine?: PluginInfo
  all: PluginInfo[]
  entry?: MarketEntryView
  view: MarketView | null
  f: Facts | null
  snap: PluginsSnapshot
  onResult: (r: PluginOpResult) => void
}): React.JSX.Element {
  const st = entry ? marketStatus(entry, mine) : null
  const pkg = entry ? (entry.pick ?? entry.latest) : null
  const other = mine ? all.filter((p) => p.id === id && p !== mine) : []
  const nameOf = (x: string): string => {
    const n = mineOf(all, x)?.name ?? view?.entries.find((e) => e.id === x)?.name
    return n ? `${n}(${x})` : x
  }
  // 没装的、一个能装的版本都没有:原因已经写在安装按钮那一行了,newerProblem 不再给。
  const newer = entry && newerProblem(entry, mine)
  const hp = entry?.homepage
  const h = snap.host
  return (
    <KV
      data-plugin-tech={id}
      rows={[
        !!mine && ['状态', `${STATE_NAME[mine.state]}${mine.state === 'active' && !f?.codeless && h.pid ? `,插件进程 pid ${h.pid}` : ''}`],
        [
          '版本',
          <>
            {mine?.version ?? pkg?.version}
            {st?.note ? `,${st.note}` : ''}
            {st?.update && entry?.pick ? `,市场上有 ${entry.pick.version}` : ''}
            {entry && newer && (
              <div>
                市场上的 {entry.latest.version} 这台用不了:{newer}
              </div>
            )}
          </>
        ],
        !!f && [
          '要求',
          <>
            插件 API {apiNeedText(f.engines.selena)},这个 Selena 是 {snap.apiVersion}
            {f.platforms ? `;只支持 ${f.platforms.map((x) => PLATFORM_NAME[x] ?? x).join('、')}` : ''}
          </>
        ],
        ['来源', <Source key="src" {...(mine ? { mine } : {})} {...(entry ? { entry } : {})} view={view} />],
        !!mine && ['目录', <code key="dir">{mine.dir}</code>],
        other.length > 0 && [
          '另一份',
          other.map((p) => (
            <OtherCopy key={p.dir} p={p} mine={mine!} all={all} onResult={onResult} />
          ))
        ],
        !!f?.requires?.length && ['依赖', f.requires.map(nameOf).join('、')],
        !!mine?.dependents.length && ['被依赖', mine.dependents.map(nameOf).join('、')],
        !!entry?.author && ['作者', entry.author],
        !!hp && [
          '主页',
          <a key="hp" href={hp} onClick={(ev) => (ev.preventDefault(), window.api.browser.openExternal(hp))}>
            {hp}
          </a>
        ],
        !!pkg && [
          mine ? '市场上的包' : '包',
          <>
            {pkg.version}
            {pkg.size ? ` · ${kb(pkg.size)}` : ''}
            {pkg.publishedAt ? ` · ${pkg.publishedAt.slice(0, 10)}` : ''}
            <div className="plg__host">
              <code>{pkg.url}</code>
            </div>
            <div className="plg__host">
              <code>sha256 {pkg.sha256}</code>
            </div>
          </>
        ],
        ['id', <code key="id">{id}</code>],
        !!f?.capabilities.length && ['能力 id', <code key="caps">{f.capabilities.join(', ')}</code>],
        !f?.codeless && ['远程会话', '用不了,插件只在这台电脑上运行']
      ]}
    />
  )
}

/** 一个插件的详情页。本机装着的(mine)和市场上的(entry)至少有一个。 */
export function PluginDetail({
  id,
  mine,
  snap,
  entry,
  view,
  installing,
  page,
  onOpenPage,
  panels,
  onOpenPanel,
  onResult,
  onInstall,
  onBack,
  tail
}: {
  id: string
  mine?: PluginInfo
  snap: PluginsSnapshot
  entry?: MarketEntryView
  view: MarketView | null
  installing: boolean
  page?: SettingsCat
  onOpenPage?: (cat: SettingsCat) => void
  /** 这个插件在当前项目上的面板,不适用的也在:它认不出项目时要从这儿打开。 */
  panels: readonly PluginPanelView[]
  onOpenPanel?: (view: PluginPanelView) => void
  onResult: (r: PluginOpResult) => void
  onInstall: () => void
  onBack: () => void
  tail: React.ReactNode
}): React.JSX.Element {
  const st = entry ? marketStatus(entry, mine) : null
  const desc = mine ? mine.description : entry?.description
  const f = factsOf(mine, entry)
  return (
    <div
      className="plg__detail"
      data-plugin-detail-page={id}
      {...(mine ? { 'data-plugin-id': id, 'data-plugin-state': mine.state } : {})}
      {...(entry ? { 'data-market-id': id } : {})}
    >
      <div>
        <button className="plg__link" type="button" data-plugins-back onClick={onBack}>
          ‹ 全部插件
        </button>
        <div className="plg__title">{mine?.name ?? entry?.name ?? id}</div>
        {desc && <div className="plg__lead">{desc}</div>}
        {mine ? (
          <MineActions
            p={mine}
            all={snap.plugins}
            {...(st?.update && st.act ? { upgradeTo: st.act } : {})}
            installing={installing}
            {...(page ? { page } : {})}
            {...(onOpenPage ? { onOpenPage } : {})}
            panels={panels}
            {...(onOpenPanel ? { onOpenPanel } : {})}
            onResult={onResult}
            onInstall={onInstall}
          />
        ) : (
          <div className="plg__bar">
            {entry?.pick ? (
              <button className="settings__btn settings__btn--primary" type="button" data-market-install={id} disabled={installing} onClick={onInstall}>
                {installing ? '下载中…' : '安装'}
              </button>
            ) : (
              <span className="plg__bad">{entry?.incompatible}</span>
            )}
          </div>
        )}
        {tail && <div className="plg__tail">{tail}</div>}
      </div>
      {!!f?.features?.length && (
        <Section title="能做什么">
          <List items={f.features} />
        </Section>
      )}
      {!!f?.setup?.length && (
        <Section title="用之前">
          <List items={f.setup} />
        </Section>
      )}
      {f && (
        <>
          {f.unread && (
            <div className="plg__p" data-market-unread="">
              这一版里有这个 Selena 认不出的内容({f.unread.join('、')}),下面列的不全。
            </div>
          )}
          <Section title="会连哪里">
            <Egress f={f} />
          </Section>
          <Section title="能用到 Selena 的">
            {f.capabilities.length ? (
              <ul className="plg__ul plg__ul--caps">
                {f.capabilities.map((c) => (
                  <li key={c}>{capText(c)}</li>
                ))}
              </ul>
            ) : (
              <div className="plg__p">{f.unread ? '认得出的内容里没有用到 Selena 的 API。' : '不调 Selena 的任何 API。'}</div>
            )}
            {f.capabilities.includes('ui.skin') && <SkinNote />}
          </Section>
          {f.webLogin && (
            <Section title="网页登录">
              <div className="plg__p">
                <WebLoginText w={f.webLogin} />
              </div>
            </Section>
          )}
          {!!f.externalSchemes?.length && (
            <Section title="能打开的外部协议">
              <ul className="plg__ul">
                {f.externalSchemes.map((s) => (
                  <li key={s.scheme}>
                    <code>{s.scheme}://</code>:{s.why}
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
      {mine?.contributions && <Contributions c={mine.contributions} />}
      <Section title="技术信息">
        <Tech id={id} {...(mine ? { mine } : {})} all={snap.plugins} {...(entry ? { entry } : {})} view={view} f={f} snap={snap} onResult={onResult} />
      </Section>
    </div>
  )
}

function MineActions({
  p,
  all,
  upgradeTo,
  installing,
  page,
  onOpenPage,
  panels,
  onOpenPanel,
  onResult,
  onInstall
}: {
  p: PluginInfo
  all: PluginInfo[]
  /** 按钮上的字(「升级到 1.2.0」)。 */
  upgradeTo?: string
  installing: boolean
  page?: SettingsCat
  onOpenPage?: (cat: SettingsCat) => void
  /** 这个插件在当前项目上的面板,不适用的也在:它认不出项目时要从这儿打开。 */
  panels: readonly PluginPanelView[]
  onOpenPanel?: (view: PluginPanelView) => void
  onResult: (r: PluginOpResult) => void
  onInstall: () => void
}): React.JSX.Element {
  const ops = usePluginOps(p, all, onResult)
  return (
    <>
      <div className="plg__bar">
        <label>
          <input type="checkbox" checked={ops.checked} disabled={ops.busy} onChange={(e) => ops.toggle(e.target.checked)} />
          启用
        </label>
        <span className="mcp__spacer" />
        {page && onOpenPage && (
          <button className="settings__btn" type="button" data-plugin-open-page={p.id} onClick={() => onOpenPage(page)}>
            打开设置
          </button>
        )}
        {onOpenPanel &&
          panels
            .filter((v) => v.live)
            .map((v) => (
              <button key={v.panel} className="settings__btn" type="button" data-plugin-open-panel={v.panel} onClick={() => onOpenPanel(v)}>
                {panels.length > 1 ? `在当前项目打开「${v.title}」` : '在当前项目打开'}
              </button>
            ))}
        {upgradeTo && (
          <button className="settings__btn settings__btn--primary" type="button" data-market-install={p.id} disabled={installing} onClick={onInstall}>
            {installing ? '下载中…' : upgradeTo}
          </button>
        )}
        {p.source === 'installed' && (
          <button className="mcp__del" type="button" disabled={ops.busy} onClick={() => ops.setAsk('uninstall')}>
            卸载
          </button>
        )}
        {p.source === 'dev' && (
          <button className="mcp__del" type="button" disabled={ops.busy} onClick={() => ops.run(() => api()?.removeDev(p.dir))}>
            移除
          </button>
        )}
      </div>
      {ops.confirm}
      <Problem p={p} />
    </>
  )
}
