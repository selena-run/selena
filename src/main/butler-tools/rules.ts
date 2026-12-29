// 常驻规矩(到点/到条件就自己发生的那些):watch_for / list_watches / stop_watch。
// P2-1 从 butler-tools.ts 按域拆出来,见该目录 index.ts 文件头的整体说明。
//
// 这三个工具填的是 memory.ts 的 `remember` 那句 ⚠️⚠️ 指出的缺口:记忆只在你开口时被想起,而
// 「5 分钟没在计时就提醒我」需要**有人在那个时刻去看**。求值由主进程每分钟跑一次
// (shared/rules.ts / main/rules-plan.ts / main/butler-rules.ts)。
//
// 命名刻意避开 "rule" 这个词:本仓 shared/perm-rules.ts 已经占了"规则"的语义(权限名单)。

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { text } from './shared'
import { addRule, getRuleState, getRules as listRules, setRuleEnabled } from '../butler'
import {
  ASK_MIN_COOLDOWN_MIN,
  DEFAULT_COOLDOWN_MIN,
  MAX_RULES,
  MIN_FOR_MIN,
  RULE_SIGNALS,
  RULE_SIGNAL_INFO,
  RULE_TEST_OPS,
  describeRule
} from '../../shared/rules'
import { WORK_HOURS_LABEL } from '../../shared/worktime'

// ── 常驻规矩的入参形状(watch_for)────────────────────────────────────────────
//
// 三段都做成**嵌套的 union**,刻意不摊成十几个可选字段:摊平之后模型能构造出 `at` 和 `when`
// 同时给的非法组合(而那种"看起来填对了、其实两套语义打架"的入参最难查),嵌套 union 让非法态
// 在 schema 层就不存在。房规照上面的 RECURRENCE_SCHEMA:每个字段一句 describe。

/** 信号清单那段说明 —— 一处真值(shared/rules.ts 的 RULE_SIGNAL_INFO),不在这儿重抄一遍中文。 */
const SIGNAL_MENU = RULE_SIGNALS.map((s) => {
  const info = RULE_SIGNAL_INFO[s]
  return `  ${s} = ${info.name}:${info.means}${info.counted ? '(计数型,可用 atLeast/atMost)' : '(是/否)'}`
}).join('\n')

const RULE_TRIGGER_SCHEMA = z
  .union([
    z.object({
      kind: z.literal('at'),
      at: z.string().describe("本地时刻 'HH:mm',例 '18:30'。一天最多触发一次;错过超过 2 小时就作罢")
    }),
    z.object({
      kind: z.literal('when'),
      signal: z
        .enum(RULE_SIGNALS)
        .describe(`要盯哪个量。**只有这几个,清单之外的一律不要硬套**:\n${SIGNAL_MENU}`),
      test: z
        .object({
          op: z
            .enum(RULE_TEST_OPS)
            .describe(
              "on=成立/大于零;off=不成立/等于零;atLeast/atMost=和 n 比(只对计数型信号有意义," +
                '用在是/否型信号上会被拒)'
            ),
          n: z.number().optional().describe('atLeast / atMost 的阈值')
        })
        .describe('判据'),
      forMin: z
        .number()
        .describe(
          `这个条件要**连续成立**多少分钟才算命中(「连续 5 分钟…」→ 5)。下限 ${MIN_FOR_MIN} ——` +
            '判定每分钟跑一次,1 分钟的门槛是抛硬币。**条件中间断一下就要重新攒**'
        )
    })
  ])
  .describe('什么时候触发:到点型(at)或者"某个情况持续了多久"型(when)')

const RULE_WINDOW_SCHEMA = z
  .object({
    workHours: z
      .boolean()
      .optional()
      .describe(`只在工作时间内算(${WORK_HOURS_LABEL})。用户说「工作时间内…」「上班的时候…」→ 填 true`),
    days: z.array(z.number()).optional().describe('只在这几个星期几:0=周日…6=周六。例「每周五」→ [5]'),
    from: z.string().optional().describe("只在 'HH:mm' 之后。要把 19:00–20:00 的加班算进来时用它(from '10:00' to '20:00')"),
    to: z.string().optional().describe("只在 'HH:mm' 之前。**不支持跨午夜** —— 那种需求写两条规矩")
  })
  .describe(
    '限定在什么时段内才算(几项之间是 AND)。' +
      '⚠️ 窗口一关,已经攒的连续时长就**作废重新攒** —— 下班了不该接着攒"没在做事"的分钟数'
  )

const RULE_ACTION_SCHEMA = z
  .union([
    z.object({
      kind: z.literal('attention'),
      title: z.string().describe('一行标题,例「现在没有在做的事」'),
      meta: z.string().optional().describe('副行:把判据说清楚,例「工作时间里已经 5 分钟没有待办在计时了」')
    }),
    z.object({
      kind: z.literal('notify'),
      title: z.string().describe('提醒标题'),
      body: z.string().optional().describe('正文一句话')
    }),
    z.object({
      kind: z.literal('ask_butler'),
      ask: z
        .string()
        .describe(
          '交给"那时候的你"去办的一句话,例「看一眼他今天的清单,挑一件最该现在做的,用一句话建议他开始」。' +
            '⚠️ **它会烧一个模型回合**,所以只在需要现查东西/需要判断时用;单纯说一句话请用 notify 或 attention'
        )
    })
  ])
  .describe(
    '到了之后干什么。**默认用 attention** —— 它会挂在「需要你关注」里直到他办掉,' +
      '自带「知道了/稍后提醒/静音」,而且**条件一不成立就自己撤掉**(他一开始计时,那条就没了)。' +
      'notify 只是弹一下,会被后面的通知往下压,适合「该下班了」这类不用办掉的事。'
  )

export function rulesTools(): Array<SdkMcpToolDefinition<any>> {
  return [
  tool(
    'watch_for',
    [
      '立一条**到点、或者某个情况出现时就自己发生**的常驻规矩。',
      '用户说「以后每天…提醒我」「如果…就叫我一声」「连续多久没…就提醒我」时用它。',
      '',
      '**三方分工**(最容易搞混的一处):',
      '  · `add_task` —— 一件**他要做**的事:有时间、能打勾、能计时;重复的用 recurrence。',
      '  · `remember` —— 一条长期**事实/偏好**:你下次对话会想起,但**不会有任何事情自己发生**。',
      '  · `watch_for` —— 一条**会自己触发**的规矩:到点了/条件满了,你去提醒他或去办。',
      '判据一句话:**这件事需要有人在某个时刻叫他一声吗?** 需要 → 用这个。',
      '',
      '⚠️ 你只能盯 `signal` 里列出的那几个量。**用户说的条件不在清单里时,绝对不要硬套一个近似的**',
      '—— 「连续 5 分钟没开会」和「没有待办在计时」不是一回事,套上去等于给他一条看起来在工作、',
      '其实在判别的量的规矩,而这种错他一辈子发现不了。正确做法:如实说你盯不到,把清单报给他,',
      '给一个最接近的替代问他要不要,或者改成待办/记忆。',
      '',
      '**要改一条已有的规矩(改提醒间隔、改措辞、把关掉的重新打开)也用这个工具** —— 照改后的样子',
      '把参数给全就行:同一个条件我会认出是那一条,只更新变了的部分,触发次数不会清零。',
      '**不要**先 stop_watch 再重立(那条路走不通:关掉的规矩仍在表里,重立会撞上它)。',
      '',
      '⚠️ 立完/改完之后**把回执里那句中文原样念给他听** —— 那是他唯一能发现你理解错了的机会。'
    ].join('\n'),
    {
      text: z
        .string()
        .describe(
          '一句话说这条规矩是什么 —— **这句话是给用户看的**(直接显示在他的设置页里),' +
            '所以用对他说话的口气写:「工作时间里连续 5 分钟没有在计时的活,提醒我一声」。' +
            '别写成对我转述(「提醒他…」)——那是他自己的界面,读到"他"会很怪。不超过 120 字'
        ),
      trigger: RULE_TRIGGER_SCHEMA,
      action: RULE_ACTION_SCHEMA,
      window: RULE_WINDOW_SCHEMA.optional(),
      cooldownMin: z
        .number()
        .optional()
        .describe(
          `同一条最少隔多久再触发一次(分钟,默认 ${DEFAULT_COOLDOWN_MIN})。` +
            `ask_butler 档最少 ${ASK_MIN_COOLDOWN_MIN} 分钟 —— 它每次都要烧一个回合。` +
            '想让他一天只被提醒一次就填 1440。'
        ),
      basis: z
        .enum(['user-said', 'inferred'])
        .describe(
          "'user-said'=用户**明确要你盯着** → 立刻生效;" +
            "'inferred'=你自己觉得该盯 → 建成**关着的**,要他自己去设置里勾上才生效。拿不准填 inferred"
        ),
      note: z.string().optional().describe('出处:哪次对话、什么场景下说的')
    },
    async (args) => {
      const enabled = args.basis === 'user-said'
      const res = addRule({
        text: args.text,
        trigger: args.trigger,
        action: args.action,
        ...(args.window ? { window: args.window } : {}),
        ...(typeof args.cooldownMin === 'number' ? { cooldownMin: args.cooldownMin } : {}),
        enabled,
        // 同 remember 的 basis:决定的是"**这条内容是谁的判断**",不是"哪个进程写的"。
        source: enabled ? 'user' : 'butler',
        ...(args.note ? { origin: { note: args.note } } : {})
      })
      if (!res) {
        return text(
          `这条规矩没立起来 —— 要么条件/动作我读不懂,要么规矩已经满了(上限 ${MAX_RULES} 条,让用户去 设置 → 助理 → 「按你立的规矩盯着」清掉一些)。` +
            '把要盯的量、持续多久、到了做什么分别说清楚再试一次。'
        )
      }
      const { rule, created, updated, changes } = res
      // 编译结果必须念回去 —— 这是他唯一能发现"她理解错了"的时机(成本一行)。
      const said = describeRule(rule)
      const where = '设置 → 助理 → 「按你立的规矩盯着」'

      // 撞上既有那条:分「真改了」和「一字未动」两种口径。合成一句的话,"我改了"和"我没改"
      // 在他耳朵里长得一模一样 —— 而那正是他刚说的那句话到底生效了没有。
      if (!created) {
        if (!updated) {
          return text(`这条我已经在盯了(${rule.enabled ? '生效中' : '还没启用'}):${said}\n没有重复添加。`)
        }
        return text(
          `这条我本来就在盯,刚把它改了:**${changes.join('、')}**。\n现在是:${said}\n` +
            `(触发次数没有清零 —— 它还是同一条规矩。改错了就在 ${where} 里删掉重立。)`
        )
      }

      const lossy =
        rule.trigger.kind === 'when' && rule.trigger.signal === 'task_running'
          ? '\n⚠️ 顺便跟他说清楚:我判断「在做事」的依据是**有没有待办在计时**(清单里没有"进行中"这个状态)——' +
            '所以他在写代码但没点 ⏱ 的时候,我也会提醒他。'
          : ''
      return text(
        enabled
          ? `记下了,从现在开始盯着:${said}${lossy}\n(用户可以在 ${where} 里看到它、随时关掉;想改提醒间隔或措辞直接跟你说,你再调一次 watch_for 就行。)`
          : `已经写好但**还没生效**:${said}${lossy}\n这是你自己想盯的,所以要他到 ${where} 里勾上才开始。可以顺口问一句要不要。`
      )
    }
  ),
  tool(
    'list_watches',
    '看一眼你现在都在替他盯着什么(常驻规矩)。系统提示里已经列了,所以**通常不用调它** —— 只在需要拿某条的 id 去 stop_watch、或者要报触发次数时用。只读。',
    {},
    async () => {
      const all = listRules()
      if (all.length === 0) return text('现在没有在盯任何规矩。他说「以后…就提醒我」时用 watch_for 立一条。')
      const lines = all.map((r) => {
        const st = getRuleState(r.id)
        const marks = [r.enabled ? null : '**未启用**', st.fires ? `已触发 ${st.fires} 次` : null].filter(Boolean)
        return `- [${r.id}] ${r.text}${marks.length > 0 ? `(${marks.join(';')})` : ''}\n    ${describeRule(r)}`
      })
      return text(`在盯着这些(${all.length} 条,id 在方括号里):\n${lines.join('\n')}`)
    }
  ),
  tool(
    'stop_watch',
    [
      '把一条常驻规矩**关掉**(不是删除 —— 用户还能在 设置 → 助理 里重新勾上)。',
      '用户说「别再提醒我这个了」「这条不用盯了」时用。id 必须来自 list_watches,不要猜。'
    ].join('\n'),
    { id: z.string().describe('规矩 id(来自 list_watches 的方括号)') },
    async (args) => {
      const hit = listRules().find((r) => r.id === args.id)
      if (!hit) {
        return text(`找不到 id 为「${args.id}」的规矩。先用 list_watches 拿当前的真实 id 再重试,不要凭记忆填 id。`)
      }
      if (!hit.enabled) return text(`「${hit.text}」本来就没在生效,不用关。`)
      setRuleEnabled(args.id, false)
      return text(`好,不盯了:「${hit.text}」。(还留在 设置 → 助理 → 「按你立的规矩盯着」里,他想恢复勾上就行。)`)
    }
  )
  ]
}
