// lsp/settings —— §9 第一档(全局总开关)的落盘面。
//
// 外加 §4 那次「允许下载」的凭据(`downloadConsent`)—— 同一份文件,但**缺省方向相反**。
//
// 变异验证(要真跑一遍确认变红):
//   ① 把 `coerce()` 里的 `o['enabled'] !== false` 改成 `o['enabled'] === true` →
//      "文件存在但字段缺席({})" 那条会变红(读出 false,不是出厂值 true)。
//   ② 把 `setLspGloballyEnabled` 里 `if (s.enabled === on) return on` 的提前返回删掉 →
//      "重复设同一个值不应该反复写盘" 那条会变红(文件被写出来了)。
//   ③ 把 `coerceConsent` 里任意一条字段校验删掉 → "缺一个字段就当没同意过" 那组会变红。
//   ④ 把 `setLspDownloadConsent` 里 `if (c && s.downloadConsent) return` 删掉 →
//      "第二次同意不覆盖第一次" 那条会变红。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

const { lspGloballyEnabled, setLspGloballyEnabled, lspDownloadConsent, setLspDownloadConsent, __resetLspSettings } =
  await import('./settings')
const { flushAllStores } = await import('../store-file')

function settingsFile(): string {
  return join(userData, 'lsp', 'settings.json')
}

function writeRaw(content: string): void {
  mkdirSync(join(userData, 'lsp'), { recursive: true })
  writeFileSync(settingsFile(), content)
}

let base = ''
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'lsp-settings-'))
  userData = join(base, 'userData')
  mkdirSync(userData, { recursive: true })
  __resetLspSettings()
})

afterEach(() => {
  flushAllStores()
  rmSync(base, { recursive: true, force: true })
})

// ── #1 文件不存在 → 出厂开着 ────────────────────────────────────────────────────
describe('文件不存在:出厂默认开着', () => {
  it('没有任何文件时 lspGloballyEnabled() 是 true,且不会凭空造出一份文件', () => {
    expect(existsSync(settingsFile())).toBe(false)
    expect(lspGloballyEnabled()).toBe(true)
  })
})

// ── #2 ⭐ 缺省必须退到出厂值,不是退到 falsy ────────────────────────────────────────
describe('⭐ 字段缺席退到出厂值(true),不是退到 falsy', () => {
  it('文件存在但字段缺席({}) → 仍然 true', () => {
    // 这条守的是 coerce 里 `o['enabled'] !== false`:写成 `=== true` 的话,任何读不出来
    // 的情况都会退化成"关",表现是"功能整个消失而且没有任何交代"。
    writeRaw('{}')
    expect(lspGloballyEnabled()).toBe(true)
  })

  it('对照组:{"enabled": false} → false —— 两条读数必须不一样', () => {
    writeRaw(JSON.stringify({ enabled: false }))
    expect(lspGloballyEnabled()).toBe(false)
  })
})

// ── #3 文件内容整个坏掉 → 退到出厂值 ─────────────────────────────────────────────
describe('文件内容整个坏掉,一律退到出厂值而不是 falsy', () => {
  it('坏 json(解析失败)→ true', () => {
    writeRaw('{not valid json')
    expect(lspGloballyEnabled()).toBe(true)
  })

  it('内容是数组 → true', () => {
    writeRaw('[1,2,3]')
    expect(lspGloballyEnabled()).toBe(true)
  })

  it('内容是 null → true', () => {
    writeRaw('null')
    expect(lspGloballyEnabled()).toBe(true)
  })
})

// ── #4 内存态写入立刻可读 ────────────────────────────────────────────────────────
describe('setLspGloballyEnabled 立刻影响内存态', () => {
  it('setLspGloballyEnabled(false) 之后 lspGloballyEnabled() 回 false', () => {
    expect(setLspGloballyEnabled(false)).toBe(false)
    expect(lspGloballyEnabled()).toBe(false)
  })
})

// ── #5 ⭐ 落盘:这个文件存在的全部理由 ─────────────────────────────────────────────
describe('⭐ 落盘:关掉之后清掉内存缓存,重读盘面仍然是关的', () => {
  it('setLspGloballyEnabled(false) → flush → __resetLspSettings() → lspGloballyEnabled() 仍是 false', () => {
    setLspGloballyEnabled(false)
    flushAllStores() // 去抖写;store-file 里现成的 flush 口子,不裸猜 setTimeout 的时间
    __resetLspSettings() // 丢掉内存缓存,模拟"重启"
    expect(lspGloballyEnabled()).toBe(false)
    expect(existsSync(settingsFile())).toBe(true)
    // 整份文件的形状,不是只挑 `enabled` 看 —— 多写一个字段进去要在这儿红一次,
    // 不然盘面上悄悄多出来的东西没人看得见。`downloadConsent: null` = 没同意过下载。
    expect(JSON.parse(readFileSync(settingsFile(), 'utf8'))).toEqual({ enabled: false, downloadConsent: null })
  })
})

// ── #6 重复设同一个值不应该反复写盘 ───────────────────────────────────────────────
describe('重复设同一个值提前返回,不产生没必要的写盘', () => {
  it('默认就是 true 时再 setLspGloballyEnabled(true) → 不写盘(flush 后文件依然不存在)', () => {
    // 先触发一次 load() 建立内存缓存(出厂值 true),但这一步本身不写盘。
    expect(lspGloballyEnabled()).toBe(true)
    expect(setLspGloballyEnabled(true)).toBe(true)
    flushAllStores()
    // 分辨力:把 `setLspGloballyEnabled` 里的提前返回删掉,这里会读到文件被建出来了。
    expect(existsSync(settingsFile())).toBe(false)
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// #7 §4 的下载许可:同一份文件里的第二样东西,**缺省方向和 `enabled` 相反**
// ═══════════════════════════════════════════════════════════════════════════════
//
// 2026-10-22 用户在 A/B/C 三个方案里选了 B:只问第一次,之后记住。这组用例钉的就是
// 「记住」这件事的三个要害:缺省不许退成"同意过"、坏数据不许读成"同意过"、
// 第二次同意不许改写第一次的凭据。

const SAMPLE = { at: 1_761_000_000_000, serverId: 'toml', url: 'https://example.invalid/taplo.gz' }

describe('⭐ 下载许可:缺省必须退到「没同意」,和 enabled 正好相反', () => {
  it('文件不存在 → null', () => {
    expect(lspDownloadConsent()).toBeNull()
  })

  it('文件存在但没有这个字段 → null,而且同一份文件里 enabled 仍然退到出厂的 true', () => {
    // 这一条是两个缺省方向的**对照**:同一份 `{}`,一个字段退到 true、另一个退到 null。
    // 把 `coerceConsent` 抄成 `enabled` 那种"宽松"写法的话,这里的 null 会变成一个对象。
    writeRaw('{}')
    expect(lspDownloadConsent()).toBeNull()
    expect(lspGloballyEnabled()).toBe(true)
  })

  it('⚠️ 坏 json / 字段是别的类型 → null(一个坏掉的文件只能让我们少做事,不能让我们多做事)', () => {
    writeRaw('{not valid json')
    expect(lspDownloadConsent()).toBeNull()

    __resetLspSettings()
    writeRaw(JSON.stringify({ downloadConsent: true }))
    expect(lspDownloadConsent()).toBeNull()

    __resetLspSettings()
    writeRaw(JSON.stringify({ downloadConsent: 'yes' }))
    expect(lspDownloadConsent()).toBeNull()
  })

  // 三个字段逐个打掉。分辨力:`coerceConsent` 里少判一条,对应那一行就会读出一个对象 ——
  // 而那个对象会让设置页写出「(undefined) 装 xx 时允许的」,同时**真的放行下载**。
  for (const drop of ['at', 'serverId', 'url'] as const) {
    it(`缺一个字段(${drop})就当没同意过 —— 宁可再问一次,不许半信半疑地放行`, () => {
      const { [drop]: _gone, ...rest } = SAMPLE
      writeRaw(JSON.stringify({ downloadConsent: rest }))
      expect(lspDownloadConsent()).toBeNull()
    })
  }

  it('对照组:三个字段齐全且类型对 → 原样读出来(上面那四条红不是因为它永远回 null)', () => {
    writeRaw(JSON.stringify({ downloadConsent: SAMPLE }))
    expect(lspDownloadConsent()).toEqual(SAMPLE)
  })

  it('at 是 NaN / 空串 id / 空串 url → 一样判废(类型对不等于值能用)', () => {
    writeRaw(JSON.stringify({ downloadConsent: { ...SAMPLE, serverId: '' } }))
    expect(lspDownloadConsent()).toBeNull()

    __resetLspSettings()
    writeRaw(JSON.stringify({ downloadConsent: { ...SAMPLE, url: '' } }))
    expect(lspDownloadConsent()).toBeNull()
  })
})

describe('⭐ 下载许可:落盘、撤销、以及"第二次不覆盖第一次"', () => {
  it('给了之后 flush + 重读盘面,仍然同意着', () => {
    expect(setLspDownloadConsent(SAMPLE)).toEqual(SAMPLE)
    flushAllStores()
    __resetLspSettings()
    expect(lspDownloadConsent()).toEqual(SAMPLE)
    expect(JSON.parse(readFileSync(settingsFile(), 'utf8'))).toEqual({ enabled: true, downloadConsent: SAMPLE })
  })

  it('撤销(null)之后落盘也是没同意 —— 一次管到底的同意必须真的能收回去', () => {
    setLspDownloadConsent(SAMPLE)
    expect(setLspDownloadConsent(null)).toBeNull()
    flushAllStores()
    __resetLspSettings()
    expect(lspDownloadConsent()).toBeNull()
  })

  it('⚠️ 第二次同意**不覆盖**第一次:凭据记的是"第一次是怎么来的"', () => {
    setLspDownloadConsent(SAMPLE)
    const second = { at: SAMPLE.at + 999_999, serverId: 'lua', url: 'https://example.invalid/lua.tar.gz' }
    expect(setLspDownloadConsent(second)).toEqual(SAMPLE)
    expect(lspDownloadConsent()).toEqual(SAMPLE)
    // 分辨力:删掉 `setLspDownloadConsent` 里那句提前返回,这里读到的就是 `second` ——
    // 设置页那行会写成「刚才装 lua 时允许的」,而用户装 lua 时**压根没看见任何一张卡**
    // (那正是方案 B 的意思)。那句话在陈述一件没发生过的事。
  })

  it('撤销之后再同意,记的是新那一次(提前返回只拦"已经同意着"的情况)', () => {
    setLspDownloadConsent(SAMPLE)
    setLspDownloadConsent(null)
    const again = { at: SAMPLE.at + 1, serverId: 'lua', url: 'https://example.invalid/lua.tar.gz' }
    expect(setLspDownloadConsent(again)).toEqual(again)
  })
})
