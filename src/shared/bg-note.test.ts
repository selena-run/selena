import { describe, expect, it } from 'vitest'
import { bgNoteChip, BG_NOTE_RESULT_MAX, describeBgNote, fmtSpan, isTaskNotificationText, parseTaskNotification, worstTone, type BgNote } from './bg-note'

// 样本全部取自本机 ~/.claude/projects 里的真实 jsonl(2026-12-10 统计 458 条唤醒型 + 236 条插队型)。
const BASH_OK = `<task-notification>
<task-id>blha0yq8m</task-id>
<tool-use-id>toolu_01HU9zZq3J5gcQvcLitnz7Je</tool-use-id>
<output-file>/private/tmp/claude-501/x/tasks/blha0yq8m.output</output-file>
<status>completed</status>
<summary>Background command "Poll regression run until done in background" completed (exit code 0)</summary>
</task-notification>`

const KILLED = `<task-notification>
<task-id>b4hodtbjx</task-id>
<tool-use-id>toolu_01T2xU6mTW7t3HhciBhtoRhM</tool-use-id>
<output-file>/tmp/x/tasks/b4hodtbjx.output</output-file>
<status>killed</status>
<summary>Background command "Run ASR and two OCR streams in parallel on NAS" was stopped after reaching its background time limit</summary>
<note>If the work in progress still needs it, start it again with \`run_in_background\` and a longer \`timeout\`.</note>
</task-notification>`

const AGENT = `<task-notification>
<task-id>a3345f03ca30d9c10</task-id>
<tool-use-id>toolu_011WSRHEsmjCXkDk8ibg6fT1</tool-use-id>
<output-file>/tmp/x/tasks/a3345f03ca30d9c10.output</output-file>
<status>completed</status>
<summary>Agent "Research book listing and TTS" finished</summary>
<note>A task-notification fires each time this agent stops.</note>
<result>## 结论
书单接口可用。</result>
<usage><subagent_tokens>106912</subagent_tokens><tool_uses>24</tool_uses><duration_ms>130724</duration_ms></usage>
</task-notification>`

const MONITOR_EVENT = `<task-notification>
<task-id>bwzc2tcj6</task-id>
<summary>Monitor event: "VM image pull finishing"</summary>
<event>layer 7/9 done</event>
</task-notification>`

const ORPHAN = `<task-notification>
<task-id>bcjx0kvf9</task-id>
<task-id>bsne7inmc</task-id>
<task-id>__orphan_summary__:shell</task-id>
<status>stopped</status>
<summary>2 background shell command tasks didn't finish before the previous session ended. Task ids: bcjx0kvf9, bsne7inmc.</summary>
</task-notification>`

describe('parseTaskNotification', () => {
  it('后台命令:字段一一对上,缺的标签就缺席', () => {
    const [n, more] = parseTaskNotification(BASH_OK, 1000)
    expect(more).toBeUndefined()
    expect(n).toEqual({
      taskId: 'blha0yq8m',
      toolUseId: 'toolu_01HU9zZq3J5gcQvcLitnz7Je',
      status: 'completed',
      outputFile: '/private/tmp/claude-501/x/tasks/blha0yq8m.output',
      summary: 'Background command "Poll regression run until done in background" completed (exit code 0)',
      at: 1000
    })
  })

  it('子代理:result 和 usage(subagent_tokens 也认)', () => {
    const [n] = parseTaskNotification(AGENT)
    expect(n.result).toBe('## 结论\n书单接口可用。')
    expect(n.usage).toEqual({ tokens: 106912, toolUses: 24, durationMs: 130724 })
    expect(n.resultLen).toBeUndefined()
  })

  it('result 超长 ⇒ 截到上限,原长记在 resultLen', () => {
    const long = 'x'.repeat(BG_NOTE_RESULT_MAX + 50)
    const [n] = parseTaskNotification(AGENT.replace(/<result>[\s\S]*?<\/result>/, `<result>${long}</result>`))
    expect(n.result).toHaveLength(BG_NOTE_RESULT_MAX)
    expect(n.resultLen).toBe(BG_NOTE_RESULT_MAX + 50)
  })

  it('遗留汇总:多个 task-id 拼起来,内部扫描标记剔掉', () => {
    expect(parseTaskNotification(ORPHAN)[0].taskId).toBe('bcjx0kvf9, bsne7inmc')
  })

  it('一段里有两块 ⇒ 两条;一块都认不出 ⇒ 空数组', () => {
    expect(parseTaskNotification(`${BASH_OK}\n${MONITOR_EVENT}`).map((n) => n.taskId)).toEqual(['blha0yq8m', 'bwzc2tcj6'])
    expect(parseTaskNotification('<task-notification>没闭合')).toEqual([])
    expect(parseTaskNotification('随便一句话')).toEqual([])
  })

  it('isTaskNotificationText 认前导空白,不认中间出现的', () => {
    expect(isTaskNotificationText(`\n  ${BASH_OK}`)).toBe(true)
    expect(isTaskNotificationText(`你看这段:${BASH_OK}`)).toBe(false)
  })
})

describe('describeBgNote', () => {
  const d = (xml: string) => describeBgNote(parseTaskNotification(xml)[0])

  it('后台命令完成', () => {
    expect(d(BASH_OK)).toEqual({ tone: 'ok', title: '后台命令完成', what: 'Poll regression run until done in background', meta: ['exit 0'] })
  })

  it('非零退出码 ⇒ 失败(哪怕 status 写的是 completed)', () => {
    const v = d(BASH_OK.replace('exit code 0', 'exit code 2'))
    expect([v.tone, v.title, v.meta]).toEqual(['err', '后台命令失败', ['exit 2']])
    const f = d(BASH_OK.replace('<status>completed', '<status>failed').replace('completed (exit code 0)', 'failed with exit code 1'))
    expect([f.tone, f.title, f.what]).toEqual(['err', '后台命令失败', 'Poll regression run until done in background'])
  })

  it('超时被停 / 内存不足被停 / 普通停止', () => {
    expect([d(KILLED).tone, d(KILLED).title]).toEqual(['stop', '后台命令超时被停'])
    const mem = d(KILLED.replace('after reaching its background time limit', 'because the system is running low on memory'))
    expect(mem.title).toBe('后台命令因内存不足被停')
    expect(d(KILLED.replace(' after reaching its background time limit', '')).title).toBe('后台命令已停止')
  })

  it('子代理完成:用量进 meta', () => {
    expect(d(AGENT)).toEqual({ tone: 'ok', title: '子代理完成', what: 'Research book listing and TTS', meta: ['24 次工具', '107k tokens', '2 分 11 秒'] })
  })

  it('Workflow 失败:描述到引号为止,冒号后面的错误不算描述', () => {
    const xml = `<task-notification><task-id>w1</task-id><status>failed</status><summary>Dynamic workflow "review "src" changes" failed: You've hit your limit</summary></task-notification>`
    expect(d(xml)).toMatchObject({ tone: 'err', title: '工作流失败', what: 'review "src" changes' })
  })

  it('Monitor:事件 / 正常结束 / 没输出就结束', () => {
    expect(d(MONITOR_EVENT)).toMatchObject({ tone: 'ev', title: '监视器事件', what: 'VM image pull finishing' })
    const end = `<task-notification><task-id>m</task-id><status>completed</status><summary>Monitor "tick loop" stream ended</summary></task-notification>`
    expect(d(end)).toMatchObject({ tone: 'ok', title: '监视器结束', what: 'tick loop' })
    expect(d(end.replace('stream ended', 'ended without producing output'))).toMatchObject({ tone: 'stop', title: '监视器结束(没有输出)' })
  })

  it('遗留汇总', () => {
    expect(d(ORPHAN)).toMatchObject({ tone: 'stop', title: '遗留任务已标记停止', what: '上次会话结束时还有 2 件没跑完' })
  })

  it('认不出的句式:不猜,描述原样给英文,标题按 status', () => {
    const xml = `<task-notification><task-id>z</task-id><status>completed</status><summary>Something brand new happened</summary></task-notification>`
    expect(d(xml)).toEqual({ tone: 'ok', title: '后台任务完成', what: 'Something brand new happened', meta: [] })
    expect(d(xml.replace('<status>completed</status>', ''))).toMatchObject({ tone: 'ev', title: '后台任务回报' })
  })
})

describe('worstTone / fmtSpan', () => {
  it('合并标签取最要紧的颜色', () => {
    expect(worstTone([])).toBe('ok')
    expect(worstTone(['ok', 'ev', 'stop'])).toBe('stop')
    expect(worstTone(['ev', 'err', 'stop'])).toBe('err')
  })
  it('时长', () => {
    expect(fmtSpan(38_000)).toBe('38 秒')
    expect(fmtSpan(252_000)).toBe('4 分 12 秒')
    expect(fmtSpan(240_000)).toBe('4 分')
    expect(fmtSpan(4_528_935)).toBe('1 小时 15 分')
  })
})

describe('bgNoteChip(桌面铃铛上那行字)', () => {
  const cmd = (d: string, code = 0): BgNote => ({ taskId: d, status: 'completed', summary: `Background command "${d}" completed (exit code ${code})` })
  const mon = (e: string): BgNote => ({ taskId: 'm', summary: `Monitor event: "${e}"` })
  it('一条:标题 · 描述', () => {
    expect(bgNoteChip([cmd('npm test')])).toEqual({ tone: 'ok', text: '后台命令完成 · npm test' })
  })
  it('几条同一种:×N,描述取最后(最新)那条', () => {
    expect(bgNoteChip([mon('layer 6/9'), mon('layer 7/9')])).toEqual({ tone: 'ev', text: '监视器事件 ×2 · layer 7/9' })
  })
  it('混着的:按标题计数;颜色取最要紧的(有一件失败就是红)', () => {
    expect(bgNoteChip([cmd('a'), cmd('b'), mon('x'), { taskId: 'f', status: 'failed', summary: 'Background command "c" failed with exit code 2' }])).toEqual({
      tone: 'err',
      text: '4 条后台回报 · 后台命令完成 ×2、监视器事件、后台命令失败'
    })
  })
})
