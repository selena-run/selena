// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→诊断(能力总览 + 审计日志)。
// ChipGroup 是 CapabilitiesOverview 自己的小拼件,没有别处用,跟着搬。
import { useEffect, useState } from 'react'
import type { Capabilities, ContextCost } from '../../shared/mcp'
import type { AuditEntry } from '../../shared/agent'
import type { StallCause, StallEvent, StallRun } from '../../shared/api/stall'
import { fieldId, mcpStatusStyle } from './settings-shared'

/** 1234 → 「1.2k」。四位数以上才缩写 —— 三位数缩成 0.9k 反而看不出大小。 */
function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

/** One labeled group of capability "chips" (tools / skills / agents / commands). */
function ChipGroup({
  title,
  items,
  hint,
  empty,
  cost
}: {
  title: string
  items: string[]
  hint?: string
  empty: string
  /** 每一项占多少 tokens。**可缺**(没测过)—— 缺就什么都不画,别画 0。 */
  cost?: Map<string, number>
}): React.JSX.Element {
  // 有数就**按占用从大到小排**,没数就保持原序。这一节存在的理由就是回答"哪一份最贵",
  // 按字母序排等于把答案藏在列表中间让人自己找。
  const rows = cost ? [...items].sort((a, b) => (cost.get(b) ?? 0) - (cost.get(a) ?? 0)) : items
  return (
    <div className="caps__group">
      <div className="caps__group-head">
        <span className="caps__group-title">{title}</span>
        <span className="caps__group-count">{items.length}</span>
      </div>
      {hint && <div className="caps__group-hint">{hint}</div>}
      {items.length === 0 ? (
        <div className="caps__empty empty-state">{empty}</div>
      ) : (
        <div className="caps__chips">
          {rows.map((it) => {
            const t = cost?.get(it)
            return (
              <span key={it} className="caps__chip" title={t !== undefined ? `这份技能的说明占约 ${t} tokens 的提示词额度` : undefined}>
                {it}
                {t !== undefined && <span className="caps__chip-status">约 {fmtTokens(t)}</span>}
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * 「上下文占用」那一行 —— 技能 + 外部工具到底吃掉多少提示词额度,以及**分层加载挡下了多少**。
 *
 * 为什么值得单开一行:技能和 MCP 是会一直往上攒的,而在此之前"攒到多少了"在任何地方都看不见 ——
 * 面板只说"加载了 22 份技能",不说那 22 份合起来 2859 tokens。攒到咬手为止都不会有人提醒。
 *
 * ⚠️ 三处措辞是**刻意**的,别顺手改简洁了:
 *   ① 一律带「约」—— 这些数是 `detail:'summary'` 的本地估算(见 shared/mcp.ts ContextCost 头注),
 *     不带「约」的话有人会拿它去跟 `/context` 对数,对不上还查不出为什么;
 *   ② 「没进窗口」那半单独说 —— 被 tool search 挡在外面的 schema **不占**上面那个总数,
 *     混在一起写就是把"省下的"报成"花掉的";
 *   ③ 没测到时整行不画(调用方负责),不画成 0 —— "没测过"和"不占地方"长得一模一样。
 */
function ContextCostLine({ cost }: { cost: ContextCost }): React.JSX.Element {
  const pct = cost.maxTokens > 0 ? Math.round((cost.totalTokens / cost.maxTokens) * 100) : 0
  const skillTotal = cost.skills.reduce((s, x) => s + x.tokens, 0)
  const mcpTotal = cost.mcpTools.reduce((s, x) => s + x.tokens, 0)
  const mcpDeferred = cost.mcpTools.every((t) => !t.loaded)
  return (
    <div className="caps__meta">
      <span className="caps__meta-item">
        开局占用 <b>约 {fmtTokens(cost.totalTokens)}</b> / {fmtTokens(cost.maxTokens)}({pct}%)
      </span>
      {skillTotal > 0 && (
        <span className="caps__meta-item">
          其中技能说明 <b>约 {fmtTokens(skillTotal)}</b>
        </span>
      )}
      {mcpTotal > 0 && (
        <span className="caps__meta-item" title={mcpDeferred ? '这些工具的说明书没有随会话装进上下文,模型要用的时候才去取' : undefined}>
          外部工具说明 <b>约 {fmtTokens(mcpTotal)}</b>
          {mcpDeferred && <>(按需加载,没占开局)</>}
        </span>
      )}
      {cost.deferredTokens > 0 && (
        <span className="caps__meta-item" title="工具说明书默认不随会话装进上下文,模型真要用时才去取——这是省下来的,不在上面那个占用里">
          按需加载省下 <b>约 {fmtTokens(cost.deferredTokens)}</b>
        </span>
      )}
    </div>
  )
}
/** Read-only "能力总览": the ground-truth toolbox Selena's agent can use, probed from
 *  the SDK's init message. Loads on mount; a refresh button re-probes (e.g. after
 *  toggling skills / adding an MCP server). */
export function CapabilitiesOverview(): React.JSX.Element {
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const [loading, setLoading] = useState(true)

  const load = (force: boolean): void => {
    setLoading(true)
    void window.api.mcp
      .capabilities(force)
      .then(setCaps)
      .catch(() => setCaps(null))
      .finally(() => setLoading(false))
  }
  useEffect(() => load(false), [])

  return (
    <div className="settings__field caps" id={fieldId('capabilities')}>
      <div className="caps__head">
        <span className="settings__label">Selena 能力总览</span>
        <button className="caps__refresh" type="button" disabled={loading} onClick={() => load(true)}>
          {loading ? '读取中…' : '刷新'}
        </button>
      </div>
      {/* 这一节只放**别处看不到**的:MCP 连不连得上、技能加载了没有、各自占多少提示词额度。
          内置工具/子代理/斜杠命令不列 —— 那是近乎恒定的一串英文名,看一次就够,天天摆着是噪音;
          而且它们恰好也是**唯一没有零 token 控制方法**的那几个字段。
          打开面板读缓存(瞬时),点「刷新」才现查(零 token,见 agent.ts refreshCapabilities)。 */}
      <span className="settings__hint">
        只列这里才看得到的三样:外部工具连没连上、技能加载了没有、各自吃掉多少提示词额度。点「刷新」是现查(不花额度)。
      </span>

      {loading && !caps && <div className="caps__empty empty-state">正在读取…</div>}
      {!loading && caps && !caps.ok && (
        <div className="caps__empty empty-state">还没查过 —— 点上面的「刷新」看一眼(不花额度)。</div>
      )}

      {caps && caps.ok && (
        <>
          {/* 模型 → 上面「模型」页里就是自己配的;权限模式 → composer 上那个 Modes 切换器
              就是它。两个都是回显,砍掉。引擎版本没有别处可看(报问题时要贴),留着 —— 但它
              **来自最近一段真实对话**(控制协议不报版本),所以标注时间,别让人以为是现查的。 */}
          {caps.version && (
            <div className="caps__meta">
              <span className="caps__meta-item">
                引擎 <b>v{caps.version}</b>
                {caps.capturedAt && <> · 记于 {new Date(caps.capturedAt).toLocaleString()}</>}
              </span>
            </div>
          )}

          {/* 逐项占用。没测到**不画数**(画成 0 就是把"没测过"说成"不占地方"),但要**说一句为什么**。
              ⚠️ 这后半句是补的,别再删回纯留白:`contextCost` 只有点过「刷新」才有(走
              refreshCapabilities 现查),而挂载时读的是磁盘缓存 —— 于是默认进来这一段是空的,
              空得和"这个功能不存在"一模一样。实测就是这么被当成"没生效"的。
              留白必须自己解释留白,否则它不是诚实,是另一种误导。 */}
          {caps.contextCost ? (
            <ContextCostLine cost={caps.contextCost} />
          ) : (
            <div className="caps__meta">
              <span className="caps__meta-item">
                各项占多少提示词额度 —— 点上面的「刷新」算一次(不花额度)。
              </span>
            </div>
          )}

          <div className="caps__group">
            <div className="caps__group-head">
              <span className="caps__group-title">外部工具(MCP 服务器)</span>
              <span className="caps__group-count">{caps.mcpServers.length}</span>
            </div>
            {caps.mcpServers.length === 0 ? (
              <div className="caps__empty empty-state">未连接外部 MCP 服务器。</div>
            ) : (
              <div className="caps__chips">
                {caps.mcpServers.map((s) => {
                  const st = mcpStatusStyle(s.status)
                  const title = s.error ? `${st.label}:${s.error}` : st.label
                  // 连上了就报工具数(同 Claude Code `/mcp` 面板"65 tools"那句),没连上就还是报状态——
                  // 两者不会同时出现,是一句话不是两句。
                  const tail = s.status === 'connected' ? (s.toolCount !== undefined ? `${s.toolCount} 个工具` : null) : st.label
                  // 这台 server 的工具说明合计多少。⚠️ 按 `server` 字段关联,不是按工具名前缀去
                  // 猜 —— `mcp__<server>__<tool>` 这个拼法是 SDK 的内部约定,server 名里带下划线
                  // 时切不干净,而回包本来就把 serverName 原样给了。
                  const cost = caps.contextCost?.mcpTools.filter((t) => t.server === s.name) ?? []
                  const tokens = cost.reduce((a, t) => a + t.tokens, 0)
                  return (
                    <span key={s.name} className="caps__chip caps__chip--mcp" title={title}>
                      <span className="caps__dot" style={{ background: st.color }} />
                      {s.name}
                      {tail && <span className="caps__chip-status">{tail}</span>}
                      {tokens > 0 && (
                        <span
                          className="caps__chip-status"
                          title={
                            cost.every((t) => !t.loaded)
                              ? `这些工具的说明书约 ${tokens} tokens,按需加载——没占开局的上下文,模型真要用时才去取`
                              : `这些工具的说明书约 ${tokens} tokens,已经在上下文里`
                          }
                        >
                          · 说明约 {fmtTokens(tokens)}
                          {cost.every((t) => !t.loaded) && '(按需)'}
                        </span>
                      )}
                    </span>
                  )
                })}
              </div>
            )}
          </div>

          <ChipGroup
            title="技能(skills)"
            items={caps.skills}
            hint="她自己沉淀的技能带「selena-learned:」前缀;你手放的在 用户数据目录/skills-plugin/skills/(要开上面那个开关)。每份右边是它的说明占多少额度——只有说明常驻,正文要用到时才读。"
            empty="未加载任何技能。"
            {...(caps.contextCost ? { cost: new Map(caps.contextCost.skills.map((s) => [s.name, s.tokens])) } : {})}
          />
        </>
      )}
    </div>
  )
}
/** Read-only audit log of tool-permission decisions (§4.2). */
export function AuditView() {
  const [entries, setEntries] = useState<AuditEntry[]>([])
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (open) void window.api.audit.list().then(setEntries).catch(() => {})
  }, [open])
  return (
    <details className="settings__field audit" id={fieldId('audit')} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="settings__label audit__summary">审计日志(操作记录)</summary>
      <span className="settings__hint">记录每次工具操作的确认/拒绝(仅后果描述,不含密钥或命令原文)。</span>
      {entries.length === 0 ? (
        <div className="mcp__empty empty-state">暂无记录。</div>
      ) : (
        <ul className="audit__list">
          {entries.map((e, i) => (
            <li key={i} className={`audit__item audit__item--${e.decision}`}>
              <span className="audit__decision">{e.decision}</span>
              <span className="audit__title">{e.title}</span>
              <span className="audit__ts">{new Date(e.ts).toLocaleString()}</span>
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}

/**
 * 常驻卡顿探测(见 main/stall-watchdog.ts 文件头)。
 *
 * 排查过「鼠标转圈、界面没响应」这个问题的人都知道:人工诊断法需要"卡顿发生时起一条采样、
 * 结束后再跑一条分析"——而卡顿常常 10 秒以内就自己过去了,人根本来不及反应。这里把判断
 * 挪给机器:开关打开后台就常驻采样,探测到卡顿自动落盘,这一页只负责把结果摆出来。
 *
 * 默认关——常驻 CPU 采样有恒定的小额开销,不该替用户决定一直开着。
 */
const CAUSE_LABEL: Record<StallCause, string> = { app: '应用', machine: '机器', unknown: '说不好' }

/**
 * 把归因讲成人话 —— 只给标签不给证据的话,"机器"会被读成甩锅。
 *
 * 由来:2026-10-13 那阵子列表里 45 条卡顿,其中 43 条主线程压根是空的(机器被别的程序抢了
 * CPU,有几条就是我自己在这台机器上跑编译造成的),可界面把它们和真正那 2 条混在一起显示
 * —— 等于让人对着一堆不是自己的毛病排查。
 *
 * 「机器」那条别写死成「没分到 CPU」:2026-12-29 翻了 10 份这种现场,采样线程全程没断档
 * (真抢不到 CPU 的话它也会断),主线程只是空着、隔 500ms 左右才醒一次。原因没查出来
 * (App Nap 试过,小靶子藏起来 90 秒没复现)。
 */
function causeDetail(ev: StallEvent): string {
  const load = `当时 1 分钟系统负载 ${ev.load1}${ev.cpus > 0 ? `,这台机器 ${ev.cpus} 核` : ''}`
  if (ev.cause === 'app') {
    return `主进程自己把事件循环占住了 —— 这段时间它最长连续忙了 ${ev.busyMs}ms。下面是当时在跑什么。(${load})`
  }
  if (ev.cause === 'machine') {
    return `主进程当时基本是空的:循环停了 ${ev.stallMs}ms,而它最长只连续忙了 ${ev.busyMs}ms —— 不是应用的代码占住的。可能是别的程序在抢 CPU,也可能是系统晚叫醒了它(锁屏、睡眠也会记成这样),光凭这份现场分不出是哪种。(${load})`
  }
  return '这条没有归因信息 —— 要么是加这个判断之前记的,要么当时那份 CPU 现场读不出来。'
}

export function StallWatchdogView(): React.JSX.Element {
  const [enabled, setEnabled] = useState(false)
  const [ready, setReady] = useState(false)
  const [events, setEvents] = useState<StallEvent[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [runs, setRuns] = useState<Record<string, StallRun[]>>({})

  useEffect(() => {
    void window.api.stall
      .getEnabled()
      .then(setEnabled)
      .finally(() => setReady(true))
  }, [])

  const refresh = (): void => {
    void window.api.stall.list().then(setEvents).catch(() => {})
  }
  useEffect(() => {
    if (historyOpen) refresh()
  }, [historyOpen])

  const toggle = (v: boolean): void => {
    setEnabled(v)
    void window.api.stall.setEnabled(v).then(() => v && refresh())
  }

  const analyze = (id: string): void => {
    if (runs[id] || busyId === id) return
    setBusyId(id)
    void window.api.stall
      .analyze(id)
      .then((r) => setRuns((prev) => ({ ...prev, [id]: r })))
      .catch(() => setRuns((prev) => ({ ...prev, [id]: [] })))
      .finally(() => setBusyId(null))
  }

  const clear = (): void => {
    void window.api.stall.clear().then(() => {
      setEvents([])
      setRuns({})
    })
  }

  return (
    <div className="settings__field stall" id={fieldId('stall')}>
      <div className="settings__label">卡顿监测</div>
      <span className="settings__hint">
        主进程偶尔会被同步代码堵住几秒——表现是鼠标转圈、窗口标成无响应,这段时间渲染层照常画着,界面上看不出原因。
        开着这个开关,Selena 会自己常驻采样;一旦探测到这类卡顿,立刻把当时的 CPU 现场存下来,不需要你守着去抓。
      </span>
      <label className="mcp__flag">
        <input type="checkbox" checked={enabled} disabled={!ready} onChange={(e) => toggle(e.target.checked)} />
        <span>开启卡顿监测(默认关闭——常驻采样有恒定的小额开销)</span>
      </label>

      <details
        className="settings__field stall__history"
        onToggle={(e) => setHistoryOpen((e.target as HTMLDetailsElement).open)}
      >
        <summary className="settings__label audit__summary">
          历史记录
          {events.length > 0 && ` · 共 ${events.length},应用自己占 ${events.filter((e) => e.cause === 'app').length}`}
        </summary>
        {events.length === 0 ? (
          <div className="mcp__empty empty-state">{enabled ? '还没探测到卡顿。' : '监测还没打开,开了之后才会记录。'}</div>
        ) : (
          <ul className="audit__list stall__list">
            {events.map((ev) => (
              <li key={ev.id} className="stall__item">
                <details onToggle={(e) => (e.target as HTMLDetailsElement).open && analyze(ev.id)}>
                  <summary className="stall__item-head">
                    <span className="audit__ts">{new Date(ev.at).toLocaleString()}</span>
                    <span className={`stall__cause stall__cause--${ev.cause}`}>{CAUSE_LABEL[ev.cause]}</span>
                    <span className="stall__ms">卡了约 {ev.stallMs}ms</span>
                  </summary>
                  <div className="stall__detail">
                    <div className="settings__hint">{causeDetail(ev)}</div>
                    {busyId === ev.id && <div className="mcp__empty empty-state">分析中…</div>}
                    {busyId !== ev.id && runs[ev.id]?.length === 0 && (
                      <div className="mcp__empty empty-state">没找到连续忙的段——现场文件可能已经被清掉了。</div>
                    )}
                    {runs[ev.id]?.map((r, i) => (
                      <div className="stall__run" key={i}>
                        <div className="stall__run-head">
                          事件起点 +{(r.startMs / 1000).toFixed(1)}s,连续忙了 {r.runMs}ms
                        </div>
                        {r.hot.map((h, j) => (
                          <div className="stall__hot" key={j} title={h.stack.map((s) => `↑ ${s}`).join('\n')}>
                            <span className="stall__hot-ms">{h.ms}ms</span>
                            <span className="stall__hot-label">{h.label}</span>
                          </div>
                        ))}
                      </div>
                    ))}
                    <button type="button" className="btn btn--ghost" onClick={() => void window.api.stall.reveal(ev.id)}>
                      在访达里打开
                    </button>
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )}
        {events.length > 0 && (
          <button type="button" className="btn btn--ghost" onClick={clear}>
            清空记录
          </button>
        )}
      </details>
    </div>
  )
}
