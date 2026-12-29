import { describe, it, expect, vi } from 'vitest'
import {
  HTML_PREVIEW_PROTOCOL,
  allowNavigation,
  classifyUrl,
  isInMainWindow,
  profileOf,
  registerSurface,
  routeWindowOpen,
  unregisterSurface,
  type SurfaceProfile,
  type WindowOpenRoute
} from './web-surfaces'

vi.mock('electron', () => ({ protocol: { handle: () => {} } }))

const UI: SurfaceProfile = { kind: 'ui' }
const PREVIEW: SurfaceProfile = { kind: 'preview' }
const BROWSER: SurfaceProfile = { kind: 'browser' }
const POP_UI: SurfaceProfile = { kind: 'popup', root: 'ui' }
const POP_PREVIEW: SurfaceProfile = { kind: 'popup', root: 'preview' }

const LOCAL = 'http://localhost:5173/login'
const WEB = 'https://example.com/oauth'
const FILE = 'file:///work/proj/dist/other.html'
const HTMLP = 'selena-preview://doc/child.html'
const BLANK = 'about:blank'
const MAIL = 'mailto:a@b.c'
const JS = 'javascript:alert(1)'

const route = (p: SurfaceProfile, url: string, disposition: string, canAdopt = true): WindowOpenRoute =>
  routeWindowOpen(p, { url, disposition, canAdopt })

describe('HTML_PREVIEW_PROTOCOL', () => {
  it('和 html-preview.ts 的 scheme 是同一个值', async () => {
    const { HTML_PREVIEW_SCHEME } = await import('./html-preview')
    expect(HTML_PREVIEW_PROTOCOL).toBe(`${HTML_PREVIEW_SCHEME}:`)
  })
})

describe('classifyUrl', () => {
  it.each([
    ['', 'blank'],
    [BLANK, 'blank'],
    [LOCAL, 'local'],
    ['https://127.0.0.1:8443/', 'local'],
    ['http://[::1]:3000/', 'local'],
    [WEB, 'web'],
    // 只认主机名,别被路径里的 localhost 骗了
    ['https://evil.com/localhost', 'web'],
    [MAIL, 'mailto'],
    [FILE, 'file'],
    [HTMLP, 'html-preview'],
    [JS, 'other'],
    ['about:srcdoc', 'other'],
    ['not a url', 'other']
  ])('%s → %s', (url, cls) => {
    expect(classifyUrl(url)).toBe(cls)
  })
})

describe('routeWindowOpen · 右栏 site 预览', () => {
  it('本机地址的标签语义 → 收养成右栏新标签', () => {
    expect(route(PREVIEW, LOCAL, 'foreground-tab')).toEqual({ kind: 'adopt-tab', background: false })
  })
  it('⌘点 / 中键(background-tab)→ 收养但不抢焦点', () => {
    expect(route(PREVIEW, LOCAL, 'background-tab')).toEqual({ kind: 'adopt-tab', background: true })
  })
  it('工作区文件也收养', () => {
    expect(route(PREVIEW, FILE, 'foreground-tab')).toEqual({ kind: 'adopt-tab', background: false })
  })
  it('收养不了(宿主没了)→ 降级成子窗,而不是丢掉', () => {
    expect(route(PREVIEW, LOCAL, 'foreground-tab', false)).toEqual({ kind: 'child-window', root: 'preview' })
  })
  it('写了尺寸(new-window)→ 子窗,哪怕地址是本机的', () => {
    expect(route(PREVIEW, LOCAL, 'new-window')).toEqual({ kind: 'child-window', root: 'preview' })
  })
  it('写了尺寸的外部地址(OAuth/支付)→ 子窗,保住 opener', () => {
    expect(route(PREVIEW, WEB, 'new-window')).toEqual({ kind: 'child-window', root: 'preview' })
  })
  it('about:blank 不管哪种打开方式都是子窗', () => {
    expect(route(PREVIEW, BLANK, 'foreground-tab')).toEqual({ kind: 'child-window', root: 'preview' })
    expect(route(PREVIEW, BLANK, 'new-window')).toEqual({ kind: 'child-window', root: 'preview' })
  })
  it('外部链接的标签语义 → 系统浏览器(修的就是"预览里点外链没反应")', () => {
    expect(route(PREVIEW, WEB, 'foreground-tab')).toEqual({ kind: 'external' })
    expect(route(PREVIEW, MAIL, 'foreground-tab')).toEqual({ kind: 'external' })
  })
  it('其他 scheme 一律拒', () => {
    expect(route(PREVIEW, JS, 'foreground-tab')).toEqual({ kind: 'deny' })
    expect(route(PREVIEW, JS, 'new-window')).toEqual({ kind: 'deny' })
    // site 预览里开 html 预览协议的窗:不是它的同站,也不是外链
    expect(route(PREVIEW, HTMLP, 'foreground-tab')).toEqual({ kind: 'deny' })
  })
})

describe('routeWindowOpen · 主界面(含 html 预览 iframe)', () => {
  it('html 预览里 window.open 相对链接(selena-preview://)→ 子窗', () => {
    expect(route(UI, HTMLP, 'foreground-tab')).toEqual({ kind: 'child-window', root: 'ui' })
  })
  it('about:blank + document.write → 子窗', () => {
    expect(route(UI, BLANK, 'new-window')).toEqual({ kind: 'child-window', root: 'ui' })
  })
  it('写了尺寸的外部地址 → 子窗', () => {
    expect(route(UI, WEB, 'new-window')).toEqual({ kind: 'child-window', root: 'ui' })
  })
  it('外部链接的标签语义 → 系统浏览器(老行为不变:待办详情里 MDXEditor 的链接靠它)', () => {
    expect(route(UI, WEB, 'foreground-tab')).toEqual({ kind: 'external' })
    expect(route(UI, LOCAL, 'foreground-tab')).toEqual({ kind: 'external' })
    expect(route(UI, MAIL, 'foreground-tab')).toEqual({ kind: 'external' })
  })
  it('主界面没有收养入口,canAdopt 传 true 也不会收养', () => {
    expect(route(UI, HTMLP, 'foreground-tab', true)).toEqual({ kind: 'child-window', root: 'ui' })
  })
  it('file:// 不是主界面的同站,也不外送', () => {
    expect(route(UI, FILE, 'foreground-tab')).toEqual({ kind: 'deny' })
    expect(route(UI, FILE, 'new-window')).toEqual({ kind: 'deny' })
    expect(route(UI, JS, 'foreground-tab')).toEqual({ kind: 'deny' })
  })
})

describe('routeWindowOpen · 子窗再开窗', () => {
  it('根不变', () => {
    expect(route(POP_PREVIEW, BLANK, 'foreground-tab')).toEqual({ kind: 'child-window', root: 'preview' })
    expect(route(POP_UI, BLANK, 'foreground-tab')).toEqual({ kind: 'child-window', root: 'ui' })
  })
  it('同站的标签语义 → 嵌套子窗(子窗没有右栏可收养)', () => {
    expect(route(POP_PREVIEW, LOCAL, 'foreground-tab', true)).toEqual({ kind: 'child-window', root: 'preview' })
    expect(route(POP_UI, HTMLP, 'foreground-tab', true)).toEqual({ kind: 'child-window', root: 'ui' })
  })
  it('外链 → 系统浏览器', () => {
    expect(route(POP_PREVIEW, WEB, 'foreground-tab')).toEqual({ kind: 'external' })
    expect(route(POP_UI, WEB, 'foreground-tab')).toEqual({ kind: 'external' })
  })
  it('跨根的同站不认', () => {
    expect(route(POP_UI, FILE, 'new-window')).toEqual({ kind: 'deny' })
    expect(route(POP_PREVIEW, HTMLP, 'new-window')).toEqual({ kind: 'deny' })
  })
})

describe('routeWindowOpen · 内置浏览器', () => {
  it('http(s) 原地加载,别的拒', () => {
    expect(route(BROWSER, WEB, 'foreground-tab')).toEqual({ kind: 'load-in-place' })
    expect(route(BROWSER, WEB, 'new-window')).toEqual({ kind: 'load-in-place' })
    expect(route(BROWSER, LOCAL, 'foreground-tab')).toEqual({ kind: 'load-in-place' })
    expect(route(BROWSER, BLANK, 'foreground-tab')).toEqual({ kind: 'deny' })
    expect(route(BROWSER, FILE, 'foreground-tab')).toEqual({ kind: 'deny' })
    expect(route(BROWSER, MAIL, 'foreground-tab')).toEqual({ kind: 'deny' })
  })
})

describe('allowNavigation', () => {
  it.each<[SurfaceProfile, string, boolean]>([
    [BROWSER, WEB, true],
    [BROWSER, FILE, false],
    [BROWSER, JS, false],
    [PREVIEW, LOCAL, true],
    [PREVIEW, WEB, true],
    [PREVIEW, FILE, true],
    [PREVIEW, HTMLP, false],
    [PREVIEW, JS, false],
    [POP_PREVIEW, FILE, true],
    [POP_PREVIEW, HTMLP, false],
    [POP_PREVIEW, BLANK, true],
    [POP_UI, HTMLP, true],
    [POP_UI, FILE, false],
    [POP_UI, WEB, true],
    [POP_UI, JS, false],
    // 主界面不走这张表(它的规矩是同源才放,留在 index.ts)
    [UI, WEB, false]
  ])('%o → %s : %s', (p, url, ok) => {
    expect(allowNavigation(p, url)).toBe(ok)
  })
})

describe('登记表', () => {
  it('查不到就是主界面;子窗和内置浏览器不算主窗口里', () => {
    expect(profileOf(9001)).toEqual({ kind: 'ui' })
    expect(isInMainWindow(9001)).toBe(true)
    registerSurface(9001, { profile: PREVIEW })
    expect(isInMainWindow(9001)).toBe(true)
    registerSurface(9002, { profile: POP_PREVIEW })
    registerSurface(9003, { profile: BROWSER })
    expect(isInMainWindow(9002)).toBe(false)
    expect(isInMainWindow(9003)).toBe(false)
    unregisterSurface(9001)
    unregisterSurface(9002)
    unregisterSurface(9003)
    expect(profileOf(9002)).toEqual({ kind: 'ui' })
  })
})
