// @vitest-environment jsdom
//
// 左列的两件键盘事:
//   · ⌥M j e 的落点 —— 从前焦点停在列容器 `.editor__tree` 上,而行导航挂在里层的
//     `.editor__tree-files`,于是跳进来之后按 n 什么都不发生。现在落在行上(搜索档落搜索框)。
//   · 右键菜单 —— 从前打开后焦点还在树里,↑↓ 走的是背后那棵树,⏎ 打开的是文件而不是菜单项。
//
// 脚手架同 tree-inline-focus.test.tsx(monaco / xterm 用万能 Proxy 顶替)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, FsReadResult } from '../../../shared/fs'

const anything = (): unknown =>
  new Proxy(function noop() {} as unknown as object, {
    get: (_t, k) => (k === 'then' ? undefined : anything()),
    apply: () => anything(),
    construct: () => anything() as object
  })
vi.mock('../monaco', () => ({ default: anything(), monacoLangFor: () => 'plaintext' }))
vi.mock('./emacs-keys', () => ({ attachEmacsKeys: () => ({ dispose: () => {} }), emacsCommandFor: () => null }))
vi.mock('@xterm/xterm', () => ({ Terminal: anything() }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: anything() }))
// Git 档只量「焦点停在哪一列」,面板本身不参与 —— 顶掉它,免得把整套 git 接口都造一遍。
vi.mock('./git', async (orig) => ({ ...(await orig<typeof import('./git')>()), GitChangesPanel: () => null }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => {},
  removeEventListener: () => {}
})) as unknown as typeof window.matchMedia
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const textFile = (content: string): FsReadResult => ({
  content,
  mtime: 1,
  truncated: false,
  binary: false,
  bytes: content.length
})

/** 盘上的样子:目录 → 里面的条目。 */
const DISK: Record<string, FsEntry[]> = {
  '.': [
    { name: 'src', type: 'dir' },
    { name: 'a.ts', type: 'file', size: 5 },
    { name: 'b.md', type: 'file', size: 5 },
    { name: 'c.ts', type: 'file', size: 5 }
  ],
  src: [{ name: 'deep.ts', type: 'file', size: 5 }]
}

const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: {
    list: vi.fn(async (dir: string) => DISK[dir] ?? []),
    read: vi.fn(async (_rel: string): Promise<FsReadResult | null> => textFile('# hello')),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null),
    findFiles: vi.fn(async () => ['src/deep.ts', 'c.ts']),
    findDirs: vi.fn(async () => []),
    search: vi.fn(async () => ({ hits: [], truncated: false })),
    rename: vi.fn(async () => ({ ok: true })),
    copy: vi.fn(async () => ({ ok: true })),
    create: vi.fn(async () => ({ ok: true })),
    trash: vi.fn(async () => ({ ok: true })),
    reveal: vi.fn(),
    openInApp: vi.fn(),
    watch: vi.fn(),
    unwatch: vi.fn(),
    onChanged: vi.fn(() => () => undefined)
  },
  verify: {
    state: vi.fn(async () => ({ dir: null, exists: false })),
    findFiles: vi.fn(async () => []),
    list: vi.fn(async () => []),
    read: vi.fn(async () => null),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null)
  },
  git: {
    status: vi.fn(async () => ({ isRepo: false })),
    fileLog: vi.fn(async (_path: string) => ({
      commits: ['aaaaaaaa1', 'bbbbbbbb2'].map((hash) => ({ hash, subject: hash, author: '我', date: 0 })),
      hasMore: false
    })),
    onChanged: vi.fn(() => () => undefined)
  }
}
;(window as unknown as { api: unknown }).api = api

const { EditorPane } = await import('./index')
const { eventSignature, kbRef } = await import('../ui-shared')
const { configureCancelRouting } = await import('../cancel-stack')
const { bareKeyGlyph } = await import('../emacs/bare-keys')
const { startLayerReporting } = await import('../layer-report')
const { liveKeymap } = await import('../use-keymap')
const { defaultKeybindings } = await import('../../../shared/store')
const { clearMessage, currentMessage } = await import('../echo')
kbRef.current = defaultKeybindings('darwin')
// ⌃G 要 App 启动时配这一次才认(Esc 不用),这里替它配上。
configureCancelRouting({ signatureOf: () => kbRef.current.cancel, signatureFor: eventSignature, capturing: () => false })

type PaneProps = Parameters<typeof EditorPane>[0]

let host: HTMLDivElement
let root: Root
let cmdRef: PaneProps['cmdRef']
/** 顶替对话输入框:跳转之前焦点常常就在这儿。 */
let composer: HTMLTextAreaElement

const wait = (ms: number): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, ms))))

beforeEach(() => {
  localStorage.clear()
  host = document.createElement('div')
  composer = document.createElement('textarea')
  document.body.append(composer, host)
  root = createRoot(host)
  cmdRef = { current: null }
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.clearAllMocks()
  api.fs.list.mockImplementation(async (dir: string) => DISK[dir] ?? [])
})

async function mount(pending: PaneProps['pendingOpen']['current'] = null): Promise<void> {
  await act(async () => {
    root.render(
      <EditorPane
        active
        autoSave={false}
        projectId="p1"
        projectDir="/proj"
        cmdRef={cmdRef}
        pendingOpen={{ current: pending }}
      />
    )
  })
  await wait(40)
}

const rowOf = (rel: string): HTMLElement => {
  const el = host.querySelector<HTMLElement>(`.ftree__row[data-rel="${rel}"]`)
  if (!el) throw new Error(`树上没有 ${rel} 这一行`)
  return el
}
const focusedRel = (): string | undefined => (document.activeElement as HTMLElement).dataset.rel
const press = (key: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => void document.activeElement!.dispatchEvent(e))
  return e
}
const modeBtn = (label: string): HTMLElement =>
  [...host.querySelectorAll<HTMLElement>('.editor__treemode-btn')].find((b) => b.textContent?.includes(label))!

function jump(): void {
  composer.focus()
  act(() => cmdRef.current!.focusTree())
}
/** 落点是一帧帧重试等出来的(树要先列出来),所以这里也轮询着等,不拿固定的毫秒数去赌机器快慢。 */
async function landsOn(rel: string): Promise<void> {
  for (let i = 0; i < 100 && focusedRel() !== rel; i++) await wait(20)
  expect(focusedRel()).toBe(rel)
}

describe('⌥M j e 落在哪儿', () => {
  it('★ 落在打开着的那个文件那一行;接着按 n 就到下一行', async () => {
    localStorage.setItem('selena.ed.p1.file', 'a.ts')
    await mount()
    jump()
    await landsOn('a.ts')
    press('n')
    expect(focusedRel()).toBe('b.md')
  })

  it('⌃U N 走 N 行;⌃U N ⌃V 也是 N 行,不是 N 屏', async () => {
    await mount()
    jump()
    await landsOn('src')
    const C_U = (n: string): void => {
      press('u', { code: 'KeyU', ctrlKey: true })
      press(n, { code: `Digit${n}` })
    }
    C_U('2')
    press('n')
    expect(focusedRel()).toBe('b.md')
    C_U('2')
    press('p', { code: 'KeyP', ctrlKey: true })
    expect(focusedRel()).toBe('src')
    C_U('2')
    press('v', { code: 'KeyV', ctrlKey: true })
    expect(focusedRel(), '整屏的话是 c.ts').toBe('b.md')
    press('v', { code: 'KeyV', altKey: true })
    expect(focusedRel(), '参数用掉了,这一记是整屏').toBe('src')
  })

  it('没有打开的文件就落第一行,n 照样走得动', async () => {
    await mount()
    jump()
    await landsOn('src')
    press('n')
    expect(focusedRel()).toBe('a.ts')
  })

  it('★ 面板还没挂载时的那一下:等树列出来,落在恢复的那个文件上(md 预览自己也会抢一次焦点)', async () => {
    localStorage.setItem('selena.ed.p1.file', 'b.md')
    composer.focus()
    await mount({ focusTree: true })
    await landsOn('b.md')
    expect(host.querySelector('.editor__doc'), '前提:上次那个文件照旧恢复了').toBeTruthy()
    await wait(100)
    expect(focusedRel(), '落稳了,没再被正文抢走').toBe('b.md')
  })

  it('打开的文件在折着的目录里:等它一层层摊开,不先跳到第一行', async () => {
    localStorage.setItem('selena.ed.p1.file', 'src/deep.ts')
    // 里层比根层晚到(真盘上每一层是单独一次 fs.list)—— 都在同一拍到的话量不出"先跳没跳"。
    const deep = new Promise<void>((r) => setTimeout(r, 200))
    api.fs.list.mockImplementation(async (dir: string) => {
      if (dir !== '.') await deep
      return DISK[dir] ?? []
    })
    composer.focus()
    await mount({ focusTree: true })
    expect(host.querySelector('.ftree__row'), '前提:根层已经列出来了').toBeTruthy()
    expect(document.activeElement, '等的时候先停在列上').toBe(host.querySelector('.editor__tree'))
    await landsOn('src/deep.ts')
  })

  it('上次那个文件已经没了:等一会儿就落第一行,不干等', async () => {
    localStorage.setItem('selena.ed.p1.file', 'gone.ts')
    api.fs.read.mockResolvedValueOnce(null)
    await mount({ focusTree: true })
    await landsOn('src')
  })

  it('树收着就展开', async () => {
    localStorage.setItem('selena.editorTreeCollapsed', '1')
    await mount()
    expect(host.querySelector('.ftree__row')).toBeNull()
    jump()
    expect(host.querySelector('.editor__tree--collapsed')).toBeNull()
    await landsOn('src')
  })

  it('搜索档落搜索框;Git 档落那一列', async () => {
    await mount()
    act(() => modeBtn('搜索').click())
    jump()
    await wait(60)
    expect((document.activeElement as HTMLElement).matches('.search .search__input')).toBe(true)
    act(() => modeBtn('Git').click())
    jump()
    await wait(60)
    expect(document.activeElement).toBe(host.querySelector('.editor__tree'))
  })

  it('等的时候人自己点回了输入框,就不再抢', async () => {
    localStorage.setItem('selena.ed.p1.file', 'gone.ts')
    api.fs.read.mockResolvedValueOnce(null)
    await mount({ focusTree: true })
    composer.focus()
    await wait(1000)
    expect(document.activeElement).toBe(composer)
  })

  it('等的时候人已经跳去别的面板了(那儿不是输入框),树列出来也不拽回来', async () => {
    let arrive = (): void => {}
    const slow = new Promise<void>((r) => (arrive = r))
    api.fs.list.mockImplementation(async (dir: string) => {
      await slow
      return DISK[dir] ?? []
    })
    await mount({ focusTree: true })
    expect(document.activeElement, '前提:还在等,停在列上').toBe(host.querySelector('.editor__tree'))
    const chat = document.createElement('div')
    chat.tabIndex = -1
    document.body.append(chat)
    chat.focus()
    await wait(60)
    arrive()
    await wait(1000)
    expect(host.querySelector('.ftree__row'), '前提:树列出来了').toBeTruthy()
    expect(document.activeElement).toBe(chat)
  })
})

const treeColumn = (): HTMLElement => host.querySelector<HTMLElement>('.editor__tree')!
const filterInput = (): HTMLInputElement => host.querySelector<HTMLInputElement>('.ftree__filter-input')!
function setFilterValue(q: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filterInput(), q)
  filterInput().dispatchEvent(new Event('input', { bubbles: true }))
}
/** 光标在过滤框里、已经敲了这个词。`settle` = 等它出结果(120ms 防抖 + 一次 IPC)。 */
async function typeFilter(q: string, settle = true): Promise<void> {
  act(() => filterInput().focus())
  act(() => setFilterValue(q))
  if (settle) await wait(400)
}

describe('过滤态那棵树也走得动', () => {
  it('↓ 从过滤框进结果,n 接着走;⏎ 在文件夹上折起的是眼前这一层', async () => {
    await mount()
    await typeFilter('ts')
    press('ArrowDown')
    expect(focusedRel()).toBe('src')
    press('n')
    expect(focusedRel()).toBe('src/deep.ts')
    press('p')
    press('Enter')
    expect(host.querySelector('.ftree__row[data-rel="src/deep.ts"]')).toBeNull()
    press('ArrowRight')
    expect(host.querySelector('.ftree__row[data-rel="src/deep.ts"]')).toBeTruthy()
  })
})

describe('过滤框:进得去、下得来', () => {
  it('★ / 与 ⌃S 都进框,词全选好(接着打就是换一个)', async () => {
    await mount()
    await typeFilter('ts')
    act(() => rowOf('c.ts').focus())
    expect(press('/').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(filterInput())
    expect([filterInput().selectionStart, filterInput().selectionEnd]).toEqual([0, 2])
    act(() => rowOf('c.ts').focus())
    expect(press('s', { ctrlKey: true, code: 'KeyS' }).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(filterInput())
  })

  it('↓ / ⌃N 到第一条 —— 打开着的文件在结果中间也一样', async () => {
    localStorage.setItem('selena.ed.p1.file', 'c.ts')
    await mount()
    await typeFilter('ts')
    press('ArrowDown')
    expect(focusedRel()).toBe('src')
    act(() => filterInput().focus())
    press('n', { ctrlKey: true, code: 'KeyN' })
    expect(focusedRel()).toBe('src')
  })

  it('⏎ 打开第一个文件(不是第一行那个目录),焦点落到它那一行', async () => {
    await mount()
    await typeFilter('ts')
    press('Enter')
    await wait(20)
    expect(api.fs.read).toHaveBeenLastCalledWith('src/deep.ts', 'p1')
    expect(focusedRel()).toBe('src/deep.ts')
  })

  it('★ 敲完马上按 ⏎:等结果出来再开,不拿上一批结果凑数', async () => {
    await mount()
    await typeFilter('deep', false)
    press('Enter')
    expect(api.fs.read).not.toHaveBeenCalled()
    await wait(400)
    expect(api.fs.read).toHaveBeenLastCalledWith('src/deep.ts', 'p1')
  })

  it('字刚落下、面板还没来得及重画就按 ⏎:也不拿上一批结果凑数', async () => {
    await mount()
    await typeFilter('c.ts')
    act(() => {
      setFilterValue('deep')
      // 主线程正忙时,这一记会赶在「过滤中」那次重画前面进来。
      filterInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(api.fs.read, '开了上一个词的第一个').not.toHaveBeenCalled()
    await wait(400)
    expect(api.fs.read).toHaveBeenLastCalledWith('src/deep.ts', 'p1')
  })

  it('★ 上一批结果里折起过文件夹,换个词按 ⏎ 照样开得到里面的文件', async () => {
    await mount()
    await typeFilter('ts')
    act(() => rowOf('src').click())
    await typeFilter('deep', false)
    press('Enter')
    await wait(400)
    expect(api.fs.read).toHaveBeenLastCalledWith('src/deep.ts', 'p1')
    expect(focusedRel()).toBe('src/deep.ts')
  })

  it('等结果的时候又接着打字、或者把词清了,就不再开', async () => {
    await mount()
    await typeFilter('deep', false)
    press('Enter')
    await typeFilter('ts')
    expect(api.fs.read, '拿新词的第一个凑了数').not.toHaveBeenCalled()
    await typeFilter('deep', false)
    press('Enter')
    clearMessage()
    act(() => host.querySelector<HTMLElement>('.ftree__filter-clear')!.click())
    await wait(400)
    expect(api.fs.read).not.toHaveBeenCalled()
    expect(currentMessage(), '词都没了还说「没有匹配」').toBe('')
  })

  it('目录全折着时 ⏎ 只走到第一行', async () => {
    await mount()
    api.fs.findFiles.mockResolvedValueOnce(['src/deep.ts'])
    await typeFilter('deep')
    act(() => rowOf('src').click())
    act(() => filterInput().focus())
    press('Enter')
    expect(focusedRel()).toBe('src')
    expect(rowOf('src').getAttribute('aria-expanded'), '顺手把目录展开了').toBe('false')
    expect(api.fs.read).not.toHaveBeenCalled()
  })

  it('等结果的时候人走开了,就不再开', async () => {
    await mount()
    await typeFilter('deep', false)
    press('Enter')
    act(() => composer.focus())
    await wait(400)
    expect(api.fs.read).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(composer)
  })

  it('★ Esc 回到进来之前那一行,搜索词留着', async () => {
    await mount()
    act(() => rowOf('c.ts').focus())
    press('/')
    await typeFilter('ts')
    press('Escape')
    expect(focusedRel()).toBe('c.ts')
    expect(filterInput().value).toBe('ts')
    press('p')
    expect(focusedRel()).toBe('src/deep.ts')
  })

  it('鼠标点进框再按 Esc:回的是点之前那一行,不是上回按 / 时的那一行', async () => {
    await mount()
    act(() => rowOf('c.ts').focus())
    press('/')
    press('Escape')
    expect(focusedRel()).toBe('c.ts')
    act(() => rowOf('a.ts').focus())
    act(() => filterInput().focus()) // 鼠标点进去就是这一下
    press('Escape')
    expect(focusedRel()).toBe('a.ts')
  })

  it('一个都没匹配上:↓ / ⏎ / Esc 都说一声', async () => {
    await mount()
    await typeFilter('zzz')
    for (const key of ['ArrowDown', 'Enter', 'Escape']) {
      clearMessage()
      press(key)
      expect(currentMessage(), key).toContain('没有匹配的文件')
    }
  })

  it('组字中的 ⏎ / Esc / ↓ 归输入法', async () => {
    await mount()
    await typeFilter('ts')
    for (const key of ['Enter', 'Escape', 'ArrowDown']) press(key, { isComposing: true })
    expect(document.activeElement).toBe(filterInput())
    expect(api.fs.read).not.toHaveBeenCalled()
  })

  it('× 清掉词,光标回到框里', async () => {
    await mount()
    await typeFilter('ts')
    act(() => host.querySelector<HTMLElement>('.ftree__filter-clear')!.click())
    expect(filterInput().value).toBe('')
    expect(document.activeElement).toBe(filterInput())
  })
})

describe('照 treemacs / dired 的单键', () => {
  const withDeep = async (): Promise<void> => {
    localStorage.setItem('selena.ed.p1.expanded', JSON.stringify(['src']))
    await mount()
  }

  it('★ ^ / u / ← 从文件跳到它所在的目录那一行;已经在最上层就说一声', async () => {
    await withDeep()
    for (const key of ['^', 'u', 'ArrowLeft']) {
      act(() => rowOf('src/deep.ts').focus())
      expect(press(key, { shiftKey: key === '^' }).defaultPrevented, key).toBe(true)
      expect(focusedRel(), key).toBe('src')
    }
    clearMessage()
    press('u')
    expect(focusedRel()).toBe('src')
    expect(currentMessage()).toContain('最上面一层')
  })

  it('← 在展开着的目录上仍是收起,再按才往上走', async () => {
    await withDeep()
    act(() => rowOf('src').focus())
    press('ArrowLeft')
    expect(rowOf('src').getAttribute('aria-expanded')).toBe('false')
  })

  it('★ TAB 开合目录,焦点不出树;在文件上是预览', async () => {
    await mount()
    act(() => rowOf('src').focus())
    expect(press('Tab').defaultPrevented).toBe(true)
    await wait(20)
    expect(rowOf('src/deep.ts')).toBeTruthy()
    press('Tab')
    expect(rowOf('src').getAttribute('aria-expanded')).toBe('false')
    act(() => rowOf('b.md').focus())
    press('Tab')
    await wait(40)
    expect(host.querySelector('.editor__doc')).toBeTruthy()
    expect(focusedRel()).toBe('b.md')
  })

  it('框里的 TAB 不抢', async () => {
    await mount()
    act(() => filterInput().focus())
    expect(press('Tab').defaultPrevented).toBe(false)
  })

  it('★ ⇧TAB 全部折起,焦点落到最外层那个目录上,而且记得住', async () => {
    await withDeep()
    act(() => rowOf('src/deep.ts').focus())
    expect(press('Tab', { shiftKey: true }).defaultPrevented).toBe(true)
    await wait(20)
    expect(host.querySelector('.ftree__row[data-rel="src/deep.ts"]')).toBeNull()
    expect(focusedRel()).toBe('src')
    expect(localStorage.getItem('selena.ed.p1.expanded')).toBe('[]')
    clearMessage()
    press('Tab', { shiftKey: true })
    expect(currentMessage()).toContain('没有展开着的')
  })

  it('过滤结果里 ⇧TAB 折的是这一份,不动项目树记着的展开', async () => {
    await withDeep()
    await typeFilter('ts')
    act(() => rowOf('src/deep.ts').focus())
    press('Tab', { shiftKey: true })
    expect(host.querySelector('.ftree__row[data-rel="src/deep.ts"]')).toBeNull()
    expect(focusedRel()).toBe('src')
    expect(localStorage.getItem('selena.ed.p1.expanded')).toBe('["src"]')
  })

  it('★ 空格预览:md 也不把焦点抢走,接着 n 往下看;再按 ⏎ 才进正文', async () => {
    await mount()
    act(() => rowOf('b.md').focus())
    expect(press(' ').defaultPrevented).toBe(true)
    await wait(40)
    expect(host.querySelector('.editor__doc'), '前提:真的预览出来了').toBeTruthy()
    expect(focusedRel()).toBe('b.md')
    press('Enter')
    await wait(40)
    expect(document.activeElement).toBe(host.querySelector('.editor__doc'))
  })

  it('★ 看过别的(或者又看了一眼同一份)之后回来按 ⏎,照样进正文', async () => {
    api.fs.list.mockImplementation(async (dir: string) =>
      dir === '.' ? [...DISK['.'], { name: 'd.md', type: 'file', size: 5 } as FsEntry] : (DISK[dir] ?? [])
    )
    await mount()
    const on = async (rel: string, key: string): Promise<void> => {
      act(() => rowOf(rel).focus())
      press(key)
      await wait(40)
    }
    for (const seen of ['d.md', 'b.md']) {
      await on('b.md', 'Enter')
      await on(seen, ' ')
      expect(focusedRel(), '前提:预览没抢焦点').toBe(seen)
      await on('b.md', 'Enter')
      expect(document.activeElement, `看过 ${seen} 之后`).toBe(host.querySelector('.editor__doc'))
    }
  })

  it('空格在目录上:说一声,不是没反应', async () => {
    await mount()
    act(() => rowOf('src').focus())
    press(' ')
    expect(currentMessage()).toContain('文件夹')
    expect(rowOf('src').getAttribute('aria-expanded')).toBe('false')
  })

  it('★ + 新建文件夹:目录上建在里面,过滤着也长得出来', async () => {
    await withDeep()
    await typeFilter('ts')
    act(() => rowOf('src').focus())
    press('+', { shiftKey: true })
    await wait(20)
    const box = document.activeElement as HTMLInputElement
    expect(box.matches('.ftree__edit')).toBe(true)
    box.value = 'lib'
    press('Enter')
    await wait(20)
    expect(api.fs.create).toHaveBeenCalledWith('src/lib', true, 'p1')
  })

  it('★ 最外层的行上按 + 又 Esc:焦点回到那一行,n 照样走', async () => {
    await mount()
    act(() => rowOf('a.ts').focus())
    press('+', { shiftKey: true })
    await wait(20)
    expect((document.activeElement as HTMLElement).matches('.ftree__edit'), '前提:框出来了').toBe(true)
    press('Escape')
    await wait(60)
    expect(focusedRel()).toBe('a.ts')
    press('n')
    expect(focusedRel()).toBe('b.md')
  })

  it('★ w 复制完整路径,紧接着再按一次换成相对路径;中间按过别的就重新数', async () => {
    await withDeep()
    act(() => rowOf('src/deep.ts').focus())
    press('w')
    expect(api.clipboard.writeText).toHaveBeenLastCalledWith('/proj/src/deep.ts')
    expect(currentMessage()).toContain('/proj/src/deep.ts')
    press('w')
    expect(api.clipboard.writeText).toHaveBeenLastCalledWith('src/deep.ts')
    expect(currentMessage()).toContain('src/deep.ts')
    press('w')
    press('p')
    press('n')
    press('w')
    expect(api.clipboard.writeText).toHaveBeenLastCalledWith('/proj/src/deep.ts')
  })

  it('R 和 r 一样是改名', async () => {
    await mount()
    act(() => rowOf('a.ts').focus())
    press('R', { shiftKey: true })
    await wait(20)
    expect((document.activeElement as HTMLElement).matches('.ftree__edit')).toBe(true)
  })

  it('改名框里的 ⌃S 不进过滤框 —— 那会把打到一半的名字提交掉', async () => {
    await mount()
    act(() => rowOf('a.ts').focus())
    press('R', { shiftKey: true })
    await wait(20)
    ;(document.activeElement as HTMLInputElement).value = '半截'
    press('s', { ctrlKey: true, code: 'KeyS' })
    await wait(40)
    expect((document.activeElement as HTMLElement).matches('.ftree__edit')).toBe(true)
    expect(api.fs.rename).not.toHaveBeenCalled()
  })

  it('★ q 只把焦点还给来处,树还在', async () => {
    await mount()
    const from = document.createElement('div')
    from.dataset.focusRegion = 'chat'
    from.tabIndex = -1
    document.body.append(from)
    act(() => from.focus())
    act(() => rowOf('a.ts').focus())
    expect(press('q').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(from)
    expect(rowOf('a.ts')).toBeTruthy()
  })

  it('★ ⌥M j e 跳进来(树还没列出来,焦点先停在整列上)之后按 q,回的是输入框', async () => {
    composer.className = 'chat__input'
    composer.dataset.active = 'true'
    await mount({ focusTree: true })
    await landsOn('src')
    act(() => treeColumn().focus()) // 点树的空白处也会让整列拿到焦点
    act(() => rowOf('a.ts').focus())
    press('q')
    expect(document.activeElement).toBe(composer)
  })
})

describe('文件树的右键菜单', () => {
  const menu = (): HTMLElement | null => document.querySelector<HTMLElement>('.gitmenu')
  const focusedItem = (): string | null | undefined =>
    document.activeElement?.closest('[role="menuitem"]')?.textContent
  const openAt = async (rel: string): Promise<void> => {
    act(() => {
      rowOf(rel).focus() // 真鼠标按下右键时,浏览器会先把焦点给这一行
      rowOf(rel).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }))
    })
    await wait(0)
  }

  it('★ 打开就进第一项;↓ / ⌃N / n 往下、↑ / ⌃P / p 往上,背后的树不动', async () => {
    await mount()
    await openAt('a.ts')
    expect(menu()!.getAttribute('role')).toBe('menu')
    expect(focusedItem()).toBe('新建文件…')
    press('ArrowDown')
    expect(focusedItem()).toBe('新建文件夹…')
    press('n', { ctrlKey: true })
    expect(focusedItem()).toBe('剪切')
    press('n')
    expect(focusedItem()).toBe('复制')
    press('n') // 「粘贴」此刻是灰的,跳过
    expect(focusedItem()).toBe('复制副本')
    press('p')
    press('p', { ctrlKey: true })
    press('ArrowUp')
    expect(focusedItem()).toBe('新建文件夹…')
  })

  it.each([
    ['Esc', 'Escape', {}],
    ['⌃G', 'g', { ctrlKey: true, code: 'KeyG' }],
    ['q', 'q', {}]
  ])('★ %s 关掉菜单,焦点回到那一行', async (_n, key, init) => {
    await mount()
    await openAt('a.ts')
    press(key, init)
    await wait(40)
    expect(menu()).toBeNull()
    expect(focusedRel()).toBe('a.ts')
    press('n')
    expect(focusedRel()).toBe('b.md')
  })

  it('点别处关掉:焦点跟着人走,不拽回树里', async () => {
    await mount()
    await openAt('a.ts')
    act(() => {
      composer.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      composer.focus()
    })
    await wait(40)
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(composer)
  })

  it('选一条不挪焦点的(复制路径):做完焦点回到那一行', async () => {
    await mount()
    await openAt('a.ts')
    const item = [...menu()!.querySelectorAll('button')].find((b) => b.textContent === '复制相对路径')!
    item.focus()
    act(() => item.click()) // 真浏览器里 ⏎ 在聚焦的按钮上就是这一下
    await wait(40)
    expect(api.clipboard.writeText).toHaveBeenCalledWith('a.ts')
    expect(focusedRel()).toBe('a.ts')
  })

  it('重命名:焦点留在改名框里(抢回来会当场把名字提交掉)', async () => {
    await mount()
    await openAt('a.ts')
    act(() => [...menu()!.querySelectorAll('button')].find((b) => b.textContent === '重命名…')!.click())
    await wait(40)
    expect((document.activeElement as HTMLElement).matches('.ftree__edit')).toBe(true)
    expect(api.fs.rename).not.toHaveBeenCalled()
  })

  it('从菜单新建又 Esc:焦点回到打开菜单的那一行(最外层的文件也一样)', async () => {
    await mount()
    await openAt('a.ts')
    act(() => [...menu()!.querySelectorAll('button')].find((b) => b.textContent === '新建文件…')!.click())
    await wait(40)
    expect((document.activeElement as HTMLElement).matches('.ftree__edit'), '前提:框出来了').toBe(true)
    press('Escape')
    await wait(60)
    expect(focusedRel()).toBe('a.ts')
  })

  it('改名框里组字时的 ⏎ 是上屏,不提交名字;上完屏再按才提交', async () => {
    await mount()
    await openAt('a.ts')
    act(() => [...menu()!.querySelectorAll('button')].find((b) => b.textContent === '重命名…')!.click())
    await wait(40)
    ;(document.activeElement as HTMLInputElement).value = '半截pinyin.ts'
    press('Enter', { isComposing: true })
    await wait(40)
    expect(api.fs.rename).not.toHaveBeenCalled()
    press('Enter')
    await wait(40)
    expect(api.fs.rename).toHaveBeenCalledTimes(1)
  })

  it('删除两步都在同一颗上:第一下之后焦点不动,第二下真删,焦点落到邻居', async () => {
    await mount()
    await openAt('a.ts')
    const del = [...menu()!.querySelectorAll('button')].find((b) => b.textContent === '删除')!
    del.focus()
    act(() => del.click())
    expect(focusedItem()).toContain('确认删除')
    act(() => (document.activeElement as HTMLElement).click())
    await wait(40)
    expect(api.fs.trash).toHaveBeenCalledWith('a.ts', 'p1')
    expect(focusedRel()).toBe('b.md')
  })

  it('全部折起:原来那一行跟着没了,焦点落到它最外层的目录上', async () => {
    localStorage.setItem('selena.ed.p1.expanded', JSON.stringify(['src']))
    await mount()
    await openAt('src/deep.ts')
    act(() => [...menu()!.querySelectorAll('button')].find((b) => b.textContent === '全部折起')!.click())
    await wait(40)
    expect(focusedRel()).toBe('src')
  })

  it('★ ⇧F10 在光标行上打开,位置就是那一行', async () => {
    await mount()
    const row = rowOf('b.md')
    row.getBoundingClientRect = () => ({ left: 30, right: 200, top: 100, bottom: 122, width: 170, height: 22 }) as DOMRect
    row.focus()
    expect(press('F10', { shiftKey: true }).defaultPrevented).toBe(true)
    await wait(0)
    expect(menu()!.querySelector('.gitmenu__head')!.textContent).toBe('b.md')
    expect(menu()!.style.left).toBe('30px')
    expect(menu()!.style.top).toBe('122px')
    expect(focusedItem()).toBe('新建文件…')
  })

  it('不按 ⇧ 的 F10 不归它;`?` 那块面板列得出 ⇧F10', async () => {
    const stop = startLayerReporting(vi.fn())
    await mount()
    rowOf('b.md').focus()
    expect(press('F10').defaultPrevented).toBe(false)
    expect(menu()).toBeNull()
    expect(liveKeymap()!.rows.map(bareKeyGlyph)).toContain('⇧F10')
    stop()
  })

  it('过滤框里按 ⇧F10 不抢(那是输入框自己的菜单)', async () => {
    await mount()
    host.querySelector<HTMLElement>('.ftree__filter-input')!.focus()
    expect(press('F10', { shiftKey: true }).defaultPrevented).toBe(false)
    expect(menu()).toBeNull()
  })
})

// 右侧单独打开的文件标签也算「当前文件」,所以是哪个文件由 App 给。
describe('App 那边叫过来的几件', () => {
  it('★ 定位:给哪个文件就落到哪一行,父目录自己摊开;左列收着也会放出来', async () => {
    localStorage.setItem('selena.ed.p1.file', 'a.ts')
    await mount()
    act(() => cmdRef.current!.collapseTree())
    expect(host.querySelector('[data-focus-region="filetree"]')).toBeNull()
    // 已经收着,再收一次不能变成展开。
    act(() => cmdRef.current!.collapseTree())
    expect(host.querySelector('[data-focus-region="filetree"]')).toBeNull()
    composer.focus()
    act(() => cmdRef.current!.revealFile('src/deep.ts'))
    await landsOn('src/deep.ts')
  })

  it('面板还没挂载时先记着:挂上之后打开它,再定位', async () => {
    composer.focus()
    await mount({ path: 'src/deep.ts', then: 'reveal' })
    await landsOn('src/deep.ts')
    expect(cmdRef.current!.doc()?.path).toBe('src/deep.ts')
  })

  it('开着的那份:没开文件是 null;开了给路径和正文', async () => {
    await mount()
    expect(cmdRef.current!.doc()).toBeNull()
    await act(async () => cmdRef.current!.openFile('b.md'))
    await wait(40)
    expect(cmdRef.current!.doc()).toMatchObject({ path: 'b.md', text: '# hello', dirty: false, root: null })
  })

  it('★ 提交历史:焦点落到最近那次提交上;不是 git 项目就说一句', async () => {
    await mount()
    act(() => cmdRef.current!.fileHistory('a.ts'))
    await wait(40)
    expect(currentMessage()).toContain('没有用 git')
    clearMessage()
    api.git.status.mockResolvedValue({ isRepo: true })
    composer.focus()
    act(() => cmdRef.current!.fileHistory('a.ts'))
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('aaaaaaaa aaaaaaaa1'))
    expect(api.git.fileLog.mock.calls.at(-1)?.[0]).toBe('a.ts')
    api.git.status.mockResolvedValue({ isRepo: false })
  })
})
