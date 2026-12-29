// @vitest-environment jsdom
//
// 预览配色(editor/preview-theme.tsx):设置里的默认档 + 单个文件在工具栏上钉的覆盖档。
//
// 用户定下的两条就是这份测试的主线:**默认使用设置中配置的,可以手动触发切换**;切换**只对当前
// 这个文件**。所以每条"钉了一档"的用例都同时看一份**没钉过的**文件 —— 只看被钉的那份,一个把
// 覆盖写成全局的实现也是绿的(那正是这个功能要和设置页区分开的地方)。
//
// 上半组是覆盖表本身(纯函数 + localStorage),下半组是它和 FilePreviewPane 的接线:按钮在不在、
// 菜单点了之后容器上的 `data-md-theme` / `data-preview-theme` 变没变 —— CSS 认的就是这两个属性,
// 属性对了,styles.css 那几段才有东西可匹配(颜色本身由真 Electron 那支探针量)。
//
// 脚手架同 file-preview-pane.test.tsx:jsdom、不引 @testing-library、monaco 用万能 Proxy 顶替。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsReadResult } from '../../../shared/fs'
// 键名借真身,不手抄(同 external-files.test.tsx 那条理由)。
import { editorPreviewThemeKey } from '../editor-local-keys'
// 被测模块必须**动态** import:它经 glyphs → ui-shared 在模块顶层就读 `window.api.platform`,
// 桥得先立好(同 file-preview-pane.test.tsx 文件头那句)。
type M = typeof import('./preview-theme')
let OVERRIDE_CAP: M['OVERRIDE_CAP']
let setPreviewThemeDefaults: M['setPreviewThemeDefaults']
let setPreviewThemeOverride: M['setPreviewThemeOverride']

const anything = (): unknown =>
  new Proxy(function noop() {} as unknown as object, {
    get: (_t, k) => (k === 'then' ? undefined : anything()),
    apply: () => anything(),
    construct: () => anything() as object
  })
vi.mock('../monaco', () => ({ default: anything(), monacoLangFor: () => 'plaintext' }))
vi.mock('./emacs-keys', () => ({ attachEmacsKeys: () => ({ dispose: () => {} }) }))
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const textFile = (content: string): FsReadResult => ({ content, mtime: 1, truncated: false, binary: false, bytes: content.length })
const api = {
  platform: 'darwin',
  clipboard: { writeText: () => {} },
  fs: {
    read: async () => textFile('# 标题\n\n正文'),
    readImage: async () => null,
    previewUrl: async () => 'selena-preview://f/x',
    onChanged: () => () => {}
  }
}

const stored = (projectId = 'p1'): Record<string, string> =>
  JSON.parse(localStorage.getItem(editorPreviewThemeKey(projectId)) ?? '{}') as Record<string, string>

beforeEach(async () => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  const m = await import('./preview-theme')
  ;({ OVERRIDE_CAP, setPreviewThemeDefaults, setPreviewThemeOverride } = m)
  localStorage.clear()
  m._resetPreviewThemeForTest()
})

describe('覆盖表', () => {
  it('钉一档落进这个项目那把键;撤掉覆盖后整把键删掉,不留空对象', () => {
    setPreviewThemeOverride('p1', 'a.md', 'light')
    expect(stored()).toEqual({ 'a.md': 'light' })
    setPreviewThemeOverride('p1', 'a.md', null)
    expect(localStorage.getItem(editorPreviewThemeKey('p1'))).toBeNull()
  })

  it('两个项目各一把键,同名文件互不串', () => {
    setPreviewThemeOverride('p1', 'README.md', 'dark')
    setPreviewThemeOverride('p2', 'README.md', 'light')
    expect(stored('p1')).toEqual({ 'README.md': 'dark' })
    expect(stored('p2')).toEqual({ 'README.md': 'light' })
  })

  it('满上限丢最久没动过的那条;改过一次的会挪到末尾、不被丢', () => {
    for (let i = 0; i < OVERRIDE_CAP; i++) setPreviewThemeOverride('p1', `f${i}.md`, 'light')
    // 动一下最老的那条 ⇒ 它挪到末尾,下一条新增挤掉的应该是 f1 而不是 f0。
    setPreviewThemeOverride('p1', 'f0.md', 'dark')
    setPreviewThemeOverride('p1', 'new.md', 'light')
    const keys = Object.keys(stored())
    expect(keys).toHaveLength(OVERRIDE_CAP)
    expect(keys).toContain('f0.md')
    expect(keys).not.toContain('f1.md')
    expect(keys.at(-1)).toBe('new.md')
  })
})

// ── 接线:FilePreviewPane ─────────────────────────────────────────────────────────

let host: HTMLDivElement
let root: Root
let Pane: typeof import('./monaco-views').FilePreviewPane

async function mount(path: string): Promise<void> {
  await act(async () => {
    root.render(<Pane projectId="p1" path={path} onOpenInEditor={() => {}} autoSave={false} />)
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const themeBtn = (): HTMLButtonElement | null =>
  host.querySelector<HTMLButtonElement>('.editor__bar button[aria-haspopup="menu"][aria-label^="预览配色"]')
const mdTheme = (): string | null => host.querySelector('.editor__mdzoom')?.getAttribute('data-md-theme') ?? null
const htmlTheme = (): string | null => host.querySelector('.editor__htmlzoom')?.getAttribute('data-preview-theme') ?? null

/** 点开菜单,选名字是 `name` 的那一项。菜单 portal 到 body,不在 host 里。 */
async function pick(name: string): Promise<void> {
  await act(async () => themeBtn()!.click())
  const opt = [...document.querySelectorAll<HTMLButtonElement>('.prevtheme__opt')].find(
    (b) => b.querySelector('.picker__opt-name')?.textContent === name
  )
  if (!opt) throw new Error(`菜单里没有「${name}」`)
  await act(async () => opt.click())
}

describe('FilePreviewPane 上的「预览配色」', () => {
  beforeEach(async () => {
    Pane = (await import('./monaco-views')).FilePreviewPane
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('md:默认跟设置走;设置改了,没钉过的文件同一帧跟上', async () => {
    await mount('a.md')
    expect(themeBtn()).not.toBeNull()
    expect(mdTheme()).toBe('skin')
    await act(async () => setPreviewThemeDefaults({ html: 'auto', md: 'light' }))
    expect(mdTheme()).toBe('light')
    // 没钉过 ⇒ 按钮不是 is-active(is-active = "这份和设置不一样")。
    expect(themeBtn()!.classList.contains('is-active')).toBe(false)
  })

  it('md:工具栏上钉一档只改这个文件 —— 另一份没钉过的照旧跟设置', async () => {
    await mount('a.md')
    await pick('深色')
    expect(mdTheme()).toBe('dark')
    expect(themeBtn()!.classList.contains('is-active')).toBe(true)
    expect(stored()).toEqual({ 'a.md': 'dark' })

    await mount('b.md')
    expect(mdTheme()).toBe('skin')
    expect(themeBtn()!.classList.contains('is-active')).toBe(false)

    // 回到 a.md:钉的那档还在(持久化,不是组件 state)。
    await mount('a.md')
    expect(mdTheme()).toBe('dark')
  })

  it('md:钉过的文件不吃设置的变化;选「跟随设置」后才重新跟上', async () => {
    await mount('a.md')
    await pick('浅色纸面')
    await act(async () => setPreviewThemeDefaults({ html: 'auto', md: 'dark' }))
    expect(mdTheme()).toBe('light')
    await pick('跟随设置')
    expect(mdTheme()).toBe('dark')
    expect(localStorage.getItem(editorPreviewThemeKey('p1'))).toBeNull()
  })

  it('html:五档里有「原生」,钉上后落到 .editor__htmlzoom 的 data-preview-theme', async () => {
    await mount('page.html')
    expect(htmlTheme()).toBe('auto')
    await pick('原生')
    expect(htmlTheme()).toBe('native')
    // 同一张覆盖表,换一份 html 不受影响。
    await mount('other.html')
    expect(htmlTheme()).toBe('auto')
  })

  it('表里存着认不出的值(比如 html 才有的「原生」落在一份 .md 上)当没钉,退回默认档', async () => {
    // light/dark/skin 两类都合法,造不出"认不出";'native' 只属于 html —— 一份 .md 改名自 .html
    // 时同一把路径键就会读到它。
    setPreviewThemeOverride('p1', 'a.md', 'native')
    await mount('a.md')
    expect(mdTheme()).toBe('skin')
    expect(themeBtn()!.classList.contains('is-active')).toBe(false)
  })

  it('源码视图下不画这颗按钮(没有"预览"可配)', async () => {
    await mount('a.md')
    expect(themeBtn()).not.toBeNull()
    const toggle = host.querySelector<HTMLButtonElement>('button[title="渲染出来的样子 / 文件本身的源码"]')!
    await act(async () => toggle.click())
    expect(themeBtn()).toBeNull()
  })
})
