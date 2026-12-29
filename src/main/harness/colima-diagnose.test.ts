// colima-diagnose 的直接单测(2026-10-31,A3 把「失败翻成人话」那几个纯函数从 colima-node.ts 搬出来时补的)。
//
// 分工同 colima-ssh.test.ts:主要行为(探针五形态、拒起的几句话、四种连不上、
// 「密钥失败不算 VM 没跑」、describeReclaim 的四种说法……)由 colima-node.test.ts 经 re-export
// 钉着,原样保留。这里补 re-export 同一性和几条边界值 / 优先级。

import { describe, it, expect, vi } from 'vitest'

// 只为了 import colima-node 做 re-export 比对(它顶层拽 electron,同 colima-node.test.ts)。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/repo' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

import * as colimaNode from './colima-node'
import {
  buildCredentialProbeCommand,
  classifySshFailure,
  describeCredentialProbe,
  describeNodeOutput,
  describeReclaim,
  describeVmDown,
  firstSshLine,
  parseCredentialProbe
} from './colima-diagnose'
import { MIN_OAUTH_TOKEN_BYTES } from './colima-ssh'

const HINT = { sshConfig: '/cfg-b/ssh.config', host: 'lima-colima-b' }

describe('colima-diagnose · 和 colima-node 的出口是同一份实现', () => {
  it('re-export 出去的就是这里的函数,不是一份副本', () => {
    expect(colimaNode.buildCredentialProbeCommand).toBe(buildCredentialProbeCommand)
    expect(colimaNode.classifySshFailure).toBe(classifySshFailure)
    expect(colimaNode.describeCredentialProbe).toBe(describeCredentialProbe)
    expect(colimaNode.describeReclaim).toBe(describeReclaim)
    expect(colimaNode.describeVmDown).toBe(describeVmDown)
    expect(colimaNode.firstSshLine).toBe(firstSshLine)
    expect(colimaNode.parseCredentialProbe).toBe(parseCredentialProbe)
  })
})

describe('节点程序没应答时说什么', () => {
  it('★ 端口还被占着:说是上一个没退干净,不抛一串英文', () => {
    const s = describeNodeOutput('[selena-harness-node] 服务错误: listen EADDRINUSE: address already in use 127.0.0.1:8790\n')
    expect(s).toContain('还被占着')
    expect(s).not.toContain('EADDRINUSE')
  })

  it('崩了的:挑出报错那行,不是栈尾巴上那句版本号', () => {
    const s = describeNodeOutput("node:internal/modules:1\nError: Cannot find module 'ws'\n    at x (y:1:2)\n\nNode.js v24.1.0\n")
    expect(s).toContain("Cannot find module 'ws'")
    expect(s).not.toContain('Node.js')
  })

  it('★★ 探 health 时 ssh 自己冒的那句 Connection refused 不算数 —— 带上它会被认成「VM 没在跑」', () => {
    const noise = 'channel 2: open failed: connect failed: Connection refused\r\nchannel 3: open failed: connect failed: Connection refused\r\n'
    expect(classifySshFailure(noise)).toBe('vm-stopped') // 这就是要滤掉它的原因
    expect(classifySshFailure(describeNodeOutput(noise))).toBeNull()
    expect(describeNodeOutput(noise)).toBe(describeNodeOutput(''))
    expect(describeNodeOutput(`${noise}正在加载会话\n${noise}`)).toContain('正在加载会话')
  })

  it('ssh 自己没连上的那行要留着:外面靠它认出「VM 没在跑」', () => {
    expect(classifySshFailure(describeNodeOutput('ssh: connect to host 127.0.0.1 port 60022: Connection refused\n'))).toBe('vm-stopped')
  })

  it('太长的截断(它要进一句报错)', () => {
    expect(describeNodeOutput(`Error: ${'x'.repeat(900)}`).length).toBeLessThan(230)
  })
})

describe('凭证探针 · 边角', () => {
  it('取的是**最后一行** —— VM 的 motd / rc 里的 echo 排在前面不碍事', () => {
    expect(parseCredentialProbe('Welcome to Ubuntu\n\nlogin 512\n')).toEqual({ kind: 'login', bytes: 512, raw: 'login 512' })
  })

  it('字节数阈值:正好卡在线上算真凭据,少一个字节就拒', () => {
    expect(MIN_OAUTH_TOKEN_BYTES).toBe(20)
    expect(describeCredentialProbe(`token ${MIN_OAUTH_TOKEN_BYTES}`, HINT)).toBeNull()
    expect(describeCredentialProbe(`token ${MIN_OAUTH_TOKEN_BYTES - 1}`, HINT)).toContain(`只有 ${MIN_OAUTH_TOKEN_BYTES - 1} 字节`)
    expect(describeCredentialProbe(`login ${MIN_OAUTH_TOKEN_BYTES - 1}`, HINT)).toContain('.credentials.json')
  })

  it('认不出的那行截到 60 字(它会进报错卡片)', () => {
    const p = parseCredentialProbe('x'.repeat(200))
    expect(p.kind).toBe('unknown')
    expect(p.raw).toHaveLength(60)
  })

  it('探针路径可覆写,两个路径都进得去', () => {
    const cmd = buildCredentialProbeCommand({ credentialsPath: '/a/c.json', tokenPath: '/a/t' })
    expect(cmd.startsWith('c=/a/c.json; t=/a/t; ')).toBe(true)
  })
})

describe('classifySshFailure · 边角', () => {
  it('大小写不敏感', () => {
    expect(classifySshFailure('SSH: CONNECT TO HOST 127.0.0.1 PORT 60022: CONNECTION REFUSED')).toBe('vm-stopped')
  })

  it('★ 同一坨输出里既有「密钥失败」又有「连不上」—— 密钥那句赢(它证明连上过)', () => {
    expect(classifySshFailure('Connection refused\nPermission denied (publickey).')).toBeNull()
  })

  it('空串 / 认不出 → null,不猜', () => {
    expect(classifySshFailure('')).toBeNull()
    expect(classifySshFailure('bash: line 1: node: command not found')).toBeNull()
  })
})

describe('firstSshLine · 边界', () => {
  it('正好 160 字不截,161 字截成 160 + 省略号', () => {
    expect(firstSshLine('a'.repeat(160))).toBe('a'.repeat(160))
    expect(firstSshLine('a'.repeat(161))).toBe(`${'a'.repeat(160)}…`)
  })

  it('全空 → 空串(不是 undefined)', () => {
    expect(firstSshLine('\n  \n')).toBe('')
  })

  it('行首的 `ssh:` 优先于行中间带 `ssh:` 的那行', () => {
    expect(firstSshLine('warn: via ssh: something\nssh: connect to host x port 22: refused')).toBe(
      'ssh: connect to host x port 22: refused'
    )
  })
})

describe('describeVmDown · 边角', () => {
  it('没给 detail 时不挂「ssh 原话」那个尾巴', () => {
    expect(describeVmDown({ name: 'B', profile: 'selena-b', kind: 'vm-stopped' })).not.toContain('ssh 原话')
  })

  it('no-route 和 vm-stopped 用同一句「没在跑」的开头', () => {
    const a = describeVmDown({ name: 'B', profile: 'p', kind: 'no-route' })
    const b = describeVmDown({ name: 'B', profile: 'p', kind: 'vm-stopped' })
    expect(a).toBe(b)
  })
})

describe('describeReclaim · 三个字段同时有值时的优先级', () => {
  it('owned 先于 foreign 先于 stillTaken —— 「自己的另一条隧道」是最具体的那个解释', () => {
    const all = { killed: [7], owned: [5], foreign: [{ pid: 6, command: 'nc -l' }], stillTaken: true }
    expect(describeReclaim(all, 18888)).toContain('pid 5')
    expect(describeReclaim(all, 18888)).not.toContain('pid 6')
    const noOwned = { ...all, owned: [] }
    expect(describeReclaim(noOwned, 18888)).toContain('pid 6(nc -l)')
    expect(describeReclaim(noOwned, 18888)).not.toContain('2 秒内端口没释放')
  })
})
