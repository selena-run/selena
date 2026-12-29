import { describe, expect, it } from 'vitest'
import { askpassFromNode, MAX_ASKPASS_PREVIEW } from './wire-askpass'
import type { SudoAskpassRequest } from '../../shared/agent'
import type { Harness } from '../../shared/harness'

const VM: Harness = {
  id: 'h1',
  name: '开发机',
  runtime: 'codex',
  location: 'remote',
  transport: { kind: 'colima', profile: 'dev', localPort: 8791 }
}
const info = (over: Record<string, unknown> = {}): SudoAskpassRequest =>
  ({ runId: 'r', requestId: 'q', commandPreview: 'sudo id', attempt: 1, maxAttempts: 3, ...over }) as unknown as SudoAskpassRequest

describe('askpassFromNode', () => {
  it('机器名取控制面自己记的坐标', () => {
    expect(askpassFromNode(info(), VM)?.target).toEqual({ scope: 'remote', via: 'node', host: 'colima:dev' })
    const ssh: Harness = { ...VM, transport: { kind: 'ssh', host: 'dev@box', localPort: 8792 } }
    expect(askpassFromNode(info({ target: { scope: 'local', host: '这台电脑' } }), ssh)?.target?.host).toBe('dev@box')
  })

  it('登录名照用,但只收规矩的那种', () => {
    expect(askpassFromNode(info({ target: { user: 'dev.guest' } }), VM)?.target?.user).toBe('dev.guest')
    expect(askpassFromNode(info({ target: { user: '这台电脑(me' } }), VM)?.target).not.toHaveProperty('user')
    expect(askpassFromNode(info({ target: { user: 7 } }), VM)?.target).not.toHaveProperty('user')
  })

  it('只认 sudo;老节点不带 kind 也算', () => {
    expect(askpassFromNode(info(), VM)?.kind).toBe('sudo')
    for (const kind of ['secret', 'mfa', 'ssh-password', 'passphrase', '', null, 1]) {
      expect(askpassFromNode(info({ kind }), VM), String(kind)).toBeNull()
    }
  })

  it('命令必须有字;看不见的字符去掉,换行和制表符留着;太长的截断并说出来', () => {
    expect(askpassFromNode(info({ commandPreview: 7 }), VM)).toBeNull()
    expect(askpassFromNode(info({ commandPreview: ' \u200b\u0007 ' }), VM)).toBeNull()
    expect(askpassFromNode(info({ commandPreview: 'sudo \u001b[2Ka\u2066b\n\tc' }), VM)?.commandPreview).toBe('sudo [2Kab\n\tc')
    const long = askpassFromNode(info({ commandPreview: 'x'.repeat(MAX_ASKPASS_PREVIEW + 5) }), VM)
    expect(long?.commandPreview).toMatch(/^x{4000}\n…\(后面还有 5 字没显示\)$/)
  })

  it('次数夹成正整数', () => {
    expect(askpassFromNode(info({ attempt: 2 }), VM)).toMatchObject({ attempt: 2, maxAttempts: 3 })
    expect(askpassFromNode(info({ attempt: -1, maxAttempts: 'x' }), VM)).toMatchObject({ attempt: 1, maxAttempts: 1 })
    expect(askpassFromNode(info({ attempt: 1e9, maxAttempts: 1e9 }), VM)).toMatchObject({ attempt: 10, maxAttempts: 10 })
  })

  it('密钥名之类多出来的字段不带过来', () => {
    expect(Object.keys(askpassFromNode(info({ secretName: 'X', extra: 1 }), VM)!).sort()).toEqual([
      'attempt', 'commandPreview', 'kind', 'maxAttempts', 'requestId', 'runId', 'target'
    ])
  })
})
