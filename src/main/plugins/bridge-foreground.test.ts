// 0.1.3 前台采样拆成插件:能力 `foreground`(采样器拉「此刻前台是谁」)+ `evidence.imApps`(插件声明哪些 App 算 IM)。
// 采样器怎么用这两样在 activity-sampler.test.ts;表本身在 foreground-sources.test.ts;这里钉桥这一层
// (清洗、只收主机名、插件停了撤干净、能力被收回后不再问)。
import { describe, expect, it } from 'vitest'
import { setup } from './__fixtures__/bridge-kit'
import { CALL_FOREGROUND, FOREGROUND_TIMEOUT_MS } from './protocol'
import { FG_APP_MAX, FG_TITLE_MAX, IM_LABEL_MAX, IM_MATCH_MAX, IM_RULES_MAX, sanitizeForeground, sanitizeImApps } from './bridge'

describe('sanitizeForeground', () => {
  it('没有 app 名 ⇒ null(说不上来);形状不对也是 null', () => {
    for (const v of [null, undefined, 'x', 3, [], {}, { app: '' }, { app: '   ' }, { app: 3 }]) expect(sanitizeForeground(v)).toBeNull()
  })

  it('app / bundleId 截断;没 tab 就不带 tab', () => {
    expect(sanitizeForeground({ app: ' Terminal ', bundleId: 'com.apple.Terminal' })).toEqual({ app: 'Terminal', bundleId: 'com.apple.Terminal' })
    expect(sanitizeForeground({ app: 'a'.repeat(500) })!.app).toHaveLength(FG_APP_MAX)
  })

  it('★ ok 的标签页只认主机名:带路径 / 查询串 / 整条 URL 的一律降成 error,不落盘', () => {
    const tab = (host: unknown) => sanitizeForeground({ app: 'Chrome', tab: { status: 'ok', host, title: 't' } })!.tab
    expect(tab('GitHub.com')).toEqual({ status: 'ok', host: 'github.com', title: 't' })
    expect(tab('localhost:5173')).toEqual({ status: 'ok', host: 'localhost:5173', title: 't' })
    expect(tab('[::1]:3000')).toEqual({ status: 'ok', host: '[::1]:3000', title: 't' })
    // 空白页 / 新标签页解不出 host:照样算读到了(搬出核心之前就是这样)
    expect(tab('')).toEqual({ status: 'ok', host: '', title: 't' })
    for (const bad of ['https://github.com', 'github.com/org/repo', 'x.com?q=secret', 'a b.com', 3, undefined]) {
      expect(tab(bad)).toEqual({ status: 'error' })
    }
  })

  it('标题:控制字符换空格、压成一行、按 code point 截断(不切坏 emoji)', () => {
    const t = sanitizeForeground({ app: 'C', tab: { status: 'ok', host: 'a.com', title: ' 一\n二\t\u0000三 ' } })!.tab
    expect(t).toEqual({ status: 'ok', host: 'a.com', title: '一 二 三' })
    const long = sanitizeForeground({ app: 'C', tab: { status: 'ok', host: 'a.com', title: '😀'.repeat(FG_TITLE_MAX + 5) } })!.tab as { title: string }
    expect(Array.from(long.title)).toHaveLength(FG_TITLE_MAX)
  })

  it('窗口标题:URL 只剩主机名、密钥抹掉、和应用名一样的不带', () => {
    const title = (t: unknown) => sanitizeForeground({ app: 'iTerm2', title: t })!.title
    expect(title(' ~/selena\n— zsh ')).toBe('~/selena — zsh')
    expect(title('curl https://api.example.com/v1/x?token=abc -v')).toBe('curl api.example.com -v')
    expect(title('git clone https://me:hunter2@git.example.com/a/b.git')).toBe('git clone git.example.com')
    expect(title(`export T=ghp_${'a'.repeat(36)}`)).toBe('export T=ghX_***')
    // 先抹再截:token 正好跨在 120 字的边上也不能漏半截
    expect(title(`${'x'.repeat(FG_TITLE_MAX - 11)} ghp_${'a'.repeat(36)}`)).not.toContain('ghp_')
    expect(Array.from(title('😀'.repeat(FG_TITLE_MAX + 5))!)).toHaveLength(FG_TITLE_MAX)
    for (const none of ['iTerm2', ' iTerm2 ', '', '  ', 3, null, undefined]) expect(sanitizeForeground({ app: 'iTerm2', title: none })).toEqual({ app: 'iTerm2' })
  })

  it('denied / unsupported 原样;认不出的状态当 error;error 带的 message 不往里收', () => {
    const tab = (t: unknown) => sanitizeForeground({ app: 'C', tab: t })!.tab
    expect(tab({ status: 'denied' })).toEqual({ status: 'denied' })
    expect(tab({ status: 'unsupported' })).toEqual({ status: 'unsupported' })
    expect(tab({ status: 'error', message: '/Users/x/秘密' })).toEqual({ status: 'error' })
    expect(tab({ status: '乱写' })).toEqual({ status: 'error' })
    expect(tab('x')).toEqual({ status: 'error' })
  })
})

describe('sanitizeImApps', () => {
  it('label 必填、两样匹配至少一样;bundle id 段转小写;各项封顶', () => {
    const r = sanitizeImApps([
      { label: ' 某某 IM ', bundleIdContains: ['Com.Example.IM', '', 3], names: ['某某'] },
      { label: '', names: ['x'] },
      { label: '没有匹配' },
      { label: 'n'.repeat(100), names: Array.from({ length: 20 }, (_, i) => `n${i}`) },
      'x'
    ])
    expect(r).toHaveLength(2)
    expect(r[0]).toEqual({ label: '某某 IM', bundleIdContains: ['com.example.im'], names: ['某某'] })
    expect(r[1].label).toHaveLength(IM_LABEL_MAX)
    expect(r[1].names).toHaveLength(IM_MATCH_MAX)
    expect(sanitizeImApps(Array.from({ length: 30 }, (_, i) => ({ label: `L${i}`, names: ['a'] })))).toHaveLength(IM_RULES_MAX)
    expect(sanitizeImApps('不是数组')).toEqual([])
  })
})

describe('evidence.imApps', () => {
  it('清洗后交给核心;空表 = 撤掉', async () => {
    const { run, deps } = setup({ p: ['evidence'] })
    await run('p', 'evidence.imApps', { rules: [{ label: '飞书', bundleIdContains: ['lark'] }] })
    await run('p', 'evidence.imApps', { rules: [] })
    expect(deps.imApps.mock.calls).toEqual([
      ['p', [{ label: '飞书', bundleIdContains: ['lark'], names: [] }]],
      ['p', []]
    ])
  })

  it('★ 插件停了 ⇒ 替它撤掉;没声明过的、已经撤过的不发', async () => {
    const { b, run, deps } = setup({ p: ['evidence'], q: ['evidence'] })
    await run('p', 'evidence.imApps', { rules: [{ label: '飞书', names: ['飞书'] }] })
    deps.imApps.mockClear()
    b.down('q')
    expect(deps.imApps).not.toHaveBeenCalled()
    b.down('p')
    expect(deps.imApps.mock.calls).toEqual([['p', []]])
    deps.imApps.mockClear()
    b.down('p')
    expect(deps.imApps).not.toHaveBeenCalled()
  })
})

describe('foreground.provide', () => {
  it('★ 登记 ⇒ 采样器问的时候转给插件(长超时),回答经清洗', async () => {
    const { run, deps, fgProviders } = setup({ p: ['foreground'] })
    await run('p', 'foreground.provide', { on: true })
    deps.call.mockResolvedValueOnce({ app: 'Google Chrome', bundleId: 'com.google.Chrome', tab: { status: 'ok', host: 'github.com/x', title: 't' } })
    expect(await fgProviders.get('p')!()).toEqual({ app: 'Google Chrome', bundleId: 'com.google.Chrome', tab: { status: 'error' } })
    expect(deps.call).toHaveBeenLastCalledWith('p', CALL_FOREGROUND, {}, { timeoutMs: FOREGROUND_TIMEOUT_MS })
    deps.call.mockResolvedValueOnce(null)
    expect(await fgProviders.get('p')!()).toBeNull()
  })

  it('★ 能力被收回(清单改了 / 被停权)后,已登记的这一路不再去问插件', async () => {
    const caps: Record<string, ('foreground' | 'evidence')[]> = { p: ['foreground'] }
    const { run, deps, fgProviders } = setup(caps)
    await run('p', 'foreground.provide', { on: true })
    caps.p = ['evidence']
    expect(await fgProviders.get('p')!()).toBeNull()
    expect(deps.call).not.toHaveBeenCalled()
  })

  it('★ 重复登记只留一路;{on:false} / 插件停了都撤干净', async () => {
    const { b, run, fgProviders } = setup({ p: ['foreground'] })
    await run('p', 'foreground.provide', { on: true })
    const first = fgProviders.get('p')
    await run('p', 'foreground.provide', { on: true })
    expect(fgProviders.size).toBe(1)
    expect(fgProviders.get('p')).not.toBe(first)
    await run('p', 'foreground.provide', { on: false })
    expect(fgProviders.size).toBe(0)
    await run('p', 'foreground.provide', { on: true })
    b.down('p')
    expect(fgProviders.size).toBe(0)
  })

  it('没声明 foreground 的插件调不到', () => {
    const { b } = setup({ p: ['evidence'] })
    expect(b.api['foreground.provide']!.cap).toBe('foreground')
  })
})
