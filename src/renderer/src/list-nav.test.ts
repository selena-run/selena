import { describe, it, expect } from 'vitest'
import { listNavKey, moveActive, moveGridVertical, moveRowCursor, pageRowIndex, rowNavKey } from './list-nav'

/** 造一记按键(只带 listNavKey 真正会看的那几个字段)。 */
const key = (k: string, mods: { ctrl?: boolean; meta?: boolean; alt?: boolean; shift?: boolean } = {}) => ({
  key: k,
  ctrlKey: mods.ctrl === true,
  metaKey: mods.meta === true,
  altKey: mods.alt === true,
  shiftKey: mods.shift === true
})

describe('listNavKey — ↑↓ 与 emacs 的 ⌃N/⌃P', () => {
  it('方向键照旧', () => {
    expect(listNavKey(key('ArrowDown'))).toBe('next')
    expect(listNavKey(key('ArrowUp'))).toBe('prev')
  })

  it('⌃N / ⌃P 等同于下 / 上(大小写都算 —— ⇧ 不按也可能拿到大写 key)', () => {
    expect(listNavKey(key('n', { ctrl: true }))).toBe('next')
    expect(listNavKey(key('p', { ctrl: true }))).toBe('prev')
    expect(listNavKey(key('N', { ctrl: true }))).toBe('next')
  })

  it('裸 n / p 不算 —— 否则在输入框里打字就跳选中项了', () => {
    expect(listNavKey(key('n'))).toBeNull()
    expect(listNavKey(key('p'))).toBeNull()
  })

  it('带别的修饰键的不算(⌘N 新建、⌃⇧N 留给别人)', () => {
    expect(listNavKey(key('n', { meta: true }))).toBeNull()
    expect(listNavKey(key('n', { ctrl: true, shift: true }))).toBeNull()
    expect(listNavKey(key('p', { ctrl: true, alt: true }))).toBeNull()
    // ⌘P 是"打开这个浮层"的键,不该在浮层里再被当成"上一个"。
    expect(listNavKey(key('p', { meta: true }))).toBeNull()
  })

  it('别的键一律不接管', () => {
    expect(listNavKey(key('Enter'))).toBeNull()
    expect(listNavKey(key('Escape'))).toBeNull()
    expect(listNavKey(key('v', { ctrl: true }))).toBeNull() // ⌃V 是「下一屏」
  })
})

describe('rowNavKey — ←→ 与 emacs 的 ⌃F/⌃B', () => {
  it('方向键', () => {
    expect(rowNavKey(key('ArrowRight'))).toBe('next')
    expect(rowNavKey(key('ArrowLeft'))).toBe('prev')
  })

  it('⌃F / ⌃B 等同于右 / 左', () => {
    expect(rowNavKey(key('f', { ctrl: true }))).toBe('next')
    expect(rowNavKey(key('b', { ctrl: true }))).toBe('prev')
    expect(rowNavKey(key('F', { ctrl: true }))).toBe('next')
  })

  it('裸 f / b 不算', () => {
    expect(rowNavKey(key('f'))).toBeNull()
    expect(rowNavKey(key('b'))).toBeNull()
  })

  it('带别的修饰键的不算(⌘F 是查找,不是行导航)', () => {
    expect(rowNavKey(key('f', { meta: true }))).toBeNull()
    expect(rowNavKey(key('b', { ctrl: true, shift: true }))).toBeNull()
  })

  it('★ 两根轴互不相认 —— 这是"轴由调用方选"这条决定的闸', () => {
    // ↑↓ 不是横排的导航键(横排组里它另有含义:离开这一组,见 menuNavKeyDown)。
    expect(rowNavKey(key('ArrowUp'))).toBeNull()
    expect(rowNavKey(key('n', { ctrl: true }))).toBeNull()
    // ←→ 不是竖列表的导航键(文件树用它展开/收起目录)。
    expect(listNavKey(key('ArrowRight'))).toBeNull()
    expect(listNavKey(key('f', { ctrl: true }))).toBeNull()
  })
})

describe('moveActive — 钳在两端,不环绕', () => {
  it('走一步', () => {
    expect(moveActive(0, 'next', 3)).toBe(1)
    expect(moveActive(2, 'prev', 3)).toBe(1)
  })

  it('到头就停(环绕会让人以为自己按错了)', () => {
    expect(moveActive(2, 'next', 3)).toBe(2)
    expect(moveActive(0, 'prev', 3)).toBe(0)
  })

  it('空列表恒为 0(别把游标留在 -1 上)', () => {
    expect(moveActive(0, 'next', 0)).toBe(0)
    expect(moveActive(5, 'prev', 0)).toBe(0)
  })

  it('一次走几格(⌃U N),走过头也停在头上', () => {
    expect(moveActive(1, 'next', 10, 5)).toBe(6)
    expect(moveActive(6, 'prev', 10, 5)).toBe(1)
    expect(moveActive(6, 'next', 10, 999)).toBe(9)
  })
})

describe('moveRowCursor — 光标可能还没落在任何一行上', () => {
  it('已经在某一行上:和 moveActive 一样', () => {
    expect(moveRowCursor(3, 7, 'next', 10)).toBe(4)
    expect(moveRowCursor(3, 7, 'prev', 10, 2)).toBe(1)
  })

  it('还没落下:头一步落到选中的那行,没有选中的就按方向落到一端', () => {
    expect(moveRowCursor(-1, 7, 'next', 10)).toBe(7)
    expect(moveRowCursor(-1, -1, 'next', 10)).toBe(0)
    expect(moveRowCursor(-1, -1, 'prev', 10)).toBe(9)
  })

  it('⌃U 3:落下算一步,剩下两步从那儿接着走', () => {
    expect(moveRowCursor(-1, 5, 'next', 10, 3)).toBe(7)
    expect(moveRowCursor(-1, -1, 'prev', 10, 3)).toBe(7)
    expect(moveRowCursor(-1, 5, 'next', 10, 0)).toBe(5)
  })

  it('负数反着走', () => {
    expect(moveRowCursor(5, -1, 'next', 10, -2)).toBe(3)
    expect(moveRowCursor(-1, -1, 'next', 10, -2)).toBe(8)
  })
})

describe('moveGridVertical — 多列网格的「下一行/上一行」,行是量出来的不是算出来的', () => {
  // 三行:第 0 行 3 列,第 1 行(下一组只剩 2 个)2 列,第 2 行 3 列。
  const rows = [
    [0, 1, 2],
    [3, 4],
    [5, 6, 7]
  ]

  it('同列走一行', () => {
    expect(moveGridVertical(0, 'next', rows)).toBe(3)
    expect(moveGridVertical(4, 'prev', rows)).toBe(1)
  })

  it('目标行比当前行短——钳到那一行最后一列,不是掉出数组', () => {
    // 下标 2 在第 0 行是第 3 列,第 1 行只有 2 列 → 钳到下标 4(第 1 行的最后一列)。
    expect(moveGridVertical(2, 'next', rows)).toBe(4)
  })

  it('到头就停(同 moveActive 的钳制惯例,不环绕)', () => {
    expect(moveGridVertical(6, 'next', rows)).toBe(6) // 已经是最后一行
    expect(moveGridVertical(1, 'prev', rows)).toBe(1) // 已经是第一行
  })

  it('step 就是翻页——一次跳好几行,越界钳到首/尾行', () => {
    expect(moveGridVertical(0, 'next', rows, 2)).toBe(5) // 第 0 行 → 第 2 行,同列
    expect(moveGridVertical(0, 'next', rows, 99)).toBe(5) // 跳过头,钳到最后一行同列
    expect(moveGridVertical(6, 'prev', rows, 99)).toBe(1) // 钳到第一行同列(第 1 列)
  })

  it('找不到这个下标落在哪一行——原样返回,不猜', () => {
    expect(moveGridVertical(999, 'next', rows)).toBe(999)
  })
})

describe('pageRowIndex — 翻一屏落在第几行(按行的实际位置,不假设等高)', () => {
  // 等高的十行,每行 20px。一屏 span = 100px ⇒ 跨 5 行。
  const even = [0, 20, 40, 60, 80, 100, 120, 140, 160, 180]

  it('等高列表:往下翻一屏 = 跨过 span 那么多像素', () => {
    expect(pageRowIndex(even, 0, 1, 100)).toBe(5)
    expect(pageRowIndex(even, 5, -1, 100)).toBe(0)
  })

  it('到头就停,不环绕(同 moveActive 的惯例)', () => {
    expect(pageRowIndex(even, 8, 1, 100)).toBe(9)
    expect(pageRowIndex(even, 9, 1, 100)).toBe(9)
    expect(pageRowIndex(even, 1, -1, 100)).toBe(0)
    expect(pageRowIndex(even, 0, -1, 100)).toBe(0)
  })

  // 不等高才是常态:第 1 行是一条带长备注的待办(高 200),一行就比一屏还高。
  const uneven = [0, 20, 220, 240, 260]

  it('不等高:按位置算,不是按"一屏几行"', () => {
    // 从第 0 行往下翻 100px:第 1 行(20)还在这一屏里,第 2 行(220)已经过去了。
    expect(pageRowIndex(uneven, 0, 1, 100)).toBe(1)
    // 从第 2 行往下翻 100px ⇒ 目标 320,后面三行都没到,钳到最后一行。
    expect(pageRowIndex(uneven, 2, 1, 100)).toBe(4)
  })

  it('一行比一屏还高时**至少挪一行** —— 否则 ⌃V 就是"按了没反应"', () => {
    // 第 1 行高 200 > 一屏 100:目标位置落回自己身上,但仍要走到第 2 行。
    expect(pageRowIndex(uneven, 1, 1, 100)).toBe(2)
    expect(pageRowIndex(uneven, 2, -1, 100)).toBe(1)
  })

  it('空列表 / 越界的 from —— 给 0 或钳住,不抛也不返回 -1', () => {
    expect(pageRowIndex([], 3, 1, 100)).toBe(0)
    expect(pageRowIndex(even, 99, 1, 100)).toBe(9)
    expect(pageRowIndex(even, -3, 1, 100)).toBe(5)
  })

  it('span 还没量出来(容器高度为 0)也要挪一行', () => {
    expect(pageRowIndex(even, 3, 1, 0)).toBe(4)
    expect(pageRowIndex(even, 3, -1, 0)).toBe(2)
  })
})
