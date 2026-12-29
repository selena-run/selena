// @vitest-environment jsdom
// 只从 M-x 叫的那几条:每条都改对了东西,并且都说了一句 —— 从 M-x 按出来的命令没有按钮可看,
// 底栏那句话是人唯一看得到的回应。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkinManifest } from '../../shared/skin-catalog'
import type { PluginPanelView } from '../../shared/plugins'
import { MX_COMMANDS, type MxCommand } from '../../shared/store'

const asked = vi.hoisted(() => ({ opts: [] as Array<Record<string, unknown>>, answer: null as string | null }))
vi.mock('./minibuffer', () => {
  const ask = async (opts: Record<string, unknown>): Promise<string | null> => {
    asked.opts.push(opts)
    return asked.answer
  }
  return { readString: ask, completingRead: ask }
})

const skins = vi.hoisted(() => ({ list: [] as Array<{ id: string; name: string; modes: string[] }> }))
vi.mock('./skins', () => ({
  skinCatalog: () => skins.list as unknown as SkinManifest[],
  findSkin: (id: string) => skins.list.find((s) => s.id === id) ?? skins.list[0]
}))
vi.mock('./ui-shared', () => ({ isDarkTheme: () => document.documentElement.dataset.theme === 'dark' }))

import { runMxCommand, type MxCommandDeps } from './mx-commands'
import { clearMessage, onMessage } from './echo'

const both = ['light', 'dark']
let said: string[] = []
let off = (): void => {}
const interrupt = vi.fn()
const butler = { attentionMuted: vi.fn(), muteAttention: vi.fn(), unmuteAttention: vi.fn() }

function deps(over: Partial<MxCommandDeps> = {}): MxCommandDeps {
  return {
    skinId: 'selena',
    setSkin: vi.fn(),
    theme: 'light',
    setTheme: vi.fn(),
    wordWrap: false,
    setWordWrap: vi.fn(),
    chat: { tabId: 't1', sessionId: 's1', title: '旧名字', running: false },
    renameChat: vi.fn(),
    panels: [],
    openPanel: vi.fn(),
    ...over
  }
}

async function run(cmd: MxCommand, d: MxCommandDeps = deps()): Promise<string> {
  said = []
  runMxCommand(cmd, d)
  await new Promise((r) => setTimeout(r))
  return said.at(-1) ?? ''
}

beforeEach(() => {
  skins.list = [
    { id: 'selena', name: 'Selena', modes: both },
    { id: 'ink', name: '倒影', modes: both },
    { id: 'night', name: '夜篇', modes: ['dark'] }
  ]
  asked.opts = []
  asked.answer = null
  document.documentElement.dataset.theme = 'light'
  butler.attentionMuted.mockReset().mockResolvedValue(null)
  butler.muteAttention.mockReset().mockResolvedValue([])
  butler.unmuteAttention.mockReset().mockResolvedValue([])
  interrupt.mockReset()
  vi.stubGlobal('window', Object.assign(window, { api: { agent: { interrupt }, butler } }))
  clearMessage()
  off = onMessage((m) => {
    if (m) said.push(m)
  })
})
afterEach(() => {
  off()
  vi.unstubAllGlobals()
})

describe('换风格包', () => {
  it('摆单子挑:只能挑单子上的,挑中的换上', async () => {
    asked.answer = '倒影'
    const d = deps()
    expect(await run('pick-skin', d)).toContain('倒影')
    expect(asked.opts[0]).toMatchObject({ candidates: ['Selena', '倒影', '夜篇'], requireMatch: true })
    expect(d.setSkin).toHaveBeenCalledWith('ink')
  })

  it('取消就什么都不动', async () => {
    const d = deps()
    await run('pick-skin', d)
    expect(d.setSkin).not.toHaveBeenCalled()
  })

  it('★ 两套同名的带上 id —— 挑哪套就换哪套', async () => {
    skins.list.push({ id: 'ink2', name: '倒影', modes: both })
    asked.answer = '倒影(ink2)'
    const d = deps()
    await run('pick-skin', d)
    expect(d.setSkin).toHaveBeenCalledWith('ink2')
  })

  it('下一套 / 上一套:两头接着转', async () => {
    const d = deps()
    await run('next-skin', d)
    expect(d.setSkin).toHaveBeenLastCalledWith('ink')
    await run('prev-skin', d)
    expect(d.setSkin).toHaveBeenLastCalledWith('night')
    await run('next-skin', { ...d, skinId: 'night' })
    expect(d.setSkin).toHaveBeenLastCalledWith('selena')
  })

  it('存着的那套已经卸了:从屏幕上露着的那套往下数', async () => {
    const d = deps({ skinId: 'gone' })
    await run('next-skin', d)
    expect(d.setSkin).toHaveBeenCalledWith('ink')
  })

  it('只有一套:说一句,不假装换了', async () => {
    skins.list = skins.list.slice(0, 1)
    const d = deps()
    expect(await run('next-skin', d)).toBe('只装了这一套风格包')
    expect(d.setSkin).not.toHaveBeenCalled()
  })
})

describe('深浅色', () => {
  it('★ 跟随系统时按屏幕上的样子取反,并且说清不再跟随了', async () => {
    document.documentElement.dataset.theme = 'dark'
    const d = deps({ theme: 'auto' })
    expect(await run('toggle-dark', d)).toContain('不再跟随系统')
    expect(d.setTheme).toHaveBeenCalledWith('light')
  })

  it('已经定死了的,只说换成了什么', async () => {
    const d = deps({ theme: 'light' })
    expect(await run('toggle-dark', d)).toBe('深色')
    expect(d.setTheme).toHaveBeenCalledWith('dark')
  })

  it('这套风格包只有一种:说换不了', async () => {
    const d = deps({ skinId: 'night' })
    expect(await run('toggle-dark', d)).toBe('「夜篇」只有深色,换不了')
    expect(d.setTheme).not.toHaveBeenCalled()
  })
})

it('自动换行:取反并报开还是关', async () => {
  const d = deps({ wordWrap: false })
  expect(await run('toggle-word-wrap', d)).toBe('编辑器自动换行:开')
  expect(d.setWordWrap).toHaveBeenCalledWith(true)
  expect(await run('toggle-word-wrap', deps({ wordWrap: true }))).toBe('编辑器自动换行:关')
})

describe('给对话改名', () => {
  it('带着旧名字问,改成修剪过的新名字', async () => {
    asked.answer = `  ${'新'.repeat(90)}  `
    const d = deps()
    await run('rename-chat', d)
    expect(asked.opts[0]).toMatchObject({ initial: '旧名字' })
    expect(d.renameChat).toHaveBeenCalledWith('s1', '新'.repeat(80))
  })

  it('取消、空名字都不改;空名字说一句', async () => {
    const d = deps()
    await run('rename-chat', d)
    asked.answer = '  '
    expect(await run('rename-chat', d)).toContain('没改')
    expect(d.renameChat).not.toHaveBeenCalled()
  })

  it('一句都没发过的对话:不问,说明白', async () => {
    const d = deps({ chat: { tabId: 't1', sessionId: null, title: null, running: false } })
    expect(await run('rename-chat', d)).toContain('还没开始')
    expect(asked.opts).toHaveLength(0)
  })
})

describe('停下回答', () => {
  it('在写就停那一条', async () => {
    expect(await run('stop-answer', deps({ chat: { tabId: 't9', sessionId: 's', title: '', running: true } }))).toBeTruthy()
    expect(interrupt).toHaveBeenCalledWith('t9')
  })

  it('没在写:说一句,不往下发', async () => {
    expect(await run('stop-answer')).toContain('没有在写')
    expect(interrupt).not.toHaveBeenCalled()
  })
})

describe('静音', () => {
  it('没静音 → 静音;静音着 → 取消', async () => {
    expect(await run('mute-attention')).toContain('静音 30 分钟')
    expect(butler.muteAttention).toHaveBeenCalledOnce()
    butler.attentionMuted.mockResolvedValue('2026-12-25T10:00:00Z')
    expect(await run('mute-attention')).toContain('取消静音')
    expect(butler.unmuteAttention).toHaveBeenCalledOnce()
  })

  it('没做成也说', async () => {
    butler.muteAttention.mockRejectedValue(new Error('x'))
    expect(await run('mute-attention')).toContain('没改成')
  })
})

describe('打开插件面板', () => {
  const v = (panel: string, title: string, over: Partial<PluginPanelView> = {}): PluginPanelView => ({ plugin: 'rel', panel, projectId: 'p1', title, glyph: 'R', name: '发布', fit: 'yes', live: true, ...over })

  it('★ 只列在跑的、没被判为不适用的;没判出来的带上原因', async () => {
    const panels = [v('a', '甲'), v('b', '乙', { fit: 'no' }), v('c', '丙', { live: false }), v('d', '丁', { fit: 'unknown', reason: '连不上' }), v('e', '戊', { fit: 'checking' })]
    asked.answer = '丁'
    const d = deps({ panels })
    await run('open-plugin-panel', d)
    expect(asked.opts[0].candidates).toEqual(['甲', '丁', '戊'])
    expect(asked.opts[0].takeTop, '直接回车就开高亮的那条').toBe(true)
    const meta = asked.opts[0].meta as (c: string) => string
    expect(meta('丁')).toContain('连不上')
    expect(meta('戊')).toContain('正在判断')
    expect(d.openPanel).toHaveBeenCalledWith(panels[3])
  })

  it('重名的分得开', async () => {
    const panels = [v('a', '面板'), v('b', '面板', { plugin: 'ci', name: '构建' })]
    asked.answer = '面板(构建 · b)'
    const d = deps({ panels })
    await run('open-plugin-panel', d)
    expect(d.openPanel).toHaveBeenCalledWith(panels[1])
  })

  it('没得开时说清是哪一种:在「日常」、都不适用、压根没有', async () => {
    expect(await run('open-plugin-panel', deps({ panels: null }))).toContain('日常')
    expect(await run('open-plugin-panel', deps({ panels: [v('a', '甲', { fit: 'no' })] }))).toContain('没有适用于这个项目')
    expect(await run('open-plugin-panel', deps())).toContain('没有在用的插件带面板')
    expect(asked.opts).toHaveLength(0)
  })
})

it('★ 没有对话、单子上什么都没有时,每一条都仍然有话说或在问话', async () => {
  for (const c of MX_COMMANDS) {
    asked.opts = []
    const text = await run(c, deps({ chat: null }))
    expect(text !== '' || asked.opts.length > 0, c).toBe(true)
  }
})
