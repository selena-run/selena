import { describe, it, expect, vi } from 'vitest'

// colima-provision → colima-node → electron(app.getAppPath)+ harness-secrets(safeStorage)。
// 这个文件只测**纯函数**(不 spawn、不摸盘),但 import 阶段要有 electron —— 给最小桩。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/repo' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))
// 「这条记录用哪个账号」由 model-config 解析、账号长什么样在 account-store;这里只测拿到之后怎么判。
const acct = vi.hoisted(() => ({ id: 'sub', table: {} as Record<string, { kind: string; baseUrl?: string }> }))
vi.mock('../model-config', () => ({ nodeAccountId: () => acct.id }))
vi.mock('../account-store', () => ({ accountRecord: (id: string) => acct.table[id] }))

import {
  DEFAULT_PROVISION_VM,
  augmentedPath,
  awaitingCode,
  buildRuntimeScript,
  claudeRemoteCommand,
  coerceVmSpec,
  colimaStartArgs,
  deployBlocked,
  needsClaudeLogin,
  parseAuthStatus,
  parseAuthUrl,
  parseColimaList,
  parseColimaListJson,
  parseSshAddList,
  provisionSshHint,
  resolveTool,
  showCommand,
  sshSaidNothing,
  stripAnsi,
  vmWasAlreadyRunning
} from './colima-provision'
import { __setClaudeLoginProbeForTest } from './colima-node'
import type { Harness } from '../../shared/harness'

// 造转义序列一律 fromCharCode,不写裸控制字节、也不写 \u001b —— 理由同 colima-provision 里那段:
// 源码里看不见的字节谁的格式化器都可能吃掉,而症状是「向导拿不到 URL」,没人往这儿找。
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)

// ── PATH:`which` 查不到不等于没装 ──────────────────────────────────────────────
//
// 这一条钉的是 Electron 主进程那份 launchd 极简 PATH(/usr/bin:/bin:/usr/sbin:/sbin)——
// `/opt/homebrew/bin` 不在里面,而用户的 colima 就装在那儿。裸 spawn('colima') 会 ENOENT,
// 而那台 VM 明明在跑,于是向导第 ① 步报「没装」。
describe('colima-provision · resolveTool', () => {
  const has = (...paths: string[]) => (p: string): boolean => paths.includes(p)

  it('PATH 里有就用 PATH 里那个,并且**按 PATH 顺序**取第一个', () => {
    expect(resolveTool('colima', { pathEnv: '/a:/b', exists: has('/b/colima') })).toBe('/b/colima')
    expect(resolveTool('colima', { pathEnv: '/a:/b', exists: has('/a/colima', '/b/colima') })).toBe('/a/colima')
  })

  it('★ PATH 里没有 → 回落 /opt/homebrew/bin、/usr/local/bin', () => {
    expect(resolveTool('colima', { pathEnv: '/usr/bin:/bin', exists: has('/opt/homebrew/bin/colima') })).toBe(
      '/opt/homebrew/bin/colima'
    )
    expect(resolveTool('colima', { pathEnv: '', exists: has('/usr/local/bin/colima') })).toBe('/usr/local/bin/colima')
    // Apple Silicon 那个前缀排在 Intel 前面(这台机器是前者)
    expect(resolveTool('c', { pathEnv: '', exists: has('/opt/homebrew/bin/c', '/usr/local/bin/c') })).toBe('/opt/homebrew/bin/c')
  })

  it('哪儿都没有 → null(才叫"没装")', () => {
    expect(resolveTool('colima', { pathEnv: '/a:/b', exists: () => false })).toBeNull()
  })
})

// ── 子进程的 PATH:绝对路径只解决半个问题 ────────────────────────────────────────
//
// `resolveTool` 管的是「**我们**够不够得到 colima」,这一组管的是「**colima** 够不够得到
// limactl」。2026-08-25 实测:第 ① 步全绿(它拿绝对路径问的版本)、第 ② 步 fatal ——
//   `lima compatibility error: … exec: "limactl": executable file not found in $PATH`
// 两者不矛盾:limactl 确实装了,只是不在子进程继承的那份 launchd PATH 里。
describe('colima-provision · augmentedPath', () => {
  it('★ 极简 PATH 后面补上 homebrew 两个前缀(colima 靠它 spawn limactl)', () => {
    expect(augmentedPath('/usr/bin:/bin')).toBe('/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin')
  })

  it('已经在里面的不重复加,顺序也不动 —— 用户自己排的优先级归他', () => {
    expect(augmentedPath('/opt/homebrew/bin:/usr/bin')).toBe('/opt/homebrew/bin:/usr/bin:/usr/local/bin')
  })

  it('PATH 是空的也给得出两个前缀(不是回落到空串)', () => {
    expect(augmentedPath('')).toBe('/opt/homebrew/bin:/usr/local/bin')
  })
})

// ── 第 ③ 步:VM 里装运行时 ──────────────────────────────────────────────────────
//
// 这一步补于 2026-08-25。在它之前向导只有四步,而 `colima start` 建出来的是一台**空 Ubuntu**
// —— 实测 stable 上 `~/node` 不存在、`claude` not found,于是原来的 ③④ 各报一句看不出根因的错。
describe('colima-provision · buildRuntimeScript', () => {
  const s = buildRuntimeScript()

  // ★ 最重要的一条:**真把脚本喂给 shell** 做语法检查(`-n` 只解析不执行)。下面那些 `toContain`
  //   看的是"某几个字在不在",而脚本是 `.join('\n')` 拼出来的一百多行 —— 里面有 case/if/for、
  //   有嵌套引号、有 printf 的转义。字全在而脚本一行都跑不了,是这一类代码最常见的坏法
  //   (host-exec 的 `.join('; ')` 就是这么炸的)。判据必须是"shell 认不认"。
  //
  //   只测 bash:这段是 `ssh host '<script>'` 交给**远端** VM 的 shell 跑的,那是 Ubuntu 的 bash,
  //   不是 mac 上的 zsh。
  it('★ 脚本在 bash 里语法是合法的(-n 解析)', async () => {
    const { execFile } = await import('node:child_process')
    const r = await new Promise<{ code: number; err: string }>((resolve) => {
      const p = execFile('/bin/bash', ['-n'], (e, _o, stderr) =>
        resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, err: stderr })
      )
      p.stdin?.end(s)
    })
    expect(`${r.code} ${r.err}`.trim()).toBe('0')
  })

  it('三处源全指国内:node 二进制 / npm registry / apt', () => {
    expect(s).toContain('https://cdn.npmmirror.com/binaries/node')
    expect(s).toContain('npm config set registry https://registry.npmmirror.com')
    expect(s).toContain('https://mirrors.aliyun.com')
    // 官方源一个都不该剩下 —— 漏一个的症状是"大部分很快,某一步莫名卡几分钟"。
    expect(s).not.toContain('nodejs.org')
    expect(s).not.toContain('registry.npmjs.org')
  })

  // ★ arm64 的 Ubuntu 仓库路径是 `ubuntu-ports`,不是 `ubuntu`。写错的症状是**每个源都 404**,
  //   而 colima 在 Apple Silicon 上建出来的一定是 arm64 —— 也就是默认就踩。
  it('★ arm64 走 ubuntu-ports、x86_64 走 ubuntu,两条都在', () => {
    expect(s).toContain('aarch64|arm64) NODE_ARCH=linux-arm64; APT_PATH=ubuntu-ports')
    expect(s).toContain('x86_64) NODE_ARCH=linux-x64; APT_PATH=ubuntu ;;')
  })

  // 镜像版本是 **colima** 定的(我们的 colima start 不带 --disk-image),它升级换 Ubuntu 版本时
  // 写死的 codename 会静默指向一个不存在的套件。所以 codename 必须现读。
  it('★ 架构和 codename 都现读,不写死', () => {
    expect(s).toContain('ARCH=$(uname -m)')
    expect(s).toContain('. /etc/os-release')
    expect(s).toContain('"$VERSION_CODENAME"')
    expect(s).not.toContain('noble')
  })

  it('node 版本钉死(bundle 是 --target=node22 打的,大版本得对上)', () => {
    expect(s).toContain('v22.23.2')
  })

  // 2026-08-25 实测:colima 建出来的 Ubuntu 里**没有 xz**,`tar -xJf` 当场
  // `tar (child): xz: Cannot exec: No such file or directory`;而补装 xz 要 apt、apt 要 root,
  // 正好是这台 VM 没有的 —— 死结。gzip 是 tar 自带的,换成 .tar.gz 把这个依赖整个去掉。
  it('★ tarball 用 .tar.gz 不用 .tar.xz(VM 里没有 xz)', () => {
    expect(s).toContain('.tar.gz')
    expect(s).toContain('tar -xzf node.tar.gz')
    expect(s).not.toContain('.tar.xz')
    expect(s).not.toContain('xJf')
  })

  it('每一段都先探再装 —— 重跑只补没装完的那截,不重下 tarball', () => {
    expect(s).toContain('if [ -x "$HOME/node/bin/node" ]; then')
    expect(s).toContain('if [ -x "$HOME/node/bin/claude" ]; then')
    expect(s).toContain(`grep -q 'node/bin' "$f" ||`)
    expect(s).toContain('require.resolve("@anthropic-ai/claude-agent-sdk")')
  })

  // apt 那段是**软的**:实测 VM 登录用户不在 sudo 组(`sudo:x:27:` 空),换源要 root 而它可能没有。
  // 让它硬失败等于因为一个这条链根本用不到的东西(全程 curl + npm)挡住整步。
  it('★ 探不到免密提权就跳过 apt,不是整步失败', () => {
    expect(s).toContain('if sudo -n true 2>/dev/null; then')
    expect(s).toContain('没有免密提权')
    // 覆盖前先备份:那文件是 cloud-init 写的,盖错了没有第二份。
    expect(s).toContain('.selena-bak')
  })

  // 两条都是 2026-08-25 从一次真实失败里补的。
  it('★ 备份不落在 sources.list.d 里(否则 apt 每次都刷 invalid filename extension)', () => {
    expect(s).toContain('BAK=/etc/apt/ubuntu.sources.selena-bak')
    expect(s).not.toContain('$SRC.selena-bak')
  })

  // 换了源不 update,之后每个 `apt install X` 都说 `no installation candidate` —— 看着像
  // "这个包没了",其实只是索引还是旧源那份。
  it('★ 换完源立刻 apt-get update,且它失败不掐断整步', () => {
    expect(s).toContain('sudo -n apt-get update -qq || echo')
  })

  it('sandbox 根 work/ 在装依赖那一步就建出来(节点起来之前就得在)', () => {
    expect(s).toContain('mkdir -p "$HOME/selena-node/work"')
  })
})

// ── `colima list` 的那一行 ──────────────────────────────────────────────────────
//
// 实测形状(colima 0.10.3):
//   PROFILE    STATUS     ARCH       CPUS    MEMORY    DISK     RUNTIME    ADDRESS
//   default    Running    aarch64    4       8GiB      30GiB    docker
describe('colima-provision · parseColimaList', () => {
  const raw = [
    'PROFILE    STATUS     ARCH       CPUS    MEMORY    DISK     RUNTIME    ADDRESS',
    'default    Running    aarch64    4       8GiB      30GiB    docker',
    'selena-b   Stopped    aarch64    4       8GiB      60GiB    docker'
  ].join('\n')

  it('取对应 profile 那一行的第 1 列(状态)', () => {
    expect(parseColimaList(raw, 'default')).toBe('Running')
    expect(parseColimaList(raw, 'selena-b')).toBe('Stopped')
  })

  it('这个 profile 还不存在 → null(而不是猜一个状态)', () => {
    expect(parseColimaList(raw, 'nope')).toBeNull()
    expect(parseColimaList('', 'default')).toBeNull()
  })

  // ★ 为什么按列 `===` 比而不是整行正则:`default` 是 `default-2` 的**子串**。
  //   整行 /default/ 会在只有 default-2 的机器上报「default 在 Running」,
  //   而向导下一步就去连一台不存在的 VM,报一句 ssh 拿不到配置文件的怪错。
  it('★ profile 名互为子串时不认错(default vs default-2)', () => {
    const two = ['PROFILE  STATUS', 'default-2  Running'].join('\n')
    expect(parseColimaList(two, 'default')).toBeNull()
    expect(parseColimaList(two, 'default-2')).toBe('Running')
  })
})

// ── `--json`:把这台 VM **现在实际是多少**读回来 ────────────────────────────────────
//
// 由来(2026-08-25):向导第 ② 步那三格原先只是个凭空的默认值 4/8/60,而这台 mac 上的
// `default` 实际是 4C/8GiB/**30GiB**。人看到 60 以为"保持现状",按下去其实是在申请一次
// 要先 `colima stop` 的磁盘扩容。真值只有 colima 知道 —— 而且人完全可能在终端自己改过。
//
// 下面的 raw 是**真机原样输出**(PATH=/opt/homebrew/bin colima list --json)。
describe('colima-provision · parseColimaListJson', () => {
  const raw = [
    '{"name":"default","status":"Running","arch":"aarch64","cpus":4,"memory":8589934592,"disk":32212254720,"runtime":"docker"}',
    '{"name":"stable","status":"Running","arch":"aarch64","cpus":2,"memory":4294967296,"disk":32212254720,"runtime":"docker"}'
  ].join('\n')

  it('★ 一行一个 JSON(JSON Lines,不是数组);字节换算成 GiB', () => {
    expect(parseColimaListJson(raw, 'default')).toEqual({
      status: 'Running',
      spec: { cpu: 4, memory: 8, disk: 30 } // ← 30,不是表单默认的 60
    })
    expect(parseColimaListJson(raw, 'stable')?.spec).toEqual({ cpu: 2, memory: 4, disk: 30 })
  })

  it('整段 JSON.parse 会失败 —— 钉住这件事,别有人"顺手改简单点"', () => {
    expect(() => JSON.parse(raw)).toThrow()
  })

  it('这个 profile 不在里面 / 空输入 → null(向导据此显示"还不存在")', () => {
    expect(parseColimaListJson(raw, 'nope')).toBeNull()
    expect(parseColimaListJson('', 'default')).toBeNull()
  })

  it('★ 非 JSON 的行不能把整次探测搞挂:colima 把 level=fatal 那种日志写在同一个流里', () => {
    const noisy = [
      'time="2026-08-25T19:17:44+08:00" level=warning msg="something"',
      raw.split('\n')[0],
      '{"name":"half"' // 被截断的一行
    ].join('\n')
    expect(parseColimaListJson(noisy, 'default')?.spec.cpu).toBe(4)
    expect(parseColimaListJson(noisy, 'half')).toBeNull()
  })

  it('字段缺失/类型不对 → 0(不是 NaN:它会一路飘到界面上显示 NaNGiB)', () => {
    const bad = '{"name":"x","status":"Running"}'
    expect(parseColimaListJson(bad, 'x')).toEqual({ status: 'Running', spec: { cpu: 0, memory: 0, disk: 0 } })
    expect(parseColimaListJson('{"name":"y","cpus":"4"}', 'y')?.spec.cpu).toBe(0)
  })

  it('★ 换算不四舍五入就会显示 29.999 这种数 —— 除不尽时取整', () => {
    const odd = `{"name":"z","status":"Stopped","cpus":8,"memory":34359738368,"disk":${32212254720 + 1}}`
    expect(parseColimaListJson(odd, 'z')?.spec).toEqual({ cpu: 8, memory: 32, disk: 30 })
  })
})

// ── §3.3.1 坑①:`-A` 只转发**已经在 agent 里**的 key ────────────────────────────
//
// agent 是空的时候,VM 里 git 一定认证失败,而那个错长得像网络问题。Selena 替不了用户
// `ssh-add`(要 passphrase),所以只能探出来、说清楚。
describe('colima-provision · parseSshAddList', () => {
  const one = '3072 SHA256:CEz4jXaxP7b8Hg3pnydwJ6mBR3ZBESuFbaNW0qxCGoo zhangsan@localhost (RSA)'

  it('数出 agent 里的 key 条数', () => {
    expect(parseSshAddList(one, 0)).toBe(1)
    expect(parseSshAddList(`${one}\n256 SHA256:xxxx a@b (ED25519)`, 0)).toBe(2)
  })

  it('agent 在但空的 → 0', () => {
    expect(parseSshAddList('The agent has no identities.', 1)).toBe(0)
  })

  // ★★ `-1` 和 `0` 必须分开:0 = 「agent 在,你去 ssh-add 一把」;-1 = 「agent 根本连不上,
  //    先看 SSH_AUTH_SOCK」。混成一个数,向导就会让人去 ssh-add,而 ssh-add 也一样连不上 agent。
  it('★ 连不上 agent(exit 2)→ -1,不是 0', () => {
    expect(parseSshAddList('Error connecting to agent: No such file or directory', 2)).toBe(-1)
    // 非 0 退出、又一条都没解析出来 —— 同样是"问不出来",别报成"空的"
    expect(parseSshAddList('bash: ssh-add: command not found', 127)).toBe(-1)
  })
})

// ── 剥转义:第 ④ 步非有不可 ────────────────────────────────────────────────────
describe('colima-provision · stripAnsi', () => {
  it('剥 CSI(颜色/光标)', () => {
    expect(stripAnsi(`${ESC}[32mok${ESC}[0m`)).toBe('ok')
    expect(stripAnsi(`${ESC}[2K${ESC}[1Gline`)).toBe('line')
  })

  it('剥 OSC —— BEL 和 ST(ESC \\)两种收尾都认', () => {
    expect(stripAnsi(`${ESC}]0;title${BEL}x`)).toBe('x')
    expect(stripAnsi(`${ESC}]0;title${ESC}\\x`)).toBe('x')
  })

  it('★ OSC-8 超链接:剥完只剩可见文本那一份', () => {
    const u = 'https://claude.com/cai/oauth/authorize?code=true&state=abc'
    // 实测形状:ESC]8;;<URL>ESC\<可见文本>ESC]8;;ESC\
    expect(stripAnsi(`${ESC}]8;;${u}${ESC}\\${u}${ESC}]8;;${ESC}\\`)).toBe(u)
  })

  it('没有转义的普通文本一个字节不动(含中文)', () => {
    expect(stripAnsi('普通一行\n第二行')).toBe('普通一行\n第二行')
  })
})

// ── 「远端到底开口了没」──────────────────────────────────────────────────────────
//
// 这一档存在的全部理由是**报错方向**。2026-08-25 真机上撞到过:VM 里 systemd-logind 死循环、
// 不应答 D-Bus CreateSession,ssh 认证过了、channel open 发出去了,等不到 type 91 —— 我们 30s
// 超时把它 SIGTERM,buf 里只剩 ssh 自己那句告别语。当时向导报的是「常见:VM 里没装 claude、
// $HOME/node/bin 里没有它」,三条全是错方向,排查因此绕了一大圈。
describe('colima-provision · sshSaidNothing', () => {
  it('★ 只有 ssh 自己的告别语 → 算"没开口"(它是 ssh 客户端打的,不是远端说的)', () => {
    // ⚠️ 就是这个形状让人跑偏的。判 `buf === ''` 会漏掉它 —— 有 33 个字节,看着"有输出"。
    expect(sshSaidNothing('Connection to 127.0.0.1 closed.\r\n')).toBe(true)
    expect(sshSaidNothing('Shared connection to lima-colima-stable closed.\n')).toBe(true)
  })

  it('空的、只有空白的 → 也算没开口', () => {
    expect(sshSaidNothing('')).toBe(true)
    expect(sshSaidNothing('\r\n  \n')).toBe(true)
  })

  it('远端真说了话(哪怕只是一句报错)→ 不算,方向该指向那句话', () => {
    expect(sshSaidNothing('bash: claude: command not found\nConnection to 127.0.0.1 closed.\n')).toBe(false)
    expect(sshSaidNothing('Permission denied (publickey).')).toBe(false)
  })

  it('带颜色转义的输出不会被误判成空', () => {
    expect(sshSaidNothing(`${ESC}[32mok${ESC}[0m`)).toBe(false)
    // 反过来:纯转义、剥完什么都不剩 → 仍算没开口
    expect(sshSaidNothing(`${ESC}[2K${ESC}[1G`)).toBe(true)
  })
})

// ── 授权 URL ───────────────────────────────────────────────────────────────────
describe('colima-provision · parseAuthUrl', () => {
  const u =
    'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e' +
    '&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback' +
    '&scope=user%3Ainference&code_challenge=abc&code_challenge_method=S256&state=xyz'

  it('从实测那三行里抠出 URL', () => {
    const raw = ['COLS=0 0', 'Opening browser to sign in…', `If the browser didn't open, visit: ${u}`, 'Paste code here if prompted > '].join(
      '\n'
    )
    expect(parseAuthUrl(raw)).toBe(u)
  })

  it('URL 走 OSC-8 发出来(实测就是这样)也抠得出,且只有一份', () => {
    const raw = `If the browser didn't open, visit: ${ESC}]8;;${u}${ESC}\\${u}${ESC}]8;;${ESC}\\\nPaste code here if prompted > `
    expect(parseAuthUrl(raw)).toBe(u)
  })

  // ★★ 这道截断是给「stripAnsi 将来漏了一种转义形状」留的保险:两份 URL 在字节流里是**紧邻**的
  //    (…&state=xyz 后面直接接 https://…),`\S+` 会一口吞掉两份拼成一个死 URL —— 而它看起来
  //    完全正常,人在浏览器里授权成功、code 却换不出 token。
  it('★ 两份 URL 粘在一起(转义没剥掉)→ 在第二个 https:// 处截断,退化成仍然可用的那一份', () => {
    expect(parseAuthUrl(`visit: ${u}${u}`)).toBe(u)
  })

  it('拿不到就回 null,**不猜** —— 拼错的 URL 比不给更糟', () => {
    expect(parseAuthUrl('')).toBeNull()
    expect(parseAuthUrl('bash: claude: command not found')).toBeNull()
    // 不是 authorize 端点的 claude.com 链接不算(比如输出里顺手印的文档地址)
    expect(parseAuthUrl('see https://claude.com/docs/setup for help')).toBeNull()
  })
})

describe('colima-provision · awaitingCode', () => {
  it('认出那句 prompt(实测它后面没有换行,只能靠子串判)', () => {
    expect(awaitingCode('Paste code here if prompted > ')).toBe(true)
    expect(awaitingCode(`${ESC}[1mPaste code here if prompted >${ESC}[0m `)).toBe(true)
    expect(awaitingCode('Opening browser to sign in…')).toBe(false)
  })
})

// ── ④c 验收闸 ─────────────────────────────────────────────────────────────────
describe('colima-provision · parseAuthStatus', () => {
  it('实测那两种回答都认', () => {
    expect(parseAuthStatus('{"loggedIn": false, "authMethod": "none"}')).toEqual({ loggedIn: false, authMethod: 'none' })
    expect(parseAuthStatus('{"loggedIn": true, "authMethod": "oauth_token"}')).toEqual({ loggedIn: true, authMethod: 'oauth_token' })
  })

  it('JSON 前后掺了 ssh banner / 颜色码也认(取第一个 { 到最后一个 })', () => {
    expect(parseAuthStatus(`Warning: Permanently added …\n${ESC}[32m{"loggedIn": true}${ESC}[0m\n`)).toEqual({
      loggedIn: true,
      authMethod: 'unknown'
    })
  })

  // ★★ 只认 JSON。这一步是 B4 的**验收闸**:放宽成"输出里有 true 就算登上",向导就会在一台
  //    「看起来建好了、一说话就 Not logged in」的引擎上走完 —— 那正是它要防的事。
  it('★ 不是 JSON / 没有 loggedIn / loggedIn 不是布尔 → null(fail closed)', () => {
    expect(parseAuthStatus('Not logged in · Please run /login')).toBeNull()
    expect(parseAuthStatus('logged in: true')).toBeNull() // 有 "true" 但不是 JSON
    expect(parseAuthStatus('{"authMethod": "oauth_token"}')).toBeNull()
    expect(parseAuthStatus('{"loggedIn": "true"}')).toBeNull() // 字符串 "true" 不算
    expect(parseAuthStatus('{ 坏 JSON')).toBeNull()
    expect(parseAuthStatus('')).toBeNull()
  })
})

// ── `colima start` 的 argv ─────────────────────────────────────────────────────
describe('colima-provision · colimaStartArgs', () => {
  it('vz + virtiofs(qemu 慢一个数量级),profile 和三个规格都在', () => {
    const a = colimaStartArgs('selena-b', { cpu: 4, memory: 8, disk: 60 })
    expect(a.slice(0, 3)).toEqual(['start', '-p', 'selena-b'])
    expect(a).toContain('--vm-type')
    expect(a).toContain('vz')
    expect(a).toContain('virtiofs')
    expect(a.join(' ')).toContain('--cpu 4')
    expect(a.join(' ')).toContain('--memory 8')
    expect(a.join(' ')).toContain('--disk 60')
  })

  // ★★ 不变式:代码留在 VM 内部磁盘,**不 bind-mount 宿主目录**(§5.2)。
  //    挂了宿主目录,VM 里每次 open 又要过宿主那层文件扫描(实测 ~420µs vs VM 内 1.6µs,260 倍),
  //    整个搬进 VM 的理由就没了 —— 而这件事在界面上一点症状都没有,只是"莫名其妙的慢"。
  it('★ 一个 --mount 都不许有', () => {
    const a = colimaStartArgs('p', DEFAULT_PROVISION_VM)
    expect(a).not.toContain('--mount')
    expect(a.filter((x) => x === '--mount-type')).toHaveLength(1) // --mount-type 是另一回事,别连坐
  })
})

// ── VM 规格的入站校验 ──────────────────────────────────────────────────────────
// ── 「开机」这一下到底动没动机器 ────────────────────────────────────────────────
//
// 动了 ⇒ 旧隧道指着一台已经不在的机器,要拆掉重来;没动 ⇒ 不许拆,那会断掉这台上正在跑的所有会话。
describe('colima-provision · vmWasAlreadyRunning', () => {
  it('colima 说本来就在跑(带颜色也认)→ 没动', () => {
    expect(vmWasAlreadyRunning('time="2026-12-23T10:00:00+08:00" level=warning msg="already running, ignoring"')).toBe(true)
    expect(vmWasAlreadyRunning(`${ESC}[33mWARN${ESC}[0m[0000] already ${ESC}[1mrunning${ESC}[0m, ignoring`)).toBe(true)
  })

  it('真开了机的输出、空输出 → 动了(认不准就当动了,多断一次比留一条死隧道强)', () => {
    expect(vmWasAlreadyRunning('level=info msg="starting colima [profile=stable]"\nlevel=info msg=done')).toBe(false)
    expect(vmWasAlreadyRunning('level=info msg="docker is already running"')).toBe(false)
    expect(vmWasAlreadyRunning('')).toBe(false)
  })
})

// ── 谁要先查「那台机器上登没登 Claude」 ──────────────────────────────────────────
describe('colima-provision · needsClaudeLogin', () => {
  const rec = (runtime: Harness['runtime']): Harness => ({
    id: 'x',
    name: 'x',
    runtime,
    location: 'remote',
    transport: { kind: 'colima', profile: 'stable', localPort: 8790 }
  })
  const using = (id: string, a?: { kind: string; baseUrl?: string }): void => {
    acct.id = id
    acct.table = a ? { [id]: a } : {}
  }

  it('★ Claude 记录用订阅登录 → 要查', () => {
    using('sub', { kind: 'subscription' })
    expect(needsClaudeLogin(rec('claude-code'))).toBe(true)
  })

  it('★ Claude 记录走网关 → 不查:令牌跟着会话配置过去,那台机器上不必登 Claude', () => {
    using('gw', { kind: 'gateway', baseUrl: 'https://gw.example' })
    expect(needsClaudeLogin(rec('claude-code'))).toBe(false)
  })

  it('网关还没填地址 / 账号查不到 → 会落回机器自己的登录,照查', () => {
    using('gw', { kind: 'gateway' })
    expect(needsClaudeLogin(rec('claude-code'))).toBe(true)
    using('gone')
    expect(needsClaudeLogin(rec('claude-code'))).toBe(true)
  })

  it('★ 别的引擎一律不查(哪怕账号解析出来是个订阅)', () => {
    using('sub', { kind: 'subscription' })
    expect(needsClaudeLogin(rec('codex'))).toBe(false)
  })

  // 装节点要停掉整台机器,所以「注定会被登录拦下来」得在停之前就说出来。
  it('★ deployBlocked:没登 Claude → 回那句「去登录」;登着 / 走网关 / 别的引擎 → 放行', async () => {
    let answer = 'missing'
    const probe = vi.fn(async () => answer)
    __setClaudeLoginProbeForTest(probe)
    try {
      using('sub', { kind: 'subscription' })
      const r = await deployBlocked(rec('claude-code'))
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/^这台执行节点上没有 Claude 凭据。/) })
      expect(r?.command).toContain('lima-colima-stable')
      expect(probe).toHaveBeenCalledTimes(1)
      // 这两种和 Claude 的登录无关,连问都不该去问
      await expect(deployBlocked(rec('codex'))).resolves.toBeNull()
      using('gw', { kind: 'gateway', baseUrl: 'https://gw.example' })
      await expect(deployBlocked(rec('claude-code'))).resolves.toBeNull()
      expect(probe).toHaveBeenCalledTimes(1)
      using('sub', { kind: 'subscription' })
      answer = 'login 512'
      await expect(deployBlocked(rec('claude-code'))).resolves.toBeNull()
    } finally {
      __setClaudeLoginProbeForTest(null)
    }
  })
})

describe('colima-provision · coerceVmSpec', () => {
  it('好值原样过', () => {
    expect(coerceVmSpec({ cpu: 6, memory: 16, disk: 100 })).toEqual({ cpu: 6, memory: 16, disk: 100 })
  })

  it('缺席 / 垃圾 / 非整数 / 非正 → 回落默认值,**不拒**(表单空着不该报错)', () => {
    expect(coerceVmSpec({})).toEqual(DEFAULT_PROVISION_VM)
    expect(coerceVmSpec(null)).toEqual(DEFAULT_PROVISION_VM)
    expect(coerceVmSpec('4C8G')).toEqual(DEFAULT_PROVISION_VM)
    expect(coerceVmSpec({ cpu: '4', memory: 8.5, disk: -1 })).toEqual(DEFAULT_PROVISION_VM)
  })

  it('越界 → 回一句人话(说清哪一格、区间是多少),而不是让 colima 报它自己的错', () => {
    for (const bad of [{ cpu: 99 }, { memory: 999 }, { disk: 5 }, { disk: 9999 }]) {
      const r = coerceVmSpec(bad)
      expect(typeof r).toBe('string')
      expect(r as string).toMatch(/\d/) // 里面必须带数字(区间或他填的那个值)
    }
    expect(coerceVmSpec({ cpu: 99 }) as string).toContain('CPU')
    expect(coerceVmSpec({ memory: 999 }) as string).toContain('内存')
    expect(coerceVmSpec({ disk: 5 }) as string).toContain('磁盘')
  })

  // 默认磁盘 60 而不是 colima 自己的 30:现在这台 30G 装完镜像 + 一个中型仓库就见底了(§3.4)。
  it('默认值在区间内,且磁盘留够', () => {
    expect(coerceVmSpec(DEFAULT_PROVISION_VM)).toEqual(DEFAULT_PROVISION_VM)
    expect(DEFAULT_PROVISION_VM.disk).toBeGreaterThanOrEqual(60)
  })
})

describe('colima-provision · 远端命令与显示', () => {
  it('claudeRemoteCommand:补 PATH(非交互 ssh 不 source rc,不补就 command not found)', () => {
    const c = claudeRemoteCommand('auth login --claudeai')
    expect(c).toContain('PATH="$HOME"/node/bin:"$PATH"')
    expect(c).toContain('claude auth login --claudeai')
    expect(c.indexOf('PATH')).toBeLessThan(c.indexOf('claude auth')) // 补在前面才有用
  })

  // 这一行是给人**抄进终端**的(向导的「手工也行」那条)。带空格/引号的段不加引号,人抄过去就是
  // 另一条命令 —— 而它跑出来的错和向导报的错完全对不上。
  it('showCommand:带空白或引号的参数会被单引号包住,单引号本身也转义', () => {
    expect(showCommand('ssh', ['-F', '/cfg', 'host'])).toBe('ssh -F /cfg host')
    expect(showCommand('ssh', ['h', 'echo hi'])).toBe("ssh h 'echo hi'")
    expect(showCommand('x', ['a"b'])).toBe(`x 'a"b'`)
    // 单引号用 POSIX 那套 `'\''`(收口 → 转义的单引号 → 再开口),不是 `\'` ——
    // 后者在单引号串**里面**没有转义语义,抄进 shell 会得到一个不闭合的引号、命令直接挂在那儿等输入。
    expect(showCommand('x', ["it's"])).toBe(`x 'it'\\''s'`)
    // `$` 也要包:抄进 shell 会被展开成空(远端命令里满是 "$HOME")
    expect(showCommand('ssh', ['h', 'cd "$HOME"'])).toContain(`'cd "$HOME"'`)
  })

  it('provisionSshHint:坐标和 colima-node 那套是同一个公式(default 那台不带后缀)', () => {
    expect(provisionSshHint('default')).toEqual({
      sshConfig: expect.stringMatching(/\.colima\/_lima\/colima\/ssh\.config$/) as unknown as string,
      host: 'lima-colima'
    })
    expect(provisionSshHint('selena-b').host).toBe('lima-colima-selena-b')
  })
})
