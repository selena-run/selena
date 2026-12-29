// 顶栏右上角那颗账号用量 —— 「5 小时用了多少 / 这 7 天用了多少」。
//
// 为什么手机上要有它:在电脑前你随时能瞄一眼标题栏那颗 pill,而手机恰恰是"人不在电脑前
// 却还在让她干活"的那块屏 —— 出门路上连着甩三件事下去,回到电脑前发现 5 小时窗口早满了、
// 接下来两个小时干不了活,这一下是没法补救的。所以这个数必须跟着手机走。
//
// 四条不显然的:
//
// ① **挑哪几格、怎么念、几点重置全走 `@shared/usage`**,和桌面那颗 pill 同一份逻辑。
//    两块屏说的是同一个账号的同一批窗口,分叉了就会出现"手机说 45%、电脑说 51%",
//    而人是拿它安排今天还能干多少活的。这个文件只管**取数、缓存、拼 HTML**。
//
// ② **断线/取不到不清空**,沿用上一次的数并打上 `is-stale`。理由和 busy 那条相反:
//    busy 说错了是"她明明在忙却显示闲着",而用量是个慢变量(5 分钟前的 45% 现在还是 45%
//    左右)。一断网就把整颗 pill 抹掉,表现是"顶栏上的东西一会儿有一会儿没有",比一个
//    稍旧的数字糟得多。
//
// ③ **缓存进 localStorage**,冷启动先画旧值再去要新的。PWA 从主屏图标进来每次都是一个新的
//    browsing context(秘书那屏为同一件事栽过:每次打开都是白的),内存里的东西一个都不留。
//
// ④ **`account.usage` 可能慢到几秒** —— 电脑那边一段活会话都没有时,它会自己开一段 idle
//    会话去问(见 shared/remote.ts 上那条 op)。所以取数一律是"后台悄悄换掉",不挡任何
//    渲染路径,也不给 loading 态(顶栏上闪一个转圈比晚两秒拿到数字更烦人)。

import {
  compareUsageRecency,
  formatReset,
  isUsageStale,
  pickUsageLegs,
  resetPrecision,
  usageHint,
  usageLegShortLabel
} from '@shared/usage'
import type { AccountUsage, UsageWindow } from '@shared/agent'
import type { Conn } from './net'

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/** 缓存的键。**按 origin 存**没必要(用量不是机密、也不是凭据),但换了电脑就该重新取。 */
const KEY = 'selena.usage'

/**
 * 定时重取的间隔。
 *
 * 5 分钟:5 小时那个窗口每 1% 大约是 3 分钟,再密就是白问(而每一次都可能在电脑那边点起
 * 一段 idle 会话)。**页面不可见时不问** —— iOS 把后台标签页冻着,醒来时会补一次。
 */
export const USAGE_POLL_MS = 5 * 60_000

/** 快满了就变色的门槛,和桌面那颗 pill 同一个数(App.tsx 的 `is-high`)。 */
const HIGH = 90

/** 网线那头给的东西一律 UNTRUSTED:形状不对就当没有,绝不半信半疑地画一半。 */
export function coerceUsage(raw: unknown): AccountUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o['available'] !== true) {
    // `available: false` 是**有效回答**(API-key / Bedrock 那类账号本来就没有套餐窗口),
    // 原样留着 —— pickUsageLegs 会让它不显示,而不是当成"没取到"去重试。
    return { available: false, subscriptionType: null, windows: [] }
  }
  const windows: UsageWindow[] = []
  for (const w of Array.isArray(o['windows']) ? o['windows'] : []) {
    if (!w || typeof w !== 'object') continue
    const x = w as Record<string, unknown>
    const key = typeof x['key'] === 'string' ? x['key'] : ''
    if (!key) continue
    const u = Number(x['utilization'])
    windows.push({
      key,
      label: typeof x['label'] === 'string' ? x['label'] : key,
      // 夹到 0–100:条的宽度直接吃这个数,一个 -3 或 320 会把那一格画出格子外面。
      utilization: Number.isFinite(u) ? Math.min(100, Math.max(0, u)) : 0,
      resetsAt: typeof x['resetsAt'] === 'string' ? x['resetsAt'] : null
    })
  }
  const sub = o['subscriptionType']
  return { available: true, subscriptionType: typeof sub === 'string' ? sub : null, windows }
}

/** 顶栏那颗 pill 的内容。空串 = 这一颗整个不显示(没数据 / 这个账号没有套餐窗口)。 */
export function pillHtml(usage: AccountUsage | null): string {
  const legs = pickUsageLegs(usage)
  if (legs.length === 0) return ''
  return legs
    .map((w) => {
      const pct = Math.round(w.utilization)
      // 短名在**条的上面**,不是靠 tooltip —— 手机上没有悬停,pill 上不写字就等于没说
      // 哪个是哪个(桌面那颗靠 title 属性交代,这条路在触屏上不存在)。
      return `<span class="usage__leg${pct >= HIGH ? ' is-high' : ''}">
        <span class="usage__txt">${esc(shortKey(w))} ${pct}%</span>
        <span class="usage__bar"><i style="width:${pct}%"></i></span>
      </span>`
    })
    .join('')
}

/**
 * pill 上那两个字。**比 shared 那个短名再短一档**:`5 小时`/`7 天` 在 11px 下要占掉一半
 * 宽度,而顶栏还得放标题和项目切换器。`5h`/`7d` 在中文界面里也是通行写法,展开的详情里
 * 写的是完整的 `Session · 5 小时`,所以"这是什么"始终有地方交代。
 */
function shortKey(w: UsageWindow): string {
  if (w.key === 'five_hour') return '5h'
  if (w.key === 'seven_day') return '7d'
  return usageLegShortLabel(w)
}

/** 无障碍那一句(pill 的 aria-label)。走 shared 的同一句话。 */
export function pillLabel(usage: AccountUsage | null): string {
  return usageHint(pickUsageLegs(usage))
}

/**
 * 点开之后那张详情 —— **服务端发来的每一个窗口都列**(含 per-model 的周窗口),
 * 每行给百分比、条、还有多久重置。pill 上只有两格是因为顶栏放不下,不是因为别的不重要。
 */
export function menuHtml(usage: AccountUsage | null, stale: boolean): string {
  if (!usage || !usage.available || usage.windows.length === 0) {
    return `<div class="usagemenu__empty">这个账号没有套餐用量窗口。</div>`
  }
  const rows = usage.windows
    .map((w) => {
      const pct = Math.round(w.utilization)
      const reset = formatReset(w.resetsAt, resetPrecision(w))
      return `<div class="usagemenu__row">
        <div class="usagemenu__head"><span>${esc(w.label)}</span><span class="usagemenu__pct">${pct}%</span></div>
        <div class="usagemenu__bar"><i class="${pct >= HIGH ? 'is-high' : ''}" style="width:${pct}%"></i></div>
        ${reset ? `<div class="usagemenu__reset">${esc(reset)}</div>` : ''}
      </div>`
    })
    .join('')
  const title = `用量${usage.subscriptionType ? ` · ${esc(usage.subscriptionType)}` : ''}`
  // 旧数就明说是旧数。不说的话,一个断了网的手机会**拿着五分钟前的数字装成实时的** ——
  // 而人正是靠它决定"还能不能再甩一件事下去"。
  // 分隔的「·」**在 span 外面**:放进去的话它会跟着 margin 一起走,渲染出来是「max· 连不上」
  // (真机截图上看出来的)。
  return `<div class="usagemenu__title">${title}${stale ? ' · <span class="usagemenu__stale">连不上,是上一次的数</span>' : ''}</div>${rows}`
}

/**
 * 顶栏那颗的状态机:缓存 + 取数 + 拼 HTML。
 *
 * DOM 一概不碰(main.ts 负责往节点上放),于是这一层是纯的、测得动 —— 而它管的恰恰是
 * "错了不会报错"那类:取不到时把旧数抹掉、或者拿着旧数装成新的。
 */
export class UsageBar {
  private usage: AccountUsage | null = null
  /** 手上这份是不是"上一次的数"(最近一次取数失败)。 */
  private stale = false
  private at = 0

  constructor() {
    this.usage = readCache()
    // 从缓存里捞出来的那一份**天然是旧的** —— 冷启动第一眼就该是"待确认"的状态,
    // 而不是等第一次取数失败才翻牌。
    this.stale = this.usage != null
  }

  snapshot(): AccountUsage | null {
    return this.usage
  }

  isStale(): boolean {
    return this.stale
  }

  /** 顶栏那颗要不要画、画什么。 */
  html(): string {
    return pillHtml(this.usage)
  }

  label(): string {
    return pillLabel(this.usage)
  }

  menu(): string {
    return menuHtml(this.usage, this.stale)
  }

  /** 距上次成功取数是不是已经够久了(定时那条路用它,免得每次 tick 都真去问)。 */
  due(now: number): boolean {
    return now - this.at >= USAGE_POLL_MS
  }

  /**
   * 去要一份新的。
   *
   * @returns 顶栏要不要重画。**没变化就返回 false** —— 顶栏重画在录音期间是禁忌
   *   (main.ts 那条:重建输入框会把打到一半的字弄没)。
   */
  async refresh(conn: Conn | null, now = Date.now()): Promise<boolean> {
    if (!conn) return false
    const before = this.key()
    try {
      const got = coerceUsage(await conn.ask('account.usage'))
      // ⚠️ 两种"答了但答不出数"都**不覆盖手上那份**,只标脏:
      //  · `null` —— 电脑那边一段活会话都没有、连 idle 探测也没成。它是"这一次没问出来",
      //    不是"用量归零了"。
      //  · `available:false` —— 字面意思是"这个账号没有套餐窗口"(API-key / Bedrock 那类)。
      //    真是那种账号的话第一次就这么答,那时手上本来就没数、如实记下即可;而**手上已经
      //    有窗口却突然收到这一句**,几乎一定是电脑那边探测抖了一下(e2e 里实测到过:
      //    顶栏上好好的两格,点开面板的那一下整颗变成「这个账号没有套餐用量窗口」)。
      //    真换了账号类型的人重启一次就纠正过来 —— 那比"用着用着数字自己没了"轻得多。
      const flicker = got != null && !got.available && hasWindows(this.usage)
      //  · **自证过期** —— 它声称的 5 小时重置时刻早就过去了。电脑那边一圈问下来没有一份新鲜的
      //    时候(readUsage 兜底)会把最不旧的那份发过来,而电脑侧还有 reconcileUsage 挡第二道;
      //    手机这儿不挡就会两块屏对同一个账号说出不同的余量。同 null 处理:标脏,不覆盖。
      //    2026-08-19 那个「7 天在 69% 和 62% 之间跳」的另一半,见 shared/usage.ts 的 isUsageStale。
      const expired = got != null && got.available && isUsageStale(got, now)
      //  · **比手上这份取样更早** —— 过期那道闸的分辨率只有一个 5 小时块,而 2026-08-21 那次
      //    (7 天在 90% 和 92% 之间跳)那份旧快照就落在同一个块里,它判不出来。同一代窗口里
      //    利用率只增不减,所以数字更小的那份就是更旧的那份(判据见 shared/usage.ts 的
      //    compareUsageRecency)。桌面侧 reconcileUsage 挡的是同一件事 —— 纪律②:两块屏
      //    对同一份数据必须给同一个结论,少挡一道就会各说一个余量。
      const older = got != null && got.available && compareUsageRecency(got, this.usage) < 0
      if (got && !flicker && !expired && !older) {
        this.usage = got
        this.stale = false
        this.at = now
        writeCache(got)
      } else {
        this.stale = true
      }
    } catch {
      // 断线/超时。同上:留着旧数,只标脏。
      this.stale = true
    }
    return this.key() !== before
  }

  /**
   * 重画的判据。**把 stale 也算进去** —— 数字没变但从"实时"变成"上一次的数",详情里那句
   * 提示要跟着出现/消失。
   */
  private key(): string {
    return `${this.stale ? 's' : 'f'}|${pillHtml(this.usage)}`
  }
}

/** 手上这份是不是真有窗口可画(不是 null、不是"这个账号没有套餐")。 */
function hasWindows(u: AccountUsage | null): boolean {
  return u != null && u.available && u.windows.length > 0
}

function readCache(): AccountUsage | null {
  try {
    return coerceUsage(JSON.parse(localStorage.getItem(KEY) ?? 'null'))
  } catch {
    return null
  }
}

function writeCache(u: AccountUsage): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(u))
  } catch {
    // 存不下(无痕模式 / 配额满)不是错 —— 少一层冷启动的打底而已。
  }
}
