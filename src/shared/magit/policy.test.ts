import { describe, expect, it } from 'vitest'
import { checkArgv, checkReq, configWritable, gitKind, wantsEditor } from './policy'

const H = 'a'.repeat(40)
const env = (body: string): string[] => ['filter-branch', '--force', '--env-filter', body, 'HEAD~2..HEAD']
const DATES = `case $GIT_COMMIT in ${H}) export GIT_AUTHOR_DATE="1700000000 +0800"; export GIT_COMMITTER_DATE="1700000000 +0800";;\nesac`

/** 左边放行、右边只差一处就不放:差的那一处就是闸本身。 */
const PAIRS: [string, string[], string[]][] = [
  ['rebase --exec 会跑 shell', ['rebase', '-i', '--autosquash', 'HEAD~2'], ['rebase', '-i', '--exec=true', 'HEAD~2']],
  ['fetch --upload-pack 会跑程序', ['fetch', 'origin'], ['fetch', '--upload-pack=true', 'origin']],
  ['ext:: 传输会跑程序', ['fetch', 'https://h/r.git'], ['fetch', 'ext::sh -c true']],
  ['remote add 一个 ext::', ['remote', 'add', 'x', 'https://h/r.git'], ['remote', 'add', 'x', 'ext::sh -c true']],
  ['缩写的长选项也不认', ['diff', '--stat'], ['diff', '--outpu=x']],
  ['diff --output 会写文件', ['diff', '--stat'], ['diff', '--output=x']],
  ['diff --ext-diff', ['diff', '--no-ext-diff'], ['diff', '--ext-diff']],
  ['合并策略名会变成程序名', ['merge', '--strategy=ours', 'x'], ['merge', '--strategy=evil', 'x']],
  ['bisect run', ['bisect', 'start'], ['bisect', 'run', 'x']],
  ['submodule foreach', ['submodule', 'update'], ['submodule', 'foreach', 'x']],
  ['clone --template 会带钩子', ['clone', '--', 'u', 'd'], ['clone', '--template=x', '--', 'u', 'd']],
  ['config core.editor', ['config', 'pull.rebase', 'true'], ['config', 'core.editor', 'x']],
  ['config alias', ['config', 'branch.a.remote', 'x'], ['config', 'alias.a', '!x']],
  ['config remote.*.uploadpack', ['config', 'remote.a.url', 'x'], ['config', 'remote.a.uploadpack', 'x']],
  ['config 写到别的文件', ['config', '-f', '.gitmodules', '--get-regexp', 'x'], ['config', '-f', '.gitmodules', 'pull.rebase', 'x']],
  ['config 的值长得像读命令的选项', ['config', '--local', 'remote.a.tagOpt', '--no-tags'], ['config', 'core.pager', '--list']],
  ['mergetool 只许问有哪些工具', ['mergetool', '--tool-help'], ['mergetool', 'x']],
  ['-c 不许插', ['log', '-1'], ['-c', 'core.pager=x', 'log']],
  ['没列出来的子命令', ['tag', '-d', 'x'], ['difftool', 'x']],
  ['补丁写到仓库外', ['format-patch', '--output-directory=out', 'x'], ['format-patch', '--output-directory=../out', 'x']],
  ['--no-index 看仓库外的文件', ['diff', '--no-index', '--', 'a', 'b'], ['diff', '--no-index', '--', 'a', '/etc/passwd']],
  ['改日期的过滤脚本', env(DATES), env(DATES.replace('1700000000 +0800', '$(id)'))],
  ['过滤脚本后面接东西', env(DATES), env(`${DATES}\nid`)]
]

describe('policy', () => {
  for (const [name, yes, no] of PAIRS) it(name, () => { expect(checkArgv(yes)).toBeNull(); expect(checkArgv(no)).toBeTypeOf('string') })

  it('取值的选项后面那个词不当选项看;`--` 后面全是路径', () => {
    expect(checkArgv(['commit', '-m', '--exec=不是选项'])).toBeNull()
    expect(checkArgv(['add', '--', '--exec=文件名'])).toBeNull()
  })
  it('只读通道不放写的', () => {
    expect(checkArgv(['log', '-1'], true)).toBeNull()
    expect(checkArgv(['reset', '--hard'], true)).toBeTypeOf('string')
    expect(checkArgv(['stash', 'list'], true)).toBeNull()
    expect(checkArgv(['stash', 'drop'], true)).toBeTypeOf('string')
    expect(checkArgv(['config', '--get', 'user.name'], true)).toBeNull()
    expect(checkArgv(['config', 'pull.rebase', 'true'], true)).toBeTypeOf('string')
  })
  it('配置键大小写:节和变量不分,中间那段分', () => {
    expect(configWritable('Branch.Foo.pushRemote')).toBe(true)
    expect(configWritable('core.hooksPath')).toBe(false)
  })
  it('分类', () => {
    expect(gitKind(['push', 'o'])).toBe('net')
    expect(gitKind(['remote', 'rm', 'o'])).toBe('write')
    expect(gitKind(['remote', 'update'])).toBe('net')
    expect(gitKind(['config', '--local', 'remote.a.tagOpt', '--no-tags'])).toBe('write')
    expect(gitKind(['notes', 'show', 'x'])).toBe('read')
  })
  it('谁会停下来等人写字', () => {
    expect(wantsEditor(['commit'])).toBe(true)
    expect(wantsEditor(['commit', '--amend', '--no-edit'])).toBe(false)
    expect(wantsEditor(['commit', '--fixup=abc'])).toBe(false)
    expect(wantsEditor(['rebase', '-i', 'x'])).toBe(true)
    expect(wantsEditor(['tag', 'v1', 'HEAD'])).toBe(false)
  })
  it('一屏的参数也过表', () => {
    expect(checkReq({ mode: 'log', revs: ['--all'], args: ['--graph', '-n256'] })).toBeNull()
    expect(checkReq({ mode: 'log', revs: ['--output=x'] })).toBeTypeOf('string')
    expect(checkReq({ mode: 'diff', args: ['--output=x'] })).toBeTypeOf('string')
    expect(checkReq({ mode: 'diff', typearg: '--no-index', files: ['a', '../b'] })).toBeTypeOf('string')
  })
})
