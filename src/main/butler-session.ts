// ─────────────────────────────────────────────────────────────────────────────
// 秘书流式会话 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 秘书对话复用主对话那套「SDK 消息 → translateSdkMessage → AgentEvent」管线,事件走同一个
// 'agent:event' 通道(渲染层按 runId==BUTLER_RUN_ID 路由到秘书抽屉,复用 applyEvent 折叠 +
// 工具卡/思考/流式文本渲染)。但配置刻意和项目会话隔离:
//   - cwd = userData(不进任何用户项目沙箱)
//   - 能用哪些工具**由用户配置**(设置→秘书→权限,默认「全权」):判定全在
//     butler-permissions.ts,每次调用现读快照 → 改档位对进行中的对话立即生效
//   - 秘书**没有权限确认弹窗**(那就是打扰):档内直接做,档外直接拒并把理由回给模型
//   - persona + 名字 + 当前权限说明注入系统提示(append 到 claude_code preset)
//   - 不接项目沙箱红线 hook(越界写/ops MCP 那套是给"AI 改项目"用的),只保留灾难命令红线
//   - 复用用户的 Claude Code 登录,绝不注入 ANTHROPIC_API_KEY;settingSources:[] + strictMcpConfig
//
// 一个 WebContents 一个会话,懒创建;query 起一次、消费 input 流到会话结束(与主会话同构)。

import { query, type CanUseTool, type Options, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { app } from 'electron'
import type { AgentEvent, ImageInput, ImageRef } from '../shared/agent'
import type { ButlerPermissions, ReplyDraft } from '../shared/butler'
import { BUTLER_RUN_ID, DEFAULT_PERSONA, DEFAULT_PROFILE } from '../shared/butler'
import { getPermissions, getSnapshot, listReplyDrafts, takeDraftEchoes, type DraftEcho } from './butler'
import { clockLine } from './butler-task-view'
import { getSnapshot as getTasks } from './tasks'
import { buildMcpServers, getMcpServerMeta, sessionPlugins, sessionSkills } from './mcp'
import { registerButlerMcpControl, type ButlerMcpControl, type ButlerMcpServerLive } from './butler-live'
import { saveImages } from './images'
import { memoryBlockFor } from './memory'
import { rulesBlock } from './rules-plan'
import { effectiveBaseUrl, modelFor, sdkEnvOptions } from './model-config'
import { decideButlerTool, describeButlerPowers, makeButlerRedlineHook } from './butler-permissions'
import { promptFragments, type PromptFragmentCtx } from './butler-prompt-fragments'
import { makePreCompactHook } from './compact-hook'
import { newSlashState, translateSdkMessage, type TaskAccum, type TranslateCtx } from './agent-translate'
import { resumedTasks } from './resume-tasks'
import { AUTH_EXPIRED_TEXT, gatewayAuthText, isAuthMessage, isResumeMissing } from './agent-helpers'
import { noteAuthExpired } from './claude-auth'
import { createInputQueue } from './agent'
import type { AgentSession, SessionConfig, SessionHandlers } from './harness/driver'

export interface ButlerSession {
  /** 推一个用户回合(可带粘贴的图);空输入忽略。计算中发送会被 SDK 排队/steer。 */
  /** `echoId`:发的那一端已经画了气泡,回声里带上同一个 id 让它跳过(见 AgentEvent 的 'user')。 */
  send: (prompt: string, images?: ImageInput[], echoId?: string) => void
  /** 优雅打断当前回合,会话存活。 */
  interrupt: () => Promise<void>
  /**
   * 让在跑的会话重新读一遍技能目录。
   *
   * 为什么需要:批准一份沉淀技能只是把文件挪进 skills/,而技能清单是**建会话时**读的 ——
   * 不重载,用户点了「用起来」却什么都不会发生,直到下次重开对话(正是本仓最讨厌的那种静默失效)。
   */
  reloadSkills: () => Promise<void>
  /** 拆除会话(abort + 关输入流)。 */
  end: () => void
  /**
   * 背后的 Claude Code 子进程还在不在(B1,2026-11-07)。false = 消费循环已经收场(崩溃 / OOM /
   * 被杀 / resume 不到)或者是我们拆的 —— butler-ipc 的 `theSession()` 见到 false 就重建,
   * 不然下一句进的是死会话,秘书抽屉一直转圈。
   */
  isAlive: () => boolean
  /** 重建时该接着哪一段说:CLI 报过的 session id,没报过就是建它时给的 resume。都没有 = undefined。 */
  resumeId: () => string | undefined
}

/**
 * 「继续」接的那段会话记录不在了(被清理 / 移走)。秘书这边的下一步是「新会话」那颗按钮 ——
 * 不是标签栏的「＋」(那是主对话的)。**不**替她悄悄开一段新的:那等于假装她还记得。
 * 掌机造型的风格包下那颗按钮的丝印是 SELECT(butler-hub.tsx 的 `ButlerConsoleDeck`,aria-label 仍是
 * 「新会话」)—— 只写「新会话」的话,那套皮的用户找不到它,所以括号里补一句。
 */
export const BUTLER_RESUME_MISSING_TEXT =
  '这段对话没接上:Claude Code 在这台电脑上找不到上一段的会话记录(可能被清理或移走了),所以刚才这一句她没收到,之前聊的她也不记得了。再说一遍也还是接不上 —— 要继续,请点「新会话」(掌机造型的风格包下是 SELECT 键)重新开一段,再把要办的事说一次。'
/**
 * 秘书背后的 CLI 子进程退出了。下一句会带着 resume 重建(见 butler-ipc 的 `theSession`)。
 * 主语统一用第三人称「她」(原来半句「秘书…」半句「我会…」);空闲时被杀也会说这句,所以
 * "没办完"写成条件句。
 */
export const BUTLER_CLI_EXITED_TEXT =
  '助理背后的 Claude Code 进程退出了;如果她正在办事,那件事没办完。直接再说一句就会重新启动它,接着刚才的上下文继续;如果反复这样,多半是内存不够或进程被系统结束了。'

/**
 * 她**开口时**怎么称呼用户。
 *
 * 为什么要专门立一条:本系统提示里的「你」指的是**她**,所以提示内部只能把用户写成「用户」
 * (曾经写「主人」,那既和界面文案的「你」打架、又替用户预设了性别)。但那是对内的写法 ——
 * 少了这一句,她会把提示里的第三人称原样带进回话:「用户今天有 3 件事」。
 *
 * 想要别的称呼(「主人」之类)自己写进人设即可:人设排在系统提示最前面,优先级高于这条。
 */
export const ADDRESS_RULE =
  '称呼用户一律用「你」——不要说「用户」「他」,也不要用「主人」这类称呼(除非人设里另有交代)。日历上的条目跟用户说话时一律叫「会议」,不要说「日程」——那是日历接口的叫法。'

/**
 * 「你手上有哪些工具」那几行。秘书会话唯一的一份 —— 曾经有两条路径各拼一份,已合并(P1-5),
 * 否则改了一处、另一处的她还按旧说明行事。
 *
 * 待办清单那几行会随权限**改口**:能不能改清单直接问判定层(`decideButlerTool`),而不是照档位
 * 猜 —— 名单里额外放行 `mcp__selena__*` 的情况也能说对。说错的代价是她去试被拒的工具:白烧一个
 * 回合,用户看到一串红色失败卡(同 describeButlerPowers 的理由)。
 */
export function buildButlerToolGuide(perms: ButlerPermissions): string[] {
  // 外部来源的那几行由它们自己登记(butler-prompt-fragments),拿到的是同一个判定层。
  const ctx: PromptFragmentCtx = { allow: (tool) => decideButlerTool(tool, undefined, perms).allow }
  const canWriteTasks = decideButlerTool('mcp__selena__complete_task', undefined, perms).allow
  // 接受候选是写操作(往清单写),「只看不动」档下会被拒 —— 那档就只说 list_inbox。
  const canAcceptInbox = decideButlerTool('mcp__selena__accept_inbox_item', undefined, perms).allow
  // 推提醒也是写(会弹系统通知),单独问一次 —— 别顺着"能改清单"推,名单可以只放开其中一个。
  const canNotify = decideButlerTool('mcp__selena__push_notice', undefined, perms).allow
  // 记长期记忆也是写:它会改她之后每一次对话的系统提示。同理单独问一次。
  const canRemember = decideButlerTool('mcp__selena__remember', undefined, perms).allow
  // 沉淀技能也是写(往 userData 落文件)。**单独问** —— 别顺着 canRemember 推,deny 名单可以只
  // 放开其中一个(同上面 push_notice 那条注释的理由)。
  const canSaveSkill = decideButlerTool('mcp__selena__save_skill', undefined, perms).allow
  // 立常驻规矩也是写,而且比记忆更硬:它安排的是**之后会自己发生的打扰**。同理单独问一次。
  const canWatch = decideButlerTool('mcp__selena__watch_for', undefined, perms).allow
  // 重连 MCP 归**读**(理由在 butler-tools/meta/misc.ts 那一行上),所以三档都放行 ——
  // 但 deny 名单可以单独把它关掉,所以照旧**单独问**,别顺着别的推(同监控那两条的理由)。
  const canReconnect = decideButlerTool('mcp__selena__reconnect_tools', undefined, perms).allow
  // 拉起一个没在跑的进程/容器要用 Bash。这一格决定上面那条的**前半句**能不能说 ——
  // 没有 Bash 的档位下让她"先把镜像拉起来"是句空话,只会让她去撞一个必被拒的工具。
  const canBash = decideButlerTool('Bash', undefined, perms).allow
  return [
    '你不只是回答,还能替用户办事——手上有这些工具可直接调用:',
    // ★ 这条修的是用户 2026-08-17 报的一句话:她说「计时还挂在「ops-mcp 接入 pagerbell」上,要不要
    //   切到这次排查?」—— 那条钟两个半小时前就被会议自动计时切走、收掉了,她照的是自己 18:27 调
    //   clock_in 时那句工具返回。和草稿那个 bug 同形(把动作当成状态),所以治法也同形:
    //   **权威事实每回合盖在用户消息前面**(turnPrefix 里那行 `[计时:…]`)+ 这里把"以那行为准"说死。
    //   不写这一条,前缀那行她会照旧无视,继续复述自己上文说过的话。
    '- **他此刻在做什么(哪件待办在计时),只看每回合开头那行 `[计时:…]`,或者现调一次 mcp__selena__current_task —— 不要凭你自己的记忆说**:' +
      '你调过 clock_in 只说明你**当时**做了那个动作;之后会议开始会自动换钟、会议结束会自动收钟,他也会在待办面板上自己点 ⏱ / ✓,' +
      '这些你一个字都收不到。要在回话里提一句"你现在还在做 X""计时还挂在 X 上",**先对一次那行 `[计时:…]`**。' +
      '那行说"没有任何待办在计时"时也别改口说成"他闲着" —— 他可能正干着活、只是没点 ⏱。',
    '- 待办清单是你的地盘:mcp__selena__list_tasks 查(scope: today / week / overdue / all)' +
      (canWriteTasks
        ? ',complete_task 打勾(重复的待办会自动推进到下一次),reschedule_task 改时间,set_task_state 改状态,clock_in / clock_out 计时。'
        : '。**当前权限下你只能查、不能改**:打勾/改时间这些会被拒,要改就把该怎么改讲清楚让用户自己动手。'),
    ...(canWriteTasks
      ? [
          '  规矩:**动手改之前先 list_tasks 拿到真实 id**,不要凭记忆或猜测填 id(id 会因为待办被完成/删除而失效;拿不到就重新 list)。',
          '  时间一律用带时区的 ISO 8601(例 2026-07-29T10:00:00+08:00)。重复的事(每周一交周报)建待办时直接带 recurrence,不要每周新建一条。',
          ...promptFragments('tasks', ctx),
          '  你**没有删除待办的工具** —— 要删请让用户去待办面板自己删。'
        ]
      : []),
    canWriteTasks
      ? '- 记待办:mcp__selena__add_task(用户明确要"记一个待办/加到清单"时);拿不准是否要做就用 mcp__selena__propose_to_inbox 放进「待裁决」等用户点头。'
      : // 这一档下 add_task / propose_to_inbox 都会被拒。以前这行是无条件的,于是"只看不动"档里
        // 用户一说"记一下",她就去调一个必被拒的工具:白烧一个回合 + 一张红色失败卡。
        '- 记待办:当前权限下你不能往清单或待裁决里写(add_task、propose_to_inbox 都会被拒)。用户要记事就把内容讲清楚让用户自己加,或请用户把权限调成「只用自己的工具」/「全权」。',
    ...promptFragments('inbox', ctx),
    canAcceptInbox
      ? '- 「待裁决」(她挑出来、等用户点头的候选):mcp__selena__list_inbox 看,mcp__selena__accept_inbox_item 把用户点头的那几条转成正式待办(id 必须来自 list_inbox 或扫描类工具的返回,别猜)。**忽略/删除你没有工具** —— 用户说"不用管"就别动,由用户在 ✦ 助理里点。'
      : '- 「待裁决」:mcp__selena__list_inbox 只读查看;把候选加进清单要更高权限。',
    (canNotify ? '- 提醒:mcp__selena__push_notice;' : '- 提醒:当前权限下你不能推提醒(push_notice 会被拒),要提醒就直接在回话里说;') +
      '了解用户最近在忙什么:mcp__selena__list_recent_sessions。',
    // 长期记忆。这几行是「越来越聪明」的用户可见面:不写清楚"什么该记、什么不该记",她要么
    // 什么都不记(白搭),要么把每句闲聊都记下来(把系统提示灌满噪音)。
    canRemember
      ? '- **长期记忆**:用 mcp__selena__remember 把长期有效的事实/偏好记下来,以后每次对话都会自动想起 —— 用户说「记住…」「以后都…」「我不…」时就记(basis 填 user-said);你自己从对话里推断出来的也可以记,但 basis 要填 inferred(会先等用户过目,不会立刻生效)。**不要**拿它记待办(那是 add_task)、记一次性的临时信息、或记你自己的推理。查用 mcp__selena__recall(通常不用 —— 生效中的记忆已经在你的系统提示里了),用户说「那条不对/别记着了」用 mcp__selena__forget(归档,可找回)。'
      : '- **长期记忆**:当前权限下你**记不了**(remember / forget 会被拒),只能用 mcp__selena__recall 查已经记住的。用户要你记住什么,就告诉他去 设置 → 记忆 里自己加,或把你的权限调高。',
    // 常驻规矩。这一行必须有,而且必须紧挨记忆那行 —— 用户碰到的那个 bug 就出在这两者的分界上:
    // 他说「工作时间连续 5 分钟没有进行中的待办就提醒我」,她调了 remember 记下来,然后**永远不会
    // 提醒他**(记忆只在她开口时被想起,没有任何东西会在那个时刻去看它)。
    canWatch
      ? '- **到点/到条件自己发生的事**:用户说「以后每天…提醒我」「如果…就叫我一声」「连续多久没…就提醒我」时,' +
        '用 mcp__selena__watch_for 立一条常驻规矩 —— **不要用 remember**。' +
        '记忆只会在你下次开口时被想起,没有任何东西会在那个时刻去看它,所以记下来等于那条提醒永远不会响。' +
        '判据一句话:**这件事需要有人在某个时刻叫他一声吗?** 需要就用 watch_for。' +
        '你能盯的量是固定的几个(工具说明里有清单),**清单之外的绝不硬套一个近似的** —— 如实说盯不到、把清单报给他。' +
        '查用 mcp__selena__list_watches(通常不用,生效中的规矩已经在你的系统提示里了),' +
        '用户说「别再提醒我这个了」用 mcp__selena__stop_watch 关掉(留着,他能再勾上)。'
      : '- **到点/到条件自己发生的事**:当前权限下你**立不了**规矩(watch_for / stop_watch 会被拒),只能用 mcp__selena__list_watches 看现有的。' +
        '用户要「到点提醒我」这类东西时,告诉他去 设置 → 助理 → 「按你立的规矩盯着」里自己加,或把你的权限调高 —— ' +
        '**别拿 remember 顶替**(记下来那条提醒永远不会响)。',
    // 翻历史。她的上下文只有当前这一段对话,更早的事**只能查** —— 不在提示里点明,她会凭"我
    // 不记得"直接下结论,而那句话对用户来说和"你没说过"是一个意思。
    '- **以前的事查得到**:用 mcp__selena__search_history 在过去的对话记录里搜(本机索引,不联网)。用户问「这问题上次怎么解决的」「我之前让你做的那个 X」时先查再答,别说"我不记得"就完事。查不了时它会明说,那时候如实转告 —— **「查不了」不等于「没这回事」**。',
    // 沉淀技能。判据写在工具说明里,这里只讲"什么时候想起它" —— 提示里不提一句,她永远不会主动
    // 沉淀(这条能力就等于不存在);提得太松,她会把每件小事都写成一份技能,把清单灌满噪音。
    ...(canSaveSkill
      ? [
          '- **沉淀技能**:办完一件**多步、以后还会重来**的事,而且过程里有"本来会做错、后来才发现"的规矩(某个接口要先查 id、某个参数不传会静默降级…),就用 mcp__selena__save_skill 把那套做法和坑写成一份技能文档 —— 以后遇到同类的事会自动读回来。存的是草稿,用户点头才生效;写完顺口说一句你学到了什么。一次性的小事、单纯的偏好(那是 remember)不要往里写。'
        ]
      : []),
    ...promptFragments('sources', ctx),
    // ★ 这条修的是用户 2026-09-15 报的一个真场景:她办事时调 `mcp__sre__…`,被告知没有这个工具
    //   ——因为这段对话建立的那一刻,ops-mcp 的容器还没起来,那台 server 握手失败,整段对话里
    //   就不存在它的工具了。她**能**把容器拉起来(Bash),但拉起来之后这段对话一无所知,于是
    //   卡死在"我做不了"。少了下面这一行,她永远想不到还有第三步。
    //   顺序写死是刻意的:反过来(先重连再拉容器)只会白失败一次,而她每次都会照提示的顺序走。
    ...(canReconnect
      ? [
          '- **某个工具"不存在"时,先别下结论说做不了**:你调 `mcp__xxx__yyy` 被告知没有这个工具、而它本该有的时候,' +
            '多半是这段对话刚建立时那台 MCP 服务所在的进程/容器还没起来(例:ops-mcp 的镜像没拉起来),不是它真的不存在。' +
            (canBash
              ? '按这个顺序办:**① 先用 Bash 确认/拉起那个进程或容器 → ② 调 mcp__selena__reconnect_tools 把它接回这段对话 → ③ 接着办原来那件事**。' +
                '顺序不能反,先重连只会白失败一次。'
              : '你这一档没有 Bash、拉不起那个进程,但仍可以调 mcp__selena__reconnect_tools 试着接一次(它本来就在跑、只是当时没连上的话这一下就够了)。') +
            '接上之后你**当场就能调**那些工具 —— 不用重开对话,也不用等下一轮,更不要让用户去点「新会话」。' +
            '它接不上时会把失败原因原样给你:**照那句话说**,别转述成一句笼统的"工具不可用",也别在读到它之前猜原因。' +
            '(不传参数调它就是一次体检:把各台 MCP 此刻连没连上、各有几个工具报给你。)'
        ]
      : []),
    '- 联网:WebSearch 搜网页、WebFetch 读指定网址。天气、新闻、汇率、某个东西是什么——这类你不知道或会过时的事实,**直接联网查,不要凭记忆回答、也不要说自己没法联网**。查到后给结论并简单说下来源。',
    // 没有这一条,「明天下午三点」是纯猜:三点是 15:00 还是 03:00、临近午夜时"明天"算哪天、
    // 时区偏移写不写 +08:00 —— 相对时间翻车基本都翻在这三处。
    '  每条用户消息前面那几行方括号(「[此刻:…]」的时间戳、「[计时:…]」他此刻在做什么、以及有时会有的「[面板:…]」)都是系统盖上去的事实,不是用户说的话:算「明天下午三点」这类相对时间时以时间戳为准(下午/晚上按 12 小时制往后推,时区就用它给的),别复述它们、也别当成用户的问题来回答。',
    '办事前若关键信息(时间、标题、参会人、时长)不清楚,先问用户确认,不要凭空乱建。办完把结果简要告诉用户。'
  ]
}

/**
 * 每回合现算的「此刻」。
 *
 * 为什么不放系统提示里:秘书会话是**长活**的,系统提示只在建会话时拼一次 —— 算死一个时刻,
 * 跨过午夜之后「明天」就指到昨天去了。放在用户消息的前缀里既每回合新鲜,又不动系统提示那段
 * prompt cache(用户消息本来就是每回合新增的)。
 * 用户看不到它:抽屉里那颗用户气泡是渲染层自己乐观插进去的原文,不是这条。
 */
function nowStamp(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const week = '日一二三四五六'[now.getDay()]
  const offMin = -now.getTimezoneOffset()
  const sign = offMin >= 0 ? '+' : '-'
  const tz = `${sign}${pad(Math.floor(Math.abs(offMin) / 60))}:${pad(Math.abs(offMin) % 60)}`
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  return `[此刻:${date}(周${week}) ${pad(now.getHours())}:${pad(now.getMinutes())} 时区 ${tz}]`
}

/** 一句正文压成一行,给前缀用(前缀是给模型看的线索,不是原文转载)。 */
function clipLine(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max)}…` : one
}

const where = (chatName: string): string => (chatName ? `「${chatName}」` : '对方')

/** 前缀里最多点几个会话名(再多就只报个数 —— 前缀不是列表,列表用 list_reply_drafts)。 */
const MAX_NAMED_DRAFTS = 3

/**
 * 「等你发的回复」这块面板的**权威状态**,拼成每回合开头那几行 `[面板:…]`。
 *
 * ⚠️ 这是修一个真 bug 的,不是锦上添花。她的上下文里只有"我起草了一条"这个**动作**,而那条草稿
 * 之后会被用户点发送、或者丢掉 —— 两件事都发生在 main 与渲染层,一个字都不会回到她的对话里。
 * 于是她把动作当成状态,几个回合后照旧说「我给他起草的回复还在面板里没发」,而用户早发过了
 * (2026-08-03 用户报的就是这一句)。凭记忆断言一个别人能改的状态,是这类失效的通用形状。
 *
 * 为什么挂在**用户消息的前缀**上:系统提示只在建会话时拼一次(长活会话,算死就永远不更新),
 * 而这里每回合新鲜、又不动那段 prompt cache —— `nowStamp` 已经为同一个理由走这条路。
 *
 * **完备性是刻意的**:没有草稿也没有动态时**一行都不出**,于是"没有这行"本身就是一句话
 * ——「面板里一条你起草的草稿都没有」。系统提示里那条规矩正是这么写的,别改成"总是输出一行"。
 */
export function panelLines(drafts: ReplyDraft[], echoes: DraftEcho[]): string[] {
  const lines: string[] = []
  for (const e of echoes) {
    lines.push(
      e.verb === 'sent'
        ? `[面板:你给${where(e.chatName)}起草的那条回复,用户点了「发送」——**已经发出去了**。发出去的原文:${clipLine(e.text, 80)}]`
        : `[面板:你给${where(e.chatName)}起草的那条回复,用户**没发就丢掉了**——别再说它还在等他过目。]`
    )
  }
  // 「他好像已经自己回过了」的那些**单独一行**:和真在等他过目的混在一句里,她只会
  // 照第一句转述("还有 2 条等你发"),而其中一条其实早办完了 —— 那就是又一次催他做已经做过的事。
  const answered = drafts.filter((d) => d.answeredAt)
  const waiting = drafts.filter((d) => !d.answeredAt)
  if (waiting.length > 0) {
    lines.push(`[面板:还有 ${waiting.length} 条你起草的回复等他过目,还没发出去(${namesOf(waiting)})]`)
  }
  if (answered.length > 0) {
    lines.push(
      `[面板:${namesOf(answered)}那 ${answered.length} 条草稿还挂在面板上没发,但他**好像已经自己回过**了` +
        `——别催他发;要提就问一句"那条你自己回过了吧,草稿我给你丢掉?"]`
    )
  }
  return lines
}

/** 前缀里点几个会话名(多了只报个数 —— 前缀不是列表,列表用 list_reply_drafts)。 */
function namesOf(drafts: ReplyDraft[]): string {
  const named = drafts
    .slice(0, MAX_NAMED_DRAFTS)
    .map((d) => where(d.chatName))
    .join('、')
  return drafts.length > MAX_NAMED_DRAFTS ? `${named} 等` : named
}

/**
 * 一个用户回合的前缀:`[此刻:…]` + `[计时:…]` +(有的话)几行 `[面板:…]`。
 *
 * `[计时:…]` **永远有**(见 clockLine 的注释:她翻车那次恰恰是空状态),`[面板:…]` 有才出。
 *
 * ⚠️ 有副作用:`takeDraftEchoes()` 会把面板动态取走清空,所以**一个回合只能调一次**
 * (空输入那条早退路径刻意在它之前)。
 */
function turnPrefix(): string {
  const now = new Date()
  // 计时状态读的是 tasks 引擎的内存快照(它才是真相 —— tasks.json 只是它的落盘)。
  const snap = getTasks()
  return [nowStamp(now), clockLine(snap.tasks, snap.clocks, now), ...panelLines(listReplyDrafts(), takeDraftEchoes())].join('\n')
}

/**
 * 真正送进模型的那句:前缀 + 原话(只有图没有字时就只有前缀)。**一个回合只调一次**(理由见 turnPrefix)。
 * Claude 和 Codex 两条秘书会话共用 —— 少了它,换到 Codex 上的她就没有「现在几点」「钟挂在哪」。
 */
export function butlerTurnText(trimmed: string): string {
  const prefix = turnPrefix()
  return trimmed ? `${prefix}\n${trimmed}` : prefix
}

/**
 * persona + 名字 + 「当前权限下你能做什么」→ 追加到 claude_code preset 的系统提示。
 * 建会话时读一次快照;权限说明必须与 canUseTool 的判定同源(都出自 butler-permissions.ts),
 * 否则模型会反复尝试被拒的工具 —— 白烧回合,用户还看到一串红色失败卡。
 */
export function buildButlerSystemAppend(dirs: { work: string; home: string }): string {
  const snap = getSnapshot()
  const name = snap.profile?.name?.trim() || DEFAULT_PROFILE.name
  const persona = snap.persona || DEFAULT_PERSONA
  // 长期记忆(global + butler 两个作用域)。**建会话时读一次** —— 这段进系统提示,每回合重算
  // 就是每回合废掉 prompt cache。项目作用域的记忆刻意不给她:那是主对话的事。
  const memory = memoryBlockFor(['global', 'butler'])
  // 常驻规矩。**必须有这一段**:规矩的真值在 butler.json 里,而她只认得记忆和工具 —— 少了它,
  // 用户问「你还记着提醒我写周报吗」,她会去 recall、找不到、然后说"没有",而那条规矩其实正在跑。
  // 一处真值(规矩表),两处消费(每分钟一跳的调度器 + 这里);**刻意不往 memory 里写影子条目**。
  const rules = rulesBlock(snap.rules, snap.ruleStates)
  return [
    persona,
    '',
    `你的名字叫「${name}」;用户这样称呼你时就是在叫你,你也以此自称。`,
    ADDRESS_RULE,
    '',
    ...buildButlerToolGuide(snap.permissions),
    '',
    ...describeButlerPowers(snap.permissions, dirs),
    ...(memory ? ['', memory] : []),
    ...(rules ? ['', rules] : []),
    '',
    '请始终以秘书身份简洁、务实地回应:说人话,先给结论再给理由;不确定就直说,不编造。'
  ].join('\n')
}

/**
 * 秘书的**本地**会话构建函数(P3-4 第①步,设计文档)——
 * 逐字实现 `harness/driver.ts` 的中立契约(`SessionConfig`/`SessionHandlers` → `AgentSession`),
 * 内部照旧用 SDK 的 `query()`,一个 SDK 类型都不漏过这个函数的返回值(同 driver 边界那条纪律)。
 *
 * ⚠️ **刻意不经过 `driverForHarness()`/`ClaudeCodeDriver`**,尽管名字里有「HarnessDriver」四个字——
 * 读过 `agent.ts` 的 `createSession` 就知道为什么不能简单换一行调用了事:那是**主对话专用**的
 * `canUseTool`(项目沙箱 deny/allow 名单 + Bash 红线 + 最终弹权限卡等人点)和 `hooks`(项目沙箱
 * 红线),`claude-code-driver.ts` 原样转调它、连一层包装都不许加(它自己的注释写着"破了硬回归")。
 * 秘书是完全另一套策略(见文件头注①②:`decideButlerTool` 同步判、**没有弹卡这条路**;红线钩子
 * 只保灾难命令、不接项目沙箱)——真把秘书塞进 `ClaudeCodeDriver`,本地这一路就会平白多出弹权限卡
 * 这个"打扰"(违反她的核心设计),红线钩子也会被换成不对的那一套。所以这个函数是**平行于**
 * `ClaudeCodeDriver` 的另一个"实现两个中立接口的东西",不是接进 `driverForHarness()` 注册表。
 *
 * 这样做换到的是:秘书的会话构建从此和主对话说**同一套词汇**(`SessionConfig`/`SessionHandlers`/
 * `AgentSession`),`butler-ipc.ts` 之外没人再摸得到 `Query`/`Options`/`CanUseTool` 这些 SDK 类型;
 * 将来真要让秘书跑远程引擎,要补的是"VM 那侧的 headless-query-driver.ts 长一条平行的秘书模式
 * 构建路径 + `decideButlerTool` 变成可上 wire 的快照"(工程量不小,故意没在这次做),而不是
 * 再重新设计一遍这里的函数边界。
 *
 * `AgentSession` 要求的方法比秘书今天用得上的多(setModel/setEffort/setMode/rewind/rewindPreview/
 * fork/getUsage/supportedModels/rawLog——checkpoint/模型切换/用量面板这些秘书抽屉压根没有对应的
 * 按钮)。下面这些字段是**类型意义上的桩**:`butler-ipc.ts` 没有任何一条 IPC 通道会调用它们,
 * 写出来纯粹是因为接口要求(不像 `ClaudeCodeDriver` 有 `capabilities()` 能声明"这条 harness 不支持
 * 这几样"——秘书没走 `HarnessDriver` 注册表,没有能力矩阵可声明,只能老实在类型上占位)。
 */
export function createButlerLocalSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
  const runId = config.runId
  const input = createInputQueue()
  const abortController = new AbortController()
  // 三格和 agent.ts 的 createSession 同名同义(B1,2026-11-07),理由写在那边:
  //   loopEnded —— 消费循环收场 = CLI 子进程已经不在;
  //   endedByUs —— 是 `end()` 拆的。⚠️ 不拿 `signal.aborted` 判:子进程死后 SDK 再写一次 stdin
  //                就会**自己** abort 这个 controller,"写入当口死掉"那种会被当成我们拆的整段吞掉;
  //   resumeExplained —— resume 不到已经在 result 气泡里说过了,收场时别说第二遍。
  let loopEnded = false
  let endedByUs = false
  let resumeExplained = false

  // Per-session translate accumulators (mirror createSession in agent.ts — the ctx object is
  // rebuilt per message but these mutable stores persist across the session's lifetime).
  const toolLabels = new Map<string, { title: string; name: string }>()
  const suppressed = new Set<string>()
  // resume 时拿历史垫底(同 agent.ts;见 resume-tasks.ts)。
  const tasks: TaskAccum[] = resumedTasks(config.cwd, config.resume)
  const pendingCreates = new Map<string, { content: string; activeForm?: string }>()
  const usageAcc = { session: 0, costUsd: 0, costCum: 0, tokCum: 0, liveOutputDone: 0, liveOutput: 0, thinkingDone: 0, thinkingLive: 0 }
  const streamState = { thinkingOpen: false, lastRateStatus: '' }
  const slashState = newSlashState()
  let sessionId: string | null = null

  // `config.cwd` 就是调用方(下面的 createButlerSession)填的 `app.getPath('userData')`——
  // `home` 不进 SessionConfig(那是秘书系统提示自己要的一份额外目录,不是会话契约的通用字段)。
  const dirs = { work: config.cwd, home: app.getPath('home') }

  // Programmatic permission gate — never a renderer round-trip (a modal in the drawer IS the
  // interruption the butler exists to avoid). The user's configured level/lists decide; read
  // fresh on EVERY call so changing the setting takes effect on this live session immediately.
  const canUseTool: CanUseTool = async (name, toolInput) => {
    const decision = decideButlerTool(name, toolInput as Record<string, unknown>, getPermissions())
    return decision.allow
      ? { behavior: 'allow', updatedInput: toolInput }
      : { behavior: 'deny', message: decision.message ?? '这个工具现在不可用。' }
  }

  // 秘书这条槽位配的是网关账号时的服务地址:认证出错的话要指向那把密钥,不是 Claude 登录。
  const gatewayBaseUrl = effectiveBaseUrl({ slot: 'butler' }) || undefined
  const options: Options = {
    cwd: dirs.work,
    abortController,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: buildButlerSystemAppend(dirs) },
    // Belt-and-suspenders for catastrophic shell commands: a PreToolUse deny holds even if some
    // upstream rule pre-approves a call and skips canUseTool. Redlines only — the whitelist is
    // canUseTool's job. (Toggleable in settings; on by default.)
    // PreCompact:秘书也是长会话(常开几小时),压缩时同样要保住「还没做完的事」——
    // 清单和保留理由见 compact-hook.ts。
    hooks: {
      PreToolUse: [{ hooks: [makeButlerRedlineHook(getPermissions)] }],
      PreCompact: [{ hooks: [makePreCompactHook()] }]
    },
    // Stream partial messages so prose/thinking arrive token-by-token (the "看得见它办事" feel).
    includePartialMessages: true,
    // 设计文档 §1.2 A 批:和主对话(agent.ts)同一个理由——没有它,子代理
    // 进度面板的 summary 字段是空的。
    agentProgressSummaries: true,
    // §7 A′:和主对话(agent.ts)同一个理由和同一条前提——归属分流在 agent-translate.ts,
    // 三条 driver 共用那一份翻译,所以这里跟着开就行。
    forwardSubagentText: true,
    // 恒 []:秘书没有确认弹窗,让 ~/.claude/settings.json 的 permissions.allow 进来会绕过权限档
    // (§2.2 之后这一档已经彻底不存在了,但这条隔离本身仍然成立)。服务地址/令牌/模型由
    // sdkEnvOptions({slot:'butler'}) 决定(§2.3:后台槽位走「槽位 → 本机节点 → 全局默认」那条链,
    // 与主对话所在的项目/节点无关)。
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: buildMcpServers(),
    // 技能:用户自己的 skills-plugin + 她自己沉淀的 learned-skills(见 mcp.ts sessionPlugins)。
    // **`plugins` 与 `settingSources` 互不相干**,所以上面那条「秘书恒 settingSources:[]」的拍板
    // 不受影响 —— 技能是文档,不是 allow 名单。
    plugins: sessionPlugins(),
    skills: sessionSkills(),
    model: modelFor('butler', { slot: 'butler' }),
    // resume 只在真给了 id 时才出现在 options 里 —— 传 `resume: undefined` 和不传在 SDK 那边
    // 不一定是同一件事,而这条路平时(默认不接)每次都会走。
    ...(config.resume ? { resume: config.resume } : {}),
    ...sdkEnvOptions({ slot: 'butler' }),
    canUseTool
  }

  const q: Query = query({ prompt: input.stream, options })

  // ── 把这段会话的 MCP 控制协议登记出去(`mcp__selena__reconnect_tools` 要用)────────────
  //
  // 为什么登记发生在**这里**而不是外面那层薄封装:`q` 只活在这个函数里。为什么要经过
  // `butler-live.ts` 这个叶子模块而不是让工具层直接来问:静态依赖已经是
  // butler-ipc → butler-session → mcp.ts → butler-tools/*,反向 import 会成环
  // (`import-cycles.test.ts` 判红)—— 理由和修法都写在 butler-live.ts 文件头。
  //
  // ⚠️ 这一段**刻意不进 `AgentSession` 接口**。`AgentSession.setMcp` 语义是"用户在界面上把
  //    某台 server 拨开/拨关",而这里是"这台该在的 server 当时没连上,重新连一遍" —— 两件事
  //    的失败含义完全不同(前者拨不动是设置没生效,后者连不上说明那个进程/容器真的不在),
  //    合进一个方法迟早会有人把其中一半的错误处理套到另一半上。
  const mcpControl: ButlerMcpControl = {
    async status() {
      const st = await q.mcpServerStatus()
      return (Array.isArray(st) ? st : []).map((s): ButlerMcpServerLive => {
        // SDK 的 `name` 报的是**注入时的 key**(实测:key=`sre`、server 自称 `fake-sre`,
        // 它报的是 `sre`)—— 也就是 `mcp__<id>__<tool>` 里的那一段,正是我们要的 id。
        const meta = getMcpServerMeta(s.name)
        return {
          id: s.name,
          label: meta?.name ?? s.name,
          status: s.status,
          ...(s.error ? { error: s.error } : {}),
          // `tools` 只有 connected 时才有(SDK 标 optional)。没连上时**留空而不是填 0**:
          // "读不到"和"一个工具都没有"在她嘴里会变成同一句话,而那是本仓栽过四次的那类错。
          ...(s.tools ? { toolCount: s.tools.length } : {})
        }
      })
    },
    async reconnect(id) {
      // 配方与它为什么不是 setMcpServers,见 butler-live.ts 里 `reconnect` 的文档(带实测)。
      await q.toggleMcpServer(id, false)
      await q.toggleMcpServer(id, true)
    },
    async addMissing() {
      // `buildMcpServers()` 自己会把进程内那颗 `selena` 塞进去 —— §6.5.5 那条 ⚠️ 要求
      // "构造 payload 的函数自己保证",不靠调用方记得(少带一次秘书工具当场消失且不报错)。
      const r = await q.setMcpServers(buildMcpServers())
      return { added: r?.added ?? [], removed: r?.removed ?? [], errors: r?.errors ?? {} }
    }
  }
  registerButlerMcpControl(mcpControl)

  // Consume loop — runs for the session's life, translating SDK messages to friendly events.
  void (async () => {
    try {
      for await (const message of q as AsyncIterable<SDKMessage>) {
        if (message.type === 'system' && message.subtype === 'init') {
          // 满足 `AgentSession.sessionId()` 的契约(同 agent.ts 那句)——今天没有任何调用方
          // 读它(秘书没有 resume/rewind/fork 的 UI),纯粹是"实现接口就要老实填"。
          sessionId = message.session_id
        }
        // `slash` 这一份秘书用不上(她没有输入框的 `/` 菜单),但 TranslateCtx 要求填 ——
        // 故意做成必填:漏填的那条驱动会少发 `commands` 事件,而那是**静默**的。
        const ctx: TranslateCtx = { runId, toolLabels, usage: usageAcc, suppressed, tasks, pendingCreates, stream: streamState, slash: slashState, gatewayBaseUrl }
        // resume 不到:CLI 先吐一条 error result 再退出(实测)。翻译层那句「换个说法再试一次」在这儿
        // 是错的指路;session id 里的 401/403 还会骗过宽口径的 isAuthMessage,把"登录过期"记上一格
        // (noteAuthExpired 是全局的,重新登录后还会把主对话那边也拆一遍)。同 agent.ts 那段。
        const resumeErrors = message.type === 'result' && message.subtype !== 'success' ? (message.errors?.filter(isResumeMissing) ?? []) : []
        for (const event of translateSdkMessage(message, ctx)) {
          if (resumeErrors.length > 0) {
            if (event.kind === 'auth-required') continue
            if (event.kind === 'result' && !event.ok) {
              resumeExplained = true
              handlers.onEvent({ ...event, summary: `${BUTLER_RESUME_MISSING_TEXT}\n(${resumeErrors[0]})` })
              continue
            }
          }
          // 认证挂了记一格 —— 和主对话那条(agent.ts 的 emit)是同一件事:同一份令牌,
          // 用户登回来一次该把两边一起救活。
          if (event.kind === 'auth-required') noteAuthExpired()
          handlers.onEvent(event)
        }
        if (message.type === 'result') handlers.onEvent({ kind: 'busy', runId, busy: false })
      }
      // 迭代器自己走完(没抛)而不是我们拆的:子进程正常退出了,会话同样不在了 —— 照样说一声。
      // resume 不到已经说过"再说也接不上"就别补这句"再说一句会接着继续"(同 agent.ts 那段)。
      if (!endedByUs && !resumeExplained) handlers.onEvent({ kind: 'notice', runId, level: 'error', text: BUTLER_CLI_EXITED_TEXT })
    } catch (err) {
      // 走到这里几乎总是子进程已经退出;循环体里我们自己的代码抛了也落到这里(那时 CLI 还活着,
      // "进程退出了"那半句不准,detail 里的原话分得出来 —— 取舍同 agent.ts 那段)。
      // ⚠️ 原来这里说「秘书这边出了点问题,稍后再试。」—— 再说一句进的正是这段死会话,秘书面板从此
      // 一直转圈。现在每一支都说发生了什么、下一步怎么做,机器串放 detail。
      if (!endedByUs) {
        const msg = err instanceof Error ? err.message : String(err)
        // resume 不到排在认证**之前**判:session id 里的 401/403 会骗过 isAuthMessage。
        if (isResumeMissing(msg)) {
          if (!resumeExplained) handlers.onEvent({ kind: 'notice', runId, level: 'error', text: BUTLER_RESUME_MISSING_TEXT, detail: msg })
        } else if (isAuthMessage(msg)) {
          // 认证挂了的话要说清楚是哪回事、并把登录框弹出来 —— 否则秘书只会反复说"出了点问题",
          // 而真正该做的事(重新登录)用户永远猜不到。用户报的就是先在她这儿撞上的。
          // 网关账号被拒的是它自己的密钥,登录框救不了(同 agent.ts)。
          handlers.onEvent({ kind: 'notice', runId, level: 'error', text: gatewayBaseUrl ? gatewayAuthText(gatewayBaseUrl) : AUTH_EXPIRED_TEXT })
          if (!gatewayBaseUrl) {
            noteAuthExpired()
            handlers.onEvent({ kind: 'auth-required', runId })
          }
        } else {
          handlers.onEvent({ kind: 'notice', runId, level: 'error', text: BUTLER_CLI_EXITED_TEXT, detail: msg })
        }
      }
    } finally {
      // 先记死、再发 busy:false —— 收到 busy:false 就来问 isAlive 的人得拿到真话。
      loopEnded = true
      // 关输入流:SDK 的 streamInput 还挂在它上面等下一句,不关就一直攥着这段作废的 Query。
      input.close()
      handlers.onEvent({ kind: 'busy', runId, busy: false })
    }
  })()

  return {
    send(prompt, images) {
      const trimmed = (prompt ?? '').trim()
      // Only live (base64) images are sent; ref-only restored images have no base64.
      const imgs = (Array.isArray(images) ? images : []).filter(
        (im): im is ImageInput & { dataBase64: string } => typeof im.dataBase64 === 'string' && im.dataBase64.length > 0
      )
      if (!trimmed && imgs.length === 0) {
        handlers.onEvent({ kind: 'notice', runId, level: 'warn', text: '想让我做点什么?说一句吧。' })
        return
      }
      // 死会话上不亮转圈:busy:true 之后再也不会有 busy:false。正常路径到不了这儿(theSession 先问
      // isAlive、死了就重建),这一道兜的是绕过它直接拿着会话对象说话的调用方。
      if (loopEnded) {
        handlers.onEvent({ kind: 'notice', runId, level: 'error', text: '助理背后的 Claude Code 进程已经退出了,这一句没有发出去。再说一次会重新启动它。' })
        return
      }
      handlers.onEvent({ kind: 'busy', runId, busy: true })
      // 时间戳 + 面板状态盖在用户这一句上(见 turnPrefix):她算相对时间要有个"现在",
      // 也要知道她起草的草稿现在到底还在不在面板里(那件事只有 main 知道)。
      const stamped = butlerTurnText(trimmed)
      const content = imgs.length
        ? [
            { type: 'text' as const, text: stamped },
            ...imgs.map((im) => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: im.mediaType, data: im.dataBase64 }
            }))
          ]
        : stamped
      input.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } } as SDKUserMessage)
    },
    async interrupt() {
      // 死会话上点停止:没有东西可停(q.interrupt() 会以 "Query closed before response received" reject)。
      if (loopEnded) return
      try {
        await q.interrupt()
      } catch {
        /* interrupting an idle session is harmless */
      }
    },
    // 下面这一串到 end() 之前都是纯类型桩——`butler-ipc.ts` 没有任何通道调它们(没有模型/效果/
    // 权限档选择器,没有 checkpoint 回退/分叉,没有用量面板)。理由见函数头注最后一段。
    async setModel() {
      /* 秘书的模型由槽位固定(modelFor('butler',{slot:'butler'})),没有切换入口。 */
    },
    async setEffort() {
      /* 同上——没有档位选择器。 */
    },
    async setMode() {
      /* 秘书没有权限模式选择器(她自己的 canUseTool 不看 permissionMode)。 */
    },
    // `setPermissions` 刻意不实现:canUseTool 里的 `getPermissions()` 本来就是每次调用现读,
    // 天然最新,不需要 setter。
    // `isAlive` **要实现**(B1,2026-11-07)。原来这里写的是"会话的真身和这个对象同生共死" —— 不对:
    // 真身是 CLI 子进程,它能先走(崩溃 / OOM / 被杀 / resume 不到),对象还被 butler-ipc 攥着。
    isAlive: () => !loopEnded && !endedByUs,
    sessionId: () => sessionId,
    currentEffort: () => undefined,
    currentUltra: () => false,
    async getUsage() {
      return null
    },
    async supportedModels() {
      return null
    },
    rawLog: () => [],
    async rewind() {
      return { ok: false, filesChanged: 0, error: '助理对话不支持文件回退(没有开启 checkpoint)。' }
    },
    async rewindPreview() {
      return { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '助理对话不支持文件回退(没有开启 checkpoint)。' }
    },
    async fork() {
      return { ok: false, error: '助理对话不支持分叉。' }
    },
    end() {
      // 传 `mcpControl` 当凭证:旧会话的 end() 晚到一步不许把**新会话**的把手清掉
      // (见 butler-live.ts 里 registerButlerMcpControl 的注释)。
      registerButlerMcpControl(null, mcpControl)
      // 先记"是我们拆的",再 abort —— abort 让迭代器抛出时,catch 读到的必须已经是 true。
      endedByUs = true
      try {
        abortController.abort()
      } catch {
        /* already torn down */
      }
      input.close()
    },
    async reloadSkills() {
      try {
        await q.reloadSkills()
      } catch {
        /* 老 CLI 可能没有这个控制通道 —— 重载失败只是下次重开才生效,不该弹错 */
      }
    }
  }
}

/**
 * Open the butler's live streaming session for one window. Emits the SAME AgentEvent
 * union as the main chat on `agent:event` (runId = BUTLER_RUN_ID). No stub, no canned data.
 */
/**
 * 起一段秘书对话。
 *
 * ⚠️ 收事件的是一个 **`emit` 回调**,不是某个窗口 —— 全 app 只有**一个**秘书会话,事件走
 * 扇出发给所有窗口和所有已连的手机(见 butler-ipc)。以前这里收的是 WebContents、每个窗口
 * 一段会话,那等于两个上下文互相分叉的秘书:在一个窗口里说的话另一个窗口的她不知道,
 * 而两边看起来都是"同一个人"。那正是多窗口方案当初被否掉的那类问题。
 *
 * 这个函数是 `createButlerLocalSession` 的薄封装:把 `emit`/`opts.resume` 翻成
 * `SessionConfig`/`SessionHandlers`,再把回来的 `AgentSession` 投影成 `ButlerSession` 那个更窄的
 * 外部形状(多出来的 `echoId` 参数、"用户说了这句"的回声广播、图片落盘取 id,都是**这一层**的
 * 事——和 `agent-ipc.ts` 的 `runTurn` 在 `session.send(prompt, images)` 之前做的是同一件事、
 * 同一个理由:回声广播是"这段对话属于哪几块屏幕"的关切,不是"这句话要不要送进 SDK"的关切,
 * 不该塞进两参数的 `AgentSession.send`)。
 */
export function createButlerSession(
  emit: (event: AgentEvent) => void,
  opts?: {
    /**
     * 接着这一段 SDK 会话往下说(用户按了「继续」)。**默认不传** —— 秘书的需求零碎,
     * 上一段的上下文多半是噪音,而且每一轮都要重发一遍那份上下文是真金白银。
     */
    resume?: string
    /**
     * 里面那段会话怎么建。缺席 = 本机 Claude(`createButlerLocalSession`)。默认引擎是本机 Codex 时
     * butler-ipc 传 butler-codex.ts 的那份进来 —— 外面这层(回声、图片落盘、空输入)两条共用。
     */
    build?: (config: SessionConfig, handlers: SessionHandlers) => AgentSession
  }
): ButlerSession {
  const runId = BUTLER_RUN_ID
  const config: SessionConfig = { cwd: app.getPath('userData'), runId, ...(opts?.resume ? { resume: opts.resume } : {}) }
  const handlers: SessionHandlers = {
    onEvent: emit,
    // 秘书自己的 canUseTool(见 createButlerLocalSession)从不调这两个——判定是同步的
    // decideButlerTool,没有"弹卡等人答"这条路(文件头注①)。只是满足 SessionHandlers 的类型。
    requestPermission: async () => ({ behavior: 'deny', message: '助理没有权限确认弹窗。' }),
    requestAnswer: async () => ({ kind: 'cancel' })
  }
  const session = (opts?.build ?? createButlerLocalSession)(config, handlers)

  return {
    send(prompt, images, echoId) {
      const trimmed = (prompt ?? '').trim()
      // Only live (base64) images are sent; ref-only restored images have no base64.
      const imgs = (Array.isArray(images) ? images : []).filter(
        (im): im is ImageInput & { dataBase64: string } => typeof im.dataBase64 === 'string' && im.dataBase64.length > 0
      )
      if (!trimmed && imgs.length === 0) {
        emit({ kind: 'notice', runId, level: 'warn', text: '想让我做点什么?说一句吧。' })
        return
      }
      // ★ 把"用户说了这句"也发进事件流。全 app 只有一段秘书对话,而看它的可能有好几块屏幕
      //   (两个窗口 + 手机)—— 不发这条,别的屏幕上就只剩她在自言自语。
      //   **发的是原话,不带时间戳** —— `nowStamp()` 是给模型算相对时间的,不是说给人听的。
      // 图给 **content-id**,不只是张数(手机端拿张数只画得出「🖼 N 张图」)。saveImages 按内容
      // 哈希去重,所以和渲染层自己那次存得出同一个文件、同一个 id。
      const imageIds = imgs.length
        ? saveImages(imgs)
            .filter((r): r is ImageRef => !!r)
            .map((r) => r.id)
        : []
      emit({
        kind: 'user',
        runId,
        text: trimmed,
        ...(imgs.length ? { images: imgs.length } : {}),
        ...(imageIds.length ? { imageIds } : {}),
        ...(echoId ? { echoId } : {})
      })
      session.send(trimmed, imgs)
    },
    async reloadSkills() {
      await session.reloadSkills?.()
    },
    async interrupt() {
      await session.interrupt()
    },
    end() {
      session.end()
    },
    isAlive: () => session.isAlive?.() !== false,
    // CLI 报过 session id 就接那一段;一句都没跑到 init 就死了的话退回建它时给的 resume ——
    // 两样都没有说明这段里还没有任何上下文可接。
    resumeId: () => session.sessionId() ?? opts?.resume
  }
}
