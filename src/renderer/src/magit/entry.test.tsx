// @vitest-environment jsdom
// ⌥M g s 的契约:**只开状态页,一个字都不许动仓库**(和 Spacemacs 的 `SPC g s` = magit-status 一致)。
//
// 单独钉一份,是因为它坏掉的样子最贵:一条「看一眼」的键顺手把整个工作区 `git add -u` 了,
// 而屏幕上只多出一行绿色的「Staged changes」。Host 是真的,只有主进程那半是假的 ——
// 于是「发没发写操作」量的是真的发出去的请求,不是某张映射表里写着什么。
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitCommand } from '../../../shared/store'
import type { MagitAsk } from '../../../shared/magit/wire'

const asks: MagitAsk[] = []
const said: string[] = []
let pid = ''
/** 起步那一问(仓库在哪儿)要多久才答 —— git 在虚拟机里时它不是一眨眼的事。 */
let slow = 0
/** 状态页有多少个文件(0 = 就一行字)。 */
let files = 0
/** 没暂存的、没跟踪的各有哪些(magit 问暂存哪些文件时列的就是这两样)。 */
let dirty: { unstaged: string[]; untracked: string[] } = { unstaged: [], untracked: [] }
/** 底栏问过的每一句,和要答的那句(null = 按了取消)。 */
const questions: { prompt: string; candidates?: readonly string[]; multi?: boolean }[] = []
let answer: string | null = null
vi.mock('../minibuffer', async (real) => ({ ...(await real<object>()), readString: async (q: (typeof questions)[number]) => { questions.push(q); return answer } }))
vi.mock('../echo', async (real) => ({ ...(await real<object>()), message: (s: string) => void said.push(s) }))
vi.mock('../editor/project-scope', () => ({
  useProjectId: () => pid,
  useProjectGit: () => ({
    magit: async (a: MagitAsk) => {
      asks.push(a)
      switch (a.k) {
        case 'where': await new Promise((ok) => setTimeout(ok, slow)); return { root: '/repo', prefix: '' }
        case 'buffer': return { ok: true, section: { t: a.req.mode, h: [], b: [{ t: 'unstaged', h: [`这一屏是 ${a.req.mode}`] }, ...Array.from({ length: files }, (_, i) => ({ t: 'untracked', h: [`file ${i}`] }))] } }
        // rev-parse HEAD 得有东西,别的问法答空:一个有提交、没暂存任何东西的仓库。
        case 'read':
          if (a.argv[0] === 'diff' && a.argv.includes('--name-only') && !a.argv.includes('--cached')) return dirty.unstaged.map((f) => `${f}\0`).join('')
          if (a.argv[0] === 'ls-files' && a.argv.includes('--others')) return dirty.untracked.map((f) => `${f}\0`).join('')
          return a.argv.includes('HEAD') ? 'abc1234' : ''
        case 'run': return { done: { ok: true, code: 0, out: '', err: '' } }
        case 'edits': case 'list': return []
        default: return null
      }
    }
  })
}))
// ui-shared 在模块顶层就读 platform,所以得赶在动态 import 之前摆好。
const walked = vi.fn()
vi.stubGlobal('api', { platform: 'linux', shortcuts: { walkLeader: walked } })
/** 面板大小变了:浏览器会把还在看着的那几个都叫一遍。 */
const resized = new Set<() => void>()
vi.stubGlobal('ResizeObserver', class { constructor(private f: () => void) {} observe(): void { resized.add(this.f) } unobserve(): void {} disconnect(): void { resized.delete(this.f) } })
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { Magit } = await import('./magit')

let box: HTMLDivElement, root: Root
const cmdRef: { current: ((c: string) => void) | null } = { current: null }
const settle = (): Promise<void> => act(async () => { for (let i = 0; i < 8; i++) await new Promise((ok) => setTimeout(ok, 5)) })
async function open(first: GitCommand | null): Promise<void> {
  root = createRoot(box)
  await act(async () => root.render(
    <Magit refreshKey={0} onOpenFile={() => {}} onQuit={() => {}} cmdRef={cmdRef} pendingCommand={{ current: first }} pendingMenu={{ current: null }} />
  ))
  await settle()
}
const again = async (c: string): Promise<void> => { await act(async () => cmdRef.current!(c)); await settle() }
/** 会改仓库或文件的那几种请求。读(read / buffer / where …)不算。 */
const writes = (): MagitAsk[] => asks.filter((a) => a.k === 'run' || a.k === 'fs' || a.k === 'edit')
/** 键盘现在认的那一屏。 */
const screen = (): string => box.querySelector('.mg-pane.is-on')?.textContent ?? ''

beforeEach(() => { asks.length = said.length = questions.length = slow = files = 0; dirty = { unstaged: [], untracked: [] }; answer = null; walked.mockClear(); pid = `p${Math.random()}`; box = document.createElement('div'); document.body.append(box) })
afterEach(() => { act(() => root.unmount()); box.remove() })

describe('⌥M g s', () => {
  it('★★ 没开着时:只把状态页打开,不发任何写操作', async () => {
    await open('git-stage')
    expect(asks.some((a) => a.k === 'buffer'), '状态页得真的去读过一次').toBe(true)
    expect(screen()).toContain('这一屏是 status')
    expect(writes()).toEqual([])
  })

  it('★★ 已经开着、光标就停在改动上时再按:还是不动仓库,焦点在这一层上', async () => {
    await open(null)
    ;(document.activeElement as HTMLElement).blur()
    await again('git-stage')
    expect(writes()).toEqual([])
    expect(screen()).toContain('这一屏是 status')
    expect(document.activeElement?.className).toContain('magit')
  })

  it.each(['git-stage', 'git-commit'])('★ 第一屏还没读回来就又来一条 %s:等它起来再做,不对着空窗口报错', async (cmd) => {
    slow = 60
    await open('git-stage')
    expect(box.querySelector('.mg-pane'), '前提没造出来:这时该还没有窗口').toBeNull()
    await again(cmd)
    await settle()
    expect(said).toEqual([])
    expect(screen()).toContain('这一屏是 status')
    expect(!!box.querySelector('.magit__transient'), '后来的那一条丢了').toBe(cmd === 'git-commit')
    expect(writes()).toEqual([])
  })

  it('★ 上面叠着别的一屏(log)、还开着菜单时再按:菜单收掉,回到状态那一屏', async () => {
    await open(null)
    await again('magit-reflog-head')
    expect(screen(), '前提没造出来:得先叠一屏别的上去').toContain('这一屏是 reflog')
    await again('git-commit')
    expect(box.querySelector('.magit__transient'), '前提没造出来:得有一张菜单开着').not.toBeNull()
    await again('git-stage')
    expect(box.querySelector('.magit__transient')).toBeNull()
    expect(screen()).toContain('这一屏是 status')
    expect(writes()).toEqual([])
  })

  it('★ 收起时停在 log 上(点到外面走的),再按 g s 打开:回到状态那一屏,不是停在 log', async () => {
    await open(null)
    await again('magit-reflog-head')
    act(() => root.unmount())
    await open('git-stage')
    expect(screen()).toContain('这一屏是 status')
    expect(writes()).toEqual([])
  })
})

describe('⌥M g S', () => {
  const added = (): unknown[] => writes().flatMap((a) => (a.k === 'run' ? [a.argv] : []))

  it.each([['没开着', false], ['已经开着', true]])('★★ %s时:先问暂存哪些(没暂存的和没跟踪的都列),答了才只暂存那几个', async (_, up) => {
    dirty = { unstaged: ['a.ts', 'b.ts'], untracked: ['new.ts'] }
    answer = 'b.ts,new.ts'
    await open(up ? null : 'git-stage-files')
    if (up) await again('git-stage-files')
    expect(screen()).toContain('这一屏是 status')
    expect(questions).toHaveLength(1)
    expect(questions[0]).toMatchObject({ prompt: 'Stage file,s', candidates: ['a.ts', 'b.ts', 'new.ts'], multi: true })
    expect(added()).toEqual([['add', '--', 'b.ts', 'new.ts']])
  })

  it('★ 第一屏还没读回来就按:等它起来再问,问不丢', async () => {
    slow = 60
    dirty.unstaged = ['a.ts']
    answer = 'a.ts'
    await open('git-stage')
    expect(box.querySelector('.mg-pane'), '前提没造出来:这时该还没有窗口').toBeNull()
    await again('git-stage-files')
    await settle()
    expect(added()).toEqual([['add', '--', 'a.ts']])
  })

  it('★ 问的时候取消:一个字都不动仓库', async () => {
    dirty.unstaged = ['a.ts']
    await open('git-stage-files')
    expect(questions).toHaveLength(1)
    expect(writes()).toEqual([])
  })
})

/** 在状态页里按一串键(magit 的键在容器上接)。 */
const type = async (...keys: string[]): Promise<void> => {
  for (const k of keys) {
    const ctrl = k.startsWith('C-')
    const key = ctrl ? k.slice(2) : k
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, code: `Key${key.toUpperCase()}`, ctrlKey: ctrl, bubbles: true, cancelable: true }))
    })
  }
  await settle()
}

describe('C-h k', () => {
  it('自己有的那几串自己答;⌃X 里它没有的交给 Selena 去答,一样不执行', async () => {
    await open(null)
    await type('C-h', 'k', 's')
    expect(said.at(-1)).toBe('s runs the command magit-stage')
    expect(walked).not.toHaveBeenCalled()
    said.length = 0
    await type('C-h', 'k', 'C-x', 'C-f')
    expect(walked.mock.calls).toEqual([['ctrl+x ctrl+f', true]])
    expect(said.filter((s) => s.includes('undefined'))).toEqual([])
    // 问完就回到平常:同一串再按一次是真去执行。
    walked.mockClear()
    await type('C-x', 'C-f')
    expect(walked.mock.calls).toEqual([['ctrl+x ctrl+f', undefined]])
    expect(writes()).toEqual([])
  })
})

describe('站在 magit 里的 ⌃X', () => {
  it('另存为、在文件树里定位归 Selena', async () => {
    await open(null)
    await type('C-x', 'C-w', 'C-x', 'C-j')
    expect(walked.mock.calls).toEqual([['ctrl+x ctrl+w', undefined], ['ctrl+x ctrl+j', undefined]])
  })

  it('⌃X O:自己分了窗就在里头换;只有一块时交给 Selena,不然走不出去', async () => {
    await open(null)
    await type('C-x', 'o')
    expect(walked.mock.calls).toEqual([['ctrl+x o', undefined]])
    walked.mockClear()
    await type('C-x', '2', 'C-x', 'o')
    expect(walked).not.toHaveBeenCalled()
  })
})

describe('收起再打开', () => {
  it('★ 收起那一下高度量到 0,也不挪滚动位置:再打开还是原来那一屏', async () => {
    let h = 655
    const size = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => h)
    try {
      files = 40
      await open(null)
      await type(...Array.from({ length: 20 }, () => 'n'))
      const at = (): (string | number | null | undefined)[] => [box.querySelector('.mg-body')!.scrollTop, box.querySelector('.mg-cur')?.closest('.mg-row')?.textContent]
      const was = at()
      expect(was, '前提没造出来:光标得在一屏当中,而且没滚过').toEqual([0, 'file 20'])
      // 面板先从页面上摘下来,ResizeObserver 才被撤掉 —— 中间会再叫它一次。
      h = 0
      await act(async () => { for (const f of [...resized]) f() })
      act(() => root.unmount())
      h = 655
      await open(null)
      expect(at()).toEqual(was)
    } finally { size.mockRestore() }
  })
})
