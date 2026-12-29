// @vitest-environment jsdom
//
// ⌃X ⌃E 从前缀键、M-x、宏重放进来的那条路(没有「那一记键」可替人按)。给它绑了直接键的那条在
// scratch.test.tsx。

import { beforeEach, describe, expect, it, vi } from 'vitest'
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
  shortcuts: { runCommand: vi.fn(), noteLocalCommand: vi.fn(), onDescribeMode: () => () => {} }
}
const { runContextCommand } = await import('./context-commands')
const { currentMessage, resetEcho } = await import('./echo')

let ta: HTMLTextAreaElement
beforeEach(() => {
  resetEcho()
  document.body.innerHTML = `
    <div data-focus-region="scratch">
      <button></button><textarea></textarea>
      <div data-focus-region="scratch-result" tabindex="-1"></div>
    </div>
    <div data-focus-region="composer"><textarea id="draft">1 + 1</textarea></div>`
  ta = document.querySelector('textarea')!
  ta.focus()
})
const put = (text: string, from: number, to = from): void => {
  ta.value = text
  ta.setSelectionRange(from, to)
}
const run = (given: number | null = null): Promise<string | null> => runContextCommand('scratch-eval', given)

describe('⌃X ⌃E', () => {
  it('★★ 没选就算光标那一行,结果只在底栏;字和光标都不动', async () => {
    const text = '买菜\n  3 * (4 + 5)  \n7 + 7'
    put(text, 8)
    expect(await run()).toBeNull()
    expect(currentMessage()).toBe('3 * (4 + 5) = 27')
    expect([ta.value, ta.selectionStart]).toEqual([text, 8])
    put('\n2 + 3', 0)
    expect(await run(), '头一行空着').toBe('这一行是空的')
    put('1 + 1\n2 + 3', 11)
    await run()
    expect(currentMessage()).toBe('2 + 3 = 5')
  })

  it('★ 选着一段就算那一段,跨行也行', async () => {
    put('一共 10 - 4 元', 3, 9)
    await run()
    expect(currentMessage()).toBe('10 - 4 = 6')
    put('1 +\n2', 0, 5)
    await run()
    expect(currentMessage()).toBe('1 + ⏎ 2 = 3')
  })

  it('★★ 带 ⌃U 写在式子后面,一步撤得回来', async () => {
    put('3 * 4  \n下一行', 1)
    await run(4)
    expect(ta.value).toBe('3 * 4 = 12  \n下一行')
    expect(ta.selectionStart, '光标停在写上去的那段后面').toBe(10)
    await runContextCommand('undo')
    expect(ta.value).toBe('3 * 4  \n下一行')
    put('3 * 4\n下一行', 0, 6)
    await run(4)
    expect(ta.value, '选到了下一行行首,也写在这一行里').toBe('3 * 4 = 12\n下一行')
  })

  it('★★ 认不出的说一句,一个字都不写;放宏的拿得到这句', async () => {
    for (const text of ['一共 3 * 4', 'alert(1)', '3 * 4 = 12', '1 / 0', '-2 ** 2', '   ']) {
      put(text, 0)
      resetEcho()
      const why = await run(4)
      expect(why, text).toBeTruthy()
      expect([currentMessage(), ta.value]).toEqual([why, text])
    }
    put('  ', 0, 2)
    expect(await run()).toBe('选中的是空的')
  })

  it('大得记不准末几位的整数写约等于', async () => {
    put('2 ** 60', 0)
    await run()
    expect(currentMessage()).toMatch(/^2 \*\* 60 ≈ 11529215046068/)
    put('2 ** 53 - 1', 0)
    await run()
    expect(currentMessage()).toBe('2 ** 53 - 1 = 9007199254740991')
  })

  it('★ 只在草稿纸里;光标在抬头按钮上算那张纸,在结果抽屉里、在输入框里都不算', async () => {
    put('5 + 5', 0)
    document.querySelector('button')!.focus()
    await run()
    expect(currentMessage()).toBe('5 + 5 = 10')
    for (const sel of ['[data-focus-region="scratch-result"]', '#draft']) {
      document.querySelector<HTMLElement>(sel)!.focus()
      expect(await run(4), sel).toBe('「算这一行」只在草稿纸上能用')
    }
    expect([ta.value, document.querySelector<HTMLTextAreaElement>('#draft')!.value]).toEqual(['5 + 5', '1 + 1'])
  })
})
