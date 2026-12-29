// `build-targets.mjs` 的**越界自检**。
//
// 这支测试要防的不是"自检报错了",是**自检永远不报错** —— 它天天回 0 处越界,看着很安心,
// 而其实是正则一条都没匹配上。那种假绿正好落在最坏的地方:per-target 判据的前提靠它守,
// 前提破了却没人知道,于是一个真的脏了的 target 被跳过,装出来的 app 跑着上一版代码。
// 所以下面每一条"抓得到"的断言,都比"放得过"那几条重要。
//
// 只测纯函数(吃 `[{path,text}]`),不碰真实的 src/ —— 真实那棵树此刻没有越界(实测 629 个
// 文件 0 处),拿它当夹具的话,这支测试从第一天起就什么都证明不了。
import { describe, expect, it } from 'vitest'
import { ownerOf, runtimeImports, scopeViolations } from './build-targets.mjs'

const file = (path, text) => ({ path, text })

describe('runtimeImports · 只认会进产物的 import', () => {
  it('静态 import / 副作用 import / export-from / 动态 import / require 都算', () => {
    const got = runtimeImports(
      [
        `import { a } from './a'`,
        `import './side-effect.css'`,
        `export { b } from './b'`,
        `const c = await import('./c')`,
        `const d = require('./d')`
      ].join('\n')
    )
    expect(got.sort()).toEqual(['./a', './b', './c', './d', './side-effect.css'])
  })

  it('★ `import type` / `export type` 不算 —— esbuild 把它整条抹掉,不进产物', () => {
    const got = runtimeImports(
      [`import type { T } from '../renderer/types'`, `export type { U } from '../main/u'`].join('\n')
    )
    expect(got).toEqual([])
  })

  it('`import { type X }` 这种内联 type 仍然是**值** import —— 模块本身会被加载', () => {
    expect(runtimeImports(`import { type X, y } from './m'`)).toEqual(['./m'])
  })
})

describe('ownerOf · 一个说明符落在 src/ 的哪个顶层目录', () => {
  it('相对路径爬出去', () => {
    expect(ownerOf('../renderer/ui', 'src/main/x.ts')).toBe('renderer')
    expect(ownerOf('../shared/logs', 'src/main/x.ts')).toBe('shared')
    expect(ownerOf('./sub/y', 'src/main/x.ts')).toBe('main')
  })

  it('两个别名', () => {
    expect(ownerOf('@renderer/ui-shared', 'src/renderer/src/a.tsx')).toBe('renderer')
    expect(ownerOf('@shared/pinyin', 'src/mobile/src/a.ts')).toBe('shared')
  })

  it('第三方 / node 内置 / 资源 ⇒ null(判据不管它们,它们由 package-lock.json 那条看着)', () => {
    expect(ownerOf('react', 'src/renderer/src/a.tsx')).toBeNull()
    expect(ownerOf('node:fs', 'src/main/x.ts')).toBeNull()
    expect(ownerOf('monaco-editor/esm/vs/editor/editor.worker?worker&inline', 'src/renderer/src/monaco.ts')).toBeNull()
  })

  it('爬到 src/ 外面(比如 ../../resources)⇒ null', () => {
    expect(ownerOf('../../resources/icon.png', 'src/main/x.ts')).toBeNull()
  })
})

describe('scopeViolations · 判据的前提还成不成立', () => {
  it('★ main 运行时引了 renderer ⇒ 抓到 —— 这正是会让 main 被静默跳过的那种写法', () => {
    const bad = scopeViolations([file('src/main/agent-ipc.ts', `import { f } from '../renderer/src/helper'`)])
    expect(bad).toHaveLength(1)
    expect(bad[0]).toMatchObject({ from: 'main', owner: 'renderer', spec: '../renderer/src/helper' })
  })

  it('★ 别名那条路也抓得到(mobile 引 @renderer,src/mobile/src/boundary.test.ts 守的同一件事)', () => {
    const bad = scopeViolations([file('src/mobile/src/scan.ts', `const m = await import('@renderer/ui-shared')`)])
    expect(bad).toHaveLength(1)
    expect(bad[0]).toMatchObject({ from: 'mobile', owner: 'renderer' })
  })

  it('★ shared 引了某个具体 target ⇒ 抓到。shared 是公共的,它反过来依赖谁都会污染所有人', () => {
    const bad = scopeViolations([file('src/shared/logs.ts', `import { x } from '../main/log-bus'`)])
    expect(bad).toHaveLength(1)
    expect(bad[0]).toMatchObject({ from: 'shared', owner: 'main' })
  })

  it('谁都可以引 shared', () => {
    expect(
      scopeViolations([
        file('src/main/x.ts', `import { a } from '../shared/logs'`),
        file('src/renderer/src/y.tsx', `import { b } from '../../shared/logs'`),
        file('src/mobile/src/z.ts', `import { c } from '@shared/pinyin'`)
      ])
    ).toEqual([])
  })

  it('引自己人、引第三方 ⇒ 不是越界', () => {
    expect(
      scopeViolations([
        file('src/main/x.ts', `import { a } from './sub/a'\nimport { z } from 'zod'\nimport { f } from 'node:fs'`)
      ])
    ).toEqual([])
  })

  it('★ 只共享类型不算越界 —— 不然这道自检天天误报,然后被人关掉,那比没有还糟', () => {
    expect(
      scopeViolations([file('src/main/butler-ipc.ts', `import type { ButlerEvent } from '../renderer/src/types'`)])
    ).toEqual([])
  })

  it('src/ 之外的文件不参与判定(scripts/、e2e/ 不在任何 target 的源范围里)', () => {
    expect(scopeViolations([file('scripts/x.mjs', `import { a } from '../src/renderer/src/a'`)])).toEqual([])
  })
})
