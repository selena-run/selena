// ─────────────────────────────────────────────────────────────────────────────
// lsp/settings —— 语言服务的**全局**开关(§9 第一档)。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §9 的三档开关里,这是最外面那一档:
//
//   ① 全局       —— 这个文件(整个 Selena 跑不跑语言服务)
//   ② 项目       —— projects.json 里的 `ProjectLspSettings.enabled`
//   ③ 项目×server —— projects.json 里的 `ProjectLspSettings.servers[id]`
//
// ## 为什么非落盘不可
//
// 这个开关一开始是 `lsp-ipc.ts` 里的一个模块变量,理由写的是「第一期默认开,重启回到开
// 的代价只是再关一次」。那个理由不成立:**会去关它的人,正是因为内存不够才关的**
// (小内存机器上尤其明显)。他关掉、重启、几个 server 又起来了,
// 下一次他不会再去关第二遍 —— 他会认为这个开关是坏的。
//
// 一个开着的开关重启后还开着,是开关这个东西的全部含义。
//
// ## 为什么是独立 sidecar,不混进 selena-state.json
//
// 同 harness-store / stall-store 的理由:这是主进程自己要用的旁路数据,不是渲染层状态的
// 一部分。混进去就得改 `PersistedState` 的 coerce —— 那条路上一个字段写漏就是整份状态
// 的默认值覆盖,代价和收益完全不成比例。
//
// ## 这个文件里还住着第二样东西:下载的那次同意
//
// `downloadConsent` 不是开关的第四档,它是**一次知情同意的凭据**(§4 的权限卡,用户
// 2026-10-22 选的 B:只在第一次下载时问一次,之后记住)。放在这个文件里是因为它和
// `enabled` 同样是「这台机器上的、主进程自己要用的、必须活过重启的」那类事实。
//
// ⚠️ 它和 `enabled` 的**缺省方向相反**,见 `coerceConsent` 上面那段。
//
// ## 这里**没有**内存阈值
//
// 决策 ⑥(用户原话「阈值可以先不定,等使用一段时间根据实际情况来定」):`budgetBytes` 的
// 机制在 `pool.ts` 里实现着、默认 null。**别顺手在这个文件里给它加一个落点** —— 有了落点
// 就会有一个默认值,而那个值没人量过。等观察期的 `peakRss` 攒够了再说。

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { LspDownloadConsent } from '../../shared/lsp'
import { createWriter, readJson } from '../store-file'

interface LspSettingsFile {
  /** 全局总开关。出厂是**开** —— 功能默认可用,要省内存的人自己去关。 */
  enabled: boolean
  /** 见 {@link LspDownloadConsent}。null = **还没问过/已撤销**。 */
  downloadConsent: LspDownloadConsent | null
}

const DEFAULTS: LspSettingsFile = { enabled: true, downloadConsent: null }

function file(): string {
  return join(app.getPath('userData'), 'lsp', 'settings.json')
}

/**
 * ⚠️ `enabled` 只认**显式的 `false`**。
 *
 * 写成 `o['enabled'] === true` 的话,文件缺席 / 字段缺席 / 字段写坏都会退化成**关**,
 * 于是「装好了但一行都不工作,而且一个字的交代都没有」—— 这正是这份方案 §11 整节要消灭的
 * 那种失效。缺省必须退到**出厂值**(开),不是退到 falsy。
 */
/**
 * ⚠️ 这一档的缺省和 `enabled` **正好相反**,别顺手抄上面那句。
 *
 * `enabled` 缺省退到「开」,因为退到关的后果是功能静默失效。`downloadConsent` 缺省必须
 * 退到「没同意」,因为退到"同意"的后果是:文件写坏 / 字段缺一个 / 从旧版本升上来,
 * Selena 就**在用户从没点过的情况下开始从网上下二进制**。一句话:一个坏掉的文件只能
 * 让我们少做事,不能让我们多做事。
 *
 * 三个字段缺一不可 —— 只剩 `at` 的话,「已允许」那行就说不出是为哪条 server 同意的,
 * 而那正是这份凭据存在的唯一理由。宁可当成没同意再问一次。
 */
function coerceConsent(raw: unknown): LspDownloadConsent | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const at = o['at']
  const serverId = o['serverId']
  const url = o['url']
  if (typeof at !== 'number' || !Number.isFinite(at)) return null
  if (typeof serverId !== 'string' || serverId === '') return null
  if (typeof url !== 'string' || url === '') return null
  return { at, serverId, url }
}

function coerce(raw: unknown): LspSettingsFile {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return { enabled: o['enabled'] !== false, downloadConsent: coerceConsent(o['downloadConsent']) }
}

let cache: LspSettingsFile | null = null
const writer = createWriter(file, () => cache ?? DEFAULTS)

function load(): LspSettingsFile {
  if (!cache) cache = existsSync(file()) ? readJson(file(), coerce) : { ...DEFAULTS }
  return cache
}

/** 全局总开关此刻开没开。 */
export function lspGloballyEnabled(): boolean {
  return load().enabled
}

/** 设置页那个开关。回新值(调用方拿它去判要不要收进程)。 */
export function setLspGloballyEnabled(on: boolean): boolean {
  const s = load()
  if (s.enabled === on) return on
  s.enabled = on
  writer.schedule()
  return on
}

/** 那次同意的凭据,没同意过(或撤销了)回 null。 */
export function lspDownloadConsent(): LspDownloadConsent | null {
  return load().downloadConsent
}

/**
 * 记下这次同意 / 撤销掉。
 *
 * ⚠️ 已经同意过就**不覆盖**:凭据要留的是「第一次是怎么来的」。后面每装一条都把它刷新
 *    成最新那条的话,设置页上那行会变成「刚才装 gopls 时允许的」—— 用户当时压根没看见
 *    任何一张卡(那正是方案 B 的全部意思),这句话等于在说一件没发生过的事。
 */
export function setLspDownloadConsent(c: LspDownloadConsent | null): LspDownloadConsent | null {
  const s = load()
  if (c && s.downloadConsent) return s.downloadConsent
  s.downloadConsent = c
  writer.schedule()
  return s.downloadConsent
}

/** 单测用:把内存缓存丢掉,下次 `load()` 重新读盘。 */
export function __resetLspSettings(): void {
  cache = null
}
