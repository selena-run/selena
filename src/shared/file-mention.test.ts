// resolveMention —— 正文里那个名字落到哪条绝对路径上。
//
// `parseFileMention` 的测试在 renderer/file-mentions.test.ts(那份钉的是"哪些字算文件名",
// 反例比正例多)。这一份只钉搬到 shared 之后**新加**的那半:落地。
//
// 重心同样在反例。这个函数决定手机上哪一段字变成"点得开",而它背后是主进程那条授权不变式
// (session-files.ts):**能打开的恰好就是屏幕上画得出来的那些文件**。多认一条就是在那条
// 不变式上开口子。

import { describe, it, expect } from 'vitest'
import { expandHomeMention, resolveMention } from './file-mention'

const KNOWN = [
  '/Users/me/work/selena/src/mobile/src/chat-view.ts',
  '/Users/me/work/selena/src/mobile/src/style.css',
  '/Users/me/work/selena/src/renderer/src/App.tsx'
]

describe('resolveMention —— 落得到的', () => {
  it('裸文件名', () => {
    expect(resolveMention('chat-view.ts', KNOWN)).toBe('/Users/me/work/selena/src/mobile/src/chat-view.ts')
  })

  it('一截路径', () => {
    expect(resolveMention('src/mobile/src/style.css', KNOWN)).toBe(
      '/Users/me/work/selena/src/mobile/src/style.css'
    )
  })

  it('`./` 开头的写法', () => {
    expect(resolveMention('./App.tsx', KNOWN)).toBe('/Users/me/work/selena/src/renderer/src/App.tsx')
  })

  it('正文里直接贴了全路径', () => {
    expect(resolveMention(KNOWN[1] as string, KNOWN)).toBe(KNOWN[1])
  })

  // ★★ 这条是 2026-08-10 真漏出去的那个 bug。`known` 是"屏幕上画出来的每一条文件行",
  //    而她反复编辑同一个文件是**最常见**的情形 —— 同一个绝对路径出现三次五次。不去重的话
  //    下面那条"好几个候选就不许猜"会把它自己判成歧义,表现是正文里的文件名一个都点不开。
  //    ⚠️ 上面那组"好几个同名的"用的是两个**不同**路径,所以完全没抓到这一路 ——
  //    加用例时别再拿不同路径当"重复"的例子。
  it('★★ 同一个文件被编辑了好几次(同一条路径重复出现)⇒ 照样点得开', () => {
    const repeated = [
      '/Users/me/work/selena/src/mobile/src/chat-view.test.ts',
      '/Users/me/work/selena/src/mobile/src/chat-view.test.ts',
      '/Users/me/work/selena/src/mobile/src/chat-view.test.ts'
    ]
    expect(resolveMention('src/mobile/src/chat-view.test.ts', repeated)).toBe(repeated[0])
    expect(resolveMention('chat-view.test.ts', repeated)).toBe(repeated[0])
  })

  it('重复的那条 + 另一个真的同名文件 ⇒ 仍然算歧义,不猜', () => {
    const mixed = ['/w/a/index.ts', '/w/a/index.ts', '/w/b/index.ts']
    expect(resolveMention('index.ts', mixed)).toBeNull()
  })
})

describe('resolveMention —— 落不到的(反例)', () => {
  it('★ 这段会话没碰过 —— 电脑端能开,手机上刻意开不了', () => {
    expect(resolveMention('package.json', KNOWN)).toBeNull()
  })

  it('★ 尾巴必须卡在分隔符上 —— `view.ts` 不算 `chat-view.ts`', () => {
    expect(resolveMention('view.ts', KNOWN)).toBeNull()
  })

  it('★ 好几个同名的就不许猜', () => {
    const many = [
      '/Users/me/work/selena/src/a/index.ts',
      '/Users/me/work/selena/src/b/index.ts'
    ]
    expect(resolveMention('index.ts', many)).toBeNull()
  })

  it('同名但其中一条写全了路径 —— 写全的那条仍然落得到', () => {
    const many = [
      '/Users/me/work/selena/src/a/index.ts',
      '/Users/me/work/selena/src/b/index.ts'
    ]
    expect(resolveMention('src/a/index.ts', many)).toBe('/Users/me/work/selena/src/a/index.ts')
  })

  it('空的 / 一条都不知道', () => {
    expect(resolveMention('', KNOWN)).toBeNull()
    expect(resolveMention('a.ts', [])).toBeNull()
  })
})

describe('expandHomeMention', () => {
  const HOME = '/Users/me'

  it('`~/foo` → home 下的真实绝对路径', () => {
    expect(expandHomeMention('~/workspace/ops-mcp/docs/x.md', HOME)).toBe(
      '/Users/me/workspace/ops-mcp/docs/x.md'
    )
  })

  it('裸 `~`(没有后续路径)→ 就是 home 本身', () => {
    expect(expandHomeMention('~', HOME)).toBe(HOME)
  })

  it('不是 `~` 开头的原样返回', () => {
    expect(expandHomeMention('src/App.tsx', HOME)).toBe('src/App.tsx')
    expect(expandHomeMention('/tmp/a.png', HOME)).toBe('/tmp/a.png')
  })

  it('`~username` 这种不展开(只认 `~/` 和裸 `~`)', () => {
    expect(expandHomeMention('~other/x.md', HOME)).toBe('~other/x.md')
  })

  it('home 拿不到(空串)⇒ 原样返回,不拼出 `//foo.md` 这种假路径', () => {
    expect(expandHomeMention('~/workspace/x.md', '')).toBe('~/workspace/x.md')
  })
})
