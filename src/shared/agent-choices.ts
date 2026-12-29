// 「这次让谁、用多大力气想、动手前问不问你」—— 三张选项表,**全 app 只有这一份**。
//
// 为什么非要挪到 shared:这三张表原来只长在 `renderer/App.tsx` 里,而 2026-08-09 起手机端
// 也能改档位了(见 shared/remote.ts 的 `chat.set-options`)。各写一份的后果不是"代码重复"
// 这种审美问题,而是**两块屏对同一段对话说出两个不同的档位**:电脑上加一个模型、手机上
// 那份单子里没有,而它长得完全正常 —— 没人会想到去看第二个文件。
//
// ── 2026-10-23 定的那条线:**真单子一个字都不改** ─────────────────────────────
//
// 用户原话:「封装做不好,就不要封装了,直接显示原始模型列表」。起因是新建会话和会话开始
// 之后看到的是两张不一样的单子 —— 前者四行(这个文件里手写的 `FALLBACK_MODELS`,名字还停在
// Fable 5 / Haiku 4.5),后者十二行(SDK 自己报的)。中间那层"翻译 + 合成"修了五个 commit,
// 每次都是**展示层自己编出来的东西**和真相对不上:
//   · `localizeModel`(名字改写:`Default (recommended)` → 「默认」)—— 删了;
//   · `MODEL_DESC_CN`(一句族说明盖到同族每一行)—— 10-23 上午已删,「三个 Opus」就是它;
//   · `resolveDefaultRow` / `applyConfiguredDefault`(给「默认」行借一个具体模型的名字和说明,
//     再把被借的那行去重砍掉)—— 删了。
//
// 现在的规矩只有一条:**凡是 SDK 答出来的行(活会话 or `main/models-cache.ts` 里上次存的那份),
// 名字和说明原样显示,一个字都不加工。** 我们只做两件不涉及文案的事:
//   ① `default` 这个 id 归一成 `''`(`tab.model` 留空 = 跟随默认,那是 id 语义不是展示);
//   ② 单子里没有「不指定模型」那一行时补一行进去(没有它就回不去默认)。
// 手写的兜底 `FALLBACK_MODELS` / `guessModelChoice` 保留,但它们只在**一次都没问到过**时
// 才露面 —— 那时没有真数据可显示,编不编都一样,至少让人看得出自己设的是什么。
//
// ⚠️ 这里**只有数据和纯函数**,一个 React、一个 Electron 都不许进来:手机端那个 bundle
//    也 import 它(那儿既没有 React 也没有 electron)。图标是渲染层自己的事,所以
//    `MODE_CHOICES` 里刻意没有 Icon —— App.tsx 按 id 合上去(见那儿的 `MODE_ICONS`)。

import type { AgentEffort, AgentMode, ModelChoice } from './agent'
import type { Account } from './account'
import { slotDefaultModel } from './account'
import type { HarnessRuntime } from './engine-types'
import type { ModelSlot } from './model-config'
import type { EffortChoice } from './store'

/**
 * 拿不到实时模型单子时的兜底(`supportedModels()` 要一段活会话才答得出来)。
 *
 * `id: ''` 那一行是「不指定模型」—— 它永远排第一,而且**必须留着**:改到别的模型之后
 * 没有这一行就回不去了。
 */
/**
 * 每个模型族一句说明 —— **只写一遍**。
 *
 * ⚠️ 2026-10-23 起这几句**只用在"问不出真答案"的场合**:兜底单子 {@link FALLBACK_MODELS},
 * 以及 {@link guessModelChoice} 那条"单子里压根没有这一行"的启发式。真单子(活会话问到的,
 * 或 `models-cache` 里上一次问到的那一份)**一个字都不改**,理由见本文件头上那段「不封装」。
 */
const DESC = {
  opus: 'Opus 5,100 万 token 上下文 · 日常与复杂任务的最佳之选',
  fable: 'Fable 5 · 应对最棘手、最耗时任务的最强模型',
  sonnet: 'Sonnet 5 · 常规任务的高效之选',
  haiku: 'Haiku 4.5 · 快速问答,响应最快'
} as const

export const FALLBACK_MODELS: ModelChoice[] = [
  /* 「不指定模型」那一行的名字用**中文**。
     ⚠️ 2026-08-30:这一行原来写死叫「默认(推荐)」、说明抄的是 Opus 那行——那是 Claude Code
     自己的措辞("Default (recommended)"),不是 Selena 算出来的东西:拿不到真实会话之前,
     我们**不知道**这个账号的"默认"到底解析成哪个模型(§3.2b 已经证明订阅/网关两边连"默认
     是谁"都不一样)。改成一句诚实的话。
     ⓘ 2026-10-23 起拿到真单子之后也**不再**把它改写成「默认(Opus)」(`resolveDefaultRow`
        那层删了,见文件头),真单子里的那一行原样显示 SDK 的 `Default (recommended)`。
     ⚠️ 模型族名(Opus / Fable / Sonnet / Haiku)**保留英文**:那是专名,翻成中文反而认不出。
        这条界线就是 2h 的全部内容 —— 专名留英文,其余一律中文。 */
  { id: '', name: '默认', desc: '由引擎自己决定用哪个模型——这个项目还没起过会话,算不出具体是谁。' },
  { id: 'claude-opus-5', name: 'Opus', desc: DESC.opus },
  { id: 'claude-fable-5', name: 'Fable', desc: DESC.fable },
  { id: 'claude-sonnet-5', name: 'Sonnet', desc: DESC.sonnet },
  { id: 'claude-haiku-4-5-20251001', name: 'Haiku', desc: DESC.haiku }
]

/** 单子里那一行「不指定模型」(取数成功时也要 unshift 回去 —— 见 {@link liveModelRows})。 */
export const DEFAULT_MODEL_ROW: ModelChoice = FALLBACK_MODELS[0]

/**
 * 把 SDK 报上来的真单子整理成界面能用的形状 —— **只动 id,不动一个字的文案**(文件头那条线)。
 *
 * 两步,都是 id 语义不是展示:
 *  ① `default` → `''`。`tab.model` 留空的含义就是「跟随默认」,这是我们自己协议里的写法;
 *     SDK 那边管它叫 `default`。不归一的话,选中「默认」会把字符串 `'default'` 当成一个
 *     具体模型 id 发出去。
 *  ② 单子里要是没有「不指定模型」那一行就补一行进去 —— 没有它,改到别的模型之后**回不去**。
 *     补的这一行是我们自己写的(`DEFAULT_MODEL_ROW`),SDK 正常都会给,轮不到它。
 *
 * ⚠️ 三端共用:桌面 `App.tsx`、手机 `chat-opts.ts`、iOS `ModelChoices.swift` 以前各写了一遍
 *    这两步(字面几乎一样)。各写一遍的后果见文件头 —— 同一段对话在两块屏上给出两张单子。
 */
export function liveModelRows(list: readonly ModelChoice[]): ModelChoice[] {
  const mapped = list.map((m) => (m.id === 'default' ? { ...m, id: '' } : m))
  return mapped.some((m) => m.id === '') ? mapped : [DEFAULT_MODEL_ROW, ...mapped]
}

/**
 * composer 底栏那颗 chip 找不到 `tab.model` 对应的单子行时怎么显示 —— 认得出是哪个 Claude
 * 官方模型族就翻成简称,认不出就原样显示 id(网关自定义名字 / 真过期的 id,让用户看得出
 * "设的是什么"、方便切换掉,见 App.tsx `ModelPicker` 组件头注)。
 *
 * ⚠️ 2026-09-01 用户实测抓到的真 bug:静态兜底单子 `FALLBACK_MODELS` 用的是**canonical id**
 * (`claude-opus-5`),但会话建起来之后 `agent.ts` 的 `supportedModels()` 转发的是 SDK **自己的
 * alias**(`m.value`,比如 `opus`、`opus[1m]`)——两边不是同一个命名空间。用户在会话建立前
 * 选中"Opus",`tab.model` 记的是 `claude-opus-5`;会话建起来、活单子换上来之后 `claude-opus-5`
 * 在活单子里再也找不到匹配行,底栏直接把这串 id 原样当名字显示——用户看到的是"claude-opus-5"
 * 而不是"Opus"(功能没坏,发出去的还是同一个模型,纯粹是展示没跟上换了命名空间这件事)。
 *
 * 这里**只认 Anthropic 自己的命名规律**(`claude-opus-5…` 这种 canonical 前缀,或者
 * `opus`/`opus[1m]` 这种裸 alias)——**不能**用宽松的 `/opus/i`:那会撞上
 * `applyConfiguredDefault` 那边"网关自定义名字要如实显示"的既有设计——LLM 网关目录里完全
 * 可能有一个真实存在、但跟 Anthropic 官方 Opus 毫无关系的自定义名字叫 `relay-opus`,不该被
 * 这条规则误判成"这是 Opus"而套上错的说明。
 */
const KNOWN_MODEL_ID_RE: Array<[RegExp, { name: string; desc: string }]> = [
  [/^claude-opus-\d|^opus(\[[^\]]*\])?$/i, { name: 'Opus', desc: DESC.opus }],
  [/^claude-fable-\d|^fable(\[[^\]]*\])?$/i, { name: 'Fable', desc: DESC.fable }],
  [/^claude-sonnet-\d|^sonnet(\[[^\]]*\])?$/i, { name: 'Sonnet', desc: DESC.sonnet }],
  [/^claude-haiku-[\d.]+|^haiku(\[[^\]]*\])?$/i, { name: 'Haiku', desc: DESC.haiku }]
]

export function guessModelChoice(id: string): ModelChoice {
  const hit = KNOWN_MODEL_ID_RE.find(([re]) => re.test(id))
  return hit ? { id, name: hit[1].name, desc: hit[1].desc } : { id, name: id, desc: '' }
}

/** 这个 id 是 Anthropic 自己命名空间里的模型吗(canonical `claude-opus-5` 或裸 alias `opus[1m]`)。
 *  就是 {@link guessModelChoice} 那张表的判定,单独露出来给「这个模型属不属于这个账号」用 ——
 *  订阅账号没有目录可查,"认不认得出是官方模型"是唯一拿得到的判据。 */
export function isKnownClaudeModel(id: string): boolean {
  return KNOWN_MODEL_ID_RE.some(([re]) => re.test(id))
}

/**
 * 「`modelId` 这个名字,在 `account` 的命名空间里立得住吗」—— 模型名的命名空间属于账号(§3.2b),
 * 所以这个判断只能由账号来答。
 *
 * 唯一的消费者是「选了另一个账号的模型 ⇒ 把这段对话改绑过去」那条路(main 的 `runTurn`),
 * 所以**拿不准时一律答 true**:false 的后果是拆掉一段活会话去换账号,比"没切成"重得多。
 *   · 空 id(「默认」那一行)—— 那是"跟随这个账号的默认",对任何账号都成立。
 *   · 账号不存在(被删了 / 表没读到)—— 不知道,别动。
 *   · 网关账号 + 拉过目录 —— 目录是这个账号命名空间的唯一权威(同 {@link modelListFor}),
 *     字面对不上再砍一次 `[1m]` 这类变体后缀(同 {@link findModelChoice} 的换算)。
 *   · 网关账号但目录还没拉过 —— 没有判据,别动。
 *   · 订阅账号 —— 官方命名空间,认得出是 Opus/Fable/Sonnet/Haiku 就算它的
 *     (网关自定义名字如 `tencent/glm-5` 在这里必然落 false,这正是要抓的那一类)。
 */
export function accountHasModel(account: Account | null | undefined, modelId: string): boolean {
  if (!modelId) return true
  if (!account) return true
  if (account.kind === 'gateway') {
    const items = account.modelCatalog?.items ?? []
    if (items.length === 0) return true
    const base = baseModelId(modelId)
    return items.some((m) => m.id === modelId || baseModelId(m.id) === base)
  }
  return isKnownClaudeModel(modelId)
}

/** 网关的名字带前缀(`tencent/claude-opus-5`),只认前缀后面是官方命名的;`relay-opus` 这种自定义名字不算。 */
const STRONG_MODEL_RE = /(?:^|\/)(?:claude-(?:opus|fable)-\d|(?:opus|fable)(?:\[[^\]]*\])?$)/i
const OPUS_VERSION_RE = /(?:^|\/)claude-opus-(\d+)(?:[-.](\d{1,2})(?![\da-z]))?/i

/** 这个模型是 Opus 或更强的吗。 */
export function isOpusOrBetter(id: string): boolean {
  return STRONG_MODEL_RE.test(id)
}

/**
 * 要用 Opus 时,这个账号该用哪个名字。`undefined` = 这个账号里找不到,由调用方报错,**不许**退回小模型。
 *
 * 你自己选过的优先:这一格选的就是 Opus(或 Fable)用它,其次看主对话那一格;都不是才自己找 ——
 * 订阅账号用官方别名,网关账号从拉回来的模型目录里挑版本最新的。
 */
export function opusModelFor(account: Account, slot: ModelSlot): string | undefined {
  for (const m of [account.models[slot], account.models.main]) if (m?.trim() && isOpusOrBetter(m.trim())) return m.trim()
  if (account.kind === 'subscription') return 'opus'
  const ver = (id: string): number => {
    const m = OPUS_VERSION_RE.exec(id)
    return m ? Number(m[1]) * 100 + Number(m[2] ?? 0) : -1
  }
  const best = (account.modelCatalog?.items ?? []).map((m) => m.id).filter((id) => ver(id) >= 0).sort((a, b) => ver(b) - ver(a))
  return best[0]
}

/**
 * 用户没给这个插件单独选模型时,它的 AI 会话用哪个。插件清单写了 `agentModel: 'opus'` 就找 Opus,没写就跟「插件」那一格。
 * 主进程真跑和设置页显示都用这一个答案。`undefined` = 找不到 Opus,或网关账号那一格还没选。
 */
export function pluginModelDefault(account: Account, agentModel: 'opus' | undefined): string | undefined {
  return agentModel === 'opus' ? opusModelFor(account, 'plugin') : account.models.plugin?.trim() || slotDefaultModel(account.kind, 'plugin')
}

/** 砍掉 SDK 加在 id/resolvedModel 尾巴上的变体标记(目前只见过 `[1m]`)—— 只留下"是哪个
 * 模型"这件事本身,不管这一档是不是 1M 上下文变体。见 {@link findModelChoice}。 */
function baseModelId(id: string): string {
  return id.replace(/\[[^\]]*\]$/, '')
}

/**
 * 在单子里找 `id` 对应的那一行 —— **不是**字面 `m.id === id` 就完了,`id` 可能来自两个不同的
 * 命名空间:静态兜底单子 `FALLBACK_MODELS` 用的是**canonical id**(`claude-opus-5`),会话
 * 建起来之后活单子用的是 SDK **自己的 alias**(`opus[1m]`)。字面对不上时,以前的兜底是靠
 * `guessModelChoice` 的正则**猜**是哪个族——能用,但终究是猜。
 *
 * SDK 其实已经在报**真实答案**:`resolveDefaultRow` 用到的同一个 `resolvedModel` 字段——
 * 2026-08-31 用 dev-02(已登录的真账号)实测过,`opus[1m]` 这一行自己就带着
 * `resolvedModel: 'claude-opus-5[1m]'`,这就是"这个 alias 具体解析成哪个 canonical 模型"的
 * 真实答案,不需要猜。
 *
 * ⚠️ `agent.ts` 转发 `resolvedModel` 那处的注释写的是"只有'默认'那一行有"(2026-08-30)——
 * **这句话被第二天(08-31)的真账号实测推翻了**,`opus[1m]` 这种具体模型行也带这个字段,
 * 只是当时没人回头把那条注释改掉。这个函数的存在就是当时那条注释里的假设不成立的证据:
 * 如果真的只有默认行有,`findModelChoice` 就只是一个永远打不中第二支的空判断。
 *
 * 匹配规则:先按字面 `id` 相等(最常见、最快的一支);对不上就砍掉两边的 `[1m]` 这类变体
 * 后缀比 canonical id——`resolvedModel` 缺席(某些账号目录不带这个字段,或者是旧的持久化
 * 数据)就退回比 `id` 本身。真找不到就交回调用方,由它决定要不要落到 `guessModelChoice`
 * 那层文字启发式兜底。
 */
export function findModelChoice(list: readonly ModelChoice[], id: string): ModelChoice | undefined {
  // 直接匹配放最前面、不设 `id` 非空的前提——`id: ''` 是「不指定模型」那一行的**合法** id,
  // 不是"没什么好找的";先前这里写成先判断 `!id` 直接 return,会连这一行都找不到,是这次
  // 顺手改动时自己引入的一次回归(单测 `modelName('', MODELS)` 抓到的)。
  const direct = list.find((m) => m.id === id)
  if (direct) return direct
  if (!id) return undefined // 空串没有变体后缀可砍,后面这段没有意义,到这里才该认输
  const base = baseModelId(id)
  // ⚠️ 2026-09-11 用户实测抓到的真 bug:这里原来没有 `m.id !== ''` 这个过滤——「默认」那一行
  // (`id:''`)永远排在单子第一个,它的 `resolvedModel` 答的是"完全不传 model 时 CLI 自己解析
  // 成谁",这个答案**恰好**和某个具体模型行(比如用户刚选中的 Opus)是同一个 canonical id 时
  // 纯属巧合,不代表"默认"行就是那个具体模型。`Array.find` 只认第一个命中的,「默认」行排第一
  // ⇒ 明明查的是 `claude-opus-5`,却把 id 根本不等于它的「默认」行当成答案抢答了出去——
  // composer 的 chip 于是显示 `applyConfiguredDefault` 写给「默认」行的文案(账号配置的另一个
  // 模型),而不是用户真正选中、真正发出去的那个,回复内容其实一直是对的,纯粹是这一步认错了行。
  return list.find((m) => m.id !== '' && baseModelId(m.resolvedModel ?? m.id) === base)
}

/**
 * `tab.model` 留空(= 跟随默认)时,下拉里**该选中哪一行**。
 *
 * 「跟随默认」发出去的不是 SDK 报的那个默认:`agent.ts` 是 `model || modelFor('main')`,
 * 先落到设置里「对话」槽位(`account.models.main`),槽位也空才交给 CLI。而单子里 SDK 自己的
 * `Default (recommended)` 那一行文案是 SDK 说的(`Opus 5.5 · …`),我们一个字不改(见本文件头
 * 2026-10-23 那条线)—— 于是「默认」行写 Opus、实际跑 Sonnet。这里不碰文案,只改**选中谁**:
 * 槽位配了、而且在单子里找得到那一行,就选中那一行(按钮名 / 高亮 / 预选起点都跟着它);
 * 其余情况(用户显式选过模型 / 槽位没配 / 单子里没有)返回 `undefined`,调用方按原样处理。
 *
 * 匹配走 {@link findModelChoice}:槽位里存的可能是别名(`sonnet`)也可能是真名
 * (`claude-sonnet-5-5`),单子里的行可能是另一种写法;它还会排除 `id:''` 那一行,
 * 不会让 Default 行靠 `resolvedModel` 的巧合把自己抢回来。
 */
export function configuredDefaultRow(
  list: readonly ModelChoice[],
  value: string,
  defaultId: string | undefined
): ModelChoice | undefined {
  const id = defaultId?.trim()
  if (value || !id) return undefined
  return findModelChoice(list, id)
}


/**
 * 会话还没起来时该给 composer 看哪张单子——**不能永远是 `FALLBACK_MODELS`**,那是 Claude
 * 订阅命名空间的假设(Opus/Fable/Sonnet/Haiku 那四个官方 id)。
 *
 * 2026-08-31 用户指出的真问题:项目绑定的账号切到网关之后,composer 那颗模型
 * picker 展开的仍是这四个 Claude 官方 id——网关的命名空间里压根没有这几个名字(§3.2b),
 * 选中了会在真发消息那一刻直接 400,和"默认"那一行踩过的是**同一个坑**(硬编码了一份
 * 属于另一个命名空间的清单)。设置页的 `ModelPickerCell`(8 格 picker)早就按账号 kind
 * 分了岔——订阅走 `FALLBACK_MODELS`,网关走这个账号自己的 `modelCatalog.items`——composer
 * 这条路当时漏接了同一个判断,这个函数补的就是这一处。
 *
 * ⚠️ 网关账号但目录还没拉到(`modelCatalog` 为空,比如刚绑定还没点过"刷新模型目录")时
 * 退回 `FALLBACK_MODELS`——一张过时的单子也比空单子强,而且这不是本函数该扛的问题
 * (账号卡片自己会提示"还没拉过目录")。
 */
export function fallbackModelsFor(account: Account | null | undefined, runtime: HarnessRuntime = 'claude-code'): ModelChoice[] {
  const items = account?.kind === 'gateway' ? (account.modelCatalog?.items ?? []) : []
  // 那四行是 Claude 的模型,别的引擎一个都不认:没有真单子时只给「默认」。
  if (items.length === 0) return runtime === 'claude-code' ? FALLBACK_MODELS : [DEFAULT_MODEL_ROW]
  return [
    DEFAULT_MODEL_ROW,
    ...items.map((m) => ({
      id: m.id,
      name: m.id,
      desc: [m.contextWindow ? `上下文 ${Math.round(m.contextWindow / 1000)}K` : null, m.inputPrice != null ? `输入 $${m.inputPrice}/M` : null]
        .filter(Boolean)
        .join(' · ')
    }))
  ]
}

/**
 * composer 那颗 picker 最终该看哪张单子 —— 「活会话问出来的」和「账号自己的目录」谁说了算。
 *
 * ⚠️ 2026-09-03 用户实测抓到的真 bug:项目绑到网关账号,底栏 chip 显示的当前模型
 * 是对的(那是 `applyConfiguredDefault` 从**配置**现算的),但**展开的单子仍是 Claude 订阅
 * 那几行**(「Opus(100 万 token 上下文)」「Fable」)。根因不在 `fallbackModelsFor` ——
 * 它已经按 kind 分好岔了,但它只在**没有活会话**时才被问到:`models` 那句派生值写的是
 * `modelsByTab[sessionId] || fallbackModelsFor(account)`,会话一建起来,左边那支就恒定赢。
 *
 * 而左边那支**在网关账号下是假的**:它来自 `q.supportedModels()`,也就是 Claude Code CLI
 * 自己那份内置目录 —— CLI 只知道 `ANTHROPIC_BASE_URL` 指到哪儿,**从不去问那个 base URL 的
 * `/v1/models`**。所以不管账号切没切到 LLM 网关,它答的永远是订阅席位的命名空间。选中那里面
 * 任何一行,发出去就是 §3.2b 那个坑的原样重演(`400 Invalid model name passed in
 * model=claude-opus-5`,2026-08-31 已经实测过一次)。
 *
 * 规则因此是**目录优先、不是会话优先**:网关账号只要拉到过目录,那份目录就是这个账号模型名
 * 命名空间的唯一权威,活会话的答案在这一档里没有发言权。两个刻意的例外:
 *  · 订阅账号 —— 活会话的答案确实比静态兜底准(它反映这个席位的真实 entitlement,比如
 *    有没有 1M 上下文),照旧优先。
 *  · 网关账号但目录还没拉过(`modelCatalog` 空)—— 不硬造一张空单子,退回今天的行为
 *    (有活会话就用活会话的,没有就 `FALLBACK_MODELS`)。这时账号卡片自己会提示去刷新目录,
 *    而且 App.tsx 那道"陈旧钉子"清理闸也刻意跳过了目录为空的账号,两处口径要一致。
 *
 * ⚠️ 目录那一支**不能**再过 {@link localizeModel}:那是给 SDK 英文单子用的,`/opus/i` 这种
 * 宽松匹配会把 LLM 网关目录里一个叫 `relay-opus` 的自定义名字套上「Opus 5,100 万 token
 * 上下文」的说明 —— 编一句假的规格比留着原始 id 糟得多(同 `guessModelChoice` 头注划的那条线)。
 * `fallbackModelsFor` 生成的说明来自目录自己的 `contextWindow`/`inputPrice`,是真数据。
 */
export function modelListFor(account: Account | null | undefined, live: ModelChoice[] | null | undefined, runtime?: HarnessRuntime): ModelChoice[] {
  if (account?.kind === 'gateway' && (account.modelCatalog?.items.length ?? 0) > 0) return fallbackModelsFor(account)
  return live && live.length > 0 ? live : fallbackModelsFor(account, runtime)
}

/**
 * 用心程度的六档。
 *
 * `label` = **界面上显示的名字**(三块屏都用它);`name` = Claude Code 那套技术词汇。
 *
 * ⚠️ 界线(2026-08-11 定的,别改):**标签一律中文,`name` 只在说明行里以括注形式出现**
 *    (那儿它真有用 —— 能把界面上的档位对回 Claude Code 的文档)。拿 `name` 当标签会让工具条
 *    一屏中英混杂(`High` / `Edit automatically` / `Default (recommended)`),而这个项目
 *    **没有 i18n 体系**(全内联字面量),引一套的收益不抵成本。
 *    `shortName` 没有消费者,留着是为了记住那套简写(`X-high` 之类)对应哪一档。
 */
export const EFFORT_CHOICES: Array<{ id: EffortChoice; name: string; shortName: string; label: string }> = [
  { id: 'low', name: 'Low', shortName: 'Low', label: '轻快' },
  { id: 'medium', name: 'Medium', shortName: 'Medium', label: '适中' },
  { id: 'high', name: 'High', shortName: 'High', label: '仔细' },
  { id: 'xhigh', name: 'Extra high', shortName: 'X-high', label: '更仔细' },
  { id: 'max', name: 'Max', shortName: 'Max', label: '尽力' },
  { id: 'ultracode', name: 'Ultracode - xhigh + workflows', shortName: 'Ultracode', label: '极致' }
]

/** 会**真花钱**的两档 —— 两块屏上都转金,不看面板也知道自己开着。 */
export const HOT_EFFORTS: ReadonlySet<EffortChoice> = new Set<EffortChoice>(['max', 'ultracode'])

/** 默认档(会话没说时就是它;和 main 那边的 `DEFAULT_EFFORT` 是同一个数)。 */
export const DEFAULT_EFFORT_CHOICE: EffortChoice = 'high'

/**
 * 权限模式的四档 —— 对应 Claude Code 的 Modes 菜单。
 *
 * `name`/`desc` 是技术说法,`label`/`labelDesc` 是 Selena 的第一人称口吻。`label`
 * 是三块屏共同的标签(iOS 那份由 scripts/gen-swift-proto.mjs 按这个键名生成);`labelDesc`
 * 只有手机端 PWA 在用,桌面说明行用 `desc`。⚠️ 图标不在这儿:那是渲染层的东西(见文件头)。
 */
export const MODE_CHOICES: Array<{
  id: AgentMode
  name: string
  desc: string
  label: string
  labelDesc: string
}> = [
  { id: 'manual', name: 'Manual', desc: '每次修改前都会先征求你同意', label: '谨慎', labelDesc: '每一步动手前,我都先问过你' },
  { id: 'edit', name: 'Edit automatically', desc: '自动修改文件,不逐一询问', label: '放手做', labelDesc: '我直接帮你改,不逐一打断你' },
  { id: 'plan', name: 'Plan', desc: '先探索并给出方案,再动手', label: '先给方案', labelDesc: '我先想清楚怎么做,给你方案再动手' },
  { id: 'auto', name: 'Auto', desc: '安全操作自动放行,有风险的暂停询问', label: '智能', labelDesc: '没风险的我直接做,有风险的先停下问你' }
]

export const DEFAULT_MODE: AgentMode = 'edit'

/**
 * 界面上的六档 → 线上的两个字段。
 *
 * `ultracode` 在 SDK 那边**不是一个 effort 档**,它是 xhigh **加上** workflow 编排。界面
 * 把它画成轨道上的第七个点是因为人脑子里那是"再加一档力气",但发出去必须拆成两个字段。
 * ⚠️ 两块屏都得这么拆,所以这一步只该有一处实现(桌面 sendTurn、手机改档位都走它)。
 */
export function effortToWire(choice: EffortChoice): { effort: AgentEffort; ultracode: boolean } {
  return choice === 'ultracode' ? { effort: 'xhigh', ultracode: true } : { effort: choice, ultracode: false }
}

const EFFORT_IDS = new Set<string>(EFFORT_CHOICES.map((e) => e.id))
const MODE_IDS = new Set<string>(MODE_CHOICES.map((m) => m.id))

/** 认不出来就 `null`(**不补默认值**)—— 调用方据此拒掉,而不是把一次协议事故办成"改档位"。 */
export function coerceEffortChoice(v: unknown): EffortChoice | null {
  return typeof v === 'string' && EFFORT_IDS.has(v) ? (v as EffortChoice) : null
}

export function coerceAgentMode(v: unknown): AgentMode | null {
  return typeof v === 'string' && MODE_IDS.has(v) ? (v as AgentMode) : null
}
