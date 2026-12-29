// 秘书系统提示的**片段登记表**(插件化 1b:核心人设不提任何厂商)。
//
// `buildButlerToolGuide` 只写核心自己的那几行(待办、记忆、规矩、联网…);外部来源(消息、日历、
// 监控、代码评审……)各自登记自己那几行,按**槽位**插进指引里固定的位置。登记它的是插件的
// `prompt` 贡献(插件宿主按清单登记)。
//
// 片段拿到的只有一个 `allow(tool)`:能不能调某个工具**问判定层**(decideButlerTool),片段
// 照答案改口。别让片段自己猜档位 —— 说错的代价是她去试被拒的工具(白烧一个回合 + 一串红卡)。

/**
 * 槽位 = 指引里的固定位置(顺序即指引里的先后):
 *  · `tasks`   —— 待办清单那几条规矩的末尾(只在她能改清单时才排进去);
 *  · `inbox`   —— 「记待办」之后、「待裁决」之前:往待裁决里送候选的那些来源;
 *  · `sources` —— 核心能力(记忆 / 规矩 / 翻历史 / 技能)之后:外部来源各自的工具说明。
 */
export type PromptSlot = 'tasks' | 'inbox' | 'sources'

export interface PromptFragmentCtx {
  /** 这一档下这个工具放不放行(判定层的答案,不是档位名)。 */
  allow: (tool: string) => boolean
}

export type PromptFragment = (ctx: PromptFragmentCtx) => string[]

interface Entry {
  slot: PromptSlot
  fn: PromptFragment
}

const fragments = new Map<string, Entry>()

/**
 * 登记一段。`id` 唯一;同 id 重登覆盖(模块重载时旧的本来就该作废)。返回注销函数。
 * 同一槽位里按**登记先后**排。
 */
export function registerPromptFragment(id: string, slot: PromptSlot, fn: PromptFragment): () => void {
  const entry = { slot, fn }
  fragments.delete(id) // 重登挪到末尾,和"登记先后"一致
  fragments.set(id, entry)
  return () => {
    if (fragments.get(id) === entry) fragments.delete(id)
  }
}

/** 某个槽位当前该插进去的那些行。片段抛错 ⇒ 跳过它(一个来源坏了不许拖垮整份提示)。 */
export function promptFragments(slot: PromptSlot, ctx: PromptFragmentCtx): string[] {
  const out: string[] = []
  for (const [id, e] of fragments) {
    if (e.slot !== slot) continue
    try {
      out.push(...e.fn(ctx))
    } catch (err) {
      console.error('[butler:prompt] 片段出错,已跳过', id, err)
    }
  }
  return out
}

/** 测试用:清空登记。 */
export function resetPromptFragmentsForTest(): void {
  fragments.clear()
}
