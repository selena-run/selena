// 不成域的散件:push_notice / list_recent_sessions / save_skill / reconnect_tools。P2-1 从
// butler-tools.ts 按域拆出来,见该目录 index.ts 文件头的整体说明。

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { mcpToolToken } from '../../shared/mcp'
import { text } from './shared'
import { mintNoticeKey, notifyEvent } from '../notify-event'
import { butlerMcpControl, type ButlerMcpServerLive } from '../butler-live'
import { recentSessionsEverywhere, transcriptAt } from '../session-repo'
import { MAX_LEARNED_SKILLS, saveSkillDraft } from '../learned-skills'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * `list_recent_sessions` 往前看的硬上限:七天。
 *
 * 常量化是为了**让这个数字出现在她读到的文字里** —— 她问不到的东西必须知道自己问不到,
 * 否则 8 天前那段会话在她嘴里是"没有这回事"。真要更早的只能 `search_history` 按内容搜。
 */
const MAX_RECENT_HOURS = 168

/** 一台 server 报给模型的那一行。状态原样给,**不翻译成"好/不好"**。 */
function lineOf(s: ButlerMcpServerLive): string {
  const who = s.label === s.id ? s.id : `${s.label}(${s.id})`
  // 工具数读不到(Codex 不报)就不写这半句 —— 写「? 个工具」模型会当成连上了但有毛病。
  const n = s.toolCount === undefined ? '' : `,${s.toolCount} 个工具`
  if (s.status === 'connected') return `- ${who} = connected${n} → 现在可以直接调 mcp__${s.id}__*`
  return `- ${who} = ${s.status}${s.error ? `:${s.error}` : ''}`
}

/**
 * 按 id 或显示名找一台(大小写不敏感)。模型手里多半只有工具名里那段 id,但人会说显示名。
 * 工具名里那段在 Claude Code 下是换过字符的(`cc:sre` → `cc_sre`,见 shared/mcp.ts 的 `mcpToolToken`),原样的都对不上才比它。
 */
function findServer(list: ButlerMcpServerLive[], want: string): ButlerMcpServerLive | undefined {
  const w = want.toLowerCase()
  return list.find((s) => s.id.toLowerCase() === w || s.label.toLowerCase() === w) ?? list.find((s) => mcpToolToken(s.id).toLowerCase() === w)
}

export function miscTools(): Array<SdkMcpToolDefinition<any>> {
  return [
  tool(
    'push_notice',
    '给用户弹一条通知(同时进 🔔 通知与系统通知)。用于需要主动提醒用户的重要事项。',
    {
      title: z.string().describe('通知标题'),
      body: z.string().optional().describe('通知正文(可选)'),
      key: z
        .string()
        .optional()
        .describe(
          '这条通知说的是**哪件事**的稳定标识。同一件事以后再提醒时填同一个 key,' +
            '用户点掉一次,后面这几条就一起算处理过了。用英文短横线命名,带上具体对象,' +
            '例:`mcp-ops-mcp-down`、`oncall-ticket-10-30`。拿不准就别填。'
        )
    },
    async (args) => {
      const body = args.body ?? ''
      // ⚠️ `key` 必须是**可选**的,这是选它的唯一理由:模型不填 / 每次填得不一样 ⇒ 退回现铸,
      // 行为等于没做关联(= 升级前的老样子)。而如果反过来强制填,模型给两件不同的事填了
      // 同一个 key ⇒ 你点掉一条、另一条跟着暗 ⇒ **错过东西**,且没有任何报错。
      // 良性的那个失败方向才是默认值该站的地方。
      notifyEvent({
        key: args.key ? `notice:${args.key}` : mintNoticeKey(),
        title: args.title,
        body,
        // 她主动开的口 → 点开找她本人(抽屉里就是这条 🔔 的原文和上下文)。
        target: { kind: 'butler' }
      })
      return text('已提醒用户。')
    }
  ),
  tool(
    'list_recent_sessions',
    [
      '列出用户最近的对话会话(标题 + 一小段摘要),用于了解最近在忙什么。只读,不改动任何东西。',
      '每行开头是**会话 id**:用户消息里出现「之前那段会话「…」(会话 id xxx)」时,按那个 id 认人,',
      '不要拿标题去比对 —— 这里给的是首条消息的摘要,跟界面上显示的标题本来就不是同一个字符串。',
      `⚠️ 只看得到最近 ${MAX_RECENT_HOURS} 小时(hours 的硬上限)。更早的会话这个工具一条都看不见,得用 search_history 按内容搜。`
    ].join('\n'),
    {
      hours: z.number().optional().describe(`往前看多少小时,默认 24,上限 ${MAX_RECENT_HOURS}(七天)`),
      limit: z.number().optional().describe('最多返回几个会话,默认 8,上限 20')
    },
    async (args) => {
      const hours = typeof args.hours === 'number' && args.hours > 0 ? Math.min(args.hours, MAX_RECENT_HOURS) : 24
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 20) : 8
      // 走 `session-repo`:远程项目的记录在那台机器上,本机扫 `~/.claude` 一条都看不见。
      const sweep = await recentSessionsEverywhere(Date.now() - hours * 3600_000)
      const recent = sweep.items.slice(0, limit)
      // ⚠️ 有引擎读不到时**必须**把这句放在最前面。一份少了一台引擎的列表和一份完整的列表
      //    在她嘴里长得一模一样,而"你最近没聊过 X"是会让人真的改主意的那种错。
      const warn = sweep.unreachable.length
        ? `⚠️ ${sweep.unreachable.join(';')}——下面这份是**不完整的**。\n`
        : ''
      if (recent.length === 0) return text(`${warn}最近 ${hours} 小时没有会话记录。`)
      const parts: string[] = []
      for (const r of recent) {
        let items: Awaited<ReturnType<typeof transcriptAt>> = null
        try {
          items = await transcriptAt(r.cwd, r.sessionId)
        } catch {
          /* 这一段的正文读不到 —— 下面退成"(读不到正文)",时间那一格照旧给 */
        }
        const firstUser = items?.find((it) => it.kind === 'user' && 'text' in it && it.text)
        const digest =
          firstUser && 'text' in firstUser
            ? firstUser.text.replace(/\s+/g, ' ').slice(0, 80)
            : items === null
              ? '(读不到正文)'
              : '(无文本)'
        // id 排在最前面:用户消息里那句 `之前那段会话「…」(会话 id xxx)` 里的就是它
        // (renderer/mention-sources.ts 的 `mentionText`),她认人只该靠这一格。
        parts.push(`- ${r.sessionId} · ${new Date(r.mtimeMs).toLocaleString()} · ${digest}`)
      }
      return text(`${warn}最近 ${hours} 小时的会话(共 ${recent.length} 个):\n${parts.join('\n')}`)
    }
  ),

  // ── 把没接上的 MCP 工具重新接上(不重开会话)────────────────────────────────
  //
  // 修的是用户 2026-09-15 报的一句话:「秘书执行任务时发现 tool 没就绪(比如 ops-mcp 没启动)
  // 导致任务失败,她能把镜像拉起来,但这段会话没加载那个 tool,还是执行不了」。
  //
  // 根因:会话的 MCP 名单在 `butler-session.ts` 建会话那一刻由 `buildMcpServers()` 定死,
  // 那一刻连不上的 server 就整段会话都不存在了 —— 之后把容器拉起来,会话这边一无所知。
  //
  // ⚠️ 他最初要的是「新起一个会话」的工具,这里**给的是更好的那个**:实测
  // (`e2e/labs/_mcp-reconnect-probe.mjs` + `_mcp-reconnect-live-probe.mjs`,2026-09-15)证明
  // 不用重开会话 ——
  //   ① `toggleMcpServer(id,false)` → `(id,true)` 能把一台 failed 的 stdio server 救活;
  //   ② 救活之后模型**在同一个回合里**就能调到新出现的 `mcp__<id>__*`(两趟:走 ToolSearch
  //      的和禁掉 ToolSearch 的,都通过)。
  // 于是上下文一个字都不用丢,也不需要"把没干完的事交接给下一段会话"那套容易静默失效的东西。
  // 真救不活时(容器其实没起来)这个工具会如实说,那时才轮到让用户去点抽屉里的「新会话」。
  tool(
    'reconnect_tools',
    [
      '把**这段对话里没接上的 MCP 工具重新接上**,不用重开对话、也不会丢掉刚才聊的内容。',
      '',
      '什么时候用:你调一个 `mcp__xxx__yyy` 工具时被告知"没有这个工具",而你知道它本该存在 ——',
      '多半是这段对话刚建立的时候,那台 MCP 服务所在的进程/容器还没起来(例:ops-mcp 的镜像没拉起来)。',
      '**正确顺序是:先把那个进程/容器真的拉起来(Bash),再调这个工具**;反过来调只会再失败一次。',
      '',
      '接上之后你**当场就能调**那些工具,不必等下一轮、也不必让用户重开对话(这条是实测过的)。',
      '不传 server 就是把所有没连上的都试一遍;都连着的话它什么都不动,只把状态报给你(可以当体检用)。',
      '',
      '它**接不上的时候会如实说,并把失败原因原样给你** —— 那句话是判断"那个容器到底起没起来"的唯一线索,',
      '别把它转述成"工具不可用"就完事,也别在没读过那句话之前猜原因。'
    ].join('\n'),
    {
      server: z
        .string()
        .optional()
        .describe('只接这一台。填工具名里的那一段(`mcp__这里__工具名`)或设置里的显示名;不填 = 所有没连上的都试一遍'),
      why: z.string().optional().describe('为什么要重连(例:刚拉起了 ops-mcp 的镜像)。只用于日志,不影响行为')
    },
    async (args) => {
      const ctrl = butlerMcpControl()
      if (!ctrl) {
        return text(
          '读不到这段对话的工具连接状态(没有活着的会话,或者这台机器的 CLI 不支持这个控制通道)。' +
            '如实告诉用户:要让刚起来的那台 MCP 生效,他得去助理面板点一下「新会话」。'
        )
      }
      let before: ButlerMcpServerLive[]
      try {
        before = await ctrl.status()
      } catch (err) {
        return text(`问不到 MCP 的连接状态:${errText(err)}。这是**读不到**,不是"没有工具" —— 别据此下结论。`)
      }

      const notes: string[] = []
      const want = (args.server ?? '').trim()
      if (want) {
        const hit = findServer(before, want)
        if (hit) {
          try {
            await ctrl.reconnect(hit.id)
          } catch (err) {
            notes.push(`重连「${hit.label}」时报错:${errText(err)}`)
          }
        } else {
          // 建会话时压根没注入过这台(用户刚在 设置→扩展 里新加/打开的)——
          // 这一格只能靠「全集替换」补进来,`toggleMcpServer` 对没见过的 id 会抛 Server not found。
          notes.push(`这段对话里没有叫「${want}」的 MCP,按"它是刚被加上/打开的"处理,补一次全集。`)
          try {
            const r = await ctrl.addMissing()
            if (r.added.length) notes.push(`补进来了:${r.added.join('、')}。`)
            for (const [id, msg] of Object.entries(r.errors)) notes.push(`${id} 没连上:${msg}`)
            if (!r.added.length && !Object.keys(r.errors).length)
              notes.push('一台都没补进来 —— 多半是它在 设置→扩展 里没开,或者压根没配。让用户去看一眼。')
          } catch (err) {
            notes.push(`补全集时报错:${errText(err)}`)
          }
        }
      } else {
        const broken = before.filter((s) => s.status !== 'connected')
        if (broken.length === 0) notes.push('本来就都连着,什么都没动。')
        for (const s of broken) {
          try {
            await ctrl.reconnect(s.id)
          } catch (err) {
            notes.push(`重连「${s.label}」时报错:${errText(err)}`)
          }
        }
      }

      let after: ButlerMcpServerLive[]
      try {
        after = await ctrl.status()
      } catch (err) {
        return text(
          [...notes, `动作做完了,但回读状态失败:${errText(err)}。`, '**别猜它到底接上没有** —— 直接试着调一次那个工具,以真实返回为准。'].join(
            '\n'
          )
        )
      }

      // 「谁变好了」单独说一句:一整份状态表里,这一行才是可以据此接着干活的那条消息。
      const wasBroken = new Set(before.filter((s) => s.status !== 'connected').map((s) => s.id))
      const fixed = after.filter((s) => s.status === 'connected' && wasBroken.has(s.id))
      const stillBroken = after.filter((s) => s.status !== 'connected')

      const head = fixed.length
        ? `✅ 接上了:${fixed.map((s) => s.label).join('、')} —— **现在就能直接调它们的工具**(不用重开对话,也不用等下一轮)。`
        : stillBroken.length
          ? '⛔ 一台都没接上。'
          : '没有需要重连的。'
      const tail = stillBroken.length
        ? [
            '',
            `还没接上的:${stillBroken.map((s) => s.label).join('、')}。上面那行的失败原因是原文,照它判断 ——` +
              '常见的是那个进程/容器其实没起来(先用 Bash 确认它真的在跑),或者命令/端口配错了(设置→扩展)。',
            '**不要把"我连不上"说成"没有这个工具"或者"这件事做不了"** —— 如实告诉用户卡在哪一台、报的是什么错。'
          ]
        : []

      return text([head, ...notes.map((n) => `· ${n}`), '', '现在的状态:', ...after.map(lineOf), ...tail].join('\n'))
    }
  ),

  // ── 沉淀技能(procedural 层)──────────────────────────────────────────────
  tool(
    'save_skill',
    [
      '把**刚办完的这类事该怎么做**写成一份技能文档存起来,以后遇到相似的事会自动加载回来当操作手册。',
      '',
      '什么时候该用(两个条件都要满足):',
      '  ① 这件事是多步的,而且**以后还会再来**(不是一次性的);',
      '  ② 过程里有"本来会做错、后来才发现"的规矩 —— 比如某个接口要先查 id 再调、某个参数不传就会静默降级。',
      '把那些教训写进去,才是这份文档的价值。只是把步骤重抄一遍没有意义。',
      '',
      '不要用它记:一次性的操作、用户的偏好(那是 remember)、待办(那是 add_task)。',
      '存下来的是**草稿**,要用户点头才会真正生效 —— 所以写完顺口告诉用户你沉淀了什么、让他去看一眼。'
    ].join('\n'),
    {
      slug: z.string().describe('英文短横线命名的目录名,例 book-meeting-room(只能小写字母、数字、短横线,≤40 字)'),
      description: z
        .string()
        .describe('一句话说明"什么时候该用这份技能" —— 以后是靠这句话决定要不要加载它的,写得具体些(≤300 字)'),
      body: z.string().describe('正文,markdown。写清楚步骤 + 那几条容易踩的坑(≤8000 字)')
    },
    async (args) => {
      const res = saveSkillDraft(args.slug, args.description, args.body)
      if (res.ok) {
        return text(
          `已沉淀成技能草稿「${args.slug}」。**还没生效** —— 用户在 设置 → 记忆 → 沉淀的技能 里点「用起来」之后,以后遇到这类事你就会自动读到它。跟用户说一句你学到了什么。`
        )
      }
      const why: Record<string, string> = {
        slug: 'slug 不合法:只能用小写字母、数字和短横线(例 book-meeting-room),不超过 40 字。',
        empty: '正文是空的。',
        desc: 'description 是空的 —— 那句话是以后判断"要不要用这份技能"的唯一依据,必须写。',
        full: `已经沉淀了 ${MAX_LEARNED_SKILLS} 份技能(上限)。请用户去 设置 → 记忆 → 沉淀的技能 里删掉不用的。`,
        io: '写文件失败了。'
      }
      return text(`技能没存下来:${why[res.reason ?? 'io'] ?? '未知原因。'}`)
    }
  )
  ]
}
