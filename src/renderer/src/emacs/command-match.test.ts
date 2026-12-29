// M-x 排序的闸。
//
// ⚠️ 用例里的命令一律**自己造**,不从 COMMANDS 取 —— 那张表的中文名会随文案调整而变,
// 拿真实条目当靶子的话,改一句文案就会红一片,而红的不是这个排序器。
// 只有最后那一组「跟真实命令表对得上」是故意读真表的,它验的是"这套规则在真数据上不炸"。

import { describe, expect, it } from 'vitest'
import {
  RECENT_MAX,
  coerceRecentCommands,
  noteCommandUsed,
  rankCommands
} from './command-match'
import { COMMANDS, isCommandId, type Command, type CommandId } from '../../../shared/commands'

function cmd(id: string, label: string): Command {
  return { id: id as CommandId, label, layers: ['global'], bindable: true, deliver: 'channel' }
}

const SAMPLE: Command[] = [
  cmd('git-push', '推送(push,要按两下确认)'),
  cmd('git-pull', '拉取(pull,只允许快进)'),
  cmd('save-file', '保存文件(代码编辑器)'),
  cmd('new-tab', '新建对话'),
  cmd('close-tab', '关闭当前对话')
]

const ids = (out: Command[]): string[] => out.map((c) => c.id)

describe('rankCommands —— 打了什么', () => {
  it('★ 中文名里连续出现的排最前', () => {
    expect(ids(rankCommands('保存', SAMPLE))[0]).toBe('save-file')
    expect(ids(rankCommands('推送', SAMPLE))[0]).toBe('git-push')
  })

  it('★ 英文 id 也能打 —— 他脑子里常常是 git 命令名', () => {
    expect(ids(rankCommands('push', SAMPLE))).toContain('git-push')
    expect(ids(rankCommands('save-file', SAMPLE))[0]).toBe('save-file')
  })

  it('★ 拼音打得中中文名(兜底档)', () => {
    // 「新建对话」= xjdh
    expect(ids(rankCommands('xjdh', SAMPLE))).toContain('new-tab')
  })

  it('★ 中文名的直接命中要赢过英文 id 的命中', () => {
    // 「拉取(pull…)」中文名里有「拉取」;而 'git-pull' 的 id 里有 'pull'。
    // 打「拉取」时中文那条必须排前面 —— 档次 0 vs 档次 1。
    const out = ids(rankCommands('拉取', SAMPLE))
    expect(out[0]).toBe('git-pull')
  })

  it('打不中的一条都不给', () => {
    expect(rankCommands('这四个字都不在', SAMPLE)).toEqual([])
  })

  // 2026-11-13:老版本连空格当一整串比,id 是 `git-push`,「git push」全灭。
  it('★ 空格分词,词与词 AND', () => {
    expect(ids(rankCommands('git push', SAMPLE))).toEqual(['git-push'])
    expect(ids(rankCommands('push git', SAMPLE))).toEqual(['git-push'])
    expect(ids(rankCommands('close 对话', SAMPLE))).toEqual(['close-tab'])
  })

  it('★ 一个词中 id、一个词中中文名也算', () => {
    expect(ids(rankCommands('git 推送', SAMPLE))).toEqual(['git-push'])
  })

  it('多词按最勉强的那个词定档:两个词都在中文名里连续命中的排前面', () => {
    // 「新建 对话」:close-tab 的中文名里没有「新建」⇒ 被 AND 刷掉。
    // 「对话 tab」:new-tab / close-tab 都是 对话(档 1)+ tab(档 2),同档同和 ⇒ 保持登记表顺序。
    expect(ids(rankCommands('新建 对话', SAMPLE))).toEqual(['new-tab'])
    expect(ids(rankCommands('对话 tab', SAMPLE))).toEqual(['new-tab', 'close-tab'])
  })

  it('结果稳定 —— 同样的输入永远同样的顺序', () => {
    expect(ids(rankCommands('t', SAMPLE))).toEqual(ids(rankCommands('t', SAMPLE)))
  })

  it('limit 截断', () => {
    expect(rankCommands('', SAMPLE, { limit: 2 })).toHaveLength(2)
  })
})

describe('rankCommands —— 最近用过的', () => {
  it('★ 空 query 时给的是「我刚才干过啥」,不是登记表顺序', () => {
    const out = ids(rankCommands('', SAMPLE, { recent: ['close-tab' as CommandId] }))
    expect(out[0]).toBe('close-tab')
  })

  it('空 query 且没有历史 → 登记表顺序', () => {
    expect(ids(rankCommands('', SAMPLE))).toEqual(ids(SAMPLE.map((c) => c)))
  })

  it('★ 同档次内最近用过的排前面', () => {
    // 'git-push' 与 'git-pull' 的 id 都含 'git',同档次。
    const out = ids(rankCommands('git', SAMPLE, { recent: ['git-pull' as CommandId] }))
    expect(out[0]).toBe('git-pull')
  })

  it('★★ 最近用过**不能**盖过匹配质量 —— 否则面板没法预测', () => {
    // 打「保存」:save-file 是中文名直接命中(档 0)。即便 close-tab 是刚用过的,
    // 它压根不匹配,更不该冒到前面来。
    const out = ids(rankCommands('保存', SAMPLE, { recent: ['close-tab' as CommandId] }))
    expect(out[0]).toBe('save-file')
    expect(out).not.toContain('close-tab')
  })

  it('历史里有不认识的 id 不影响排序', () => {
    const out = ids(rankCommands('', SAMPLE, { recent: ['早就删掉的命令' as CommandId] }))
    expect(out).toEqual(ids(SAMPLE))
  })
})

describe('noteCommandUsed', () => {
  // 这一组用的是**假 id**('a' / 'b' / 'c')—— 它测的是数组操作,与命令表无关,
  // 拿真 id 反而会让人以为它在验命令表。TS 那边要走 unknown 才转得过去。
  const fake = (...ids: string[]): CommandId[] => ids as unknown as CommandId[]

  it('顶到最前', () => {
    expect(noteCommandUsed(fake('a', 'b'), fake('c')[0])).toEqual(['c', 'a', 'b'])
  })

  it('★ 去重 —— 连按同一条不该把历史刷成五个它', () => {
    let r: CommandId[] = []
    for (let i = 0; i < 5; i++) r = noteCommandUsed(r, 'a' as CommandId)
    expect(r).toEqual(['a'])
  })

  it('已经在历史里的会被提到最前,不是留在原地', () => {
    expect(noteCommandUsed(fake('a', 'b', 'c'), fake('c')[0])).toEqual(['c', 'a', 'b'])
  })

  it(`封顶 ${RECENT_MAX} 条`, () => {
    let r: CommandId[] = []
    for (let i = 0; i < RECENT_MAX + 10; i++) r = noteCommandUsed(r, `cmd${i}` as CommandId)
    expect(r).toHaveLength(RECENT_MAX)
  })
})

describe('coerceRecentCommands —— 存档不可信', () => {
  it('认识的留下,顺序不动', () => {
    expect(coerceRecentCommands(['git-push', 'new-tab'], isCommandId)).toEqual([
      'git-push',
      'new-tab'
    ])
  })

  it('不认识的 / 非字符串 / 重复的丢掉', () => {
    expect(
      coerceRecentCommands(['git-push', '早就删了', 42, null, 'git-push'], isCommandId)
    ).toEqual(['git-push'])
  })

  it('不是数组就给空表,不抛', () => {
    expect(coerceRecentCommands(null, isCommandId)).toEqual([])
    expect(coerceRecentCommands('git-push', isCommandId)).toEqual([])
  })

  it('超长截断', () => {
    const raw = Array.from({ length: 200 }, () => 'git-push')
    expect(coerceRecentCommands(raw, isCommandId).length).toBeLessThanOrEqual(RECENT_MAX)
  })
})

describe('在真实命令表上不炸', () => {
  it('每条命令都能被它自己的中文名打出来', () => {
    for (const c of COMMANDS) {
      // 取中文名里前两个字当 query —— 用户实际就是这么打的。
      const q = c.label.slice(0, 2)
      const out = rankCommands(q, COMMANDS, { limit: COMMANDS.length })
      expect(out.map((x) => x.id), `「${q}」打不出 ${c.id}`).toContain(c.id)
    }
  })

  // ⚠️ 这条抓出过一个真缺陷:`pick-mode` 是 `pick-model` 的前缀,两条在「id 连续子串」
  // 那一档并列,于是打全 `pick-mode` 时先冒出来的是 `pick-model`。修法是加一个「精确等于」
  // 档(见 command-match.ts 的 tierOf)。别把这条改松。
  it('★ 每条命令都能被它自己的 id 打出来,而且是第一条', () => {
    for (const c of COMMANDS) {
      const out = rankCommands(c.id, COMMANDS, { limit: COMMANDS.length })
      expect(out[0]?.id, `id 打自己却不是第一条:${c.id}`).toBe(c.id)
    }
  })

  it('★ 每条命令都能被它自己的完整中文名打出来,而且是第一条', () => {
    for (const c of COMMANDS) {
      const out = rankCommands(c.label, COMMANDS, { limit: COMMANDS.length })
      expect(out[0]?.id, `中文名打自己却不是第一条:${c.id}`).toBe(c.id)
    }
  })

  it('空 query 给全表(不超过 limit)', () => {
    expect(rankCommands('', COMMANDS, { limit: 999 })).toHaveLength(COMMANDS.length)
  })
})
