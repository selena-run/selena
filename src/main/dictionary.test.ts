// 查词(./dictionary.ts):渲染层递什么过来,最后交给系统的都只会是 `dict://` 加一个编过码的词。

import { afterEach, describe, expect, it, vi } from 'vitest'

const openExternal = vi.fn(async (_url: string): Promise<void> => {})
vi.mock('electron', () => ({ shell: { openExternal: (url: string) => openExternal(url) } }))
const { dictUrl, lookUpWord } = await import('./dictionary')

const real = process.platform
const on = (platform: string): void => void Object.defineProperty(process, 'platform', { value: platform })
afterEach(() => {
  on(real)
  openExternal.mockReset().mockImplementation(async () => {})
})

describe('拼地址', () => {
  it.each([
    ['serendipity', 'dict://serendipity'],
    ["don't", "dict://don't"],
    [' well-being ', 'dict://well-being'],
    ['查询', `dict://${encodeURIComponent('查询')}`],
    ['café', `dict://${encodeURIComponent('café')}`]
  ])('%s', (word, url) => expect(dictUrl(word)).toBe(url))

  it.each([
    'file:///etc/passwd', 'https://evil.example', 'dict://x', 'a/b', 'a b', 'a\nb', 'a?b=c', 'a#b', 'a%2fb', 'a:b', 'a@b', '', ' ', '42', '...', '-',
    'x'.repeat(65), 42, null, undefined, {}, ['word']
  ])('★ 不是一个词的一概不认:%j', (raw) => expect(dictUrl(raw)).toBeNull())
})

describe('查', () => {
  it('mac 上交给系统词典', async () => {
    on('darwin')
    expect(await lookUpWord('serendipity')).toBe('ok')
    expect(openExternal.mock.calls).toEqual([['dict://serendipity']])
  })

  it('★ 不是一个词的不往外交', async () => {
    on('darwin')
    expect(await lookUpWord('https://evil.example')).toBe('not-a-word')
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('别的平台没有这个词典;系统没接住也说得出来', async () => {
    on('linux')
    expect(await lookUpWord('word')).toBe('unsupported')
    expect(openExternal).not.toHaveBeenCalled()
    on('darwin')
    openExternal.mockRejectedValueOnce(new Error('no handler'))
    expect(await lookUpWord('word')).toBe('failed')
  })
})
