// 「这件事我回应了」的集散点。
//
// 这个文件守的是本项目**最核心的那一句承诺**:一个事件有多个出口,在任一出口回应一次,
// 别处全部跟上。`ackEvent` 一次要做四件事,而它们散落在三个模块里 —— 漏掉任何一件都是
// **静默**的,而且三条入口路(桌面横幅 / 🔔 里点那一行 / 手机推送)里只有一条坏,更难发现:
//
//   漏 ① dismissBanner   → 通知中心里那张一直挂着,你还得去那儿再划一次
//   漏 ② noteEventAcked  → 十分钟后同一件事又弹你一脸(「我知道了」之后还弹,最伤)
//   漏 ③ ackAttention    → ✦ 秘书头像那个红点还亮着 —— 用户报的那个 bug 的原样
//   漏 ④ notifyAck       → 🔔 列表里那条还是亮的(只有横幅/手机那两条路需要)
//
// 所以这里的断言几乎全是"这四件事**都**发生了、而且只发生该发生的那几件"。

import { describe, it, expect, beforeEach, vi } from 'vitest'

const calls: string[] = []
vi.mock('./notify', () => ({
  dismissBanner: (k: string) => calls.push(`dismissBanner:${k}`),
  noteEventAcked: (k: string) => calls.push(`noteEventAcked:${k}`)
}))
vi.mock('./butler-attention', () => ({
  ackAttention: (id: string) => calls.push(`ackAttention:${id}`)
}))
vi.mock('./nav', () => ({
  notifyAck: (k: string) => calls.push(`notifyAck:${k}`)
}))

import { ackEvent } from './notify-ack'

beforeEach(() => {
  calls.length = 0
})

describe('ackEvent:四件事一件都不能少', () => {
  it('★ 回应一次 ⇒ 撤横幅 + 止节流 + attention 降级(默认不回写渲染层)', () => {
    ackEvent('alarm:cpu-high')
    expect(calls).toEqual([
      'dismissBanner:alarm:cpu-high',
      'noteEventAcked:alarm:cpu-high',
      'ackAttention:alarm:cpu-high'
    ])
  })

  it('★ echoToRenderer ⇒ 再加上回写 🔔(横幅点击、手机推送这两条路要它)', () => {
    ackEvent('alarm:cpu-high', { echoToRenderer: true })
    expect(calls).toContain('notifyAck:alarm:cpu-high')
    expect(calls).toHaveLength(4)
  })

  // ⚠️ 🔔 里点那一行**刻意不回写**:渲染层自己已经先 `ackByKey` 乐观更新过了(点下去那一刻
  //    就该变灰,不该等一趟 IPC 回来)。再回写一次不出错,但会多一次整列表重渲。
  it('🔔 那条路不回写 —— 它自己已经乐观更新过了', () => {
    ackEvent('notice:7', { echoToRenderer: false })
    expect(calls.some((c) => c.startsWith('notifyAck:'))).toBe(false)
  })

  it('四件事的 key 是同一个 —— 「同一件事」的全部实现基础就是这一个名字', () => {
    ackEvent('chat:tab-3:turn:1737000000000', { echoToRenderer: true })
    for (const c of calls) expect(c.endsWith(':chat:tab-3:turn:1737000000000')).toBe(true)
  })
})

describe('ackEvent:脏 key 一律空转,不抛', () => {
  // ★ 这条路上的 key 来自**网络那头**(手机的 notify.ack)和一条可能是旧版本写的通知 data。
  //   抛出去的后果按入口路各不相同(WS 上一条错、click handler 里一条未捕获的 rejection),
  //   都不是用户点一下通知该得到的东西。
  it('空串 / 非字符串 ⇒ 什么都不做', () => {
    for (const bad of ['', null, undefined, 0, {}, []] as unknown[]) {
      expect(() => ackEvent(bad as string, { echoToRenderer: true })).not.toThrow()
    }
    expect(calls).toEqual([])
  })

  // ⚠️ 绝大多数 key **本来就不对应** attention 条目(`notice:7` / `chat:…` 从来不是)。
  //   刻意不在这儿先判断"这个 key 有没有人认领":判断要读三个模块的状态,而空转是免费的。
  it('认不出的 key 照样四件事都走一遍 —— 各步骤自己空转', () => {
    ackEvent('notice:7', { echoToRenderer: true })
    expect(calls).toHaveLength(4)
  })

  it('幂等:连按两下就是两遍同样的空转,不会互相打架', () => {
    ackEvent('notice:7')
    ackEvent('notice:7')
    expect(calls).toHaveLength(6)
  })
})

// ── 约定:三条入口路都得从这儿走 ───────────────────────────────────────────────

describe('约定', () => {
  /** 递归读 src/main 下所有非测试 .ts(同 notify-event.test.ts,理由见那儿)。 */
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

  /** `<函数名> → 允许调它的文件`(定义处 + 集散点)。别处调 = 抄了那四件事里的一件。 */
  const STEPS: Array<[string, string[]]> = [
    ['ackAttention', ['butler-attention.ts', 'notify-ack.ts']],
    ['noteEventAcked', ['notify.ts', 'notify-ack.ts']],
    ['notifyAck', ['nav.ts', 'notify-ack.ts']]
  ]

  for (const [fn, ok] of STEPS) {
    it(`只有 ${ok.join(' / ')} 能调 ${fn}() —— 别处调就是把四件事拆开抄`, () => {
      const allow = new Set(ok)
      const re = new RegExp(`\\b${fn}\\s*\\(`)
      const offenders = files().filter((f) => !allow.has(f.name) && re.test(f.src))
      expect(offenders.map((f) => f.name), `这些文件要改调 notify-ack.ts 的 ackEvent()`).toEqual([])
    })
  }

  // ★ 上面三条是"没人绕过",这条是"三条入口路真的都接上了"。少一条的表现是**那一条路上
  //   点了没反应**,而另外两条好好的 —— 手动测很容易只测到好的那两条。
  it('三条入口路(横幅点击 / 🔔 / 手机)都调到了 ackEvent', () => {
    const by = new Map(files().map((f) => [f.name, f.src]))
    expect(by.get('notify.ts'), '桌面横幅点击').toMatch(/ackEvent\(/)
    expect(by.get('system-ipc.ts'), '🔔 里点那一行(notify:ack-here)').toMatch(/ackEvent\(/)
    expect(by.get('phone-ops.ts'), '手机推送(远程 op notify.ack)').toMatch(/ackEvent\(/)
  })

  // ⚠️ notify → notify-ack → butler-attention → notify-event → notify 是个**环**。
  //    顶层 import 的症状是整个 app 起不来、一行错都不打(同 push-stuck.ts 当年那笔)。
  //    这两处必须是惰性 import,而且惰性写法看起来和普通调用一样,review 时最容易被放过。
  it('★ 环上那两处必须惰性 import —— 顶层引会让 app 静默起不来', () => {
    const by = new Map(files().map((f) => [f.name, f.src]))
    for (const name of ['notify.ts', 'phone-ops.ts']) {
      expect(by.get(name), name).toMatch(/import\(['"]\.\/notify-ack['"]\)/)
      expect(by.get(name), `${name} 不许在顶层 import notify-ack`).not.toMatch(
        /^import .*from ['"]\.\/notify-ack['"]/m
      )
    }
  })
})
