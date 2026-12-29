import { describe, expect, it } from 'vitest'
import { createdFileFrom, docWriteFrom, htmlWriteFrom, pickSiteTabId } from './auto-preview'
import type { AgentEvent } from '../../shared/agent'
import type { RightTab } from './chat-types'

function toolEvent(over: Partial<Extract<AgentEvent, { kind: 'tool' }>> = {}): AgentEvent {
  return {
    kind: 'tool',
    runId: 'r1',
    toolUseId: 'tu1',
    tool: 'Write',
    status: 'start',
    label: '写文件…',
    change: { filePath: '/w/demo.html', created: true, hunks: [{ oldText: '', newText: '<html>' }] },
    ...over
  }
}

describe('docWriteFrom —— 只认「新建的文档」', () => {
  const doc = (filePath: string, created = true) =>
    toolEvent({ change: { filePath, created, hunks: [{ oldText: '', newText: '# x' }] } })

  it('新建 .md 算', () => {
    expect(docWriteFrom(doc('/w/PREVIEW-REDESIGN.md'))).toBe('/w/PREVIEW-REDESIGN.md')
    expect(docWriteFrom(doc('/w/docs/a.markdown'))).toBe('/w/docs/a.markdown')
    expect(docWriteFrom(doc('/w/notes.txt'))).toBe('/w/notes.txt')
  })

  it('★ 改**已有**文档不算 —— 顺手改一行 CLAUDE.md 不该弹面板', () => {
    expect(docWriteFrom(doc('/w/CLAUDE.md', false))).toBeNull()
  })

  it('★ 源码不算 —— 一轮改五个 .ts 是常态,每个都弹等于没法用', () => {
    expect(docWriteFrom(doc('/w/src/App.tsx'))).toBeNull()
    expect(docWriteFrom(doc('/w/src/a.ts'))).toBeNull()
    expect(docWriteFrom(doc('/w/pkg.json'))).toBeNull()
  })

  it('html 走另一条路,不在这儿重复触发', () => {
    expect(docWriteFrom(doc('/w/demo.html'))).toBeNull()
  })

  it('依赖/报告目录里的不算(和 html 同一条噪音规则)', () => {
    expect(docWriteFrom(doc('/w/node_modules/p/README.md'))).toBeNull()
    expect(docWriteFrom(doc('/w/coverage/report.md'))).toBeNull()
  })

  it('只在 start 事件上有(change 本来就只挂 start)', () => {
    expect(docWriteFrom(toolEvent({ status: 'done', change: { filePath: '/w/a.md', created: true, hunks: [] } }))).toBeNull()
  })

  it('没有 change 的普通工具事件不算', () => {
    expect(docWriteFrom(toolEvent({ tool: 'Bash', change: undefined }))).toBeNull()
  })
})

describe('createdFileFrom —— 「新文件」那一档的采集闸(比上面两个松)', () => {
  const w = (filePath: string, created = true) =>
    toolEvent({ change: { filePath, created, hunks: [{ oldText: '', newText: 'x' }] } })

  it('★ 不筛扩展名 —— 她刚新建的 .ts 你同样可能马上要去看', () => {
    expect(createdFileFrom(w('/w/src/frecency.ts'))).toBe('/w/src/frecency.ts')
    expect(createdFileFrom(w('/w/docs/plans/a.md'))).toBe('/w/docs/plans/a.md')
    expect(createdFileFrom(w('/w/x.html'))).toBe('/w/x.html')
    expect(createdFileFrom(w('/w/Makefile'))).toBe('/w/Makefile')
  })

  it('★ 只认新建(created) —— 改已有文件不占这一档的行,它另有 recency 加权那条路', () => {
    expect(createdFileFrom(w('/w/CLAUDE.md', false))).toBeNull()
  })

  it('依赖/报告目录的照旧不算(和上面两个共用 NOISE_RE)', () => {
    expect(createdFileFrom(w('/w/node_modules/p/index.js'))).toBeNull()
    expect(createdFileFrom(w('/w/coverage/tmp/a.json'))).toBeNull()
  })

  it('done 事件 / 没有 change 的工具一律 null', () => {
    expect(createdFileFrom(toolEvent({ status: 'done' }))).toBeNull()
    expect(createdFileFrom(toolEvent({ tool: 'Bash', change: undefined }))).toBeNull()
  })
})

describe('htmlWriteFrom', () => {
  it('Write/Edit/MultiEdit 写 html 都算', () => {
    expect(htmlWriteFrom(toolEvent())).toBe('/w/demo.html')
    expect(htmlWriteFrom(toolEvent({ tool: 'Edit', change: { filePath: '/w/a/b.htm', hunks: [] } }))).toBe('/w/a/b.htm')
    expect(htmlWriteFrom(toolEvent({ tool: 'MultiEdit', change: { filePath: '/w/x.xhtml', hunks: [] } }))).toBe('/w/x.xhtml')
  })

  it('非 html 的改动不触发', () => {
    expect(htmlWriteFrom(toolEvent({ change: { filePath: '/w/App.tsx', hunks: [] } }))).toBeNull()
    // `.html.bak` 不是网页 —— 后缀要落在末尾。
    expect(htmlWriteFrom(toolEvent({ change: { filePath: '/w/x.html.bak', hunks: [] } }))).toBeNull()
  })

  it('done 事件不触发 —— change 只挂在 start 上,这里防的是将来有人给 done 也补上', () => {
    expect(htmlWriteFrom(toolEvent({ status: 'done' }))).toBeNull()
  })

  it('依赖/覆盖率目录里的 html 不算生成物', () => {
    expect(htmlWriteFrom(toolEvent({ change: { filePath: '/w/coverage/lcov-report/index.html', hunks: [] } }))).toBeNull()
    expect(htmlWriteFrom(toolEvent({ change: { filePath: '/w/node_modules/p/doc.html', hunks: [] } }))).toBeNull()
    // 但名字里带 coverage 的**自己的**文件要放行(不是目录段就不算噪音)。
    expect(htmlWriteFrom(toolEvent({ change: { filePath: '/w/coverage-report.html', hunks: [] } }))).toBe('/w/coverage-report.html')
  })

  it('没有 change 的工具(Read/Bash)一律 null', () => {
    const ev = toolEvent({ tool: 'Bash' })
    delete (ev as { change?: unknown }).change
    expect(htmlWriteFrom(ev)).toBeNull()
    expect(htmlWriteFrom({ kind: 'result', runId: 'r1', ok: true, summary: '' })).toBeNull()
  })
})

describe('pickSiteTabId', () => {
  const site1: RightTab = { id: 's1', kind: 'site', title: '预览', loadedName: null }
  const site2: RightTab = { id: 's2', kind: 'site', title: '预览', loadedName: 'a.html' }
  const doc: RightTab = { id: 'd1', kind: 'doc', title: '方案' }

  it('优先用当前激活的那个 site tab', () => {
    expect(pickSiteTabId([site1, site2], 's2')).toBe('s2')
  })

  it('激活的是「方案」这类 doc tab → 退回第一个 site tab,不去动 doc', () => {
    expect(pickSiteTabId([doc, site1, site2], 'd1')).toBe('s1')
  })

  it('一个 site tab 都没有 → null,由调用方新建', () => {
    expect(pickSiteTabId([doc], 'd1')).toBeNull()
    expect(pickSiteTabId([], null)).toBeNull()
  })
})
