// 关掉一条还在办事的对话之后那条撤销浮条(机制见 close-grace.ts)。
//
// 从 App.tsx 拆出来只为一件事:倒计时要**自己的**挂载时刻和每秒一跳的 state,塞在 App 里
// 会让整个 App 每秒重渲一次。

import { useEffect, useState } from 'react'
import { CLOSE_GRACE_MS } from './close-grace'

export type CloseUndo = {
  tabId: string
  pid: string
  text: string
  x: number
  y: number
  /** 关掉那一刻(Date.now())。倒计时的唯一起点 —— 秒数和细条都从它算,不从挂载时刻算。 */
  at: number
}

/** 还剩几秒,向上取整、最少 1(到 0 的那一刻浮条已经跟着落刀一起没了,"0 秒"永远不该被看见)。 */
export function graceSecondsLeft(at: number, now: number): number {
  return Math.max(1, Math.ceil((at + CLOSE_GRACE_MS - now) / 1000))
}

export function CloseGraceToast({ undo, kbd, onUndo }: { undo: CloseUndo; kbd: string; onUndo: () => void }) {
  const [now, setNow] = useState(Date.now)
  // ⚠️ 细条的进度**在挂载那一刻钉死**,之后不再随渲染重算。切到别的项目再切回来,这个组件
  //    是重挂的(App 那边按 pid 判断画不画)—— 不补这一截,细条会从满格重新走一遍,
  //    报出一个比实际多的剩余时间(会低报/高报的读数比没有更坏)。用负的 animation-delay
  //    把已经过去的那段直接跳过。只算一次是因为:运行中的动画改 delay 会当场跳时间轴。
  const [elapsedAtMount] = useState(() => Math.min(CLOSE_GRACE_MS, Math.max(0, Date.now() - undo.at)))

  useEffect(() => {
    // 250ms 而不是 1000ms:对齐不到整秒边界,1s 一跳会让数字最多晚将近一秒才变。
    const id = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(id)
  }, [])

  const secs = graceSecondsLeft(undo.at, now)
  return (
    <div
      className="tabundo"
      role="status"
      style={{
        left: `${undo.x}px`,
        top: `${undo.y + 6}px`,
        // 两条动画:淡入不延迟,淡出的起点 = 宽限期减掉淡出本身那一档,这样它的最后
        // 一帧和落刀是同一时刻。数字只此一份(CLOSE_GRACE_MS),别在 CSS 里再写一遍。
        animationDelay: `0s, calc(${CLOSE_GRACE_MS}ms - var(--dur-2))`
      }}
    >
      <span className="tabundo__text">{undo.text}</span>
      <button
        className="tabundo__btn"
        type="button"
        onClick={onUndo}
        aria-label={`撤销(还剩 ${secs} 秒)`}
      >
        撤销 <span className="tabundo__sec">{secs}s</span>
      </button>
      <kbd className="tabundo__kbd">{kbd}</kbd>
      {/* 时长走内联,理由同上面那条淡出 delay:单一真相在 close-grace.ts。 */}
      <span
        className="tabundo__bar"
        aria-hidden="true"
        style={{ animationDuration: `${CLOSE_GRACE_MS}ms`, animationDelay: `-${elapsedAtMount}ms` }}
      />
    </div>
  )
}
