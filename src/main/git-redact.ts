// 命令日志里的凭据脱敏 —— 纯函数,给 main/git-proc-log.ts 用。
//
// ## 为什么需要:我们自己从不传 URL,但 git 会把它回显出来
//
// 联网那几条的参数里只有**远端名**(`safeRemote` 只放行 `[A-Za-z0-9._-]`),所以 argv 本身是
// 干净的。真正的泄漏点是 **git 的报错**:
//
//   fatal: unable to access 'https://user:ghp_xxxxxxxx@github.com/o/r.git/': …
//
// 这一行会原样进 process buffer,而那个面板是要给人看、也可能被截图贴出来的。
//
// ## ⚠️ 误伤和漏网一样坏
//
// 漏网是泄密;**误伤是让日志读不懂** —— 一个被打成 `***` 的分支名会让人以为自己看错了命令,
// 而 `$` 面板存在的全部意义就是"看到真正跑的是什么"。所以每条规则都窄:
// 宁可漏掉一种没见过的 token 形状,也不碰 `origin/feature@2`、`user@host:path`、邮箱。

/** 一次脱敏的结果。`redacted` 必须报出来 —— 「本来就没有 token」和「被抹掉了」不能长得一样。 */
export interface Redacted {
  text: string
  redacted: boolean
}

/**
 * 逐条都窄,且都锚在**只可能属于凭据**的形状上。
 *
 * ⚠️ 加新规则前先想清楚它会不会命中一个普通标识符 —— 见文件头那条「误伤和漏网一样坏」。
 */
const RULES: { re: RegExp; to: string }[] = [
  // ① URL 里的 user:password@host。最主要的一条。
  //    锚点是 `://` 和 `@` 之间**恰好一个冒号**,所以 `ssh://git@host`(没有冒号密码段)不命中,
  //    `https://github.com/a/b@v2`(@ 在路径里、前面没有 ://user:pass)也不命中。
  { re: /(\bhttps?:\/\/)([^/@\s:]+):([^/@\s]+)@/gi, to: '$1$2:***@' },
  // ② GitHub 的几种 token。前缀是官方保留的,不会撞上普通词。
  { re: /\bgh[pousr]_[A-Za-z0-9_]{16,}/g, to: 'ghX_***' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{16,}/g, to: 'github_pat_***' },
  // ③ GitLab:personal access token 与 runner token。
  { re: /\bglpat-[A-Za-z0-9_-]{16,}/g, to: 'glpat-***' },
  { re: /\bglrt-[A-Za-z0-9_-]{16,}/g, to: 'glrt-***' },
  // ④ 显式的 Authorization 头(有些 http.extraHeader 配置会让它出现在报错里)。
  { re: /\b(Authorization:\s*(?:Bearer|Basic)\s+)\S+/gi, to: '$1***' }
]

/**
 * 抹掉一段文本里的凭据。
 *
 * ⚠️ **不要拿它去处理 `cwd`** —— 本地路径正是要给他看的东西(纪律②:给命令、路径、行号)。
 */
export function redactSecrets(text: string): Redacted {
  if (!text) return { text, redacted: false }
  let out = text
  for (const { re, to } of RULES) {
    // 每条规则各自重置 lastIndex —— 上面那些是 /g 的,复用同一个 RegExp 对象会带状态。
    re.lastIndex = 0
    out = out.replace(re, to)
  }
  return { text: out, redacted: out !== text }
}

/** argv 逐个过一遍。任一元素被动过,整条就算 `redacted`。 */
export function redactArgv(argv: readonly string[]): { argv: string[]; redacted: boolean } {
  let any = false
  const out = argv.map((a) => {
    const r = redactSecrets(a)
    if (r.redacted) any = true
    return r.text
  })
  return { argv: out, redacted: any }
}
