// 设置→模型「引擎和账号」:一个引擎一块,它的账号列在下面。
//
// 界面上只讲两件事 —— 引擎(谁来干活)和账号(花谁的额度),机器(节点)归「节点」页。每块里点圆圈选
// 这个引擎的默认账号;块头那颗「设为默认引擎」定新项目和没单独选过的后台功能由谁跑。
//
// 有哪些块、每块能加哪种账号,全部从引擎描述表推(shared/engines.ts),这里没有按引擎名写的分支。
import { useState } from 'react'
import type { Account, AccountKind } from '../../shared/account'
import { MAX_ACCOUNT_NAME_LEN, needsBaseUrl } from '../../shared/account'
import type { ModelChoice } from '../../shared/agent'
import type { ModelConfig } from '../../shared/model-config'
import type { Harness, HarnessRuntime } from '../../shared/harness'
import { ENGINES, creatableRuntimes, ownLoginName } from '../../shared/engines'
import { defaultEngine, engineAccountId, engineChoices, pickKey, runtimeOfAccount, type EnginePick } from '../../shared/engine-binding'
import { AccountCard, AccountRow, loginKind } from './account-card'
import { useEngineInstall } from './engine-install'
import { useEngineLogin, type EngineLoginCtl } from './engine-login-row'
import { Segmented } from './settings-controls'

interface Shared {
  cfg: ModelConfig
  accounts: Account[]
  harnesses: Harness[]
  onConfig: (config: ModelConfig) => void
  onAccountsChanged: () => void
  onHarnessesChanged: () => void
  liveModels: Record<string, ModelChoice[]>
  ensureLiveModels: (accountId: string) => void
  onOpenLogin: () => void
}

/**
 * 自动生成的账号 id。尾巴用随机串,不用递增数:令牌、模型缓存、项目里钉的账号都按 id 找,
 * 删了再建撞上同一个 id,新账号就接手了旧账号的那些东西。
 */
function newAccountId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
  const tail = [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${slug || 'account'}-${tail}`
}

export function EngineAccounts(
  props: Omit<Shared, 'cfg' | 'accounts' | 'harnesses'> & { cfg: ModelConfig | undefined; accounts: Account[] | null; harnesses: Harness[] | null }
): React.JSX.Element {
  const { cfg, accounts, harnesses, ...rest } = props
  if (cfg === undefined || accounts === null || harnesses === null) {
    return (
      <div className="ea-list" aria-busy="true">
        {creatableRuntimes().map((r) => (
          <div className="ea" key={r}>
            <div className="ea__head">
              <span className="ea__name">{ENGINES[r].label}</span>
            </div>
          </div>
        ))}
      </div>
    )
  }
  const orphans = accounts.filter((a) => !runtimeOfAccount(a))
  return (
    <div className="ea-list">
      {creatableRuntimes().map((r) => (
        <EngineBlock key={r} runtime={r} cfg={cfg} accounts={accounts} harnesses={harnesses} {...rest} />
      ))}
      {orphans.length > 0 && (
        <div className="ea">
          <div className="ea__head">
            <span className="ea__name">没有引擎用得了的账号</span>
          </div>
          {orphans.map((a) => (
            <AccountCard key={a.id} account={a} onChanged={rest.onAccountsChanged} liveModels={rest.liveModels} ensureLiveModels={rest.ensureLiveModels} />
          ))}
        </div>
      )}
    </div>
  )
}

function EngineBlock(props: Shared & { runtime: HarnessRuntime }): React.JSX.Element {
  const { runtime, cfg, accounts, harnesses, onConfig, onAccountsChanged, onHarnessesChanged, liveModels, ensureLiveModels, onOpenLogin } = props
  const info = ENGINES[runtime]
  const ctl = useEngineLogin(runtime)
  const { login } = ctl
  const install = useEngineInstall(runtime)
  const [form, setForm] = useState<AccountKind | null>(null)
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  /** 刚建出来的那个,一出现就展开。 */
  const [fresh, setFresh] = useState('')

  const presetId = engineAccountId(runtime, [], cfg, accounts)
  const preset: EnginePick = { runtime, ...(presetId ? { accountId: presetId } : {}) }
  const isDefault = defaultEngine(harnesses) === runtime
  const loggedIn = login?.state === 'in'
  const protocol = info.accountProtocols[0]

  const all = engineChoices(accounts, preset).filter((c) => c.runtime === runtime)
  // 没登录的官方登录不算一个能选的账号 —— 除非它正当着默认,那得看得见。
  const rows = all.filter((c) => c.accountId || loggedIn || (c.key === pickKey(preset) && all.length > 1))
  /** 官方登录已经在列表里:同一台机器上一个引擎只有一份,再加一个用的还是同一份登录和额度。 */
  const officialTaken = loggedIn || accounts.some((a) => a.kind === 'subscription' && info.accountProtocols.includes(a.protocol))
  const canAddOfficial = info.loginService !== undefined && !officialTaken

  const setDefault = async (pick: EnginePick, accountOnly: boolean, done: string): Promise<void> => {
    setBusy(true)
    setNote(null)
    try {
      const r = await window.api.model.setDefaultEngine(pick, accountOnly)
      if (r.error) return setNote({ text: r.error, bad: true })
      onConfig(r.config)
      onHarnessesChanged()
      setNote({ text: done })
    } catch (e) {
      setNote({ text: `没换成:${e instanceof Error ? e.message : String(e)}`, bad: true })
    } finally {
      setBusy(false)
    }
  }

  /** 官方登录没有账号记录时,模型名没处记 ⇒ 点「编辑」就给它建一条(还是同一份登录)。 */
  const editOwnLogin = async (): Promise<void> => {
    const name = ownLoginName(runtime)
    const r = await window.api.account.create({ id: newAccountId(info.loginService ?? runtime), name, protocol, kind: 'subscription' })
    if (!r.ok) return setNote({ text: r.error, bad: true })
    setFresh(r.account.id)
    onAccountsChanged()
  }

  const added = async (account: Account, warn: string): Promise<void> => {
    setForm(null)
    setFresh(account.id)
    // 这个引擎此刻没有能用的默认账号(官方登录没登、也没别的账号):加的第一个就是默认。
    const usable = presetId ? accounts.some((a) => a.id === presetId) : loggedIn
    if (!usable) {
      const r = await window.api.model.setDefaultEngine({ runtime, accountId: account.id }, true)
      if (r.error) warn = warn || r.error
      else onConfig(r.config)
    }
    onAccountsChanged()
    setNote(warn ? { text: warn, bad: true } : { text: `「${account.name}」加好了。${needsBaseUrl(account.protocol) ? '网关一般要写明模型名,在它展开的「各槽位模型名」里选。' : ''}` })
  }

  // 默认节点自己钉了别的账号:那台上的对话和跟随默认的后台功能用的是它钉的那个,不是这里选的。
  const node = isDefault ? harnesses.find((h) => h.isDefault) : undefined
  const nodeAccountId = node ? engineAccountId(node.runtime, [node.layer?.accountId], cfg, accounts) : ''
  const nodeOverrides = node !== undefined && node.location !== 'remote' && nodeAccountId !== presetId
  const unpinNode = async (): Promise<void> => {
    if (!node) return
    const { accountId: _drop, ...layer } = node.layer ?? {}
    const r = await window.api.harness.update(node.id, { layer: Object.keys(layer).length > 0 ? layer : null })
    setNote(r.error ? { text: r.error, bad: true } : null)
    onHarnessesChanged()
  }

  const checkBtn = (
    <button className="settings__btn" type="button" disabled={ctl.busy !== null} onClick={() => void ctl.check()}>
      {ctl.busy === 'check' ? '检测中…' : '重新检测'}
    </button>
  )
  const loginBtn = (
    <button className="settings__btn" type="button" disabled={ctl.busy !== null} onClick={() => void ctl.run()}>
      {ctl.busy === 'login' ? '登录中…' : '登录'}
    </button>
  )
  const installBtn = (
    <button className="settings__btn" type="button" disabled={install.installing} onClick={() => void install.start()}>
      {install.installing ? '装着…' : '安装'}
    </button>
  )
  const empty = rows.length === 0

  return (
    <section className="ea" aria-label={info.label} data-engine={runtime} data-login={login === null ? 'none' : (login?.state ?? 'checking')}>
      <div className="ea__head">
        <span className="ea__name">{info.label}</span>
        {empty && (
          <span className="ea__kind">
            {login === undefined ? '检测登录状态…' : login?.state === 'no-cli' ? (info.selfInstall ? '还没安装' : '没找到命令行') : login?.state === 'unknown' ? '没问出登录状态' : '还没登录'}
          </span>
        )}
        <span className="ea__sp" />
        {empty && login && login.state !== 'no-cli' && protocol && form === null && (
          <button className="ea__link" type="button" onClick={() => setForm('gateway')}>
            用 API key
          </button>
        )}
        {empty && login?.state === 'out' && loginBtn}
        {login?.state === 'no-cli' && info.selfInstall && installBtn}
        {empty && ((login?.state === 'no-cli' && !info.selfInstall) || login?.state === 'unknown') && checkBtn}
        {(!empty || isDefault) && (
          <button
            className={`ea__default ${isDefault ? 'is-on' : 'settings__btn'}`}
            type="button"
            aria-pressed={isDefault}
            disabled={busy}
            title={isDefault ? '新项目和没单独选过的后台功能用它。要换,点另一个引擎的「设为默认引擎」。' : '新项目和没单独选过的后台功能改用它;已有项目不变'}
            onClick={() => {
              if (!isDefault) void setDefault(preset, false, `新项目改用 ${info.label},没单独选过的后台功能也跟着换。已有项目不变。`)
            }}
          >
            {isDefault ? '✓ 默认引擎' : '设为默认引擎'}
          </button>
        )}
      </div>
      {login?.state === 'no-cli' && !install.note && <p className={`ea__note${info.selfInstall ? '' : ' settings__hint--bad'}`}>{login.hint}</p>}
      {install.note && <p className={`ea__note settings__hint--${install.note.bad ? 'bad' : 'accent'}`}>{install.note.text}</p>}
      {login?.state === 'unknown' && <p className="ea__note settings__hint--bad">没问出登录状态:{login.error}</p>}
      {nodeOverrides && node && (
        <p className="ea__note" data-default-node-override="">
          默认节点「{node.name}」单独选了账号「{accounts.find((a) => a.id === nodeAccountId)?.name ?? (nodeAccountId || ownLoginName(runtime))}
          」,它上面的对话和后台功能用的是那个。{' '}
          <button className="settings__btn" type="button" onClick={() => void unpinNode()}>
            改用默认账号
          </button>
        </p>
      )}
      {!empty && (
        <div role="radiogroup" aria-label={`${info.label} 的默认账号`}>
          {rows.map((c) => {
            const pick = {
              group: `ea-${runtime}`,
              checked: c.key === pickKey(preset),
              disabled: busy,
              onPick: () =>
                void setDefault(
                  { runtime, ...(c.accountId ? { accountId: c.accountId } : {}) },
                  true,
                  `${info.label} 的默认账号改成「${c.name}」。没单独选过账号的项目,新开的对话会用它。`
                )
            }
            const account = accounts.find((a) => a.id === c.accountId)
            if (account)
              return (
                <AccountCard
                  key={c.key}
                  account={account}
                  onChanged={onAccountsChanged}
                  liveModels={liveModels}
                  ensureLiveModels={ensureLiveModels}
                  pick={pick}
                  loginCtl={ctl}
                  onOpenLogin={onOpenLogin}
                  defaultOpen={fresh === account.id}
                />
              )
            return (
              <AccountRow key={c.key} name={c.name} kind={c.accountId ? '' : loginKind(login, info.loginService)} pick={pick}>
                {!c.accountId && login?.state === 'out' && loginBtn}
                {!c.accountId && protocol && (
                  <button className="ea__link" type="button" onClick={() => void editOwnLogin()}>
                    编辑
                  </button>
                )}
              </AccountRow>
            )
          })}
        </div>
      )}
      {form !== null ? (
        <AddAccountForm
          runtime={runtime}
          kind={form}
          onKind={setForm}
          officialTaken={officialTaken}
          loginCtl={ctl}
          onOpenLogin={onOpenLogin}
          onAdded={(a, warn) => void added(a, warn)}
          onAccountsChanged={onAccountsChanged}
          onClose={() => setForm(null)}
        />
      ) : (
        !empty &&
        (protocol || canAddOfficial) && (
          <div className="ea__foot">
            <button className="ea__link ea__link--add" type="button" onClick={() => setForm(canAddOfficial ? 'subscription' : 'gateway')}>
              ＋ 添加账号
            </button>
          </div>
        )
      )}
      {(note || ctl.msg) && (
        <p className={`ea__note ${note?.bad ? 'settings__hint--bad' : 'settings__hint--accent'}`} role="status">
          {note?.text ?? ctl.msg}
        </p>
      )}
    </section>
  )
}

/** 「给 <引擎> 添加账号」。从哪个引擎下面点开就是给哪个加,不用再选给谁用;id 自动生成。 */
function AddAccountForm(props: {
  runtime: HarnessRuntime
  kind: AccountKind
  onKind: (k: AccountKind) => void
  officialTaken: boolean
  loginCtl: EngineLoginCtl
  onOpenLogin: () => void
  onAdded: (a: Account, warn: string) => void
  onAccountsChanged: () => void
  onClose: () => void
}): React.JSX.Element {
  const { runtime, kind, onKind, officialTaken, loginCtl, onOpenLogin, onAdded, onAccountsChanged, onClose } = props
  const info = ENGINES[runtime]
  const protocol = info.accountProtocols[0]
  const openai = protocol === 'openai'
  /** false = 只收官方 key,没有服务地址这一格。 */
  const hasUrl = protocol !== undefined && needsBaseUrl(protocol)
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [token, setToken] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const guard = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setErr('')
    try {
      await work()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const officialLogin = (): Promise<void> =>
    guard(async () => {
      // 登录归引擎的命令行管:登上就行,不用建账号记录。
      if (loginCtl.login !== null) {
        if ((await loginCtl.run())?.state === 'in') onClose()
        return
      }
      const r = await window.api.account.create({ id: newAccountId(info.loginService ?? runtime), name: ownLoginName(runtime), protocol, kind: 'subscription' })
      if (!r.ok) return setErr(r.error)
      onAccountsChanged()
      onClose()
      onOpenLogin()
    })

  const addGateway = (): Promise<void> =>
    guard(async () => {
      const r = await window.api.account.create({ id: newAccountId(name), name: name.trim(), protocol, kind: 'gateway', ...(hasUrl ? { baseUrl: baseUrl.trim() } : {}) })
      if (!r.ok) return setErr(r.error)
      const saved = !token.trim() || (await window.api.account.setToken(r.account.id, token.trim()))
      let warn = saved ? '' : `「${r.account.name}」建好了,但${hasUrl ? '令牌' : ' API key '}没存上:本机安全存储不可用。`
      // 拉一次目录:顺带就验了 key 认不认。
      if (saved && !hasUrl) {
        const c = await window.api.account.refreshModelCatalog(r.account.id)
        if (!c.ok) warn = `「${r.account.name}」加上了,但用这个 key 问不到模型:${c.error}`
      }
      onAdded(r.account, warn)
    })

  const official = info.loginService !== undefined
  const seg = (k: AccountKind, text: string, disabled = false): React.JSX.Element => (
    <button
      type="button"
      role="radio"
      aria-checked={kind === k}
      className={`segmented__btn${kind === k ? ' is-active' : ''}`}
      disabled={disabled}
      onClick={() => onKind(k)}
    >
      {text}
    </button>
  )

  return (
    <div className="ea__form" role="group" aria-label={`给 ${info.label} 添加账号`}>
      <span className="settings__label">给 {info.label} 添加账号</span>
      <Segmented label="类型" value={kind}>
        {official && seg('subscription', `${info.loginService} 官方登录${officialTaken ? ' · 已添加' : ''}`, officialTaken)}
        {protocol && seg('gateway', hasUrl ? 'API key / 网关' : 'API key')}
      </Segmented>
      {kind === 'subscription' ? (
        <span className="settings__hint">用你的 {info.loginService} 订阅,在浏览器里授权。</span>
      ) : (
        <>
          {officialTaken && <span className="settings__hint">一台 Mac 上 {info.label} 只有一份官方登录,再加一个用的还是同一份额度,所以只能加 API key{hasUrl ? '或网关' : ''}。</span>}
          <Field label="名字" value={name} onChange={setName} placeholder={hasUrl ? '比如:办公网关' : '比如:我的 key'} maxLength={MAX_ACCOUNT_NAME_LEN} />
          {hasUrl && <Field label="服务地址" value={baseUrl} onChange={setBaseUrl} placeholder={openai ? 'https://api.openai.com/v1' : 'https://gateway.example.com'} />}
          <Field label={hasUrl ? '令牌' : 'API key'} value={token} onChange={setToken} placeholder="粘贴 key" type="password" />
          {!hasUrl && <span className="settings__hint">在 {info.loginService} 网站后台的 API keys 页建一个个人 key,粘到这里。用它跑的都算在那个账号的额度上。</span>}
          {openai && (
            <span className="settings__hint">
              OpenAI 官方 key 的地址填 <code>https://api.openai.com/v1</code>;自建网关也要带 <code>/v1</code>,而且得认 Responses 接口。
            </span>
          )}
        </>
      )}
      {err && <span className="settings__hint settings__hint--bad">{err}</span>}
      <div className="harness__actions">
        {kind === 'subscription' ? (
          <button className="settings__btn settings__btn--primary" type="button" disabled={busy || loginCtl.login?.state === 'no-cli'} onClick={() => void officialLogin()}>
            {busy ? '登录中…' : '去登录'}
          </button>
        ) : (
          <button className="settings__btn settings__btn--primary" type="button" disabled={busy || !name.trim() || (hasUrl ? !baseUrl.trim() : !token.trim())} onClick={() => void addGateway()}>
            添加
          </button>
        )}
        <button className="settings__btn" type="button" onClick={onClose}>
          取消
        </button>
      </div>
    </div>
  )
}

function Field(props: { label: string; value: string; onChange: (v: string) => void; placeholder: string; type?: string; maxLength?: number }): React.JSX.Element {
  return (
    <label className="mcp__secret">
      <span className="mcp__secret-name">{props.label}</span>
      <input
        className="settings__input mcp__secret-input"
        type={props.type ?? 'text'}
        spellCheck={false}
        autoComplete="off"
        placeholder={props.placeholder}
        maxLength={props.maxLength}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
      />
    </label>
  )
}
