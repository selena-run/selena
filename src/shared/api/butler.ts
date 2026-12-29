// Bridge contract fragment: the `butler` namespace of window.api. See ./index.ts.
// 秘书:MAIN 拥有 sidecar + 调度器 + 后台任务;渲染层只持有 ../butler.ts 的
// 纯形状并订阅变更事件。所有秘书「设置」走这里,交互面(hub)也读同一份快照。

import type { ImageInput } from '../agent'
import type {
  AttentionActionResult,
  AttentionItem,
  AttentionOptions,
  AvatarRef,
  Briefing,
  ButlerEvent,
  ButlerPermissions,
  ButlerSnapshot,
  CalendarOptions,
  JobView,
  OkResult,
  Proposal,
  ProposalDraft,
  ResumeSessionResult,
  RuleEvalView,
  RunRulesResult,
  SendReplyResult,
  StartSessionResult
} from '../butler'
import type { ButlerHistoryReply } from '../remote'

export interface ButlerApi {
  /** 整个快照(profile + persona + jobs + proposals)。 */
  get: () => Promise<ButlerSnapshot>
  /** 保存秘书身份:名字 + 头像(设置)。传当前值即可,main 端做兜底合并。 */
  setProfile: (name: string, avatar: AvatarRef) => Promise<ButlerSnapshot>
  /**
   * 弹系统文件框选一张头像图 → 存入内容寻址库 → **进 `avatarLibrary` 并选中它**,返回新快照。
   * 取消/读不了/格式不收 → null。
   *
   * 为什么返回整个快照而不是 `ImageRef`:入库与选中在主进程是同一次写(见 main/butler.ts 的
   * `addAvatarImage` —— 拆成两步的话中间那一瞬这张图没有任何引用,而 gc 就是照"没人引用"删的)。
   */
  pickAvatar: () => Promise<ButlerSnapshot | null>
  /** 叉掉一张上传过的头像(正在用的那张被删 → 回落默认预设头像)。边车文件由下次启动的 gc 收。 */
  removeAvatar: (id: string) => Promise<ButlerSnapshot>
  /** 保存秘书人设(设置)。 */
  setPersona: (persona: string) => Promise<ButlerSnapshot>
  /** 保存秘书权限:档位 + 额外放行/永不使用名单 + 灾难命令红线开关(设置)。
   *  判定立即生效;为了让她的自我认知同步,main 会顺带重开一段秘书会话。 */
  setPermissions: (permissions: ButlerPermissions) => Promise<ButlerSnapshot>
  /** 开/关某个后台任务(设置)。 */
  setJobEnabled: (jobId: string, enabled: boolean) => Promise<ButlerSnapshot>
  /**
   * 开/关一条常驻规矩(设置→秘书→「按你立的规矩盯着」里那排勾选框)。
   *
   * 关着 = 完全不参与求值。她自己推断出来的规矩就是建成关着的(过目闸,见 shared/rules.ts)。
   */
  setRuleEnabled: (id: string, enabled: boolean) => Promise<ButlerSnapshot>
  /** 删一条常驻规矩(✕)。**硬删** —— 规矩是配置不是历史,留着的死规矩只会让那张表越读越难懂。 */
  removeRule: (id: string) => Promise<OkResult>
  /** 「立即检查一次」:当场跑一遍所有开着的规矩(手动验证入口,也是 e2e 的抓手)。 */
  runRules: () => Promise<RunRulesResult>
  /**
   * 每条规矩**上次求值**的结果 —— 设置页那行「现在为什么没响」读它。
   *
   * `why` 是**代码生成**的一句话(不是模型写的:模型的解释本身也可能是编的)。只在内存里,
   * 所以重启后是空的 —— 它回答的是"**现在**为什么没响",那个问题重启后本来就要重新问。
   */
  ruleEvals: () => Promise<Record<string, RuleEvalView>>
  /**
   * 按下关注条目上的一颗按钮(`AttentionItem.actions`)。只交条目 id + 按钮 id,参数主进程从当前
   * 条目上取。`run` 由主进程交给登记的执行者;`then` 由主进程顺手稍后 / 知道了。`open` / `ask`
   * 由调用方自己办(打开链接 / 跟秘书说),再调这里只为了 `then`。
   */
  attentionAction: (itemId: string, actionId: string) => Promise<AttentionActionResult>
  /** 注册表里所有 job(id + 名称 + 说明 + 开关),供设置页/hub 渲染。 */
  jobs: () => Promise<JobView[]>
  /** 当日简报(本地条目 + 模型润的一句问候)。打开抽屉即拉。 */
  briefing: () => Promise<Briefing>
  /**
   * 这段秘书对话的**历史**(权威日志,见 main/butler-log.ts)——抽屉挂载时打底用。
   *
   * ⚠️ 拿到之后**必须按 `seq` 接缝**:序号不比它大的实时事件已经在 `lines` 里了,再折一遍
   * 会多出一张卡(`applyEvent` 不幂等)。手机那半边(mobile/butler-view.ts 的 hydrate)是
   * 同一套读法、同一份数据 —— 两边别各写各的。
   */
  history: () => Promise<ButlerHistoryReply>
  /**
   * 手动开一段全新的会话(她不再记得之前聊的)。
   *
   * **秘书默认就是这个行为** —— 这颗按钮是给"上一段还在,但我要换个话题了"用的。
   * 按下之后不会立刻建会话,分隔线也不会立刻出现:两者都等下一句话。
   */
  newSession: () => Promise<StartSessionResult>
  /** 手动接上最近那一段往下说。从没说过话时 `ok:false` + 一句人话。 */
  resumeSession: () => Promise<ResumeSessionResult>
  /** 手动往待裁决加一条候选待办(也是进程内 MCP 工具的落点)。 */
  propose: (draft: ProposalDraft) => Promise<Proposal>
  /** 接受一条候选待办 → 转成正式待办(source.kind='butler'),并移除该 proposal。 */
  acceptProposal: (id: string) => Promise<OkResult>
  /** 忽略一条候选待办(不建任务)。 */
  dismissProposal: (id: string) => Promise<OkResult>
  /**
   * **把秘书起草的回复真发到 IM**(以用户本人身份)。`text` 是面板里最终显示/编辑过的那段话
   * —— 以它为准,不是以草稿存的为准(用户改了就该发改后的)。
   *
   * 这条通道刻意只给**用户点的按钮**用:秘书没有发消息的工具,她最多写到草稿
   * (见 shared/butler.ts 的 ReplyDraft)。发送成功后草稿自动清掉。
   */
  sendReply: (id: string, text: string) => Promise<SendReplyResult>
  /** 丢掉一条回复草稿(「不发了」)。 */
  discardReply: (id: string) => Promise<OkResult>
  /** 会议自动计时/自动完成的开关(设置)。tick 每次现读快照 → 改完立即生效。 */
  setCalendarOptions: (options: CalendarOptions) => Promise<ButlerSnapshot>
  /** 「需要你关注」的当前列表(抽屉挂载时的冷启动路径;之后靠 attention 事件保持实时)。 */
  attention: () => Promise<AttentionItem[]>
  /**
   * 报到:`butler:event` 的监听已经挂上了。**挂上之后立刻调一次**。
   *
   * 主进程的首次静默补算等的就是这一声 —— 它原先挂在定时器上,广播若赶在监听之前发出去
   * 就永远丢了,而丢掉那一次会让「自动弹出」永久失效(见 butler-attention.ts 的注释)。
   */
  rendererReady: () => void
  /** 主动提醒的阈值 + 自动弹出开关(设置)。tick 每跳现读 → 改完立即生效。 */
  setAttentionOptions: (options: AttentionOptions) => Promise<ButlerSnapshot>
  /** 「知道了」—— 这一条一天内不再出现。返回剩下的列表。 */
  dismissAttention: (id: string) => Promise<AttentionItem[]>
  /** 「全部知道了」。 */
  dismissAllAttention: () => Promise<AttentionItem[]>
  /** 「稍后提醒」—— 推后 10 分钟(到时会重新算作新条目,所以会再提醒一次)。 */
  snoozeAttention: (id: string) => Promise<AttentionItem[]>
  /** 「静音 30 分钟」—— 只压自动弹出与通知,列表照旧。
   *  ⚠️ 回值只是"剩下的列表"(静音不改列表,所以它必然和调用前一样)。**界面别拿它判静音**:
   *  静音状态走 attention 事件的 `mutedUntil`,mute/unmute 之后必然紧跟一条。 */
  muteAttention: () => Promise<AttentionItem[]>
  /** 「取消静音」。不是"再点一次 mute" —— 那只会把到期时刻续到 now+30min。 */
  unmuteAttention: () => Promise<AttentionItem[]>
  /** 静音到什么时候(ISO;没静音 = null)。抽屉挂载时的冷启动路径,之后靠 attention 事件。 */
  attentionMuted: () => Promise<string | null>
  /**
   * 记一次「简报那颗快捷 chip 被点了」——下次抽哪几颗按它算(renderer/butler-chips.ts)。
   *
   * `weight` 是渲染层那个纯函数算好的新权重(旧值衰减后 +1),`at` 是点的时刻。单向、不等
   * 回值:记账失败不该让点击卡住,而 main 刻意**不广播** change(否则手边这排会当场重排)。
   */
  noteChipUse: (id: string, weight: number, at: number) => void
  /**
   * 把一颗插件 chip(`<插件 id>/<chip id>`)钉在第 `slot` 格(1 起,≤ CHIP_SLOTS);`null` = 不钉了。
   * 同格原来那颗让出来。插件的 `suggestSlot` 只是建议,用户在设置里点了才走这里(见 ButlerSnapshot.chipPins)。
   */
  setChipPin: (key: string, slot: number | null) => Promise<ButlerSnapshot>
  /** 用系统浏览器打开一个 http(s) 链接(「加入会议」等)。 */
  openUrl: (url: string) => void
  /** 流式秘书对话:推一个用户回合(可带粘贴图)。事件走 agent:event(runId=BUTLER_RUN_ID),
   *  渲染层复用主对话时间线折叠/渲染。计算中再发会被 SDK 排队/steer。 */
  /**
   * 跟秘书说一句话。`echoId` 是**这一端已经画过的那个气泡的 id** —— main 会把它带回
   * `user` 事件里,本端见到同 id 就跳过,别的屏幕(另一个窗口 / 手机)照常收到。
   */
  send: (prompt: string, images?: ImageInput[], echoId?: string) => void
  /** 打断秘书当前回合(会话存活)。 */
  interrupt: () => void
  /** 订阅 change/notice 事件(main 是唯一可信发送方)。返回取消订阅函数。 */
  onChange: (cb: (event: ButlerEvent) => void) => () => void
}
