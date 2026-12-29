// @vitest-environment jsdom
//
// 「这一轮的改动」弹窗(turn-diff.tsx)。主进程那一半(快照、对比提交、按块贴到索引 / 工作区)
// 在 main/turn-snapshot.test.ts 和 main/git-apply.test.ts 里用真 git 钉过了;这里钉的是
// **渲染层发出去的请求形状**和界面状态 —— 这两样错了,主进程那边测得再全也白搭:
//   ① 打开:turnPair → commitDetail → 逐文件 commitDiff,StrictMode 下也只落一份结果;
//   ② 暂存 = forward + target:'index'、不带 sourceIsBackup;撤销 = reverse + index;
//   ③ 丢弃 = reverse + 工作区 + sourceIsBackup;撤销 = forward + 工作区 + sourceIsBackup
//      (少了 sourceIsBackup,丢一个新建文件会被 stash 那堵墙拒掉);
//   ④ 失败照原话说,块的状态不变;快照被回收说"gc";
//   ⑤ 文件太多时只取前 N 个,剩下的给一颗按钮,不一口气发几百次 IPC;
//   ⑥ Esc 收掉。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { fireCancel, resetCancelStack } from './cancel-stack'
import type { GitCommitDetail, GitCommitFile } from '../../shared/git'
import type { GitApplyResult, GitDiffFile } from '../../shared/git-diff'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})

const { TurnDiffModal, TURN_DIFF_EAGER_FILES } = await import('./turn-diff')

let host: HTMLDivElement
let root: Root
let applies: Array<Record<string, unknown>>
let diffCalls: string[]
let pairResult: { ok: true; hash: string } | { ok: false; gone?: true; error: string }
let files: GitCommitFile[]
let applyResult: GitApplyResult
let closed = 0

const diffOf = (path: string): GitDiffFile => ({
  ok: true,
  path,
  side: 'commit',
  fileHeader: '',
  token: `tok-${path}`,
  hunks: [
    { header: '@@ -1 +1 @@ fn a', oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [{ kind: '-', text: 'old' }, { kind: '+', text: 'NEW_A' }] },
    { header: '@@ -20 +20,2 @@', oldStart: 20, oldCount: 1, newStart: 20, newCount: 2, lines: [{ kind: ' ', text: 'ctx' }, { kind: '+', text: 'NEW_B' }] }
  ]
})

beforeEach(() => {
  applies = []
  diffCalls = []
  closed = 0
  pairResult = { ok: true, hash: 'P'.repeat(40) }
  files = [
    { path: 'src/a.ts', status: 'M' },
    { path: 'n.txt', status: 'A' }
  ]
  applyResult = { ok: true, error: '', added: 1, removed: 1 }
  ;(window as unknown as { api: unknown }).api = {
    platform: 'darwin',
    git: {
      turnPair: () => Promise.resolve(pairResult),
      commitDetail: (hash: string): Promise<GitCommitDetail> =>
        Promise.resolve({ hash, parents: [], author: '', email: '', date: 0, message: '', files }),
      commitDiff: (_h: string, path: string) => {
        diffCalls.push(path)
        return Promise.resolve(diffOf(path))
      },
      commitApply: (req: Record<string, unknown>, pid: string) => {
        applies.push({ ...req, pid })
        return Promise.resolve(applyResult)
      }
    }
  }
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetCancelStack()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await act(() => new Promise<void>((r) => setTimeout(r, 0)))
}

async function open(skipped = 0): Promise<void> {
  act(() =>
    root.render(
      <StrictMode>
        <TurnDiffModal from={'a'.repeat(40)} to={'b'.repeat(40)} skipped={skipped} projectId="pX" onClose={() => closed++} onOpenFile={() => {}} />
      </StrictMode>
    )
  )
  await settle()
}

const hunks = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.turndiff__hunk')]
const btn = (scope: HTMLElement, text: string): HTMLButtonElement => {
  const b = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.textContent?.trim() === text)
  if (!b) throw new Error(`没有「${text}」按钮;有的是:${[...scope.querySelectorAll('button')].map((x) => x.textContent).join(' / ')}`)
  return b
}
const click = async (b: HTMLElement): Promise<void> => {
  act(() => b.click())
  await settle()
}

describe('TurnDiffModal', () => {
  it('① 打开就把每个文件的块画出来;StrictMode 下也不重复', async () => {
    await open()
    expect(host.querySelectorAll('.turndiff__file')).toHaveLength(2)
    expect(hunks()).toHaveLength(4)
    expect(host.textContent).toContain('NEW_A')
    expect(host.querySelector('.tooldetail__head')?.textContent).toContain('2 个文件')
    // 块头原样是 git 那一行,不重复拼坐标
    expect(host.querySelector('.turndiff__at')?.textContent).toBe('@@ -1 +1 @@ fn a')
  })

  it('② 暂存:forward + index,不带 sourceIsBackup;状态变「已暂存」;撤销 = reverse + index', async () => {
    await open()
    await click(btn(hunks()[1], '暂存'))
    expect(applies).toHaveLength(1)
    expect(applies[0]).toMatchObject({
      path: 'src/a.ts',
      selection: { hunks: [{ index: 1 }] },
      token: 'tok-src/a.ts',
      direction: 'forward',
      target: 'index',
      pid: 'pX'
    })
    expect(applies[0].sourceIsBackup).toBeUndefined()
    expect(hunks()[1].classList.contains('is-staged')).toBe(true)
    expect(hunks()[1].textContent).toContain('已暂存')
    // 已暂存的块不再给「丢弃」—— 工作区反做掉一块已经在索引里的改动,会留下两边对不上的状态
    expect(() => btn(hunks()[1], '丢弃')).toThrow()
    await click(btn(hunks()[1], '撤销'))
    expect(applies[1]).toMatchObject({ direction: 'reverse', target: 'index' })
    expect(hunks()[1].classList.contains('is-staged')).toBe(false)
  })

  it('③ 丢弃:reverse + 工作区 + sourceIsBackup;撤销同样带 sourceIsBackup', async () => {
    await open()
    await click(btn(hunks()[2], '丢弃'))
    expect(applies[0]).toMatchObject({ path: 'n.txt', direction: 'reverse', target: 'worktree', sourceIsBackup: true })
    expect(hunks()[2].classList.contains('is-discarded')).toBe(true)
    expect(host.querySelector('.turndiff__note')?.textContent).toContain('撤销')
    await click(btn(hunks()[2], '撤销'))
    expect(applies[1]).toMatchObject({ direction: 'forward', target: 'worktree', sourceIsBackup: true })
    expect(hunks()[2].classList.contains('is-discarded')).toBe(false)
  })

  it('全部暂存:只带还没动过的块', async () => {
    await open()
    await click(btn(hunks()[0], '暂存'))
    const file = host.querySelector<HTMLElement>('.turndiff__file')!
    // 只剩一块没动过 ⇒ 文件级按钮不出现(和单块那颗是同一件事)
    expect(() => btn(file, '全部暂存')).toThrow()
    await click(btn(hunks()[0], '撤销'))
    await click(btn(file, '全部暂存'))
    expect(applies.at(-1)).toMatchObject({ selection: { hunks: [{ index: 0 }, { index: 1 }] }, target: 'index' })
  })

  it('④ 失败:照原话说,块的状态不变', async () => {
    applyResult = { ok: false, error: '这一块和索引现在的样子对不上(已经暂存过了?)', added: 0, removed: 0 }
    await open()
    await click(btn(hunks()[0], '暂存'))
    expect(host.querySelector('.turndiff__note.is-err')?.textContent).toContain('对不上')
    expect(hunks()[0].classList.contains('is-staged')).toBe(false)
  })

  it('④ 快照被回收:说出来,不画空清单', async () => {
    pairResult = { ok: false, gone: true, error: '这一轮的快照已经不在了 —— git gc 会回收' }
    await open()
    expect(host.querySelector('.turndiff__empty.is-err')?.textContent).toContain('gc')
    expect(host.querySelector('.turndiff__grid')).toBeNull()
  })

  it('跳过的未跟踪文件个数照实写出来', async () => {
    await open(3)
    expect(host.querySelector('.turndiff__notes')?.textContent).toContain('3 个未跟踪文件')
  })

  it('⑤ 文件太多:只取前 N 个,剩下的点了才取', async () => {
    files = Array.from({ length: TURN_DIFF_EAGER_FILES + 2 }, (_, i) => ({ path: `f${i}.ts`, status: 'M' as const }))
    await open()
    expect(new Set(diffCalls).size).toBe(TURN_DIFF_EAGER_FILES)
    const last = [...host.querySelectorAll<HTMLElement>('.turndiff__file')].at(-1)!
    await click(btn(last, '取这个文件的 diff'))
    expect(diffCalls).toContain(`f${TURN_DIFF_EAGER_FILES + 1}.ts`)
    expect(last.querySelectorAll('.turndiff__hunk')).toHaveLength(2)
  })

  it('⑥ Esc 收掉', async () => {
    await open()
    act(() => {
      fireCancel()
    })
    expect(closed).toBe(1)
  })
})
