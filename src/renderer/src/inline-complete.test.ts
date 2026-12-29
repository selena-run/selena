// 行内补全的判据(inline-complete.ts)。
//
// 这一份钉的是"菜单该不该弹"。弹错的症状有两种,严重程度差着一个数量级:
//  · `@` 弹错 = 多一个可忽略的建议;
//  · `/` 弹错 = **回车会改写正文**(把一整句话换成 `/name `)。
// 所以 `/` 那几条边界是这个文件里最要紧的部分。

import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { matchAny, matchMention, matchSlash, triggerKey } from './inline-complete'

describe('matchMention —— `@` 项目文件', () => {
  it('行首、句中、中文后面都弹(2026-09-09 用户拍板:不判前面是什么)', () => {
    expect(matchMention('@ma', 3)).toEqual({ token: 'ma', start: 0, end: 3 })
    expect(matchMention('看下 @ma', 6)).toEqual({ token: 'ma', start: 3, end: 6 })
    // 中文句子字与字之间没有空格 —— 老判据(`\s` / `[^\w]`)正是死在这儿。
    expect(matchMention('帮我看下@main.ts', 12)).toEqual({ token: 'main.ts', start: 4, end: 12 })
  })

  it('裸 `@` 也弹(空查询 = 列全部)', () => {
    expect(matchMention('@', 1)).toEqual({ token: '', start: 0, end: 1 })
  })

  it('邮箱地址照样弹 —— 这是**认过的代价**,不是 bug', () => {
    // 菜单不吞按键、不改正文;不点选项的话 `@` 原样留在文本里。
    expect(matchMention('test@example.com', 16)).toEqual({ token: 'example.com', start: 4, end: 16 })
  })

  it('空白隔断 / 光标在 @ 前面 → 不弹', () => {
    expect(matchMention('@ma 后面', 6)).toBeNull()
    expect(matchMention('@ma', 0)).toBeNull()
    expect(matchMention('没有引导符', 5)).toBeNull()
  })

  it('取的是光标前**最后一个** @', () => {
    expect(matchMention('@a@b', 4)).toEqual({ token: 'b', start: 2, end: 4 })
  })
})

describe('matchSlash —— `/` 斜杠命令', () => {
  it('只在正文最开头弹', () => {
    expect(matchSlash('/comp', 5)).toEqual({ token: 'comp', start: 0, end: 5 })
    expect(matchSlash('/', 1)).toEqual({ token: '', start: 0, end: 1 })
  })

  it('★ 正文里的斜杠一律不弹 —— 选中会改写正文,弹错的代价和 `@` 不对称', () => {
    for (const [text, caret] of [
      ['看 src/main/', 11],
      ['and/or', 6],
      ['9/17 的会', 4],
      ['https://x.com/a', 15],
      [' /comp', 6] // 前面有空格 = 不是第 0 个字符
    ] as [string, number][]) {
      expect(matchSlash(text, caret), `${text} 不该弹`).toBeNull()
    }
  })

  it('★ 光标越过第一个 token 就关 —— 否则一按回车整句话被换成 `/name `', () => {
    const text = '/archify 帮我画一张'
    expect(matchSlash(text, 8)).toEqual({ token: 'archify', start: 0, end: 8 }) // 还在 token 末尾
    expect(matchSlash(text, 9)).toBeNull() // 空格之后:在打参数了
    expect(matchSlash(text, text.length)).toBeNull()
  })
})

describe('matchAny —— 两个源的选举', () => {
  it('`/` 先问:开头那一段归命令', () => {
    expect(matchAny('/comp', 5)).toEqual({ kind: 'slash', trigger: { token: 'comp', start: 0, end: 5 } })
  })

  it('★ 打了空格之后 `/` 让位,后半句的 `@` 照常弹文件菜单', () => {
    // 这一条是两个源能共存的全部理由:`/archify @src/main.ts` 得两段都好使。
    const text = '/archify @src/ma'
    const r = matchAny(text, text.length)
    expect(r?.kind).toBe('file')
    expect(r?.trigger).toEqual({ token: 'src/ma', start: 9, end: 16 })
  })

  it('都抠不出 → null(菜单关)', () => {
    expect(matchAny('普通一句话', 5)).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 结构约定。判据搬出来之后,最容易发生的退化是"在 chat-views 里又长出第二条" ——
// 那种退化 tsc 看不见、单测也看不见(这个文件里的函数照样全绿),只在界面上表现为
// "`@` 在某些位置弹某些位置不弹",而那正是 2026-09-09 已经拍板过一次的事。
// 照 main/agent-translate.test.ts 里那条「两条驱动同一个出口」的路子,拿源码钉住。
// ─────────────────────────────────────────────────────────────────────────────
describe('约定:输入框只认 inline-complete 这一份判据', () => {
  const src = readFileSync(new URL('./chat-views.tsx', import.meta.url), 'utf8')

  it('走 matchAny,不自己写正则', () => {
    expect(src).toContain('matchAny(value, caret)')
    // `@([^\s@]*)$` 是搬走之前那一条。它要是又出现在组件里,说明有人就地复制了一份。
    expect(src).not.toContain('@([^')
  })

  it('两个源共用同一块菜单的样式', () => {
    // 它们占屏幕上的同一格(`.mention__menu`,同一时刻只开一块)—— 长得不一样是缺陷。
    expect(src.match(/className="mention__menu"/g)?.length).toBe(2)
  })

  it('★ mentionOpenRef 报的是"有没有菜单开着",不是"`@` 开着没有"', () => {
    // 它只有一个消费者:App 里那条「录音中按 Esc 给候选列表让路」。只认 `@` 的话,
    // `/` 菜单开着时按 Esc 会先把录音停掉 —— 而菜单还在。
    expect(src).toContain('mentionOpenRef.current = complete != null')
  })
})

describe('triggerKey —— Esc 抑制的身份', () => {
  it('起点 + 查询词;改一个字或挪一下光标身份就变', () => {
    expect(triggerKey({ token: 'ma', start: 3, end: 5 })).toBe('3:ma')
    // 同一个位置、不同的词 → 不同身份(菜单该回来)
    expect(triggerKey({ token: 'mai', start: 3, end: 6 })).not.toBe('3:ma')
    // 同一个词、不同的位置 → 也是不同身份
    expect(triggerKey({ token: 'ma', start: 4, end: 6 })).not.toBe('3:ma')
    // `end` 不参与:它是光标,而"同一个 token"不该因为选区变化就换身份。
    expect(triggerKey({ token: 'ma', start: 3, end: 99 })).toBe('3:ma')
  })
})
