import { describe, expect, it, vi } from 'vitest'

// 引擎同等地位的闸:表里标了「接通」的引擎,后台问答和秘书两张表都得真有东西。
// 漏填 = 设置里能选、选了却悄悄走 Claude —— 界面上看不出来,所以在这里变红。

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-background-engines-test', getAppPath: () => process.cwd(), isPackaged: false, on: () => undefined, whenReady: async () => undefined },
  ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: {},
  dialog: {},
  net: {},
  session: {},
  screen: {},
  powerMonitor: { on: () => undefined },
  nativeTheme: { on: () => undefined }
}))

const { BACKGROUND_ENGINES, threadOwner } = await import('./background-engines')
const { BUTLER_SESSIONS } = await import('../butler-codex')
const { creatableRuntimes } = await import('../../shared/engines')

describe('已接通的引擎', () => {
  const others = creatableRuntimes().filter((r) => r !== 'claude-code')

  it('除 Claude 外至少有一个(不然下面两条是空转)', () => {
    expect(others).toContain('codex')
  })

  it.each(others)('%s:能跑后台问答', (r) => {
    expect(BACKGROUND_ENGINES[r]).not.toBeNull()
  })

  it.each(others)('%s:能跑秘书', (r) => {
    expect(BUTLER_SESSIONS[r]).not.toBeNull()
  })

  it('谁都不认的对话 id 归 Claude', () => {
    expect(threadOwner('nobody')).toBe('claude-code')
  })
})
