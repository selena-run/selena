// 标题栏那颗用量条和点开的面板。**所有引擎共用这一个**:当前项目用哪个引擎,App 就喂哪个引擎的账号数据
// (Claude Code 走 useAccountUsage,Codex 走 useEngineUsage),长相和展开后的内容完全一样。

import { memo, useEffect, useState } from 'react'
import type { Account } from '../../shared/account'
import type { AccountUsage, UsageWindow } from '../../shared/agent'
import {
  formatReset,
  pickUsageLegs,
  resetPrecision,
  tightestLeg,
  usageDetailPct,
  usageHint,
  usageLegShortLabel,
  usagePillPct
} from '../../shared/usage'
import type { UsageSource } from '../../shared/usage-detail'
import type { WeekTrend } from '../../shared/usage-trend'
import { useAccountDays } from './account-days'
import { IconZap } from './glyphs'
import { useDismiss } from './use-dismiss'
import { UsageDetailBody, useUsageDetail, UsageWeekTrend } from './usage-view'

/** 标题栏的账号用量 pill:**一格**,显示两个限流窗里更紧张的那一个,点开是全部窗口的明细
 *  (含每个模型的周额度),对齐 Claude Code 的 /usage。
 *
 *  ⚠️ 2026-08-11 从"两格并排"改成"合并成一格",别改回去。两格的问题不是占地方,是**读不懂**:
 *     它们是两根差不多的小条 + 两个无量纲的百分比,而"左边那个是 5 小时"这件事屏幕上一个字
 *     都没写(usage.ts 的注释自己承认过)。而这颗 pill 要回答的问题只有一个 ——「我今天还能干
 *     多少活」—— 那个答案取决于**先撞上的那道墙**。所以外面只留那道墙 + 一个写明是哪个窗口的
 *     小标签,明细在下拉里(那儿本来就有两行,带 `w.label`)。顺带省下约 50px。
 *     代价说明白:损失"一眼同时看到两窗"。评估过的备选是"两格都留、各加 10px 前缀",已弃 ——
 *     多花约 40px 宽度,和顶栏收紧对冲,等于把省下来的空间又填回去。
 *  ⚠️「谁更紧张」的判断在 `shared/usage.ts` 的 `tightestLeg`,不在这里:手机端形态不同(可以两格
 *     都画),但那个判断必须只有一处答案,否则两块屏会对同一个账号说出不同的"哪个先满"。
 *  服务端只发它认的窗口(见 normalizeUsage 的注释):某些订阅根本不返回 seven_day,那时
 *  `legs` 自然只有一格,这里的逻辑不变。 */
// memo:标题栏这颗药丸自己的状态(open/showDetail)不受影响——memo 只挡"父组件重渲染但
// 这几个 prop 没变"的那些帧。App 每 16ms 一次的流式提交并不会改 usage/pinnedModelIds/
// account,`onFullReport` 是 App 里的稳定引用。
export const UsagePill = memo(function UsagePill({
  engine,
  source,
  usage,
  weekTrend,
  pinnedModelIds,
  account,
  dailyProjectId,
  onFullReport
}: {
  /** 引擎的显示名 —— 标题、tooltip 都写它,一眼看得出这是谁的额度。 */
  engine: string
  /** 「详情」读哪个引擎的会话日志。 */
  source: UsageSource
  /** 这个引擎的账号的限额窗口。 */
  usage: AccountUsage | null
  /** 本周期「7 天」的采样记录 —— 详情顶部那张趋势图(shared/usage-trend.ts)。 */
  weekTrend: WeekTrend | null
  /** §10 第 3 条:订阅账号 `models` 表里配过的那些模型 id——喂给 pickUsageLegs 当额外候选墙;`'all'` = 所有窗口都算。 */
  pinnedModelIds: string[] | 'all'
  /**
   * 主对话此刻实际烧谁的额度(`useResolvedMainAccount` 的结果)。只用来判断 `kind`——
   * `kind:'gateway'` 时这颗 pill 整个换一套皮:`usage` 参数是**订阅账号**的限额窗口
   * (Claude Code 见 agent.ts 的 probeUsage),和网关账号毫无关系,切多少次账号它都不变;
   * 网关账号真正的花费在 `account.usage`(`kind:'gateway'`,网关的 spent/limit,
   * account-ipc.ts 的 fetchGatewayUsage)。两条数据源**不能互相顶替**——2026-09-04 排查记录:
   * 切到网关账号后顶栏一直显示订阅号的百分比,就是因为这里从来没读过 account.kind。
   */
  account: Account | null
  /** 引擎能报整个账号每天的量(caps.engineUsage)时,按这个项目去问。 */
  dailyProjectId?: string
  onFullReport: () => void
}) {
  const [open, setOpen] = useState(false)
  // 详情是**另一个数据源**(扫本机会话日志),而且首次要读几百 MB —— 所以只有真的点开才去拉,
  // 不能跟着 pill 一起加载。收起面板不清空:同一次开合里反复开关不该反复扫盘。
  const [showDetail, setShowDetail] = useState(false)
  const { data: detail, loading: detailLoading } = useUsageDetail(source, open && showDetail)
  const accountDays = useAccountDays(dailyProjectId, open && showDetail)
  // `true` = 这颗下拉会展开进右侧预览区,原生 WebContentsView 得先让位(见 usePreviewPopover)。
  const dismissRef = useDismiss<HTMLDivElement>(open, () => setOpen(false), true)
  // 挑哪几格 + tooltip 文案都在 usage.ts(纯函数,那儿有退化路径的测试)。
  // ⚠️ 两个分支都要走到这儿之后才能 return——hooks 已经在上面全部无条件调用完,不能因为
  // `account.kind` 提前分岔(那会在同一处随账号切换违反 hooks 顺序)。
  const legs = pickUsageLegs(usage, pinnedModelIds)
  const gatewaySnap = account?.kind === 'gateway' && account.usage?.kind === 'gateway' ? account.usage : null
  const hasContent = account?.kind === 'gateway' ? !!gatewaySnap : legs.length > 0
  // 占位:冷启动 / 刚切账号到第一次用量数据落地前那一下,先前这里直接 return null——这颗
  // 药丸在标题栏右簇里排在「四块面板开关」分组线（.titlebar__grp::before）前面，数据一到
  // 它凭空冒出来，后面那一串（含那条分组线）跟着整体挪位，读成"竖线会偏，偶发的"
  // （用户 2026-09-16 报告）。等 1.5s 还是没数据就认了"这个账号本来就没用量可看"，撤掉占位
  // 回到老规矩——不能永久占着，那样没用量的账号会在标题栏上白留一块空。
  const [settled, setSettled] = useState(hasContent)
  useEffect(() => {
    if (hasContent) {
      setSettled(true)
      return
    }
    setSettled(false)
    const t = setTimeout(() => setSettled(true), 1500)
    return () => clearTimeout(t)
  }, [hasContent, account?.id])
  const placeholder = (
    <span className="usage__pill usage__pill--ph" aria-hidden="true">
      <span className="usage__pill-ico">
        <IconZap />
      </span>
      <span className="usage__pill-skel" />
    </span>
  )

  if (account?.kind === 'gateway') {
    const snap = gatewaySnap
    // 没数据 = 还没刷过一次(冷启动 / 刚切过去)——和订阅分支一样,查不到就不画,不编数字。
    if (!snap) return settled ? null : placeholder
    const pct = snap.limit != null ? Math.round(Math.min(100, (snap.spent / snap.limit) * 100)) : null
    const hint = `网关本月已花 $${snap.spent.toFixed(2)}${snap.limit != null ? ` / $${snap.limit.toFixed(2)}` : '(查不到预算上限)'}`
    return (
      <div className="picker usage" ref={dismissRef}>
        <button
          className="usage__pill"
          type="button"
          onClick={() => setOpen((v) => !v)}
          title={hint}
          aria-label={hint}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <span className="usage__pill-ico">
            <IconZap />
          </span>
          <span className="usage__pill-grp">
            <span className="usage__pill-win">网关</span>
            <span className="usage__pill-pct">${snap.spent.toFixed(2)}</span>
            {/* 分母查不到就不画条——不编一个假分母(shared/account.ts 的 AccountUsageSnapshot
                注释,§3.3 实测:key 层没有预算,分母在 user 层级,网关有时候压根不给)。 */}
            {pct != null && (
              <span
                className="usage__pill-bar"
                role="progressbar"
                aria-label="网关本月预算用量"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <span className={`usage__pill-fill${pct >= 90 ? ' is-high' : ''}`} style={{ width: `${pct}%` }} />
              </span>
            )}
          </span>
        </button>
        {open && (
          <div className="picker__menu usage__menu" role="dialog" aria-label="网关用量">
            <div className="usage__menu-title">网关用量 · {account.name}</div>
            <div className="usage__row">
              {/* 文案和 设置→模型→引擎和账号 那行账号(account-card.tsx)一字不差——
                  同一份数字不能在两处说出两种话。 */}
              <span className="settings__hint">
                你本月花了 <b>${snap.spent.toFixed(2)}</b>
                {snap.limit != null ? ` / $${snap.limit.toFixed(2)}` : '(查不到预算上限,不编一个分母)'}
                {snap.resetAt && ` · ${new Date(snap.resetAt).toLocaleDateString()} 重置`}
                ,记于 {new Date(snap.fetchedAt).toLocaleString()}。⚠️ 这是这个账号名下<b>所有</b>令牌加总,
                不等于「Selena 花了多少」——同一个账号可能不止一把令牌在用。
              </span>
            </div>
            <button
              type="button"
              className="usage__detail-toggle"
              onClick={() => {
                setOpen(false)
                onFullReport()
              }}
            >
              <span>查看账号 →</span>
            </button>
          </div>
        )}
      </div>
    )
  }

  // legs 为空 ⊇「没数据 / 不可用 / 没窗口」,但 TS 推不出来 usage 因此非空 —— 下面的菜单体
  // 还要读 usage.subscriptionType / usage.windows,所以这一句判空是给类型看的,不是冗余。
  if (!usage || legs.length === 0) return settled ? null : placeholder
  const hint = usageHint(legs, engine)
  // 非空:legs.length > 0 已经在上一行判过了。
  const lead = tightestLeg(legs) as UsageWindow
  // pill 只放整数且向下取整(99.1 不说成 100),小数在 tooltip 和下拉里 —— 见 usagePillPct。
  const leadPct = usagePillPct(lead.utilization)
  return (
    <div className="picker usage" ref={dismissRef}>
      <button
        className="usage__pill"
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={hint}
        aria-label={hint}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="usage__pill-ico">
          <IconZap />
        </span>
        <span className="usage__pill-grp">
          {/* 窗口标记 —— 这颗 pill 上原先**一个字都没有**,于是那个百分比是无量纲的:
              它是钱?是记忆?是哪一段时间的?「5 小时」三个字(8px)把这三个问题一起答掉。 */}
          <span className="usage__pill-win">{usageLegShortLabel(lead)}</span>
          <span className="usage__pill-pct">{leadPct}%</span>
          {/* 这根条是**唯一**把"还剩多少"画出来的东西,所以它得有 progressbar 语义 ——
              没有的话读屏软件只念到 pill 的 aria-label(一串百分比),读不出这是哪个窗口。
              aria-label 走 usageLegShortLabel,和 tooltip 同一个出处。 */}
          <span
            className="usage__pill-bar"
            role="progressbar"
            aria-label={`${engine} ${usageLegShortLabel(lead)}窗口用量`}
            aria-valuenow={leadPct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span
              className={`usage__pill-fill${leadPct >= 90 ? ' is-high' : ''}`}
              style={{ width: `${Math.min(100, leadPct)}%` }}
            />
          </span>
        </span>
      </button>
      {open && (
        <>
          <div
            className={`picker__menu usage__menu${showDetail ? ' is-wide' : ''}`}
            role="dialog"
            aria-label={`${engine} 用量`}
          >
            <div className="usage__menu-title">
              {engine} 用量{usage.subscriptionType ? ` · ${usage.subscriptionType}` : ''}
            </div>
            {usage.windows.map((w) => {
              const u = Math.min(100, Math.max(0, w.utilization))
              return (
                <div key={w.key} className="usage__row">
                  <div className="usage__row-head">
                    <span className="usage__row-label">{w.label}</span>
                    <span className="usage__row-pct">{usageDetailPct(w.utilization)}%</span>
                  </div>
                  <div className="usage__bar">
                    <span className={`usage__fill${u >= 90 ? ' is-high' : ''}`} style={{ width: `${u}%` }} />
                  </div>
                  {w.resetsAt && (
                    <div className="usage__reset">{formatReset(w.resetsAt, resetPrecision(w))}</div>
                  )}
                </div>
              )
            })}

            {/* 上面那几格来自账号的额度接口(只有百分比);下面是扫会话日志算的 token 明细。
                **两个数据源**,所以中间这条分隔线是有意义的,不只是排版。 */}
            <button
              type="button"
              className={`usage__detail-toggle${showDetail ? ' is-open' : ''}`}
              onClick={() => setShowDetail((v) => !v)}
              aria-expanded={showDetail}
            >
              <span>详情</span>
              <span className="usage__chev" aria-hidden="true">
                ⌄
              </span>
            </button>

            {showDetail && (
              <div className="usage__detail uzd">
                {/* 放在最上面、占整行:它和上面两根条是**同一个数据源**(额度接口),是对「7 天」那格的展开;
                    下面那些才换到会话日志。所以它挨着条,不夹在日志统计中间。 */}
                <UsageWeekTrend usage={usage} trend={weekTrend} />
                <UsageDetailBody
                  detail={detail}
                  loading={detailLoading}
                  accountDays={accountDays}
                  onFullReport={() => {
                    setOpen(false)
                    onFullReport()
                  }}
                />
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
})
