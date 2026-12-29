// 撞 5 小时额度后「停着等、到点自动续跑」的那条倒计时(main/limit-resume.ts 是真值)。
// 压在输入框上方,和 ReviewBasketBar 同一副安静的骨架:这不是"有件事卡着你要处理",只是告诉你
// 它在等、什么时候会自己接着做 —— 你不管它也行。
//
// 两颗按钮都只发请求,不本地先改:状态以主进程回来的 `auto-resume` 事件为准(手机那头发了话
// 也会让它作废,本地先改的话两块屏会对不上)。

import { useEffect, useState, type ReactElement } from 'react'
import { describeFireAt } from '../../shared/limit-resume'

/** 倒计时按分钟显示,半分钟刷一次就够准,不值得每秒重渲。 */
const TICK_MS = 30_000

export function AutoResumeBar({ tabId, at }: { tabId: string; at: number }): ReactElement {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(t)
  }, [at])
  const due = at <= now
  return (
    <div className="resumebar" role="status" aria-label="等额度恢复后自动继续">
      <span className="resumebar__dot" aria-hidden="true" />
      <span className="resumebar__text">
        5 小时额度用完了 · {due ? '马上' : describeFireAt(at, now)}自动继续
      </span>
      <button
        type="button"
        className="rvbtn"
        title="不等了,现在就发一句「继续」。额度还没恢复的话会再撞一次,然后接着等。"
        onClick={() => void window.api.agent.autoResumeNow(tabId)}
      >
        现在继续
      </button>
      <button type="button" className="rvbtn" title="不自动续跑了,之后要接着做就自己发一句" onClick={() => void window.api.agent.autoResumeCancel(tabId)}>
        取消
      </button>
    </div>
  )
}
