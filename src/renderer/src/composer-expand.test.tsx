// @vitest-environment jsdom
//
// 输入框放大态(微信那颗角标)—— 两件事必须钉住,它们都是**不报错**的坏法:
//
//  ① 「按 tabId 各存各的」。两条会话各有一个真实 textarea(App.tsx 的 Composer 头注),
//     放大态从 2026-09-27 起也跟着会话走,不再是全局共用一份 —— 哪天有人图省事把 tabId
//     那个键去掉、退回全局一格,界面上的症状是"切个标签,刚在另一条上收起的框又展开了",
//     谁都不会把它当成 bug 报上来,只会觉得这应用记性不好。
//  ② 「发送键改绑之后那三句话还说不说真话」。放大只吞**裸回车**那一种绑定;把
//     bigSwallowsSend 写成恒真(或者把提示写死成"回车换行"),对改绑成 ⌘⏎ 的人就是
//     三处提示互相矛盾 —— 本仓在 ModeButton 的 cycleHint 上栽过一次。
//
// 照 butler-leave.test.tsx 的路子:文件级 docblock 开 jsdom,真挂载 + act(),不引
// testing-library。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  bigCopy,
  bigSwallowsSend,
  forceSendSig,
  modEnterSig,
  newlineSig,
  resetComposerBig,
  setComposerBig,
  useComposerBig
} from './composer-expand'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 一份"输入区" —— 只读那一格状态,把每次渲染读到的值记在 `seen[name]` 里。`tabId` 就是
 *  探针假扮的那条会话(真实调用点是 `tab.id`)。 */
const seen: Record<string, boolean> = {}
function Probe({ name, tabId }: { name: string; tabId: string }): React.ReactElement {
  seen[name] = useComposerBig(tabId)
  return <div />
}

let hosts: HTMLDivElement[] = []
let roots: Root[] = []

/** 挂一份输入区上去(可以挂好几份 —— 那正是"每个会话一份"的现场)。 */
function mount(name: string, tabId: string = name): void {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  hosts.push(host)
  roots.push(root)
  act(() => root.render(<Probe name={name} tabId={tabId} />))
}

beforeEach(() => {
  resetComposerBig()
})

afterEach(() => {
  for (const r of roots) act(() => r.unmount())
  for (const h of hosts) h.remove()
  roots = []
  hosts = []
})

describe('放大态按 tabId 各存各的', () => {
  it('默认收起', () => {
    mount('a')
    expect(seen.a).toBe(false)
  })

  it('一条会话切开,另一条不跟着变(各存各的,不是共用一格)', () => {
    mount('a', 'tab-a')
    mount('b', 'tab-b')
    act(() => setComposerBig('tab-a', true))
    expect(seen.a).toBe(true)
    expect(seen.b).toBe(false)
  })

  it('同一个 tabId 挂两份(同一条会话),切开之后两份都跟着变', () => {
    mount('a', 'tab-x')
    mount('b', 'tab-x')
    act(() => setComposerBig('tab-x', true))
    expect(seen.a).toBe(true)
    expect(seen.b).toBe(true)
  })

  it('切开之后**新挂上来**的同一条会话也是展开的(落过盘)', () => {
    mount('a', 'tab-x')
    act(() => setComposerBig('tab-x', true))
    mount('later', 'tab-x')
    expect(seen.later).toBe(true)
  })

  it('落盘 —— 下次开应用还记得(这颗角标不显眼,每次重新找一遍等于半个开关)', () => {
    mount('a', 'tab-a')
    act(() => setComposerBig('tab-a', true))
    expect(JSON.parse(localStorage.getItem('selena:composerBig') ?? '{}')).toEqual({ 'tab-a': true })
    act(() => setComposerBig('tab-a', false))
    expect(JSON.parse(localStorage.getItem('selena:composerBig') ?? '{}')).toEqual({ 'tab-a': false })
  })

  it('设成同一个值时一个订阅者都不通知(否则右键收起一次就是一轮空重渲染)', () => {
    mount('a', 'tab-a')
    act(() => setComposerBig('tab-a', true))
    // 直接把探针读到的值改掉:如果 setComposerBig 又通知了一遍,它会被重渲染盖回 true。
    seen.a = false
    act(() => setComposerBig('tab-a', true))
    expect(seen.a).toBe(false)
  })
})

describe('bigSwallowsSend — 只吞裸回车那一种绑定', () => {
  it('发送键就是回车 → 放大态把它让给换行', () => {
    expect(bigSwallowsSend('enter')).toBe(true)
  })

  it('改绑过的一概不吞 —— 他的 ⌘⏎ / ⇧⏎ 在放大态里照旧是发送', () => {
    expect(bigSwallowsSend('meta+enter')).toBe(false)
    expect(bigSwallowsSend('shift+enter')).toBe(false)
    expect(bigSwallowsSend('ctrl+enter')).toBe(false)
    // 空串 = 用户把发送解绑了。别让它和 'enter' 撞在一起(cancel-stack 里同一条教训)。
    expect(bigSwallowsSend('')).toBe(false)
  })
})

describe('newlineSig — title 里那句「换行」落在哪记键上', () => {
  it('发送键是回车:平时 ⇧⏎ 换行,放大之后回车自己就是换行', () => {
    expect(newlineSig(false, 'enter')).toBe('shift+enter')
    expect(newlineSig(true, 'enter')).toBe('enter')
  })

  it('发送键改绑了:回车本来就是换行,放大不改变这件事', () => {
    expect(newlineSig(false, 'meta+enter')).toBe('enter')
    expect(newlineSig(true, 'meta+enter')).toBe('enter')
  })
})

describe('modEnterSig — 飞书那记 ⌘⏎/Ctrl+⏎,不用展开就能换行', () => {
  it('按平台换键帽:mac 是 ⌘⏎,别的平台是 Ctrl+⏎', () => {
    expect(modEnterSig(true)).toBe('meta+enter')
    expect(modEnterSig(false)).toBe('ctrl+enter')
  })
})

describe('forceSendSig — ⌘⇧⏎/Ctrl+Shift+⏎,不管展没展开都发送', () => {
  it('按平台换键帽,且和 modEnterSig 不是同一个签名(不然两条键位会撞)', () => {
    expect(forceSendSig(true)).toBe('meta+shift+enter')
    expect(forceSendSig(false)).toBe('ctrl+shift+enter')
    expect(forceSendSig(true)).not.toBe(modEnterSig(true))
    expect(forceSendSig(false)).not.toBe(modEnterSig(false))
  })
})

describe('bigCopy — 三句话不许说谎', () => {
  /** 拿真实的画法(ui-shared 的 formatSignature 在 mac 下把 'enter' 画成 'Enter')。 */
  const label = (sig: string): string => (sig === 'enter' ? 'Enter' : sig === 'meta+enter' ? '⌘Enter' : sig)
  const forceSendLabel = '⌘⇧Enter'

  it('发送键是回车:三句话都点名回车,占位符还得点名 ⌘⇧⏎ 这条唯一的键盘发送路', () => {
    const c = bigCopy('enter', label, forceSendLabel)
    expect(c.expandTip).toContain('Enter')
    expect(c.expandTip).toContain('换行')
    expect(c.collapseTip).toContain('Enter')
    expect(c.collapseTip).toContain('发送')
    expect(c.placeholder).toContain('Enter')
    expect(c.placeholder).toContain(forceSendLabel)
    // 收起的路:右键(chat-views 的 onContextMenu)。
    expect(c.placeholder).toContain('右键')
    // ★ Esc 在输入框里是失焦,不收起(2026-12-15)—— 三句话里一个字都不许再提它,
    //   也不许再说「框空着按回车也行」(那条展开路删了)。
    for (const line of [c.expandTip, c.collapseTip, c.placeholder]) {
      expect(line).not.toContain('Esc')
      expect(line).not.toContain('空着')
    }
  })

  it('发送键改绑了:一个字都不提回车 —— 那时放大不改变任何键的意思', () => {
    const c = bigCopy('meta+enter', label, forceSendLabel)
    for (const line of [c.expandTip, c.placeholder]) {
      expect(line).not.toContain('Enter')
      expect(line).not.toContain('回车')
    }
    // 收起那句里出现的是**他自己的**发送键,不是回车。
    expect(c.collapseTip).toContain('⌘Enter')
    expect(c.collapseTip).toContain('发送')
    // 收起的路照旧要说清;Esc / 空框发送键那两条已不存在,不许再提。
    expect(c.placeholder).toContain('右键')
    for (const line of [c.expandTip, c.collapseTip, c.placeholder]) {
      expect(line).not.toContain('Esc')
      expect(line).not.toContain('空着')
      expect(line).not.toContain('发送键也行')
    }
  })

  it('⌘E 的键帽:绑着就三句都念出来(两种发送键都是),清空了就一个字都不提', () => {
    for (const send of ['enter', 'meta+enter']) {
      const c = bigCopy(send, label, forceSendLabel, '⌘E')
      expect(c.expandTip, send).toContain('⌘E')
      expect(c.collapseTip, send).toContain('⌘E')
      // 占位符里是「第二条收起的路」,右键那条不能被挤掉。
      expect(c.placeholder, send).toContain('⌘E')
      expect(c.placeholder, send).toContain('右键')
      // 用户改绑成别的(⌃⌥B):念的是他的键,不是写死的 ⌘E。
      const r = bigCopy(send, label, forceSendLabel, '⌃⌥B')
      for (const line of [r.expandTip, r.collapseTip, r.placeholder]) {
        expect(line, send).toContain('⌃⌥B')
        // 正则而不是 not.toContain('⌘E'):`⌘Enter`(改绑后的发送键)里本来就有「⌘E」两个字。
        expect(line, send).not.toMatch(/⌘E(?!nter)/)
      }
      // 清空了绑定 = 不传:跟加这条之前逐字一样。
      const off = bigCopy(send, label, forceSendLabel, '')
      expect(off).toEqual(bigCopy(send, label, forceSendLabel))
      expect(off.placeholder, send).toContain('右键可收起')
    }
  })
})
