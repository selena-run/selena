// ─────────────────────────────────────────────────────────────────────────────
// 「AI 写完网页,右侧自动打开」的判定 —— 纯函数,不碰 React / IPC,所以能直接单测。
// ─────────────────────────────────────────────────────────────────────────────
//
// 对齐的是「方案」的既有待遇:ExitPlanMode 的方案会自己在右侧摊开(App.tsx 的
// onPermissionRequest),而生成物 html 以前要用户自己去点「载入最新产物」——同一件事
// (AI 做完了,给你看)却只有一半是自动的。
//
// ## 为什么在**一轮结束**时才开,而不是写完就开
//
// tool 的 `change` 只挂在 **start** 事件上(见 agent-events.ts):那一刻工具还没执行,
// 文件根本还没落盘,立刻加载会看到上一版、或者半截文件。而且 AI 写完 html 常常再改两轮
// CSS,每次都跳一下就是闪。所以这里只负责「记住这一轮写过哪个」,由 `kind:'result'`
// 那一下统一触发 —— 取**最后一个**,那正是它最终想给你看的东西。
//
// ## 为什么不复用 preview:load-latest
//
// 那个按 mtime 扫全树。跑一次构建,`dist/` 里的产物比 AI 刚写的 demo 更新,自动预览就
// 会打开一个你没让它做的页面。指名道姓比"最新"准 —— 见 preview-ipc 的 load-file。

import type { AgentEvent } from '../../shared/agent'
import type { RightTab } from './chat-types'

const HTML_RE = /\.x?html?$/i

/**
 * 依赖/报告目录里的 html 不算生成物:`coverage/` 每跑一次测试就整片重写(lcov-report 是
 * 几百个页面),`node_modules/` 里的更是别人的东西。latest-html.ts 出于同样的理由跳过它们。
 * 这里只挡最吵的两个 —— 判据是"AI 显式 Write/Edit 了它",本就比 mtime 扫描窄得多。
 */
const NOISE_RE = /(^|[/\\])(node_modules|coverage)[/\\]/

/**
 * 这条事件是不是「AI 写了一个网页」?是则给出它的路径(Write/Edit/MultiEdit 都算,
 * `change` 只在 start 事件上有),否则 null。
 */
export function htmlWriteFrom(ev: AgentEvent): string | null {
  if (ev.kind !== 'tool' || ev.status !== 'start') return null
  const path = ev.change?.filePath ?? ''
  if (!path || !HTML_RE.test(path) || NOISE_RE.test(path)) return null
  return path
}

/** 「AI 新写了一份文档」认得的扩展名。只认**文档**,不认源码 —— 见 docWriteFrom。 */
const DOC_RE = /\.(md|markdown|txt)$/i

/**
 * 这条事件是不是「AI **新建**了一份文档」?是则给出路径,否则 null。
 *
 * ## 和 {@link htmlWriteFrom} 的两处不同,都是刻意的
 *
 * ① **只认新建(`change.created`,即 Write)**,改已有的不算。判据是"这是不是给你看的产出":
 *    新写一份方案/报告 = 是;顺手改一行 CLAUDE.md、往 backlog 里补一条 = 不是。少了这一条,
 *    AI 每改一次 README 都要弹一次面板,那比不开还烦。
 *
 * ② **不认源码**。AI 一轮改五个 .ts 是常态,每个都弹等于没法用。文档是低频且明确"写给人读"
 *    的东西 —— 这也是为什么白名单只有 md/markdown/txt。
 */
export function docWriteFrom(ev: AgentEvent): string | null {
  if (ev.kind !== 'tool' || ev.status !== 'start') return null
  if (!ev.change?.created) return null
  const path = ev.change.filePath ?? ''
  if (!path || !DOC_RE.test(path) || NOISE_RE.test(path)) return null
  return path
}

/**
 * 这条事件是不是「她**新建**了一个文件」?是则给出路径(绝对路径,`change` 只在 start
 * 事件上有),否则 null。给 `⌥M p f` 的「新文件」那一档采集用(见 renderer/frecency.ts)。
 *
 * 住在这个文件里,是因为它和上面两个 `*From` 读的是**同一个事件形状**、用的是**同一份
 * NOISE_RE**;分家的下场是哪天 `change` 挪了位置只有一半跟着改。但闸门比它们都松:
 *
 * · **不筛扩展名**。那两个要决定"值不值得抢你的屏幕",所以只认 html / md;这一档只是往
 *   一个候选列表里加一行,而她刚新建的 `.ts` 你同样可能马上要去看。
 * · **`created` 还是要**(即只认 Write 新建,不认 Edit)。她一轮 Edit 五个文件是常态,
 *   采进来「新文件」就成了一份 diff 清单 —— 改过的文件另有一条路影响排序(rankMatches
 *   的 recency 加权),不必占这一档的行。
 */
export function createdFileFrom(ev: AgentEvent): string | null {
  if (ev.kind !== 'tool' || ev.status !== 'start') return null
  if (!ev.change?.created) return null
  const path = ev.change.filePath ?? ''
  if (!path || NOISE_RE.test(path)) return null
  return path
}

/**
 * 这次自动预览该落在哪个 site tab 上:优先**当前激活的那个**(用户正看着它,换内容比
 * 另开一个更少打扰),否则这个会话第一个 site tab;一个都没有就返回 null —— 由调用方
 * 新建一个 id。和 openLink 走的是同一条选法。
 */
export function pickSiteTabId(rightTabs: readonly RightTab[], activeRightId: string | null): string | null {
  const active = rightTabs.find((rt) => rt.id === activeRightId)
  if (active?.kind === 'site') return active.id
  return rightTabs.find((rt) => rt.kind === 'site')?.id ?? null
}
