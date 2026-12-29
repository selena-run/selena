// 右侧标签里的插件面板:取卡、重试、插件停了怎么说(方案 设计文档 §3.4)。
// 卡怎么画归 integrations.tsx;看不见时不取卡,只等主进程记着「有新内容」。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { IntegDialog } from '../../shared/integrations'
import type { PluginInfo, PluginPanelAt, PluginPanelView, PluginsSnapshot } from '../../shared/plugins'
import { claimInPlace, IntegDialogView, usePoll } from './integrations'
import { dialogIdent } from './integ-values'
import { PanelLive } from './log-block'

/** 取卡失败之后隔多久再试;一直失败就停在最后一档,不放弃。 */
const RETRY_S = [1, 2, 5, 10, 30]

interface Failed {
  error: string
  /** 下一次重试的时刻(毫秒)。 */
  at: number
}

function usePanelCard(at: PluginPanelAt, visible: boolean): { card: IntegDialog | null; failed: Failed | null; shown: boolean; get: () => void } {
  const { plugin, panel, projectId } = at
  const [card, setCard] = useState<IntegDialog | null>(null)
  const [failed, setFailed] = useState<Failed | null>(null)
  const [shown, setShown] = useState(false)
  const getRef = useRef<() => void>(() => {})
  /** 每换一次卡加一。取卡途中动作先回来了,取到的那张就是旧的。 */
  const seq = useRef(0)

  useEffect(() => {
    if (!visible) return
    const me: PluginPanelAt = { plugin, panel, projectId }
    const api = window.api.plugins
    let gone = false
    let busy = false
    let again = false
    let fails = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const get = async (): Promise<void> => {
      if (gone) return
      if (busy) {
        again = true
        return
      }
      if (timer) clearTimeout(timer)
      timer = null
      busy = true
      const n = seq.current
      const r = await api.panelRender(me).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }))
      busy = false
      if (gone) return
      if (r.ok) {
        fails = 0
        setFailed(null)
        if (seq.current === n) setCard(r.card)
        else again = true
      } else {
        const s = RETRY_S[Math.min(fails++, RETRY_S.length - 1)]
        setFailed({ error: r.error, at: Date.now() + s * 1000 })
        timer = setTimeout(() => void get(), s * 1000)
      }
      // 失败了不用管 again:反正会重试。
      const more = again && r.ok
      again = false
      if (more) void get()
    }
    getRef.current = () => void get()
    const off = api.onPanelDirty((a) => {
      if (a.plugin === plugin && a.panel === panel && a.projectId === projectId) void get()
    })
    api.panelVisible(me, true).then(
      (s) => {
        if (gone) return
        if (s.card) setCard(s.card)
        setShown(true)
        if (s.stale || !s.card) void get()
      },
      (e: unknown) => {
        if (!gone) setFailed({ error: e instanceof Error ? e.message : String(e), at: 0 })
      }
    )
    return () => {
      gone = true
      off()
      if (timer) clearTimeout(timer)
      getRef.current = () => {}
      setShown(false)
      void api.panelVisible(me, false).catch(() => {})
    }
  }, [plugin, panel, projectId, visible])

  // 面板上点了按钮、回来的还是这张卡:原地换。
  useEffect(
    () =>
      card
        ? claimInPlace(dialogIdent(card), (d) => {
            seq.current++
            setCard(d)
          })
        : undefined,
    [card]
  )
  const get = useCallback(() => getRef.current(), [])
  usePoll(visible ? card : null, get)
  return { card, failed, shown, get }
}

/** 还剩几秒重试。到点了由取卡那边自己发。 */
function Countdown({ at }: { at: number }): React.JSX.Element {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 500)
    return () => clearInterval(t)
  }, [])
  const s = Math.ceil((at - Date.now()) / 1000)
  return <>{s > 0 ? `${s} 秒后重试` : '正在重试'}</>
}

/** 插件没在跑:停用了、起不来,还是在重启。 */
export function whyDown(s: PluginsSnapshot | null, id: string): string {
  if (!s) return '插件没在运行'
  if (s.host.state === 'safe-mode') return '插件系统这次没有加载'
  const p: PluginInfo | undefined = s.plugins.find((x) => x.id === id && !x.shadowed)
  if (!p) return '插件已经卸载了'
  if (!p.enabled) return '插件已停用'
  if (p.state === 'failed') return `插件没起来:${p.problem?.message ?? '原因不明'}`
  if (p.state === 'active') return '插件现在没有这个面板'
  return '插件正在重启…'
}

function Down({ id }: { id: string }): React.JSX.Element {
  const [s, setS] = useState<PluginsSnapshot | null>(null)
  useEffect(() => {
    let gone = false
    const load = (): void => {
      window.api.plugins.list().then(
        (v) => {
          if (!gone) setS(v)
        },
        () => {}
      )
    }
    load()
    const off = window.api.plugins.onChanged(load)
    return () => {
      gone = true
      off()
    }
  }, [])
  return (
    <p className="integ-note integ-tone--warn" role="status">
      {whyDown(s, id)}
    </p>
  )
}

export function PluginPanelPane({ at, view, visible }: { at: PluginPanelAt; view: PluginPanelView | undefined; visible: boolean }): React.JSX.Element {
  const { card, failed, shown, get } = usePanelCard(at, visible)
  const live = view?.live === true
  return (
    <div className="plugin-panel">
      {!live && <Down id={at.plugin} />}
      {live && failed && (
        <div className="plugin-panel__bar integ-note integ-tone--bad" role="status">
          <span className="plugin-panel__why">
            {card ? '刷新失败' : '没取到内容'}:{failed.error}
            {failed.at > 0 && (
              <>
                {' · '}
                <Countdown at={failed.at} />
              </>
            )}
          </span>
          <button type="button" className="btn btn--sm btn--ghost" onClick={get}>
            现在重试
          </button>
        </div>
      )}
      {card ? (
        // 插件没在跑时留着最后那张给人看,但上面的按钮点了也没人接。
        <div className="plugin-panel__card" inert={!live}>
          <PanelLive value={shown}>
            <IntegDialogView dialog={card} framed={false} />
          </PanelLive>
        </div>
      ) : (
        live && !failed && <p className="integ-note integ-tone--muted">读取中…</p>
      )}
    </div>
  )
}
