// 收紧型 Bash 策略的**贡献点**(插件化方案 §4.6)。
//
// 插件(能力 `bash.policy` / `askpass.provider`)把规则**推**进来,这里存一份快照;权限判定
// (permission-core 的 isRedlineBash / describeBash、agent.ts 的输入通道)同步读它。插件不在判定
// 路径上:宿主进程卡住、崩了,判定照常走,用的是最后一份快照;插件被关掉时 bridge 清掉它的那份。
//
// 能贡献的只有三样,而且每一样都只会让权限**更严**:
//  · 红线 —— 命中就强制确认(和裸 sudo 同一档:不进「额外放行」名单、不给「始终允许」);
//  · 附加说明 —— 命中就在卡片上多一句话;
//  · 输入步骤 —— 命令**已经被放行之后**,给它挂一条输入通道(MFA 码、sudo 密码)。
// 这个模块的形状里没有「放行」:没有哪个函数能让一条命令少问一次。核心自己的判定(硬拦、sudo)
// 永远先判,命中了就轮不到插件。
import { setRemoteSudoResolver, type CredentialKind, type CredentialTarget } from '../shared/sudo-target'

/** 匹配条件。`program` 和 `pattern` 至少一个;都给时两个都要中。 */
export interface PolicyMatcher {
  /** 命令里任何一个词的文件名(去掉目录)等于它 —— 包在 env / sh -c / 引号里也认得出。 */
  program?: string
  /** 对空白归一后的整条命令测。捕获组供文案里的 `{1}`..`{9}` 引用。 */
  pattern?: RegExp
}

export interface BashRedlineRule {
  owner: string
  /** 插件显示名,卡片上「来自插件「X」」那几个字。 */
  ownerName: string
  id: string
  match: PolicyMatcher
  title?: string
  reason: string
}

export interface BashNoteRule {
  owner: string
  ownerName: string
  id: string
  match: PolicyMatcher
  note: string
}

/** 插件能要的凭据种类 = 核心已有的那几种(不新增枚举值:iOS 旧包要能解码,见方案 §4.6 / §4.10)。 */
export type AskpassStepKind = Exclude<CredentialKind, 'secret'>

export interface AskpassStepRule {
  owner: string
  ownerName: string
  id: string
  match: PolicyMatcher
  /** 环境变量前缀:命令被套上 `<env>_SOCK` / `<env>_HELPER`。 */
  env: string
  kind: AskpassStepKind
  /** 卡片「发往哪台机器」。文案里可以用 `{n}` 引用捕获组。缺 host ⇒ 卡上写「目标机器未知」。 */
  host?: string
  user?: string
  maxAttempts: number
}

interface OwnerPolicy {
  redlines: BashRedlineRule[]
  notes: BashNoteRule[]
  askpass: AskpassStepRule[]
}

const byOwner = new Map<string, OwnerPolicy>()

function slot(owner: string): OwnerPolicy {
  let p = byOwner.get(owner)
  if (!p) {
    p = { redlines: [], notes: [], askpass: [] }
    byOwner.set(owner, p)
  }
  return p
}

function prune(owner: string): void {
  const p = byOwner.get(owner)
  if (p && !p.redlines.length && !p.notes.length && !p.askpass.length) byOwner.delete(owner)
}

/** 整份替换某个插件的红线和附加说明。 */
export function setBashPolicy(owner: string, rules: { redlines: BashRedlineRule[]; notes: BashNoteRule[] }): void {
  const p = slot(owner)
  p.redlines = [...rules.redlines]
  p.notes = [...rules.notes]
  prune(owner)
}

/** 整份替换某个插件的输入步骤。 */
export function setAskpassSteps(owner: string, steps: AskpassStepRule[]): void {
  slot(owner).askpass = [...steps]
  prune(owner)
}

/** 插件停了 / 关了:它的规则全部作废。 */
export function clearPolicy(owner: string): void {
  byOwner.delete(owner)
}

export function policyOf(owner: string): OwnerPolicy | undefined {
  const p = byOwner.get(owner)
  return p && { redlines: [...p.redlines], notes: [...p.notes], askpass: [...p.askpass] }
}

/** 测试用。 */
export function resetBashPolicyForTest(): void {
  byOwner.clear()
}

// ── 匹配 ──────────────────────────────────────────────────────────────────────

/** 宽松切词:空白和 shell 元字符、引号都算边界。宁可多认(多问一次),不可漏认。 */
function words(command: string): string[] {
  return command.split(/[\s'"`;&|()<>{}$=]+/).filter(Boolean)
}

function basename(w: string): string {
  const i = w.lastIndexOf('/')
  return i >= 0 ? w.slice(i + 1) : w
}

/** 命中 ⇒ 捕获组(下标 0 是整段;没给 pattern 时只有 [command]);不中 ⇒ null。 */
export function matchPolicy(m: PolicyMatcher, command: string): string[] | null {
  if (!m.program && !m.pattern) return null
  if (m.program && !words(command).some((w) => basename(w) === m.program)) return null
  if (!m.pattern) return [command]
  const flat = command.replace(/\s+/g, ' ').trim()
  // 每次新建:带 g / y 的正则有 lastIndex 状态,共享实例会"偶尔不中"。
  const re = new RegExp(m.pattern.source, m.pattern.flags.replace(/[gy]/g, ''))
  const hit = re.exec(flat)
  return hit ? hit.map((s) => s ?? '') : null
}

/** `{1}`..`{9}` 换成捕获组;每段截到 80 字,不存在的组换成空。 */
export function fillCaptures(text: string, caps: string[]): string {
  return text.replace(/\{([1-9])\}/g, (_, n: string) => (caps[Number(n)] ?? '').slice(0, 80))
}

function* all<K extends keyof OwnerPolicy>(key: K): Generator<OwnerPolicy[K][number]> {
  for (const p of byOwner.values()) for (const r of p[key]) yield r as OwnerPolicy[K][number]
}

/** 第一条命中的红线(插件按启用先后,规则按声明先后)。 */
export function bashPolicyRedline(command: string): { title?: string; reason: string; ownerName: string } | null {
  for (const r of all('redlines')) {
    const caps = matchPolicy(r.match, command)
    if (caps) return { ...(r.title ? { title: fillCaptures(r.title, caps) } : {}), reason: fillCaptures(r.reason, caps), ownerName: r.ownerName }
  }
  return null
}

/** 所有命中的附加说明(同一句只出现一次)。 */
export function bashPolicyNotes(command: string): string[] {
  const out: string[] = []
  for (const r of all('notes')) {
    const caps = matchPolicy(r.match, command)
    if (!caps) continue
    const line = `${fillCaptures(r.note, caps)}(来自插件「${r.ownerName}」)`
    if (!out.includes(line)) out.push(line)
  }
  return out
}

export interface ResolvedAskpassStep {
  owner: string
  ownerName: string
  id: string
  env: string
  kind: AskpassStepKind
  target: CredentialTarget
  maxAttempts: number
}

/**
 * 这条命令要挂的输入通道。同一个前缀只挂一次(先登记的赢):两个插件抢同一个变量名时,
 * 后套的那层 env 会盖掉先套的,脚本连到的就不是它以为的那条 —— 干脆不让第二条挂上。
 */
export function askpassStepsFor(command: string): ResolvedAskpassStep[] {
  const out: ResolvedAskpassStep[] = []
  const seen = new Set<string>()
  for (const r of all('askpass')) {
    if (seen.has(r.env)) continue
    const caps = matchPolicy(r.match, command)
    if (!caps) continue
    seen.add(r.env)
    const host = r.host ? fillCaptures(r.host, caps).trim() : ''
    const user = r.user ? fillCaptures(r.user, caps).trim() : ''
    // via 不新增枚举值(iOS 旧包按封闭枚举解码);'unparsed' = 核心没自己解析出来源,卡片上不显示。
    const target: CredentialTarget = host
      ? { scope: 'remote', host, ...(user ? { user } : {}), via: 'unparsed' }
      : { scope: 'unknown', ...(user ? { user } : {}), via: 'unparsed' }
    out.push({ owner: r.owner, ownerName: r.ownerName, id: r.id, env: r.env, kind: r.kind, target, maxAttempts: r.maxAttempts })
  }
  return out
}

/**
 * 插件给某类命令接管了 sudo 密码输入(`kind:'sudo'` 的输入步骤)⇒ 那类命令里的 sudo 跑在它说的机器上,
 * 不是这台 Mac。接进 sudo 归属判定(shared/sudo-target 的 `setRemoteSudoResolver`),于是本机的 sudo
 * 注入器不改写它、也不对它弹「这台 Mac 的管理员密码」。它只会把归属挪离本机,红线不受影响。
 */
export function remoteSudoTargetOf(segment: string): CredentialTarget | null {
  return askpassStepsFor(segment).find((s) => s.kind === 'sudo')?.target ?? null
}
setRemoteSudoResolver(remoteSudoTargetOf)
