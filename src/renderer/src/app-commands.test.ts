import { describe, expect, it } from 'vitest'
import { parseAgQuery } from '../../shared/ag-query'
import { agQueryFor, pathText, stepDiag, type CopyPathCommand, type DiagSpot, type FileAtHand } from './app-commands'

const file = (over: Partial<FileAtHand> = {}): FileAtHand => ({
  path: 'src/a.ts',
  root: '/w/app/',
  isDir: false,
  line: 42,
  column: 7,
  selection: null,
  ...over
})

describe('复制路径的七种写法', () => {
  const all = (f: FileAtHand): Record<string, string> =>
    Object.fromEntries(
      (
        [
          'copy-path',
          'copy-path-relative',
          'copy-path-line',
          'copy-path-relative-line',
          'copy-path-line-column',
          'copy-path-name',
          'copy-path-dir'
        ] as CopyPathCommand[]
      ).map((c) => [c.replace('copy-path', '').replace(/^-/, '') || 'abs', pathText(c, f)])
    )

  it('光标在代码里', () => {
    expect(all(file())).toEqual({
      abs: '/w/app/src/a.ts',
      relative: 'src/a.ts',
      line: '/w/app/src/a.ts:42',
      'relative-line': 'src/a.ts:42',
      'line-column': '/w/app/src/a.ts:42:7',
      name: 'a.ts',
      dir: '/w/app/src/'
    })
  })

  it('所在目录:结尾带斜杠;根目录下的文件是项目目录,目录行上是装着它的那一层', () => {
    expect(pathText('copy-path-dir', file({ path: 'a.ts' }))).toBe('/w/app/')
    expect(pathText('copy-path-dir', file({ path: 'src/lib', isDir: true, line: null }))).toBe('/w/app/src/')
    expect(pathText('copy-path-dir', file({ path: '/etc/hosts' }))).toBe('/etc/')
    expect(pathText('copy-path-dir', file({ path: '/hosts' }))).toBe('/')
  })

  it('路径:行:列 —— 选中了一段给的也是光标那一处,不是起止行', () => {
    expect(pathText('copy-path-line-column', file({ line: 43, column: 2, selection: { from: 42, to: 43 } }))).toBe('/w/app/src/a.ts:43:2')
  })

  it('选中了一段给起止行;选在同一行里只给那一行', () => {
    expect(pathText('copy-path-relative-line', file({ selection: { from: 42, to: 60 } }))).toBe('src/a.ts:42-60')
    expect(pathText('copy-path-line', file({ line: 43, selection: { from: 42, to: 42 } }))).toBe('/w/app/src/a.ts:42')
  })

  it('没有行号(文件树上的、图片)就是路径本身', () => {
    expect(all(file({ line: null, column: null, isDir: true, path: 'src/lib' }))).toMatchObject({
      line: '/w/app/src/lib',
      'relative-line': 'src/lib',
      'line-column': '/w/app/src/lib',
      name: 'lib'
    })
  })

  it('项目外的文件:相对路径也只能给绝对的', () => {
    expect(all(file({ path: '/etc/hosts', line: null }))).toMatchObject({ abs: '/etc/hosts', relative: '/etc/hosts', name: 'hosts' })
  })

  it('不知道项目在哪个目录:绝对的那几种给空串,不拿相对路径冒充', () => {
    expect(all(file({ root: '' }))).toMatchObject({
      abs: '',
      line: '',
      'line-column': '',
      dir: '',
      'relative-line': 'src/a.ts:42'
    })
  })
})

describe('下一处 / 上一处诊断', () => {
  const at = (path: string, line: number, column = 1): DiagSpot => ({ path, line, column, message: '' })
  const spots = [at('a.ts', 3, 5), at('a.ts', 3, 5), at('a.ts', 9), at('c.ts', 1)]
  const go = (from: DiagSpot | null, n: number): string => {
    const s = stepDiag(spots, from, n)
    return s ? `${s.path}:${s.line}` : '没了'
  }

  it('光标在这份文件里:从光标往后找,走完一份接着下一份', () => {
    expect(go(at('a.ts', 1), 1)).toBe('a.ts:3')
    expect(go(at('a.ts', 3, 5), 1)).toBe('a.ts:9')
    expect(go(at('a.ts', 9), 1)).toBe('c.ts:1')
    expect(go(at('c.ts', 1), 1)).toBe('没了')
  })

  it('往回:站在一处上不算它自己,同一个位置报了两条的也不会原地踏步', () => {
    expect(go(at('c.ts', 1), -1)).toBe('a.ts:9')
    expect(go(at('a.ts', 9), -1)).toBe('a.ts:3')
    expect(go(at('a.ts', 3, 5), -1)).toBe('没了')
    expect(go(at('a.ts', 5), -1)).toBe('a.ts:3')
    expect(go(at('a.ts', 1), -1)).toBe('没了')
  })

  it('光标不在单子上的文件里:往下从头起,往上从末尾起', () => {
    expect(go(at('b.ts', 7), 1)).toBe('a.ts:3')
    expect(go(null, 1)).toBe('a.ts:3')
    expect(go(null, -1)).toBe('c.ts:1')
  })

  it('一次几处;迈过头停在最边上', () => {
    expect(go(at('a.ts', 1), 3)).toBe('a.ts:9')
    expect(go(at('a.ts', 1), 99)).toBe('c.ts:1')
    expect(go(at('c.ts', 9), -2)).toBe('a.ts:9')
    expect(go(at('c.ts', 9), -99)).toBe('a.ts:3')
  })

  it('一处都没有', () => {
    expect(stepDiag([], null, 1)).toBeNull()
    expect(stepDiag([], at('a.ts', 1), -1)).toBeNull()
  })
})

describe('把手上的字变成搜得到它的查询', () => {
  it.each(['foo_bar', 'a.b(c)[0]', '!important', 'x = y + 1', 'C:\\dir', '中文 和空格', '$& {n}|^'])('%s', (text) => {
    const q = parseAgQuery(agQueryFor(text))
    if (!q.ok) throw new Error(q.error)
    const re = new RegExp(q.regex, q.caseSensitive ? '' : 'i')
    expect(re.test(`前面 ${text} 后面`)).toBe(true)
    expect(re.test(`前面 ${text.slice(1)}`)).toBe(false)
  })

  it('选中了好几行:头一行有字的那行', () => {
    expect(agQueryFor('\n  foo bar\nbaz')).toBe('foo\\ bar')
    expect(agQueryFor(' \n ')).toBe('')
  })
})
