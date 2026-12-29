import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ICON_THEMES, catppuccinFileKey, catppuccinFolderKey } from './index'
import { findSkin } from '../skins'
import ctp from './catppuccin/catppuccin-icons.json'

/**
 * Catppuccin 文件图标主题(scripts/vendor-catppuccin-icons.mjs 的产物 + icons/index.tsx 的解析)。
 *
 * 三件事要钉住:
 *  ① 解析顺序和 material 一致(完整文件名 → 最长复合扩展名 → 默认),大小写不敏感;
 *  ② 产物走 dangerouslySetInnerHTML 内联,**产物本身**要再验一遍白名单 —— vendor 脚本卡过,
 *     但手改产物 / 换上游版本时脚本可能没跑,这里是最后一道;
 *  ③ 产物里用到的每个 `--ctp-*` 在 styles.css 的浅色块和两块暗色块里都有定义 ——
 *     漏一个的表现是那一笔画**消失**(stroke 取不到值 = none),没有任何报错。
 */

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CSS = readFileSync(join(HERE, '..', 'styles.css'), 'utf8')
const icons = ctp.icons as Record<string, string>

describe('catppuccin · 解析', () => {
  it.each([
    ['App.tsx', 'typescript-react'],
    ['index.ts', 'typescript'],
    ['types.d.ts', 'typescript-def'], // 复合扩展名优先于 ts
    ['app.test.ts', 'typescript-test'],
    ['package.json', 'package-json'], // 完整文件名优先于 json
    ['Dockerfile', 'docker'], // 大小写不敏感
    ['README.md', 'readme'],
    ['.gitignore', 'git'],
    ['Cargo.toml', 'cargo'],
    ['whatever.xyz123', '_file'],
    ['noext', '_file']
  ])('%s → %s', (name, key) => {
    expect(catppuccinFileKey(name)).toBe(key)
  })

  it('文件夹:有专属图标的分开合两态,没有的落到默认', () => {
    expect(catppuccinFolderKey('src', false)).toBe('folder_src')
    expect(catppuccinFolderKey('SRC', true)).toBe('folder_src_open')
    expect(catppuccinFolderKey('no-such-folder-name', false)).toBe('_folder')
    expect(catppuccinFolderKey('no-such-folder-name', true)).toBe('_folder_open')
  })

  it('映射表里的每个图标名都有正文(含文件夹的 _open 态)', () => {
    const missing: string[] = []
    for (const k of [...Object.values(ctp.fileExtensions), ...Object.values(ctp.fileNames)]) if (!icons[k]) missing.push(k)
    for (const k of Object.values(ctp.folderNames)) {
      if (!icons[k]) missing.push(k)
      if (!icons[`${k}_open`]) missing.push(`${k}_open`)
    }
    for (const k of [ctp.file, ctp.folder, ctp.folderExpanded]) if (!icons[k]) missing.push(k)
    expect([...new Set(missing)]).toEqual([])
  })

  it('注册进了设置页的主题列表,id 不重复', () => {
    const ids = ICON_THEMES.map((t) => t.id)
    expect(ids).toContain('catppuccin')
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('catppuccin · 产物白名单(内联前的最后一道)', () => {
  const TAGS = new Set(['g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon', 'defs', 'clipPath', 'mask', 'radialGradient', 'linearGradient', 'stop'])

  it('只有白名单标签,没有事件属性 / 外链 / 非本图标的引用', () => {
    const bad: string[] = []
    for (const [name, body] of Object.entries(icons)) {
      for (const [, tag] of body.matchAll(/<\/?([a-zA-Z]+)/g)) if (!TAGS.has(tag)) bad.push(`${name}: <${tag}>`)
      if (/\son[a-z]+=/i.test(body)) bad.push(`${name}: on* 属性`)
      for (const [, ref] of body.matchAll(/url\(([^)]*)\)/g)) {
        if (!ref.startsWith(`#ctp-${name}-`)) bad.push(`${name}: url(${ref})`)
      }
      for (const [, href] of body.matchAll(/href="([^"]*)"/g)) {
        if (!href.startsWith(`#ctp-${name}-`)) bad.push(`${name}: href=${href}`)
      }
      // id 必须带图标名前缀:内联 SVG 的 id 整页共享,不同图标撞名会互相引用错形状
      for (const [, id] of body.matchAll(/\sid="([^"]*)"/g)) if (!id.startsWith(`ctp-${name}-`)) bad.push(`${name}: id=${id}`)
      if (/var\(--vscode-/.test(body)) bad.push(`${name}: 残留 --vscode- 前缀`)
    }
    expect(bad).toEqual([])
  })

  it('用到的每个 --ctp-* 在浅色块和两块暗色块里都有定义', () => {
    const used = new Set<string>()
    for (const body of Object.values(icons)) for (const [, v] of body.matchAll(/var\((--ctp-[a-z0-9]+)\)/g)) used.add(v)
    expect(used.size).toBeGreaterThan(10) // 判据自检:正则真抠到了东西

    const block = (sel: string): string => {
      const at = CSS.indexOf(sel)
      expect(at, `styles.css 里找不到 ${sel}`).toBeGreaterThan(-1)
      return CSS.slice(CSS.indexOf('{', at), CSS.indexOf('}', at))
    }
    const blocks = {
      light: block('.ftree__icon--ctp {'),
      osDark: block(":root:not([data-theme='light']) .ftree__icon--ctp"),
      forcedDark: block(":root[data-theme='dark'] .ftree__icon--ctp")
    }
    const undef: string[] = []
    for (const [where, b] of Object.entries(blocks)) for (const v of used) if (!b.includes(`${v}:`)) undef.push(`${where}: ${v}`)
    expect(undef).toEqual([])
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
    expect(norm(blocks.forcedDark), '两块暗色取值必须一致').toBe(norm(blocks.osDark))
  })
})

describe('catppuccin · 马克笔底的挂点(.ctp-mk)', () => {
  const ctp = ICON_THEMES.find((t) => t.id === 'catppuccin') ?? ICON_THEMES[0]

  // 手账皮(外观插件)把这层亮出来画错位马克笔底;它那半边的断言(每个 --ctp-* 都改写了、
  // 清单默认用这套主题)跟着皮搬进了那个插件自己的测试(tools/ctp-icons.test.ts)。
  it('每枚都先垫一份同形的 .ctp-mk,再画正文(DOM 在前 = 画在下面)', () => {
    const html = renderToStaticMarkup(createElement('div', null, ctp.file('App.tsx'), ctp.folder('src', true)))
    const svgs = html.split('<svg').slice(1)
    expect(svgs).toHaveLength(2)
    for (const svg of svgs) {
      expect(svg).toMatch(/^[^>]*>\s*<g class="ctp-mk" transform="translate\(\.7 \.7\)">/)
      expect(svg.match(/class="ctp-mk"/g)).toHaveLength(1)
    }
    // 皮不管它时一律不画:默认藏住
    expect(CSS).toMatch(/\.ftree__icon--ctp \.ctp-mk \{\s*display: none;/)
  })

  it('内置皮都不改默认图标主题', () => {
    expect(findSkin('selena').defaultIconTheme).toBeUndefined()
  })
})
