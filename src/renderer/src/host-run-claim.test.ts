// 配对这件事没有第二次机会:接错了,人看到的是**另一条命令**的实时输出 —— 而且看不出来。
// 所以这支测试钉的全是"会接错"的形状,而不是快乐路径本身。
import { describe, expect, it } from 'vitest'
import { HOST_EXEC_MCP_TOOL } from '../../shared/host-exec'
import type { HostSyncPhase } from '../../shared/host-exec'
import { emptyTab } from './chat-log'
import type { ChatItem, HostRunSignal, Tab } from './chat-types'
import {
  claimHostRun,
  claimPendingHostRuns,
  hostRunClaimIndex,
  markHostRunDetachedIfAlive,
  markHostRunExit
} from './host-run-claim'

let nextId = 0

/** 一张宿主执行的工具卡。`detail` 照 main 那边的真形状造(`JSON.stringify(input, null, 2)`)。 */
function card(command: string, o: { done?: boolean; tool?: string; noDetail?: boolean } = {}): ChatItem {
  return {
    id: (nextId += 1),
    kind: 'tool',
    toolUseId: `tu-${nextId}`,
    label: '外部工具…',
    tool: o.tool ?? HOST_EXEC_MCP_TOOL,
    ...(o.noDetail ? {} : { detail: JSON.stringify({ command, why: '跑一下' }, null, 2) }),
    done: o.done === true
  }
}

/** 「pty 起来了」那条(`hostExec:tab` 折出来的)。 */
function run(command: string, termId = 'hostexec-t1-1'): HostRunSignal {
  return { runId: 't1', command, patch: { termId } }
}

/** 「同步那一步」那条(`hostExec:sync` 折出来的)—— 它在 termId 存在之前就发得出来。 */
function sync(command: string, phase: HostSyncPhase): HostRunSignal {
  return { runId: 't1', command, patch: { sync: phase } }
}

function tabWith(items: ChatItem[]): Tab {
  return { ...emptyTab('t1', 'p1'), items }
}

const toolAt = (t: Tab, i: number): Extract<ChatItem, { kind: 'tool' }> => t.items[i] as Extract<ChatItem, { kind: 'tool' }>

describe('hostRunClaimIndex', () => {
  it('命令全文对得上的那张,哪怕它不是最近的一张', () => {
    const items = [card('npm run build'), card('npm run e2e')]
    expect(hostRunClaimIndex(items, 'npm run build')).toBe(0)
  })

  it('前 38 字相同的两条命令不会串台(label 截断版当键就会串)', () => {
    const a = 'node e2e/really-long-named-probe.mjs --only=a'
    const b = 'node e2e/really-long-named-probe.mjs --only=b'
    expect(a.slice(0, 38)).toBe(b.slice(0, 38)) // ← 前提:label 那一版确实分不开
    const items = [card(a), card(b)]
    expect(hostRunClaimIndex(items, a)).toBe(0)
    expect(hostRunClaimIndex(items, b)).toBe(1)
  })

  it('命令里有引号/换行也对得上(两边同一套 JSON 转义)', () => {
    const cmd = 'sh -c "echo \'x\'\nexit 1"'
    expect(hostRunClaimIndex([card(cmd)], cmd)).toBe(0)
  })

  it('跑完的卡、别的工具的卡,都不认', () => {
    expect(hostRunClaimIndex([card('npm run build', { done: true })], 'npm run build')).toBe(-1)
    expect(hostRunClaimIndex([card('npm run build', { tool: 'Bash' })], 'npm run build')).toBe(-1)
  })

  it('已经有主的卡:同一路的后续消息认它,别路的一概不认', () => {
    const claimed = claimHostRun(tabWith([card('npm run build')]), sync('npm run build', { phase: 'syncing' }))
    // 同一路(命令相同、还没 termId)⇒ 后到的 termId 要合并进这张卡。
    expect(hostRunClaimIndex(claimed.items, 'npm run build', 'hostexec-t1-1')).toBe(0)
    // 另一条命令 ⇒ 这张卡有主了,不当兜底给别人。
    expect(hostRunClaimIndex(claimed.items, 'npm run e2e')).toBe(-1)
    // 两边都报了 termId 却不是同一个 ⇒ 明确是另一路。
    const withTerm = claimHostRun(claimed, run('npm run build', 'hostexec-t1-1'))
    expect(hostRunClaimIndex(withTerm.items, 'npm run build', 'hostexec-t1-9')).toBe(-1)
  })

  it('termId 一模一样 ⇒ 当场认它,哪怕卡已经 done(转后台那种)', () => {
    let t = claimHostRun(tabWith([card('npm run build')]), run('npm run build'))
    t = { ...t, items: [{ ...toolAt(t, 0), done: true }] }
    expect(hostRunClaimIndex(t.items, 'npm run build', 'hostexec-t1-1')).toBe(0)
  })

  it('同一条命令又跑了一遍 ⇒ 新卡优先,不并进上一路那张', () => {
    const first = claimHostRun(tabWith([card('npm run build')]), sync('npm run build', { phase: 'synced', ms: 800 }))
    const items = [...first.items, card('npm run build')]
    expect(hostRunClaimIndex(items, 'npm run build')).toBe(1)
  })

  it('对不上就退回最近那张没主的卡 —— 但不跨过一张明确对得上的', () => {
    const items = [card('npm run build'), card('npm run e2e')]
    expect(hostRunClaimIndex(items, '谁都对不上')).toBe(1)
    // `detail` 缺席(从别处恢复出来的记录)⇒ 只能走兜底那一档。
    expect(hostRunClaimIndex([card('npm run build', { noDetail: true })], 'npm run build')).toBe(0)
    // 老版本 main 不给 command ⇒ 同上,不该因为键是空串就整条不认。
    expect(hostRunClaimIndex(items, '')).toBe(1)
  })

  it('一张卡都没有 ⇒ -1(交给待认领队列)', () => {
    expect(hostRunClaimIndex([], 'npm run build')).toBe(-1)
  })
})

describe('claimHostRun / claimPendingHostRuns:双向认领', () => {
  it('卡先到 ⇒ 当场挂上,不进队列', () => {
    const t = claimHostRun(tabWith([card('npm run build')]), run('npm run build'))
    expect(toolAt(t, 0).hostRun).toEqual({ termId: 'hostexec-t1-1', command: 'npm run build' })
    expect(t.pendingHostRuns).toBeUndefined()
  })

  it('广播先到 ⇒ 排队,卡落地时补挂上', () => {
    const queued = claimHostRun(tabWith([]), run('npm run build'))
    expect(queued.pendingHostRuns).toHaveLength(1)
    expect(queued.items).toHaveLength(0)

    const landed = claimPendingHostRuns({ ...queued, items: [card('npm run build')] })
    expect(toolAt(landed, 0).hostRun?.termId).toBe('hostexec-t1-1')
    // 认完就把键删掉,不留一个空数组。
    expect('pendingHostRuns' in landed).toBe(false)
  })

  it('两路排在队里 ⇒ 各挂各的卡,不会挤在同一张上', () => {
    let t = claimHostRun(tabWith([]), run('npm run build', 'hostexec-t1-1'))
    t = claimHostRun(t, run('npm run e2e', 'hostexec-t1-2'))
    t = claimPendingHostRuns({ ...t, items: [card('npm run build'), card('npm run e2e')] })
    expect(toolAt(t, 0).hostRun?.termId).toBe('hostexec-t1-1')
    expect(toolAt(t, 1).hostRun?.termId).toBe('hostexec-t1-2')
  })

  it('队列空着 ⇒ 原样返回同一个对象(它在每次 tool start 上都跑一遍)', () => {
    const t = tabWith([card('npm run build')])
    expect(claimPendingHostRuns(t)).toBe(t)
  })

  it('认不到的那条留在队里,认到的那条出队', () => {
    let t = claimHostRun(tabWith([]), run('npm run build', 'hostexec-t1-1'))
    t = claimHostRun(t, run('npm run e2e', 'hostexec-t1-2'))
    t = claimPendingHostRuns({ ...t, items: [card('npm run build')] })
    expect(t.pendingHostRuns?.map((s) => s.patch.termId)).toEqual(['hostexec-t1-2'])
  })

  it('队列有上限,老的静默丢掉(卡永远不来的那种记录不能攒着)', () => {
    let t = tabWith([])
    for (let i = 0; i < 12; i += 1) t = claimHostRun(t, run(`cmd-${i}`, `hostexec-t1-${i}`))
    expect(t.pendingHostRuns).toHaveLength(8)
    expect(t.pendingHostRuns?.[0]?.patch.termId).toBe('hostexec-t1-4')
  })

  it('同一个 termId 重复广播只排一条', () => {
    let t = claimHostRun(tabWith([]), run('npm run build'))
    t = claimHostRun(t, run('npm run build'))
    expect(t.pendingHostRuns).toHaveLength(1)
  })
})

describe('一路会来好几条:合并而不是覆盖', () => {
  it('同步 → 同步完 → pty 起来了,三条落在同一张卡上,谁也不抹谁', () => {
    let t = tabWith([card('npm run build')])
    t = claimHostRun(t, sync('npm run build', { phase: 'syncing', first: true }))
    expect(toolAt(t, 0).hostRun).toEqual({ command: 'npm run build', sync: { phase: 'syncing', first: true } })
    t = claimHostRun(t, sync('npm run build', { phase: 'synced', ms: 1200, first: true }))
    t = claimHostRun(t, run('npm run build'))
    expect(toolAt(t, 0).hostRun).toEqual({
      command: 'npm run build',
      sync: { phase: 'synced', ms: 1200, first: true },
      termId: 'hostexec-t1-1'
    })
  })

  it('卡还没来 ⇒ 队里也要合并成一条,否则出队时会被分到两张卡上', () => {
    let t = claimHostRun(tabWith([]), sync('npm run build', { phase: 'syncing' }))
    t = claimHostRun(t, run('npm run build'))
    expect(t.pendingHostRuns).toHaveLength(1)
    t = claimPendingHostRuns({ ...t, items: [card('npm run build'), card('npm run e2e')] })
    expect(toolAt(t, 0).hostRun).toEqual({
      command: 'npm run build',
      sync: { phase: 'syncing' },
      termId: 'hostexec-t1-1'
    })
    // 旁边那张不相干的卡不能被顺手认走。
    expect(toolAt(t, 1).hostRun).toBeUndefined()
  })

  it('这趟没同步(sync:reuse)也是一条正经消息', () => {
    const t = claimHostRun(tabWith([card('x')]), sync('x', { phase: 'reused' }))
    expect(toolAt(t, 0).hostRun?.sync).toEqual({ phase: 'reused' })
  })
})

describe('markHostRunExit', () => {
  it('记下 code + reason,两个都留着', () => {
    const t = markHostRunExit(claimHostRun(tabWith([card('npm run build')]), run('npm run build')), 'hostexec-t1-1', 0, 'exit')
    expect(toolAt(t, 0).hostRun?.exit).toEqual({ code: 0, reason: 'exit' })
  })

  it('「我停的」和「成功了」分得开 —— 被杀时 code 也可能是 0', () => {
    const t = markHostRunExit(claimHostRun(tabWith([card('x')]), run('x')), 'hostexec-t1-1', 0, 'killed')
    expect(toolAt(t, 0).hostRun?.exit).toEqual({ code: 0, reason: 'killed' })
  })

  it('exit 撤掉 detached —— 进程都退了,再说"仍在后台跑"就是假话', () => {
    let t = claimHostRun(tabWith([card('x')]), run('x'))
    t = { ...t, items: [markHostRunDetachedIfAlive(toolAt(t, 0))] }
    expect(toolAt(t, 0).hostRun?.detached).toBe(true)
    t = markHostRunExit(t, 'hostexec-t1-1', 0, 'exit')
    expect(toolAt(t, 0).hostRun?.detached).toBeUndefined()
  })

  it('从没认到卡的那一路结束了 ⇒ 把它清出队列(否则会被后来无关的卡错认)', () => {
    const queued = claimHostRun(tabWith([]), run('npm run build'))
    const t = markHostRunExit(queued, 'hostexec-t1-1', 0, 'exit')
    expect('pendingHostRuns' in t).toBe(false)
    const later = claimPendingHostRuns({ ...t, items: [card('npm run build')] })
    expect(toolAt(later, 0).hostRun).toBeUndefined()
  })

  it('exit 不动 sync —— 那是这次执行已经发生过的事实', () => {
    let t = claimHostRun(tabWith([card('x')]), sync('x', { phase: 'synced', ms: 900 }))
    t = claimHostRun(t, run('x'))
    t = markHostRunExit(t, 'hostexec-t1-1', 1, 'exit')
    expect(toolAt(t, 0).hostRun?.sync).toEqual({ phase: 'synced', ms: 900 })
  })

  it('不认识的 termId ⇒ 原样返回同一个对象', () => {
    const t = tabWith([card('npm run build')])
    expect(markHostRunExit(t, 'hostexec-别人的', 0, 'exit')).toBe(t)
  })
})

describe('markHostRunDetachedIfAlive', () => {
  it('还活着 ⇒ 标成转后台', () => {
    const t = claimHostRun(tabWith([card('x')]), run('x'))
    expect(markHostRunDetachedIfAlive(toolAt(t, 0)).hostRun?.detached).toBe(true)
  })

  it('已经退出的不标(pty 的 exit 偶尔会比 tool done 先到)', () => {
    let t = claimHostRun(tabWith([card('x')]), run('x'))
    t = markHostRunExit(t, 'hostexec-t1-1', 0, 'exit')
    expect(markHostRunDetachedIfAlive(toolAt(t, 0)).hostRun?.detached).toBeUndefined()
  })

  it('只同步过、根本没起 pty 的卡不标(同步失败那种,后台没有任何东西在跑)', () => {
    const t = claimHostRun(tabWith([card('x')]), sync('x', { phase: 'syncing' }))
    expect(markHostRunDetachedIfAlive(toolAt(t, 0)).hostRun?.detached).toBeUndefined()
  })

  it('压根不是宿主执行的卡 ⇒ 原样返回同一个对象', () => {
    const it = card('x') as Extract<ChatItem, { kind: 'tool' }>
    expect(markHostRunDetachedIfAlive(it)).toBe(it)
  })
})
