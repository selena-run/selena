// @vitest-environment jsdom
//
// 「这记键是什么」的那句话。主进程的答案准不准在 main/shortcut-router.test.ts 里守;这儿守的是
// **说出来的话真不真** —— 主进程答「没绑」「此刻按不动」的键,在这块地方可能明明有事可做。
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultKeybindings } from '../../shared/store'
import { describeStep, type KeyDescription, type LayerStack } from '../../shared/keymap'
import { DEFAULT_LEADER_KEYS } from '../../shared/leader'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// ui-shared 在模块顶层就读 platform,所以得赶在动态 import 之前摆好。
vi.stubGlobal('api', { platform: 'darwin', shortcuts: { onDescribeMode: () => () => undefined } })

const { DescribeKey, describeLine } = await import('./describe-key')
const { kbRef } = await import('./ui-shared')
const { useKeymap } = await import('./use-keymap')
const { startLayerReporting } = await import('./layer-report')

const bindings = defaultKeybindings('darwin')

/** 按这一串、人站在这儿,屏幕上写了什么。答案走的是主进程那份真的算法。 */
function says(keys: string[], stack: LayerStack = ['global'], leaderOn = true): string[] {
  let seq: readonly string[] = []
  let desc: KeyDescription | null = null
  for (const sig of keys) {
    const step = describeStep({
      seq, sig, digit: /[1-9]$/.test(sig) ? Number(sig.at(-1)) : null, stack, bindings, leaderKeys: DEFAULT_LEADER_KEYS, leaderOn, mac: true
    })
    seq = step.seq
    desc = step.kind === 'done' ? step.desc : null
  }
  const html = renderToStaticMarkup(
    <DescribeKey seq={seq} desc={desc} leaderKeys={leaderOn ? {} : null} mac onClose={() => undefined} />
  )
  const dom = document.createElement('div')
  dom.innerHTML = html
  return [...dom.querySelectorAll('.kbd, .descr__title, .descr__note, .descr__prompt')].map((e) => e.textContent ?? '')
}

beforeEach(() => {
  kbRef.current = bindings
})

describe('DescribeKey', () => {
  it('一整串画成一副键帽,别的按法列在后面,不重复它自己', () => {
    expect(says(['ctrl+x', 'ctrl+s'], ['global', 'editor'])).toEqual([
      '⌃X ⌃S', '保存文件(代码编辑器)', '命令 save-file · 在任何地方生效', '也可以按:⌘S、⌥M f s、⌃X s'
    ])
    expect(says(['meta+s'], ['global', 'editor']).at(-1)).toBe('也可以按:⌥M f s、⌃X ⌃S、⌃X s')
    expect(says(['meta+3']).at(-1), '编号那一族不把自己列成「别的按法」').not.toContain('⌘1-9')
  })

  it('前缀关着的时候,不教人按前缀那几条', () => {
    expect(says(['meta+s'], ['global', 'editor'], false)).toHaveLength(3)
    expect(says(['ctrl+/'], ['global', 'editor'], false).at(-1), '附加的直接键不受影响').toBe('也可以按:⌃⇧-、⌘Z')
    expect(says(['alt+m'], ['global'], false)[2]).toContain('关着')
  })

  it('★ 只要一行的(⌃H c)说的是同一件事', () => {
    const answer = (seq: string[], stack: LayerStack): KeyDescription => {
      let desc: KeyDescription | null = null
      let at: readonly string[] = []
      for (const sig of seq) {
        const step = describeStep({ seq: at, sig, digit: null, stack, bindings, leaderKeys: DEFAULT_LEADER_KEYS, leaderOn: true, mac: true })
        at = step.seq
        desc = step.kind === 'done' ? step.desc : null
      }
      return desc!
    }
    expect(describeLine(['ctrl+x', 'ctrl+s'], answer(['ctrl+x', 'ctrl+s'], ['global', 'editor']), true)).toBe(
      '⌃X ⌃S:保存文件(代码编辑器) —— 命令 save-file · 在任何地方生效'
    )
    expect(describeLine(['meta+c'], answer(['meta+c'], ['global']), true)).toMatch(/^⌘C:复制 —— /)
  })

  it('★ 新的几个前缀也读到底', () => {
    for (const [keys, what] of [
      [['alt+g', 'n'], '下一'], [['alt+g', 'alt+g'], '转到第几行'], [['ctrl+h', 'k'], '这记键'],
      [['ctrl+c', 'c'], '待办'], [['alt+g', 'ctrl+h'], '全列出来'], [['ctrl+h', 'ctrl+h'], '全列出来']
    ] as const) {
      expect(says([...keys])[1], keys.join(' ')).toContain(what)
    }
  })

  it('还没到底:键帽画到哪儿,提示接着按', () => {
    expect(says(['alt+m', 'g'])).toEqual(['⌥M g', '这是前缀,接着按下一记'])
  })

  it('★ 写死的那些键答得出来,不说「没有绑」', () => {
    for (const [sig, what] of [
      ['meta+c', '复制'], ['meta+v', '粘贴'], ['meta+x', '剪切'], ['meta+a', '全选'], ['meta+z', '撤销'],
      ['meta+alt+w', '「关闭窗口」'], ['meta+q', '系统的「退出」'], ['escape', '取消'], ['tab', '下一个']
    ]) {
      expect(says([sig])[1], sig).toBe(what)
    }
    expect(says(['meta+alt+shift+k'])[1]).toBe('没有绑任何命令')
  })

  it('★ TAB / ⇧TAB 在草稿纸里是缩进,也说得出来', () => {
    expect(says(['tab'])[2]).toMatch(/草稿纸里是缩进/)
    expect(says(['shift+tab'])[2]).toMatch(/草稿纸里是减少缩进/)
  })

  it('★ Enter 在输入框外面不是「按不动」,它在别处绑着什么另说', () => {
    expect(says(['enter'], ['global', 'composer'])[1]).toBe('发送消息(输入框内)')
    const [, title, note] = says(['enter'])
    expect(title).toBe('确认')
    expect(note).toContain('发送消息')
    expect(note).not.toContain('按不动')
  })

  it('没绑的整串答没绑;终端和 Git 状态页说清归谁', () => {
    expect(says(['ctrl+x', 'ctrl+y'])).toEqual(['⌃X ⌃Y', '没有绑任何命令', '前缀后面没有接这一记,按了什么都不会发生。'])
    expect(says(['ctrl+x'], ['global', 'terminal'])[1]).toBe('交给终端')
    expect(says(['ctrl+x'], ['global', 'magit'])[1]).toBe('归 Git 状态页')
    expect(says(['ctrl+n'], ['global', 'chat', 'helm'])[1]).toBe('归搜索面板')
  })
})

describe('单键', () => {
  let box: HTMLDivElement
  let root: Root
  afterEach(() => {
    act(() => root.unmount())
    box.remove()
  })

  it('★ 焦点那块接了单键的,答那块的 —— 哪怕同一记在别处绑着命令', () => {
    function Rows(): React.JSX.Element {
      const { onKeyDown } = useKeymap('tasks', { 'open-row': () => undefined, 'toggle-done': () => undefined })
      return <div onKeyDown={onKeyDown} data-focus-region="tasks" tabIndex={0} />
    }
    box = document.createElement('div')
    document.body.append(box)
    root = createRoot(box)
    act(() => root.render(<Rows />))
    const stop = startLayerReporting(() => undefined)
    ;(box.firstElementChild as HTMLElement).focus()
    expect(says(['c'], ['global', 'tasks'])[1]).toContain('勾掉')
    const [, title, note] = says(['enter'], ['global', 'tasks'])
    expect(title).not.toBe('确认')
    expect(note).toContain('单键')
    expect(note).toContain('发送消息')
    stop()
  })
})
