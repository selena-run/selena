// 顶部状态那几枚 chip 的闸。守的是**读数对不对**,不是像素:
//   ① 一个文件被拆成 staged + unstaged 两条时,不能显示成「2 改动」(界面上看不出来的那种错);
//   ② 干净仓库也要留着分支名 —— 它是这一行存在的第一理由;
//   ③ 0 的东西不占位;
//   ④ behind **不上条**,只进 tooltip,而且必须带"上次取回"那句限定(否则 ↓0 会被读成"最新")。

import { describe, expect, it } from 'vitest'
import type { GitRepoStatus, GitStatusFile } from '../../shared/git'
import { changedCount, conflictCount, statusChips, statusSummary, statusTitle } from './project-status'

function repo(over: Partial<GitRepoStatus> = {}): GitRepoStatus {
  return {
    isRepo: true,
    branch: 'main',
    unborn: false,
    files: [],
    ahead: 0,
    behind: 0,
    hasUpstream: true,
    stashes: 0,
    prefix: '',
    ...over
  }
}

const f = (path: string, status: GitStatusFile['status'], staged = false): GitStatusFile => ({ path, status, staged })

describe('changedCount', () => {
  it('同一个路径被拆成 staged + unstaged 两条时只算一个文件', () => {
    // 「改了一个文件、只暂存了一半」—— 直接数 files.length 会显示成 2,而那种错在界面上
    // 和真的长得一模一样。
    const st = repo({ files: [f('a.ts', 'M', true), f('a.ts', 'M', false)] })
    expect(st.files).toHaveLength(2)
    expect(changedCount(st)).toBe(1)
  })

  it('不同路径照常累加', () => {
    expect(changedCount(repo({ files: [f('a.ts', 'M'), f('b.ts', 'U'), f('c.ts', 'D')] }))).toBe(3)
  })

  it('干净仓库是 0', () => {
    expect(changedCount(repo())).toBe(0)
  })
})

describe('conflictCount', () => {
  it('只数 C,而且冲突文件同时还算在改动里', () => {
    const st = repo({ files: [f('a.ts', 'C'), f('b.ts', 'M')] })
    expect(conflictCount(st)).toBe(1)
    // 冲突的那个文件确实是脏的 —— 不从改动数里减掉,否则「1 冲突」旁边会出现「0 改动」。
    expect(changedCount(st)).toBe(2)
  })
})

describe('statusChips', () => {
  it('干净仓库也留着分支名,别的都不占位', () => {
    expect(statusChips(repo())).toEqual([{ key: 'branch', text: 'main', tone: 'plain' }])
  })

  it('不是仓库就一枚都不给(整块状态区随之消失)', () => {
    expect(statusChips(repo({ isRepo: false }))).toEqual([])
    expect(statusChips(null)).toEqual([])
  })

  it('脏 + 未推 + 搁置各一枚,顺序固定', () => {
    const chips = statusChips(repo({ files: [f('a.ts', 'M'), f('b.ts', 'U')], ahead: 2, stashes: 1 }))
    expect(chips.map((c) => c.key)).toEqual(['branch', 'dirty', 'ahead', 'stash'])
    expect(chips.map((c) => c.text)).toEqual(['main', '2 改动', '2 未推', '1 搁置'])
  })

  // ⚠️ 这条守的是"眼睛看到的"和"读屏念出来的"是同一件事:条上画的是 n / unit 两个 span,
  //    而 aria-label 和 tooltip 读的是 text。哪天有人只改了一边(比如把单位从「改动」换成
  //    「处改动」),屏幕上和读屏就此不一致 —— 而这种错**没人看得见**。
  it('带数字那几枚的 text 就是 n + unit 拼出来的,不是另写一份', () => {
    const chips = statusChips(repo({ files: [f('a.ts', 'C')], ahead: 12, stashes: 3 }))
    const counted = chips.filter((c) => c.n !== undefined)
    expect(counted.map((c) => c.key)).toEqual(['conflict', 'dirty', 'ahead', 'stash'])
    for (const c of counted) expect(c.text).toBe(`${c.n} ${c.unit}`)
  })

  it('分支那枚没有数字 —— 它只画一段可省略号的名字,不进数字/单位那套排版', () => {
    const branch = statusChips(repo({ ahead: 1 }))[0]
    expect(branch.key).toBe('branch')
    expect(branch.n).toBeUndefined()
    expect(branch.unit).toBeUndefined()
  })

  it('冲突排在改动数前面 —— 冲突时「改了几个」不是你关心的事', () => {
    const chips = statusChips(repo({ files: [f('a.ts', 'C'), f('b.ts', 'M')] }))
    expect(chips.map((c) => c.key)).toEqual(['branch', 'conflict', 'dirty'])
  })

  it('behind **不上条** —— 不 fetch 它永远是 0,常驻一个 ↓0 会被读成「我是最新的」', () => {
    const chips = statusChips(repo({ behind: 5 }))
    expect(chips.map((c) => c.key)).toEqual(['branch'])
    expect(chips.some((c) => /落后|↓/.test(c.text))).toBe(false)
  })

  it('detached HEAD 的短哈希照原样显示(main 那边已经包成括号形式)', () => {
    expect(statusChips(repo({ branch: '(a1b2c3d)' }))[0].text).toBe('(a1b2c3d)')
  })
})

describe('statusTitle', () => {
  it('落后几个只在 tooltip 里,并且带着「上次取回」那句限定', () => {
    const t = statusTitle(repo({ ahead: 1, behind: 3 }))
    expect(t).toContain('落后 3 个')
    expect(t).toContain('上次「取回」时')
  })

  it('没有上游时不报领先/落后,改说推送会设上游', () => {
    const t = statusTitle(repo({ hasUpstream: false }))
    expect(t).toContain('还没有上游')
    expect(t).not.toContain('落后')
  })

  it('干净仓库明说「工作区干净」,不是沉默', () => {
    expect(statusTitle(repo())).toContain('工作区干净')
  })

  it('不是仓库时说人话', () => {
    expect(statusTitle(repo({ isRepo: false }))).toBe('这个项目不是 git 仓库')
  })
})

describe('statusSummary', () => {
  it('读屏拿到的是一句话,不是散字', () => {
    expect(statusSummary(repo({ files: [f('a.ts', 'M')], ahead: 1 }))).toBe('仓库状态:main、1 改动、1 未推')
  })
})
