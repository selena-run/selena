import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { refreshClaudeLoginEnv } from './claude-login-env'

let home = ''
const put = (name: string, text: string): void => writeFileSync(join(home, '.claude', name), text)
const after = (env: NodeJS.ProcessEnv): string | undefined => {
  refreshClaudeLoginEnv(env, home)
  return env['CLAUDE_CODE_OAUTH_TOKEN']
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'selena-login-env-'))
  mkdirSync(join(home, '.claude'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('开会话前重看一眼 VM 里的 Claude 登录', () => {
  it('★ 登录文件有内容 → 去掉进程里那把旧令牌,别的环境变量不动', () => {
    put('.credentials.json', '{"a":1}')
    put('.oauth-token', 'tok-file')
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 'tok-old', PATH: '/bin' }
    expect(after(env)).toBeUndefined()
    expect(env).toEqual({ PATH: '/bin' })
  })

  it('★ 只有 setup-token 那份 → 用文件里现在这把(末尾换行去掉)', () => {
    put('.oauth-token', 'tok-new\n')
    expect(after({ CLAUDE_CODE_OAUTH_TOKEN: 'tok-old' })).toBe('tok-new')
    expect(after({})).toBe('tok-new')
  })

  it('登录文件是空的(授权没走完)不算登录,仍用令牌', () => {
    put('.credentials.json', '')
    put('.oauth-token', 'tok-new')
    expect(after({})).toBe('tok-new')
  })

  it('两样都没有 → 不动', () => {
    expect(after({ CLAUDE_CODE_OAUTH_TOKEN: 'tok-old' })).toBe('tok-old')
    expect(after({})).toBeUndefined()
  })
})
