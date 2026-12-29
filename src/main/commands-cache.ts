// 输入框 `/` 菜单的**冷启动兜底**:每条引擎最近一次报上来的斜杠命令清单,按引擎存一份。
//
// 为什么需要这么一份东西:命令清单的地面真相是 `AgentEvent.commands`,而那条事件**只在会话
// 建起来之后**才有(SDK 的 `system/init` 才带 `slash_commands`)。而用户打开一个标签页、还
// 一句话没说就按 `/` —— 这是最常见的用法,不是边角情况。那一刻手上什么都没有。
//
// 为什么按**引擎**存,不存一份全局的:本机会话和远程/colima 会话可以同时开着,两边的命令集
// 不一样 —— 远程那边的 `.md` 命令文件长在 VM 里,本机根本看不见。存一份全局的,等于让后建
// 的那段会话覆盖掉前一段的清单,而菜单里列出的命令在这台引擎上根本不存在。
//
// ⚠️ 为什么不并进 `capabilities.json`(那份"本机装的 Claude Code 有什么"的快照):
//   ① 语义不同 —— 那份问的是"本机装了什么",这份问的是"**这条引擎**有什么";
//   ② 写入频率不同 —— 那份一段会话写一两次,这份每次 commands_changed 都要跟;
//   ③ 清理规则不同 —— 删掉一条远程引擎时这份要跟着删,那份没有"删一台机器"这回事。
//   三条里任意一条都够让它们分家。详见 设计文档 §3.5。
//
// ⚠️ 这份缓存**可能是过时的**(引擎那边加了/删了技能,而我们还没跟它建过会话)。判据是:
// 一旦这段会话的 `commands` 事件到了,渲染层就整体换成事件那一份 —— 缓存只活到那一刻。
// 拿它当真相会在菜单里留下早就删掉的命令,而用户点了才发现没有。

import { app } from 'electron'
import { join } from 'node:path'
import type { SlashCommandInfo } from '../shared/agent'
import { dedupeSlashCommands } from '../shared/agent'
import { readJson, writeJsonAtomic } from './store-file'

/** 本机引擎在这份缓存里的键。远程引擎用它自己的 harness id(registry 里那个)。 */
export const LOCAL_ENGINE_KEY = 'local'

interface CachedCommands {
  commands: SlashCommandInfo[]
  /** ISO —— 这一份是哪一刻记下的。界面上要说"可能过时"时用得着。 */
  at: string
}

type CacheFile = Record<string, CachedCommands>

/** 进程内的一份,省得每次读盘。盘上那份是给**重启之后**用的。 */
let memo: CacheFile | null = null

function cachePath(): string {
  return join(app.getPath('userData'), 'harness-commands.json')
}

function coerce(raw: unknown): CacheFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: CacheFile = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue
    const list = (val as { commands?: unknown }).commands
    if (!Array.isArray(list)) continue
    // 逐条洗:盘上这份是上一个版本写的、也可能被人手改过,而菜单那边
    // `description.toLowerCase()` 碰到 undefined 就是整个菜单白屏。
    // ⚠️ `dedupeSlashCommands` 在这儿也来一遍:盘上可能已经躺着一份**带重复的旧文件**
    //    (这个版本之前写的),而冷启动那一口菜单读的就是它。见那个函数的头注。
    const commands = dedupeSlashCommands(list
      .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
      .filter((c) => typeof c['name'] === 'string' && !!c['name'])
      .map((c) => ({
        name: c['name'] as string,
        description: typeof c['description'] === 'string' ? c['description'] : '',
        argumentHint: typeof c['argumentHint'] === 'string' ? c['argumentHint'] : '',
        ...(Array.isArray(c['aliases'])
          ? { aliases: (c['aliases'] as unknown[]).filter((a): a is string => typeof a === 'string') }
          : {}),
        ...(c['terminal'] === true ? { terminal: true as const } : {}),
        // 来源标签。⚠️ 这张白名单是**逐字段**的 —— 漏掉一个字段的症状是"冷启动那一份
        // 菜单比热的少一截信息",没有任何报错(洗完的对象照样合法)。
        ...(c['source'] === 'skill' || c['source'] === 'plugin' ? { source: c['source'] as 'skill' | 'plugin' } : {})
      })))
    const at = (val as { at?: unknown }).at
    out[key] = { commands, at: typeof at === 'string' ? at : '' }
  }
  return out
}

function load(): CacheFile {
  if (!memo) memo = readJson(cachePath(), coerce)
  return memo
}

/**
 * 记下一条引擎最近报的命令清单。**整体替换**,和事件的语义一致。
 *
 * 永不抛 —— 写不下去顶多是下次冷启动菜单空着,不该把一段好好的会话带崩。
 * 空清单**不记**:那多半是问命令那一趟失败了(见 `commandsFromQuery` 的吞异常),
 * 记下去等于拿一次失败把上一份好数据抹掉。
 */
export function noteEngineCommands(engineKey: string, commands: SlashCommandInfo[]): void {
  if (!engineKey || commands.length === 0) return
  const cache = load()
  const prev = cache[engineKey]
  // 内容没变就不写盘 —— 开场那两条(init 只有名字 / supportedCommands 带描述)之后,
  // 一段会话里大多数 commands 事件都是重复的。
  if (prev && sameList(prev.commands, commands)) return
  cache[engineKey] = { commands, at: new Date().toISOString() }
  writeJsonAtomic(cachePath(), cache, false)
}

/** 这条引擎上一次报的清单;没记过就是 `null`(≠ 记过一份空的)。 */
export function cachedEngineCommands(engineKey: string): SlashCommandInfo[] | null {
  return load()[engineKey]?.commands ?? null
}

/**
 * 删一条引擎时把它那份一起删掉。
 *
 * 不删的后果不是"多占几 KB":harness id 是会复用的(删掉再按同样的配置建一条),
 * 于是新引擎的菜单会先显示旧引擎的命令,直到第一次会话把它换掉。
 */
export function forgetEngineCommands(engineKey: string): void {
  const cache = load()
  if (!(engineKey in cache)) return
  delete cache[engineKey]
  writeJsonAtomic(cachePath(), cache, false)
}

function sameList(a: SlashCommandInfo[], b: SlashCommandInfo[]): boolean {
  if (a.length !== b.length) return false
  return a.every((x, i) => {
    const y = b[i]
    return (
      !!y &&
      x.name === y.name &&
      x.description === y.description &&
      x.argumentHint === y.argumentHint &&
      x.terminal === y.terminal &&
      x.source === y.source &&
      JSON.stringify(x.aliases ?? []) === JSON.stringify(y.aliases ?? [])
    )
  })
}

/** 测试用:把进程内那一份丢掉,下次读盘。 */
export function _resetCommandsCacheMemo(): void {
  memo = null
}
