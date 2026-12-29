// ─────────────────────────────────────────────────────────────────────────────
// 槽位层(bySlot)—— 设计文档 §2.3/§6.5.6。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 7 个后台小会话(秘书/建议卡/问候/打标签/扫描/判断要不要回/判断告警)各自能不能单独钉账号/
// 压缩窗口/放行名单。`main` 不在这里(§10.5:main 只能通过项目/节点间接决定,不允许单独钉)。
//
// 秘书那副权限名单(`butler.ts` 的 `ButlerPermissions.allow/deny`)并到了这里的
// `bySlot.butler.permissions`(§6.5.2「两个特例变成两行数据」)—— `butler.ts` 自己的
// `level`/`redlines` 不受影响,仍在它自己的 sidecar 里,只有 allow/deny 这半份搬了家。

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { createWriter, writeJsonAtomic } from './store-file'
import { MODEL_SLOTS, type ModelSlot } from '../shared/model-config'
import { coerceLayerSettings } from '../shared/settings-bindings'
import type { SlotLayer } from '../shared/engine-binding'
import { isHarnessRuntime } from '../shared/engines'

/** 恒排除 'main'(它没有 bySlot 这一层,见文件头)。 */
export type BackgroundSlot = Exclude<ModelSlot, 'main'>
const BACKGROUND_SLOTS = MODEL_SLOTS.filter((s): s is BackgroundSlot => s !== 'main')

function file(): string {
  return join(app.getPath('userData'), 'slot-bindings.json')
}

type SlotBindings = Partial<Record<BackgroundSlot, SlotLayer>>

function coerceSlotLayer(raw: unknown): SlotLayer | undefined {
  const layer = coerceLayerSettings(raw)
  const runtime = (raw as { runtime?: unknown } | null | undefined)?.runtime
  return isHarnessRuntime(runtime) ? { ...layer, runtime } : layer
}

function coerce(raw: unknown): SlotBindings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: SlotBindings = {}
  for (const slot of BACKGROUND_SLOTS) {
    const layer = coerceSlotLayer(o[slot])
    if (layer) out[slot] = layer
  }
  return out
}

let cache: SlotBindings | null = null
const writer = createWriter(file, () => cache ?? {})

function load(): SlotBindings {
  if (cache) return cache
  try {
    cache = coerce(JSON.parse(readFileSync(file(), 'utf8')))
  } catch {
    cache = {}
  }
  return cache
}

/** 某个槽位的层级覆盖。缺席 = 跟随默认引擎和它的账号。 */
export function slotLayer(slot: BackgroundSlot): SlotLayer | undefined {
  return load()[slot]
}

/** 整张表(设置页渲染用)。 */
export function listSlotBindings(): Readonly<SlotBindings> {
  return load()
}

/** 改一个槽位的覆盖。`raw === null` = 清掉。 */
export function setSlotLayer(slot: BackgroundSlot, raw: unknown): SlotLayer | undefined {
  const cur = load()
  if (raw === null) {
    delete cur[slot]
  } else {
    const layer = coerceSlotLayer(raw)
    if (layer) cur[slot] = layer
    else delete cur[slot]
  }
  writer.schedule()
  return cur[slot]
}

/**
 * 一次性迁移(§6.5.2):把 `butler.ts` 老存档里 `permissions.allow/deny` 搬进
 * `bySlot.butler.permissions`。只在 `slot-bindings.json` 不存在、且传入的旧名单非空时才写 ——
 * 空名单没什么好迁的,也不该无端建出一份文件。纯函数由 `main/butler.ts` 在读到老权限时调用,
 * IO 由这里负责(`app.getPath` 只在这个文件里出现,`butler.ts` 不需要知道 slot-bindings 怎么存)。
 */
export function migrateButlerPermsOnce(legacyAllow: string[], legacyDeny: string[]): void {
  if (existsSync(file())) return
  if (legacyAllow.length === 0 && legacyDeny.length === 0) return
  cache = { butler: { permissions: { allow: [...legacyAllow], deny: [...legacyDeny] } } }
  writeJsonAtomic(file(), cache)
}

/** 测试用:丢掉内存缓存,下次 `load()` 重新读盘。 */
export function __resetSlotBindingsForTest(): void {
  cache = null
}
