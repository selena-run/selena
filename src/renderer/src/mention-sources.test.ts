// `@` 多源候选的合并(mention-sources.ts)。
//
// 这一份钉的三件事,都是"错了也跑得下去、只是列表开始骗人"的那种:
//  · **空 query 的列表一条非文件候选都不许有** —— 那是 `@` 今天的样子,扩源不该动它;
//  · 排序的主键是**档**不是源 —— 反过来的话,分支名打全了还被压在模糊命中的文件下面;
//  · 每个非文件源**封顶 3** —— 没有它,四个新源就能把文件挤出一屏。

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { mentionApply, mentionKey, mentionText, mergeMentions, SOURCE_MAX, type MentionItem } from './mention-sources'

const ex = (kind: MentionItem['kind'], label: string, meta?: string): MentionItem => ({
  kind,
  value: label,
  label,
  meta
})
const shown = (list: MentionItem[]): string[] => list.map((i) => `${i.kind}:${i.label}`)

describe('mergeMentions —— 空 query', () => {
  it('★ 一条非文件候选都不给 —— 没打字的 @ 还是"这个项目的文件"', () => {
    const out = mergeMentions('', ['src/a.ts', 'src/b.ts'], ['src/main'], [ex('ref', 'main'), ex('task', '写文档')])
    expect(shown(out)).toEqual(['file:a.ts', 'file:b.ts'])
  })

  it('全是空白的 query 同样按空处理', () => {
    expect(shown(mergeMentions('  ', ['a.ts'], ['dir'], [ex('ref', 'main')]))).toEqual(['file:a.ts'])
  })
})

describe('mergeMentions —— 排序', () => {
  it('★ 全等命中的分支压过只是模糊命中的文件', () => {
    const out = mergeMentions('main', ['src/m/a/i/n.ts'], [], [ex('ref', 'main')])
    expect(shown(out)[0]).toBe('ref:main')
  })

  it('★ 同档之内文件在 ref 前面 —— @ 十次有九次要的是文件', () => {
    // `mai` 在两边都是"连续命中名字"(档 0),这时按源的固定次序,文件先出。
    const out = mergeMentions('mai', ['src/main.ts'], [], [ex('ref', 'maint')])
    expect(shown(out)).toEqual(['file:main.ts', 'ref:maint'])
  })

  it('★ 文件夹排在同档文件前面 —— 先给整块,再给其中一个', () => {
    const out = mergeMentions('main', ['src/main.ts'], ['src/main'], [])
    expect(shown(out)).toEqual(['dir:main', 'file:main.ts'])
  })

  it('档比源次序更要紧:名字里连续命中的会话压过只是模糊命中的文件', () => {
    const out = mergeMentions('皮肤', ['皮/肤.ts'], [], [ex('session', '皮肤对比稿')])
    expect(shown(out)).toEqual(['session:皮肤对比稿', 'file:肤.ts'])
  })

  it('同档同源保持传进来的次序(主进程已经排过了,别再洗一遍)', () => {
    const out = mergeMentions('a', ['z/a.ts', 'b/a.ts'], [], [])
    expect(out.map((i) => i.value)).toEqual(['z/a.ts', 'b/a.ts'])
  })

  it('同一源内部:档好的在前,同档短名字在前', () => {
    // `origin/main` 也算**全等**(比的是最后一段)—— 打 `main` 时,远端那条跟本地那条
    // 是同一个意思的两个位置,不该被压到"只是子串命中"的 maintenance 后面去。
    const out = mergeMentions('main', [], [], [ex('ref', 'maintenance'), ex('ref', 'main'), ex('ref', 'origin/main')])
    expect(shown(out)).toEqual(['ref:main', 'ref:origin/main', 'ref:maintenance'])
  })
})

describe('mergeMentions —— 筛与封顶', () => {
  it('★ 上一个查询词留下的文件/目录也要筛掉 —— 主进程那一批总是慢半拍', () => {
    // 打 `@main` 的那一刻,手上的 files/dirs 还是 `@` 空串那一趟的结果(防抖 + 一趟 IPC)。
    const out = mergeMentions('main', ['src/main.ts', 'notes.md'], ['src', 'src/main'], [])
    expect(shown(out)).toEqual(['dir:main', 'file:main.ts'])
  })

  it('没命中的非文件候选不进来', () => {
    const out = mergeMentions('zzz', [], [], [ex('ref', 'main'), ex('task', '写文档')])
    expect(out).toEqual([])
  })

  it(`★ 每个非文件源最多 ${SOURCE_MAX} 条,但四个源各自都有名额`, () => {
    const many = (kind: MentionItem['kind']): MentionItem[] =>
      ['a1', 'a2', 'a3', 'a4', 'a5'].map((n) => ex(kind, `${kind}-${n}`))
    const out = mergeMentions('a', [], ['d1/a', 'd2/a', 'd3/a', 'd4/a'], [
      ...many('ref'),
      ...many('task'),
      ...many('session')
    ])
    for (const kind of ['dir', 'ref', 'task', 'session'] as const) {
      expect(out.filter((i) => i.kind === kind)).toHaveLength(SOURCE_MAX)
    }
  })

  it('★ 文件不封顶 —— 菜单本来就会滚,悄悄少列几条比列得长更坏', () => {
    const files = Array.from({ length: 40 }, (_, i) => `src/a${i}.ts`)
    const out = mergeMentions('a', files, [], [ex('ref', 'a-branch')])
    expect(out.filter((i) => i.kind === 'file')).toHaveLength(40)
  })
})

describe('mentionKey —— React 的 key 和去重键是同一个', () => {
  // ★ 真实现场(用户 2026-09-18,dev 日志里 26 条):待办池 92/93 条是飞书日历同步的,
  //   「早会」天天有,而菜单那时拿 `${kind}:${value}` 当 key ⇒ React 一路刷
  //   `Encountered two children with the same key, task:早会`。症状同 slash 菜单那次
  //   (1af38d3):列表变短时旧行赖在 DOM 里,⌃N/⌃P 够不着那几行僵尸。
  it('★ 同名待办只留一条 —— 屏幕上它俩 label/meta 全一样,写进正文的也是同一句话', () => {
    const tasks = [ex('task', '早会', '进行中'), ex('task', '早会', '进行中'), ex('task', '早会')]
    expect(shown(mergeMentions('早会', [], [], tasks))).toEqual(['task:早会'])
  })

  it('★ 去重在封顶之前 —— 重复项不许吃掉这一源的配额', () => {
    // 两条同名 + 三条不同名。先封顶再去重的话只剩 1~2 行,那是把 key 撞车修成了"列表变短"。
    const tasks = [ex('task', '会'), ex('task', '会'), ex('task', '会议一'), ex('task', '会议二'), ex('task', '会议三')]
    expect(mergeMentions('会', [], [], tasks)).toHaveLength(SOURCE_MAX)
  })

  it('同名**会话**不许被误杀 —— 它有 id,是两条真记录', () => {
    const s = (title: string, id: string): MentionItem => ({ kind: 'session', value: title, label: title, id })
    const out = mergeMentions('排查', [], [], [s('排查', 'a'), s('排查', 'b')])
    expect(out).toHaveLength(2)
    expect(new Set(out.map(mentionKey)).size).toBe(2)
  })

  it('返回值里 key 一律唯一 —— 这是给 React 的保证,不是给某几条路的', () => {
    const list = mergeMentions(
      'a',
      ['a.ts', 'src/a.ts'],
      ['a'],
      [ex('ref', 'a'), ex('ref', 'a'), ex('task', 'a'), ex('task', 'a')]
    )
    expect(new Set(list.map(mentionKey)).size).toBe(list.length)
  })

  it('没有 id 就用 value —— 两者拼出来的形状一致,kind 永远在前', () => {
    expect(mentionKey(ex('task', '早会'))).toBe('task:早会')
    expect(mentionKey({ kind: 'session', value: '标题', label: '标题', id: 's-1' })).toBe('session:s-1')
  })
})

describe('落地分两类', () => {
  it('文件和文件夹变 chip,另外三样写进正文', () => {
    expect(mentionApply('file')).toBe('attach')
    expect(mentionApply('dir')).toBe('attach')
    expect(mentionApply('ref')).toBe('text')
    expect(mentionApply('task')).toBe('text')
    expect(mentionApply('session')).toBe('text')
  })

  it('★ ref 原样写,待办和会话要点明是哪一类', () => {
    expect(mentionText(ex('ref', 'origin/main'))).toBe('origin/main')
    expect(mentionText(ex('task', '写完 P2 文档'))).toBe('待办「写完 P2 文档」')
    expect(mentionText(ex('session', '皮肤对比'))).toBe('之前那段会话「皮肤对比」')
  })

  // ★ 2026-09-18 改口径:写的是**记录路径**,不是 id。原来那个 id 没有任何工具吃得下 ——
  //   `mcp__selena__*` 主对话是有的,但里面没有一条按 sessionId 寻址(search_history 只吃
  //   query)。于是"引用了一段会话"实际是给了她一个读不回来的指针,而她会拿标题去搜、
  //   搜不到还不报错。路径她用 Read/Grep 就能读。
  it('★ 有路径就写路径 —— 这是她唯一读得回来的那个指针', () => {
    const sn: MentionItem = {
      kind: 'session',
      value: '皮肤对比',
      label: '皮肤对比',
      id: 'ab-12',
      path: '/home/me/.claude/projects/-home-me-proj/ab-12.jsonl'
    }
    expect(mentionText(sn)).toBe('之前那段会话「皮肤对比」(会话记录 /home/me/.claude/projects/-home-me-proj/ab-12.jsonl)')
  })

  it('★ 路径优先于 id —— 两个都有时不写 id(她只需要一个能用的)', () => {
    const sn: MentionItem = { kind: 'session', value: 'x', label: 'x', id: 'ab-12', path: '/p/ab-12.jsonl' }
    expect(mentionText(sn)).not.toContain('会话 id')
  })

  it('★ 拿不到路径时退回写 id —— 远程项目就是这一档(控制面算不出对面的 home)', () => {
    const sn: MentionItem = { kind: 'session', value: '皮肤对比', label: '皮肤对比', id: 'ab-12' }
    expect(mentionText(sn)).toBe('之前那段会话「皮肤对比」(会话 id ab-12)')
  })

  it('★ 两个都没有就不写那个括号(空括号比不写更糟:引擎会拿空串去搜)', () => {
    expect(mentionText(ex('session', '皮肤对比'))).not.toContain('(')
    expect(mentionText({ kind: 'session', value: 'x', label: 'x', id: '', path: '' })).toBe('之前那段会话「x」')
  })

  it('id 只影响会话那一档 —— ref/待办照旧不带它', () => {
    expect(mentionText({ kind: 'ref', value: 'main', label: 'main', id: 'sha1' })).toBe('main')
    expect(mentionText({ kind: 'task', value: '写文档', label: '写文档', id: 't-1' })).toBe('待办「写文档」')
  })
})

describe('约定:输入框那一列只认 mention-sources 这一份判据', () => {
  const src = readFileSync(new URL('./chat-views.tsx', import.meta.url), 'utf8')

  it('合并走 mergeMentions,不在组件里自己拼', () => {
    expect(src).toContain('mergeMentions(mentionQuery, mentionFiles, mentionDirs, mentionExtras)')
  })

  it('★ 落地分流问的是 mentionApply,不是在组件里另写一次 kind 判断', () => {
    expect(src).toContain("mentionApply(item.kind) === 'text'")
    // 附件那一枚:文件夹 → project-dir,其余 → project-file。**只此一处** kind→附件的映射。
    // (映射本体在 chat-log.ts 的 pathAttachment,组件里一次都不许自己写。)
    expect(src).toContain("pathAttachment(item.value, item.kind === 'dir')")
    expect(src.match(/kind: 'project-dir'/g)).toBeNull()
  })

  it('★ 会话那一源把 sn.id 带上了(漏掉的话 mentionText 静默退回只有标题那一版)', () => {
    const at = src.indexOf("kind: 'session' as const")
    expect(at).toBeGreaterThan(0)
    expect(src.slice(at, at + 400)).toContain('id: sn.id')
  })

  it('★ 记录路径也带上了 —— 漏掉的话正文静默退回写 id,而 id 没有任何工具吃得下', () => {
    const at = src.indexOf("kind: 'session' as const")
    expect(src.slice(at, at + 600)).toContain('sn.transcriptPath')
  })

  it('五个源每一个都有图标 —— 菜单没有抬头,图标是唯一的分界', () => {
    const table = src.slice(src.indexOf('const MENTION_ICON'), src.indexOf('const MENTION_ICON') + 300)
    for (const kind of ['file:', 'dir:', 'ref:', 'task:', 'session:']) expect(table).toContain(kind)
  })
})
