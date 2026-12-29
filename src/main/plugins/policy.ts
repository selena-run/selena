// 插件推来的收紧型策略(`bash.policy` / `askpass.provider`)的校验:从不可信的 JSON 里**挑**出认识的
// 字段,拼成新对象交给 bash-policy.ts。挑之外的字段(`allow`、`decision`、`skipConfirm`……)天然到不了
// 核心 —— 不是检查掉的,是从来没被拷过去。
import type { AskpassStepKind, AskpassStepRule, BashNoteRule, BashRedlineRule, PolicyMatcher } from '../bash-policy'
import { ENV_ASKPASS_PREFIX_RE } from '../env-askpass'

export const POLICY_MAX_RULES = 32
export const ASKPASS_MAX_STEPS = 8
const ASKPASS_KINDS: readonly AskpassStepKind[] = ['sudo', 'ssh-password', 'passphrase', 'mfa']
const ID_RE = /^[a-z0-9_-]{1,40}$/

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function text(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.replace(/\s+/g, ' ').trim()
  return t && t.length <= max ? t : undefined
}

/** 匹配条件;不合规回 null。 */
function matcher(o: Record<string, unknown>): PolicyMatcher | null {
  const program = o.program === undefined ? undefined : text(o.program, 80)
  if (o.program !== undefined && (!program || /[\s/]/.test(program))) return null
  let pattern: RegExp | undefined
  if (o.pattern !== undefined) {
    if (typeof o.pattern !== 'string' || !o.pattern || o.pattern.length > 300) return null
    if (o.flags !== undefined && o.flags !== 'i') return null
    try {
      pattern = new RegExp(o.pattern, o.flags === 'i' ? 'i' : '')
    } catch {
      return null
    }
  }
  if (!program && !pattern) return null
  return { ...(program ? { program } : {}), ...(pattern ? { pattern } : {}) }
}

function idOf(o: Record<string, unknown>, seen: Set<string>): string | null {
  const id = typeof o.id === 'string' && ID_RE.test(o.id) && !seen.has(o.id) ? o.id : null
  if (id) seen.add(id)
  return id
}

export function sanitizeBashPolicy(
  raw: unknown,
  owner: string,
  ownerName: string
): { redlines: BashRedlineRule[]; notes: BashNoteRule[]; dropped: string[] } {
  const p = obj(raw)
  const dropped: string[] = []
  const seen = new Set<string>()
  const redlines: BashRedlineRule[] = []
  for (const [i, r] of (Array.isArray(p.redlines) ? p.redlines : []).map(obj).entries()) {
    const id = idOf(r, seen)
    const match = matcher(r)
    const reason = text(r.reason, 300)
    const title = r.title === undefined ? undefined : text(r.title, 40)
    if (!id || !match || !reason || (r.title !== undefined && !title) || redlines.length >= POLICY_MAX_RULES) {
      dropped.push(`红线 ${typeof r.id === 'string' ? r.id : `#${i + 1}`}`)
      continue
    }
    redlines.push({ owner, ownerName, id, match, reason, ...(title ? { title } : {}) })
  }
  const notes: BashNoteRule[] = []
  for (const [i, r] of (Array.isArray(p.notes) ? p.notes : []).map(obj).entries()) {
    const id = idOf(r, seen)
    const match = matcher(r)
    const note = text(r.note, 200)
    if (!id || !match || !note || notes.length >= POLICY_MAX_RULES) {
      dropped.push(`说明 ${typeof r.id === 'string' ? r.id : `#${i + 1}`}`)
      continue
    }
    notes.push({ owner, ownerName, id, match, note })
  }
  return { redlines, notes, dropped }
}

export function sanitizeAskpassSteps(raw: unknown, owner: string, ownerName: string): { steps: AskpassStepRule[]; dropped: string[] } {
  const dropped: string[] = []
  const seen = new Set<string>()
  const envs = new Set<string>()
  const steps: AskpassStepRule[] = []
  for (const [i, r] of (Array.isArray(raw) ? raw : []).map(obj).entries()) {
    const id = idOf(r, seen)
    const match = matcher(r)
    const env = typeof r.env === 'string' && ENV_ASKPASS_PREFIX_RE.test(r.env) && !r.env.startsWith('SELENA_') && !envs.has(r.env) ? r.env : null
    const kind = ASKPASS_KINDS.find((k) => k === r.kind)
    const host = r.host === undefined ? undefined : text(r.host, 80)
    const user = r.user === undefined ? undefined : text(r.user, 80)
    const attempts = r.maxAttempts === undefined ? 3 : r.maxAttempts
    const okAttempts = typeof attempts === 'number' && Number.isInteger(attempts) && attempts >= 1 && attempts <= 5
    if (!id || !match || !env || !kind || (r.host !== undefined && !host) || (r.user !== undefined && !user) || !okAttempts || steps.length >= ASKPASS_MAX_STEPS) {
      dropped.push(typeof r.id === 'string' ? r.id : `#${i + 1}`)
      continue
    }
    envs.add(env)
    steps.push({ owner, ownerName, id, match, env, kind, maxAttempts: attempts, ...(host ? { host } : {}), ...(user ? { user } : {}) })
  }
  return { steps, dropped }
}

/** 详情页公示用:匹配条件的人话。 */
export function describeMatcher(m: PolicyMatcher): string {
  const parts: string[] = []
  if (m.program) parts.push(`命令里出现 ${m.program}`)
  if (m.pattern) parts.push(`匹配 /${m.pattern.source}/${m.pattern.flags}`)
  return parts.join(',且')
}
