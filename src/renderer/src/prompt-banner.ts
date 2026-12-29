// 「卡在等你,而 Selena 不在前台」—— 权限卡 / 澄清 / 方案确认的**窗口外信号**。
//
// ── 补的是哪个洞(UX-1,2026-11-06 复核成立)─────────────────────────────────────
// 这三种卡会让 agent **无限期**停住(2026-08-10 起卡不再超时,见 ipc-context.ts 的 park ②)。
// 应用里的信号早就有了:标签条上的等待点、项目条上的琥珀点(project-signals.ts 的 attention)。
// 可它们只在窗口在前台时看得见 —— 人切去 Emacs 写代码,agent 卡在第一条 Bash 上,十几分钟后
// 切回来才发现。此前窗口外**唯一**的横幅是「一轮结束且失焦」那条(App.tsx 的 runningKey effect),
// 而这一轮恰恰卡在等人,永远结束不了,那条横幅永远等不来。
//
// ── 和手机推送(main/push-stuck.ts)怎么分工 ──────────────────────────────────────
// 两条路看的是**两根不同的轴**,刻意不合并:
//   · 手机推送看「人在不在电脑前」(系统空闲 ≥90s 或锁屏)。它的前提写在文件头:「他坐在这儿时,
//     桌面那张卡已经怼在他脸上」—— 这个前提**只在 Selena 在前台时成立**。人在 Emacs 里打字,
//     系统不空闲,手机不响,桌面那张卡也看不见:这就是两条路都漏掉的那一格。
//   · 这里看「Selena 窗口是不是前台」。人在电脑前、但在别的应用里 → 只有这条响。
//     「前台」= 页面自己有焦点(`document.hasFocus()`)**或者**主进程报这扇窗是前台
//     (main/window-active.ts)。后一半管的是焦点落在子 view(预览 / 秘书)里:那时页面读到
//     false,可人就坐在 Selena 前面(2026-11-07 用户拍板:子 view 有焦点也算有焦点)。
//   · 两条都成立(人走开了、窗口也不在前台)时两条都会发:桌面横幅进通知中心,手机响一声。
//     不算重复打扰 —— 人不在电脑前,桌面那张没人看见;回来时如果已经在手机上答掉了,
//     `prompt-resolved` 会把桌面那张撤掉(撤的路见 App.tsx 的 offResolved 与 ipc-context.ts 的 finish)。
//
// ── 判据收在这儿的理由 ──────────────────────────────────────────────────────────
// 「发不发 / 发什么 / 撤哪个 key」全是纯函数,不碰 React/DOM —— App.tsx 那一层
// 只负责读 `document.hasFocus()` 和调 `window.api.notify.*`。那个文件一进来就要整套 mock,
// 判据写在里面等于没人测得动(同 project-signals.ts 拆出来的理由)。
// 「Dock 角标计多少」**不在这儿**了:第一版在这里按标签数算、经 badge:set 报给主进程,复核实测
// 推翻(最后一扇窗关掉后卡在手机上答掉,没有渲染层再报,Dock 挂着幽灵数)。现在由主进程从
// pending 表数(main/dock-badge.ts),渲染层只报 🔔。
//
// ── 刻意**不**做的 ──────────────────────────────────────────────────────────────
//   · **「不是当前标签」不发。** 窗口在前台时,别的标签 / 别的项目上那颗等待点本来就看得见,
//     再弹一张系统横幅是纯噪音(optimization-review-2026-11-06.md 的 UX-1 复核更正:
//     原提案是「失焦 **或** 不是当前标签」,后一支被否掉)。只看焦点。
//   · **不记进 🔔。** 卡本身就是记录,它被答掉就没了;再记一条 warn 级通知会让 Dock 角标把
//     同一件事数两遍(一次算通知、一次算等你的对话 —— 见 main/dock-badge.ts)。
//   · **不自己节流。** 同一个 key 十分钟内不再弹、用户点过的一小时内不弹,这些主进程的
//     `bannerAllowed` 已经管了(notify.ts);后台模式(e2e)一条不发也由那边的
//     `notificationsSilenced` 管。这里只管「这一个渲染层别为同一张卡叫两次」。
//   · **权限卡不写命令 / 网址 / 路径。** 横幅会进通知中心、上锁屏,Bash 命令行里常带着
//     token(`curl -H 'Authorization: …'`、`export X_TOKEN=…`),网址的 query 里也会有。所以
//     正文只说「要你放行:<哪类操作>」,类目是 permission-core.ts 里写死的模板(「运行一个命令」
//     「访问网址」…),不含 AI 给的参数;具体内容点开横幅回到卡上看(2026-11-07 用户拍板)。
//
// ── 失焦时补叫(2026-11-07 用户拍板)────────────────────────────────────────────
// 卡弹出来那一刻窗口在前台 → 不叫(闸①);人随后切走、卡还在等 → 那一刻原本没人再叫。
// 现在窗口转后台时 App 用 `openPromptWaits` 把还开着的卡再过一遍 `promptBannerFor`:
// 已经叫过的(shown 里有)闸③挡掉,没叫过的补叫一次。

import type { AgentQuestion, PermissionRequest } from '../../shared/agent'
import type { NavTarget } from '../../shared/nav'
import { promptBannerKey } from '../../shared/prompt-banner'
import type { Tab } from './chat-types'

export { promptBannerKey }

/**
 * 一张让 agent 停下来等你的卡。`plan` 是 `tool === 'ExitPlanMode'` 的那种权限请求 ——
 * 只要求横幅用得到的几个字段:失焦补叫时它是从 `tab.plan`(PlanDoc)还原的,那里只存了正文。
 */
export type PromptWait =
  | { kind: 'perm'; req: PermissionRequest }
  | { kind: 'plan'; req: Pick<PermissionRequest, 'runId' | 'requestId' | 'technical' | 'summary'> }
  | { kind: 'ask'; q: AgentQuestion }

/** `window.api.notify.show(title, body, target, key)` 的四个参数。 */
export interface PromptBanner {
  title: string
  body: string
  target: NavTarget
  key: string
}

export interface PromptBannerCtx {
  /**
   * 人看不看得见那张卡 = `document.hasFocus() || 主进程报这扇窗是前台`(见文件头)。
   * 只用前一半的话,焦点在预览 / 秘书 view 里时人明明就在 Selena 前面,也会弹横幅。
   */
  focused: boolean
  /**
   * 卡所属的那条对话(`runId` 就是标签 id)。找不到 = 这块屏上根本没画出这张卡
   * (标签已经关了、或者还没被认领),那时点横幅只会跳进一个空处,不发。
   */
  tab: Pick<Tab, 'id' | 'title'> | undefined
  /** 这个渲染层已经为哪些 key 叫过了(答掉时 App 会把 key 摘掉)。 */
  shown: ReadonlySet<string>
}

/** 一行文字掐短。系统横幅本来就会截,这里只是别让正文里塞一整份方案。 */
function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** 第一行非空的文字,开头的 markdown 标题 `#` 去掉(方案正文用)。 */
function firstHeadingLine(s: string): string {
  for (const raw of s.split('\n')) {
    const line = raw.replace(/^\s*#+\s*/, '').trim()
    if (line) return line
  }
  return ''
}

/** 在等什么 —— 横幅正文。三种卡各说各的,说清楚「要你做哪件事」。 */
function bodyFor(wait: PromptWait): string {
  if (wait.kind === 'ask') {
    const qs = wait.q.questions ?? []
    const text = clip(qs.find((q) => typeof q?.question === 'string' && q.question.trim())?.question ?? '', 120)
    if (!text) return '有问题要你答'
    // 多问几句时把条数说出来 —— 不然以为点开答一下就完,结果是个向导(同 push-stuck 的 noticeFor)。
    return qs.length > 1 ? `有问题要你答:${text}(共 ${qs.length} 个问题)` : `有问题要你答:${text}`
  }
  if (wait.kind === 'plan') {
    const head = clip(firstHeadingLine(wait.req.technical || wait.req.summary || ''), 80)
    return head ? `方案等你确认:${head}` : '方案等你确认'
  }
  const r = wait.req
  // 「难撤销」是这条横幅里唯一会改变人行为的信息:决定是现在就切回去,还是写完这一段再说。
  const head = r.danger === 'irreversible' ? '要你放行(难撤销)' : '要你放行'
  // 只给类目(permission-core.ts 的写死模板),**不给** technical / summary:前者是命令原文,
  // 后者带着网址、搜索词、文件路径 —— 横幅会上锁屏,这些都可能带 token(见文件头「刻意不做的」)。
  // 这不是「看不懂就藏」:细节一个字没少,点开横幅回到卡上就是全文。
  const what = clip(r.title || r.tool || '一个操作', 40)
  return `${head}:${what}`
}

/**
 * 这张卡要不要叫一声、叫什么。返回 `null` = 不发。
 *
 * 只有三条闸,顺序无关:
 *  ① 窗口有焦点 → 不发(卡就在眼前,或者标签条上的等待点就在眼前);
 *  ② 这块屏上没有这条对话 → 不发(点进去找不到卡);
 *  ③ 这一个渲染层已经为这张卡叫过 → 不发(同一张卡被补投第二次时)。
 */
export function promptBannerFor(wait: PromptWait, ctx: PromptBannerCtx): PromptBanner | null {
  if (ctx.focused) return null
  const tab = ctx.tab
  if (!tab) return null
  const requestId = wait.kind === 'ask' ? wait.q.requestId : wait.req.requestId
  if (!requestId) return null
  const key = promptBannerKey(requestId)
  if (ctx.shown.has(key)) return null
  return {
    // 标题 = **哪条对话**(和标签条上显示的同一个名字);横幅自己顶着应用名,不必再写 Selena。
    title: tab.title ?? '新对话',
    body: bodyFor(wait),
    target: { kind: 'chat', tabId: tab.id },
    key
  }
}

/**
 * 此刻还开着、在等人的卡 —— 窗口转后台时补叫用(见文件头「失焦时补叫」)。
 *
 * 三种来源和实时那条路一一对应:`t.perms`(权限)、`t.asks`(澄清)、`t.plan` 还没表态的
 * (方案确认从不进 perms,见 chat-types.ts 的 `planPending`)。方案只存了正文,还原成
 * `{ technical: markdown }` —— live-prompts.ts 落卡时 `markdown = req.technical || req.summary`,
 * 所以横幅正文和实时那次算出来的一样。
 * sudo -A 密码卡不在这儿:它从来不叫横幅(不在 UX-1 的范围里)。
 */
export function openPromptWaits(tabs: ReadonlyArray<Pick<Tab, 'id' | 'perms' | 'asks' | 'plan'>>): PromptWait[] {
  const out: PromptWait[] = []
  for (const t of tabs) {
    for (const req of t.perms) out.push({ kind: 'perm', req })
    for (const q of t.asks) out.push({ kind: 'ask', q })
    if (t.plan && !t.plan.decided) {
      out.push({ kind: 'plan', req: { runId: t.id, requestId: t.plan.requestId, technical: t.plan.markdown, summary: '' } })
    }
  }
  return out
}

/** `⌥M j a` 该去哪张卡:眼前这条对话的先去,没有再按标签顺序去别的对话。一张都没有就是 null。 */
export function nextPendingCard(
  tabs: ReadonlyArray<Pick<Tab, 'id' | 'perms' | 'asks' | 'plan'>>,
  activeId: string
): { tabId: string; kind: PromptWait['kind'] } | null {
  for (const t of [...tabs.filter((x) => x.id === activeId), ...tabs.filter((x) => x.id !== activeId)]) {
    const [first] = openPromptWaits([t])
    if (first) return { tabId: t.id, kind: first.kind }
  }
  return null
}
