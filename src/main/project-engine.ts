// 项目改用哪个「引擎 + 账号」(工具条项目浮层那个下拉的写入口)—— MAIN PROCESS ONLY.
//
// 项目的引擎就是它绑的节点的引擎,没有另存一份。所以换引擎 = 换绑到**同一台机器**上跑那个引擎的节点
// (没有就登记一条)+ 项目层钉上账号。机器不变,所以项目目录不动。
// 两样一起写:分两次写的话,中间那一刻项目已经在新引擎上、烧的却是它的全局默认账号。

import { ENGINES, engineLabel } from '../shared/engines'
import type { EnginePick } from '../shared/engine-binding'
import { sameVm, type Harness } from '../shared/harness'
import type { ProjectList } from '../shared/project'
import { checkedPick } from './default-engine'
import { remoteRuntimeProblem } from './harness/registry'
import { remoteEngineGap } from './harness/remote-engine'
import { ensureLocalHarness, ensureRemoteHarness, harnessRecord } from './harness-store'
import { harnessForProject, listProjects, projectLayer, setProjectHarness, setProjectLayer } from './projects'

/**
 * 项目在 VM 上时,换到哪条记录:同一台 VM 上跑这个引擎的那条,没有就登记一条,并问一句那台机器上
 * 这个引擎现在能不能用。回字符串 = 换不了,原话给人看。
 *
 * 核对没过时,刚登记的那条记录**留着**:它说的是「这台机器上可以有这个引擎」,不是「项目已经换过去了」。
 * 没过的原因(节点是旧的、那台机器上还没装这个引擎)要去设置页的那条记录上处理,删掉就没地方处理了;
 * 下次再选也会认出它、不再登记第二条。项目自己(绑定、目录、账号)在核对通过之前一样都不动。
 */
async function remoteNodeFor(projectId: string, here: Harness, pick: EnginePick, superseded: () => boolean): Promise<Harness | string> {
  const label = engineLabel(pick.runtime)
  if (!ENGINES[pick.runtime].remote) return `这个项目在「${here.name}」上,${label} 还不能跑在远程节点上。先把项目搬回本机,再换成 ${label}。`
  const node = ensureRemoteHarness(pick.runtime, here)
  if (!node.ok) return node.error
  const problem = await remoteRuntimeProblem(node.harness.id)
  // 上面那一问要连节点,可能等十几秒。这段时间里人又选了别的,以后选的那次为准。
  if (superseded()) return '刚才又改选了别的,以后选的那个为准。'
  if (problem) return problem
  // 同理,项目被搬走或移除了,就别再按旧位置改。
  if (harnessForProject(projectId) !== here.id) return '这个项目在刚才那几秒里换过节点(或被移除了),这次没有换引擎。再选一次。'
  // 那条记录也可能刚被删掉或挪到了别的机器上,手里这份是十几秒前的。
  const now = harnessRecord(node.harness.id)
  if (!now || !sameVm(now, here)) return '那台节点刚才被删掉或改到别的机器上了,这次没有换引擎。再选一次。'
  return now
}

/** 每个项目最近一次「换引擎 / 换账号」是第几次。先选的那次核对得慢,不能回来把后选的盖掉。 */
const lastPick = new Map<string, number>()

/**
 * `error` = 没换成,什么都没改。`gap` = 换成了,但项目所在的那台 VM 上这个引擎还差一步(没装 / 没登录)。
 * 差这一步不拦:要去那条记录的卡片上装或登录,而换过去之后项目浮层、标签上写的就是那条记录。
 */
export async function setProjectEngine(projectId: unknown, raw: unknown): Promise<{ projects: ProjectList; error?: string; gap?: string }> {
  const fail = (error: string): { projects: ProjectList; error: string } => ({ projects: listProjects(), error })
  if (typeof projectId !== 'string' || !listProjects().projects.some((p) => p.id === projectId)) return fail('找不到这个项目 —— 它可能已经被移除了。')
  const pick = checkedPick(raw)
  if ('error' in pick) return fail(pick.error)

  const turn = (lastPick.get(projectId) ?? 0) + 1
  lastPick.set(projectId, turn)

  const here = harnessRecord(harnessForProject(projectId))
  // 引擎没变就不动节点,只换账号。
  if ((here?.runtime ?? 'claude-code') !== pick.runtime) {
    let nodeId: string
    if (here?.location === 'remote') {
      const node = await remoteNodeFor(projectId, here, pick, () => lastPick.get(projectId) !== turn)
      if (typeof node === 'string') return fail(node)
      nodeId = node.id
    } else {
      const node = ensureLocalHarness(pick.runtime)
      if (!node.ok) return fail(node.error)
      nodeId = node.harness.id
    }
    const r = await setProjectHarness(projectId, nodeId)
    if (!r.projects) return fail(r.reason ?? '换不了引擎,什么都没改。')
  }
  // `''` = 明确用引擎自己的登录;不写的话会落到这个引擎的全局默认账号上。
  setProjectLayer(projectId, { ...projectLayer(projectId), accountId: pick.accountId ?? '' })
  const gap = here?.location === 'remote' ? await remoteEngineGap(harnessForProject(projectId), pick.accountId ?? '') : null
  return { projects: listProjects(), ...(gap ? { gap } : {}) }
}
