// @vitest-environment jsdom
//
// **文件树的行内态不许把焦点丢在 body 上。**
//
// 和会话列表那条(history-inline-focus.test.tsx)是同一个洞的另一半,2026-09-25 顺着那条
// 排查出来的。形状略有不同,后果一模一样:
//   · 会话列表是**开**的那一拍就掉(整行 `<button>` 被换走);
//   · 文件树是**关**的那一拍才掉 —— 改名时行 `<div>` 还在,只有里面的 `<span>` 换成
//     `<input>`,焦点顺着 autoFocus 进了 input;而收尾时 input 被卸载、`setTreeKey(k+1)`
//     还把整棵树重建一遍,**没有任何人把焦点接回去**。
// 一旦掉到 body:`.editor__tree` 的 onKeyDown 是**冒泡** handler、层栈又来自
// `activeElement.closest('[data-focus-region]')`,两条路同时断 ⇒ 树整块哑掉,n/p/r/d 全没反应。
//
// 删除那条同理:真删完那一行就没了,焦点跟着没。
//
// 脚手架抄 editor/index.test.tsx(monaco / xterm 用万能 Proxy 顶替)。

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

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
})) as unknown as typeof window.matchMedia
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const textFile = (content: string): FsReadResult => ({
  content,
  mtime: 1,
  truncated: false,
  binary: false,
  bytes: content.length
})

/** 两份文件 —— 一份用来操作,另一份用来验"焦点还在树里,n 还走得动"。 */
let entries: FsEntry[] = []

const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: {
    list: vi.fn(async () => entries),
    read: vi.fn(async () => textFile('hello')),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null),
    findFiles: vi.fn(async () => []),
    findDirs: vi.fn(async () => []),
    rename: vi.fn(async () => ({ ok: true }) as { ok: true }),
    create: vi.fn(async () => ({ ok: true }) as { ok: true }),
    trash: vi.fn(async () => ({ ok: true }) as { ok: true }),
    reveal: vi.fn(),
    watch: vi.fn(),
    unwatch: vi.fn(),
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  },
  // 「验证」那一档开机就问一次 main 有没有镜像(editor/index.tsx 的 verify.state)。
  // 本机项目没有镜像 ⇒ `dir: null` ⇒ 那一档整个不画,和这些用例的前提一致。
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
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  }
}

let host: HTMLDivElement
let root: Root
let EditorPane: typeof import('./index').EditorPane

beforeEach(async () => {
  entries = [
    { name: 'a.ts', type: 'file', size: 5 },
    { name: 'b.ts', type: 'file', size: 5 }
  ]
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  EditorPane = (await import('./index')).EditorPane
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.clearAllMocks()
})

async function mount(): Promise<void> {
  await act(async () => {
    root.render(
      <EditorPane
        active
        autoSave={false}
        projectId="p1"
        projectDir="/proj"
        cmdRef={{ current: null }}
        pendingOpen={{ current: null }}
      />
    )
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.ftree__row[data-rel]')]
const rowOf = (rel: string): HTMLElement => {
  const el = host.querySelector<HTMLElement>(`.ftree__row[data-rel="${rel}"]`)
  if (!el) throw new Error(`树上没有 ${rel} 这一行`)
  return el
}
/** 走**真实**那条路:裸键挂在 `.editor__tree` 的 onKeyDown 上,靠冒泡到达。 */
const press = (key: string): void => {
  act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}
const tree = (): HTMLElement => host.querySelector<HTMLElement>('[data-focus-region="filetree"]')!
/**
 * 把还焦点那条路排空。
 *
 * ⚠️ **必须等,而且必须等真时间** —— 成功那几条都跟着 `setTreeKey(k+1)` 把整棵树重建一遍,
 *    `fs.list` 是异步的,所以实现里是 rAF 轮询到那一行出现为止(见 returnTreeFocus)。
 *    同步断言只会读到"树还空着"的那一帧,写出来是个测不到东西的假红。
 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    if (tree().contains(document.activeElement)) return
  }
}

describe('文件树 · 行内态的焦点', () => {
  it('★ r 改名 → Enter:焦点回到那一行,n 照旧走下一条', async () => {
    await mount()
    act(() => rowOf('a.ts').focus())
    press('r')
    const input = host.querySelector<HTMLInputElement>('.ftree__edit')
    expect(input, 'r 该开出就地改名框').toBeTruthy()
    expect(document.activeElement, '焦点该在改名框里').toBe(input)

    await act(async () => {
      entries = [{ name: 'z.ts', type: 'file', size: 5 }, { name: 'b.ts', type: 'file', size: 5 }]
      input!.value = 'z.ts'
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.fs.rename).toHaveBeenCalledWith('a.ts', 'z.ts', 'p1')
    expect(host.querySelector('.ftree__edit'), '改名框该收了').toBe(null)
    await settle()
    // ★ 这一句是病灶本身:掉在 body 上的话下面每一记键都是哑的
    expect(document.activeElement, '焦点不许掉在 body 上').not.toBe(document.body)
    expect(tree().contains(document.activeElement), '焦点该还在树里').toBe(true)
    // 而且落点是**改名之后**那一行,不是随便哪一行
    expect((document.activeElement as HTMLElement).dataset.rel).toBe('z.ts')
    // 于是 n 接着走得动 —— 这一句才是"树还能用键盘"的真正判据
    press('n')
    expect(tree().contains(document.activeElement)).toBe(true)
  })

  it('★ r 改名 → Esc 取消:同样要把焦点还回去', async () => {
    await mount()
    act(() => rowOf('a.ts').focus())
    press('r')
    expect(host.querySelector('.ftree__edit')).toBeTruthy()
    // Esc 走取消链(挂在 window 捕获阶段)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await Promise.resolve()
    })
    expect(host.querySelector('.ftree__edit'), '改名框该收了').toBe(null)
    expect(api.fs.rename, 'Esc 是取消,不许提交').not.toHaveBeenCalled()
    await settle()
    expect(tree().contains(document.activeElement), '焦点该还在树里').toBe(true)
    expect((document.activeElement as HTMLElement).dataset.rel, '回到原来那一行').toBe('a.ts')
  })

  it('★ d d 删掉一行之后,焦点不许跟着没(树还得能用键盘)', async () => {
    await mount()
    act(() => rowOf('a.ts').focus())
    press('d') // 上膛
    expect(host.textContent).toContain('再按一次 d 删除')
    entries = [{ name: 'b.ts', type: 'file', size: 5 }] // 删掉之后 list 回的就是这个了
    press('d')
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.fs.trash).toHaveBeenCalledWith('a.ts', 'p1')
    expect(rows().map((r) => r.dataset.rel), '树上该只剩 b.ts').toEqual(['b.ts'])
    await settle()
    expect(tree().contains(document.activeElement), '焦点该还在树里').toBe(true)
    expect((document.activeElement as HTMLElement).dataset.rel, '落到下一行上').toBe('b.ts')
  })

  // 列表是走 IPC 重读的,几毫秒到几十毫秒;一帧才 8–16ms。所以第一次去找邻居那一行时,**旧树还挂着**:
  // 邻居找得到,焦点却还在被删的那一行上。那一刻就下结论的话会判成"人在别处,不抢",随后那一行卸载,
  // 焦点掉到 body。上面那条的 list 一个微任务就回来,只有机器很忙时才撞得上(12-25 全量单测红过一次)。
  it('★ d d:列表晚回来,焦点也得落到下一行', async () => {
    await mount()
    act(() => rowOf('a.ts').focus())
    press('d')
    entries = [{ name: 'b.ts', type: 'file', size: 5 }]
    const after = entries
    api.fs.list.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(after), 80)))
    press('d')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })
    // 前提:此刻列表还没回来,被删的那一行还在、焦点还在它上面 —— 前提不成立的话下面测不到东西
    expect((document.activeElement as HTMLElement).dataset.rel).toBe('a.ts')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60))
    })
    await settle()
    expect(rows().map((r) => r.dataset.rel)).toEqual(['b.ts'])
    expect((document.activeElement as HTMLElement).dataset.rel, '落到下一行上').toBe('b.ts')
  })

  it('★ a 新建 → Enter:焦点回到树里', async () => {
    await mount()
    act(() => rowOf('a.ts').focus())
    press('a')
    const input = host.querySelector<HTMLInputElement>('.ftree__edit')
    expect(input, 'a 该开出新建输入框').toBeTruthy()
    await act(async () => {
      entries = [...entries, { name: 'c.ts', type: 'file', size: 0 }]
      input!.value = 'c.ts'
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.fs.create).toHaveBeenCalled()
    await settle()
    expect(tree().contains(document.activeElement), '焦点该还在树里').toBe(true)
  })
})
