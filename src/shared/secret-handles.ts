// 密钥句柄的纯函数层(设计文档)—— 主进程和渲染层共用,
// 不 import electron / node 内建模块。
//
// 三种写法,别混:
//   `$SELENA_SECRET_X`   —— Bash 里用:env 脚本每条命令前现取,命令文本里没有明文
//   `{{secret:X}}`       —— 其他工具参数里用:PreToolUse 在执行前换成明文
//   `⟦secret:X⟧`         —— 用户在输入框里插的那一小块,只是告诉模型「X 已经提供了」
// 输出里替换回来的标记是 `«secret:X»`(和上面三种都不同,模型看到它就知道那是被遮住的值,
// 而不是一个可以再写回参数里的占位符)。

export const SECRET_ENV_PREFIX = 'SELENA_SECRET_'

/** 名字规范:大写字母开头,大写字母/数字/下划线,最长 48。它会变成环境变量名的后半截。 */
const NAME_RE = /^[A-Z][A-Z0-9_]{0,47}$/

/**
 * 把用户/模型给的名字规范化成环境变量能用的形状。`gh-token` → `GH_TOKEN`,
 * 带前缀的 `SELENA_SECRET_GH_TOKEN` → `GH_TOKEN`。规范化之后仍不合法就返回 null。
 */
export function normalizeSecretName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (s.startsWith('$')) s = s.slice(1)
  s = s.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (s.startsWith(SECRET_ENV_PREFIX)) s = s.slice(SECRET_ENV_PREFIX.length)
  return NAME_RE.test(s) ? s : null
}

/** 值短于这个就不做输出脱敏 —— 把输出里每个 "1234" 都换掉会让输出没法读。卡片上会提示。 */
export const MIN_REDACT_LEN = 4
/** 多行值(PEM 私钥)按行拆开逐行替换时,每行至少这么长才替换。 */
const MIN_LINE_PART_LEN = 8
/** 一个值最长多少字节(64 KiB 足够装一份 PEM 证书链)。 */
export const MAX_SECRET_LEN = 64 * 1024

export const placeholderOf = (name: string): string => `{{secret:${name}}}`
export const chipOf = (name: string): string => `⟦secret:${name}⟧`
export const redactMarkOf = (name: string): string => `«secret:${name}»`

const PLACEHOLDER_RE = /\{\{secret:([A-Za-z0-9_]+)\}\}/g

/** 字符串里引用了哪些 `{{secret:X}}`(规范化后的名字,去重)。 */
export function placeholdersIn(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    const n = normalizeSecretName(m[1])
    if (n) out.add(n)
  }
  return [...out]
}

/** 一个值在输出里可能以哪些形态出现,及其替换成的标记。按长度降序,长的先换。 */
export interface RedactRule {
  needle: string
  mark: string
}

function base64Of(s: string): string {
  // 渲染层没有 Buffer;两边都有 TextEncoder + btoa。
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

/**
 * 由 `{name → value}` 生成替换规则:原值、base64(含去掉 `=` 的形态)、URL 编码,多行值再按行拆。
 * 短于 {@link MIN_REDACT_LEN} 的值不出规则。
 */
export function redactRules(entries: ReadonlyArray<readonly [string, string]>): RedactRule[] {
  const rules = new Map<string, string>()
  const add = (needle: string, mark: string, min: number): void => {
    if (needle.length >= min && !rules.has(needle)) rules.set(needle, mark)
  }
  for (const [name, value] of entries) {
    if (value.length < MIN_REDACT_LEN) continue
    const mark = redactMarkOf(name)
    add(value, mark, MIN_REDACT_LEN)
    const b64 = base64Of(value)
    add(b64, mark, MIN_LINE_PART_LEN)
    add(b64.replace(/=+$/, ''), mark, MIN_LINE_PART_LEN)
    const enc = encodeURIComponent(value)
    if (enc !== value) add(enc, mark, MIN_REDACT_LEN)
    if (value.includes('\n')) {
      for (const part of value.split(/\r?\n/)) add(part.trim(), mark, MIN_LINE_PART_LEN)
    }
  }
  return [...rules].map(([needle, mark]) => ({ needle, mark })).sort((a, b) => b.needle.length - a.needle.length)
}

/**
 * 字面替换。`keep` 里的串(文件路径)**原样保留**:先换成哨兵,替换完再换回来 ——
 * 遮的是内容里的值,不是路径(值恰好是路径的一段时,比如把用户名登记成密钥、文件在
 * `/Users/<名字>/…` 下,路径不能被遮成一串点不开的东西)。
 *
 * 哨兵由 \x00 \x01 \x02 拼成:`validSecretValue` 不收这几个控制字符,needle 跨不过去。
 * shell 那层 awk 用的是同一套算法(secret-vault.ts 的 SECRET_ENV_SCRIPT)。
 */
export function redactText(text: string, rules: readonly RedactRule[], keep: readonly string[] = []): string {
  if (rules.length === 0) return text
  let out = text
  const held: Array<[string, string]> = []
  sortKeep(keep).forEach((k, i) => {
    if (!out.includes(k)) return
    const sentinel = `\x00${'\x01'.repeat(i + 1)}\x02`
    out = out.split(k).join(sentinel)
    held.push([sentinel, k])
  })
  for (const r of rules) if (out.includes(r.needle)) out = out.split(r.needle).join(r.mark)
  for (const [sentinel, k] of held) out = out.split(sentinel).join(k)
  return out
}

/** 去空、去重、长的在前(长路径先占住,短的是它前缀时不会把它拆开)。 */
export function sortKeep(keep: readonly string[]): string[] {
  return [...new Set(keep.filter((k) => k.length > 0))].sort((a, b) => b.length - a.length)
}

/**
 * 深度遍历 JSON 形状的值,替换所有字符串里的命中。没有命中时返回**原对象**(同一个引用),
 * 调用方可以用 `!==` 判断有没有改过。`keep` 同 {@link redactText}。
 */
export function redactDeep<T>(value: T, rules: readonly RedactRule[], keep: readonly string[] = []): T {
  if (rules.length === 0) return value
  return mapStrings(value, (s) => redactText(s, rules, keep))
}

/** 把明文换回 `{{secret:X}}`(给权限卡看的那一份入参用)。 */
export function unsubstituteDeep<T>(value: T, entries: ReadonlyArray<readonly [string, string]>): T {
  const rules = [...entries]
    .filter(([, v]) => v.length >= MIN_REDACT_LEN)
    .map(([n, v]) => ({ needle: v, mark: placeholderOf(n) }))
    .sort((a, b) => b.needle.length - a.needle.length)
  if (rules.length === 0) return value
  return mapStrings(value, (s) => redactText(s, rules))
}

/**
 * 把 `{{secret:X}}` 换成明文。`lookup` 拿不到的名字收进 `missing`,原样留着占位符。
 * 没有占位符时 `value` 原样返回(同一个引用)。
 */
export function substituteDeep<T>(value: T, lookup: (name: string) => string | undefined): { value: T; missing: string[] } {
  const missing = new Set<string>()
  const out = mapStrings(value, (s) =>
    s.includes('{{secret:')
      ? s.replace(PLACEHOLDER_RE, (whole, raw: string) => {
          const n = normalizeSecretName(raw)
          const v = n ? lookup(n) : undefined
          if (v === undefined) {
            missing.add(n ?? raw)
            return whole
          }
          return v
        })
      : s
  )
  return { value: out, missing: [...missing] }
}

function mapStrings<T>(value: T, f: (s: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return f(v)
    if (Array.isArray(v)) {
      let changed = false
      const arr = v.map((x) => {
        const y = walk(x)
        if (y !== x) changed = true
        return y
      })
      return changed ? arr : v
    }
    if (v && typeof v === 'object') {
      let changed = false
      const obj: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        const y = walk(x)
        if (y !== x) changed = true
        obj[k] = y
      }
      return changed ? obj : v
    }
    return v
  }
  return walk(value) as T
}

// ── 粘贴识别(输入框):像不像一个 token ─────────────────────────────────────────

const KNOWN_TOKEN_RES: RegExp[] = [
  /^gh[pousr]_[A-Za-z0-9]{30,}$/, // GitHub
  /^github_pat_[A-Za-z0-9_]{40,}$/,
  /^glpat-[A-Za-z0-9_-]{20,}$/, // GitLab
  /^sk-[A-Za-z0-9_-]{20,}$/, // OpenAI / Anthropic(sk-ant-…)
  /^xox[abposr]-[A-Za-z0-9-]{10,}$/, // Slack
  /^AKIA[0-9A-Z]{16}$/, // AWS access key id
  /^AIza[0-9A-Za-z_-]{35}$/, // Google API key
  /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/, // JWT
  /^-----BEGIN [A-Z ]*PRIVATE KEY-----/ // PEM 私钥
]

/**
 * 粘贴进输入框的这一段像不像一个凭据。只认**整段就是一个串**的情况(粘一大段日志里夹着
 * token 不拦,那种多半是在贴报错)。已知前缀直接认;没有前缀的要求 ≥ 24 字符、无空白、
 * 至少三类字符(大写/小写/数字/符号)且香农熵 ≥ 3.5 bit/字符。路径和 URL 排除。
 */
export function looksLikeSecret(raw: string): boolean {
  const s = raw.trim()
  if (s.length < 16 || s.length > MAX_SECRET_LEN) return false
  if (KNOWN_TOKEN_RES.some((re) => re.test(s))) return true
  if (/\s/.test(s) || s.length < 24) return false
  if (/^(https?:\/\/|\/|~\/|\.\.?\/)/.test(s) || s.includes('://')) return false
  // 相对路径 + 行号(`src/a/b.tsx:533`)—— 以文件扩展名收尾就不是凭据。不能简单地按「含 /」
  // 排除:base64 形态的密钥(AWS secret access key)里本来就有 /。
  if (/\.[A-Za-z][A-Za-z0-9]{0,5}(:\d+){0,2}$/.test(s)) return false
  // 纯十六进制 40/64 位多半是 git sha / 哈希,不是凭据。
  if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(s)) return false
  const classes = [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(s)).length
  if (classes < 3) return false
  return shannonEntropy(s) >= 3.5
}

function shannonEntropy(s: string): number {
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let h = 0
  for (const c of counts.values()) {
    const p = c / s.length
    h -= p * Math.log2(p)
  }
  return h
}

/** 给名字栏一个默认建议:认得出来源就用来源名。 */
export function suggestSecretName(raw: string): string {
  const s = raw.trim()
  if (/^(gh[pousr]_|github_pat_)/.test(s)) return 'GITHUB_TOKEN'
  if (/^glpat-/.test(s)) return 'GITLAB_TOKEN'
  if (/^sk-ant-/.test(s)) return 'ANTHROPIC_API_KEY'
  if (/^sk-/.test(s)) return 'OPENAI_API_KEY'
  if (/^xox/.test(s)) return 'SLACK_TOKEN'
  if (/^AKIA/.test(s)) return 'AWS_ACCESS_KEY_ID'
  if (/^AIza/.test(s)) return 'GOOGLE_API_KEY'
  if (/^eyJ/.test(s)) return 'JWT'
  if (/PRIVATE KEY/.test(s)) return 'PRIVATE_KEY'
  return 'TOKEN'
}
