// 变异验证（两条,都要真跑一遍确认变红）:
//  ① 把 agent-ipc.ts 的两个 handler 退回 `(_event, …)` + `pending.get(id)?.(…)`
//     → 「拒绝别人替你回答」「远程身份答不了本机的卡」两条变红。
//  ② 删掉 resolvePending 里的 samePrincipal 检查
//     → 同上两条变红。
//
// 这个文件刻意不 import electron:pending.ts 抽出来的全部理由就是让这条检查能在
// 无 mock 的情况下被钉住(ipc-context.ts 会传递性地把 electron 拉进来)。

import { beforeEach, describe, expect, it } from 'vitest'
import {
  clampRemoteDecision,
  livePrompts,
  livePromptIds,
  __resetPendingForTest,
  denyPendingRemote,
  dropPending,
  noteRejectedReply,
  onPendingChange,
  registerPending,
  resolvePending,
  samePrincipal,
  type Principal
} from './pending'

const LOCAL: Principal = { kind: 'local', webContentsId: 1 }
const OTHER_LOCAL: Principal = { kind: 'local', webContentsId: 2 }
const PHONE: Principal = { kind: 'remote', deviceId: 'd-abc' }

/** 登记一个停泊的权限卡,返回它被 settle 时收到的值(没被 settle 就是 undefined)。 */
function park(id: string, kind: 'perm' | 'ask' | 'askpass' = 'perm', owner: Principal = LOCAL): () => unknown {
  let got: unknown
  registerPending(id, kind, owner, (v) => {
    got = v
  })
  return () => got
}

beforeEach(() => __resetPendingForTest())

describe('samePrincipal', () => {
  it('同一个窗口相等,不同窗口不等', () => {
    expect(samePrincipal(LOCAL, { kind: 'local', webContentsId: 1 })).toBe(true)
    expect(samePrincipal(LOCAL, OTHER_LOCAL)).toBe(false)
  })

  it('本机和远程永远不等,即使 id 数值巧合', () => {
    expect(samePrincipal(LOCAL, PHONE)).toBe(false)
    expect(samePrincipal(PHONE, { kind: 'remote', deviceId: 'd-abc' })).toBe(true)
    expect(samePrincipal(PHONE, { kind: 'remote', deviceId: 'd-xyz' })).toBe(false)
  })
})

describe('resolvePending', () => {
  it('正主回答 → ok,并把值交出去', () => {
    const got = park('r1')
    expect(resolvePending('r1', 'perm', LOCAL, { behavior: 'allow' })).toBe('ok')
    expect(got()).toEqual({ behavior: 'allow' })
  })

  // ★ 这条就是那个漏洞的回归测试。
  it('别的窗口回答 → forbidden,resolver 一次都没被调用,而且卡还在等正主', () => {
    const got = park('r1')

    expect(resolvePending('r1', 'perm', OTHER_LOCAL, { behavior: 'allow-all' })).toBe('forbidden')
    expect(got()).toBeUndefined()

    // 关键:被拒绝之后这张卡必须仍然可用 —— 拒绝不能把它一起毁掉。
    expect(resolvePending('r1', 'perm', LOCAL, { behavior: 'deny' })).toBe('ok')
    expect(got()).toEqual({ behavior: 'deny' })
  })

  // ★ 同上,换成"网络上的某个设备猜到了 requestId"这个真实场景。
  it('远程身份答不了本机的卡', () => {
    const got = park('r1')
    expect(resolvePending('r1', 'perm', PHONE, { behavior: 'allow' })).toBe('forbidden')
    expect(got()).toBeUndefined()
  })

  it('答错家族(ask 的答案给 perm 的卡)→ kind-mismatch,不硬转', () => {
    const got = park('r1', 'perm')
    expect(resolvePending('r1', 'ask', LOCAL, { kind: 'cancel' })).toBe('kind-mismatch')
    expect(got()).toBeUndefined()
  })

  it('没见过的 id → unknown', () => {
    expect(resolvePending('nope', 'perm', LOCAL, { behavior: 'allow' })).toBe('unknown')
  })

  it('非字符串 / 空串 id → unknown,不抛', () => {
    for (const bad of [undefined, null, 42, {}, [], '']) {
      expect(resolvePending(bad, 'perm', LOCAL, { behavior: 'allow' })).toBe('unknown')
    }
  })

  // 'stale' 和 'unknown' 必须分得开:前者是双击/输掉竞速(良性,不计入伪造计数),
  // 后者是猜一个从来不存在的 id。旧实现两者都是静默 no-op。
  it('答第二次 → stale,不是静默无效、也不是 unknown', () => {
    const got = park('r1')
    expect(resolvePending('r1', 'perm', LOCAL, { behavior: 'allow' })).toBe('ok')
    expect(resolvePending('r1', 'perm', LOCAL, { behavior: 'deny' })).toBe('stale')
    expect(got()).toEqual({ behavior: 'allow' }) // 第一个答案说了算
  })

  it('abort 之后再回答 → stale,且 resolver 不会被二次调用', () => {
    const got = park('r1')
    expect(dropPending('r1')).toBe(true)
    expect(dropPending('r1')).toBe(false) // 只赢一次 —— park() 靠这个保证只 settle 一次
    expect(resolvePending('r1', 'perm', LOCAL, { behavior: 'allow' })).toBe('stale')
    expect(got()).toBeUndefined()
  })
})

describe('denyPendingRemote', () => {
  // 远程只能让事情变得更严格。这个函数刻意跳过 owner 检查 —— 之所以安全,是因为
  // 签名里根本没有办法表达一个 allow。
  it('不看 owner,但只能拒绝', () => {
    const got = park('r1')
    expect(denyPendingRemote('r1', '我在外面,先别动')).toBe('ok')
    expect(got()).toEqual({ behavior: 'deny', message: '我在外面,先别动' })
  })

  it('给 ask 类的卡则是取消', () => {
    const got = park('r1', 'ask')
    expect(denyPendingRemote('r1')).toBe('ok')
    expect(got()).toEqual({ kind: 'cancel' })
  })

  // ★ 回归测试:askpass 不是 'perm' 也不是 'ask',曾经会落进 else 分支被 settle 成
  // `{ kind: 'cancel' }`——这个对象字符串化之后会被 sudo-askpass.ts 当成密码
  // "[object Object]" 写进 socket。askpass 期待的"取消"形状是裸 `null`。
  it('给 askpass 类的卡 settle 的是 null,不是 ask 的取消对象', () => {
    const got = park('r1', 'askpass')
    expect(denyPendingRemote('r1')).toBe('ok')
    expect(got()).toBeNull()
  })

  it('没有 message 时不塞一个空的', () => {
    const got = park('r1')
    denyPendingRemote('r1')
    expect(got()).toEqual({ behavior: 'deny' })
  })

  it('未知 / 已结束的 id 照样分得开', () => {
    expect(denyPendingRemote('nope')).toBe('unknown')
    park('r1')
    denyPendingRemote('r1')
    expect(denyPendingRemote('r1')).toBe('stale')
  })
})

describe('noteRejectedReply', () => {
  it('第 5 次拒绝才报警,报完清零', () => {
    const t = 1_000_000
    for (let i = 0; i < 4; i++) expect(noteRejectedReply(t + i)).toBe(false)
    expect(noteRejectedReply(t + 4)).toBe(true)
    expect(noteRejectedReply(t + 5)).toBe(false) // 清零了,不会每次都喊
  })

  it('拒绝散在一分钟以上不算一次爆发', () => {
    let t = 1_000_000
    for (let i = 0; i < 10; i++) {
      expect(noteRejectedReply(t)).toBe(false)
      t += 61_000
    }
  })
})


describe('卡投给每一块屏', () => {
  it("audience 是 'everyone' 时,谁答都算", () => {
    let got: unknown
    registerPending('e1', 'perm', 'everyone', (v) => (got = v))
    expect(resolvePending('e1', 'perm', { kind: 'local', webContentsId: 99 }, { behavior: 'allow' })).toBe('ok')
    expect(got).toEqual({ behavior: 'allow' })
  })

  // ★ 定向投递那一档必须仍然有效 —— 将来若有"只问某一端"的卡,机制得还在
  it('指定了 principal 的卡,别人还是答不掉', () => {
    registerPending('e2', 'perm', { kind: 'local', webContentsId: 7 }, () => undefined)
    expect(resolvePending('e2', 'perm', { kind: 'local', webContentsId: 8 }, { behavior: 'allow' })).toBe('forbidden')
  })

  it('第二个人来答 → stale(不是错误,是"谁先答谁算"的正常结果)', () => {
    registerPending('e3', 'perm', 'everyone', () => undefined)
    expect(resolvePending('e3', 'perm', { kind: 'local', webContentsId: 1 }, { behavior: 'allow' })).toBe('ok')
    expect(resolvePending('e3', 'perm', { kind: 'remote', deviceId: 'd-1' }, { behavior: 'deny' })).toBe('stale')
  })

  it('还在等的卡列得出来(后来上线的屏幕靠它补投)', () => {
    registerPending('e4', 'perm', 'everyone', () => undefined, { channel: 'agent:permission-request', payload: { requestId: 'e4' } })
    registerPending('e5', 'perm', 'everyone', () => undefined) // 没记形状的不算
    expect(livePrompts()).toEqual([{ channel: 'agent:permission-request', payload: { requestId: 'e4' } }])
    resolvePending('e4', 'perm', { kind: 'local', webContentsId: 1 }, { behavior: 'deny' })
    expect(livePrompts()).toEqual([])
  })

  // ── 对账名单(手机连上来撤僵尸卡用,见 livePromptIds 的注释)────────────────
  //
  // 这份名单是**权威全量**:手机拿它做减法。漏一个 id 的后果不是"少撤一张",是**误撤** ——
  // 屏幕上凭空少一张正在等你的卡,而 agent 那头还卡着,界面上一点异常都没有。
  it('对账名单包含没记投递形状的那些 —— 它们照样是活的', () => {
    registerPending('L1', 'perm', 'everyone', () => undefined, { channel: 'agent:permission-request', payload: { requestId: 'L1' } })
    registerPending('L2', 'ask', 'everyone', () => undefined) // 没有 delivery
    expect(livePrompts()).toHaveLength(1)
    expect(new Set(livePromptIds())).toEqual(new Set(['L1', 'L2']))
  })

  it('答掉之后就不在名单上了 —— 手机据此撤卡', () => {
    registerPending('L3', 'ask', 'everyone', () => undefined)
    expect(livePromptIds()).toContain('L3')
    resolvePending('L3', 'ask', { kind: 'local', webContentsId: 1 }, { kind: 'cancel' })
    expect(livePromptIds()).not.toContain('L3')
  })

  it('中断(dropPending)也要从名单上消失 —— 不然手机上留一张点了没反应的僵尸卡', () => {
    registerPending('L4', 'ask', 'everyone', () => undefined)
    dropPending('L4')
    expect(livePromptIds()).not.toContain('L4')
  })
})

describe('远程回答的清洗', () => {
  // ★ 用户拍板:手机上四档全给,包括「永久允许」。顾虑(它写的是以后每次都生效的规则)
  //   记在 clampRemoteDecision 的注释里备查 —— 这条测试守的是"确实没被偷偷降级"。
  it('四档原样放行,永久允许也不降级', () => {
    expect(clampRemoteDecision({ behavior: 'allow-persist', rule: 'Bash(rm*)' })).toEqual({
      behavior: 'allow-persist',
      rule: 'Bash(rm*)'
    })
    for (const b of ['allow', 'allow-always', 'allow-all', 'deny']) {
      expect(clampRemoteDecision({ behavior: b })).toMatchObject({ behavior: b })
    }
  })

  // ★ 协议以后加了新档位时,旧版本的 main 不该把它猜成放行
  it('不认识的一律当拒绝,不是当允许', () => {
    for (const bad of [{ behavior: 'allow-forever' }, {}, null, 'allow', { behavior: 42 }]) {
      expect((clampRemoteDecision(bad) as { behavior: string }).behavior).toBe('deny')
    }
  })

  // ★ 读不懂的一律当拒绝这条要**穿过 resolvePending**,不能只在直接调时成立
  it('从手机来的坏值走到底也是拒绝', () => {
    let got: unknown
    registerPending('e6', 'perm', 'everyone', (v) => (got = v))
    resolvePending('e6', 'perm', { kind: 'remote', deviceId: 'd-1' }, { behavior: 'allow-forever' })
    expect((got as { behavior: string }).behavior).toBe('deny')
  })

  it('手机点「永久允许」真的传到底', () => {
    let got: unknown
    registerPending('e7', 'perm', 'everyone', (v) => (got = v))
    resolvePending('e7', 'perm', { kind: 'remote', deviceId: 'd-1' }, { behavior: 'allow-persist' })
    expect(got).toEqual({ behavior: 'allow-persist' })
  })
})

// Dock 角标挂在这张表的变更通知上(dock-badge.ts)。这里只钉这张表这一侧的两条约定。
describe('卡片表变更通知', () => {
  it('登记、答掉、中断、远程拒掉 —— 每一种变更都通知一次', () => {
    let n = 0
    const off = onPendingChange(() => n++)
    try {
      registerPending('c1', 'perm', 'everyone', () => undefined)
      registerPending('c2', 'ask', 'everyone', () => undefined)
      registerPending('c3', 'perm', 'everyone', () => undefined)
      expect(n).toBe(3)
      resolvePending('c1', 'perm', LOCAL, { behavior: 'allow' })
      dropPending('c2')
      denyPendingRemote('c3')
      expect(n).toBe(6)
      // 结过的再结一次不算变更(stale 不动表)
      expect(dropPending('c2')).toBe(false)
      expect(n).toBe(6)
    } finally {
      off()
    }
  })

  it('订阅者抛错:卡照样结掉、答案照样交出去(这张表是安全闸,角标只是显示)', () => {
    const off = onPendingChange(() => {
      throw new Error('角标那边坏了')
    })
    const warn = console.warn
    const warned: unknown[] = []
    console.warn = (...a: unknown[]) => void warned.push(a)
    try {
      const got = park('c4')
      expect(resolvePending('c4', 'perm', LOCAL, { behavior: 'allow' })).toBe('ok')
      expect(got()).toEqual({ behavior: 'allow' })
      expect(livePromptIds()).not.toContain('c4')
      expect(warned.length, '订阅者抛错要留一行,不许静默吞掉').toBeGreaterThan(0)
    } finally {
      console.warn = warn
      off()
    }
  })
})
