import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveBrand, type SkinManifest } from '../../../../../src/shared/skin-catalog'

/**
 * 题注在清单里是 `{me}` 模板 + `taglineNoName`:填了名字和没填名字两种情况都要拼出通顺的一句,
 * 没填时不能留下「 的工作手账」这种半截话。
 */
const HERE = fileURLToPath(new URL('.', import.meta.url))
const manifest = JSON.parse(readFileSync(join(HERE, '..', '..', 'selena-plugin.json'), 'utf8')) as { skins: SkinManifest[] }
const skin = manifest.skins.find((s) => s.id === 'shouzhang')!

const expected = (name: string): string => (name ? `${name} 的工作手账` : '工作手账')

describe('手账皮的题注模板', () => {
  it.each(['Ada', '', '张三'])('me = %j', (me) => {
    const b = resolveBrand(skin, me)
    expect(b.tagline).toBe(expected(me))
    expect(b.butlerHeader.sub).toBe(expected(me))
  })
})
