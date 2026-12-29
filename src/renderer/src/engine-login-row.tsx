// 「这个引擎的官方登录登上了没有」—— 状态 + 登录动作(多引擎方案 §4.7)。
//
// 三处用:设置→模型「引擎和账号」(engine-accounts.tsx,整块共用一份状态)、没钉 API key 账号的本机节点卡,
// 执行节点卡(node-engine-panel.tsx,状态来自那台机器,只借这里的 `EngineLoginView`)。
// 本机的状态和登录都在主进程(`harness:engine-login` / `harness:engine-login-run`):登录是弹应用内终端跑
// 那个命令行自己的登录命令,凭据由它自己存,Selena 不读。
import { useCallback, useEffect, useState } from 'react'
import type { EngineLogin } from '../../shared/engine-detect'
import type { HarnessRuntime } from '../../shared/harness'
import { ENGINES } from '../../shared/engines'
import { onEngineInstalled } from './engine-install'

export interface EngineLoginCtl {
  /** `undefined` = 还没问到;`null` = 这个引擎的登录不归它的命令行管(Claude 走应用自己的登录框)。 */
  login: EngineLogin | null | undefined
  busy: 'check' | 'login' | null
  /** 上一次登录结束后主进程给的那句话。 */
  msg: string
  check: () => Promise<void>
  /** 跑一次登录,回跑完之后重新问到的状态(没跑起来 = undefined)。 */
  run: () => Promise<EngineLogin | undefined>
}

export function useEngineLogin(runtime: HarnessRuntime): EngineLoginCtl {
  const [login, setLogin] = useState<EngineLogin | null | undefined>(undefined)
  const [busy, setBusy] = useState<'check' | 'login' | null>(null)
  const [msg, setMsg] = useState('')

  const check = useCallback(async (): Promise<void> => {
    setBusy('check')
    setMsg('')
    try {
      setLogin(await window.api.harness.engineLogin(runtime))
    } catch (e) {
      setLogin({ state: 'unknown', error: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(null)
    }
  }, [runtime])

  useEffect(() => {
    void check()
  }, [check])

  // 刚装好:原来那句「还没装」过时了。
  useEffect(() => onEngineInstalled((r) => void (r === runtime && check())), [runtime, check])

  const run = useCallback(async (): Promise<EngineLogin | undefined> => {
    setBusy('login')
    setMsg('')
    try {
      const r = await window.api.harness.engineLoginRun(runtime)
      if (!r) return undefined
      setLogin(r.login)
      setMsg(r.message)
      return r.login
    } catch (e) {
      setMsg(`登录没跑起来:${e instanceof Error ? e.message : String(e)}`)
      return undefined
    } finally {
      setBusy(null)
    }
  }, [runtime])

  return { login, busy, msg, check, run }
}

/** 自己问状态的那一行(节点卡用)。 */
export function EngineLoginRow(props: { runtime: HarnessRuntime }): React.JSX.Element | null {
  return <EngineLoginView runtime={props.runtime} ctl={useEngineLogin(props.runtime)} />
}

/** `where` = 登录在哪台机器上(缺席 = 这台 Mac)。`noCheck` = 旁边已经有一颗管着同一份状态的「重新检测」。 */
export function EngineLoginView(props: { runtime: HarnessRuntime; ctl: EngineLoginCtl; where?: string; noCheck?: boolean }): React.JSX.Element | null {
  const { runtime, ctl, where, noCheck } = props
  const { login, busy, msg } = ctl
  if (login === null) return null
  const canLogin = login !== undefined && login.state !== 'no-cli'
  return (
    <>
      <div className="mcp__secret" data-engine-login={runtime} data-state={login?.state ?? 'checking'}>
        <span className="mcp__secret-name">
          {ENGINES[runtime].label} 登录{where ? `(${where})` : ''}
        </span>
        <span className="settings__hint" style={{ flex: 1 }}>
          {login === undefined ? (
            '检测中…'
          ) : login.state === 'in' ? (
            login.subscription ? (
              <>✓ 已登录 · {login.via}</>
            ) : (
              <span className="settings__hint--bad">登着的是 {login.via},不是 {ENGINES[runtime].loginService} 订阅(多半按量计费)</span>
            )
          ) : login.state === 'out' ? (
            <span className="settings__hint--bad">还没登录</span>
          ) : login.state === 'no-cli' ? (
            <span className="settings__hint--bad">{login.hint}</span>
          ) : (
            <span className="settings__hint--bad">没问出来:{login.error}</span>
          )}
        </span>
        {canLogin && (
          <button className="mcp__secret-save" type="button" disabled={busy !== null} onClick={() => void ctl.run()}>
            {busy === 'login' ? '登录中…' : login.state === 'in' ? '重新登录' : '登录'}
          </button>
        )}
        {!noCheck && (
          <button className="mcp__secret-save" type="button" disabled={busy !== null} onClick={() => void ctl.check()}>
            {busy === 'check' ? '检测中…' : '重新检测'}
          </button>
        )}
      </div>
      {msg && <span className="settings__hint settings__hint--accent">{msg}</span>}
    </>
  )
}
