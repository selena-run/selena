// preload 的类型守卫 —— 主进程推给页面的每条事件都要先过这里。
//
// 为什么这个 81 行的小文件值得一支测试,而同目录另外 20 个文件不值:那 20 个是「把
// `ipcRenderer` 包一层」的桥工厂,逻辑量为零;而这里是**唯一会把数据扔掉**的地方。
// 扔掉的方式还特别安静 —— 认不出的 `kind` 在到达渲染层之前就没了,没有报错、没有日志,
// 现场表现只是"这个新功能在界面上没反应",栈里一个字都不会提到 guards。
//
// 于是这支测试分两半:
//   ① 行为 —— 每个合法 kind 都放行、每种畸形都拒绝;
//   ② 约定 —— 三份 `*_EVENT_KINDS` 和它们各自的 union **逐字对齐**。第 ② 半看着像是在
//      重复 tsc 的工作(`Record<X['kind'], true>` 已经双向卡死了穷尽性),但它卡的是另一件
//      事:那三个常量都是 `Object.keys(表) as readonly X['kind'][]` —— **`as` 是没有检查的
//      断言**。哪天有人图省事把 `Object.keys(表)` 换回手写数组,tsc 一声不吭,而事件又开始
//      被静默丢掉。源码文本测试是这条断言唯一的守卫,同 notify.test.ts 的「约定」段。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { AGENT_EVENT_KINDS } from '../shared/agent'
import { TASK_EVENT_KINDS } from '../shared/tasks'
import { BUTLER_EVENT_KINDS } from '../shared/butler'
import { isAgentEvent, isAgentQuestion, isButlerEvent, isPermissionRequest, isTaskEvent } from './guards'

describe('isAgentEvent', () => {
  it('联合里的每一个 kind 都放行 —— 漏一个就是那一类事件在界面上彻底消失', () => {
    const rejected = AGENT_EVENT_KINDS.filter((kind) => !isAgentEvent({ kind, runId: 'r1' }))
    expect(rejected, '这些 kind 被守卫吃掉了').toEqual([])
  })

  it('runId 缺席或不是字符串就拒 —— 并发/重放的那几轮全靠它归属', () => {
    expect(isAgentEvent({ kind: 'busy' })).toBe(false)
    expect(isAgentEvent({ kind: 'busy', runId: 42 })).toBe(false)
    expect(isAgentEvent({ kind: 'busy', runId: null })).toBe(false)
  })

  it('不认识的 kind 拒', () => {
    expect(isAgentEvent({ kind: 'assistant-txet', runId: 'r1' })).toBe(false) // 拼错
    expect(isAgentEvent({ kind: '', runId: 'r1' })).toBe(false)
    expect(isAgentEvent({ runId: 'r1' })).toBe(false)
  })

  it('压根不是对象的拒 —— 别让 null 走到 .kind 那一步', () => {
    for (const junk of [null, undefined, 'busy', 42, true]) expect(isAgentEvent(junk)).toBe(false)
  })

  it('数组不算 —— typeof [] 也是 object,只有 kind/runId 才拦得住它', () => {
    expect(isAgentEvent([])).toBe(false)
  })
})

describe('isTaskEvent / isButlerEvent', () => {
  it('各自联合里的每个 kind 都放行', () => {
    expect(TASK_EVENT_KINDS.filter((kind) => !isTaskEvent({ kind }))).toEqual([])
    expect(BUTLER_EVENT_KINDS.filter((kind) => !isButlerEvent({ kind }))).toEqual([])
  })

  it('两边的 kind 不许串台 —— change 是巧合的同名,dangling-clock / attention 不是', () => {
    expect(isTaskEvent({ kind: 'attention' })).toBe(false)
    expect(isButlerEvent({ kind: 'dangling-clock' })).toBe(false)
  })

  it('畸形一律拒(这两条不看 runId —— 它们的事件里本来就没有)', () => {
    for (const junk of [null, undefined, 'change', 42, {}, []]) {
      expect(isTaskEvent(junk)).toBe(false)
      expect(isButlerEvent(junk)).toBe(false)
    }
  })
})

describe('isPermissionRequest / isAgentQuestion', () => {
  it('三个字段齐了才算权限请求', () => {
    expect(isPermissionRequest({ requestId: 'p1', title: '写文件', summary: 'a.ts' })).toBe(true)
    expect(isPermissionRequest({ requestId: 'p1', title: '写文件' })).toBe(false) // 少 summary
    expect(isPermissionRequest({ requestId: 'p1', title: 1, summary: 'a.ts' })).toBe(false)
    for (const junk of [null, undefined, 'p1', []]) expect(isPermissionRequest(junk)).toBe(false)
  })

  it('提问要有 requestId 和一个数组 questions', () => {
    expect(isAgentQuestion({ requestId: 'q1', questions: [] })).toBe(true)
    expect(isAgentQuestion({ requestId: 'q1', questions: {} })).toBe(false)
    expect(isAgentQuestion({ questions: [] })).toBe(false)
    for (const junk of [null, undefined, 'q1', []]) expect(isAgentQuestion(junk)).toBe(false)
  })
})

// ── 约定:三份 kind 清单和它们的 union 逐字对齐 ────────────────────────────────
describe('约定', () => {
  /**
   * 从源码里把某个联合的全部 `kind` 字面量抽出来。
   *
   * 只扫 `export type X =` 到那份 kind 表(`const X_KIND_TABLE`)之间的那一段 —— 表自己写的是
   * `session: true` 这种裸键,不带 `kind:`,不会混进来;而联合之后的 payload interface 里也没有
   * `kind:` 字段。两个变体形状都要认:单行的 `| { kind: 'x'; … }` 和跨行的 `| {\n  kind: 'usage'`。
   */
  const kindsOf = (file: string, unionName: string, tableName: string): string[] => {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    const from = src.indexOf(`export type ${unionName} =`)
    const to = src.indexOf(`const ${tableName}`)
    expect(from, `${file} 里找不到 ${unionName} 的定义`).toBeGreaterThanOrEqual(0)
    expect(to, `${file} 里找不到 ${tableName}`).toBeGreaterThan(from)
    return [...src.slice(from, to).matchAll(/\bkind: '([^']+)'/g)].map((m) => m[1]).sort()
  }

  it('AGENT_EVENT_KINDS == AgentEvent 联合的全部 kind', () => {
    expect([...AGENT_EVENT_KINDS].sort()).toEqual(
      kindsOf('../shared/agent-events.ts', 'AgentEvent', 'AGENT_EVENT_KIND_TABLE')
    )
  })

  it('TASK_EVENT_KINDS == TaskEvent 联合的全部 kind', () => {
    expect([...TASK_EVENT_KINDS].sort()).toEqual(kindsOf('../shared/tasks.ts', 'TaskEvent', 'TASK_EVENT_KIND_TABLE'))
  })

  it('BUTLER_EVENT_KINDS == ButlerEvent 联合的全部 kind', () => {
    expect([...BUTLER_EVENT_KINDS].sort()).toEqual(
      kindsOf('../shared/butler.ts', 'ButlerEvent', 'BUTLER_EVENT_KIND_TABLE')
    )
  })

  it('guards.ts 里不许再出现手抄的 kind 字面量 —— 清单只有一份', () => {
    const src = readFileSync(new URL('./guards.ts', import.meta.url), 'utf8')
    // 注释里点名某个 kind 是可以的(它就该解释自己在守什么),这里只看代码行。
    const code = src
      .split('\n')
      .filter((l) => {
        const t = l.trimStart()
        return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
      })
      .join('\n')
    const all = [...AGENT_EVENT_KINDS, ...TASK_EVENT_KINDS, ...BUTLER_EVENT_KINDS]
    const copied = all.filter((kind) => code.includes(`'${kind}'`))
    expect([...new Set(copied)], '这些字面量该从 shared 的 *_EVENT_KINDS 来').toEqual([])
  })
})
