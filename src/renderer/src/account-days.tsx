// 用量详情里「整个账号每天的 token」那一格 —— 引擎自己报的(今天是 Codex 的 account/usage/read)。
// 单独一个文件:它和 usage-view.tsx 里那些从会话日志算出来的图不是一个数据源,范围也不一样。

import { useEffect, useState } from 'react'
import type { EngineUsageDay } from '../../shared/agent'
import { fmtTokens } from '../../shared/usage-detail'

/** 引擎账号按天的 token 画多少天。 */
const ACCOUNT_DAYS = 14
const ACCOUNT_DAYS_HEIGHT = 48

const ymd = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/** 最近 `span` 天,一天一格;回包里没有的日子 `tokens: null`(没用过和还没统计出来长得一样,不替它写 0)。 */
export function dailyCells(days: readonly EngineUsageDay[], now: Date, span: number = ACCOUNT_DAYS): Array<{ date: string; tokens: number | null }> {
  const by = new Map(days.map((d) => [d.date, d.tokens]))
  return Array.from({ length: span }, (_, i) => {
    const date = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (span - 1 - i)))
    return { date, tokens: by.get(date) ?? null }
  })
}

/** 引擎账号按天的 token:`'pending'` 还在问;`null` 问过了、没有(API key 登录 / 读不到)。 */
export type AccountDays = readonly EngineUsageDay[] | 'pending' | null

/** 画不画得出来:14 天里一条都没有就不画。 */
export const hasAccountDays = (days: AccountDays, now: Date): boolean =>
  days === 'pending' || (days !== null && dailyCells(days, now).some((c) => c.tokens))

/**
 * 整个账号每天的 token(引擎自己报的)。和旁边从会话日志算的不是一个范围 —— 账号在别的机器、别的客户端上
 * 用掉的也在里面,所以标题上写明「整个账号」。单一序列、不设图例;数字在悬停提示里。
 */
export function AccountDayColumns({ days, now }: { days: Exclude<AccountDays, null>; now: Date }): React.JSX.Element {
  const cells = dailyCells(days === 'pending' ? [] : days, now)
  const max = Math.max(1, ...cells.map((c) => c.tokens ?? 0))
  const today = cells[cells.length - 1]
  return (
    <>
      <div className="uzd__h">
        <span>每天</span>
        <span className="uzd__h-rng">
          整个账号 · 近 {cells.length} 天{days !== 'pending' && ` ${fmtTokens(cells.reduce((a, c) => a + (c.tokens ?? 0), 0))} token`}
        </span>
      </div>
      <div className="usage__daily">
        <div className="uzd__cols" style={{ height: ACCOUNT_DAYS_HEIGHT }}>
          {cells.map((c) => {
            const text =
              days === 'pending' ? '读取中' : c.tokens !== null ? `${fmtTokens(c.tokens)} token` : c === today ? '还没统计出来' : '没有记录'
            return (
              <div
                key={c.date}
                className={`uzd__col${c.tokens ? '' : ' is-zero'}`}
                style={{ height: c.tokens ? Math.max(3, Math.round((c.tokens / max) * ACCOUNT_DAYS_HEIGHT)) : 3 }}
                role="img"
                aria-label={`${c.date} ${text}`}
              >
                {c.tokens ? <i className="uzd__col-seg usage__daily-bar" /> : null}
                <span className="uzd__tip">
                  {c.date.slice(5)} · {text}
                </span>
              </div>
            )
          })}
        </div>
        <div className="usage__daily-axis">
          <span>{cells[0].date.slice(5)}</span>
          <span>{days !== 'pending' && today.tokens === null ? '今天(还没统计出来)' : '今天'}</span>
        </div>
      </div>
    </>
  )
}

/** 整个账号按天的 token。面板展开到「详情」才问;不报这个的引擎(没给项目)恒为 null。 */
export function useAccountDays(projectId: string | undefined, enabled: boolean): AccountDays {
  const [got, setGot] = useState<{ projectId: string; days: AccountDays } | null>(null)
  useEffect(() => {
    if (!enabled || !projectId) return
    let alive = true
    const put = (days: AccountDays): void => {
      if (alive) setGot({ projectId, days })
    }
    window.api.agent
      .getEngineDailyUsage(projectId)
      .then(put)
      .catch(() => put(null))
    return () => {
      alive = false
    }
  }, [projectId, enabled])
  if (!projectId) return null
  return got?.projectId === projectId ? got.days : 'pending'
}
