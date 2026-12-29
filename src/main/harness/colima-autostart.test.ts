import { describe, it, expect, vi } from 'vitest'

// colima-autostart → colima-node(electron)+ colima-provision(bin-path,不摸 electron)。
// 顶层 import 阶段要有 electron —— 给最小桩(同 colima-node.test.ts 的理由)。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/repo' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

import { withColimaAutoStart } from './colima-autostart'
import { EngineRefusedError, type RemoteBackend, type RemoteConnectOpts, type RemoteNodeHandle } from './remote-backend'
import type { Harness } from '../../shared/harness'
import type { ProvisionResult } from '../../shared/api/harness'

const H: Harness = {
  id: 'stable',
  name: 'stable',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'stable', localPort: 8790 }
}

const VM_DOWN_ERR = new Error(
  '节点「stable」的 VM 没在跑,ssh 连不上它。先把它启动:「设置 → 连接 → 节点」点开「stable」…' +
    '(ssh 原话:ssh: connect to host 127.0.0.1 port 50063: Connection refused)'
)

const HANDLE: RemoteNodeHandle = { url: 'ws://127.0.0.1:8790/ws', token: 't', localPort: 8790 }

/** 造一个假 backend:`connectImpl` 每次被调都从数组里取下一个结果(成功值或要抛的错)。 */
function fakeBackend(connectImpl: (h: Harness, opts?: RemoteConnectOpts) => Promise<RemoteNodeHandle>): RemoteBackend {
  return {
    connect: connectImpl,
    cwdRoot: () => null,
    rpc: async () => null,
    listDir: async () => null,
    fileFetch: async () => null,
    moveTree: async () => ({ ok: false, files: 0, bytes: 0, error: 'n/a' }),
    removeTree: async () => ({ ok: false, error: 'n/a' }),
    statTree: async () => null,
    stop: () => {}
  }
}

describe('colima-autostart · withColimaAutoStart', () => {
  it('原本就连得上 —— 直接透传,不碰 startVm', async () => {
    const startVmSpy = vi.fn()
    const backend = fakeBackend(async () => HANDLE)
    const wrapped = withColimaAutoStart(backend, { startVm: startVmSpy, clearCooldown: vi.fn() })
    await expect(wrapped.connect(H)).resolves.toEqual(HANDLE)
    expect(startVmSpy).not.toHaveBeenCalled()
  })

  it('★ VM 没在跑 → 自动 colima start,起来后重连一次,成功就把新连接交出去', async () => {
    let calls = 0
    const backend = fakeBackend(async () => {
      calls++
      if (calls === 1) throw VM_DOWN_ERR
      return HANDLE
    })
    const clearCooldown = vi.fn()
    const startVmMock = vi.fn(async (): Promise<ProvisionResult> => ({ ok: true, command: 'colima start -p stable', output: 'done' }))
    const wrapped = withColimaAutoStart(backend, { startVm: startVmMock, clearCooldown })
    await expect(wrapped.connect(H)).resolves.toEqual(HANDLE)
    expect(startVmMock).toHaveBeenCalledWith('stable', expect.objectContaining({ cpu: expect.any(Number) }))
    expect(clearCooldown).toHaveBeenCalledWith('colima:stable') // 冷却按机器记,不按哪条引擎记录
    expect(calls).toBe(2) // 只重试一次
  })

  it('colima start 起不来 —— 原样抛出最初那句「先把它启动」的人话,不碰冷却', async () => {
    const backend = fakeBackend(async () => {
      throw VM_DOWN_ERR
    })
    const clearCooldown = vi.fn()
    const startVmMock = vi.fn(async (): Promise<ProvisionResult> => ({ ok: false, command: 'colima start -p stable', output: '', reason: '磁盘不够' }))
    const wrapped = withColimaAutoStart(backend, { startVm: startVmMock, clearCooldown })
    await expect(wrapped.connect(H)).rejects.toBe(VM_DOWN_ERR)
    expect(clearCooldown).not.toHaveBeenCalled()
  })

  it('起来后重连**仍然**失败 —— 抛的是这一次新的错,不是最初那句', async () => {
    const secondErr = new Error('节点「stable」的 health 未就绪(隧道起了但节点程序没应答)')
    let calls = 0
    const backend = fakeBackend(async () => {
      calls++
      if (calls === 1) throw VM_DOWN_ERR
      throw secondErr
    })
    const startVmMock = vi.fn(async (): Promise<ProvisionResult> => ({ ok: true, command: 'colima start -p stable', output: '' }))
    const wrapped = withColimaAutoStart(backend, { startVm: startVmMock, clearCooldown: vi.fn() })
    await expect(wrapped.connect(H)).rejects.toBe(secondErr)
  })

  it('不是"VM 没在跑"这一类(比如认证失败)—— 不碰 startVm,原样抛', async () => {
    const authErr = new Error('这台执行节点上没有 Claude 凭据。跑一遍这台的向导第 ④ 步。')
    const backend = fakeBackend(async () => {
      throw authErr
    })
    const startVmSpy = vi.fn()
    const wrapped = withColimaAutoStart(backend, { startVm: startVmSpy, clearCooldown: vi.fn() })
    await expect(wrapped.connect(H)).rejects.toBe(authErr)
    expect(startVmSpy).not.toHaveBeenCalled()
  })

  it('这台节点压根没建过(no-vm)—— 也不该自动 colima start(建不出 node/凭据那一整套)', async () => {
    const noVmErr = new Error(
      '节点「stable」的 VM 在这台 mac 上找不到(lima 那份 ssh 配置不在)。跑一遍向导。' +
        "(ssh 原话:Can't open user config file /Users/x/.colima/_lima/colima/ssh.config: No such file or directory)"
    )
    const backend = fakeBackend(async () => {
      throw noVmErr
    })
    const startVmSpy = vi.fn()
    const wrapped = withColimaAutoStart(backend, { startVm: startVmSpy, clearCooldown: vi.fn() })
    await expect(wrapped.connect(H)).rejects.toBe(noVmErr)
    expect(startVmSpy).not.toHaveBeenCalled()
  })

  it('非 colima 承载(理论上今天不存在,但别在这层假设)—— 原样透传', async () => {
    const local: Harness = { id: 'x', name: 'x', runtime: 'claude-code', location: 'remote' } // 没有 transport
    const backend = fakeBackend(async () => {
      throw VM_DOWN_ERR
    })
    const startVmSpy = vi.fn()
    const wrapped = withColimaAutoStart(backend, { startVm: startVmSpy, clearCooldown: vi.fn() })
    await expect(wrapped.connect(local)).rejects.toBe(VM_DOWN_ERR)
    expect(startVmSpy).not.toHaveBeenCalled()
  })

  // 同一台 VM 上 Claude 和 Codex 各一条记录,两个对话同时发话。撤掉按 profile 合并,startVm 会被叫两次。
  it('★ 同一台 VM 的两条引擎记录同时撞上「没在跑」:只开一次机,起来之后各自重连', async () => {
    const CODEX: Harness = { ...H, id: 'codex-stable', runtime: 'codex' }
    const tries: string[] = []
    const backend = fakeBackend(async (h) => {
      tries.push(h.id)
      if (tries.filter((id) => id === h.id).length === 1) throw VM_DOWN_ERR
      return { ...HANDLE, token: h.id }
    })
    let booted!: (r: ProvisionResult) => void
    const startVmMock = vi.fn(() => new Promise<ProvisionResult>((r) => (booted = r)))
    const wrapped = withColimaAutoStart(backend, { startVm: startVmMock, clearCooldown: vi.fn() })
    const both = Promise.all([wrapped.connect(H), wrapped.connect(CODEX)])
    await vi.waitFor(() => expect(startVmMock).toHaveBeenCalled())
    booted({ ok: true, command: 'colima start -p stable', output: 'done' })
    expect((await both).map((r) => r.token)).toEqual(['stable', 'codex-stable'])
    expect(startVmMock).toHaveBeenCalledTimes(1)
    expect(tries).toEqual(['stable', 'codex-stable', 'stable', 'codex-stable'])
  })

  it('不同的 VM 各开各的;这一次开完就不再占着,下回还能再开', async () => {
    const OTHER: Harness = { ...H, id: 'dev', transport: { kind: 'colima', profile: 'dev', localPort: 8791 } }
    const backend = fakeBackend(async () => {
      throw VM_DOWN_ERR
    })
    const startVmMock = vi.fn(async (profile: string): Promise<ProvisionResult> => ({ ok: true, command: profile, output: '' }))
    const wrapped = withColimaAutoStart(backend, { startVm: startVmMock, clearCooldown: vi.fn() })
    await Promise.allSettled([wrapped.connect(H), wrapped.connect(OTHER)])
    expect(startVmMock.mock.calls.map((c) => c[0])).toEqual(['stable', 'dev'])
    await wrapped.connect(H).catch(() => {})
    expect(startVmMock).toHaveBeenCalledTimes(3)
  })

  // 文案里故意带上 ssh 那句 Connection refused:只看文字会把它认成「VM 没在跑」。
  it('★ 机器好着、只是这条引擎记录用不了:不开机,原样抛', async () => {
    const refused = new EngineRefusedError('这台机器上的节点程序还不会跑 Codex(connect: Connection refused)')
    const backend = fakeBackend(async () => {
      throw refused
    })
    const startVmSpy = vi.fn()
    const wrapped = withColimaAutoStart(backend, { startVm: startVmSpy, clearCooldown: vi.fn() })
    await expect(wrapped.connect(H)).rejects.toBe(refused)
    expect(startVmSpy).not.toHaveBeenCalled()
  })

  it('连接选项(要不要先查登录)两次都带过去 —— 重连那次丢了,就会绕过那道检查', async () => {
    const seen: (RemoteConnectOpts | undefined)[] = []
    const backend = fakeBackend(async (_h, opts) => {
      seen.push(opts)
      if (seen.length === 1) throw VM_DOWN_ERR
      return HANDLE
    })
    const startVmMock = vi.fn(async (): Promise<ProvisionResult> => ({ ok: true, command: '', output: '' }))
    await withColimaAutoStart(backend, { startVm: startVmMock, clearCooldown: vi.fn() }).connect(H, { claudeLogin: true })
    expect(seen).toEqual([{ claudeLogin: true }, { claudeLogin: true }])
  })

  it('其余方法原样透传(不包一层)', () => {
    const backend = fakeBackend(async () => HANDLE)
    const wrapped = withColimaAutoStart(backend, { startVm: vi.fn(), clearCooldown: vi.fn() })
    expect(wrapped.cwdRoot).toBe(backend.cwdRoot)
    expect(wrapped.rpc).toBe(backend.rpc)
    expect(wrapped.stop).toBe(backend.stop)
  })
})
