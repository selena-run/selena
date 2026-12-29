// 通知的两条纯规则,从 useButler/App 里抽出来单独放(可单测,不碰 React/DOM)。
//
// 背景:通知原本每轮对话结束都无条件记一条「任务完成」—— 于是对话越顺,里面越是一屏
// 你亲眼看着完成的事,真正要处理的(IM 候选、到点提醒、预览挂了、注意力项)被挤到看不见,
// dock 角标数的又是「全部未读」,一起失去意义。这里定两件事:
//   1) `turnEndNotice` —— 一轮结束**该不该**记:失败永远记;成功只在"你当时没看到"时记。
//      这与项目里已有的两条纪律同源(G2 的到点提醒删掉渲染层重复 pushNotice、对话里现场扫描
//      `notify:false`):同一件事不要说两遍。
//   2) `addNotice` —— 同题短时间内合并成一条带次数,而不是堆叠(预览出错是按 viewId 逐条发的,
//      多开几个预览就是一串一模一样的条目)。
//   3) 角标 = **还挂在你头上的事**,不是"没看过的消息":`badgeCount` 只数 warn 以上(铃铛和 dock
//      共用这一套,以前是两套),`resolveHandled` 在那件事被办掉时把对应通知扣掉,`markSeen`
//      让"打开面板"只清掉纯记账的那些、办不完的继续亮着。同一条纪律的三个面:提醒的寿命应该由
//      **事情本身还成立不成立**决定,而不是由你有没有瞄过一眼决定。
//      ⚠️「铃铛和 dock 共用这一套」自 UX-1(2026-11-07)起只对**通知那一半**成立:Dock 上的数 =
//      `badgeCount` + 停在卡上等你的对话条数,后一半由主进程从 pending 表数(main/dock-badge.ts)。
//      🔔 的数不变;卡不进 🔔,所以不会同一件事数两遍。

import type { AppNotification } from '../../shared/store'
import type { ChatItem } from './chat-types'

export type NoticeLevel = NonNullable<AppNotification['level']>

/** 同标题 + 同 level 且在这个窗口内 → 合并进已有那条(计数 +1),不新开一条。 */
export const NOTICE_MERGE_MS = 5 * 60_000
/** 通知的条数上限(最新在前)。 */
export const NOTICE_CAP = 100
/** 跑够这么久的一轮,即使你就在屏幕前也补记一条 —— 中途走神/去干别的了很正常。 */
export const LONG_TURN_MS = 30_000

export interface NoticeInput {
  title: string
  body: string
  level?: NoticeLevel
  /** 见 store.ts 的 `AppNotification.src`:这条通知在等哪条「需要你关注」被办掉。 */
  src?: string
  /** 见 store.ts 的 `AppNotification.key`:事件身份,🔔 与系统横幅共用。**不是** `src`。 */
  key?: string
}

/**
 * 把一条通知并入 feed(最新在前,封顶 {@link NOTICE_CAP})。
 *
 * 合并的条件是「同标题 + 同 level + 在 {@link NOTICE_MERGE_MS} 内」;命中时那条被就地更新
 * (换成最新的正文/时间、计数 +1、重新标未读)并**提到最前** —— 它此刻确实是新消息。
 * 刻意只看标题不看正文:正文里常带具体对象(哪个预览、哪条会话),要求正文也一样等于永不合并。
 *
 * `nowMs`/`id` 由调用方传入,便于单测(这里不读时钟)。
 */
export function addNotice(prev: AppNotification[], input: NoticeInput, nowMs: number, id: string): AppNotification[] {
  const level: NoticeLevel = input.level ?? 'info'
  const idx = prev.findIndex(
    (n) => n.title === input.title && (n.level ?? 'info') === level && nowMs - Date.parse(n.ts) <= NOTICE_MERGE_MS
  )
  const ts = new Date(nowMs).toISOString()
  if (idx >= 0) {
    const hit = prev[idx]!
    const merged: AppNotification = {
      ...hit,
      ts,
      body: input.body,
      read: false,
      // ⚠️ 合并 = 这件事**又发生了一次** ⇒ 上一次的「我响应了」就此作废,重新算未响应。
      //    不清的话表现是"她又提醒了一次,而角标是灭的" —— 那正是漏看的开始。
      //    (同一条纪律的另一面:`read: false`,这行从来就在。)
      acked: false,
      level,
      // src / key 都跟着最新那次走:同题合并后这条代表的是"最近这一件",
      // 它该关联到的是最新那次的横幅,而不是 5 分钟前那张早就滑走的。
      src: input.src,
      key: input.key,
      count: (hit.count ?? 1) + 1
    }
    return [merged, ...prev.slice(0, idx), ...prev.slice(idx + 1)].slice(0, NOTICE_CAP)
  }
  return [
    { id, ts, title: input.title, body: input.body, read: false, level, src: input.src, key: input.key },
    ...prev
  ].slice(0, NOTICE_CAP)
}

/**
 * 「我在**别的出口**上响应过这件事了」→ 把同 `key` 的通知标成 acked。
 *
 * 唯一的调用者是横幅点击那条路(main 的 `notify:ack` → useButler)。合并 🔔 自己那一侧的
 * 点击也走它,于是两个方向共用同一个判据。
 *
 * ⚠️ **只认 `key`,不碰 `src`。** 那两个字段回答的是不同问题(见 store.ts 的 `AppNotification.key`),
 * 把 ack 写进 `src` 的语义里会让"我回应了"被误当成"那件事办完了"。
 *
 * ⚠️ `acked` 不改 `read` —— 「我回应了」和「我看过了」是两码事,而角标两个都要排除
 * (见 `badgeCount`)。分开留着是为了以后能把它们分别显示出来。
 *
 * 没变就**原样返回同一个数组**(同 `resolveHandled`,调用方可以无脑 setState)。
 */
export function ackByKey(notices: AppNotification[], key: string): AppNotification[] {
  if (!key) return notices
  let changed = false
  const out = notices.map((n) => {
    if (n.acked || n.key !== key) return n
    changed = true
    return { ...n, acked: true }
  })
  return changed ? out : notices
}

/**
 * 这些通知此刻各自挂着什么 `key`(去重)—— 「在 🔔 里删掉 ⇒ 把系统通知中心里那张也撤掉」
 * 要用它(见 App 里 `notify.dismiss` 的调用点)。
 *
 * 为什么是「展示副本的回收」而不是 ack:删掉一条记录之后,系统通知中心还留着一张横幅就是个
 * **孤儿** —— 点它会跳向一条已经不存在的通知。但删除**不该**改事件状态:你删掉一条
 * 「会议要开始了」的记录,会议并不会因此不开,秘书「需要你关注」里那一项照常挂着。
 */
export function keysOf(notices: readonly AppNotification[]): string[] {
  const out = new Set<string>()
  for (const n of notices) if (n.key) out.add(n.key)
  return [...out]
}

/**
 * 铃铛 + dock/任务栏角标数的是同一件事:**还挂在你头上的**未读 warn/error
 * (见 AppNotification.level 的注释)。
 * ⚠️ UX-1(2026-11-07)起 dock 上还要再加「停在卡上等你的对话条数」(主进程加,main/dock-badge.ts);
 *    这个函数还是 🔔 的数,也还是 dock 里**通知那一半**的唯一规则 —— 下面「只留一套」指的是这一半。
 *
 * 曾经是两套规则 —— 铃铛数"所有未读"、dock 数 warn 以上。于是每结束一轮对话铃铛就 +1,
 * 角标常年挂着两位数,真出事那一条淹在里面。只留一套。
 *
 * **`acked` 的也扣掉** —— 这是「一个事件多个出口」那件事在角标上的落点:你点了系统横幅
 * (或在秘书那边动了那一项),这条就不该再占着角标逼你**再点一次**。判据放在这里而不是
 * 各个出口各写一遍,理由同上:角标只能有一套规则。
 */
export function badgeCount(notices: AppNotification[]): number {
  return notices.filter((n) => !n.read && !n.acked && (n.level ?? 'info') !== 'info').length
}

/**
 * 这条通知还等着你处理吗 —— "带 src、那件事还在列表里、而且你还没回应过"。
 *
 * `liveSrc` 是秘书「需要你关注」的当前全量 id 集合(attention 事件每次都送全量)。
 *
 * ⚠️ `acked` 那一格是后加的(2026-09-15),但它不是补丁:这个判据的**唯一用途**是回答
 * "这条还占着角标吗" —— 面板上那颗「待处理」标、以及 `markSeen` 放不放过它,都是这一句话。
 * 而 `badgeCount` 早已把 acked 扣掉了。少了这一格,一条你已经回应过的通知会**一边不计角标、
 * 一边挂着「待处理」** ——「我明明看过了角标怎么还亮着」的镜像版,同样像个 bug。
 *
 * (「事情本身还没办完」是另一回事,由条目自己还在 attention 列表里表达 —— 那一条在秘书那边
 *  照常挂着、只是沉底变灰。🔔 这一面说的从来只是"要不要再点你一下"。)
 */
export function isPending(n: AppNotification, liveSrc: ReadonlySet<string>): boolean {
  return !!n.src && !n.acked && liveSrc.has(n.src)
}

/**
 * 「我已经办掉了」→ 从角标里扣掉。
 *
 * 带 src 的通知一旦在 `liveSrc` 里找不到了(待办办完/改期、IM 那条回了或点过表情、
 * 会议开始了、点了「知道了」、插件重新登录成功……),就把它标成已读 —— 它说的事已经不成立,
 * 继续点亮角标只会训练人无视角标。判定的地面真相刻意借用 attention 列表本身:那份列表已经
 * 有一整套"还成立吗"的校验(见 butler-attention 的 dueStillLive / dropReacted),
 * 这里不再自己发明一套。
 *
 * 没变就**原样返回同一个数组**(调用方可以无脑 setState,不会引起多余渲染)。
 *
 * ⚠️ 只在**确实收到过 main 的列表之后**调用:冷启动那一刻集合是空的,那时调用等于把所有
 * 待处理的提醒一次清光(useButler 用 `syncedRef` 守着这一点)。
 */
export function resolveHandled(notices: AppNotification[], liveSrc: ReadonlySet<string>): AppNotification[] {
  let changed = false
  const out = notices.map((n) => {
    if (n.read || !n.src || liveSrc.has(n.src)) return n
    changed = true
    return { ...n, read: true }
  })
  return changed ? out : notices
}

/**
 * 打开通知面板 = 「我看过了」,但**不等于「我办完了」**:还挂在「需要你关注」里的那些
 * (`isPending`)保持未读,角标继续亮着。
 *
 * 这是用户明确要的那条语义 —— 提醒过的事我处理完才该从角标里减掉,而不是瞄一眼就清零。
 */
export function markSeen(notices: AppNotification[], liveSrc: ReadonlySet<string>): AppNotification[] {
  let changed = false
  const out = notices.map((n) => {
    if (n.read || isPending(n, liveSrc)) return n
    changed = true
    return { ...n, read: true }
  })
  return changed ? out : notices
}

/**
 * 刚结束的这一轮是不是**没跑成**:从时间线尾部往前扫到本轮的用户气泡为止,看有没有
 * `result{ok:false}`(主进程只在失败时发 result —— 成功那条被刻意省掉了,因为正文已经是
 * 助手气泡)或 `notice{level:'error'}`(消费循环抛异常那条路)。
 *
 * 只扫本轮:上一轮失败过不该让这一轮也顶着「没跑完」。
 */
export function turnFailed(items: readonly ChatItem[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!
    if (it.kind === 'user') return false
    if (it.kind === 'result' && !it.ok) return true
    if (it.kind === 'notice' && it.level === 'error') return true
  }
  return false
}

/**
 * 这个下降沿是不是「这件事做完了」—— 不是的话横幅和 🔔 都不发(同 `endedByCompact` 那条)。
 *
 * 一轮正常收尾、名下却还有后台活(`bgLeft` = `bgCountOf(tab)`)⇒ 她只是派完子代理 / 后台命令
 * 先交回话筒,回报到了会把她叫醒接着干,真正的「做完了」是叫醒那一轮的下降沿。在这儿报
 * 「本轮已完成」,人回来一看子代理还在跑(2026-12-18 手机清单面板同一个病,桌面这边是通知)。
 *
 * 失败照报:出错了就是出错了,后台还有没有活都得让人知道。
 */
export function turnEndIsFinal(ok: boolean, bgLeft: number): boolean {
  return !ok || bgLeft === 0
}

export interface TurnEndInfo {
  /** 真正结束的那个 tab 的标题(不是当前可见的那个 —— 那是原来的 bug)。 */
  title: string | null
  /** 这一轮是不是正常收尾(失败/报错为 false)。 */
  ok: boolean
  /** 结束的 tab 就是你此刻在看的那个。 */
  wasActive: boolean
  /** 窗口有焦点(你人在这儿)。 */
  focused: boolean
  /** 这一轮跑了多久;拿不到就传 null(按"短"算)。 */
  durationMs: number | null
}

/**
 * 一轮结束要不要往通知记一条 —— 不记就回 null。
 *
 * - **失败永远记**('warn'):那是你回头要查的东西,哪怕当时就在看,也可能已经翻过去了。
 * - 成功只在"你当时没看到"时记('info'):窗口没焦点 / 结束的不是你正在看的那个 tab /
 *   这轮跑了超过 {@link LONG_TURN_MS}。你盯着时间线看它跑完,再记一条就是同一件事说两遍。
 *
 * (被你自己按停止中断的那一轮,主进程发的是 level=info 的「已停止。」而**没有** result 事件,
 * 所以在这里算 ok —— 而按停止的人必然就在屏幕前,自然也不会记。)
 */
export function turnEndNotice(info: TurnEndInfo): NoticeInput | null {
  const name = info.title ?? '对话'
  if (!info.ok) return { title: '任务没跑完', body: `${name} · 出错了,去对话里看看`, level: 'warn' }
  const unseen = !info.focused || !info.wasActive || (info.durationMs ?? 0) >= LONG_TURN_MS
  if (!unseen) return null
  return { title: '任务完成', body: `${name} · 本轮已完成`, level: 'info' }
}
