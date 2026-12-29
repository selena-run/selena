// 「点开这条推送落到哪张卡」那根字符串的两头。
//
// 这个文件存在的理由很具体:格式写歪了的表现是**点开通知 app 起来了、然后什么都不发生** ——
// 没有报错、没有日志,而且分开看电脑那半边和手机那半边都对。所以这里钉的不是"某个正则能跑",
// 而是**两头真的能对上**(下面那条 round-trip),以及几个真会遇到的脏输入不会把页面搞白。

import { describe, it, expect } from 'vitest'
import { BUTLER_RUN_ID } from './butler'
import { cardLink, cardTarget, eventAckLink, eventAckTarget } from './card-link'

describe('cardLink → cardTarget', () => {
  // ★★ 这一条是本文件的主断言:写的和读的是同一个约定。分开测两个正则,可以两个都"对"
  //    而彼此对不上。
  //    ⚠️ `BUTLER_RUN_ID` 用的是**真常量**而不是抄一份字面量:手机端会拿它和去处比对
  //    (main.ts 的 gotoCard),它哪天改成带特殊字符的东西,这条会当场告诉你。
  it('走一圈回来还是原来那个 id', () => {
    for (const id of ['tab-3', 'tab-0', 'local:tab-12', BUTLER_RUN_ID]) {
      expect(cardTarget(cardLink(id))).toBe(id)
    }
  })

  it('回的是相对地址 —— 写死 `/` 就把 app 钉在根目录上了(vite 的 base 是 `./`)', () => {
    expect(cardLink('tab-3').startsWith('./#')).toBe(true)
  })

  // ★ `p=` 已经被一次性配对码占了(net.ts 的 takePairingCode)。撞上的后果是扫码进来那条路
  //   和点通知进来那条路互相吃掉对方的参数 —— 而两条路都只在真机上走。
  it('用的键不是 `p=`(那个是配对码的)', () => {
    expect(cardLink('tab-3')).toBe('./#card=tab-3')
    // 反过来也要成立:一个配对码的 hash 里读不出卡片去处。
    expect(cardTarget('#p=7KQ2MXAB')).toBeNull()
  })
})

describe('cardLink', () => {
  it('没有 id ⇒ 只打开 app,不带去处', () => {
    expect(cardLink('')).toBe('./')
    expect(cardLink('   ')).toBe('./')
  })

  // ★ 不转义的话 `#`/`&`/`=` 会把这一段 fragment 从中间劈开,读回来只剩前半截 —— 而
  //   那半截仍是个"看起来合法"的 id,于是 chat.open 拿着它去开一段不存在的对话。
  it('id 里的分隔符要转义', () => {
    expect(cardLink('a b&c=d#e')).toBe('./#card=a%20b%26c%3Dd%23e')
    expect(cardTarget(cardLink('a b&c=d#e'))).toBe('a b&c=d#e')
  })
})

describe('cardTarget', () => {
  it('光给一段 hash 也认(冷启动读的就是 location.hash)', () => {
    expect(cardTarget('#card=tab-3')).toBe('tab-3')
  })

  it('整个 URL 也认(SW 递进来的是完整地址)', () => {
    expect(cardTarget('https://10.144.8.222:7317/#card=tab-3')).toBe('tab-3')
  })

  // ★ `#dbg` 是真机读数那块的开关(main.ts),人确实会两个一起带。
  it('前后有别的参数也认', () => {
    expect(cardTarget('#dbg&card=tab-3')).toBe('tab-3')
    expect(cardTarget('#card=tab-3&dbg')).toBe('tab-3')
  })

  it('没有就是没有', () => {
    expect(cardTarget('./')).toBeNull()
    expect(cardTarget('')).toBeNull()
    expect(cardTarget('#card=')).toBeNull()
    expect(cardTarget('#cardx=tab-3')).toBeNull()
    // `card=` 只认 fragment 里的 —— query 里那个不算(不然一个普通链接就能把人弹进某段对话)。
    expect(cardTarget('./?card=tab-3')).toBeNull()
  })

  // ★★ 坏掉的 `%` 序列会让 decodeURIComponent **抛**。而这条路上的输入来自一条通知的 data
  //    (存了一段时间、可能是旧版本写的)—— 抛出去就是点一下通知整页白掉。
  it('转义坏了 ⇒ 回 null,不抛', () => {
    expect(() => cardTarget('#card=%E0%A4%A')).not.toThrow()
    expect(cardTarget('#card=%E0%A4%A')).toBeNull()
  })

  it('只有空白 ⇒ 当没有(空 id 打不开任何东西)', () => {
    expect(cardTarget('#card=%20%20')).toBeNull()
  })
})

// ── 同一根字符串上的第二件事:`ack=`(「点开这条推送 = 我回应了这件事」)────────────
//
// 失效方式和 `card=` 一模一样(点开推送 app 起来了、然后什么都不发生,两边看代码都对),
// 所以守法也一样:钉 round-trip、钉脏输入不白屏,再加一条**两个键互不干扰**。

describe('eventAckLink → eventAckTarget', () => {
  it('★ 走一圈回来还是原来那个 key —— 而且真 key 的形状(带冒号)要过得去', () => {
    for (const k of ['notice:7', 'alarm:cpu-high', 'chat:tab-3:turn:1737000000000', 'mcp:ops-mcp']) {
      expect(eventAckTarget(eventAckLink(k))).toBe(k)
    }
  })

  it('回的是相对地址(同 cardLink,理由见那儿)', () => {
    expect(eventAckLink('notice:7')).toBe('./#ack=notice%3A7')
  })

  it('没有 key ⇒ 只打开 app —— 不假装能 ack 一件没有名字的事', () => {
    expect(eventAckLink('')).toBe('./')
    expect(eventAckLink('   ')).toBe('./')
  })
})

describe('ack= 和 card= 井水不犯河水', () => {
  // ★★ 这两个参数**会**同时出现(推送既要落到卡上、又要 ack),而且是在真机上才走的路。
  //    两个正则里任一个写宽了(比如 `ack=` 那个用 `[#&]?`),就会互相吃掉对方的值。
  it('同时带两个 ⇒ 各读各的', () => {
    const url = `${eventAckLink('notice:7')}&card=tab-3`
    expect(eventAckTarget(url)).toBe('notice:7')
    expect(cardTarget(url)).toBe('tab-3')
  })

  it('只带一个 ⇒ 另一个读不出来,不会拿错', () => {
    expect(cardTarget(eventAckLink('notice:7'))).toBeNull()
    expect(eventAckTarget(cardLink('tab-3'))).toBeNull()
  })

  it('没有就是没有(含 query 里那个不算 —— 一个普通链接不该能替人 ack 掉一件事)', () => {
    expect(eventAckTarget('./')).toBeNull()
    expect(eventAckTarget('#ack=')).toBeNull()
    expect(eventAckTarget('#ackx=notice:7')).toBeNull()
    expect(eventAckTarget('./?ack=notice:7')).toBeNull()
    expect(eventAckTarget('#ack=%20%20')).toBeNull()
  })

  it('转义坏了 ⇒ 回 null,不抛(输入来自一条可能是旧版本写的推送 data)', () => {
    expect(() => eventAckTarget('#ack=%E0%A4%A')).not.toThrow()
    expect(eventAckTarget('#ack=%E0%A4%A')).toBeNull()
  })
})
