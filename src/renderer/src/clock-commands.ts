// ⌥M a o C i / C c —— 在哪儿都能开始计时、把正在计的这段作废(org-clock-in / org-clock-cancel)。
// 待办面板里光标说的那条(清单行、小卡、摊开的详情)就是要计时的;别处没有「光标那条」,列出来挑。

import { message } from './echo'
import { candidateHits } from './emacs/minibuffer'
import { openHelm } from './helm'
import { rankBy } from './helm-sources'
import { taskAtHand } from './task-commands'
import { fmtDate } from './task-types'
import { runningIn } from './useTasks'
import { isTrashedTask, type OrgTask, type TasksSnapshot } from '../../shared/tasks'
import type { HelmSource } from './emacs/helm'

/** 还开着的待办:最近计过时的在最前(多半是接着干),其余按排的时间离现在多近,没排的垫底。 */
export function clockTargets(s: TasksSnapshot, now: number): OrgTask[] {
  const last = new Map<string, number>()
  for (const c of s.clocks) last.set(c.taskId, Math.max(last.get(c.taskId) ?? 0, Date.parse(c.start)))
  const far = (t: OrgTask): number => (t.scheduled ? Math.abs(Date.parse(t.scheduled) - now) : Infinity)
  return s.tasks
    .filter((t) => !isTrashedTask(t) && !s.workflow.done.includes(t.state))
    .map((t) => ({ t, last: last.get(t.id) ?? 0, far: far(t) }))
    .sort((a, b) => b.last - a.last || (a.far === b.far ? 0 : a.far - b.far))
    .map((r) => r.t)
}

async function start(t: OrgTask, s: TasksSnapshot): Promise<void> {
  const was = runningIn(s)?.task
  if (was?.id === t.id) return message(`「${t.title}」已经在计时了`)
  const entry = await window.api.tasks.clockIn(t.id).catch(() => null)
  message(entry ? `${was ? `停了「${was.title}」,` : ''}开始给「${t.title}」计时` : `没开成:「${t.title}」现在不能计时`)
}

/** `snap` 现问现答:这份列表能被 helm-resume 原样开回来。 */
function clockInSource(snap: () => TasksSnapshot): HelmSource<OrgTask> {
  return {
    id: 'clock-in',
    title: '还开着的待办',
    keyOf: (t) => t.id,
    candidates: (q) => rankBy(q, clockTargets(snap(), Date.now()), (t) => t.title),
    render: (t, q) => ({
      main: t.title,
      mainHits: candidateHits(q, t.title),
      mainProse: true,
      meta: runningIn(snap())?.task.id === t.id ? '正在计时' : fmtDate(t.scheduled)
    }),
    markable: false,
    actions: [{ key: 'i', label: '开始计时', bulk: false, run: (ts) => void start(ts[0], snap()) }]
  }
}

export function clockInCommand(snap: () => TasksSnapshot): void {
  const s = snap()
  const here = taskAtHand()
  const at = here && s.tasks.find((t) => t.id === here)
  if (at) return void start(at, s)
  if (clockTargets(s, Date.now()).length === 0) return message('没有还开着的待办可以计时')
  void openHelm({ name: '开始计时', placeholder: '给哪一条计时', sources: [clockInSource(snap)] })
}

/** `ask` = 动手前问一句。 */
export async function clockCancelCommand(s: TasksSnapshot, ask: (title: string) => Promise<boolean>): Promise<void> {
  const t = runningIn(s)?.task
  if (!t) return message('现在没有在计时')
  if (!(await ask(t.title))) return
  const entry = await window.api.tasks.clockOut(t.id).catch(() => null)
  if (!entry) return message(`「${t.title}」的计时没停下来`)
  const r = await window.api.activity.undo({ removeClocks: [entry.id] }).catch(() => ({ ok: false, failed: [] as string[] }))
  message(r.ok ? `取消了「${t.title}」这段计时,没留记录` : `没取消成:${r.failed[0] ?? '原因不明'}(计时已经停了)`)
}
