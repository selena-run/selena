// `p a` 那条命名规则的闸。
//
// 这里最要紧的两类,都是"错了不报错、只让那一记键在某些文件上莫名其妙"的:
//   ① **认不出来要回 null**,不能瞎猜一个名字 —— 猜出来的路径必然不存在,于是用户看到的是
//      一句「按这套命名该叫 xxx.test.md,没找到」,而那个名字本身就是荒唐的;
//   ② **"路径里有 test 这个词"不是判据** —— `src/main/test-clock.ts` 是实现文件。
//      把它认成测试的表现是按 `p a` 跳去一个叫 `clock.ts` 的东西(多半不存在)。

import { describe, expect, it } from 'vitest'
import { counterpartOf } from './impl-test'

describe('counterpartOf —— JS / TS 一族', () => {
  it('实现 → 测试:同目录同名排第一(本仓自己的约定)', () => {
    const r = counterpartOf('src/shared/store.ts')
    expect(r?.kind).toBe('impl')
    expect(r?.candidates[0]).toBe('src/shared/store.test.ts')
    expect(r?.candidates).toContain('src/shared/store.spec.ts')
    expect(r?.candidates).toContain('src/shared/__tests__/store.test.ts')
  })

  it('★ .ts 的实现也要给 .test.tsx —— 要 jsdom 的那种测试就写成 tsx(本仓 project-toolbar 那一对)', () => {
    expect(counterpartOf('src/renderer/src/project-toolbar.tsx')?.candidates).toContain(
      'src/renderer/src/project-toolbar.test.tsx'
    )
    expect(counterpartOf('src/renderer/src/list-nav.ts')?.candidates).toContain('src/renderer/src/list-nav.test.tsx')
  })

  it('测试 → 实现:摘掉 .test / .spec 那一段', () => {
    const r = counterpartOf('src/shared/store.test.ts')
    expect(r?.kind).toBe('test')
    expect(r?.candidates[0]).toBe('src/shared/store.ts')
    const s = counterpartOf('src/shared/store.spec.js')
    expect(s?.kind).toBe('test')
    expect(s?.candidates[0]).toBe('src/shared/store.js')
  })

  it('测试 → 实现:同名别的扩展名也算候选(.test.tsx 测的可能是 .ts)', () => {
    expect(counterpartOf('a/b.test.tsx')?.candidates).toContain('a/b.ts')
  })

  it('__tests__/ 那一级要摘掉', () => {
    const r = counterpartOf('src/__tests__/store.test.ts')
    expect(r?.kind).toBe('test')
    expect(r?.candidates).toContain('src/store.ts')
  })

  it('根目录上的文件不许长出一个前导斜杠', () => {
    expect(counterpartOf('vite.config.ts')?.candidates[0]).toBe('vite.config.test.ts')
    expect(counterpartOf('vite.config.test.ts')?.candidates[0]).toBe('vite.config.ts')
  })

  // ★ 这一条是整个文件的重点。
  it('★ 名字里带 test 的实现文件**不是**测试', () => {
    const r = counterpartOf('src/main/test-clock.ts')
    expect(r?.kind).toBe('impl')
    expect(r?.candidates[0]).toBe('src/main/test-clock.test.ts')
  })

  it('认不出来的一律回 null —— 别给一个必然不存在、而且念出来很荒唐的名字', () => {
    expect(counterpartOf('README.md')).toBeNull()
    expect(counterpartOf('docs/plans/arch.md')).toBeNull()
    expect(counterpartOf('Makefile')).toBeNull()
    expect(counterpartOf('.gitignore')).toBeNull()
    expect(counterpartOf('src/renderer/src/styles.css')).toBeNull()
  })
})

describe('counterpartOf —— Go / Python', () => {
  it('Go 只有 _test 这一种写法', () => {
    expect(counterpartOf('pkg/server.go')).toEqual({ kind: 'impl', candidates: ['pkg/server_test.go'] })
    expect(counterpartOf('pkg/server_test.go')).toEqual({ kind: 'test', candidates: ['pkg/server.go'] })
  })

  it('Python 两种前后缀都认,外加 tests/ 一级', () => {
    const r = counterpartOf('src/pkg/loader.py')
    expect(r?.kind).toBe('impl')
    expect(r?.candidates[0]).toBe('src/pkg/test_loader.py')
    expect(r?.candidates).toContain('src/pkg/loader_test.py')
    expect(r?.candidates).toContain('src/pkg/tests/test_loader.py')
    // 父目录那一级:`src/pkg/loader.py` ↔ `src/tests/test_loader.py`
    expect(r?.candidates).toContain('src/tests/test_loader.py')
  })

  it('Python 测试回实现:同目录优先,再看"从 tests/ 里出来"', () => {
    const r = counterpartOf('src/tests/test_loader.py')
    expect(r?.kind).toBe('test')
    expect(r?.candidates[0]).toBe('src/tests/loader.py')
    expect(r?.candidates).toContain('src/loader.py')
  })
})

describe('往返', () => {
  // ★ 一来一回必须回到原地 —— 不成立的表现是「按两次 p a 到了第三个文件」,
  //   而那种错在单个方向上各自看都是对的。
  it('★ 实现 → 首选测试 → 回到实现', () => {
    for (const impl of ['src/shared/store.ts', 'a/b/c.tsx', 'pkg/server.go', 'src/pkg/loader.py', 'x.mjs']) {
      const t = counterpartOf(impl)
      expect(t?.kind, impl).toBe('impl')
      const back = counterpartOf(t!.candidates[0])
      expect(back?.kind, t!.candidates[0]).toBe('test')
      expect(back?.candidates[0], impl).toBe(impl)
    }
  })
})
