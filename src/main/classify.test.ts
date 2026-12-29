// classify.ts 的纯层:提示词的两种模式 + 模型输出(UNTRUSTED)的解析/整形。
// classifySession() 本身要起 SDK 子进程,不在单测范围。

import { describe, expect, it } from 'vitest'
import { buildPrompt, parseTags } from './classify'

describe('buildPrompt', () => {
  it('有清单时限定只能从清单里选,并把清单原样交给模型', () => {
    const p = buildPrompt('用户: 你好', ['笔记', '运维排查'])
    expect(p).toContain('只能从清单里选')
    expect(p).toContain('["笔记","运维排查"]')
    expect(p).not.toContain('自己拟')
  })

  it('清单为空时改成自己拟标签,并要求可复用的类别词', () => {
    const p = buildPrompt('用户: 你好', [])
    expect(p).not.toContain('只能从清单里选')
    expect(p).not.toContain('标签清单')
    expect(p).toContain('通用主题词')
    // 一次性细节进标签 = 每条会话长出一个只出现一次的标签,筛选就废了。
    expect(p).toContain('不要写进具体人名')
  })

  it('对话正文被截断,不会把整段历史塞进提示', () => {
    const p = buildPrompt('x'.repeat(9000), [])
    expect(p).toContain('x'.repeat(6000))
    expect(p).not.toContain('x'.repeat(6001))
  })
})

describe('parseTags · 限定模式', () => {
  const allowed = new Set(['笔记', '技术问答'])

  it('只保留清单里的标签,发明出来的丢掉', () => {
    expect(parseTags('{"tags":["笔记","胡编的","技术问答"]}', allowed)).toEqual(['笔记', '技术问答'])
  })

  it('从寒暄里挖出 JSON', () => {
    expect(parseTags('好的,结果是 {"tags":["笔记"]} 。', allowed)).toEqual(['笔记'])
  })

  it('坏形状一律回空(宁可没标签,不要错标签)', () => {
    expect(parseTags('没有 JSON', allowed)).toEqual([])
    expect(parseTags('{坏 JSON', allowed)).toEqual([])
    expect(parseTags('{"tags":"笔记"}', allowed)).toEqual([])
    expect(parseTags('{"other":["笔记"]}', allowed)).toEqual([])
  })
})

describe('parseTags · 自由模式(allowed=null)', () => {
  it('放行模型自己拟的词', () => {
    expect(parseTags('{"tags":["会议纪要","周报"]}', null)).toEqual(['会议纪要', '周报'])
  })

  it('去重、去空、跳过非字符串', () => {
    expect(parseTags('{"tags":["周报","周报","  ",42,"复盘"]}', null)).toEqual(['周报', '复盘'])
  })

  it('整句话不是标签(超过 16 字就丢)', () => {
    const long = '这段对话主要在讨论怎么把飞书的待办同步进来'
    expect(parseTags(JSON.stringify({ tags: [long, '待办同步'] }), null)).toEqual(['待办同步'])
  })

  it('换行/控制字符压成单行(标签要进筛选 UI 和落盘)', () => {
    expect(parseTags('{"tags":["运维\\n排查"]}', null)).toEqual(['运维 排查'])
    expect(parseTags('{"tags":["周\\u0000报"]}', null)).toEqual(['周 报'])
  })

  it('最多 4 个', () => {
    expect(parseTags('{"tags":["a","b","c","d","e","f"]}', null)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('空数组 = 拿不准就不打', () => {
    expect(parseTags('{"tags":[]}', null)).toEqual([])
  })
})
