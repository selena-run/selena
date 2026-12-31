import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NpmResult } from '../node/npm-install'
import { createCursorInstaller, type CursorInstallerDeps } from './cursor-install'
import { CURSOR_INSTALL_SPEC, cursorPlatformPackage } from './cursor-launch'
import { CURSOR_SDK_PACKAGE } from './cursor-protocol'

let base: string
let root: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cursor-install-'))
  root = join(base, 'sdk', '1')
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const pkg = (dir: string, name: string, version: string): void => {
  mkdirSync(join(dir, 'node_modules', name), { recursive: true })
  writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ version }))
}
const OK: NpmResult = { code: 0, err: '' }
const good = async (dir: string): Promise<NpmResult> => {
  pkg(dir, CURSOR_SDK_PACKAGE, '9.9.9')
  pkg(dir, cursorPlatformPackage(), '9.9.9')
  return OK
}

async function install(over: Partial<CursorInstallerDeps>) {
  const it = createCursorInstaller({ root: () => root, npm: good, check: async () => null, ...over })
  expect(it.state()).toBeNull()
  expect(it.start()).toEqual({ phase: 'installing' })
  await vi.waitFor(() => expect(it.state()?.phase).not.toBe('installing'))
  return it.state()
}

describe('装 Grok Build 的 SDK', () => {
  it('先装在旁边、加载过没问题才换过去', async () => {
    const at: string[] = []
    const s = await install({
      npm: async (dir, spec) => {
        at.push(spec)
        expect(dir).not.toBe(root)
        expect(readFileSync(join(dir, 'package.json'), 'utf8')).toContain('private')
        return good(dir)
      },
      check: async (dir) => {
        expect(dir).not.toBe(root)
        expect(existsSync(root)).toBe(false)
        return null
      }
    })
    expect(s).toEqual({ phase: 'done', version: '9.9.9' })
    expect(at).toEqual([CURSOR_INSTALL_SPEC])
    expect(existsSync(join(root, 'node_modules', CURSOR_SDK_PACKAGE))).toBe(true)
    expect(existsSync(`${root}.installing`)).toBe(false)
  })

  it('重装:换上新的,旧的不留', async () => {
    pkg(root, CURSOR_SDK_PACKAGE, '1.0.0')
    expect(await install({})).toEqual({ phase: 'done', version: '9.9.9' })
    expect(readFileSync(join(root, 'node_modules', CURSOR_SDK_PACKAGE, 'package.json'), 'utf8')).toContain('9.9.9')
    expect(readdirSync(join(base, 'sdk'))).toEqual(['1'])
  })

  it('没有 npm:说先装 Node.js', async () => {
    const s = await install({ npm: async () => ({ code: null, err: '跑不起来 npm:spawn npm ENOENT' }) })
    expect(s).toMatchObject({ phase: 'failed', error: expect.stringContaining('Node.js') })
  })

  it.each([
    ['npm 报错', { npm: async (): Promise<NpmResult> => ({ code: 1, err: 'E404 not found' }) }, 'E404'],
    ['漏装平台包', { npm: async (d: string): Promise<NpmResult> => (pkg(d, CURSOR_SDK_PACKAGE, '9.9.9'), OK) }, cursorPlatformPackage()],
    ['加载不起来', { check: async () => 'GLIBC 太旧' }, 'GLIBC 太旧'],
    ['中途抛错', { npm: async (): Promise<NpmResult> => Promise.reject(new Error('盘满了')) }, '盘满了']
  ])('%s:带上原因,原来装好的那份不动', async (_n, over, text) => {
    pkg(root, CURSOR_SDK_PACKAGE, '1.0.0')
    const s = await install(over)
    expect(s).toMatchObject({ phase: 'failed', error: expect.stringContaining(text) })
    expect(readFileSync(join(root, 'node_modules', CURSOR_SDK_PACKAGE, 'package.json'), 'utf8')).toContain('1.0.0')
  })

  it('装着的时候再点一次:不另起一趟;失败后能再来', async () => {
    let release!: (r: NpmResult) => void
    const npm = vi.fn(() => new Promise<NpmResult>((r) => (release = r)))
    const it = createCursorInstaller({ root: () => root, npm, check: async () => null })
    it.start()
    it.start()
    await vi.waitFor(() => expect(npm).toHaveBeenCalledTimes(1))
    release({ code: 1, err: 'x' })
    await vi.waitFor(() => expect(it.state()?.phase).toBe('failed'))
    it.start()
    await vi.waitFor(() => expect(npm).toHaveBeenCalledTimes(2))
  })
})
