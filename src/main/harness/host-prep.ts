// ─────────────────────────────────────────────────────────────────────────────
// host-prep —— 「工具条按钮」那条路的接线。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 项目在 VM 里、人点了顶部工具条上的「构建」:命令要跑的地方不在这台 mac 上,而 VM 里没有
// 这个仓库的依赖、也没有浏览器。所以走**和 agent 那条 `run_on_host` 完全相同的通道** ——
// 同一份验证镜像、同一把 rsync 互斥锁、同一道红线闸(见 host-exec.ts 的文件头)。
//
// 这个文件只做一件事:把 `createHostPrep` 需要的四样东西接上真身。单独成文件是为了
// **不让 run-ipc 去 import registry** —— 那会把 driver + SDK 整条链拉进工具条的模块图
// (以及它那份单测的模块图)。这里只依赖 harness-store(一个 json)、colima-node(ssh 坐标)
// 和 projects(自检面),都是轻的。

import { createHostPrep, type HostPrep } from './host-exec'
import { resolveColimaTarget } from './colima-node'
import { harnessRecord } from '../harness-store'
import { listProjects } from '../projects'

/**
 * 这台引擎此刻**愿意**接宿主执行吗(记录还在 + 那个开关开着)。
 *
 * 给工具条那条路做**问人之前**的预判用:能力位关着的时候,问一句「要不要在你 mac 上跑」
 * 然后回一句「通道没开」是最差的顺序 —— 闸 ① 在 `hostPrepFor` 里照样会拦(而且是现读的,
 * 这里判过之后用户随手关掉也不会漏),这一条只是不让人白答一次。
 */
export function hostExecReady(harnessId: string): boolean {
  return harnessRecord(harnessId)?.hostExec === true
}

/**
 * 这台引擎的「准备阶段」。回 `null` = 没有这条记录(引擎被删了)。
 *
 * **不缓存**:`createHostPrep` 只是把四个闭包装进一个对象,建它比查一次 Map 还便宜,而缓存
 * 会引出一个真问题 —— 缓存住的那份必须保证内部每一样都现读,漏掉一个(比如把 harness 记录
 * 捕获成快照)就会在用户改了引擎配置之后**继续用旧坐标 rsync**。
 */
export function hostPrepFor(harnessId: string): HostPrep | null {
  if (!harnessRecord(harnessId)) return null
  return createHostPrep({
    // 现读记录再解坐标:节点的 profile / 承载随时可能在设置页被改。
    target: () => {
      const h = harnessRecord(harnessId)
      if (!h) throw new Error(`没有这台节点(${harnessId})。`)
      return resolveColimaTarget(h)
    },
    hostExecEnabled: () => harnessRecord(harnessId)?.hostExec === true,
    // **所有**项目的 dir 都进自检面(理由同 registry.ts 里那段:漏报的代价是
    // `rsync --delete` 清空一个真工作区,误报只是一次带说明的拒绝)。
    knownProjectDirs: () => listProjects().projects.map((p) => p.dir).filter((d): d is string => !!d)
  })
}
