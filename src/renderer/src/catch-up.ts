// 「这台电脑关着的时候手机上聊的那些」怎么接回来 —— 两件事,都只关乎**次数和顺序**。
//
// 事件落地的那个 reducer(`applyEvent`)**不幂等**:同一条 `tool` start 重放一遍就多一张卡,
// 同一条 `user` 重放一遍就多一个气泡。所以这条补齐通道上,「问几次」和「谁先谁后」不是风格
// 问题,是对错问题。手机端同一族的洞见 ios/Selena/Net/RemoteClient.swift(单飞 socket)和
// ChatModel.swift(接缝),电脑端这一条记在 设计文档 §4.2。
//
// 抽成独立模块的唯一理由是**能测**:调用点在 `App.tsx` 那个两百行的挂载 effect 里,那玩意儿
// 要跑起来得先把整个 `window.api` 立起来。这两个函数是纯的,node 环境里直接跑。

import type { AgentEvent } from '../../shared/agent'

export interface CatchUp {
  events: AgentEvent[]
  gap: boolean
}

/**
 * 这个文档问过 main 了吗。
 *
 * **模块级**而不是 `useRef`,因为要挡的是三种重跑,而只有模块作用域正好对上「一个文档一次」:
 *  · React StrictMode(`main.tsx` 的 `<StrictMode>`)在 dev 下把每个 effect **跑两遍**
 *    (挂载 → 清理 → 再挂载)。清理函数撤的是订阅,撤不掉已经飞在路上的那个 `invoke` ——
 *    两趟都会回来,两批一模一样的 backlog 各 `apply` 一遍。
 *  · vite 的 react-refresh 改一次 `App.tsx` 就重挂组件,挂载 effect 又跑一遍。这个模块没被
 *    改到,不会被重新求值,所以这面旗子活得下来(`useRef` 也活,但要靠 refresh 保状态的实现细节)。
 *  · 整页重载(⌘R / 错误边界的重载 / vite full reload)⇒ 模块**重新求值**,旗子回到 false,
 *    于是新文档会重新问一次 —— 这是**对的**:那是一个空白的界面,它确实又缺那一段了。
 *
 * ⚠️ 失败也算问过(见 `catchUpOnce`)。
 */
let asked = false

/**
 * 问一次「我错过了什么」——**一个文档只许问一次**,第二次起一律空手回来。
 *
 * ⚠️ 旗子在 `await` **之前**就立起来:StrictMode 那两趟是同一个 tick 里连着来的,立晚一步
 *    两趟都能过。
 *
 * ⚠️ `ask()` 抛了也不给第二次机会。理由是这个洞比重复画轻:补不上那一段只是少几条(而且
 *    `gap` 那条中文提示会说出来),重复画是"同一段对话出现两遍"、看着像她自己发了两遍。
 *    `catchUpFor` 那边的注释写的也是同一条:宁可少补也不能重复画。
 *
 * ⚠️ 留着的那道**只在 dev 有**的窄缝,别当成没看见:StrictMode 双跑时,补齐是从**第一趟**
 *    那个已经被清理掉的闭包里落地的(`setTabs` 是稳定引用,照样生效),而第二趟的 `intake`
 *    拿到的是空的、当场就放闸。于是那一两毫秒里,第二趟收到的实时事件有可能排在补齐**前面**
 *    —— 是**顺序**歪一下,不是画两遍。真按住它得让第二趟共用同一个 in-flight promise、再给
 *    `intake` 加一个 dispose 让第一趟那份变哑;换来的只有 dev 下这一两毫秒,不值。生产包里
 *    StrictMode 不双跑,`intake` 就是完整的保证。
 */
export async function catchUpOnce(ask: () => Promise<CatchUp>): Promise<CatchUp> {
  if (asked) return { events: [], gap: false }
  asked = true
  return ask()
}

export interface OrderedIntake {
  /** 实时广播来的那条。补齐还没落地就先攒着 —— 它比补齐**新**,不能抢在前面。 */
  live(e: AgentEvent): void
  /** 补齐那一批(空数组也算)。落地之后攒着的按序放行,此后 `live` 直通。只认第一批。 */
  backlog(events: readonly AgentEvent[]): void
}

/**
 * 把「补齐的那一批」和「实时那条」排成一条正确的序。
 *
 * 为什么需要它:`App.tsx` 是**先订阅实时、再去问补齐**的(顺序不能反 —— 反了就是订阅建立
 * 之前的那一小段谁都不管)。而 `invoke` 是一趟往返,这中间到的实时事件按原来的写法会直接
 * 落地,等补齐回来时再把**更早**的那批接在后面 —— 界面上就是"最新的一段先出现,然后前面的
 * 内容长在它后头"。窗口是几毫秒,但**恰好**是最容易撞上的几毫秒:你回到电脑前的时候,手机上
 * 那一轮往往正在流式往外吐。
 *
 * `main` 那边保证两批不重叠(`catchUpFor` 只给 `seq <= 建窗口那一刻`,实时的全都更大),
 * 所以这里只管先后,不用去重。
 */
export function orderedIntake(apply: (e: AgentEvent) => void): OrderedIntake {
  let opened = false
  const held: AgentEvent[] = []
  return {
    live(e) {
      if (opened) apply(e)
      else held.push(e)
    },
    backlog(events) {
      // 第二批一条都不认 —— `catchUpOnce` 之后的第二道网。放行过就再也不关。
      if (opened) return
      for (const e of events) apply(e)
      opened = true
      // splice 而不是 for-of held:放行过程中 `apply` 同步再产生 live 的话,那条要走直通,
      // 不能又被塞回这个数组里(会漏)。
      for (const e of held.splice(0, held.length)) apply(e)
    }
  }
}

/**
 * 补齐那一批**什么时候落地**:问是早问(挂载就问),落是晚落 —— 等 hydrate 把 `setTabs(restored)`
 * 排进队列之后(`ready`)。
 *
 * 为什么要晚落:补齐的事件是按 runId 落到**已有的 tab** 上的(`applyEvent` 只改 id 对得上的
 * 那条)。hydrate 之前那份 tabs 是一条临时的空 tab —— 早落的话,事件要么一条都对不上被丢掉,
 * 要么落上去之后被 `setTabs(restored)` 整块盖掉,症状是「开窗之后补回来的那段没有了」。
 *
 * ⚠️ 这道闸是**防御性的,今天复现不出来**(2026-12-10 实测:把它拆掉、真 Electron 跑
 *    e2e/catchup-restart-probe.mjs 照样全绿)。现在不出事靠的是两件碰巧成立的事:hydrate 那几趟
 *    invoke 比补齐**先发**,而它们在 main 里的 handler 要么同步(`store.load`)、要么只 await 一个
 *    已加载模块的动态 import(几个 adopt*),回包因此按发出顺序回来;再加上 `apply` 还要等一个
 *    FLUSH_MS 才 setTabs。哪天 `store.load` 改成异步读那份二十多 MB 的存档(很自然的优化),
 *    补齐就会先到、落在临时 tabs 上被盖掉 —— 没有任何报错。闸把这条序写成显式的,不再靠碰巧。
 *
 * 为什么不能晚问:main 在 `store:save` 时清空补齐的来源(见 tab-journal.ts),而 hydrate 一落地
 * 渲染层就会落一次盘。问晚了,问到的就是清空之后的那份 —— 一条都没有。
 *
 * 实时那条在这期间被 `intake` 攒着(它还没放闸),所以它们也一并落在 restored 上,不会丢。
 *
 * `gapNotice` 是函数:那条提示要挂在**当前选中的** tab 上,而那得等 hydrate 之后才知道是哪条。
 */
export function landBacklog(
  caught: Promise<CatchUp>,
  ready: Promise<unknown>,
  intake: OrderedIntake,
  gapNotice: () => AgentEvent
): Promise<void> {
  return Promise.all([caught, ready]).then(
    ([{ events, gap }]) => intake.backlog(gap ? [...events, gapNotice()] : events),
    // 问不到也要放闸(否则 `intake` 一直攒着,这个窗口从此一条实时事件都不落地 —— 界面看着像
    // "她不说话了")。照样等 hydrate:攒着的实时事件同样要落在 restored 上。
    () => ready.then(() => intake.backlog([]), () => intake.backlog([]))
  )
}

/** 测试用 —— 生产里这面旗子跟着文档的生命周期。 */
export function __resetCatchUpForTest(): void {
  asked = false
}
