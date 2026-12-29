// 「她此刻在不在干活」—— 手机端的**全局**电平。
//
// 为什么是全局:表达"正在工作"的东西从值班条(每屏一条胶囊)搬到了**品牌条带**,而条带是
// 整个壳共用的一条(main.ts 里 `#brand`,三屏都在它底下)。所以判据必须是"她在不在干活",
// 而不是"你正在看的这一段在不在跑" —— 你在待办屏站着的时候她照样在办事,那时条带就该在流。
//
// 三件不显然的:
//
// ① **busy 是边沿,所以这里必须记电平。** 一轮只发两条(开跑 true、结束 false),中间几分钟
//    一条都没有。主进程那边同一个道理、同一个坑,见 src/main/run-busy.ts(手机端不能直接
//    复用它:那是 main 的进程内状态,手机只能从网线上看)。
//
// ② **连上时必须先要一份"现在谁在跑"**(`runs.busy`)。手机是**中途入场**的:iOS 丢弃后台
//    标签页、锁屏挂 socket,每次回来都是新的一次入场。只靠边沿的话,一段已经跑了五分钟的
//    对话在手机上永远显示成"闲着" —— 这正是值班条那版栽过的洞(432c628)。
//
// ③ **按 runId 记进 Set,不是一个布尔。** 同时有好几段在跑(几个对话 + 秘书后台巡视),
//    一个布尔会被"其中一段结束"给关掉,而她其实还在忙。Set 空了才算闲。
//
// ⚠️ **秘书那段(BUTLER_RUN_ID)也算在干活。** 她后台巡视消息也是在办事,而条带是全局的 ——
//    "只有你正看着的这段才算"会让"她在忙"这件事取决于你站在哪一屏,那不是真相。
//
// ④ **后台活是第二个 Set,不能并进第一个**(2026-09-29 补)。她派出去一个子代理之后这一轮
//    就结束了 —— `busy:false` 照发,而子代理还要再跑两分钟。那两分钟里条带本来是熄的。
//    补法是再听一条 `bg-tasks`(SDK 的后台任务**电平**,整份替换),两个 Set 任一非空就算在忙。
//    并成一个 Set 不行:那条 `busy:false` 边沿会把同一个 runId 删掉,等于没补。
//    两个 Set 的收尾信号也不一样 —— 边沿那个靠 `busy:false` 清,电平这个靠"空集"清,
//    另外 `session`(= 那段对话换了个新的 CLI 进程)要单独清一次:新进程**不会**主动发一条
//    空集打底,不清的话上一个进程留下的计数永远没人推翻(同 main/bg-work.ts 纪律③)。

import type { RunsBusyReply } from '@shared/remote'

/**
 * 品牌条带那一条的 class。**纯判断**,所以钉得住 —— 而它管的事恰恰是"改错了不会报错、
 * 只会让人觉得哪儿不太对"那类:该流的时候不流(她在忙你看不出来)、不该流的时候一直流
 * (它在说假话)。
 *
 * ⚠️ 基础 class 必须留着:`--work` 那条规则只给高光层和动效,底图那道紫→金渐变、2px 的
 *    高度、左右边距全在 `.brandline` 上 —— 换掉而不是追加,条带会当场消失。
 */
export function brandClass(active: boolean): string {
  return active ? 'brandline brandline--work' : 'brandline'
}

/** 一条 agent 事件里认得出的 busy 边沿。认不出的返回 null(不是 false —— 那会被当成"停了")。 */
function edgeOf(ev: unknown): { runId: string; busy: boolean } | null {
  const p = ev as Record<string, unknown> | null
  if (!p || p['kind'] !== 'busy') return null
  const runId = p['runId']
  if (typeof runId !== 'string' || !runId) return null
  // 整理记忆的收尾不是一轮的终点(自动压缩发生在一轮中间,判据见 shared/agent-events 的 busy)。
  // 当**认不出**处理而不是当"停了":条带在压缩那几秒里照常流着 —— 她确实还在忙,而且电脑那头
  // 的电平(main/run-busy)也是这么记的,两边不该说两套话。
  if (p['busy'] !== true && p['reason'] === 'compact') return null
  return { runId, busy: p['busy'] === true }
}

/**
 * 一条 `bg-tasks`(后台任务**电平**)里认得出的东西。认不出返回 null。
 *
 * 返回的是**件数**,不是布尔:0 件是个有意义的值(= 全干完了),而 `null` 是"这条不是它"。
 * `ambient` 那些(SDK 说宿主应当排除在活动指示之外的杂活)不计 —— 一次后台整理记忆
 * 不该让条带长亮。
 */
function bgLevelOf(ev: unknown): { runId: string; n: number } | null {
  const p = ev as Record<string, unknown> | null
  if (!p) return null
  const runId = p['runId']
  if (typeof runId !== 'string' || !runId) return null
  // 换了 CLI 进程 ⇒ 上一个进程名下的后台活跟着没了,当 0 件处理(见头注④)。
  // ⚠️ 只认 `procStart`:`session` 每一轮都来,同一个进程里的那几条是"没这条"(见 agent-events)。
  if (p['kind'] === 'session') return p['procStart'] === false ? null : { runId, n: 0 }
  if (p['kind'] !== 'bg-tasks') return null
  const tasks = p['tasks']
  // 载荷来自网线,UNTRUSTED:形状不对**当空集**而不是当"没这条" —— 收到这条就说明后台
  // 状态变了,这时维持旧值比归零更容易把条带卡在长亮。
  if (!Array.isArray(tasks)) return { runId, n: 0 }
  return { runId, n: tasks.filter((t) => !(t as Record<string, unknown> | null)?.['ambient']).length }
}

export class BusyLevel {
  /** 这一轮在跑的(边沿:`busy`)。 */
  private readonly running = new Set<string>()
  /** 名下还有后台活的(电平:`bg-tasks`)。**刻意是第二个 Set**,理由见头注④。 */
  private readonly bg = new Set<string>()

  /** 她在不在干活 —— 两条电平任一非空。 */
  active(): boolean {
    return this.running.size > 0 || this.bg.size > 0
  }

  /**
   * 连上/重连时灌一份地面真相(`runs.busy` 的回包)。**整份替换**,不是合并 ——
   * 断线期间结束掉的那些必须消失,否则条带会永远流着。
   *
   * 载荷来自网线,一律 UNTRUSTED:不是数组、元素不是字符串的一律无视。
   *
   * @returns 活跃状态有没有翻转(翻了才值得重画顶栏)
   */
  seed(payload: unknown): boolean {
    const was = this.active()
    // ⚠️ 键名走 shared 的 `RunsBusyReply`(**别手写字符串**:两边各写一遍,改了一边另一边
    //    静默失效 —— 读不到就当"没人在跑",条带永远不流而且一行错都不打)。
    //    值仍然当 UNTRUSTED 夹一遍:类型只管键名,管不住网线那头真给了什么。
    const reply = payload as Partial<RunsBusyReply> | null
    fill(this.running, reply?.runs)
    // `bg` 是 2026-09-29 加的可选字段:老电脑端不给 ⇒ 空 Set ⇒ 退回旧行为(少算后台),
    // 而不是把上一次的残留留在那儿长亮。
    fill(this.bg, reply?.bg)
    return this.active() !== was
  }

  /**
   * 收到一条 `agent:event`。
   *
   * @returns 活跃状态有没有翻转。**只有翻转才返回 true** —— 事件流里每一条 delta 都会走到
   *   这儿(一轮几百条),每条都重画顶栏是白烧电,而且录音期间重画整页是这个文件头上写着的禁忌。
   */
  note(ev: unknown): boolean {
    const edge = edgeOf(ev)
    const lvl = edge ? null : bgLevelOf(ev)
    if (!edge && !lvl) return false
    const was = this.active()
    if (edge) {
      if (edge.busy) this.running.add(edge.runId)
      else this.running.delete(edge.runId)
    } else if (lvl) {
      if (lvl.n > 0) this.bg.add(lvl.runId)
      else this.bg.delete(lvl.runId)
    }
    return this.active() !== was
  }

  /** 断开时清空 —— 断着的时候"她在不在忙"是不知道的,而**不知道不能画成在忙**
   *  (那条会一直流着,而它说的是假话)。重连后由 seed() 说真相。 */
  reset(): boolean {
    const was = this.active()
    this.running.clear()
    this.bg.clear()
    return was
  }
}

/** 整份替换一个 Set。载荷来自网线,UNTRUSTED:不是数组、元素不是字符串的一律无视。 */
function fill(set: Set<string>, ids: unknown): void {
  set.clear()
  if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string' && id) set.add(id)
}
