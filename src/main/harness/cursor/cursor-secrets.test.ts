// 主进程这头:一次批准要带什么给宿主。值怎么送进命令见 host/shell-secrets.test.ts。
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrokerOutcome } from '../../approval-broker'
import { createSecretVault, type SecretVault } from '../../secret-vault'
import type { SudoPassword } from '../shell-secrets'
import { createCursorSecretGate, type CursorSecretGate } from './cursor-secrets'

const V = 'zq9Secr3tVALUE7731'
const CARD = { behavior: 'allow', updatedInput: {}, via: 'card', forceAsk: true, card: { behavior: 'allow' } } as BrokerOutcome
let dir = ''
let vault: SecretVault
let gate: CursorSecretGate
const asked = vi.fn<SudoPassword>()
const remembered = new Map<string, string>()

const make = (sudo = true): CursorSecretGate => (gate = createCursorSecretGate({ vault, helperDir: dir, runId: 'r', cwd: '/w', ...(sudo ? { sudoPassword: asked } : {}) }))
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cur-sec-'))
  remembered.clear()
  vault = createSecretVault({ remembered: { get: (n) => remembered.get(n) ?? null, set: () => false, delete: () => undefined, list: () => [...remembered.keys()] } })
  asked.mockReset()
  asked.mockResolvedValue('pw')
  make()
})
afterEach(() => {
  gate.dispose()
  vault.clearAll()
  rmSync(dir, { recursive: true, force: true })
})

describe('密钥', () => {
  it('没给过 / 写成占位符 → 说原因;给了就没问题;「记住」过的当场激活', () => {
    expect(gate.problem('echo $SELENA_SECRET_TOK')).toContain('TOK 还没有提供')
    expect(gate.problem('echo {{secret:TOK}}')).toContain('$SELENA_SECRET_TOK')
    remembered.set('TOK', V)
    expect(gate.problem('echo $SELENA_SECRET_TOK')).toBeNull()
    expect(vault.get('r', 'TOK')).toBe(V)
  })

  it('★ 只带这条命令引用的那几个;放进子 shell;带遮挡规则', () => {
    vault.put('r', 'TOK', V)
    vault.put('r', 'OTHER', 'other-value-123')
    const cmd = 'curl -H "x: $SELENA_SECRET_TOK" h'
    const g = gate.grant('c1', cmd, CARD)!
    expect(g).toMatchObject({ original: cmd, command: `(\n${cmd}\n)`, env: { SELENA_SECRET_TOK: V, SELENA_SECRET_NAMES: 'TOK' } })
    expect(Object.keys(g.env!)).toHaveLength(2)
    expect(g.mask!.some(([n]) => n === V)).toBe(true)
    expect(JSON.stringify(g)).not.toContain('other-value-123')
  })

  it('普通命令不带东西;引擎没给编号就抛,不能当没事跑', () => {
    expect(gate.grant('c1', 'ls', CARD)).toBeUndefined()
    expect(gate.grant(undefined, 'ls', CARD)).toBeUndefined()
    vault.put('r', 'TOK', V)
    expect(() => gate.grant(undefined, 'echo $SELENA_SECRET_TOK', CARD)).toThrow(/哪一次命令/)
  })

  it('★ 写过密钥的文件:之后不引用变量的命令也遮,引擎自己读的拒', () => {
    vault.put('r', 'TOK', V)
    expect(gate.readProblem('/w/.env')).toBeNull()
    gate.grant('c1', 'echo "$SELENA_SECRET_TOK" > .env', CARD)
    expect(gate.readProblem('/w/.env')).toContain('写过密钥')
    expect(gate.readProblem('/w/other')).toBeNull()
    const g = gate.grant('c2', 'cat .env', CARD)!
    expect(g.mask!.some(([n]) => n === V)).toBe(true)
    // 那条命令没引用变量:值只用来遮,不进它的环境。
    expect(JSON.stringify(g.env)).not.toContain(V)
    gate.grant('c3', 'echo "$SELENA_SECRET_TOK" > ~/.tok', CARD)
    expect(gate.readProblem(join(homedir(), '.tok'))).toContain('写过密钥')
  })
})

describe('sudo', () => {
  /** 真跑改写后的命令;`sudo` 是假的,只把帮助脚本给的密码打出来。 */
  const answer = (command: string): Promise<string> => {
    writeFileSync(join(dir, 'sudo'), '#!/bin/sh\n[ "$1" = -A ] && "$SUDO_ASKPASS"\n', { mode: 0o755 })
    return new Promise((res) => execFile('bash', ['-c', command], { env: { ...process.env, PATH: `${dir}:${process.env['PATH']}` }, timeout: 5_000 }, (_e, out) => res(out.trim())))
  }

  it('弹过卡、点了允许的本机 sudo:命令改成走密码卡,不带密钥那一套', async () => {
    const g = gate.grant('c1', 'sudo ls /root', CARD)!
    expect(g.original).toBe('sudo ls /root')
    expect(g.command).toContain('sudo -A')
    expect(g).not.toHaveProperty('env')
    expect(g).not.toHaveProperty('mask')
    expect(await answer(g.command)).toBe('pw')
    expect(asked).toHaveBeenCalledWith('sudo ls /root', 1, expect.any(Number), expect.any(AbortSignal))
  })

  it.each([
    ['名单放行的', { ...CARD, via: 'rule' }, 'sudo ls'],
    ['不是每次都问那一档的', { ...CARD, forceAsk: false }, 'sudo ls'],
    ['ssh 到别的机器上的 sudo', CARD, 'ssh h sudo ls'],
    ['不是 sudo', CARD, 'ls']
  ])('%s:不接', (_n, outcome, cmd) => {
    expect(gate.grant('c1', cmd, outcome as BrokerOutcome)).toBeUndefined()
  })

  it('没给密码卡的机器:sudo 原样跑', () => {
    make(false)
    expect(gate.grant('c1', 'sudo ls', CARD)).toBeUndefined()
  })

  it('★ 命令结束 / 会话结束:密码通道关掉,迟到的拿不到', async () => {
    for (const close of [() => gate.ended('c1'), () => gate.dispose()]) {
      make()
      const g = gate.grant('c1', 'sudo ls', CARD)!
      close()
      expect(await answer(g.command)).toBe('')
      expect(asked).not.toHaveBeenCalled()
    }
  })

  it('sudo 里还引用密钥:两样都带', () => {
    vault.put('r', 'TOK', V)
    const g = gate.grant('c1', 'sudo tee /x <<< "$SELENA_SECRET_TOK"', CARD)!
    expect(g.command).toMatch(/^\(\n[\s\S]*sudo -A[\s\S]*\n\)$/)
    expect(g.env).toMatchObject({ SELENA_SECRET_TOK: V })
  })
})
