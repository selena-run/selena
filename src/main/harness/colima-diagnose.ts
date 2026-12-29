// ─────────────────────────────────────────────────────────────────────────────
// colima 节点起不来时「把失败翻成人话」的那一层:凭证自检、ssh 连不上的分类、端口自愈的账。
// ─────────────────────────────────────────────────────────────────────────────
//
// 2026-10-31(A3)从 colima-node.ts 原样搬出来。全是纯函数:输入是一段 ssh 输出 / 一份账,
// 输出是一个分类或一句给人看的话。真去跑探针、真去 kill 的那一半(startNode、reclaimLocalPort、
// vmDownError)留在 colima-node.ts。
//
// 调用方**照旧从 `./colima-node` import**(那边原样转出口),理由同 colima-ssh.ts 文件头。

import {
  BUNDLE,
  MIN_OAUTH_TOKEN_BYTES,
  VM_CREDENTIALS_JSON,
  VM_OAUTH_TOKEN,
  type ColimaTarget
} from './colima-ssh'

// ── A2:VM 内 Claude 凭证自检 ──────────────────────────────────────────────────
//
// 为什么要专门探一次:远端启动命令里那句注入 `CLAUDE_CODE_OAUTH_TOKEN` 的 `if`
// 在两个文件都不在时**不会让启动失败** —— 变量压根没被 export,节点照样起、`/health` 照样 200、
// 隧道照样通。坏就坏在这之后:每一轮 `query()` 都在 VM 里认证失败,而失败原因要穿过
// ssh → ws → 翻译层才到用户眼前,那时它早已面目全非(H4e 就是这么找了半天)。
// 所以在**连上去之前**问一句,拿不到就当场停下并说清楚该去 VM 里干什么。
//
// ⚠️ 只有用 Claude 登录的那条引擎记录才问(colima-node 的 `colimaBackend.connect`),问不过也只断它自己:
//    同一台 VM 上的 Codex、文件树、Git 都不靠这份登录。

/**
 * 探 VM 内凭据的 shell 命令。输出**只有一行**,五种形态:
 *
 * | 输出            | 含义                                                    |
 * |-----------------|---------------------------------------------------------|
 * | `login <字节>`  | `.credentials.json` 有内容 —— `claude auth login` 登过,会自动续期 |
 * | `token <字节>`  | 只有老的 `.oauth-token` —— 能用,但到期不会自己续          |
 * | `empty-login`   | `.credentials.json` 在但零字节(上次授权没走完)          |
 * | `empty`         | `.oauth-token` 在但零字节                                |
 * | `missing`       | 两个都不在                                                |
 *
 * ★ 这个 if/elif 的顺序**就是优先级**,必须和 `buildRemoteNodeCommand` 里那个
 *   「`.credentials.json` 在就一个字节 env 都不注入」的 `if` **同向** —— 否则探针说"没问题"
 *   而启动命令走的是另一条路,自检就成了摆设。
 *
 * 刻意**不回显文件内容**,也不跑 `claude auth status`:
 *  · 内容是凭据,一旦进 stdout 就会落进日志/终端回滚缓冲;字节数够判空、且泄露不了什么。
 *  · `claude auth status` 需要先把 env 摆对(裸跑一律回 `loggedIn:false`,实测),用它判等于
 *    在探自己有没有把 env 拼对,答非所问。
 */
export function buildCredentialProbeCommand(opts?: { credentialsPath?: string; tokenPath?: string }): string {
  const { credentialsPath = VM_CREDENTIALS_JSON, tokenPath = VM_OAUTH_TOKEN } = opts ?? {}
  return (
    `c=${credentialsPath}; t=${tokenPath}; ` +
    `if [ -s "$c" ]; then echo "login $(wc -c < "$c" | tr -d " ")"; ` +
    `elif [ -f "$c" ]; then echo empty-login; ` +
    `elif [ -s "$t" ]; then echo "token $(wc -c < "$t" | tr -d " ")"; ` +
    `elif [ -f "$t" ]; then echo empty; ` +
    `else echo missing; fi`
  )
}

export interface CredentialProbe {
  kind: 'login' | 'token' | 'empty-login' | 'empty' | 'missing' | 'unknown'
  /** 文件字节数;只有 `login`/`token` 有值。 */
  bytes: number | null
  /** 探针那一行的原文(`unknown` 时截到 60 字,拿来给人看)。 */
  raw: string
}

/** 把探针那一行解成结构。解析和判断分开:向导要拿 kind 显示"登过没",启动闸只要"行不行"。 */
export function parseCredentialProbe(raw: string): CredentialProbe {
  const line = raw.trim().split('\n').pop()?.trim() ?? ''
  const m = /^(login|token)\s+(\d+)$/.exec(line)
  if (m) return { kind: m[1] as 'login' | 'token', bytes: Number(m[2]), raw: line }
  if (line === 'empty-login' || line === 'empty' || line === 'missing') return { kind: line, bytes: null, raw: line }
  return { kind: 'unknown', bytes: null, raw: line.slice(0, 60) }
}

/**
 * 把探针结果翻成人话。**`null` = 没问题**,有字符串就是拒绝启动的理由(直接给用户看)。
 *
 * ⚠️ **一句症状 + 一句修法,到此为止。** 这段字会原样出现在报错卡片里,而人读它的时候正卡着 ——
 * 把「向导那一步具体在做什么」也写进来,重点就淹了(实测:那版 120 字,人看完仍不知道该点哪儿)。
 * 向导那步自己就叫「VM 里登录 Claude」,点进去自然知道,不用在这儿复述一遍。
 *
 * `target` 不是可选的:多台引擎之后,那句手工兜底必须指向**出问题的那台** ——
 * 拿默认那台的 ssh 参数糊上去,人照着敲就登错了机器,而且登完毛病还在。
 */
export function describeCredentialProbe(raw: string, target: Pick<ColimaTarget, 'sshConfig' | 'host'>): string | null {
  const p = parseCredentialProbe(raw)
  const fix = `跑一遍这台的向导第 ④ 步「VM 里登录 Claude」。手工:ssh -tt -F ${target.sshConfig} ${target.host} 然后 claude auth login --claudeai`
  if (p.kind === 'missing') return `这台执行节点上没有 Claude 凭据。${fix}`
  if (p.kind === 'empty-login') return `这台的 ~/.claude/.credentials.json 是空文件(上次授权没走完)。${fix}`
  if (p.kind === 'empty') return `这台的 ~/.claude/.oauth-token 是空文件。${fix}`
  // 只说「这条没连」,不说节点没起:同一台 VM 上别的引擎记录可能正连着它。
  if (p.kind === 'unknown') return `问不出这台有没有 Claude 凭据(探针回了「${p.raw}」)—— 这条没连。`
  if ((p.bytes ?? 0) < MIN_OAUTH_TOKEN_BYTES) {
    const what = p.kind === 'login' ? '.credentials.json' : '.oauth-token'
    return `这台的 ${what} 只有 ${p.bytes} 字节,不像真凭据(正常上百)。${fix}`
  }
  return null
}

// ── 「那台 VM 压根没在跑」—— ssh 自己没连上,和"连上了但命令失败"是两件事 ──────────────
//
// 为什么必须分开(2026-09-03 用户报的那件事):VM 停着的时候,`startNode` 的第一条 ssh 抛的是
//   `ssh「mkdir -p "$HOME"/selena-node/work…」失败:ssh: connect to host 127.0.0.1 port … : Connection refused`
// 这句话往上走只有两种下场,而两种都把人送错了地方:
//   · 对话里那条 notice 被 `remote-client` 的 dispose 换成一句「与执行节点的连接断开了。」——
//     真因和唯一的下一步(去把 VM 启动)只留在 console.error 里;
//   · 而它自己那句里最显眼的是那条远端命令 —— 读起来像"某个文件坏了",于是人去查一件毫不相干的事。
// 所以在这一层就把「连不上那台机器」认出来,并**只说那一件事**:去把 VM 启动。

/** 连不上那台 VM 的四种形态。`no-vm` 是"没建过",其余三种是"建过但此刻连不上"。 */
export type SshUnreachable = 'vm-stopped' | 'no-vm' | 'no-route' | 'half-dead'

/**
 * 这句 ssh 失败(stderr,或者包着它的那条错)说的是不是「这台机器压根连不上」。
 * `null` = 不是,**不猜**。
 *
 * ⚠️ 口径要**窄**,理由同 `agent-helpers.ts` 的 `isConnectFailedText`:认错一次的代价是让人
 *    去启动一台本来就在跑的 VM(而真因被这句话盖掉了);漏认一次只是回到今天那条原始 ssh 错误,
 *    不会更糟。
 * ⚠️ `Permission denied` / `Host key verification failed` 一律回 `null` 且**先判** —— 那两句
 *    恰恰证明 ssh **已经连上**了那台机器(VM 活得好好的),问题在密钥/主机密钥上。把它们也
 *    说成"VM 没在跑"会让人去 `colima start` 一台正在跑的 VM,然后困在原地。
 */
export function classifySshFailure(text: string): SshUnreachable | null {
  const t = text.toLowerCase()
  if (/permission denied|host key verification failed|too many authentication failures/.test(t)) return null
  // lima 那份 per-instance 的 ssh 配置不在 ⇒ 这台没建过(或者被 `colima delete` 掉了)。
  // 判据里必须带上 `ssh.config` / `can't open user config file`:光看 "no such file" 会把
  // 远端命令自己那句 `no such file or directory` 也算进来,而那是**连上了之后**的事。
  if (/can't open user config file|cannot open user config file/.test(t)) return 'no-vm'
  if (/ssh\.config[^\n]*no such file|no such file[^\n]*ssh\.config/.test(t)) return 'no-vm'
  // 端口上没人听 —— VM 停着时 lima 那个 127.0.0.1:<port> 就是这个样子。
  if (/connection refused/.test(t)) return 'vm-stopped'
  if (/could not resolve hostname|name or service not known|no route to host|operation timed out|connection timed out|network is unreachable/.test(t))
    return 'no-route'
  // 连上了 TCP 却没握完手:VM 正在开机 / 刚被停掉的那几秒是这个形态。
  if (/kex_exchange_identification|connection closed by remote host|connection reset by peer/.test(t)) return 'half-dead'
  return null
}

/**
 * 把「连不上那台 VM」翻成人话 + 一个照着做就行的下一步。
 *
 * ⚠️ **一句症状 + 一句修法,到此为止**(同 {@link describeCredentialProbe} 上那条)。
 * ⚠️ 必须点名**哪一台**、并带上它的 profile:多台引擎之后「去启动 VM」不说是哪台等于没说;
 *    而 `colima start` 不带 `-p` 起的是 default 那台 —— 人照着敲会起错机器,然后毛病照旧。
 * ⓘ `detail`(ssh 原话)**要留**:用户是工程师,那行里的主机名和端口是排查时唯一有用的东西
 *    (要藏的是噪音,不是技术细节)。
 */
export function describeVmDown(opts: { name: string; profile: string; kind: SshUnreachable; detail?: string }): string {
  const { name, profile, kind, detail } = opts
  const start = `colima start${profile === 'default' ? '' : ` -p ${profile}`}`
  const head =
    kind === 'no-vm'
      ? `节点「${name}」的 VM 在这台 mac 上找不到(lima 那份 ssh 配置不在)—— 没建过,或者被 colima delete 掉了。`
      : kind === 'half-dead'
        ? `节点「${name}」的 VM 连上一半就断了 —— 多半是它正在开机,或者刚被停掉。`
        : `节点「${name}」的 VM 没在跑,ssh 连不上它。`
  // 「节点」是那一页在界面上的名字(2026-08-31 从「引擎」改的,设计文档 §10 第 8 条),
  // 分组叫「连接」—— 指路必须用人看得见的那两个词,写「引擎页」他在左栏里找不到。
  const fix =
    kind === 'no-vm'
      ? `去「设置 → 连接 → 节点」点开「${name}」,「打开向导」把它建起来。`
      : `先把它启动:「设置 → 连接 → 节点」点开「${name}」,或者在这台 mac 上跑 \`${start}\`(\`colima list\` 看它此刻是什么状态)。起来之后把刚才那句再发一次。`
  return detail ? `${head}${fix}(ssh 原话:${detail})` : `${head}${fix}`
}

/**
 * 从一坨 ssh 输出里挑出**最有用的那一行**给人看:优先 `ssh: …` 那行(主机名和端口在里面),
 * 没有就取第一行非空。截到 160 字 —— 它要进一句人话的尾巴,再长就把前面那两句淹了。
 */
export function firstSshLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const said = lines.find((l) => /^ssh:/i.test(l)) ?? lines.find((l) => /ssh:/i.test(l)) ?? lines[0] ?? ''
  return said.length > 160 ? `${said.slice(0, 160)}…` : said
}

/**
 * 隧道起了、节点程序却没应答时,从它(和 ssh)打出来的东西里挑一句说给人看。
 *
 * `channel N: open failed … Connection refused` 要先滤掉:那是我们自己探 health 时节点还没开始听的
 * 正常噪音,而且带着它这整句会被 {@link classifySshFailure} 认成「VM 没在跑」。
 */
export function describeNodeOutput(output: string): string {
  const lines = output.split('\n').map((l) => l.trim()).filter((l) => l && !/^channel \d+:/.test(l))
  if (lines.some((l) => l.includes('EADDRINUSE'))) return 'VM 里那个端口还被占着,多半是上一个节点没退干净:过几秒再试一次。'
  const said = lines.findLast((l) => /error|错误|cannot find|not found|denied/i.test(l)) ?? lines.at(-1)
  if (!said) return '它什么也没输出,可以再试一次。'
  return `它最后说的是:${said.length > 200 ? `${said.slice(0, 200)}…` : said}`
}

/** `reclaimLocalPort` 的账:踢掉了谁、放过了谁、为什么放过。日志和报错文案都从它来。 */
export interface PortReclaim {
  /** 确认是孤儿隧道、已经 kill 掉的 pid。 */
  killed: number[]
  /** 占着端口、但**是本进程正在管的**隧道(另一台 VM 配了同一个口)—— 绝不能杀。 */
  owned: number[]
  /** 占着端口、但不是我们的东西(用户自己的 ssh、别的服务)—— 不碰,原样报给人看。 */
  foreign: { pid: number; command: string }[]
  /** kill 之后端口仍未释放(杀不动 / 权限不够)。true 时调用方不该假装自愈成功了。 */
  stillTaken: boolean
}

/**
 * 自愈跑完之后**仍然**撞上「端口上是别人」时,把剩下的可能性翻成人话(纯函数,可测)。
 *
 * 它取代的是老文案里那句「先查 mac 的 lsof —— 可能是上一个 Selena 的 ssh 没死透」:
 * 那条路现在**已经自动试过了**,再让人手工去查,他会查到一个干净的端口然后更糊涂。
 * 剩下的三种可能性互斥,`PortReclaim` 的三个字段正好各对一种,所以这里不需要猜。
 */
export function describeReclaim(r: PortReclaim, localPort: number): string {
  if (r.owned.length) {
    return (
      `——${localPort} 被**这个 Selena 自己正在管的另一条隧道**占着(pid ${r.owned.join(', ')}),` +
      '就是说两台不同的 VM 配了同一个本地端口。这种情况下「连的是这台、活全在那台上」,' +
      '在**设置 → 连接 → 节点**里点开其中一台的「编辑」,把「本地端口」改掉。' +
      '(不会自动杀它 —— 那条隧道上可能正跑着会话。)'
    )
  }
  if (r.foreign.length) {
    const who = r.foreign.map((f) => `pid ${f.pid}(${f.command})`).join(' 、 ')
    return `——${localPort} 上蹲着的不是 Selena 的隧道,没敢动它:${who}。换个端口,或者自己确认之后把它停掉。`
  }
  if (r.stillTaken) {
    return (
      `—— 起之前认出并杀过一条孤儿隧道(pid ${r.killed.join(', ')}),但 2 秒内端口没释放。` +
      `手工看一眼:\`lsof -nP -iTCP:${localPort} -sTCP:LISTEN\`。`
    )
  }
  // 端口自愈时是干净的,起完 ssh 却探到了别人 —— 剩下的嫌疑在 VM 那一侧:
  // 隧道通到的 VM 内 8790 上蹲着一个**更老的** node(上次 VM 内的进程没随 pty 退干净)。
  return (
    `—— 起之前查过 mac 侧 ${localPort},是干净的,所以问题在 VM 那头:` +
    `\`colima ssh -p <profile> -- pgrep -af "node ${BUNDLE}"\`,确认没有会话在跑之后 kill 掉。` +
    '(**不要**直接连它 —— 它跑的可能是旧版本的代码。)'
  )
}
