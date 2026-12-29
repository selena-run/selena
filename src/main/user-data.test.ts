import { describe, it, expect, vi } from 'vitest'

// shouldUseDevProfile 是纯函数,但模块顶层 import 了 electron —— 桩掉就够,不需要真 app。
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp', setPath: () => {} } }))

import { shouldUseDevProfile } from './user-data'

const base = { packaged: false, argv: ['electron', '.'], sharedEnv: undefined }

describe('shouldUseDevProfile', () => {
  it('普通 npm run dev:换 selena-dev', () => {
    expect(shouldUseDevProfile(base)).toBe(true)
  })

  it('打包版:一个字都不许改 —— 挪了等于用户数据全丢', () => {
    expect(shouldUseDevProfile({ ...base, packaged: true })).toBe(false)
  })

  it('dev:live 显式共用真实数据', () => {
    expect(shouldUseDevProfile({ ...base, sharedEnv: '1' })).toBe(false)
  })

  it('SELENA_SHARED_USER_DATA 只认 "1" —— 空串/0/true 都不算', () => {
    for (const v of ['', '0', 'true', 'yes']) {
      expect(shouldUseDevProfile({ ...base, sharedEnv: v })).toBe(true)
    }
  })

  // 这一条是 e2e 的命门:harness 靠 `--user-data-dir` 把真实 tasks.json 隔在外面,
  // 而 setPath('userData') 会**盖掉**那个开关。守不住就等于所有探针静默回到共用真实数据。
  it('命令行已给 --user-data-dir(e2e harness):不许再挪', () => {
    expect(shouldUseDevProfile({ ...base, argv: ['electron', '.', '--user-data-dir=/tmp/p'] })).toBe(false)
    expect(shouldUseDevProfile({ ...base, argv: ['electron', '.', '--user-data-dir', '/tmp/p'] })).toBe(false)
  })

  it('前缀形近的开关不算 —— 只认精确名和 `名=值`', () => {
    expect(shouldUseDevProfile({ ...base, argv: ['electron', '.', '--user-data-dir-x'] })).toBe(true)
  })
})
