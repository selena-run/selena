// ─────────────────────────────────────────────────────────────────────────────
// 关掉一条**还在办事**的对话:先欠着那一刀,几秒之后再落。
// ─────────────────────────────────────────────────────────────────────────────
//
// 病根:`closeTab` 是**不可逆**的 —— 它当场 `agent.closeSession(id)`,那条会话的子进程连同
// 它转到后台的活儿(子代理 / 后台 bash / workflow)一起死。⌘⇧T 能把标签搬回来,但搬回来的
// 是个空壳:`sessionId` 还在(下一轮 resume 得回上下文),正在跑的那些**没了**。
//
// 而"这条还有活在跑"这件事,在标签上一直很不显眼(第三档状态位 `Tab.bgTasks` 是 2026-09-29
// 才补的),⌘W 又紧挨着 ⌘Q/⌘T。于是"随手关掉一条正在办事的对话"是个真实、频繁、且**当场
// 没有任何反馈**的事故。
//
// 2026-10-21 补的第二刀:判据本身会漏。`running` 这个电平在一轮中间会被误清,于是"正在
// 输出的对话"照样走了"闲着的"那条路 —— 当场掐、连浮条都没有。判据现在还认一枚不会塌陷的
// 时刻(`Tab.lastLiveAt`),理由写在下面 needsCloseGrace 上。
//
// ── 为什么是宽限期,不是确认框 ────────────────────────────────────────────────
// 确认框把成本摊给**每一次**关闭(包括压倒性多数的"关一条闲着的"),而事故只占其中极小一撮。
// 宽限期反过来:不打断任何一次关闭,只是把那一刀往后推几秒,给出一条可以点也可以不理的
// 浮条。代价是这几秒里那条会话仍然占着子进程 —— 对一个本来就要留着后台任务的场景来说,
// 这恰恰是想要的。
//
// ── 已知边界(刻意的,不是漏做)───────────────────────────────────────────────
// 宽限期里那条标签**已经从 `tabs` 里摘掉了**(只有 session 还活着),所以这几秒内到达的
// agent 事件没有落点、会被丢弃。撤销回来之后:
//   · 那几秒的流式输出在记录里是个空洞 —— 正文得等下一次 resume 才补得回;
//   · `running` 不还原(沿用 `restoreClosedAt` 一贯的做法):它有自愈 —— 真还在跑的话,
//     下一条有实质内容的事件会把它抬回 true(chat-log 的 `meansRunning`);
//   · `perms` / `asks` **要还原**:它们没有自愈这条路。主进程那头还在等回答,丢了就是
//     一个永远等下去的子进程。这一条只在"撤销成功"(= session 真的还活着)时成立。
// 换成"宽限期里把 tab 留在 state 里、只是不画出来"能根治这个空洞,但 `tabs` 的消费点散在
// 五个文件里(App/useTabs/useRightPane/project-strip + 落盘),漏过一处就是一条幽灵标签 ——
// 那种坏法在屏幕上看不出来。相对现状(session 当场就死)这里已经是纯改善,先停在这一档。

import { bgCountOf, type Tab } from './chat-types'

/**
 * 欠着那一刀的时长。
 *
 * 8 秒:够看清浮条、伸手点一下(误关的人通常在按下的瞬间就知道自己错了),又不至于让一条
 * 真要关的会话在后台多占几十秒子进程。别调到 3 秒以下 —— 浮条本身淡入就要一档时间,
 * 再短的话人还没看清它就没了,等于没有这个功能。
 */
export const CLOSE_GRACE_MS = 8000

/** 欠着的那些刀:tabId → 定时器 + 到点要执行的动作。 */
const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; kill: () => void }>()

/**
 * 一枚「她还在产出」的时刻能撑多久。超过这个岁数就不算数了。
 *
 * 它守的**不是**"这一轮有没有结束"—— 那件事由权威收工清掉那枚时刻(chat-log 的 busy 分支)。
 * 这个窗口只兜一种病:`result` 根本没来(子进程崩了 / 事件在半路丢了),那枚时刻就会永远
 * 挂着,而后果和后台计数当年数错边沿那次一模一样 —— 每一次 ⌘W 都白走一遍 8 秒宽限期
 * (见 chat-types 的 `bgTasks`)。所以必须有个上限。
 *
 * 5 分钟:下限由**两条产出事件之间最长的合理间隔**定 —— 一次自动压缩从上一个 token 到收尾
 * 可以跑好几分钟,而那整段时间这一轮都还活着。取太短 = 回到今天要修的这个 bug。
 */
export const LIVE_WINDOW_MS = 5 * 60_000

/**
 * 这条关掉之前值不值得给宽限期。
 *
 * 三个判据,**彼此不能互相代替**:
 *   · `running` —— 这一轮在跑。最常见,但它**会在一轮中间塌陷**(见下),所以不能只认它;
 *   · `bgTasks` —— 主循环闲着、后台还有活。这是这个功能最初存在的理由;
 *   · `lastLiveAt` —— 她最近还在产出。补的正是第一条塌陷的那几秒。
 *
 * ── 为什么非要第三条 ────────────────────────────────────────────────────────
 * `running` 是喂输入框的电平,它**刻意宁可误清**:一轮中途至少三条路会把它打成 false
 * (自动压缩的 `compact_result`、SDK 的 `session_state_changed: idle`、关项目那次兜底),
 * 再靠"下一条产出事件把它抬回来"自愈(chat-log 的 `applyEvent`)。对"转不转圈"来说这个
 * 取舍是对的 —— 误清只是噪音。
 *
 * 可这道闸后面是个**不可逆**的动作(当场掐 session),而误清的那一瞬间,恰恰就是人看着
 * 「思考中…」伸手去关的那一瞬间:2026-10-21 用户实测 —— 关掉一条正在输出的对话,连浮条
 * 都没有、session 当场就死。拿一个刻意偏向误清的信号去守不可逆的动作,这是方向错了,
 * 不是阈值错了。`lastLiveAt` 只往前走、只有权威收工(带 `turnEnd` 的 busy:false / 报错的
 * `result`)清得掉,正是这里要的那种信号。
 *
 * `now` 可注入 —— 单测要能把窗口走过去,而 `Date.now()` 在这个函数里是唯一的外部输入。
 */
export function needsCloseGrace(
  tab: Pick<Tab, 'running' | 'bgTasks' | 'lastLiveAt'>,
  now: number = Date.now()
): boolean {
  if (tab.running || bgCountOf(tab) > 0) return true
  return tab.lastLiveAt != null && now - tab.lastLiveAt < LIVE_WINDOW_MS
}

/**
 * 浮条上那句话 —— **说清楚牺牲的是什么**,不是「已关闭」。
 *
 * 「已关闭 · 撤销」这种写法在这儿不够:人要在几秒内判断"要不要按",而判断的依据正是
 * "关掉它会掐掉什么"。后台那几件活尤其要点名 —— 它们是这个功能存在的理由。
 *
 * ⓘ 兜底那句「正在跑」同时服务于**电平塌陷**那一路(`running` 已经误清、但 `lastLiveAt` 说
 *   她还在产出,见 needsCloseGrace)。那句话在那一路上依然是实话 —— 真停下来的那一刻走的是
 *   带 `turnEnd` 的 busy:false,它会把时刻清掉,根本到不了这里。别把它改成"刚才在跑"之类的
 *   弱化说法 —— 真报成了"正在跑"而其实没跑,该查的是清零那一路漏了(2026-10-30 那次就是)。
 */
export function closeGraceText(tab: Pick<Tab, 'running' | 'bgTasks'>): string {
  const n = bgCountOf(tab)
  if (n > 0 && tab.running) return `关掉了一条在跑的对话,它后台还有 ${n} 件活`
  if (n > 0) return `关掉了一条对话,它后台还有 ${n} 件活在跑`
  return '关掉了一条正在跑的对话'
}

/**
 * 欠下一刀。`ms` 到点之后执行 `kill`,期间 {@link cancelKill} 可以把它撤掉。
 *
 * 同一个 tabId 再来一次 ⇒ 以后一条为准(先把前一条撤掉)。这不该发生 —— 标签 id 单调递增、
 * 关掉的不会回来 —— 但真撞上时"两把刀都留着"会让撤销只拦下其中一把,而另一把照样落下。
 */
export function scheduleKill(tabId: string, kill: () => void, ms: number = CLOSE_GRACE_MS): void {
  cancelKill(tabId)
  const timer = setTimeout(() => {
    pending.delete(tabId)
    kill()
  }, ms)
  pending.set(tabId, { timer, kill })
}

/**
 * 撤销那一刀。
 *
 * 返回值有语义,别丢:`true` = 真的拦住了 ⇒ **那条会话从头到尾没有被掐**,它的后台任务、
 * 待回答的权限请求都还在。`false` = 没有这条待办(要么它压根没进宽限期,要么已经落刀了)⇒
 * 还原出来的是个空壳,按老规矩来。
 */
export function cancelKill(tabId: string): boolean {
  const e = pending.get(tabId)
  if (!e) return false
  clearTimeout(e.timer)
  pending.delete(tabId)
  return true
}

/**
 * 把还欠着的刀**立刻**落下。`pick` 缺席 = 全部;给了就只落它挑中的那些。
 *
 * 用在"这批会话反正都要没了"的路口(关闭项目 / 移出列表)。不这么做的话那几个子进程会一直
 * 活到定时器到点,而那时候标签、项目都已经不在了 —— 没有任何人还能撤销它们,浮条上那颗
 * 「撤销」按回来的也只是个空壳。
 *
 * ⚠️ `pick` 不是可有可无的讲究:关项目 A 不该把项目 B 里正在宽限的那条对话一起掐了。
 *    那种错在屏幕上完全看不出来 —— B 的标签早就不在条上(它正在宽限期里),人只会在几分钟
 *    后发现那条对话回不来了,而且想不到是刚才关了另一个项目。
 */
export function flushKills(pick?: (tabId: string) => boolean): void {
  for (const [id, e] of [...pending]) {
    if (pick && !pick(id)) continue
    clearTimeout(e.timer)
    pending.delete(id)
    e.kill()
  }
}

/** 此刻欠着刀的那些 tabId。给测试和排查用。 */
export function pendingKillIds(): string[] {
  return [...pending.keys()]
}

/** 单测之间清干净(同 run-busy 的 `__resetRunBusyForTest`)。**不执行**那些 kill。 */
export function __resetCloseGraceForTest(): void {
  for (const e of pending.values()) clearTimeout(e.timer)
  pending.clear()
}
