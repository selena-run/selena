// 草稿纸 / 待办 / magit 这三块"铺满主区"的浮窗可能同时开着(草稿纸不像待办/magit 那样
// 点外面会关自己),而它们的 z-index 原来是写死的静态分级 —— 草稿纸固定 `--z-modal + 1`,
// 另外两个固定 `--z-modal`,于是不管谁后触发,草稿纸永远盖在最上面(用户 2026-09-20 实测
// 报的:草稿纸盖住待办、也盖住秘书面板)。
//
// 这里改成"最近打开 / 重新聚焦的那个盖在最上面",和 emacs-scroll.ts 的"最近挂载的接管
// 翻屏"是同一种栈式先例(那边解决的是"谁接管键盘",这边要解决的是"谁的 z 更高",机制不同
// 但思路是同一个:一个模块级计数器,谁被摸过就盖章一个新序号)。
//
// ⚠️ 2026-09-21 修过一次真的事故:第一版把序号直接**加**在 `--z-modal` 上
// (`calc(var(--z-modal) + N)`),N 是从不清零的全局计数器。待办/草稿纸/magit 只要被摸过
// 一次(哪怕只是打开时自动 focus 一下,或者面板内部随手点一下触发的 focusin 冒泡)就会
// 严格高于裸的 `--z-modal`——而 `.perm-overlay`(设置/权限确认/登录/通知)也钉在这同一个
// 裸值上。于是"待办开着的时候点设置齿轮"必然被待办自己的 `.tv-stream` 挡住点击
// (AT6/AT8 撞上的真根因,设计文档 当时标成"未查明根因"
// 就是这个)。这类真正阻塞式的模态必须**永远**盖过这三块工作区浮层,不看谁摸得更晚。
//
// 现在的写法反过来:只在**减法**这一侧、且限定在 `[-CAP, -1]` 这一小段里排序 —— 三个
// 身份互相之间该谁盖谁不变,但**上限**锁死在 `--z-modal - 1`,永远够不到裸的 `--z-modal`
// 本身,更够不到 `.perm-overlay` 之上那些 `--z-modal + 1` / `+2`(`.helm` / `.lightbox` /
// `.minibuf` 等)。真正要在这三者之上的东西不用改一行。
//
// ⚠️ 只管这三者互相之间的前后关系,不改变它们和别的分级(--z-anchored / --z-drawer /
// --z-popover / --z-hud 等)的相对高低。

import { useEffect, useSyncExternalStore, type RefObject } from 'react'

// 生产环境只有四个身份会调这个 hook('scratch' / 'tasks' / 'magit' / 'agedit')。
// ⚠️ CAP 不能小于身份的个数:被挤出去的那个退回裸的 `--z-modal`,反而盖在所有人上面。
// 这里故意不写死那张名单——只按"最近摸过的 CAP 个"留痕,超出的自动踢掉最老的一个。这样上限天然锁在
// CAP,不用假设调用方只会传那三个字符串。
const CAP = 4
const touchedAt = new Map<string, true>() // Map 的插入序就是"从旧到新"的排位,不用另开计数器
const listeners = new Set<() => void>()

function touch(id: string): void {
  touchedAt.delete(id)
  touchedAt.set(id, true)
  if (touchedAt.size > CAP) {
    const oldest = touchedAt.keys().next().value
    if (oldest !== undefined) touchedAt.delete(oldest)
  }
  listeners.forEach((fn) => fn())
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** 0-based,越大越新;从没被摸过(或者被挤出 CAP 之外)返回 -1。 */
function rank(id: string): number {
  return [...touchedAt.keys()].indexOf(id)
}

/**
 * @param id 固定名字('scratch' / 'tasks' / 'magit'),同一个 id 反复调用只留一份计数。
 * @param active 这一层此刻是不是**看得见**——不是"挂载着"。`tasks-stage` 是常驻挂载、
 *   收起时只靠 CSS 隐藏的那种,这里要传 `tasksUp` 那种"看得见"的信号,不能传挂载信号,
 *   否则它一旦第一次开过就会永远占着最高的序号。
 * @param containerRef 这一层的最外层容器 —— 焦点重新落回它内部时也该顶到最前
 *   (两个都开着、点回其中一个的场景;草稿纸没有遮罩,点得进去)。
 * @returns 直接喂给 `style.zIndex` 的字符串。没被摸过时退回裸的 `--z-modal`,
 *   和这三者原来的静态基准一致;摸过之后落在 `--z-modal` 之下的一小段,越新越接近
 *   `--z-modal`(但永远够不到)。
 */
export function useFrontZIndex(id: string, active: boolean, containerRef: RefObject<HTMLElement | null>): string {
  const r = useSyncExternalStore(subscribe, () => rank(id))
  useEffect(() => {
    if (!active) return
    touch(id)
    const el = containerRef.current
    if (!el) return
    const onFocusIn = (): void => touch(id)
    el.addEventListener('focusin', onFocusIn)
    return () => el.removeEventListener('focusin', onFocusIn)
  }, [id, active, containerRef])
  return r >= 0 ? `calc(var(--z-modal) - ${CAP - r})` : 'var(--z-modal)'
}
