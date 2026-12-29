// 重置券的礼盒 —— 标题栏用量 pill 右边那颗 + 它自己的浮层(2026-11-27 比稿 A2,
// 比稿页;浮层原本和用量共用,当天按用户要求拆开)。
//
// 主次(用户原话:「我比较关注的是满额重置券,fable 重置我不太关心,平时不用这个」):
//  · 满额券是主角:礼盒上的主数字、到账那一下的掀盖 + 金点、≤3 天过期的「⏱N 天」,都只给它。
//  · Fable 券是配角:礼盒竖线后一行灰字「Fable N」;只剩 Fable 时礼盒退成全灰;浮层里折成一行。
//  · 一张券都没有:礼盒整颗不渲染(用户:「没有券界面上不展示,有时才展示」)。
//
// 数据有两路,画的是同一套组件,跟着当前项目的引擎走(同标题栏的用量条):
//  · Claude Code(ResetGift):`window.api.agent.resetVouchers()`(主进程 5 分钟节流,见 main/reset-vouchers.ts);
//    这里 5 分钟问一次,拿到 null(凭据过期 / 没网)保留上一份,冷启动从 localStorage 种。
//  · Codex(EngineResetGift):和额度同一次回答带回来(useEngineUsage.ts),按账号存。只有满额这一种券。
// 两路都**只看不用**:真正用掉一张要去那一家自己的页面或终端 —— 用了收不回来。
//
// 「新」怎么判:本地记一份「看过的满额券 id」,当前满额券里有不在里面的就算新;点开浮层再收起
// 时记成已看。第一次装上这个功能时那份记录是空的 —— 先把手里已有的记成看过,免得一装上就亮。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  fullExpiresInDays,
  hasUnseenFull,
  summarizeResetVouchers,
  type ResetVoucher,
  type ResetVoucherSummary,
  type ResetVouchers
} from '../../shared/reset-vouchers'
import { IconClockGlyph, IconGift } from './glyphs'
import { useDismiss } from './use-dismiss'

export const RESET_VOUCHERS_LS_KEY = 'selena:reset-vouchers'
export const RESET_VOUCHERS_SEEN_LS_KEY = 'selena:reset-vouchers-seen'
export const RESET_VOUCHERS_POLL_MS = 5 * 60_000

/** 一家的券:去哪儿用、清掉的是什么。 */
export interface VoucherIssuer {
  claimUrl: string
  /** 浮层脚上那句「在哪儿用」。 */
  where: string
  /** 满额那行的说明。 */
  clears: string
}
/** 「去使用」落到 claude.ai 设置里的用量页 —— Limit resets 那一节在那儿。 */
const CLAUDE_ISSUER: VoucherIssuer = { claimUrl: 'https://claude.ai/settings/usage', where: '在 claude.ai 或终端 claude 里用', clears: '5 小时和本周额度一起清零' }
/** 网址和 `/usage` 都取自 codex 0.180.0 自己的提示语(「use /usage to … access available usage limit resets」)。 */
const CODEX_ISSUER: VoucherIssuer = { claimUrl: 'https://chatgpt.com/settings/usage', where: '在 ChatGPT 网页,或终端 codex 的 /usage 里用', clears: 'Codex 的用量额度清零' }

function readJson<T>(key: string): T | null {
  try {
    const s = localStorage.getItem(key)
    return s ? (JSON.parse(s) as T) : null
  } catch {
    return null
  }
}

function writeJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* ignore */
  }
}

export interface ResetGiftState {
  vouchers: ResetVoucher[]
  summary: ResetVoucherSummary
  /** 满额券最早一张还剩几天(≤3 才有数,否则 null)。 */
  soonDays: number | null
  /** 有没看过的满额券到账。 */
  unseen: boolean
  /** 看过的满额券 id;null = 还没拿到过券单、没记过。 */
  seen: readonly string[] | null
  /** 记成「看过了」。引用稳定。 */
  markSeen: () => void
  now: number
}

/** Claude 账号的券单:5 分钟问一次。 */
function useClaudeVouchers(): ResetVouchers | null {
  const [data, setData] = useState<ResetVouchers | null>(() => readJson<ResetVouchers>(RESET_VOUCHERS_LS_KEY))
  useEffect(() => {
    let alive = true
    const tick = (): void => {
      void window.api.agent
        .resetVouchers()
        .then((v) => {
          if (!alive || !v) return
          setData(v)
          writeJson(RESET_VOUCHERS_LS_KEY, v)
        })
        .catch(() => {})
    }
    tick()
    const id = setInterval(tick, RESET_VOUCHERS_POLL_MS)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [])
  return data
}

/** 一份券单 → 礼盒要画的那些。`seenKey` = 「看过的满额券」记在 localStorage 哪一格(调用方保证一个实例里不变)。 */
export function useGiftState(data: ResetVouchers | null, seenKey: string): ResetGiftState {
  const [seen, setSeen] = useState<string[] | null>(() => readJson<string[]>(seenKey))
  const [now, setNow] = useState(() => Date.now())
  // 过期和倒计时跟着时钟走,不等下一份券单。
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), RESET_VOUCHERS_POLL_MS)
    return () => clearInterval(id)
  }, [])
  const summary = useMemo(() => summarizeResetVouchers(data, now), [data, now])
  const vouchers = useMemo(
    () => (data?.vouchers ?? []).filter((v) => !v.endsAt || Date.parse(v.endsAt) > now),
    [data, now]
  )
  // 第一次:把手里已有的记成看过(见文件头)。只在真拿到过一份券单之后做 —— data 为 null 时
  // 记一个空数组进去,等券单到了就会把手里的老券全判成「新」。
  useEffect(() => {
    if (seen === null && data) {
      setSeen(summary.fullIds)
      writeJson(seenKey, summary.fullIds)
    }
  }, [seen, data, summary, seenKey])
  const unseen = hasUnseenFull(summary, seen)
  const latest = useRef({ unseen, ids: summary.fullIds })
  latest.current = { unseen, ids: summary.fullIds }
  const markSeen = useCallback((): void => {
    if (!latest.current.unseen) return
    setSeen(latest.current.ids)
    writeJson(seenKey, latest.current.ids)
  }, [seenKey])
  return { vouchers, summary, soonDays: fullExpiresInDays(summary, now), unseen, seen, markSeen, now }
}

/** 礼盒上(以及浮层里)有没有东西可画。 */
export function hasAnyVoucher(g: ResetGiftState): boolean {
  return g.summary.fullCount + g.summary.fableCount > 0
}

// 到账那一下迸出来的七片彩纸:方向 + 颜色。颜色全走品牌 token,三套皮各自换色(金色走 --gift-gold,见 styles.css 礼盒那节)。
const BURST: ReadonlyArray<[number, number, string]> = [
  [-14, -14, 'var(--gift-gold, var(--brand-gold))'],
  [0, -18, 'var(--accent)'],
  [14, -13, 'var(--ok)'],
  [18, -2, 'var(--brand-grad-a)'],
  [-18, -3, 'var(--brand-grad-c)'],
  [8, -20, 'var(--gift-gold, var(--brand-gold))'],
  [-8, -19, 'var(--ok)']
]

export function ResetGiftButton({ g, open, onClick }: { g: ResetGiftState; open: boolean; onClick: () => void }) {
  const { fullCount, fableCount } = g.summary
  if (fullCount + fableCount === 0) return null
  const quiet = fullCount === 0
  const soon = quiet ? null : g.soonDays
  const hint = quiet
    ? `重置券:Fable ${fableCount} 张(没有满额券)`
    : `重置券:满额 ${fullCount} 张${soon ? `,最早一张 ${soon} 天内过期` : ''}${fableCount ? `;另有 Fable ${fableCount} 张` : ''}`
  return (
    <button
      type="button"
      className={`rgift${quiet ? ' rgift--quiet' : ''}${soon ? ' is-soon' : ''}${g.unseen ? ' is-arrive' : ''}`}
      onClick={onClick}
      title={hint}
      aria-label={hint}
      aria-haspopup="dialog"
      aria-expanded={open}
    >
      <IconGift size={14} />
      {!quiet && <span className="rgift__n">{fullCount}</span>}
      {soon && (
        <span className="rgift__soon">
          <IconClockGlyph size={10} />
          {soon} 天
        </span>
      )}
      {fableCount > 0 && <span className={`rgift__sub${quiet ? ' is-solo' : ''}`}>Fable {fableCount}</span>}
      {!quiet && g.unseen && (
        <span className="rgift__burst" aria-hidden="true">
          {BURST.map(([dx, dy, c], i) => (
            <i key={i} style={{ ['--dx' as string]: `${dx}px`, ['--dy' as string]: `${dy}px`, background: c }} />
          ))}
        </span>
      )}
      {!quiet && g.unseen && <span className="rgift__dot" aria-hidden="true" />}
    </button>
  )
}

const DAY_MS = 86_400_000

/** 「12 月 11 日 06:00」;跨年加年份。 */
function fmtWhen(ms: number, now: number): string {
  const d = new Date(ms)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const md = `${d.getMonth() + 1} 月 ${d.getDate()} 日`
  return d.getFullYear() === new Date(now).getFullYear() ? `${md} ${hm}` : `${d.getFullYear()} 年 ${md} ${hm}`
}

/** 「2027-03-09」;同年只写「3 月 9 日」。 */
function fmtDay(ms: number, now: number): string {
  const d = new Date(ms)
  if (d.getFullYear() === new Date(now).getFullYear()) return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function FullRow({ v, isNew, now, clears }: { v: ResetVoucher; isNew: boolean; now: number; clears: string }) {
  const end = v.endsAt ? Date.parse(v.endsAt) : NaN
  const left = Number.isFinite(end) ? end - now : NaN
  const days = Number.isFinite(left) ? Math.ceil(left / DAY_MS) : null
  const soon = days !== null && days <= 3
  return (
    <div className="rvsec__g" title={v.label || undefined}>
      <span className="rvsec__ico">
        <IconGift size={14} />
      </span>
      <div className="rvsec__body">
        <div className="rvsec__top">
          <span className="rvsec__name">
            满额重置{isNew && <span className="rvsec__new">新</span>}
          </span>
          <span className="rvsec__n">×{v.left}</span>
        </div>
        <div className="rvsec__what">{clears}</div>
        {Number.isFinite(end) && (
          <div className={`rvsec__exp${soon ? ' is-soon' : ''}`}>
            {soon ? `⏱ ${days} 天后过期 · ${fmtWhen(end, now)}` : `${fmtWhen(end, now)} 前可用 · 还有 ${days} 天`}
          </div>
        )}
      </div>
    </div>
  )
}

/** 礼盒浮层的内容。没有券时整节不出现(调用方判,这里也兜一次)。 */
export function ResetVoucherSection({ g, seenBefore, issuer }: { g: ResetGiftState; seenBefore: readonly string[] | null; issuer: VoucherIssuer }) {
  const { fullCount, fableCount, fableLatestEnd } = g.summary
  if (fullCount + fableCount === 0) return null
  const fulls = g.vouchers.filter((v) => v.kind === 'full')
  return (
    <div className={`rvsec${fullCount === 0 ? ' rvsec--fable-only' : ''}`}>
      {fullCount > 0 && (
        <>
          <div className="usage__menu-title rvsec__h">
            重置券 <b>满额 {fullCount} 张</b>
          </div>
          {fulls.map((v) => (
            <FullRow key={v.id} v={v} isNew={!!seenBefore && !seenBefore.includes(v.id)} now={g.now} clears={issuer.clears} />
          ))}
        </>
      )}
      {fableCount > 0 && (
        <details className="rvsec__other">
          <summary>
            <span>
              <span className="rvsec__chev" aria-hidden="true">
                ›
              </span>
              {fullCount > 0 ? '另有 ' : '重置券:'}Fable 重置 ×{fableCount}
            </span>
            {fableLatestEnd !== null && <span>{fmtDay(fableLatestEnd, g.now)} 前</span>}
          </summary>
          <div className="rvsec__other-body">
            只清 5 小时,再退回 Fable 占掉的那份本周额度,<b>不会</b>清整周。
          </div>
        </details>
      )}
      <div className="rvsec__foot">
        <span>{issuer.where}</span>
        <button type="button" className="rvsec__go" onClick={() => window.api.browser.openExternal(issuer.claimUrl)}>
          去使用 ↗
        </button>
      </div>
    </div>
  )
}

/**
 * 标题栏上的礼盒 + **它自己的**浮层(2026-11-27 用户:「礼盒的弹窗与用量独立，不要放在一块」)。
 * 原来是挂在 UsagePill 里、共用用量那块浮层,券那一节接在限额窗口下面;现在开合、点外面关、
 * Esc 都各管各的,用量浮层里不再有券。一张券都没有时整颗不渲染。
 */
export function ResetGift() {
  return <Gift data={useClaudeVouchers()} seenKey={RESET_VOUCHERS_SEEN_LS_KEY} issuer={CLAUDE_ISSUER} name="重置券" />
}

/** 引擎自己账号的券(Codex)。券单由 useEngineUsage 收好传进来;换账号靠调用方的 `key` 换实例。 */
export function EngineResetGift({ account, vouchers, engine }: { account: string; vouchers: ResetVouchers | null; engine: string }) {
  return <Gift data={vouchers} seenKey={`${RESET_VOUCHERS_SEEN_LS_KEY}:${account}`} issuer={CODEX_ISSUER} name={`${engine} 重置券`} />
}

function Gift({ data, seenKey, issuer, name }: { data: ResetVouchers | null; seenKey: string; issuer: VoucherIssuer; name: string }) {
  const g = useGiftState(data, seenKey)
  const [open, setOpen] = useState(false)
  // 第三个参数 true:标题栏的下拉会展开进右侧预览区,原生 WebContentsView 得让位(同 UsagePill)。
  const dismissRef = useDismiss<HTMLDivElement>(open, () => setOpen(false), true)
  const seenSnap = useSeenWhileOpen(g, open)
  if (!hasAnyVoucher(g)) return null
  return (
    <div className="picker rgiftwrap" ref={dismissRef}>
      <ResetGiftButton g={g} open={open} onClick={() => setOpen((v) => !v)} />
      {open && (
        <div className="picker__menu usage__menu rgift__menu" role="dialog" aria-label={name}>
          <ResetVoucherSection g={g} seenBefore={seenSnap} issuer={issuer} />
        </div>
      )}
    </div>
  )
}

/**
 * 浮层开着的这段时间里「哪些算新」要冻住:一打开就 markSeen 的话,浮层里的「新」字当场就没了;
 * 所以开的那一刻抓一份快照给浮层画,**收起时**才记成看过。
 */
export function useSeenWhileOpen(g: ResetGiftState, open: boolean): readonly string[] | null {
  const [snap, setSnap] = useState<readonly string[] | null>(null)
  const seenRef = useRef(g.seen)
  seenRef.current = g.seen
  const markSeen = g.markSeen
  useEffect(() => {
    if (!open) return
    setSnap(seenRef.current)
    return () => markSeen()
  }, [open, markSeen])
  return open ? snap : null
}
