// 设置→模型「引擎和账号」里的一行账号 + 点「编辑」展开的那份表单。
import { useEffect, useState } from 'react'
import type { Account, AccountTokenStatus } from '../../shared/api'
import type { AccountPatch } from '../../shared/account'
import { MAX_ACCOUNT_NAME_LEN, MAX_ACCOUNT_SHORT_LEN, needsBaseUrl } from '../../shared/account'
import type { ModelChoice } from '../../shared/agent'
import { MODEL_SLOT_META } from '../../shared/model-config'
import { ENGINES } from '../../shared/engines'
import { runtimeOfAccount } from '../../shared/engine-binding'
import { EngineLoginView, type EngineLoginCtl } from './engine-login-row'
import { ModelPickerCell } from './model-picker-cell'
import { useAccountProviders } from './use-account-providers'

/** 「选它当默认账号」那颗单选。不传 = 这一行没有可选的(没有引擎用得了它)。 */
export interface AccountPick {
  /** 同一个引擎的几行共用一个 name,键盘上下键才在组里走。 */
  group: string
  checked: boolean
  disabled?: boolean
  onPick: () => void
}

/** 一行账号的壳:单选 + 名字 + 类型 + 「默认账号」。没有账号记录的官方登录也用它画。 */
export function AccountRow(props: { name: string; kind: React.ReactNode; pick?: AccountPick; children?: React.ReactNode }): React.JSX.Element {
  const { name, kind, pick, children } = props
  const text = (
    <>
      <span className="ea__acct">{name}</span>
      <span className="ea__kind">{kind}</span>
    </>
  )
  return (
    <div className="ea__row">
      {pick ? (
        <label className="ea__pick">
          <input type="radio" name={pick.group} checked={pick.checked} disabled={pick.disabled} onChange={pick.onPick} />
          {text}
        </label>
      ) : (
        <span className="ea__pick">{text}</span>
      )}
      {pick?.checked && <span className="harness__tag">默认账号</span>}
      {children}
    </div>
  )
}

/** 官方登录那一行的类型文字,带登录状态。`null` = 状态不归命令行管,只写「官方登录」。 */
export function loginKind(login: EngineLoginCtl['login'], service: string | undefined): React.ReactNode {
  if (login === null) return '官方登录'
  if (login === undefined) return '官方登录 · 检测中…'
  if (login.state === 'in' && login.subscription) return '官方登录 · 已登录'
  const bad =
    login.state === 'in'
      ? `登着的是 ${login.via},不是 ${service} 订阅(多半按量计费)`
      : login.state === 'out'
        ? '还没登录'
        : login.state === 'no-cli'
          ? '没找到命令行'
          : '没问出登录状态'
  return (
    <>
      官方登录 · <span className="settings__hint--bad">{bad}</span>
    </>
  )
}

/** 官方地址写「API key」,别的写「网关」;地址没填的写出来 —— 选了它也跑不起来。 */
function gatewayKind({ protocol, baseUrl }: Pick<Account, 'protocol' | 'baseUrl'>): React.ReactNode {
  if (!needsBaseUrl(protocol)) return 'API key'
  if (!baseUrl) return <>网关 · <span className="settings__hint--bad">还没填服务地址</span></>
  let host = ''
  try {
    host = new URL(baseUrl).host
  } catch {
    /* 地址写坏了:当网关显示,「测试连接」会说 */
  }
  return host === 'api.openai.com' || host === 'api.anthropic.com' ? 'API key' : '网关'
}

/**
 * 一个账号:一行 + 展开的编辑表单(名字 / 短名 / 服务地址(仅网关) / 各槽位模型名 / 令牌 / 删除)。
 *
 * 身份三件套(id / protocol / kind)建好之后不能改 —— 换协议/类型是另一个完全不同的实体,
 * 要换只能删了重建。
 */
export function AccountCard(
  props: {
    account: Account
    onChanged: () => void
    liveModels: Record<string, ModelChoice[]>
    ensureLiveModels: (accountId: string) => void
    pick?: AccountPick
    /** 这个引擎的登录状态(整块共用一份)。 */
    loginCtl?: EngineLoginCtl
    /** 打开应用自己的登录框。登录不归命令行管的引擎用它。 */
    onOpenLogin?: () => void
    /** 刚建出来的账号直接展开。 */
    defaultOpen?: boolean
  }
): React.JSX.Element {
  const { account: a, onChanged, liveModels, ensureLiveModels, pick, loginCtl, onOpenLogin } = props
  /** 用这个账号的引擎(按协议认)。 */
  const runtime = runtimeOfAccount(a)
  const hasUrl = needsBaseUrl(a.protocol)
  const [open, setOpen] = useState(props.defaultOpen ?? false)
  const [name, setName] = useState(a.name)
  const [short, setShort] = useState(a.short)
  const [baseUrl, setBaseUrl] = useState(a.baseUrl ?? '')
  const [token, setToken] = useState('')
  const [tokStatus, setTokStatus] = useState<AccountTokenStatus | null>(null)
  const [conn, setConn] = useState<{ ok: boolean; message: string } | null>(null)
  const [testing, setTesting] = useState(false)
  const [msg, setMsg] = useState('')
  const [armed, setArmed] = useState(false)
  /** §3.2/§3.3:两个手动按钮各自的忙态 + 上一次的结果消息,互不干扰。 */
  const [catalogBusy, setCatalogBusy] = useState(false)
  const [catalogMsg, setCatalogMsg] = useState('')
  const [usageBusy, setUsageBusy] = useState(false)
  const [usageMsg, setUsageMsg] = useState('')
  const providers = useAccountProviders().filter((p) => p.kind === 'gateway')
  /** 账号选了的那个接入方式;选了但插件没在跑 ⇒ undefined(下拉里单列一条说明,不悄悄当成内置)。 */
  const boundProvider = a.provider ? providers.find((p) => p.key === a.provider) : undefined
  /**
   * 「本月用量」那一段画不画:内置接入方式不查用量(Anthropic 兼容接口里没有这条端点),选了不提供用量的插件
   * 也一样 —— 画一颗点了只会报错的按钮不如不画。选了插件但插件没在跑时照画,点了会说「没在跑」。
   */
  const usageAvailable = a.kind === 'gateway' && (a.provider ? (boundProvider ? boundProvider.usage : true) : false)

  useEffect(() => {
    void window.api.account.tokenStatus(a.id).then(setTokStatus)
  }, [a.id])
  // 父组件每次 reloadAccounts() 都会传入一份新的 `account` 对象(main 侧写完之后的真值)——
  // 跟着刷新草稿,免得卡片停在一份已经不成立的旧数上。
  useEffect(() => {
    setName(a.name)
    setShort(a.short)
    setBaseUrl(a.baseUrl ?? '')
  }, [a])

  const patch = async (p: AccountPatch): Promise<void> => {
    const r = await window.api.account.update(a.id, p)
    if (!r.ok) setMsg(r.error)
    else onChanged()
  }

  const testConn = async (url: string): Promise<void> => {
    setTesting(true)
    setConn(null)
    try {
      setConn(await window.api.model.testGateway(url))
    } catch {
      setConn({ ok: false, message: '测试没跑起来,请重试。' })
    } finally {
      setTesting(false)
    }
  }

  const saveToken = async (): Promise<void> => {
    const ok = await window.api.account.setToken(a.id, token.trim())
    setToken('')
    setTokStatus(await window.api.account.tokenStatus(a.id))
    setMsg(ok ? '令牌已保存(只进不出:之后这里只显示"设过没有")。' : '存不了 —— 本机安全存储不可用。')
  }
  const clearToken = async (): Promise<void> => {
    await window.api.account.setToken(a.id, '')
    setTokStatus(await window.api.account.tokenStatus(a.id))
    setMsg('令牌已清除。')
  }

  const remove = async (): Promise<void> => {
    const r = await window.api.account.remove(a.id)
    if (r.ok) onChanged()
    else setMsg(r.error)
  }

  const refreshCatalog = async (): Promise<void> => {
    setCatalogBusy(true)
    setCatalogMsg('')
    try {
      const r = await window.api.account.refreshModelCatalog(a.id)
      if (r.ok) {
        setCatalogMsg(`拉到 ${r.account.modelCatalog?.items.length ?? 0} 个模型。`)
        onChanged()
      } else setCatalogMsg(r.error)
    } finally {
      setCatalogBusy(false)
    }
  }

  const refreshUsage = async (): Promise<void> => {
    setUsageBusy(true)
    setUsageMsg('')
    try {
      const r = await window.api.account.refreshUsage(a.id)
      if (r.ok) {
        setUsageMsg('')
        onChanged()
      } else setUsageMsg(r.error)
    } finally {
      setUsageBusy(false)
    }
  }

  // §10 第 1 条(2026-08-31 拍板):设置页打开时自动刷一次——这张卡每次随设置弹窗一起挂载
  // (弹窗关掉整棵树会卸载,见 App.tsx 的 `settingsOpen || settingsLeaving`),所以"仅挂载时
  // 跑一次"就等价于"设置页打开时刷一次"。**不显示忙态/错误**(usageBusy/usageMsg 留给手动
  // 点的那个按钮)——这是顺手做的,不该让人以为卡片在自己报错。
  useEffect(() => {
    if (usageAvailable) void window.api.account.refreshUsage(a.id).then((r) => r.ok && onChanged())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div data-account={a.id}>
      <AccountRow
        name={a.name}
        kind={a.kind === 'gateway' ? gatewayKind(a) : loginKind(loginCtl ? loginCtl.login : null, runtime && ENGINES[runtime].loginService)}
        pick={pick}
      >
        {/* 没登录就在这一行上给「登录」,不收进「编辑」:藏起来等于没有入口。 */}
        {a.kind === 'subscription' && loginCtl?.login?.state === 'out' && (
          <button className="settings__btn" type="button" disabled={loginCtl.busy !== null} onClick={() => void loginCtl.run()}>
            {loginCtl.busy === 'login' ? '登录中…' : '登录'}
          </button>
        )}
        <button className="ea__link" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : '编辑'}
        </button>
      </AccountRow>
      {open && (
        <div className="ea__edit">
          <span className="harness__meta">
            {a.protocol} · id <code>{a.id}</code>
          </span>
          {a.kind === 'subscription' && runtime && loginCtl && loginCtl.login !== null && <EngineLoginView runtime={runtime} ctl={loginCtl} />}
          {a.kind === 'subscription' && loginCtl?.login === null && onOpenLogin && (
            <div className="mcp__secret">
              <span className="mcp__secret-name">官方登录</span>
              <button className="mcp__secret-save" type="button" onClick={onOpenLogin}>
                登录 / 换个账号登录
              </button>
            </div>
          )}
          <div className="mcp__secret">
            <span className="mcp__secret-name">名字</span>
            <input
              className="settings__input mcp__secret-input"
              type="text"
              value={name}
              maxLength={MAX_ACCOUNT_NAME_LEN}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => {
                if (name.trim() && name.trim() !== a.name) void patch({ name: name.trim() })
                else setName(a.name)
              }}
            />
          </div>
          <div className="mcp__secret">
            <span className="mcp__secret-name">短名</span>
            <input
              className="settings__input mcp__secret-input"
              type="text"
              value={short}
              maxLength={MAX_ACCOUNT_SHORT_LEN}
              onChange={(e) => setShort(e.target.value)}
              onBlur={() => {
                if (short.trim() && short.trim() !== a.short) void patch({ short: short.trim() })
                else setShort(a.short)
              }}
            />
          </div>
          <span className="settings__hint">短名是设置行 / composer chip 上显示的那个短词(如"订阅"/"网关"),留够几个字就行。</span>

          {a.protocol === 'openai' && (
            <span className="settings__hint">
              {a.kind === 'gateway'
                ? <>Codex 用的账号。OpenAI 官方 API key 就填 <code>https://api.openai.com/v1</code>(要带 <code>/v1</code>,Codex 在它后面接 <code>/responses</code>);
                    走自建网关时网关得认 Responses 接口。令牌只放进 Codex 子进程的环境变量,不写进 <code>~/.codex</code>。</>
                : <>和你自己在终端里跑 <code>codex login</code> 是同一份登录。登录态在 <code>~/.codex/auth.json</code>,由 Codex 自己管,Selena 不读不写。</>}
            </span>
          )}

          {a.protocol === 'cursor' && (
            <span className="settings__hint">
              {a.kind === 'gateway'
                ? 'Grok Build 的个人 API key,在 cursor.com 后台的 API keys 页建。只跟着每次请求交给 Grok Build 组件,不写进它的配置。'
                : 'Grok Build 组件自己的登录,由它自己存、自己续,Selena 不读不写。'}
            </span>
          )}

          {a.kind === 'gateway' && (
            <>
              {hasUrl && <div className="mcp__secret">
                <span className="mcp__secret-name">服务地址</span>
                <input
                  className="settings__input mcp__secret-input"
                  type="text"
                  spellCheck={false}
                  placeholder={a.protocol === 'openai' ? 'https://api.openai.com/v1' : 'https://gateway.example.com'}
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  onBlur={() => {
                    void patch({ baseUrl: baseUrl.trim() || null })
                    if (baseUrl.trim()) void testConn(baseUrl.trim())
                    else setConn(null)
                  }}
                />
                <button
                  className="mcp__secret-save"
                  type="button"
                  disabled={!baseUrl.trim() || testing}
                  onClick={() => void testConn(baseUrl.trim())}
                >
                  {testing ? '测试中…' : '测试连接'}
                </button>
              </div>}
              {conn && (
                <span className="settings__hint" style={{ color: conn.ok ? 'var(--ok, #3a3)' : 'var(--err)' }}>
                  {conn.message}
                </span>
              )}
              <div className="mcp__secret">
                <span className="mcp__secret-name">{hasUrl ? '访问令牌' : 'API key'}{tokStatus?.hasToken ? ' ✓' : ''}</span>
                <input
                  className="settings__input mcp__secret-input"
                  type="password"
                  placeholder={tokStatus?.hasToken ? '已设置(留空不改)' : a.protocol === 'openai' ? 'OpenAI API key(sk-…)' : a.protocol === 'cursor' ? 'Grok Build API key' : 'ANTHROPIC_AUTH_TOKEN'}
                  value={token}
                  disabled={tokStatus?.secureStorage === false}
                  onChange={(e) => setToken(e.target.value)}
                />
                <button
                  className="mcp__secret-save"
                  type="button"
                  disabled={tokStatus?.secureStorage === false || !token.trim()}
                  onClick={() => void saveToken()}
                >
                  保存
                </button>
                {tokStatus?.hasToken && (
                  <button className="mcp__secret-save" type="button" onClick={() => void clearToken()}>
                    清除
                  </button>
                )}
              </div>

              {/* ── 接入方式(插件化 §4.3 ⑤):目录 / 用量由谁去拉。没有插件登记、也没选过 ⇒ 整行不出现。 ── */}
              {hasUrl && (providers.length > 0 || a.provider) && (
                <>
                  <div className="mcp__secret">
                    <span className="mcp__secret-name">接入方式</span>
                    <select
                      className="settings__input mcp__secret-input"
                      data-account-provider={a.id}
                      value={a.provider ?? ''}
                      onChange={(e) => void patch({ provider: e.target.value || null })}
                    >
                      <option value="">内置</option>
                      {providers.map((p) => (
                        <option key={p.key} value={p.key}>
                          {p.label}(插件「{p.owner}」)
                        </option>
                      ))}
                      {a.provider && !boundProvider && <option value={a.provider}>{a.provider}(插件没在跑)</option>}
                    </select>
                  </div>
                  <span className={`settings__hint${a.provider && !boundProvider ? ' settings__hint--bad' : ''}`}>
                    {!a.provider
                      ? '模型目录按 Anthropic 兼容接口(GET /v1/models)去拉,只有名字;内置不查用量。要价格、上下文窗口和用量,换成插件提供的接入方式。'
                      : boundProvider
                        ? `模型目录${boundProvider.catalog ? '' : '(这个插件不提供)'}和用量${boundProvider.usage ? '' : '(这个插件不提供)'}交给插件「${boundProvider.owner}」去拉 —— 它拿得到这个账号的服务地址和令牌,别的账号的拿不到。`
                        : `选的接入方式由插件「${a.provider.split('/')[0]}」提供,插件现在没在跑:刷新目录 / 用量会直接报错,不会回落到内置。去「设置 → 插件管理」打开它,或者改回内置。`}
                  </span>
                </>
              )}

              {/* ── 模型目录(§3.2)—— 下面「各槽位模型名」的下拉就是这份缓存。 ── */}
              <div className="mcp__secret">
                <span className="mcp__secret-name">
                  模型目录{a.modelCatalog ? ` · ${a.modelCatalog.items.length} 个` : ''}
                </span>
                <button className="mcp__secret-save" type="button" disabled={catalogBusy} onClick={() => void refreshCatalog()}>
                  {catalogBusy ? '拉取中…' : '刷新模型目录'}
                </button>
              </div>
              <span className="settings__hint">
                {a.modelCatalog
                  ? `上次拉到 ${a.modelCatalog.items.length} 个模型,记于 ${new Date(a.modelCatalog.fetchedAt).toLocaleString()}。`
                  : '还没拉过 —— 拉一次之后,下面各槽位就能从真名字里选,不用再自己猜。'}
              </span>
              {catalogMsg && <span className="settings__hint settings__hint--accent">{catalogMsg}</span>}

              {/* ── 本月用量(§3.3)—— 只有接入方式给得出才画(见 usageAvailable)。 ── */}
              {usageAvailable && (
                <>
                  <div className="mcp__secret">
                    <span className="mcp__secret-name">本月用量</span>
                    <button className="mcp__secret-save" type="button" disabled={usageBusy} onClick={() => void refreshUsage()}>
                      {usageBusy ? '查询中…' : '刷新用量'}
                    </button>
                  </div>
                  {a.usage?.kind === 'gateway' && (
                    <span className="settings__hint">
                      你本月花了 <b>${a.usage.spent.toFixed(2)}</b>
                      {a.usage.limit != null ? ` / $${a.usage.limit.toFixed(2)}` : '(查不到预算上限,不编一个分母)'}
                      {a.usage.resetAt && ` · ${new Date(a.usage.resetAt).toLocaleDateString()} 重置`}
                      ,记于 {new Date(a.usage.fetchedAt).toLocaleString()}。⚠️ 这是这个账号名下<b>所有</b>令牌加总,不等于
                      「Selena 花了多少」——同一个账号可能不止一把令牌在用。
                    </span>
                  )}
                  {usageMsg && <span className="settings__hint settings__hint--accent">{usageMsg}</span>}
                </>
              )}
            </>
          )}

          <span className="settings__label">各槽位模型名</span>
          <span className="settings__hint">
            {runtime && runtime !== 'claude-code'
              ? `这是 ${ENGINES[runtime].label} 的模型名(不是 Claude 的)。留空 = 不指定,由 ${ENGINES[runtime].label} 自己的默认决定${hasUrl ? ';走网关时网关不一定认那个默认名字,最好填一个' : ''}。`
              : a.kind === 'gateway'
              ? '这里没有"默认"这一档——留空会直接不传模型名给网关,大概率报错。下拉里的名字来自上面那份模型目录,选不出网关不认的名字。'
              : '留空 = 不指定,由 Claude Code 自己内置的默认模型顶上(目前是 Opus)。标着「默认 · Haiku」的那几格是例外:建议卡片 / 助理问候 / 自动打标签 / 每日扫描这种小活留空就走 Haiku,不烧 Opus。'}
          </span>
          {MODEL_SLOT_META.map((slot) => (
            <div className="mcp__secret" key={slot.id}>
              <span className="mcp__secret-name" title={slot.hint}>
                {slot.name}
              </span>
              <ModelPickerCell
                account={a} slot={slot.id} onPick={(id) => void patch({ models: { [slot.id]: id } })}
                liveModels={liveModels[a.id]} ensureLiveModels={ensureLiveModels}
              />
            </div>
          ))}

          {msg && <span className="settings__hint settings__hint--accent">{msg}</span>}

          <div className="harness__actions">
            {!armed ? (
              <button className="settings__btn" type="button" onClick={() => setArmed(true)}>
                删除这个账号
              </button>
            ) : (
              <>
                <span className="settings__hint settings__hint--bad">
                  确定删除「{a.name}」? 它要是还当着默认账号、或者有节点 / 后台功能单独选了它,会先拦下这次删除,并说明是哪几处。
                </span>
                <button className="settings__btn settings__btn--primary" type="button" onClick={() => void remove()}>
                  确认删除
                </button>
                <button className="settings__btn" type="button" onClick={() => setArmed(false)}>
                  算了
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
