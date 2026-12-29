// 跳转栈的闸。
//
// 四条**一旦搞反就会安静地不好用**的语义:
//   · 存的是「你离开的那个点」不是「你要去的那个点」—— 搞反了 ⌥, 会把你送到刚去过的地方
//   · 连续同一个位置不重复入栈 —— 漏了它按三下 ⌥, 还在原地
//   · 新跳转清空 forward —— 同 undo/redo,不清的话 ⌃⌥, 会把你送到一条早就作废的路上
//   · **一个项目一个环** —— 一整条全局环的表现是"切过项目之后往回按两下就掉到上一个项目
//     的文件里",还连带把整块界面换掉(2026-09-09 报上来的)
//
// (键位 2026-08-15 从 ⌥B / ⌥F 换到 ⌥, / ⌥.,见 jump-ring.ts 顶上那段。这个文件只测纯函数,
//  一行代码都不受影响 —— 换的只是注释里说的那记键。)

import { describe, expect, it } from 'vitest'
import {
  JUMP_RING_MAX,
  currentIndex,
  describeSite,
  editsBetween,
  emptyRing,
  goBack,
  goFileStep,
  goForward,
  goTo,
  pushJump,
  pushJumpFor,
  ringEnds,
  ringFileEnds,
  ringList,
  ringOf,
  sameSite,
  shiftSites,
  withRing,
  type JumpRings,
  type JumpSite,
  type SiteEdit
} from './jump-ring'

const at = (file: string, line?: number, extra: Partial<JumpSite> = {}): JumpSite => ({
  region: 'editor',
  projectId: 'p1',
  file,
  line,
  ...extra
})

describe('sameSite', () => {
  it('位置一样就是同一个地方', () => {
    expect(sameSite(at('a.ts', 3), at('a.ts', 3))).toBe(true)
  })

  it('★ scrollTop 不参与比较 —— 滚动随时在变,算进去去重就形同虚设', () => {
    expect(sameSite(at('a.ts', 3, { scrollTop: 0 }), at('a.ts', 3, { scrollTop: 999 }))).toBe(true)
  })

  it('行号 / 文件 / 项目 / 区域任一不同就不是', () => {
    expect(sameSite(at('a.ts', 3), at('a.ts', 4))).toBe(false)
    expect(sameSite(at('a.ts', 3), at('b.ts', 3))).toBe(false)
    expect(sameSite(at('a.ts', 3), at('a.ts', 3, { projectId: 'p2' }))).toBe(false)
    expect(sameSite(at('a.ts', 3), at('a.ts', 3, { region: 'chat' }))).toBe(false)
  })

  it('★★ anchor 不同就不是同一个地方 —— 否则同一份文档里的锚点跳转全被去重吞掉', () => {
    const doc = (anchor: string): JumpSite => at('DESIGN.md', undefined, { anchor })
    expect(sameSite(doc('3-布局'), doc('11-实施顺序'))).toBe(false)
    expect(sameSite(doc('3-布局'), doc('3-布局'))).toBe(true)
    // 这才是它真正要防的那一幕:在一份文档里点了两个不同的锚点,两条都得进栈。
    let r = emptyRing()
    r = pushJump(r, doc('3-布局'))
    r = pushJump(r, doc('11-实施顺序'))
    expect(r.back, '两次锚点跳转是两个点,不是一个').toHaveLength(2)
  })

  it('列、输入框光标不参与比较 —— 同一行里挪几格还是那儿', () => {
    expect(sameSite(at('a.ts', 3, { column: 1 }), at('a.ts', 3, { column: 40 }))).toBe(true)
    expect(sameSite({ region: 'composer', projectId: 'p1', caret: [0, 0] }, { region: 'composer', projectId: 'p1', caret: [9, 9] })).toBe(true)
  })

  it('★★ 对话里光标落在不同的话上就不是同一个地方 —— 否则一条对话在环里永远只有一格', () => {
    const chat = (row: string, offset: number): JumpSite => ({ region: 'chat', projectId: 'p1', tabId: 't', point: { row, offset } })
    expect(sameSite(chat('4', 0), chat('4', 0))).toBe(true)
    expect(sameSite(chat('4', 0), chat('9', 0))).toBe(false)
    expect(sameSite(chat('4', 0), chat('4', 300)), '一条长回答里的两处').toBe(false)
  })

  it('undefined 一律不算同一个(空栈时要走"没有更早的位置了"那条)', () => {
    expect(sameSite(undefined, at('a.ts'))).toBe(false)
    expect(sameSite(at('a.ts'), undefined)).toBe(false)
  })
})

describe('pushJump', () => {
  it('把来处压进去', () => {
    const r = pushJump(emptyRing(), at('a.ts', 1))
    expect(r.back).toEqual([at('a.ts', 1)])
  })

  it('★★ 连续同一个位置不重复入栈 —— 漏了它按三下 ⌥, 还在原地', () => {
    let r = emptyRing()
    for (let i = 0; i < 3; i++) r = pushJump(r, at('a.ts', 1))
    expect(r.back).toHaveLength(1)
  })

  it('★ 去重时留**新**的那条 —— 同一行里挪了列、滚开了半屏,回来该停在最后离开的样子', () => {
    let r = pushJump(emptyRing(), at('a.ts', 1, { column: 2, scrollTop: 0 }))
    r = pushJump(r, at('a.ts', 1, { column: 30, scrollTop: 80 }))
    expect(r.back).toEqual([at('a.ts', 1, { column: 30, scrollTop: 80 })])
  })

  it('不连续的重复照常入栈(a → b → a 是三个点)', () => {
    let r = emptyRing()
    r = pushJump(r, at('a.ts', 1))
    r = pushJump(r, at('b.ts', 1))
    r = pushJump(r, at('a.ts', 1))
    expect(r.back).toHaveLength(3)
  })

  it('★★ 新跳转清空 forward —— 同 undo/redo', () => {
    let r = emptyRing()
    r = pushJump(r, at('a.ts', 1))
    r = pushJump(r, at('b.ts', 1))
    const back = goBack(r, at('c.ts', 1))!
    expect(back.ring.forward).toHaveLength(1)
    const after = pushJump(back.ring, at('d.ts', 1))
    expect(after.forward, '新跳转之后 ⌃⌥, 不该还能走到那条作废的路上').toEqual([])
  })

  it(`★ 栈深封顶 ${JUMP_RING_MAX},从最早的那头砍`, () => {
    let r = emptyRing()
    for (let i = 0; i < JUMP_RING_MAX + 5; i++) r = pushJump(r, at('f.ts', i))
    expect(r.back).toHaveLength(JUMP_RING_MAX)
    // 最早那几个被砍掉,最近的还在
    expect(r.back[r.back.length - 1]).toEqual(at('f.ts', JUMP_RING_MAX + 4))
    expect(r.back[0]).toEqual(at('f.ts', 5))
  })
})

// 「前进/后退很容易回退到其他项目下」—— 2026-09-09 报上来的。分桶那一层(jump-ring.ts 的 ③)。
describe('一个项目一个环(ringOf / withRing / pushJumpFor)', () => {
  const p2 = (file: string, line?: number): JumpSite => at(file, line, { projectId: 'p2' })

  it('没跳过的项目拿到空环', () => {
    expect(ringOf(new Map(), 'p1')).toEqual(emptyRing())
  })

  it('★ 拿到的空环是**新的一份** —— 共享一份的话它会被别人 push 成非空', () => {
    const rings: JumpRings = new Map()
    const a = ringOf(rings, 'p1')
    a.back.push(at('偷偷写进去.ts', 1))
    expect(ringOf(rings, 'p2').back, '另一个项目不该凭空有历史').toHaveLength(0)
  })

  it('★★ 两个项目各走各的 —— 这就是用户报的那条:⌥, 不该把你带到上一个项目里去', () => {
    let rings: JumpRings = new Map()
    rings = pushJumpFor(rings, at('a/1.ts', 1))
    rings = pushJumpFor(rings, at('a/2.ts', 2))
    rings = pushJumpFor(rings, p2('b/1.ts', 1))
    expect(ringOf(rings, 'p1').back.map((s) => s.file)).toEqual(['a/1.ts', 'a/2.ts'])
    expect(ringOf(rings, 'p2').back.map((s) => s.file)).toEqual(['b/1.ts'])
    // 在 p2 里往回走,走到的只能是 p2 自己那一条 —— 而且它走完了就到头了。
    const out = goBack(ringOf(rings, 'p2'), p2('b/2.ts', 2))
    if (!out) throw new Error('p2 那一桶该有一条历史 —— 拿到 null 说明分桶把它记到别处去了')
    expect(out.to.file).toBe('b/1.ts')
    expect(goBack(out.ring, out.to), 'p2 只有一条历史,再往回就该给 null').toBeNull()
  })

  it('★ 落哪个桶由位置自己的 projectId 说,不是"此刻在哪个项目"(isearch 那条路)', () => {
    // 抓位置和压位置之间项目可能已经换过 —— 压的时候还按当前项目算就落错桶了。
    const rings = pushJumpFor(new Map(), p2('b/1.ts', 1))
    expect(ringOf(rings, 'p1').back).toHaveLength(0)
    expect(ringOf(rings, 'p2').back).toHaveLength(1)
  })

  it('withRing 只换那一桶,别的桶原样留着', () => {
    let rings: JumpRings = new Map()
    rings = pushJumpFor(rings, at('a/1.ts', 1))
    rings = pushJumpFor(rings, p2('b/1.ts', 1))
    rings = withRing(rings, 'p1', emptyRing())
    expect(ringOf(rings, 'p1').back).toHaveLength(0)
    expect(ringOf(rings, 'p2').back).toHaveLength(1)
  })

  it('★ ringEnds:切项目之后那两颗箭头的死活跟着换(环一个字节都没动)', () => {
    const rings = pushJumpFor(new Map(), at('a/1.ts', 1))
    expect(ringEnds(ringOf(rings, 'p1'))).toEqual({ back: true, forward: false })
    expect(ringEnds(ringOf(rings, 'p2')), '还没跳过的项目两颗都该是死的').toEqual({
      back: false,
      forward: false
    })
  })
})

describe('goBack / goForward', () => {
  it('★ 回去拿到的是**上一个来处**,当前位置进 forward', () => {
    let r = emptyRing()
    r = pushJump(r, at('a.ts', 1))
    r = pushJump(r, at('b.ts', 2))
    const out = goBack(r, at('c.ts', 3))!
    expect(out.to).toEqual(at('b.ts', 2))
    expect(out.ring.back).toEqual([at('a.ts', 1)])
    expect(out.ring.forward).toEqual([at('c.ts', 3)])
  })

  it('★ 空栈给 null —— 调用方据此说一句"没有更早的位置了",不是静默无反应', () => {
    expect(goBack(emptyRing(), at('a.ts'))).toBeNull()
    expect(goForward(emptyRing(), at('a.ts'))).toBeNull()
  })

  it('★★ 走一个来回回到原处(⌥, 然后 ⌃⌥,)', () => {
    let r = emptyRing()
    r = pushJump(r, at('a.ts', 1))
    const here = at('b.ts', 2)
    const back = goBack(r, here)!
    expect(back.to).toEqual(at('a.ts', 1))
    const fwd = goForward(back.ring, back.to)!
    expect(fwd.to, '⌃⌥, 该把我送回 b.ts:2').toEqual(here)
    expect(fwd.ring.back).toEqual([at('a.ts', 1)])
    expect(fwd.ring.forward).toEqual([])
  })

  it('连按多次 ⌥, 一路往回,再连按 ⌃⌥, 一路回来', () => {
    let r = emptyRing()
    for (const f of ['a', 'b', 'c']) r = pushJump(r, at(`${f}.ts`, 1))
    let cur = at('d.ts', 1)
    const seen: string[] = []
    for (let i = 0; i < 3; i++) {
      const out = goBack(r, cur)!
      r = out.ring
      cur = out.to
      seen.push(out.to.file!)
    }
    expect(seen).toEqual(['c.ts', 'b.ts', 'a.ts'])
    expect(goBack(r, cur), '走到底之后该给 null').toBeNull()

    const forward: string[] = []
    for (let i = 0; i < 3; i++) {
      const out = goForward(r, cur)!
      r = out.ring
      cur = out.to
      forward.push(out.to.file!)
    }
    expect(forward).toEqual(['b.ts', 'c.ts', 'd.ts'])
  })

  it('forward 也封顶', () => {
    let r = emptyRing()
    for (let i = 0; i < JUMP_RING_MAX + 5; i++) r = pushJump(r, at('f.ts', i))
    let cur = at('now.ts', 0)
    for (let i = 0; i < JUMP_RING_MAX; i++) {
      const out = goBack(r, cur)
      if (!out) break
      r = out.ring
      cur = out.to
    }
    expect(r.forward.length).toBeLessThanOrEqual(JUMP_RING_MAX)
  })
})

describe('ringList / currentIndex', () => {
  /** back = a,b(a 最早) · 当前 = c · forward = 弹出过 e 再弹出过 d ⇒ 线上是 a b c d e。 */
  const built = (): { ring: ReturnType<typeof emptyRing>; cur: JumpSite } => {
    let ring = emptyRing()
    for (const f of ['a', 'b', 'c', 'd']) ring = pushJump(ring, at(`${f}.ts`, 1))
    // 现在 back = a,b,c,d,当前在 e;往回两步 ⇒ back = a,b,当前 c,forward = e,d
    let cur = at('e.ts', 1)
    for (let i = 0; i < 2; i++) {
      const out = goBack(ring, cur)!
      ring = out.ring
      cur = out.to
    }
    return { ring, cur }
  }

  it('★ 摊平之后是一条按时间先后排的线,forward 那半截要倒过来', () => {
    const { ring, cur } = built()
    expect(cur.file).toBe('c.ts')
    expect(ring.forward.map((s) => s.file), 'forward 栈里最近的在最后').toEqual(['e.ts', 'd.ts'])
    expect(ringList(ring, cur).map((s) => s.file)).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'])
  })

  it('当前位置的下标就是 back 的长度', () => {
    const { ring, cur } = built()
    expect(currentIndex(ring)).toBe(2)
    expect(ringList(ring, cur)[currentIndex(ring)]).toEqual(cur)
  })
})

describe('goTo', () => {
  /** back = a,b,c · 当前 = d ⇒ 线上是 a b c d(下标 0..3,当前在 3)。 */
  const built = (): { ring: ReturnType<typeof emptyRing>; cur: JumpSite } => {
    let ring = emptyRing()
    for (const f of ['a', 'b', 'c']) ring = pushJump(ring, at(`${f}.ts`, 1))
    return { ring, cur: at('d.ts', 1) }
  }

  it('★★★ 跳到第 k 条 ≡ 连按 (here-k) 次 ⌥, —— 这条等价是整个入口的立身之本', () => {
    for (let k = 0; k < 3; k++) {
      const one = built()
      const jumped = goTo(one.ring, one.cur, k)!

      // 同一个环,一格格按到同一条
      const many = built()
      let ring = many.ring
      let cur = many.cur
      for (let i = currentIndex(many.ring); i > k; i--) {
        const out = goBack(ring, cur)!
        ring = out.ring
        cur = out.to
      }
      expect(jumped.to, `第 ${k} 条的落点`).toEqual(cur)
      expect(jumped.ring, `第 ${k} 条之后的环`).toEqual(ring)
    }
  })

  it('★★ 往前也一样:跳到第 k 条 ≡ 连按 (k-here) 次 ⌃⌥,', () => {
    // 先退到底,好有一整条 forward 可以往前跳
    let ring = emptyRing()
    for (const f of ['a', 'b', 'c']) ring = pushJump(ring, at(`${f}.ts`, 1))
    let cur = at('d.ts', 1)
    while (true) {
      const out = goBack(ring, cur)
      if (!out) break
      ring = out.ring
      cur = out.to
    }
    expect(currentIndex(ring), '退到底了,当前是线上第一条').toBe(0)
    const base = { ring, cur }

    for (let k = 1; k <= 3; k++) {
      const jumped = goTo(base.ring, base.cur, k)!
      let r = base.ring
      let c = base.cur
      for (let i = 0; i < k; i++) {
        const out = goForward(r, c)!
        r = out.ring
        c = out.to
      }
      expect(jumped.to, `往前第 ${k} 条的落点`).toEqual(c)
      expect(jumped.ring, `往前第 ${k} 条之后的环`).toEqual(r)
    }
  })

  it('★ 从列表里跳完之后仍然能一路 ⌃⌥, 回来(forward 没被清掉 —— 那是书签语义,不是这条)', () => {
    const { ring, cur } = built()
    const out = goTo(ring, cur, 0)! // 一跳到底
    expect(out.to.file).toBe('a.ts')
    expect(ringList(out.ring, out.to).map((s) => s.file), '整条线一个都没丢').toEqual([
      'a.ts',
      'b.ts',
      'c.ts',
      'd.ts'
    ])
    // 一路 ⌃⌥, 走回原处
    let r = out.ring
    let c = out.to
    const seen: string[] = []
    while (true) {
      const f = goForward(r, c)
      if (!f) break
      r = f.ring
      c = f.to
      seen.push(c.file!)
    }
    expect(seen).toEqual(['b.ts', 'c.ts', 'd.ts'])
  })

  it('★ 原地和越界都给 null —— 不做一次什么都没变的"跳转"(那会白白抢一次焦点)', () => {
    const { ring, cur } = built()
    expect(goTo(ring, cur, currentIndex(ring)), '点的就是当前那条').toBeNull()
    expect(goTo(ring, cur, -1)).toBeNull()
    expect(goTo(ring, cur, 99)).toBeNull()
  })
})

describe('goFileStep(预览上横扫只走文件那几格)', () => {
  const chatOf = (tabId: string): JumpSite => ({ region: 'chat', projectId: 'p1', tabId })
  /** 线上:a.ts · [对话 t2] · b.ts · [对话 t3] · 当前 c.ts */
  const built = (): { ring: ReturnType<typeof emptyRing>; cur: JumpSite } => {
    let ring = emptyRing()
    for (const s of [at('a.ts'), chatOf('t2'), at('b.ts'), chatOf('t3')]) ring = pushJump(ring, s)
    return { ring, cur: at('c.ts') }
  }

  it('★★ 后退跨过纯对话位置,落到上一份文件 —— 用户报的「右扫切走了对话 tab」', () => {
    const { ring, cur } = built()
    const out = goFileStep(ring, cur, -1)!
    expect(out.to.file).toBe('b.ts')
    // ≡ 连按两次 ⌥,:跨过去的对话位置进了 forward,没丢
    const twice = goBack(goBack(ring, cur)!.ring, goBack(ring, cur)!.to)!
    expect(out).toEqual(twice)
  })

  it('★ 再后退、再前进都只停在文件上,一路走回原处', () => {
    const { ring, cur } = built()
    const b = goFileStep(ring, cur, -1)!
    const a = goFileStep(b.ring, b.to, -1)!
    expect(a.to.file).toBe('a.ts')
    expect(goFileStep(a.ring, a.to, -1), '更早已经没有文件了').toBeNull()
    const b2 = goFileStep(a.ring, a.to, 1)!
    const c2 = goFileStep(b2.ring, b2.to, 1)!
    expect([b2.to.file, c2.to.file]).toEqual(['b.ts', 'c.ts'])
    expect(goFileStep(c2.ring, c2.to, 1)).toBeNull()
    // 对话位置还在环里 —— 键盘 ⌥, 一格格按照样走得到
    expect(goBack(c2.ring, c2.to)!.to).toEqual(chatOf('t3'))
  })

  it('那个方向上只有对话位置 ⇒ null(不会退而求其次切对话)', () => {
    let ring = emptyRing()
    ring = pushJump(ring, chatOf('t2'))
    expect(goFileStep(ring, at('c.ts'), -1)).toBeNull()
  })

  it('★★ 落点和眼前一样的那格跨过去 —— 「代码」tab 看图 → 摊成右侧标签 → 点 ←,第一下不能原地不动', () => {
    // 摊开那一刻记下的离开处 = 「代码」tab 里的同一张图(region 不同、scrollTop 差亚像素)
    let ring = emptyRing()
    ring = pushJump(ring, at('a.md', undefined, { scrollTop: 300 }))
    ring = pushJump(ring, at('shots/x.png', undefined, { region: '', scrollTop: 0 }))
    const cur = at('shots/x.png', undefined, { region: 'preview', scrollTop: 3 })
    const back = goFileStep(ring, cur, -1)!
    expect(back.to.file).toBe('a.md')
    // 跨过的那格没丢,而且前进回来那一路也不会停在它上面原地踏步
    expect(back.ring.forward.length).toBe(2)
    const fwd = goFileStep(back.ring, back.to, 1)!
    expect(fwd.to.file).toBe('shots/x.png')
    // 同一份文档滚开了一屏 ⇒ 是另一处,不跨
    const far = at('shots/x.png', undefined, { region: 'preview', scrollTop: 400 })
    expect(goFileStep(ring, far, -1)!.to).toEqual(at('shots/x.png', undefined, { region: '', scrollTop: 0 }))
    // 光标换了行、画面没动 ⇒ 横扫看不出区别,照样跨过去
    expect(goFileStep(ring, { ...cur, line: 9 }, -1)!.to.file).toBe('a.md')
    // 同文件不同节 ⇒ 是另一处
    const sec = at('shots/x.png', undefined, { region: 'preview', scrollTop: 0, anchor: 'h2' })
    expect(goFileStep(ring, sec, -1)!.to.file).toBe('shots/x.png')
  })

  it('那一侧唯一的文件格就是眼前这处 ⇒ null(认过的代价:ringFileEnds 不看当前位置,那颗箭头仍亮着,点下去回显"没有更早")', () => {
    let ring = emptyRing()
    ring = pushJump(ring, at('shots/x.png', undefined, { region: '' }))
    const cur = at('shots/x.png', undefined, { region: 'preview' })
    expect(goFileStep(ring, cur, -1)).toBeNull()
    expect(ringFileEnds(ring).back).toBe(true)
  })

  it('★ ringFileEnds 和 goFileStep 口径一致(没有同落点格子时)—— 亮着的箭头一定走得动,走不动的一定是灰的', () => {
    let ring = emptyRing()
    ring = pushJump(ring, chatOf('t2'))
    expect(ringEnds(ring), '整个环:能退').toEqual({ back: true, forward: false })
    expect(ringFileEnds(ring), '只算文件:哪头都走不动').toEqual({ back: false, forward: false })
    // 逐格核对:任何一个状态下,ringFileEnds 说能走 ⇔ goFileStep 不给 null
    const { ring: r0, cur: c0 } = built()
    let r = r0
    let c = c0
    for (;;) {
      const ends = ringFileEnds(r)
      expect(ends.back).toBe(goFileStep(r, c, -1) !== null)
      expect(ends.forward).toBe(goFileStep(r, c, 1) !== null)
      const out = goBack(r, c) // 一格格退,把对话位置也当过"当前"
      if (!out) break
      r = out.ring
      c = out.to
    }
  })
})

describe('shiftSites —— 离开期间那份文件被改了,行号跟着走', () => {
  const ins = (line: number, column: number, text: string): SiteEdit => ({
    startLine: line,
    startColumn: column,
    endLine: line,
    endColumn: column,
    text
  })
  /** 环里就一条 `a.ts:line:column`,改完之后它在哪儿。 */
  const after = (line: number, column: number, ...edits: SiteEdit[]): string => {
    const rings = pushJumpFor(new Map(), at('a.ts', line, { column }))
    const s = ringOf(shiftSites(rings, 'p1', 'a.ts', edits), 'p1').back[0]!
    return `${s.line}:${s.column}`
  }

  it('★★ 上面插了两行 ⇒ 往下挪两行;下面的改动不碰它', () => {
    expect(after(10, 5, ins(3, 1, 'x\ny\n'))).toBe('12:5')
    expect(after(10, 5, ins(11, 1, 'x\n'))).toBe('10:5')
  })

  it('一批里有好几处(坐标都是改之前的):和给进来的先后无关', () => {
    const above = ins(1, 1, 'x\ny\n')
    const below = ins(5, 1, 'z\n')
    expect(after(4, 2, above, below)).toBe('6:2')
    expect(after(4, 2, below, above)).toBe('6:2')
  })

  it('在这一行前头敲回车 ⇒ 跟着字走,不留在空出来的那行上', () => {
    expect(after(10, 5, ins(10, 1, '\n'))).toBe('11:5')
    expect(after(10, 5, ins(10, 3, '\n    '))).toBe('11:7')
  })

  it('正好插在这个点上 ⇒ 不动(emacs 的 marker 也留在插入文字的前头)', () => {
    expect(after(10, 5, ins(10, 5, 'abc'))).toBe('10:5')
  })

  it('同一行、前头删了几个字 ⇒ 列跟着退', () => {
    expect(after(10, 9, { startLine: 10, startColumn: 2, endLine: 10, endColumn: 5, text: '' })).toBe('10:6')
  })

  it('★ 所在的那一段被删了 ⇒ 落到删掉的那处开头', () => {
    expect(after(10, 5, { startLine: 8, startColumn: 1, endLine: 12, endColumn: 1, text: '' })).toBe('8:1')
  })

  it('一次改好几处(改名、多光标)⇒ 每处都按改之前的坐标算,和给的顺序无关', () => {
    const a = ins(2, 1, 'x\n')
    const b = ins(6, 1, 'y\nz\n')
    expect(after(10, 5, a, b)).toBe('13:5')
    expect(after(10, 5, b, a)).toBe('13:5')
  })

  it('★ 只动这个项目里这份文件的位置;什么都没挪就原样交回来', () => {
    let rings: JumpRings = pushJumpFor(new Map(), at('a.ts', 10))
    rings = pushJumpFor(rings, at('b.ts', 10))
    rings = pushJumpFor(rings, at('a.ts', 10, { projectId: 'p2' }))
    const out = shiftSites(rings, 'p1', 'a.ts', [ins(1, 1, '\n')])
    expect(ringOf(out, 'p1').back.map((s) => describeSite(s, String))).toEqual(['a.ts:11', 'b.ts:10'])
    expect(ringOf(out, 'p2').back[0]!.line).toBe(10)
    expect(shiftSites(rings, 'p1', 'c.ts', [ins(1, 1, '\n')])).toBe(rings)
  })

  it('forward 那一侧一样要挪', () => {
    const r = goBack(pushJump(emptyRing(), at('b.ts', 1)), at('a.ts', 10))!
    const rings = withRing(new Map(), 'p1', r.ring)
    expect(ringOf(shiftSites(rings, 'p1', 'a.ts', [ins(1, 1, '\n')]), 'p1').forward[0]!.line).toBe(11)
  })

  it('★★ 整份换掉(磁盘重载)也算得出来:上头加两行、下头改一行', () => {
    const old = ['a', 'b', 'c', 'd', 'e', 'f']
    const now = ['x', 'y', 'a', 'b', 'c', 'd', 'E', 'f']
    const edits = editsBetween(old.join('\n'), now.join('\n'))
    const lineOf = (n: number): number => {
      const rings = pushJumpFor(new Map(), at('a.ts', n, { column: 1 }))
      return ringOf(shiftSites(rings, 'p1', 'a.ts', edits), 'p1').back[0]!.line!
    }
    // 每一行都落在自己那个字上;`e` 改成了 `E`,还是那一行。
    expect(old.map((_, i) => now[lineOf(i + 1) - 1])).toEqual(['a', 'b', 'c', 'd', 'E', 'f'])
    expect(editsBetween('a\nb', 'a\nb')).toEqual([])
  })
})

describe('describeSite', () => {
  const name = (r: string): string => ({ editor: '代码编辑器', chat: '对话记录' })[r] ?? r

  it('有文件就说文件和行', () => {
    expect(describeSite(at('src/a.ts', 12), name)).toBe('src/a.ts:12')
    expect(describeSite(at('src/a.ts'), name)).toBe('src/a.ts')
  })

  it('文档位置说到节(行号优先 —— 有行号的是代码,不会同时有锚点)', () => {
    expect(describeSite(at('DESIGN.md', undefined, { anchor: '11-实施顺序' }), name)).toBe(
      'DESIGN.md#11-实施顺序'
    )
    expect(describeSite(at('a.ts', 12, { anchor: 'x' }), name)).toBe('a.ts:12')
  })

  it('没文件就说区域名', () => {
    expect(describeSite({ region: 'chat', projectId: 'p' }, name)).toBe('对话记录')
  })
})
