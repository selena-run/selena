// 装包是真起一个 `npm` 进程:这里在 PATH 上放一个假的,看它收到什么环境和参数。
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { npmErrorTail, npmInstall } from './npm-install'

let dir = ''
const fakeNpm = (body: string): void => {
  writeFileSync(join(dir, 'npm'), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, 'npm'), 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'selena-npm-'))
  vi.stubEnv('PATH', `${dir}:${process.env.PATH}`)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('npmInstall', () => {
  // 包里的安装脚本是第三方代码,拿到节点令牌就能以控制面的身份连进来。
  it('★ 节点自己的凭据不带给 npm,别的环境照带', async () => {
    vi.stubEnv('SELENA_NODE_TOKEN', 'tok-secret')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ant-secret')
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'oauth-secret')
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.test:1')
    fakeNpm('env; echo "args=$*"')
    const r = await npmInstall(dir, 'pkg@latest')
    expect(r.code).toBe(0)
    expect(r.err).not.toContain('secret')
    expect(r.err).toContain('HTTPS_PROXY=http://proxy.test:1')
    expect(r.err).toContain('args=install pkg@latest')
  })

  it('失败:退出码和最后那几行都带回来', async () => {
    fakeNpm('echo "npm error EACCES" >&2; exit 13')
    const r = await npmInstall(dir, 'pkg@latest')
    expect(r.code).toBe(13)
    expect(npmErrorTail(r)).toBe('npm error EACCES')
  })
})
