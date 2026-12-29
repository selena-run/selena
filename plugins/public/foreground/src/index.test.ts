import { describe, it, expect, vi } from 'vitest'
import type { PluginContext, PluginForegroundProvider } from '../../../../src/plugin-api'
import type { BrowserTabResult } from './browser-tab'
import { activate, sampleForeground, type SampleDeps } from './index'
import { parseFrontAsn, parseLsappinfo } from './lsappinfo'
import { parseWindowTitle } from './window-title'

describe('lsappinfo 解析(格式取自 mac 上的实测输出)', () => {
  const out = '"Selena" ASN:0x0-0x30d20cf: (in front) \n    bundleID="com.selena.app"\n'
  it('名字 + bundle id', () => {
    expect(parseLsappinfo(out)).toEqual({ name: 'Selena', bundleId: 'com.selena.app' })
  })
  it('ASN', () => {
    expect(parseFrontAsn('ASN:0x0-0x30d20cf:\n')).toBe('ASN:0x0-0x30d20cf:')
    expect(parseFrontAsn('')).toBeNull()
  })
  it('没要 name 时名字那格是 [ NULL ] —— bundle id 照样取得到,名字为空', () => {
    expect(parseLsappinfo('[ NULL ]  ASN:0x0-0x24b84b6: (in front) \n    bundleID="com.electron.lark"\n')).toEqual({
      name: '',
      bundleId: 'com.electron.lark'
    })
  })
})

function deps(over: Partial<SampleDeps> = {}): SampleDeps {
  return {
    frontApp: async () => ({ name: 'Terminal', bundleId: 'com.apple.Terminal' }),
    isBrowser: (b) => b === 'com.google.Chrome',
    readTab: async (): Promise<BrowserTabResult> => ({ status: 'ok', host: 'github.com', title: 'PR #1' }),
    readTitle: async () => null,
    ...over
  }
}

describe('sampleForeground', () => {
  it('普通 App:名字 + bundle id,不去读标签页', async () => {
    const readTab = vi.fn()
    expect(await sampleForeground(deps({ readTab }))).toEqual({ app: 'Terminal', bundleId: 'com.apple.Terminal' })
    expect(readTab).not.toHaveBeenCalled()
  })

  it('普通 App 读到窗口标题就带上;按 bundle id 去读', async () => {
    const readTitle = vi.fn(async () => '~/selena — zsh')
    expect(await sampleForeground(deps({ readTitle }))).toEqual({ app: 'Terminal', bundleId: 'com.apple.Terminal', title: '~/selena — zsh' })
    expect(readTitle).toHaveBeenCalledWith('com.apple.Terminal')
  })

  it('锁屏界面、能读标签页的浏览器:不去读窗口标题', async () => {
    const readTitle = vi.fn(async () => 'x')
    await sampleForeground(deps({ readTitle, frontApp: async () => ({ name: 'loginwindow', bundleId: 'com.apple.loginwindow' }) }))
    await sampleForeground(deps({ readTitle, frontApp: async () => ({ name: 'Google Chrome', bundleId: 'com.google.Chrome' }) }))
    expect(readTitle).not.toHaveBeenCalled()
  })

  it('能读的浏览器:带上标签页的 host + 标题', async () => {
    const d = deps({ frontApp: async () => ({ name: 'Google Chrome', bundleId: 'com.google.Chrome' }) })
    expect(await sampleForeground(d)).toEqual({
      app: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      tab: { status: 'ok', host: 'github.com', title: 'PR #1' }
    })
  })

  it('浏览器读不成:只留状态,error 的 message 不往外带', async () => {
    const d = deps({
      frontApp: async () => ({ name: 'Google Chrome', bundleId: 'com.google.Chrome' }),
      readTab: async () => ({ status: 'error', message: '浏览器没有打开的窗口' })
    })
    expect((await sampleForeground(d))?.tab).toEqual({ status: 'error' })
    const denied = deps({ frontApp: async () => ({ name: 'Google Chrome', bundleId: 'com.google.Chrome' }), readTab: async () => ({ status: 'denied' }) })
    expect((await sampleForeground(denied))?.tab).toEqual({ status: 'denied' })
  })

  it('名字取不到时拿 bundle id 当 app 名(IM 对表要的就是它)', async () => {
    expect(await sampleForeground(deps({ frontApp: async () => ({ name: '', bundleId: 'com.electron.lark' }) }))).toEqual({
      app: 'com.electron.lark',
      bundleId: 'com.electron.lark'
    })
  })

  it('没有 bundle id:不去问浏览器', async () => {
    const isBrowser = vi.fn(() => true)
    expect(await sampleForeground(deps({ frontApp: async () => ({ name: 'X', bundleId: '' }), isBrowser }))).toEqual({ app: 'X' })
    expect(isBrowser).not.toHaveBeenCalled()
  })

  it('lsappinfo 什么都没回 / 抛了:回 null,不抛', async () => {
    expect(await sampleForeground(deps({ frontApp: async () => null }))).toBeNull()
    expect(
      await sampleForeground(
        deps({
          frontApp: async () => {
            throw new Error('lsappinfo 不在')
          }
        })
      )
    ).toBeNull()
  })
})

describe('parseWindowTitle', () => {
  it('只认带前缀的输出;几个哨兵都是「没有标题」', () => {
    expect(parseWindowTitle('title:~/selena — zsh\n')).toBe('~/selena — zsh')
    for (const s of ['selena:no-permission\n', 'selena:moved\n', 'selena:no-title\n', '', 'title:\n', 'title:   \n']) expect(parseWindowTitle(s)).toBeNull()
  })

  it('标题本身长得像哨兵也不会认错', () => {
    expect(parseWindowTitle('title:selena:moved\n')).toBe('selena:moved')
  })

  it('无痕窗口的标题不记;标题中间提到这个词的照记', () => {
    expect(parseWindowTitle('title:某个页面 — 隐私浏览\n')).toBeNull()
    expect(parseWindowTitle('title:Some page — Mozilla Firefox Private Browsing\n')).toBeNull()
    for (const s of ['x - [InPrivate]', 'x - Brave (Private)', 'x - Arc (Incognito)', 'x(无痕模式)']) expect(parseWindowTitle(`title:${s}\n`)).toBeNull()
    expect(parseWindowTitle('title:Private Browsing 是怎么实现的 - MDN\n')).toBe('Private Browsing 是怎么实现的 - MDN')
  })
})

describe('activate', () => {
  function ctx(foreground?: PluginContext['foreground']): { ctx: PluginContext; disposers: (() => unknown)[]; warns: unknown[][] } {
    const disposers: (() => unknown)[] = []
    const warns: unknown[][] = []
    const c = {
      log: { info: () => {}, warn: (...a: unknown[]) => warns.push(a), error: () => {} },
      onDispose: (fn: () => unknown) => disposers.push(fn),
      ...(foreground ? { foreground } : {})
    } as unknown as PluginContext
    return { ctx: c, disposers, warns }
  }

  it('macOS 上登记一路 provider,停用时注销', () => {
    const real = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try {
      let got: PluginForegroundProvider | null = null
      const off = vi.fn()
      const { ctx: c, disposers } = ctx({ provide: (fn) => ((got = fn), off) })
      activate(c)
      expect(got).toBeTypeOf('function')
      expect(disposers).toHaveLength(1)
      disposers[0]()
      expect(off).toHaveBeenCalledOnce()
    } finally {
      Object.defineProperty(process, 'platform', { value: real, configurable: true })
    }
  })

  it('不是 macOS:不登记', () => {
    const real = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      const provide = vi.fn()
      activate(ctx({ provide }).ctx)
      expect(provide).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', { value: real, configurable: true })
    }
  })

  it('宿主没给 foreground(老 Selena / 清单漏声明):记一句 warn,不炸', () => {
    const { ctx: c, warns } = ctx()
    expect(() => activate(c)).not.toThrow()
    expect(warns).toHaveLength(1)
  })
})
