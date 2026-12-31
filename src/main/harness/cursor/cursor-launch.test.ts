import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cursorPlatformPackage, cursorSdkRoot, cursorSettings, detectCursorSdk, parseCursorLogin } from './cursor-launch'

let tmp: string
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), 'cursor-launch-'))))
afterEach(() => rmSync(tmp, { recursive: true, force: true }))
const put = (rel: string, body: unknown): void => {
  mkdirSync(dirname(join(tmp, rel)), { recursive: true })
  writeFileSync(join(tmp, rel), typeof body === 'string' ? body : JSON.stringify(body))
}

describe('检测', () => {
  it('没装 / 只装了一半 / 装好了', () => {
    expect(detectCursorSdk(tmp, '点安装')).toEqual({ state: 'missing', hint: '点安装' })
    put('node_modules/@cursor/sdk/package.json', { version: '1.7.0' })
    expect(detectCursorSdk(tmp, '')).toMatchObject({ state: 'broken', error: expect.stringContaining(cursorPlatformPackage()) })
    put(`node_modules/${cursorPlatformPackage()}/package.json`, { version: '1.7.0' })
    expect(detectCursorSdk(tmp, '')).toMatchObject({ state: 'ok', version: '1.7.0' })
  })
  it('目录必须是绝对路径', () => expect(() => cursorSdkRoot('x')).toThrow(/绝对路径/))
})

describe('登录状态', () => {
  it('认得的三种;混进别的行不碍事;认不出不当成已登录', () => {
    expect(parseCursorLogin('{"status":"logged-out"}\n')).toEqual({ state: 'out' })
    expect(parseCursorLogin('warn: x\n{"status":"logged-in","email":"a@b.c"}\n')).toEqual({ state: 'in', via: 'Grok Build 账号 a@b.c', subscription: true })
    expect(parseCursorLogin('')).toMatchObject({ state: 'unknown' })
    expect(parseCursorLogin('{"status":"expired"}')).toMatchObject({ state: 'unknown' })
  })
})

describe('项目自带的配置', () => {
  it('只有规则:照读', () => {
    put('.git/HEAD', '')
    put('.cursor/rules/a.mdc', 'x')
    put('.claude/settings.json', { permissions: {} })
    expect(cursorSettings(tmp)).toEqual({ sources: ['user', 'project'] })
  })
  it.each([
    ['.cursor/hooks.json', {}],
    ['.cursor/mcp.json', {}],
    ['.claude/settings.json', { hooks: { Stop: [] } }],
    ['.claude/settings.local.json', '{坏的']
  ])('带了 %s:项目那份不读,并说一声', (file, body) => {
    put('.git/HEAD', '')
    put(file as string, body)
    mkdirSync(join(tmp, 'a/b'), { recursive: true })
    const s = cursorSettings(join(tmp, 'a/b'))
    expect(s.sources).toEqual(['user'])
    expect(s.notice).toBeTruthy()
  })
  it('git 根以上的、家目录自己的不算', () => {
    put('.cursor/mcp.json', {})
    put('repo/.git/HEAD', '')
    expect(cursorSettings(join(tmp, 'repo')).sources).toContain('project')
    mkdirSync(join(tmp, 'plain'))
    expect(cursorSettings(join(tmp, 'plain'), tmp).sources).toContain('project')
    expect(cursorSettings(join(tmp, 'plain')).sources).not.toContain('project')
  })
})
