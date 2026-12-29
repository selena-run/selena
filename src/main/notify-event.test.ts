// 「一件事说一次」那个唯一出口的两半:**行为**(两个面拿到同一个 key)与**约定**(没人绕过它)。
//
// 这两半缺一不可,而且缺的那一半都**看不出来**:
//  · 行为红了 ⇒ 关联失效,你点掉横幅 🔔 那条还亮着(= 这次改动整个白做,但功能"还能用")。
//  · 约定红了 ⇒ 某个新加的提醒点自己写了两行,那一条永远关联不上 —— 而它在别处的测试里
//    全绿,只有用户在真机上点两次才发现。源码文本测试是唯一能守住后者的东西(项目没有
//    eslint,否则该是 no-restricted-imports),范式同 notify.test.ts 末尾那组。

import { describe, it, expect, beforeEach, vi } from 'vitest'

/** `emitNotice` 收到的那些(🔔 那一面)。 */
const noticed: Array<{ title: string; body: string; opts: { level?: string; src?: string; key?: string } }> = []
/** `systemNotify` 收到的那些(系统横幅那一面)。 */
const banners: Array<{ title: string; body: string; target: unknown; eventKey?: string }> = []

vi.mock('./butler', () => ({
  emitNotice: (title: string, body: string, opts = {}) => noticed.push({ title, body, opts })
}))
vi.mock('./notify', () => ({
  systemNotify: (o: { title: string; body: string; target: unknown; eventKey?: string }) => {
    banners.push(o)
    return true
  }
}))

import { mintNoticeKey, notifyEvent } from './notify-event'

const BUTLER = { kind: 'butler' } as const

beforeEach(() => {
  noticed.length = 0
  banners.length = 0
})

describe('notifyEvent', () => {
  it('一次调用,两个面,**同一个 key** —— 这条就是整件事的地基', () => {
    notifyEvent({ key: 'notice:mcp-down', title: '连不上 ops-mcp', body: '刚才那次任务没跑成。', target: BUTLER })
    expect(noticed).toHaveLength(1)
    expect(banners).toHaveLength(1)
    expect(noticed[0].opts.key).toBe('notice:mcp-down')
    expect(banners[0].eventKey).toBe('notice:mcp-down')
  })

  it('标题正文只拼一遍 —— 以前是两行各拼各的,改文案时漏改一边完全看不出来', () => {
    notifyEvent({ key: 'k', title: '标题', body: '正文', target: BUTLER })
    expect(banners[0].title).toBe(noticed[0].title)
    expect(banners[0].body).toBe(noticed[0].body)
  })

  it('banner: false ⇒ 只记账,一张横幅都不弹', () => {
    notifyEvent({ key: 'k', title: '飞书没读到', body: 'x', banner: false, target: BUTLER })
    expect(noticed).toHaveLength(1)
    expect(banners).toHaveLength(0)
  })

  it('level 原样透传,缺省交给 emitNotice 自己的默认(别在这儿改口径)', () => {
    notifyEvent({ key: 'k', title: 't', body: 'b', level: 'info', target: BUTLER })
    notifyEvent({ key: 'k2', title: 't', body: 'b', target: BUTLER })
    expect(noticed[0].opts.level).toBe('info')
    expect(noticed[1].opts.level).toBeUndefined()
  })
})

// `attentionItem` 那一格填错是**静默**失效,两个方向各踩一次(理由写在 NotifyEventInput 上)。
// 判据只有 notify-event.ts 里那一处,所以这里钉的是那一处。
describe('attentionItem —— key 什么时候兼当 src', () => {
  it('填了 true ⇒ key 同时当 src:那件事被办掉之后 🔔 里这条自动不算数', () => {
    notifyEvent({ key: 'meeting:t-1', attentionItem: true, title: 't', body: 'b', target: BUTLER })
    expect(noticed[0].opts.src).toBe('meeting:t-1')
  })

  it('⚠️ 不填 ⇒ **绝不能**有 src:一个不在 attention 列表里的 src 会让这条通知一记进去就被判已读', () => {
    notifyEvent({ key: 'notice:7', title: 't', body: 'b', target: BUTLER })
    expect(noticed[0].opts.src).toBeUndefined()
  })

  it('横幅那一面永远只认 eventKey,不受 attentionItem 影响', () => {
    notifyEvent({ key: 'meeting:t-1', attentionItem: true, title: 't', body: 'b', target: BUTLER })
    expect(banners[0].eventKey).toBe('meeting:t-1')
  })
})

describe('mintNoticeKey', () => {
  it('每次都不一样 —— 两条没有语义来源的通知不该被当成同一件事', () => {
    const a = mintNoticeKey()
    const b = mintNoticeKey()
    expect(a).not.toBe(b)
    expect(a).toMatch(/^notice:\d+$/)
  })
})

// ── 约定:整个 main 里只有这个出口能同时碰两个面 ──────────────────────────────

describe('约定', () => {
  /** 递归读 src/main 下所有非测试 .ts —— 必须递归:`butler-tools/` 整个子目录都在下面。 */
  const files = (): Array<{ name: string; src: string }> => {
    const { readdirSync, readFileSync } = require('node:fs') as typeof import('node:fs')
    const out: Array<{ name: string; src: string }> = []
    const walk = (dir: URL, prefix: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) {
          walk(new URL(`${e.name}/`, dir), `${prefix}${e.name}/`)
        } else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) {
          out.push({ name: `${prefix}${e.name}`, src: readFileSync(new URL(e.name, dir), 'utf8') })
        }
      }
    }
    walk(new URL('.', import.meta.url), '')
    return out
  }

  /**
   * `systemNotify` 的豁免名单 —— 三个,每一个都在源码里写着理由:
   *  · `notify.ts`      定义。
   *  · `notify-event.ts` 唯一正经调用点。
   *  · `system-ipc.ts`  两处:渲染层的 `notify:show`(🔔 那半已经在渲染层记过了,再走一遍就是
   *                     记两条)、以及 Dock 角标那张报到横幅(它压根不是一条通知)。
   *
   * ⚠️ 想往这个名单里加第四个之前先问:那一处发的东西,用户能在 🔔 里找到吗?找不到的话,
   *    它就是一条点掉就永远消失、事后无从回看的提醒 —— 那正是这次改动要消灭的形态。
   */
  const SYSTEM_NOTIFY_OK = new Set(['notify.ts', 'notify-event.ts', 'system-ipc.ts'])

  /** `emitNotice` 的豁免:定义处 + 唯一调用点。只想进 🔔 的,走 `notifyEvent({ banner: false })`。 */
  const EMIT_NOTICE_OK = new Set(['butler.ts', 'notify-event.ts'])

  it('别处不许直接 systemNotify —— 那样发出去的横幅没有 key,点了别处不会跟着暗', () => {
    const offenders = files().filter((f) => !SYSTEM_NOTIFY_OK.has(f.name) && f.src.includes('systemNotify('))
    expect(offenders.map((f) => f.name), '这些文件要改走 notify-event.ts 的 notifyEvent()').toEqual([])
  })

  it('别处不许直接 emitNotice —— 那样记下的 🔔 没有 key,同一件事的横幅撤不掉它', () => {
    const offenders = files().filter((f) => !EMIT_NOTICE_OK.has(f.name) && f.src.includes('emitNotice('))
    expect(offenders.map((f) => f.name), '这些文件要改走 notifyEvent({ banner: false })').toEqual([])
  })

  it('自己这条规矩真的扫到了子目录(否则上面两条会是假绿)', () => {
    expect(files().map((f) => f.name)).toContain('butler-tools/misc.ts')
  })
})
