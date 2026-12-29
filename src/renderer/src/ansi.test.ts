// @vitest-environment jsdom
//
// ```ansi 上色:SGR 解析、各种「写成文字的 ESC」、非 SGR 转义的丢弃、HTML 转义、DOM 后处理。

import { describe, it, expect } from 'vitest'
import { marked } from 'marked'
import { ansiToHtml, colorAnsiBlocks, logLineText, logLineToHtml, stripAnsi } from './ansi'

const E = '\x1b'

describe('ansiToHtml', () => {
  it('16 色前景 / 背景出类名,0 收尾', () => {
    expect(ansiToHtml(`${E}[31m红${E}[0m 白`)).toBe('<span class="ansi-fg-1">红</span> 白')
    expect(ansiToHtml(`${E}[92m亮绿${E}[m`)).toBe('<span class="ansi-fg-10">亮绿</span>')
    expect(ansiToHtml(`${E}[44m蓝底${E}[49m`)).toBe('<span class="ansi-bg-4">蓝底</span>')
    expect(ansiToHtml(`${E}[103m亮黄底`)).toBe('<span class="ansi-bg-11">亮黄底</span>')
  })

  it('样式叠加和各自关闭:1;4;31 → 22 只关粗 → 39 回默认色', () => {
    expect(ansiToHtml(`${E}[1;4;31ma${E}[22mb${E}[39mc${E}[24md`)).toBe(
      '<span class="ansi-fg-1 ansi-bold ansi-underline">a</span>' +
        '<span class="ansi-fg-1 ansi-underline">b</span>' +
        '<span class="ansi-underline">c</span>d'
    )
    expect(ansiToHtml(`${E}[2;3;9mx${E}[23;29my`)).toBe(
      '<span class="ansi-dim ansi-italic ansi-strike">x</span><span class="ansi-dim">y</span>'
    )
  })

  it('256 色:0–15 走类名,其余走内联色(色立方 / 灰阶);真彩;冒号写法', () => {
    expect(ansiToHtml(`${E}[38;5;9mx`)).toBe('<span class="ansi-fg-9">x</span>')
    expect(ansiToHtml(`${E}[38;5;196mx`)).toBe('<span style="color:rgb(255, 0, 0)">x</span>')
    expect(ansiToHtml(`${E}[48;5;244mx`)).toBe('<span style="background-color:rgb(128, 128, 128)">x</span>')
    expect(ansiToHtml(`${E}[38;2;10;20;300mx`)).toBe('<span style="color:rgb(10, 20, 255)">x</span>')
    expect(ansiToHtml(`${E}[38:2::1:2:3mx`)).toBe('<span style="color:rgb(1, 2, 3)">x</span>')
    // 38;5 之后的参数被吃掉,不会把 196 当成别的 SGR
    expect(ansiToHtml(`${E}[38;5;1;1mx`)).toBe('<span class="ansi-fg-1 ansi-bold">x</span>')
  })

  it('反显:前景背景对调,没设的一边用块自己的色', () => {
    expect(ansiToHtml(`${E}[7mx`)).toBe('<span class="ansi-fg-bg ansi-bg-fg">x</span>')
    expect(ansiToHtml(`${E}[31;7mx${E}[27my`)).toBe(
      '<span class="ansi-fg-bg ansi-bg-1">x</span><span class="ansi-fg-1">y</span>'
    )
  })

  it('写成文字的 ESC 都认:\\e \\033 \\x1b \\x1B \\u001b ^[ ␛', () => {
    for (const esc of ['\\e', '\\033', '\\x1b', '\\x1B', '\\u001b', '^[', '␛']) {
      expect(ansiToHtml(`${esc}[32mok${esc}[0m`), esc).toBe('<span class="ansi-fg-2">ok</span>')
    }
  })

  it('ESC 丢了只剩 [31m:带数字的认,a[m] / [x] 这种不动', () => {
    expect(ansiToHtml('[1;31mERR[0m a[m] [x]')).toBe('<span class="ansi-fg-1 ansi-bold">ERR</span> a[m] [x]')
  })

  it('非 SGR 的 CSI(擦行 / 光标 / 私有模式)和 OSC(超链接 / 标题)整段丢掉', () => {
    expect(ansiToHtml(`a${E}[2K${E}[1G${E}[?25lb`)).toBe('ab')
    expect(ansiToHtml(`${E}]8;;https://x.y${E}\\链接${E}]8;;${E}\\ ${E}]0;title\x07!`)).toBe('链接 !')
    expect(ansiToHtml('\\e]8;;https://x.y\\a字\\e]8;;\\a')).toBe('字')
  })

  it('\\r:一行只留最后一次重画的内容;\\r\\n 照常换行', () => {
    expect(ansiToHtml('10%\r50%\r100%\nnext\r\nend')).toBe('100%\nnext\nend')
  })

  it('HTML 一律转义(文字里的 < & 不会变成标签)', () => {
    expect(ansiToHtml(`${E}[31m<img src=x onerror=alert(1)>&amp;`)).toBe(
      '<span class="ansi-fg-1">&lt;img src=x onerror=alert(1)&gt;&amp;amp;</span>'
    )
  })

  it('没有任何转义:原样(转义后)', () => {
    expect(ansiToHtml('plain <b>')).toBe('plain &lt;b&gt;')
  })
})

describe('stripAnsi', () => {
  it('复制用:转义全去掉,\\r 按终端收拢', () => {
    expect(stripAnsi(`${E}[1;31mERR${E}[0m \\e[32mok\\e[0m [33mw[0m ${E}]0;t\x07x\r y`)).toBe(' y')
    expect(stripAnsi(`${E}[1;31mERR${E}[0m \\e[32mok\\e[0m [33mw[0m`)).toBe('ERR ok w')
  })
})

describe('colorAnsiBlocks(md 预览那条后处理路)', () => {
  it('只动 ```ansi,幂等', () => {
    const el = document.createElement('div')
    el.innerHTML = marked.parse('```ansi\n\\e[31mred\\e[0m\n```\n\n```sh\n\\e[31m\n```', { async: false })
    colorAnsiBlocks(el)
    colorAnsiBlocks(el)
    const pres = el.querySelectorAll('pre')
    expect(pres[0].classList.contains('ansi-block')).toBe(true)
    expect(pres[0].querySelector('code')!.innerHTML).toBe('<span class="ansi-fg-1">red</span>\n')
    expect(pres[1].classList.contains('ansi-block')).toBe(false)
    expect(pres[1].textContent).toContain('\\e[31m')
  })
})

describe('logLineToHtml(面板日志的一行)', () => {
  it('颜色映射和 ansiToHtml 同一份', () => {
    for (const t of [`${E}[31m红${E}[0m 白`, `${E}[1;4;38;5;200mx${E}[7my`, `${E}[0;38;2;1;2;3;48;5;4mz`]) expect(logLineToHtml(t)).toBe(ansiToHtml(t))
  })

  it('只认真 ESC:正文里的 [30m] 和写成文字的 \\e[31m 原样留着', () => {
    expect(logLineToHtml('数组 a[30m] 完')).toBe('数组 a[30m] 完')
    expect(logLineToHtml('\\e[31m \\033[0m')).toBe('\\e[31m \\033[0m')
  })

  it('行尾截断的转义不漏出来', () => {
    for (const t of [E, `${E}[`, `${E}[3`, `${E}[38;5;`, `${E}]8;;http://x`]) expect(logLineToHtml(`正文${t}`)).toBe('正文')
  })

  it('文字转义成 HTML', () => {
    expect(logLineToHtml(`${E}[31m<img src=x>&`)).toBe('<span class="ansi-fg-1">&lt;img src=x&gt;&amp;</span>')
  })

  it('复制用的纯文字去掉颜色,不动正文', () => {
    expect(logLineText(`${E}[0;1;38;5;1m错${E}[0m a[30m]`)).toBe('错 a[30m]')
  })
})
