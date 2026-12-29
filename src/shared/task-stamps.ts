// 待办上的**图章**:插件声明「我派生的这枚标签画成图章」(`ctx.tasks.mirrorTags.stamps`,第 4 期 4.8),
// 界面三处(待办行 / 秘书面板「今天」/ 待办详情)按这里的一句话判。
//
// 核心不认识任何具体的标签(原来写死在这儿的那枚会议状态标签挪进了会议室插件):没装 / 没在跑的插件 = 名单里没有它 =
// 那枚标签照常显示成 `#标签`,不需要任何开关。

/** 一枚图章的显示口径(`TagStampView` 的子集,手机端以后要用也只需要这几个字段)。 */
export interface TagStamp {
  tag: string
  label: string
  hint?: string
}

/**
 * 这条待办上该画哪几枚图章(按待办自己 `tags` 里的顺序)。
 *
 * 为什么要一句共享的话:同一个事实要在三处显示,而这三处都得**同时**做两件相反的事 —— 画图章、并把那枚
 * 文字标签从标签列里滤掉(一个事实两个说法,窄栏下还会一个先消失一个还留着)。判据分散在三处 = 早晚有一处忘了滤。
 *
 * 刻意只认镜像待办(`task.mirror` 有值):图章标签是插件按自己的库**派生**到镜像待办上的(`mirrorTags.set`
 * 只碰镜像待办)。用户自己在手建待办上打一个同名标签是他的自由,那就照常显示成一枚普通标签。
 */
export function taskStamps(
  task: { tags?: readonly string[]; mirror?: unknown } | null | undefined,
  stamps: readonly TagStamp[]
): TagStamp[] {
  if (!task?.mirror || !task.tags?.length || !stamps.length) return []
  const out: TagStamp[] = []
  for (const t of task.tags) {
    const s = stamps.find((x) => x.tag === t)
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/** `tag` 是不是这条待办上被画成图章的那枚(标签列要把它滤掉)。 */
export function isStampedTag(tag: string, drawn: readonly TagStamp[]): boolean {
  return drawn.some((s) => s.tag === tag)
}
