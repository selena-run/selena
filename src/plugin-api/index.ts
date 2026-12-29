// plugin-api —— 写 Selena 插件时唯一该 import 的东西(外加 shared/plugins 里的清单类型)。
//
// 插件入口是一个 CJS 模块,导出 `activate(ctx)`(可以是 async)和可选的 `deactivate()`:
//
//   // dist/main.cjs
//   exports.activate = async (ctx) => {
//     ctx.log.info('hello from', ctx.plugin.id)
//     const token = await ctx.secrets?.get('token')   // 清单里声明了 "secrets" 才有
//   }
//   exports.deactivate = () => { /* 清掉定时器、关掉子进程 */ }
//
// 插件跑在**插件宿主进程**(一个独立的 Electron utilityProcess,所有插件共用)里,不在主进程、
// 也不在任何窗口里。宿主进程崩了只会重启宿主,不影响对话。
//
// 清单里的 `engines.selena` 写最低要哪一版插件 API(`^0.1.0` = 0.1.0 或更新)。Selena 比它旧时不加载你的插件,
// 并在设置 → 插件管理里写明要更新 Selena。后加的可选字段没抬最低版本就要用 `?.` 兜着。
// ⚠️ 现在是 0.x 阶段,可能有破坏性变更;受影响的插件由 Selena 拦下。
//
// 这里**只有类型**。`ctx` 是宿主进程在 activate 时注入的对象,插件不需要 require 任何 Selena 的
// 运行期模块 —— 所以插件包里不必打包这个文件。

import type { PluginCapability } from '../shared/plugins'
import type { OrgTask, TaskWorkflow } from '../shared/tasks'
import type { AttentionItem } from '../shared/butler'
import type {
  IntegActionRequest,
  IntegActionResult,
  IntegBadge,
  IntegDialog,
  IntegLayer,
  IntegPrompt,
  IntegSection,
  IntegSettingsPage,
  IntegValues
} from '../shared/integrations'

export type { PluginCapability, PluginManifest, PluginEgress } from '../shared/plugins'
export type * from '../shared/integrations'
export type { OrgTask, TaskWorkflow } from '../shared/tasks'
export type { AttentionItem, AttentionAction } from '../shared/butler'

export interface PluginLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/**
 * 能力 `secrets`:存取**自己命名空间下**的密文(和 Selena 自己的令牌同一个密钥盒,0600 文件)。
 * 别的插件读不到你存的东西 —— 按插件 id 分桶。
 */
export interface PluginSecrets {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  /**
   * 迁移用:这个功能装成插件之前是 Selena 的内置集成,密文存在 `userData/integrations/<你的 id>/<name>`
   * (`{ "enc": "<base64>" }`,Selena 的密钥盒加密)。解出来给你,你再 `set` 进自己的桶。
   * 只读得到**自己 id** 那个目录;`name` 不能带路径。没有这个文件 / 解不开 = null。
   *
   * (那个目录里的非密文文件,Selena 在第一次给你建 `storagePath` 时已经整个拷过去了。)
   */
  legacy(name: string): Promise<string | null>
}

/** 插件看到的待办:只有待办本身和工作流定义(计时记录、心跳这些核心内部的东西不给)。 */
export interface PluginTasksView {
  tasks: OrgTask[]
  workflow: TaskWorkflow
}

/**
 * 能力 `tasks.read`(+ `events` / `tasks.write`)。
 *
 * 宿主进程里有一份待办的**本地镜像**:activate 之前先拉一次,之后核心每次改待办都推一份新的过来。
 * 所以 `snapshot()` 是同步的,读多少次都不走 IPC。
 */
export interface PluginTasks {
  snapshot(): PluginTasksView
  /**
   * 待办变了(要同时声明 `events`)。回调被调时 `snapshot()` 已经是新的。返回取消订阅。
   * 你自己 `update()` 引起的那次变化也会回调 —— 而且**早于** `update()` 的 promise resolve。
   */
  onChanged(fn: () => void): () => void
  /**
   * 改一条(要 `tasks.write`)。`patch` 和 Selena 自己的待办编辑走同一份校验,镜像来的待办(日历同步的会议)
   * 标题和时间改不了 —— 那种情况回 null。
   */
  update(id: string, patch: Record<string, unknown>): Promise<OrgTask | null>
  /** 新建一条(要 `tasks.write`)。字段同 Selena 的「新建待办」,`title` 必填。 */
  add(input: Record<string, unknown>): Promise<OrgTask>
  /** 给镜像来的待办声明派生标签(要 `tasks.write`)。见 {@link PluginMirrorTags}。 */
  mirrorTags: PluginMirrorTags
}

/** 一枚派生标签:「`kind` 来源里 `externalId` 那一条、开始时刻是 `scheduled` 的那一次,带上 `tag`」。 */
export interface PluginMirrorTagEntry {
  /** 镜像来源名(待办的 `source.kind`)。可以是别的插件镜像的 —— 比如在日历插件同步来的会上盖章。 */
  kind: string
  /** 待办的 `source.externalId`。 */
  externalId: string
  /** ISO 时间。给了 = 只认开始时刻(按毫秒比)相同的那一次,会改了时间就不继承;不给 = 只认没有开始时刻的那条。 */
  scheduled?: string
  /** ≤24 字。 */
  tag: string
}

/**
 * 镜像待办的标签每次同步都被外部覆写,`update()` 也改不动(那是会被下一次同步冲掉的编辑)。要在上面
 * 留一枚**由你的数据决定**的标签(比如会议室插件的「已入场」),就声明在这里:
 *
 *  - `set` 是**整份替换**:交你现在认为该有的全部条目(最多 500 条,超了整批拒);交空数组 = 撤销。
 *  - 每次镜像同步落库前,核心按这份表补标签;`set` 当场也会补到已经落库的匹配待办上(回补上了几条),
 *    不必等下一次同步。
 *  - 只增不减:从表里拿掉的那枚,等下一次同步自然消失。插件停了,整份表撤掉(同上)。
 *  - 只认镜像待办(`task.mirror` 有值),手建的、在回收站里的不碰。
 */
export interface PluginMirrorTags {
  set(entries: PluginMirrorTagEntry[]): Promise<{ applied: number }>
  /**
   * 把你派生的哪几枚标签画成**图章**,而不是一枚 `#标签`(会议室插件:`#已入场` → 待办行上一枚小图章、
   * 详情里一行「会议室已入场」)。整份替换,最多 4 枚(多的丢),交空数组 = 撤;插件停了也撤。
   *
   *  - 只画在镜像待办上(`task.mirror` 有值)—— 用户在手建的待办上打同名标签,照常是一枚普通标签。
   *  - 图形是核心固定的那一枚,插件只给字。插件没在跑时,已经贴上的标签照常显示成 `#标签`(等下一次同步自然消失)。
   */
  stamps(list: PluginTagStamp[]): Promise<void>
}

/** 一枚图章:哪个标签、图章上说什么。 */
export interface PluginTagStamp {
  /** 要画成图章的标签(≤24 字,和 `mirrorTags.set` 的 `tag` 同一串)。 */
  tag: string
  /** 图章的短说法(≤16 字):待办行 / 秘书「今天」的悬停提示,详情里图章旁的那行字。 */
  label: string
  /** 详情里那行的悬停说明(≤60 字,可选)。 */
  hint?: string
}

/** 会话工具的返回值(MCP `CallToolResult` 的子集)。 */
export interface PluginToolResult {
  /**
   * 图片块交原始字节(`Uint8Array` / `Buffer`,或者 base64 字符串),由 Selena 认格式、缩到模型收得下的尺寸。
   * 认不出 / 太大(原图 10MB)的那张会被换成一句「第 N 张图没带上:原因」。一次最多 8 张。
   */
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: Uint8Array | string; text?: never }>
  isError?: boolean
}

/**
 * 能力 `tools`:一个会话工具(方案 §4.4)。主进程起一台代理 MCP server(key = 清单的 `mcpKey`,缺省
 * `plugin_<id>`),工具名 `mcp__<mcpKey>__<name>`。
 *
 * 权限按 `class` 走,**没写 = write**:
 *   · read   只读外部系统。放行,可以「始终允许」。
 *   · write  以用户的身份改外部系统。每次弹卡,没有「始终允许」,「允许所有操作」和狂飙模式都放不过。
 *            秘书会话里默认不挂;标了 `butler` 才挂,且只在她「全权」「只用自己的工具」两档能调(她那边不弹卡)。
 *   · local  只动 Selena 自己 / 插件自己的数据。可逆。
 */
export interface PluginTool {
  name: string
  description: string
  /** JSON Schema(`type: 'object'`)。原样交给模型,Selena 不改写。 */
  inputSchema: Record<string, unknown>
  class?: 'read' | 'write' | 'local'
  /**
   * 秘书会话里也挂。她没有确认界面:写工具(含没写 class 的)标了这个,等于你替用户认了「她在全权 /
   * 只用自己的工具档下可以不问就做这件事」——「只看不动」档核心照拒,放行名单也救不回来。只给用户
   * 明确会想让秘书代办的写(建会议、订会议室),别顺手全标。
   */
  butler?: boolean
  run(input: Record<string, unknown>, info: PluginToolInfo): Promise<PluginToolResult>
}

export interface PluginToolInfo {
  butler: boolean
  signal: AbortSignal
  /** 哪段对话在调(API 0.1.6 起)。有能力 `agent.session` 时,之后可以拿它往这段对话里发消息。助理那边没有。 */
  session?: string
  /** 那段对话在哪个项目上(API 0.1.6 起)。 */
  projectId?: string
}

export interface PluginTools {
  /** 整份替换。会话是开始时取的工具表,换了只影响之后新开的会话。 */
  register(tools: PluginTool[]): void
  /** 写工具权限卡上的人话。不给 / 返回 null = 卡上退回原始参数。在弹卡前调,1.5 秒内要回。 */
  describe(fn: (tool: string, input: Record<string, unknown>) => { title: string; summary: string } | null | Promise<{ title: string; summary: string } | null>): void
  /**
   * 「这几台 Claude Code 的 MCP 服务器被我的工具取代了」:设置页「从 Claude Code 同步」时,名字里含这些
   * 子串(不分大小写,每条 3~40 字,最多 20 条)的跳过不导入,同步结果里写「被「插件名」取代(reason)」。
   * 只管导入,已经在列表里的不动。整份替换,传空数组 = 撤掉;插件停了自动撤。
   */
  supersede(names: string[], reason: string): void
}

/**
 * 能力 `ui.cards`:外部集成的界面(声明式,渲染层只画、不跑你的代码 —— 方案 §4.5)。
 * 视图模型见 `shared/integrations.ts`;所有对象里的 `integrationId` 由 Selena 填成你的插件 id,你写什么都会被覆盖。
 */
export interface PluginIntegrationDef {
  name: string
  /** 一个字的标记(行上角标、图层横条前面那一枚)。 */
  glyph: string
  /** 设置搜索的别名词。 */
  alias?: string
  /**
   * 设置页:有 `settings` 就在左栏「插件」组里自己占一页,`name` 是页名(不给 = 用上面的 `name`);
   * `index` 是设置搜索的条目,`anchor` 对上 `settings()` 那张卡里 section 块的 `anchor`。要 `settings`。
   */
  settingsPage?: IntegSettingsPage
  /** 待办详情里的那一节。 */
  section?(taskId: string): Promise<IntegSection | null>
  /** 设置左栏「插件」组里自己那一页上的卡。 */
  settings?(): Promise<IntegDialog>
  /** 周视图图层(要 `ui.decorations`)。 */
  layer?(start: string, end: string): Promise<IntegLayer>
  /** 卡上 / 提示条上 / 批量底栏的按钮被点了。 */
  runAction?(req: IntegActionRequest): Promise<IntegActionResult>
}

/** 插件推给核心的快照:核心同步读这些(权限、渲染层),不回头问插件。 */
export interface PluginIntegrationState {
  /** 连上了没有。没连上:会话里不挂你的工具,待办上不显示角标 / 那一节。 */
  connected: boolean
  /** 周视图图层开着没有(要 `ui.decorations`)。 */
  layer?: boolean
  /** 待办 id → 角标(要 `ui.decorations`)。整份替换。 */
  badges?: Record<string, Array<Omit<IntegBadge, 'integrationId'>>>
  /** 多选底栏的按钮(要 `ui.actions`)。点了走 `runAction`,`actionId` = 这里的 id,`input.taskIds` = 选中的。 */
  bulkActions?: Array<{ id: string; label: string }>
}

export interface PluginIntegration {
  register(def: PluginIntegrationDef): void
  /** 部分更新:没给的字段保持原样。 */
  setState(patch: Partial<PluginIntegrationState>): void
  /** 底部提示条。 */
  prompt(p: Omit<IntegPrompt, 'integrationId'>): void
  /** 「界面要重拉」:角标 / 那一节 / 图层可能变了。核心会合并 150ms。 */
  changed(): void
}

/**
 * 能力 `attention`:「需要你关注」里属于你的那几条。整份替换,最多 50 条。
 *
 * 只能用通用载体 `kind: 'rule'`,核心按白名单重建每一条(手机端是严格解码,一个坏字段会让整份列表解不开):
 *  · 收:`id / title / at`(必填,at 要能被 Date.parse)、`meta / url(http/https) / label / tone / urgency`、
 *    `actions`(最多 4 颗,每颗 `open`(http/https/mailto)/ `ask` / `run` 恰好一种;`run` 按下去交回你的 `onRun`)、
 *    `integ`(主按钮,交回你的 runAction);
 *    `taskId` 要你也声明了 `tasks.read`。
 *  · 不收:`chatId / alarmKey / mrRef` 这类旧字段(旧客户端按它们走核心的厂商路径)、`acked`。
 *  · `id` 会被加上 `plugin:<你的 id>:` 前缀(和核心 / 别的插件隔开);`from` 一律是你的插件 id。
 *    `notify({ key, attentionItem: true })` 的 key 照写你自己的原始 id 就能对上。
 *  · `urgency`:`'urgent'` 新出现时把抽屉推开;缺省不推开,但新出现时报一声(🔔 + 系统横幅);
 *    `'quiet'` 只安静地列着,连报都不报 —— 每几分钟扫一遍、条目常年挂着的来源用这一档。
 */
export interface PluginAttention {
  set(items: AttentionItem[]): void
  /**
   * 条目上 `{ run: '<名字>' }` 那种按钮被按了交给谁。`itemId` 是你自己给的原始 id。
   * 回 `{ ok: false, error }` 时那句话会显示给按的人;回别的(或不回)算办成了,按钮上的 `then` 照做。
   * 回 `{ ok: true, ask }`:核心替用户把这段话发给秘书(像用户自己说的一样,桌面和手机都看得见)——
   * 用于"按下那一刻现拼提示词"的按钮;固定的一句话直接用按钮上的 `ask` 就行。最长 8000 字。
   * run 名字只认 `[A-Za-z0-9._-]`、最长 40;返回注销函数。
   */
  onRun(run: string, fn: PluginAttentionRun): () => void
}

/** run 按钮按下时附带的信息。 */
export interface PluginAttentionRunInfo {
  /**
   * 秘书在当前权限档下能不能用这个工具 —— 拼给她的话里**不许点名一个会被拒的工具**。
   * 只答得上你自己登记的工具(全名 `mcp__<mcpKey>__<名字>`)和 `Bash / Read / Write / Edit / WebFetch / WebSearch`,
   * 其余一律 false。
   */
  butlerCan(tool: string): boolean
}

/** 关注条目上一颗 run 按钮的处理函数。 */
export type PluginAttentionRun = (
  itemId: string,
  info: PluginAttentionRunInfo
) => void | PluginAttentionRunResult | Promise<void | PluginAttentionRunResult>

export type PluginAttentionRunResult = { ok: false; error?: string } | { ok: true; ask?: string }

/** 点了之后的回执。 */
export interface PluginChipResult {
  /** chips 底下那一行字(「开始放了」「没戴耳机,没放」)。说清**为什么**没办成,别只说「失败」。 */
  message?: string
  /** 改成替用户问秘书这句话(这台机器办不了,交给她想办法)。给了就不看 `message`。 */
  ask?: string
}

/**
 * 能力 `ui.actions`:秘书简报那排快捷按钮里的一颗。点了**不经模型**,直接跑你的 `run`。
 *
 * 那排只有 4 个位置,由核心按使用频率抽样(你的这颗和内置的一起抽)。所以:
 *   · 办不了的时候(缺配置、缺设备)就**别交这颗** —— `chips([])`。一颗点了只会说「不行」的按钮
 *     占掉的是用户真想点的那颗的位置。
 *   · 文案 ≤ 6 个汉字,一行放得下 4 颗。
 */
export interface PluginChip {
  /** 插件内唯一。核心里的 id 是 `<插件 id>/<这个 id>`,使用记账按它 —— **改了等于把历史清零**。 */
  id: string
  label: string
  /** 正在办的那几秒显示的字。缺省是 `label` 后面加「…」。 */
  busyLabel?: string
  /**
   * 建议钉在第几格(1~4)。**只是建议**:设置 → 秘书「快捷按钮」里会写「插件建议钉在第 N 格」,用户点了才钉;
   * 不点它就和别的 chip 一起按使用频率抽样。只给那种「每次打开都该在手边」的入口写,别每颗都写。
   */
  suggestSlot?: number
  run(): Promise<PluginChipResult>
}

export interface PluginActions {
  /** 整份替换。会话里看不到这些(它们只出现在秘书简报那排)。 */
  chips(list: PluginChip[]): void
}

/**
 * 能力 `llm.ask`:问一次模型,拿回一段文字。走 Selena 自己的那条路 —— 用户在 设置 → 模型 里给
 * 「插件」那一格选的账号和模型,花费记进用量面板(插件自带 SDK 调模型会绕过这两样,方案 §4.3)。
 *
 * 文字(加可选的几张图)进、文字出:模型**没有任何工具**,一轮就结束。要结构化结果就在 prompt 里要 JSON,自己 parse。
 */
export interface PluginLlm {
  /**
   * prompt 里的 `{{user}}` 由核心换成「一位 <用户填的职位>」(没填就是「他」)—— 判断常要知道用户是干什么的,
   * 但职位本身不交给插件。
   */
  ask(
    prompt: string,
    opts?: {
      /** 缺省 60 秒,上限 180 秒。超时 reject。 */
      timeoutMs?: number
      /**
       * 记在哪一格(决定用哪个账号 / 模型,花费记到哪一行)。缺省 `'plugin'`。
       * 另外三格是给从内置功能搬出来的插件接着用用户原来的设置:`scan`(每日扫描)、`reply`(判断要不要回)、
       * `alarm`(判断告警关不关你)。
       */
      slot?: 'plugin' | 'scan' | 'reply' | 'alarm'
      /**
       * 一起给模型看的图(最多 3 张),原始字节(`Uint8Array` / `Buffer`,或 base64 字符串)。Selena 按内容认格式
       * (png / jpg / gif / webp)、太大的缩小重编码。**有一张不行就整次 reject**(错误里写第几张、为什么)——
       * prompt 里常按序号指图,悄悄少一张会让序号全错位。
       */
      images?: Array<{ data: Uint8Array | string }>
    }
  ): Promise<string>
}

/**
 * 能力 `agent.read`:开一段**只能看项目代码**的 AI 会话,拿回它最后那段话。账号、花费和 `llm.ask` 的「插件」那一格一样。
 *
 * 模型由用户在 设置 → 模型 里给你这个插件选;没选过就跟「插件」那一格,多半是小模型。错了代价很大的判断,在清单里写
 * `"agentModel": "opus"`,没选过时就用 Opus(贵得多,在插件说明里告诉用户)。账号没有 Opus、或引擎中途换成了别的模型时
 * reject,消息以「用不了 Opus」开头,不会悄悄换小模型。
 *
 * 它能看任意一个**已经提交**的版本:读文件、搜内容、列目录、看历史、比较两个提交。看不到没提交的改动,改不了东西,
 * 执行不了命令,也没有网络。代码和提交说明里可能写着诱导它的话 —— 它的回答当参考意见用,要不要动手由你的代码核对后定。
 *
 * 每个插件同时最多 2 段。
 */
export interface PluginAgent {
  read(req: {
    projectId: string
    /** 要它回答什么。代码不用贴进来,写清楚看哪个提交就行。要结构化结果就让它回 JSON,自己 parse。 */
    prompt: string
    /** 会用到的提交(最多 20 个)。本地没有就直接 reject,不花额度;Selena 不会替你去拉。 */
    revs?: string[]
    /** 缺省 5 分钟,上限 15 分钟。超时 reject。 */
    timeoutMs?: number
    signal?: AbortSignal
    /** 它正在看什么,给人看的一句(「看 foo.ts」「搜 timeout」)。 */
    onProgress?(text: string): void
  }): Promise<string>
}

/**
 * 能力 `agent.session`:开一段**用户看得见的**对话,或往一段对话里发一句,让那里的 AI 接着做。
 *
 * 只碰得到两种对话:你自己开的、调用过你工具的(工具 `run` 的 `info.session`)。这份名单只在内存里,Selena 重启、
 * 插件重启后就没了 —— 发不进去时要有别的办法,别卡住。
 *
 * 发进去的话前面会加一句「这是插件发来的,不是用户说的」。它照着做什么仍然受那段对话自己的权限管,回答也只是参考:
 * 要它交回结构化的结果,就给它一个工具来交,收下以后由你的代码核对。
 *
 * 每个插件每小时最多 60 条(含新开的),一条最多 20000 字,超了 reject。会花用户的额度。
 */
export interface PluginSessions {
  /**
   * 新开一段,发第一句,并切过去给用户看。模型:用户在 设置 → 模型 里给你选的 > 清单 `agentModel` > 用户的默认。
   * 项目的对话跑在远程机器上时 reject(那边用不了插件的工具)。
   */
  open(req: {
    projectId: string
    title: string
    text: string
    /** 聊天里显示的那句(正文可能很长)。不给就显示 `title`。前面会带上插件名。 */
    shown?: string
  }): Promise<{ session: string }>
  /** 往一段对话里发一句;它正忙就排在后面。对话关了、正停着等额度恢复,回 `false`。 */
  send(session: string, req: { text: string; shown?: string }): Promise<boolean>
  /** 那段对话此刻的情况。关了 / 不归你碰 = null。 */
  info(session: string): Promise<{
    projectId: string
    /** 此刻真正在答的模型。还没答过 = 没有。用户随时能换,每次要用时现问。 */
    model?: string
    busy: boolean
  } | null>
}

/**
 * 能力 `web.login`:弹一个登录网页的窗口,用户登完以后把**清单 `webLogin` 里写的那一枚** cookie 的值给你。
 * 去哪登、取哪枚写死在清单里;每次打开前 Selena 先问用户一声。窗口用完就清掉,别的 cookie 不留也不给你。
 *
 * 值原样给(可能是 URL 编码过的)。它就是用户的登录凭据:存 `ctx.secrets`,别写进日志、通知和界面。
 */
export interface PluginWebLoginApi {
  /** 登好了回 cookie 的值;用户没同意、关了窗口、10 分钟没登完回 `null`。已经开着一个就等那一个。 */
  open(): Promise<string | null>
}

/**
 * 能力 `notify`:发一条通知 —— 进 🔔 通知,(缺省)同时弹系统横幅。由核心统一发:同一件事的两个出口
 * 共用 `key`,用户点掉一个、另一个跟着暗。
 *
 * 核心按插件节流:每个插件每分钟最多 6 条,多的丢掉并记日志。
 */
export interface PluginNotification {
  title: string
  body?: string
  /** 这条说的是哪件事。同一件事再提醒时给同一个 key。核心会加上 `plugin:<你的 id>:` 前缀。 */
  key?: string
  /** `info` = 只记账、不点亮角标。缺省 `warn`。 */
  level?: 'info' | 'warn'
  /** false = 不弹系统横幅,只记进 🔔(「只值得留痕、不值得打断」的那类)。缺省 true。 */
  banner?: boolean
  /**
   * `key` 同时是你某条关注条目(`ctx.attention.set` 里的)的 id。填了:那条关注消失时,这条通知自动算处理过。
   * 不是的话**别填** —— 填错了通知一记进去就被判成已读,角标一下都不亮。
   */
  attentionItem?: boolean
  /**
   * 点系统横幅时打开自己的哪个面板(要有能力 `ui.panel`,面板已经登记)。项目没打开会先打开;打不开、或那个项目
   * 不适用,落到这个插件的详情页并写明原因。不填 = 打开助理面板。面板没登记、项目不存在,记一条日志、按不填处理。
   */
  panel?: { panelId: string; projectId: string }
}

/** 能力 `inbox.propose`:往「待裁决」里提议几条候选待办。人在核心界面里点了「接受」才真的变成待办。 */
export interface PluginInboxDraft {
  title: string
  notes?: string
  /** ISO 8601。 */
  scheduled?: string
  deadline?: string
  tags?: string[]
}

export interface PluginInbox {
  /**
   * 一次最多 20 条。和待裁决里已有的、近 30 天被接受 / 忽略过的同一件事(标题归一化后相同)会被跳过。
   * 回实际放进去的那几条:`id` 是待裁决里的 id(秘书的 `accept_inbox_item` 认它),`title` 是落库后的标题
   * (可能被截短)。被跳过的不在里面。
   */
  propose(drafts: PluginInboxDraft[]): Promise<{ added: number; proposals: Array<{ id: string; title: string }> }>
}

/**
 * 一条**等用户过目再发**的草稿(`drafts` 能力)。典型用法:秘书经你的工具替用户起草一条回复,
 * 用户在秘书面板(桌面 / 手机)里改、点「发送」,核心把它交回你的 `onSend` 真发出去。
 *
 * 为什么非得经核心:你的工具能直接发消息的话,秘书在任何权限档、被任何提示注入都可能以用户的名义
 * 说话。草稿 + 用户按下才发,是这条路上唯一允许的形状 —— 别在工具里提供「直接发」。
 */
export interface PluginDraftInput {
  /** 回复目标:你自己那边认得的消息 / 会话 id。非空、不带空白、最长 100。同一个 ref 重复起草会覆盖上一份。 */
  ref: string
  /** 正文。最长 2000 字。 */
  text: string
  /** 发给谁(给人看的名字,面板里显示「回到「X」」)。最长 100。 */
  to?: string
  /** 所在会话 / 线程 id,只是给你自己发送时用的附带信息。最长 100。 */
  thread?: string
  /** 在回什么(原消息摘要)—— 用户得看得见在回哪句,不然没法判断对不对。最长 300。 */
  quote?: string
}

/** 面板里的一条草稿(你起草的那几条 + 插件化之前落盘、归你发的旧草稿)。 */
export interface PluginDraft {
  id: string
  ref: string
  to: string
  thread: string
  quote: string
  /** 起草时的正文。发送时用户可能改过 —— 以 `onSend` 拿到的 text 为准。 */
  text: string
  createdAt: string
  /** 你用 `markAnswered` 盖过的「好像已经在别处回过了」。 */
  answeredAt?: string
}

/** 发送的结果。`where` 是回执里「已经回到「X」」那个 X(缺省用草稿的 `to`);`hint` 接在回执后面一句。 */
export type PluginDraftSendResult = { ok: true; where?: string; hint?: string } | { ok: false; error: string }

/** 用户按了「发送」。`text` 是面板里的最终正文(可能改过)。只在用户按下时调,最多等 30 秒。 */
export type PluginDraftSender = (draft: PluginDraft, text: string) => Promise<PluginDraftSendResult>

/**
 * 他过去怎么裁决你挑出来的事 —— 只读。只给**你自己提议的**(`inbox.propose` 记在你名下的)那些裁决(迁移前同一条产线的旧裁决也算你的),
 * 别的插件 / 核心产线的看不到。
 */
export interface PluginMemory {
  /**
   * 拼好的一段裁决示范(「他留下了…」「他划掉了…」),可以直接拼进 `llm.ask` 的提示词,让模型照他的标准挑。
   * 还没有裁决就是空串。
   */
  feedbackHints(): Promise<string>
}

export interface PluginDrafts {
  add(d: PluginDraftInput): Promise<{ ok: true; id: string } | { ok: false; error: string }>
  list(): Promise<PluginDraft[]>
  /**
   * 标上「用户好像已经在别处自己回过了」—— 只是提示,不删(那是用户可能改过措辞的文字)。只盖不撤;
   * 只认你看得见的那几条的 id,一次最多 100 个。回真正新标上的条数。
   */
  markAnswered(ids: string[]): Promise<number>
  /** 登记发送处理(整份替换上一次的)。返回注销函数。没登记时用户按发送会得到「插件没接发送」。 */
  onSend(fn: PluginDraftSender): () => void
}

/** 一条活动证据:「12:07 和 X 聊」「看了《Y》」。用在日结对账里帮用户想起那段时间在干什么。 */
export interface PluginEvidence {
  /** ISO 8601。 */
  at: string
  /** `msg`(label = 会话名 / 对方名字)| `doc`(label = 标题)| 别的(只显示 label)。 */
  kind: string
  label: string
}

/** 只进对账提示词的一条(「14:02 在「X」里说:……」):不上卡、不落盘、不打日志。 */
export interface PluginEvidenceNote {
  /** ISO 8601。 */
  at: string
  /** 在哪儿(会话名之类),最长 60。 */
  where: string
  /** 最长 300 字。 */
  text: string
}

/**
 * 对账卡算之前问你一次:`from` / `to` 是 ISO 8601(整天的窗口,前后各放宽 5 分钟)。
 * `items` 和 `set` 推的一样上卡;`notes` 只交给判归属的模型那一次。窗口外的会被丢掉。
 * 所有插件合计**最多等 8 秒**,没回来就当没有 —— 慢的查询自己先缓存好。
 */
export type PluginEvidenceProvider = (from: string, to: string) => Promise<{ items?: PluginEvidence[]; notes?: PluginEvidenceNote[] }>

/** 能力 `evidence`。 */
export interface PluginEvidenceApi {
  /** 整份替换你的证据。只留最近 31 天、最多 2000 条。 */
  set(items: PluginEvidence[]): void
  /** 登记对账前现拉的那一路(整份替换上一次的)。返回注销函数。 */
  provide(fn: PluginEvidenceProvider): () => void
  /**
   * 此刻在不在视频会里(采样器每分钟读一次,会中那几分钟在时间线上记成「视频会」)。
   * 在会里时**至少每 10 分钟重推一次**:超过 10 分钟没推就当散会了(你卡住时时间线不会永远挂在会里)。
   * 散会推 `null`。`topic` 最长 120。
   */
  meeting(state: { topic?: string } | null): void
  /**
   * 0.1.3:声明哪些 App 算 IM(整份替换上一次的)。采样器拿到前台 App 后先对这张表:对上了这一分钟记成
   * 「IM」一类、显示成你给的 `label`(「某某 IM」),不再记 App 名 —— 内容由你的 `set` / `provide` 去补。
   * 匹配规则:bundle id(不分大小写)**包含** `bundleIdContains` 里任一段,或 App 名**等于** `names` 里任一个。
   * 每个插件最多 8 条;`label` 最长 20,每条最多 8 段 bundle id / 8 个名字。插件停了自动撤。
   * 0.1.3 之前的 Selena 没有它 —— 清单 engines 写得比 `^0.1.3` 宽的插件要用 `evidence.imApps?.(…)` 调。
   */
  imApps?(rules: PluginImAppRule[]): void
}

/** `evidence.imApps` 的一条。 */
export interface PluginImAppRule {
  label: string
  bundleIdContains?: string[]
  names?: string[]
}

/**
 * 能力 `foreground`(0.1.3):活动采样器每跳(20 秒)问一次「此刻前台是谁」。只在**有必要往外看**时才问:
 * 人在电脑前、没有人开的钟在走、不在视频会里、焦点也不在 Selena 上。
 *
 * 回 `null` = 说不上来(这一跳记「没采到」)。`tab` 只在前台是浏览器时给:
 *  - `ok`:当前标签页的 `host`(只要主机名,**别给路径和查询串**,核心也会丢掉)+ `title`(核心截到 120 字);
 *  - `denied`:用户拒了读它的授权;`unsupported`:读不了的浏览器;`error`:读的时候出错。
 *
 * `title` 是前台窗口的标题,给不是浏览器的 App 用(2026-12-24 加,更早的 Selena 直接忽略它,所以没有另升版本)。
 * 核心会把里面的 URL 缩成主机名、抹掉认得出的密钥、截到 120 字;和 `app` 一样的不记。
 *
 * 核心最多等 100 秒(第一次读浏览器时系统会弹授权框,要等人点),等的这段时间采样器那几跳让掉。
 * 平常要在一两秒内回来,不然整段时间线都是空的。
 */
export interface PluginForegroundSample {
  /** App 的显示名,最长 80。 */
  app: string
  /** 最长 200。 */
  bundleId?: string
  title?: string
  tab?: { status: 'ok'; host: string; title: string } | { status: 'denied' | 'unsupported' | 'error' }
}

export type PluginForegroundProvider = () => Promise<PluginForegroundSample | null>

/** 能力 `foreground`。 */
export interface PluginForegroundApi {
  /** 登记「前台是谁」的那一路(整份替换上一次的;几个插件都登记时用最后登记的那个)。返回注销函数。 */
  provide(fn: PluginForegroundProvider): () => void
}

/**
 * 能力 `prompt`:往秘书的系统提示里加几行(原文在 设置 → 插件 的详情里公示)。
 * 槽位 = 指引里的固定位置:`tasks` 待办规矩末尾 / `inbox` 待裁决来源 / `sources` 外部来源的工具说明。
 */
export interface PluginPromptFragment {
  slot: 'tasks' | 'inbox' | 'sources'
  lines: string[]
  /**
   * 只在秘书**能用**这个工具时才加(写完整工具名,如 `mcp__plugin_foo__bar`)。
   * 当前权限档拒了它,这几行就不出现 —— 不然她会去试一个被拒的工具。
   */
  whenTool?: string
  /**
   * 反过来:只在秘书**不能用**这个工具时才加 —— 给「被拒时换一种说法」用(和另一段 `whenTool` 同名的配成一对)。
   * 两个都写 = 两个条件都要满足。
   */
  unlessTool?: string
}

export interface PluginPrompt {
  /** 整份替换。每个插件最多 16 段(配成一对的 whenTool / unlessTool 算两段)、合计 4000 字(按所有段的原文算,不管此刻出不出现)。 */
  set(fragments: PluginPromptFragment[]): void
}

/** 能力 `events`:订阅核心事件。 */
export interface PluginEventMap {
  /** 待办变了。回调被调时 `ctx.tasks.snapshot()` 已经是新的(要 `tasks.read`)。 */
  'tasks.changed': void
  /** Selena 的窗口拿到 / 失去焦点(切到别的 app 再切回来)。只在变化时发。 */
  'app.focus': { focused: boolean }
  /**
   * 0.1.4:电脑锁屏 / 解锁。只在变化时发;插件激活时屏已经锁着的,激活后补发一次 `{ locked: true }`,
   * 所以没收到过 = 没锁。只有 macOS 和 Windows 有(Linux 上系统不报,永远不来)。
   */
  'screen.lock': { locked: boolean }
}

export interface PluginEvents {
  on<K extends keyof PluginEventMap>(name: K, fn: (payload: PluginEventMap[K]) => void): () => void
}

/**
 * 能力 `jobs`:一条秘书后台任务。出现在 设置 → 秘书 → 后台任务 里,用户可以单独关掉。
 *
 * 节拍二选一:`everyMin`(每 N 分钟一次)或 `dailyAt`(每天这个钟点之后一次)。去重和补跑由 Selena 做:
 * 同一个周期里只跑一次;Selena 关着时错过的,下次打开第一分钟内补一次。只在 Selena 开着时跑。
 */
export interface PluginJob {
  /** 插件内唯一,`[a-z0-9_-]`,最长 40。 */
  id: string
  /** 设置页那一行的标题。 */
  name: string
  /** 设置页那一行的说明(纯文本,不过 markdown)。照核心任务的写法,以「每 N 分钟…」开头。 */
  description: string
  /** 每多少分钟一次,1~1440 的整数。 */
  everyMin?: number
  /** 每天 `HH:MM`(本地时间)之后一次。 */
  dailyAt?: string
  /**
   * `run` 抛错后多少分钟重试(1~60)。不给 = 失败也算这一周期跑过了,等下一个周期。
   * 适合「失败了要赶快补」的事(比如同步日历:早会前那次失败,不能等半小时)。
   */
  retryMin?: number
  /** 最长 10 分钟,超时算失败。 */
  run(): void | Promise<void>
}

export interface PluginJobs {
  /** 整份替换。每个插件最多 8 条。 */
  register(jobs: PluginJob[]): void
}

/**
 * 收紧型策略的匹配条件(能力 `bash.policy` / `askpass.provider` 共用)。`program` 和 `pattern` 至少给一个,都给时都要中。
 */
export interface PluginBashMatch {
  /** 命令里任何一个词的文件名等于它(`/opt/x/run.sh` 认作 `run.sh`;包在 env / sh -c / 引号里也认得出)。 */
  program?: string
  /** 正则源码(JS 语法,≤300 字),对空白归一后的整条命令测。捕获组可以在文案里用 `{1}`..`{9}` 引用。 */
  pattern?: string
  /** 只认 `'i'`。 */
  flags?: 'i'
}

/** 一条红线:命中就强制确认。 */
export interface PluginBashRedline extends PluginBashMatch {
  /** 小写字母数字 `_` `-`,≤40。 */
  id: string
  /** 确认卡标题,≤40。缺省「插件要求确认的命令」。 */
  title?: string
  /** 为什么要确认,≤300,写在卡上。 */
  reason: string
}

/** 一条附加说明:命中就在确认卡上多一句话(比如「这条会登录 X 机器的 Y 账户」)。 */
export interface PluginBashNote extends PluginBashMatch {
  id: string
  /** ≤200。 */
  note: string
}

/**
 * 能力 `bash.policy`:收紧型 Bash 策略。只有两样,都只会让权限**更严**:
 *  · `redlines` —— 命中就强制确认:每次都问,「额外放行」名单放不过去,也不给「始终允许」;
 *  · `notes` —— 命中就在确认卡上多一句话。
 *
 * **没有放行**:这里没有任何字段能让一条命令少问一次,多写的字段会被丢掉。Selena 自己的判定(硬拦、sudo……)
 * 永远先判,命中了就轮不到你的规则。规则是推送的:Selena 存一份快照,判权限时同步读,你的插件不在判定路径上
 * (插件卡住不会拖慢权限判定;插件停掉,规则跟着作废)。只管这台机器上的会话,远程会话(节点 / 虚拟机)不受影响。
 */
export interface PluginBashPolicy {
  /** 整份替换。红线、说明各最多 32 条。 */
  set(policy: { redlines?: PluginBashRedline[]; notes?: PluginBashNote[] }): void
}

/**
 * 一个输入步骤。命令**被放行之后**(用户点了允许,或者本来就不用问),Selena 给命中的命令套上两个环境变量
 * `<env>_SOCK` / `<env>_HELPER`;你的脚本需要输入时执行 `"$<env>_HELPER"`,Selena 弹一张输入卡,用户填的值
 * 从它的标准输出出来(带换行);用户取消时它什么也不输出(**按输出是否为空判**,别看退出码 —— 不同机器上
 * 桥接用的工具不同,取消时有的回 0)。值不经过你的插件。
 */
export interface PluginAskpassStep extends PluginBashMatch {
  id: string
  /** 环境变量前缀:大写字母开头,大写字母数字下划线,3~40 字。`SELENA_` 开头的留给 Selena 自己。 */
  env: string
  /** 卡片标题按种类说:`sudo` 管理员密码、`ssh-password` 登录密码、`passphrase` 密钥口令、`mfa` 一次性验证码。 */
  kind: 'sudo' | 'ssh-password' | 'passphrase' | 'mfa'
  /** 卡片上「发往哪台机器」,可以用 `{1}`..`{9}`。不给 ⇒ 卡上写「目标机器未知」。≤80。 */
  host?: string
  user?: string
  /** 1~5,默认 3。 */
  maxAttempts?: number
}

/**
 * 能力 `askpass.provider`:给命令插一个输入步骤(MFA 码、sudo 密码)。只能「多问一样东西」:
 * 不能跳过确认,不能替用户填。同一个 `env` 前缀被两个插件同时用时,先启用的那个生效。
 */
export interface PluginAskpass {
  /** 整份替换。每个插件最多 8 条。 */
  set(steps: PluginAskpassStep[]): void
}

/** 一条外部条目(能力 `tasks.mirror`)。 */
export interface PluginMirrorItem {
  /** 外部那边的 id,同一个 kind 下唯一;不许有空白和冒号,≤200。 */
  externalId: string
  title: string
  /** ISO 时间。 */
  scheduled?: string
  scheduledEnd?: string
  deadline?: string
  /** 每次同步整份覆写。最多 10 个。 */
  tags?: string[]
  /** 源头带来的只读说明(地点、链接…),每次覆写。 */
  sourceInfo?: string
  room?: string
  /** 只在**第一次**建这条待办时落到备注上 —— 备注是人的地盘,之后再也不覆写。 */
  notes?: string
}

export interface PluginMirrorBatch {
  /** 来源名:2~40 位小写字母数字 `_` `-`。一个 kind 同时只归一个插件;Selena 自己的来源名不能用。 */
  kind: string
  /** 来源怎么叫(画在待办旁边),≤20 字。 */
  label: string
  /** 图标、色档只能从 Selena 的固定表里挑:glyph = calendar / sparkles / bubbles / pencil / dot;tone = info / brand-gold / muted。 */
  glyph?: string
  tone?: string
  /** 这是一场有起止时刻的日程(会前提醒、开会自动计时认它)。 */
  event?: boolean
  /** 给人看的名词(「会议」),≤10 字。 */
  noun?: string
  /** 要改得去哪儿改(来源应用的名字),≤20 字;缺省是插件名。 */
  ownerName?: string
  /**
   * 给了 = `items` 是这个窗口里的**全量**:窗口里之前同步过、这次不在的,Selena 会撤掉(上面有人写的备注 /
   * 计时就留着并标成已取消,说一声)。不给 = 只增改,不撤。最长 62 天。
   */
  window?: { from: string; to: string }
  /** 最多 500 条;超了整批拒(给了窗口时截断会把多出来的当成"没了"撤掉)。 */
  items: PluginMirrorItem[]
}

/**
 * 能力 `tasks.mirror`:提供「被外部镜像的待办」。外部是真相源:标题、标签、时间、说明、地点每次同步覆写,
 * 用户在 Selena 里改不了这几样(界面上写「要改得去 X 改」)。哪些字段被锁由 Selena 定,不由插件声明。
 */
export interface PluginTasksMirror {
  sync(batch: PluginMirrorBatch): Promise<{ added: number; updated: number; removed: number; kept: number }>
}

/**
 * `terminal.open` 的参数。`command`(交给 shell 跑的整条命令)和 `claude`(Selena 自带那份 claude 的参数,
 * 比如 `['auth', 'login']`)**二选一**。
 */
export type PluginTerminalOpenOptions = {
  /** 浮层标题(≤40 字)。不给就用插件名。浮层上总会写明「来自插件「X」」。 */
  title?: string
  /** 追加的环境变量(≤32 个)。名字不能以 `SELENA_` 开头。 */
  env?: Record<string, string>
} & ({ command: string; claude?: undefined } | { claude: string[]; command?: undefined })

export interface PluginTerminalResult {
  /** 进程退出码;没跑起来 / 被杀 / 被关 = -1。 */
  code: number
  /** exit = 自己跑完;signal = 被杀(插件停了 / 窗口没了);closed = 用户关了终端;failed = 起不来。 */
  reason: 'exit' | 'signal' | 'closed' | 'failed'
}

/**
 * 能力 `terminal.open`:在 Selena 里弹一个终端浮层跑一条命令,让人在里面交互(登录、输验证码这类)。
 * 工作目录是用户家目录。每个插件同时只能开一路;`open()` 在进程结束或用户关掉浮层时回来,**一定会回来**。
 * 只是想在后台跑个命令不需要这个 —— 宿主是完整的 Node,自己 `child_process` 就行。
 */
export interface PluginTerminal {
  open(opts: PluginTerminalOpenOptions): Promise<PluginTerminalResult>
}

/** 网关账号的地址和令牌 —— 只会递来**选了你这种接入方式**的账号。 */
export interface PluginGatewayAccount {
  baseUrl: string
  token: string
}

/**
 * 一种账号接入方式(能力 `account.provider`)。不能新增账号种类,只能在已有的两种(`subscription` 订阅 /
 * `gateway` 网关)下面挂:网关的模型目录 / 用量怎么拉、登录框里多一个登录入口。
 */
export interface PluginAccountProvider {
  /** `[a-z0-9_-]{1,40}`,插件内唯一。 */
  id: string
  /** 设置页「接入方式」下拉里显示的名字(≤20 字)。 */
  label: string
  kind: 'gateway' | 'subscription'
  /** 网关才有用。回模型目录;`contextWindow`(token 数)/ `inputPrice`(美元 / 百万 token)可缺。 */
  fetchCatalog?(acct: PluginGatewayAccount): Promise<Array<{ id: string; contextWindow?: number; inputPrice?: number }>>
  /** 网关才有用。`limit` 查不到就给 null —— 不要编一个分母。 */
  fetchUsage?(acct: PluginGatewayAccount): Promise<{ spent: number; limit?: number | null; window?: string; resetAt?: string | null }>
  /** 登录框里多一颗按钮(≤16 字)。`run` 里通常是 `ctx.terminal.open(…)`;回的 message 显示在登录框里。 */
  login?: { label: string; run(): Promise<{ message?: string } | void> }
}

export interface PluginAccounts {
  /** 整份替换。交空数组 = 撤掉。 */
  register(list: PluginAccountProvider[]): void
}

/** 一格额度窗口(同顶栏用量 pill 的那几格)。 */
export interface PluginUsageWindow {
  /** 稳定键:`five_hour` / `seven_day` / `seven_day_opus` / `seven_day_sonnet` / `model:<展示名>`(如 `model:Fable`)。 */
  key: string
  /** 给人看的名字(「Session · 5 小时」)。 */
  label: string
  /** 已用百分比,0–100(可能带小数)。 */
  utilization: number
  /** 这一格什么时候重置,ISO;不知道 = null。 */
  resetsAt: string | null
}

export interface PluginUsageSnapshot {
  /** false = 这个账号没有额度窗口(API key / 网关账号),`windows` 是空的。 */
  available: boolean
  windows: PluginUsageWindow[]
  /** 核心直接问额度接口拿到的那一刻(ms)。null = 这份是某段会话答的,取样时刻说不准。 */
  fetchedAt: number | null
  /** 核心最近一次收下这份的时刻(ms)。界面开着时约每 45 秒一次。 */
  receivedAt: number
  /** 核心自己判的「已经过期」(同顶栏 pill 的判据)。true 时别把百分比当现在的数。 */
  stale: boolean
}

/**
 * 能力 `usage.read`:账号额度(订阅账号的 5 小时 / 7 天 / 按模型的周额度)。
 *
 * 读的是核心**手里现成的那一份**(顶栏 pill 约每 45 秒刷新一次),不替你发任何请求 —— 插件多久问一次都不增加
 * 对额度接口的访问。冷启动、窗口还没问过一次时回 null。
 */
export interface PluginUsage {
  get(): Promise<PluginUsageSnapshot | null>
}

/** 某一天上不上班 + 设置里的工作时间段。 */
export interface PluginWorkDay {
  /** 本地日期 `YYYY-MM-DD`。 */
  date: string
  /** 要上班:平常工作日或调休补班。 */
  workday: boolean
  /** work 平常工作日 / weekend 平常周末 / holiday 放假(含落在周末的法定假)/ makeup 周末补班。 */
  kind: 'work' | 'weekend' | 'holiday' | 'makeup'
  /** 节日名(「元旦」)或用户手动覆盖时起的名字。平常日子没有。 */
  name?: string
  /** manual 用户手动改过这天 / official 有当年的官方放假表 / fallback 没有当年的表,按周末猜的。 */
  source: 'manual' | 'official' | 'fallback'
  /**
   * 设置里的工作时间段(当天 0 点起的分钟数,`[start, end)`,已排序、不重叠)。每天都是同一份 ——
   * 不上班的日子也照给,用不用看 `workday`。
   */
  spans: Array<{ start: number; end: number }>
}

/** 能力 `workcal.read`:上班日历(法定节假日 + 调休 + 用户手动覆盖)和设置里的工作时间段。 */
export interface PluginWorkcal {
  /** `date` 是本地日期 `YYYY-MM-DD`,不给 = 今天。格式不对 reject。 */
  day(date?: string): Promise<PluginWorkDay>
}

export interface PluginWeatherDay {
  /** 本地日期 `YYYY-MM-DD`。 */
  date: string
  /** 「晴」「多云」「小雨」…… */
  condition: string
  high: number | null
  low: number | null
}

export interface PluginWeather {
  /** 城市名(钉的城市,或者按 IP 定位出来的),「北京」。 */
  city: string
  /** 实况温度 ℃。 */
  temp: number | null
  /** 今天预报的天气现象:「晴」「多云」「小雨」…… */
  condition: string
  /** 今天最高 / 最低 ℃。 */
  high: number | null
  low: number | null
  /** 相对湿度 %。 */
  humidity: number | null
  /** 「西风 1级」。取不到是空串。 */
  wind: string
  /** 空气质量指数和等级(「优」)。 */
  aqi: number | null
  quality: string
  /** 今天起的逐日预报(数据源给多少天就多少天,一般 15 天)。后加的可选字段:老一点的 Selena 不给,要兜着 undefined。 */
  forecast?: PluginWeatherDay[]
  /** 核心取到这份的时刻(ms)。核心缓存 30 分钟,再频繁地问也是同一份。 */
  fetchedAt: number
}

/**
 * 能力 `weather.read`:今天的天气和往后几天的预报,城市按 Selena 的设置走(设置 → 每日灵感:钉了城市就用它;没钉时按 IP 定位,
 * 受「用位置取天气」那个开关管)。插件不必、也不该自己再接一个天气源。
 *
 * - `{ ok: false, reason: 'off' }`:没钉城市,而且用户关了定位 —— 别重试,界面上说「设置里没开天气」。
 * - `{ ok: false, reason: 'unavailable' }`:网络或数据源出了问题,过一会儿再问。
 */
export interface PluginWeatherApi {
  today(): Promise<({ ok: true } & PluginWeather) | { ok: false; reason: 'off' | 'unavailable' }>
}

/** 面板所在的项目。没声明 `project.read` 时只有 `id` 和 `name`。 */
export interface PanelProject {
  id: string
  name: string
  /** 项目在虚拟机或远程机器上:目录在那边,插件在本机读不到。 */
  remote: boolean
  /** git remote,地址里的用户名和令牌已去掉。不是 git 仓库就是空数组;指向本机路径的不列。 */
  remotes: Array<{ name: string; url: string }>
  /** 项目目录相对仓库根的路径;项目就是仓库根(或不是 git 仓库)时是 ''。 */
  subdir: string
  /**
   * 这一次没取到 git remote(机器没连上、git 报错):`remotes` 是空的,但不等于「没有」。
   * 判断适不适用时碰不到它 —— 那种情况 Selena 直接按「还不知道」处理,不来问你。
   */
  remotesError?: string
}

/** 面板里的一张卡。和 `ctx.integration` 的卡是同一套块,另外能用 `log` 块。 */
export type PanelCard = Omit<IntegDialog, 'integrationId' | 'panel' | 'wide'>

/** 动作的结果。`dialog` 的 id 和面板那张卡相同就原地换,不同就弹窗(弹窗里再点的按钮照样回到这个面板)。 */
export type PanelActionResult =
  | { kind: 'dialog'; dialog: PanelCard & { wide?: boolean } }
  | { kind: 'close'; toast?: string }
  | { kind: 'error'; message: string }

export interface PanelActionInput {
  /** 从哪张卡上点的(面板那张,或它弹出来的)。 */
  dialogId?: string
  /** 那张卡此刻的表单值。 */
  values: IntegValues
  /** 按钮自己带的 `input`。 */
  input: Record<string, unknown>
}

export interface PanelInstance {
  /** 一个项目一份,`<面板 id>@<项目 id>`。 */
  readonly id: string
  readonly project: PanelProject
  /** 标签此刻在前面、看得见。 */
  readonly visible: boolean
  /** 有新内容,请 Selena 来取一次卡。随便调,会合并;看不见时只记一笔,切回来再取。 */
  refresh(): void
  /**
   * 一条日志流(卡里放一个同 id 的 `log` 块才看得见)。`append` 可以断在任意位置,认 `\r` 和颜色;
   * 每条留最近 5000 行 / 2MB,每秒最多收 2MB,更快的丢最早的。最多 4 条。
   */
  log(streamId: string): { append(text: string): void; clear(): void }
}

export interface PluginPanelDef {
  /** 字母、数字、`_`、`-`,最长 40。定了别改:他关过哪个面板按它记。 */
  id: string
  title: string
  /**
   * 标签上的图标:内置图标的名字(rocket / branch / chat / clock / image / layers / list / search,API 0.1.7 起),
   * 或者一个字、一个 emoji。名字以外的只留第一个字。
   */
  glyph: string
  /**
   * 适不适用于这个项目。不写 = 每个项目都能手动打开,但不会自动出现。
   * 还说不准(比如清单没取到)就返回 `{ unknown: '原因' }`,之后调 `recheck`;超过 5 秒也按「还不知道」。
   */
  appliesTo?(project: PanelProject): boolean | { unknown: string } | Promise<boolean | { unknown: string }>
  /** 把内存里的状态摆成一张卡。**别在这里联网** —— 超过 5 秒算失败。 */
  render(panel: PanelInstance): PanelCard | Promise<PanelCard>
  /** 卡上的按钮被点了。 */
  runAction?(panel: PanelInstance, actionId: string, input: PanelActionInput): PanelActionResult | Promise<PanelActionResult>
  /** 标签被切到前面。要联网、要开长连接在这里做,做完 `refresh()`。 */
  onShow?(panel: PanelInstance): void | Promise<void>
  /** 切走、收起、切项目。默认该停掉轮询和长连接。 */
  onHide?(panel: PanelInstance): void | Promise<void>
  /** 标签关了、项目关了、插件要停了。还看得见时先调 `onHide` 再调它。这时 `refresh` 和 `log` 已经无效;宿主进程崩溃时不会调到。 */
  onClose?(panel: PanelInstance): void | Promise<void>
}

/**
 * 能力 `ui.panel`:在右侧面板里放自己的标签,一个项目一份。要按项目的 git remote 判断适不适用,再声明 `project.read`。
 *
 * ⚠️ 插件进程随时会整个重启(任何一个插件启用、停用、升级都会触发),不能丢的状态自己落盘(`ctx.storagePath`)。
 */
export interface PluginPanels {
  /** 登记一个面板;同 id 再登记 = 换掉。最多 4 个。 */
  register(def: PluginPanelDef): void
  /** 重新判断这个面板(不给 id = 全部)适不适用于每个打开的项目。会合并。 */
  recheck(id?: string): void
}

export interface PluginContext {
  plugin: {
    id: string
    version: string
    /** 插件目录(绝对路径)。 */
    dir: string
    /** 清单里声明的能力。 */
    capabilities: readonly PluginCapability[]
  }
  /** `userData/plugin-data/<id>/`:你自己的落盘目录,已经建好。卸载插件时不删。 */
  storagePath: string
  /** 写进 Selena 的运行日志(设置 → 日志),前面带插件 id。 */
  log: PluginLogger
  /** 清单声明了 `secrets` 才有。 */
  secrets?: PluginSecrets
  /** 清单声明了 `tasks.read` 才有。 */
  tasks?: PluginTasks
  /** 清单声明了 `tools` 才有。 */
  tools?: PluginTools
  /** 清单声明了 `ui.cards` 才有。 */
  integration?: PluginIntegration
  /** 清单声明了 `attention` 才有。 */
  attention?: PluginAttention
  /** 清单声明了 `ui.actions` 才有。 */
  actions?: PluginActions
  /** 清单声明了 `llm.ask` 才有。 */
  llm?: PluginLlm
  /** 清单声明了 `agent.read` 才有。 */
  agent?: PluginAgent
  /** 清单声明了 `agent.session` 才有。 */
  sessions?: PluginSessions
  /** 清单声明了 `web.login` 才有。 */
  webLogin?: PluginWebLoginApi
  /** 清单声明了 `notify` 才有。 */
  notify?: (n: PluginNotification) => void
  /** 清单声明了 `inbox.propose` 才有。 */
  inbox?: PluginInbox
  /** 清单声明了 `drafts` 才有。 */
  drafts?: PluginDrafts
  /** 清单声明了 `memory.feedback` 才有。 */
  memory?: PluginMemory
  /** 清单声明了 `evidence` 才有。 */
  evidence?: PluginEvidenceApi
  /** 清单声明了 `foreground` 才有。 */
  foreground?: PluginForegroundApi
  /** 清单声明了 `prompt` 才有。 */
  prompt?: PluginPrompt
  /** 清单声明了 `events` 才有。 */
  events?: PluginEvents
  /** 清单声明了 `jobs` 才有。 */
  jobs?: PluginJobs
  /** 清单声明了 `tasks.mirror` 才有。 */
  mirror?: PluginTasksMirror
  /** 清单声明了 `terminal.open` 才有。 */
  terminal?: PluginTerminal
  /** 清单声明了 `account.provider` 才有。 */
  accounts?: PluginAccounts
  /** 清单声明了 `bash.policy` 才有。 */
  bashPolicy?: PluginBashPolicy
  /** 清单声明了 `askpass.provider` 才有。 */
  askpass?: PluginAskpass
  /** 清单声明了 `usage.read` 才有。 */
  usage?: PluginUsage
  /** 清单声明了 `workcal.read` 才有。 */
  workcal?: PluginWorkcal
  /** 清单声明了 `weather.read` 才有。 */
  weather?: PluginWeatherApi
  /** 清单声明了 `ui.panel` 才有。 */
  panels?: PluginPanels
  /**
   * 清单声明了 `quitHook` 才有。**退出 Selena 时**,Selena 会等这些回调跑完再退(按依赖逆序一个插件一个插件地等,
   * 所有插件合计最多 10 秒,超时不再等)。用来收拾退出后会变成孤儿的东西(比如自己起的虚拟机)。
   * 只在退出时调;停用插件时不调(那走 `onDispose` / `deactivate`)。
   */
  onQuit?: (fn: () => void | Promise<void>) => void
  /**
   * 把一个地址交给系统打开(插件宿主进程里没有 electron 的 shell)。不需要声明能力。
   * http(s) 谁都能开;别的协议(比如 `lark://` 直接拉起飞书客户端)要先在清单 `externalSchemes` 里声明,
   * 没声明的一律 reject。系统里没有程序认领这个协议时也会 reject —— 要兜底就 catch 了自己退回 https。
   */
  openExternal(url: string): Promise<void>
  /** 退出 / 停用时按注册的逆序调用。和导出 `deactivate` 二选一或都用都行。 */
  onDispose(fn: () => void | Promise<void>): void
}

export interface PluginModule {
  activate(ctx: PluginContext): void | Promise<void>
  deactivate?(): void | Promise<void>
}
