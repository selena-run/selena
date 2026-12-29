import { describe, expect, it } from 'vitest'
import {
  CHAT_ROW_GAP,
  chatPrefixPx,
  chatRowHeight,
  chatScrollToIndex,
  chatSpacerPx,
  chatWindow,
  chatWindowNeedsUpdate,
  createChatHeights,
  flattenChatRows,
  promptFrom,
  sectionAtOffset,
  sameChatWindow,
  sectionRowStarts,
  setChatRowHeight,
  sliceChatWindow,
  totalChatRows,
  type ChatSection
} from './chat-rows'
import type { ChatItem, UserChatItem } from './chat-types'

// 阶段 1(设计文档)只有这个文件是要单测的部分——
// 纯算术,合成数据,不碰 ChatTimeline/DOM。判据同 virtual-rows.test.ts 那条注释:错了不会抛,
// 只会"窗口算少了""滚动条长度不对""跑到底最后一行被垫片盖掉半截",全是玄学味的"差一个 1"。

const user = (id: number, text = `问题 ${id}`): UserChatItem => ({ id, kind: 'user', text })
const asst = (id: number, text = `回答 ${id}`): ChatItem => ({ id, kind: 'assistant', text })

/** n 个 section,每个 section 一条提问头 + `bodyPer` 条回答行。 */
function sections(n: number, bodyPer: number, startId = 1): ChatSection[] {
  let id = startId
  return Array.from({ length: n }, () => {
    const u = user(id++)
    const body = Array.from({ length: bodyPer }, () => asst(id++))
    return { key: `u${u.id}`, user: u, body }
  })
}

describe('flattenChatRows / totalChatRows', () => {
  it('每个 section 展开成"提问头一行 + body 各一行"', () => {
    const secs = sections(2, 3)
    const rows = flattenChatRows(secs)
    expect(rows).toHaveLength(2 * (1 + 3))
    expect(rows[0]).toEqual({ id: (secs[0].user as UserChatItem).id, sectionIndex: 0, isUser: true })
    expect(rows[1].sectionIndex).toBe(0)
    expect(rows[1].isUser).toBe(false)
    expect(rows[4].sectionIndex).toBe(1)
    expect(rows[4].isUser).toBe(true)
  })

  it('没有提问头的 lead section(纯 body,groupSections 的 cur.user 可能是 null)', () => {
    const secs: ChatSection[] = [{ key: 'lead', user: null, body: [asst(1), asst(2)] }]
    const rows = flattenChatRows(secs)
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => !r.isUser)).toBe(true)
  })

  it('★ 单个 section 塞几千行——阶段 0 摸底的真实分布,行数不能被压缩掉', () => {
    const secs = sections(1, 4000)
    expect(totalChatRows(secs)).toBe(4001)
    expect(flattenChatRows(secs)).toHaveLength(4001)
  })

  it('totalChatRows 与 flattenChatRows 长度一致(阈值判据用前者,不用跑一遍展开)', () => {
    const secs = sections(35, 118)
    expect(totalChatRows(secs)).toBe(flattenChatRows(secs).length)
  })

  it('空会话', () => {
    expect(totalChatRows([])).toBe(0)
    expect(flattenChatRows([])).toEqual([])
  })
})

describe('高度表(ChatRowHeights)', () => {
  it('没测过的行用 estimate 顶替', () => {
    const h = createChatHeights(50)
    expect(chatRowHeight(h, 1)).toBe(50)
  })

  it('setChatRowHeight 记进 known,不改 estimate', () => {
    const h0 = createChatHeights(50)
    const h1 = setChatRowHeight(h0, 1, 120)
    expect(chatRowHeight(h1, 1)).toBe(120)
    expect(chatRowHeight(h1, 2)).toBe(50) // 没测过的仍是 estimate
  })

  it('★ 值没变就原样返回旧引用——ResizeObserver 反复报告同一个高度时不该产生新对象', () => {
    const h0 = createChatHeights(50)
    const h1 = setChatRowHeight(h0, 1, 120)
    const h2 = setChatRowHeight(h1, 1, 120)
    expect(h2).toBe(h1)
  })

  it('值真的变了才产生新对象,且不改原对象(不可变)', () => {
    const h0 = createChatHeights(50)
    const h1 = setChatRowHeight(h0, 1, 120)
    expect(h1).not.toBe(h0)
    expect(chatRowHeight(h0, 1)).toBe(50)
  })
})

describe('chatPrefixPx —— 含行间距(CHAT_ROW_GAP)', () => {
  it('全是估计值:每一行的尾缝记在它自己头上,最后一行没有尾缝', () => {
    const secs = sections(3, 0) // 3 行(3 个提问头,body 空)
    const rows = flattenChatRows(secs)
    const h = createChatHeights(40)
    const G = CHAT_ROW_GAP
    expect(chatPrefixPx(rows, h)).toEqual([0, 40 + G, 2 * (40 + G), 3 * 40 + 2 * G])
  })

  it('混合已测/未测高度,缝隙一样要记', () => {
    const secs = sections(1, 2) // 提问头 + 2 条 body,共 3 行
    const rows = flattenChatRows(secs)
    let h = createChatHeights(30)
    h = setChatRowHeight(h, rows[1].id, 200) // 第一条回答量出来是 200(比如一张长图)
    const pre = chatPrefixPx(rows, h)
    const G = CHAT_ROW_GAP
    expect(pre).toEqual([0, 30 + G, 30 + G + 200 + G, 30 + G + 200 + G + 30])
  })

  it('空表:前缀和只有一个 0', () => {
    expect(chatPrefixPx([], createChatHeights())).toEqual([0])
  })

  it('单行:没有任何缝隙可记', () => {
    const secs = sections(1, 0)
    const rows = flattenChatRows(secs)
    expect(chatPrefixPx(rows, createChatHeights(40))).toEqual([0, 40])
  })
})

describe('chatWindow(复用 virtual-rows 的二分,rowH=1 吃像素前缀和——数学正确性已经被 virtual-rows.test.ts 钉过,这里只验证 rowH=1 这条穿线本身没打错)', () => {
  it('滚动到中间,窗口只含视口 + overscan 那几行,总高度对得上', () => {
    const pre = Array.from({ length: 11 }, (_, i) => i * 10) // 10 行,每行 10px:[0,10,...,100]
    const w = chatWindow(pre, 25, 30, 1)
    // 25px 落在第 2 行([20,30)),视口下沿 55px 落在第 5 行([50,60)),to=5+1+overscan(1)=7
    expect(w.from).toBe(1) // max(0, 2-1)
    expect(w.to).toBe(7)
    expect(w.total).toBe(100)
    expect(w.padTop).toBe(10)
    expect(w.padBottom).toBe(30)
  })

  it('keep 撑住窗口——光标所在行哪怕在视口外也必须挂上', () => {
    const pre = Array.from({ length: 201 }, (_, i) => i * 20) // 200 行,每行 20px
    const w = chatWindow(pre, 0, 200, 2, /* keep */ 150)
    expect(w.from).toBeLessThanOrEqual(150)
    expect(w.to).toBeGreaterThan(150)
  })
})

describe('chatWindowNeedsUpdate / sameChatWindow(P7:窗口没变的滚动帧不重渲)', () => {
  const pre = Array.from({ length: 101 }, (_, i) => i * 20) // 100 行,每行 20px
  const H = 200

  it('同一批行里的小幅滚动 ⇒ 窗口不变,不用重渲', () => {
    const cur = chatWindow(pre, 400, H)
    expect(chatWindowNeedsUpdate(pre, cur, 405, H)).toBe(false)
    expect(chatWindowNeedsUpdate(pre, cur, 419, H)).toBe(false)
  })

  it('滚过一行的边界 ⇒ 窗口变了,要重渲', () => {
    const cur = chatWindow(pre, 400, H)
    expect(chatWindowNeedsUpdate(pre, cur, 420, H)).toBe(true)
    expect(chatWindowNeedsUpdate(pre, cur, 399, H)).toBe(true)
  })

  it('视口高度变了、跨过行界 ⇒ 要重渲', () => {
    const cur = chatWindow(pre, 400, H)
    expect(chatWindowNeedsUpdate(pre, cur, 400, H + 40)).toBe(true)
  })

  it('还没算过窗口(cur/pre 为 null)⇒ 一律要', () => {
    expect(chatWindowNeedsUpdate(pre, null, 0, H)).toBe(true)
    expect(chatWindowNeedsUpdate(null, chatWindow(pre, 0, H), 0, H)).toBe(true)
  })

  it('同样的 from 但 to 不同 / 总高不同 ⇒ 不算同一个窗口', () => {
    const a = chatWindow(pre, 400, H)
    expect(sameChatWindow(a, { ...a })).toBe(true)
    expect(sameChatWindow(a, { ...a, to: a.to + 1 })).toBe(false)
    expect(sameChatWindow(a, { ...a, padBottom: a.padBottom - 20 })).toBe(false)
    expect(sameChatWindow(a, { ...a, total: a.total + 20 })).toBe(false)
  })

  it('内容长高了(pre 换了)、窗口行号没变但垫片变了 ⇒ 要重渲', () => {
    const cur = chatWindow(pre, 400, H)
    const grown = [...pre, pre[pre.length - 1] + 20]
    expect(chatWindowNeedsUpdate(grown, cur, 400, H)).toBe(true)
  })
})

describe('chatScrollToIndex', () => {
  it('目标已经在视口内——不用动,返回 null', () => {
    const pre = Array.from({ length: 51 }, (_, i) => i * 20)
    expect(chatScrollToIndex(pre, 0, 200, 5)).toBeNull()
  })

  it('目标在视口下方——滚到刚好露出来(带 margin)', () => {
    const pre = Array.from({ length: 101 }, (_, i) => i * 20)
    const next = chatScrollToIndex(pre, 0, 200, 50, 3)
    expect(next).not.toBeNull()
    expect(next ?? 0).toBeGreaterThan(0)
  })
})

describe('chatSpacerPx —— 垫片高度要扣掉 CSS gap 自动补的那一条(否则重复算)', () => {
  // 3 行,高度 [10, 20, 30],GAP 用模块常量(不是拍的数字)。
  const heightsFor = (): number[] => [10, 20, 30]
  const buildPre = (): number[] => {
    const [a, b, c] = heightsFor()
    const G = CHAT_ROW_GAP
    return [0, a + G, a + G + b + G, a + G + b + G + c]
  }

  it('★ 上垫片要扣一个 GAP:它挡的是被跳过前缀,CSS 会在垫片和第一条可见行之间自动补一条缝', () => {
    const pre = buildPre()
    const total = pre[3]
    // 窗口 = [1,3),跳过第 0 行(padTop = pre[1]),不跳后缀(padBottom = 0)
    const win = { padTop: pre[1], padBottom: total - pre[3] }
    const spacer = chatSpacerPx(win)
    expect(spacer.padTop).toBe(pre[1] - CHAT_ROW_GAP)
    expect(spacer.padBottom).toBe(0)
    // 端到端:垫片 + CSS 自动补的缝 + 渲染出来那两行(含它们之间的缝)必须等于总高度,
    // 不多不少——这条比单独断言某个数字更直接地证明"没有重复算、也没有漏算"。
    const rendered = spacer.padTop + CHAT_ROW_GAP + heightsFor()[1] + CHAT_ROW_GAP + heightsFor()[2]
    expect(rendered).toBe(total)
  })

  it('★ 下垫片不用扣:它挡的是被跳过后缀,padBottom 本来就不含"最后一条可见行→它"那条缝', () => {
    const pre = buildPre()
    const total = pre[3]
    // 窗口 = [0,2),不跳前缀,跳过第 2 行(padBottom = total - pre[2])
    const win = { padTop: pre[0], padBottom: total - pre[2] }
    const spacer = chatSpacerPx(win)
    expect(spacer.padTop).toBe(0) // 本来就是 0,不用扣(扣了会变负数)
    expect(spacer.padBottom).toBe(total - pre[2])
    const rendered = heightsFor()[0] + CHAT_ROW_GAP + heightsFor()[1] + CHAT_ROW_GAP + spacer.padBottom
    expect(rendered).toBe(total)
  })

  it('窗口覆盖全部行——两个垫片都是 0', () => {
    const spacer = chatSpacerPx({ padTop: 0, padBottom: 0 })
    expect(spacer).toEqual({ padTop: 0, padBottom: 0 })
  })
})

describe('sliceChatWindow —— 按 section 重新聚组(阶段 2 渲染要用的切片)', () => {
  it('窗口完整覆盖两个 section:各自带自己的提问头', () => {
    const secs = sections(2, 3) // 每个 section 4 行(1 头 + 3 body),共 8 行
    const groups = sliceChatWindow(secs, 0, 8)
    expect(groups).toHaveLength(2)
    expect(groups[0].user).toBe(secs[0].user)
    expect(groups[0].body).toEqual(secs[0].body)
    expect(groups[1].user).toBe(secs[1].user)
    expect(groups[1].body).toEqual(secs[1].body)
  })

  it('★ 窗口从某个 section 中段开始——提问头不在窗口内,这一组不带头(阶段 2 允许的降级)', () => {
    const secs = sections(2, 3)
    // 跳过 section0 的头 + 前 2 条 body(下标 0,1,2),从下标 3(section0 的最后一条 body)开始
    const groups = sliceChatWindow(secs, 3, 8)
    expect(groups[0].sectionIndex).toBe(0)
    expect(groups[0].user).toBeNull()
    expect(groups[0].body).toEqual(secs[0].body.slice(2)) // 只剩最后一条
    expect(groups[1].sectionIndex).toBe(1)
    expect(groups[1].user).toBe(secs[1].user)
  })

  it('窗口在 section 中间结束——只切出前半截 body,后半截不出现', () => {
    const secs = sections(2, 3)
    const groups = sliceChatWindow(secs, 0, 2) // 头 + 第 1 条 body
    expect(groups).toHaveLength(1)
    expect(groups[0].user).toBe(secs[0].user)
    expect(groups[0].body).toEqual(secs[0].body.slice(0, 1))
  })

  it('窗口只含一个 section 的提问头(body 全在窗口外)', () => {
    const secs = sections(2, 3)
    const groups = sliceChatWindow(secs, 0, 1)
    expect(groups).toHaveLength(1)
    expect(groups[0].user).toBe(secs[0].user)
    expect(groups[0].body).toEqual([])
  })

  it('窗口不覆盖任何行——空数组,不抛', () => {
    const secs = sections(2, 3)
    expect(sliceChatWindow(secs, 100, 100)).toEqual([])
  })

  it('lead section(user 为 null)一样能被切到,不当成"没有这个 section"', () => {
    const secs: ChatSection[] = [
      { key: 'lead', user: null, body: [asst(1), asst(2), asst(3)] },
      ...sections(1, 2, 10)
    ]
    const groups = sliceChatWindow(secs, 0, 2)
    expect(groups).toHaveLength(1)
    expect(groups[0].sectionIndex).toBe(0)
    expect(groups[0].user).toBeNull()
    expect(groups[0].body).toEqual(secs[0].body.slice(0, 2))
  })

  it('★ 覆盖阶段 0 摸底的真实形状:35 轮 × 118 行,窗口切片仍然收敛到合理大小', () => {
    const secs = sections(35, 118)
    const total = totalChatRows(secs)
    expect(total).toBe(35 * 119)
    // 只看中间一小段窗口,不该把整份历史都聚出来
    const groups = sliceChatWindow(secs, 2000, 2050)
    const rowsInGroups = groups.reduce((n, g) => n + (g.user ? 1 : 0) + g.body.length, 0)
    expect(rowsInGroups).toBe(50)
    expect(groups.length).toBeLessThanOrEqual(2) // 50 行落在同一个 section 里(每个 section 119 行)
  })
})

describe('promptFrom —— 从光标那一格数「上 / 下第 n 条提问」', () => {
  // 三轮,每轮一条提问 + 两条回答:id 1 | 2 3 / 4 | 5 6 / 7 | 8 9
  const secs = sections(3, 2)

  it('★★ 往回:站在回答里先回这一轮自己的提问,已经站在提问上才去上一轮', () => {
    expect(promptFrom(secs, 6, -1, 1)).toBe(1)
    expect(promptFrom(secs, 4, -1, 1)).toBe(0)
    expect(promptFrom(secs, 1, -1, 1), '第一条提问再往上没有了').toBeNull()
  })

  it('★★ 往前:下一轮的提问,站在哪都一样', () => {
    expect(promptFrom(secs, 1, 1, 1)).toBe(1)
    expect(promptFrom(secs, 3, 1, 1)).toBe(1)
    expect(promptFrom(secs, 8, 1, 1), '最后一轮后面没有提问了').toBeNull()
  })

  it('⌃U N:走 N 条;不够 N 条停在最远的那条', () => {
    expect(promptFrom(secs, 9, -1, 2)).toBe(1)
    expect(promptFrom(secs, 9, -1, 99)).toBe(0)
    expect(promptFrom(secs, 1, 1, 2)).toBe(2)
    expect(promptFrom(secs, 1, 1, 99)).toBe(2)
  })

  it('没有光标 / 光标那一格不在数据里(时间线末尾那张权限卡)⇒ 从末尾算起', () => {
    expect(promptFrom(secs, null, -1, 1)).toBe(2)
    expect(promptFrom(secs, 777, -1, 1)).toBe(2)
    expect(promptFrom(secs, null, 1, 1)).toBeNull()
  })

  it('没有提问的那一段(后台回报叫醒的)跳过去', () => {
    const mixed: ChatSection[] = [secs[0]!, { key: 'wake', user: null, body: [asst(20), asst(21)] }, secs[2]!]
    expect(promptFrom(mixed, 7, -1, 1)).toBe(0)
    expect(promptFrom(mixed, 21, -1, 1)).toBe(0)
    expect(promptFrom(mixed, 2, 1, 1)).toBe(2)
  })
})

describe('sectionRowStarts / sectionAtOffset(阶段 3:TurnHud 停靠线的偏移量模型)', () => {
  it('sectionRowStarts:每个 section 的起始下标 = 前面所有 section 的行数之和', () => {
    const secs = sections(3, 2) // 每个 section 1 + 2 = 3 行
    expect(sectionRowStarts(secs)).toEqual([0, 3, 6])
  })

  it('sectionRowStarts:lead section(user 为 null)照样占位,不跳过', () => {
    const secs: ChatSection[] = [
      { key: 'lead', user: null, body: [asst(1), asst(2)] }, // 2 行,没有提问头
      ...sections(2, 1, 10) // 每个 1+1=2 行
    ]
    expect(sectionRowStarts(secs)).toEqual([0, 2, 4])
  })

  it('sectionAtOffset:对着真实前缀和二分,结果和"逐行线性扫描找最后一个越线的 section"一致', () => {
    const secs = sections(20, 5) // 每个 section 1+5=6 行
    const rows = flattenChatRows(secs)
    const heights = createChatHeights(10) // 固定行高,含 gap 之后前缀和是可预测的等差数列
    const pre = chatPrefixPx(rows, heights)
    const starts = sectionRowStarts(secs)
    // 用一份和 App.tsx 里旧算法同构、但独立实现的线性扫描当对照组——不是照抄被测函数。
    const linear = (probe: number): number | null => {
      let hit = -1
      for (let si = 0; si < starts.length; si++) if (pre[starts[si]] < probe) hit = si
      return hit < 0 ? null : hit
    }
    for (const probe of [-1, 0, 15, 16, 55, 9999]) {
      expect(sectionAtOffset(starts, pre, probe)).toBe(linear(probe))
    }
  })

  it('sectionAtOffset:探针在第一行之前——没有任何一轮"露出来",返回 null', () => {
    const secs = sections(5, 3)
    const rows = flattenChatRows(secs)
    const heights = createChatHeights(20)
    const pre = chatPrefixPx(rows, heights)
    const starts = sectionRowStarts(secs)
    expect(sectionAtOffset(starts, pre, pre[starts[0]])).toBeNull() // 严格小于,恰好相等不算露出来
    expect(sectionAtOffset(starts, pre, -1)).toBeNull()
  })

  it('sectionAtOffset:探针在最后一行之后——命中最后一轮,不是"找不到就退回上一轮"那种截断', () => {
    const secs = sections(5, 3)
    const rows = flattenChatRows(secs)
    const heights = createChatHeights(20)
    const pre = chatPrefixPx(rows, heights)
    const starts = sectionRowStarts(secs)
    expect(sectionAtOffset(starts, pre, pre[pre.length - 1] + 1)).toBe(4)
  })

  it('★ 阶段 0 摸底的真实形状(35 轮 × 118 行):深处的探针也能命中对应的那一轮,不被"只有窗口内挂了 DOM"这件事拖累', () => {
    // 这条测的正是阶段 3 要修的那个 bug 的数学根:旧算法二分的是"当前挂载的 secs 数组",
    // 命中下标最大也就是"挂载了几个"减一;这里换成对前缀和二分,探针越深、命中的轮次
    // 应该跟着越大,不受"实际挂了多少个 DOM 节点"这个无关变量限制。
    const secs = sections(35, 118)
    const rows = flattenChatRows(secs)
    const heights = createChatHeights(20)
    const pre = chatPrefixPx(rows, heights)
    const starts = sectionRowStarts(secs)
    // 探针放在第 30 轮开头往后一点——哪怕只有个位数个 section 曾经挂载过 DOM(远小于 30),
    // 命中的轮次仍然必须是 30,不能被"挂载过的数量"顶住。
    const probe = pre[starts[30]] + 1
    expect(sectionAtOffset(starts, pre, probe)).toBe(30)
  })
})
