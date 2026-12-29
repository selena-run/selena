// 「岔开问一句」面板。单独成文件是为了能挂着 jsdom 测(chat-views.tsx 太重,没有测试 import 它);
// 纯逻辑在 side-chat-model.ts,状态在 side-chat-store.ts。
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { askSide, claimSeed, setSideDraft, useSide } from './side-chat-store'

/**
 * 「岔开问一句」(CLI 的 `/btw`)—— 压在输入框上方的一小块面板,问一句跟主线无关的话:
 * 她看得见上面整段对话,但**不动工具、不进主对话、不落盘**,主回合跑着也能问(实测 0.6s 就答,
 * 不等主回合;见 e2e/labs/_side-question-probe.mjs 头注)。
 *
 * 为什么是**贴在输入框上方的面板**,不是挂在按钮上的浮层(AnchoredPopover):
 *  ① 那个壳"焦点去了别处就收",而这块的用法恰恰是"边看上面的对话边问" —— 点一下上面的
 *     时间线去翻原文,浮层就没了,里面还在答的那一问也跟着被取消;
 *  ② 那个壳只在打开那一刻量一次尺寸定位,而这里的内容是**会长的**(答案异步回来),
 *     往上开的浮层会朝下长、盖住按钮甚至出屏。
 *  in-flow 的代价是它占掉时间线底部一截高度 —— 所以封了 max-height,里面自己滚。
 *
 * 生命周期刻意做短:**关掉就清空**(还在答的那一问一并取消)。这是"顺口一问",
 * 留着历史就变成了第二条对话,而第二条对话已经有正经入口(新开一个会话)。
 * 续问时把这块里之前答上来的几轮按 SideQaTurn 带过去,模型知道"刚才你说的那个"指什么。
 *
 * ⚠️「关掉」= 人点 × / Esc,或者会话被真掐掉 —— **不是这个组件卸载**。切项目、常驻名额淘汰
 *    都会卸载它,状态因此住在 side-chat-store(按 tabId),卸载期间回来的答案也落在那儿。
 *    2026-11-23 之前是组件 state + 卸载即取消,切个项目回来面板和那一问就都没了。
 */
export function SideChat({
  tabId,
  active,
  onClose,
  renderAnswer
}: {
  tabId: string
  /** 只有当前会话那份接 Esc —— 每个会话都挂着一份输入区(见 Composer 头注)。 */
  active: boolean
  onClose: () => void
  /** 答案的 markdown 渲染 —— 由调用方给,好和时间线用同一套 remark/rehype(那套常量住在 chat-views)。 */
  renderAnswer: (text: string) => ReactNode
}) {
  const side = useSide(tabId)
  const [note, setNote] = useState<string | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const inRef = useRef<HTMLTextAreaElement | null>(null)
  const logRef = useRef<HTMLDivElement | null>(null)
  const turns = side?.turns ?? []
  const draft = side?.draft ?? ''
  const pending = turns.some((t) => t.state === 'pending')
  const seedN = side?.seed.n ?? 0

  const ask = (raw: string): boolean => {
    const why = askSide(tabId, raw)
    if (why === null) {
      setNote(null)
      return true
    }
    if (why) setNote(why)
    return false
  }

  // 带着一句进来就直接问;空着进来就把光标给这块的输入框。
  // claimSeed 在 store 里记账:StrictMode 的第二遍、切走再切回来的重挂都不会把同一句再问一遍。
  // 上一问还在路上时又 `/btw` 了一句:问不出去,就把它放进这块的输入框,别让它凭空消失。
  // ⚠️ 光标也只在**新开 / 新 seed** 那一下给:重挂(切项目回来)时抢焦点,会把人正在主输入框
  //    里打的字打断 —— 重挂不是"人刚点开了它"。
  useEffect(() => {
    const cur = side
    if (!cur || !claimSeed(tabId, cur.seed.n)) return
    if (cur.seed.q && !ask(cur.seed.q)) setSideDraft(tabId, cur.seed.q)
    inRef.current?.focus()
    // 只认 n:同一句 `/btw xxx` 连发两次也该问两次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, seedN])

  // 新的一轮进来 / 答案落地 / 重挂回来 → 滚到底。
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [side?.turns])

  // Esc / ⌃G:**只在焦点就在这块里时**收起。焦点在主输入框时那一记 Esc 照旧归原来的主人
  // (候选列表 / 让输入框失焦 / 停 agent)—— 取消链在捕获阶段,不让路的话面板一开着,
  // 主输入框里所有的 Esc 都会先被它吃掉。
  useCancelable(
    CANCEL_LEVEL.PANEL,
    () => {
      const el = boxRef.current
      if (!el || !el.contains(document.activeElement)) return false
      onClose()
      return true
    },
    active
  )

  if (!side) return null

  return (
    <div className="sidechat" ref={boxRef} role="region" aria-label="岔开问一句">
      <div className="sidechat__head">
        <span className="sidechat__title">岔开问一句</span>
        <span className="sidechat__sub">她看得见上面的对话 · 不动工具 · 不进主对话 · 关掉就清空</span>
        <button type="button" className="sidechat__x" aria-label="关掉侧问" title="关掉(Esc)" onClick={onClose}>
          ×
        </button>
      </div>
      {turns.length > 0 && (
        <div className="sidechat__log" ref={logRef}>
          {turns.map((t) => (
            <div className="sidechat__turn" key={t.id}>
              <p className="sidechat__q">{t.question}</p>
              {t.state === 'pending' ? (
                <p className="sidechat__wait">
                  在想…
                  <button type="button" className="sidechat__cancel" onClick={() => void window.api.agent.sideCancel(tabId, t.id)}>
                    取消
                  </button>
                </p>
              ) : t.state === 'done' ? (
                <div className={`sidechat__a md${t.synthetic ? ' is-synthetic' : ''}`}>
                  {t.synthetic && <p className="sidechat__meta">这句不是模型答的,是 Claude Code 垫的一句 —— 不会带进续问。</p>}
                  {renderAnswer(t.text ?? '')}
                </div>
              ) : t.state === 'empty' ? (
                <p className="sidechat__meta">这一问没有拿到回答(SDK 返回了空)。</p>
              ) : t.state === 'cancelled' ? (
                <p className="sidechat__meta">已取消。</p>
              ) : (
                <p className="sidechat__err">{t.error}</p>
              )}
            </div>
          ))}
        </div>
      )}
      {note && <p className="sidechat__err sidechat__note">{note}</p>}
      <textarea
        ref={inRef}
        className="sidechat__input"
        rows={1}
        value={draft}
        placeholder={pending ? '等这一问答完再接着问…' : turns.length ? '接着问(回车发送)' : '问点跟手上这件事不相干的(回车发送)'}
        onChange={(e) => setSideDraft(tabId, e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
          e.preventDefault()
          if (ask(draft)) setSideDraft(tabId, '')
        }}
      />
    </div>
  )
}
