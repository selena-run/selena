import { describe, expect, it, vi } from 'vitest'

// open-with.ts touches electron (shell/dialog/app) at call time only, so a thin stub is
// enough for the pure trust-boundary logic below.
const openExternal = vi.fn()
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' },
  shell: { openExternal: (u: string) => openExternal(u) },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: {}
}))

const { externalUrl, openExternalUrl, resolveAppPath } = await import('./open-with')

describe('externalUrl — 什么样的链接允许离开应用', () => {
  it('放行 http / https / mailto', () => {
    expect(externalUrl('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c')
    expect(externalUrl('http://127.0.0.1:5173/')).toBe('http://127.0.0.1:5173/')
    expect(externalUrl('mailto:a@b.com')).toBe('mailto:a@b.com')
  })

  it('拒绝 file:// —— openExternal 一个本地路径等于"任意程序打开任意文件"', () => {
    expect(externalUrl('file:///etc/passwd')).toBeNull()
    expect(externalUrl('file:///Applications/Calculator.app')).toBeNull()
  })

  it('拒绝脚本 / 数据 / 自定义协议(会命中本机注册的任意处理器)', () => {
    expect(externalUrl('javascript:alert(1)')).toBeNull()
    expect(externalUrl('data:text/html,<script>x</script>')).toBeNull()
    expect(externalUrl('selena-img://i/abc')).toBeNull()
    expect(externalUrl('vscode://file/etc/hosts')).toBeNull()
  })

  it('拒绝非字符串 / 空 / 超长(URL 来自模型输出,别当它是良民)', () => {
    expect(externalUrl(undefined)).toBeNull()
    expect(externalUrl(42)).toBeNull()
    expect(externalUrl('')).toBeNull()
    expect(externalUrl('not a url')).toBeNull()
    expect(externalUrl('https://e.com/' + 'x'.repeat(3000))).toBeNull()
  })

  it('openExternalUrl 只在校验通过时才真去调 shell', () => {
    openExternal.mockClear()
    expect(openExternalUrl('https://ok.example')).toBe(true)
    expect(openExternal).toHaveBeenCalledWith('https://ok.example/')
    openExternal.mockClear()
    expect(openExternalUrl('file:///etc/passwd')).toBe(false)
    expect(openExternal).not.toHaveBeenCalled()
  })
})

describe('resolveAppPath — id→路径 是信任边界', () => {
  const known = new Map([['com.apple.Safari', '/Applications/Safari.app']])
  const custom = [{ path: '/Applications/Weird Browser.app', name: 'Weird Browser' }]

  it('认得我们自己探测出来的 bundle id', () => {
    expect(resolveAppPath('com.apple.Safari', known, custom)).toBe('/Applications/Safari.app')
  })

  it('custom: 只认已记住的那条路径', () => {
    expect(resolveAppPath('custom:/Applications/Weird Browser.app', known, custom)).toBe('/Applications/Weird Browser.app')
  })

  it('渲染层伪造的路径一律拒绝(哪怕它长得像个应用)', () => {
    expect(resolveAppPath('custom:/bin/sh', known, custom)).toBeNull()
    expect(resolveAppPath('custom:/Applications/Other.app', known, custom)).toBeNull()
    expect(resolveAppPath('/bin/sh', known, custom)).toBeNull()
    expect(resolveAppPath('com.unknown.App', known, custom)).toBeNull()
    expect(resolveAppPath('', known, custom)).toBeNull()
    expect(resolveAppPath(null, known, custom)).toBeNull()
  })
})
