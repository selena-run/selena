// 长期记忆(semantic 层)的 4 个工具:remember / recall / forget / search_history。
// P2-1 从 butler-tools.ts 按域拆出来,见该目录 index.ts 文件头的整体说明。
//
// 「越来越聪明」的核心不是更大的上下文,而是**跨会话记住东西**。这三个工具(remember 起)是
// 写入端;读取端是系统提示里那一段(main/memory.ts 的 `memoryBlockFor`,建会话时注入一次)。
//
// 这个域里唯一用到 `ctx.projectId` 的工具是 remember 的 scope:'project' —— 所以这里的工厂函数
// 天生带参数 `memoryTools(ctx)`;其它 7 个域的工厂函数不需要参数,但同样是工厂函数而不是静态
// 数组,理由见 index.ts 文件头那段(模块顶层求值 vs 调用时求值的那条教训)。

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { text } from './shared'
import type { MemoryScope } from '../../shared/memory'
import { addMemory, findMemories, setMemoryStatus } from '../memory'
import { searchHistory } from '../episodic'
import { listProjects } from '../projects'

/** 项目 id → 展示名(记忆落在哪个项目下必须说得出名字,id 对用户没意义)。查不到就回 id。 */
function projectName(id?: string): string {
  if (!id) return '未知项目'
  return listProjects().projects.find((p) => p.id === id)?.name ?? id
}

export function memoryTools(ctx: { projectId?: string }): Array<SdkMcpToolDefinition<any>> {
  return [
    tool(
      'remember',
      [
        '把一件**长期有效**的事实/偏好记下来,以后每次对话都会自动想起(跨会话记忆)。',
        '适合记:用户的习惯与偏好(「周三下午不排会」)、稳定的事实(「团队周会固定在周一上午」)、',
        '人(「张三是后端负责人」)、他惯用的做法。**不要**拿它记待办(那是 add_task)、',
        '记一次性的临时信息、或记你自己的推理过程。一条只装一件事,一句话说完。',
        '',
        '⚠️⚠️ 如果他要的是「**到点了 / 某个情况出现时提醒我**」,那**不是记忆** —— 记忆只会在你',
        '下次开口时被想起,**没有任何东西会在那个时刻去看它**。记下来等于那条提醒永远不会响。',
        '那种要用 `watch_for` 立一条会自己触发的规矩(「工作时间连续 5 分钟没在计时就提醒我」',
        '「每周五下班前提醒我写周报」都属于这一类)。判据一句话:**这件事需要有人在某个时刻叫他一声吗?**',
        '',
        '⚠️ `basis` 必须诚实填,它决定这条记忆要不要先给用户过目:',
        '  - `user-said`:用户**明确说了**要记住/以后都这样(「记住我不喝咖啡」「以后都发我周报」)→ 直接生效。',
        '  - `inferred`:你自己从对话里**推断**出来的 → 进「她想记住的」等用户点头,点头前不生效。',
        '拿不准就填 inferred —— 记错一条会一直影响之后每次对话,而用户看不见你为什么变了。',
        '',
        '⚠️ 用户**改主意**时(以前说 A、现在说 B):先 `recall` 找出旧那条的 id,填进 `supersedes` ——',
        '不然新旧两条会同时进提示、互相矛盾,而这种矛盾没人看得见。'
      ].join('\n'),
      {
        text: z.string().describe('这件事,一句话(不超过 200 字)'),
        basis: z.enum(['user-said', 'inferred']).describe("'user-said'=用户明说要记;'inferred'=你自己推断的(会先等用户过目)"),
        kind: z
          .enum(['fact', 'preference', 'person', 'project', 'workflow'])
          .optional()
          .describe('类别:fact 事实 / preference 偏好 / person 人 / project 项目 / workflow 习惯做法'),
        scope: z
          .enum(['global', 'butler', 'project'])
          .optional()
          .describe(
            "'global'=所有对话都记住(默认,适合关于用户本人的事);'butler'=只有助理需要知道的;" +
              "'project'=只记在**当前项目**下(构建命令、代码风格约定这类;只有该项目的主对话会读到,助理读不到)"
          ),
        note: z.string().optional().describe('出处:哪次对话、什么场景下说的(便于以后判断这条还算不算数)'),
        expiresAt: z.string().optional().describe('限时事实的失效时刻,ISO 8601(例「这周在出差」)。长期有效就不要填'),
        supersedes: z
          .array(z.string())
          .optional()
          .describe(
            '这条要**取代**哪几条旧记忆(id 来自 recall)。用户改主意时必须填 —— 例如以前记了' +
              '「这个项目用 pnpm」,现在他说「改用 yarn 了」,就把旧那条的 id 填进来。' +
              '不填的话两条会同时进提示、互相矛盾。被取代的走归档(可找回),不是删除。'
          )
      },
      async (args) => {
        const pending = args.basis !== 'user-said'
        // 'project' 要解析成真实作用域。**没有项目上下文时如实拒**(秘书会话就是这种情况)——
        // 静默退回 global 会让"只给这个项目"的意图变成全局记忆,而没人看得出来。
        if (args.scope === 'project' && !ctx.projectId) {
          return text(
            "这段对话不属于某个项目,所以记不了「只给这个项目」的记忆。要么用 scope:'global'(所有对话都记住),要么让用户在那个项目的对话里再说一次。"
          )
        }
        const scope: MemoryScope | undefined = args.scope === 'project' ? `project:${ctx.projectId}` : args.scope
        const res = addMemory(
          {
            text: args.text,
            ...(args.kind ? { kind: args.kind } : {}),
            ...(scope ? { scope } : {}),
            ...(args.expiresAt ? { expiresAt: args.expiresAt } : {}),
            ...(args.note ? { origin: { note: args.note } } : {}),
            // `basis` 同时决定**两件**事:要不要过目(下面的 pending),以及**这条内容是谁的**。
            // 曾经这里写死 'butler',于是"你让我记的"在 设置→记忆 里也标成「她推断的」——
            // 而回头审一条可疑记忆时,"我说过这句" 和 "她自己猜的" 恰恰是最需要分开的两件事。
            source: args.basis === 'user-said' ? 'user' : 'butler'
          },
          pending,
          Array.isArray(args.supersedes) ? args.supersedes : []
        )
        if (!res.ok) {
          if (res.reason === 'full') return text('记不下了:长期记忆已经满了。请用户去 设置 → 记忆 里清掉一些不再需要的。')
          return text('这条没记下来(内容为空或不合法)。用一句话把要记的事说清楚再试。')
        }
        const item = res.item as NonNullable<typeof res.item>
        // 作用域一定要说出来:落错了(尤其项目)用户得看得见才改得了。
        const where =
          item.scope === 'global'
            ? '所有对话都会想起'
            : item.scope === 'butler'
              ? '只有助理自己会想起'
              : `只在项目「${projectName(ctx.projectId)}」的对话里想起`
        // 取代了什么必须说出来:归档是可逆的,但用户得知道刚刚有旧记忆被撤下。
        const replaced = res.superseded?.length ? `同时撤下了旧的:${res.superseded.map((t) => `「${t}」`).join('、')}。` : ''
        return text(
          pending
            ? `已放进「她想记住的」等用户过目:「${item.text}」(${where})。**现在还没生效** —— 用户在 ✦ 助理里点「记下」之后才会长期生效。可以顺口问一句要不要记。` +
                (args.supersedes?.length ? '(要取代的旧记忆等这条生效后才会撤下。)' : '')
            : `记住了:「${item.text}」——${where}。${replaced}(用户可在 设置 → 记忆 里查看或删除。)`
        )
      }
    ),
    tool(
      'recall',
      '查一查以前记住过什么(长期记忆)。系统提示里已经带了当前生效的记忆,所以**通常不用调它** —— 只在需要确认"我到底记过没有"、或者要拿某条记忆的 id 去 forget 时用。只读。',
      {
        query: z.string().optional().describe('关键词(多个词用空格分开,是 AND 关系);留空 = 列出全部'),
        limit: z.number().optional().describe('最多返回几条,默认 20')
      },
      async (args) => {
        const found = findMemories(args.query ?? '', args.limit)
        if (found.length === 0) return text(args.query ? `没有记过跟「${args.query}」有关的事。` : '还没有记住任何事。')
        const lines = found.map((m) => `- [${m.id}] ${m.text}${m.scope === 'butler' ? '(只你知道)' : ''}`)
        return text(`记住的事(${found.length} 条,id 在方括号里):\n${lines.join('\n')}`)
      }
    ),
    tool(
      'forget',
      '把一条记忆归档,不再影响以后的对话(**不是删除** —— 用户还能在 设置 → 记忆 里翻回来)。用户说「别再记着…了」「那条不对」时用。id 必须来自 recall,不要猜。',
      { id: z.string().describe('记忆 id(来自 recall 的方括号)') },
      async (args) => {
        const res = setMemoryStatus(args.id, 'archived')
        if (!res.ok) return text(`找不到 id 为「${args.id}」的记忆。先用 recall 拿当前的真实 id 再重试,不要凭记忆填 id。`)
        return text('已经不记着这件事了(归档,用户仍可在 设置 → 记忆 里找回)。')
      }
    ),
    tool(
      'search_history',
      [
        '在**过去的对话记录**里搜(本机索引,不联网)。用户问「这个问题我们以前是怎么解决的」「上次那个报错是什么原因」',
        '「我之前让你做的那个 X 呢」时用它 —— 你自己的上下文只有这一段对话,更早的事只能查。',
        '中文直接搜(两个字也行),也可以搜英文标识符、报错码、命令名。多个词是 AND 关系。',
        '',
        '⚠️ 如果它告诉你索引用不了,**如实转告**,不要说成"没找到"/"你没提过这事" —— 那是两件完全不同的事。'
      ].join('\n'),
      {
        query: z.string().describe('关键词。例:「授权」「missing_scope」「会议室」'),
        limit: z.number().optional().describe('最多返回几条,默认 8,上限 20')
      },
      async (args) => {
        const { state, hits } = await searchHistory(args.query, args.limit)
        if (!state.available) {
          return text(
            `查不了历史:${state.detail ?? '本机的历史索引用不了。'}\n**这不等于"没有这回事"** —— 请如实告诉用户查不了,别下"你没说过"的结论。`
          )
        }
        if (hits.length === 0) {
          const scope = state.messages > 0 ? `(已索引 ${state.sessions} 段对话、${state.messages} 条消息)` : '(历史索引还是空的,可能刚装好没多久)'
          return text(`过去的对话里没搜到跟「${args.query}」有关的内容${scope}。`)
        }
        const lines = hits.map((h) => `- ${h.when ? h.when.slice(0, 16).replace('T', ' ') : '时间未知'} · ${h.role}: ${h.snippet}`)
        return text(`在过去的对话里找到 ${hits.length} 条:\n${lines.join('\n')}`)
      }
    )
  ]
}
