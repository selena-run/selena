import { CH } from '../shared/api/channels'
// 「这段对话名下还有几件**后台**活」—— 和 run-busy.ts 并排的第二条电平。
//
// ## 为什么不能并进 run-busy
//
// `busy` 回答的是「**这一轮**在不在跑」:用户说一句 → `busy:true`,她答完 → `busy:false`。
// 而后台任务(子代理、后台命令、workflow)是**跨轮**的 —— 她派出去一个 Explore 子代理、
// 这一轮就结束了,子代理还要再跑两分钟。那两分钟里 `isRunBusy()` 是 false,而她确实在办事。
//
// 桌面那头 2026-09-29 已经补过同一个洞(`Tab.bgTasks` + 标签上那圈慢转的轨道);这个文件是
// 它在主进程的对应物,给**手机**用:品牌条带那条流光问的是"她在不在忙",只听 `busy` 的话,
// 派完子代理的那两分钟条带是熄的 —— 和值班条那版栽过的洞(432c628)同一类,只是换了个入口。
//
// ## 三条纪律(和渲染层 chat-log.ts 的 `bg-tasks` 那格是同一套,别只改一边)
//
// ① **`bg-tasks` 是电平,整份替换,不是增量。** SDK 每次变更都重发全集(`sdk.d.ts` 的
//    `background_tasks_changed`),所以收到一条就直接覆盖 —— 空集也要收,那正是"全干完了"。
//
// ② **绝不拿它去和 `subtask` 的边沿对账。** SDK 明写这两条流不保证配对:边沿漏一条终止
//    bookend 是**已知会发生**的,那正是桌面那圈图标之前卡住不消失的根因。电平自己说了算。
//
// ③ **`session` 事件 ⇒ 这一段清零。** 电平是**每个 CLI 进程**的,而 CLI 起来时**不会**主动
//    发一条空集打底。换句话说重开一次会话之后,上一个进程留下的那个非零计数没有任何东西会
//    来推翻它 —— 留着就是一条永远"在忙"的假电平。复位信号是 `session` 事件,但**只认
//    `procStart !== false` 的那条**:它来自 `system/init`,而 init 每一轮都发,每条都清零
//    会把还在跑的后台活抹掉(2026-10-30,见 agent-events 的 `session`)。

/** 一件后台活 —— 字段原样取自 `bg-tasks` 快照(ambient 的已经滤掉了,所以不带那个标)。 */
export interface BgWorkTask {
  taskId: string
  taskType: string
  description: string
}

/**
 * runId → 此刻那份非 ambient 的后台清单。**只记非空的**,归零直接删。
 *
 * 存整份清单而不只是件数:渲染层重载之后要拿它把 `Tab.bgTasks` 原样灌回去(见
 * {@link bgWorkSnapshot}),标签悬停提示要的是每件活的描述,光一个数画不出来。
 */
const bg = new Map<string, BgWorkTask[]>()

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/**
 * 从一条广播里认后台活。挂在 `broadcast()` 那唯一的咽喉上,同 `noteBroadcastForBusy` ——
 * 理由一样:所有 agent 事件都从那儿过,挂在这里一条不漏。
 *
 * 非 `agent:event`、认不出的载荷一律无视(它是个旁听的,不是过滤器)。
 */
export function noteBroadcastForBgWork(channel: string, payload: unknown): void {
  if (channel !== CH.agent.event) return
  const p = payload as Record<string, unknown> | null
  if (!p) return
  const runId = p['runId']
  if (typeof runId !== 'string' || !runId) return
  // ③ 新的 CLI 进程 ⇒ 上一个进程的后台活跟着它一起没了。
  if (p['kind'] === 'session') {
    if (p['procStart'] !== false) bg.delete(runId)
    return
  }
  if (p['kind'] !== 'bg-tasks') return
  const tasks = p['tasks']
  // 形状不对**当空集**而不是当"没这条":`bg-tasks` 是电平,收到它就说明后台状态变了;
  // 这时候维持旧值比归零更容易卡住。
  // ambient 那些(SDK 说宿主"应当排除在活动指示之外"的杂活)不算 —— 算进去的话条带会因为
  // 一次后台整理记忆就长亮。和渲染层 chat-log.ts 的 `bg-tasks` 那格同一个过滤口径。
  const live: BgWorkTask[] = Array.isArray(tasks)
    ? tasks
        .filter((t) => !(t as Record<string, unknown> | null)?.['ambient'])
        .map((t) => {
          const o = (t ?? {}) as Record<string, unknown>
          return { taskId: str(o['taskId']), taskType: str(o['taskType']), description: str(o['description']) }
        })
    : []
  if (live.length > 0) bg.set(runId, live)
  else bg.delete(runId)
}

/** 这段对话名下还有后台活吗。不认识的 runId = 没有(而不是"不知道")。 */
export function hasBgWork(runId: string): boolean {
  return (bg.get(runId)?.length ?? 0) > 0
}

/**
 * 会话被控制面确认彻底没了时调——同 `run-busy.ts` 的 `clearRunBusy`,理由也一样:
 * 这张表唯一的自愈路径(`session` 事件 / 收到空集)都要靠那条 CLI 进程自己还活着才发得出来。
 * 进程已经被判死刑(窗口关了/项目移除/重新登录拆会话/远程连接判它已死)的话,没有任何东西
 * 会再来推翻这条记录——不调这个就是一条永远 >0 的孤儿计数。
 */
export function clearBgWork(runId: string): void {
  bg.delete(runId)
}

/** 名下还有后台活的那些 —— 给**中途入场**的客户端灌初值用(同 `busyRunIds`)。 */
export function bgWorkRunIds(): string[] {
  return [...bg.keys()]
}

/**
 * 每段对话此刻那份后台清单 —— 给**桌面渲染层重载之后**灌初值用(`agent:live-levels`)。
 *
 * 为什么非要主进程给:`bg-tasks` 是电平,成员不变就不会再发;`Tab.bgTasks` 不落盘
 * (chat-log 的 toPersistedTab),`catchUp` 对同一个 webContents 的重载什么都不补
 * (fanout 的 windowStart 还是最早建窗那一刻)。于是渲染层一重载 —— ⌘R、根错误边界的
 * 「重新载入」、更新后懒加载扑空把整窗打进根边界(2026-12-01 实测就是这条)—— 正在跑的
 * 后台活从标签、悬停提示、项目「活跃」上同时消失,直到某件活结束 SDK 重发一份全集。
 *
 * 给的是拷贝:调用方拿去改不会动到这张表。
 */
export function bgWorkSnapshot(): Array<{ runId: string; tasks: BgWorkTask[] }> {
  return [...bg].map(([runId, tasks]) => ({ runId, tasks: tasks.map((t) => ({ ...t })) }))
}

/** 测试用 —— 生产里这是进程级单例。 */
export function __resetBgWorkForTest(): void {
  bg.clear()
}
