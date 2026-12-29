// 系统通知(macOS 右上角那张横幅)的**唯一出口**。
//
// 为什么要收成一处:后台模式(e2e/自动化)下一条都不该发 —— 一轮套件会跑到「到点提醒」
// 「需要你关注」这些用例,每条都在你正在工作的桌面右上角弹一张横幅,和窗口上屏是同一类
// 打扰。断言不依赖它(OS 横幅本来就断言不到:e2e 只看 `notice` 记录和抽屉里的行,单测那边
// 是桩掉的 Notification),所以静默是纯收益。
//
// 收成一处而不是四处各加一个 if,是因为四处各写一遍早晚漏一处 —— 而漏掉的那处平时没人看得
// 出来(它只在跑测试时多弹一张)。约定由 notify.test.ts 的源码测试守着:整个 src/main 里
// `new Notification(` 只许出现在本文件。
import { Notification } from 'electron'
import { backgroundMode } from './background'
import { navigateTo } from './nav'
import type { NavTarget } from '../shared/nav'

/**
 * 这一刻要不要把系统通知静默掉。
 *
 * ⚠️ **打包后的正式版永远走不到静默分支** —— 这是本文件最要紧的一句。两道闸:
 *   ① `SELENA_BACKGROUND` 只由 e2e harness 注入,用户双击启动的应用里没有这个变量;
 *   ② 就算它以任何方式漏进了用户机器(继承自某个 shell、被谁写进 launchd plist……),
 *      `!app.isPackaged` 也会让正式版照常发通知。⚠️ 本仓 `asar: false`,所以值得点一句:
 *      `isPackaged` 判的是**可执行文件名**(不是 "Electron" 就算打包),与 asar 无关 ——
 *      `Selena.app/Contents/MacOS/Selena` 恒为 true,而 `npm start`/e2e 跑的 electron 恒为 false。
 *
 * 两个方向的代价不对称,所以刻意偏向"宁可多弹":后台模式偶尔多弹一张只是噪音,而正式版
 * 通知静默消失是**看不见的失效** —— 用户不会收到到点提醒,也无从知道为什么。
 */
export function notificationsSilenced(): boolean {
  // 判据本身搬去 background.ts 了(2026-08-18)—— 上面那两段理由一字未改,只是**不再由本文件
  // 独有**:同一句判断另外三处也要用(主窗口上屏、内置浏览器窗、通知点击的窗口聚焦),而当时
  // 后两处压根没守。
  return backgroundMode()
}

/**
 * 已经发出去、还没被关掉的那些横幅 —— **只为了留一个强引用**,别的用处一概没有。
 *
 * ⚠️ 不留会怎样:`new Notification(...)` 是个 native 对象的 JS 壳,`show()` 之后如果只有
 * 局部变量指着它,函数一返回它就成了垃圾;GC 一跑,壳没了,挂在上面的 `click` 监听器跟着没。
 * 表现是**横幅照弹、点了没反应**,而且只在"隔了一会儿才点"时发生 —— 早点一秒就是好的。
 * 这正是「本轮已完成」那条最常见的用法(你不在电脑前它才发,你回来才点),也正是它最容易
 * 落进的那个窗口。没有任何报错、没有任何断言能红,只能靠这里事先堵。
 *
 * ⚠️ 2026-09-15 起它**还有第二个用处**,而那个用处依赖这里已经存在的强引用:
 *    `dismissBanner(key)` 要把"这件事"的横幅从系统通知中心里撤掉,而撤它需要的
 *    正是这个 `Notification` 对象。也就是说,防 GC 这件事顺手把撤销所需的句柄表也建好了 ——
 *    所以下面存的是 `{ n, key }` 而不是裸的 `n`。
 */
const live: Array<{ n: Notification; key?: string }> = []
/**
 * 留多少条。留着的条目只在被点/被关时释放,而**留在通知中心里不动的那些永不触发 close** ——
 * 没有上限就是一条只增不减的链。50 条远大于一天真会发的量,超了就把最老的松开:那些早就
 * 滑走的横幅,人回头去点的概率约等于零,而换来的是这个 Set 有界。
 */
const LIVE_CAP = 50

/** 松开一条(点过了 / 关掉了)—— 让它可以被回收。 */
function release(n: Notification): void {
  const i = live.findIndex((e) => e.n === n)
  if (i >= 0) live.splice(i, 1)
}

/**
 * 把「这件事」还挂在系统通知中心里的横幅撤掉。**幂等**;找不到就什么都不做。
 *
 * 什么时候调:这条通知在应用内**已经不需要再占你注意力**了 —— 你在别处 ack 了它、
 * 或者干脆在 🔔 里把这条记录删了。后者尤其要撤:记录都没了还留着一张横幅就是个**孤儿**,
 * 点它会跳向一条已经不存在的通知。
 *
 * 几件必须知道的事:
 *  · **多数情况下是空转**。横幅的寿命比 🔔 记录短得多,而 `live` 只留 50 条。但
 *    **「横幅滑走」≠「从通知中心移除」** —— 滑走之后那条还在通知中心里躺着,所以这一下
 *    有实际价值,不是白写。
 *  · ⚠️ `close()` 会触发下面注册的 `n.on('close')`。今天不会自激,因为**关掉横幅不算 ack**
 *    (那个 handler 只做 `release`)。macOS 上横幅自己滑走也走同一个事件,分不清是人划的
 *    还是它自己走的 —— 所以"关掉算 ack"这条路本来就不能走。**哪天有人改主意让 close 算
 *    ack,这里就会变成死循环**(撤 → close → ack → 撤 …),那时必须加一个"我自己撤的"标记。
 *  · 先快照再遍历:`close()` 的 handler 会同步改 `live`,边遍历边删会漏掉一半。
 */
export function dismissBanner(eventKey: string): void {
  if (!eventKey) return
  for (const { n } of live.filter((e) => e.key === eventKey)) {
    try {
      n.close()
    } catch {
      /* 撤不掉一张横幅不值得把调用方弄坏 —— 它本来就是尽力而为 */
    }
    release(n)
  }
}

// ── 同一件事别响两遍(P3 的节流)────────────────────────────────────────────────
//
// `addNotice()` 早就在合并 🔔 了(同标题 + 同 level + 5 分钟内),但**横幅那一面完全不合并**:
// 同一件事每来一次就在你屏幕右上角盖一张。收成 `eventKey` 之后,第一次有了"这两张说的是同
// 一件事"的判据,这一层才做得了。
//
// 两条闸,分别治两种烦法:

/**
 * 同一件事,两张横幅最短隔多久。治的是"它每 N 分钟提醒我一次"。
 *
 * 10 分钟 = 比最密的那条 job(5 分钟)长一档。取值判据:**比最快的复发源慢**就够了,
 * 再长就开始压住真正的"又发生了一次"。
 */
export const BANNER_REPEAT_MS = 10 * 60_000

/**
 * 你已经回应过的事,多久之内**彻底不弹**。治的是"我明明点掉了它还在弹"。
 *
 * ⚠️ 这里用时间近似了状态图里 `acked → active`(事件重新发生)那条边。**刻意的**:
 * "重新发生"的唯一信号就是又调了一次 `notifyEvent`,而那正是这里要拦的那一次 —— 拿它
 * 当"回到 active"的判据会让整条闸失效。所以用一个足够长的静音期代替:一小时之后这件事
 * 若还在报,那确实值得再响一声。
 */
export const BANNER_ACK_MUTE_MS = 60 * 60_000

export interface BannerRecord {
  /** 上次为这件事弹横幅的时刻。 */
  lastAt: number
  /** 你回应这件事的时刻(没回应过 = undefined)。 */
  ackedAt?: number
}

/**
 * 这一张现在该不该弹。**纯函数**,判据全在这儿 —— 时间闸这类东西写在有状态的地方就没人测得动。
 */
export function bannerAllowed(rec: BannerRecord | undefined, now: number): boolean {
  if (!rec) return true // 头一次见这件事
  if (rec.ackedAt !== undefined && now - rec.ackedAt < BANNER_ACK_MUTE_MS) return false
  return now - rec.lastAt >= BANNER_REPEAT_MS
}

const seen = new Map<string, BannerRecord>()
/**
 * 记多少件事。超了丢最老的(Map 的迭代序就是插入序)。
 *
 * 200 远大于一天真会发生的事件数;而它必须有界 —— 这张表按 `eventKey` 索引,而现铸的那种
 * key(`notice:<seq>`、`chat:…:turn:…`)每次都是新的,不封顶就是一条只增不减的链。
 */
const SEEN_CAP = 200

function noteBannerShown(key: string, now: number): void {
  // 又弹了一张 ⇒ 这件事回到了 active ⇒ 上次那个「我回应过」作废(状态图的 acked → active)。
  seen.set(key, { lastAt: now })
  if (seen.size > SEEN_CAP) seen.delete(seen.keys().next().value as string)
}

/**
 * 「这件事我回应过了」—— 从此不再为它弹横幅,直到 {@link BANNER_ACK_MUTE_MS} 过去。
 *
 * 由 `ackEvent()` 调(notify-ack.ts,三条入口路的集散点)。刻意**不**在 `dismissBanner` 里顺手调:
 * 那条是轴 A(只撤展示副本,删除也走它),而"以后别再弹"是轴 B 的事 —— 你删掉一条记录,
 * 不代表这件事以后不该再提醒你。
 */
export function noteEventAcked(key: string): void {
  if (!key) return
  const rec = seen.get(key)
  seen.set(key, { lastAt: rec?.lastAt ?? Date.now(), ackedAt: Date.now() })
  if (seen.size > SEEN_CAP) seen.delete(seen.keys().next().value as string)
}

/** 单测用:把节流记忆清空(模块级状态,不清就跨用例串味)。 */
export function __resetBannerThrottleForTest(): void {
  seen.clear()
}

/**
 * 单测用:此刻还攥着几条。
 *
 * 白盒,刻意的 —— 这个数**就是**修复本身,而它的失效(引用没留住)在黑盒那头完全不可见:
 * mock 出来的 Notification 是个普通对象,GC 不 GC 它都照常回调,所以"点了没反应"这件事
 * 在测试里根本演不出来。能钉住的只有这个不变式:发了就攥着,点过/关掉才松手。
 */
export function __liveCountForTest(): number {
  return live.length
}

/**
 * 发一条系统通知。返回**有没有真的发出去** —— 调用方要拿它记状态时(如 Dock 角标的授权
 * 注册)必须看返回值,别假定发成功了。
 *
 * `target` = 点开这张横幅之后人该落在哪儿,**必填**(见 shared/nav.ts 的文件头:那是"新加的
 * 通知不会漏接跳转"这件事唯一不靠人记性的闸)。确实没有更精确去处的写 `{ kind: 'app' }` ——
 * 那是一个决定,不是遗漏。点击的落地只有 `navigateTo` 一个实现,调用点不必自己聚焦窗口。
 *
 * 全部调用点原本都是 best-effort(try/catch 后继续),所以这里也吞掉异常:通知发不出去
 * 从来不该连带弄坏发它的那件事(到点提醒、她的 push_notice……),那些事另有 `emitNotice`
 * 在应用内留痕。
 */
export function systemNotify(opts: {
  title: string
  body?: string
  silent?: boolean
  target: NavTarget
  /**
   * 这张横幅说的是**哪件事**(见 store.ts 的 `AppNotification.key`)。
   *
   * 填了它,点这张横幅就会顺带告诉渲染层「这件事我回应过了」—— 于是 🔔 里同一件事那条
   * 跟着灰掉、角标减一,你不必再进通知面板点第二次。**这正是这次改动要解的那个问题。**
   * 反过来,`dismissBanner(key)` 也靠它找到这张横幅。
   *
   * 可选而不是必填(区别于 `target`):Dock 角标授权那一下发的是一张没有内容的报到横幅
   * (见 system-ipc.ts),它压根不对应任何"事件"。
   */
  eventKey?: string
}): boolean {
  if (notificationsSilenced()) return false
  if (!Notification.isSupported()) return false
  // 同一件事别响两遍(见上面那两条闸)。⚠️ 只对**带 key** 的生效 —— 没有 key 就没有"同一件事"
  // 可言,那种横幅(Dock 角标那张报到)照常发。返回 false 的语义是"这一张没发出去",
  // 和"系统不支持"同档:调用方要么不看返回值,要么本来就该把它当"没发成"。
  const now = Date.now()
  if (opts.eventKey) {
    if (!bannerAllowed(seen.get(opts.eventKey), now)) return false
    noteBannerShown(opts.eventKey, now)
  }
  try {
    const n = new Notification({ title: opts.title, body: opts.body ?? '', silent: opts.silent })
    n.on('click', () => {
      release(n)
      const key = opts.eventKey
      if (key) {
        // 「这一件事我回应了」的全部后果收在 `ackEvent` 里(notify-ack.ts)—— 撤别的横幅、
        // 以后不再弹、秘书那条降级、🔔 里标灰。三条入口路共用它,各抄一遍必漏一件。
        //
        // ⚠️ **惰性 import,别改成顶层。** `notify-ack` 要 `ackAttention`,而 butler-attention
        //    绕回 notify-event → 本文件,顶层引就是一个模块环(同 push-stuck.ts 那条注释记的
        //    实测:顶层引会让 app 起不来、还一行错都不打)。到这儿时一切早加载完了,没有代价。
        //
        // ⚠️ 代价是 ack **落在 navigateTo 之后**(动态 import 是一次微任务)。可以接受:
        //    两者都是这一次点击的后果,而 `notifyAck` 那条在窗口关着时本来就会排队补投
        //    (nav.ts 的 pendingAcks)—— 差这一个 tick 不改变任何结果。
        void import('./notify-ack').then((m) => m.ackEvent(key, { echoToRenderer: true }))
      }
      navigateTo(opts.target)
    })
    // ⚠️ 关掉/划走**不算 ack**,所以这里只 release。macOS 上横幅自己滑走也走这个事件,
    //    分不清是人主动划的还是它自己走的;算成 ack 就等于所有通知几秒后自动"已响应"。
    n.on('close', () => release(n))
    // ⚠️ 必须在 `show()` **之前**入列,而且这一句不是可有可无的记账 —— 见 {@link live}:
    //    它是这张横幅点得动的唯一原因(也是之后撤得掉它的唯一原因)。
    live.push({ n, key: opts.eventKey })
    if (live.length > LIVE_CAP) live.splice(0, live.length - LIVE_CAP)
    n.show()
    return true
  } catch {
    return false
  }
}
