import { describe, it, expect, vi } from 'vitest'

const userData = mkdtempSync(join(tmpdir(), 'selena-slotbindings-'))
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { __resetSlotBindingsForTest, listSlotBindings, migrateButlerPermsOnce, setSlotLayer, slotLayer } from './slot-bindings'

const clean = (): void => {
  rmSync(userData, { recursive: true, force: true })
  __resetSlotBindingsForTest()
}

describe('slotLayer / setSlotLayer', () => {
  it('没设过 → undefined', () => {
    clean()
    expect(slotLayer('butler')).toBeUndefined()
    expect(listSlotBindings()).toEqual({})
  })

  it('设了就能读回来', () => {
    clean()
    setSlotLayer('classify', { accountId: 'gw-1', compactWindow: 200_000 })
    expect(slotLayer('classify')).toEqual({ accountId: 'gw-1', compactWindow: 200_000 })
  })

  it('null 清掉这个槽位(而不是清空整张表)', () => {
    clean()
    setSlotLayer('classify', { accountId: 'gw-1' })
    setSlotLayer('scan', { accountId: 'gw-2' })
    setSlotLayer('classify', null)
    expect(slotLayer('classify')).toBeUndefined()
    expect(slotLayer('scan')).toEqual({ accountId: 'gw-2' })
  })

  it('空对象等价于没有覆盖(coerceLayerSettings 把它当没有)', () => {
    clean()
    setSlotLayer('butler', {})
    expect(slotLayer('butler')).toBeUndefined()
  })
})

describe('migrateButlerPermsOnce', () => {
  it('slot-bindings.json 已经存在 → 不跑(哪怕传了非空名单)', () => {
    clean()
    // `setSlotLayer` 是去抖落盘(createWriter),不能指望它在这一行之后就已经写到磁盘上 ——
    // 直接写文件,只钉"migrateButlerPermsOnce 只看磁盘存不存在"这一条本身。
    mkdirSync(userData, { recursive: true })
    writeFileSync(join(userData, 'slot-bindings.json'), JSON.stringify({ scan: { accountId: 'x' } }))
    migrateButlerPermsOnce(['legacy'], [])
    expect(slotLayer('butler')).toBeUndefined()
  })

  it('文件不存在 + 名单为空 → 不建文件(空名单没什么好迁的)', () => {
    clean()
    migrateButlerPermsOnce([], [])
    expect(existsSync(join(userData, 'slot-bindings.json'))).toBe(false)
  })

  it('★ 文件不存在 + 名单非空 → 迁进 bySlot.butler,并真的落盘', () => {
    clean()
    migrateButlerPermsOnce(['legacy-allow'], ['legacy-deny'])
    expect(slotLayer('butler')).toEqual({ permissions: { allow: ['legacy-allow'], deny: ['legacy-deny'] } })
    const onDisk = JSON.parse(readFileSync(join(userData, 'slot-bindings.json'), 'utf8'))
    expect(onDisk.butler.permissions.allow).toEqual(['legacy-allow'])
  })
})
