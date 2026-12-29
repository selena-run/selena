// The single source of truth for the bridge exposed on `window.api`.
//
// This interface is shared by BOTH sides of the contextBridge:
//   - src/preload/index.ts binds its implementation to it via `satisfies`, so any
//     drift in the exposed object becomes a compile error.
//   - src/preload/index.d.ts re-exports it to augment `Window` for the renderer.
// Included in both tsconfigs via their `src/shared/**/*` globs.
//
// SelenaApi is a thin COMPOSITION of per-domain fragment interfaces (one file each,
// under this folder). Adding a method to one namespace edits only that fragment, so
// two parallel sessions extending different namespaces never collide in one file.

import type { SkinBoot } from '../skin-boot'
import type { AgentApi } from './agent'
import type { GestureApi } from './gesture'
import type { PreviewApi } from './preview'
import type { ButlerViewApi } from './butler-view'
import type { ThemeApi } from './theme'
import type { ShortcutsApi } from './shortcuts'
import type { GitApi } from './git'
import type { FsApi } from './fs'
import type { VerifyApi } from './verify'
import type { NotesApi } from './notes'
import type { FilesApi } from './files'
import type { McpApi } from './mcp'
import type { TasksApi } from './tasks'
import type { ActivityApi } from './activity'
import type { ButlerApi } from './butler'
import type { MemoryApi } from './memory'
import type { ProjectApi } from './project'
import type { RunApi } from './run'
import type { TerminalApi } from './terminal'
import type { SttApi } from './stt'
import type { ModelApi } from './model'
import type { ScratchApi } from './scratch'
import type { IpLookupApi } from './ip-lookup'
import type { SuggestionsApi } from './suggestions'
import type { RecommendationsApi } from './recommendations'
import type { RemoteApi } from './remote'
import type { LogsApi } from './logs'
import type { LspApi } from './lsp'
import type { HarnessApi } from './harness'
import type { AccountApi } from './account'
import type { SlotBindingsApi } from './slot-bindings'
import type { DiagramApi } from './diagram'
import type { AgentShellApi, AgentsApi, CommandsApi, HooksApi, ToolPolicyApi } from './p3'
import type { TitlebarApi } from './titlebar'
import type { StallApi } from './stall'
import type { IntegrationsApi } from './integrations'
import type { PluginsApi } from './plugins'
import type { SkinsApi } from './skins'
import type { ProfileApi } from './profile'
import type {
  AuditApi,
  AuthApi,
  BackgroundApi,
  BrowserApi,
  ClipboardApi,
  CloseGuardApi,
  DiagApi,
  ImagesApi,
  NotifyApi,
  SkillsApi,
  StoreApi
} from './system'

export interface SelenaApi {
  /** Host OS, from the main process (`process.platform`): 'darwin' | 'win32' | 'linux' | … */
  platform: string
  /**
   * 系统版本号(`process.getSystemVersion()`,mac 上如 '27.0.0'),**静态值**。取不到是 ''。
   * 目前只用来挑红黄绿灯的尺寸(macOS 26 起灯变大,横向让位要跟着变),见 shared/traffic-lights.ts。
   */
  osVersion: string
  /**
   * 开机配色快照 —— 主进程建窗口时经 `additionalArguments` 送过来的**静态值**,不是 IPC。
   * `main.tsx` 在挂 React 之前就用它盖 `<html data-skin/data-theme>`,App() 的 useState
   * 初值也读它。取不到(老启动路径 / argv 被吞)就是 null,退回 DEFAULT_SKIN_ID。
   * 见 `shared/skin-boot.ts`。
   */
  boot: SkinBoot | null
  /** Round-trip health check; resolves to 'pong'. */
  ping: () => Promise<string>
  browser: BrowserApi
  clipboard: ClipboardApi
  /** 渲染层诊断出口(ErrorBoundary 上报)。 */
  diag: DiagApi
  /** 关整扇窗之前那句确认 —— 主进程发问,界面自己把框画出来。 */
  closeGuard: CloseGuardApi
  notify: NotifyApi
  preview: PreviewApi
  /** 秘书独立 WebContentsView 的 bounds/可见性通道(两条单向,两个发送方)。见 ./butler-view.ts。 */
  butlerView: ButlerViewApi
  /** 秘书独立 WebContentsView 的皮肤/主题热更新(仅 skin/theme,其余字段只取创建时一次值)。 */
  theme: ThemeApi
  shortcuts: ShortcutsApi
  /** macOS 鼠标手势里渲染层自己收不到的那一类(双指轻点)。见 ./gesture.ts。 */
  gesture: GestureApi
  agent: AgentApi
  store: StoreApi
  images: ImagesApi
  background: BackgroundApi
  project: ProjectApi
  /** 执行面(harness)—— 有哪些引擎、每台的控制能力矩阵、给项目指派。控制面独占权威(§3/§8)。 */
  harness: HarnessApi
  /** 接入(account)—— 烧谁的额度,被引擎按 id 引用(设计文档)。 */
  account: AccountApi
  /** 后台槽位层(§2.3 的 bySlot,main 除外)。 */
  slotBindings: SlotBindingsApi
  fs: FsApi
  files: FilesApi
  git: GitApi
  /** 顶部「项目工具条」那排按钮:自动发现的命令 + 用户的排序/钉住/改名。 */
  run: RunApi
  terminal: TerminalApi
  mcp: McpApi
  tasks: TasksApi
  /** 活动时间线的日结对账卡(设计文档)。 */
  activity: ActivityApi
  /** 会议室插件的自动操作(设置里对应插件那页)。 */
  /** 草稿纸(emacs 的 *scratch*)—— 正文住主进程,见 ./scratch.ts。 */
  scratch: ScratchApi
  /** 草稿纸工具菜单里的「IP 归属查询」,唯一联网的一条草稿工具,见 ./ip-lookup.ts。 */
  ipLookup: IpLookupApi
  butler: ButlerApi
  /** 长期记忆(她记住的事实/偏好;main 拥有 userData/memory.json)。 */
  memory: MemoryApi
  skills: SkillsApi
  audit: AuditApi
  auth: AuthApi
  stt: SttApi
  model: ModelApi
  /** 手机远程(设置→连接→手机)。默认关;关着时主进程连服务端模块都不加载。 */
  remote: RemoteApi
  suggestions: SuggestionsApi
  /** 新对话空态的「推荐仓库」+「大模型资讯」两个卡片区。见 shared/api/recommendations.ts。 */
  recommendations: RecommendationsApi
  /** 运行日志(设置→日志)。主进程 console 的结构化留痕 —— 打包版里这是唯一的出口。 */
  logs: LogsApi
  /** 常驻卡顿探测(设置→诊断→卡顿监测)。见 main/stall-watchdog.ts 文件头。 */
  stall: StallApi
  /** 外部集成的通用插槽(待办角标 / 详情那一节 / 设置页 / 周视图图层)。见 ./integrations.ts。 */
  integrations: IntegrationsApi
  /** 插件(设置→插件管理):列表、开关、装卸。插件代码不进渲染层。见 ./plugins.ts。 */
  plugins: PluginsApi
  /** 皮肤目录:插件皮的清单和 CSS(插件代码照旧不进渲染层,皮只有 CSS)。见 ./skins.ts。 */
  skins: SkinsApi
  /** 设置→使用→个人:名字、联系邮箱、职位。见 shared/profile.ts。 */
  profile: ProfileApi
  /** ```svgbob 代码块 → SVG。引擎(wasm)在主进程,见 main/svgbob.ts 文件头。 */
  diagram: DiagramApi
  /** P3:自定义子代理(设置→子代理)。见 shared/api/p3.ts 文件头。 */
  agents: AgentsApi
  /** P3:自定义 slash 命令(设置→命令)。 */
  commands: CommandsApi
  /** P3:用户 hooks——结构性不能拒绝工具调用,只能旁观(见 shared/api/p3.ts HooksApi 注释)。 */
  hooks: HooksApi
  /** P3:工具集白名单(tools/disallowedTools/toolAliases)。 */
  toolPolicy: ToolPolicyApi
  /** agent 命令用的 shell(本机 CLAUDE_CODE_SHELL + run_on_host)。见 shared/agent-shell.ts。 */
  agentShell: AgentShellApi
  /** 顶栏里只有渲染层量得到、而主进程要拿去摆红黄绿灯的那点几何。见 ./titlebar.ts。 */
  titlebar: TitlebarApi
  /** 验证镜像的只读文件访问(「验证文件」那一档)。见 ./verify.ts。 */
  verify: VerifyApi
  /** 这个项目的记忆(harness 攒在家目录下那份笔记)的只读访问。**不是** `memory`,见 ./notes.ts。 */
  notes: NotesApi
  /** 语言服务(LSP)——跳定义及以后的语言智能。见 ./lsp.ts 与 设计文档。 */
  lsp: LspApi
}

// Per-namespace fragment interfaces — re-exported so call sites can import them by name.
export type { AgentApi } from './agent'
export type { TitlebarApi } from './titlebar'
export type { GestureApi } from './gesture'
export type { PreviewApi, PreviewPopupOpened } from './preview'
export type { ButlerViewApi } from './butler-view'
export type { ThemeApi } from './theme'
export type { ShortcutsApi } from './shortcuts'
export type { GitApi } from './git'
export type { FsApi } from './fs'
export type { VerifyApi } from './verify'
export type { NotesApi } from './notes'
export type { FilesApi } from './files'
export type { McpApi } from './mcp'
export type { TasksApi, TaskDraft } from './tasks'
export type { ActivityApi } from './activity'
export type { ButlerApi } from './butler'
export type { MemoryApi, EpisodicState, EpisodicRetention, EpisodicCompactResult } from './memory'
export type { ProjectApi } from './project'
export type {
  HarnessApi,
  HarnessBindOutcome,
  HarnessDirOutcome,
  HarnessMutateOutcome,
  HarnessProbe,
  HistoryFixDone,
  PathRefFile,
  PathRefScan,
  PathRewriteDone,
  ProvisionLogEvent,
  ProvisionResult,
  ProvisionStep,
  ProvisionTooling,
  ProvisionVmSpec,
  SessionMigrationAsk,
  SessionMigrationDone,
  TreeMoveAsk,
  TreeMoveDone
} from './harness'
export type { AccountApi, AccountMutation, AccountTokenStatus } from './account'
export type { SlotBindingsApi, BackgroundSlotBindings } from './slot-bindings'
export type { DiagramApi } from './diagram'
export type { AgentShellApi, AgentsApi, CommandsApi, HooksApi, ToolPolicyApi, UserAgentDef, UserAgentView, UserCommandView, UserHookView } from './p3'
export type { RunApi, RunError, RunStartResult, RunsChangedEvent } from './run'
export type { TerminalApi, ExitReason, TermInfo } from './terminal'
export type {
  CommandOverride,
  CustomCommand,
  MergedCommand,
  RunGlyphName,
  RunKind,
  RunTarget,
  RunTone
} from '../run-commands'
export type { RemoteApi } from './remote'
export type { SttApi } from './stt'
export type { ModelApi } from './model'
export type { SuggestionsApi, DailySuggestions, SuggestionMeta } from './suggestions'
export type { RecommendationsApi, RecommendationPage, RepoRecommendation, NewsItem } from './recommendations'
export type { LogsApi, LogPage } from './logs'
export type { LspApi } from './lsp'
export type {
  LspAsked,
  LspDefinitionRequest,
  LspDefinitionResult,
  LspHover,
  LspHoverRequest,
  LspHoverResult,
  LspInstallSpec,
  LspInstanceStatus,
  LspLocation,
  LspPositionRequest,
  LspProblem,
  LspReference,
  LspReferencesRequest,
  LspReferencesResult,
  LspResolvedFrom,
  LspServerSpec,
  LspServerStatus,
  LspStatus,
  LspSymbol,
  LspSymbolsRequest,
  LspSymbolsResult
} from '../lsp'
export type { IntegrationsApi } from './integrations'
export type { PluginsApi, PluginOpResult } from './plugins'
export type { SkinsApi } from './skins'
export type { StallApi, StallCause, StallEvent, StallRun, StallHotEntry } from './stall'
export type { ProfileApi } from './profile'
export type { LogEntry, LogLevel, LogFilter } from '../logs'
export type {
  AuditApi,
  AuthApi,
  BackgroundApi,
  BrowserApi,
  ClipboardApi,
  ClipboardImage,
  CloseGuardApi,
  DiagApi,
  DraftSource,
  QuitAsk,
  CloseAsk,
  GithubSkillCandidate,
  ImagesApi,
  LearnedSkill,
  NotifyApi,
  SkillsApi,
  StoreApi
} from './system'

// STT config/status/result types moved to shared/stt.ts; re-exported here for the
// existing import sites (`import { SttStatus } from '.../shared/api'`).
export type { SttConfig, SttStatus, SttResult } from '../stt'

// 模型与服务(设置→模型)的形状,供设置页 import。
export type { ModelConfig, ModelSlot, ModelStatus } from '../model-config'
export type { PermissionRules } from '../perm-rules'
export type { ToolPolicy } from '../tool-policy'
// 接入(账号)的形状,供设置页 import。
export type { Account, AccountKind, AccountModelCatalog, AccountModelCatalogItem, AccountPatch, AccountProtocol, AccountUsageSnapshot } from '../account'

// Domain-type conveniences that used to be re-exported from the old flat api.ts.
export type { Project, ProjectList } from '../project'
export type { Harness, HarnessCaps, HarnessDirListing, HarnessRuntime, HarnessLocation, HarnessLayer } from '../harness'
export type { LayerSettings, ResolvedLayer } from '../settings-bindings'
export type { FsEntry, FsReadResult, PickedFile } from '../fs'
export type { McpServerView, McpServerInput, McpSecretsStatus, McpSyncResult } from '../mcp'
export type {
  OrgTask,
  ClockEntry,
  RecurrenceRule,
  RecurrenceUnit,
  TaskSource,
  TaskWorkflow,
  TasksSnapshot,
  TaskEvent,
  TaskImport,
  ClockReport
} from '../tasks'
export type { ButlerSnapshot, Proposal, ProposalDraft, JobState, JobView, ButlerEvent } from '../butler'
export type { MemoryItem, MemoryKind, MemoryScope, MemoryStatus } from '../memory'
