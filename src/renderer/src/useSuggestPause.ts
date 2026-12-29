// 输入框灰字的额度闸 —— 渲染层这一半:此刻的用量过没过设置里那条线(判定在 shared/prompt-suggest-gate.ts)。
//
// 线住在主进程的 model-config(`suggestPauseAt`),设置页关掉时重读一次 —— 和 useAccountUsage 里
// pinnedModelIds 同一个节拍(settingsOpen 翻转),不另开订阅。
//
// 出口要**引用稳定**:它往 6 份 memo 过的 <Composer> 里传,用量每 45 秒换一次对象,而结论
// (哪格、几个百分点、线在哪)多数时候不变 —— 按内容做 key,内容不变就还是原来那个对象。

import { useEffect, useMemo, useState } from 'react'
import type { AccountUsage } from '../../shared/agent'
import { SUGGEST_PAUSE_DEFAULT, suggestPauseOf, type SuggestPause } from '../../shared/prompt-suggest-gate'

export function useSuggestPause(usage: AccountUsage | null, settingsOpen: boolean): SuggestPause | null {
  const [pauseAt, setPauseAt] = useState(SUGGEST_PAUSE_DEFAULT)
  useEffect(() => {
    if (settingsOpen) return
    let alive = true
    void window.api.model
      .status()
      .then((s) => {
        if (alive) setPauseAt(s.config.suggestPauseAt)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [settingsOpen])
  const p = suggestPauseOf(usage, pauseAt)
  const key = p ? `${p.window}|${p.pct}|${p.pauseAt}` : ''
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 按内容 key 记忆,p 本身每次都是新对象
  return useMemo(() => p, [key])
}
