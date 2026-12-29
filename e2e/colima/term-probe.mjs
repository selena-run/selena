// 远程项目的**底部终端**真机探针(在 **mac 宿主** 执行)—— 设计文档 §3.4(P1)。
//
// 单测(src/main/harness/node-run.test.ts + src/main/terminal.test.ts)钉的是**字符串和分流**:
// 命令行长什么样、闸在什么条件下放行、`cwd` 落在本机哪儿。它们证明不了五件只有真机能回答的事:
//   ① 那条命令行**真的能开出一个活着的交互 shell** —— 而不是 ssh 连上了却卡在某个 rc 上;
//   ② ★ 那个 shell 真的开在**节点**里 —— `uname -s` 是 Linux 而不是 Darwin。这条是整份计划里
//      最坏那个失效的哨兵:mac 上恰好有一个同名目录时,"在 VM 里敲的" `rm -rf build` 删的是这台
//      机器上的东西,**没有任何征兆**(见 terminal.ts 的 REMOTE_TERM_MSG);
//   ③ ★ 窗口尺寸真的传过去、并且**跟着面板变** —— vim / less / htop 全靠这个。`-tt` 把本机 pty
//      的 winsize 转给远端、resize 时靠 SIGWINCH 再转一次;这套转发只有真 ssh + 真 pty 答得了;
//   ④ `cd … || exit 1` 那道闸在真机上确实**拦住**了(目录不在时立刻退,而不是掉进 `$HOME`);
//   ⑤ ★ ssh 自己失败到底是不是 **255** —— terminal.ts 里那句 SSH_FAIL_MSG 的判据就是这个数,
//      它是我拍的、没在真机上验过。这条挂了的话,提示会顶在一个正常退出的 shell 上面。
// 顺带记下 VM 里 `bash -l` 的 `LANG` / charmap —— 非 UTF-8 的 locale 会让中文文件名变问号,
// 而这件事在这台 mac 上一点征兆都没有。
//
// ── 它**不**碰节点的 RPC ────────────────────────────────────────────────────────────
// 这一路和 8790 那个 http 节点无关(终端不走 RPC,走的是另起一路 ssh),所以不需要 token、
// 不需要隧道、Selena 开着还是关着都能跑。只读:除了在项目目录里 `pwd`,一个字节都不写。
//
// ⚠️ 命令行是**照着** `buildNodeShellCommand` 重拼的一份,不是 import 来的(那边是 TS,这边是
//    裸 node)。所以这份探针**不负责**"字符串一致",那是 node-run.test.ts 的活;它负责"这个形状
//    在真机上到底怎么表现"。两处形状哪天分了岔,C/F 组会红在"PATH 里没有 node"这种地方。
// ⚠️ 还有一层差别:生产里这串会再被交给本机 `$SHELL -i -l -c`(startTerm 的 commandShell),
//    这里直接 spawn argv,少一层本机引用。那一层的引用正确性也在 node-run.test.ts 里钉。
//
// ── 为什么要一段 python ────────────────────────────────────────────────────────────
// 要验 ③ 就得有一个**本机 pty**,而且要能改它的 winsize。repo 里的 node-pty 是按 Electron 的
// ABI 编的,裸 node 加载不了;mac 自带的 python3 三行就能开 pty + TIOCSWINSZ,于是用它当驱动。
// 驱动只做四件事:开 pty(指定行列)→ spawn ssh → 分阶段写入/等标记 → 收退出码。
//
// 跑法(mac 上,colima 起着即可):
//   VM_PROJ=/home/<user>.linux/selena-node/work/<项目目录> node e2e/colima/term-probe.mjs
// env:VM_PROJ(必填,项目在**节点上**的绝对路径)
//     SSH_CONFIG(默认 ~/.colima/_lima/colima/ssh.config) · SSH_HOST(默认 lima-colima)
// 退出码:0 全过 · 5 有判定项失败 · 64 环境/前置不满足(**不是**被测代码的锅)

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SSH_CONFIG = process.env.SSH_CONFIG ?? join(homedir(), '.colima/_lima/colima/ssh.config')
const SSH_HOST = process.env.SSH_HOST ?? 'lima-colima'
const PROJ = process.env.VM_PROJ ?? ''

// 故意取两个"谁都不会当默认值"的数:80×24 是 ssh 拿不到本机 termios 时的兜底,
// 24/80 出现在结果里就说明尺寸根本没从我们这儿传过去。
const ROWS_1 = 41
const COLS_1 = 137
const ROWS_2 = 30
const COLS_2 = 100

if (!PROJ) {
  console.error('需要 VM_PROJ(项目在节点上的绝对路径)。用法见本文件头。')
  process.exit(64)
}

// ── 记分板(照 h9-fork-probe.mjs)──────────────────────────────────────────────────
const rows = []
let group = ''
const G = (g) => {
  group = g
  console.log(`\n== ${g} ==`)
}
function check(name, pass, detail = '') {
  rows.push({ group, name, pass })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${detail ? `  — ${detail}` : ''}`)
}
/** 只记事实、不判对错。 */
function note(name, detail) {
  console.log(`  · ${name}: ${detail}`)
}
/** 前置不满足 —— 不是失败,是**没得测**。混进 rows 会变成一份看不懂的成绩单。 */
function bail(why, hint) {
  console.log(`\n${'═'.repeat(70)}`)
  console.log(`⚠️  前置不满足,没跑成:${why}`)
  if (hint) console.log(`    → ${hint}`)
  console.log('TERM_SKIPPED ⚠️')
  process.exit(64)
}

// ⚠️ 解析一律取**最后一个**匹配:`-tt` 的远端 pty 会把我们写进去的那行命令**回显**一遍,
//    于是同一个标记名在输出里至少出现两次(一次是命令本身、一次是它的输出)。取第一个
//    匹配会读到 `SZ=%s` 这种命令原文。
function last(re, text) {
  const all = [...text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))]
  return all.length ? all[all.length - 1] : null
}

// ── 被测的那个形状:照抄 buildNodeShellCommand / baseSshArgs ────────────────────────
const REMOTE_SHELL_EXEC = 'exec "${SHELL:-/bin/bash}" -l'
/** = buildNodeRunScript({ dir, exec }):PATH → `cd … || exit 1` → exec。 */
function remoteScript(dir, exec) {
  return [`export PATH="$HOME"/node/bin:"$PATH"`, `cd ${shQuote(dir)} || exit 1`, exec].join('\n')
}
function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}
/** = baseSshArgs():BatchMode 让"要密码"变成"立刻失败"而不是挂住;ControlMaster 见那边注释。 */
function sshArgv(host, remote) {
  return [
    '-F',
    SSH_CONFIG,
    '-tt',
    '-o',
    'BatchMode=yes',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    host,
    remote
  ]
}
const shellArgv = (dir, host = SSH_HOST) => sshArgv(host, `bash -lc ${shQuote(remoteScript(dir, REMOTE_SHELL_EXEC))}`)

// ── 驱动:开一个本机 pty(可改 winsize),spawn ssh,分阶段喂输入 ────────────────────
const PTY_DRIVER = `
import os, pty, sys, fcntl, termios, struct, subprocess, select, signal, json, time
req = json.loads(sys.argv[1])
rows, cols = req['rows'], req['cols']
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
p = subprocess.Popen(req['argv'], stdin=slave, stdout=slave, stderr=slave,
                     close_fds=True, start_new_session=True)
os.close(slave)
buf = b''
stalled = None
def pump(until, deadline):
    global buf
    while True:
        if until and until.encode() in buf:
            return True
        left = deadline - time.time()
        if left <= 0:
            return False
        try:
            r, _, _ = select.select([master], [], [], min(left, 0.5))
        except OSError:
            return until is None
        if not r:
            continue
        try:
            chunk = os.read(master, 65536)
        except OSError:      # 子进程退了:linux/mac 上都表现为 EIO
            return until is None
        if not chunk:
            return until is None
        buf += chunk
for st in req['stages']:
    dl = time.time() + req['timeout']
    if 'resize' in st:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', st['resize'][0], st['resize'][1], 0, 0))
        p.send_signal(signal.SIGWINCH)   # ssh 客户端靠这个把新尺寸转给远端
        time.sleep(0.3)                  # 让那个 window-change 先到,再喂下一段输入(纯保险)
        continue
    if 'send' in st:
        os.write(master, st['send'].encode())
    if st.get('until') and not pump(st['until'], dl):
        stalled = st['until']
        break
pump(None, time.time() + req['timeout'])   # 收尾:读到 EOF
try:
    code = p.wait(timeout=req['timeout'])
except subprocess.TimeoutExpired:
    p.kill()
    code = -9
sys.stdout.buffer.write(buf)
sys.stdout.write('\\n__PROBE_META__' + json.dumps({'exit': code, 'stalled': stalled}) + '\\n')
`

async function drivePty({ argv, rows: r = ROWS_1, cols: c = COLS_1, stages = [], timeout = 30 }) {
  const payload = JSON.stringify({ argv, rows: r, cols: c, stages, timeout })
  return await new Promise((resolve) => {
    const p = spawn('python3', ['-c', PTY_DRIVER, payload], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('error', (e) => resolve({ driverErr: String(e), out, err }))
    p.on('close', () => {
      const m = /\n__PROBE_META__(.*)\n?$/.exec(out)
      if (!m) return resolve({ driverErr: `驱动没报出元信息(python 挂了?)\n${err.slice(0, 400)}`, out, err })
      resolve({ ...JSON.parse(m[1]), out: out.slice(0, m.index), err })
    })
  })
}

/** 不需要 pty 的那两条(D/E):直接 spawn,只要退出码。`-tt` 是强制分配,没本机 tty 也成。 */
async function runSsh(argv, timeout = 25) {
  return await new Promise((resolve) => {
    const p = spawn('ssh', argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const t = setTimeout(() => {
      p.kill('SIGKILL')
      resolve({ code: 'TIMEOUT', out })
    }, timeout * 1000)
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('error', (e) => {
      clearTimeout(t)
      resolve({ code: 'SPAWN_FAIL', out: String(e) })
    })
    p.on('close', (code) => {
      clearTimeout(t)
      resolve({ code, out })
    })
  })
}

// ══ A. 前置:python / ssh 坐标 / 项目在那台机器上 ═════════════════════════════════
G('A. 前置')

if (!existsSync(SSH_CONFIG)) {
  bail(`ssh 配置不在:${SSH_CONFIG}`, 'colima 起着吗?`colima start`;或用 SSH_CONFIG= 指到别处。')
}
note('A1 ssh 坐标', `-F ${SSH_CONFIG} ${SSH_HOST}`)

const py = await new Promise((res) => {
  const p = spawn('python3', ['-c', 'print(1)'], { stdio: 'ignore' })
  p.on('error', () => res(false))
  p.on('close', (c) => res(c === 0))
})
if (!py) bail('没有可用的 python3', '这份探针用它开本机 pty(repo 里的 node-pty 是 Electron ABI,裸 node 加载不了)。')

const alive = await runSsh(['-F', SSH_CONFIG, '-o', 'BatchMode=yes', SSH_HOST, 'true'], 15)
if (alive.code !== 0) {
  bail(`ssh 连不上那台节点(exit ${alive.code})`, `${alive.out.trim().slice(0, 300)}\n    → colima 起着吗?\`colima list\``)
}
check('A2 ssh 连得上那台节点', true)

const dirOk = await runSsh(['-F', SSH_CONFIG, '-o', 'BatchMode=yes', SSH_HOST, `test -d ${shQuote(PROJ)}`], 15)
if (dirOk.code !== 0) {
  bail(`VM_PROJ 在节点上不是个目录:${PROJ}`, '路径要是**节点上**那份(不是这台 mac 上的)。')
}
check('A3 项目目录在节点上确实存在', true, PROJ)

// ══ B/C/F. 真开一个交互 shell,在里面问它自己在哪、多大 ══════════════════════════════
// 一次会话回答三组:①它活着且开在节点里 ②尺寸(含 resize) ③环境(locale / PATH / tty)。
// 分三次连会多花 3 条 ssh 而且答的是同一件事。
const P1 = [
  `printf 'A_SZ=%s\\n' "$(stty size)"`,
  `printf 'A_PWD=%s\\n' "$PWD"`,
  `printf 'A_OS=%s\\n' "$(uname -s)"`,
  `printf 'A_HOST=%s\\n' "$(hostname)"`,
  `printf 'A_LANG=%s\\n' "${'$'}{LANG-（未设）}"`,
  `printf 'A_CHARMAP=%s\\n' "$(locale charmap 2>/dev/null)"`,
  `printf 'A_SHELL=%s\\n' "$SHELL"`,
  `printf 'A_NODE=%s\\n' "$(command -v node || echo （PATH里没有）)"`,
  `printf 'A_TTY=%s\\n' "$(tty)"`,
  `if shopt -q login_shell 2>/dev/null; then printf 'A_LOGIN=%s\\n' yes; else printf 'A_LOGIN=%s\\n' no; fi`,
  // ⚠️ 收尾标记**必须**拼出来(`'A_%s' DONE`)而不能写成 `echo A_DONE`。远端 pty 的行规程收到
  //    输入就**立刻回显**整段(和 bash 有没有执行到那一行无关),写成字面量的话驱动会在回显上
  //    就认为"跑完了",随即 resize —— 于是 A_SZ 有可能报的是**改完之后**的尺寸,C1 白红一场。
  `printf 'A_%s\\n' DONE`,
  ''
].join('\n')
const P2 = [`printf 'B_SZ=%s\\n' "$(stty size)"`, `printf 'B_%s\\n' DONE`, 'exit', ''].join('\n')

const sess = await drivePty({
  argv: ['ssh', ...shellArgv(PROJ)],
  stages: [{ send: P1, until: 'A_DONE' }, { resize: [ROWS_2, COLS_2] }, { send: P2, until: 'B_DONE' }]
})
if (sess.driverErr) bail(`pty 驱动没跑成:${sess.driverErr}`, '把 -c 那段 python 单独跑一遍看看。')
const T = sess.out

G('B. 那个 shell 活着,而且开在节点里')
// ① 这条挂了后面全没意义:它说明"命令行 → 一个能收键盘、会回话的 shell"这条链是通的。
check('B1 ★ 交互 shell 起来了并且吃进了键盘输入(A_DONE 回来了)', sess.stalled === null, sess.stalled ? `卡在 ${sess.stalled} 上` : '')
const os_ = last(/A_OS=(\w+)/, T)?.[1]
// ② 最坏那个失效的哨兵:Darwin 意味着这个 shell 开在**这台 mac** 上、拿着一个 VM 的路径。
check('B2 ★ uname 是 Linux(不是这台 mac 上的同名目录)', os_ === 'Linux', `A_OS=${os_ ?? '(没解析到)'}`)
const pwd_ = last(/A_PWD=(\S+)/, T)?.[1]
// ③ `cd` 落点。少一位都不行:落在 $HOME 里的 shell 看着完全正常,直到你在里面 `rm`。
check('B3 ★ pwd 正好是项目目录', pwd_ === PROJ, `A_PWD=${pwd_ ?? '(没解析到)'}  期望 ${PROJ}`)
note('B4 节点 hostname', last(/A_HOST=(\S+)/, T)?.[1] ?? '(没解析到)')
check('B5 远端 stdin 是真 tty(vim / less / 密码提示的前提)', /A_TTY=\/dev\/(pts|tty)/.test(T), last(/A_TTY=(\S+)/, T)?.[1] ?? '(没解析到)')

G('C. 窗口尺寸传过去了,并且跟着面板变')
const sz1 = last(/A_SZ=(\d+) (\d+)/, T)
check(
  `C1 ★ 初始尺寸就是本机 pty 那一份(${ROWS_1}×${COLS_1})`,
  sz1 && Number(sz1[1]) === ROWS_1 && Number(sz1[2]) === COLS_1,
  sz1 ? `远端报 ${sz1[1]}×${sz1[2]}` : '(没解析到 A_SZ)'
)
const sz2 = last(/B_SZ=(\d+) (\d+)/, T)
// ⚠️ 这条是整组里唯一验"**变**"的:没有它,一个把 winsize 写死成初始值的实现照样全绿,
//    而用户拖一下面板 vim 就花屏。生产里这一步由 renderer 的 fit → `terminal:resize` 触发。
check(
  `C2 ★ resize 之后远端跟着变(${ROWS_2}×${COLS_2})`,
  sz2 && Number(sz2[1]) === ROWS_2 && Number(sz2[2]) === COLS_2,
  sz2 ? `远端报 ${sz2[1]}×${sz2[2]}` : '(没解析到 B_SZ)'
)

G('F. VM 里那个 login shell 的环境')
const charmap = last(/A_CHARMAP=(\S*)/, T)?.[1] ?? ''
// 非 UTF-8 的 locale 在这台 mac 上没有任何征兆,只会在远程终端里把中文文件名变成问号。
check('F1 charmap 是 UTF-8(中文文件名/输出不变问号)', /utf-?8/i.test(charmap), `A_CHARMAP=${charmap || '(空)'}`)
note('F2 LANG', last(/A_LANG=(\S*)/, T)?.[1] ?? '(没解析到)')
const nodePath = last(/A_NODE=(\S+)/, T)?.[1] ?? ''
// PATH 那一行(VM_NODE_BIN)+ `-l` 的合并结果。工具链找不到的话这个远程终端等于半残。
check('F3 PATH 里找得到 node', nodePath.startsWith('/'), `A_NODE=${nodePath || '(空)'}`)
note('F4 $SHELL(exec 的就是它;空则落到 /bin/bash)', last(/A_SHELL=(\S*)/, T)?.[1] ?? '(没解析到)')
note('F5 login shell', last(/A_LOGIN=(\w+)/, T)?.[1] ?? '(没解析到)')

// ══ D. `cd … || exit 1` 那道闸 ═══════════════════════════════════════════════════
G('D. 目录不在时立刻停')

const BOGUS = `${PROJ.replace(/\/+$/, '')}/__selena_no_such_dir__`
const bogus = await runSsh(shellArgv(BOGUS))
// 期望:远端 bash 在 cd 上就退,`exec $SHELL` 根本没执行 → ssh 拿到远端的 1。
check('D1 ★ 退出码非 0(不是掉进 $HOME 里开了个 shell)', bogus.code !== 0 && bogus.code !== 'TIMEOUT', `exit ${bogus.code}`)
check('D2 ★ 退的是远端 cd 的 1,不是 ssh 自己的 255', bogus.code === 1, `exit ${bogus.code}`)

// ══ E. ssh 自己失败到底是不是 255 ════════════════════════════════════════════════
G('E. ssh 自己失败那一档(terminal.ts 的 255 判据)')

// 一个解析不出来的 host:走的是 ssh 客户端自己的失败路径,不是远端命令的退出码。
const dead = await runSsh(shellArgv(PROJ, 'selena-probe-no-such-host.invalid'))
check(
  'E1 ★ ssh 自己失败 = exit 255(SSH_FAIL_MSG 的门槛)',
  dead.code === 255,
  `exit ${dead.code}${dead.code !== 255 ? ' —— terminal.ts 里那句提示的判据要改' : ''}`
)
note('E2 ssh 说了什么', dead.out.trim().split('\n').pop()?.slice(0, 160) ?? '(没输出)')

// ── 汇总 ──────────────────────────────────────────────────────────────────────
const failed = rows.filter((r) => !r.pass)
console.log(`\n${'═'.repeat(70)}`)
console.log(`判定项 ${rows.length} 条,通过 ${rows.length - failed.length},失败 ${failed.length}`)
if (failed.length) {
  console.log('失败项:')
  for (const r of failed) console.log(`  ✗ [${r.group}] ${r.name}`)
}
console.log(failed.length === 0 ? 'TERM_REAL_PASS ✅' : 'TERM_REAL_FAIL ❌')
process.exit(failed.length === 0 ? 0 : 5)
