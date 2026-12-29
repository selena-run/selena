// 第 3 级补名的两半纯逻辑:喂给模型的提示词、以及**怎么不信任它的回复**。
//
// 模型调用本身不在这里测(那是 e2e / 手工的事)。这里守的是"回复烂成什么样都不能把配置搞坏":
// 它编一个不存在的 id、写一整句话、塞控制字符、根本不返回 JSON —— 每一种都必须安静地退化成
// "这一条不改名",而不是把垃圾写进盘里。

import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }))
vi.mock('./model-config', () => ({ modelFor: () => '', sdkEnvOptions: () => ({}) }))

const { buildPrompt, parseLabels } = await import('./run-naming')

const ITEMS = [
  { id: 'npm::e2e:phonefold', name: 'e2e:phonefold', exec: 'npm run e2e:phonefold', body: 'node e2e/phone-fold-probe.mjs', doc: '' },
  { id: 'npm::hooks:install', name: 'hooks:install', exec: 'npm run hooks:install', body: 'git config core.hooksPath .githooks', doc: '' }
]

describe('buildPrompt', () => {
  const p = buildPrompt(ITEMS)

  it('每条都带 id 与真正执行的东西 —— 模型要靠正文判断,光看名字判断不了', () => {
    expect(p).toContain('npm::e2e:phonefold')
    expect(p).toContain('node e2e/phone-fold-probe.mjs')
    expect(p).toContain('git config core.hooksPath')
  })

  it('明说"拿不准就原样返回命令名" —— 瞎编一个通顺但指错东西的名字最危险', () => {
    expect(p).toContain('原样返回它的命令名')
  })

  it('要求严格 JSON', () => {
    expect(p).toContain('"labels"')
  })

  it('exec 和 body 一样时不重复写一遍', () => {
    const one = buildPrompt([{ id: 'a:b:c', name: 'c', exec: 'make c', body: 'make c', doc: '' }])
    expect(one.match(/make c/g)).toHaveLength(1)
  })

  it('超长的证据被截,提示词不会被一个几十 KB 的脚本撑爆', () => {
    const long = buildPrompt([{ id: 'a:b:c', name: 'c', exec: 'x', body: 'y'.repeat(5000), doc: '' }])
    expect(long.length).toBeLessThan(1500)
  })

  it('空清单也不抛', () => {
    expect(() => buildPrompt([])).not.toThrow()
  })
})

describe('parseLabels —— 模型的回复是不可信文本', () => {
  const allowed = new Set(['npm::a', 'npm::b'])

  it('正常回复取出来', () => {
    expect(parseLabels('{"labels":{"npm::a":"折叠屏端到端"}}', allowed)).toEqual({ 'npm::a': '折叠屏端到端' })
  })

  it('前后有寒暄也能捞出那段 JSON', () => {
    expect(parseLabels('好的,结果如下:\n{"labels":{"npm::a":"甲"}}\n希望有帮助', allowed)).toEqual({ 'npm::a': '甲' })
  })

  it('★ 编出来的 id 一律丢 —— 落盘之后就是一条永远匹配不上的垃圾', () => {
    expect(parseLabels('{"labels":{"npm::zzz":"瞎编的","npm::a":"真的"}}', allowed)).toEqual({ 'npm::a': '真的' })
  })

  it('★ 写成一整句话的整条丢(截一句话得到的是半句话,不是名字)', () => {
    expect(parseLabels('{"labels":{"npm::a":"这条命令会跑折叠屏相关的端到端测试并生成报告"}}', allowed)).toEqual({})
  })

  it('控制字符 / 多行被抹平', () => {
    expect(parseLabels('{"labels":{"npm::a":"折叠屏\\n端到端"}}', allowed)).toEqual({ 'npm::a': '折叠屏 端到端' })
  })

  it('不是 JSON / 没有 labels / 值不是字符串 —— 全部安静地给空', () => {
    for (const junk of ['', '不好意思我做不到', '{', '{"labels": []}', '{"labels": null}', '{"other": {}}']) {
      expect(parseLabels(junk, allowed), junk).toEqual({})
    }
    expect(parseLabels('{"labels":{"npm::a":42}}', allowed)).toEqual({})
  })

  it('空白名字不算数', () => {
    expect(parseLabels('{"labels":{"npm::a":"   "}}', allowed)).toEqual({})
  })
})
