import { describe, it, expect } from 'vitest'

import { makePreCompactHook } from './compact-hook'

type HookOut = { continue?: boolean; systemMessage?: string }

const run = async (payload: Record<string, unknown>): Promise<HookOut> => {
  const hook = makePreCompactHook()
  return (await hook(payload)) as HookOut
}

describe('makePreCompactHook', () => {
  it('别的事件一律放行,且**不带 systemMessage** —— 带了就等于给无关事件塞了一段摘要指示', async () => {
    const out = await run({ hook_event_name: 'PreToolUse', tool_name: 'Bash' })
    expect(out.continue).toBe(true)
    expect(out.systemMessage).toBeUndefined()
  })

  it('自动触发:给出保留清单', async () => {
    const out = await run({ hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null })
    expect(out.continue).toBe(true)
    // 清单的四类「必须留」各钉一个词,免得日后有人把某一条整段删掉还以为测试过。
    expect(out.systemMessage).toContain('没做完的改动计划')
    expect(out.systemMessage).toContain('正在调试的报错')
    expect(out.systemMessage).toContain('约束和拍板')
    expect(out.systemMessage).toContain('可以大胆丢弃')
  })

  it('手动 /compact 带的指示**不能回显** —— CLI 自己会拼,回显就出现两遍', async () => {
    // 这条是 2026-10-22 升 SDK 0.3.308 时反过来的:原来这里钉的是"必须拼回去",
    // 依据是"底层 newCustomInstructions 是替换不是合并"。反编译查实那句话是错的 ——
    // CLI 拿到 hook 的 output 之后还会过一个 `cpt(用户那句, hook的output)` 拼接函数
    // (0.3.259 叫 `izt`,函数体逐字相同)。证据和两条路径的版本差异见 compact-hook.ts 文件头。
    const out = await run({
      hook_event_name: 'PreCompact',
      trigger: 'manual',
      custom_instructions: '保留 monaco 那段光标实现'
    })
    // 核心断言:把回显逻辑加回来,这一条立刻红。
    expect(out.systemMessage).not.toContain('保留 monaco 那段光标实现')
    // 而我们该给的那份清单照常给 —— 不回显 ≠ 什么都不返回。
    expect(out.systemMessage).toContain('没做完的改动计划')
  })

  it('不管 custom_instructions 是什么,输出都只有那份清单(坏 payload 也不炸)', async () => {
    // hook 现在**完全不读** custom_instructions。这条同时盯着两件事:坏 payload 不抛,
    // 以及将来有人重新加回读取逻辑时,别忘了上面那条"不回显"的约束。
    const baseline = (await run({ hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null }))
      .systemMessage
    for (const junk of [undefined, 123, {}, [], '   ', '保留 X']) {
      const out = await run({ hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: junk })
      expect(out.systemMessage).toBe(baseline)
    }
  })
})
