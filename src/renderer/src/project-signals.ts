// ─────────────────────────────────────────────────────────────────────────────
// 顶栏项目标签上那几颗点:每个项目此刻在发生什么。
// ─────────────────────────────────────────────────────────────────────────────
//
// 聚合的是**全部**标签,不只当前项目那几条 —— 这正是它存在的理由:后台项目里一条停在权限
// 卡上的对话会一直等下去,而会话标签条永远只画当前项目,那条对话在屏幕上不存在。
//
// ── 为什么从 App.tsx 里拆出来(2026-09-29)────────────────────────────────────
// 这里有两份东西必须读同一组字段:真正算信号的循环,和喂给 `useMemo` 的那份**轻量签名**。
// 签名不是性能优化的附属品,它是重算的**唯一触发条件** —— 加了新判据却忘了加进签名,
// useMemo 就一直返回上一份,新判据永远不生效。那种坏法没有报错、类型全对,现场表现只是
// "改了但不亮"。接后台计数(`Tab.bgTasks`)那次差点就只改了一半。
//
// 所以这里不靠注释提醒,靠结构:两边都只从 {@link tabFacts} 取事实。要加判据就改那一个
// 函数,签名和计算同时跟着走,漂不开。
//
// 纯函数、不碰 React —— 也是为了这几条判据能被单测直接钉住(在 App.tsx 里它们测不到:
// 那个文件是 9000 行、一进来就要电视桥和一堆 mock)。

import { bgCountOf, planPending, type Tab } from './chat-types'

/** 一个项目标签除了名字之外要显示的东西:那三件发生在你**没在看**的项目里的事。 */
export interface ProjectSignals {
  /** 它有一路 dev server 在跑(否则就是一条看不见的 `npm run dev`)。 */
  dev: boolean
  /**
   * 它名下有一条对话在办事 —— **含后台**:主循环闲着、但还有子代理/后台命令在跑的那种
   * 也算(`Tab.bgTasks`)。
   *
   * 会话标签条把这两档分开画(前台一段亮弧快转、后台只剩轨道慢转),项目条这一层**刻意
   * 合并**:它是粗粒度总览,只回答"这个项目里有没有东西会被关掉切断",点进去才看得到是
   * 哪条对话、什么活。在这儿再分两档,信息密度和它的定位不匹配 —— 而且它是一颗**点**,
   * 没有"弧"可以拿来区分。
   *
   * 它同时是「关项目要不要拦一下」的判据(见 {@link projectBusy}):关项目会 sweep 掉它
   * 名下全部 session,后台那几件活一样跟着死。
   */
  busy: boolean
  /**
   * 它名下有一条对话**卡在等你** (权限卡 / 提问)。这一条曾经是完全看不见的:一个停住的
   * 提示会永远等下去,而标签条只画当前项目的对话。
   */
  attention: boolean
  /**
   * 上面两个 bool 的**计数版**,给「移出列表」那道确认用 —— 那是不可撤销的一步,
   * 「有对话在跑」和「有 3 条对话在跑」说服力差一个量级。
   *
   * ⚠️ **刻意和 bool 并存,不合成一个 number**:`busy`/`attention` 在 JSX 里是
   * `{s.attention && <span/>}` 这种写法,换成 number 之后 0 会被 React 原样渲染成一个
   * 「0」—— 而 TS 不会响(number 是合法的 ReactNode)。两个字段在同一个循环里同时赋值,
   * 不存在漂移。
   */
  busyTabs: number
  attentionTabs: number
  /** 这个项目在 Selena 里有几条对话标签 —— 移出会让它们消失(磁盘上的记录不动)。 */
  tabCount: number
}

/**
 * 一条标签**对项目信号有贡献的全部事实**。签名和计算都只读这里,所以两边漂不开。
 *
 * 判据要加就加在这儿。
 */
function tabFacts(t: Tab): { pid: string; busy: boolean; attention: boolean; dev: boolean } {
  return {
    pid: t.projectId ?? '',
    busy: t.running || bgCountOf(t) > 0,
    // ⚠️ ExitPlanMode 的方案不进 `t.perms`(见 planPending 的注释),漏了这一条的话,后台项目
    // 里卡在「等你确认方案」的对话在项目条上会显示成「busy」而不是「attention」。
    attention: t.perms.length > 0 || t.asks.length > 0 || planPending(t),
    // 那颗绿点的证据源换了(I4:DevServerManager 没了)。以前是主进程那个 dev server 的
    // 状态,现在是「有没有一个预览标签还绑着一路没退出的 pty」—— 同一件事的直接观测:
    // 服务是工具条上那条命令起的,命令退出时 `stopped` 会被标上(见 terminal.onExit)。
    dev: t.rightTabs.some((rt) => rt.kind === 'site' && rt.termId && !rt.stopped)
  }
}

/**
 * `tabs` 在信号这个维度上的**轻量投影**,当 `useMemo` 的依赖用。
 *
 * 流式期间 `tabs` 整个数组的引用每 16ms 变一次(见 FLUSH_MS),但这几样几乎从不跟着打字变
 * —— 用这份签名当依赖,下面那个 Record 才只在信号真的变了的时候重建,顶栏吃得到稳定引用。
 *
 * 全是 bool(不是 `perms.length` 那样的计数):`busyTabs`/`attentionTabs` 数的是**标签数**
 * 不是卡片数,所以同一条标签上多一张权限卡不该触发重算。
 */
export function tabSignalsSignature(tabs: readonly Tab[]): string {
  return tabs
    .map((t) => {
      const f = tabFacts(t)
      return `${f.pid}:${f.busy ? 1 : 0}:${f.attention ? 1 : 0}:${f.dev ? 1 : 0}`
    })
    .join('|')
}

/** 每个项目一份信号。列出来的项目即使一条标签都没有也会有一份全 false 的底子。 */
export function projectSignalsOf(
  projectIds: readonly string[],
  tabs: readonly Tab[]
): Record<string, ProjectSignals> {
  const out: Record<string, ProjectSignals> = {}
  for (const id of projectIds) {
    out[id] = { dev: false, busy: false, attention: false, busyTabs: 0, attentionTabs: 0, tabCount: 0 }
  }
  for (const t of tabs) {
    const f = tabFacts(t)
    const s = f.pid ? out[f.pid] : undefined
    if (!s) continue
    s.tabCount++
    if (f.busy) {
      s.busy = true
      s.busyTabs++
    }
    if (f.attention) {
      s.attention = true
      s.attentionTabs++
    }
    if (f.dev) s.dev = true
  }
  return out
}

/**
 * 这个项目此刻在干活吗 —— 一条对话正在跑(含后台),或者一条停在那儿等你回答。两种都意味着
 * 关掉它会**切断**点什么。
 *
 * ⚠️ **一处判据,两个调用方**:标签条上点 ×,和 leader 的 `p d`。两边各写一遍的话,它们会
 *   在某一次改动里分叉,而分叉之后的表现是「鼠标点会拦一次、快捷键不拦」—— 一个只有按快捷
 *   键的人才撞得到、而且撞到时已经把对话掐断了的口子。
 */
export function projectBusy(signals: Record<string, ProjectSignals>, id: string): boolean {
  const s = signals[id]
  return !!s && (s.busy || s.attention)
}
