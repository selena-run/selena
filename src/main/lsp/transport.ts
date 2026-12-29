// ─────────────────────────────────────────────────────────────────────────────
// lsp/transport —— 「字节往哪儿送」这一件事,和「送的是什么」彻底分开。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §12.4 ① 的焊死点,原文:
//   「`pool.ts` 的接口**从第一天就按「server 可能不在本机」设计** —— 内部统一走一个
//     `LspTransport` 抽象(本机 = 直接 spawn + 管道;远程 = transport 消息),而不是在
//     业务代码里到处 `if (isRemote)`。」
//
// 为什么现在就要这一层,而远程(P3)根本还没做:
// 这不是为了"将来好扩展"这种空话。`client.ts` 一旦直接拿着 `ChildProcess`,它就在每一处
// 用到 `.stdin` / `.stdout` / `.kill()` 的地方把"进程在本机"这个假设焊了进去,而那些地方
// 散落在握手、文档同步、超时、崩溃重启四段逻辑里。等 P3 真要接远程时,改的不是一个
// `if`,是把 client 重写一遍。**抽象的成本现在是二十行,以后是一次重写。**
//
// ⚠️ 别和 `src/main/harness/transport.ts` 搞混:那个是**agent 会话**的远程传输(消息族是
//    为"跑一次命令/开一条会话"设计的),和这里的"一根裸字节管子"不是一回事。P3 接远程时
//    要往那边加一个 `lsp-*` 消息族,然后在这里实现第二个 `LspTransport` —— 两个文件各司其职,
//    不要让其中一个 import 另一个。

import { spawn, execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { augmentedPath } from '../bin-path'

/**
 * 一根通向 language server 的裸字节管子。
 *
 * 刻意只有这几个方法 —— 每多一个,远程那一侧就多一件要模拟的事。
 * 尤其**没有** `.stdin` / `.stdout` 这种直接把 Node 流暴露出去的口子。
 */
export interface LspTransport {
  /**
   * 进程标识,只用来显示和排查(`LspInstanceStatus.pid`)。
   *
   * ⚠️ 远程档这里不会是本机的 pid。任何拿它去 `process.kill()` 的代码都是错的 ——
   *    要杀进程走 {@link LspTransport.kill}。
   */
  readonly pid: number
  /** 往 server 的 stdin 写。 */
  write(data: Buffer): void
  /** server 的 stdout。 */
  onData(cb: (chunk: Buffer) => void): void
  /**
   * server 的 stderr。
   *
   * ⚠️ 必须接,而且要留着内容 —— §11 那张表里「起不来」和「崩了」两行明写着要把
   *    **退出码 + stderr 前几行**给用户看。丢掉 stderr 的后果是屏幕上只剩一句
   *    「server 起不来」,而真正的原因(通常就是 stderr 第一行)被我们自己吃掉了。
   */
  onStderr(cb: (chunk: Buffer) => void): void
  /** 进程没了。正常 shutdown 和意外崩溃都走这里,区分交给上层(它知道自己有没有在关)。 */
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void
  /**
   * 当前 RSS(字节);量不到回 null。
   *
   * ⚠️ **放在 transport 上而不是让 pool 拿着 pid 去 `ps`**,理由和这整个抽象一样:
   *    远程档的 RSS 得从节点那边拿,pool 里一旦出现 `ps -p <pid>`,"进程在本机"
   *    就又被焊进去了 —— 而且那次会焊在**内存预算**这条路上,正是 §8 整节的地基。
   *
   * 量不到回 null 而不是回 0:0 会被求和逻辑当成"这个 server 不占内存",
   * 于是预算永远到不了上限 —— 一个不报错的失效。
   */
  rss(): Promise<number | null>
  /** 杀掉。幂等 —— 上层的 dispose 和 onExit 都可能叫它,而"重复杀一个 pid"在 pid 被复用之后就是杀错人。 */
  kill(): void
}

/** 起不来时抛这个,带得上原因(ENOENT = 路径不对,EACCES = 没有执行位)。 */
export class LspSpawnError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown
  ) {
    super(message)
    this.name = 'LspSpawnError'
  }
}

/**
 * 本机档:直接 spawn + 管道。
 *
 * @param argv argv[0] 必须是**已经解析好的绝对路径**(catalog 的四档发现链的产物)。
 *             这里不做任何查找 —— 查找是 catalog 的事,在两个地方各查一次的结果是
 *             「设置页说装在 A,实际跑的是 B」这种查都没法查的分歧。
 */
export function spawnLocalTransport(
  argv: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv }
): LspTransport {
  const [cmd, ...args] = argv
  if (!cmd) throw new LspSpawnError('argv 是空的')

  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    // PATH 补上 homebrew 两个前缀:server 自己还会去找别的工具(比如
    // typescript-language-server 要找 tsserver),它继承的 PATH 不补的话,
    // 打包版里那份 PATH 比终端里短得多,表现是"终端里好好的,App 里就不行"。
    env: { ...process.env, ...opts.env, PATH: augmentedPath(opts.env?.['PATH']) },
    stdio: ['pipe', 'pipe', 'pipe']
  })

  let killed = false
  const exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
  const stderrCbs: Array<(chunk: Buffer) => void> = []

  child.on('exit', (code, signal) => exitCbs.forEach((cb) => cb(code, signal)))

  // spawn 本身是异步的:路径不对的话 `error` 要等到下一个 tick 才来,所以调用方不能靠
  // try/catch 判"起没起来"。
  //
  // ⚠️ 把它**合成一行 stderr** 再走 onExit,不是单开一条错误通道 —— 因为 §11 要的就是
  //    「退出码 + stderr」这一对。`ENOENT`(路径不对)和 `EACCES`(没有执行位)是这里
  //    最常见的两种,而它们**不会**出现在真正的 stderr 里(进程压根没起来)。不合成的话,
  //    屏幕上会是「server 起不来,stderr 为空」—— 原因明明在手上却没给用户。
  child.on('error', (err) => {
    const line = Buffer.from(`spawn ${cmd} 失败: ${(err as Error)?.message ?? String(err)}\n`)
    stderrCbs.forEach((cb) => cb(line))
    exitCbs.forEach((cb) => cb(null, null))
  })

  return {
    get pid() {
      return child.pid ?? -1
    },
    write(data) {
      // 进程已经没了的时候写 stdin 会抛 EPIPE。这不是错误路径上值得再抛一次的事 ——
      // 真正的失败(进程没了)已经通过 onExit 报出去了,在这儿再抛一次只会让调用方
      // 在两个地方各处理一遍同一件事。
      if (killed || child.stdin.destroyed) return
      child.stdin.write(data)
    },
    onData(cb) {
      child.stdout.on('data', cb)
    },
    onStderr(cb) {
      stderrCbs.push(cb)
      child.stderr.on('data', cb)
    },
    onExit(cb) {
      exitCbs.push(cb)
    },
    rss() {
      return killed || child.pid == null ? Promise.resolve(null) : readRss(child.pid)
    },
    kill() {
      if (killed) return
      killed = true
      child.kill()
    }
  }
}

/**
 * 量一个本机 pid 的 RSS(字节)。量不到回 null。
 *
 * 两条路,**先走 /proc**:
 *  · Linux 有 `/proc/<pid>/statm`,读一个文件就有,不 fork 任何东西
 *  · macOS 没有 /proc,只能 `ps -o rss= -p <pid>`(fork 一次,几毫秒)
 *
 * ⚠️ `ps` 的 rss 列单位是 **KiB**,不是字节。这里不换算的话,预算会差 1024 倍 ——
 *    而且是往"看起来没占多少"的方向差,于是封顶永远不触发,一个不报错的失效。
 */
async function readRss(pid: number): Promise<number | null> {
  if (process.platform === 'linux') {
    try {
      const statm = await readFile(`/proc/${pid}/statm`, 'utf8')
      // 第二个字段是 resident set,单位是**页**。
      const pages = Number(statm.trim().split(/\s+/)[1])
      if (!Number.isFinite(pages)) return null
      return pages * 4096
    } catch {
      return null
    }
  }
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'rss=', '-p', String(pid)], (err, stdout) => {
      if (err) return resolve(null)
      const kib = Number(stdout.trim())
      resolve(Number.isFinite(kib) ? kib * 1024 : null)
    })
  })
}
