// EngineConnection 的假子进程(测试用)。engine-connection.test 和 codex/ 下的会话测试共用。
// 文件名不带 .test,vitest 不当用例跑;不在 codex/ 里,R7 边界测试也不把它当入口。
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

/** 假引擎进程:stdin 收到的每行记下来,stdout 由测试往里写。 */
export class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid: number | undefined
  signals: string[] = []
  lines: Record<string, unknown>[] = []
  /** 关 stdin 就退出(大多数 JSONL 服务端的行为)。 */
  exitOnStdinEnd = true
  /** 收到这些信号才退出。 */
  diesOn = new Set(['SIGTERM', 'SIGKILL'])
  private buf = ''
  constructor(pid = 4242) {
    super()
    this.pid = pid
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (c: string) => {
      this.buf += c
      let nl: number
      while ((nl = this.buf.indexOf('\n')) !== -1) {
        this.lines.push(JSON.parse(this.buf.slice(0, nl)))
        this.buf = this.buf.slice(nl + 1)
        this.emit('line', this.lines[this.lines.length - 1])
      }
    })
    this.stdin.on('finish', () => {
      if (this.exitOnStdinEnd) this.exit(0, null)
    })
  }
  send(m: unknown): void {
    this.stdout.write(JSON.stringify(m) + '\n')
  }
  raw(s: string): void {
    this.stdout.write(s)
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal)
    if (this.diesOn.has(signal)) this.exit(null, signal)
    return true
  }
  exited = false
  exit(code: number | null, signal: string | null): void {
    if (this.exited) return
    this.exited = true
    setImmediate(() => this.emit('exit', code, signal))
  }
  /** 等到 stdin 上出现满足条件的一行。 */
  next(pred: (m: Record<string, unknown>) => boolean = () => true): Promise<Record<string, unknown>> {
    const hit = this.lines.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((res) => {
      const on = (m: Record<string, unknown>): void => {
        if (pred(m)) {
          this.off('line', on)
          res(m)
        }
      }
      this.on('line', on)
    })
  }
}
