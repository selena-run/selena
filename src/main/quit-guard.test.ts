// ⌘Q 每次都确认一次(UX-2 ①;11-07 拍板「拦一次」,11-11 改成和关窗一样每次都问)。
//
// 这份测试钉三层:
//   ① planQuitConfirm —— 一律问(三样都没有、数不出来也问)、文案计数、豁免(关机等)时不问;
//   ② createQuitGuard —— 一次退出尝试的状态机:不叠框、取消后还能再问、确认后不问第二次、
//      关机抢走开着的框、框弹不出来照样退、数不出来照样问;
//   ③ index.ts 的接线 —— 源码层断言(e2e 够不着关机 / 关最后一扇窗这几条路)。
// 真 Electron 那一半(真的弹没弹、默认项、取消后活着、确认后真退)在 e2e/quit-confirm-probe.mjs。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  askQuitWithFallback,
  consumeScriptedQuitMarker,
  SCRIPTED_QUIT_MARKER,
  SCRIPTED_QUIT_MAX_AGE_MS,
  QUIT_CONFIRM_INDEX,
  QUIT_DETAIL_NOTHING,
  QUIT_DETAIL_UNKNOWN,
  __resetDraftsForTest,
  createQuitGuard,
  draftTotal,
  forgetDraftSender,
  noteDraftCount,
  planCloseConfirm,
  planQuitConfirm,
  quitLossLine,
  type QuitAskPort,
  type QuitDialog,
  type QuitExemption,
  type QuitLosses
} from './quit-guard'

const NONE: QuitLosses = { running: 0, cards: 0, drafts: 0 }

describe('planQuitConfirm —— 问不问、问什么', () => {
  it('★ 三样都没有 ⇒ 照样问(和关窗一样每次都问),正文说没有会丢的东西', () => {
    const plan = planQuitConfirm(NONE, null)
    expect(plan.ask).toBe(true)
    if (!plan.ask) return
    expect(plan.dialog.message).toBe('退出 Selena?')
    expect(plan.dialog.detail).toBe(QUIT_DETAIL_NOTHING)
  })

  it('★ 数不出来(losses = null)⇒ 照样问,正文不带计数、也不说"没东西会丢"', () => {
    const plan = planQuitConfirm(null, null)
    expect(plan.ask).toBe(true)
    if (!plan.ask) return
    expect(plan.dialog.detail).toBe(QUIT_DETAIL_UNKNOWN)
    expect(plan.dialog.detail).not.toBe(QUIT_DETAIL_NOTHING)
  })

  it.each([
    ['只有对话在跑', { running: 1, cards: 0, drafts: 0 }, '1 个对话还在跑'],
    ['只有卡在等', { running: 0, cards: 1, drafts: 0 }, '1 张卡在等你答'],
    ['只有草稿', { running: 0, cards: 0, drafts: 1 }, '1 个输入框有草稿']
  ])('%s ⇒ 问,正文就列那一样', (_name, losses, line) => {
    const plan = planQuitConfirm(losses, null)
    expect(plan.ask).toBe(true)
    if (!plan.ask) return
    expect(plan.dialog.detail.split('\n')[0]).toBe(`${line}。`)
  })

  it('文案计数:顺序固定(对话 → 卡 → 草稿)、顿号分隔、零项不出现', () => {
    expect(quitLossLine({ running: 2, cards: 1, drafts: 3 })).toBe('2 个对话还在跑、1 张卡在等你答、3 个输入框有草稿')
    expect(quitLossLine({ running: 2, cards: 0, drafts: 3 })).toBe('2 个对话还在跑、3 个输入框有草稿')
    expect(quitLossLine(NONE)).toBe('')
  })

  it('后果那半句跟着实际情况走:只有草稿时不说"对话会被停下",没草稿时不说"草稿不会保存"', () => {
    const d = (l: QuitLosses): string => {
      const p = planQuitConfirm(l, null)
      return p.ask ? p.dialog.detail.split('\n')[1] : ''
    }
    expect(d({ running: 0, cards: 0, drafts: 2 })).toBe('退出后草稿不会保存。')
    expect(d({ running: 1, cards: 0, drafts: 0 })).toBe('退出后这些对话会被停下。')
    // 卡在等的那条对话本身也会被停下
    expect(d({ running: 0, cards: 1, drafts: 0 })).toBe('退出后这些对话会被停下。')
    expect(d({ running: 1, cards: 1, drafts: 1 })).toBe('退出后这些对话会被停下,草稿不会保存。')
  })

  it('★ 默认项和取消项都是「取消」(回车 / Esc 都不会误退),「退出」在 QUIT_CONFIRM_INDEX', () => {
    const plan = planQuitConfirm({ running: 1, cards: 0, drafts: 0 }, null)
    if (!plan.ask) throw new Error('该问')
    const { buttons, defaultId, cancelId, type, message } = plan.dialog
    expect(buttons[defaultId]).toBe('取消')
    expect(buttons[cancelId]).toBe('取消')
    expect(buttons[QUIT_CONFIRM_INDEX]).toBe('退出')
    expect(QUIT_CONFIRM_INDEX).not.toBe(defaultId)
    expect(type).toBe('warning') // 和关窗兜底那个原生框(askNative)同一个风格
    expect(message).toBe('退出 Selena?')
  })

  it.each<QuitExemption>(['system-shutdown', 'test-harness', 'last-window-closed', 'startup-failed', 'relaunch'])(
    '★ 豁免 %s 时不问,哪怕三样都有',
    (ex) => {
      expect(planQuitConfirm({ running: 5, cards: 2, drafts: 3 }, ex)).toEqual({ ask: false, why: 'exempt', exemption: ex })
    }
  )
})

// ── ② 状态机 ──────────────────────────────────────────────────────────────────

function harness(init: Partial<QuitLosses> = {}, opts: { staticEx?: QuitExemption | null } = {}) {
  const losses: QuitLosses = { ...NONE, ...init }
  const asks: Array<{ dialog: QuitDialog; signal: AbortSignal; resolve: (n: number) => void; reject: (e: unknown) => void }> = []
  const quit = vi.fn()
  const log = vi.fn()
  const guard = createQuitGuard({
    losses: () => losses,
    staticExemption: () => opts.staticEx ?? null,
    ask: (dialog, signal) =>
      new Promise<number>((resolve, reject) => {
        asks.push({ dialog, signal, resolve, reject })
      }),
    quit,
    log
  })
  const fire = (): { blocked: boolean; prevented: boolean } => {
    let prevented = false
    const blocked = guard.intercept({ preventDefault: () => (prevented = true) })
    return { blocked, prevented }
  }
  return { guard, losses, asks, quit, log, fire }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('consumeScriptedQuitMarker —— 重装脚本发起的退出不问', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quit-marker-'))
    return () => rmSync(dir, { recursive: true, force: true })
  })
  const put = (ageMs: number): string => {
    const p = join(dir, SCRIPTED_QUIT_MARKER)
    writeFileSync(p, '')
    const t = (Date.now() - ageMs) / 1000
    utimesSync(p, t, t)
    return p
  }

  it('★ 新鲜的标记 ⇒ true,而且读完就删(只管这一次)', () => {
    const p = put(1_000)
    expect(consumeScriptedQuitMarker(dir)).toBe(true)
    expect(existsSync(p)).toBe(false)
    expect(consumeScriptedQuitMarker(dir)).toBe(false)
  })

  it('★ 过期的标记(脚本死在 touch 和 quit 之间留下的)⇒ false,也删掉', () => {
    const p = put(SCRIPTED_QUIT_MAX_AGE_MS + 10_000)
    expect(consumeScriptedQuitMarker(dir)).toBe(false)
    expect(existsSync(p)).toBe(false)
  })

  it('没有标记 / 目录都不在 ⇒ false,不抛', () => {
    expect(consumeScriptedQuitMarker(dir)).toBe(false)
    expect(consumeScriptedQuitMarker(join(dir, 'nope'))).toBe(false)
  })

  it('★ before-quit 第一件事就是它,在 intercept 之前,命中就 exempt(relaunch)', () => {
    const idx = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
    const at = idx.indexOf("app.on('before-quit'")
    const body = idx.slice(at, idx.indexOf('quitGuard.intercept(e)', at) + 30)
    expect(body).toMatch(/if \(consumeScriptedQuitMarker\(app\.getPath\('userData'\)\)\)\s*\{[\s\S]{0,120}quitGuard\.exempt\('relaunch'\)/)
  })

  it('★ package.sh 在 osascript quit 之前放的就是这个文件名(两边字面量绑死)', () => {
    const sh = readFileSync(new URL('../../scripts/package.sh', import.meta.url), 'utf8')
    const touchAt = sh.indexOf(`/selena/${SCRIPTED_QUIT_MARKER}"`)
    const quitAt = sh.indexOf(`osascript -e 'quit app "Selena"'`)
    expect(touchAt, 'package.sh 里没有这个标记文件名').toBeGreaterThan(-1)
    expect(sh.slice(touchAt, quitAt)).toMatch(/touch "\$QUIT_MARKER"/)
    expect(touchAt).toBeLessThan(quitAt)
    expect(sh.slice(quitAt), '没退干净也要把标记收掉').toMatch(/rm -f "\$QUIT_MARKER"/)
  })
})

describe('planCloseConfirm —— 关窗那句和 ⌘Q 同一套计数,后果按实际情况写', () => {
  const MAC = { willQuit: false, darwin: true }
  const LINUX_LAST = { willQuit: true, darwin: false }
  const LINUX_NOT_LAST = { willQuit: false, darwin: false }

  it('★ 用户那个场景:macOS 有 1 个对话在跑 ⇒ 框里说出来,并且说清它会接着跑(不是被停下)', () => {
    const t = planCloseConfirm({ running: 1, cards: 0, drafts: 0 }, MAC)
    expect(t.message).toBe('关掉整扇 Selena 窗口?')
    expect(t.ok).toBe('关闭窗口')
    expect(t.detail).toBe('1 个对话还在跑。\n关窗后对话在后台接着跑。点 Dock 图标可以再开一扇。')
    expect(t.detail).not.toMatch(/停下/)
  })

  it('★ 计数行和 ⌘Q 那句一字不差(两个框说的数不许不一样)', () => {
    const l: QuitLosses = { running: 2, cards: 1, drafts: 3 }
    const close = planCloseConfirm(l, MAC).detail.split('\n')[0]
    const quit = planQuitConfirm(l, null)
    expect(quit.ask && quit.dialog.detail.split('\n')[0]).toBe(close)
  })

  it('★ 草稿关窗会丢 —— 要说出来(修之前的固定文案漏了这一条)', () => {
    expect(planCloseConfirm({ running: 0, cards: 0, drafts: 2 }, MAC).detail).toBe(
      '2 个输入框有草稿。\n关窗后草稿不会保存。点 Dock 图标可以再开一扇。'
    )
  })

  it('三样都有 ⇒ 后果按顺序逐条写', () => {
    expect(planCloseConfirm({ running: 1, cards: 1, drafts: 1 }, MAC).detail).toBe(
      '1 个对话还在跑、1 张卡在等你答、1 个输入框有草稿。\n关窗后对话在后台接着跑,卡留着等你回来答,草稿不会保存。点 Dock 图标可以再开一扇。'
    )
  })

  it('三样都没有 ⇒ 用 ⌘Q 那句「没有……」,再说应用留在后台', () => {
    expect(planCloseConfirm(NONE, MAC).detail).toBe(`${QUIT_DETAIL_NOTHING}\n应用仍留在后台。点 Dock 图标可以再开一扇。`)
  })

  it('数不出来 ⇒ 照样给正文,不说"没东西会丢"', () => {
    const d = planCloseConfirm(null, MAC).detail
    expect(d).not.toContain(QUIT_DETAIL_NOTHING)
    expect(d).toMatch(/草稿会丢/)
  })

  it('★ Linux / Windows 关最后一扇窗 = 退出 ⇒ 正文就是 ⌘Q 那句(对话会被停下),按钮写明「关闭并退出」', () => {
    const l: QuitLosses = { running: 1, cards: 0, drafts: 1 }
    const t = planCloseConfirm(l, LINUX_LAST)
    const q = planQuitConfirm(l, null)
    expect(t.detail).toBe(q.ask ? q.dialog.detail : '')
    expect(t.detail).toMatch(/这些对话会被停下/)
    expect(t.detail).not.toMatch(/接着跑|Dock/)
    expect(t.ok).toBe('关闭并退出')
    expect(t.message).toBe('关掉窗口并退出 Selena?')
    expect(planCloseConfirm(null, LINUX_LAST).detail).toBe(QUIT_DETAIL_UNKNOWN)
  })

  it('非 macOS 但还有别的窗口(应用不退)⇒ 留着的说法,但不提 Dock', () => {
    const d = planCloseConfirm({ running: 1, cards: 0, drafts: 0 }, LINUX_NOT_LAST).detail
    expect(d).toBe('1 个对话还在跑。\n关窗后对话在后台接着跑。')
  })
})

describe('createQuitGuard —— 一次退出尝试的状态机', () => {
  it('★ 没东西可丢也拦下来问;取消后回 idle,确认后才退', async () => {
    const h = harness()
    expect(h.fire()).toEqual({ blocked: true, prevented: true })
    expect(h.asks).toHaveLength(1)
    expect(h.asks[0].dialog.detail).toBe(QUIT_DETAIL_NOTHING)
    h.asks[0].resolve(0)
    await tick()
    expect(h.quit).not.toHaveBeenCalled()
    expect(h.guard.state()).toBe('idle')
    h.fire()
    h.asks[1].resolve(QUIT_CONFIRM_INDEX)
    await tick()
    expect(h.quit).toHaveBeenCalledTimes(1)
  })

  it('★ 有草稿 ⇒ 拦下并弹一次;框开着时再按 ⌘Q 不叠第二个框', () => {
    const h = harness({ drafts: 1 })
    expect(h.fire()).toEqual({ blocked: true, prevented: true })
    expect(h.asks).toHaveLength(1)
    expect(h.guard.state()).toBe('asking')
    // 连按两次
    expect(h.fire()).toEqual({ blocked: true, prevented: true })
    expect(h.fire()).toEqual({ blocked: true, prevented: true })
    expect(h.asks, '框开着时不许再弹').toHaveLength(1)
    expect(h.quit).not.toHaveBeenCalled()
  })

  it('★ 取消 ⇒ 不退,回到 idle;下一次 ⌘Q 还会再问', async () => {
    const h = harness({ running: 1 })
    h.fire()
    h.asks[0].resolve(0)
    await tick()
    expect(h.quit).not.toHaveBeenCalled()
    expect(h.guard.state()).toBe('idle')
    expect(h.fire().blocked).toBe(true)
    expect(h.asks).toHaveLength(2)
  })

  it('★ 确认 ⇒ app.quit() 一次;之后再触发的 before-quit(模拟器那条路)直接过,不问第二次', async () => {
    const h = harness({ cards: 1 })
    h.fire()
    h.asks[0].resolve(QUIT_CONFIRM_INDEX)
    await tick()
    expect(h.quit).toHaveBeenCalledTimes(1)
    expect(h.guard.state()).toBe('proceeding')
    expect(h.fire()).toEqual({ blocked: false, prevented: false })
    expect(h.fire()).toEqual({ blocked: false, prevented: false })
    expect(h.asks).toHaveLength(1)
  })

  it('★ 系统关机时不问(exempt 在 ⌘Q 之前到)', () => {
    const h = harness({ running: 3, cards: 1, drafts: 2 })
    h.guard.exempt('system-shutdown')
    expect(h.fire()).toEqual({ blocked: false, prevented: false })
    expect(h.asks).toHaveLength(0)
  })

  it('★ 框开着时系统要关机 ⇒ 撤掉框(abort)、直接退;那个框迟到的「取消」不再改变任何事', async () => {
    const h = harness({ drafts: 1 })
    h.fire()
    const { signal, resolve } = h.asks[0]
    h.guard.exempt('system-shutdown')
    expect(signal.aborted).toBe(true)
    expect(h.quit).toHaveBeenCalledTimes(1)
    expect(h.guard.state()).toBe('proceeding')
    resolve(0) // 被 abort 的框在 Linux/Windows 上按"取消"解析
    await tick()
    expect(h.guard.state()).toBe('proceeding')
    expect(h.quit).toHaveBeenCalledTimes(1)
  })

  it('测试 harness 的静态豁免 ⇒ 不问', () => {
    const h = harness({ running: 1, drafts: 1 }, { staticEx: 'test-harness' })
    expect(h.fire().blocked).toBe(false)
    expect(h.asks).toHaveLength(0)
  })

  it('框弹不出来 ⇒ 照样退(⌘Q 弹不出来时人只剩强制退出,那条连落盘都不跑)', async () => {
    const h = harness({ drafts: 1 })
    h.fire()
    h.asks[0].reject(new Error('no display'))
    await tick()
    expect(h.quit).toHaveBeenCalledTimes(1)
    expect(h.log).toHaveBeenCalled()
  })

  it('ask 同步抛 ⇒ 同上,照样退', async () => {
    const quit = vi.fn()
    const g = createQuitGuard({
      losses: () => ({ running: 1, cards: 0, drafts: 0 }),
      staticExemption: () => null,
      ask: () => {
        throw new Error('sync boom')
      },
      quit,
      log: () => {}
    })
    expect(g.intercept({ preventDefault: () => {} })).toBe(true)
    await tick()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('数不出会丢什么(losses 抛)⇒ 照样问,正文用不带计数的那句', () => {
    let prevented = false
    const dialogs: QuitDialog[] = []
    const log = vi.fn()
    const g = createQuitGuard({
      losses: () => {
        throw new Error('boom')
      },
      staticExemption: () => null,
      ask: (d) => {
        dialogs.push(d)
        return new Promise<number>(() => {})
      },
      quit: () => {},
      log
    })
    expect(g.intercept({ preventDefault: () => (prevented = true) })).toBe(true)
    expect(prevented).toBe(true)
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0].detail).toBe(QUIT_DETAIL_UNKNOWN)
    expect(log).toHaveBeenCalled()
  })
})

// ── ②½ 框画在哪儿:先界面,后原生 ────────────────────────────────────────────

function fakePort(opts: { sendOk?: boolean } = {}) {
  const sent: QuitDialog[] = []
  let dismissed = 0
  let unlistened = 0
  let on: Parameters<QuitAskPort['listen']>[0] | null = null
  const port: QuitAskPort = {
    send: (d) => {
      sent.push(d)
      return opts.sendOk ?? true
    },
    dismiss: () => void dismissed++,
    listen: (o) => {
      on = o
      return () => void unlistened++
    }
  }
  return {
    port,
    sent,
    showing: () => on?.showing(),
    answer: (c: boolean) => on?.answer(c),
    gone: () => on?.gone(),
    dismissed: () => dismissed,
    unlistened: () => unlistened
  }
}

function fallbackHarness(port: QuitAskPort | null) {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  const natives: Array<{ resolve: (n: number) => void }> = []
  const native = vi.fn(
    () =>
      new Promise<number>((resolve) => {
        natives.push({ resolve })
      })
  )
  const ac = new AbortController()
  const plan = planQuitConfirm({ running: 1, cards: 0, drafts: 0 }, null)
  if (!plan.ask) throw new Error('该问')
  let settled: number | undefined
  const p = askQuitWithFallback(
    {
      port,
      native,
      ackMs: 1500,
      log: () => {},
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false }
        timers.push(t)
        return t
      },
      clearTimer: (h) => void ((h as { cleared: boolean }).cleared = true)
    },
    plan.dialog,
    ac.signal
  ).then((n) => (settled = n))
  const fireAck = (): void => {
    const t = timers.find((x) => !x.cleared)
    if (t) {
      t.cleared = true
      t.fn()
    }
  }
  return { p, native, natives, ac, fireAck, timers, dialog: plan.dialog, settled: () => settled }
}

describe('askQuitWithFallback —— 先在界面里问,问不了 / 不应声再退回原生', () => {
  it('★ 有窗口 ⇒ 发给界面,不弹原生;界面答「退出」⇒ QUIT_CONFIRM_INDEX', async () => {
    const f = fakePort()
    const h = fallbackHarness(f.port)
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0].detail).toBe('1 个对话还在跑。\n退出后这些对话会被停下。')
    f.showing()
    h.fireAck() // 计时器已被 showing 撤掉,这一下什么都不该发生
    f.answer(true)
    await h.p
    expect(h.settled()).toBe(QUIT_CONFIRM_INDEX)
    expect(h.native).not.toHaveBeenCalled()
    expect(f.unlistened(), '一次发问结束要退订').toBe(1)
  })

  it('界面答「取消」⇒ cancelId', async () => {
    const f = fakePort()
    const h = fallbackHarness(f.port)
    f.showing()
    f.answer(false)
    await h.p
    expect(h.settled()).toBe(h.dialog.cancelId)
  })

  it('★ 没有窗口(port = null)⇒ 直接原生', async () => {
    const h = fallbackHarness(null)
    expect(h.native).toHaveBeenCalledTimes(1)
    h.natives[0].resolve(QUIT_CONFIRM_INDEX)
    await h.p
    expect(h.settled()).toBe(QUIT_CONFIRM_INDEX)
  })

  it('send 回 false(渲染进程不在)⇒ 原生', () => {
    const f = fakePort({ sendOk: false })
    const h = fallbackHarness(f.port)
    expect(h.native).toHaveBeenCalledTimes(1)
  })

  it('★ 1.5s 内没等到 showing ⇒ 撤掉界面那边、退回原生;之后界面迟到的「退出」一律不认', async () => {
    const f = fakePort()
    const h = fallbackHarness(f.port)
    expect(h.timers[0].ms).toBe(1500)
    expect(h.native).not.toHaveBeenCalled()
    h.fireAck()
    expect(h.native).toHaveBeenCalledTimes(1)
    expect(f.dismissed()).toBe(1)
    f.answer(true) // 迟到的回答
    h.natives[0].resolve(0) // 人在原生框上按了取消
    await h.p
    expect(h.settled(), '点了原生框的取消,不能被迟到的确认退掉').toBe(0)
  })

  it('问到一半那扇窗没了 ⇒ 退回原生', () => {
    const f = fakePort()
    const h = fallbackHarness(f.port)
    f.showing()
    f.gone()
    expect(h.native).toHaveBeenCalledTimes(1)
  })

  it('关机抢走(abort)⇒ 撤掉界面的框,按取消解析,不弹原生', async () => {
    const f = fakePort()
    const h = fallbackHarness(f.port)
    f.showing()
    h.ac.abort()
    await h.p
    expect(f.dismissed()).toBe(1)
    expect(h.settled()).toBe(h.dialog.cancelId)
    expect(h.native).not.toHaveBeenCalled()
  })
})

// ── ③ 草稿计数表 ──────────────────────────────────────────────────────────────

describe('草稿计数表 —— 多窗口 / 多来源汇总', () => {
  beforeEach(() => __resetDraftsForTest())

  it('按 (webContents, 来源) 分桶求和;同一桶后报的盖掉先报的', () => {
    expect(noteDraftCount(1, 'chat', 2)).toBe(true) // 第一次见这个 sender
    expect(noteDraftCount(1, 'butler', 1)).toBe(false)
    expect(noteDraftCount(2, 'chat', 3)).toBe(true) // 第二扇窗
    expect(draftTotal()).toBe(6)
    noteDraftCount(1, 'chat', 0)
    expect(draftTotal()).toBe(4)
  })

  it('文档没了 ⇒ 它那份清掉', () => {
    noteDraftCount(1, 'chat', 2)
    noteDraftCount(2, 'butler', 1)
    forgetDraftSender(1)
    expect(draftTotal()).toBe(1)
  })

  it('跨进程来的坏形状整条丢掉,不动已有记录;负数归零、小数取整、封顶 999', () => {
    noteDraftCount(1, 'chat', 2)
    noteDraftCount(1, 'nope', 5)
    noteDraftCount(1, 'chat', 'x')
    noteDraftCount(1, 'chat', Number.NaN)
    noteDraftCount(1, 'chat', Infinity)
    expect(draftTotal()).toBe(2)
    noteDraftCount(1, 'chat', -3)
    expect(draftTotal()).toBe(0)
    noteDraftCount(1, 'chat', 2.9)
    expect(draftTotal()).toBe(2)
    noteDraftCount(1, 'chat', 1e9)
    expect(draftTotal()).toBe(999)
  })
})

// ── ④ index.ts 接线(源码层)────────────────────────────────────────────────────
// 关机 / 关最后一扇窗 / 启动失败这几条路 e2e 够不着,只能在源码层守住"接上了没有"。

const INDEX = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
/** 剥注释再量 —— 这几段旁边的说明文字里本来就提着这些标识符。 */
const codeOnly = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
const CODE = codeOnly(INDEX)

describe('index.ts 接线', () => {
  it('★ 关窗那句和 ⌘Q 那句数的是同一份(currentLosses),willQuit 按平台 + 剩几扇窗现算', () => {
    const idx = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
    expect(idx).toMatch(/losses:\s*currentLosses,/)
    const at = idx.indexOf('const closeText = ()')
    expect(at, 'index.ts 里没有 closeText 了').toBeGreaterThan(-1)
    const body = idx.slice(at, idx.indexOf('\n  }\n', at))
    expect(body).toMatch(/currentLosses\(\)/)
    expect(body, '数不出来也要问 —— 抛错不能让守卫放行').toMatch(/catch/)
    expect(body).toMatch(/planCloseConfirm\(losses,\s*\{\s*willQuit:\s*process\.platform !== 'darwin' && others === 0/)
  })

  it('★ before-quit 第一句就是 quitGuard.intercept,拦下就整个 return,排在 appQuitting 与所有收摊动作之前', () => {
    // 2026-11-11 起 intercept 前面只许多一样东西:重装脚本的标记检查(只 log + exempt,不收摊)。
    const m = CODE.match(
      /app\.on\('before-quit',\s*\(e\)\s*=>\s*\{\s*if\s*\(consumeScriptedQuitMarker\(app\.getPath\('userData'\)\)\)\s*\{\s*console\.log\([^)]*\)\s*quitGuard\.exempt\('relaunch'\)\s*\}\s*if\s*\(quitGuard\.intercept\(e\)\)\s*return\s+appQuitting\s*=\s*true/
    )
    expect(m, 'before-quit 的开头形状不对').not.toBeNull()
  })

  it('★ 系统关机:powerMonitor shutdown ⇒ exempt(system-shutdown)', () => {
    expect(CODE).toMatch(/powerMonitor\.on\('shutdown',[\s\S]{0,200}quitGuard\.exempt\('system-shutdown'\)/)
  })

  it('★ 非 macOS 关最后一扇窗的自动退出、启动失败的兜底退出都不问', () => {
    const wac = CODE.slice(CODE.indexOf("app.on('window-all-closed'"))
    expect(wac.slice(0, 300)).toMatch(/quitWithoutAsking\('last-window-closed'\)/)
    expect(wac.slice(0, 300), '那条路不能再裸调 app.quit()').not.toMatch(/app\.quit\(\)/)
    expect(CODE).toMatch(/startup failed'[\s\S]{0,100}quitWithoutAsking\('startup-failed'\)/)
  })

  it('★ 测试豁免只在未打包时认,SELENA_QUIT_GUARD=1 压过后台档', () => {
    const at = CODE.indexOf('const QUIT_GUARD_TEST_EXEMPT')
    const body = CODE.slice(at, CODE.indexOf('})()', at))
    expect(body).toMatch(/if\s*\(app\.isPackaged\)\s*return null/)
    expect(body.indexOf("v === '1'")).toBeLessThan(body.indexOf('BACKGROUND_MODE'))
  })

  it('原生框不挂父窗口(同 askNative 的理由)', () => {
    expect(CODE).toMatch(/dialog\.showMessageBox\(\{\s*\.\.\.d,\s*signal\s*\}\)/)
  })

  it('★ 框先走界面(askQuitWithFallback + quitAskPort),原生只当兜底', () => {
    const at = CODE.indexOf('const quitGuard = createQuitGuard')
    const body = CODE.slice(at, at + 1500)
    expect(body).toMatch(/askQuitWithFallback\(/)
    expect(body).toMatch(/port:\s*quitAskPort\(\)/)
    // 端口只认主界面那扇窗(nav.ts 登记的),不 getAllWindows()[0] 猜
    const portFn = CODE.slice(CODE.indexOf('function quitAskPort'), at)
    expect(portFn).toMatch(/mainUiWindow\(\)/)
    expect(portFn).toMatch(/e\.sender === wc/)
  })
})
