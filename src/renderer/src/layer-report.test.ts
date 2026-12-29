// @vitest-environment jsdom
//
// 层上报的闸。这条链上唯一容易写错的就是「从焦点元素算出层栈」那一步(closest 找错、
// 锚点名写错、栈序反了),而它一旦错,表现是**快捷键偶尔失灵**,没有任何报错 ——
// 所以这里的用例几乎全是"真的建一棵 DOM 再问它"。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusLayers, layersForElement, pushLayer, refreshLayers, resetPushedLayers, sameStack, startLayerReporting } from './layer-report'

afterEach(() => {
  document.body.innerHTML = ''
  resetPushedLayers()
})

/** 建一块带锚点的区域,返回里面那个可聚焦的元素。 */
function region(name: string): HTMLElement {
  const box = document.createElement('div')
  box.setAttribute('data-focus-region', name)
  const inner = document.createElement('button')
  box.appendChild(inner)
  document.body.appendChild(box)
  return inner
}

describe('layersForElement', () => {
  it('★ 焦点在编辑器区域里 → ["global","editor"]', () => {
    expect(layersForElement(region('editor'))).toEqual(['global', 'editor'])
  })

  it('★ Monaco 外壳的 code 锚点 → 同一个 editor 层(锚点名不同,层相同)', () => {
    expect(layersForElement(region('code'))).toEqual(['global', 'editor'])
  })

  it('★ 改动列表 → git 层,magit → 它自己的层(⌃X 只对后者让路)', () => {
    expect(layersForElement(region('git'))).toEqual(['global', 'git'])
    expect(layersForElement(region('magit'))).toEqual(['global', 'magit'])
  })

  it('对话 / 待办各自落在自己的层上', () => {
    expect(layersForElement(region('chat'))).toEqual(['global', 'chat'])
    expect(layersForElement(region('tasks'))).toEqual(['global', 'tasks'])
  })

  /**
   * ★ 右面板那份文档(md 文件预览的 `.editor` / 方案的 `.planview` 共用这一个锚点)。
   *
   * 这一条钉的是 2026-09-14 那条 bug 的**另一半**:少了这行映射,焦点进了 md 预览也只会
   * 报 `['global']` → `findScopeFor` 落到默认的 chat → 「在预览页按 ⌘F,查找框弹在会话面板」。
   * 判据(shared/store.ts 的 findScopeFor)和这张表**必须成对**,单独钉住任何一边都拦不住它。
   */
  it('★ md 预览 / 方案共用的 doc 锚点 → doc 层', () => {
    expect(layersForElement(region('doc'))).toEqual(['global', 'doc'])
  })

  it('★ 从深层后代往上找得到锚点(closest,不是直接父节点)', () => {
    const box = document.createElement('div')
    box.setAttribute('data-focus-region', 'editor')
    const deep = document.createElement('span')
    box.appendChild(document.createElement('div')).appendChild(
      document.createElement('div')
    ).appendChild(deep)
    document.body.appendChild(box)
    expect(layersForElement(deep)).toEqual(['global', 'editor'])
  })

  it('★ 锚点本身被聚焦时也算数(closest 含自身)', () => {
    const box = document.createElement('div')
    box.setAttribute('data-focus-region', 'tasks')
    document.body.appendChild(box)
    expect(layersForElement(box)).toEqual(['global', 'tasks'])
  })

  it('★ 待办里正在打字的地方多报一层,垫在 tasks 底下:面板还是待办,清单、勾选框不算', () => {
    const box = document.createElement('div')
    box.setAttribute('data-focus-region', 'tasks')
    box.innerHTML = '<input><textarea></textarea><div contenteditable="true"><p>备注</p></div><input type="checkbox"><button></button>'
    document.body.appendChild(box)
    const typing = ['global', 'task-text', 'tasks']
    expect([...box.children].map((el) => layersForElement(el))).toEqual([typing, typing, typing, ['global', 'tasks'], ['global', 'tasks']])
    expect(layersForElement(box.querySelector('p'))).toEqual(typing)
  })

  it('右侧面板里没有自己那一层的地方(地址栏…)→ right;里头各块仍报自己那一层', () => {
    const pane = document.createElement('section')
    pane.dataset.layer = 'right'
    const bar = pane.appendChild(document.createElement('input'))
    const doc = region('doc')
    pane.appendChild(doc.parentElement!)
    const unknown = region('没有这一层')
    pane.appendChild(unknown.parentElement!)
    document.body.appendChild(pane)
    expect(layersForElement(bar)).toEqual(['global', 'right'])
    expect(layersForElement(doc)).toEqual(['global', 'doc'])
    expect(layersForElement(unknown)).toEqual(['global', 'right'])
  })

  it('不在任何区域里 → 只有全局层', () => {
    const loose = document.createElement('input')
    document.body.appendChild(loose)
    expect(layersForElement(loose)).toEqual(['global'])
  })

  it('null(焦点掉回 body 之类)→ 只有全局层,不抛', () => {
    expect(layersForElement(null)).toEqual(['global'])
  })

  it('★ 不认识的锚点名 → 降级成全局层,不是报一个主进程不认识的层', () => {
    expect(layersForElement(region('还没有这块区域'))).toEqual(['global'])
  })

  it("★ 'global' 恒在栈底且只出现一次", () => {
    const s = layersForElement(region('editor'))
    expect(s?.[0]).toBe('global')
    expect(s?.filter((l) => l === 'global')).toHaveLength(1)
  })

  // ── minibuffer 不改变当前 keymap ──────────────────────────────────────────
  // e2e 的 C11 抓到过这个:M-x 面板一弹出来,autoFocus 把焦点吸进输入框,层栈塌回
  // ['global'],于是面板永远列不出也调不动局部命令。
  it('★★ 对分层透明的浮层给 null(不是 ["global"])', () => {
    const box = document.createElement('div')
    box.setAttribute('data-layer-transparent', '')
    const input = document.createElement('input')
    box.appendChild(input)
    document.body.appendChild(box)
    expect(layersForElement(input)).toBeNull()
  })

  it('★ 透明浮层压在某块区域里时同样给 null', () => {
    const outer = document.createElement('div')
    outer.setAttribute('data-focus-region', 'editor')
    const box = document.createElement('div')
    box.setAttribute('data-layer-transparent', '')
    const input = document.createElement('input')
    box.appendChild(input)
    outer.appendChild(box)
    document.body.appendChild(outer)
    expect(layersForElement(input)).toBeNull()
  })
})

describe('sameStack', () => {
  it('逐项比,长度不同直接不等', () => {
    expect(sameStack(['global'], ['global'])).toBe(true)
    expect(sameStack(['global', 'editor'], ['global', 'editor'])).toBe(true)
    expect(sameStack(['global'], ['global', 'editor'])).toBe(false)
    expect(sameStack(['global', 'editor'], ['global', 'tasks'])).toBe(false)
  })
})

describe('startLayerReporting', () => {
  it('挂上就先报一次当前状态(不等下一记 focusin)', () => {
    const send = vi.fn()
    const stop = startLayerReporting(send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(['global'])
    stop()
  })

  it('★ 焦点进了某块区域就报新层栈', () => {
    const send = vi.fn()
    const stop = startLayerReporting(send)
    send.mockClear()
    region('editor').focus()
    expect(send).toHaveBeenCalledWith(['global', 'editor'])
    stop()
  })

  it('★ 同一个层栈不重复报 —— 焦点在同一区域内挪动时通道要安静', () => {
    const send = vi.fn()
    const box = document.createElement('div')
    box.setAttribute('data-focus-region', 'editor')
    const a = document.createElement('input')
    const b = document.createElement('input')
    box.append(a, b)
    document.body.appendChild(box)

    const stop = startLayerReporting(send)
    send.mockClear()
    a.focus()
    expect(send).toHaveBeenCalledTimes(1) // global → editor
    send.mockClear()
    b.focus() // 还在同一块区域里
    expect(send).not.toHaveBeenCalled()
    stop()
  })

  it('★ 换到另一块区域会报', () => {
    const send = vi.fn()
    const ed = region('editor')
    const tk = region('tasks')
    const stop = startLayerReporting(send)
    ed.focus()
    send.mockClear()
    tk.focus()
    expect(send).toHaveBeenCalledWith(['global', 'tasks'])
    stop()
  })

  it('取消订阅之后不再报', () => {
    const send = vi.fn()
    const stop = startLayerReporting(send)
    stop()
    send.mockClear()
    region('editor').focus()
    expect(send).not.toHaveBeenCalled()
  })

  it('★★ 焦点进了透明浮层:一条都不发,而且关掉之后回到原区域也不重复发', () => {
    const ed = region('editor')
    const box = document.createElement('div')
    box.setAttribute('data-layer-transparent', '')
    const input = document.createElement('input')
    box.appendChild(input)
    document.body.appendChild(box)

    const send = vi.fn()
    const stop = startLayerReporting(send)
    ed.focus()
    send.mockClear()

    input.focus() // 面板弹出来
    expect(send, '进透明浮层不该发').not.toHaveBeenCalled()
    ed.focus() // 面板关掉,焦点回到编辑器
    expect(send, '回到原区域时层栈没变过,该被去重挡掉').not.toHaveBeenCalled()
    stop()
  })

  // ── 设计文档 钉的那个洞 ─────────────────────────────
  // 持有焦点的节点被整块卸载(关终端之类)时,真实 Chromium 会派发一记
  // `focusout`(`relatedTarget === null`),但**不会**派发 focusin —— 只靠 focusin 的话
  // 层栈会永远卡在旧值上。jsdom 不模拟"节点被移除时自动 blur"这条浏览器行为
  // (`_focusout-timing-probe.mjs` 在真实 electron 里量过,确有 focusout),
  // 这里手动派发这一记 focusout 来还原它,钉住 layer-report.ts 里处理它的那段逻辑。
  it('★★ 持有焦点的节点被整块卸载 → 靠 focusout 补报,层栈回落到全局', async () => {
    const box = document.createElement('div')
    box.setAttribute('data-focus-region', 'terminal')
    const input = document.createElement('input')
    box.appendChild(input)
    document.body.appendChild(box)

    const send = vi.fn()
    const stop = startLayerReporting(send)
    input.focus()
    send.mockClear()

    box.remove() // 面板关闭:焦点所在的整棵子树被卸载,不会有 focusin 跟上
    document.dispatchEvent(new FocusEvent('focusout', { relatedTarget: null }))
    await Promise.resolve() // queueMicrotask 落地
    expect(send).toHaveBeenCalledWith(['global'])
    stop()
  })

  it('焦点正常挪到另一块区域时,focusin 已经报过 —— focusout 补报不该重复发', async () => {
    const ed = region('editor')
    const tk = region('tasks')
    const send = vi.fn()
    const stop = startLayerReporting(send)
    ed.focus()
    send.mockClear()

    tk.focus() // relatedTarget 是 tk,focusout 分支应该直接跳过
    expect(send).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    expect(send, 'focusout 那次微任务不该再补发一次同样的层栈').toHaveBeenCalledTimes(1)
    stop()
  })

  // ── 焦点进跨进程 iframe(html 预览,2026-12-04)──────────────────────────────
  // 真机时间线(`e2e/labs/_html-find-mac-probe.mjs` 量的):从 doc 外壳点进 sandbox iframe,
  // 父文档先来 focusout(div, relatedTarget=null),**那一拍和它的微任务里 activeElement 都是
  // body**;接着 window.blur,这一拍 activeElement 才是 <iframe>;之后**再无 focusin**。
  // jsdom 不会自己排出这个序,这里按量到的顺序手动还原:先把 activeElement 摆成 body 派
  // focusout,再摆成 iframe 派 window blur。
  it('★★ 焦点从 doc 外壳点进 iframe:focusout 时报了 global,window.blur 那一拍要补报回 doc', async () => {
    const box = document.createElement('div')
    box.setAttribute('data-focus-region', 'doc')
    box.tabIndex = -1
    const frame = document.createElement('iframe')
    box.appendChild(frame)
    document.body.appendChild(box)

    const send = vi.fn()
    const stop = startLayerReporting(send)
    box.focus()
    expect(send).toHaveBeenLastCalledWith(['global', 'doc'])

    let active: Element = document.body
    const spy = vi.spyOn(document, 'activeElement', 'get').mockImplementation(() => active)
    try {
      document.dispatchEvent(new FocusEvent('focusout', { relatedTarget: null }))
      await Promise.resolve()
      expect(send, '前提:focusout 那一拍照实报了 global(复现真机那一格)').toHaveBeenLastCalledWith(['global'])

      active = frame
      window.dispatchEvent(new FocusEvent('blur'))
      expect(send, '★ 没补报 —— 层栈卡在 global,html 预览里的 ⌘F 被主进程放走').toHaveBeenLastCalledWith([
        'global',
        'doc'
      ])
    } finally {
      // 红了也要拆干净:漏一个监听器,后面 pushLayer 那组会跟着一起红
      spy.mockRestore()
      stop()
    }
  })

  // ── 右侧面板:焦点掉到 body 之后,人仍然在那边 ─────────────────────────────
  // 关掉一个右侧标签,焦点所在的那枚标签跟着没了,activeElement 掉回 body。报成 ['global'] 的话,
  // 下一记 ⌃X k 关掉的是对话。
  describe('右侧面板里的焦点掉到 body', () => {
    const rightPane = (): { pane: HTMLElement; tab: HTMLButtonElement } => {
      const pane = document.createElement('section')
      pane.setAttribute('data-layer', 'right')
      const tab = document.createElement('button')
      pane.appendChild(tab)
      document.body.appendChild(pane)
      return { pane, tab }
    }
    const dropFocus = async (el: HTMLElement): Promise<void> => {
      el.remove()
      document.dispatchEvent(new FocusEvent('focusout', { relatedTarget: null }))
      await Promise.resolve()
    }
    let send: ReturnType<typeof vi.fn<(l: readonly string[]) => void>>
    let stop: () => void
    beforeEach(() => {
      send = vi.fn<(l: readonly string[]) => void>()
      stop = startLayerReporting(send)
    })
    afterEach(() => stop())

    it('★ 面板还在 → 仍算在右侧', async () => {
      const { tab } = rightPane()
      tab.focus()
      await dropFocus(tab)
      expect(focusLayers()).toEqual(['global', 'right'])
      expect(send.mock.calls, '中间没有先塌回全局').toEqual([[['global']], [['global', 'right']]])
    })

    it('★ 从文档里掉出来的也一样', async () => {
      const { pane } = rightPane()
      const doc = region('doc')
      pane.appendChild(doc.parentElement!)
      doc.focus()
      await dropFocus(doc)
      expect(send).toHaveBeenLastCalledWith(['global', 'right'])
    })

    it('面板收起了 → 全局', async () => {
      const { pane, tab } = rightPane()
      tab.focus()
      await dropFocus(tab)
      pane.remove()
      refreshLayers()
      expect(send).toHaveBeenLastCalledWith(['global'])
    })

    it('人点了面板外头、或者焦点去过别处 → 不再算', async () => {
      const { pane, tab } = rightPane()
      tab.focus()
      await dropFocus(tab)
      pane.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      expect(send).toHaveBeenLastCalledWith(['global', 'right'])
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      expect(send).toHaveBeenLastCalledWith(['global'])

      const again = document.createElement('button')
      pane.appendChild(again)
      again.focus()
      const chat = region('chat')
      chat.focus()
      await dropFocus(chat)
      expect(send).toHaveBeenLastCalledWith(['global'])
    })

    it('焦点还在面板里时点外头:等它真的离开那一拍就归全局', async () => {
      const { tab } = rightPane()
      tab.focus()
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      tab.blur()
      await Promise.resolve()
      expect(send).toHaveBeenLastCalledWith(['global'])
    })
  })

  it('真·窗口失焦(切到别的 app,activeElement 不变)—— blur 不发多余的 IPC', () => {
    const ed = region('editor')
    const send = vi.fn()
    const stop = startLayerReporting(send)
    ed.focus()
    send.mockClear()
    window.dispatchEvent(new FocusEvent('blur'))
    expect(send).not.toHaveBeenCalled()
    stop()
  })
})

// ── pushLayer:**叠**一层,不是换一层 ────────────────────────────────────────
//
// 这一组守的是 minibuffer 那件事:底栏开着时层栈要是
// `[global, 你来的那层, minibuffer]` —— 少了后半截,⌘P 在问分支名的时候会弹出文件搜索框;
// 少了前半截,你来的那层的命令全部失效。
describe('pushLayer —— 叠加层', () => {
  it('★ 叠在**你来的那层**之上,不是把它换掉', () => {
    const send = vi.fn()
    const ed = region('editor')
    const stop = startLayerReporting(send)
    ed.focus()
    send.mockClear()

    const pop = pushLayer('minibuffer')
    expect(send).toHaveBeenCalledWith(['global', 'editor', 'minibuffer'])
    pop()
    expect(send).toHaveBeenLastCalledWith(['global', 'editor'])
    stop()
  })

  // ★ 这一条是整件事的关键:minibuffer 的输入框**自己**带 data-layer-transparent,
  //   所以焦点进它的那一记 focusin 算出来是 null。底座必须**记着**,不能现算 ——
  //   现算的话叠上去的层会长在 ['global'] 上,「你来的那层」当场丢掉。
  it('★★ 焦点进了透明浮层之后再叠,底座仍然是你来的那层', () => {
    const ed = region('editor')
    const box = document.createElement('div')
    box.setAttribute('data-layer-transparent', '')
    const input = document.createElement('input')
    box.appendChild(input)
    document.body.appendChild(box)

    const send = vi.fn()
    const stop = startLayerReporting(send)
    ed.focus()
    input.focus() // 底栏弹出来,焦点被吸进去
    send.mockClear()

    const pop = pushLayer('minibuffer')
    expect(send).toHaveBeenCalledWith(['global', 'editor', 'minibuffer'])
    pop()
    stop()
  })

  // 撤销按**身份**摘除,不是按名字弹栈 —— 同一层叠两次时先撤的不该把后叠的带走。
  it('嵌套叠两次:先撤外面那个,里面那个还在', () => {
    const send = vi.fn()
    const stop = startLayerReporting(send)
    const popA = pushLayer('minibuffer')
    const popB = pushLayer('minibuffer')
    send.mockClear()
    popA()
    // 去重之后仍然是同一个栈 ⇒ 一条都不该发
    expect(send, '还剩一层,层栈没变,不该发').not.toHaveBeenCalled()
    popB()
    expect(send).toHaveBeenLastCalledWith(['global'])
    stop()
  })

  // 「这儿能按什么」问的是人站在哪块,不是底栏自己。
  it('★ focusLayers 不含叠加层;来的那块卸载了就只剩全局,主进程那份也跟着', () => {
    const send = vi.fn()
    const ed = region('editor')
    const box = document.createElement('div')
    box.setAttribute('data-layer-transparent', '')
    const input = box.appendChild(document.createElement('input'))
    document.body.appendChild(box)
    const stop = startLayerReporting(send)
    ed.focus()
    input.focus()
    const pop = pushLayer('minibuffer')
    expect(focusLayers()).toEqual(['global', 'editor'])

    ed.parentElement!.remove()
    expect(focusLayers()).toEqual(['global'])
    pop()
    expect(send).toHaveBeenLastCalledWith(['global'])
    stop()
  })

  it('撤销函数是幂等的(重复调用不会把别人的那层摘掉)', () => {
    const send = vi.fn()
    const stop = startLayerReporting(send)
    const popA = pushLayer('minibuffer')
    const popB = pushLayer('minibuffer')
    popA()
    popA() // 再撤一次
    send.mockClear()
    popB()
    expect(send).toHaveBeenLastCalledWith(['global'])
    stop()
  })
})
