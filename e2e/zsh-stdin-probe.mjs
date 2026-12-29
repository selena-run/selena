// `zsh -n` 到底为什么在 launchd 里挂 —— 一支只测量、不改代码的探针。
//
// 背景:`src/main/harness/host-exec.test.ts` 里那条「准备脚本在 %s 里语法是合法的」是把脚本
// 从 **stdin** 喂给 `zsh -n` 的。它在三个环境里表现完全不同(2026-09-04 实测):
//   · Linux 容器里          —— 绿(那儿压根没有 /bin/zsh,这条根本没跑)
//   · mac 上经 run_on_host  —— 绿(单跑 123ms,全量里也绿)
//   · mac 上经 launchd 派出去 —— **挂满 30s 超时**
// 而 `zsh -n </dev/null` 空载实测 0.00s,所以"启动文件重、起得慢"这个解释已经被证伪了。
//
// 这支探针把可能的几条岔路分开量,好回答"是喂法的问题,还是环境的问题"。顺序是刻意排的
// —— 先跑最便宜、最不可能出事的,一层层加东西;哪一条开始挂,病因就在它和上一条的差集里:
//   E  `zsh -f -n` 小脚本      —— **跳过启动文件**。它绿而 A 红 ⇒ 病在 ~/.zshenv 那一支
//   F  `bash -n` 小脚本        —— 换一种 shell 的对照。它也红 ⇒ 病不在 zsh,在这个环境
//   D  `zsh -n` 完全不喂       —— 纯 spawn + 启动开销的地板
//   A  `zsh -n` stdin 小脚本   —— 复刻现在测试的写法
//   C  `zsh -n` 临时文件当参数 —— 把 stdin 整条链路摘掉
//   B  `zsh -n` stdin 128KB    —— 管道缓冲区(mac 上 64KB)撑满会不会死锁
//
// 每一条都自带 20s 硬超时 + SIGKILL。⚠️ SIGKILL 不是可选项:默认的 SIGTERM 会被卡住的子进程
// 排进队里不处理,于是超时形同虚设(2026-09-04 在起真 Electron 的探针上已经踩过一次)。
//
// 跑法:`node e2e/zsh-stdin-probe.mjs`。要在 launchd 里跑就 `launchctl submit` 它,
// 并把这份文件先拷到 /tmp —— 宿主执行通道每次调用前会 `rsync --delete` 那份镜像
// (设计文档 §11.6),从镜像里跑的话文件会在脚下被换掉。

import { execFile } from 'node:child_process'
import { writeFileSync, mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SH = '/bin/zsh'
const TIMEOUT = 20_000

/** 一份语法合法、结构上像准备脚本的样本;`n` 决定塞多少行凑体积。 */
function script(n) {
  const head = ['set -e', 'cd "$HOME" || exit 1', 'if [ -f package-lock.json ]; then', '  echo lock', 'fi']
  const body = Array.from({ length: n }, (_, i) => `echo "line ${i}"`)
  return [...head, ...body].join('\n') + '\n'
}

/**
 * 跑一条,**跑完立刻印一行**。绝不抛。
 *
 * ⚠️ 一定要边跑边印,不能攒到最后一次性输出(2026-09-04 第一版就栽在这):经 launchd 派出去
 *    那次,四条里的第一条就挂住了,而结果表在最后才打印 —— 于是日志上只有表头,看不出是
 *    "第几条挂的"、也看不出"挂了多久"。探针最该说清楚的恰恰是这个。
 */
function run(label, bin, args, stdinPayload) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint()
    const done = (r) => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      // signal 单独印:被 SIGKILL 打死 = 真的挂住了;收到 SIGTTIN/SIGTTOU 则是"后台进程组去碰
      // 终端"被内核停住 —— 两种"没反应"外表一样,病因完全不同。
      console.log(
        `  ${ms.toFixed(0).padStart(6)}ms  code=${String(r.code).padEnd(12)} signal=${String(r.signal ?? '-').padEnd(8)} killed=${String(r.killed).padEnd(5)} ${label}` +
          (r.err ? `\n            stderr: ${r.err}` : '')
      )
      resolve({ label, ms, ...r })
    }
    let p
    try {
      p = execFile(bin, args, { timeout: TIMEOUT, killSignal: 'SIGKILL', maxBuffer: 8 << 20 }, (e, _o, stderr) =>
        done({
          code: e ? (e.code ?? 'ERR') : 0,
          signal: e?.signal ?? null,
          err: (stderr || '').trim().slice(0, 200),
          killed: e?.killed === true
        })
      )
    } catch (e) {
      return done({ code: 'SPAWN-THREW', err: String(e).slice(0, 200), killed: false })
    }
    if (stdinPayload === null) return
    // 这个 `?.` 正是测试里那一句。stdin 要是 null,这行**静默什么都不做**,而 shell 在等 EOF。
    if (!p.stdin) return done({ code: 'NO-STDIN', err: 'p.stdin 是 null —— 脚本一个字节都没喂进去', killed: false })
    p.stdin.on('error', (e) => done({ code: 'STDIN-ERR', err: String(e).slice(0, 200), killed: false }))
    p.stdin.end(stdinPayload)
  })
}

const rows = []
console.log(`探针启动  pid=${process.pid} ppid=${process.ppid} node=${process.version}`)
console.log(`环境      TERM=[${process.env.TERM ?? '<无>'}] SHELL=[${process.env.SHELL ?? '<无>'}] HOME=[${process.env.HOME ?? '<无>'}]`)
console.log(`stdin     isTTY=${process.stdin.isTTY === true}  ${SH} 存在=${existsSync(SH)}`)
console.log('')

if (!existsSync(SH)) {
  console.log(`跳过:这台机器上没有 ${SH}`)
  process.exit(0)
}

const small = script(20)
const big = script(6000) // ≈ 128KB,远超 mac 上 64KB 的管道缓冲区
const dir = mkdtempSync(join(tmpdir(), 'zsh-probe-'))
const file = join(dir, 'prep.sh')
writeFileSync(file, small, 'utf8')

console.log(`逐条(code 0 = 语法合法;killed=true 说明被 ${TIMEOUT / 1000}s 超时打死,也就是真的挂住了)`)

// 顺序是刻意排的:先跑最便宜、最不可能出事的那条,一层层加东西。哪一条开始挂,病因就在
// 它和上一条的差集里。
rows.push(await run(`E zsh -f -n(**跳过启动文件**)`, SH, ['-f', '-n'], small))
rows.push(await run(`F bash -n(对照:另一种 shell)`, '/bin/bash', ['-n'], small))
rows.push(await run(`D zsh -n 不喂脚本(立刻 EOF)`, SH, ['-n'], ''))
rows.push(await run(`A zsh -n + stdin 小脚本 ${small.length}B`, SH, ['-n'], small))
rows.push(await run(`C zsh -n + 临时文件当参数 ${small.length}B`, SH, ['-n', file], null))
rows.push(await run(`B zsh -n + stdin 大脚本 ${big.length}B`, SH, ['-n'], big))

const hung = rows.filter((r) => r.killed)
console.log('')
console.log(hung.length ? `⚠️ 挂住的:${hung.map((r) => r.label).join(' / ')}` : '✅ 四条都没挂')
