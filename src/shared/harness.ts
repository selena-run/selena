// ─────────────────────────────────────────────────────────────────────────────
// Harness = 一台「执行面」的描述记录 —— 控制面(main)持有权威,renderer/手机只认 `id`。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是 设计文档 §3 定义的**数据模型**,刻意放在 shared:renderer 侧的
// harness 选择器、手机端的目标选择,拿到的都是这些**纯值**(可 clone、过 contextBridge),
// 永远不碰 main 里的 driver 实例。
//
// 三轴模型(§设计文档 §1,设计文档 §2 之后修订):
//  · 运行时轴 `runtime` —— 哪个引擎/agent 程序(主轴,每种要写一个 HarnessDriver)。
//  · 位置轴   `location` —— 就地(main 进程内)还是远程(colima/别的机器上的执行节点)。
//  · 账号轴   `layer.accountId` —— 烧谁的额度(引用 `shared/account.ts` 的 `Account`,换账号
//    不换引擎)。
//
// ⚠️ 「deepseek harness」在**运行时轴**,不是「Claude Code 接 deepseek 模型」(那是账号轴)。
//    这两个概念别混。
//
// ⚠️ 曾经这第三轴叫「后端轴 backend」,而 `HarnessTransport`(下面那个类型)的 JSDoc 也用过
//    这个词描述 ssh/colima 隧道 —— 那其实是**位置轴的实现细节**,和「烧谁的额度」不是一回事。
//    `Harness.backend`(旧的 legacy 字段)也占着这个词。设计文档 §1 把这两处
//    命名污染一起清掉了:`backend` 字段删了,账号轴现在叫 `accountId`,`HarnessTransport` 的
//    JSDoc 也改了口径(见下)。

import type { ModelConfig } from './model-config'
import { coerceCompactWindow } from './model-config'
import type { PermissionRules } from './perm-rules'
import { coercePermRules, unionPermRules } from './perm-rules'
import { engineLabel, isHarnessRuntime } from './engines'

// 运行时轴 —— 定义在叶子 engine-types.ts(留在这里 engines.ts 一 import 就成环)。
export type { HarnessRuntime } from './engine-types'
import type { HarnessRuntime } from './engine-types'

/** 位置轴:就地(main 进程)还是远程(执行节点)。 */
export type HarnessLocation = 'local' | 'remote'

/**
 * **位置轴的实现细节**:怎么**够得到**这台执行节点(`location: 'remote'` 才有意义)。
 * 曾经这里写的是「后端轴」—— 那是命名污染,见文件头那段 ⚠️:这一项描述的是 ssh/colima 隧道,
 * 和「烧谁的额度」(真正的账号轴,见 `HarnessLayer.accountId`)是两回事。
 *
 * 这一项取代了原来那个 `endpoint?: string`。原因很实在:一台 colima 引擎要同时说清
 * **profile**(决定 lima 的 ssh.config 路径和 ssh host 名)和 **localPort**(隧道在宿主这边的
 * 落点)。两台引擎共用一个本地端口是致命的 —— `ExitOnForwardFailure=yes` 让第二条 ssh 立刻退,
 * 而 health 探针打 `127.0.0.1:8790` 走的是**第一台**的隧道并返回 200,于是「明明连的是 B,
 * 干的活全在 A 上」(§3.5)。一个 `endpoint` 字符串塞不下这两样,塞进去就得靠约定解析。
 */
export type HarnessTransport =
  | {
      kind: 'colima'
      /** colima profile 名。`'default'` ⇒ lima 实例叫 `colima`、ssh host 叫 `lima-colima`。 */
      profile: string
      /** 隧道在**宿主**这一侧监听的端口。每台 VM 必须唯一;同一台 VM 上的几条引擎记录共用同一个。 */
      localPort: number
    }
  | {
      kind: 'ssh'
      /** ssh 目标(`~/.ssh/config` 里的 Host,或 `user@host`)。 */
      host: string
      /** 隧道在**宿主**这一侧监听的端口。每台机器必须唯一(同上)。 */
      localPort: number
      /** 可选:显式 `-F` 的 ssh 配置文件路径。缺席 = 用用户默认的 `~/.ssh/config`。 */
      sshConfig?: string
    }

/**
 * 这条记录跑在**哪台机器**上 —— 一个可比较的键。本机(没有 transport)回 null。
 *
 * 一台 VM 上可以有几条引擎记录(Claude Code 一条、Codex 一条),它们共用同一条 ssh 隧道、同一个节点进程、
 * 同一块盘。所以「是不是同一台机器」一律用它比,**不能拿 `harness.id` 比** —— id 说的是「哪个引擎在哪台机器」。
 * 按记录算的(账号、宿主执行开关、「本次运行始终允许」)照旧用 id。
 */
export function vmKeyOf(h: Pick<Harness, 'transport'> | undefined | null): string | null {
  const t = h?.transport
  if (!t) return null
  return t.kind === 'colima' ? `colima:${t.profile}` : `ssh:${t.host}`
}

/** 两条记录是不是在同一台**远程**机器上(两条本机记录不算:本机没有隧道可共用)。 */
export function sameVm(a: Pick<Harness, 'transport'> | undefined | null, b: Pick<Harness, 'transport'> | undefined | null): boolean {
  const k = vmKeyOf(a)
  return k !== null && k === vmKeyOf(b)
}

/**
 * VM **内**执行节点监听的端口(隧道另一头)。放在 shared 而不是 `colima-node.ts` 的原因只有一个:
 * 端口校验要用它,而校验发生在 store 层。
 *
 * ⛔ **`transport.localPort` 绝不能等于它。** 这不是洁癖,是 lima 的一条硬机制:VM 内监听的端口
 * 会被 lima 的 ssh mux master **自动转发到宿主的同名端口**。于是只要有**任何一台** colima 节点
 * 在跑,mac 的 8790 就已经被占住,而且占着它的那个 ssh **不是** Selena 起的(自愈不会碰它)。
 * 症状极具迷惑性:`/health` 有应答、`cwdRoot` 一模一样,只是 `instanceId` 对不上 ——
 * 「明明连的是 B,活全在 A 上」。见 `isReservedLocalPort`。
 */
export const HARNESS_VM_PORT = 8790

/**
 * 新引擎的本地端口从哪儿起。**刻意选在 60000+ 的高位区**:
 *  · 避开 lima 的自动转发(VM 内那些服务都在常规端口上);
 *  · 避开 Docker / 各种 dev server 爱占的 8xxx、3xxx;
 *  · 高于 macOS 的临时端口起点(49152)也无妨 —— 隧道是**显式 bind**,内核不会把已 bind 的口
 *    再分给临时连接;真撞上了 `startNode` 会自动往上挪(见 `pickFreeLocalPort`)。
 *
 * ⚠️ 历史:这里曾经是 `8790`,和 `HARNESS_VM_PORT` 一模一样 —— 种子引擎出厂就带着一个
 *    **配了就一定坏**的端口。单机单 VM 时看不出来(它自己的隧道占着 8790,指向的还是同一个
 *    节点);加第二台 colima 之后必炸。
 */
export const DEFAULT_HARNESS_LOCAL_PORT = 60790

/** 这个本地端口是不是「配了就一定坏」的那个(理由见 `HARNESS_VM_PORT`)。 */
export function isReservedLocalPort(port: number): boolean {
  return port === HARNESS_VM_PORT
}

/**
 * 这台引擎上的 git 怎么认证(§3.3)。
 *
 * `'agent'` 是主推:ssh 隧道加 `-A`,把宿主的 ssh-agent 转发进去。实测四条链全通(agent 进得去 /
 * VM 够得到内网代码托管 / 真做过一次认证)。三条要写进 UI 的约束:
 *  · agent **只转发 agent 里已经有的 key** —— Selena 替不了用户 `ssh-add`(要 passphrase),但能检测
 *    (`ssh-add -l` 空就在引擎卡上直说)。
 *  · `~/.ssh/config` 的 per-host 配置**不跟着转发** ⇒ 需要时用 `sshConfigLines` 补算法兼容行。
 *    **不放 `IdentityFile`**:那头没有那个文件。
 *  · 安全含义:VM 里能读那个 socket 的进程都能**用你的 key 代签**(读不出私钥,但能 push)。
 *
 * ⛔ 永不做:把私钥文件推进 VM;把 git token 写进 VM 磁盘(只经 env + 一次性 credential.helper)。
 */
export interface HarnessGitCreds {
  /** `'agent'` = 转发 ssh-agent;`'token'` = HTTPS token(只走 env);`'none'` = 不做任何事(默认)。 */
  mode: 'agent' | 'token' | 'none'
  /** `mode:'token'` 时的用户名(HTTPS basic 那一格,多数服务端随便填)。 */
  username?: string
  /** 追加进那头 `~/.ssh/config` 的行(算法兼容用,如 `PubkeyAcceptedAlgorithms +ssh-rsa`)。 */
  sshConfigLines?: string[]
}

/**
 * 建一台 VM 的规格。单位:核 / GiB / GiB。
 *
 * ⚠️ 住在这儿(数据模型层)而不是 `shared/api/harness.ts`,是因为 2026-08-25 之后它**同时是
 * 磁盘上的一格**(`Harness.vmSpec`)和那条 IPC 的载荷 —— 两个名字/两份定义的下场是某天
 * 「设置页存下的形状」和「建 VM 收的形状」差一个字段。`shared/api/harness.ts` 原样 re-export 它。
 */
export interface ProvisionVmSpec {
  cpu: number
  memory: number
  disk: number
}

/**
 * VM 参数表单的默认值,**记录里没有 `vmSpec` 时用它**。磁盘 60 而不是 colima 自己的 30:
 * 30G 装完镜像 + 一个中型仓库就见底了(§3.4)。
 *
 * 和区间常量一起住在 shared,因为设置页(renderer)要拿它当表单初值 —— renderer 碰不到
 * `main/harness/colima-provision.ts`(那个文件 import 了 `node:child_process`)。
 * 那边原样 re-export,main 侧的 import 路径不用改。
 */
export const DEFAULT_PROVISION_VM: ProvisionVmSpec = { cpu: 4, memory: 8, disk: 60 }

/**
 * VM 规格的合法区间,**全仓库唯一一份**。
 *
 * 为什么非要共用:这里的「磁盘上的垃圾值静默丢掉」和 `colima-provision.ts:coerceVmSpec` 的
 * 「越界回一句人话」是同一条边界的两种表达。两边各写一遍字面数字,迟早出现「设置页存得下、
 * 真去建 VM 时被拒」这种自相矛盾 —— 而它表现成一句莫名其妙的错误,人根本不知道该改哪格。
 */
export const HARNESS_VM_SPEC_RANGE = {
  cpu: { min: 1, max: 16 },
  memory: { min: 1, max: 64 },
  disk: { min: 20, max: 500 }
} as const

/**
 * VM 规格的严格兜底:**三格都得是区间内的整数,否则整条丢掉**(返回 undefined)。
 *
 * 和 main 那个 `coerceVmSpec` 的分工:那个是**表单入口**,缺席/垃圾回落到默认值、越界回人话
 * 字符串(人正在填,得告诉他填错哪格);这个是**磁盘与 patch 入口**,没有人在看着,一条
 * 半残的规格留着只会在下次 `colima start` 时炸,所以丢掉 = 回落默认值。
 */
export function coerceVmSpecStrict(raw: unknown): ProvisionVmSpec | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const out: Record<string, number> = {}
  for (const [k, { min, max }] of Object.entries(HARNESS_VM_SPEC_RANGE)) {
    const v = o[k]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return undefined
    out[k] = v
  }
  return out as unknown as ProvisionVmSpec
}

/**
 * 一台引擎的**节点层**覆盖(设计文档 §6.5.6 的 `LayerSettings`,今天先落这三样)。
 * 每个字段缺席 = 这一项跟随全局层({@link ModelConfig})。
 *
 * ⚠️ 取代了原来的 `ModelOverride`:`baseUrl`/`models` 那两格**不在这里** —— 账号是被引用的独立
 * 实体(`accountId` 换成哪个账号,模型名跟着账号的命名空间走,§3.2b),不再是"这台引擎自己填一个
 * 服务地址 + 模型名"那种直接覆盖。
 */
export interface HarnessLayer {
  /** 引用一个 Account。缺席 = 跟随「本机节点 → 全局默认」链(§2.3)。 */
  accountId?: string
  /** 替换语义,同全局层。 */
  compactWindow?: number
  /** ⊕ 并集语义(§6.5.2):这一层的 allow/deny 都并进全局那副,deny 压 allow。 */
  permissions?: PermissionRules
  /**
   * ∩ 交集语义(§6.5.3):`serverId → true|false`,缺席 = 跟随上层。**今天只有项目层真的写
   * 这个字段**(工具条项目药丸,§6.6③)——节点层的编辑器还没做,全局层走的是 `mcp.json`
   * 里那个更早的 per-server `enabled`(还没并进这条链)。留在这个共享形状里是为了以后节点层
   * 真开编辑器时不用再改一次类型。
   */
  mcp?: Record<string, boolean>
  /**
   * 技能白名单——`skillName → true|false`,缺席 = 默认启用。**只有项目层**(工具条项目药丸)
   * ——跟 `mcp` 不一样的是**没有会话层**:SDK 的 `Query` 没有 `setMcpServers`/`toggleMcpServer`
   * 那种控制协议方法给 `skills`,`Options.skills` 只是建会话那一刻的一次性快照,中途改了要
   * 下一次新开的会话才生效,索性就不建一个"点了看着像立刻生效、其实要等下一次开新对话"的
   * 会话层 UI(那种落差比没有这层控件更容易误导人)。全局层同理没有"关掉某一个技能"这种
   * per-skill 开关——`skillsEnabled`(mcp.ts)是整批用户技能的总开关,不是逐个技能的。
   */
  skills?: Record<string, boolean>
}

/**
 * 磁盘/IPC 来的节点层覆盖兜底。**只保留真的出现过的键**(同 `ModelOverride` 曾经的教训):
 * 空对象和 `undefined` 都返回 `undefined`,免得一个空覆盖让编辑卡显示"这台单独配"而实际
 * 生效值和全局一模一样。
 */
export function coerceHarnessLayer(raw: unknown): HarnessLayer | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const out: HarnessLayer = {}
  if (typeof o['accountId'] === 'string' && o['accountId'].trim()) out.accountId = o['accountId'].trim().slice(0, 64)
  if (o['compactWindow'] !== undefined) out.compactWindow = coerceCompactWindow(o['compactWindow'])
  if (o['permissions'] !== undefined) out.permissions = coercePermRules(o['permissions'])
  if (o['mcp'] && typeof o['mcp'] === 'object') {
    const mcp: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(o['mcp'] as Record<string, unknown>)) if (typeof v === 'boolean') mcp[k] = v
    if (Object.keys(mcp).length > 0) out.mcp = mcp
  }
  if (o['skills'] && typeof o['skills'] === 'object') {
    const skills: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(o['skills'] as Record<string, unknown>)) if (typeof v === 'boolean') skills[k] = v
    if (Object.keys(skills).length > 0) out.skills = skills
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 一个技能在**项目层**是开是关——跟 `resolveProjectMcp`(shared/mcp.ts)同一个形状,缺席就是
 * 默认启用(`sessionSkills()` 今天无条件 `'all'` 的既有语义,项目层只做"排除"不做"新增")。
 */
export function resolveProjectSkill(name: string, projectLayer: { skills?: Record<string, boolean> } | undefined): boolean {
  return projectLayer?.skills?.[name] ?? true
}

/**
 * 全局层 ← 一台引擎的节点层,合出**这台引擎实际生效**的那份(§6.5.6 的三种合并语义,这里只有
 * 「替换」和「并集」两种 —— MCP 的「交集」不在这个类型里,§2.3 明确排除了模型名/服务地址走
 * 这条并集路径:accountId 只能替换,不存在"两个账号的并集")。
 *
 * 设置页必须显示这个结果,不能只显示节点层填的那几格 —— 不显示的话,「我改了全局怎么没生效」
 * 是必然会来的一条报障。
 */
export function mergeNodeLayer(base: ModelConfig, layer?: HarnessLayer): ModelConfig {
  if (!layer) return { ...base }
  return {
    accountId: layer.accountId ?? base.accountId,
    compactWindow: layer.compactWindow ?? base.compactWindow,
    permissions: layer.permissions ? unionPermRules(base.permissions, layer.permissions) : base.permissions,
    // 灰字暂停线只有全局一份(节点层没有这一格),原样透传。
    suggestPauseAt: base.suggestPauseAt,
    // 同上,只有全局一份。
    crossAccountResume: base.crossAccountResume
  }
}

/**
 * 一台 harness 的完整描述。**加一台 harness = 加一条这样的记录**(§5.1 #6 数据驱动)——
 * 项目绑定、手机目标选择都 key 在这条记录上,而不是写死 `'local'`。
 *
 * B1 之后这些记录**住在磁盘上**(`main/harness-store.ts` → `userData/harnesses.json`),
 * 不再是源码里的常量数组。所以这里的每个可选字段都要能承受「磁盘上没有 / 是垃圾」——
 * 入口一律过 `coerceHarness()`。
 */
export interface Harness {
  /** 稳定 id。控制面用它做会话键前缀(`<id>:<tabId>`)、项目绑定、机密分桶。见 HARNESS_ID_RE。 */
  id: string
  /** 展示名(给人看的)。 */
  name: string
  /** 运行时轴:哪个引擎。 */
  runtime: HarnessRuntime
  /** 位置轴:就地还是远程。 */
  location: HarnessLocation
  /**
   * 内建记录:**不可删、身份(id/runtime/location)不可改**。今天只有本机那一条。
   *
   * 注意它**不是**「不可配置」:名字、模型覆盖照样能改。也**没有** enabled 开关 ——
   * 「临时禁用一台引擎」会在每个选择器和每条 fail-safe 路径上多一个分支,而它想解决的
   * 「我不想再往本机放新项目」由 `isDefault` 指向别处就够了(§8 拍板 A)。
   */
  builtin?: boolean
  /** 新项目默认落在哪台引擎上。整张表**至多一条**为 true(store 维护这条不变式)。 */
  isDefault?: boolean
  /** 怎么够得到它(`location:'remote'` 必填,`'local'` 恒缺席)。 */
  transport?: HarnessTransport
  /** 这台引擎的节点层覆盖(账号 / 压缩窗口 / 放行名单)。缺席 = 完全跟随全局层(§2.3)。 */
  layer?: HarnessLayer
  /** 这台引擎上 git 怎么认证。缺席 = `mode:'none'`。 */
  git?: HarnessGitCreds
  /**
   * 这台引擎可不可以**反过来请这台 mac 跑命令**(宿主执行通道,设计文档)。
   * **缺席/false = 关**,一台一台地开。
   *
   * 为什么是 harness 记录上的一格、而不是 caps 里的静态声明:`COLIMA_NODE_CAPS` 描述的是
   * 「这种执行节点在协议上支持什么」,所有 colima 引擎共用一份;而"我信不信任这一台到愿意
   * 让它往我桌面上打命令"是**逐台**的决定。registry 在建 driver 时把这一格合进 caps。
   *
   * ⚠️ 开了它,沙箱隔离对这台引擎的收益就归零了 —— 剩下的保护只有红线拦截和每次都弹的权限卡。
   */
  hostExec?: boolean
  /**
   * 建这台 VM 时用的规格(colima 向导第 ② 步那三格)。**缺席 = 用 `DEFAULT_PROVISION_VM`**。
   *
   * 为什么存在记录上、而不是留在向导组件的 `useState` 里:那三格填的是**这一台**引擎的
   * 物理规格(「这台给 8 核 32G」),不是一次性的操作参数 —— 卡一收起、设置弹窗一关,
   * state 就没了,下次打开又是 4/8/60。而 `colima start` 对已存在的 profile 是「改参数要先
   * stop」,所以人真正的用法是「照着上次填的再跑一遍」,那份上次填的必须留下来。
   *
   * 刻意**不**塞进 `transport`:patch 里 transport 是整块替换的(见 `HarnessPatch.transport`),
   * 改一次端口就会把规格连带抹掉 —— 而且是静默的。
   */
  vmSpec?: ProvisionVmSpec
}

/**
 * 改一台引擎时**能改的字段**(`main/harness-store.ts:updateHarness` 的入参,也是
 * `harness:update` 这条 IPC 的载荷)。
 *
 * **身份三件套(id / runtime / location)刻意不在里面**,内建与否都一样:id 是项目绑定、
 * 会话键前缀和机密分桶的键;location 决定「这个项目的 dir 是本机路径还是节点路径」。
 * 就地改一下,一堆本机绝对路径就被当成远端字符串放过去了(或者反过来去 stat 一个 VM 里的
 * 路径)。要换这些 → 删了重建。
 *
 * `null` 和缺席是**两回事**:缺席 = 这一项不动;`null` = 清掉它(回到跟随全局 / 不配)。
 *
 * ⚠️ 住在 shared 而不是 store 里,是为了让 IPC 两头共用**同一个**形状:renderer 侧
 *    `window.api.harness.update()` 的参数类型就是它。抄一份到 `shared/api/` 的下场是
 *    某天两边差一个字段,而症状是「设置页改了那格,盘上没变」——静默的。
 */
export interface HarnessPatch {
  name?: string
  isDefault?: boolean
  transport?: HarnessTransport
  layer?: HarnessLayer | null
  git?: HarnessGitCreds | null
  /** 宿主执行通道开关。缺席 = 不动;显式 false = 关掉。见 `Harness.hostExec`。 */
  hostExec?: boolean
  /** 这台 VM 的规格。缺席 = 不动;`null` = 清掉(回落默认值)。见 `Harness.vmSpec`。 */
  vmSpec?: ProvisionVmSpec | null
}

/**
 * 默认 harness 的 id = **今天的行为**,是整套抽象的安全网:
 * 任何没显式指定 harness 的地方都落到它身上,行为和抽象之前逐字节等价。
 */
export const LOCAL_CLAUDE_HARNESS_ID = 'local'

/**
 * 「登录挂了」这件事该把人往**哪台机器**送 —— `auth-required` 那条事件的唯一判据
 * (见 `shared/agent-events.ts` 里那一格的 `harnessId`)。
 *
 * `'this-mac'` ⇒ 弹应用内那个登录终端(它跑的是这台 mac 上的 `claude auth login`);
 * `'engine'`   ⇒ **别弹**,只指路到「设置 → 连接 → 节点 → 打开向导 → 第 ④ 步『VM 里登录 Claude』」。
 *
 * ⚠️ 为什么值得写成一个函数而不是就地一句 `if`:这条判据错了的表现是**人怎么做都修不好**
 * (2026-09-03 用户实测)——VM 里没登录时弹 mac 的登录框,登上了 VM 里的会话照旧失败;而
 * 当前项目在 VM 上时那个框连启动都启动不了。判据只有一句,但它必须只有一份、并且被钉住。
 *
 * ⓘ 缺席 = 本机:老版本主进程(以及本机 driver / 秘书那条路)发出来的事件压根没有这一格。
 */
export function authLoginTarget(harnessId?: string): 'this-mac' | 'engine' {
  return !harnessId || harnessId === LOCAL_CLAUDE_HARNESS_ID ? 'this-mac' : 'engine'
}

/**
 * 合法 harness id。**刻意不含 `:`** —— `main/model-config.ts:secretKey()` 用 `:` 当
 * `<harnessId>:<机密名>` 的分隔符,id 里带一个就能读到/写坏隔壁引擎的令牌桶。
 * 长度封顶 64:它会进文件名、进会话键前缀。
 */
export const HARNESS_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** 展示名封顶(纯 UI 保护,防一行把设置页撑爆)。 */
export const MAX_HARNESS_NAME_LEN = 60

/** id 合法吗(创建引擎时校验,磁盘 coerce 时也走它)。 */
export function isValidHarnessId(id: unknown): id is string {
  return typeof id === 'string' && HARNESS_ID_RE.test(id)
}

function coerceTransport(raw: unknown): HarnessTransport | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const port =
    typeof o['localPort'] === 'number' && Number.isInteger(o['localPort']) && o['localPort'] > 0 && o['localPort'] < 65536
      ? o['localPort']
      : DEFAULT_HARNESS_LOCAL_PORT
  if (o['kind'] === 'ssh') {
    const host = typeof o['host'] === 'string' ? o['host'].trim() : ''
    if (!host) return undefined // 没有 host 的 ssh transport 是废的,别留一条连不上的记录
    const t: HarnessTransport = { kind: 'ssh', host, localPort: port }
    if (typeof o['sshConfig'] === 'string' && o['sshConfig'].trim()) t.sshConfig = o['sshConfig'].trim()
    return t
  }
  // 默认按 colima 认(它是今天唯一真实存在的远程承载)。profile 缺失 → 'default'。
  const profile = typeof o['profile'] === 'string' && o['profile'].trim() ? o['profile'].trim() : 'default'
  return { kind: 'colima', profile, localPort: port }
}

function coerceGit(raw: unknown): HarnessGitCreds | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const mode = o['mode'] === 'agent' || o['mode'] === 'token' ? o['mode'] : 'none'
  if (mode === 'none' && !o['sshConfigLines']) return undefined // 等价于缺席,别存噪声
  const g: HarnessGitCreds = { mode }
  if (typeof o['username'] === 'string' && o['username'].trim()) g.username = o['username'].trim().slice(0, 120)
  if (Array.isArray(o['sshConfigLines'])) {
    const lines = o['sshConfigLines']
      .filter((l): l is string => typeof l === 'string')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.includes('\n'))
      .slice(0, 20)
    if (lines.length > 0) g.sshConfigLines = lines
  }
  return g
}

/**
 * 一条记录的兜底。**返回 undefined = 这一行整条丢掉**(store 会跳过它)。
 *
 * 为什么单条这一层放 shared、整份文件那一层(`coerceHarnessStore`)放 main:这一层是纯的、
 * 不碰 electron,所以 B3 的 IPC 入参校验能直接复用它 —— 「从磁盘读一条」和「从渲染层收一条」
 * 是同一件事,不该有两套口径。整份文件那一层要管 builtin/isDefault 这些**跨行不变式**,
 * 那是 store 的职责。
 *
 * 丢整行而不是修修补补的边界:id 非法、name 空、runtime 不认、remote 却没有可用 transport。
 * 这四样缺一个,这条记录就不能用来建 driver,留着只会让它在某个选择器里排出来然后一点就炸。
 */
export function coerceHarness(raw: unknown): Harness | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  if (!isValidHarnessId(o['id'])) return undefined
  // 白名单读描述表:原来这里手写 `=== 'claude-code' || === 'deepseek'`,新 runtime 的记录会被整条丢掉。
  if (!isHarnessRuntime(o['runtime'])) return undefined
  const runtime: HarnessRuntime = o['runtime']
  const location: HarnessLocation = o['location'] === 'remote' ? 'remote' : 'local'
  const name = (typeof o['name'] === 'string' ? o['name'].trim() : '').slice(0, MAX_HARNESS_NAME_LEN)
  if (!name) return undefined
  const h: Harness = { id: o['id'], name, runtime, location }
  if (o['builtin'] === true) h.builtin = true
  if (o['isDefault'] === true) h.isDefault = true
  if (location === 'remote') {
    const t = coerceTransport(o['transport'])
    if (!t) return undefined // 远程却够不到 = 废记录
    h.transport = t
  }
  const layer = coerceHarnessLayer(o['layer'])
  if (layer) h.layer = layer
  const git = coerceGit(o['git'])
  if (git) h.git = git
  // 只认字面 true(fail-closed):盘上是 `"yes"`/`1`/缺席,一律当关着。这一格开着的含义是
  // 「这台引擎可以往我桌面上打命令」—— 它不该被一个宽松的真值判断打开。
  // `location:'local'` 恒不带这一格,理由见 `Harness.hostExec` 的注释。
  if (o['hostExec'] === true && location === 'remote') h.hostExec = true
  // 只有远程引擎才有「一台 VM」可言(本机那条没有 colima profile)。盘上是半残的规格 → 丢掉,
  // 表单会回落到 DEFAULT_PROVISION_VM,而不是把一个越界值带到 `colima start` 那儿去炸。
  if (location === 'remote') {
    const vm = coerceVmSpecStrict(o['vmSpec'])
    if (vm) h.vmSpec = vm
  }
  return h
}

/**
 * 一台引擎的运行时轴 + 位置轴,凑成一行给人看的字(「Claude Code · 远程(colima:default · 本地端口 8790)」)。
 *
 * ⚠️ 放在 shared 是因为**两处界面都要说这同一句**:设置页的引擎清单,和工具条最左那颗引擎药丸
 * (`renderer/project-engine.tsx`)。抄两份的下场是同一台引擎在两处读起来像两台机器 —— 而这一行
 * 恰恰是人判断「我这句话会跑在哪」的唯一依据。
 *
 * 端口必须显示出来:两台引擎撞同一个本地端口时,症状是「连的是 B、活全在 A 上」(§3.5),
 * 而这一行是唯一能一眼看出来的地方。远程那半从 `transport` 读(B1 之前读的是已删的 `endpoint`)。
 */
export function harnessWhere(h: Harness): string {
  const rt = engineLabel(h.runtime)
  if (h.location === 'local') return `${rt} · 就地(本机进程)`
  const t = h.transport
  const via =
    t?.kind === 'colima'
      ? `colima:${t.profile} · 本地端口 ${t.localPort}`
      : t?.kind === 'ssh'
        ? `ssh:${t.host} · 本地端口 ${t.localPort}`
        : '执行节点'
  return `${rt} · 远程(${via})`
}

/**
 * 能力矩阵 —— **UI 从第一天就按它降级**(§5.1 #3)。
 *
 * 每种引擎声明自己支持哪些「控制面能力」,UI 据此决定显不显示某个按钮/面板。哪怕现在只有
 * Claude Code(全绿、没有一样要藏),也**不许**在 renderer 里写死「总是显示 回退/改写/思考面板」——
 * 第二个引擎接进来时,那种硬编码就是「它明明不支持 rewind,界面上却有个点了报错的按钮」。
 *
 * ⚠️ 这和 `Capabilities`(agent.ts 的 `capabilitiesSnapshot()`,来自 SDK init 的
 *    tools/skills/agents/mcp_servers/slash_commands)是**两回事**:那个说「这个活着的会话能调哪些工具」,
 *    这个说「Selena 的 UI 能对这种引擎提供哪些控制操作」。别混。
 */
export interface HarnessCaps {
  /** 能 resume 一个历史会话(Claude-Code 特有)。 */
  resume: boolean
  /** 能把对话 fork 成新分支。 */
  fork: boolean
  /**
   * 能把项目文件回退到某个检查点(S6)。
   *
   * ⚠️ 同 `terminal` / `run` 那条语义:问的是**界面上这个操作给不给用户**,不是"还原文件那段
   * 代码跑在哪台机器上"。远程引擎从 2026-08-27 起是 true(设计文档 §3.3):活标签走 ws 上的
   * `rewind` 控制消息,历史标签走节点的 `sessions.rewind` RPC,两条都在 VM 里调 `q.rewindFiles`
   * —— 因为要还原的文件和那份 jsonl 都在那儿。
   */
  rewind: boolean
  /** 能实时换模型。 */
  setModel: boolean
  /** 能实时换 reasoning effort / ultracode。 */
  setEffort: boolean
  /** 能实时换权限模式。 */
  setMode: boolean
  /** 会流式吐思考 token(思考面板)。 */
  thinking: boolean
  /**
   * 支持**逐工具审批**(§3 不变式:权限管线必须留在每一台能支持它的 harness 上)。
   * 声明为 false 的引擎(比如某些无头传输把审批做成「死能力」),控制面必须把它标红、
   * 要求单独确认,而不是「因为跑在 VM 里就默默放行」。
   */
  perToolApproval: boolean
  /** 能收发图片。 */
  images: boolean
  /** 能报账号用量(claude.ai 套餐窗口)。 */
  usage: boolean
  /**
   * 能报**引擎自己账号**的额度(Codex:ChatGPT 订阅的 5 小时 / 7 天窗口),走 `agent.getEngineUsage`,
   * 和上面 `usage`(Claude 账号)是两条数据源。缺席 = 不能。
   */
  engineUsage?: boolean
  /** 能报可选模型清单(E14)。 */
  supportedModels: boolean
  /** 能「岔开问一句」(`/btw`,`AgentSession.askSide`)。 */
  sideQuestion: boolean
  /** 能单独停一个子代理 / 后台任务(`AgentSession.stopTask`)。 */
  stopTask: boolean

  // ── 控制面对**项目文件本身**能做什么(§8.2 / H7)────────────────────────────────
  // 上面那批说的是「对话控制」;这批说的是「代码 / Git / 终端 / 运行 / 预览这五个面板还成不成立」。
  //
  // 为什么非有不可:远程 harness 上的项目,`dir` 是执行节点里的绝对路径,mac 上根本不存在。
  // 没有这几位时,UI 只能照着本机语义去 `realpathSync` 一个不存在的路径,然后把结果画成
  // 「空目录树」和「这个路径在本项目里不存在」—— 而文件其实好端端躺在 VM 里。**误导比缺功能贵**:
  // 人会先去 VM 里 `ls` 确认自己没疯。所以这五个面板从此一律先问能力位,给不了就明说给不了。

  /** 控制面能读到这个 harness 上的项目文件(文件树/编辑器/搜索/⌘P/预览取文件)。 */
  fileRead: boolean
  /** 控制面能写(新建/改/重命名/删)。false ⇒ 编辑器只读、右键菜单里那几项不显示。 */
  fileWrite: boolean
  /** 控制面能对这个 harness 上的项目跑版本控制(Git 面板 / magit)。 */
  vcs: boolean
  /**
   * 控制面能在这个项目的目录里开内置终端。
   *
   * ⚠️ 2026-08-27 改语义(同 `run`,见下面那条):问的是**界面上这个操作给不给用户**,不是
   * "pty 起在哪台机器上"。原来那句"(node-pty 只能在本机 spawn)"把它读成了后者 —— 而远程
   * 节点上的终端现在是通的:`main/terminal.ts` 的 `StartSpec.remoteVia` 让那一路 pty 里跑
   * `ssh -tt`,shell 开在节点里、落在项目目录上。`ssh` 也是一种实现。
   */
  terminal: boolean
  /**
   * 控制面能替这个项目跑「运行」里的命令。
   *
   * ⚠️ 2026-08-26 改语义(设计文档 §1):这一位问的是**界面上这个操作给不给用户**,
   * 不是"进程起在哪台机器上"。原来那句"(同上,spawn 在哪台机器上)"把它读成了后者,于是
   * 远程节点上的命令**明明跑得起来**(`main/harness/node-run.ts`:本机 pty 里起 `ssh -tt`)、
   * 位上却写着 false —— 渲染层为绕开它打了两块补丁(`harness-degrade.ts` 把 `'run'` 从降级
   * 清单摘掉、`project-toolbar.tsx` 删掉 `canList` 那道闸),那一位于是只剩一个消费者:
   * 设置页上一枚**只用来误导人**的灰叉。`ssh` 也是一种实现。
   */
  run: boolean
  /**
   * 控制面能预览这个项目 —— 两件事共用这一位:**编辑器里点开一个文件看**(html / pdf / 图 /
   * 音视频),以及**项目自己起的 dev server 那个 URL 打得开**。
   *
   * ⚠️ 2026-08-27 改语义(同 `terminal` / `run`):问的是**界面上这个操作给不给用户**,不是
   * "字节从哪台机器的盘上读"。原来那句只写了本机静态服务那一半。远程节点上两件事现在都通:
   * dev server 那条是隧道上再挂一条 `ssh -N -L`(§3.5(A));点开文件那条是
   * `selena-preview://` 的 handler 走节点的 `GET /file` 把字节接给 iframe(§3.5(B))——
   * 远端字节只途经 mac 的内存,**不落这台机器的盘**,那是这条链路的前提。
   */
  preview: boolean

  /**
   * 这台 harness 上的会话能不能加载 Selena 的技能(用户自己的 skills-plugin + 她沉淀的
   * learned-skills,见 `main/mcp.ts` `sessionPlugins()` / `sessionSkills()`)。
   *
   * 起初(P0′ 第 0 步)是如实补一枚 false 占位:colima 执行节点的 `headless-query-driver.ts`
   * 既没传 `plugins` 也没传 `skills`,远程项目上用户自己的技能和她沉淀的技能一个都不加载,
   * 而这在能力矩阵里完全看不出来。**2026-09-02(P0′ 主体)起两台引擎都恒 true**——
   * `mcp.ts` 的 `buildSkillsForWire()` 在 mac 侧把 plugin 目录读成文本映射随
   * `SessionConfig.skills` 过 wire,节点侧落进会话生命期内的临时目录再指给 `Options.plugins`
   * (设计文档 §3.P0′)。⚠️ 已知限制:只是开会话那一刻的快照,mac 上中途新增/
   * 改的技能不会热推给正在跑的远程会话——见 `driver.ts` 里 `SessionConfig.skills` 的文档。
   */
  skills: boolean

  // ── 反方向的那一位:执行面能不能请**控制面这台机器**跑命令(设计文档)──────
  //
  // 上面那些位问的都是「控制面能对这台 harness 做什么」;这一位问的是反过来的事,所以它单独一档。
  //
  // 起因是一个具体的断裂:开发搬进 colima 之后,Selena 自己的 e2e 跑不了 —— 它是个 macOS 桌面
  // 应用,要真窗口、要 ⌘ 键位、要钥匙串,而 colima 是无头 Linux(实测无 GTK3/NSS/DISPLAY、
  // 零 CJK 字体)。于是代码在 VM、测试在 mac,中间靠人工复制粘贴。这一位就是来消掉那次粘贴的。

  /**
   * 这台 harness 上的 agent 可以请**控制面所在的机器**执行命令(验证镜像里跑 e2e 之类)。
   *
   * ⚠️ **默认 false,而且是一台一台地开** —— 不是"装了新版本 Selena 的人都自动获得了一条从容器
   * 打到桌面的路"。开了它就要认清代价(方案 §7):白名单挡得住"任意命令",挡不住"任意代码" ——
   * `npm run e2e` 跑的就是 agent 自己刚写的那份代码。**开通道 = 沙箱隔离收益归零**(CPU
   * 那两条保住)。这不是拦路的理由(现状本来就是 agent 在 mac 上直接跑),但别一边开一边以为
   * 沙箱还在 —— 那会让人在别的地方放松警惕。
   *
   * `location: 'local'` 的 harness 上这一位**恒 false**:它的"宿主"就是它自己,没有通道可言,
   * 开了只会多一条绕过本机权限管线的怪路。
   */
  hostExec: boolean

  /**
   * 这台节点**装得下**多少个已配置的 MCP 服务器(设计文档 §6.5.3/§6.6④)。
   *
   * ⚠️ **答的是节点能力,不是"用户把哪些拨成了关"**——两者是完全不同的轴:enabled/disabled
   * 是 §6.5.3 的 ∩ 交集开关(全局/项目/会话层各自能设),这一位是"哪怕全开,这台机器扛不扛
   * 得住"。混在一起的后果是:用户自己把某个服务器拨关,界面却报成"这台节点给不了它"——
   * 2026-08-30 在项目药丸上实测踩过(拨关一个服务器,本机 —— 明明没有能力缺口 —— 却凭空
   * 冒出一条「1 项能力受限」)。所以读的是 `mcp.json` 里**配置了几个**(不看 enabled,现算,因为
   * 服务器随时会被增删);VM 上再去掉「运维」档的 —— 那边一律不让用。
   *
   * ⚠️ **判据必须是这一位,不是「这个项目是不是远程的」**(harness-degrade.ts 那条纪律)——
   * 渲染层拿它去和「总共配了几个」比,差出来的那部分才是"这台节点给不了"的能力缺口,不能在
   * 渲染层现算 remote/local。
   */
  mcpUsable: number
}

// ⚠️ B1 之前这里有 `LOCAL_CLAUDE_HARNESS` / `COLIMA_HARNESS` / `KNOWN_HARNESSES` 三个常量,
//    以及查它们的 `harnessRecord()` / `isRemoteHarnessId()`。**全部搬去了
//    `main/harness-store.ts`** —— 那张表现在住在 `userData/harnesses.json` 里,由用户在设置页
//    增删,源码里的常量数组只剩「内建本机那一条」的种子形态。
//
//    为什么整批搬进 main 而不是留在 shared:查表的**全部**在主进程(projects.ts / fs-ipc.ts /
//    harness-ipc.ts / registry.ts;手机端只用常量 id 字符串,renderer 只在注释里提过)。
//    而原来「表放 shared 是因为 projects.ts 不该拉 driver 链」的顾虑,在 harness-store 只依赖
//    `electron.app` + `store-file` 的前提下自动消失 —— 它和 registry 是两个模块。
//    本文件从此只留**类型 + 纯函数**(coerceHarness / harnessDirChild),renderer 照旧能引。

/**
 * 「目标机上有哪些目录」的一页 —— 远程引擎的目录浏览。
 *
 * 为什么需要它:新建/打开一个跑在远程引擎上的项目,要选的目录**在那台机器上**(§8 代码跟着执行面
 * 走),这台 Mac 上没有它 —— 系统文件选择器一个字都帮不上。所以浏览得由**节点自己**回答。
 *
 * 三条刻意的收窄:
 *  · 天花板是**沙箱根**(节点在 `/health` 里报的那个)。根之外的目录哪怕列得出来也没用:节点侧
 *    `sandboxDriver` 是硬闸,越界的 cwd 一律拒 —— 让人选一个注定发不出话的目录是纯粹的坑。
 *  · 只给**子目录名**,不给文件、不给大小/权限/时间。这是个目录选择器,多给的每一样都是白送出去的
 *    远端文件系统信息。
 *  · `truncated` 必须存在:目录被截断而不说,人翻不到自己那个文件夹只会得出「它不在」的结论。
 */
export interface HarnessDirListing {
  /** 沙箱根(绝对路径,节点自己报的)—— 浏览的天花板,上不去。 */
  root: string
  /** 这一页是哪个目录(绝对路径,落在 root 之内)。 */
  dir: string
  /** 上一级(仍在 root 之内);`dir` 就是 root 时为 null —— 没有「上一级」可去。 */
  parent: string | null
  /** `dir` 下的子目录**名字**(不是路径),按名字排序。 */
  dirs: string[]
  /** 有没有因为条数上限被截断(见上面第三条)。 */
  truncated: boolean
}

/**
 * 把一条 `HarnessDirListing.dirs` 里的名字接成绝对路径(「进这个目录」/「在这儿新建一个」都用它)。
 *
 * 为什么这一小段要放在 shared 而不是各自手写:回包给的是**名字**(收窄,见 HarnessDirListing),
 * 拼路径的规矩因此在两处都要有一份 —— 而拼错的表现是「点进去 404、退回根」这种查半天的怪事。
 * 目标一律按 **POSIX** 拼:那头是执行节点(Linux VM),不是这台 Mac。
 */
export function harnessDirChild(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
}
