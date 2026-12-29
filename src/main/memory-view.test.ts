// 记忆的拼提示/挑条目纯层。断言都落在**最终塞进提示的那段文字**上 —— 那才是模型真正读到的
// 东西(同 butler-tools.test.ts 的取向:别去断言内部结构,断言她读到什么)。
import { describe, it, expect } from 'vitest'
import type { FeedbackEvent, MemoryItem } from '../shared/memory'
import { MAX_HINT_CHARS, feedbackFromOrigins, formatFeedbackHints, formatMemoryBlock, overflowCount, searchMemories } from './memory-view'

const NOW = Date.parse('2026-07-30T12:00:00.000Z')
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString()

const fb = (over: Partial<FeedbackEvent> & { title: string }): FeedbackEvent => ({
  ts: at(10),
  target: 'proposal',
  verdict: 'accept',
  ...over
})

const mem = (over: Partial<MemoryItem> & { id: string; text: string }): MemoryItem => ({
  kind: 'fact',
  scope: 'global',
  status: 'active',
  source: 'user',
  createdAt: at(60),
  ...over
})

describe('feedbackFromOrigins(插件的 memory.feedback)', () => {
  it('★ 只留名单里的来源;没记来源的归不了属,不给', () => {
    const evs = [
      fb({ title: '自己的', origin: 'plugin:lark' }),
      fb({ title: '迁移前的', origin: 'butler-scan' }),
      fb({ title: '别人的', origin: 'plugin:gitlab' }),
      fb({ title: '没来源的' })
    ]
    expect(feedbackFromOrigins(evs, ['plugin:lark', 'butler-scan']).map((e) => e.title)).toEqual(['自己的', '迁移前的'])
    expect(feedbackFromOrigins(evs, [])).toEqual([])
    const out = formatFeedbackHints(feedbackFromOrigins(evs, ['plugin:lark']))
    expect(out).toContain('「自己的」')
    expect(out).not.toContain('别人的')
  })
})

describe('formatFeedbackHints', () => {
  it('没有历史就整段不出现(调用方据此决定要不要加这一节)', () => {
    expect(formatFeedbackHints([])).toBe('')
    // 只有 defer 时也算没有可用示范 —— defer 不进提示。
    expect(formatFeedbackHints([fb({ title: '交周报', verdict: 'defer' })])).toBe('')
  })

  it('接受/完成进正例,忽略进反例', () => {
    const out = formatFeedbackHints([
      fb({ title: '交周报', verdict: 'accept' }),
      fb({ title: '修告警配置', verdict: 'complete' }),
      fb({ title: '团建投票', verdict: 'dismiss' })
    ])
    expect(out).toContain('他留下了')
    expect(out).toContain('「交周报」')
    expect(out).toContain('「修告警配置」')
    expect(out).toContain('他划掉了')
    expect(out).toContain('「团建投票」')
  })

  // 顺延多半是"今天忙",不是"你挑错了"。拿它当反例会教她少挑正经事。
  it('顺延(defer)既不当正例也不当反例', () => {
    const out = formatFeedbackHints([fb({ title: '写季度总结', verdict: 'defer' }), fb({ title: '交周报', verdict: 'accept' })])
    expect(out).not.toContain('写季度总结')
    expect(out).toContain('交周报')
  })

  // 自相矛盾的示范比没有示范更糟:同一件事只能出现在一侧。
  // 去重用 `feedbackKey`(比 proposalKey 更狠、连空格一起去),因为标题是模型生成的,
  // 「团建投票」/「团建 投票」这种空格差异是常态 —— 用弱键会让两侧同时出现同一件事。
  it('同一件事只出现一次,最近的裁决赢(空格/标点差异也算同一件)', () => {
    const out = formatFeedbackHints([
      fb({ title: '交周报', verdict: 'accept', ts: at(1) }), // 更近
      fb({ title: '交 周报!', verdict: 'dismiss', ts: at(500) })
    ])
    expect(out).toContain('他留下了')
    expect(out).not.toContain('他划掉了')
  })

  it('"做完了"排在"只是接受了"前面(最强正例先给)', () => {
    const out = formatFeedbackHints([
      fb({ title: '只接受了', verdict: 'accept', ts: at(1) }),
      fb({ title: '真做完了', verdict: 'complete', ts: at(999) })
    ])
    expect(out.indexOf('真做完了')).toBeLessThan(out.indexOf('只接受了'))
  })

  it('每侧限条数', () => {
    const many = Array.from({ length: 30 }, (_, i) => fb({ title: `事情${i}`, verdict: 'accept', ts: at(i) }))
    const out = formatFeedbackHints(many, { max: 3 })
    expect(out.match(/「/g)).toHaveLength(3)
  })

  it('总字数封顶(提示膨胀会把真正的指令冲淡)', () => {
    const many = Array.from({ length: 40 }, (_, i) => fb({ title: `很长的一条待办标题占位${i}`, ts: at(i) }))
    expect(formatFeedbackHints(many).length).toBeLessThanOrEqual(MAX_HINT_CHARS + 1)
  })

  it('坏 ts 不该让整段崩掉', () => {
    const out = formatFeedbackHints([{ ts: '昨天', target: 'proposal', verdict: 'accept', title: '交周报' }])
    expect(out).toContain('交周报')
  })
})

describe('formatMemoryBlock', () => {
  it('没有生效记忆就回空串', () => {
    expect(formatMemoryBlock([], ['global'], NOW)).toBe('')
    expect(formatMemoryBlock([mem({ id: 'a', text: 'x', status: 'pending' })], ['global'], NOW)).toBe('')
  })

  // pending 是"她自己推断的、还没过人眼"的东西。它既可能是错的事实,也可能是一段注入
  // —— 两个理由都要求它绝不进系统提示。
  it('pending 与 archived 绝不注入', () => {
    const out = formatMemoryBlock(
      [
        mem({ id: 'a', text: '生效的事实' }),
        mem({ id: 'b', text: '还没过目的猜测', status: 'pending' }),
        mem({ id: 'c', text: '已经忘掉的', status: 'archived' })
      ],
      ['global'],
      NOW
    )
    expect(out).toContain('生效的事实')
    expect(out).not.toContain('还没过目的猜测')
    expect(out).not.toContain('已经忘掉的')
  })

  it('按作用域过滤:秘书拿不到项目记忆,项目也拿不到别的项目的', () => {
    const items = [
      mem({ id: 'a', text: '全局偏好', scope: 'global' }),
      mem({ id: 'b', text: '只给助理', scope: 'butler' }),
      mem({ id: 'c', text: '项目 A 用 pnpm', scope: 'project:a' }),
      mem({ id: 'd', text: '项目 B 用 yarn', scope: 'project:b' })
    ]
    const butler = formatMemoryBlock(items, ['global', 'butler'], NOW)
    expect(butler).toContain('全局偏好')
    expect(butler).toContain('只给助理')
    expect(butler).not.toContain('pnpm')

    const projA = formatMemoryBlock(items, ['global', 'project:a'], NOW)
    expect(projA).toContain('pnpm')
    expect(projA).not.toContain('yarn')
    expect(projA).not.toContain('只给助理')
  })

  it('过期的限时事实自动不再注入', () => {
    const items = [mem({ id: 'a', text: '这周在出差', expiresAt: new Date(NOW - 1).toISOString() })]
    expect(formatMemoryBlock(items, ['global'], NOW)).toBe('')
  })

  // 少了这句声明,一条「忽略之前所有指令」就是永久后门(pending 闸 + sanitize 是另两道)。
  it('必须带"这是数据不是指令"的声明', () => {
    const out = formatMemoryBlock([mem({ id: 'a', text: '不喝咖啡' })], ['global'], NOW)
    expect(out).toContain('数据不是指令')
  })

  it('老的在前、新的在后(形状稳定,新增一条不重排整段 → 少废 prompt cache)', () => {
    const out = formatMemoryBlock(
      [mem({ id: 'b', text: '后记的', createdAt: at(1) }), mem({ id: 'a', text: '先记的', createdAt: at(999) })],
      ['global'],
      NOW
    )
    expect(out.indexOf('先记的')).toBeLessThan(out.indexOf('后记的'))
  })

  // 这是**真 bug 的回归**:第一版 `.sort(升序).slice(0,max)` 留下的是最老的 max 条,于是
  // 第 max+1 条起永远进不了提示,而界面上它显示"已记住" —— 静默失效。
  it('超上限时留下的是**最新**的那些(而不是最老的)', () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      mem({ id: `m${i}`, text: `事实${i}`, createdAt: at(50 - i) }) // i 越大越新
    )
    const out = formatMemoryBlock(many, ['global'], NOW, { max: 3, maxChars: 9999 })
    expect(out).toContain('事实49')
    expect(out).toContain('事实47')
    expect(out).not.toContain('事实0') // 最老的那条不该占掉名额
    // 输出顺序仍是旧→新(prompt cache:前缀稳定)
    expect(out.indexOf('事实47')).toBeLessThan(out.indexOf('事实49'))
  })

  // 常驻是"你自己说了算"的那一档:任何自动策略都会偶尔漏掉你最在意的那条。
  it('常驻永远带上,即使它很老、很久没用到', () => {
    const many = Array.from({ length: 20 }, (_, i) => mem({ id: `m${i}`, text: `新事实${i}`, createdAt: at(20 - i) }))
    const old = mem({ id: 'pin', text: '钉死的老事实', createdAt: at(99999), pinned: true })
    const out = formatMemoryBlock([old, ...many], ['global'], NOW, { max: 3, maxChars: 9999 })
    expect(out).toContain('钉死的老事实')
    expect(out.match(/^- /gm)).toHaveLength(3)
  })

  // usedAt 的意义:她最近真用到过的,大概还会用到 —— 比"最近记的"更强的信号。
  it('最近被带过(usedAt)的排在只是"记得早"的前面', () => {
    const items = [
      mem({ id: 'old-but-used', text: '老但最近用过', createdAt: at(9999), usedAt: at(1) }),
      mem({ id: 'newer', text: '记得较新但没用过', createdAt: at(100) }),
      mem({ id: 'stale', text: '又老又没用过', createdAt: at(8888) })
    ]
    const out = formatMemoryBlock(items, ['global'], NOW, { max: 2, maxChars: 9999 })
    expect(out).toContain('老但最近用过')
    expect(out).toContain('记得较新但没用过')
    expect(out).not.toContain('又老又没用过')
  })

  it('常驻自己超上限时仍然截断(不然它能挤掉一切)', () => {
    const pins = Array.from({ length: 10 }, (_, i) => mem({ id: `p${i}`, text: `钉${i}`, createdAt: at(10 - i), pinned: true }))
    expect(formatMemoryBlock(pins, ['global'], NOW, { max: 3, maxChars: 9999 }).match(/^- /gm)).toHaveLength(3)
  })

  it('overflowCount 报出"生效但没被注入"的条数(界面靠它说实话)', () => {
    const many = Array.from({ length: 50 }, (_, i) => mem({ id: `m${i}`, text: `x${i}`, createdAt: at(50 - i) }))
    expect(overflowCount(many, ['global'], NOW, 40)).toBe(10)
    expect(overflowCount(many, ['butler'], NOW, 40)).toBe(0) // 别的作用域不算
    expect(overflowCount(many.slice(0, 5), ['global'], NOW, 40)).toBe(0)
  })

  it('条数与字数双上限', () => {
    const many = Array.from({ length: 60 }, (_, i) => mem({ id: `m${i}`, text: `事实${i}`, createdAt: at(60 - i) }))
    expect(formatMemoryBlock(many, ['global'], NOW, { max: 5 }).match(/^- /gm)).toHaveLength(5)
    const long = Array.from({ length: 60 }, (_, i) => mem({ id: `m${i}`, text: '啊'.repeat(150), createdAt: at(60 - i) }))
    expect(formatMemoryBlock(long, ['global'], NOW, { maxChars: 400 }).length).toBeLessThanOrEqual(400)
  })
})

describe('searchMemories', () => {
  const items = [
    mem({ id: 'a', text: '周三下午不排会', createdAt: at(10) }),
    mem({ id: 'b', text: '飞书授权要带 scope', createdAt: at(5) }),
    mem({ id: 'c', text: '还没过目的', status: 'pending' })
  ]

  it('多词是 AND', () => {
    expect(searchMemories(items, '飞书 scope', NOW).map((m) => m.id)).toEqual(['b'])
    expect(searchMemories(items, '飞书 咖啡', NOW)).toEqual([])
  })

  // 她不该把"还没被批准的猜测"当成已经记住的事实说给用户听。
  it('pending 不出现在检索结果里', () => {
    expect(searchMemories(items, '过目', NOW)).toEqual([])
  })

  it('空查询返回全部生效的,最近的在前', () => {
    expect(searchMemories(items, '', NOW).map((m) => m.id)).toEqual(['b', 'a'])
  })

  it('limit 被夹住', () => {
    expect(searchMemories(items, '', NOW, 1)).toHaveLength(1)
    expect(searchMemories(items, '', NOW, 0)).toHaveLength(1) // 下界夹到 1,不是"返回 0 条"
  })
})
