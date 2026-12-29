import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 手账皮给 Catppuccin 文件图标换手账线色 + 错位马克笔底。「每枚都垫了 .ctp-mk、默认藏住」由核心的
 * src/renderer/src/icons/icons.test.ts 守着。图标正文按路径读 JSON,不 import(插件边界 B1)。
 */
const HERE = fileURLToPath(new URL('.', import.meta.url))
const CORE = join(HERE, '..', '..', '..', '..', '..', 'src', 'renderer', 'src')
const SZ = readFileSync(join(HERE, '..', 'shouzhang.css'), 'utf8')
const icons = (JSON.parse(readFileSync(join(CORE, 'icons', 'catppuccin', 'catppuccin-icons.json'), 'utf8')) as { icons: Record<string, string> }).icons
const manifest = JSON.parse(readFileSync(join(HERE, '..', '..', 'selena-plugin.json'), 'utf8')) as {
  skins: Array<{ id: string; defaultIconTheme?: string }>
}

describe('catppuccin · 手账皮(手账线色 + 错位马克笔底)', () => {
  const used = new Set<string>()
  for (const body of Object.values(icons)) for (const [, v] of body.matchAll(/var\((--ctp-[a-z0-9]+)\)/g)) used.add(v)
  const block = (sel: string): string => {
    const at = SZ.indexOf(sel)
    expect(at, `shouzhang.css 里找不到 ${sel}`).toBeGreaterThan(-1)
    return SZ.slice(SZ.indexOf('{', at), SZ.indexOf('}', at))
  }

  it('用到的每个 --ctp-* 在线色块和马克笔块里都被改写了(漏一个 = 回落到 Latte 原色,纸面上不到 3:1)', () => {
    expect(used.size).toBeGreaterThan(0)
    const line = block(":root[data-skin='shouzhang'] .ftree__icon--ctp {")
    const mk = block(":root[data-skin='shouzhang'] .ftree__icon--ctp .ctp-mk {")
    const miss: string[] = []
    for (const v of used) {
      if (!line.includes(`${v}:`)) miss.push(`线色: ${v}`)
      if (!mk.includes(`${v}:`)) miss.push(`马克笔: ${v}`)
    }
    expect(miss).toEqual([])
    expect(mk).toMatch(/display: inline/)
  })

  it('手账皮默认用这套主题(没手动选过时)', () => {
    expect(manifest.skins.find((s) => s.id === 'shouzhang')?.defaultIconTheme).toBe('catppuccin')
  })
})
