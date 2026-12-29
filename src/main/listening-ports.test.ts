import { describe, it, expect } from 'vitest'
import { createServer, type Server } from 'node:net'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import {
  listProjectPorts,
  parseLsofCwd,
  parseLsofListen,
  parseSsListen,
  pickProjectPorts,
  type ListenSock
} from './listening-ports'

describe('parseLsofListen', () => {
  it('按 p/c/f/n 字段分段,一个进程多个 fd 都收', () => {
    const out = ['p70447', 'cnode', 'f23', 'n*:8348', 'f24', 'n[::1]:8349', 'p501', 'cpython3.12', 'f3', 'n127.0.0.1:8347', ''].join('\n')
    expect(parseLsofListen(out)).toEqual([
      { pid: 70447, command: 'node', host: '*', port: 8348 },
      { pid: 70447, command: 'node', host: '[::1]', port: 8349 },
      { pid: 501, command: 'python3.12', host: '127.0.0.1', port: 8347 }
    ])
  })
  it('认不出的地址跳过', () => {
    expect(parseLsofListen('p1\ncx\nf3\nnnot-an-addr\n')).toEqual([])
  })
})

describe('parseSsListen', () => {
  it('取本端地址和 users 里的每个 pid;没有 users 的行跳过', () => {
    const out = [
      'LISTEN 0      4096       0.0.0.0:3306 0.0.0.0:*',
      'LISTEN 0      511      127.0.0.1:8790 0.0.0.0:* users:(("node",pid=1429190,fd=24))',
      'LISTEN 0      511           [::]:5173    [::]:* users:(("node",pid=7,fd=20),("node",pid=8,fd=20))',
      'LISTEN 0      32   127.0.0.53%lo:53   0.0.0.0:* users:(("dns",pid=9,fd=1))'
    ].join('\n')
    expect(parseSsListen(out)).toEqual([
      { pid: 1429190, command: 'node', host: '127.0.0.1', port: 8790 },
      { pid: 7, command: 'node', host: '[::]', port: 5173 },
      { pid: 8, command: 'node', host: '[::]', port: 5173 },
      { pid: 9, command: 'dns', host: '127.0.0.53', port: 53 }
    ])
  })
})

describe('parseLsofCwd', () => {
  it('p + fcwd + n', () => {
    const m = parseLsofCwd('p1\nfcwd\nn/Users/a/proj\np2\nfcwd\nn/tmp\n')
    expect([...m]).toEqual([
      [1, '/Users/a/proj'],
      [2, '/tmp']
    ])
  })
})

describe('pickProjectPorts', () => {
  const dir = '/Users/a/proj'
  const cwds = new Map<number, string>([
    [1, '/Users/a/proj'],
    [2, '/Users/a/proj/web'],
    [3, '/Users/a/proj-other'],
    [4, '/Users/a/proj'],
    [5, '/Users/a/proj']
  ])
  it('只留 cwd 在项目里的;前缀相同的兄弟目录不算', () => {
    const socks: ListenSock[] = [
      { pid: 1, command: 'node', host: '*', port: 8348 },
      { pid: 2, command: 'python', host: '127.0.0.1', port: 8347 },
      { pid: 3, command: 'node', host: '*', port: 9000 }
    ]
    expect(pickProjectPorts(socks, cwds, [dir])).toEqual([
      { url: 'http://127.0.0.1:8347/', port: 8347, pid: 2, command: 'python', cwdRel: 'web' },
      { url: 'http://localhost:8348/', port: 8348, pid: 1, command: 'node', cwdRel: '' }
    ])
  })
  it('同端口 v4+v6 合成一条 localhost;只听 ::1 用 [::1]', () => {
    const socks: ListenSock[] = [
      { pid: 1, command: 'node', host: '127.0.0.1', port: 5173 },
      { pid: 1, command: 'node', host: '[::1]', port: 5173 },
      { pid: 4, command: 'node', host: '[::1]', port: 5174 }
    ]
    expect(pickProjectPorts(socks, cwds, [dir]).map((p) => p.url)).toEqual([
      'http://localhost:5173/',
      'http://[::1]:5174/'
    ])
  })
  it('只绑网卡 IP 的不列(localhost 连不上);排除名单里的 pid 不列;没有 cwd 的不列', () => {
    const socks: ListenSock[] = [
      { pid: 1, command: 'node', host: '192.168.1.5', port: 3000 },
      { pid: 5, command: 'electron', host: '127.0.0.1', port: 8790 },
      { pid: 99, command: 'node', host: '*', port: 4000 }
    ]
    expect(pickProjectPorts(socks, cwds, [dir], new Set([5]))).toEqual([])
  })
  it('Selena 自己的 socket 漏进子进程:整个端口排掉,不只排那一行', () => {
    // 2026-12-03 e2e 实测的形状:同一个 socket 同时挂在 electron 和它起的 node 名下。
    const socks: ListenSock[] = [
      { pid: 1, command: 'node', host: '127.0.0.1', port: 36793 },
      { pid: 5, command: 'electron', host: '127.0.0.1', port: 36793 },
      { pid: 1, command: 'node', host: '127.0.0.1', port: 48920 }
    ]
    expect(pickProjectPorts(socks, cwds, [dir], new Set([5])).map((p) => p.port)).toEqual([48920])
  })
  it('项目目录的任一写法命中都算(lsof 报的是 realpath)', () => {
    const socks: ListenSock[] = [{ pid: 1, command: 'node', host: '*', port: 80 }]
    const m = new Map([[1, '/private/tmp/p/sub']])
    expect(pickProjectPorts(socks, m, ['/tmp/p', '/private/tmp/p'])[0]?.cwdRel).toBe('sub')
  })
})

/**
 * 不 mock 的真跑:起一个 cwd 在临时目录里的子进程去 listen,看 listProjectPorts 能不能把它认出来。
 * 只在 linux/darwin 上有意义(其余平台本来就回空)。
 *
 * 用子进程而不是本进程的 net.Server:本进程 cwd 是仓库根,不在临时目录里 —— 那条断言要钉的
 * 正是「按 cwd 归属」,拿本进程测等于没测。对照组(本进程在听的口)必须**不**出现。
 */
describe.runIf(process.platform === 'linux' || process.platform === 'darwin')('listProjectPorts(真跑)', () => {
  it('认出 cwd 在项目里的监听进程;项目外的不认', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lp-'))
    const outside: Server = createServer()
    await new Promise<void>((r) => outside.listen(0, '127.0.0.1', r))
    const outsidePort = (outside.address() as { port: number }).port
    const child = spawn(
      process.execPath,
      ['-e', "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port)});setTimeout(()=>{},60000)"],
      { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] }
    )
    try {
      const port = await new Promise<number>((resolve, reject) => {
        child.stdout?.once('data', (b: Buffer) => resolve(Number(String(b).trim())))
        child.once('error', reject)
      })
      const got = await listProjectPorts(dir)
      expect(got).toContainEqual(
        expect.objectContaining({ port, pid: child.pid, url: `http://127.0.0.1:${port}/`, cwdRel: '' })
      )
      expect(got.some((p) => p.port === outsidePort)).toBe(false)
      // realpath 写法同样命中
      expect((await listProjectPorts(realpathSync(dir))).some((p) => p.port === port)).toBe(true)
    } finally {
      child.kill()
      outside.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
