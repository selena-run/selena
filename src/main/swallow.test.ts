import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SWALLOW_WINDOW_MS, __resetSwallowForTest, noteSwallowed, swallow } from './swallow'
import { formatArgs, parsePrefix } from '../shared/logs'

const spyWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => {})
let warn: ReturnType<typeof spyWarn>

beforeEach(() => {
  __resetSwallowForTest()
  warn = spyWarn()
})
afterEach(() => {
  warn.mockRestore()
})

/** console.warn 收到的那一行,按 log-bus 的方式拼起来。 */
const lines = (): string[] => warn.mock.calls.map((c) => formatArgs(c))

describe('swallow —— 吞掉但留痕', () => {
  it('★ 失败会进日志,前缀能被运行日志认成 cat:sub(不是落进「未分类」)', async () => {
    const r = await Promise.reject(new Error('页面已经没了')).catch(swallow('preview:filter-clear'))
    expect(r).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    const p = parsePrefix(lines()[0])
    expect(p.cat).toBe('preview')
    expect(p.sub).toBe('filter-clear')
    expect(p.text).toContain('页面已经没了')
  })

  it('给了兜底值就回兜底值(替 `.catch(() => null)`)', async () => {
    const r = await Promise.reject(new Error('x')).catch(swallow('sdk:rewind-dry', null))
    expect(r).toBeNull()
  })

  it('非 Error 的 rejection 也照样记下来', () => {
    noteSwallowed('remote:preview-read', 'rpc timeout', { now: 0 })
    expect(lines()[0]).toContain('rpc timeout')
  })

  it('★ 同一个 tag + 同一句话,窗口内只记一次;过了窗口再记并带上省略的次数', () => {
    noteSwallowed('usage:ask', new Error('CLI 卡住'), { now: 0 })
    noteSwallowed('usage:ask', new Error('CLI 卡住'), { now: 1_000 })
    noteSwallowed('usage:ask', new Error('CLI 卡住'), { now: SWALLOW_WINDOW_MS - 1 })
    expect(warn).toHaveBeenCalledTimes(1)
    noteSwallowed('usage:ask', new Error('CLI 卡住'), { now: SWALLOW_WINDOW_MS })
    expect(warn).toHaveBeenCalledTimes(2)
    expect(lines()[1]).toContain('还有 2 次')
    // 计数清零:下一个窗口重新数
    noteSwallowed('usage:ask', new Error('CLI 卡住'), { now: 2 * SWALLOW_WINDOW_MS })
    expect(lines()[2]).not.toContain('还有')
  })

  it('不同的消息 / 不同的 tag 各记各的,互不压制', () => {
    noteSwallowed('usage:ask', new Error('a'), { now: 0 })
    noteSwallowed('usage:ask', new Error('b'), { now: 1 })
    noteSwallowed('sdk:rewind-dry', new Error('a'), { now: 2 })
    expect(warn).toHaveBeenCalledTimes(3)
  })

  it('ctx(在哪儿)进日志也进去重键:两份文件各坏各的不互相压制', () => {
    noteSwallowed('store:rebase', new Error('坏了'), { ctx: 'tasks.json', now: 0 })
    noteSwallowed('store:rebase', new Error('坏了'), { ctx: 'notes.json', now: 1 })
    expect(warn).toHaveBeenCalledTimes(2)
    expect(lines()[0]).toContain('tasks.json')
    expect(lines()[1]).toContain('notes.json')
  })

  it('永不抛:console 自己炸了也不把「吞掉」变成一次新的 rejection', async () => {
    warn.mockImplementation(() => {
      throw new Error('console 坏了')
    })
    await expect(Promise.reject(new Error('x')).catch(swallow('store:rebase'))).resolves.toBeUndefined()
  })
})
