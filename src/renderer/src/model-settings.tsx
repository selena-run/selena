// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→模型。
import { useEffect, useState } from 'react'
import type { Account, BackgroundSlotBindings } from '../../shared/api'
import type { ModelChoice } from '../../shared/agent'
import { liveModelRows, pluginModelDefault } from '../../shared/agent-choices'
import type { BackgroundSpend, SpendBucket } from '../../shared/background-spend'
import { SPEND_WINDOW_DAYS, spendTotal, spendWindow } from '../../shared/background-spend'
import type { ModelConfig, ModelStatus, ModelSlot } from '../../shared/model-config'
import {
  COMPACT_TRIGGER_RESERVE,
  COMPACT_WINDOW_MAX,
  COMPACT_WINDOW_MIN,
  COMPACT_WINDOW_STEP,
  DEFAULT_COMPACT_WINDOW,
  MODEL_SLOT_META,
  compactTriggerAt
} from '../../shared/model-config'
import type { Harness, HarnessRuntime } from '../../shared/harness'
import type { PluginsSnapshot } from '../../shared/plugins'
import { fmtTokens, fmtUsd } from '../../shared/usage-detail'
import { SUGGEST_PAUSE_DEFAULT, SUGGEST_PAUSE_MIN, SUGGEST_PAUSE_OFF, SUGGEST_PAUSE_STEP } from '../../shared/prompt-suggest-gate'
import { fieldId, fmtK, rulesToText, textToRules } from './settings-shared'
import { EngineDiffHint, EngineScopeHint } from './engine-scope-hint'
import { SettingsPicker, type SettingsPickerOption } from './settings-controls'
import { EngineAccounts } from './engine-accounts'
import { ModelPickerCell } from './model-picker-cell'
import { ENGINES, ownLoginName } from '../../shared/engines'
import {
  backgroundTarget,
  engineAccountId,
  engineChoices,
  localNodeOf,
  parsePickKey,
  pickKey,
  type EngineChoice,
  type EnginePick
} from '../../shared/engine-binding'

/**
 * 设置→模型。自取数据(window.api.model,Pattern B):配置在主进程,渲染层只拿
 * `ModelStatus`(**不含令牌值**,只有"设过没有")。
 */
export function ModelSettings({ onOpenLogin }: { onOpenLogin: () => void }) {
  const [status, setStatus] = useState<ModelStatus | null>(null)
  // `null` = 还没从 `account.list()` 拿到回来,`[]` = 拿到了、确实一个账号都没有 ——
  // 这两态长得完全不一样:前者要渲染骨架,后者的 `?`/「还没选模型」是真实结论(见
  // 设计文档)。别把初值写成 `[]`,会把两态混成一态。
  const [accounts, setAccounts] = useState<Account[] | null>(null)
  /** 节点表:默认引擎 = 默认节点的引擎。`null` = 还没回来。 */
  const [harnesses, setHarnesses] = useState<Harness[] | null>(null)
  const [compactWindow, setCompactWindow] = useState(DEFAULT_COMPACT_WINDOW)
  const [suggestPauseAt, setSuggestPauseAt] = useState(SUGGEST_PAUSE_DEFAULT)
  const [allowText, setAllowText] = useState('')
  const [denyText, setDenyText] = useState('')
  // 订阅账号「各槽位模型名」下拉该显示谁的真名单 —— 按账号 id 存一份(2026-10-26,见
  // `ModelPickerCell` 头注)。key 缺席 = 这个账号这次设置页打开期间还没问过,`ensureLiveModels`
  // 据此去重:多格同一个账号只问一次,不是每个槽位各问一遍。
  const [liveModels, setLiveModels] = useState<Record<string, ModelChoice[]>>({})
  const ensureLiveModels = (accountId: string): void => {
    if (!accountId || liveModels[accountId]) return
    setLiveModels((prev) => ({ ...prev, [accountId]: [] })) // 占位:避免同一账号的多个槽位重复发起请求
    void window.api.agent.models(undefined, accountId).then((list) => {
      if (!list || list.length === 0) return // 这个账号一次都没问到过 —— 占位留空,退回静态兜底
      setLiveModels((prev) => ({ ...prev, [accountId]: liveModelRows(list).filter((m) => m.id) }))
    })
  }

  const apply = (s: ModelStatus): void => {
    setStatus(s)
    setCompactWindow(s.config.compactWindow)
    setSuggestPauseAt(s.config.suggestPauseAt)
    setAllowText(rulesToText(s.config.permissions.allow))
    setDenyText(rulesToText(s.config.permissions.deny))
  }
  const reloadAccounts = (): void => {
    void window.api.account.list().then(setAccounts)
  }
  const reloadHarnesses = (): void => {
    void window.api.harness.list().then(setHarnesses)
  }
  useEffect(() => {
    void window.api.model.status().then(apply)
    reloadAccounts()
    reloadHarnesses()
  }, [])

  const save = async (patch: Partial<ModelConfig>): Promise<void> => {
    const cfg = await window.api.model.setConfig(patch)
    setStatus((prev) => (prev ? { ...prev, config: cfg } : prev))
  }

  const cfg = status?.config

  return (
    <>
      <div className="settings__field" id={fieldId('source')}>
        <span className="settings__label">引擎和账号</span>
        <span className="settings__hint">引擎是谁来干活,账号是花谁的额度。每个引擎选一个默认账号。</span>
        <EngineAccounts
          cfg={cfg}
          accounts={accounts}
          harnesses={harnesses}
          onConfig={(config) => setStatus((prev) => (prev ? { ...prev, config } : prev))}
          onAccountsChanged={reloadAccounts}
          onHarnessesChanged={reloadHarnesses}
          liveModels={liveModels}
          ensureLiveModels={ensureLiveModels}
          onOpenLogin={onOpenLogin}
        />
      </div>

      <div className="settings__field" id={fieldId('slots')}>
        <span className="settings__label">各处用哪个模型</span>
        <span className="settings__hint">
          每格<b>两步</b>:先定引擎和账号,再从<b>那个账号自己的命名空间</b>里取模型名(§3.2b:两边模型名
          完全不相交,「一套名字两个账号共用」是错的设计,所以模型名住在账号里,切账号自动带着换
          整套)。<b>「对话」那一格是虚线</b>——主对话的账号由「项目 → 节点」链决定、每个项目可能
          不一样,这一格不是绑定,只是「在编辑哪个账号的默认」。
        </span>
        <SlotBindingsSection
          accounts={accounts}
          cfg={cfg}
          harnesses={harnesses}
          onAccountsChanged={reloadAccounts}
          onHarnessesChanged={reloadHarnesses}
          liveModels={liveModels}
          ensureLiveModels={ensureLiveModels}
        />
      </div>

      <div className="settings__field" id={fieldId('compact')}>
        <span className="settings__label settings__label--group">上下文压缩</span>
        <span className="settings__hint">
          对话长了会自动把前面的内容压成摘要,省 token。默认到 {fmtK(DEFAULT_COMPACT_WINDOW)} 就压 ——
          不压的话一次长任务能把上下文顶到几十万 token,而每一轮都要把它整个重读一遍,这是账单的大头。
        </span>
        <EngineScopeHint also={['codex']}>{(others) => `${others} 按它自己的规则压缩,不看这个窗口。`}</EngineScopeHint>
        <label className="bgpick__slider">
          <span className="bgpick__slider-head">
            <span>压缩窗口</span>
            <span className="bgpick__slider-val">
              {compactWindow === 0 ? '关闭' : `${fmtK(compactWindow)} → 约 ${fmtK(compactTriggerAt(compactWindow))} 时压`}
            </span>
          </span>
          <input
            type="range"
            // 最左那一档(比下限还小一步)专门表示「关闭」—— 下限是 10 万,硬性的,
            // 没法用滑杆本身表达「不设」,所以借最左边一格当开关。
            min={COMPACT_WINDOW_MIN - COMPACT_WINDOW_STEP}
            max={COMPACT_WINDOW_MAX}
            step={COMPACT_WINDOW_STEP}
            value={compactWindow === 0 ? COMPACT_WINDOW_MIN - COMPACT_WINDOW_STEP : compactWindow}
            onChange={(e) => {
              const v = Number(e.target.value)
              setCompactWindow(v < COMPACT_WINDOW_MIN ? 0 : v)
            }}
            // 拖动中只改本地(每一格都落盘会写十几次文件);松手/失焦才写。
            onPointerUp={() => void save({ compactWindow })}
            onBlur={() => void save({ compactWindow })}
            aria-label="压缩窗口"
          />
          <span className="settings__hint">
            设的是「窗口」,不是触发点 —— 底层还要扣掉 {fmtK(COMPACT_TRIGGER_RESERVE)} 的输出预留和安全垫,
            所以实际压缩会提前,上面已经把换算后的数字显示出来了。往左省钱、但压得频繁,压完偶尔要重新交代
            上下文;往右返工少、花得多。{fmtK(COMPACT_WINDOW_MIN)} 是底层写死的下限,再往左就是关闭。
          </span>
          <span className="settings__hint">
            右半段多数时候是空跑的:这个值还会被模型自己的上下文上限夹一次,常规会话就是 20 万,
            只有拿到长上下文额度的会话才够得到 100 万。拖过上限等于没拖。
          </span>
          <span className="settings__hint">
            改完只对「新开的对话」生效(这个值在对话启动时就定下来了),已经在跑的那些不变。
          </span>
          <span className="settings__hint">
            这个值对本机和远程(colima)节点的会话<b>都</b>生效 —— 远程节点在自己那侧按同一个数
            压。注意它和上面那两份工具名单不一样:名单能<b>热推</b>给正在跑的会话,这个数只能随
            「新开的对话」过去(底层的 CLI 在会话启动时就把窗口定死了,两边都是)。
          </span>
        </label>
      </div>

      <div className="settings__field" id={fieldId('suggest-pause')}>
        <span className="settings__label settings__label--group">猜你想说</span>
        <span className="settings__hint">
          每轮结束后,输入框里会用浅色字猜一句你接下来想说的话,按 Tab 采用。每猜一次都要多调一次模型,花的是同一份额度。
          账号用量(5 小时 / 7 天里更紧的那格,同顶栏那颗)到了这条线就暂停,输入框里会写明原因。
        </span>
        <EngineScopeHint>{(others) => `${others} 的对话没有这个功能。`}</EngineScopeHint>
        <label className="bgpick__slider">
          <span className="bgpick__slider-head">
            <span>暂停线</span>
            <span className="bgpick__slider-val">
              {suggestPauseAt >= SUGGEST_PAUSE_OFF ? '不按用量暂停' : `用量到 ${suggestPauseAt}% 暂停`}
            </span>
          </span>
          <input
            type="range"
            min={SUGGEST_PAUSE_MIN}
            max={SUGGEST_PAUSE_OFF}
            step={SUGGEST_PAUSE_STEP}
            value={suggestPauseAt}
            onChange={(e) => setSuggestPauseAt(Number(e.target.value))}
            // 同压缩窗口:拖动中只改本地,松手/失焦才写。
            onPointerUp={() => void save({ suggestPauseAt })}
            onBlur={() => void save({ suggestPauseAt })}
            aria-label="猜你想说的暂停线"
          />
          <span className="settings__hint">
            默认 {SUGGEST_PAUSE_DEFAULT}%,和 Claude Code 自己的做法一致(它在 7 天用量过 75% 时会悄悄停掉这个功能)。
            拖到最右是不按用量暂停 —— 额度真用完时照样没有。
          </span>
          <span className="settings__hint">
            输入框的提示改完立刻跟着变;但猜不猜是对话启动时定下的(底层 CLI 只在启动时读这个开关):
            已经在跑的对话里用量涨过线,后台照样会生成、只是不显示;启动时就过了线的对话,额度回落或者把线调高之后
            也不会恢复,要新开对话。
          </span>
        </label>
      </div>

      <div className="settings__field" id={fieldId('cross-account')}>
        <span className="settings__label settings__label--group">换账号后接着聊</span>
        <span className="settings__hint">
          每段对话都记着是用哪个账号开的。换了账号(比如从网关切回订阅)再接着聊旧对话时,默认不发出去,对话里会说明原因。打开后就用现在的账号接着聊,之前的内容会一起发给这个账号;如果它属于公司的
          Enterprise 组织,管理员可能看得到这些内容。
        </span>
        <EngineScopeHint />
        <label className="mcp__flag">
          <input
            type="checkbox"
            checked={cfg?.crossAccountResume ?? false}
            disabled={!cfg}
            onChange={(e) => void save({ crossAccountResume: e.target.checked })}
          />
          <span>允许旧对话用现在的账号接着聊</span>
        </label>
        <span className="settings__hint">改完,被拦下的那段对话再发一句就生效,不用新开。</span>
      </div>

      <div className="settings__field" id={fieldId('agent-perms')}>
        <span className="settings__label settings__label--group">主对话的工具权限</span>
        <span className="settings__hint">
          一行一个工具名,结尾可用 * 通配(例:Bash、mcp__github__*);想只放行某类命令就写成 Bash(curl*)
          这样。也可以在权限确认框里直接点「此类永久免问」,规则会自动加到这里。改完立即生效,不用重开对话。
        </span>
        <span className="settings__hint">
          这两份名单对本机和远程(colima)节点的会话「都」生效 —— 远程节点在自己那侧执行同一份名单,
          改完也会立刻推过去,不用重开对话或重启节点。
        </span>
        <span className="settings__label">额外放行的工具</span>
        <span className="settings__hint">
          相当于永久版的「此类免问」:命中的工具不再弹确认框,重开 Selena 也一样。⚠️ 但放不开安全红线 —— 写了 Bash,sudo、rm -rf /
          这类命令仍然会被拦住。
        </span>
        <textarea
          className="settings__input"
          rows={3}
          value={allowText}
          placeholder={'Read\nmcp__github__*'}
          onChange={(e) => setAllowText(e.target.value)}
          onBlur={() => void save({ permissions: { allow: textToRules(allowText), deny: textToRules(denyText) } })}
        />
        <span className="settings__label">永不允许的工具</span>
        <span className="settings__hint">优先级最高:命中的工具在任何模式下都直接拒掉,AI 会被告知是你禁用了它。</span>
        <EngineDiffHint runtime="cursor">读项目里的文件、搜索和联网从不来问,写在这里拦不住;要关就去「工具集白名单」里禁用。</EngineDiffHint>
        <textarea
          className="settings__input"
          rows={3}
          value={denyText}
          placeholder={'WebFetch\nmcp__github__*'}
          onChange={(e) => setDenyText(e.target.value)}
          onBlur={() => void save({ permissions: { allow: textToRules(allowText), deny: textToRules(denyText) } })}
        />
      </div>
    </>
  )
}
interface AgentPlugin {
  id: string
  name: string
  agentModel: 'opus' | undefined
}

/** 开着的、会开 AI 会话(`agent.read` / `agent.session`)的插件。同一个 id 有几份时只认在用的那份。 */
function agentPluginsOf(s: PluginsSnapshot): AgentPlugin[] {
  return s.plugins.flatMap((p) => (p.enabled && !p.shadowed && p.manifest?.capabilities.some((c) => c === 'agent.read' || c === 'agent.session') ? [{ id: p.id, name: p.name, agentModel: p.manifest.agentModel }] : []))
}

/**
 * 「各处用哪个模型」的 8 行(设计文档 §5.1/§D)。每行两颗手写 picker:
 * 账号(烧谁的额度)→ 模型(那个账号命名空间里的名字)。
 *
 * 「对话」那一行是虚线 `ctxpick`:它**不是**绑定,主对话真正的账号由项目/节点链决定
 * (§10.5,main 故意不进 `bySlot`)——这一格只是"当前在编辑哪个账号的默认模型名"这个本地
 * UI 状态,写的是 `account.update(id, {models:{main:...}})`,不写任何 layer。
 *
 * 其余的后台槽位是真绑定:`bySlot[slot]` 选了「引擎 + 账号」就由它跑(高亮 + 「恢复跟随」),没选则跟随
 * 默认引擎。每一格显示的就是主进程实际会用的那个 —— 两边算的是同一个函数(shared/engine-binding
 * 的 backgroundTarget),恒在本机,和当前项目无关。
 */
export function SlotBindingsSection(props: {
  accounts: Account[] | null
  cfg: ModelConfig | undefined
  harnesses: Harness[] | null
  onAccountsChanged: () => void
  /** 选了一个本机还没有节点的引擎时,主进程会顺手登记一台。 */
  onHarnessesChanged: () => void
  liveModels: Record<string, ModelChoice[]>; ensureLiveModels: (accountId: string) => void
}): React.JSX.Element {
  const { accounts, cfg, harnesses, onAccountsChanged, onHarnessesChanged, liveModels, ensureLiveModels } = props
  // 还没加载完(`null`)期间,账号列 / 模型列渲染成骨架,不落到 `acct()` 找不到那一支——
  // 下面这份 `accountsList` 只喂给「已经确定要走真实渲染」的分支用(`accounts !== null`
  // 才会碰到这些分支),不是把 null 悄悄改写成 `[]` 再到处用。
  const accountsList = accounts ?? []
  const loading = accounts === null || cfg === undefined || harnesses === null
  const [bySlot, setBySlot] = useState<BackgroundSlotBindings>({})
  const [mainPicked, setMainPicked] = useState('')
  const [spend, setSpend] = useState<BackgroundSpend>({})
  /** 会开 AI 会话的插件:各占「插件」下面一行。 */
  const [agentPlugins, setAgentPlugins] = useState<AgentPlugin[]>([])
  // 打开面板那一刻定住 —— 窗口边界跟着 `Date.now()` 走的话,一格数字会在人看着的时候自己变。
  const [spendNow] = useState(() => Date.now())

  const reload = (): void => {
    void window.api.slotBindings.list().then(setBySlot)
    void window.api.model.spend().then(setSpend)
  }
  useEffect(reload, [])
  useEffect(() => {
    let live = true
    const take = (s: PluginsSnapshot): void => {
      if (live) setAgentPlugins(agentPluginsOf(s))
    }
    void window.api.plugins.list().then(take)
    const off = window.api.plugins.onChanged(take)
    return () => {
      live = false
      off()
    }
  }, [])
  const target = (slot?: Exclude<ModelSlot, 'main'>): ReturnType<typeof backgroundTarget> =>
    backgroundTarget({ slot: slot && bySlot[slot], cfg: cfg ?? { accountId: '' }, harnesses: harnesses ?? [], accounts: accountsList })
  /** 没单独选过的格子用的那个。 */
  const followed = target()
  // 「对话」编辑格默认停在全局默认账号上,但只在**从没选过**时跟——用户手动切过之后,
  // 哪怕全局默认又变了,也不该把人正在看的那个账号换掉。默认引擎用自己的登录、没有账号记录可编辑时停在 Claude 那个。
  const mainEditAccountId = mainPicked || followed.accountId || cfg?.accountId || ''

  const acct = (id: string | undefined): Account | undefined => accountsList.find((a) => a.id === id)
  const toOption = (c: EngineChoice, id: string): SettingsPickerOption => ({ id, name: c.name, desc: c.desc, group: c.engine })
  // 「对话」那格只是挑要编辑哪个账号的模型名 ⇒ 只列有账号记录的(引擎自己的登录没地方记模型名)。
  const accountOptions: SettingsPickerOption[] = engineChoices(accountsList).flatMap((c, i, all) =>
    c.accountId && all.findIndex((x) => x.accountId === c.accountId) === i ? [toOption(c, c.accountId)] : []
  )
  const pickOf = (t: { runtime: HarnessRuntime; accountId: string }): EnginePick => ({ runtime: t.runtime, ...(t.accountId ? { accountId: t.accountId } : {}) })
  const describe = (t: { runtime: HarnessRuntime; accountId: string }): string =>
    t.accountId ? `${ENGINES[t.runtime].label} · ${acct(t.accountId)?.name ?? t.accountId}` : `${ENGINES[t.runtime].label} · ${ownLoginName(t.runtime)}`

  const patchModel = (accountId: string, slot: ModelSlot, modelId: string): void => {
    if (!accountId) return
    // ⚠️ 2026-08-30 修复:漏了 .then(onAccountsChanged) —— 写成功了但父组件的 `accounts`
    // 没刷新,picker 按钮读的还是旧值,选完看起来像"没生效"(其实生效了,只是画面没跟上)。
    void window.api.account.update(accountId, { models: { [slot]: modelId.trim() } }).then(onAccountsChanged)
  }
  const patchPluginModel = (accountId: string, plugin: string, modelId: string): void => {
    void window.api.account.update(accountId, { pluginModels: { [plugin]: modelId.trim() } }).then(onAccountsChanged)
  }
  const patchSlot = (slot: Exclude<ModelSlot, 'main'>, key: string): void => {
    const pick = parsePickKey(key)
    if (!pick) return
    void window.api.slotBindings.patch(slot, pick).then(() => {
      reload()
      onHarnessesChanged()
    })
  }
  const clearSlot = (slot: Exclude<ModelSlot, 'main'>): void => {
    void window.api.slotBindings.clear(slot).then(reload)
  }

  const total = spendTotal(spend, spendNow)

  // 这种会话带工具,只由 Claude 跑:「插件」那格选了别的引擎时,用的是 Claude 那边的账号(同主进程 `resolvedFor`)。
  const pluginTarget = target('plugin')
  const agentAccount = acct(
    pluginTarget.runtime === 'claude-code'
      ? pluginTarget.accountId
      : engineAccountId('claude-code', [localNodeOf('claude-code', harnesses ?? [])?.layer?.accountId], cfg ?? { accountId: '' }, accountsList)
  )
  const pluginRow = (p: AgentPlugin): React.JSX.Element => {
    const current = agentAccount?.pluginModels?.[p.id] ?? ''
    const pick = (m: string): void => {
      if (agentAccount) patchPluginModel(agentAccount.id, p.id, m)
    }
    return (
      <div className="slot slot--plugin" key={p.id}>
        <span className="slot__name" title={`「${p.name}」看代码、下判断时用的模型。花费记在「插件」那一行。`}>
          {p.name}
        </span>
        <span className="slot__acct slot__acct-text" title={pluginTarget.runtime === 'claude-code' ? '账号跟「插件」那一行' : '看代码的会话只能由 Claude 跑,用 Claude 那边的账号'}>
          {agentAccount?.short ?? ENGINES['claude-code'].label}
        </span>
        <div className="slot__model">
          <ModelPickerCell
            account={agentAccount} runtime="claude-code" slot="plugin" onPick={pick} align="right"
            own={{ current, fallback: agentAccount && pluginModelDefault(agentAccount, p.agentModel), wantsOpus: p.agentModel === 'opus' }}
            liveModels={agentAccount && liveModels[agentAccount.id]} ensureLiveModels={ensureLiveModels}
          />
        </div>
        {current ? (
          <button type="button" className="slot__unpin" onClick={() => pick('')}>
            恢复默认
          </button>
        ) : (
          <span className="slot__spacer" />
        )}
      </div>
    )
  }

  return (
    <>
      {/* 「后台这一摊烧了多少」—— 2026-09-19 补的。那次 7 倍的静默回归能安静跑两周,不是因为
          代码写错得多隐蔽,是因为**没有任何地方会说这句话**(主对话有记账,后台八格一个字没有)。
          ⚠️ 必须把窗口和口径写在数字旁边:它和「用量详情」不是一份数(那边扫会话日志、全口径、
             按模型分;这边是主进程发起时自己记的、只有后台、按槽位分)。两个数放在一起比就是错的。 */}
      <div className="slot-spend-head">
        每格底下那行小字 = <b>近 {SPEND_WINDOW_DAYS} 天</b>这一格烧掉的 token(主进程自己记的,只算后台这些一次性小调用,
        和「用量」那页<b>不是一份数</b>,别对着比)。没有小字 = 这 {SPEND_WINDOW_DAYS} 天一次没跑过;「对话」不在这本账上。
        {total.calls > 0 ? (
          <>
            {' '}后台合计 <b>{total.calls} 次 · {fmtTokens(total.tokens)}</b>
            {total.costUsd > 0 ? `(折 ${fmtUsd(total.costUsd)})` : ''}。
          </>
        ) : (
          ' 目前还没记到任何一次。'
        )}
      </div>
      <div className="slot">
        <span className="slot__name" title="主对话——真正的账号由项目/节点链决定,这里只是在挑要编辑哪个账号的默认名字">
          对话
        </span>
        <div className="slot__acct">
          {loading ? (
            <span className="slot__acct-skel is-skeleton" />
          ) : (
            <SettingsPicker
              dashed
              buttonLabel={`✎ ${acct(mainEditAccountId)?.short ?? '?'}`}
              buttonTitle="虚线 = 不是绑定,只是在编辑哪个账号的默认模型名"
              menuTitle="给哪个账号的命名空间填名字(不是绑定)"
              options={accountOptions}
              activeId={mainEditAccountId}
              onPick={setMainPicked}
            />
          )}
        </div>
        <div className="slot__model">
          {loading ? (
            <span className="slot__model-skel is-skeleton" />
          ) : (
            <ModelPickerCell
              account={acct(mainEditAccountId)} slot="main" onPick={(id) => patchModel(mainEditAccountId, 'main', id)}
              liveModels={liveModels[mainEditAccountId]} ensureLiveModels={ensureLiveModels}
            />
          )}
        </div>
        {/* 主对话**不走这本账**(`askOnce` 只给后台槽位用)—— 所以它底下没有那行小字。
            表头把这件事说明白了,这里不留占位:一个 0 会被读成"主对话没花钱"。 */}
        <span className="slot__spacer" />
      </div>
      {MODEL_SLOT_META.filter((s): s is (typeof MODEL_SLOT_META)[number] & { id: Exclude<ModelSlot, 'main'> } => s.id !== 'main').map(
        (s) => {
          const t = target(s.id)
          const { pinned, accountId: effAccountId } = t
          const pick = pickOf(t)
          return (
            <div className={`slot${pinned ? ' is-pinned' : ''}`} key={s.id}>
              <span className="slot__name" title={s.hint}>
                {s.name}
              </span>
              <div className="slot__acct">
                {loading ? (
                  <span className="slot__acct-skel is-skeleton" />
                ) : (
                  <SettingsPicker
                    buttonLabel={effAccountId ? (acct(effAccountId)?.short ?? '?') : ENGINES[t.runtime].label}
                    buttonTitle={pinned ? `这一格单独选了 ${describe(t)}` : `跟随默认引擎 ⇒ ${describe(t)}`}
                    menuTitle="这一格由谁跑、烧谁的额度"
                    options={engineChoices(accountsList, pick).map((c) => toOption(c, c.key))}
                    activeId={pickKey(pick)}
                    onPick={(key) => patchSlot(s.id, key)}
                    footer={
                      pinned ? (
                        <button type="button" className="picker__opt" onClick={() => clearSlot(s.id)}>
                          <span className="picker__opt-name">✕ 恢复跟随默认引擎</span>
                          <span className="picker__opt-desc">⇒ {describe(followed)}</span>
                        </button>
                      ) : undefined
                    }
                  />
                )}
              </div>
              <div className="slot__model">
                {loading ? (
                  <span className="slot__model-skel is-skeleton" />
                ) : (
                  <ModelPickerCell
                    account={acct(effAccountId)} runtime={t.runtime} slot={s.id} onPick={(id) => patchModel(effAccountId, s.id, id)} align="right"
                    liveModels={liveModels[effAccountId]} ensureLiveModels={ensureLiveModels}
                  />
                )}
              </div>

              {pinned ? (
                <button type="button" className="slot__unpin" onClick={() => clearSlot(s.id)}>
                  恢复跟随
                </button>
              ) : (
                <span className="slot__spacer" />
              )}
              {/* ⚠️ 必须排在「恢复跟随」/占位**之后**:它是 `flex: 1 0 100%`,一换行就把排在
                  它后面的东西一起带到下一行去 —— 放中间的话那 62px 占位会掉下去,这一行的
                  模型格凭空宽 68px,九行里只有"有数字"的那几行宽度不一样。 */}
              <SpendCell bucket={spendWindow(spend, s.id, spendNow)} />
            </div>
          )
        }
      )}
      {/* 「插件」是表里最后一格,这几行正好接在它下面。 */}
      {!loading && agentPlugins.map(pluginRow)}
    </>
  )
}
/**
 * 一格「这个槽位最近烧了多少」—— 渲染成那一行**底下的一行小字**,不是右边多一列。
 *
 * ⚠️ 这里本来是一列(width:104px),实测把模型格从 195px 压到 85px,而那颗按钮的文字要 193px ——
 *    「默认 · Haiku 4.5」当场被截成「默认 · ...」。一行里最该看清的就是模型名,为了一个参考数字
 *    把它截掉是本末倒置;这块面板的横向只有 535px,竖向却是随便滚的,所以换行不换列。
 * ⚠️ 没数就**什么都不画**(返回 null),不画 0、也不画「没打过」:六格里五格都是那句话的话,
 *    真有数的那两行反而看不见了。「没有小字 = 没跑过」由表头一句话交代。
 */
function SpendCell({ bucket }: { bucket: SpendBucket }): React.JSX.Element | null {
  const { calls, tokens, costUsd, aborted } = bucket
  if (calls === 0 && aborted === 0) return null
  const lines = [
    costUsd > 0 ? `按 API 价目折算约 ${fmtUsd(costUsd)}(订阅制下这不是账单)` : '',
    aborted > 0 ? `另有 ${aborted} 次没跑完(超时中断),它们烧掉的 token 数取不到 —— 所以这个数是下限` : ''
  ].filter(Boolean)
  return (
    <span className="slot__spend" title={lines.join('\n') || undefined}>
      近 {SPEND_WINDOW_DAYS} 天 {calls} 次 · {fmtTokens(tokens)}
      {aborted > 0 && <b className="slot__spend-warn"> +{aborted} 次没数着</b>}
    </span>
  )
}
