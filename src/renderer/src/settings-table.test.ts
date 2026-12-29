// 设置页表(settings-table.ts):核心页 + 插件声明的页 / 搜索条目拼成左栏和索引。
import { describe, expect, it } from 'vitest'
import type { IntegrationInfo } from '../../shared/integrations'
import { CORE_PAGES, integAnchorId, integCardId, pluginRowId, settingsTable } from './settings-table'

const info = (id: string, over: Partial<IntegrationInfo> = {}): IntegrationInfo => ({ id, name: `名-${id}`, glyph: '某', connected: true, layer: false, settings: true, ...over })
const ids = (t: ReturnType<typeof settingsTable>): string[] => t.pages.map((p) => p.id)

describe('settingsTable', () => {
  it('没有插件:左栏就是核心页表,索引就是各页条目(页 id 不重复、每条都落在存在的页上)', () => {
    const t = settingsTable([])
    expect(ids(t)).toEqual(CORE_PAGES.map((p) => p.id))
    expect(new Set(ids(t)).size).toBe(t.pages.length)
    expect(t.index).toHaveLength(CORE_PAGES.reduce((n, p) => n + p.items.length, 0))
    expect(t.index.every((h) => ids(t).includes(h.cat))).toBe(true)
    expect(t.index.find((h) => h.label === '快捷键')).toMatchObject({ cat: 'input', anchor: 'shortcuts' })
  })

  it('「集成」兜底页没了;「插件管理」在自己的「插件」组,不再和模型 / 节点 / 手机混在「连接」里', () => {
    const t = settingsTable([])
    expect(ids(t)).not.toContain('integrations')
    expect(t.pages.find((p) => p.id === 'plugins')).toEqual({ id: 'plugins', name: '插件管理', group: '插件' })
    expect(t.pages.filter((p) => p.group === '连接').map((p) => p.name)).toEqual(['模型', '节点', '扩展', '手机'])
  })

  it('★ 有设置卡的插件一律自己占一页,按登记顺序接在「插件管理」后面;页名缺省用插件名', () => {
    const t = settingsTable([info('a'), info('b', { alias: '别名', page: { name: '构建', index: [{ label: '证书', anchor: 'cert', alias: '签名' }, { label: '只跳页' }] } })])
    expect(t.pages.filter((p) => p.group === '插件').map((p) => p.name)).toEqual(['插件管理', '名-a', '构建'])
    const k = ids(t).indexOf('plugins')
    expect(t.pages.slice(k + 1, k + 3)).toEqual([
      { id: 'integ:a', name: '名-a', group: '插件', integrationId: 'a' },
      { id: 'integ:b', name: '构建', group: '插件', integrationId: 'b' }
    ])
    // 组是连着的:插件页后面紧跟的就是下一组,不会把「插件」组切成两段。
    expect(t.pages[k + 3]?.group).not.toBe('插件')
    expect(t.index.filter((h) => h.cat === 'integ:b')).toEqual([
      { cat: 'integ:b', label: '名-b', domId: integCardId('b'), alias: '别名' },
      { cat: 'integ:b', label: '证书', domId: integAnchorId('b', 'cert'), alias: '名-b 签名' },
      { cat: 'integ:b', label: '只跳页', alias: '名-b' }
    ])
    expect(t.index).toContainEqual({ cat: 'integ:a', label: '名-a', domId: integCardId('a') })
  })

  it('没设置卡的插件不占页(不留空白页),搜它的名字落到「插件管理」上它那一行', () => {
    const t = settingsTable([info('a', { settings: false, alias: '别名' })])
    expect(ids(t)).not.toContain('integ:a')
    expect(t.index).toContainEqual({ cat: 'plugins', label: '名-a', domId: pluginRowId('a'), alias: '别名' })
    expect(t.index.every((h) => ids(t).includes(h.cat))).toBe(true)
  })
})
