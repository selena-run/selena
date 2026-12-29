import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

/**
 * 秘书抽屉的**约定单测**:没内容的类目不许留空壳节。
 *
 * 这条规矩本身由 `ButlerSection` 的必填 `show` 扛着(tsc 保证每个调用点都回答了"什么时候是
 * 空的")—— 但绕过它太容易:直接写一个 `<section className="butler-sec">` 就躲开了整个契约,
 * 而且看起来和周围代码一模一样。这个测试堵的就是那个洞。
 *
 * **是源码文本测试,不是渲染测试**:butler-hub.tsx 这条依赖链上有 marked/DOMPurify(要 DOM)、
 * 语音、图标主题,在 vitest 的 node 环境里 import 不进来;而要断言的东西("这个 className 只能
 * 由那个组件产出")本来就是源码层面的事实,渲染测试反而绕远。项目里也没有 eslint,否则这该是
 * 一条 no-restricted-syntax。
 *
 * 2026-09-05:随 ButlerSection 一起从 settings.tsx 搬到 butler-hub.tsx(P2-2),本文件同名搬家
 * (butler-sections.test.ts → butler-hub-sections.test.ts),只改了读取路径,断言逻辑没动。
 */
const SRC = readFileSync(new URL('./butler-hub.tsx', import.meta.url), 'utf8')

/**
 * `.butler-sec` 这个**块类**的合法例外(目前一个都没有)。抽屉底部那块对话确实是常驻不隐藏的,
 * 但它已经自成一块定高滚动区(`.butler-drawer__chat`),不再借用 section 的皮 —— 于是这条规矩
 * 是干净的:`butler-sec` 只可能从 ButlerSection 里出来。
 */
const ALLOWED_OUTSIDE: string[] = []

/** ButlerSection 组件体在源码里的字符区间(声明处 → 下一个顶层函数)。 */
function butlerSectionRange(): [number, number] {
  const start = SRC.indexOf('function ButlerSection(')
  expect(start, 'ButlerSection 不在 butler-hub.tsx 里了 —— 它搬家了就把这个测试一起搬走').toBeGreaterThan(-1)
  const ends = [SRC.indexOf('\nfunction ', start + 1), SRC.indexOf('\nexport function ', start + 1)].filter((i) => i > 0)
  return [start, ends.length ? Math.min(...ends) : SRC.length]
}

/** 源码里所有 className 字面量(双引号 + 模板串两种写法)及其位置。 */
function classNames(): Array<{ value: string; index: number }> {
  const re = /className=(?:"([^"]*)"|\{`([^`]*)`\})/g
  const out: Array<{ value: string; index: number }> = []
  for (let m = re.exec(SRC); m; m = re.exec(SRC)) out.push({ value: m[1] ?? m[2] ?? '', index: m.index })
  return out
}

/** 只认**块类** `butler-sec` 本身;`butler-sec__title` / `butler-sec__toggle` 这些元素类不算。 */
function isSectionClass(value: string): boolean {
  return value.split(/\s+/).includes('butler-sec')
}

describe('秘书抽屉的类目约定', () => {
  it('`.butler-sec` 只能由 ButlerSection 产出(唯一例外:对话)', () => {
    const [start, end] = butlerSectionRange()
    const strays = classNames()
      .filter((c) => isSectionClass(c.value))
      .filter((c) => c.index < start || c.index > end)
      .filter((c) => !ALLOWED_OUTSIDE.includes(c.value.trim()))
      .map((c) => `第 ${SRC.slice(0, c.index).split('\n').length} 行:className="${c.value}"`)
    expect(
      strays,
      '抽屉里新加的类目要走 <ButlerSection show={…}>(它的 show 是必填的,逼着回答"什么时候是空的");' +
        '真需要一块永不隐藏的常驻区,就把它加进本文件的 ALLOWED_OUTSIDE 并写清楚为什么'
    ).toEqual([])
  })

  it('对话是自己的定高区,不占上半部的滚动列', () => {
    // 两块分开滚是"聊天不把简报/今天/待裁决顶出可见区"的实现方式;合回一个滚动容器就退回老毛病。
    expect(SRC).toContain('className="butler-drawer__info"')
    expect(SRC).toContain('className="butler-drawer__chat"')
    for (const cls of ALLOWED_OUTSIDE) expect(SRC).toContain(`className="${cls}"`)
  })

  it('候选被裁决光了,「待裁决」整节跟着走(否则空着不走)', () => {
    // show 里只许看候选数。往里掺别的状态(扫描中、上一句回执……)就会出现"7 条全裁决完,节还杵在
    // 那儿,下面却什么都没有"—— 扫描的回执归 chip 那一行管,不归这一节。
    expect(SRC).toMatch(/<ButlerSection\s+show=\{proposals\.length > 0\}\s+title="待裁决"/)
  })

  it('ButlerSection 的 show 是必填的', () => {
    const [start, end] = butlerSectionRange()
    const body = SRC.slice(start, end)
    // 改成 `show?: boolean` 就等于把规矩降级成"记得传",新类目会静默漏掉。
    expect(body).toMatch(/\n\s*show: boolean/)
    expect(body).not.toMatch(/\n\s*show\?:/)
    // show=false 时整节不渲染(节头/计数/右侧按钮一起走),不是只藏内容留个空头。
    expect(body).toMatch(/if \(!show\) return null/)
  })
})
