import { describe, expect, it } from 'vitest'
import { cleanRemoteUrl, parseRemoteV, touchesRemotes } from './git-remote-url'

describe('parseRemoteV', () => {
  it('只收 fetch 那行,部分克隆的行尾标记不影响', () => {
    const out = 'origin\thttps://h/a.git (fetch) [blob:none]\norigin\thttps://h/push.git (push)\nup\tgit@h:x/y (fetch)\n本地\t/tmp/有 空格 (fetch)\n'
    expect(parseRemoteV(out)).toEqual([
      { name: 'origin', url: 'https://h/a.git' },
      { name: 'up', url: 'git@h:x/y' },
      { name: '本地', url: '/tmp/有 空格' }
    ])
    expect(parseRemoteV('')).toEqual([])
  })
})

describe('cleanRemoteUrl', () => {
  it.each([
    ['https://github.com/o/r.git', 'https://github.com/o/r.git'],
    ['https://user:tok@git.example.com/o/r.git', 'https://git.example.com/o/r.git'],
    ['https://tok@git.example.com:8443/o/r', 'https://git.example.com:8443/o/r'],
    // 口令里带 @:认最后一个。
    ['https://user:p@ss@git.example.com/o/r', 'https://git.example.com/o/r'],
    ['https://h.com/o/r.git?private_token=abc#x', 'https://h.com/o/r.git'],
    // 路径里的 @ 不是凭据。
    ['https://h.com/o/r@v2', 'https://h.com/o/r@v2'],
    ['ssh://git@h.com:2222/o/r.git', 'ssh://h.com:2222/o/r.git'],
    ['ssh://git@[::1]:22/o/r', 'ssh://[::1]:22/o/r'],
    ['git@h.com:o/r.git', 'h.com:o/r.git'],
    ['h.com:o/r.git', 'h.com:o/r.git'],
    ['git@[::1]:o/r', '[::1]:o/r']
  ])('%s', (raw, want) => expect(cleanRemoteUrl(raw)).toBe(want))

  it.each([
    '/Users/me/repo',
    './x',
    '../x:y',
    'file:///Users/me/repo',
    'C:\\repo',
    'C:/repo',
    'ext::sh -c x',
    'ext::sh',
    'rel/path',
    'plain',
    '',
    // 口令里有没转义的斜杠:切不干净,整条不给。
    'https://user:pa/ss@h.com/o/r',
    'user:tok@h.com:o/r'
  ])('不给:%s', (raw) => expect(cleanRemoteUrl(raw)).toBeNull())
})

describe('touchesRemotes', () => {
  it.each([
    ['remote', 'add', 'o', 'u'],
    ['remote', 'add', '-f', 'o', 'u'],
    ['remote', 'set-url', '--add', 'o', 'u'],
    ['remote', 'rename', 'a', 'b'],
    ['-c', 'a.b=c', '--no-optional-locks', 'remote', 'rm', 'o'],
    ['config', 'remote.origin.url', 'u'],
    ['config', '--unset', 'remote.origin.url'],
    ['config', '--remove-section', 'remote.origin'],
    ['init'],
    ['clone', 'u', '.']
  ])('会:%s %s %s', (...argv) => expect(touchesRemotes(argv)).toBe(true))
  it.each([['remote'], ['remote', '-v'], ['remote', 'prune', 'o'], ['remote', 'update'], ['config', 'branch.a.remote', 'o'], ['config', 'remote.pushDefault', 'o'], ['commit', '-m', 'remote'], []])(
    '不会:%s %s %s',
    (...argv) => expect(touchesRemotes(argv)).toBe(false)
  )
})
