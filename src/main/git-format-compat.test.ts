// git 输出 / 状态文件的**跨版本格式**。本机和 CI 的 git 不是一个版本(2026-10-31:本机 2.43,
// CI 的 ubuntu-latest 2.56),真跑 git 的那些用例只能验到「当前这台的 git 写出来的样子」——
// 本机永远验不到新格式,CI 上永远验不到旧格式。这里把两种原文都写死喂进解析器。
//
// 2.56 的两处变化(都是实测原文,见 git-ipc.test.ts / git-state.test.ts 在 CI 上的红):
//  ① bisect 的术语加了引号:`is the first 'bad' commit`、`# first 'bad' commit: [...]`;
//  ② rebase todo 的标题前面多了 `# `:`pick <oid> # 标题`。
// 不认新格式的后果都是**静默**的:bisect 永远不说"找到了",进行中的 rebase 每条标题带个 `# `。

import { describe, expect, it } from 'vitest'
import { parseBisectLog } from '../shared/git'
import { bisectSay } from './git-ipc/bisect-clone-config'
import { parseTodo } from './git-sequencer'

const SHA = '4bdf014e12825ae099f06a27e6abcce578b24e7b'

const bisectLog = (firstLine: string): string =>
  [
    "git bisect start '-q'",
    '# bad: [561eef8fee7d0caf74b51fd3caec338f49126689] 第4条',
    'git bisect bad 561eef8fee7d0caf74b51fd3caec338f49126689',
    '# good: [c89eb4de39f7d704153b5cec704d994d147e76b7] 第1条',
    'git bisect good c89eb4de39f7d704153b5cec704d994d147e76b7',
    `# bad: [${SHA}] 第3条`,
    `git bisect bad ${SHA}`,
    firstLine
  ].join('\n')

describe('bisect 的「第一条坏的」—— 新旧两种写法都认', () => {
  it.each([
    ['git ≤ 2.4x', `# first bad commit: [${SHA}] 第3条`],
    ['git 2.56', `# first 'bad' commit: [${SHA}] 第3条`]
  ])('BISECT_LOG 账本(%s)', (_v, line) => {
    const t = parseBisectLog(bisectLog(line))
    expect(t.firstBad).toBe(SHA)
    expect(t.firstBadSubject).toBe('第3条')
    // 结论那一行不算一笔 bad 标记(两笔 `# bad:`)。
    expect(t.bad).toBe(2)
  })

  it.each([
    ['git ≤ 2.4x', `${SHA} is the first bad commit\ncommit ${SHA}`],
    ['git 2.56', `${SHA} is the first 'bad' commit\ncommit ${SHA}`]
  ])('bisect good/bad 的命令输出(%s)', (_v, out) => {
    expect(bisectSay(out)).toContain('第一条坏的')
    expect(bisectSay(out)).toContain('按 r')
  })
})

describe('rebase todo 的标题 —— 新旧两种写法都认', () => {
  it.each([
    ['git ≤ 2.4x', `pick ${SHA} 修了个 BUG`],
    ['git 2.56', `pick ${SHA} # 修了个 BUG`]
  ])('%s', (_v, line) => {
    expect(parseTodo(`${line}\n\n# Rebase abc..def onto abc\n`)).toEqual([{ cmd: 'pick', oid: SHA, subject: '修了个 BUG' }])
  })

  it('只剥「井号 + 空格」:老格式里以 #123 开头的标题原样保留', () => {
    expect(parseTodo(`pick ${SHA} #123 修 issue`)[0].subject).toBe('#123 修 issue')
  })
})
