import { describe, expect, it } from 'vitest'
import { nameOf, render } from './gen-third-party-licenses.mjs'

describe('gen-third-party-licenses', () => {
  it('嵌套安装和带 scope 的包名都取对', () => {
    expect(nameOf('node_modules/a')).toBe('a')
    expect(nameOf('node_modules/a/node_modules/@s/b')).toBe('@s/b')
  })

  it('同样的原文只写一遍,用它的包都列出来', () => {
    const out = render([
      { id: 'a@1', license: 'MIT', texts: ['MIT TEXT'] },
      { id: 'b@2', license: 'MIT', texts: ['MIT TEXT'] }
    ])
    expect(out.split('MIT TEXT')).toHaveLength(2)
    expect(out).toContain('a@1 (MIT)\nb@2 (MIT)')
  })

  it('没带许可文件的包不会消失', () => {
    expect(render([{ id: 'c@3', license: 'ISC', texts: [] }])).toContain('c@3 (ISC)')
  })
})
