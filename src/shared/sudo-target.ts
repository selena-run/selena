// ─────────────────────────────────────────────────────────────────────────────
// sudo-target —— 「这条命令里的 `sudo`,到底在**哪台机器**上执行?」
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么需要这个:`containsBareSudo` / `isRedlineBash` 都是**纯文本匹配**,它们只知道
// "这串字符里有 sudo",不知道这个 sudo 属于谁。范围从「本机 sudo」扩到「任何机器上的
// 凭据」之后(设计文档 v0.2 §6.1/§6.2),
// 这个区别有三个地方会要命:
//
//  ① **卡片写谁的名字**:用户以为在给这台 Mac 的密码,实际发给了一台线上机器 —— 这是
//     范围扩大之后最大的新增风险,凭据卡必须说清目标主机。
//  ② **挂哪条通道**:本机 sudo 挂本机 unix socket;ssh 对端的 sudo 要 `ssh -R` 把 socket
//     转过去(`main/sudo-askpass-ssh.ts`)。挂错 = 挂了个远端连不上的 socket。
//  ③ **按谁的红线拦**:一条 `<中转脚本> <线上机> <账户> -c 'sudo systemctl restart x'`
//     会被当成本机提权拦下,于是现实中的绕法是把命令写进文件用 `-f` 传 —— 红线对那条
//     链路**整体失效**。要修这个洞,第一步就是能判出归属。
//
// ⚠️ 这是**判定**,不是解析器。shell 的真实语法(嵌套替换、heredoc、`eval`)这里不打算
//    全覆盖 —— 判不准时返回 `scope: 'unknown'`,调用方按**最保守**那条路走(不注入、
//    卡片上如实说"无法确定目标机器"),而不是赌一把猜成 local。

/**
 * 一次凭据请求要的是什么东西。`sudo` 是主线,其余几种是 §2「凭据种类」留的位置。
 * `'secret'` 是 agent 主动要的有名字的密钥(token / API key,设计文档)——
 * 不发往哪台机器,卡片上画的是名字和用途,不画「发往」。
 */
export type CredentialKind = 'sudo' | 'ssh-password' | 'passphrase' | 'mfa' | 'secret'

/** 这次凭据请求发往哪台机器 —— 卡片上必须画出来的那几个字。 */
export interface CredentialTarget {
  /**
   * `'local'`  = agent 宿主自己这台机器(本机 Bash 直接 sudo);
   * `'remote'` = 另一台机器(ssh 对端 / colima VM / 中转机后面的目标机);
   * `'unknown'`= 判不准。**调用方必须当成"可能是任何一台"处理**,不许退化成 local。
   */
  scope: 'local' | 'remote' | 'unknown'
  /** 显示用的机器标识:ssh 的目标、`colima:<profile>`、插件说的机器名。local 时缺席(调用方填本机名)。 */
  host?: string
  /** 远端登录用户(`user@host` 的前半段、插件从命令里认出的账户)。拿不到就缺席。 */
  user?: string
  /**
   * 怎么判出来的。卡片上不显示,但排查误判时这是第一个要看的东西。
   *
   * `'node'`:sudo 判定本身发生在 N 注入器(P2)所在的那台执行节点(colima VM)内部 ——
   * 这是**唯一**一种"归属判定跑在非控制面机器上"的情形,所以它天然是 `scope: 'remote'`
   * (相对 Mac 控制面而言),即使 `sudoTargetOf()` 在那台 VM 本地算出来的是 `direct`。
   *
   * `'unparsed'`:核心自己没解析出来源 —— 归属是插件说的({@link setRemoteSudoResolver}),或者干脆判不出。
   * (老版本还发过一个中转机专用的取值;iOS 那边 `via` 是宽松的字符串,不认识的值照样解码。)
   */
  via: 'direct' | 'ssh' | 'colima' | 'mixed' | 'unparsed' | 'node'
}

/** 凭据卡标题用的那几个字 —— 桌面端和 iOS 端必须说同一句话。 */
export function credentialKindLabel(kind: CredentialKind | undefined): string {
  switch (kind) {
    case 'mfa':
      return '一次性验证码'
    case 'ssh-password':
      return '登录密码'
    case 'passphrase':
      return '密钥口令'
    case 'secret':
      return '密钥'
    default:
      return '管理员密码'
  }
}

/**
 * 「这次凭据发往哪台机器」的人话 —— 卡片上最该先被看见的一行(§6.1)。
 *
 * ⚠️ 判不准(或老客户端没带这个字段)时**必须说"未知"**,不许写成"这台电脑"。
 *    把目标说错的后果是用户把本机密码交给一台第三方机器,而这恰恰是无法事后补救的那类错。
 */
export function describeCredentialTarget(target: CredentialTarget | undefined): string {
  if (!target || target.scope === 'unknown') return '目标机器未知'
  const who = target.user ? `${target.user}@` : ''
  if (target.scope === 'local') return `这台电脑(${who}${target.host ?? '本机'})`
  return `${who}${target.host ?? '远程机器'}`
}

/**
 * 「sudo 作为一个独立的词出现」。**每次返回新的正则** —— 带 `g` 的正则有 `lastIndex`
 * 状态,共享一个实例就得在每个使用点记得清零,而漏清一次的症状是"偶尔匹配不到",
 * 极难复现。这里用造一个新的换掉那个脚手架。
 */
export function sudoWordRegex(): RegExp {
  return /(^|[\s;&|])sudo(\s)/g
}

/**
 * 「命令里**提到**了一个独立的 sudo 词」—— 宽松判定,**不再**和改写位置对齐(2026-12-13 起)。
 *
 * 今天只剩 host-exec 的 B 族密码提示探测用它当"要不要武装"的闸:那条路不改写命令,只盯着 pty
 * 输出里有没有密码提示符,多武装一次的代价是零。**决定改写命令**的一律用 {@link sudoCommandSites}。
 */
export function containsBareSudo(command: string): boolean {
  return sudoWordRegex().test(command)
}

// ── 命令位置上的 sudo(改写 `-A` 的唯一依据)───────────────────────────────────
//
// ⚠️ 2026-12-13 之前改写用的是 `sudoWordRegex`:前面是空白就算。结果 heredoc 正文、
//    `git commit -m "…sudo…"`、`echo 要先 sudo 一下` 里的字面 sudo 全被插上 ` -A` —— 不报错,
//    内容被**悄悄改掉**(当天一条提交信息就这么被改坏了,四处 `sudo` 变 `sudo -A`)。
//
// 所以收窄成"shell 真的会把它当命令执行的那个位置":不在引号里、不在 heredoc 正文里、不在注释里,
// 并且是一条简单命令的命令词 —— 前面只允许变量赋值、保留字(if/then/do/{/! …)和少数**把后面的
// 词当命令跑**的包装命令(env/nohup/time/xargs/timeout/nice …,连同它们的选项)。
//
// 代价(刻意的):`sh -c "a; sudo b"` 这种藏在引号里的嵌套 sudo 不再自动加 `-A`,sudo 会照旧报
// 「a terminal is required」—— 诚实的失败。改写**文本**的错没有任何症状,两害取其轻。
// 不是通用 shell 解析器:`$(…)`/反引号里的 sudo 不认(原来的正则也不认,不是新缺口)。

/** 后面那个词还在命令位置上的保留字。 */
const CMD_POSITION_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time'])
/** 把后面的词当命令执行的包装命令。它们的 `-x` 选项和数字参数(`nice -n 5`、`timeout 30s`)跳过。 */
const COMMAND_WRAPPERS = new Set(['env', 'nohup', 'exec', 'command', 'nice', 'xargs', 'timeout', 'stdbuf', 'caffeinate', 'time'])

const isAssignment = (raw: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)
const isWrapperArg = (raw: string): boolean => raw.startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(raw) || isAssignment(raw)

/**
 * 命令里每个"shell 会当命令执行的 `sudo`"的起始下标(指向 `s`)。没有就是空数组。
 * 要求 `sudo` 后面紧跟空格/制表符(光杆 `sudo` 不是一次提权调用,和原正则的 `sudo\s` 对齐)。
 */
export function sudoCommandSites(command: string): number[] {
  const sites: number[] = []
  const n = command.length
  /** 'start' = 下一个词是命令词;'wrapper' = 在包装命令的参数区里,还可能遇到命令词;'args' = 普通参数。 */
  let pos: 'start' | 'wrapper' | 'args' = 'start'
  const heredocs: { delim: string; stripTabs: boolean }[] = []
  let i = 0

  /** 从 i 读一个词(引号/转义/`$(…)`/反引号感知),返回 [原文, 是否纯字面(无引号无转义)]。 */
  const readWord = (): { raw: string; plain: boolean } => {
    const start = i
    let plain = true
    while (i < n) {
      const c = command[i]
      if (c === ' ' || c === '\t' || c === '\n' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '<' || c === '>') break
      if (c === '\\') {
        plain = false
        i += 2
        continue
      }
      if (c === "'") {
        plain = false
        const end = command.indexOf("'", i + 1)
        i = end < 0 ? n : end + 1
        continue
      }
      if (c === '"') {
        plain = false
        i++
        while (i < n && command[i] !== '"') i += command[i] === '\\' ? 2 : 1
        i++
        continue
      }
      if (c === '`') {
        plain = false
        i++
        while (i < n && command[i] !== '`') i += command[i] === '\\' ? 2 : 1
        i++
        continue
      }
      if (c === '$' && command[i + 1] === '(') {
        plain = false
        let depth = 0
        while (i < n) {
          const d = command[i]
          if (d === '(') depth++
          else if (d === ')' && --depth === 0) break
          else if (d === "'" ) {
            const end = command.indexOf("'", i + 1)
            i = end < 0 ? n : end
          } else if (d === '\\') i++
          i++
        }
        i++
        continue
      }
      i++
    }
    return { raw: command.slice(start, Math.min(i, n)), plain }
  }

  /** 换行之后:把挂起的 heredoc 正文整段跳过(正文里的任何东西都不是命令)。 */
  const skipHeredocBodies = (): void => {
    for (let h = heredocs.shift(); h && i < n; h = heredocs.shift()) {
      const { delim, stripTabs } = h
      while (i < n) {
        const eol = command.indexOf('\n', i)
        const lineEnd = eol < 0 ? n : eol
        let line = command.slice(i, lineEnd)
        if (stripTabs) line = line.replace(/^\t+/, '')
        i = eol < 0 ? n : eol + 1
        if (line === delim) break
      }
    }
  }

  while (i < n) {
    const c = command[i]
    if (c === ' ' || c === '\t') {
      i++
      continue
    }
    if (c === '\\' && command[i + 1] === '\n') {
      i += 2
      continue
    }
    if (c === '\n') {
      i++
      skipHeredocBodies()
      pos = 'start'
      continue
    }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') {
      i++
      pos = 'start'
      continue
    }
    if (c === '#') {
      const eol = command.indexOf('\n', i)
      i = eol < 0 ? n : eol
      continue
    }
    if (c === '<' || c === '>') {
      // 重定向:操作符本身 + 它的目标词,都不改变"下一个词是不是命令词"。
      if (command.startsWith('<<<', i)) {
        i += 3
        while (command[i] === ' ' || command[i] === '\t') i++
        readWord()
        continue
      }
      if (command.startsWith('<<', i)) {
        i += 2
        const stripTabs = command[i] === '-'
        if (stripTabs) i++
        while (command[i] === ' ' || command[i] === '\t') i++
        const { raw } = readWord()
        heredocs.push({ delim: raw.replace(/['"\\]/g, ''), stripTabs })
        continue
      }
      i++
      if (command[i] === '>' || command[i] === '&' || command[i] === '|') i++
      while (command[i] === ' ' || command[i] === '\t') i++
      readWord()
      continue
    }

    const wordStart = i
    const { raw, plain } = readWord()
    if (raw.length === 0) {
      i++ // 防御:readWord 一个字符都没吃(不该发生),别死循环
      continue
    }
    if (pos === 'args') continue
    if (plain && raw === 'sudo') {
      if (command[i] === ' ' || command[i] === '\t') sites.push(wordStart)
      pos = 'args'
      continue
    }
    if (pos === 'start') {
      if (isAssignment(raw) || (plain && CMD_POSITION_KEYWORDS.has(raw))) continue
      pos = plain && COMMAND_WRAPPERS.has(basename(raw)) ? 'wrapper' : 'args'
      continue
    }
    // pos === 'wrapper'
    if (isWrapperArg(raw) || (plain && COMMAND_WRAPPERS.has(basename(raw)))) continue
    pos = 'args'
  }
  return sites
}

/** 给每个命令位置上的 `sudo` 插上 ` -A`({@link sudoCommandSites} 认出来的那些,别处一个字节不动)。 */
export function addSudoAskpassFlag(command: string): string {
  const sites = sudoCommandSites(command)
  let out = command
  for (let k = sites.length - 1; k >= 0; k--) {
    const at = sites[k] + 'sudo'.length
    out = `${out.slice(0, at)} -A${out.slice(at)}`
  }
  return out
}

/**
 * 「这串字符里**提到**了 sudo/doas」—— 比 {@link sudoCommandSites} **松得多**,两者刻意不同:
 *
 *  · `sudoCommandSites` 决定的是「要不要改写这条命令、改哪几处」,只认 shell 真会执行的那个
 *    位置 —— 改写和闸用的是同一份结果,不会出现"开了会话却没改写命令"。
 *  · 这一个决定的是「要不要去判归属」。漏判的代价大得多:`<中转脚本> h <账户> -c 'sudo x'` 里
 *    `sudo` 前面是**引号**不是空白,前者认不出来 —— 于是一条远端提权在归属判定里直接消失。
 *    所以这里把引号和左括号也算作词边界,宁可多看一眼。
 *
 * 一并认 `doas`:红线那边(permission-core)一直把两者同等对待,归属判定没理由只认一半。
 */
export function mentionsSudo(command: string): boolean {
  return /(^|[\s;&|('"`])(sudo|doas)(\s|$)/.test(command)
}

/**
 * 「这条命令自己会把环境变量清空」—— `env -i` / `env --ignore-environment` / `env -`(POSIX
 * 里等价于 `-i`)。
 *
 * ━━ 为什么这件事值得单判一下 ━━
 *
 * askpass 通道**整条都挂在环境变量上**:`SUDO_ASKPASS` 指向 helper,`SELENA_ASKPASS_SOCK`
 * 告诉 helper 往哪个 socket 连。用户自己写了 `env -i sudo …` 的话,`wrapSudoCommand` 外面
 * 设的那两个变量在 `sudo` 真正启动**之前**就被擦掉了,`sudo -A` 只会报
 * 「sudo: no askpass program specified」—— 和 §7.1 那条归属闸要防的是同一种坏:
 * 把「这条路我们没覆盖」伪装成「你的配置坏了」。
 *
 * 所以判出来就**不挂通道、不改写命令**,原样放行退回没有这个功能时的行为(sudo 自己去要
 * tty)。误判的代价是少一次弹卡,方向是安全的那一边。
 *
 * ⚠️ 只认 `env` 这一种写法。`/usr/bin/env -i`、`command env -i`、变量赋值里套的 ——
 *    认不出来就是认不出来,不要为了多认两种把正则写成猜谜。真漏了,症状仍然是那句
 *    「no askpass program specified」,不是更坏的东西。
 */
export function stripsEnvironment(command: string): boolean {
  // `-i` 可能在一簇短选项里(`env -iu FOO`),也可能是光杆 `-`。
  return /(^|[\s;&|('"`])env\s+(--ignore-environment\b|-(?=\s)|-[A-Za-z]*i)/.test(command)
}

/**
 * 按 shell 的「命令分隔符」切段,**引号内的分隔符不算**。
 *
 * 不引号感知的话,`ssh host 'a; sudo b'` 会被切成两段,第二段的首个词是 `sudo`,
 * 于是一条远端命令被判成本机提权 —— 这正是 §6.2 要修的那类误判。
 */
export function splitShellSegments(command: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      // 双引号里的 `\x` 是转义;单引号里没有转义,反斜杠就是个普通字符。
      if (quote === '"' && c === '\\' && i + 1 < command.length) {
        cur += c + command[i + 1]
        i++
        continue
      }
      if (c === quote) quote = null
      cur += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      cur += c
      continue
    }
    if (c === '\\' && i + 1 < command.length) {
      cur += c + command[i + 1]
      i++
      continue
    }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      out.push(cur)
      cur = ''
      continue
    }
    cur += c
  }
  out.push(cur)
  return out.map((s) => s.trim()).filter((s) => s.length > 0)
}

/**
 * 切词 + 脱一层引号。只够用来认命令头和几个位置参数,不是通用 shell 词法分析。
 *
 * 导出给 `sudo-askpass-ssh.ts`(P4,S 注入器)复用:`ssh` 把 argv 里 host 之后的元素
 * 按空格拼回去发给对端 shell,这里脱引号后 `.join(' ')` 近似还原的正是那同一段文本——
 * 用它来重建"对端真正收到的命令",比对原始字符串做带位置的切片更贴近 ssh 自己的语义。
 */
export function tokenize(segment: string): string[] {
  const out: string[] = []
  let cur = ''
  let has = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]
    if (quote) {
      if (quote === '"' && c === '\\' && i + 1 < segment.length) {
        cur += segment[i + 1]
        i++
        continue
      }
      if (c === quote) {
        quote = null
        continue
      }
      cur += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      has = true
      continue
    }
    if (c === '\\' && i + 1 < segment.length) {
      cur += segment[i + 1]
      i++
      continue
    }
    if (/\s/.test(c)) {
      if (cur || has) out.push(cur)
      cur = ''
      has = false
      continue
    }
    cur += c
  }
  if (cur || has) out.push(cur)
  return out
}

export function basename(p: string): string {
  const i = p.lastIndexOf('/')
  return i < 0 ? p : p.slice(i + 1)
}

/** `ssh` 里这些短选项**后面跟一个值**,找目标主机时要连值一起跳过。 */
const SSH_FLAGS_WITH_VALUE = new Set([
  'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'Q', 'R', 'S', 'W', 'w'
])

/** 解析 `ssh [选项…] [user@]host [命令…]` 挖出的完整结构,给"重写这条命令"的调用方用。 */
export interface SshInvocation {
  host: string
  user?: string
  /** host 前面的所有 token(ssh 自己除外),原样保留——插入新选项时跟在它们后面即可。 */
  optionTokens: string[]
  /**
   * host 之后的所有 token。`ssh` 自己会把这些按空格拼回去发给对端 shell,
   * 所以 `.join(' ')` 就是对端真正收到的那段文本(脱引号后的近似值,见 `tokenize` 的文档)。
   */
  remoteTokens: string[]
}

/**
 * 从 `ssh [选项…] [user@]host [命令…]` 里挖出 host/user,以及"重写"要用的选项/远端 token。
 * 挖不到(没有裸主机、或疑似把某个带值选项的值误当主机)返回 null。
 *
 * `sshTarget`(归属判定)和 `wrapSshSudoCommand`(P4,S 注入器的命令改写)共用这一次扫描——
 * 两边对"host 在哪"的判法必须逐字一致,分开维护迟早会在边界情况上长出分歧。
 */
export function parseSshInvocation(tokens: string[]): SshInvocation | null {
  let user: string | undefined
  const optionTokens: string[] = []
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === '--') {
      optionTokens.push(t)
      continue
    }
    if (t.startsWith('-')) {
      optionTokens.push(t)
      // `-l <user>` 是另一种写法的登录名,要记下来。
      if (t === '-l' && i + 1 < tokens.length) {
        user = tokens[i + 1]
        optionTokens.push(tokens[i + 1])
        i++
        continue
      }
      // `-p 22` 要跳两个;`-p22`(粘连)和 `-tt`(无值)只跳自己。
      if (t.length === 2 && SSH_FLAGS_WITH_VALUE.has(t[1]) && i + 1 < tokens.length) {
        optionTokens.push(tokens[i + 1])
        i++
      }
      continue
    }
    // 认出来的"主机"是 `sudo`/`doas` 本身 ⇒ 几乎肯定是我们的选项表漏了一个带值的参数,
    // 把它的值当成了主机。这种时候说"不知道"(调用方不注入)比报一个编出来的主机名安全。
    if (t === 'sudo' || t === 'doas') return null
    const at = t.lastIndexOf('@')
    const host = at > 0 ? t.slice(at + 1) : t
    const resolvedUser = at > 0 ? t.slice(0, at) : user
    return {
      host,
      ...(resolvedUser ? { user: resolvedUser } : {}),
      optionTokens,
      remoteTokens: tokens.slice(i + 1)
    }
  }
  return null
}

/** 从 `ssh [选项…] [user@]host [命令…]` 里挖出 host/user。挖不到返回 null。 */
function sshTarget(tokens: string[]): { host: string; user?: string } | null {
  const inv = parseSshInvocation(tokens)
  return inv ? { host: inv.host, ...(inv.user ? { user: inv.user } : {}) } : null
}

/** 一段命令里的 sudo 归谁。段内没有 sudo 的话调用方不会问到这儿。 */
function classifySegment(segment: string): CredentialTarget {
  const tokens = tokenize(segment)
  // 跳过前导的环境变量赋值(`FOO=bar cmd …`)和 `env`。
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++
  if (tokens[i] === 'env') {
    i++
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++
  }
  const rest = tokens.slice(i)
  const head = basename(rest[0] ?? '')

  if (head === 'ssh' || head === 'slogin') {
    const t = sshTarget(rest)
    return t ? { scope: 'remote', via: 'ssh', host: t.host, ...(t.user ? { user: t.user } : {}) } : { scope: 'unknown', via: 'ssh' }
  }

  // `colima ssh [--profile p] -- sudo …`。只有 `ssh` 子命令才是"到 VM 里执行",
  // `colima start` 之类是在**本机**跑的(而且那条正是本功能最早的由来)。
  if (head === 'colima') {
    if (rest[1] !== 'ssh') return { scope: 'local', via: 'direct' }
    const pi = rest.findIndex((t) => t === '--profile' || t === '-p')
    const profile = pi >= 0 ? rest[pi + 1] : undefined
    return { scope: 'remote', via: 'colima', host: profile ? `colima:${profile}` : 'colima' }
  }

  // 核心认不出的远程启动器(中转脚本之类):插件给这类命令接管了 sudo 密码输入,就说明这段里的
  // sudo 跑在它说的那台机器上。只在核心自己的判定之后问 —— 核心认得的(ssh / colima)插件改不了。
  const ext = remoteSudoResolver?.(segment)
  if (ext) return ext

  return { scope: 'local', via: 'direct' }
}

function sameTarget(a: CredentialTarget, b: CredentialTarget): boolean {
  return a.scope === b.scope && a.host === b.host && a.user === b.user
}

/**
 * 判定一条命令里的 `sudo` 在哪台机器上执行。
 *
 * @returns 命令里压根没有独立的 `sudo` 词时返回 `null`(调用方不该走凭据那条路)。
 *          多个 sudo 落在不同机器上时返回 `scope:'unknown', via:'mixed'` ——
 *          **一条命令对应一张卡、一台目标机**是 §6.1 的硬要求,混着的情况宁可说不知道。
 */
export function sudoTargetOf(command: string): CredentialTarget | null {
  const segments = splitShellSegments(command).filter(mentionsSudo)
  if (segments.length === 0) return null
  const sites = segments.map(classifySegment)
  const first = sites[0]
  if (sites.every((s) => sameTarget(s, first))) return first
  return { scope: 'unknown', via: 'mixed' }
}

/**
 * 核心认不出的远程启动器从这里接进来:给一段命令(已按分隔符切好),说出它里面的 sudo 在哪台机器上;
 * 不认识就回 null,接着按本机算。
 *
 * 只有主进程会设(main/bash-policy.ts:插件声明了 `kind:'sudo'` 的输入步骤、且这段命中了它)。
 * 它只会把归属从「本机」改成「别的机器 / 判不出」—— 于是本机的 sudo 注入器不改写这条命令、
 * 不把这台 Mac 的密码卡弹给一条远端提权;红线照旧由 `mentionsSudo` 判,不受它影响。
 */
let remoteSudoResolver: ((segment: string) => CredentialTarget | null) | null = null

export function setRemoteSudoResolver(fn: ((segment: string) => CredentialTarget | null) | null): void {
  remoteSudoResolver = fn
}
