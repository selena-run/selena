// 抽屉终端的收场规则。这条规则本身就是 2026-08-27 那个 bug 的全部内容:
// 「colima stop 之后打开底部终端,它自己又关上了」—— 主进程写的那句 SSH_FAIL_MSG 被面板
// 一起撕走了。所以这里钉的是「什么时候**不许**关」。
import { describe, it, expect } from 'vitest'
import { drawerExitNote } from './terminal-exit'

describe('drawerExitNote', () => {
  // 变异测试(逐条改 terminal-exit.ts,跑这个文件):
  //   A. `if (reason === 'exit' && code === 0)` → `if (code === 0)`  ⇒ 1 红(被信号打死那条)
  //   B. 结尾那句话改成 `return null`(退回原来的「一律关掉」)        ⇒ 3 红(★★ + 信号 + 非零)
  //   C. `if (reason === 'killed') return null` 整行删掉             ⇒ 1 红
  //   D. 干净退出那条改成 `if (false)`(敲 exit 也不关)              ⇒ 1 红
  // 四条都实跑确认过,红的条数就是上面写的数。

  it('★★ ssh 说不通执行节点(255)⇒ 面板必须留着,让人读到 SSH_FAIL_MSG', () => {
    // 引擎没在跑时 terminal.ts 先写 SSH_FAIL_MSG、再发 terminal:exit(255, 'exit')。
    // 这里但凡返回 null,那句人话就随面板一起消失 —— 就是用户报的 3.4。
    const note = drawerExitNote(255, 'exit')
    expect(note).not.toBeNull()
    expect(note).toContain('255')
  })

  it('人自己敲了 exit ⇒ 关掉(留一块死屏没意义)', () => {
    expect(drawerExitNote(0, 'exit')).toBeNull()
  })

  it('被主动杀掉(移出项目时的 killTerminalsForProject)⇒ 关掉,人自己知道发生了什么', () => {
    // ⚠️ 这一路的 code 是 -1,不是 0 —— 判据只能看 reason。
    expect(drawerExitNote(-1, 'killed')).toBeNull()
  })

  it('被信号打死 ⇒ 留着,哪怕 exitCode 恰好是 0', () => {
    // node-pty 在 WIFSIGNALED 时给的 exitCode 常常是 0(见 ExitReason 那段注释),
    // 只看 code 的写法会把一次崩溃当成正常收工、连崩溃现场一起关掉。
    expect(drawerExitNote(0, 'signal')).not.toBeNull()
    expect(drawerExitNote(0, 'signal')).toContain('信号')
  })

  it('普通的非零退出 ⇒ 留着,并说清退出码', () => {
    expect(drawerExitNote(1, 'exit')).toContain('退出码 1')
  })
})
