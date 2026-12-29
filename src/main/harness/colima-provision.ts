// ─────────────────────────────────────────────────────────────────────────────
// colima-provision —— 「新建一台 colima 引擎」向导的 main 侧(方案 §3.4)。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 五步,每步**幂等**、每步把**真实命令和真实输出**原样交回渲染层:
//
//   ① tooling      colima / limactl 装了吗、这个 profile 的 VM 在什么状态、宿主 agent 里有 key 吗
//   ② vm           colima start -p <profile> --cpu/--memory/--disk --vm-type vz --mount-type virtiofs
//   ③ runtime      VM 里装 node / Claude CLI / 执行节点依赖(apt 和 npm 指到国内源)
//   ④ auth         VM 内 `claude auth login --claudeai` → 你在 mac 浏览器授权 → 把 code 粘回来
//   ⑤ node         推 bundle + 起隧道 + 等 health(直接复用运行时连节点那条路,不另写一套)
//
//   ⚠️ ④ 在 ⑤ 前面不是随便排的:用 Claude 登录的那条引擎记录,⑤ 会先查 ④ 的产出(`.credentials.json`),
//      而 ④ 只裸 ssh 跑一条 CLI、不要 ⑤ 的任何东西。反着排的话向导会按顺序把人领进一个必然失败的步骤(见
//      `ProvisionStep` 上那段)。**这份编号是唯一的一套**,渲染层、IPC 注释、`colima-node` 的
//      修复提示都按它写 —— 以前四套编号并存,人照着提示找步骤只会绕圈。
//
// ── 为什么不做进度条黑箱 ─────────────────────────────────────────────────────────────
//   这几步**会失败**,而失败原因只在输出里(brew 没装、磁盘不够、镜像下不来、VPN 掐了、
//   端口被占)。一个转圈的进度条把这些信息全吃掉,人只剩「建不起来」三个字。所以每一步的
//   `command` 和 `output` 都是**原样**回去的,渲染层照着显示、可复制。
//
// ── 不代跑 brew ─────────────────────────────────────────────────────────────────────
//   ① 探到没装 colima 时只给一行 `brew install colima lima`,让人自己跑:那是改他的系统、
//   要网络、可能要交互确认(sudo/覆盖)。代跑一个装系统包的命令是我们不该替他做的决定。
//
// ── PATH:`which` 查不到不等于没装 ──────────────────────────────────────────────────
//   Electron 主进程继承的是 launchd 那份**极简 PATH**(/usr/bin:/bin:/usr/sbin:/sbin),
//   `/opt/homebrew/bin` 不在里面。裸 spawn('colima') 会 ENOENT,而那台 VM 明明在跑。
//   所以一律先 `resolveTool()` 找绝对路径(PATH + homebrew 两个常见前缀),找不到才叫没装。
//
//   ⚠️ 绝对路径**只解决半个问题**:我们够得到 colima 了,可 colima 自己还要去 spawn `limactl`,
//   而它用的是子进程继承来的那份 PATH。2026-08-25 实测,第 ② 步直接死在这句:
//     `level=fatal msg="lima compatibility error: … exec: \"limactl\": executable file not found in $PATH"`
//   而同一刻第 ① 步还绿着 —— 因为 ① 是拿 `resolveTool('limactl')` 的绝对路径去问版本的,
//   它证明的是「装了」,不是「colima 找得到」。在终端手敲同一条命令也成功(zsh 的 PATH 是全的),
//   所以这个坑只在 GUI 启动的 Electron 里出现。收口在 `run()`:**所有**子进程都拿增广 PATH。
//
// ── 第 ④ 步的进程要跨两次 IPC 活着 ─────────────────────────────────────────────────
//   `claude auth login` 是个交互 prompt:先吐 URL,人去浏览器,再把 code 粘回它的 stdin。
//   中间隔着人的几十秒,所以那个 ssh 子进程按 vmKey(哪台机器)存在模块级 `authSessions` 里。
//   有 TTL 兜底(见 AUTH_TTL_MS):向导关了/人走了,别在系统里留一条 ssh。

import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { augmentedPath, resolveTool } from '../bin-path'
import {
  claudeLoginProblem,
  clearNodeCooldown,
  colimaBackend,
  colimaCwdRoot,
  colimaSshConfig,
  colimaSshHost,
  forgetClaudeLogin,
  resolveColimaTarget
} from './colima-node'
import { accountRecord } from '../account-store'
import { nodeAccountId } from '../model-config'
import { DEFAULT_PROVISION_VM, HARNESS_VM_SPEC_RANGE, type Harness } from '../../shared/harness'
import type { ProvisionResult, ProvisionTooling, ProvisionVmSpec } from '../../shared/api/harness'

/** 一步的输出往渲染层流(stdout/stderr 合流,原样)。 */
export type ProvisionSink = (chunk: string) => void

/** `limactl` 要这个才认得出 colima 建的实例(colima 把 lima 的家搬到了自己目录下)。 */
const LIMA_HOME = join(homedir(), '.colima/_lima')

/** 单条命令的输出上限(字节)。超了截断并注明 —— 一次 `colima start` 拉镜像能刷出很多行。 */
const MAX_OUTPUT = 16 * 1024

/**
 * 一条 `claude auth login` 会话最多挂多久。人去浏览器授权 + 粘回来,五分钟很宽裕;
 * 超时就杀掉那条 ssh —— 向导被关掉/人走开时不留残留进程。
 */
const AUTH_TTL_MS = 5 * 60 * 1000

// VM 参数的默认值与合法区间搬到了 `shared/harness.ts`(设置页要拿它当表单初值,而 renderer
// import 不了这个文件 —— 它 import 了 `node:child_process`)。这里原样 re-export:main 侧和
// 测试里的 `from './colima-provision'` 一个字都不用改。
export { DEFAULT_PROVISION_VM } from '../../shared/harness'

// ── 纯函数(可单测:不 spawn、不摸盘)───────────────────────────────────────────────

// `resolveTool` / `augmentedPath` 搬到了 `../bin-path`(2026-09-02):同一个坑在插件用的外部 CLI 上
// 又踩了一次 —— 会议室插件一整天全挂,原因就是子进程的 PATH 里没有 node。那不是 colima 的私事,
// 所以提成公共的一份。这里原样 re-export:本模块与测试里的 `from './colima-provision'`
// 一个字都不用改(与 `DEFAULT_PROVISION_VM` 同一手法)。
export { augmentedPath, resolveTool }

/**
 * `colima list` 的输出 → 这个 profile 的状态。找不到那一行回 null(= 这个 profile 还不存在)。
 *
 * 实测形状(colima 0.10.3),表头 + 空格对齐:
 * ```
 * PROFILE    STATUS     ARCH       CPUS    MEMORY    DISK     RUNTIME    ADDRESS
 * default    Running    aarch64    4       8GiB      30GiB    docker
 * ```
 * 按空白切、第 0 列比 profile、第 1 列就是状态。**不做整行正则匹配** —— profile 名可能是别的列的
 * 子串(`default` / `default-2`),`===` 比对第 0 列才不会认错。
 */
export function parseColimaList(raw: string, profile: string): string | null {
  for (const line of raw.split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length >= 2 && cols[0] === profile) return cols[1] ?? null
  }
  return null
}

/**
 * `colima list --json` 的输出 → 这个 profile 的**状态 + 真实规格**。找不到 / 认不出来回 null。
 *
 * 为什么要它,而不是继续只解析那张文本表:表单里那三格是「我想要多少」,而**这台 VM 现在实际
 * 是多少**是另一回事,而且只有 colima 知道。实测(2026-08-25,这台 mac 上的 `default`):
 * ```
 * {"name":"default","status":"Running","arch":"aarch64","cpus":4,"memory":8589934592,"disk":32212254720,"runtime":"docker"}
 * ```
 * 也就是 **4C / 8GiB / 30GiB** —— 而向导表单的默认值是 4/8/**60**。不读真值的时候,表单就在
 * 骗人:人看到 60 以为「保持现状」,按下去其实是在申请一次**需要先 stop 的磁盘扩容**。
 *
 * 形状上的两个坑:
 *  · **一行一个 JSON 对象**(JSON Lines),不是一个数组 —— `JSON.parse(整段)` 必然失败。
 *  · `memory`/`disk` 是**字节**,`cpus` 是核数。除 1024³ 之后取整:colima 自己只接受整数 GiB,
 *    但除不尽时宁可四舍五入也不要显示 `29.999`。
 */
export function parseColimaListJson(
  raw: string,
  profile: string
): { status: string; spec: ProvisionVmSpec } | null {
  const GiB = 1024 ** 3
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s.startsWith('{')) continue // 那句 level=fatal 的日志行也在同一个流里
    let o: Record<string, unknown>
    try {
      o = JSON.parse(s) as Record<string, unknown>
    } catch {
      continue // 半行 / 被截断的一行:跳过,别让整次探测失败
    }
    if (o['name'] !== profile) continue
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    return {
      status: typeof o['status'] === 'string' ? o['status'] : '?',
      spec: {
        cpu: Math.round(num(o['cpus'])),
        memory: Math.round(num(o['memory']) / GiB),
        disk: Math.round(num(o['disk']) / GiB)
      }
    }
  }
  return null
}

/** `ssh-add -l` 的输出 → agent 里有几把 key。agent 连不上 / 问不出来回 `-1`(**不是** 0)。 */
export function parseSshAddList(raw: string, exitCode: number): number {
  // `ssh-add -l` 的约定:0 = 有 key、1 = agent 在但空的、2 = 连不上 agent。
  if (exitCode === 2) return -1
  if (/no identities/i.test(raw)) return 0
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^\d+\s+\S+\s/.test(l)) // 「<位数> <指纹> <注释> (类型)」
  if (lines.length === 0 && exitCode !== 0) return -1
  return lines.length
}

/**
 * 剥掉终端转义序列。**第 ④ 步非有不可** —— 实测(2026-08-24,VM 内 claude 2.1.240)它把
 * authorize URL 发成 **OSC-8 超链接**:
 *
 * ```
 * ESC ] 8 ; ;  <URL>  ESC \      <可见文本(还是那个 URL)>      ESC ] 8 ; ;  ESC \
 * ```
 *
 * 于是同一个 URL 在字节流里出现**两次**,而且两份紧邻(中间只隔一个 `ESC \`)。剥掉 OSC
 * 之后剩下可见那一份,正好一个。顺带也覆盖「将来某个版本改成普通打印」:那时这一步什么都不剥,
 * 后面的正则照样只匹配到一个。
 *
 * ⚠️ ESC / BEL 用 `String.fromCharCode` 造,两个理由都是吃过的亏:
 *    ① 写进正则字面量的 ESC(U+001B)是个**源码里看不见**的控制字节 —— 谁的编辑器或格式化器
 *      把它吃掉,这一段就静默失效,而症状是「向导拿不到授权 URL」,没人会往这儿找;
 *    ② eslint 的 `no-control-regex` 会把含控制字符的正则字面量判成 error。
 *    连反斜杠 u 那种转义写法也不用:它一样容易在复制粘贴的路上被求值成真字节。
 *    `fromCharCode(0x1b)` 是纯 ASCII,怎么搬都不会变形。
 */
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
/** OSC:`ESC ]` … 直到 BEL 或 ST(`ESC \`)。 */
const OSC_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'g')
/** CSI:`ESC [` 参数 … 终止字符。 */
const CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g')
/** 其余两字节转义(`ESC \`、`ESC =` 之类)。 */
const ESC2_RE = new RegExp(`${ESC}[@-Z\\\\-_]`, 'g')

export function stripAnsi(s: string): string {
  return s.replace(OSC_RE, '').replace(CSI_RE, '').replace(ESC2_RE, '')
}

/**
 * 从 `claude auth login` 的输出里抠出授权 URL。拿不到回 null(**不猜** —— 给一个拼错的 URL
 * 比不给更糟:人在浏览器里授权成功了,code 却换不出 token)。
 *
 * 实测原文:
 * ```
 * Opening browser to sign in…
 * If the browser didn't open, visit: <OSC8>https://claude.com/cai/oauth/authorize?code=true&client_id=…&state=…
 * Paste code here if prompted >
 * ```
 * ★ 那个 `?code=true` 里的 `code` **不是**要粘回来的 code,别看错。
 *
 * ★★ 为什么匹配到之后还要在第二个 `https://` 处截断:OSC-8 那两份 URL 在字节流里是**紧邻**的
 *    (`…&state=XXXhttps://claude.com/…`),中间只隔一个 `ESC \`。`stripAnsi` 正常工作时不会留下
 *    这种情况,但万一将来的版本改了转义形状、或者 stripAnsi 漏了一种,`\S+` 就会一口吞掉两份
 *    拼成一个死 URL —— 而它看起来完全正常。这道截断让那种情况退化成"只是多带了个 state",仍然可用。
 */
export function parseAuthUrl(raw: string): string | null {
  const clean = stripAnsi(raw)
  const m = /https:\/\/[a-z0-9.-]*claude\.com\/[^\s'"]*oauth\/authorize\?\S+/i.exec(clean)
  if (!m) return null
  const url = m[0]
  const second = url.indexOf('https://', 8)
  return second > 0 ? url.slice(0, second) : url
}

/** `claude auth login` 已经在等粘 code 了吗(实测那句 prompt 后面没有换行,所以只能靠子串判)。 */
export function awaitingCode(raw: string): boolean {
  return /paste code here/i.test(stripAnsi(raw))
}

/**
 * `claude auth status` 的 JSON → 结构。**只认 JSON**,读不懂回 `null`。
 *
 * 为什么不退化成"输出里有 true 就算登上了":这一步是 B4 的**验收闸**(§5.7)。放宽它等于让
 * 向导在一台「看起来建好了、一说话就 Not logged in」的引擎上走完 —— 那正是它要防的事。
 */
export function parseAuthStatus(raw: string): { loggedIn: boolean; authMethod: string } | null {
  const clean = stripAnsi(raw)
  const start = clean.indexOf('{')
  const end = clean.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const o = JSON.parse(clean.slice(start, end + 1)) as Record<string, unknown>
    if (typeof o['loggedIn'] !== 'boolean') return null
    return { loggedIn: o['loggedIn'], authMethod: typeof o['authMethod'] === 'string' ? o['authMethod'] : 'unknown' }
  } catch {
    return null
  }
}

/**
 * `colima start` 的 argv。
 *
 *  · `--vm-type vz` / `--mount-type virtiofs`:Apple 自家虚拟化 + virtiofs,是这台 mac 上唯一
 *    值得用的组合(qemu 慢一个数量级)。
 *  · **不带 `--mount`**:不变式 —— 代码留在 VM 内部磁盘,**不 bind-mount 宿主目录**
 *    (§5.2;宿主每次 open 要 ~420µs,VM 内 1.6µs)。
 *  · 参数对**已存在**的 VM:colima 会自己说要不要先 stop 才能改,输出原样回给人看,我们不代他判断。
 */
export function colimaStartArgs(profile: string, spec: ProvisionVmSpec): string[] {
  return [
    'start',
    '-p',
    profile,
    '--cpu',
    String(spec.cpu),
    '--memory',
    String(spec.memory),
    '--disk',
    String(spec.disk),
    '--vm-type',
    'vz',
    '--mount-type',
    'virtiofs'
  ]
}

/**
 * VM 内要装的 Node 版本。**写死**,不取"最新 LTS":
 *  · bundle 是 `esbuild --target=node22` 打的(build-harness-node.mjs:47),大版本得对上;
 *  · 两台引擎装出不同小版本,以后排查「同一份 bundle 在 A 上好在 B 上崩」会多一个变量。
 * 这个号是照抄 `default` 那台实测在跑的(`node -v` = v22.23.2)。
 */
const VM_NODE_VERSION = 'v22.23.2'

/**
 * 国内源。三处各自的理由:
 *  · **node 二进制** 走 npmmirror 的 binaries 镜像 —— nodejs.org 在这里下 tarball 是分钟级甚至超时;
 *  · **npm registry** 走 npmmirror —— 第 ⑤ 步要装 ~100 个包;
 *  · **apt** 走阿里云。⚠️ arm64 的 Ubuntu 仓库路径是 **`ubuntu-ports`** 不是 `ubuntu`,
 *    写错的症状是每个源都 404(而 colima 在这台 mac 上建出来的一定是 arm64)。
 */
const CN_NODE_BINARIES = 'https://cdn.npmmirror.com/binaries/node'
const CN_NPM_REGISTRY = 'https://registry.npmmirror.com'
const CN_APT_HOST = 'https://mirrors.aliyun.com'

/**
 * 第 ③ 步在 VM 里跑的那段脚本。纯函数 ⇒ 能单测、能在出问题时原样贴进终端比对。
 *
 * ── 为什么非有这一步不可 ────────────────────────────────────────────────────────────
 *   `colima start` 建出来的是一台**空 Ubuntu**:没有 node、没有 claude、没有执行节点的依赖。
 *   而原来的 ③(推 bundle)和 ④(VM 内登录)都假设这些东西已经在了 —— `default` 那台之所以能用,
 *   是当初手工装的(colima-node.ts 的 `VM_NODE_BIN` 注释里那句「P0b 装的」)。2026-08-25 实测:
 *   新建的 stable 上 ③ 报「没有 Claude 凭据」、④ 报 `bash: line 1: claude: command not found`,
 *   两条都是这个缺口的下游症状,不是操作错了。
 *
 * ── 每一步都先探再装 ────────────────────────────────────────────────────────────────
 *   这一步会因为网络失败(而且是国内下东西最容易失败的那一类),所以必须能**原地重跑**。
 *   每一段都是「已经有了就跳过」,重跑只补上次没装完的那截,不会重下一遍 tarball。
 *
 * ── 架构从 `uname -m` 现读 ──────────────────────────────────────────────────────────
 *   不写死 arm64:镜像版本是 **colima 定的**(我们的 `colima start` 不带 `--disk-image`),
 *   将来换机器或换 colima 版本时,写死的那个值会静默地下错一份 tarball。
 *   同理 apt 的 codename 也从 `/etc/os-release` 现读,不写死 `noble`。
 *
 * ── apt 那段是**软的** ──────────────────────────────────────────────────────────────
 *   实测这台 VM 的登录用户不在 sudo 组(`sudo:x:27:` 是空的),换源需要 root 而它可能没有。
 *   所以那一段探不到免密提权就跳过并说明 —— 下面四段(curl + npm)一个都不碰 apt,
 *   让它硬失败等于因为一个用不上的东西挡住整步。
 */
export function buildRuntimeScript(): string {
  return [
    // `set -u` 而**不是** `set -e`:每一段自己判自己的成败并给出专属退出码(见下面那张表),
    // -e 会在某个探测性的 `grep` 返回 1 时就把整段掐掉,而那正是"还没装,该装了"的意思。
    `set -u`,
    `say() { printf '\\n=== %s ===\\n' "$1"; }`,
    ``,
    `ARCH=$(uname -m)`,
    `case "$ARCH" in`,
    `  aarch64|arm64) NODE_ARCH=linux-arm64; APT_PATH=ubuntu-ports ;;`,
    `  x86_64) NODE_ARCH=linux-x64; APT_PATH=ubuntu ;;`,
    `  *) echo "不认识的架构 $ARCH —— 装不了 node。"; exit 90 ;;`,
    `esac`,
    `echo "VM: $ARCH / node tarball 用 $NODE_ARCH"`,
    ``,
    `say "1/5 apt 换国内源(要 root,没有就跳过)"`,
    // `sudo -n` = 不许问密码。问不到就是没有免密提权,那时静默跳过比挂在一个看不见的 prompt 上强。
    `if sudo -n true 2>/dev/null; then`,
    `  . /etc/os-release`,
    `  SRC=/etc/apt/sources.list.d/ubuntu.sources`,
    `  if [ ! -f "$SRC" ]; then`,
    `    echo "跳过:这台不是 deb822 格式(没有 $SRC),不动它的老 sources.list。"`,
    `  elif grep -q "${CN_APT_HOST.replace('https://', '')}" "$SRC"; then`,
    `    echo "跳过:已经是国内源了。"`,
    `  else`,
    // 备份**必须先做**:这文件是 cloud-init 写的,覆盖错了没有第二份。
    // 备份**必须挪出 sources.list.d**:apt 会扫这个目录里的**每一个**文件,扩展名不认识就每次
    // 都刷一句 `N: Ignoring file 'ubuntu.sources.selena-bak' … invalid filename extension`。
    // 无害,但它会混在真正的报错里,让人以为源坏了(2026-08-25 实测被它误导过一次)。
    `    BAK=/etc/apt/ubuntu.sources.selena-bak`,
    `    sudo -n cp "$SRC" "$BAK" || exit 95`,
    `    printf 'Types: deb\\nURIs: ${CN_APT_HOST}/%s/\\nSuites: %s %s-updates %s-backports %s-security\\nComponents: main restricted universe multiverse\\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\\n' \\`,
    `      "$APT_PATH" "$VERSION_CODENAME" "$VERSION_CODENAME" "$VERSION_CODENAME" "$VERSION_CODENAME" | sudo -n tee "$SRC" >/dev/null || exit 95`,
    `    echo "已换阿里云($APT_PATH / $VERSION_CODENAME),原文件备份在 $BAK"`,
    `  fi`,
    // 换完源**必须 update 一次**,否则 apt 的包索引还是旧源那份 —— 症状不是"报错",而是
    // 之后任何 `apt install X` 都说 `Package 'X' has no installation candidate`,
    // 看起来像"这个包没了",实际只是索引没拉。
    // ⚠️ 放在 if/elif/else **外面**是刻意的:上面三条分支里有两条("不是 deb822"、"已经是国内源")
    // 都会跳过写文件,而"已经是国内源"恰恰是**上一次跑到一半**的那台机器的样子 ——
    // 索引正是坏的,却因为源已经对了而永远拿不到 update(2026-08-25 就撞了这个)。
    // 这一步不影响下面四段(全走 curl + npm),失败也不致命,所以只提示不 exit。
    `  sudo -n apt-get update -qq || echo "  (apt-get update 没跑成 —— 下面几段不用 apt,不影响)"`,
    `else`,
    `  echo "跳过:这个用户没有免密提权(VM 里 sudo 组是空的)。换 apt 源要 root ——"`,
    `  echo "     下面四段全走 curl + npm,一个都不碰 apt,所以不影响这一步装成。"`,
    `fi`,
    ``,
    `say "2/5 Node ${VM_NODE_VERSION}"`,
    `if [ -x "$HOME/node/bin/node" ]; then`,
    `  echo "已有 $("$HOME/node/bin/node" -v),跳过。"`,
    `else`,
    `  cd /tmp || exit 91`,
    // ⚠️ **.tar.gz 不是 .tar.xz**。2026-08-25 实测:colima 建出来的 Ubuntu 镜像里**没有 xz**,
    // `tar -xJf` 当场死在 `tar (child): xz: Cannot exec: No such file or directory`。
    // 而补装 xz 要 apt,apt 又要 root —— 正是这台 VM 没有的东西,一个死结。
    // gzip 是 tar 自带的、任何 Linux 都有,换成 .tar.gz 就把这个依赖整个去掉了。
    // 代价:tarball 从约 26MB 涨到 **54MB**(2026-08-25 实测 content-length: 56749972),
    // 在 npmmirror 上多几秒。换掉一个死结,值。
    `  URL="${CN_NODE_BINARIES}/${VM_NODE_VERSION}/node-${VM_NODE_VERSION}-$NODE_ARCH.tar.gz"`,
    `  echo "下载 $URL"`,
    `  curl -fSL --retry 3 --retry-delay 2 "$URL" -o node.tar.gz || exit 91`,
    `  mkdir -p "$HOME/node"`,
    `  tar -xzf node.tar.gz -C "$HOME/node" --strip-components=1 || exit 91`,
    `  rm -f node.tar.gz`,
    `  echo "装好 $("$HOME/node/bin/node" -v)"`,
    `fi`,
    ``,
    `say "3/5 PATH 写进 rc"`,
    // 单引号里的 `$HOME` **刻意不展开** —— 照抄 default 那台 rc 里的原文(.profile:33 / .bashrc:123)。
    // 两个文件都要:`.profile` 管 login shell(colima ssh),`.bashrc` 管交互式非 login。
    // 而裸 `ssh host 'cmd'` 两个都不 source,所以运行时那条路另外显式补 PATH(colima-node 的 VM_NODE_BIN)。
    `for f in "$HOME/.profile" "$HOME/.bashrc"; do`,
    `  [ -f "$f" ] || touch "$f"`,
    `  grep -q 'node/bin' "$f" || echo 'export PATH=$HOME/node/bin:$PATH' >> "$f"`,
    `done`,
    `export PATH="$HOME/node/bin:$PATH"`,
    `echo "PATH 里的 node: $(command -v node)"`,
    ``,
    `say "4/5 npm 指到国内源 + 装 Claude CLI"`,
    `npm config set registry ${CN_NPM_REGISTRY} || exit 93`,
    `echo "registry = $(npm config get registry)"`,
    `if [ -x "$HOME/node/bin/claude" ]; then`,
    `  echo "已有 claude $(claude --version 2>/dev/null),跳过。"`,
    `else`,
    `  npm i -g @anthropic-ai/claude-code || exit 93`,
    `fi`,
    ``,
    `say "5/5 执行节点的依赖(~/selena-node)"`,
    // `work` 是沙箱根(colima-node 的 VM_CWD_ROOT),节点起来之前就得在 —— 会话 cwd 要落其内。
    `mkdir -p "$HOME/selena-node/work"`,
    `cd "$HOME/selena-node" || exit 94`,
    `[ -f package.json ] || npm init -y >/dev/null 2>&1`,
    // SDK 在 bundle 里是 external(见 build-harness-node.mjs 文件头):它要 spawn 平台原生 claude
    // 二进制、靠自身包目录 resolve,打进 bundle 那条路就断了。所以**必须**装在 VM 这一侧。
    // ws 同理:SDK 把它打进了自己的 .cjs 却没作为依赖声明,裸 node_modules 里 require('ws') 找不到。
    `if node -e 'require.resolve("@anthropic-ai/claude-agent-sdk"); require.resolve("ws")' 2>/dev/null; then`,
    `  echo "依赖齐了,跳过。"`,
    `else`,
    `  npm i @anthropic-ai/claude-agent-sdk ws || exit 94`,
    `fi`,
    ``,
    `say "体检"`,
    `node -v; npm -v; claude --version; npm config get registry`,
    `ls "$HOME/selena-node/node_modules" | wc -l | xargs echo "selena-node 依赖包数:"`
  ].join('\n')
}

/** 第 ③ 步的退出码 → 人话。**分段给码**才能一眼看出卡在哪一段(而不是笼统一句"装失败")。 */
const RUNTIME_EXIT_REASON: Record<number, string> = {
  90: 'VM 的 CPU 架构不认识 —— 下不了对应的 node tarball。',
  91: 'Node 没装成:tarball 下不来或解不开(常见:VM 里没网、npmmirror 被挡、磁盘满了)。',
  93: 'npm 配置或 Claude CLI 装不上(常见:registry 连不上、npm i -g 没权限)。',
  94: '执行节点的依赖(claude-agent-sdk / ws)装不上 —— 上面 npm 的输出里有原因。',
  95: 'apt 换源写文件失败(有免密提权、但 cp/tee 没成)。原文件已备份成 .selena-bak。'
}

/**
 * VM 参数的合法区间。越界一律拒(返回**人话字符串**)—— 让 colima 去报一句它自己的错,
 * 不如在这儿说清楚哪一格填错了。缺席/垃圾一律回落到默认值,不拒。
 */
export function coerceVmSpec(raw: unknown): ProvisionVmSpec | string {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const n = (v: unknown, d: number): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : d)
  const spec: ProvisionVmSpec = {
    cpu: n(o['cpu'], DEFAULT_PROVISION_VM.cpu),
    memory: n(o['memory'], DEFAULT_PROVISION_VM.memory),
    disk: n(o['disk'], DEFAULT_PROVISION_VM.disk)
  }
  // 区间取自 shared 的那一份(`HARNESS_VM_SPEC_RANGE`),连人话里的数字也从它插值 ——
  // 硬编码在句子里的「填 1~16」是最容易和真实边界悄悄错开的东西。
  const R = HARNESS_VM_SPEC_RANGE
  if (spec.cpu > R.cpu.max) return `CPU 给了 ${spec.cpu} 核 —— 这台 mac 没那么多,填 ${R.cpu.min}~${R.cpu.max}。`
  if (spec.memory > R.memory.max) return `内存给了 ${spec.memory} GiB,填 ${R.memory.min}~${R.memory.max}。`
  if (spec.disk < R.disk.min)
    return `磁盘只给 ${spec.disk} GiB —— 装完镜像和一个中型仓库就见底了,至少 ${R.disk.min}。`
  if (spec.disk > R.disk.max) return `磁盘给了 ${spec.disk} GiB,填 ${R.disk.min}~${R.disk.max}。`
  return spec
}

/** VM 内跑一条 claude 子命令的远端 shell(非交互 ssh 不 source rc,PATH 得自己补 —— 同 colima-node)。 */
export function claudeRemoteCommand(sub: string): string {
  return `export PATH="$HOME"/node/bin:"$PATH"; claude ${sub}`
}

/** 一条命令的 argv 拼回可复制的一行(给人看/给人抄的那份)。 */
export function showCommand(bin: string, args: readonly string[]): string {
  return [bin, ...args].map((a) => (/[\s'"$]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ')
}

// ── 编排(spawn;真机在 §9 验)──────────────────────────────────────────────────────

/** 截断 + 注明。**注明这一句必须有** —— 静默截断会让人以为输出就到这儿了。 */
function clip(s: string): string {
  return s.length <= MAX_OUTPUT ? s : `${s.slice(0, MAX_OUTPUT)}\n…(输出太长,后面 ${s.length - MAX_OUTPUT} 字节没显示)`
}

/** ssh 自己的告别语 —— 它是 ssh 客户端打的,不代表远端说过任何话。 */
const SSH_FAREWELL = /^\s*(?:Shared c|C)onnection to \S+ closed\.?\s*$/

/**
 * 远端一个字节都没回?
 *
 * ⚠️ **不能简单判 `buf === ''`。** 我们杀 ssh 时它会打一句 `Connection to 127.0.0.1 closed.`,
 * 于是 buf 有 33 字节、看着"有输出",实际远端从没开口。真机上就是这个形状(2026-08-25 那次:
 * VM 里 systemd-logind 死循环不应答 D-Bus `CreateSession`,ssh 认证过了、channel open 发出去了,
 * 等不到 type 91,30s 超时被我们 SIGTERM,buf 里只剩这一句)。
 *
 * 判出这一档的价值全在报错方向上:远端没开口 ⇒ 是**会话开不出来**,跟 claude 装没装、
 * PATH 对不对一点关系都没有 —— 别再让人去查 `$HOME/node/bin`。
 */
export function sshSaidNothing(buf: string): boolean {
  return stripAnsi(buf)
    .split('\n')
    .every((l) => l.trim() === '' || SSH_FAREWELL.test(l))
}

/** 远端没开口时的那句话。`what` = 这一步表面上在做的事 —— 点名它,是为了让人**别去查它**。 */
function sshSilentReason(what: string): string {
  return `ssh 连上了,但远端一个字节都没回 —— 是会话开不出来,不是${what}的事。去 VM 里看 \`systemctl status systemd-logind\`。`
}

/**
 * 跑一条命令,**stdout/stderr 合流**、边跑边往 sink 推,结束给 `{code, output}`。
 *
 * 合流是刻意的:`colima start` 把进度写 stderr、结论写 stdout,分两栏显示会让人对不上时序 ——
 * 而这一步出问题时,「哪句在哪句之前」往往就是线索本身。
 */
function run(
  bin: string,
  args: readonly string[],
  opts: { sink?: ProvisionSink; env?: Record<string, string>; timeoutMs?: number }
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // PATH 增广放在展开 `opts.env` **之前**:调用方要是自己传了 PATH,那是它有意为之,让它赢。
      env: { ...process.env, PATH: augmentedPath(), ...(opts.env ?? {}) }
    })
    let out = ''
    const take = (d: Buffer): void => {
      const s = String(d)
      if (out.length < MAX_OUTPUT * 2) out += s
      opts.sink?.(s)
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          try {
            child.kill('SIGTERM')
          } catch {
            // 已经退了
          }
        }, opts.timeoutMs)
      : null
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolve({ code: -1, output: `${out}\n${String(e.message)}` })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: code ?? -1, output: out })
    })
  })
}

/** 拿一条命令的第一行当"版本"(`colima version 0.10.3`)。跑不起来回 null = 没装/坏了。 */
async function toolVersion(name: string, arg = '--version'): Promise<string | null> {
  const bin = resolveTool(name)
  if (!bin) return null
  const r = await run(bin, [arg], { timeoutMs: 8000 })
  if (r.code !== 0) return null
  return r.output.trim().split('\n')[0]?.trim() ?? null
}

/**
 * ① 探工具链 + 这个 profile 的 VM 状态 + 宿主 agent 里有没有 key。**只读,什么都不改。**
 *
 * 四样各自的意义:
 *  · `colima` 缺 ⇒ 整条路走不了,给一行 brew 命令(不代跑)。
 *  · `limactl` 缺 ⇒ **能起 VM 但连不上**:B2 那套坐标(`~/.colima/_lima/<实例>/ssh.config`)是
 *    lima 写的。colima 通常把 lima 一起装上,单独缺是个值得单独说的怪状态。
 *  · `docker` 缺 ⇒ **不影响 Selena**(我们在 VM 里跑 node,不跑容器)。列出来只是因为 colima
 *    本来就是给 docker 用的,人看到"没装"会以为哪里错了 —— 所以要明说它可选。
 *  · agent 里有几把 key ⇒ §3.3.1 坑①:`-A` 只转发**已经在 agent 里**的 key。空的话 VM 里
 *    git 一定认证失败,而那个错误长得像网络问题。Selena 替不了用户 `ssh-add`(要 passphrase)。
 */
export async function probeTooling(profile: string): Promise<ProvisionResult> {
  const cmds = ['colima --version', 'limactl --version', 'docker --version']
  const [colima, limactl, docker] = await Promise.all([
    toolVersion('colima'),
    toolVersion('limactl'),
    toolVersion('docker')
  ])

  let vmStatus: string | null = null
  let vmSpec: ProvisionVmSpec | undefined
  let listOut = ''
  const colimaBin = resolveTool('colima')
  if (colimaBin) {
    // `--json` 才带得出 cpus/memory/disk(文本表那几列对齐靠空格,而且 `8GiB` 这种带单位的字
    // 还要反解析)。**留了退路**:老版本 colima 不认 `--json` 时它会非 0 退出,那就再跑一次
    // 裸 `colima list` 只把状态取回来 —— 换命令不该把今天已经能显示的那一格弄没了。
    const r = await run(colimaBin, ['list', '--json'], { timeoutMs: 15_000, env: { LIMA_HOME } })
    listOut = r.output
    cmds.push('colima list --json')
    const hit = r.code === 0 ? parseColimaListJson(r.output, profile) : null
    if (hit) {
      vmStatus = hit.status
      vmSpec = hit.spec
    } else {
      const plain = await run(colimaBin, ['list'], { timeoutMs: 15_000, env: { LIMA_HOME } })
      listOut = `${listOut.trim()}\n\n$ colima list\n${plain.output.trim()}`
      cmds.push('colima list')
      if (plain.code === 0) vmStatus = parseColimaList(plain.output, profile)
    }
  }

  let agentKeys = -1
  let agentOut = ''
  const sshAdd = resolveTool('ssh-add')
  if (sshAdd) {
    const r = await run(sshAdd, ['-l'], { timeoutMs: 8000 })
    agentOut = r.output
    cmds.push('ssh-add -l')
    agentKeys = parseSshAddList(r.output, r.code)
  }

  const tooling: ProvisionTooling = { colima, limactl, docker, vmStatus, agentKeys }
  if (vmSpec) tooling.vmSpec = vmSpec
  if (!colima || !limactl) tooling.installHint = 'brew install colima lima'

  const output = [
    `colima  : ${colima ?? '(没装)'}`,
    `limactl : ${limactl ?? '(没装)'}`,
    `docker  : ${docker ?? '(没装,Selena 不需要它)'}`,
    '',
    '$ colima list --json',
    listOut.trim() || '(没有输出)',
    '',
    '$ ssh-add -l',
    agentOut.trim() || '(没有输出)'
  ].join('\n')

  const ok = Boolean(colima && limactl)
  const res: ProvisionResult = { ok, command: cmds.join(' ; '), output: clip(output), tooling }
  if (!ok) {
    // 「得你自己跑」这半句留着:它回答的是人马上要问的「你不能替我装吗」。
    res.reason = `${!colima ? 'colima' : 'limactl'} 没装。跑一句 \`brew install colima lima\` —— 它要改系统,得你自己来。`
  }
  return res
}

/**
 * ② 起 VM。**幂等**:已经 Running 的 profile,`colima start` 是 no-op(它自己会说)。
 *
 * 超时给 15 分钟:首次要下 Ubuntu 镜像。它是**分钟级**的一步,所以输出必须流式回去 ——
 * 一个不动的转圈和一个下载中的进度条,在人眼里是两件完全不同的事。
 */
export async function startVm(profile: string, spec: ProvisionVmSpec, sink?: ProvisionSink): Promise<ProvisionResult> {
  const bin = resolveTool('colima')
  const args = colimaStartArgs(profile, spec)
  const command = showCommand(bin ?? 'colima', args)
  if (!bin) return { ok: false, command, output: '', reason: 'colima 没装 —— 回到第 ① 步。' }
  const r = await run(bin, args, { sink, timeoutMs: 15 * 60 * 1000, env: { LIMA_HOME } })
  if (r.code !== 0) {
    return {
      ok: false,
      command,
      output: clip(r.output),
      // 「改过参数要先 stop」单独点出来,是因为这条最不容易从 colima 自己的报错里看出来
      // (它只说参数冲突,不说要 stop);磁盘/镜像那两类原因输出里写得很清楚,不用我们重复。
      reason: `colima start 退出码 ${r.code} —— 原因在上面的输出里。改过 CPU/内存/磁盘要先 colima stop。`
    }
  }
  return { ok: true, command, output: clip(r.output) }
}

/**
 * `colima start` 说它什么都没做(这台本来就在跑)。只认它自己那句话;认不出来就当真开了机 ——
 * 误判成「没动」会留下一条指向旧机器的隧道,误判成「动了」只是多断一次连接。
 */
export function vmWasAlreadyRunning(output: string): boolean {
  return /already running, ignoring/i.test(stripAnsi(output))
}

/**
 * ③ 把 VM 内的运行时装齐(node / claude / 执行节点依赖)。脚本见 `buildRuntimeScript`。
 *
 * 走裸 `ssh -F` 而不是 `colima ssh`,两个理由:
 *  · 和运行时那条路(colima-node 的 `runSsh`)、和 ④ 的 `claude auth login` 用**同一套坐标**。
 *    向导跑另一条通道的下场是「向导全绿、一发话却连不上」——那正是它要提前撞掉的坑。
 *  · 不经过 colima 二进制 ⇒ 不受 `limactl` 找不找得到的影响(那是第 ② 步的事)。
 *  脚本自己 `export PATH`,所以不 source rc 也没关系。
 *
 * 超时 20 分钟:下 tarball(~50MB)+ 装 ~100 个包,在国内源上通常两三分钟,但网差时能拖很久。
 * 输出**必须流式**——这一步大部分时间在 npm 的进度条上,一个不动的转圈和一个在跑的安装是两件事。
 */
export async function prepareRuntime(harness: Harness, sink?: ProvisionSink): Promise<ProvisionResult> {
  const target = resolveColimaTarget(harness)
  const script = buildRuntimeScript()
  const args = ['-F', target.sshConfig, '-o', 'BatchMode=yes', target.host, script]
  // 显示时只给**摘要**,不把整段脚本铺在卡片里:它一百来行,会把上面几步的结果挤出屏幕。
  // 真正要看的是它的**输出**,那份是完整的。
  const command = `ssh -F ${target.sshConfig} ${target.host} '<装运行时的脚本,${script.split('\n').length} 行>'`
  const r = await run('ssh', args, { sink, timeoutMs: 20 * 60 * 1000 })
  if (r.code !== 0) {
    return {
      ok: false,
      command,
      output: clip(r.output),
      reason:
        RUNTIME_EXIT_REASON[r.code] ??
        (sshSaidNothing(r.output)
          ? sshSilentReason('脚本')
          : `装运行时的脚本退出码 ${r.code} —— 原因在上面的输出里。`)
    }
  }
  return { ok: true, command, output: clip(r.output) }
}

/**
 * 这条引擎记录要不要「那台机器上登着 Claude」:只有 claude-code、而且用的不是网关账号时才要。
 * 走网关的令牌跟着会话配置过去,Codex 有它自己的登录 —— 拿 Claude 的登录去拦它们是拦错了人。
 *
 * 按**记录**判,不看项目:连接是整条记录共用的一条,那一刻还不知道后面是哪个项目来用。
 */
export function needsClaudeLogin(harness: Harness): boolean {
  if (harness.runtime !== 'claude-code') return false
  const account = accountRecord(nodeAccountId(harness))
  return !(account?.kind === 'gateway' && account.baseUrl)
}

/** ⑤ 那一步给人看的命令行。 */
function deployCommand(harness: Harness): string {
  const target = resolveColimaTarget(harness)
  return `(内部)连节点(${harness.id}) → ssh -F ${target.sshConfig} ${target.host} …`
}

/**
 * ⑤ 动手**之前**问一句:这条记录会不会卡在登录上。会 → 直接回那句「去登录」;不会 → null。
 *
 * 装节点要先把整台机器停下来,那台机器上别的引擎正在跑的会话全会断。没登 Claude 的话 `deployNode`
 * 走到第一步就拒,节点一个字节都没换 —— 等于白白掐掉人家的会话。所以这一问必须排在停机器前面。
 */
export async function deployBlocked(harness: Harness): Promise<ProvisionResult | null> {
  if (!needsClaudeLogin(harness)) return null
  const reason = await claudeLoginProblem(resolveColimaTarget(harness))
  return reason ? { ok: false, command: deployCommand(harness), output: '', reason } : null
}

/**
 * ⑤ 装节点 —— **直接复用** `colimaBackend.connect()`,不另写一套。
 *
 * 为什么不写一套"向导专用的部署":那个函数就是运行时真正走的路(查登录 → sha256 比对推 bundle →
 * 写 .token → 写 ssh 配置片段 → 起隧道 → 等 health + 校 instanceId → 核对节点会不会跑这个引擎)。
 * 向导跑另一条路的下场是「向导说装好了,一发话却起不来」—— 而向导存在的全部意义就是提前把这些坑撞完。
 *
 * ⚠️ 用 Claude 登录的那条记录,探不到 `~/.claude/.credentials.json` 就直接报那句「去登录」。按顺序走时
 *    ④ 已经把登录落好了,真看到它说明人**跳过了 ④**(向导每步都能单独点)。
 *    这里只如实报,那句「先走第 ④ 步」的提示留给 UI:它有整个向导的上下文。
 */
export async function deployNode(harness: Harness): Promise<ProvisionResult> {
  const target = resolveColimaTarget(harness)
  const command = deployCommand(harness)
  try {
    // 向导这一步是**人按下的**,冷却(colima-node 的 `downUntil`)不许挡它:上一次失败往往正是
    // 前面几步还没跑完,而人刚刚把它们跑完了。
    clearNodeCooldown(target.vmKey)
    await colimaBackend.connect(harness, { claudeLogin: needsClaudeLogin(harness) })
    const root = colimaCwdRoot(target.vmKey)
    return {
      ok: true,
      command,
      output:
        `执行节点已就绪。隧道:mac 127.0.0.1:${target.localPort} ⇢ VM 里节点的回环口\n` +
        `沙箱根:${root ?? '(节点没报 —— 远程项目的目录校验会拒,别急着建项目)'}\n` +
        `ssh-agent 转发:${target.forwardAgent ? '开(git 走宿主 agent 代签)' : '关(VM 里 git 会认证失败)'}`,
      cwdRoot: root
    }
  } catch (e) {
    return { ok: false, command, output: '', reason: e instanceof Error ? e.message : String(e) }
  }
}

// ── ④ VM 内 claude auth login(跨两次 IPC 的那条)────────────────────────────────

interface AuthSession {
  child: ChildProcess
  /** 从起进程到现在的全部输出(原始字节,取用时才剥转义)。第二次 IPC 要在里面找 URL / prompt。 */
  buf: string
  timer: NodeJS.Timeout
}
/** vmKey → 在途的授权会话。**按台**:登录文件是那台机器的,两台机器可以同时授权。 */
const authSessions = new Map<string, AuthSession>()

/** 杀掉某台机器的在途授权(幂等)。向导关掉、重来、或 TTL 到点都走这里。 */
export function cancelAuth(vmKey: string): void {
  const s = authSessions.get(vmKey)
  authSessions.delete(vmKey)
  if (!s) return
  clearTimeout(s.timer)
  try {
    s.child.kill('SIGTERM')
  } catch {
    // 已经退了
  }
}

/** app 退出兜底:别在系统里留一条等着粘 code 的 ssh。 */
export function cancelAllAuth(): void {
  for (const vmKey of [...authSessions.keys()]) cancelAuth(vmKey)
}

/** 这台现在有没有在等粘 code(UI 决定第 ④ 步显示"给 URL"还是"等 code")。 */
export function hasPendingAuth(vmKey: string): boolean {
  return authSessions.has(vmKey)
}

/**
 * ④a 起 `claude auth login --claudeai`,等它吐出授权 URL。
 *
 * 三处非这样不行的地方:
 *  · **`-tt`**:`Paste code here if prompted >` 是交互 prompt,没 pty 它不会问、也读不到我们写的 code。
 *  · **stdin 要是 pipe**(不能 `ignore`):第二次 IPC 靠它把 code 写进去。
 *  · **`redirect_uri` 落在 platform.claude.com**(实测,§5.7)⇒ VM 不需要浏览器、不需要入站端口、
 *    不需要再开一条端口转发。要是走 `http://localhost:<port>` 回调,这条路在无头 VM 里就是死的。
 *
 * 已经有在途会话时**先杀掉旧的**:两条 `claude auth login` 抢同一个 `~/.claude/` 是自找的麻烦,
 * 而 PKCE 的 verifier 各在自己进程内存里 —— 粘错一条的 code 只会换出一句看不懂的失败。
 */
export async function startAuth(harness: Harness, sink?: ProvisionSink): Promise<ProvisionResult> {
  const target = resolveColimaTarget(harness)
  const { vmKey } = target
  cancelAuth(vmKey)
  const args = [
    '-F',
    target.sshConfig,
    '-tt',
    '-o',
    'BatchMode=yes',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    target.host,
    claudeRemoteCommand('auth login --claudeai')
  ]
  const command = showCommand('ssh', args)
  const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] })
  // 对端提前收摊时 write/end 会 EPIPE,没有 'error' 监听就是 Unhandled 'error' ⇒ 打死主进程
  // (同 colima-node.runSsh 那条注释)。这里尤其要防:走这条路的正是「粘 code」。
  child.stdin?.on('error', () => {})

  const session: AuthSession = { child, buf: '', timer: setTimeout(() => cancelAuth(vmKey), AUTH_TTL_MS) }
  authSessions.set(vmKey, session)

  const url = await new Promise<string | null>((resolve) => {
    let settled = false
    const done = (v: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(wait)
      resolve(v)
    }
    const take = (d: Buffer): void => {
      const s = String(d)
      session.buf += s
      sink?.(s)
      // URL 和那句 prompt 谁先到不一定,拿到 URL 就够走下一步了。
      const found = parseAuthUrl(session.buf)
      if (found) done(found)
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    child.on('close', () => done(parseAuthUrl(session.buf)))
    // 30s 拿不到 URL 就算这一步失败:实测它 ~2s 就吐出来了,慢到 30s 只可能是别的毛病
    // (ssh 连不上、VM 里没装 claude、PATH 没补上)。
    const wait = setTimeout(() => done(parseAuthUrl(session.buf)), 30_000)
  })

  if (!url) {
    cancelAuth(vmKey)
    return {
      ok: false,
      command,
      output: clip(stripAnsi(session.buf)),
      reason: sshSaidNothing(session.buf)
        ? sshSilentReason('claude')
        : 'claude 起来了但没吐出授权 URL —— 原因在上面的输出里。'
    }
  }
  return { ok: true, command, output: clip(stripAnsi(session.buf)), authUrl: url }
}

/**
 * ④b 把浏览器里拿到的 code 写进那个进程的 stdin,等它换 token 落盘。
 *
 * **输出里要把 code 抹掉**:`-tt` 的 pty 会把我们写进去的东西**回显**出来,不抹就等于把
 * 一次性授权码原样印进向导的日志区(而那块是可选中、会被截图的)。它配上 PKCE 之后确实换不出
 * token,但"没有实际危害"不是"应该显示出来"的理由。
 */
export async function submitAuthCode(vmKey: string, code: string): Promise<ProvisionResult> {
  const s = authSessions.get(vmKey)
  const command = '(把 code 写进那条 ssh 的 stdin)'
  if (!s) {
    return { ok: false, command, output: '', reason: '那条授权会话已经不在了(超时或被取消)—— 重新走一遍第 ④ 步。' }
  }
  const trimmed = code.trim()
  if (!trimmed) return { ok: false, command, output: '', reason: 'code 是空的。' }

  const before = s.buf.length
  const exited = new Promise<void>((resolve) => {
    s.child.on('close', () => resolve())
    // 它换完 token 通常就自己退了;万一不退,10s 后也该往下走去问 auth status ——
    // **落盘早于退出**,所以不等它退也能验收。
    setTimeout(() => resolve(), 10_000)
  })
  s.child.stdin?.write(`${trimmed}\n`)
  await exited
  cancelAuth(vmKey)
  forgetClaudeLogin(vmKey) // 登录刚变过,下次连的时候重新看一眼

  const tail = stripAnsi(s.buf.slice(before))
  // 逐字抹掉回显的那一份。抹不掉时(pty 把它拆了行)这句是 no-op —— 不会假装抹了,
  // 所以 UI 那边也别把这段输出当成"保证不含 code"。
  return { ok: true, command, output: clip(tail.split(trimmed).join('‹已粘贴的 code›')) }
}

/**
 * ④c 验收:`claude auth status`。**这是 B4 的闸** —— 不返回 `loggedIn: true` 就别让向导走完。
 *
 * 为什么不顺手也判"能不能真答出一句话":那要花掉一次真实的模型回合(实测 7s / $0.04),还会
 * 往用户的套餐窗口里记一笔。验收留给这条只读的 status,真说话由人自己在项目里试第一句。
 */
export async function checkAuthStatus(harness: Harness): Promise<ProvisionResult> {
  const target = resolveColimaTarget(harness)
  const args = [
    '-F',
    target.sshConfig,
    '-o',
    'BatchMode=yes',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    target.host,
    claudeRemoteCommand('auth status')
  ]
  const command = showCommand('ssh', args)
  const r = await run('ssh', args, { timeoutMs: 30_000 })
  forgetClaudeLogin(target.vmKey) // 人在查登录,多半刚动过它;记住的旧答案作废
  const parsed = parseAuthStatus(r.output)
  const output = clip(stripAnsi(r.output))
  if (!parsed) {
    // 这一条禁了连接复用(上面的 ControlMaster=no / ControlPath=none),所以它是**最容易**
    // 撞上「新建连接开不出会话」的一步 —— 复用的子会话不走 sshd 的 PAM session 阶段,
    // 这条走。那种情况下报「没回 JSON」是把人往 claude 上带,方向全错。
    return {
      ok: false,
      command,
      output,
      reason: sshSaidNothing(r.output) ? sshSilentReason('登录') : '`claude auth status` 没回 JSON —— 上面是它真实的输出。'
    }
  }
  if (!parsed.loggedIn) {
    return {
      ok: false,
      command,
      output,
      authStatus: parsed,
      reason: `还是没登上(authMethod: ${parsed.authMethod})。重走 ④,code 要粘完整。`
    }
  }
  return { ok: true, command, output, authStatus: parsed }
}

/** 这台引擎的 ssh 坐标(向导要把「手工也行」那条命令原样显示出来)。 */
export function provisionSshHint(profile: string): { sshConfig: string; host: string } {
  return { sshConfig: colimaSshConfig(profile), host: colimaSshHost(profile) }
}

/** 测试用:清空在途授权会话(每个用例之间不许互相影响)。 */
export function __resetAuthSessionsForTest(): void {
  for (const [, s] of authSessions) clearTimeout(s.timer)
  authSessions.clear()
}
