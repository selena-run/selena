// 把「这份文档里有几个输入框带着没发出去的东西」报给主进程 —— ⌘Q 那句确认要数它
// (main/quit-guard.ts;用户 2026-11-07 拍板的 UX-2 ①)。
//
// 草稿只住在渲染层、不落盘,主进程不被告知就不知道。走**推**不走**问**:主进程退出那一刻同步
// 读自己记着的数,渲染层挂死或者根本没有窗口时,退出也不会卡在一个等不到的回答上
// (契约全文在 shared/api/system.ts 的 reportDrafts)。
//
// 只在**数变了**时发一次 IPC。模块级的 `last` 跟着文档生灭:重新载入 = 模块重新求值 = `last`
// 清空 ⇒ 挂载时那一次初值一定发得出去,把主进程那边上一份文档留下的旧数盖掉。

import type { DraftSource } from '../../shared/api'
import type { ComposerDraft } from './chat-types'

const last = new Map<DraftSource, number>()

export function reportDraftCount(source: DraftSource, count: number): void {
  if (last.get(source) === count) return
  last.set(source, count)
  window.api.closeGuard.reportDrafts(source, count)
}

/**
 * 这份草稿值不值得为它拦一次 ⌘Q。
 *
 * ⚠️ 和 blank-tab.ts 的 `draftHasContent` **刻意不同**的一处:正文只有空白(一个空格、一个回车)
 *    不算。那边问的是"顶掉这个标签会不会丢东西"(丢一个空格也是丢,宁严);这边问的是"值不值得
 *    打断一次退出"—— 为一个残留的回车弹框是纯打扰。秘书面板那份判据(butler-hub 的 `hold`)
 *    也是 trim 过的,两边一致。图片 / 附件照旧任何一样都算。
 */
export function draftWorthKeeping(d: ComposerDraft | undefined): boolean {
  return !!d && (d.input.trim() !== '' || d.images.length > 0 || d.atts.length > 0)
}

/**
 * App 的 draftsRef 用的那张表:和 `Map` 一模一样,只是每次 set / delete / clear 之后
 * (攒到同一个微任务里)重数一遍、数变了就报。
 *
 * 为什么包在表上而不是在各个写入点各报一次:写入点有好几处 —— 输入区每次渲染写回
 * (chat-views 的 Composer)、关标签时删(closeTab)、⌘⇧T 还原时放回(restoreClosedAt),
 * 以后还会多。漏一处的表现是"框里说 2 个草稿,其实有 3 个",而没有任何报错 —— 会低报的
 * 计数比没有计数更坏。挂在表上就一处都漏不了。
 *
 * 输入区是**在渲染函数里**写这张表的(写 ref 不触发渲染,见 App.tsx draftsRef 的头注),所以
 * 这里绝不能同步发 IPC —— 攒到微任务里,同一轮渲染里的多次写入只数一次;数没变就什么都不发,
 * 敲键时每一下都只是一次 Map 遍历。
 */
export class ReportingDraftMap extends Map<string, ComposerDraft> {
  private scheduled = false

  constructor(private readonly source: DraftSource) {
    super()
  }

  /** 挂载时调一次:报初值(重载之后主进程那边的旧数靠这一下盖掉)。 */
  reportNow(): void {
    let n = 0
    for (const d of this.values()) if (draftWorthKeeping(d)) n++
    reportDraftCount(this.source, n)
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      this.reportNow()
    })
  }

  override set(key: string, value: ComposerDraft): this {
    super.set(key, value)
    this.schedule()
    return this
  }

  override delete(key: string): boolean {
    const had = super.delete(key)
    if (had) this.schedule()
    return had
  }

  override clear(): void {
    super.clear()
    this.schedule()
  }
}
