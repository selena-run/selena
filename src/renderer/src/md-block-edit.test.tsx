// @vitest-environment jsdom
//
// 双击一块就地改它的原始 markdown —— `MarkdownView` 的 `onEdit` 阶段 1。
// 区间/对齐那一半在 md-blocks.test.ts,这一份只管**交互**:什么时候开框、框里是什么、
// 三种收尾(⌘↩ / 失焦 / Esc)各写什么。
//
// ⚠️ 几何(框盖得准不准、缩放下对不对得齐)**这里一条都验不了** —— jsdom 不做布局,
//    getBoundingClientRect 全是 0。那一半在 e2e/md-block-edit-probe.mjs。
//    别在这儿加"位置对不对"的断言:它们会恒真,是最典型的假绿。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    browser: { open: vi.fn(), openExternal: vi.fn(), openWith: vi.fn(), apps: vi.fn(async () => []) },
    clipboard: { writeText: vi.fn() }
  }
})
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { CANCEL_LEVEL, registerCancel } = await import('./cancel-stack')
const { endIsearch, isearchActive, startIsearch } = await import('./isearch')
const { Minibuffer, readString, resetMinibuffer } = await import('./minibuffer')
const { queryReplace } = await import('./query-replace')
const { stringAtPoint, StringEditor } = await import('./string-edit')
const { writeValue } = await import('./text-edit')
const { MarkdownView } = await import('./ui-shared')
const { currentMessage, resetEcho } = await import('./echo')
const { resetKillRing, ringSnapshot } = await import('./kill-ring')

const MD = ['# 标题', '', '第一段,里面有 [一个链接](x.md)。', '', '- [ ] 一件事', '- 普通项', '', '```js', 'const a = 1', '```', ''].join('\n')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const q = <T extends Element>(sel: string): T | null => host.querySelector<T>(sel)
const input = (): HTMLTextAreaElement | null => q<HTMLTextAreaElement>('.mdview-edit__input')

/** 「本该在」的那一侧:找不到就当场报出来,而不是在每个用处后面挂一个 `!`。 */
function must<T extends Element>(sel: string, tag = 'div'): T {
  const el = q<T>(sel)
  expect(el, `没找到 ${sel}`).toBeTruthy()
  return el ?? (document.createElement(tag) as unknown as T)
}
const mustInput = (): HTMLTextAreaElement => must<HTMLTextAreaElement>('.mdview-edit__input', 'textarea')

function mount(node: React.JSX.Element): void {
  act(() => root.render(node))
}
/** 真的派一记 dblclick(冒泡),不是直接调 handler —— 委托挂在正文那一层,路径本身是被测对象。 */
function dbl(sel: string): void {
  const el = must(sel)
  act(() => {
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  })
}
/** 编辑模式下真正触发块编辑的是单击,不是双击(见 @param editMode)。 */
function click(sel: string): void {
  const el = must(sel)
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}
function press(key: string, init: KeyboardEventInit = {}): void {
  act(() => {
    mustInput().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }))
  })
}
/** 焦点换完手之后还有一拍才算数。 */
const tick = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 5)))
/** 非受控的框 —— 直接写 DOM 的 value 就是用户敲字(React 不插手,这正是选它的理由)。 */
function type(v: string): void {
  mustInput().value = v
}

describe('MarkdownView 的块编辑', () => {
  it('B1 双击段落 ⇒ 开框,里面是**那一块的原始 markdown**(不是渲染后的文字)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} />)
    expect(input()).toBeNull()
    dbl('p')
    expect(mustInput().value).toBe('第一段,里面有 [一个链接](x.md)。')
  })

  it('B2 双击代码块 ⇒ 连围栏一起给出来(改得了语言标注)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} />)
    dbl('pre')
    expect(mustInput().value).toBe('```js\nconst a = 1\n```')
  })

  it('B3 ⌘↩ 提交 ⇒ onEdit 拿到整份新文本,只有那一块变了', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    dbl('h1')
    expect(mustInput().value).toBe('# 标题')
    type('# 改过的标题')
    press('Enter', { metaKey: true })
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onEdit.mock.calls[0][0]).toBe(MD.replace('# 标题', '# 改过的标题'))
    expect(input()).toBeNull() // 框收了
  })

  it('B4 失焦也提交(和编辑器那边失焦即存是同一套直觉)', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    dbl('p')
    type('改成别的。')
    act(() => mustInput().blur())
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onEdit.mock.calls[0][0]).toContain('改成别的。')
  })

  it('B4b 在框里边打边找不算失焦:框还在,找完再点别处才存', async () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    dbl('p')
    type('改成别的。')
    act(() => void startIsearch('forward', { kind: 'field', el: mustInput() }))
    // Chromium 摘掉一个拿着焦点的元素时会给它派 blur,jsdom 不会。
    const sink = document.activeElement as HTMLElement
    sink.remove = () => {
      sink.blur()
      HTMLElement.prototype.remove.call(sink)
    }
    await act(async () => endIsearch(true))
    expect(onEdit).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(mustInput())
    act(() => mustInput().blur())
    expect(onEdit).toHaveBeenCalledTimes(1)
  })

  it('B4c 找到一半就点了别处:照样存,不留一个没人管的框', async () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    dbl('p')
    type('改成别的。')
    act(() => void startIsearch('forward', { kind: 'field', el: mustInput() }))
    act(() => (document.activeElement as HTMLElement).blur())
    await tick()
    expect(isearchActive()).toBe(false)
    expect(onEdit).toHaveBeenCalledTimes(1)
  })

  describe('B4d 底栏借走焦点不算失焦', () => {
    const onEdit = vi.fn()
    const bar = (): HTMLInputElement => must('.minibuf input', 'input')
    const answer = async (text: string): Promise<void> => {
      act(() => writeValue(bar(), text, text.length, text.length))
      act(() => void bar().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
      await tick()
    }
    beforeEach(() => {
      onEdit.mockClear()
      mount(
        <>
          <MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />
          <button className="else" />
          <Minibuffer />
        </>
      )
      dbl('p')
    })
    afterEach(() => act(resetMinibuffer))

    it('问完还在这个框里接着改;再点别处才收框', async () => {
      type('改成别的。')
      const got = readString({ prompt: '跳到哪个字' })
      await tick()
      expect(document.activeElement).toBe(bar())
      await answer('别')
      expect([await got, document.activeElement]).toEqual(['别', mustInput()])
      type('又改了一回。')
      act(() => must<HTMLButtonElement>('.else', 'button').focus())
      await tick()
      expect(input()).toBeNull()
      expect(onEdit.mock.lastCall?.[0]).toContain('又改了一回。')
    })

    it.each([
      ['能拿焦点的', (): void => must<HTMLButtonElement>('.else', 'button').focus()],
      ['拿不了焦点的', (): void => bar().blur()]
    ])('问到一半点了别处(%s):照样存', async (_, leave) => {
      type('改成别的。')
      act(() => void readString({ prompt: '跳到哪个字' }))
      // 底栏挂上来的下一帧会再要一次焦点(minibuffer.tsx)。等过了那一帧再点别处,
      // 不然它偶尔正好落在后面那个 tick 里,把刚让出去的焦点又抢回来。
      await act(() => new Promise<void>((r) => requestAnimationFrame(() => r())))
      expect(document.activeElement).toBe(bar())
      act(leave)
      await tick()
      expect(input()).toBeNull()
      expect(onEdit.mock.lastCall?.[0]).toContain('改成别的。')
    })

    describe('B4e 借出去的这段时间里,草稿不只活在框里', () => {
      let files: Record<string, string>
      let go: (path: string) => void
      function Two(): React.JSX.Element {
        const [path, setPath] = useState('doc.md')
        const [, bump] = useState(0)
        go = setPath
        const onEdit = (next: string): void => {
          files[path] = next
          bump((n) => n + 1)
        }
        return (
          <>
            <MarkdownView className="markdown-body" path={path} text={files[path]} onEdit={onEdit} />
            <Minibuffer />
          </>
        )
      }
      beforeEach(() => {
        files = { 'doc.md': MD, 'b.md': '另一份' }
        mount(<Two key="two" />)
        dbl('p')
      })

      it('M-x / 找文件把人带去了别的文件:字在原来那份里,新的那份没被碰', async () => {
        type('改成很长很长的别的。')
        act(() => void readString({ prompt: '打开哪个文件' }))
        await tick()
        act(() => go('b.md'))
        await tick()
        expect(input()).toBeNull()
        expect(files).toEqual({ 'doc.md': MD.replace('第一段,里面有 [一个链接](x.md)。', '改成很长很长的别的。'), 'b.md': '另一份' })
      })

      it('问完接着改再存:只换这一块;撤销退回开框之前', async () => {
        type('改成很长很长的别的。')
        const got = readString({ prompt: '跳到哪个字' })
        await tick()
        await answer('别')
        await got
        type('短。')
        press('Enter', { metaKey: true })
        expect(files['doc.md']).toBe(MD.replace('第一段,里面有 [一个链接](x.md)。', '短。'))
        act(() => must<HTMLButtonElement>('.mdview-undo button', 'button').click())
        expect(files['doc.md']).toBe(MD)
      })

      it('问完没再改就存:撤销条照样有', async () => {
        type('改成别的。')
        act(() => void readString({ prompt: '跳到哪个字' }))
        await tick()
        await answer('别')
        press('Enter', { metaKey: true })
        expect(files['doc.md']).toContain('改成别的。')
        act(() => must<HTMLButtonElement>('.mdview-undo button', 'button').click())
        expect(files['doc.md']).toBe(MD)
      })

      it('问完按 Esc:还是整笔丢掉', async () => {
        type('改成别的。')
        act(() => void readString({ prompt: '跳到哪个字' }))
        await tick()
        await answer('别')
        press('Escape')
        await tick()
        expect(input()).toBeNull()
        expect(files['doc.md']).toBe(MD)
      })
    })

    it('逐个替换换得成:底栏连问两句,问完还在这个框里换', async () => {
      mustInput().setSelectionRange(0, 0)
      act(() => queryReplace(true))
      await tick()
      await answer('链接')
      await answer('网址')
      act(() => void mustInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'y', bubbles: true, cancelable: true })))
      expect(mustInput().value).toBe('第一段,里面有 [一个网址](x.md)。')
      expect(onEdit).not.toHaveBeenCalled()
    })

    it('把里头一个字符串拿出去单独改(⌥M x e):放回这个框里,框还在', async () => {
      type('写 "a\\"b" 就行')
      mustInput().setSelectionRange(4, 4)
      const edit = stringAtPoint()
      if (typeof edit === 'string') throw new Error(edit)
      const over = createRoot(host.appendChild(document.createElement('div')))
      act(() => over.render(<StringEditor edit={edit} onClose={() => over.render(null)} />))
      await tick()
      must<HTMLTextAreaElement>('.stred__text', 'textarea').value = 'c"d'
      act(() => must<HTMLButtonElement>('.stred .btn:last-child', 'button').click())
      await tick()
      expect(mustInput().value).toBe('写 "c\\"d" 就行')
      expect(document.activeElement).toBe(mustInput())
      act(() => over.unmount())
    })
  })

  it('B5 Esc 取消 ⇒ 一个字都不写', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    dbl('p')
    type('不想要的内容')
    press('Escape')
    expect(onEdit).not.toHaveBeenCalled()
    expect(input()).toBeNull()
  })

  it('B5b ★ 全屏里改到一半按 Esc:丢掉的是这次改动,不是退出全屏', () => {
    const outer = vi.fn(() => true)
    const off = registerCancel(CANCEL_LEVEL.MODE, outer)
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} />)
    dbl('p')
    press('Escape')
    expect(input()).toBeNull()
    expect(outer).not.toHaveBeenCalled()
    off()
  })

  it('B6 没改就提交 ⇒ 不写(别把文件弄脏)', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    dbl('p')
    press('Enter', { metaKey: true })
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('B7 清空 ⇒ 当取消,不当删块(删块要顺带规整空行,那是下一期)', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    dbl('p')
    type('   ')
    press('Enter', { metaKey: true })
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('B8 双击链接、双击任务框都不开框(那两下本来就有别的含义)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} />)
    dbl('a')
    expect(input()).toBeNull()
    dbl('input[type="checkbox"]')
    expect(input()).toBeNull()
    // 但双击同一个列表里**别的**地方照样开框。
    // ⚠️ 2026-09-25 换过判据:那之前这里拿到的是整个列表的原文,现在列表多切了一层
    //    (双击一条只改那一条,见下面 B37 一族)。整块那条路还在,靠 B39/B40 钉。
    dbl('li:last-child')
    expect(mustInput().value).toBe('普通项')
  })

  it('B8b 编辑模式下单击链接 / 任务框直接开框(那两下的原有语义暂时失效)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} editMode />)
    click('a')
    expect(mustInput().value).toBe('第一段,里面有 [一个链接](x.md)。')
    // 关掉这一份、重挂一份干净的,免得上一个框还开着干扰下一次点击的目标计算。
    act(() => root.unmount())
    root = createRoot(host)
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} editMode />)
    click('input[type="checkbox"]')
    // 同 B8 尾巴那条列表项注释:单条列表项开框只给那一条**不带 `- ` 前缀**的原文。
    expect(mustInput().value).toBe('[ ] 一件事')
  })

  it('B8c 编辑模式下任务框维持 disabled —— 单击走块编辑,不再顺手打勾', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} editMode />)
    const box = must<HTMLInputElement>('input[type="checkbox"]')
    expect(box.disabled).toBe(true)
    expect(box.dataset.taskSrc).toBeUndefined()
  })

  it('B9 不传 onEdit ⇒ 双击什么反应都没有(方案 tab / 秘书那块共用这个组件)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} />)
    dbl('p')
    expect(input()).toBeNull()
    // 而且不该多出那层定位壳
    expect(q('[data-md-editable]')).toBeNull()
  })

  // 2026-09-30 之前 <details> 让整篇文档都不给块编辑(md-blocks.ts 那时候一遇到非空 html
  // token 就整篇放弃)。换成 remark 渲染之后 <details> 的嵌套关系补上了(md-blocks.ts 现在
  // 把开合之间揉成一个 details 块),这条测试改成钉住新行为:双击 details 里面的段落,开的
  // 是**整个 details** 的框(里面还嵌着别的内容,切不到段落那一级),而不是再也打不开。
  it('B10 双击 <details> 里的段落 ⇒ 开的是整个 details 块的框,不含外面那段', () => {
    const md = ['<details><summary>收起</summary>', '', '里面一段。', '', '</details>', '', '外面一段。', ''].join('\n')
    mount(<MarkdownView className="markdown-body" path="doc.md" text={md} onEdit={vi.fn()} />)
    dbl('p') // querySelector('p') 命中的是 details 里那个 <p>(外面那段还没被双击到)
    const v = input()?.value ?? ''
    expect(v).toContain('<details>')
    expect(v).toContain('里面一段。')
    expect(v).not.toContain('外面一段。')
  })

  it('B11 换一份文档 ⇒ 开着的框收起来(那个区间是上一份文本里的下标)', () => {
    function Host({ path, text }: { path: string; text: string }): React.JSX.Element {
      return <MarkdownView className="markdown-body" path={path} text={text} onEdit={vi.fn()} />
    }
    mount(<Host path="a.md" text={MD} />)
    dbl('p')
    expect(input()).not.toBeNull()
    mount(<Host path="b.md" text={'另一份文档。\n'} />)
    expect(input()).toBeNull()
  })

  // B13/B14 是一对,钉的是 `inner`(那个稳定引用的 dangerouslySetInnerHTML props)。
  // 判据用**节点身份**:innerHTML 一被重写,原来那个 <p> 就是另一个对象了。
  it('B13 开/关编辑框**不**重写正文 —— 图不会闪,读者的选区也不会被折叠', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} />)
    const p = must('p')
    dbl('p')
    press('Escape')
    expect(q('p')).toBe(p) // 同一个节点 = React 根本没碰那块 DOM
  })

  it('B14 换主题**要**重写(图的配色烤在 SVG 里,不重画救不回来)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} />)
    const p = must('p')
    act(() => {
      window.dispatchEvent(new Event('selena:themechange'))
    })
    expect(q('p')).not.toBe(p)
  })

  // ── 阶段 2:操作条(删 / 上移 / 下移)+ 撤销浮条 ──────────────────────────────────
  // ⚠️ 撤销这条路**不是锦上添花**:md 预览态下 monaco 压根没挂载(editor/index.tsx 那个三元
  //    分支),`onEdit` 又只 setContent、不 bump docVersion ⇒ 切回源码视图是重新 mount,undo
  //    栈从改完之后起步。**⌘Z 撤不回预览里的任何一笔。** 下面 B17/B18 钉的就是这条退路。

  /** 操作条上有几个按钮(↑ ↓ +↑ +↓ 删除)。判据是"块操作给不给",不是具体几个。 */
  const OPS = 5

  /** 操作条上那几个按钮。按标题找 —— 文案会变,"这个按钮是干什么的"不会。 */
  function op(title: string): HTMLButtonElement {
    const el = [...host.querySelectorAll('button')].find((b) => b.title === title)
    expect(el, `没找到「${title}」按钮`).toBeTruthy()
    return (el ?? document.createElement('button')) as HTMLButtonElement
  }
  const clickOp = (title: string): void => {
    act(() => op(title).click())
  }
  const toast = (): string | null => q('.mdview-undo__text')?.textContent ?? null

  it('B15 删除 ⇒ 那一块整个没了,前后各留一个空行', () => {
    const onEdit = vi.fn()
    const md = '一段。\n\n中间这段。\n\n三段。\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={md} onEdit={onEdit} />)
    dbl('p:nth-of-type(2)')
    clickOp('删掉这一块')
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onEdit.mock.calls[0][0]).toBe('一段。\n\n三段。\n')
    expect(input()).toBeNull() // 框收了
  })

  it('B16 上移 / 下移 = 和邻居换位', () => {
    const onEdit = vi.fn()
    const md = '甲。\n\n乙。\n\n丙。\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={md} onEdit={onEdit} />)
    dbl('p:nth-of-type(2)')
    clickOp('上移一格')
    expect(onEdit.mock.calls[0][0]).toBe('乙。\n\n甲。\n\n丙。\n')
    dbl('p:nth-of-type(2)')
    clickOp('下移一格')
    expect(onEdit.mock.calls[1][0]).toBe('甲。\n\n丙。\n\n乙。\n')
  })

  it('B17 ★ 写完给一条可撤销的浮条 —— 点一下整份换回改之前(⌘Z 在这儿是撤不回来的)', () => {
    function Host(): React.JSX.Element {
      const [text, setText] = useState('一段。\n\n中间这段。\n\n三段。\n')
      return <MarkdownView className="markdown-body" path="doc.md" text={text} onEdit={setText} />
    }
    mount(<Host />)
    dbl('p:nth-of-type(2)')
    clickOp('删掉这一块')
    expect(host.querySelectorAll('p')).toHaveLength(2)
    expect(toast()).toContain('删掉')
    act(() => must<HTMLButtonElement>('.mdview-undo__btn').click())
    // 逐字节回到最初,浮条也收了
    expect([...host.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['一段。', '中间这段。', '三段。'])
    expect(q('.mdview-undo')).toBeNull()
  })

  it('B18 ★ 删了会把上下两块黏成一块 ⇒ 不做,而且**说出来**(不是静悄悄没反应)', () => {
    const onEdit = vi.fn()
    // 中间这段一没,上下两个列表就合并成一个 —— 源文本上只少一段,渲染出来是另一份文档。
    const md = '- 一\n\n隔在中间。\n\n- 二\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={md} onEdit={onEdit} />)
    dbl('p')
    clickOp('删掉这一块')
    expect(onEdit).not.toHaveBeenCalled()
    expect(toast()).toContain('黏成一块')
    expect(q('.mdview-undo__btn')).toBeNull() // 什么都没写 ⇒ 没东西可撤
  })

  it('B19 到头了就说到头了', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={'甲。\n\n乙。\n'} onEdit={onEdit} />)
    dbl('p')
    clickOp('上移一格')
    expect(onEdit).not.toHaveBeenCalled()
    expect(toast()).toContain('第一块')
  })

  it('B20 框里改过字又去点删除 ⇒ 先并进去再删,不吞掉刚敲的东西', () => {
    const onEdit = vi.fn()
    const md = '甲。\n\n乙。\n\n丙。\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={md} onEdit={onEdit} />)
    dbl('p:nth-of-type(1)') // 开在「甲。」上
    type('甲改过了。')
    clickOp('下移一格') // 改的是第一块、删/移的也是第一块
    expect(onEdit.mock.calls[0][0]).toBe('乙。\n\n甲改过了。\n\n丙。\n')
  })

  it('B21 按钮不能把框「按没」—— mousedown 会让 textarea 失焦,失焦是要提交的', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={'甲。\n\n乙。\n'} onEdit={onEdit} />)
    dbl('p')
    // 真按下去一记(按钮上挂着 preventDefault)。没拦住的话这一下会先走 onBlur → commit,
    // 等 click 派到时 edit 已经是 null,表现是「点删除没反应」。
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    act(() => {
      op('下移一格').dispatchEvent(down)
    })
    expect(down.defaultPrevented, 'mousedown 必须被拦下').toBe(true)
    clickOp('下移一格')
    expect(onEdit.mock.calls[0][0]).toBe('乙。\n\n甲。\n')
  })

  // ── 阶段 2:表格里再切一层,双击一格只改那一格 ──────────────────────────────────
  const TBL = '| 列一 | 列二 |\n| --- | :-: |\n| 1 | 2 |\n'

  it('B22 双击一格 ⇒ 框里只有那一格(不是整张表)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={TBL} onEdit={vi.fn()} />)
    dbl('tbody td:nth-child(2)')
    expect(mustInput().value).toBe('2')
    // 块操作那三个按钮在格子模式下不给 —— 它们动的是整张表
    expect(host.querySelectorAll('.mdview-edit__op')).toHaveLength(0)
  })

  it('B23 双击表头也算一格', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={TBL} onEdit={vi.fn()} />)
    dbl('th:nth-child(1)')
    expect(mustInput().value).toBe('列一')
  })

  it('B24 光秃秃的 ↩ 就提交,而且只动那一格的字节', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={TBL} onEdit={onEdit} />)
    dbl('tbody td:nth-child(1)')
    type('改了')
    press('Enter')
    expect(onEdit.mock.calls[0][0]).toBe('| 列一 | 列二 |\n| --- | :-: |\n| 改了 | 2 |\n')
  })

  it('B24b ★ 中文输入法上屏中的那记 ↩ 归输入法,不许当成"提交"', () => {
    // 2026-09-25 用户报的。拼音敲到一半、候选条还开着的时候按回车,人的意思是"选第一个候选"
    // —— 而这个框把它读成了"写完了,存盘",于是半截拼音被当成正文落到磁盘上,框也关了。
    // 判据是 `isComposing`:输入法组合期间浏览器把它置 true,这时候整个 keydown 都不归我们。
    // ⚠️ 本仓在别处栽过同一个坑(对话输入框、⌘P),见 cancel-stack.ts 里那条注释。
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={TBL} onEdit={onEdit} />)
    dbl('tbody td:nth-child(1)')
    type('zhong')
    press('Enter', { isComposing: true })
    expect(onEdit).not.toHaveBeenCalled() // 没落盘
    expect(q('.mdview-edit__input')).not.toBeNull() // 框也还开着
    // 上屏完了再按一次(这一次不带 isComposing)才是真提交
    press('Enter')
    expect(onEdit).toHaveBeenCalledTimes(1)
  })

  it('B24c 组合期间的 Esc 也归输入法(它取消的是候选,不是这个框)', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={TBL} onEdit={onEdit} />)
    dbl('tbody td:nth-child(1)')
    press('Escape', { isComposing: true })
    expect(q('.mdview-edit__input')).not.toBeNull()
  })

  it('B25 ★ 敲裸 `|` 会被转义 —— 不然它在原地多切出一格,整张表的列就错位了', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={TBL} onEdit={onEdit} />)
    dbl('tbody td:nth-child(1)')
    type('a|b')
    press('Enter')
    expect(onEdit.mock.calls[0][0]).toContain('| a\\|b | 2 |')
  })

  it('B26 ★ 源里没有的那一格(渲染补出来的空 td)⇒ 退回整块编辑,不瞎猜落点', () => {
    const onEdit = vi.fn()
    const src = '| a | b |\n| --- | --- |\n| 只有一格 |\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={src} onEdit={onEdit} />)
    dbl('tbody td:nth-child(2)') // 这一格是 marked 补出来的,源文本里没有
    expect(mustInput().value).toBe(src.trimEnd()) // 整张表
    expect(host.querySelectorAll('.mdview-edit__op')).toHaveLength(OPS) // 块操作又回来了
  })

  it('B27 表格所在的文档,双击别的块照旧是整块编辑', () => {
    const src = `正文一段。\n\n${TBL}`
    mount(<MarkdownView className="markdown-body" path="doc.md" text={src} onEdit={vi.fn()} />)
    dbl('p')
    expect(mustInput().value).toBe('正文一段。')
  })

  // ── 2026-09-25 用户报的:表格缩在列表项里,双击一格给的是整个列表 ─────────────────
  // 根因在 cellAt 原来的第一行 `if (span.type !== 'table') return null` —— 按**顶层块类型**判。
  // 表格缩进在 `- **B 分类打标**:` 底下时顶层块是 list,可它确确实实渲染成了 <table>,
  // 于是格子那一层整个没接上。现在改成认 `target.closest('table')` + 源/DOM 数量闸。
  // (用户自己的判断「我怀疑是被外面那层列表影响了」就是对的)
  const NEST = [
    '- **A 过滤降噪**:剔除静态资源',
    '- **B 分类打标**:',
    '',
    '  | 判定 | 输出 |',
    '  | --- | --- |',
    '  | URI 写操作 | `httpDo.log` |',
    '',
    '- **C LLM 分级研判**',
    ''
  ].join('\n')

  it('B28 ★ 列表项里缩进的表格,双击一格还是只给那一格', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={NEST} onEdit={vi.fn()} />)
    // 先把前提钉住:这份文档顶层只有一个 <ul>,表格是长在 <li> 里面的
    expect(host.querySelectorAll('.markdown-body > *')).toHaveLength(1)
    expect(must('table').closest('li')).not.toBeNull()
    dbl('tbody td:nth-child(2)')
    expect(mustInput().value).toBe('`httpDo.log`')
    expect(host.querySelectorAll('.mdview-edit__op')).toHaveLength(0)
  })

  it('B29 ★ 改完只动那一格的字节 —— 列表的缩进、别的项一个字都不许变', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={NEST} onEdit={onEdit} />)
    dbl('tbody td:nth-child(2)')
    type('`access.log`')
    press('Enter')
    expect(onEdit.mock.calls[0][0]).toBe(NEST.replace('`httpDo.log`', '`access.log`'))
  })

  it('B30 同一个列表里双击表格**以外**的地方 ⇒ 落到那一条上(2026-09-25 前是整个列表)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={NEST} onEdit={vi.fn()} />)
    dbl('li:first-child p')
    expect(mustInput().value).toBe('**A 过滤降噪**:剔除静态资源')
  })

  it('B31 ★ 源里数出来的表格和 DOM 里对不上 ⇒ 不猜是哪一张,整块退回', () => {
    // 现成的一个真缺口:引用块里的表格。每行前面顶着 `> `,`tableRegions` 的分隔行正则
    // (`^\|?[ \t]*:?-+…`)认不出 `> | --- | --- |`,于是源里数出 0 张 —— 可它**确实**
    // 渲染成了 <table>。这时候按文档序去配对,配到的一定是别的表。那条数量闸就是
    // 干这个的:数不上就把格子模式整个关掉,退回整块编辑。
    const src = '> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={src} onEdit={vi.fn()} />)
    expect(host.querySelectorAll('blockquote table')).toHaveLength(1) // DOM 里有
    dbl('tbody td:nth-child(2)')
    expect(mustInput().value).toBe(src.trimEnd()) // 整个引用块
    expect(host.querySelectorAll('.mdview-edit__op')).toHaveLength(OPS) // 块操作回来了
  })

  // ── 插新块 ────────────────────────────────────────────────────────────────────
  // 能改、能删、能挪,唯独加不了一块 —— 这是操作条上最后一个缺口。
  // 插进去的是**一段占位文字**(不是空段落:markdown 里没有空段落,插完文件变了、屏幕上
  // 什么都没变),而且框会自动开在它身上、整段选中,敲第一个字就顶掉。

  /** 带 state 的宿主:插完要**重渲染**才有那一块的 DOM,框的几何得量真元素。 */
  function Stateful({ init }: { init: string }): React.JSX.Element {
    const [text, setText] = useState(init)
    return <MarkdownView className="markdown-body" path="doc.md" text={text} onEdit={setText} />
  }

  it('B32 在下面插一段 ⇒ 多出一块占位文字,框自动开在它身上、**整段选中**', () => {
    mount(<Stateful init={'甲。\n\n乙。\n'} />)
    dbl('p:nth-of-type(1)')
    clickOp('在下面插一段')
    expect([...host.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['甲。', '新的一段', '乙。'])
    const el = mustInput()
    expect(el.value).toBe('新的一段')
    // 整段选中 —— 不然人得先全选一次才能敲字,那这段占位文字就成了负担。
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, el.value.length])
  })

  it('B33 在上面插一段 ⇒ 插在它前面(插在文首也不留前导空行)', () => {
    mount(<Stateful init={'甲。\n\n乙。\n'} />)
    dbl('p:nth-of-type(1)')
    clickOp('在上面插一段')
    expect([...host.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['新的一段', '甲。', '乙。'])
    expect(mustInput().value).toBe('新的一段')
  })

  it('B34 接着敲字 + ⌘↩ ⇒ 占位文字被顶掉,别的块逐字节不变', () => {
    const onEdit = vi.fn()
    function Host(): React.JSX.Element {
      const [text, setText] = useState('甲。\n\n乙。\n')
      return (
        <MarkdownView
          className="markdown-body"
          path="doc.md"
          text={text}
          onEdit={(next) => {
            onEdit(next)
            setText(next)
          }}
        />
      )
    }
    mount(<Host />)
    dbl('p:nth-of-type(1)')
    clickOp('在下面插一段')
    type('真正想写的东西。')
    press('Enter', { metaKey: true })
    expect(onEdit.mock.calls.at(-1)?.[0]).toBe('甲。\n\n真正想写的东西。\n\n乙。\n')
  })

  it('B35 插完给的是**可撤销**的回执(⌘Z 在预览里是撤不回来的)', () => {
    mount(<Stateful init={'甲。\n\n乙。\n'} />)
    dbl('p:nth-of-type(1)')
    clickOp('在下面插一段')
    expect(toast()).toContain('插了一段')
    act(() => must<HTMLButtonElement>('.mdview-undo__btn').click())
    expect([...host.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['甲。', '乙。'])
  })

  it('B36 改一格时不给插入按钮(它插的是整块,摆在一个盖着单元格的框上只会让人误解)', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={TBL} onEdit={vi.fn()} />)
    dbl('tbody td:nth-child(1)')
    expect(host.querySelectorAll('.mdview-edit__op')).toHaveLength(0)
  })

  // ── 列表:双击一条只改那一条 ────────────────────────────────────────────────────
  // 和表格的格子同一套路数。分寸在"哪些项**不**给":不止一行的项只给半条会更糟 ——
  // 框里是第一行,屏幕上那一条明明还有后半截,人以为自己在改整条。
  const LIST = ['- 一', '- 二', '- 三', ''].join('\n')

  it('B37 双击一条 ⇒ 框里只有那一条的内容(不含 `- ` 标记),不给块操作按钮', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={LIST} onEdit={vi.fn()} />)
    dbl('li:nth-child(2)')
    expect(mustInput().value).toBe('二')
    expect(host.querySelectorAll('.mdview-edit__op')).toHaveLength(0)
  })

  it('B38 光秃秃的 ↩ 就提交,而且只动那一条的字节(标记和缩进一个字都不变)', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={LIST} onEdit={onEdit} />)
    dbl('li:nth-child(2)')
    type('改过的二')
    press('Enter')
    expect(onEdit.mock.calls[0][0]).toBe('- 一\n- 改过的二\n- 三\n')
  })

  it('B39 ★ 不止一行的那一条 ⇒ 退回整块,不给半条', () => {
    const src = '- 一\n- 二\n  还有后半截\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={src} onEdit={vi.fn()} />)
    dbl('li:nth-child(2)')
    expect(mustInput().value).toBe(src.trimEnd()) // 整个列表
    expect(host.querySelectorAll('.mdview-edit__op')).toHaveLength(OPS)
  })

  it('B40 ★ 源里数出来的项和 DOM 里对不上 ⇒ 整篇退回整块(引用块里的列表我扫不出来)', () => {
    const src = '> - 引用里的一条\n> - 还有一条\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={src} onEdit={vi.fn()} />)
    expect(host.querySelectorAll('blockquote li')).toHaveLength(2) // DOM 里有
    dbl('li:nth-child(1)')
    expect(mustInput().value).toBe(src.trimEnd())
    expect(host.querySelectorAll('.mdview-edit__op')).toHaveLength(OPS)
  })

  it('B41 ★ 嵌套:双击子项改子项,双击父项只改**父项自己那一行**', () => {
    const onEdit = vi.fn()
    const src = '- 父\n  - 子一\n  - 子二\n'
    mount(<MarkdownView className="markdown-body" path="doc.md" text={src} onEdit={onEdit} />)
    dbl('li ul li:nth-child(2)')
    expect(mustInput().value).toBe('子二')
    press('Escape')
    // 父项的 <li> 把整棵子树都包在里面,但它在源里就是 `父` 那一行 —— 子项各归各的
    dbl('ul > li:first-child') // 文档序里第一个就是外层那条
    expect(mustInput().value).toBe('父')
    type('改过的父')
    press('Enter')
    expect(onEdit.mock.calls[0][0]).toBe('- 改过的父\n  - 子一\n  - 子二\n')
  })

  it('B42 ★ 粘进来的换行被压成空格 —— 留着就是把这一条劈成两条', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={LIST} onEdit={onEdit} />)
    dbl('li:nth-child(2)')
    type('二\n还有一行') // 从别处粘进来的两行
    press('Enter')
    expect(onEdit.mock.calls[0][0]).toBe('- 一\n- 二 还有一行\n- 三\n')
  })

  it('B43 清空一条 ⇒ 当取消(空列表项在源文本里没有落点)', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={LIST} onEdit={onEdit} />)
    dbl('li:nth-child(2)')
    type('   ')
    press('Enter')
    expect(onEdit).not.toHaveBeenCalled()
    expect(toast()).toBeNull() // 空输入一律当取消,不弹"改不了"
  })

  it('B12 提交之后接着改下一块:新区间按**改过的**文本算', () => {
    function Host(): React.JSX.Element {
      const [text, setText] = useState(MD)
      return <MarkdownView className="markdown-body" path="doc.md" text={text} onEdit={setText} />
    }
    mount(<Host />)
    dbl('h1')
    type('# 标题变长了一大截')
    press('Enter', { metaKey: true })
    // 第一块变长了 ⇒ 后面每一块的区间都往后挪。这时双击段落,拿到的必须还是段落原文
    // (拿老区间去切就会切出半截标题 + 半截段落 —— 而那会被原样写回文件)。
    dbl('p')
    expect(mustInput().value).toBe('第一段,里面有 [一个链接](x.md)。')
  })
})

describe('框开着时这份文件在别处改了', () => {
  let text = MD
  let put: (s: string) => void = () => {}
  function One(): React.JSX.Element {
    const [t, setT] = useState(MD)
    put = setT
    text = t
    return <MarkdownView className="markdown-body" path="doc.md" text={t} onEdit={setT} />
  }
  const P = '第一段,里面有 [一个链接](x.md)。'
  const elsewhere = (s: string): void => act(() => put(s))
  const op = (label: string): void => act(() => must<HTMLButtonElement>(`button[aria-label="${label}"]`).click())
  const bar = (): string => q('.mdview-undo__text')?.textContent ?? ''
  beforeEach(() => {
    resetEcho()
    resetKillRing()
    mount(<One />)
  })

  it('前面多了一段 ⇒ 字还是写进那一块,别处的改动原样在', () => {
    dbl('p')
    type('我改的。')
    elsewhere('# 别处加的\n\n' + MD)
    press('Enter', { metaKey: true })
    expect(text).toBe('# 别处加的\n\n' + MD.replace(P, '我改的。'))
  })

  it('前后都有改动 ⇒ 一样认得出是哪一块', () => {
    dbl('p')
    type('我改的。')
    const now = MD.replace('# 标题', '# 换了个长标题').replace('const a = 1', 'const a = 2')
    elsewhere(now)
    press('Enter', { metaKey: true })
    expect(text).toBe(now.replace(P, '我改的。'))
  })

  it('同一个列表里别的条目变了 ⇒ 正改的那一条照样写得进去', () => {
    dbl('li:last-child')
    type('改过的项')
    const now = MD.replace('- [ ] 一件事', '- [x] 一件事,做完了')
    elsewhere(now)
    press('Enter')
    expect(text).toBe(now.replace('普通项', '改过的项'))
  })

  it('一个字没改就收框 ⇒ 别处的改动一个字节都不动', () => {
    dbl('p')
    const now = MD.replace(P, '别处把这一段换掉了。')
    elsewhere(now)
    act(() => mustInput().blur())
    expect(text).toBe(now)
    expect(currentMessage()).toBe('')
  })

  it('正好是这一块被改了 ⇒ 不写,说一声,打的字 ⌃Y 粘得回来', () => {
    dbl('p')
    type('我打了半天的一段。')
    const now = MD.replace(P, P + '别处接了一句。')
    elsewhere(now)
    press('Enter', { metaKey: true })
    expect(text).toBe(now)
    expect(input()).toBeNull()
    expect(currentMessage()).toContain('没写进去')
    expect(ringSnapshot().entries[0]).toBe('我打了半天的一段。')
  })

  it('删掉这一块:前面多了几块,删的还是它', () => {
    dbl('p')
    elsewhere('# 别处加的\n\n再一段。\n\n' + MD)
    op('删掉这一块')
    expect(text).toBe('# 别处加的\n\n再一段。\n\n' + MD.replace(P + '\n\n', ''))
  })

  it('这一块被改了再点删除 ⇒ 不删,说为什么', () => {
    dbl('p')
    const now = MD.replace(P, '别处把这一段换掉了。')
    elsewhere(now)
    op('删掉这一块')
    expect(text).toBe(now)
    expect(bar()).toContain('这一下没做')
  })

  it('写完之后别处又改了 ⇒ 撤销不拿旧的整份盖上去', () => {
    dbl('p')
    type('我改的。')
    press('Enter', { metaKey: true })
    const now = text + '\n别处补在末尾。\n'
    elsewhere(now)
    act(() => must<HTMLButtonElement>('.mdview-undo__btn').click())
    expect(text).toBe(now)
    expect(currentMessage()).toContain('撤不回去')
  })

  it('没做成的操作不吞字:第一块改了字再点上移', () => {
    dbl('h1')
    type('# 改过的标题')
    op('上移一格')
    expect(bar()).toBe('已经是第一块了')
    expect(text).toBe(MD.replace('# 标题', '# 改过的标题'))
    act(() => must<HTMLButtonElement>('.mdview-undo__btn').click())
    expect(text).toBe(MD)
  })
})
