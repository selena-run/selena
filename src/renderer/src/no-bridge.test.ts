// @vitest-environment jsdom
//
// 「没有 preload 桥」这条路 —— 2026-08-23 预览白屏那次的围栏。
//
// 现场是这样的:预览面板加载了 `http://localhost:5173`,而那个地址此刻是 Selena 自己的
// 开发服务器(macOS 上 `localhost` 优先解析 IPv6 `::1`,electron-vite 的 renderer server
// 正好绑在那儿);预览的 `WebContentsView` **刻意没有 preload**,于是 `window.api` 是
// undefined,`ui-shared.tsx` 在模块顶层的 `defaultKeybindings(window.api.platform)` 当场抛
// —— 整棵树没挂上,一块纯白。
//
// 这里钉两件事,一件是行为,一件是**结构**:
//  ① 没桥时那张说明页画得出来、说的是人话(行为)。
//  ② `main.tsx` 里的 `if (!window.api)` 分支必须配 **动态** import。这条是结构断言,因为
//     光看行为看不出来:ESM 的静态 import 会被提升到 if 之前执行 —— 把 `import('./App')`
//     改回 `import App from './App'`,页面会在 guard 还没轮到时就炸,而任何"渲染出说明页"
//     式的行为测试(它 import 不了 main.tsx 那条链)都发现不了。仿 src/mobile/src/boundary.test.ts。

import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderNoBridgeNotice } from './no-bridge-notice'

const DIR = __dirname
const read = (name: string): string => readFileSync(join(DIR, name), 'utf8')

describe('说明页(没有桥的时候画什么)', () => {
  let root: HTMLElement
  beforeEach(() => {
    document.body.innerHTML = ''
    root = document.createElement('div')
    root.id = 'root'
    document.body.append(root)
  })

  it('画得出来,且不需要 window.api(桥就是没有的那个前提)', () => {
    expect(window.api).toBeUndefined() // jsdom 里本来就没有桥 —— 正是预览面板的处境
    expect(() => renderNoBridgeNotice(root)).not.toThrow()
    expect(root.querySelector('[data-testid="no-bridge-notice"]')).not.toBeNull()
  })

  // 白屏的反面不是"有东西",是"说清了这是什么、下一步做什么"。
  it('文案说清了「这不是你的项目」+ 那条真正的修法(换成 127.0.0.1)', () => {
    renderNoBridgeNotice(root)
    const text = root.textContent ?? ''
    expect(text).toContain('不是你的项目')
    expect(text).toContain('window.api')
    expect(text).toContain('http://127.0.0.1:5173') // 可执行的下一步,不是"请重试"
    expect(text).toContain('::1') // 为什么会拿错页面:localhost 优先解析 IPv6
  })

  it('重复调用不叠加(root 先清空)', () => {
    renderNoBridgeNotice(root)
    renderNoBridgeNotice(root)
    expect(root.querySelectorAll('[data-testid="no-bridge-notice"]')).toHaveLength(1)
  })
})

describe('结构围栏:guard 必须配动态 import', () => {
  const main = read('main.tsx')

  it('main.tsx 有 `!window.api` 分支,且走的是说明页', () => {
    expect(main).toMatch(/if\s*\(\s*!window\.api\s*\)/)
    expect(main).toContain('renderNoBridgeNotice')
  })

  // ★★ 这条是整个修复的支点:静态 import 会被提升到 guard 之前执行,guard 就白写了。
  it('★★ `./App` 只能动态 import —— 静态 import 会被提升到 guard 之前,当场白屏', () => {
    expect(main).toMatch(/import\s*\(\s*['"]\.\/App['"]\s*\)/) // 动态:有
    expect(main).not.toMatch(/(?:^|\n)\s*import\s[^'"]*['"]\.\/App['"]/) // 静态:没有
  })

  // ui-shared 是那颗地雷本身(模块顶层读 window.api.platform),入口更不能静态引它;
  // react-dom/client 的 createRoot 一调就要有 App,一起挪进动态那半边。
  it('入口不静态 import ui-shared / react-dom', () => {
    for (const spec of ['./ui-shared', 'react-dom/client', 'react-dom']) {
      expect(main).not.toMatch(new RegExp(`(?:^|\\n)\\s*import\\s[^'"]*['"]${spec.replace('.', '\\.')}['"]`))
    }
  })

  // 说明页自己被 main.tsx **静态** import(它得在没桥时立刻可用),所以它一个依赖都不能有 ——
  // 任何 import 都可能顺着链子把 ui-shared 拉回来,那就又回到白屏。
  it('★ no-bridge-notice.ts 零 import(静态和动态都不许有)', () => {
    const src = read('no-bridge-notice.ts')
    expect(src).not.toMatch(/(?:^|\n)\s*import\s/)
    expect(src).not.toMatch(/\bimport\s*\(/)
    expect(src).not.toMatch(/\brequire\s*\(/)
  })
})
