// @vitest-environment jsdom
//
// 简报「常驻」那一档 —— 只钉**错了不会报错、只会让人烦**的那几件事:钉不钉、什么时候算钉住、
// 刷新之后还认不认那个状态。观感(收紧后到底矮了多少、下面的内容有没有跳)靠
// `e2e/phone-brief-pin-probe.mjs` 在真页面上量,jsdom 里没有布局,量不了。
//
// 为什么用 jsdom 而不是抽个纯函数:这几条的判据全在 DOM 上(有没有那层 .pin、class 挂没挂、
// 重画之后还在不在),抽成纯函数就把"真的画出来了吗"这一半漏掉了 —— 而那一半正是踩过的坑
// (秘书屏漏画整类节点那次就是白名单写错、静默漏掉)。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { ButlerView } from './butler-view'
import type { Conn } from './net'

interface FakeEntry {
  isIntersecting: boolean
  rootBounds: { height: number } | null
}
let fire: ((es: FakeEntry[]) => void) | null = null

class FakeIO {
  constructor(cb: (es: FakeEntry[]) => void) {
    fire = cb
  }
  observe(): void {}
  disconnect(): void {}
}

interface Brief {
  greeting?: string
  items?: Array<{ text: string; meta?: string }>
}

/** `butler.history` 要回什么;给 null 就是"这个 op 报错"(读不到历史那条路)。 */
type Hist = { lines: unknown[]; seq: number; busy?: boolean } | null

function mount(brief: Brief, hist: Hist = { lines: [], seq: 0 }): { view: ButlerView; host: HTMLElement; asked: string[] } {
  document.body.innerHTML = '<div class="pane"><div id="butlerBody"></div></div>'
  const host = document.getElementById('butlerBody') as HTMLElement
  // 发出去过哪些 op —— 「停一下」那几条要的就是这个(按钮画对了但一条 op 都没发,
  // 在屏幕上和"停下来了"长得一模一样)。
  const asked: string[] = []
  const conn = {
    ask: (op: string) => {
      asked.push(op)
      if (op === 'butler.history') return hist === null ? Promise.reject(new Error('读不到')) : Promise.resolve(hist)
      return Promise.resolve(op === 'butler.briefing' ? brief : op === 'butler.attention' ? [] : {})
    }
  } as unknown as Conn
  return { view: new ButlerView(host, () => conn), host, asked }
}

/**
 * 对话那一块此刻画了哪几行(只取文字,够判顺序和有没有重复)。
 *
 * ⚠️ 选的是**直接子节点**,不是 `.msg` —— 「我说的」是 `.msg--me` 气泡,她说的/工具卡/状态
 * 全是 `.tl--*` 时间线节点(见 chat-view 的 msgHtml)。只按 `.msg` 数会把她说的话整类漏掉,
 * 而那正是这几条用例要看的东西。
 */
const chatTexts = (): string[] =>
  Array.from(document.querySelectorAll('#butlerchat > div')).map((e) => (e.textContent ?? '').trim())

/** 滑下去 / 滑回顶部。`h` = 那一屏可见的高(0 = 这一屏被切走了,`display:none`)。 */
const scroll = (past: boolean, h = 600): void => fire?.([{ isIntersecting: !past, rootBounds: { height: h } }])
const pin = (): HTMLElement | null => document.querySelector('.pin')

beforeEach(() => {
  fire = null
  vi.stubGlobal('IntersectionObserver', FakeIO)
})

describe('简报钉在顶上', () => {
  it('有条目 ⇒ 包进 .pin,而且哨兵在它前面(判据不能是 pin 自己)', async () => {
    const { view, host } = mount({ greeting: '下午好', items: [{ text: '有 3 件事逾期了' }] })
    await view.refresh()
    const p = pin()
    expect(p).not.toBeNull()
    expect(p?.previousElementSibling?.className).toBe('pin__probe')
    // 计数进节头 —— 收紧之后问候那句没了,得有个东西说明"这儿有几条"
    expect(host.querySelector('.pin__n')?.textContent).toContain('1 条')
  })

  // ★ 只剩一句问候时**不钉**:那句是品牌痕迹不是信息,钉着等于长期少一行会话;
  //   顺带兜住紧凑态的退化情形(紧凑态藏的正是问候 ⇒ 会钉出一张空卡)。
  it('只有问候、没有条目 ⇒ 不钉,照旧跟着滚', async () => {
    const { view, host } = mount({ greeting: '下午好,今天没什么事' })
    await view.refresh()
    expect(pin()).toBeNull()
    expect(host.querySelector('.brief')?.textContent).toContain('下午好')
  })

  it('简报整份是空的 ⇒ 整节不渲染', async () => {
    const { view, host } = mount({})
    await view.refresh()
    expect(host.querySelector('.brief')).toBeNull()
    expect(pin()).toBeNull()
  })

  it('哨兵滑出屏 ⇒ 收紧;滑回顶部 ⇒ 恢复完整', async () => {
    const { view } = mount({ greeting: '下午好', items: [{ text: '有 3 件事逾期了' }] })
    await view.refresh()
    expect(pin()?.classList.contains('is-stuck')).toBe(false)
    scroll(true)
    expect(pin()?.classList.contains('is-stuck')).toBe(true)
    scroll(false)
    expect(pin()?.classList.contains('is-stuck')).toBe(false)
  })

  // ★ 这一屏被切走时 root 的高是 0,IntersectionObserver 会报"没相交" —— 那不是"钉住了"。
  //   不挡住的话:切去待办再切回来,简报以紧凑态开场(问候莫名不见了),而且**没有任何报错**。
  it('那一屏被切走(root 高 0)⇒ 不该判成钉住', async () => {
    const { view } = mount({ greeting: '下午好', items: [{ text: '有 3 件事逾期了' }] })
    await view.refresh()
    scroll(true, 0)
    expect(pin()?.classList.contains('is-stuck')).toBe(false)
    fire?.([{ isIntersecting: false, rootBounds: null }])
    expect(pin()?.classList.contains('is-stuck')).toBe(false)
  })

  it('钉住时点一下展开、再点收回;没钉住时点了什么都不该发生', async () => {
    const { view } = mount({ greeting: '下午好', items: [{ text: '有 3 件事逾期了' }] })
    await view.refresh()
    pin()?.click()
    expect(pin()?.classList.contains('is-open')).toBe(false)
    scroll(true)
    pin()?.click()
    expect(pin()?.classList.contains('is-open')).toBe(true)
    pin()?.click()
    expect(pin()?.classList.contains('is-open')).toBe(false)
  })

  it('滑回顶部会把手动展开那一下作废(下次滑下去照样先收紧)', async () => {
    const { view } = mount({ greeting: '下午好', items: [{ text: '有 3 件事逾期了' }] })
    await view.refresh()
    scroll(true)
    pin()?.click()
    scroll(false)
    scroll(true)
    expect(pin()?.classList.contains('is-open')).toBe(false)
  })

  // ★ 秘书屏每来一条 butler:event 就整屏重画。状态不跨重画保留的话,她一边办事、你一边
  //   在下面看时间线时,简报会**反复闪回完整态**(闪一下再被观察器收紧)。
  it('重画之后钉住/展开这两档还在', async () => {
    const { view } = mount({ greeting: '下午好', items: [{ text: '有 3 件事逾期了' }] })
    await view.refresh()
    scroll(true)
    pin()?.click()
    await view.refresh()
    expect(pin()?.classList.contains('is-stuck')).toBe(true)
    expect(pin()?.classList.contains('is-open')).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 历史打底 + 接缝(2026-08-06 用户实测:"PWA 模式下秘书历史消息看不到")
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一屏此前只靠广播往里加行,所以永远是"从你打开它那一刻开始"。PWA 下必现空白:游标存在
// sessionStorage 里,从主屏图标启动是一个新的 browsing context,游标读到 0,而服务端对
// `hello{since:0}` 是**显式不补**的。现在由 `butler.history` 打底。
//
// 接缝那几条是这里的重点:`pushEvent` **不幂等**,历史和实时重叠一条就多画一行/多一张卡,
// 而那种错在界面上不报错 —— 只是同一句话出现两遍。

describe('历史打底', () => {
  it('历史里的行画出来了(在这之前这一屏永远空着)', async () => {
    const { view } = mount(
      {},
      {
        lines: [
          { who: 'me', text: '今天有什么' },
          { who: 'her', text: '今天有三件事' }
        ],
        seq: 13
      }
    )
    await view.refresh()
    await view.hydrate()
    expect(chatTexts()).toEqual(['今天有什么', '今天有三件事'])
  })

  it('序号不比历史大的实时事件丢掉 —— 不然同一句话画两遍', async () => {
    const { view } = mount({}, { lines: [{ who: 'her', text: '今天有三件事' }], seq: 13 })
    await view.refresh()
    await view.hydrate()
    // 补齐重放了同一段(序号 11~13 都 <= 13)⇒ 一条都不该再折进去。
    view.onEvent({ kind: 'assistant-text', text: '今天有三件事' }, 13)
    view.onEvent({ kind: 'assistant-delta', text: '今天' }, 11)
    expect(chatTexts()).toEqual(['今天有三件事'])
    // 比历史新的那条照常进来。
    view.onEvent({ kind: 'assistant-text', text: '还有一件刚加的' }, 14)
    expect(chatTexts()).toEqual(['今天有三件事', '还有一件刚加的'])
  })

  it('打底期间收到的实时事件不会丢,而且不会重', async () => {
    // ⚠️ 装在对象里而不是裸 `let`:裸变量的话 tsc 会把它在 `hydrate()` 之后仍然narrow成 `null`
    //    (它看不出 Promise 的执行体是同步跑的),于是 `release?.()` 报 "Type 'never' has no
    //    call signatures"。属性的 narrow 会在中间那次函数调用之后失效,正好是这里要的。
    const held: { ok: ((v: unknown) => void) | null } = { ok: null }
    document.body.innerHTML = '<div class="pane"><div id="butlerBody"></div></div>'
    const host = document.getElementById('butlerBody') as HTMLElement
    const conn = {
      ask: (op: string) => {
        // 历史这一发**挂住**,模拟"拉历史的那次往返里她正在说话"。
        if (op === 'butler.history')
          return new Promise((ok) => {
            held.ok = ok
          })
        return Promise.resolve(op === 'butler.attention' ? [] : {})
      }
    } as unknown as Conn
    const view = new ButlerView(host, () => conn)
    await view.refresh()

    const done = view.hydrate()
    // 往返途中来了两条:一条已经在历史里(seq 13),一条比历史新(seq 20)。
    view.onEvent({ kind: 'assistant-text', text: '今天有三件事' }, 13)
    view.onEvent({ kind: 'assistant-text', text: '刚又来一件' }, 20)
    held.ok?.({ lines: [{ who: 'her', text: '今天有三件事' }], seq: 13 })
    await done

    // ★ 两件事同时要成立:那条**新的没丢**(它只存在于广播里,历史里没有),
    //   那条**旧的没重**(历史里已经有了)。少任何一半都是真 bug:
    //   丢了 = 那几秒她说的话凭空消失;重了 = 同一句话两遍。
    expect(chatTexts()).toEqual(['今天有三件事', '刚又来一件'])
  })

  it('历史读不到 ⇒ 不动屏幕上已有的行(拿一句错误盖掉真内容更糟)', async () => {
    const { view } = mount({}, null)
    await view.refresh()
    view.onEvent({ kind: 'assistant-text', text: '广播来的这句是真的' }, 5)
    await view.hydrate()
    expect(chatTexts()).toEqual(['广播来的这句是真的'])
    // 没写 histSeq ⇒ 之后的实时事件照常进(而不是被一道错的门全吃掉)。
    view.onEvent({ kind: 'assistant-text', text: '后面这句也得进来' }, 6)
    expect(chatTexts()).toEqual(['广播来的这句是真的', '后面这句也得进来'])
  })

  it('打底把「她在不在办事」一起灌上 —— busy 是边沿,手机是中途入场', async () => {
    const { view } = mount({}, { lines: [{ who: 'her', text: '在办了' }], seq: 3, busy: true })
    await view.refresh()
    await view.hydrate()
    // ★ 只听边沿的话,一段已经跑了五分钟的对话在手机上永远显示成闲着(值班条那版就是这么栽的)。
    expect(chatTexts()).toContain('正在办…')
  })

  it('乐观队列在打底时清空 —— 不然它会吃掉之后一句同样的话', async () => {
    const { view } = mount({}, { lines: [{ who: 'me', text: '再说一遍' }], seq: 9 })
    await view.refresh()
    // 手机上说了一句 → 乐观上屏 + 进待定队列。它的回声(seq 9)已经被历史带回来了。
    await view.say('再说一遍')
    await view.hydrate()
    expect(chatTexts()).toEqual(['再说一遍'])
    // 又说了同样一句。★ 队列没清的话,这一句的回声会被上一条待定项吃掉 —— 那条待定项
    //   等的回声序号 <= 9、早被接缝那道门丢掉了,它永远等不到自己的回声。
    view.onEvent({ kind: 'user', text: '再说一遍' }, 10)
    expect(chatTexts()).toEqual(['再说一遍', '再说一遍'])
  })

  // ── 同一条**实时**事件到两遍(2026-09-02)────────────────────────────────────
  //
  // 上面那几条挡的是"历史 vs 实时"这一种重叠。这一条挡的是另一种:**同一条实时事件被投递
  // 两次**,而它真发生过 —— `net.ts` 漏出了第二条 socket(排着的那次重连没被取消 / 握手中
  // 回前台),而服务端按 deviceId 把广播发给该设备**全部活着的** socket,于是一个页面收两份。
  // 主对话那半边的表现是两条紫气泡 + 两句「已停止。」(用户 2026-09-02 截图),秘书这半边
  // 暴露面一模一样。根因那条闸在 net.test.ts 的「一个页面只许一条 socket」,这儿是第二道门。
  it('★★ 同一个 seq 到两遍(一个页面两条 socket)⇒ 只折一次', async () => {
    const { view } = mount({}, { lines: [], seq: 9 })
    await view.refresh()
    await view.hydrate()
    view.onEvent({ kind: 'assistant-text', text: '飞书那边挑出三条' }, 10)
    view.onEvent({ kind: 'assistant-text', text: '飞书那边挑出三条' }, 10)
    expect(chatTexts()).toEqual(['飞书那边挑出三条'])
    // ⚠️ 她这一句是**手机上发出去的**:`pendingMine` 只吃掉第一份回声,第二份照样画成气泡 ——
    //    也就是说秘书这半边连"乐观上屏"那道门都拦不住重复投递。
    await view.say('那三条先放着')
    view.onEvent({ kind: 'user', text: '那三条先放着' }, 11)
    view.onEvent({ kind: 'user', text: '那三条先放着' }, 11)
    expect(chatTexts()).toEqual(['飞书那边挑出三条', '那三条先放着'])
  })

  // ★ 接缝必须算上**重放过的那几条**,不是只写历史那个数。漏了的话:打底那一趟里到的事件
  //   (序号 > 历史)被重放上屏,可接缝还停在历史那儿 —— 第二条 socket 送来的同一条照样过门。
  it('★ 重放上去的那几条也算进接缝', async () => {
    const held: { ok: ((v: unknown) => void) | null } = { ok: null }
    document.body.innerHTML = '<div class="pane"><div id="butlerBody"></div></div>'
    const host = document.getElementById('butlerBody') as HTMLElement
    const conn = {
      ask: (op: string) => {
        if (op === 'butler.history')
          return new Promise((ok) => {
            held.ok = ok
          })
        return Promise.resolve(op === 'butler.attention' ? [] : {})
      }
    } as unknown as Conn
    const view = new ButlerView(host, () => conn)
    await view.refresh()

    const done = view.hydrate()
    view.onEvent({ kind: 'assistant-text', text: '打底路上说的' }, 20)
    held.ok?.({ lines: [], seq: 13 })
    await done
    expect(chatTexts()).toEqual(['打底路上说的'])

    // 同一条又来一遍(接缝只写 13 的话,20 照样过门 ⇒ 两行)。
    view.onEvent({ kind: 'assistant-text', text: '打底路上说的' }, 20)
    expect(chatTexts()).toEqual(['打底路上说的'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 「停一下」(2026-08-09 接上 `butler.interrupt`)
// ─────────────────────────────────────────────────────────────────────────────
//
// 接之前:主对话有这颗按钮、桌面抽屉有这颗按钮,只有手机上的秘书跑偏了只能干看着
// (它是 40 条远程 op 里唯一一条手机端没接的)。
//
// ★ 这一组里最要紧的是**"重画时那个节点不重建"**那条,别把它当成实现细节删掉:
//   `paintChat` 是流式每个 token 都调的,按钮跟着一起重建的话,手指按下到抬起之间节点
//   就已经被换掉了 —— `click` 要求按下和抬起落在同一个元素上,于是「点了没反应」。
//   而想停她的时候恰恰是她飞速输出的时候,也就是重画最密的时候。
//   那种失效**不报错、jsdom 里也不会自己暴露**,只有这条用例守得住。

describe('停一下', () => {
  const stopBtn = (): HTMLElement | null => document.querySelector('[data-stop]')

  it('她在办事 ⇒ 有按钮;办完 ⇒ 按钮收掉', async () => {
    const { view } = mount({})
    await view.refresh()
    expect(stopBtn()).toBeNull()
    view.onEvent({ kind: 'busy', busy: true }, 1)
    expect(stopBtn()).not.toBeNull()
    view.onEvent({ kind: 'busy', busy: false }, 2)
    expect(stopBtn()).toBeNull()
  })

  it('点下去真的发 butler.interrupt', async () => {
    const { view, asked } = mount({})
    await view.refresh()
    view.onEvent({ kind: 'busy', busy: true }, 1)
    asked.length = 0
    stopBtn()?.click()
    expect(asked).toEqual(['butler.interrupt'])
  })

  // ★★ 见上面那段。判据是**节点同一性**(`toBe`),不是"还在不在" —— 重建出来的新节点
  //     照样"还在",而那正是坏掉的那种情况。
  it('她一边输出一边重画,按钮节点不许重建(否则按下就点不中)', async () => {
    const { view } = mount({})
    await view.refresh()
    view.onEvent({ kind: 'busy', busy: true }, 1)
    const before = stopBtn()
    expect(before).not.toBeNull()
    // 流式来了三个 token —— 每一个都会走一次 paintChat。
    view.onEvent({ kind: 'assistant-delta', text: '正' }, 2)
    view.onEvent({ kind: 'assistant-delta', text: '在' }, 3)
    view.onEvent({ kind: 'assistant-delta', text: '查' }, 4)
    expect(stopBtn()).toBe(before)
    // 而且那一下还得真的能按 —— 监听器是跟着节点走的,节点没换就该还在。
    expect(stopBtn()?.isConnected).toBe(true)
  })

  it('整屏重画(refresh)之后,正在办事的话按钮还在', async () => {
    const { view, asked } = mount({})
    await view.refresh()
    view.onEvent({ kind: 'busy', busy: true }, 1)
    await view.refresh()
    expect(stopBtn()).not.toBeNull()
    // 重画之后那颗还是**能按的**(监听器要跟着新节点重新挂上,不然它只是个装饰)。
    asked.length = 0
    stopBtn()?.click()
    expect(asked).toEqual(['butler.interrupt'])
  })

  // 打底那条路也要有:PWA 从主屏图标进来是新的 browsing context,`busy` 是边沿事件 ——
  // 一段已经跑了五分钟的秘书对话,只能靠 history 的 busy 才知道它在跑(同上面那条 `chatTexts`
  // 用例守的「正在办…」,但按钮是另一条代码路径,漏一处就是"看得见在办、停不下来")。
  it('打底带回 busy ⇒ 按钮也跟着出来', async () => {
    const { view } = mount({}, { lines: [{ who: 'her', text: '在办了' }], seq: 3, busy: true })
    await view.refresh()
    await view.hydrate()
    expect(stopBtn()).not.toBeNull()
  })
})
