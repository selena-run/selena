// @vitest-environment jsdom
//
// 点开大图。这里钉四件"错了不会报错、只会让人以为手机上看不了图"的事:
//  ① 点缩略图真的会开(委托认的是 `data-img`,而对话那块每个 token 都在重画);
//  ② 图还没取回来 / 取不回来时**说人话**,不是一块黑屏;
//  ③ 慢回来的那张不能盖掉已经关掉、或者已经换了的那一张;
//  ④ 放大只有一档、而且不越过原图(纯函数,那是唯一能在 jsdom 里量准的部分 ——
//     真机上的手感由 e2e/肉眼验)。

import { describe, it, expect, vi } from 'vitest'
import { canZoom, Lightbox, MAX_ZOOM, zoomWidth } from './lightbox'

/** 造一个壳:一块"对话区" + 一个浮层宿主。 */
function mount(deps?: ConstructorParameters<typeof Lightbox>[1]): {
  box: HTMLElement
  host: HTMLElement
  lb: Lightbox
} {
  document.body.innerHTML = '<div id="box"></div><div id="host"></div>'
  const box = document.getElementById('box') as HTMLElement
  const host = document.getElementById('host') as HTMLElement
  const lb = new Lightbox(host, deps)
  lb.wire(box)
  return { box, host, lb }
}

const shot = (id: string): string => `<span class="shots"><img class="shot" data-img="${id}"></span>`

describe('点缩略图', () => {
  it('点一下就开,src 用已经取回来的那张', () => {
    const { box, host, lb } = mount({ cached: () => 'blob:x', fetch: async () => null })
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    expect(lb.isOpen()).toBe(true)
    expect(host.hidden).toBe(false)
    expect((host.querySelector('.lbox__img') as HTMLImageElement).getAttribute('src')).toBe('blob:x')
  })

  // ★ 图可能落在工具卡里,而工具卡的展开/收起是委托在**更靠里**的 #chat 上 —— 所以这一下
  //   必须在捕获阶段就掐断(冒泡阶段拦已经晚了:那张卡先收到,大图开了、卡也折了)。
  it('里层那条委托一次都收不到(否则点开大图会顺手把工具卡折起来)', () => {
    const { box } = mount({ cached: () => 'blob:x' })
    box.innerHTML = `<div id="chat"><div class="tl tl--tool">${shot('abc')}</div></div>`
    const inner = vi.fn()
    ;(box.querySelector('#chat') as HTMLElement).addEventListener('click', inner)
    ;(box.querySelector('.shot') as HTMLElement).click()
    expect(inner).not.toHaveBeenCalled()
  })

  it('点在图以外的地方什么都不发生', () => {
    const { box, lb } = mount({ cached: () => 'blob:x' })
    box.innerHTML = '<div class="tl">她说了句话</div>'
    ;(box.querySelector('.tl') as HTMLElement).click()
    expect(lb.isOpen()).toBe(false)
  })
})

describe('还没取回来的那张', () => {
  it('先说"正在取图",取回来再换上 —— 不给一块黑屏', async () => {
    let give: (u: string | null) => void = () => {}
    const { box, host, lb } = mount({
      cached: () => null,
      fetch: () => new Promise<string | null>((r) => (give = r))
    })
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    const say = host.querySelector('.lbox__say') as HTMLElement
    expect(say.textContent).toContain('正在取')
    expect((host.querySelector('.lbox__img') as HTMLImageElement).hidden).toBe(true)

    give('blob:late')
    await Promise.resolve()
    expect((host.querySelector('.lbox__img') as HTMLImageElement).getAttribute('src')).toBe('blob:late')
    expect(say.textContent).toBe('')
    expect(lb.isOpen()).toBe(true)
  })

  // ★ 取不回来 ≠ 图是空的。一块黑屏读起来像 app 坏了,而真相是"这张在电脑上"。
  it('取不回来就说清楚', async () => {
    const { box, host } = mount({ cached: () => null, fetch: async () => null })
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    await Promise.resolve()
    await Promise.resolve()
    expect((host.querySelector('.lbox__say') as HTMLElement).textContent).toContain('取不回来')
  })

  it('慢回来的那张不许盖掉已经关掉的浮层', async () => {
    let give: (u: string | null) => void = () => {}
    const { box, host, lb } = mount({
      cached: () => null,
      fetch: () => new Promise<string | null>((r) => (give = r))
    })
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    lb.close()
    give('blob:late')
    await Promise.resolve()
    expect(lb.isOpen()).toBe(false)
    expect(host.hidden).toBe(true)
    expect((host.querySelector('.lbox__img') as HTMLImageElement).hidden).toBe(true)
  })
})

describe('关掉', () => {
  it('点图外那圈黑的就关', () => {
    const { box, host, lb } = mount({ cached: () => 'blob:x' })
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    ;(host.querySelector('.lbox__pane') as HTMLElement).click()
    expect(lb.isOpen()).toBe(false)
    expect(host.hidden).toBe(true)
  })

  it('✕ 也关(放大之后图铺满整屏,"图外那圈黑的"可能一点都不剩)', () => {
    const { box, host, lb } = mount({ cached: () => 'blob:x' })
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    ;(host.querySelector('.lbox__x') as HTMLElement).click()
    expect(lb.isOpen()).toBe(false)
  })

  it('关掉时把 src 放掉 —— 解码后的位图是按 <img> 挂着的', () => {
    const { box, host, lb } = mount({ cached: () => 'blob:x' })
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    lb.close()
    expect((host.querySelector('.lbox__img') as HTMLImageElement).hasAttribute('src')).toBe(false)
  })

  it('Esc 也关(这份页面在电脑浏览器里也开)', () => {
    const { box, lb } = mount({ cached: () => 'blob:x' })
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(lb.isOpen()).toBe(false)
  })

  it('close() 说得出本来开没开(手势层要知道这一下有没有被它吃掉)', () => {
    const { box, lb } = mount({ cached: () => 'blob:x' })
    expect(lb.close()).toBe(false)
    box.innerHTML = shot('abc')
    ;(box.querySelector('.shot') as HTMLElement).click()
    expect(lb.close()).toBe(true)
  })
})

describe('放大那一档', () => {
  it('三倍,但不越过原图', () => {
    expect(zoomWidth(3000, 360)).toBe(360 * MAX_ZOOM)
    // ★ 原图只有 500px 宽:撑到 1080 就是在放大马赛克,那不是更清楚,是更糊。
    expect(zoomWidth(500, 360)).toBe(500)
  })

  // ★ 量不到原图宽(还没解码完 / jsdom)时**别猜**:猜错就是把一张糊图撑到三倍。
  it('量不到尺寸 ⇒ 不放大', () => {
    expect(zoomWidth(0, 360)).toBe(0)
    expect(zoomWidth(3000, 0)).toBe(0)
    expect(zoomWidth(Number.NaN, 360)).toBe(0)
    expect(canZoom(0, 360)).toBe(false)
  })

  // 图本来就比屏幕小 ⇒ 放大没有收益,那一下当"关掉"(见 tapImage),
  // 而不是留一个点了不动的手势。
  it('本来就比屏幕小 ⇒ 不值得放大', () => {
    expect(canZoom(300, 360)).toBe(false)
    expect(canZoom(370, 360)).toBe(false) // 收益不到 8% 也不值
    expect(canZoom(3000, 360)).toBe(true)
  })
})
