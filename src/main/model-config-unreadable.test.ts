import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// optimization-review-2026-12-22 0-5:model-config.json **存在但读不出来**时不许 fail-open。
//
// 单独一个文件:model-config 的 `cache` 是模块级单例,而 model-config.test.ts 那边的约定是
// "只加载一次、之后只认内存"。这里每条用例都要从"还没读过盘"开始,所以每条 resetModules
// 再动态 import,userData 也每条换一个新目录。
const dir = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => dir.userData, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

const GOOD = { accountId: 'acc-1', permissions: { allow: ['Read'], deny: ['WebFetch'] } }

type Mod = typeof import('./model-config')
let file = ''
async function load(): Promise<Mod & { flush: () => void }> {
  vi.resetModules()
  const mod = await import('./model-config')
  const { flushAllStores } = await import('./store-file')
  return { ...mod, flush: flushAllStores }
}

beforeEach(() => {
  dir.userData = mkdtempSync(join(tmpdir(), 'selena-modelcfg-bad-'))
  file = join(dir.userData, 'model-config.json')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  try {
    chmodSync(file, 0o644)
  } catch {
    /* 有的用例没建文件 */
  }
  rmSync(dir.userData, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('model-config:文件在但读不出来时 fail-closed(0-5)', () => {
  it('坏 JSON:留 .corrupt(原文)、名单挂 unreadable、改设置拒写不抹原文件', async () => {
    writeFileSync(file, '{"permissions": {"deny": ["WebFetch"]')
    const m = await load()
    const perm = m.getAgentPermissions()
    expect(perm.deny).toEqual([])
    expect(perm.unreadable).toMatch(/内容坏了[\s\S]*\.corrupt/)
    expect(readFileSync(`${file}.corrupt`, 'utf8')).toBe('{"permissions": {"deny": ["WebFetch"]')

    // 权限卡上点「永久允许」/ 设置页随便存一下 —— 以前这一步把原文件整份覆写成默认值
    m.addAgentAllowRules(['Bash(ls*)'])
    m.setModelConfig({ compactWindow: 0 })
    m.flush()
    expect(readFileSync(file, 'utf8')).toBe('{"permissions": {"deny": ["WebFetch"]')
  })

  it('JSON 但不是对象(字符串 / 数组)也算坏', async () => {
    writeFileSync(file, '"oops"')
    expect((await load()).getAgentPermissions().unreadable).toBeTruthy()
    writeFileSync(file, '[]')
    expect((await load()).getAgentPermissions().unreadable).toBeTruthy()
  })

  it('不缓存坏状态:人把文件修好,下一次调用立即恢复(不用重启)、之后照常写', async () => {
    writeFileSync(file, 'not json')
    const m = await load()
    expect(m.getAgentPermissions().unreadable).toBeTruthy()
    writeFileSync(file, JSON.stringify(GOOD))
    const perm = m.getAgentPermissions()
    expect(perm.unreadable).toBeUndefined()
    expect(perm.deny).toEqual(['WebFetch'])
    m.setModelConfig({ compactWindow: 0 })
    m.flush()
    expect(JSON.parse(readFileSync(file, 'utf8')).permissions.deny).toEqual(['WebFetch'])
  })

  it('★ 修好 / 删掉之后第一次读到,通知一声(VM 上的会话靠它换掉「每次都问」那份);一直坏着、一直好着都不吭声', async () => {
    for (const repair of [() => writeFileSync(file, JSON.stringify(GOOD)), () => rmSync(file)]) {
      writeFileSync(file, 'not json')
      const m = await load()
      const { onAgentPermissionsChanged } = await import('./agent-perm-events')
      const seen: unknown[] = []
      onAgentPermissionsChanged(() => seen.push(m.getAgentPermissions()))
      m.getAgentPermissions()
      m.getAgentPermissions()
      await Promise.resolve()
      expect(seen).toEqual([])
      repair()
      const now = m.getAgentPermissions()
      expect(seen).toEqual([]) // 不在读的半路上发
      await Promise.resolve()
      expect(seen).toEqual([now])
      expect(now.unreadable).toBeUndefined()
      m.getAgentPermissions()
      await Promise.resolve()
      expect(seen).toHaveLength(1)
    }
  })

  it('带项目层的那条支路(resolvedFor)也挂 unreadable', async () => {
    writeFileSync(file, 'not json')
    const m = await load()
    expect(m.getAgentPermissions({ sessPerm: { allow: ['Read'], deny: [] } }).unreadable).toBeTruthy()
  })

  it.skipIf(process.getuid?.() === 0)('没权限读(EACCES):不留 .corrupt、拒写、名单挂 unreadable', async () => {
    writeFileSync(file, JSON.stringify(GOOD))
    chmodSync(file, 0o000)
    const m = await load()
    expect(m.getAgentPermissions().unreadable).toMatch(/读不出来/)
    m.setModelConfig({ compactWindow: 0 })
    m.flush()
    chmodSync(file, 0o644)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(GOOD)
    expect(existsSync(`${file}.corrupt`)).toBe(false)
  })

  it('对照组 —— 文件不存在:默认值、不挂 unreadable、不留痕、照常写', async () => {
    const m = await load()
    expect(m.getAgentPermissions().unreadable).toBeUndefined()
    m.setModelConfig({ compactWindow: 0 })
    m.flush()
    expect(JSON.parse(readFileSync(file, 'utf8')).compactWindow).toBe(0)
    expect(existsSync(`${file}.corrupt`)).toBe(false)
  })
})
