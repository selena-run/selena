// 提示面板那张「地图」的构建规则。
//
// 面板本身是 React 的活儿(renderer/which-key.tsx),但**画什么**是纯数据变换,拆在这儿单测 ——
// 组件测跑一次要起 jsdom + React,而下面这些判断改起来最频繁。

import { describe, expect, it } from 'vitest'
import { buildLeaderView, coerceLeaderSignal, KEYBIND_LABELS, KEYBIND_SHORT, type LeaderSignal } from './keybinds'
import { DEFAULT_LEADER_KEYS, leaderLevel } from './leader'
import { KEYBIND_ACTIONS, type KeybindAction } from './store'

/** 顶层的一个信号。第二个参数给非空数组就是「已经下沉到某一层」。 */
const sig = (next: LeaderSignal['next'], path: string[] = []): LeaderSignal => ({
  prefix: 'meta+k',
  path,
  next
})
/** 造一条「按下去就执行」的条目。 */
const act = (action: KeybindAction, key: string): LeaderSignal['next'][number] => ({
  kind: 'action',
  action,
  key
})
/** 造一条「按下去下沉一层」的条目。 */
const grp = (key: string, name: string): LeaderSignal['next'][number] => ({ kind: 'group', key, name })
const titles = (v: ReturnType<typeof buildLeaderView>): string[] => v.groups.map((g) => g.title)

describe('KEYBIND_LABELS', () => {
  // TypeScript 只保证**键**齐(它是 Record<KeybindAction, string>),保证不了值非空 ——
  // 一个空串在设置页和提示面板里都读作「这一行渲染坏了」。
  it('每个动作都有非空中文名', () => {
    for (const a of KEYBIND_ACTIONS) expect(KEYBIND_LABELS[a], a).toBeTruthy()
  })

  it('没有多余的键(表里的动作都还存在)', () => {
    const known = new Set<string>(KEYBIND_ACTIONS)
    for (const k of Object.keys(KEYBIND_LABELS)) expect(known.has(k), `${k} 已经不是动作了`).toBe(true)
  })
})

describe('coerceLeaderSignal —— IPC 载荷跨进程来', () => {
  it('放行正常载荷(动作与组两种)', () => {
    const v = coerceLeaderSignal({
      prefix: 'meta+k',
      path: ['w'],
      next: [
        { kind: 'action', action: 'close-tab', key: 'w' },
        { kind: 'group', key: 't', name: '对话标签' }
      ]
    })
    expect(v).toEqual({
      prefix: 'meta+k',
      path: ['w'],
      next: [
        { kind: 'action', action: 'close-tab', key: 'w' },
        { kind: 'group', key: 't', name: '对话标签' }
      ]
    })
  })

  // 少了这一格,⌃H 按下去面板只会等那段停顿再画一遍原样。
  it('「全摊开」那一格过得来,而且只认 true', () => {
    const raw = { prefix: 'alt+m', path: [], next: [{ kind: 'action', action: 'close-tab', key: 'g p' }] }
    expect(coerceLeaderSignal({ ...raw, full: true })).toEqual({ ...raw, full: true })
    expect(coerceLeaderSignal({ ...raw, full: 1 })).toEqual(raw)
  })

  it('翻了几页也过得来(负数是往前翻),不是整数的不要', () => {
    const raw = { prefix: 'alt+m', path: [], next: [], full: true }
    expect(coerceLeaderSignal({ ...raw, page: -1 })).toEqual({ ...raw, page: -1 })
    expect(coerceLeaderSignal({ ...raw, page: '2' })).toEqual(raw)
    expect(coerceLeaderSignal({ ...raw, page: 0.5 })).toEqual(raw)
  })

  it('挡住形状不对的', () => {
    for (const junk of [null, undefined, 42, 'x', {}, { prefix: '' }, { next: [] }]) {
      expect(coerceLeaderSignal(junk), JSON.stringify(junk)).toBeNull()
    }
  })

  it('逐条筛掉坏条目,不整块拒绝', () => {
    const v = coerceLeaderSignal({
      prefix: 'meta+k',
      next: [
        { kind: 'action', action: 'close-tab', key: 'w' },
        { kind: 'action', action: 'bogus-action', key: 'x' },
        { kind: 'action', action: 'new-tab' },
        { kind: 'action', action: 'new-tab', key: '' },
        { kind: 'group', key: 'z' }, // 组没名字
        null
      ]
    })
    expect(v?.next).toEqual([{ kind: 'action', action: 'close-tab', key: 'w' }])
  })

  it('path 里的非字符串被筛掉', () => {
    expect(coerceLeaderSignal({ prefix: 'meta+k', path: ['w', 42, '', 't'] })?.path).toEqual(['w', 't'])
  })

  it('path / next 缺失时给空数组(等待态存在,只是这一层没东西可按)', () => {
    expect(coerceLeaderSignal({ prefix: 'meta+k' })).toEqual({ prefix: 'meta+k', path: [], next: [] })
  })
})

describe('KEYBIND_SHORT', () => {
  it('每个动作都有非空短名', () => {
    for (const a of KEYBIND_ACTIONS) expect(KEYBIND_SHORT[a], a).toBeTruthy()
  })

  /**
   * ★ **短名不超过 7 个字。**
   *
   * 这不是排版洁癖,是那块面板的**几何前提**:`.whichkey__cols` 是 `columns: 190px`
   * (styles.css),一栏减去 30px 的键帽和间距,留给名字的大约是 140px ≈ 中文 9 字。
   * 7 是留了余量的数 —— 超了这一行会被 `text-overflow: ellipsis` 截成「重开刚关的…」,
   * 而一块**读不全**的地图比没有地图更糟(人会去按那一记看看它到底是什么)。
   *
   * 红了怎么办:**别放宽这个数,去改那条短名。** 说不清就说明这条动作的名字本身有问题
   * (长名照旧在设置页那张表里,那儿有整行宽度)。
   */
  it('★ 短名一律不超过 7 个字', () => {
    for (const a of KEYBIND_ACTIONS) {
      expect([...KEYBIND_SHORT[a]].length, `${a} 的短名「${KEYBIND_SHORT[a]}」太长了`).toBeLessThanOrEqual(7)
    }
  })

  it('没有多余的键(表里的动作都还存在)', () => {
    const known = new Set<string>(KEYBIND_ACTIONS)
    for (const k of Object.keys(KEYBIND_SHORT)) expect(known.has(k), `${k} 已经不是动作了`).toBe(true)
  })
})

describe('buildLeaderView', () => {
  const full = sig([act('close-tab', 'w'), act('new-tab', 'n'), act('toggle-toolbar', 't')])

  it('只画一组,而且是 live', () => {
    const v = buildLeaderView(full)
    expect(v.groups).toHaveLength(1)
    expect(v.groups[0].title).toBe('接着按')
    expect(v.groups[0].tone).toBe('live')
  })

  /**
   * ★ **参考那四组不再出现 —— 顶层也不出现。**
   *
   * 2026-08-16 之前顶层挂着「不用前缀,直接按」(17 条)、「标签编号」(9 条)、
   * 「只在某处生效」、「固定不变」。撤掉的理由整段写在 buildLeaderView 上面,一句话是:
   * 面板问的是「我刚按了 ⌥M,接下来按什么」,那四组答的是别的问题,而且它们随 global 动作
   * 数线性增长、把真正要读的 11 行挤成一栏。
   *
   * ⚠️ 这条红了通常意味着有人"顺手"把参考组加回来了。加回来之前先想清楚:全表已经在
   *    `⌥M h b`(describe-bindings)后面了,面板不该再兼一张表。
   */
  it('★ 参考那四组一条都不出现(顶层与下沉都是)', () => {
    for (const v of [buildLeaderView(full), buildLeaderView(sig([act('toggle-toolbar', 't')], ['w']))]) {
      const t = titles(v)
      expect(t).not.toContain('不用前缀,直接按')
      expect(t).not.toContain('标签编号')
      expect(t).not.toContain('只在某处生效')
      expect(t).not.toContain('固定不变')
      expect(t).not.toContain('别的')
    }
  })

  // ★ 空间记忆那条不变式:面板是块「新建对话在左上角第二行」的肌肉记忆,行序必须恒定。
  it('★ 行序按 KEYBIND_LABELS 的键序,不按主进程给的顺序', () => {
    const scrambled = sig([act('toggle-toolbar', 't'), act('close-tab', 'w'), act('new-tab', 'n')])
    const a = buildLeaderView(full).groups[0].rows.map((r) => r.action)
    const b = buildLeaderView(scrambled).groups[0].rows.map((r) => r.action)
    expect(b).toEqual(a)
    // 而且这个顺序就是 KEYBIND_LABELS 的键序
    const want = (Object.keys(KEYBIND_LABELS) as KeybindAction[]).filter((x) =>
      ['close-tab', 'new-tab', 'toggle-toolbar'].includes(x)
    )
    expect(b).toEqual(want)
  })

  it('全摊开时照主进程走的先后画 —— 那是一组一组下来的,重排会把同一组打散', () => {
    const next = [act('toggle-toolbar', 'w t'), act('close-tab', 't d'), act('new-tab', 't n')]
    const v = buildLeaderView({ ...sig(next), full: true })
    expect(v.full).toBe(true)
    expect(v.groups[0].rows.map((r) => r.sig)).toEqual(['w t', 't d', 't n'])
  })

  // ★ 窄栏里长名会折成三行、把网格撑歪 —— 面板用短名,设置页那张表照旧用长名。
  it('★ 行文字用的是短名,不是设置页那个长名', () => {
    const row = buildLeaderView(sig([act('describe-key', 'k')])).groups[0].rows[0]
    expect(row.label).toBe(KEYBIND_SHORT['describe-key'])
    expect(row.label).not.toBe(KEYBIND_LABELS['describe-key'])
  })

  describe('组', () => {
    const withGroup = sig([grp('w', '面板'), act('open-settings', ','), grp('t', '对话标签')])

    // `+` 前缀是 emacs which-key 的写法 —— 一眼分得出「按下去还有一层」和「按下去就执行了」。
    it('组画成 +名字,而且标了 group', () => {
      const rows = buildLeaderView(withGroup).groups[0].rows
      const w = rows.find((r) => r.sig === 'w')
      expect(w?.label).toBe('+面板')
      expect(w?.group).toBe(true)
      expect(w?.action, '组不是动作').toBe('')
    })

    it('叶子不标 group', () => {
      const rows = buildLeaderView(withGroup).groups[0].rows
      expect(rows.find((r) => r.sig === ',')?.group).toBeFalsy()
    })
  })

  it('下沉之后换个说法,而且 path 带出来给抬头用', () => {
    const v = buildLeaderView(sig([act('toggle-toolbar', 't'), act('toggle-terminal', 'b')], ['w']))
    expect(v.groups[0].title).toBe('这一组里')
    expect(v.path).toEqual(['w'])
  })

  it('行的键帽用主进程给的那一记,不是它的直接键', () => {
    const row = buildLeaderView(full).groups[0].rows.find((r) => r.action === 'close-tab')
    expect(row?.sig).toBe('w')
  })

  // 一个只有标题的组读作「这里本该有东西但没渲染出来」。
  it('一条都按不动时,连 live 组都不画', () => {
    expect(buildLeaderView(sig([])).groups).toEqual([])
  })

  /**
   * ★ **真实默认键位下的顶层,一屏放得下。**
   *
   * 这条量的是**真实的量**,不是规则。参考组撤掉之后顶层只剩前缀树的第一层 —— 它不再随
   * global 动作数增长(那正是撤掉参考组换来的性质),但仍会随「往顶层加新组」增长。
   *
   * `columns: 190px` 在 760×600 的窗口里约 3 栏、每栏 10 行(40vh 的 max-height),装得下 30 行;
   * 960 宽就有 4 栏,1280 宽 6 栏、用不到一半。现在的 32 行里 `u`、`;`、`0`、`T` 四格都是
   * Spacemacs 顶层本来就有的键,所以留着 —— 代价是窗口窄到 3 栏时要翻一页:抬头会写「没列全」,
   * ⌃H 摊开、⌃N 翻页,不会无声裁掉。顶层是人按得最多的一块,红了先想能不能**塞进已有的组**。
   */
  it('★ 真实默认键位 + 真实顶层:一屏放得下', () => {
    const v = buildLeaderView(sig(leaderLevel([], DEFAULT_LEADER_KEYS)))
    const n = v.groups[0].rows.length
    expect(n, `顶层现在有 ${n} 行 —— 读这条测试上面那段注释`).toBeLessThanOrEqual(32)
    // 顶层每一行都得有名字(组是 `+xx`,叶子是短名)—— 空名字的行在面板上是一个光键帽。
    for (const r of v.groups[0].rows) expect(r.label, `${r.sig} 这一行没有名字`).toBeTruthy()
  })
})
