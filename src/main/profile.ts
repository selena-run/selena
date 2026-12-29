// 「个人」设置的落盘那一半 —— MAIN PROCESS ONLY。形状见 shared/profile.ts。
// cache + createWriter 防抖原子写,同 task-sched-prefs.ts。
//
// 读它的地方:渲染层(品牌题注、手账署名)、push-notify(VAPID subject)、插件 llm.ask 的 {{user}}(角色)。

import { readFileSync } from 'fs'
import { app } from 'electron'
import { join } from 'path'
import { createWriter } from './store-file'
import { broadcast as fanout } from './fanout'
import { CH } from '../shared/api/channels'
import { coerceProfile, emptyProfile, type UserProfile } from '../shared/profile'

function file(): string {
  return join(app.getPath('userData'), 'profile.json')
}

let cache: UserProfile | null = null
const writer = createWriter(file, () => cache ?? emptyProfile())

export function getProfile(): UserProfile {
  if (cache) return cache
  try {
    cache = coerceProfile(JSON.parse(readFileSync(file(), 'utf8')))
  } catch {
    cache = emptyProfile()
  }
  return cache
}

/** 整份替换(设置页)。UNTRUSTED → 全量 coerce。 */
export function setProfile(input: unknown): UserProfile {
  const next = coerceProfile(input)
  cache = next
  writer.schedule()
  fanout(CH.profile.changed, next)
  return next
}
