// 手机上改了一段对话的档位(模型 / 用心程度 / 编辑模式)之后,`tabs[]` 那一半怎么落地。
//
// ── 为什么需要这个文件 ───────────────────────────────────────────────────────
// 档位有**两个副本**,而且缺一个都会让这次修改静默失效:
//  ① 活着的 SDK 会话(`session.setModel/setEffort/setMode`)—— 这一半让改动**立刻**生效;
//  ② 渲染层 `tabs[]` 里那一条(`PersistedTab.model/effort/mode`)—— 桌面**每一轮**都把它
//     随消息发下去(见 App.tsx 的 sendTurn)。不落这一半的话,你回到电脑上再发一句,
//     刚在手机上调好的档位就被打回去了,而屏幕上一点痕迹都没有。
//
// 而 `tabs[]` **只有渲染层写得动**(`selena-state.json` 的唯一入口是 `store:save`,而它是
// 整块覆写 —— main 直接往里写会被下一次覆写抹掉)。所以这儿走的是 phone-tabs.ts 那副同样的
// 骨架:
//  · 有窗口开着 ⇒ 广播 `agent:tab-options`,渲染层当场 patch 那条 tab、下次 store:save 落盘;
//  · 没有窗口  ⇒ 存进 sidecar,窗口起来时 `takePendingTabOptions()` 一次性认领。
//
// ⚠️ 两条路**互斥**(同 phone-tabs.ts):有窗口时不留存根,否则下次启动会再 patch 一遍 ——
//    档位这一半重复应用倒是幂等的,但那条存根会一直躺在盘上、在某次"电脑上刚改完档位"之后
//    把它又改回去,那才是真的会咬人。
//
// ⚠️ 同一段对话攒着的存根**按字段合并**,不是排成一列:手机上连点五下改档位不该在下次开机时
//    重放五次(而且中间那几次已经不是你想要的了)。

import { app, BrowserWindow } from 'electron'
import { broadcast } from './fanout'
import { join } from 'node:path'
import { createWriter, readJson } from './store-file'
// 形状和单条 coerce 都由 shared 说了算(main / preload / 渲染层三边引同一份规矩)。
import type { TabOptionsPatch } from '../shared/remote'
import { coerceTabOptionsPatch } from '../shared/remote'
import { CH } from '../shared/api/channels'

/** 攒着的存根上限 —— 和 phone-tabs.ts 同一个数、同一个理由。 */
const MAX_PENDING = 10

function file(): string {
  return join(app.getPath('userData'), 'remote-tab-options.json')
}

/** 盘上的东西一律 UNTRUSTED:认不出的字段丢掉,一个字段都不剩的整条丢掉。 */
function coerce(raw: unknown): TabOptionsPatch[] {
  if (!Array.isArray(raw)) return []
  const out: TabOptionsPatch[] = []
  for (const x of raw) {
    const patch = coerceTabOptionsPatch(x)
    // `id` 之外一个字段都没有 = 这条存根没有意义,别让它占着名额(这条判断是这份存根盘落
    // 特有的语义,不并进 coerceTabOptionsPatch —— preload 那头推一条"只有 id"的 patch
    // 仍然是一次有效推送,不该被这条过滤规则一起吃掉)。
    if (patch && Object.keys(patch).length > 1) out.push(patch)
  }
  return out.slice(-MAX_PENDING)
}

let cache: TabOptionsPatch[] | null = null
const writer = createWriter(file, () => cache ?? [])

function load(): TabOptionsPatch[] {
  cache ??= readJson(file(), coerce)
  return cache
}

/**
 * 记下这次修改,交给渲染层落到 `tabs[]` 里。
 *
 * 有窗口就广播(渲染层当场 patch),没窗口就攒进 sidecar —— 两条路互斥,见文件头。
 */
export function noteRemoteTabOptions(patch: TabOptionsPatch): void {
  if (BrowserWindow.getAllWindows().some((w) => !w.isDestroyed())) {
    broadcast(CH.agent.tabOptions, patch)
    return
  }
  // 同一段对话的**按字段合并**:后来的盖掉前面的,没提的字段保留 —— 连点五下只留一条存根。
  const list = load()
  const i = list.findIndex((p) => p.id === patch.id)
  const merged = i >= 0 ? { ...list[i], ...patch } : patch
  cache = (i >= 0 ? [...list.slice(0, i), ...list.slice(i + 1), merged] : [...list, merged]).slice(-MAX_PENDING)
  writer.schedule()
}

/**
 * 这一段攒着、还没被渲染层认领的那条存根(**只看不取**)。
 *
 * 给 phone-chat 的 `sendToChat` 用:没窗口时手机上改的档位只在这份 sidecar 里,`tabs[]` 那条
 * 还是旧的 —— 发一句时只读 `tabs[]` 的话,会拿旧档位去建会话,活会话上还会被
 * `applyLiveOptions` 切回旧档位(刚在手机上改的那下白改)。有窗口时不留存根,这里回 `null`,
 * 渲染层当场 patch + 立刻 store:save,`loadState()` 读到的已经是新的。
 */
export function pendingTabOptionsFor(id: string): TabOptionsPatch | null {
  return load().find((p) => p.id === id) ?? null
}

/** 窗口起来时认领一次(取走即清 —— 留着会在下次启动又把档位改回去,见文件头)。 */
export function takePendingTabOptions(): TabOptionsPatch[] {
  const list = load()
  if (list.length) {
    cache = []
    writer.schedule()
  }
  return list
}
