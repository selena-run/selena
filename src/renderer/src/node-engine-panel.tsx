// 设置→节点:一台**执行节点(VM)上**的外部引擎 —— 装没装、登没登录、装 / 升级 / 登录(多引擎方案 P4)。
//
// 状态全由那台机器自己答(`harness:node-engine`):命令行和它的登录都在 VM 里,和这台 Mac 上的是两份,
// 问不到就把原因说出来,不拿本机的顶。画在节点卡的版本那一段;建 VM 向导的最后一步只是把人指到这里。
//
// 展开时的那一趟传 `ifLive`:只问已经连着的节点。没连着的话人按「连上并检测」才去叫它 —— 那可能要开一台 VM。
import { useCallback, useEffect, useState } from 'react'
import type { EngineLogin, NodeEngineAnswer } from '../../shared/engine-detect'
import { ENGINES } from '../../shared/engines'
import type { Harness } from '../../shared/harness'
import { EngineDetectLine } from './engine-detect-row'
import { EngineLoginView, type EngineLoginCtl } from './engine-login-row'

const POLL_MS = 2000

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** `ownLogin` = 这台节点现在用的是引擎自己的登录(false = 用着一个 key / 网关账号,令牌随对话送过去,用不到 VM 里的登录)。 */
export function NodeEnginePanel(props: { h: Harness; ownLogin: boolean }): React.JSX.Element {
  const { h, ownLogin } = props
  const { label, loginService, selfInstall } = ENGINES[h.runtime]
  const [ans, setAns] = useState<NodeEngineAnswer | undefined>(undefined)
  const [busy, setBusy] = useState<'check' | 'install' | 'login' | null>(null)
  /** 刚按下的那个动作的结果(登录收场的那句话 / 没发出去的原因)。 */
  const [msg, setMsg] = useState('')
  /** 装着的时候问进度没问到:只是这一次没问成的话不盖掉上面的状态,旁边说一声;节点断开了就不再当它还在装。 */
  const [pollWhy, setPollWhy] = useState('')
  /** 这次打开卡片之后亲眼看着装的。节点记着上一次安装的结局,不分是刚才还是几天前;只有看着装完的才报喜。 */
  const [watched, setWatched] = useState(false)

  const act = useCallback(async (what: 'check' | 'install', ask: () => Promise<NodeEngineAnswer>): Promise<void> => {
    setBusy(what)
    setMsg('')
    setPollWhy('')
    try {
      setAns(await ask())
    } catch (e) {
      setAns({ ok: false, why: `没问出来:${reason(e)}` })
    } finally {
      setBusy(null)
    }
  }, [])

  useEffect(() => {
    void act('check', () => window.api.harness.nodeEngine(h.id, true))
  }, [act, h.id])

  const status = ans?.ok ? ans.status : undefined
  const installing = status?.install?.phase === 'installing'
  if (installing && !watched) setWatched(true)

  useEffect(() => {
    if (!installing) return
    let alive = true
    const timer = setInterval(() => {
      void window.api.harness
        .nodeEngine(h.id, true)
        .catch((e: unknown): NodeEngineAnswer => ({ ok: false, why: reason(e) }))
        .then((a) => {
          if (!alive) return
          if (a.ok || a.offline) setAns(a)
          setPollWhy(a.ok ? '' : a.offline ? '节点断开了,安装可能已经中断。连上之后重新检测一次。' : `进度没问到(${a.why}),正在接着问。`)
        })
    }, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [installing, h.id])

  const check = (): Promise<void> => {
    setWatched(false)
    return act('check', () => window.api.harness.nodeEngine(h.id))
  }
  const install = (): Promise<void> => act('install', () => window.api.harness.nodeEngineInstall(h.id))
  const login = async (): Promise<EngineLogin | undefined> => {
    setBusy('login')
    setMsg('')
    try {
      const r = await window.api.harness.nodeEngineLogin(h.id)
      if (!r) return undefined
      setMsg(r.message)
      setAns((a) => (a?.ok ? { ok: true, status: { ...a.status, login: r.login } } : a))
      return r.login
    } catch (e) {
      setMsg(`登录没跑起来:${reason(e)}`)
      return undefined
    } finally {
      setBusy(null)
    }
  }

  const detect = status?.detect
  const installLabel = detect?.state === 'missing' ? '在那台机器上安装' : detect?.state === 'old' ? '升级' : selfInstall ? '重新安装' : '装最新版'
  const ctl: EngineLoginCtl = { login: status?.login, busy: busy === 'install' ? 'check' : busy, msg, check, run: login }
  const locked = busy !== null || installing

  return (
    <>
      <span className="settings__label settings__label--group harness__sec">这台 VM 上的 {label}</span>
      <EngineDetectLine runtime={h.runtime} res={detect} checking={busy === 'check'}>
        {status && (
          <button className="mcp__secret-save" type="button" disabled={locked} onClick={() => void install()}>
            {installing || busy === 'install' ? '装着…' : installLabel}
          </button>
        )}
        <button className="mcp__secret-save" type="button" disabled={busy !== null} onClick={() => void check()}>
          {busy === 'check' ? '检测中…' : ans && !ans.ok ? '连上并检测' : '重新检测'}
        </button>
      </EngineDetectLine>

      {ans && !ans.ok && <span className={`settings__hint${ans.offline ? '' : ' settings__hint--bad'}`}>{ans.why}</span>}
      {installing && <span className="settings__hint settings__hint--accent">正在那台机器上用 npm 装,几十秒到几分钟,关掉这张卡也会继续。</span>}
      {pollWhy && <span className="settings__hint settings__hint--bad">{pollWhy}</span>}
      {watched && status?.install?.phase === 'done' && (
        <span className="settings__hint settings__hint--accent">装好了 {status.install.version}。之前就在跑的 {label} 要等它闲下来退出,之后才换成这一份。</span>
      )}
      {/* 上次没装成、现在却是好的(后来在那台机器上手动装了):旧的失败不再提。 */}
      {status?.install?.phase === 'failed' && (watched || detect?.state !== 'ok') && <span className="settings__hint settings__hint--bad">没装成:{status.install.error}</span>}

      {!ownLogin ? (
        <span className="settings__hint">
          这台节点现在用的是 key / 网关账号:令牌随每段对话送过去,用不到 VM 里的 {loginService ?? label} 登录。
        </span>
      ) : (
        status &&
        status.login.state !== 'no-cli' && (
          <>
            <EngineLoginView runtime={h.runtime} ctl={ctl} where="VM 里" noCheck />
            {status.login.state !== 'in' && status.loginCommand && (
              <span className="settings__hint">
                {selfInstall ? (
                  <>点「登录」会打开一个终端,在<b>那台 VM 里</b>等着:它给一个网址,在这台 Mac 的浏览器里打开、同意登录。</>
                ) : (
                  <>
                    点「登录」会打开一个终端,在<b>那台 VM 里</b>跑 <code>{status.loginCommand.join(' ')}</code>:它给一个网址和一串代码,
                    在这台 Mac 的浏览器里打开网址、填上代码。
                  </>
                )}
                这台 Mac 上登录过不算,那台机器要自己登一次。
              </span>
            )}
          </>
        )
      )}
      {msg && (!ownLogin || !status || status.login.state === 'no-cli') && <span className="settings__hint settings__hint--accent">{msg}</span>}
    </>
  )
}
