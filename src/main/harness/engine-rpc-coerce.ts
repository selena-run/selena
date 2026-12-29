// 节点 `engine.*` 几条 RPC 的回包校验(纯函数,remote-fs.ts 的 COERCE 表用)。
// 规矩同那张表:形状不对就整条不认,不补默认值。

import type { AccountUsage, EngineUsageDay, ModelChoice, UsageWindow } from '../../shared/agent'
import type { EngineDetect, EngineInstall, EngineLogin, NodeEngineStatus } from '../../shared/engine-detect'
import type { ResetVoucher, ResetVouchers } from '../../shared/reset-vouchers'
import type { NodeEngineUsage } from '../harness-fs'

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const strOrNull = (v: unknown): v is string | null => v === null || isStr(v)
const strOrAbsent = (v: unknown): v is string | undefined => v === undefined || isStr(v)

/** 每一项都要认得;有一项不认就整条不认(悄悄少一项没人看得出来)。 */
function all<T>(v: unknown, one: (x: unknown) => T | null): T[] | null {
  if (!Array.isArray(v)) return null
  const out: T[] = []
  for (const x of v) {
    const y = one(x)
    if (y === null) return null
    out.push(y)
  }
  return out
}

function detectOf(v: unknown): EngineDetect | null {
  const o = obj(v)
  if (!o) return null
  switch (o.state) {
    case 'missing':
      return isStr(o.hint) ? { state: 'missing', hint: o.hint } : null
    case 'broken':
      return isStr(o.path) && isStr(o.error) ? { state: 'broken', path: o.path, error: o.error } : null
    case 'old':
      return isStr(o.path) && isStr(o.version) && isStr(o.min) && isStr(o.hint) ? { state: 'old', path: o.path, version: o.version, min: o.min, hint: o.hint } : null
    case 'ok':
      return isStr(o.path) && isStr(o.version) ? { state: 'ok', path: o.path, version: o.version } : null
    default:
      return null
  }
}

function loginOf(v: unknown): EngineLogin | null {
  const o = obj(v)
  if (!o) return null
  switch (o.state) {
    case 'no-cli':
      return isStr(o.hint) ? { state: 'no-cli', hint: o.hint } : null
    case 'out':
      return { state: 'out' }
    case 'in':
      return isStr(o.via) && typeof o.subscription === 'boolean' ? { state: 'in', via: o.via, subscription: o.subscription } : null
    case 'unknown':
      return isStr(o.error) ? { state: 'unknown', error: o.error } : null
    default:
      return null
  }
}

export function engineInstallOf(v: unknown): EngineInstall | null {
  const o = obj(v)
  if (!o) return null
  switch (o.phase) {
    case 'installing':
      return { phase: 'installing' }
    case 'done':
      return isStr(o.version) ? { phase: 'done', version: o.version } : null
    case 'failed':
      return isStr(o.error) ? { phase: 'failed', error: o.error } : null
    default:
      return null
  }
}

export function engineStatusOf(v: unknown): NodeEngineStatus | null {
  const o = obj(v)
  const detect = detectOf(o?.detect)
  const login = loginOf(o?.login)
  if (!o || !detect || !login) return null
  const loginCommand = o.loginCommand === null ? null : all(o.loginCommand, (x) => (isStr(x) ? x : null))
  if (o.loginCommand !== null && (!loginCommand || loginCommand.length === 0)) return null
  const install = o.install === null ? null : engineInstallOf(o.install)
  if (o.install !== null && !install) return null
  return { detect, login, loginCommand, install }
}

function usageWindowOf(v: unknown): UsageWindow | null {
  const o = obj(v)
  if (!o || !isStr(o.key) || !isStr(o.label) || !isNum(o.utilization) || !strOrNull(o.resetsAt)) return null
  return { key: o.key, label: o.label, utilization: o.utilization, resetsAt: o.resetsAt }
}

function accountUsageOf(v: unknown): AccountUsage | null {
  const o = obj(v)
  const windows = o && all(o.windows, usageWindowOf)
  if (!o || !windows || typeof o.available !== 'boolean' || !strOrNull(o.subscriptionType)) return null
  return { available: o.available, subscriptionType: o.subscriptionType, windows }
}

function voucherOf(v: unknown): ResetVoucher | null {
  const o = obj(v)
  if (!o || !isStr(o.id) || !isNum(o.left) || !strOrNull(o.endsAt) || !isStr(o.label)) return null
  return o.kind === 'full' || o.kind === 'fable' ? { id: o.id, kind: o.kind, left: o.left, endsAt: o.endsAt, label: o.label } : null
}

function vouchersOf(v: unknown): ResetVouchers | null {
  const o = obj(v)
  const vouchers = o && all(o.vouchers, voucherOf)
  return o && vouchers && isNum(o.fetchedAt) ? { vouchers, fetchedAt: o.fetchedAt } : null
}

export function engineUsageOf(v: unknown): NodeEngineUsage | null {
  const o = obj(v)
  if (!o || !isNum(o.at)) return null
  const usage = o.usage === null ? null : accountUsageOf(o.usage)
  const vouchers = o.vouchers === null ? null : vouchersOf(o.vouchers)
  if ((o.usage !== null && !usage) || (o.vouchers !== null && !vouchers)) return null
  return { usage, at: o.at, vouchers }
}

export function engineUsageDaysOf(v: unknown): EngineUsageDay[] | null {
  return all(v, (x) => {
    const o = obj(x)
    return o && isStr(o.date) && isNum(o.tokens) ? { date: o.date, tokens: o.tokens } : null
  })
}

export function engineModelsOf(v: unknown): ModelChoice[] | null {
  return all(v, (x) => {
    const o = obj(x)
    if (!o || !isStr(o.id) || !isStr(o.name) || !isStr(o.desc) || !strOrAbsent(o.resolvedModel) || !strOrAbsent(o.fast)) return null
    return { id: o.id, name: o.name, desc: o.desc, ...(o.resolvedModel === undefined ? {} : { resolvedModel: o.resolvedModel }), ...(o.fast === undefined ? {} : { fast: o.fast }) }
  })
}
