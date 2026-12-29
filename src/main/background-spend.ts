// ─────────────────────────────────────────────────────────────────────────────
// 后台槽位花销台账的**落盘那一半** —— MAIN PROCESS ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 口径、形状、为什么要有它:全在 `shared/background-spend.ts` 的顶注。这里只管文件、缓存、
// 和"什么时候按天清理"。同 slot-bindings.ts 那一套(cache + createWriter 防抖原子写)。
//
// ⚠️ 唯一的写入口是 `recordSpend()`,唯一的调用方是 `ask-once.ts`。后台调用**全部**过那一道
//    门,所以记账只要挂在那一处就是全的 —— 往后新加一个后台槽位不需要记得来这儿加一行。

import { readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { createWriter } from './store-file'
import {
  coerceBackgroundSpend,
  dayKey,
  pruneSpend,
  recordInto,
  type BackgroundSpend,
  type SpendBucket
} from '../shared/background-spend'
import type { ModelSlot } from '../shared/model-config'

function file(): string {
  return join(app.getPath('userData'), 'background-spend.json')
}

let cache: BackgroundSpend | null = null
const writer = createWriter(file, () => cache ?? {})

function load(): BackgroundSpend {
  if (cache) return cache
  try {
    cache = coerceBackgroundSpend(JSON.parse(readFileSync(file(), 'utf8')))
  } catch {
    cache = {}
  }
  return cache
}

/**
 * 记一笔后台调用。
 *
 * ⚠️ **不抛**。这是记账,不是功能 —— 磁盘满了、文件被手改坏了,都不该把一次打标签/一次问候
 *    拖垮。`ask-once.ts` 在 SDK 的消息循环里调它,那里抛出去会连带整个调用失败。
 */
export function recordSpend(slot: ModelSlot, delta: Partial<SpendBucket>, nowMs = Date.now()): void {
  try {
    const next = recordInto(load(), slot, dayKey(nowMs), { calls: 1, ...delta })
    // 顺手清理:没有别的时机会跑(这个模块没有定时器,主进程也不一定天天重启)。
    cache = pruneSpend(next, nowMs)
    writer.schedule()
  } catch {
    /* 记账失败就当这一笔没记 —— 见上面那条 ⚠️ */
  }
}

/** 整张台账(设置页渲染用)。 */
export function readSpend(): Readonly<BackgroundSpend> {
  return load()
}
