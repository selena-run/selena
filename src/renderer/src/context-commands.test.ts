// @vitest-environment jsdom
//
// 从 M-x 选中一条**没有通道**的命令之后,渲染层这一半(主进程那一半在
// main/shortcut-router.test.ts)。守两件事:真的有东西被按下去,以及按不下去时说得出来。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { COMMANDS, refusedCommand } from '../../shared/commands'
import { defaultKeybindings } from '../../shared/store'

const runCommand = vi.fn()
const cancelLeader = vi.fn()
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
  shortcuts: { runCommand, cancelLeader, onDescribeMode: () => () => {} }
}

const readNumber = vi.hoisted(() => vi.fn())
let asking = false
vi.mock('./minibuffer', () => ({ readNumber, minibufferOpen: () => asking }))

const runPanelEdge = vi.hoisted(() => vi.fn((_id: string) => false))
vi.mock('./use-keymap', async (orig) => ({ ...(await orig<typeof import('./use-keymap')>()), runPanelEdge }))

const { CANCEL_LEVEL, registerCancel } = await import('./cancel-stack')
const { keydownFor, runContextCommand } = await import('./context-commands')
const { currentMessage, resetEcho } = await import('./echo')
const { resetIsearch } = await import('./isearch')
const { registerLocalRunner } = await import('./local-command')
const { argPending, peekArg, resetPrefixArg, takeArg } = await import('./prefix-arg')
const { eventSignature, kbRef } = await import('./ui-shared')

/** 收到的每一记键;`eat` 决定这块界面认不认。 */
let got: { on: string; sig: string | null }[]
let eat = true

beforeEach(() => {
  kbRef.current = defaultKeybindings('darwin')
  runCommand.mockClear()
  cancelLeader.mockClear()
  readNumber.mockReset()
  resetEcho()
  got = []
  eat = true
  asking = false
  runPanelEdge.mockReset().mockReturnValue(false)
  document.body.innerHTML = `
    <div data-focus-region="composer"><textarea id="draft"></textarea><button id="plus"></button></div>
    <div data-focus-region="scratch"><textarea id="scratch"></textarea></div>
    <button id="elsewhere"></button>`
  document.body.onkeydown = (e) => {
    got.push({ on: (e.target as HTMLElement).id, sig: eventSignature(e) })
    if (eat) e.preventDefault()
  }
})
const at = (id: string): void => document.getElementById(id)!.focus()

describe('签名 → 一记等价的 keydown', () => {
  it('默认键位表里每一个签名都能原样按回来', () => {
    const sigs = Object.values(defaultKeybindings('darwin')).filter((s) => s && !s.includes(' '))
    expect(sigs.length).toBeGreaterThan(50)
    const off = sigs.filter((s) => eventSignature(keydownFor(s)) !== s)
    expect(off).toEqual([])
  })
})

describe('⌥M u:⌃U 在别的平台上没绑键,照样等得起数字', () => {
  it('列表里直接等着;Git 状态页自己认 ⌃U,把那一记给它', async () => {
    kbRef.current = { ...defaultKeybindings('linux') }
    expect(kbRef.current['universal-argument'], '前提').toBe('')
    at('elsewhere')
    expect([await runContextCommand('universal-argument'), argPending(), currentMessage() || '']).toEqual([null, true, ''])
    resetPrefixArg()
    document.body.insertAdjacentHTML('beforeend', '<div class="magit"><button id="git"></button></div>')
    at('git')
    await runContextCommand('universal-argument')
    expect([got, argPending()]).toEqual([[{ on: 'git', sig: 'ctrl+u' }], false])
  })
})

it('⌥M x 那一组落到没人接的地方(待办备注的表格里头):说在哪儿能用,连按态也收掉', async () => {
  document.body.insertAdjacentHTML('beforeend', '<div id="cell" contenteditable="true" tabindex="0"></div>')
  at('cell')
  await runContextCommand('inflection-transient')
  expect(currentMessage()).toMatch(/^「连着换写法」只在/)
  expect(cancelLeader.mock.calls).toEqual([[true]])
  // 不进连按态的那些没有东西要收。
  await runContextCommand('sort-lines')
  expect(cancelLeader).toHaveBeenCalledTimes(1)
})

describe('⌥S W', () => {
  it('没在搜:多行输入框里直接搜起来,别处说在哪儿管用', async () => {
    at('scratch')
    expect(await runContextCommand('isearch-toggle-word')).toBeNull()
    expect(currentMessage()).toMatch(/^往下找\(整词\):/)
    resetIsearch()
    at('elsewhere')
    await runContextCommand('isearch-toggle-word')
    expect(currentMessage()).toBe('「只找整词」只在输入框、草稿纸、代码里边打边找时管用')
    expect(got).toEqual([])
  })
})

describe('★ 替用户把那一记键按下去', () => {
  it('发送走「一定发出去」那一记 —— 放大态下裸回车是换行', async () => {
    at('draft')
    await runContextCommand('send')
    expect(got).toEqual([{ on: 'draft', sig: 'meta+shift+enter' }])
  })

  it('换模式、插入换行照此刻绑着的签名;焦点停在输入框旁边的按钮上也算在里面', async () => {
    kbRef.current = { ...kbRef.current, 'cycle-mode': 'ctrl+alt+m' }
    at('plus')
    await runContextCommand('cycle-mode')
    await runContextCommand('insert-newline')
    expect(got).toEqual([
      { on: 'draft', sig: 'ctrl+alt+m' },
      { on: 'draft', sig: 'ctrl+j' }
    ])
  })

  it('翻发过的话:⌥P / ⌥N 落在输入框上', async () => {
    at('draft')
    for (const id of ['composer-history-prev', 'composer-history-next']) await runContextCommand(id)
    expect(got).toEqual([
      { on: 'draft', sig: 'alt+p' },
      { on: 'draft', sig: 'alt+n' }
    ])
  })

  it('★ 底栏还开着、光标在它里头:不替人把背后那段草稿发出去,说一句', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div data-layer-transparent=""><input id="ask"></div>')
    at('draft')
    at('ask')
    await runContextCommand('send')
    expect(got).toEqual([])
    expect(currentMessage()).toContain('先把光标放进去')
  })

  it('★ ⌃C ⌃C 在别的框里是提交(⌘⏎),在草稿纸上没有可提交的就说一声', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div data-focus-region="tasks"><textarea id="quick"></textarea></div>')
    at('quick')
    await runContextCommand('send')
    expect(got).toEqual([{ on: 'quick', sig: 'meta+enter' }])
    expect(currentMessage()).toBe('')
    eat = false
    at('scratch')
    await runContextCommand('send')
    expect(currentMessage()).toContain('没有可提交的')
  })

  it('★ ⌃C ⌃K 只放弃正在写的那一份:外面那块面板不收', async () => {
    const hits: string[] = []
    const off = [
      registerCancel(CANCEL_LEVEL.PANEL, () => (hits.push('面板'), true)),
      registerCancel(CANCEL_LEVEL.OVERLAY, () => (hits.push('录入框'), true))
    ]
    document.body.insertAdjacentHTML('beforeend', '<textarea id="quick"></textarea>')
    at('quick')
    await runContextCommand('cancel')
    expect(hits).toEqual(['录入框'])
    off.pop()!()
    await runContextCommand('cancel')
    expect(hits).toEqual(['录入框'])
    expect(currentMessage()).toContain('没有写到一半的东西')
    off.pop()!()
  })

  it('★ 宏里录下的 ⌃C ⌃K 放得出来:放弃的是那份草稿,不是把正在放的宏停掉', async () => {
    const hits: string[] = []
    const off = [
      registerCancel(CANCEL_LEVEL.MINIBUFFER + 1, () => (hits.push('宏'), true)), // useMacros.ts 放宏时挂的那一条
      registerCancel(CANCEL_LEVEL.OVERLAY, () => (hits.push('录入框'), true))
    ]
    document.body.insertAdjacentHTML('beforeend', '<textarea id="quick"></textarea>')
    at('quick')
    expect(await runContextCommand('cancel')).toBeNull()
    expect(hits).toEqual(['录入框'])
    off.forEach((f) => f())
  })

  it('插入换行别处也能用:焦点在草稿纸上就落在草稿纸上', async () => {
    at('scratch')
    await runContextCommand('insert-newline')
    expect(got).toEqual([{ on: 'scratch', sig: 'ctrl+j' }])
  })

  it('草稿纸那三条落在草稿纸上', async () => {
    at('scratch')
    for (const id of ['scratch-save-junk', 'scratch-tools', 'scratch-fullscreen']) await runContextCommand(id)
    expect(got.map((g) => g.on)).toEqual(['scratch', 'scratch', 'scratch'])
  })

  it('输入框里翻历史、搜索那几条不归 emacs-keys.ts:照样替他按下去', async () => {
    at('draft')
    await runContextCommand('minibuffer-history-prev')
    await runContextCommand('isearch-forward')
    expect(got).toEqual([
      { on: 'draft', sig: 'alt+p' },
      { on: 'draft', sig: 'ctrl+s' }
    ])
  })

  it('参数跟着那一记走,按完就没了', async () => {
    let seen: number | null = null
    document.body.addEventListener('keydown', () => (seen = peekArg()), { once: true })
    at('elsewhere')
    await runContextCommand('next-line', 5)
    expect(got.map((g) => g.sig)).toEqual(['ctrl+n'])
    expect(seen).toBe(5)
    expect(peekArg()).toBeNull()
  })

  it('不是命令的(magit 自己那张表里的)不碰,也不吭声', async () => {
    at('draft')
    await runContextCommand('magit-stage')
    expect(got).toEqual([])
    expect(currentMessage()).toBe('')
  })
})

describe('★ 有人认领的那块,命令交给它', () => {
  const claim = (r: 'done' | 'nothing' | 'unknown'): { run: ReturnType<typeof vi.fn>; off: () => void } => {
    const run = vi.fn(() => r)
    return { run, off: registerLocalRunner(document.getElementById('scratch')!, { run }) }
  }

  it('带着数字交过去;做了就什么都不说,也不再按键', async () => {
    const { run, off } = claim('done')
    at('scratch')
    await runContextCommand('kill-line', 3)
    expect(run.mock.calls).toEqual([['kill-line', 3]])
    expect([got, currentMessage()]).toEqual([[], ''])
    off()
  })

  it('认识但此刻没得做:说一句', async () => {
    const { off } = claim('nothing')
    at('scratch')
    await runContextCommand('yank-pop')
    expect(got).toEqual([])
    expect(currentMessage()).toContain('此刻没东西可做')
    off()
  })

  it('它不认识、那一记按下去也没人接:说这条在哪儿用,不提宏', async () => {
    const { off } = claim('unknown')
    eat = false
    at('scratch')
    await runContextCommand('next-line')
    expect(got.map((g) => g.sig)).toEqual(['ctrl+n'])
    expect(currentMessage()).toContain('只在')
    expect(currentMessage()).toContain('代码编辑器里')
    expect(currentMessage()).not.toContain('宏')
    off()
  })
})

describe('编号那一族先问第几个', () => {
  it('答了数字 → 带着数字交回主进程;取消 → 什么都不做', async () => {
    readNumber.mockResolvedValueOnce(4).mockResolvedValueOnce(null)
    await runContextCommand('select-tab')
    await runContextCommand('select-project')
    expect(readNumber.mock.calls.map(([o]) => o.prompt)).toEqual(['切到第几个对话标签?', '切到第几个项目?'])
    expect(runCommand.mock.calls).toEqual([['select-tab 4']])
  })

  it('⌃U 3 已经说了第几个:不再问', async () => {
    await runContextCommand('select-tab', 3)
    await runContextCommand('select-right-tab', 400)
    expect(readNumber).not.toHaveBeenCalled()
    expect(runCommand.mock.calls).toEqual([['select-tab 3'], ['select-right-tab 99']])
    expect(argPending()).toBe(false)
  })
})

describe('★ 数字参数不经它的键来(M-x、自己配的前缀)', () => {
  it('没说几就问「参数是几」;答了就攒着等下一条命令,一位一位都算', async () => {
    readNumber.mockResolvedValueOnce(12)
    expect(await runContextCommand('digit-argument')).toBeNull()
    expect(readNumber.mock.calls[0][0]).toMatchObject({ prompt: '参数是几?', min: 0 })
    expect(takeArg()).toBe(12)
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('不答就什么都不攒;带着数字来的不问', async () => {
    readNumber.mockResolvedValueOnce(null)
    await runContextCommand('digit-argument')
    expect(argPending()).toBe(false)
    readNumber.mockClear()
    await runContextCommand('digit-argument 5')
    expect(readNumber).not.toHaveBeenCalled()
    expect(takeArg()).toBe(5)
  })

  it('负号', async () => {
    await runContextCommand('negative-argument')
    expect(takeArg()).toBe(-1)
  })
})

describe('★ 「到头 / 到尾」在列表和文档预览里归那块面板', () => {
  it('没绑键也走得到,不合成键、不报错', async () => {
    kbRef.current = { ...kbRef.current, 'end-of-buffer': '' }
    runPanelEdge.mockReturnValue(true)
    at('elsewhere')
    await runContextCommand('end-of-buffer')
    expect(runPanelEdge).toHaveBeenCalledWith('end-of-buffer')
    expect(got).toEqual([])
    expect(currentMessage()).toBe('')
  })

  it('光标在输入框里(面板自己的搜索框也算):走的是那几个字,面板不动', async () => {
    const draft = document.getElementById('draft') as HTMLTextAreaElement
    draft.value = 'abc'
    draft.setSelectionRange(0, 0)
    at('draft')
    await runContextCommand('end-of-buffer')
    expect(draft.selectionStart).toBe(3)
    expect(runPanelEdge).not.toHaveBeenCalled()
  })
})

describe('★ 执行不了时说得出是哪一种不行', () => {
  const says = async (raw: string): Promise<string> => {
    resetEcho()
    await runContextCommand(raw)
    return currentMessage()
  }

  it('不在输入框里 / 没绑键 / 没人认这一记', async () => {
    at('elsewhere')
    expect(await says('send')).toContain('要在输入框里用')
    at('draft')
    eat = false
    expect(await says('cycle-mode')).toContain('此刻用不上')
    kbRef.current = { ...kbRef.current, 'cycle-mode': '' }
    expect(await says('cycle-mode')).toContain('没有绑键')
  })

  it('终端拷贝模式:没有绑键,但说的是「去终端里」,不是「去绑一个」', async () => {
    at('draft')
    expect(await says('terminal-copy-mode')).toContain('要在终端里用')
  })

  it('主进程没执行的那几种', async () => {
    expect(await says(refusedCommand('save-file'))).toContain('只在代码编辑器里 / ')
    expect(await says(refusedCommand('leader'))).toContain('前缀键在设置里关着')
    expect(await says(refusedCommand('no-such'))).toContain('没有「no-such」这条命令')
    asking = true
    expect(await says(refusedCommand('quick-open'))).toContain('先把底栏那条答完')
    // 一句话都不能是空的,也不能把内部名字漏出来。
    for (const c of COMMANDS) {
      const s = await says(refusedCommand(c.id))
      expect(s, c.id).toBeTruthy()
      expect(s, c.id).not.toMatch(/undefined/)
    }
  })
})
