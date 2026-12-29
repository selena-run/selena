// 模型与服务的可配置化 —— 跨进程共享的类型 + 默认值 + 槽位元数据(纯可克隆值)。
//
// 设计文档 之后,这个文件只剩**全局层**的形状:一个默认账号 id
// (§2.3「全局默认账号」)+ 主对话工具名单(§6.5.2)+ 压缩窗口(§6.5.4)。
// 「用哪个服务 / 每个槽位用哪个模型」搬去了 `shared/account.ts` 的 `Account` 实体 ——
// 账号是被引擎按 id 引用的独立实体,不再是这里的两个字段(`baseUrl`/`models`)。
//
// 权威状态在 MAIN(userData/model-config.json + accounts.json,令牌在 safeStorage 加密的
// model-secrets.json),渲染层只拿 `ModelStatus`(**永远不含令牌值**)。
//
// 两条硬的:
//   * 默认值 = 升级前"没配过网关"的那份行为(全局默认账号 = 订阅、compactWindow 150K)。
//   * 令牌绝不进这里的任何类型 —— 这个文件两端都能 import。
//
// ⚠️ `compactWindow` 默认值 150K 是刻意的(2026-08-14 拍板),不是"默认值=零变化"那条的例外
// 豁免:实测近 7 天 93% 的 token 花销来自本项目的手动编码长会话(均上下文 261K、峰值 998K、
// 389 次请求才压一次),根因是不注入这个 env 时窗口就等于模型上限,而模型上限在 1M 会话里是
// 1e6 —— 压缩点跑到 967K,几千次工具调用也够不到。默认关掉等于这个功能不存在,所以默认开。
// 想回到旧行为:设置页把滑杆拖到最左(0 = 不注入 env)。
//
// 注意「不注入 ≠ 不压」:200K 会话里不注入也会压,只是压在 ~167K。见 compactWindow 的注释。

import type { HarnessRuntime } from './engine-types'
import type { PermissionRules } from './perm-rules'
import { emptyPermRules } from './perm-rules'
import { SUGGEST_PAUSE_DEFAULT } from './prompt-suggest-gate'

/** 用到模型的九个地方。加新的调用点时在这里加一格,设置页会自动多一行。 */
export const MODEL_SLOTS = ['main', 'butler', 'suggestions', 'greeting', 'classify', 'scan', 'reply', 'alarm', 'tasktag', 'schedule', 'plugin'] as const
export type ModelSlot = (typeof MODEL_SLOTS)[number]

/**
 * 全局层(设计文档 §6.5.6 的 `SettingsBindings.global`,今天只有这三样):
 *  · `accountId` —— §2.3「全局默认账号」,解析链最外层的兜底,**替换**语义。
 *  · `permissions` —— 主对话工具名单,**并集**语义(§6.5.2,下层只能往严了加)。
 *  · `compactWindow` —— auto-compact 窗口,**替换**语义。
 * 「用哪个服务 / 各槽位模型名」不在这里 —— 那是 `Account.baseUrl`/`Account.models`(§3.2b:
 * 模型名的命名空间属于账号,住在全局层会让「切账号」时模型名不跟着换,重新变回网关不认
 * 名字的静默失败)。
 */
export interface ModelConfig {
  /**
   * **Claude Code** 的全局默认账号 id(老字段,名字没改是因为盘上早就有)。缺一份合法账号是不允许的状态 ——
   * 迁移会保证至少建出这一个。别的引擎的在 {@link engineAccounts};读取统一走 shared/engine-binding 的
   * `engineAccountId`。
   */
  accountId: string
  /** 其余引擎各自的全局默认账号。缺席 = 用那个引擎自己的登录。 */
  engineAccounts?: Partial<Record<HarnessRuntime, string>>
  /** 主对话的工具名单(全局层,§6.5.2 并集语义里最外层的那一份)。 */
  permissions: PermissionRules
  /**
   * auto-compact 的上下文窗口(token)。注意这**不是**触发点,见 {@link COMPACT_TRIGGER_RESERVE}。
   *
   * `0` = 不注入 env,窗口退回 CLI 自己的来源链(settings → clientdata → 实验 → 模型默认 → auto)。
   * 实测过的一件事:不注入时**并不等于不压** —— 2026-08-14 有一次会话在 21.9 万 tok 上自动压了
   * (`compactMetadata.trigger:"auto"`)。所以这个字段的作用是「把压缩点提前」,不是「从不压变成压」。
   *
   * ⚠️ 注入值会被模型上限**再夹一次**:`aY()` 返回 `window: Math.min(模型上限, 设定值)`。
   * 而模型上限本身是动的 —— `bRe = 200000` 是常规值,1M 要同时满足带 beta header 且
   * `longContext1mCreditsBlocked` 为假。所以在一个 200K 的会话里把滑杆拖到 1M,实际仍是 200K。
   */
  compactWindow: number
  /**
   * 输入框灰字的暂停线(账号用量百分比,`SUGGEST_PAUSE_MIN`~100,100 = 不按用量暂停)。
   * 全局一份,不分项目/节点。判定与代价见 `shared/prompt-suggest-gate.ts` 文件头。
   */
  suggestPauseAt: number
  /**
   * 换了账号之后,允许旧对话用现在的账号接着聊。**默认 false**。
   *
   * CLI 2.1.339 起每段会话在 jsonl 里记着归属账号(`session-owner` 行)。续接时对不上,CLI 只在自己的命令行和
   * 官方客户端里拦,经 SDK 起的会话照发(SDK 0.3.356 实测)—— 所以由 Selena 在续接前判(main/resume-owner 的
   * `startedByOtherLogin`):网关切回订阅、换订阅账号都拦;订阅切网关不拦。打开时另给 CLI 带上
   * `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`,万一它哪天对 SDK 会话也拦,这个开关仍然管用。
   *
   * 默认不放行是因为续接会把整段历史发给新账号所在的组织(Enterprise 组织能用 Compliance API 读到)。
   */
  crossAccountResume: boolean
}

/** 渲染层能看到的一切 —— **不含令牌值**,只有"设过没有"。 */
export interface ModelStatus {
  config: ModelConfig
  hasToken: boolean
  /** safeStorage 是否可用(不可用则不让存令牌,UI 要给红字说明)。 */
  secureStorage: boolean
}

/**
 * 全局默认账号的两个种子 id(迁移必建、"两种都建出来"§7.1)。
 *
 * ⚠️ 住在这儿(而不是 `shared/account.ts`)是为了避免一个真正的运行时循环依赖:
 * `Account.models` 要用这里的 `ModelSlot`,`ModelConfig.accountId` 的默认值又要用账号 id ——
 * 两者都放各自"更基础"的那一份,依赖只有账号 → 配置这一个方向。
 */
export const DEFAULT_SUBSCRIPTION_ACCOUNT_ID = 'subscription'
export const DEFAULT_GATEWAY_ACCOUNT_ID = 'gateway'

/**
 * 四个小功能此前写死的模型。
 *
 * ⚠️ 2026-09-18 修回来的一个**静默回归**:账号重构(`ModelConfig.models` → `Account.models`)
 * 之后这个常量在 `src/` 里一处都没人读了 —— `coerceAccount` 从 `models: {}` 起手、只拷贝
 * 原始配置里存在的键,从不补默认。于是这四个槽位不配就是 `undefined`,
 * `ask-once.ts` 照直传给 SDK,落到 CLI 默认模型(Opus)。
 *
 * 代价是量出来的(用户 2026-09-18 在真实账单上对的):同一批 295 个一次性分类会话,
 * 走 Haiku 是 ~1,121 万,落 Opus 是 5,955 万 —— **7 倍**,而这活打个标签而已。
 * 而且它是会一直往上攒的:秘书的自动标签清单一变就判一趟。
 *
 * 恢复的口径就是这个常量原本那句注释:「不配 = 今天(重构之前)的行为」。
 */
export const DEFAULT_SMALL_MODEL = 'claude-haiku-4-5-20251001'

/**
 * 不配模型时该兜 {@link DEFAULT_SMALL_MODEL} 的那几个槽位。
 *
 * 前四个不是我挑的 —— 就是重构之前写死 Haiku 的那四个(`DEFAULT_SMALL_MODEL` 的原注释
 * 「四个小功能」,`e2e/offline.mjs` 的 `check(4)` 逐个点了名)。那一批是**恢复**,不是新定政策。
 *
 * `tasktag` 是 2026-09-19 新加的第五个,它是这里唯一一条**新决策**,而它有最硬的数据:
 * 那 295 次一次性分类(Haiku ~1,121 万 / Opus 5,955 万,7 倍)量的**就是待办打标签**这摊活 ——
 * 当时它还搭在 `classify` 上,连带着一起被修。单开槽位之后不把它收进来,等于把刚修好的回归
 * 原样放回去。
 *
 * `reply` / `alarm` 是 2026-11-07 补回来的(用户拍板):它们**重构之前也是 Haiku**——
 * `git show 411a7142^:src/shared/model-config.ts` 的 `DEFAULT_MODEL_CONFIG.models` 里六个后台槽位
 * 都写着 `DEFAULT_SMALL_MODEL`。09-18 那次修复只认了 `DEFAULT_SMALL_MODEL` 注释里点名的「四个小
 * 功能」,这两格就一直漏着:不配 → 落 CLI 默认(订阅下是 Opus),设置页还把它们画成橙色「还没选」。
 * 这里原先那句「重构之前就没有默认值」和 git 历史不符,是错的。
 *
 * `main` / `butler` 刻意**不在**名单里:那是你自己在说话的地方,"不配 = 跟随 CLI 默认"
 * 是对的,替你降档才是越权。
 */
export const SMALL_MODEL_SLOTS: readonly ModelSlot[] = ['suggestions', 'greeting', 'classify', 'scan', 'reply', 'alarm', 'tasktag', 'plugin']

// 「这个账号的这一格不填会落到哪个模型」那个判定在 `shared/account.ts` 的 `slotDefaultModel()`
// —— 它要吃 `AccountKind`,而依赖方向只允许账号 → 配置这一个方向(见上面两个账号 id 常量的
// 理由;`main/import-cycles.test.ts` 连 `import type` 也一并算环,反过来 import 会当场变红)。

/** 槽位的展示信息(设置页直接渲染这张表,不在 UI 里硬编码文案)。顺序 = UI 顺序。 */
export const MODEL_SLOT_META: Array<{ id: ModelSlot; name: string; hint: string }> = [
  { id: 'main', name: '对话', hint: '你在主对话里跟 AI 说话用的模型。对话内的模型选择器优先于这里。' },
  { id: 'butler', name: '助理', hint: '助理面板里跟你说话、替你办事用的模型。' },
  { id: 'suggestions', name: '建议卡片', hint: '新标签页上那几张「今天可以做什么」的卡片,以及「推荐仓库」简介的中文翻译。' },
  { id: 'greeting', name: '助理问候', hint: '打开助理面板时那一句问候。' },
  // ⚠️ 名字里的「会话」是 2026-09-19 补的,不是修辞:待办打标签在那之前**就搭在这一格上**,
  //    而这一格的名字和说明通篇只讲对话 —— 于是"给待办打标签用哪个模型"在设置页里根本没有
  //    对应的行,改它的人也不知道自己顺手改了待办。现在两件事各占一格(下面 `tasktag`)。
  { id: 'classify', name: '会话自动打标签', hint: '给日常工作台的**对话**自动归类、打标签(不含待办 —— 那是下面「待办自动打标签」那一格)。' },
  { id: 'scan', name: '每日扫描', hint: '插件的每日扫描用它:扫一遍接进来的会话、挑出待办放进待裁决。没装用到它的插件时这一格闲着。' },
  { id: 'reply', name: '判断要不要回', hint: '插件盯着没回的消息时,判断哪些是「好的」「收到」这类不用回的。同一条只判一次。没装用到它的插件时这一格闲着。' },
  {
    id: 'alarm',
    name: '判断告警关不关你',
    hint: '线上告警按你填的「关注的服务/告警」筛时,判断一条告警语义上属不属于那几块(关键词命中的不走模型)。同一条只判一次。'
  },
  {
    id: 'tasktag',
    name: '待办自动打标签',
    hint: '助理按语义给待办猜几个主题词(待办行上那几个点线下划线的)。同一条待办判一次,标题或内容改了才重判。'
  },
  // 2026-11-09 加(设计文档 P4-4)。**不在** SMALL_MODEL_SLOTS 里:
  // 排期要同时权衡容量和截止,小模型排不对;不配 = 跟「秘书」那一格(main/model-config 的 resolveModel)。
  {
    id: 'schedule',
    name: '待办排期',
    hint: '待办「排期」视图里「AI 排期」出草案用的模型。不配就跟「助理」用同一个。只在你点「生成草案」时调用。'
  },
  // 2026-12-20 加(插件化第 3 期,能力 `llm.ask`)。插件问模型一律记在这一格:账号 / 模型由你选,花费进用量面板。
  // 进 SMALL_MODEL_SLOTS(不配 = Haiku):插件的一次性判断和上面那几格是同一类活;第三方插件替你选 Opus 是越权。
  // 例外:会开 AI 会话的插件(`agent.read`)在这一格下面各有一行,能单独选模型;清单可以把默认定成 Opus ——
  // 发布这种判断错不起,跟着这一格落到 Haiku 更糟。
  {
    id: 'plugin',
    name: '插件',
    hint: '插件(设置 → 插件管理)要问模型时用的模型,花费记在这一行。不配就用小模型。下面单独列出来的插件各用各的模型。'
  }
]

/** 模型 id 的长度上限(coerce 时截断)。 */
export const MAX_MODEL_ID_LEN = 120
/** 服务地址的长度上限。 */
export const MAX_BASE_URL_LEN = 300

// ── auto-compact 窗口 ─────────────────────────────────────────────────────────
//
// 以下数字全部反编译自本仓库自己的那份 CLI(`@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`,
// SDK 0.3.220),不是推测。滑杆的 min/max 和主进程落盘时的夹取**共用这一份** —— 两处各写一遍
// 的话,总有一天 UI 能拖出主进程不收的值(同 shared/store.ts 的 VINE_LIMITS)。
//
// 升到 SDK 0.3.259(CLI 2.1.259)时在 linux-arm64 那份 binary 上复核:
//   · 下限/上限:`function Mo(ct){return ct.autoCompactWindow}var w=1e5,C=1e5,x=1e6,c=0` —— 1e5 / 1e6 未变。
//   · 13K 安全垫:`function ZPe(e,n){let r=e-13000,…}` —— 未变(原来叫 `Sfo`)。
//   · ⚠️ 20K 输出预留那句当时**没再定位到**,于是 33_000 一度只有 0.3.220 的证据。
//     **2026-10-22 升 0.3.308 时补上了,见下。**
//
// 升到 SDK 0.3.308(CLI 2.1.308)时复核,**四条全部重新定位到,三条未变、一条变好**:
//   · 下限/上限:`autoCompactWindow:v().int().min(nA).max(BD)` + `var nA=1e5` / `var BD=1e6` —— 未变。
//   · 13K 安全垫:`function OQ(e,n){let r=e-13000,…}` —— 未变(0.3.259 叫 `ZPe`)。
//   · ⭐ **20K 输出预留(欠了两轮的那条)结清了**:
//         function $X(e,n){ let r=Math.min(e.maxOutputTokens,UTr); … return h-r }
//         var UTr=20000
//     `$X` 就是 0.3.220 里的 `CSe`,形状一致。**所以 33_000 = 20000+13000 依然成立。**
//     ⓘ 上一轮按 `.window-Math.min(` 这个形状 grep 不到,是因为它拆成了 `return h-r` 两个变量;
//       而且 `CSe` 这个名字在新 binary 里被**别的东西**占用了。追名字和追形状都会断 ——
//       可复现的追法是从 13000 那句倒推调用点:`h2(e,n){return OQ($X(e,n),ASe(e,n))}`。
//   · 「模型上限」从硬编码变成了模型对象字段:`fS()` 里是 `Math.min(e.contextWindow, 设定值)`,
//     不再是写死的 `bRe=200000`。`Math.min(模型上限, 设定值)` 的语义没变,但 1M 模型现在
//     真按 1M 算了 —— 下面 COMPACT_WINDOW_MAX 那段「滑杆右半段多数会话里空跑」的描述
//     因此比以前乐观一些,留着 1e6 更有道理了。
//   · ⓘ 另外注意 `fS()` 里环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` **优先级高于 settings**,
//     设了它我们这边的滑杆就不生效(`source:'env'`)。本仓没设,记一笔备查。

/** 窗口下限。CLI 里写死 1e5(0.3.308 是 `var nA=1e5`),更小的值会被静默抬上来。 */
export const COMPACT_WINDOW_MIN = 100_000
/**
 * 窗口上限。CLI 里写死 1e6(0.3.308 是 `var BD=1e6`),更大的值会被截到这里。
 *
 * 但 1e6 只是**解析**上限,不是生效上限:还要再过一次 `Math.min(模型上限, 设定值)`。
 * ⓘ 「模型上限」0.3.308 起取的是模型自己的 `contextWindow` 字段,不再是写死的 200000
 * (旧注释写的 `bRe = 200000` 已不适用)—— 所以 1M 模型的滑杆右半段现在是**真的有效**的,
 * 不像以前那样多数会话里空跑。留着 1e6 本来就是为了 1M 会话(成本分析里有峰值 998K 的),
 * 现在这个理由更站得住了。
 */
export const COMPACT_WINDOW_MAX = 1_000_000
/** 滑杆步长(纯 UI 手感,CLI 不关心)。 */
export const COMPACT_WINDOW_STEP = 10_000

/**
 * **窗口 ≠ 触发点。** CLI 在窗口之外还要再扣两笔才开始压:20K 的输出预留 + 13K 的安全垫。
 * 下面是 0.3.308 上重新反编译出来的形状(0.3.220 时同一组函数叫 `CSe`/`Sfo`/`aY`/`wfo`):
 * ```
 * $X(model, w) = fS(model, w).window - Math.min(model.maxOutputTokens, UTr)   // UTr = 20000
 * OQ(s)        = s - 13000
 * h2(model, w) = OQ($X(model, w), …)   →  tokens >= 它 → level = "compact"
 * ```
 * 所以设 150K,实际约 117K 就会压。UI 必须把换算后的数字直接显示出来,别让人自己减。
 *
 * ⭐ **下次复核不用再反编译了** —— CLI 自己把这个数报出来。`q.getContextUsage()` 的
 * categories 里有一行 `Autocompact buffer`,2026-10-22 在 0.3.308 上实测**正好是 33000**
 * (`node e2e/labs/_context-usage-probe.mjs`,同一趟还报出 `max=250000`,印证了上面那条
 * 「模型上限改读 contextWindow」)。这条比 grep binary 便宜得多,而且不会被换名字坑到;
 * 反编译那套留着当它对不上时的第二条路。
 * 2026-12-14 升 0.3.346(CLI 2.1.346)复核:`e2e/labs/_sdk-346-upgrade-probe.mjs` 实测仍是
 * 33000(settings 设 200000 → autoCompactThreshold 167000)。⚠️ 2.1.339 起 CLI 二进制改成 AOT
 * 编译,字符串在 binary 里的出现次数大幅变少(`unifiedWindows` 6→1 处),grep 二进制这条路更不可靠了,
 * 优先用运行时探针。
 *
 * 这两笔都跟 effort 无关(查过):输出预留只吃模型自己的 `maxOutputTokens` 和
 * `CLAUDE_CODE_MAX_OUTPUT_TOKENS`,
 * 而 thinking 预算是被 `max_tokens` 夹(`Math.min(thinking.budget_tokens, max_tokens - 1)`),
 * 不是反过来撑大它。effort 只让上下文涨得更快、更早撞到这个固定的点。
 */
export const COMPACT_TRIGGER_RESERVE = 33_000

/**
 * 默认 150K → 实际约 117K 触发,落在重放 83 个真实会话的模拟里 100–150K 那个甜点区
 * (预期省 43–46% 额度;再往下压,compact 自身的前缀重写成本会吃掉收益)。
 */
export const DEFAULT_COMPACT_WINDOW = 150_000

/** 设定值 → 实际触发点(不低于 0)。UI 和文案共用,别在两边各算一遍。 */
export function compactTriggerAt(window: number): number {
  return Math.max(0, window - COMPACT_TRIGGER_RESERVE)
}

/** 默认配置 = **升级前"没配过网关"那份行为**:全局默认账号是订阅、压缩窗口是刻意的例外。 */
export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID,
  permissions: emptyPermRules(),
  compactWindow: DEFAULT_COMPACT_WINDOW,
  suggestPauseAt: SUGGEST_PAUSE_DEFAULT,
  crossAccountResume: false
}

/** 一份新的默认配置(不共享可变对象:调用方会往 permissions 里写)。 */
export function defaultModelConfig(): ModelConfig {
  return { ...DEFAULT_MODEL_CONFIG, permissions: emptyPermRules() }
}

/**
 * 压缩窗口的兜底与夹取。
 *
 * 三条语义,顺序要紧:
 *   * 不是有限数(缺字段、坏 JSON、字符串、NaN)→ **默认 150K,不是 0**。老存档没有这个键,
 *     退成 0 就等于升级后功能不存在(见本文件头那段例外说明)。
 *   * `<= 0` → `0`,即「关闭」。这是滑杆拖到最左时显式存下来的值,必须被尊重,
 *     不能被上面那条默认值顶掉 —— 所以先判有限数、再判 `<= 0`。
 *   * 其余按步长取整后夹进 [MIN, MAX]。CLI 自己也会夹,但那是**静默**的
 *     (低于 100K 被抬上来却不告诉你),在这里夹掉才能让设置页显示的数字 = 实际生效的数字。
 *
 * ⚠️ 住在 shared 而不是 main:常量在这儿,而**两处** coerce 要用它 ——
 *    全局那份和每台引擎的节点层覆盖({@link HarnessLayer})。抄两遍的下场是某天两处夹取口径
 *    不一样,而症状只是「这台引擎的窗口莫名其妙不一样」。
 */
export function coerceCompactWindow(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_COMPACT_WINDOW
  if (v <= 0) return 0
  const stepped = Math.round(v / COMPACT_WINDOW_STEP) * COMPACT_WINDOW_STEP
  return Math.min(COMPACT_WINDOW_MAX, Math.max(COMPACT_WINDOW_MIN, stepped))
}
