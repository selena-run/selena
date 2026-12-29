// 一台假的 colima VM:PATH 上放一份假 `ssh` / `scp`,「VM 里」的命令在本机一个临时 HOME 里跑。
//
// 给谁用:想在真桌面里走完「推 bundle → 起隧道 → 拨 ws → VM 里跑引擎」整条路、但手边没有 mac + colima 的时候
// (CI、VM 里的 xvfb)。控制面那一侧一行都不替换:它照样 spawn 'ssh' / 'scp',argv 和真的一模一样。
// **验不到的**:真 sshd 的 PTY / SIGHUP 行为、lima 的端口自动转发、colima 自己开机。
//
// 假 ssh 做的三件事:
//   · 丢掉选项和主机名,剩下的那条命令交给 `bash -c`,env 从零给(和真 ssh 的非交互 shell 一样,没有 mac 的 env);
//   · `-L a:127.0.0.1:b` 由它自己转发 TCP;节点固定听 8790,而那个口在开发机上多半有真节点占着 ⇒ 换成 `nodePort`;
//   · 收到 SIGTERM / SIGHUP(控制面收隧道)就给远端命令发 SIGHUP,和真连接断开时 node 收到的一样。

import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 节点在 VM 里固定听的口(src/shared/harness.ts HARNESS_VM_PORT)。 */
const VM_PORT = 8790
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')

const SSH = (cfg) => `#!${process.execPath}
const { spawn } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const net = require('node:net')
const cfg = ${JSON.stringify(cfg)}
const argv = process.argv.slice(2)
const forwards = []
let i = 0
for (; i < argv.length && argv[i].startsWith('-'); i++) {
  if (argv[i] === '-L') forwards.push(argv[++i])
  else if (['-F', '-o', '-p', '-i', '-l', '-R', '-D'].includes(argv[i])) i++
}
const host = argv[i++]
const command = argv.slice(i).join(' ').replaceAll('SELENA_NODE_PORT=${VM_PORT}', 'SELENA_NODE_PORT=' + cfg.nodePort)
appendFileSync(cfg.log, JSON.stringify({ pid: process.pid, host, forwards, command: command.slice(0, 200) }) + '\\n')
let bye = () => process.exit(255)
for (const f of forwards) {
  const [local, , remote] = f.split(':').map((x) => x)
  const to = Number(remote) === ${VM_PORT} ? cfg.nodePort : Number(remote)
  const srv = net.createServer((a) => {
    const b = net.connect(to, '127.0.0.1')
    a.pipe(b).pipe(a)
    a.on('error', () => b.destroy())
    b.on('error', () => a.destroy())
  })
  srv.on('error', () => { console.error('bind: Address already in use'); bye() })
  srv.listen(Number(local), '127.0.0.1')
}
// -tt 要一个终端(登录那条路里 codex 会看是不是终端):外层自己就在 pty 里,直接继承。
// 自己被 SIGKILL 时真 sshd 也会挂断远端那条命令 ⇒ 让内核在父进程死掉时补一个 SIGHUP(只有 Linux 有 setpriv)。
// \`lingering\` = 反过来:连接断了、VM 那头还没察觉,远端命令照跑(Mac 睡眠 / 断网时的样子)。
const [cmd, args] = cfg.lingering || process.platform !== 'linux'
  ? ['/bin/bash', ['-c', command]]
  : ['setpriv', ['--pdeathsig', 'HUP', '--', '/bin/bash', '-c', command]]
const child = spawn(cmd, args, { cwd: cfg.home, env: cfg.env, stdio: 'inherit' })
bye = () => { child.kill('SIGHUP'); setTimeout(() => { child.kill('SIGKILL'); process.exit(255) }, 8000).unref() }
for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(s, bye)
child.on('exit', (code, sig) => process.exit(sig ? 255 : code))
`

const SCP = (cfg) => `#!${process.execPath}
const { copyFileSync } = require('node:fs')
const { join } = require('node:path')
const [from, to] = process.argv.slice(-2)
copyFileSync(from, join(${JSON.stringify(cfg.home)}, to.slice(to.indexOf(':') + 1)))
`

/**
 * 在 `base` 下造一台假 VM。回:
 *  · `bin`:放进被测进程 PATH 最前面的目录(假 ssh / scp 在里面);
 *  · `home`:VM 的家目录;`work`:节点的沙箱根;
 *  · `sshConfig(profile)`:要种进被测 app 家目录的那份 lima 配置(相对路径 → 内容);
 *  · `sshLog()`:控制面到目前为止起过的每一条 ssh。
 */
export function fakeVm(base, { nodePort, env = {}, lingering = false }) {
  const bin = join(base, 'mac-bin')
  const home = join(base, 'vm-home')
  const work = join(home, 'selena-node', 'work')
  const log = join(base, 'ssh.log')
  for (const d of [bin, work, join(home, 'node', 'bin')]) mkdirSync(d, { recursive: true })
  // node 和 npm 按真 VM 那样在 ~/node/bin 里。软链过去:npm 顺着软链找得到自己的库。
  for (const f of ['node', 'npm', 'npx']) {
    const real = join(dirname(process.execPath), f)
    if (existsSync(real)) symlinkSync(real, join(home, 'node', 'bin', f))
  }
  // 节点程序的运行依赖(SDK 等)在真 VM 上由建 VM 向导装进 ~/selena-node/node_modules,这里借仓库那份。
  symlinkSync(join(REPO, 'node_modules'), join(home, 'selena-node', 'node_modules'))
  // npm 的源和缓存沿用本机的,别的(令牌之类)不带过去。
  const registry = execFileSync('npm', ['config', 'get', 'registry'], { encoding: 'utf8' }).trim()
  const cache = execFileSync('npm', ['config', 'get', 'cache'], { encoding: 'utf8' }).trim()
  writeFileSync(join(home, '.npmrc'), `registry=${registry}\ncache=${cache}\n`)
  const cfg = {
    home,
    log,
    nodePort,
    lingering,
    env: { HOME: home, USER: 'vm', LANG: 'C.UTF-8', TERM: 'xterm-256color', PATH: '/usr/local/bin:/usr/bin:/bin', ...env }
  }
  for (const [name, text] of [
    ['ssh', SSH(cfg)],
    ['scp', SCP(cfg)]
  ]) {
    writeFileSync(join(bin, name), text)
    chmodSync(join(bin, name), 0o755)
  }
  return {
    bin,
    home,
    work,
    sshConfig: (profile) => ({ [`.colima/_lima/colima-${profile}/ssh.config`]: `Host lima-colima-${profile}\n  Hostname 127.0.0.1\n` }),
    sshLog: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  }
}
