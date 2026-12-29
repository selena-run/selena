// 手机上改了一段对话的档位之后,`tabs[]` 那一半怎么落地。
//
// 这个文件钉的是三件"改错了不报错"的事:
//  ① 两条路**互斥**(有窗口广播 / 没窗口攒存根)—— 都走的话,下次启动会把档位再改一遍,
//    而那一遍很可能已经不是你想要的了(你在电脑上刚调过);
//  ② 同一段对话的存根**按字段合并** —— 连点五下不该重放五次;
//  ③ 盘上那份一律 UNTRUSTED:认不出的字段丢掉,而不是补个默认值把好档位覆盖掉。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let windows: Array<{ isDestroyed: () => boolean }> = []
const sent: Array<{ channel: string; payload: unknown }> = []
const dir = mkdtempSync(`${tmpdir()}/selena-rto-`)

vi.mock('electron', () => ({
  app: { getPath: () => dir },
  BrowserWindow: { getAllWindows: () => windows }
}))
vi.mock('./fanout', () => ({ broadcast: (channel: string, payload: unknown) => sent.push({ channel, payload }) }))

const { noteRemoteTabOptions, pendingTabOptionsFor, takePendingTabOptions } = await import('./phone-tab-options')

beforeEach(() => {
  windows = []
  sent.length = 0
  takePendingTabOptions() // 清干净
})

describe('落到 tabs[] 那一半', () => {
  it('有窗口开着 → 广播,不攒存根', () => {
    windows = [{ isDestroyed: () => false }]
    noteRemoteTabOptions({ id: 'tab-1', effort: 'max' })
    expect(sent).toEqual([{ channel: 'agent:tab-options', payload: { id: 'tab-1', effort: 'max' } }])
    // ★ 两条路必须互斥
    expect(takePendingTabOptions()).toEqual([])
  })

  it('没有窗口 → 攒着,不广播;认领一次就清掉', () => {
    noteRemoteTabOptions({ id: 'tab-1', mode: 'auto' })
    expect(sent).toEqual([])
    expect(takePendingTabOptions()).toEqual([{ id: 'tab-1', mode: 'auto' }])
    expect(takePendingTabOptions()).toEqual([])
  })

  it('全是已销毁的窗口也算没有窗口', () => {
    windows = [{ isDestroyed: () => true }]
    noteRemoteTabOptions({ id: 'tab-1', model: 'claude-opus-5' })
    expect(sent).toEqual([])
    expect(takePendingTabOptions()).toHaveLength(1)
  })

  // ★ 连点五下只留一条,而且是**合并**的一条 —— 各字段各自留最后一次的值
  it('同一段对话按字段合并,不排成一列', () => {
    noteRemoteTabOptions({ id: 'tab-1', effort: 'low' })
    noteRemoteTabOptions({ id: 'tab-1', mode: 'plan' })
    noteRemoteTabOptions({ id: 'tab-1', effort: 'ultracode' })
    noteRemoteTabOptions({ id: 'tab-2', model: '' })
    // 合并过的那条挪到末尾 —— 名额满了要淘汰时,淘汰的该是**最久没动过**的那段对话。
    expect(takePendingTabOptions()).toEqual([
      { id: 'tab-1', effort: 'ultracode', mode: 'plan' },
      { id: 'tab-2', model: '' }
    ])
  })

  // phone-chat 的 sendToChat 发一句时要把还没认领的存根叠在 tab 上 —— **只看不取**,不然窗口起来时
  // 渲染层认领不到,tabs[] 那一半永远落不下。
  it('pendingTabOptionsFor 只看不取:按 id 给合并后的那条,别的 id 回 null', () => {
    noteRemoteTabOptions({ id: 'tab-1', effort: 'low' })
    noteRemoteTabOptions({ id: 'tab-1', model: 'opus' })
    expect(pendingTabOptionsFor('tab-1')).toEqual({ id: 'tab-1', effort: 'low', model: 'opus' })
    expect(pendingTabOptionsFor('tab-2')).toBeNull()
    expect(takePendingTabOptions()).toEqual([{ id: 'tab-1', effort: 'low', model: 'opus' }])
    expect(pendingTabOptionsFor('tab-1')).toBeNull()
  })

  it('攒着的有上限,留最近的', () => {
    for (let i = 0; i < 25; i++) noteRemoteTabOptions({ id: `tab-${i}`, effort: 'high' })
    const got = takePendingTabOptions()
    expect(got).toHaveLength(10)
    expect(got.at(-1)?.id).toBe('tab-24')
  })
})

describe('盘上那份一律 UNTRUSTED', () => {
  // ★ 关键的一条:认不出的值**丢掉那个字段**,不补默认 —— 否则一次协议事故就会把
  //   「极致」悄悄改成「仔细」,而屏幕上一点异常都看不出来。
  it('认不出的字段丢掉;一个字段都不剩的整条丢掉', async () => {
    writeFileSync(
      join(dir, 'remote-tab-options.json'),
      JSON.stringify([
        { id: 'a', effort: '飞快', mode: 'auto' }, // effort 认不出 → 只留 mode
        { id: 'b', effort: '飞快' }, // 一个都不剩 → 整条丢掉
        { id: '', mode: 'plan' }, // 没有 id → 丢掉
        'x' // 压根不是对象
      ])
    )
    // 缓存是模块级的(`cache ??= readJson(...)`),所以要**换一个模块实例**才会真去读盘。
    vi.resetModules()
    const m = await import('./phone-tab-options')
    expect(m.takePendingTabOptions()).toEqual([{ id: 'a', mode: 'auto' }])
  })
})
