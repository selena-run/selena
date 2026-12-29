// `initToolPath` 的单测 —— `resolveTool`/`augmentedPath` 那两组在
// `harness/colima-provision.test.ts` 里(函数是从那儿搬过来的,测试留在原地不动,
// 免得为一次搬家改一份还在用的契约测试;见 colima-provision.ts 的 re-export 注释)。

import { afterEach, describe, expect, it } from 'vitest'
import { EXTRA_BIN_DIRS, initToolPath } from './bin-path'

const REAL_PATH = process.env['PATH']
afterEach(() => {
  process.env['PATH'] = REAL_PATH
})

describe('initToolPath —— 进程级把 PATH 补齐', () => {
  it('★ launchd 那份极简 PATH → 两个 homebrew 前缀都补上,而且是**追加**在后面', () => {
    process.env['PATH'] = '/usr/bin:/bin:/usr/sbin:/sbin'
    const added = initToolPath()
    expect(added).toEqual(EXTRA_BIN_DIRS)
    expect(process.env['PATH']).toBe(`/usr/bin:/bin:/usr/sbin:/sbin:${EXTRA_BIN_DIRS.join(':')}`)
  })

  it('本来就齐(在终端里起的 app)→ 一个字不改、回空数组', () => {
    const full = `/usr/bin:${EXTRA_BIN_DIRS.join(':')}:/bin`
    process.env['PATH'] = full
    expect(initToolPath()).toEqual([])
    expect(process.env['PATH']).toBe(full)
  })

  it('只缺一个就只补一个,不重复加已经在里面的那个', () => {
    process.env['PATH'] = `/usr/bin:${EXTRA_BIN_DIRS[0]}`
    expect(initToolPath()).toEqual([EXTRA_BIN_DIRS[1]])
    expect(process.env['PATH']?.split(':').filter((d) => d === EXTRA_BIN_DIRS[0])).toHaveLength(1)
  })

  it('幂等 —— 调两次不会把 PATH 越拼越长(逐点的 augmentedPath 还在,两层会同时生效)', () => {
    process.env['PATH'] = '/usr/bin'
    initToolPath()
    const once = process.env['PATH']
    expect(initToolPath()).toEqual([])
    expect(process.env['PATH']).toBe(once)
  })

  it('PATH 压根没有(env 被清过)→ 只剩那两个前缀,不留空段', () => {
    delete process.env['PATH']
    expect(initToolPath()).toEqual(EXTRA_BIN_DIRS)
    expect(process.env['PATH']).toBe(EXTRA_BIN_DIRS.join(':'))
  })
})
