import { describe, expect, it } from 'vitest'
import type { OrgTask } from './tasks'
import type { TaskProject } from './task-sched'
import {
  MENTION_WEIGHT,
  buildProjectPrompt,
  coerceGuessStore,
  groupKey,
  learnRepoLinks,
  localGuess,
  parseProjectReply,
  pendingGuessGroups,
  projectsSig,
  readmeBlurb,
  repoNames,
  resolveGuesses,
  tagMentions,
  untaggedGroups,
  type GuessGroup,
  type ProjectGuessStore,
  type RepoInfo
} from './task-project-guess'

const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

// 判据来自 e2e/labs/_task-project-signals.mjs / _task-project-guess-bench.mjs 在他真数据上量到的东西
// (2026-11-18):5 个项目标签、549 条待办只有 23 条挂了;本地线索能定 3/21 组,其余交给模型。

const P = (tag: string): TaskProject => ({ tag, color: '#888' })
const PROJECTS = [P('多云'), P('履约'), P('AI 网关'), P('小需求/Bug')]

const task = (over: Partial<OrgTask> & { id: string; title: string }): OrgTask => ({
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  source: { kind: 'manual' },
  ...over
})
const cal = (over: Partial<OrgTask> & { id: string; title: string }): OrgTask => task({ source: { kind: 'feishu-calendar' }, mirror: MEETING_MIRROR, ...over } as OrgTask)

const repo = (id: string, name: string, readme?: string): RepoInfo => ({ id, name, names: repoNames(name, `/x/${name}`), ...(readme ? { readme } : {}) })
const group = (t: OrgTask, ...more: OrgTask[]): GuessGroup => ({ key: groupKey(t), sample: t, ids: [t.id, ...more.map((m) => m.id)] })
const NO_CTX = { projects: PROJECTS, repos: [] as RepoInfo[], links: new Map(), overlap: new Map() }

describe('名字提及', () => {
  it('写着项目名就直接定 —— 空格、大小写都不挑', () => {
    expect(tagMentions('验收一下ai网关相关内容', PROJECTS)).toEqual(['AI 网关'])
    expect(localGuess(group(cal({ id: 'a', title: '多云站会' })), NO_CTX)).toEqual({ tag: '多云', by: 'name', why: '写着「多云」' })
  })

  it('提到两个项目 ⇒ 本地不定,交给模型(「近期规划:多云、AI 网关」那种)', () => {
    expect(localGuess(group(task({ id: 'a', title: '近期规划', notes: '多云启动;falcon 进 AI 网关' })), NO_CTX)).toBeNull()
  })

  it('他说过「不是」的那个标签不会再被名字线索给回来', () => {
    expect(localGuess(group(cal({ id: 'a', title: '多云站会' })), NO_CTX, ['多云'])).toBeNull()
  })

  it('ASCII 仓库名要整词:cmp 不认 cmpt', () => {
    const r = repo('r1', 'cmp')
    const links = new Map([['r1', { tag: '多云', weight: 30, share: 1 }]])
    const ctx = { ...NO_CTX, repos: [r], links }
    expect(localGuess(group(task({ id: 'a', title: '看下 cmpt 报表' })), ctx)).toBeNull()
    expect(localGuess(group(task({ id: 'a', title: '看下 cmp 报表' })), ctx)?.tag).toBe('多云')
  })
})

describe('仓库线索', () => {
  it('版本号后缀去掉也算名字:falcon-5 认 falcon', () => {
    expect(repoNames('falcon-5', '/x/falcon-5')).toContain('falcon')
  })

  it('仓库 → 项目要有主导:占比不到七成不算关联', () => {
    const r = repo('r1', 'Orbit')
    const tasks = [
      task({ id: 'a', title: 'x', userTags: ['履约'] }),
      task({ id: 'b', title: 'y', userTags: ['多云'] })
    ]
    const even = new Map([
      ['a', new Map([['r1', 60]])],
      ['b', new Map([['r1', 40]])]
    ])
    expect(learnRepoLinks(tasks, even, [r], PROJECTS).get('r1')).toBeUndefined()
    const lopsided = new Map([
      ['a', new Map([['r1', 90]])],
      ['b', new Map([['r1', 10]])]
    ])
    expect(learnRepoLinks(tasks, lopsided, [r], PROJECTS).get('r1')).toMatchObject({ tag: '履约', weight: 90 })
  })

  it('已归项目的待办里提到仓库,每条折 MENTION_WEIGHT 分钟(时间线空的时候唯一的来源)', () => {
    const r = repo('r1', 'falcon-5')
    const tasks = [task({ id: 'a', title: '检查falcon在新集群上的挂载保护', userTags: ['AI 网关'] })]
    expect(learnRepoLinks(tasks, new Map(), [r], PROJECTS).get('r1')).toEqual({ tag: 'AI 网关', weight: MENTION_WEIGHT, share: 1 })
  })

  it('自己的钟大多落在一个有关联的仓库里 ⇒ 按那个仓库归', () => {
    const r = repo('r1', 'Orbit')
    const links = new Map([['r1', { tag: '履约', weight: 112, share: 0.96 }]])
    const t = task({ id: 'a', title: '接入 Apollo' })
    const overlap = new Map([['a', new Map([['r1', 40]])]])
    expect(localGuess(group(t), { ...NO_CTX, repos: [r], links, overlap })?.tag).toBe('履约')
    // 不到 15 分钟:可能只是顺手开了一下,不算
    const thin = new Map([['a', new Map([['r1', 10]])]])
    expect(localGuess(group(t), { ...NO_CTX, repos: [r], links, overlap: thin })).toBeNull()
  })
})

describe('分组 / 要不要判', () => {
  it('日历会议按标题归一组(备注每周不一样也是同一个会);手动待办按 标题+备注', () => {
    expect(groupKey(cal({ id: 'a', title: '早会', notes: '本周 A' }))).toBe(groupKey(cal({ id: 'b', title: '早会', notes: '本周 B' })))
    expect(groupKey(task({ id: 'a', title: '对齐', notes: '问容量' }))).not.toBe(groupKey(task({ id: 'b', title: '对齐', notes: '问预算' })))
  })

  it('只收在办、没挂项目、没进回收站的', () => {
    const gs = untaggedGroups(
      [
        task({ id: 'a', title: '在办' }),
        task({ id: 'b', title: '办完了', state: 'DONE' }),
        task({ id: 'c', title: '挂了项目', userTags: ['多云'] }),
        task({ id: 'd', title: '删了', deletedAt: '2026-11-02T00:00:00.000Z' })
      ],
      ['TODO'],
      PROJECTS
    )
    expect(gs.map((g) => g.ids)).toEqual([['a']])
  })

  it('同名会议他亲手定过(byTitle)⇒ 不判,同名继承会管', () => {
    const g = group(cal({ id: 'a', title: '多云站会' }))
    expect(pendingGuessGroups([g], {}, PROJECTS, { 多云站会: '多云' })).toEqual([])
    // byTitle 指向的标签已经删了 ⇒ 那条记录不算数,照判
    expect(pendingGuessGroups([g], {}, PROJECTS, { 多云站会: '已删的项目' })).toEqual([g])
  })

  it('判过没猜出来的,项目表不变就不再问;加了 / 删了项目才重判', () => {
    const g = group(task({ id: 'a', title: '填写周报' }))
    const store: ProjectGuessStore = { [g.key]: { sig: projectsSig(PROJECTS), at: 'x' } }
    expect(pendingGuessGroups([g], store, PROJECTS, {})).toEqual([])
    expect(pendingGuessGroups([g], store, [...PROJECTS, P('基础运维')], {})).toEqual([g])
  })

  it('猜的那个标签被删了 ⇒ 重判,而且这期间不给出去', () => {
    const g = group(task({ id: 'a', title: 'x' }))
    const store: ProjectGuessStore = { [g.key]: { sig: 'old', at: 'x', guess: { tag: '已删', by: 'model', why: 'w' } } }
    expect(pendingGuessGroups([g], store, PROJECTS, {})).toEqual([g])
    expect(resolveGuesses([g], store, PROJECTS)).toEqual({})
  })

  it('一组的猜测发给组里每一条', () => {
    const a = cal({ id: 'a', title: 'Q4 攻坚' })
    const b = cal({ id: 'b', title: 'Q4 攻坚' })
    const g = group(a, b)
    const guess = { tag: '多云', by: 'model' as const, why: 'w' }
    expect(resolveGuesses([g], { [g.key]: { sig: 's', at: 'x', guess } }, PROJECTS)).toEqual({ a: guess, b: guess })
  })
})

describe('prompt(喂出去的东西)', () => {
  const t = cal({
    id: 'task-secret-id',
    title: '多活评审',
    notes: '见[方案](https://x.cn/doc) https://vc.feishu.cn/j/1?disposable_login_token=eyJabc',
    sourceInfo: '会议链接 https://vc.feishu.cn/j/2',
    scheduled: '2026-11-18T02:00:00.000Z'
  })
  const p = buildProjectPrompt(
    [{ group: group(t), repeat: 3, rejected: ['小需求/Bug'] }],
    PROJECTS,
    new Map([['多云', ['恢复线上的 alert-ruler']]]),
    [repo('r1', 'Orbit', '订单履约系统')],
    new Map([['r1', { tag: '履约', weight: 112, share: 0.96 }]])
  )

  // ★★ 飞书会议链接里的 disposable_login_token 是登录票据 —— 一个字都不能出去。
  it('URL(连同里面的登录票据)全剥掉,markdown 链接只留文字', () => {
    expect(p.prompt).not.toContain('disposable_login_token')
    expect(p.prompt).not.toContain('http')
    expect(p.prompt).toContain('见方案')
  })

  it('不带 id、不带日期;用 T#/P# 别名', () => {
    expect(p.prompt).not.toContain('task-secret-id')
    expect(p.prompt).not.toContain('2026-11-18')
    expect(p.groupAlias.get('T1')).toBe(groupKey(t))
    expect(p.projectAlias.get('P2')).toBe('履约')
  })

  it('带上例子、仓库介绍、同名次数、他说过不是的', () => {
    expect(p.prompt).toContain('恢复线上的 alert-ruler')
    expect(p.prompt).toContain('Orbit(归「履约」):订单履约系统')
    expect(p.prompt).toContain('同名出现 3 次')
    expect(p.prompt).toContain('他说过不属于:「小需求/Bug」')
  })
})

describe('parseProjectReply(fail-closed)', () => {
  const alias = { groupAlias: new Map([['T1', 'k1'], ['T2', 'k2'], ['T3', 'k3']]), projectAlias: new Map([['P1', '多云'], ['P2', '履约']]) }

  it('「高」才是有把握;「低」/ 没说 ⇒ maybe', () => {
    const r = parseProjectReply(
      '好的:\n{"T1":{"p":"P1","c":"高","why":"多活方案"},"T2":{"p":"p2","c":"低","why":"像"},"T3":{"p":"P2"}}',
      alias
    )
    expect(r.get('k1')).toEqual({ tag: '多云', by: 'model', why: '多活方案' })
    expect(r.get('k2')).toEqual({ tag: '履约', by: 'model', why: '像', maybe: true })
    expect(r.get('k3')).toMatchObject({ tag: '履约', maybe: true, why: '助理看内容猜的' })
  })

  it('不是 JSON / 别名对不上 / null ⇒ 那一组 null,不编', () => {
    expect([...parseProjectReply('我觉得 T1 是多云', alias).values()]).toEqual([null, null, null])
    const r = parseProjectReply('{"T1":{"p":"P9"},"T2":null,"T7":{"p":"P1"}}', alias)
    expect([...r.values()]).toEqual([null, null, null])
  })

  it('他对这组说过「不是」的标签,模型再给也丢掉', () => {
    const r = parseProjectReply('{"T1":{"p":"P1","c":"高"}}', alias, new Map([['k1', ['多云']]]))
    expect(r.get('k1')).toBeNull()
  })

  it('理由截短、剥 URL', () => {
    const r = parseProjectReply(`{"T1":{"p":"P1","why":"见 https://x.cn/a ${'很长'.repeat(30)}"}}`, alias)
    expect(r.get('k1')!.why).not.toContain('http')
    expect(r.get('k1')!.why.length).toBeLessThanOrEqual(30)
  })
})

describe('coerceGuessStore / readmeBlurb', () => {
  it('坏条目逐条丢,好的留下(包括 maybe 和 rejected)', () => {
    const s = coerceGuessStore({
      a: { sig: 's', at: 't', guess: { tag: '多云', by: 'model', why: 'w', maybe: true }, rejected: ['x', 3] },
      b: { sig: 's' },
      c: { sig: 's', at: 't', guess: { tag: '多云', by: 'guess', why: 'w' } },
      d: 'junk'
    })
    expect(s).toEqual({
      a: { sig: 's', at: 't', guess: { tag: '多云', by: 'model', why: 'w', maybe: true }, rejected: ['x'] },
      c: { sig: 's', at: 't' }
    })
    expect(coerceGuessStore([1, 2])).toEqual({})
  })

  it('README 只要开头的话:去掉代码块、图片、表格、链接语法', () => {
    const md = '# Orbit\n\n![logo](a.png)\n订单[履约](https://x)系统。\n\n```sh\nnpm i\n```\n| 文档 | 用途 |\n|---|---|\n'
    expect(readmeBlurb(md)).toBe('Orbit 订单履约系统。')
  })
})
