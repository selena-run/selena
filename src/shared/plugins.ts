// 插件:清单格式、校验、给渲染层的视图模型。方案见 设计文档。
//
// 这份文件三方共用:主进程(扫描 / 校验 / 能力闸)、插件宿主进程(同一份类型)、渲染层(设置 → 插件管理)。
// 所以这里**只放纯数据和纯函数**,不 import electron / node。
//
// ── 信任模型(§4.3,写在最前面免得被读歪)──────────────────────────────────────────
// 装了就是信任。能力声明(`capabilities`)只约束 **Selena 自己的 API**:没声明 `secrets` 就调不到
// 密钥接口。它约束不了插件宿主进程对文件 / 网络 / 子进程的访问 —— 那是一个完整的 Node。
// `egress` 是**声明**不是**限制**,界面上不能让人读成「它只能访问这些地址」。

import type { IntegDialog } from './integrations'
import type { LogDelta } from './log-lines'
import { validateSkinDecls, type PluginSkinDecl } from './skin-plugin'

/**
 * 宿主 API 的版本。清单的 `engines.selena` 只说**最低**要哪一版(见下面的 satisfiesRange),所以升它不会停掉任何插件。
 *
 * 什么时候升(设计文档 §3):
 *   · 插件能用到的接口有任何新增,包括一个可选字段 → 补丁号 +1;
 *   · 核心删了自家皮在用的类名、或皮用了新增的类名 → 补丁号 +1,并抬那套皮的下限;
 *   · 破坏性改动 → 次版本号 +1,**同一个提交里**决定并拦下受影响的插件(现在还没有这样的机制,plugins.test.ts 有一条会红)。
 * 能力名、清单字段停用以后别从校验表里删:声明过它的旧插件会变成「清单无效」。
 *
 * 0.1.1:清单加了 `skins` 段、`main` 改为可选、新能力 `ui.skin`(皮肤插件化第 2 期)。
 *
 * 0.1.2:三个只读能力 `usage.read`(账号额度)、`workcal.read`(上班日 + 工作时间段)、`weather.read`(今天天气)
 * —— Kindle 看板插件要画额度、按工作时段刷新、显示天气,这几样都在 Selena 自己的设置 / 数据里。同样只加不改。
 *
 * 0.1.3:新能力 `foreground`(活动采样器每跳问插件「前台是谁」,核心自己不再探测外部 App)+ `evidence.imApps`
 * (插件声明哪些 App 算 IM,核心只认通用的「IM」一类)。同样只加不改。
 *
 * 0.1.4:`events` 多一个 `screen.lock`(电脑锁屏 / 解锁)—— Kindle 看板锁屏时要把待办和日程藏起来。同样只加不改。
 *
 * 0.1.5:新能力 `ui.panel`(在右侧面板里放自己的标签)和 `project.read`(项目的名字和 git remote);按钮的 `confirm` /
 * `enableAt`;面板卡的 `log` 块;`weather.today()` 带往后的逐日预报。同样只加不改。
 *
 * 0.1.6:新能力 `agent.read`(开一段只能看项目代码的 AI 会话)、`agent.session`(开一段对话、往对话里发消息)、`web.login`
 * (弹网页登录窗口,取回一枚 cookie);工具的 `run` 知道是哪段对话、哪个项目在调;面板卡的几种新块(见 PLUGINS.md「右侧面板」)。
 * 同样只加不改。
 *
 * 0.1.7:面板的 `glyph` 可以写内置图标的名字(`PANEL_GLYPHS`);图标槽位多一个 `rocket`。同样只加不改。
 */
export const PLUGIN_API_VERSION = '0.1.7'

/**
 * §4.3 的全部能力名。清单里写了这张表以外的名字就判清单无效 —— 多半是拼错了,或者插件要的是
 * 更新版本的 Selena(那种情况 validateManifest 只报「需要更新 Selena」)。
 *
 * ⚠️ 在表里 ≠ 已经实现。第 1a 期真正开了 RPC 的只有 `IMPLEMENTED_CAPABILITIES` 那几个;
 *    其余能声明、能在详情页看到,但调用会被拒(「这个能力当前版本还没开放」)。
 *    先把名字全收进来,是为了现在写的清单到第 3 期不用改。
 */
export const PLUGIN_CAPABILITIES = [
  // ① 工具
  'tools',
  // ② 数据提供
  'tasks.mirror',
  'attention',
  'evidence',
  // 0.1.3:活动采样器的「前台是谁」—— 前台 App 名 / bundle id、浏览器当前标签页的 host + 标题。
  'foreground',
  'inbox.propose',
  'drafts',
  // ③ 核心服务
  'memory.feedback',
  'llm.ask',
  // 0.1.6:开一段只能看项目代码的 AI 会话;开一段对话、往对话里发消息;弹网页登录窗口取回一枚 cookie。
  'agent.read',
  'agent.session',
  'web.login',
  'tasks.read',
  'tasks.write',
  'events',
  'secrets',
  'terminal.open',
  'notify',
  // 0.1.2:只读的核心数据。分成三样是为了同意卡写得清楚 —— 天气会带出所在城市,额度是账号信息。
  'usage.read',
  'workcal.read',
  'weather.read',
  // 0.1.5:项目叫什么、git remote 是哪几个(不含绝对路径,地址里的用户名和令牌已去掉)。
  'project.read',
  // ④ 界面贡献
  'ui.cards',
  // 0.1.5:右侧面板里自己的标签,一个项目一份。
  'ui.panel',
  'ui.decorations',
  'ui.actions',
  // 皮肤插件化第 2 期:声明了 `skins` 段就必须声明它。不开放任何 RPC,只为让同意卡和详情页写明
  // 「这个插件会改变整个界面的外观,包括确认卡」(设计文档 §5.6)。
  'ui.skin',
  // ⑤ 策略
  'bash.policy',
  'askpass.provider',
  'account.provider',
  // ⑥ 后台任务
  'jobs',
  'quitHook',
  // 横切
  'prompt'
] as const
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number]

/**
 * 真正接了 RPC 的能力。其余见上面的 ⚠️。
 * 1a:secrets。第 2 期(第一个外部集成迁成插件要用的那几样):tools、tasks.read / tasks.write、events(目前只有
 * tasks.changed)、attention、ui.cards / ui.decorations / ui.actions(外部集成那套声明式界面)。
 * 第 3 期:llm.ask、notify、inbox.propose、evidence、prompt(events 加了 app.focus)。
 * 第 4 期:drafts(待发草稿)、memory.feedback(只读的裁决示范),都是迁 IM 插件时开的。
 */
export const IMPLEMENTED_CAPABILITIES: readonly PluginCapability[] = [
  'secrets',
  'tools',
  'tasks.read',
  'tasks.write',
  'events',
  'attention',
  'ui.cards',
  'ui.decorations',
  'ui.actions',
  // 第 3 期
  'llm.ask',
  'notify',
  'inbox.propose',
  'drafts',
  'memory.feedback',
  'evidence',
  'prompt',
  'jobs',
  'quitHook',
  'bash.policy',
  'askpass.provider',
  'tasks.mirror',
  'terminal.open',
  'account.provider',
  'ui.skin',
  // 0.1.2(Kindle 看板)
  'usage.read',
  'workcal.read',
  'weather.read',
  // 0.1.3(前台采样插件)
  'foreground',
  // 0.1.5(插件面板)
  'ui.panel',
  'project.read',
  // 0.1.6(发布面板)
  'agent.read',
  'agent.session',
  'web.login'
]

/** 能力的中文说法(确认卡、详情页)。能力 id 本身在详情页「技术信息」里照列。 */
export const CAPABILITY_LABEL: Record<PluginCapability, string> = {
  tools: '在对话里提供工具',
  'tasks.read': '读待办',
  'tasks.write': '改待办',
  'tasks.mirror': '把外部日程同步成待办',
  attention: '在「需要你关注」里提醒',
  'inbox.propose': '往「待裁决」里放候选待办',
  drafts: '起草等你发送的回复',
  evidence: '给日结对账提供活动记录',
  foreground: '告诉时间线前台是哪个应用',
  'memory.feedback': '读你过去怎么裁决它的提议',
  'llm.ask': '调用模型,花你的额度',
  'agent.read': '让 AI 读项目代码,花你的额度',
  'agent.session': '开一段对话、在对话里发消息,花你的额度',
  'web.login': '弹出网页登录窗口,取走登录凭据',
  events: '收到待办变化、锁屏等事件',
  secrets: '保存自己的密钥',
  'terminal.open': '弹出终端执行命令',
  notify: '发通知',
  'usage.read': '读账号额度',
  'workcal.read': '读工作日历',
  'weather.read': '读天气和所在城市',
  'project.read': '读项目名称和 git 远程地址',
  'ui.panel': '在右侧面板里有自己的标签',
  'ui.cards': '有自己的设置页和卡片',
  'ui.decorations': '在待办和周视图上加标记',
  'ui.actions': '加快捷按钮',
  'ui.skin': '改变整个界面的外观,包括确认卡',
  'bash.policy': '给命令增加确认',
  'askpass.provider': '执行命令时向你要密码或验证码',
  'account.provider': '增加账号接入方式',
  jobs: '定时执行后台任务',
  quitHook: '退出 Selena 时做收尾',
  prompt: '往助理的提示里加几行'
}

/** 插件 `terminal.open` 要挂的那块浮层(渲染层只拿到这些,拿不到命令)。 */
export interface PluginTerminalView {
  termId: string
  /** 插件 id;空串 = Selena 自己开的(引擎 CLI 的登录),不是哪个插件。 */
  plugin: string
  /** 插件清单里的名字。 */
  owner: string
  title: string
}

// ── 插件面板(能力 `ui.panel`)──────────────────────────────────────────────

/** 哪个插件的哪个面板(不带项目)。 */
export interface PluginPanelRef {
  plugin: string
  /** 面板 id,插件起的。 */
  panel: string
}

/** 哪个项目上的哪个面板。界面上点的、收的、订的都用它指。 */
export interface PluginPanelAt extends PluginPanelRef {
  projectId: string
}

const PANEL_ID = /^[A-Za-z0-9_-]{1,40}$/
/** 面板 id;日志流的名字也是这个规矩。 */
export const isPanelId = (v: unknown): v is string => typeof v === 'string' && PANEL_ID.test(v)

/** 面板实例 id:一个项目一份。面板 id 里不会有 `@`,所以按第一个切。 */
export const panelInstanceId = (panel: string, projectId: string): string => `${panel}@${projectId}`
export function parsePanelInstanceId(id: unknown): { panel: string; projectId: string } | null {
  if (typeof id !== 'string') return null
  const at = id.indexOf('@')
  const panel = id.slice(0, at)
  const projectId = id.slice(at + 1)
  return at > 0 && projectId && isPanelId(panel) ? { panel, projectId } : null
}

/**
 * 一个面板在一个项目上适不适用。
 *   yes      适用,标签自动出现
 *   manual   插件没写 `appliesTo`:能手动打开,不自动出现
 *   no       不适用
 *   unknown  还不知道(插件说的、超时、报错、取不到 git remote);`reason` 是原因
 *   checking 第一次判断还没回来
 */
export type PanelFit = 'yes' | 'manual' | 'no' | 'unknown' | 'checking'

/** 渲染层看到的一枚面板 × 项目。 */
export interface PluginPanelView extends PluginPanelAt {
  title: string
  glyph: string
  /** 插件的名字。 */
  name: string
  fit: PanelFit
  reason?: string
  /** 插件此刻在跑、而且登记着它。false = 停用了 / 正在重启。 */
  live: boolean
}

/** 打开 / 收起面板时回的:手上最后一张卡(没有就是还没画过)。 */
export interface PluginPanelShown {
  card?: IntegDialog
  /** 该取一次新卡。 */
  stale: boolean
}

export type PluginPanelCard = { ok: true; card: IntegDialog } | { ok: false; error: string }

/** 一条日志流的增量。只发给订阅了它的窗口。 */
export interface PluginPanelLog extends PluginPanelAt {
  stream: string
  delta: LogDelta
}

export const PLUGIN_PLATFORMS = ['darwin', 'linux', 'win32'] as const
export type PluginPlatform = (typeof PLUGIN_PLATFORMS)[number]

export interface PluginEgress {
  /** 域名(可带端口)。只是声明,不是限制。 */
  host: string
  /** 什么时候会发(「用户点某个按钮时」「每 5 分钟后台轮询」)。几种时机一行一种,用 \n 隔开。 */
  when: string
  /** 连上去做什么。 */
  why: string
  /** 对面是谁(「飞书」「你的 GitLab」)。界面拿它当标题;没写就拿 host 当标题。 */
  who?: string
  /** 怎么连到的、地址从哪来(「由 lark-cli 发出」)。写在 host 后面。 */
  via?: string
}

/**
 * 用途分组。插件管理页按它分组,只管显示。顺序 = 页面上的顺序。
 * 清单写了表外的名字**不算错**(以后加了新分组,旧 Selena 照样装得上),界面归到「其他」。
 */
export const PLUGIN_CATEGORIES = [
  { id: 'work', name: '工作' },
  { id: 'dev', name: '开发' },
  { id: 'account', name: '账号' },
  { id: 'device', name: '桌面和设备' },
  { id: 'skin', name: '外观' },
  { id: 'sample', name: '示例' }
] as const

/** 给人看的几样:清单和市场索引(插件级)共用,全部可选。没写的老插件照旧只有 description。 */
export interface PluginAbout {
  /** 用途,见 {@link PLUGIN_CATEGORIES}。 */
  category?: string
  /** 能做什么,一条一句。 */
  features?: string[]
  /** 用之前要准备的(授权、要装的东西、只支持哪些设备),一条一句。 */
  setup?: string[]
}

/**
 * `ctx.openExternal` 除了 http(s) 还要交给系统的协议(比如 `lark` —— 直接拉起飞书客户端,不经浏览器落地页)。
 *
 * 和 `egress` 不同,这一条**是限制**:没声明的协议 `openExternal` 一律拒。理由:自定义协议交给系统 = 命中本机
 * 注册的任意处理器(程序),这一步该让用户在同意卡上看见。约束的仍只是 Selena 自己的 API(信任模型见文件头)。
 */
export interface PluginExternalScheme {
  /** 协议名,不带冒号,小写(`lark`)。 */
  scheme: string
  /** 为什么要开它(同意卡和详情页原样列出)。 */
  why: string
}

/** 网页登录(能力 `web.login`)。写死在清单里,插件运行时改不了 —— 确认窗口照这几样念给用户听。 */
export interface PluginWebLogin {
  /** 登录页。https(本机地址可以 http)。 */
  url: string
  /** cookie 种在哪个域。登录窗口只许停在这个域里。 */
  domain: string
  /** 只取走这一枚。 */
  cookie: string
  why: string
}

/** 主机在不在这个域里(域本身或它的子域)。 */
export const hostInDomain = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`)

/** `selena-plugin.json` 校验通过后的形状。 */
export interface PluginManifest extends PluginAbout {
  id: string
  name: string
  version: string
  /** 一句话:替你做什么。列表、确认卡、市场都只显示它;授权 / 依赖 / 实现方式写进 features / setup。 */
  description?: string
  engines: { selena: string }
  /**
   * 宿主进程入口,相对插件目录,CJS。**可选**:没有 `main`、只有 `skins` 的是外观插件,
   * 不起宿主进程(确认卡和详情页写「不含代码」)。
   */
  main?: string
  platforms?: PluginPlatform[]
  requires?: string[]
  capabilities: PluginCapability[]
  egress: PluginEgress[]
  /** `openExternal` 额外放行的协议。不写 = 只能开 http(s)。 */
  externalSchemes?: PluginExternalScheme[]
  /** 会话工具的 MCP server key(§4.4)。缺省 `plugin_<id>`(`-` 换 `_`)。 */
  mcpKey?: string
  /**
   * 它的 AI 会话(`agent.read`)、它新开的对话(`agent.session`)默认用 Opus。不写 = 跟「插件」那一格(多半是小模型)。
   * 只是默认:用户能在 设置 → 模型 里给它换别的。
   */
  agentModel?: 'opus'
  /** 网页登录(能力 `web.login`):去哪登、取哪枚 cookie。 */
  webLogin?: PluginWebLogin
  /** 这个插件提供的皮(shared/skin-plugin.ts)。要配 `ui.skin` 能力。 */
  skins?: PluginSkinDecl[]
}

export const MANIFEST_FILE = 'selena-plugin.json'

const ID_RE = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/
const MCP_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/
/** RFC 3986 的 scheme 字符集,只收小写(比对时 URL 的协议会先转小写)。 */
const SCHEME_RE = /^[a-z][a-z0-9+.-]{0,31}$/
/** 本来就放行的,不用(也不许)再声明 —— 写了多半是误会了这个字段。 */
const BUILTIN_SCHEMES = new Set(['http', 'https'])
/**
 * 声明了也不放行的:它们打开的是本机文件 / 一段脚本 / 浏览器内部页,不是"某个程序认领的深链"。
 * 插件真要碰本机文件有 Node,不该借系统的 URL 处理器绕一圈。
 */
const FORBIDDEN_SCHEMES = new Set(['file', 'javascript', 'vbscript', 'data', 'blob', 'about', 'filesystem', 'view-source', 'chrome', 'devtools', 'ms-msdt', 'search-ms'])

/** 协议名能不能声明:能 → null;不能 → 原因(半句,调用方自己拼前缀)。清单和市场索引共用这一条。 */
export function externalSchemeProblem(scheme: string): string | null {
  if (!SCHEME_RE.test(scheme)) return `只写协议名(小写、不带冒号),比如 "lark"(现在是 ${JSON.stringify(scheme)})`
  if (BUILTIN_SCHEMES.has(scheme)) return `${scheme} 本来就能开,不用声明`
  if (FORBIDDEN_SCHEMES.has(scheme)) return `${scheme} 不允许交给系统打开`
  return null
}

/** `url` 的协议(小写、不带冒号);解析不了回 null。 */
export function urlScheme(url: string): string | null {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)
  return m ? m[1].toLowerCase() : null
}

const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/** 出口只留认识的字段;who / via 可选,空白的当没写。清单和市场索引共用。调用前 host / when / why 已经核过。 */
export function pickEgress(raw: readonly unknown[]): PluginEgress[] {
  return (raw as Record<string, unknown>[]).map(({ host, when, why, who, via }) => ({
    host: host as string,
    when: when as string,
    why: why as string,
    ...(nonBlank(who) ? { who } : {}),
    ...(nonBlank(via) ? { via } : {})
  }))
}

/**
 * 取 {@link PluginAbout} 那几样。类型不对的记进 `errors`(清单要一次报完);市场索引不传 `errors` ——
 * 那边是宽进,写错的当没写,不为几行说明文字丢掉整个插件。
 */
export function parseAbout(o: Record<string, unknown>, errors: string[] = []): PluginAbout {
  const out: PluginAbout = {}
  if (o.category !== undefined) {
    if (nonBlank(o.category)) out.category = o.category
    else errors.push('"category" 要一个非空字符串')
  }
  for (const k of ['features', 'setup'] as const) {
    const v = o[k]
    if (v === undefined) continue
    if (!Array.isArray(v) || !v.every(nonBlank)) errors.push(`"${k}" 要是字符串数组,一条一句`)
    else if (v.length) out[k] = v
  }
  return out
}

/** `needsUpdate`:清单要的插件 API 比这个 Selena 新。值是给人看的那句,先说它;`errors` 照旧是逐条的原文。 */
export type ManifestCheck = { ok: true; manifest: PluginManifest } | { ok: false; errors: string[]; needsUpdate?: string }

/**
 * 校验一份已经 JSON.parse 过的清单。**收集全部错误**而不是遇到第一个就返回 —— 设置页要一次说完,
 * 不能让人改一处、重装、再看见下一处。
 *
 * 清单要的插件 API 比 `apiVersion` 新时,那些认不出的能力 / 字段多半是新东西,直接摆出来只会让人以为包坏了 ——
 * 另给一句「需要更新 Selena」(`needsUpdate`)当主句。逐条的照样留着:下限写高了的作者靠它看见别处的错。
 */
export function validateManifest(raw: unknown, apiVersion: string = PLUGIN_API_VERSION): ManifestCheck {
  const errors: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: [`${MANIFEST_FILE} 不是一个 JSON 对象`] }
  const o = raw as Record<string, unknown>
  const str = (k: string): string | undefined => {
    const v = o[k]
    if (typeof v === 'string' && v.trim()) return v
    errors.push(`缺少字段 "${k}"(要一个非空字符串)`)
    return undefined
  }

  const id = str('id')
  if (id !== undefined && !ID_RE.test(id)) errors.push(`"id" 只能用小写字母、数字和 -,字母开头,2~40 个字符(现在是 ${JSON.stringify(id)})`)
  const name = str('name')
  const version = str('version')
  if (version !== undefined && !VERSION_RE.test(version)) errors.push(`"version" 要写成 x.y.z(现在是 ${JSON.stringify(version)})`)
  // `main` 可选(外观插件没有代码),但写了就得是非空字符串。
  let main: string | undefined
  if (o.main !== undefined) {
    if (typeof o.main === 'string' && o.main.trim()) main = o.main
    else errors.push('"main" 要一个非空字符串(外观插件不写这个字段)')
  }
  if (main !== undefined && !isSafeRelative(main)) errors.push(`"main" 必须是插件目录里的相对路径,不能以 / 开头、不能含 ..(现在是 ${JSON.stringify(main)})`)

  let description: string | undefined
  if (o.description !== undefined) {
    if (typeof o.description === 'string') description = o.description
    else errors.push('"description" 要是字符串')
  }
  const about = parseAbout(o, errors)

  let engines: { selena: string } | undefined
  const e = o.engines
  if (!e || typeof e !== 'object' || typeof (e as Record<string, unknown>).selena !== 'string') {
    errors.push('缺少 "engines.selena"(最低要哪一版插件 API,比如 "^0.1.0")')
  } else {
    const range = (e as { selena: string }).selena
    if (!parseFloor(range)) errors.push(`"engines.selena" 认不出:${JSON.stringify(range)}(支持 x.y.z / ^x.y.z / ~x.y.z / >=x.y.z / *)`)
    else engines = { selena: range }
  }

  let platforms: PluginPlatform[] | undefined
  if (o.platforms !== undefined) {
    if (!Array.isArray(o.platforms) || o.platforms.length === 0) errors.push('"platforms" 要是非空数组,或者干脆不写(= 全平台)')
    else {
      const bad = o.platforms.filter((p) => !(PLUGIN_PLATFORMS as readonly unknown[]).includes(p))
      if (bad.length) errors.push(`"platforms" 里有认不出的平台:${bad.map((b) => JSON.stringify(b)).join(', ')}(只认 ${PLUGIN_PLATFORMS.join(' / ')})`)
      else platforms = o.platforms as PluginPlatform[]
    }
  }

  let requires: string[] | undefined
  if (o.requires !== undefined) {
    if (!Array.isArray(o.requires) || o.requires.some((r) => typeof r !== 'string' || !ID_RE.test(r))) errors.push('"requires" 要是插件 id 的数组')
    else if (id !== undefined && o.requires.includes(id)) errors.push('"requires" 不能写自己')
    else requires = o.requires as string[]
  }

  let capabilities: PluginCapability[] = []
  if (o.capabilities !== undefined) {
    if (!Array.isArray(o.capabilities)) errors.push('"capabilities" 要是数组')
    else {
      const bad = o.capabilities.filter((c) => !(PLUGIN_CAPABILITIES as readonly unknown[]).includes(c))
      if (bad.length) errors.push(`"capabilities" 里有认不出的能力:${bad.map((b) => JSON.stringify(b)).join(', ')}`)
      else capabilities = [...new Set(o.capabilities as PluginCapability[])]
    }
  }

  let egress: PluginEgress[] = []
  if (o.egress !== undefined) {
    if (!Array.isArray(o.egress)) errors.push('"egress" 要是数组')
    else {
      o.egress.forEach((x, i) => {
        const r = x as Record<string, unknown> | null
        // §4.8:每条出口都必须说清楚何时发、为什么 —— 设置页原样列出,空着就是一条读不懂的域名。
        if (!r || typeof r !== 'object' || ['host', 'when', 'why'].some((k) => typeof r[k] !== 'string' || !(r[k] as string).trim())) {
          errors.push(`"egress[${i}]" 要有非空的 host / when / why 三个字段`)
        }
      })
      if (!errors.some((m) => m.startsWith('"egress['))) egress = pickEgress(o.egress)
    }
  }

  let externalSchemes: PluginExternalScheme[] | undefined
  if (o.externalSchemes !== undefined) {
    if (!Array.isArray(o.externalSchemes)) errors.push('"externalSchemes" 要是数组')
    else {
      const before = errors.length
      const seen = new Set<string>()
      o.externalSchemes.forEach((x, i) => {
        const r = x as Record<string, unknown> | null
        const scheme = r && typeof r === 'object' ? r.scheme : undefined
        if (!r || typeof r !== 'object' || typeof scheme !== 'string' || typeof r.why !== 'string' || !r.why.trim()) {
          errors.push(`"externalSchemes[${i}]" 要有非空的 scheme / why 两个字段`)
        } else if (externalSchemeProblem(scheme)) {
          errors.push(`"externalSchemes[${i}]":${externalSchemeProblem(scheme)}`)
        } else if (seen.has(scheme)) {
          errors.push(`"externalSchemes" 里 ${scheme} 写了两遍`)
        } else seen.add(scheme)
      })
      if (errors.length === before) externalSchemes = (o.externalSchemes as PluginExternalScheme[]).map(({ scheme, why }) => ({ scheme, why }))
    }
  }

  let mcpKey: string | undefined
  if (o.mcpKey !== undefined) {
    if (typeof o.mcpKey !== 'string' || !MCP_KEY_RE.test(o.mcpKey)) errors.push('"mcpKey" 只能用小写字母、数字和 _,字母开头(MCP 工具名里不能有 -)')
    else mcpKey = o.mcpKey
  }

  let agentModel: 'opus' | undefined
  if (o.agentModel !== undefined) {
    if (o.agentModel !== 'opus') errors.push('"agentModel" 只能是 "opus",或者不写(= 跟「插件」那一格)')
    else if (!capabilities.includes('agent.read') && !capabilities.includes('agent.session')) errors.push('写了 "agentModel" 就要在 "capabilities" 里声明 "agent.read" 或 "agent.session"')
    else agentModel = 'opus'
  }

  let webLogin: PluginWebLogin | undefined
  if (o.webLogin !== undefined) {
    const r = validateWebLogin(o.webLogin)
    if (typeof r === 'string') errors.push(r)
    else if (!capabilities.includes('web.login')) errors.push('写了 "webLogin" 就要在 "capabilities" 里声明 "web.login"')
    else webLogin = r
  } else if (capabilities.includes('web.login')) errors.push('声明了 "web.login" 却没写 "webLogin"(去哪登、取哪枚 cookie)')

  let skins: PluginSkinDecl[] | undefined
  if (o.skins !== undefined) skins = validateSkinDecls(o.skins, errors)
  if (main === undefined && o.main === undefined && o.skins === undefined) errors.push('缺少 "main"(插件入口);外观插件不写 main,但要写 "skins"')
  if (skins?.length && Array.isArray(o.capabilities) && !o.capabilities.includes('ui.skin')) {
    errors.push('写了 "skins" 就要在 "capabilities" 里声明 "ui.skin"(同意卡靠它告诉用户这个插件会改整个界面的外观)')
  }
  if (o.capabilities !== undefined && Array.isArray(o.capabilities) && o.capabilities.includes('ui.skin') && o.skins === undefined) {
    errors.push('声明了 "ui.skin" 却没写 "skins"')
  }
  if (main === undefined && o.main === undefined && Array.isArray(o.capabilities)) {
    const codeCaps = o.capabilities.filter((c) => c !== 'ui.skin')
    if (codeCaps.length) errors.push(`没有 "main" 的外观插件只能声明 "ui.skin"(${codeCaps.map((c) => JSON.stringify(c)).join(', ')} 都要靠代码调用)`)
  }

  if (errors.length || !id || !name || !version || !engines) {
    const needsUpdate = engines && engineProblem(engines.selena, apiVersion)
    return { ok: false, errors, ...(needsUpdate ? { needsUpdate } : {}) }
  }
  return {
    ok: true,
    manifest: {
      id,
      name,
      version,
      ...(description !== undefined ? { description } : {}),
      ...about,
      engines,
      ...(main !== undefined ? { main } : {}),
      ...(platforms ? { platforms } : {}),
      ...(requires ? { requires } : {}),
      capabilities,
      egress,
      ...(externalSchemes?.length ? { externalSchemes } : {}),
      ...(mcpKey ? { mcpKey } : {}),
      ...(agentModel ? { agentModel } : {}),
      ...(webLogin ? { webLogin } : {}),
      ...(skins?.length ? { skins } : {})
    }
  }
}

/** 对了回整理过的,不对回一句原因。 */
function validateWebLogin(raw: unknown): PluginWebLogin | string {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const { url, domain, cookie, why } = r
  if (typeof url !== 'string' || typeof domain !== 'string' || typeof cookie !== 'string' || typeof why !== 'string' || !why.trim()) {
    return '"webLogin" 要有非空的 url / domain / cookie / why 四个字段'
  }
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return `"webLogin.url" 不是一个网址:${JSON.stringify(url)}`
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return '"webLogin.url" 必须是 https'
  // 只有一段的(`com`)会放行整个顶级域。
  if (!local && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return `"webLogin.domain" 要写成 example.com 这样,小写、不带点开头(现在是 ${JSON.stringify(domain)})`
  if (!hostInDomain(u.hostname, domain)) return `"webLogin.url" 不在 "webLogin.domain"(${domain})里`
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(cookie)) return '"webLogin.cookie" 要是一枚 cookie 的名字'
  return { url: u.href, domain, cookie, why: why.trim() }
}

function isSafeRelative(p: string): boolean {
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return false
  return !p.split(/[\\/]/).includes('..')
}

/** §4.4:清单没给 `mcpKey` 时的缺省值。 */
export function defaultMcpKey(id: string): string {
  return `plugin_${id.replace(/-/g, '_')}`
}

// ── 最低版本 ────────────────────────────────────────────────────────────────────
// 不引 semver 包:它不在 dependencies 里(只是传递依赖),而且这里的读法和 npm 不一样(只取下限)。
// 预发布标签一律忽略(`0.1.0-beta` 当 0.1.0 比)—— 我们自己不发预发布版。

type Ver = [number, number, number]

function parseVer(s: string): Ver | null {
  const m = VERSION_RE.exec(s.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** `engines.selena` 写的最低版本;`*` = 不限;认不出 → null。 */
function parseFloor(s: string): Ver | '*' | null {
  const t = s.trim()
  if (t === '*') return '*'
  const m = /^(?:\^|~|>=|=)?\s*(.+)$/.exec(t)
  return m ? parseVer(m[1]) : null
}

function cmp(a: Ver, b: Ver): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

/** 比两个版本号(x.y.z,预发布标签忽略)。认不出的当最小。>0 = a 新。 */
export function compareVersions(a: string, b: string): number {
  const x = parseVer(a)
  const y = parseVer(b)
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0)
  return cmp(x, y)
}

/** 合法的插件 id / 版本号(市场索引的校验也用这两条,和清单同一套规矩)。 */
export const isPluginId = (s: string): boolean => ID_RE.test(s)
export const isPluginVersion = (s: string): boolean => VERSION_RE.test(s)

/**
 * 插件 API `version` 够不够新。`range` 是清单的 `engines.selena`,**只取下限**:`^0.1.4`、`~0.1.4`、`0.1.4`、`>=0.1.4`
 * 都是「0.1.4 或更新」,`*` 不限,认不出的返回 false。
 *
 * ⚠️ 和 npm 不一样,是故意的:插件发版时不可能知道将来哪一版会不兼容,声明的上限只能是猜的,而猜错的代价是没坏的插件
 * 全部停用。真不兼容由 Selena 这边拦,见 PLUGIN_API_VERSION。
 */
export function satisfiesRange(version: string, range: string): boolean {
  const v = parseVer(version)
  const floor = parseFloor(range)
  if (!v || !floor) return false
  return floor === '*' || cmp(v, floor) >= 0
}

/** `engines.selena` 的人话,接在「插件 API」后面。认不出的原样给。 */
export function apiNeedText(range: string): string {
  const floor = parseFloor(range)
  return floor === '*' ? '不限版本' : floor ? `${floor.join('.')} 或更新` : range
}

/** 这个 Selena 的插件 API 够不够它用:够 → null;不够 → 一句给人看的话。 */
export function engineProblem(range: string, apiVersion: string): string | null {
  if (satisfiesRange(apiVersion, range)) return null
  if (!parseFloor(range)) return `认不出它要的插件 API 版本 ${JSON.stringify(range)},多半要更新 Selena`
  return `需要更新 Selena(要插件 API ${apiNeedText(range)},这个 Selena 是 ${apiVersion})`
}

// ── 给渲染层的视图模型 ──────────────────────────────────────────────────────────

/** 插件从哪来(§4.1)。同一个 id 出现在多处时本地目录(dev)优先,其余用版本高的(main/plugins/plan.ts),没用上的那几份带 `shadowed`。 */
export type PluginSource = 'builtin' | 'installed' | 'dev'

/** 为什么没在跑。设置页照这个写原因,**不让插件默默消失**(§4.10)。 */
export type PluginProblemKind =
  | 'manifest' // 清单读不到 / 无效
  | 'engine' // 这个 Selena 太旧,够不到 engines.selena 写的最低版本
  | 'platform' // 不支持这个系统
  | 'requires' // 依赖缺失 / 没启用 / 没起来 / 成环
  | 'activate' // activate() 抛了 / 超时 / 入口文件不存在
  | 'host' // 插件宿主进程崩了

export interface PluginProblem {
  kind: PluginProblemKind
  message: string
  /** 原文(异常堆栈、stderr 尾巴、逐条清单错误)。照给,不藏。 */
  detail?: string
}

export type PluginState =
  | 'active' // activate() 成功返回
  | 'starting' // 宿主正在加载它
  | 'disabled' // 用户关着
  | 'failed' // 想启用但起不来,看 problem

export interface PluginInfo {
  /** 清单无效时是目录名。 */
  id: string
  name: string
  version: string
  description?: string
  source: PluginSource
  dir: string
  enabled: boolean
  state: PluginState
  problem?: PluginProblem
  /**
   * 同一个 id 有另一份在用,这一份不加载(`state` 总是 disabled)。`next` = 在用的那份拿掉之后换成它。
   * 它自己在这台也跑不了的话,原因在 `problem`。
   */
  shadowed?: { next: boolean }
  /** 清单无效时没有。 */
  manifest?: PluginManifest
  /** 谁 `requires` 了我(关掉我时点名会连带停掉谁)。 */
  dependents: string[]
  /** 内置的只能关、不能卸。 */
  removable: boolean
  /**
   * 它此刻实际贡献给核心的东西(§4.10 详情页公示):注入秘书提示的**原文**、会话工具及读写分类。
   * 只有在跑的插件才有;主进程按桥里的现状填。
   */
  contributions?: PluginContributions
}

export interface PluginContributions {
  prompt: Array<{ slot: 'tasks' | 'inbox' | 'sources'; lines: string[]; whenTool?: string; unlessTool?: string }>
  tools: Array<{ name: string; class: 'read' | 'write' | 'local'; butler: boolean }>
  /** 收紧型策略(`bash.policy` / `askpass.provider`)。`when` 是匹配条件的人话。 */
  policy?: {
    redlines: Array<{ id: string; when: string; text: string }>
    notes: Array<{ id: string; when: string; text: string }>
    askpass: Array<{ id: string; when: string; env: string; kind: 'sudo' | 'ssh-password' | 'passphrase' | 'mfa' }>
  }
}

export type PluginHostState =
  | 'idle' // 没有任何启用的插件,宿主进程没起
  | 'running'
  | 'restarting'
  | 'stopped' // 连续崩溃后停止自动重启,等人点
  | 'safe-mode' // SELENA_NO_PLUGINS=1:整个插件系统不加载

export interface PluginHostInfo {
  state: PluginHostState
  pid?: number
  /** 这一段里自动重启了几次(手动重启清零)。 */
  crashes: number
  lastExit?: { code: number | null; at: number; stderrTail: string }
}

/**
 * 秘书简报那排快捷按钮里属于插件的一颗(能力 `ui.actions`,插件那边是 `ctx.actions.chips`)。
 * `key` = `<插件 id>/<chip id>`,渲染层拿它当 chip id 记使用次数。
 */
export interface PluginChipView {
  key: string
  plugin: string
  label: string
  busyLabel?: string
  /** 插件建议钉在第几格(1 起)。只是建议,生效的钉位只看 `ButlerSnapshot.chipPins`(用户在设置里点的)。 */
  suggestSlot?: number
}

/**
 * 插件声明的一枚**图章**(插件那边是 `ctx.tasks.mirrorTags.stamps`,要 `tasks.write`):镜像待办上带着 `tag`
 * 这枚标签时,界面不画 `#tag`,画核心那枚固定的小图章,悬停 / 详情里说 `label`。
 * 只认此刻在跑的插件交的(停了就没了,那枚标签退回成普通标签)。
 */
export interface TagStampView {
  tag: string
  label: string
  hint?: string
  plugin: string
}

/** 点了插件 chip 的回执:要么一行字,要么「改成替你问秘书这句」。 */
export interface PluginChipRun {
  message?: string
  ask?: string
}

export interface PluginsSnapshot {
  apiVersion: string
  plugins: PluginInfo[]
  host: PluginHostInfo
}

/** 安装前给同意卡看的东西(§4.10:升级时只列新增的能力和出口)。 */
export interface PluginInstallPreview {
  token: string
  kind: 'install' | 'upgrade' | 'reinstall' | 'dev'
  manifest: PluginManifest
  /** 来源路径(目录或 .tgz)。 */
  from: string
  /** 升级 / 重装时已装的那份版本。 */
  previousVersion?: string
  /** 升级时新增的能力 / 出口;全新安装时 = 全部。 */
  addedCapabilities: PluginCapability[]
  addedEgress: PluginEgress[]
  /** 升级时新增的外部协议;全新安装时 = 全部。 */
  addedSchemes: PluginExternalScheme[]
  /** 装上之后仍然起不来的原因(版本 / 平台不符),同意卡上照写,不拦安装。 */
  warnings: string[]
}

export type PluginPickResult =
  | { kind: 'canceled' }
  | { kind: 'error'; message: string; detail?: string }
  | { kind: 'preview'; preview: PluginInstallPreview }
