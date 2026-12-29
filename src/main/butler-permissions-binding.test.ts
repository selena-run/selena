import { describe, it, expect, vi } from 'vitest'

// 设计文档 §6.5.2「两个特例变成两行数据」的接线测试:秘书的 allow/deny
// 名单不再是 butler.ts 自己 sidecar 里的字段,换成了「全局(主对话)那副 ⊕ bySlot.butler」的
// 并集。这份测试走**真实**的 userData 临时目录(不是 butler.test.ts 那套完全虚拟化的 fs 桩 ——
// 那套桩不区分文件路径,model-config.json/slot-bindings.json 的读会意外落到 butler 那份
// diskState 上,测不出真实的跨模块接线),所以单独开一个文件。
const userData = mkdtempSync(join(tmpdir(), 'selena-butlerperm-'))
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { getPermissions, setPermissions } from './butler'
import { setModelConfig } from './model-config'
import { slotLayer } from './slot-bindings'
import { DEFAULT_BUTLER_PERMISSIONS } from '../shared/butler'

const clean = (): void => rmSync(userData, { recursive: true, force: true })

describe('秘书权限 · 和主对话名单的接线(§6.5.2)', () => {
  it('全新安装:两边都没配过 → 逐字节等于默认档(全权、无名单)', () => {
    clean()
    expect(getPermissions()).toEqual(DEFAULT_BUTLER_PERMISSIONS)
  })

  it('★ 主对话(全局)的 deny 对秘书也生效 —— 并集,不是替换', () => {
    clean()
    setModelConfig({ permissions: { allow: [], deny: ['WebFetch'] } })
    expect(getPermissions().deny).toContain('WebFetch')
  })

  // 回归:用户已确认按文档字面实现——allow 也走并集,这是一次真实的行为变化,这里钉住它。
  it('★★ 主对话的 allow 也会"泄露"给秘书(哪怕她的档位是「只看不动」)', () => {
    clean()
    setModelConfig({ permissions: { allow: ['Bash(npm run *)'], deny: [] } })
    setPermissions({ level: 'readonly', redlines: true, allow: [], deny: [] })
    const p = getPermissions()
    expect(p.level).toBe('readonly') // 档位是她自己的,不受全局影响
    expect(p.allow).toContain('Bash(npm run *)') // 但 allow 名单并集进来了
  })

  it('setPermissions 存的 level/redlines 在 sidecar 里,allow/deny 存进 bySlot.butler', () => {
    clean()
    // model-config.ts 的内存缓存不因 `clean()`(只删磁盘)而重置——同其余测试文件的既有惯例,
    // 显式把全局名单归零,不依赖"看起来是全新的"这份错觉。
    setModelConfig({ permissions: { allow: [], deny: [] } })
    setPermissions({ level: 'minimal', redlines: false, allow: ['A'], deny: ['D'] })
    expect(getPermissions()).toEqual({ level: 'minimal', redlines: false, allow: ['A'], deny: ['D'] })
    expect(slotLayer('butler')?.permissions).toEqual({ allow: ['A'], deny: ['D'] })
  })

  it('两边各自的名单会合并去重,不会互相顶掉', () => {
    clean()
    setModelConfig({ permissions: { allow: ['G'], deny: ['G-deny'] } })
    setPermissions({ level: 'full', redlines: true, allow: ['B'], deny: ['B-deny'] })
    const p = getPermissions()
    expect(p.allow.sort()).toEqual(['B', 'G'].sort())
    expect(p.deny.sort()).toEqual(['B-deny', 'G-deny'].sort())
  })
})

// 「老 sidecar 里的 allow/deny 一次性迁进 bySlot.butler」这条本身是 slot-bindings.ts 的
// `migrateButlerPermsOnce`(纯 IO 但不依赖 butler.ts 的模块级缓存)——见 slot-bindings.test.ts。
// 这里不重复测"第一次 load() 触发迁移"那个时序:要么污染 butler.ts 的模块级 `snapshot` 缓存,
// 要么得 `vi.resetModules()`,而那会让本文件顶部静态 import 的 setModelConfig/slotLayer
// 和重置后的 butler.ts 内部用的是两个不同的模块实例,反而测不出真相。
