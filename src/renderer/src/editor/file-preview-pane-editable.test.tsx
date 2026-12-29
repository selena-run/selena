// @vitest-environment jsdom
//
// FilePreviewPane 「预览页可编辑」阶段 3(2026-09-30)—— 这份钉的是**新长出来**的那一半:
// 保存 / 自动保存 / 写盘冲突横幅 / `guardRef.trySwitchAway()`。「源码 / 预览」切换那半老行为
// 仍在 file-preview-pane.test.tsx。
//
// ⚠️ 只走 markdown 的 `onEdit` 这条路去制造"脏"——`CodeEditor`/monaco 在这份文件里是万能
//    Proxy 桩(同 file-preview-pane.test.tsx 那份),它吞掉所有方法调用,`onChange`/`onSave`/
//    `onBlur` 传给真 monaco 的哪个 API、什么时候回调,那份桩答不上来。markdown 的 `onEdit`
//    是纯 React prop,`useBlockEdit` 的交互路径已经在 md-block-edit.test.tsx 逐条钉过,这里
//    借用同一条路径(双击、改字、⌘↩)把 `dirty`/`save`/冲突这几件事从「文件预览」这一侧测穿。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { MutableRefObject } from 'react'
import type { FsReadResult, FsWriteResult } from '../../../shared/fs'
import type { FilePreviewGuard } from './save-report'
import { clearMessage, currentMessage } from '../echo'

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

const textFile = (content: string, mtime = 1): FsReadResult => ({
  content,
  mtime,
  truncated: false,
  binary: false,
  bytes: content.length
})

/** 这一轮 `fs.read` 回什么 —— 「重新加载」按钮会再读一次,要能配出"磁盘上已经是另一份"。 */
let read: FsReadResult = textFile('# 一\n\n第一段。')
/** `fs.write` 桩 —— 每个用例自己摆一份实现,断言调用参数。 */
const write = vi.fn<(path: string, content: string, expectMtime?: number, projectId?: string) => Promise<FsWriteResult>>()
const onChanged = vi.fn(() => () => {})

const api = {
  platform: 'darwin',
  clipboard: { writeText: () => {} },
  fs: {
    read: async () => read,
    readImage: async () => null,
    previewUrl: async () => null,
    write,
    onChanged
  }
}

let host: HTMLDivElement
let root: Root
let Pane: typeof import('./monaco-views').FilePreviewPane

beforeEach(async () => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  Pane = (await import('./monaco-views')).FilePreviewPane
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  read = textFile('# 一\n\n第一段。')
  // 收尾时还脏着的那几条,卸载会再存一次。
  write.mockReset().mockResolvedValue({ ok: true, conflict: false, mtime: 2 })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

/** 挂上去、把首次 `fs.read` 跑完,回一个能拿到 `guardRef.current` 的引用。 */
async function mount(autoSave: boolean): Promise<MutableRefObject<FilePreviewGuard | null>> {
  const guardRef: MutableRefObject<FilePreviewGuard | null> = { current: null }
  await act(async () => {
    root.render(<Pane projectId="p1" path="doc.md" onOpenInEditor={() => {}} autoSave={autoSave} guardRef={guardRef} />)
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
  return guardRef
}

/** 双击第一段落开框、整段替换,框还开着。 */
function typeInFirstParagraph(next: string): HTMLTextAreaElement {
  const p = host.querySelector('p')
  if (!p) throw new Error('没找到正文段落')
  act(() => p.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
  const ta = host.querySelector<HTMLTextAreaElement>('.mdview-edit__input')
  if (!ta) throw new Error('没开出块编辑框')
  ta.value = next
  return ta
}

/** 再加一记 ⌘↩ 收尾——同 md-block-edit.test.tsx 的三步走。 */
async function editFirstParagraph(next: string): Promise<void> {
  const ta = typeInFirstParagraph(next)
  act(() => ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })))
}

const dirtyDot = (): boolean => (host.querySelector('.editor__path')?.textContent ?? '').includes('•')
const guardBanner = (): Element | null => host.querySelector('.editor__guard--warn')
const guardBtn = (label: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll<HTMLButtonElement>('.editor__guard--warn button')].find((b) => b.textContent === label)

describe('FilePreviewPane · 编辑与自动保存', () => {
  it('★ 改一段正文 ⇒ dirty 点亮,自动保存 800ms 后落盘并清掉', async () => {
    vi.useFakeTimers()
    await mount(true)
    write.mockResolvedValue({ ok: true, conflict: false, mtime: 2 })
    await editFirstParagraph('改过的第一段。')
    expect(dirtyDot()).toBe(true)
    await act(async () => {
      vi.advanceTimersByTime(800)
      await Promise.resolve()
    })
    expect(write).toHaveBeenCalledWith('doc.md', expect.stringContaining('改过的第一段。'), 1, 'p1')
    expect(dirtyDot()).toBe(false)
  })

  it('autoSave=false 时改了不会自己落盘——只有显式保存才写', async () => {
    vi.useFakeTimers()
    await mount(false)
    await editFirstParagraph('改过的第一段。')
    await act(async () => {
      vi.advanceTimersByTime(5000)
      await Promise.resolve()
    })
    expect(write).not.toHaveBeenCalled()
    expect(dirtyDot()).toBe(true)
  })
})

describe('FilePreviewPane · guardRef.trySwitchAway()', () => {
  it('不脏 ⇒ 立即答应,不调 fs.write', async () => {
    const guardRef = await mount(false)
    const ok = await act(async () => guardRef.current?.trySwitchAway())
    expect(ok).toBe(true)
    expect(write).not.toHaveBeenCalled()
  })

  it('脏 + 保存成功 ⇒ 答应,dirty 点熄灭', async () => {
    const guardRef = await mount(false)
    write.mockResolvedValue({ ok: true, conflict: false, mtime: 2 })
    await editFirstParagraph('改过的第一段。')
    expect(dirtyDot()).toBe(true)
    const ok = await act(async () => guardRef.current?.trySwitchAway())
    expect(ok).toBe(true)
    expect(write).toHaveBeenCalledTimes(1)
    expect(dirtyDot()).toBe(false)
  })

  it('脏 + 写盘冲突 ⇒ 拒绝,标签留在原地(不该切走)', async () => {
    const guardRef = await mount(false)
    write.mockResolvedValue({ ok: false, conflict: true, mtime: 1 })
    await editFirstParagraph('改过的第一段。')
    const ok = await act(async () => guardRef.current?.trySwitchAway())
    expect(ok).toBe(false)
  })
})

describe('FilePreviewPane · 保存命令落到这块面板', () => {
  it('有没存的就写盘报 saved,没改动报 clean;存不上报 failed', async () => {
    const guardRef = await mount(false)
    const save = () => act(async () => guardRef.current?.save())
    expect(await save()).toEqual({ path: 'doc.md', result: 'clean' })
    expect(write).not.toHaveBeenCalled()
    await editFirstParagraph('改过的第一段。')
    write.mockResolvedValueOnce({ ok: false, conflict: true, mtime: 1 })
    expect(await save()).toEqual({ path: 'doc.md', result: 'failed' })
    write.mockResolvedValueOnce({ ok: true, conflict: false, mtime: 2 })
    expect(await save()).toEqual({ path: 'doc.md', result: 'saved' })
    expect(dirtyDot()).toBe(false)
  })
})

describe('FilePreviewPane · 没问过就被卸掉(收起右侧、换布局、去了「代码」)', () => {
  const unmount = (): Promise<void> =>
    act(async () => {
      root.render(null)
    })
  beforeEach(() => clearMessage())

  it('没存的字存掉再走;没改过、已经存过的不写', async () => {
    await mount(false)
    await unmount()
    expect(write).not.toHaveBeenCalled()

    const guardRef = await mount(false)
    write.mockResolvedValue({ ok: true, conflict: false, mtime: 2 })
    await editFirstParagraph('改过的第一段。')
    await unmount()
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith('doc.md', expect.stringContaining('改过的第一段。'), 1, 'p1')
    expect(guardRef.current).toBeNull()
    expect(currentMessage()).toBe('')
  })

  it('存完紧接着就卸(同一拍里),不写第二遍;另存走的那份也不写回原文件', async () => {
    const guardRef = await mount(false)
    write.mockResolvedValue({ ok: true, conflict: false, mtime: 2 })
    await editFirstParagraph('改过的第一段。')
    await act(async () => {
      await guardRef.current?.trySwitchAway()
      root.render(null)
    })
    expect(write).toHaveBeenCalledTimes(1)

    write.mockClear()
    const again = await mount(false)
    await editFirstParagraph('要另存的那段。')
    await act(async () => {
      again.current?.doc().settled()
      root.render(null)
    })
    expect(write).not.toHaveBeenCalled()
  })

  it('写盘还在路上就卸:等它落定,不拿旧的修改时间再撞一次', async () => {
    const guardRef = await mount(false)
    let land: (r: FsWriteResult) => void = () => {}
    write.mockImplementationOnce(() => new Promise((r) => (land = r)))
    await editFirstParagraph('改过的第一段。')
    await act(async () => {
      void guardRef.current?.save()
      root.render(null)
    })
    await act(async () => land({ ok: true, conflict: false, mtime: 2 }))
    expect(write).toHaveBeenCalledTimes(1)
    expect(currentMessage()).toBe('')
  })

  it('写盘那一会儿里又改了:还算没存,卸的时候按新的修改时间补上', async () => {
    const guardRef = await mount(false)
    let land: (r: FsWriteResult) => void = () => {}
    write.mockImplementationOnce(() => new Promise((r) => (land = r)))
    await editFirstParagraph('先改的。')
    await act(async () => void guardRef.current?.save())
    await editFirstParagraph('后改的。')
    await act(async () => land({ ok: true, conflict: false, mtime: 2 }))
    expect(dirtyDot()).toBe(true)
    write.mockResolvedValue({ ok: true, conflict: false, mtime: 3 })
    await unmount()
    expect(write).toHaveBeenLastCalledWith('doc.md', expect.stringContaining('后改的。'), 2, 'p1')
  })

  it('存不上就在底栏说', async () => {
    await mount(false)
    write.mockResolvedValue({ ok: false, conflict: true, mtime: 9 })
    await editFirstParagraph('改过的第一段。')
    await unmount()
    expect(currentMessage()).toContain('没存上 doc.md')

    await mount(false)
    write.mockRejectedValue(new Error('断了'))
    await editFirstParagraph('改过的第一段。')
    await unmount()
    expect(currentMessage()).toContain('没存上')
    expect(currentMessage()).not.toContain('doc.md')
  })
})

describe('FilePreviewPane · 改块的框还开着就走(⌃X b n 换标签这类键不动焦点)', () => {
  const DRAFT = ['doc.md', '# 一\n\n改过的第一段。', 1, 'p1']

  it('切走标签:先把框里的字存上;存不上就留在原地,字还看得见', async () => {
    const guardRef = await mount(false)
    typeInFirstParagraph('改过的第一段。')
    expect(await act(async () => guardRef.current?.trySwitchAway())).toBe(true)
    expect(write.mock.calls).toEqual([DRAFT])
    act(() => root.render(null))

    const again = await mount(false)
    write.mockClear().mockResolvedValue({ ok: false, conflict: true, mtime: 9 })
    typeInFirstParagraph('改过的第一段。')
    expect(await act(async () => again.current?.trySwitchAway())).toBe(false)
    expect(write.mock.calls).toEqual([DRAFT])
    expect(host.querySelector('.editor__mdview')?.textContent).toContain('改过的第一段。')
    expect(guardBanner()).not.toBeNull()
  })

  it('保存命令:报 saved,不说「没有改动」', async () => {
    const guardRef = await mount(false)
    typeInFirstParagraph('改过的第一段。')
    expect(await act(async () => guardRef.current?.save())).toEqual({ path: 'doc.md', result: 'saved' })
    expect(write.mock.calls).toEqual([DRAFT])
    expect(dirtyDot()).toBe(false)
  })

  it('⌃X ⌃W 问路径之前就拿到了这份文件:写出去的仍是框里的字', async () => {
    const guardRef = await mount(false)
    typeInFirstParagraph('改过的第一段。')
    const doc = guardRef.current?.doc()
    const bar = document.createElement('button')
    bar.setAttribute('data-layer-transparent', '')
    host.appendChild(bar)
    await act(async () => bar.focus())
    expect(doc?.text).toBe(DRAFT[1])
  })

  it('没问过就被卸掉:存上再走', async () => {
    await mount(false)
    typeInFirstParagraph('改过的第一段。')
    await act(async () => root.render(null))
    expect(write.mock.calls).toEqual([DRAFT])
  })
})

describe('FilePreviewPane · 写盘冲突横幅', () => {
  it('★ 冲突时横幅出现;「用我的覆盖」强制写成功后横幅收起、dirty 熄灭', async () => {
    const guardRef = await mount(false)
    expect(guardBanner()).toBeNull() // 还没保存过,横幅不该提前出现
    write.mockResolvedValueOnce({ ok: false, conflict: true, mtime: 1 })
    await editFirstParagraph('改过的第一段。')
    const ok = await act(async () => guardRef.current?.trySwitchAway())
    expect(ok).toBe(false)
    expect(guardBanner()).not.toBeNull()
    expect(guardBtn('用我的覆盖')).toBeTruthy()
    expect(guardBtn('重新加载(丢弃我的改动)')).toBeTruthy()

    write.mockResolvedValueOnce({ ok: true, conflict: false, mtime: 3 })
    await act(async () => {
      guardBtn('用我的覆盖')?.click()
      await Promise.resolve()
    })
    // force = true ⇒ expectMtime 传 0,跳过 mtime 校验,直接覆盖磁盘上那份。
    expect(write).toHaveBeenLastCalledWith('doc.md', expect.stringContaining('改过的第一段。'), 0, 'p1')
    expect(guardBanner()).toBeNull()
    expect(dirtyDot()).toBe(false)
  })

  it('「重新加载」放弃本地改动,拿磁盘上此刻的内容盖过来', async () => {
    const guardRef = await mount(false)
    write.mockResolvedValueOnce({ ok: false, conflict: true, mtime: 1 })
    await editFirstParagraph('我这边改的。')
    await act(async () => guardRef.current?.trySwitchAway())
    expect(guardBanner()).not.toBeNull()

    read = textFile('# 一\n\n她那边改的。', 9)
    await act(async () => {
      guardBtn('重新加载(丢弃我的改动)')?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(guardBanner()).toBeNull()
    expect(dirtyDot()).toBe(false)
    expect(host.querySelector('p')?.textContent).toBe('她那边改的。')
  })
})
