import { describe, expect, it } from 'vitest'
import type { CursorApprovalRequest } from './cursor-protocol'
import { approvalCallOf, displayCallOf, editCall, outcomeOf, todosOf } from './cursor-tools'

describe('审批请求 → 交给闸的调用', () => {
  it('各类都对得上', () => {
    expect(approvalCallOf({ kind: 'shell', command: 'ls' })).toEqual({ tool: 'Bash', input: { command: 'ls' } })
    expect(approvalCallOf({ kind: 'write', path: '/a', isNewFile: true, diff: 'x' })).toEqual({ tool: 'Write', input: { file_path: '/a', content: 'x' } })
    expect(approvalCallOf({ kind: 'write', path: '/a' })).toMatchObject({ tool: 'Edit', input: { file_path: '/a' } })
    expect(approvalCallOf({ kind: 'read', path: '/a' })).toEqual({ tool: 'Read', input: { file_path: '/a' } })
    expect(approvalCallOf({ kind: 'mcp', serverName: 's', toolName: 't', args: { a: 1 } })).toEqual({ tool: 'mcp__s__t', input: { a: 1 } })
  })
  it('删文件写成 rm,怪路径引起来,拼不出别的命令', () => {
    expect(approvalCallOf({ kind: 'delete', path: `/a b'; rm -rf ~` })?.input['command']).toBe(`rm -- '/a b'\\''; rm -rf ~'`)
  })
  it('缺关键内容 / 没见过的种类:null(= 拒)', () => {
    for (const r of [{ kind: 'shell', command: ' ' }, { kind: 'write', path: '' }, { kind: 'delete' }, { kind: 'mcp', serverName: 's' }, { kind: '新的' }]) expect(approvalCallOf(r as unknown as CursorApprovalRequest)).toBeNull()
  })
})

describe('工具事件', () => {
  it('改动:SDK 审批里给的那种(没有 @@,行首「标记 + 空格」,块之间一行 ...)和标准 diff 都认', () => {
    const marked = editCall('/a', '  one\n- two\n+ TWO\n  three\n...\n  six\n- - 旧\n+ + 新')
    expect(marked).toMatchObject({ tool: 'MultiEdit' })
    expect(marked.input['edits']).toEqual([
      { old_string: 'one\ntwo\nthree\n', new_string: 'one\nTWO\nthree\n' },
      { old_string: 'six\n- 旧\n', new_string: 'six\n+ 新\n' }
    ])
    expect(editCall('/a', '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-旧\n+新\n')).toMatchObject({ tool: 'Edit', input: { old_string: '旧\n', new_string: '新\n' } })
  })
  it('没见过的工具也看得见', () => {
    expect(displayCallOf({ type: 'fly', args: { to: '月球' } })).toMatchObject({ tool: 'cursor:fly', title: 'fly', detail: expect.stringContaining('月球') })
  })
  it('命令:退出码非 0 算失败,输出合在一起', () => {
    expect(outcomeOf({ type: 'shell', result: { status: 'success', value: { stdout: 'a', stderr: 'b', exitCode: 1 } } })).toEqual({ isError: true, output: 'a\nb' })
    expect(outcomeOf({ type: 'shell', result: { status: 'success', value: { exitCode: 2 } } })).toEqual({ isError: true, output: '退出码 2' })
  })
  it('清单:结果里的全量优先,取消的不列', () => {
    expect(
      todosOf({ type: 'updateTodos', args: { todos: [{ content: '旧' }] }, result: { status: 'success', value: { todos: [{ content: 'a', status: 'inProgress' }, { content: 'b', status: 'cancelled' }] } } })
    ).toEqual([{ content: 'a', status: 'in_progress' }])
  })
})
