// git remote 的解析和去凭据 —— 纯函数。给插件看的那份(git-ipc/project-remotes.ts)要去凭据,面板自己列的不用。

/** `git remote -v` → 每个远端一条(只收 fetch 那行)。部分克隆的行尾多一截 `[blob:none]`。 */
export function parseRemoteV(stdout: string): Array<{ name: string; url: string }> {
  const out: Array<{ name: string; url: string }> = []
  for (const line of stdout.split('\n')) {
    const m = /^(\S+)\t(.+?)\s+\(fetch\)(?:\s+\[[^\]]*\])?\s*$/.exec(line)
    if (m) out.push({ name: m[1], url: m[2] })
  }
  return out
}

const NET_SCHEME = /^(?:https?|ssh|git|git\+ssh|ssh\+git|ftps?)$/i

/**
 * 去掉用户名、口令、令牌和查询串。不是网络地址的(本机路径、`file://`、`ext::`)回 null。
 *
 * ⚠️ 看不懂的一律回 null:漏一条插件只是认不出这个项目,放过一条就是把令牌交出去。
 */
export function cleanRemoteUrl(url: string): string | null {
  const u = url.trim()
  if (!u || /[\s\x00-\x1f]/.test(u)) return null
  const full = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(u)
  if (full) {
    const host = full[2].slice(full[2].lastIndexOf('@') + 1)
    // 口令里有没转义的 `/` 时,切出来的「主机」是 `user:pa` 这种 —— 冒号后面不是端口就不认。
    if (!NET_SCHEME.test(full[1]) || !/^(?:[^:[\]]+|\[[0-9a-f:.]+\])(?::\d*)?$/i.test(host)) return null
    return `${full[1]}://${host}${full[3]}`
  }
  if (/^[a-z0-9+.-]+::/i.test(u)) return null
  // scp 写法 `[用户@]主机:路径`:第一个 `/` 之前要有冒号;主机只有一个字母的是 Windows 盘符。
  const scp = /^([^/\\:[\]]+|[^/\\:[\]]*\[[0-9a-f:.]+\]):(.+)$/i.exec(u)
  if (!scp) return null
  const host = scp[1].slice(scp[1].lastIndexOf('@') + 1)
  if (host.length < 2 || /^[^/]*@[^/]*:/.test(scp[2])) return null
  return `${host}:${scp[2]}`
}

const READ_ONLY_REMOTE = new Set(['', 'show', 'get-url', 'prune', 'update'])

/** 这条 git 跑完,remote 名单会不会变。git-run.ts 对每条写命令问一次。 */
export function touchesRemotes(argv: readonly string[]): boolean {
  let i = 0
  while (i < argv.length && argv[i].startsWith('-')) i += argv[i] === '-c' || argv[i] === '-C' ? 2 : 1
  const rest = argv.slice(i + 1)
  switch (argv[i]) {
    case 'init':
    case 'clone':
      return true
    case 'remote':
      return !READ_ONLY_REMOTE.has(rest.find((x) => !x.startsWith('-')) ?? '')
    case 'config':
      return rest.some((x) => /^remote\..+\.url$/i.test(x) || /^remote\./i.test(x) && rest.some((y) => y.endsWith('-section')))
    default:
      return false
  }
}
