// 插件交来的集成视图模型按白名单重建(integ-sanitize.ts)。两条线:
//  ① 合法的一个字段都不能丢 —— 飞书项目这类现成插件的卡原样过;
//  ② 类型不对的丢掉,渲染层拿到的永远是 shared/integrations.ts 说的形状(画坏卡的崩溃在 integrations.test.tsx 实测)。
import { describe, expect, it } from 'vitest'
import type { IntegDialog } from '../../shared/integrations'
import { INTEG_LIMITS, sanitizeBadges, sanitizeBlock, sanitizeButton, sanitizeDialog, sanitizeLayer, sanitizePrompt, sanitizeSettingsPage } from './integ-sanitize'

const FULL: IntegDialog = {
  integrationId: 'p',
  id: 'c1',
  title: '全块',
  subtitle: '副标题',
  glyph: '飞',
  status: { text: '已连接', tone: 'ok' },
  blocks: [
    { kind: 'rows', rows: [{ k: '状态', v: '进行中', tone: 'pending', sub: '小字', from: '旧值' }] },
    { kind: 'note', text: '说明', tone: 'warn' },
    { kind: 'code', text: 'abc', hint: '复制' },
    { kind: 'tabs', name: 'tab', value: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B', disabled: true, hint: 'h' }] },
    { kind: 'field', name: 'f1', label: '文本', type: 'text', value: 'x', hint: 'h', placeholder: 'p', refresh: true },
    { kind: 'field', name: 'f2', label: '下拉', type: 'select', value: 'a', options: [{ value: 'a', label: 'A' }] },
    { kind: 'field', name: 'f3', label: '勾', type: 'checkbox', value: true },
    { kind: 'search', name: 'q', value: '', placeholder: '搜' },
    { kind: 'choices', name: 'ch', value: 'v', groups: [{ title: '组', sub: 's', items: [{ value: 'v', label: 'V', sub: 'vs' }] }], empty: '没有' },
    {
      kind: 'table',
      name: 'tbl',
      columns: ['标题', '去向'],
      rows: [{ id: 'r1', checked: true, title: '行', action: '推', target: { value: 't', options: [{ value: 't', label: 'T' }] }, targetText: 'tt', range: { start: '2026-12-20', end: '2026-12-21' }, rangeText: 'rt', disabled: false }]
    },
    { kind: 'results', items: [{ tone: 'ok', label: 'L', text: 'T' }] },
    { kind: 'buttons', buttons: [{ id: 'go', label: '去', tone: 'primary', input: { a: 1 }, title: '提示' }, { id: 'web', label: '网页', href: 'https://example.com/x' }] },
    { kind: 'note', text: '跑 npm i', parts: [{ text: '跑 ' }, { text: 'npm i', code: true, strong: true }] },
    { kind: 'field', name: 'n1', label: '端口', type: 'number', value: '8080', unit: '号', min: 1, max: 65535, disabled: true },
    { kind: 'field', name: 'f4', label: '名字', type: 'text', value: '', submitOnEnter: 'add' },
    { kind: 'field', name: 'f5', label: '静音', type: 'checkbox', value: false, inline: true },
    { kind: 'choices', name: 'ch2', value: '', groups: [], refresh: true },
    { kind: 'section', title: '连接', pill: { text: '已连', tone: 'ok' }, anchor: 'conn_1' },
    { kind: 'progress', ratio: 0.5, text: '一半', steps: [{ label: '下载', state: 'done' }, { label: '装', state: 'now' }, { label: '起', state: 'todo' }] },
    { kind: 'image', src: 'data:image/png;base64,iVBORw0KGgo=', alt: '码', caption: '扫一下' },
    {
      kind: 'list',
      items: [{ id: 'i1', title: '项', sub: '小字', badge: { text: '新', tone: 'accent' }, note: '备注', buttons: [{ id: 'rm', label: '删', background: true }] }],
      empty: '空'
    },
    { kind: 'tags', name: 'kw', items: [{ value: 'a' }, { value: 'b', badge: { text: '3', tone: 'muted' } }], placeholder: '加一个', max: 10 },
    { kind: 'drop', action: 'up', label: '拖进来', hint: '只收 apk', accept: ['.apk', 'image/*', 'application/vnd.android.package-archive'], paste: true, maxBytes: 1024 },
    { kind: 'say', title: '第 1 批正常', text: '接着发', tone: 'ok', minor: true },
    { kind: 'lanes', lanes: [{ label: '第 1 批', cells: [{ state: 'done', n: 1 }], current: true }, { label: '第 2 批', cells: [{ state: 'bad', n: 1 }, { state: 'now', n: 2 }, { state: 'todo', n: 3 }] }], stopAfter: 1 },
    { kind: 'steps', items: [{ state: 'done', text: '查了日志', sub: '没有新错误' }, { state: 'info', text: '看代码' }] },
    { kind: 'patch', lines: [{ text: 'a' }, { op: 'add', text: '' }, { op: 'del', text: 'b' }] },
    {
      kind: 'pane',
      title: '新旧对比',
      blocks: [{ kind: 'trend', from: 1_800_000_000_000, step: 30_000, legend: { fresh: '新版本', base: '旧版本' }, mark: { at: 1_800_000_030_000, text: '换好' }, items: [{ label: '内存', unit: 'GB', fresh: [null, 1, 2], base: [1, 1, 1], limit: 4 }] }]
    }
  ],
  buttons: [{ id: 'dialog.close', label: '取消', tone: 'ghost' }, { id: 'del', label: '删', tone: 'danger', disabled: true }, { id: 'go', label: '发布', confirm: { text: '发到线上?', label: '发布' }, enableAt: 1_800_000_000_000 }, { id: 'log', label: '日志', tone: 'link', active: true }],
  picker: { name: 'env', label: '环境', value: 'pre', options: [{ value: 'pre', label: 'pre' }, { value: 'online', label: 'online' }] },
  footnote: '脚注',
  wide: true,
  pollMs: 3000
}

describe('sanitizeDialog', () => {
  it('★ 合法的卡(每种块、每个可选字段都带上)原样过', () => {
    const drop = { n: 0 }
    expect(sanitizeDialog('p', structuredClone(FULL), '插件名', drop)).toEqual(FULL)
    expect(drop.n).toBe(0)
  })

  it('integrationId 强制成插件 id;缺 id 认不出 → null;缺标题用插件名', () => {
    expect(sanitizeDialog('p', { ...FULL, integrationId: 'core' }, 'x')?.integrationId).toBe('p')
    expect(sanitizeDialog('p', { ...FULL, id: 5 }, 'x')).toBeNull()
    expect(sanitizeDialog('p', 'junk', 'x')).toBeNull()
    expect(sanitizeDialog('p', { id: 'c', blocks: 'x', buttons: null }, '插件名')).toEqual({ integrationId: 'p', id: 'c', title: '插件名', blocks: [], buttons: [] })
  })

  it('★ 会让渲染层崩的坏类型:整块 / 整项丢,计数', () => {
    const drop = { n: 0 }
    const d = sanitizeDialog(
      'p',
      {
        id: 'c',
        title: 't',
        blocks: [
          { kind: 'rows', rows: 'not-a-list' },
          { kind: 'rows', rows: [null, { k: 1, v: 'x' }, { k: 'k', v: 'v' }] },
          { kind: 'field', name: 'f', label: 'l', type: 'select', value: 3, options: [null, { value: 'a' }, { value: 'b', label: 'B' }] },
          { kind: 'field', name: 'f', label: 'l', type: 'color', value: '' },
          { kind: 'table', name: 't', columns: [1, 'c'], rows: [{ id: 'r', title: 't', range: { start: 'tomorrow', end: '2026-12-20' }, target: { value: 1 } }] },
          { kind: 'evil', html: '<img onerror=1>' },
          { kind: 'toString' },
          'junk'
        ],
        buttons: [{ id: 'x' }, { id: 'ok', label: 'OK', tone: 'neon' }],
        status: { text: 's', tone: 'rainbow' }
      },
      'x',
      drop
    )!
    expect(d.blocks).toEqual([
      { kind: 'rows', rows: [] },
      { kind: 'rows', rows: [{ k: 'k', v: 'v' }] },
      { kind: 'field', name: 'f', label: 'l', type: 'select', value: '', options: [{ value: 'b', label: 'B' }] },
      { kind: 'table', name: 't', columns: ['c'], rows: [{ id: 'r', checked: false, title: 't', action: '' }] }
    ])
    expect(d.buttons).toEqual([{ id: 'ok', label: 'OK' }])
    expect(d.status).toBeUndefined()
    expect(drop.n).toBe(5) // 坏 field type、evil、toString、junk 四块 + 缺 label 的按钮
  })

  it('★ 按钮 href 只放 http / https / mailto', () => {
    const b = (href: string): unknown => sanitizeBlock({ kind: 'buttons', buttons: [{ id: 'a', label: 'a', href }] })
    expect(b('javascript:alert(1)')).toEqual({ kind: 'buttons', buttons: [{ id: 'a', label: 'a' }] })
    expect(b('file:///etc/passwd')).toEqual({ kind: 'buttons', buttons: [{ id: 'a', label: 'a' }] })
    expect(b('mailto:a@b.c')).toEqual({ kind: 'buttons', buttons: [{ id: 'a', label: 'a', href: 'mailto:a@b.c' }] })
  })

  it('★ 扩块集的坏输入', () => {
    // 图只收 base64 的四种位图:svg 能带脚本,http 会让渲染层去外面取图。
    expect(sanitizeBlock({ kind: 'image', src: 'data:image/svg+xml;base64,PHN2Zz4=', alt: '' })).toBeNull()
    expect(sanitizeBlock({ kind: 'image', src: 'https://evil.example/x.png', alt: '' })).toBeNull()
    expect(sanitizeBlock({ kind: 'image', src: 'data:image/png;base64,AAAA" onerror="x', alt: '' })).toBeNull()
    expect(sanitizeBlock({ kind: 'image', src: 'data:image/png;base64,' + 'A'.repeat(INTEG_LIMITS.imageChars), alt: '' })).toBeNull()
    // 锚点进 DOM id,只放安全字符;坏了丢锚点不丢块。
    expect(sanitizeBlock({ kind: 'section', title: 't', anchor: 'a b"><x' })).toEqual({ kind: 'section', title: 't' })
    // 认不出的 accept 一条条丢,maxBytes 顶到硬上限。
    expect(sanitizeBlock({ kind: 'drop', action: 'a', label: 'l', accept: ['.apk', 'apk', '*/*', 'image/*', 5], maxBytes: 1e12 })).toEqual({
      kind: 'drop',
      action: 'a',
      label: 'l',
      accept: ['.apk', 'image/*'],
      maxBytes: INTEG_LIMITS.dropBytes[1]
    })
    expect(sanitizeBlock({ kind: 'drop', label: 'l', accept: [] })).toBeNull()
    // number 字段:数字值转成串;别的类型带的 number 专属属性不留。
    expect(sanitizeBlock({ kind: 'field', name: 'n', label: 'l', type: 'number', value: 3 })).toEqual({ kind: 'field', name: 'n', label: 'l', type: 'number', value: '3' })
    expect(sanitizeBlock({ kind: 'field', name: 'n', label: 'l', type: 'text', value: '', unit: 'x', min: 1, inline: true })).toEqual({ kind: 'field', name: 'n', label: 'l', type: 'text', value: '' })
    // ratio 夹进 0~1;步骤状态认不出的那一步丢。
    expect(sanitizeBlock({ kind: 'progress', ratio: 7, steps: [{ label: 'a', state: 'boom' }, { label: 'b', state: 'done' }] })).toEqual({
      kind: 'progress',
      ratio: 1,
      steps: [{ label: 'b', state: 'done' }]
    })
    // 列表项缺 id 丢(项上的按钮要靠它回指);项上按钮封顶。
    const l = sanitizeBlock({ kind: 'list', items: [{ title: 'x' }, { id: 'a', title: 'A', buttons: Array.from({ length: 9 }, (_, i) => ({ id: `b${i}`, label: 'b' })) }] })
    expect(l).toEqual({ kind: 'list', items: [{ id: 'a', title: 'A', buttons: Array.from({ length: INTEG_LIMITS.itemButtons }, (_, i) => ({ id: `b${i}`, label: 'b' })) }] })
  })

  it('★ 确认 / 倒计时写坏了:整颗按钮丢掉,不能变成「一按就发」;没写才当没有', () => {
    const b = (x: object): unknown => sanitizeButton({ id: 'a', label: 'A', ...x })
    expect(b({ confirm: undefined, enableAt: null })).toEqual({ id: 'a', label: 'A' })
    for (const confirm of [true, false, 'sure?', {}, { text: '真的?' }, { text: '', label: 'x' }, { text: 1, label: 'x' }]) expect(b({ confirm })).toBeNull()
    for (const enableAt of ['2026-12-27', NaN, Infinity, {}, true]) expect(b({ enableAt })).toBeNull()
  })

  it('★ 按钮块、列表项、提示条里丢掉的按钮也计数(要进插件日志)', () => {
    const bad = { id: 'a', label: 'A', confirm: true }
    const ok = { id: 'b', label: 'B' }
    const drop = { n: 0 }
    const d = sanitizeDialog('p', { id: 'c', title: 't', blocks: [{ kind: 'buttons', buttons: [bad, ok] }, { kind: 'list', items: [{ id: 'i', title: 'I', buttons: [bad] }] }], buttons: [bad] }, 'x', drop)!
    expect(d.blocks).toEqual([{ kind: 'buttons', buttons: [ok] }, { kind: 'list', items: [{ id: 'i', title: 'I', buttons: [] }] }])
    expect(drop.n).toBe(3)
    const drop2 = { n: 0 }
    expect(sanitizePrompt('p', { id: 'x', text: 't', buttons: [bad, ok] }, '飞', drop2)!.buttons).toEqual([ok])
    expect(drop2.n).toBe(1)
  })

  it('★ 面板实例是主进程盖的章:插件自己填的不留', () => {
    expect(sanitizeDialog('p', { id: 'c', title: 't', panel: 'release@别的项目' }, 'x')).not.toHaveProperty('panel')
  })

  it('列表封顶、字符串截长、pollMs 夹到区间', () => {
    const d = sanitizeDialog('p', { id: 'c', title: 'x'.repeat(500), pollMs: 1, blocks: Array.from({ length: 100 }, () => ({ kind: 'note', text: 'n' })), buttons: [] }, 'x')!
    expect(d.title).toHaveLength(120)
    expect(d.pollMs).toBe(INTEG_LIMITS.pollMs[0])
    expect(d.blocks).toHaveLength(INTEG_LIMITS.blocks)
    expect(sanitizeDialog('p', { id: 'c', pollMs: Infinity }, 'x')!.pollMs).toBeUndefined()
  })
})

describe('角标 / 提示条 / 图层', () => {
  it('角标:缺 text 丢;glyph 缺了用插件的;tone 认不出给 muted;每条待办最多 4 枚', () => {
    const out = sanitizeBadges('p', { t1: [{ text: 'a', tone: 'x' }, { glyph: 1 }, ...Array.from({ length: 6 }, (_, i) => ({ text: `b${i}`, tone: 'ok', glyph: 'G' }))], t2: 'junk', t3: [] }, '飞')
    expect(Object.keys(out)).toEqual(['t1'])
    expect(out.t1![0]).toEqual({ integrationId: 'p', glyph: '飞', text: 'a', tone: 'muted' })
    expect(out.t1).toHaveLength(INTEG_LIMITS.badgesPerTask)
  })
  it('提示条:要有 id 和 text;按钮过白名单;ttlMs 夹到区间', () => {
    expect(sanitizePrompt('p', { id: 'x' }, '飞')).toBeNull()
    expect(sanitizePrompt('p', { id: 'x', text: 't', integrationId: 'core', buttons: [{ id: 'a', label: 'A', href: 'javascript:1' }, 'x'], ttlMs: 10 }, '飞')).toEqual({
      id: 'x',
      integrationId: 'p',
      glyph: '飞',
      text: 't',
      buttons: [{ id: 'a', label: 'A' }],
      ttlMs: INTEG_LIMITS.ttlMs[0]
    })
  })
  it('图层:横条要有 id / title / 合法的起止日,tone 认不出给 mine;名字缺了用插件的', () => {
    const drop = { n: 0 }
    const l = sanitizeLayer('p', { bars: [{ id: 'a', title: 't', start: '2026-12-20', end: '2026-12-21', tone: 'x' }, { id: 'b', title: 't', start: 'monday', end: '2026-12-21' }, null] }, { name: '飞书项目', glyph: '飞' }, drop)
    expect(l).toEqual({ integrationId: 'p', name: '飞书项目', glyph: '飞', bars: [{ id: 'a', title: 't', start: '2026-12-20', end: '2026-12-21', tone: 'mine' }] })
    expect(drop.n).toBe(2)
    expect(sanitizeLayer('p', 'junk', { name: 'n', glyph: 'g' })).toEqual({ integrationId: 'p', name: 'n', glyph: 'g', bars: [] })
  })
})

describe('设置页落点', () => {
  it('页名空白 / 过长不收;条目缺 label 丢、坏锚点只丢锚点;什么都没剩 → undefined', () => {
    expect(sanitizeSettingsPage({ name: ' 构建 ', index: [{ label: '证书', anchor: 'cert', alias: '签名' }] })).toEqual({ name: '构建', index: [{ label: '证书', anchor: 'cert', alias: '签名' }] })
    expect(sanitizeSettingsPage({ name: '一二三四五六七', index: [{ label: 'x', anchor: '"><img' }, { anchor: 'y' }] })).toEqual({ index: [{ label: 'x' }] })
    expect(sanitizeSettingsPage({ name: '  ' })).toBeUndefined()
    expect(sanitizeSettingsPage('junk')).toBeUndefined()
    expect(sanitizeSettingsPage({ index: Array.from({ length: 99 }, (_, i) => ({ label: `l${i}` })) })!.index).toHaveLength(INTEG_LIMITS.settingsIndex)
  })
})

describe('面板卡和 log 块', () => {
  const card = (blocks: unknown[]): unknown => ({ id: 'c', title: 't', panel: '插件自己填的', blocks })
  it('高度夹到区间、认 fill,认不出的不留;id 不合规整块丢', () => {
    expect(sanitizeBlock({ kind: 'log', id: 'out', title: '输出', height: 999, x: 1 })).toEqual({ kind: 'log', id: 'out', title: '输出', height: INTEG_LIMITS.logRows[1] })
    expect(sanitizeBlock({ kind: 'log', id: 'out', height: 1.5 })).toEqual({ kind: 'log', id: 'out', height: INTEG_LIMITS.logRows[0] })
    expect(sanitizeBlock({ kind: 'log', id: 'out', height: 'fill' })).toEqual({ kind: 'log', id: 'out', height: 'fill' })
    expect(sanitizeBlock({ kind: 'log', id: 'out', height: '10px' })).toEqual({ kind: 'log', id: 'out' })
    expect(sanitizeBlock({ kind: 'log', id: 'a b' })).toBeNull()
  })
  it('不是面板的卡:log 块丢掉并计数,自己填的 panel 不认', () => {
    const drop = { n: 0 }
    const d = sanitizeDialog('p', card([{ kind: 'log', id: 'out' }, { kind: 'note', text: '留' }]), 'n', drop)!
    expect(d.blocks).toEqual([{ kind: 'note', text: '留' }])
    expect(d).not.toHaveProperty('panel')
    expect(drop.n).toBe(1)
  })
  it('面板的卡:盖上调用方给的 panel;重名的、超过 4 条的丢', () => {
    const drop = { n: 0 }
    const d = sanitizeDialog('p', card(['a', 'a', 'b', 'c', 'd', 'e'].map((id) => ({ kind: 'log', id }))), 'n', drop, 'rel@A')!
    expect(d.panel).toBe('rel@A')
    expect(d.blocks.map((b) => (b as { id?: string }).id)).toEqual(['a', 'b', 'c', 'd'])
    expect(drop.n).toBe(2)
  })
})

describe('盯进度用的块', () => {
  it('曲线:不是有限数字的点当「没有数」,两组补成等长;时间轴缺了整块丢', () => {
    const t = { kind: 'trend', from: 1000, step: 5000, legend: { fresh: '新', base: '旧' } }
    expect(sanitizeBlock({ ...t, items: [{ label: '内存', fresh: [1, 'x', NaN], base: [2] }, { label: '只有一个点', fresh: [1], base: [] }], mark: { at: 'x', text: '换好' } })).toEqual({
      ...t,
      items: [{ label: '内存', fresh: [1, null, null], base: [2, null, null] }]
    })
    expect(sanitizeBlock({ ...t, from: undefined, items: [{ label: 'a', fresh: [1, 2], base: [] }] })).toBeNull()
    // 只有一条线的:第二条的名字可以不写。
    expect(sanitizeBlock({ ...t, legend: { fresh: '全服务' }, items: [{ label: 'a', fresh: [1, 2], base: [] }] })).toMatchObject({ legend: { fresh: '全服务' }, items: [{ base: [null, null] }] })
    expect(sanitizeBlock({ ...t, legend: {}, items: [{ label: 'a', fresh: [1, 2], base: [] }] })).toBeNull()
  })
  it('批次条:格数取整封顶,0 台和认不出的状态丢;停止线落在外面的不画', () => {
    expect(sanitizeBlock({ kind: 'lanes', stopAfter: 3, lanes: [{ label: 'a', cells: [{ state: 'done', n: 2.7 }, { state: 'todo', n: 0 }, { state: '?', n: 1 }, { state: 'todo', n: 1e9 }] }] })).toEqual({
      kind: 'lanes',
      lanes: [{ label: 'a', cells: [{ state: 'done', n: 2 }, { state: 'todo', n: INTEG_LIMITS.laneCells }] }]
    })
    expect(sanitizeBlock({ kind: 'lanes', lanes: [] })).toBeNull()
  })
  it('★ pane 里只收看的块:带输入、带按钮的丢掉并计数(它会整块藏起来)', () => {
    const drop = { n: 0 }
    expect(sanitizeBlock({ kind: 'pane', title: 't', blocks: [{ kind: 'buttons', buttons: [{ id: 'go', label: '发' }] }, { kind: 'pane', title: 'x', blocks: [] }, { kind: 'patch', lines: [{ text: 'a' }] }] }, drop)).toEqual({
      kind: 'pane',
      title: 't',
      blocks: [{ kind: 'patch', lines: [{ text: 'a' }] }]
    })
    expect(drop.n).toBe(2)
    expect(sanitizeBlock({ kind: 'pane', title: 't', blocks: [] })).toBeNull()
  })
  it('贴底输入框只有面板卡收', () => {
    const d = { id: 'c', title: 't', blocks: [], ask: { action: 'say', placeholder: '跟它说', x: 1 } }
    expect(sanitizeDialog('p', d, 'n')).not.toHaveProperty('ask')
    expect(sanitizeDialog('p', d, 'n', undefined, 'rel@A')!.ask).toEqual({ action: 'say', placeholder: '跟它说' })
    expect(sanitizeDialog('p', { ...d, ask: { placeholder: 'x' } }, 'n', undefined, 'rel@A')).not.toHaveProperty('ask')
  })
})
