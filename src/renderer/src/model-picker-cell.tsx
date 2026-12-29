// 设置里的一格「模型名」picker(「各处用哪个模型」和账号卡共用)。
import { useEffect, useRef, useState } from 'react'
import type { Account } from '../../shared/account'
import { slotDefaultModel } from '../../shared/account'
import type { ModelChoice } from '../../shared/agent'
import { FALLBACK_MODELS, guessModelChoice } from '../../shared/agent-choices'
import type { ModelSlot } from '../../shared/model-config'
import { SMALL_MODEL_SLOTS } from '../../shared/model-config'
import type { HarnessRuntime } from '../../shared/harness'
import { ENGINES, ownLoginName } from '../../shared/engines'
import { runtimeOfAccount } from '../../shared/engine-binding'
import { fmtK } from './settings-shared'
import { SettingsPicker, type SettingsPickerOption } from './settings-controls'

/** 模型 id → 族名简称(认不出就原样用 id;编一个好看的名字比露出真名糟)。用 {@link guessModelChoice}
 * 的正则而不是只查 `FALLBACK_MODELS` 那四行——那张表只有写死的四个 canonical id,Claude 升级出
 * 新代(比如 `claude-sonnet-5-5`)之后字面查不中,但正则认得出前缀。 */
function modelShortName(id: string): string {
  const hit = guessModelChoice(id)
  return hit.name || hit.id
}

const baseId = (id: string): string => id.replace(/\[[^\]]*\]$/, '')

/**
 * 一格「模型名」picker:选项按账号种类分两条路 + 一个手填输入兜底。
 *
 * · `gateway`(网关):选项来自 `account.modelCatalog`(P3/网关,§3.2)——需要先在账号卡上
 *   点过「刷新模型目录」,拉不到就是空的。
 * · `subscription`(订阅):网关目录对它**恒不适用**(§3.2b 两边命名空间不相交,订阅官方名
 *   在网关上一个都不存在)。
 *
 * ⚠️ 2026-10-26:订阅账号这一档**不再恒用** `shared/agent-choices.ts` 的 `FALLBACK_MODELS`
 *   静态表——用户实测抓到的问题:那张表是手写的四行(名字停在 Opus/Fable/Sonnet/Haiku 这几个
 *   族名,canonical id 也是写死的,比如 `claude-sonnet-5`),Claude 升级出新代(Sonnet 5.5、
 *   Haiku 5.5……)之后这张表**不会跟着变**,设置页永远只能选到旧代的名字,而且族说明也可能
 *   和新代对不上(composer 那边 2026-10-23 已经因为同一类"展示层编文案追不上真相"砍过四层
 *   封装,见 agent-choices.ts 文件头)。这一格改走和 composer 同一条真相来源:
 *   `models-cache.ts` 按账号记的「这个账号上一次活会话真的答出来的单子」(`ensureLiveModels`
 *   在 `ModelSettings` 里按账号去重问一次,见那边注释)——**原样显示 SDK 自己的名字**,
 *   一个字不改写,认不认识这个族无所谓,新代出来当场就能选到。
 *   `FALLBACK_MODELS` 只在**这个账号这台机器从没问到过**(冷启动 / 从没建过会话)时才露面,
 *   那时没有真数据可显示,留着四个手写的族名至少比空白强。
 *
 * ⚠️ 2026-08-30 拿掉了「默认(推荐)」这个可选项(以前是 `FALLBACK_MODELS` 的 id:'' 那一行)。
 * 这一页本身**就是**在配置"这个账号的默认模型",菜单里再冒出一个"默认"，会让人以为上面
 * 还有一层更高的默认配置——而实际上"留空"从来就不是"跟随某个更上层的默认"，是**完全不传
 * `model` 参数,把决定权扔给 Claude Code 自己的内置兜底**(SDK 类型注释原话:"Defaults to
 * the CLI default model")。这条路对订阅账号凑巧是安全的(CLI 内置兜底解析出来就是官方
 * Opus,官方地址当然认得),但对网关账号是**实测会炸的**:2026-08-30 用真凭据直接打了一次
 * 网关,`model:"claude-opus-5"`(CLI 内置默认解析出的名字)→ `400 Invalid model name`
 * ——网关的命名空间里压根没有官方名(§3.2b)。往后接别的 harness(比如题目里提到的
 * deepseek)大概率也没有"CLI 内置默认"这回事,同一类问题还会再犯一次。
 * ⇒ 这一页只提供"选一个具体名字"和"手填"两条路,不再提供"不选,交给下面兜底"这条路。
 * 真正的运行时兜底(网关账号在还没选模型时该怎么防呆)是另一个待办,见 model-config.ts
 * 里 `modelFor` 的同一条注释,这里只负责别在设置页里继续暗示"有个默认在等着"。
 */
export function ModelPickerCell(props: {
  account: Account | undefined
  /** 由哪个引擎跑。不传 = 按账号的协议认(账号卡、「对话」那格只是在编辑账号)。 */
  runtime?: HarnessRuntime
  slot: ModelSlot
  /**
   * 这一格给某个插件的 AI 会话单独选模型,不读写 `slot`:`current` = 他选的(空 = 没选过),`fallback` = 没选过时实际用的
   * (主进程同一个答案)。`fallback` 空着且 `wantsOpus` = 这个账号没有 Opus,插件不会开工。
   */
  own?: { current: string; fallback: string | undefined; wantsOpus: boolean }
  onPick: (modelId: string) => void
  align?: 'left' | 'right'
  /** 这个账号上一次活会话真的问到的单子(`ModelSettings` 按账号 id 存的一份,见其头注)。
   *  `undefined` = 还没问过 / 问到的是空的,退回 `FALLBACK_MODELS`。 */
  liveModels: ModelChoice[] | undefined
  /** 挂载时调一次,让上层按账号 id 去重发起那趟 `agent.models` 查询。 */
  ensureLiveModels: (accountId: string) => void
}): React.JSX.Element {
  const { account, slot, own, onPick, align, liveModels, ensureLiveModels } = props
  const current = (own ? own.current : account?.models[slot]) ?? ''
  const [draft, setDraft] = useState(current)
  useEffect(() => setDraft(current), [current])

  // 「活会话问到的单子」和订阅档的 Haiku 兜底(`slotDefaultModel`)是 Claude 自己的命名空间,别的引擎
  // 都不适用 —— 发过去就是一个它不认的名字。别的引擎空着 = 不传模型,用它自己的默认。
  const runtime = props.runtime ?? (account && runtimeOfAccount(account)) ?? 'claude-code'
  const foreign = runtime !== 'claude-code'
  /** 用引擎自己的登录、没有账号记录:没地方记模型名,只能跟随它的默认。 */
  const ownLogin = !account && ENGINES[runtime].ownLogin
  const isSubscription = account?.kind === 'subscription' && !foreign
  // 引擎自己登录的那个账号:单子直接问引擎,点开菜单时才问(要起引擎进程,打开设置页不该顺带起)。
  const askEngine = account?.kind === 'subscription' && foreign
  const accountId = account?.id
  const [asked, setAsked] = useState<ModelChoice[] | { error: string } | 'loading' | null>(null)
  useEffect(() => setAsked(null), [accountId, runtime])
  const latest = useRef('')
  latest.current = `${runtime}|${accountId ?? ''}`
  const loadEngineModels = (): void => {
    if (!askEngine || !accountId || asked === 'loading' || Array.isArray(asked)) return
    const key = latest.current
    setAsked('loading')
    void window.api.model
      .engineModels({ runtime, accountId })
      .catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
      .then((r) => {
        if (latest.current !== key) return
        setAsked(!r ? { error: '这个引擎不提供模型目录' } : 'models' in r ? r.models.filter((m) => m.id) : r)
      })
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (isSubscription && account) ensureLiveModels(account.id) }, [isSubscription, account?.id])

  // 订阅账号的行:id/名字都用**解析后的真模型名**(`resolvedModel`,如 claude-sonnet-5-5),SDK 的
  // 别名(`sonnet`)和族名只放进说明 —— 否则选了 Sonnet 5.5 存下来、显示出来的就是个看不出版本的 `sonnet`。
  const hasLive = !!liveModels && liveModels.length > 0
  const subModels = hasLive ? liveModels : FALLBACK_MODELS.filter((m) => m.id)
  const subRows = subModels.map((m) => ({
    id: m.resolvedModel || m.id,
    name: m.resolvedModel || m.id,
    desc: (hasLive ? [m.name, m.desc] : [m.desc]).filter(Boolean).join(' · ')
  }))
  const options: SettingsPickerOption[] = isSubscription
    ? subRows.filter((r, i) => subRows.findIndex((x) => x.id === r.id) === i)
    : askEngine
      ? (Array.isArray(asked) ? asked : []).map((m) => ({
          id: m.id,
          name: m.id,
          desc: [m.name.toLowerCase() === m.id.toLowerCase() ? '' : m.name, m.desc].filter(Boolean).join(' · ')
        }))
      : (account?.modelCatalog?.items ?? []).map((m) => ({
        id: m.id,
        name: m.id,
        desc: [m.contextWindow ? `上下文 ${fmtK(m.contextWindow)}` : null, m.inputPrice != null ? `输入 $${m.inputPrice}/M` : null]
          .filter(Boolean)
          .join(' · ')
      }))

  // 「空着」不总等于"没人接得住":订阅账号的小槽位有真兜底(`slotDefaultModel`,2026-09-18
  // 修的那次静默回归)。这一格必须跟着分两种说法 —— 否则 UI 会挂着警告说"压根没配",而实际上
  // 跑的是 Haiku,人照着这句话去填反而是在覆盖一个本来就对的默认。
  const fallback = own ? own.fallback : account && !foreign ? slotDefaultModel(account.kind, slot) : undefined
  // 订阅账号下没有兜底的那两格(对话 / 秘书)空着 = 不传 `Options.model`、交给 Claude Code 自己的
  // 默认 —— 官方地址认得,不会报错(`modelUnconfiguredWarning` 只对网关判)。原先这里也挂橙色、写
  // 「发消息会报错」,那是网关档的说法,订阅档照着去填反而是替自己固定死一个版本。
  const followsCli = !current && !fallback && (isSubscription || (foreign && (!!account || ownLogin)))
  const cliName = ENGINES[runtime].label
  const unconfigured = !current && !fallback && !followsCli
  // 存的是别名(`sonnet`,旧版本选的)时,把它**现在解析成谁**写在后面,别只露一个看不出版本的别名。
  const resolvedCurrent = isSubscription ? liveModels?.find((m) => m.id === current)?.resolvedModel : undefined
  // 插件那几行花得多,写全名,看得出是哪一版(别名 `opus` 还没问到解析成谁时写 Opus);别的格子的兜底只有 Haiku 一种,写族名就够。
  const fallbackName = !fallback ? '' : own ? (liveModels?.find((m) => baseId(m.id) === fallback)?.resolvedModel ?? (fallback === 'opus' ? modelShortName(fallback) : fallback)) : modelShortName(fallback)
  const noOpus = !!own?.wantsOpus && unconfigured
  const ownTitle = noOpus
    ? `「${account?.name ?? '这个账号'}」里没找到 Opus。这个插件的判断错不起,不会换成小模型,选好之前它不开工。`
    : own && !current && fallback
      ? `没单独选过,用 ${fallbackName}。想换就在这儿选。`
      : undefined
  const currentLabel = resolvedCurrent && resolvedCurrent !== current ? `${current} → ${resolvedCurrent}` : current

  const footer = (
    <div style={{ padding: '4px 8px 6px', borderTop: '1px solid var(--border)', marginTop: 4 }}>
      {options.length === 0 && (
        <div className="picker__opt-desc" style={{ padding: '2px 0 6px' }}>
          {askEngine
            ? asked && asked !== 'loading' && !Array.isArray(asked)
              ? `没问到 ${cliName} 有哪些模型:${asked.error}。重新点开会再问一次;也可以先手填,或者留空跟随 ${cliName} 默认。`
              : Array.isArray(asked)
                ? `${cliName} 没报出任何模型 —— 可以手填,或者留空跟随它的默认。`
                : `正在问 ${cliName} 有哪些模型…`
            : `「${account?.name ?? '这个账号'}」还没拉过模型目录——去账号卡片上点「刷新模型目录」,或者先手填。`}
        </div>
      )}
      <input
        className="settings__input"
        type="text"
        spellCheck={false}
        placeholder={
          fallback ? `留空 = 用 ${own ? fallbackName : fallback}` : noOpus ? '这个账号里没找到 Opus,选一个或手填' : followsCli ? `留空 = 跟随 ${cliName} 默认` : '还没选(不是「跟随默认」,发消息会报错)'
        }
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft.trim() !== current) onPick(draft.trim())
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
      />
    </div>
  )

  return (
    <SettingsPicker
      buttonLabel={
        currentLabel || (fallback ? `默认 · ${fallbackName}` : followsCli ? `默认 · 跟随 ${cliName}` : noOpus ? '没有 Opus' : '还没选模型')
      }
      buttonTitle={
        ownTitle ??
        (account
          ? unconfigured
            ? `「${account.name}」还没选模型——不是"跟随默认",是压根没配`
            : !current && fallback
              ? `这一格空着 = 用 ${fallback} —— 这种小活(打标签/建议卡片这类)不值得烧主对话那档模型。想换就在这儿选。`
              : followsCli
                ? foreign
                  ? `这一格空着 = 不指定模型,由 ${cliName} 自己的默认决定${SMALL_MODEL_SLOTS.includes(slot) ? ';这种小活在订阅登录下会挑它的轻量模型' : ''}。走网关时网关不一定认那个名字 —— 想固定一个就在这儿选。`
                  : '这一格空着 = 不指定模型,由 Claude Code 自己的默认决定(订阅账号认得,不会报错)。想固定一个就在这儿选。'
                : `「${account.name}」命名空间里的模型名`
          : ownLogin
            ? `用的是「${ownLoginName(runtime)}」,模型由 ${cliName} 自己的默认决定。${ENGINES[runtime].accountProtocols.length > 0 ? '想给这一格固定模型,先在上面「引擎和账号」里点它的「编辑」。' : ''}`
            : undefined)
      }
      menuTitle={account ? `来自「${account.name}」的目录` : undefined}
      options={options}
      activeId={current}
      onPick={onPick}
      onOpen={loadEngineModels}
      align={align}
      footer={footer}
      disabled={!account}
      warn={!!account && unconfigured}
    />
  )
}
