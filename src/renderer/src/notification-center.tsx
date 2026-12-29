// 🔔 通知中心 —— 从 settings.tsx 搬出来(P2-1 之后的 P2-2,2026-09-05)。
// 纯移动,没有改行为。App.tsx 的 import 路径已经从 `./settings` 改成 `./notification-center`。
// 翻屏(emacs-scroll)要读改绑表,会带上 ui-shared,它加载期读 window.api.platform。
//
// 键盘:光标就是焦点,落在一行一行的通知上。它和设置那族模态不同,有自己的一层(`notif`)——
// 单键(d / u 和从 list 继承的 n p g G ⏎ q ?)登记在 renderer/emacs/bare-keys.ts。

import type React from 'react'
import { useEffect, useRef } from 'react'
import { CANCEL_LEVEL } from './cancel-stack'
import { message } from './echo'
import { useEmacsPaging } from './emacs-scroll'
import { useFloater } from './floater'
import { focusHomeless } from './focus-return'
import { listNavKey, moveRowCursor, type ListNav } from './list-nav'
import { isPending, keysOf, markSeen } from './notices'
import { takeArg } from './prefix-arg'
import { fmtWhen } from './settings-shared'
import { useKeymap } from './use-keymap'
import type { AppNotification } from '../../shared/store'

/**
 * 🔔 Notification center — the titlebar bell. Task completion, preview errors, server
 * status etc. collect here.
 *
 * 打开它 = 「我看过了」,但**不等于「我办完了」**:还挂在秘书「需要你关注」里的那几条
 * (`liveSrc` 命中)保持未读、角标继续亮着,并在这里标一个「待处理」。剩下的记账类一打开就清掉。
 * 判据全在 notices.ts(`markSeen` / `isPending`),这里只负责显示。
 */
export function NotificationCenter({
  notices,
  onNotices,
  onAck,
  onDismissBanner,
  liveSrc,
  leaving,
  onClose
}: {
  notices: AppNotification[]
  onNotices: (n: AppNotification[]) => void
  /**
   * 「这件事我回应了」(轴 B:事件状态)—— 标 acked + 撤它的系统横幅 + 秘书那条降级灰态。
   * 一次调用管三个出口,所以这里只管调,不在这儿分别做那三件事(useButler 的 `ackNotice`)。
   */
  onAck: (key: string) => void
  /**
   * 「把这件事的系统横幅撤掉」,**不改事件状态**。
   *
   * 删除专用。为什么删除也要撤:🔔 里连记录都没了,系统通知中心还留着一张横幅就是个
   * **孤儿** —— 点它会跳向一条已经不存在的通知。但删除不该动事件状态:你删掉一条
   * 「会议要开始了」的记录,会议并不会因此不开,秘书「需要你关注」里那一项照常挂着。
   */
  onDismissBanner: (key: string) => void
  /** 秘书「需要你关注」里当前仍然成立的条目 id(见 useButler 的 liveAttentionSrc)。 */
  liveSrc: ReadonlySet<string>
  /** 正在演退场(App 的 useLeave 给)—— 见 styles.css「退场」那一段。 */
  leaving?: boolean
  onClose: () => void
}) {
  const fl = useFloater({
    id: 'notif',
    open: !leaving,
    layer: { kind: 'region', layer: 'notif' },
    cancel: { level: CANCEL_LEVEL.OVERLAY, run: () => (onClose(), true) }
  })
  const bodyRef = useRef<HTMLDivElement>(null)
  useEmacsPaging(bodyRef, !leaving)

  const rowsOf = (): HTMLElement[] => [...(bodyRef.current?.querySelectorAll<HTMLElement>('.butler__notice') ?? [])]
  /** 光标此刻在第几条上(焦点在那一行的 × 上也算)。都不在是 -1。 */
  const rowAt = (): number => rowsOf().findIndex((r) => r.contains(document.activeElement))
  /**
   * 下一次列表画完之后,光标该落到第几条。打开时是第一条;删掉 / 放回一条之后是那个位置。
   * null = 别动它,除非焦点没了着落(全部清空那颗按钮按完自己就灰了)。
   */
  const seat = useRef<number | null>(0)
  useEffect(() => {
    if (leaving) {
      seat.current = 0 // 收起的动画还没演完又打开:这块不会重新挂载,当成刚打开
      return
    }
    if (seat.current === null && !focusHomeless()) return
    const rows = rowsOf()
    const to = rows[Math.min(seat.current ?? 0, rows.length - 1)] ?? fl.rootRef.current
    seat.current = null
    to?.focus()
  }, [fl.rootRef, leaving, notices])

  const move = (nav: Exclude<ListNav, null>, n: number): void => {
    const rows = rowsOf()
    if (rows.length === 0) return message('暂无通知')
    rows[moveRowCursor(rowAt(), -1, nav, rows.length, n)]?.focus()
  }
  /** 刚删的那一条和它原来的位置。只记一条,收起这块面板就忘掉。 */
  const deleted = useRef<{ notice: AppNotification; at: number } | null>(null)
  const remove = (n: AppNotification): void => {
    const at = notices.indexOf(n)
    const rest = notices.filter((x) => x.id !== n.id)
    // 只在这件事**一条记录都不剩**时才撤横幅:同一个 key 还有别的行挂着,
    // 横幅就还有落点,不算孤儿。(通常合并成一行了,这里是保险。)
    if (n.key && !rest.some((x) => x.key === n.key)) onDismissBanner(n.key)
    deleted.current = { notice: n, at }
    seat.current = at
    onNotices(rest)
    message('删掉了一条通知,按 u 放回来')
  }
  const keymap = useKeymap(
    'notif',
    {
      'next-row': (n) => move('next', n),
      'prev-row': (n) => move('prev', n),
      'first-row': () => move('prev', Infinity),
      'last-row': () => move('next', Infinity),
      'open-row': () => {
        if (document.activeElement instanceof HTMLButtonElement) return false // 那一记是在按按钮
        const n = notices[rowAt()]
        if (!n) return message('先走到一条通知上(n / p)')
        if (n.key && !n.acked) onAck(n.key)
        else message(n.acked ? '这条已经确认过了' : '这条只是个记录,不用确认')
      },
      'delete-item': () => {
        const n = notices[rowAt()]
        if (n) remove(n)
        else message('先走到一条通知上(n / p)')
      },
      'undelete-item': () => {
        const back = deleted.current
        if (!back) return message('没有刚删掉的通知')
        deleted.current = null
        seat.current = back.at
        onNotices([...notices.slice(0, back.at), back.notice, ...notices.slice(back.at)])
        message('放回来了')
      },
      'quit-panel': onClose
    },
    !leaving
  )
  // 挂载时清一次"看过了"。刻意只跑一次:面板开着时若秘书又推来一条,不该被这一下悄悄标掉。
  useEffect(() => {
    const seen = markSeen(notices, liveSrc)
    if (seen !== notices) onNotices(seen)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div
      ref={fl.rootRef}
      {...fl.anchorProps}
      className={`perm-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="通知"
      tabIndex={-1}
      // 一条通知都没有时焦点落在这个壳上。它铺满整窗,那道「键盘在这块里」的内描边会描到窗口边上。
      style={{ outline: 'none', boxShadow: 'none' }}
      onClick={onClose}
      onKeyDown={(e) => {
        keymap.onKeyDown(e)
        if (e.defaultPrevented) return
        const nav = listNavKey(e.nativeEvent) // ⌃N / ⌃P
        if (!nav) return
        e.preventDefault()
        move(nav, takeArg())
      }}
    >
      <div className="settings butler" onClick={(e) => e.stopPropagation()}>
        <div className="settings__head">
          <span className="settings__title">通知</span>
          {/* 「全部清空」贴在标题行里,不再单独占一行 —— 那一行只有一个右对齐的按钮,
              等于在标题和第一条通知之间硬塞进一整条空白带(用户指出过)。 */}
          <div className="settings__head-actions">
            <button
              className="pane__header-btn"
              type="button"
              disabled={notices.length === 0}
              onClick={() => {
                // 清空之后一条记录都不剩了,系统通知中心里那几张横幅逐个撤掉 ——
                // 否则点它们会跳向已经不存在的通知。不动事件状态(不 ack),同删除。
                for (const k of keysOf(notices)) onDismissBanner(k)
                onNotices([])
              }}
            >
              全部清空
            </button>
            <button className="settings__x" type="button" aria-label="关闭" onClick={onClose}>
              ×
            </button>
          </div>
        </div>
        <div className="settings__body butler__solo" ref={bodyRef}>
          <div className="settings__field">
            <ul className="butler__list butler__list--notices">
              {notices.map((n) => {
                // 有 `key` 才点得动:ack 的单位是**事件**,没有事件身份就无从"标到别处去"。
                // 老存档里的通知(升级前记下的)没有 key —— 它们退化成只有删除 ×,不假装能 ack。
                const canAck = !!n.key && !n.acked
                return (
                <li
                  key={n.id}
                  className={`butler__notice${canAck ? ' butler__notice--actionable' : ''}${n.acked ? ' is-acked' : ''}`}
                  // 整行可点 = 「这件事我回应了」。⚠️ 这不等于"办完了"(见 store.ts 的 `acked`):
                  // 它只把这条从角标里扣掉、把同一件事在别处的出口一起标上,记录留着可回溯。
                  {...(canAck
                    ? {
                        role: 'button' as const,
                        tabIndex: 0,
                        onClick: () => onAck(n.key as string),
                        // ⏎ 是这块面板的单键(`open-row`),这里只补按钮该有的空格。
                        onKeyDown: (e: React.KeyboardEvent) => {
                          if (e.key !== ' ' || e.target !== e.currentTarget) return
                          e.preventDefault()
                          onAck(n.key as string)
                        }
                      }
                    : { tabIndex: -1 })}
                >
                  <div className="butler__notice-row">
                    <span className="butler__notice-title">
                      {n.title}
                      {/* 同题合并的条数(addNotice)—— 一条「预览出错 ×3」胜过三条一模一样的。 */}
                      {(n.count ?? 1) > 1 && <span className="butler__notice-count"> ×{n.count}</span>}
                      {/* 这条还占着角标 —— 不标出来的话,"我明明看过了角标怎么还亮着"会像个 bug。 */}
                      {isPending(n, liveSrc) && <span className="butler__notice-pending">待处理</span>}
                    </span>
                    <span className="butler__when">{fmtWhen(n.ts, Date.now())}</span>
                    <button
                      className="butler__del"
                      type="button"
                      aria-label="删除"
                      onClick={(e) => {
                        // ⚠️ 整行现在是 ack 按钮,删除在它里面 —— 不掐掉冒泡的话按一次删除会
                        //    先 ack 一遍(而删除**刻意不算 ack**,两条轴的分开见 §2.3)。
                        e.stopPropagation()
                        remove(n)
                      }}
                    >
                      ×
                    </button>
                  </div>
                  {n.body && <span className="butler__notice-body">{n.body}</span>}
                </li>
                )
              })}
              {notices.length === 0 && <li className="mcp__empty empty-state">暂无通知。</li>}
            </ul>
          </div>
        </div>
      </div>
    </div>
  )
}
