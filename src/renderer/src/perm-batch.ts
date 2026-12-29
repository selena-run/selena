// **一张卡答完一批** —— 队列里排在最前面那条,以及可以和它一起答掉的那几条。
//
// ── 要解决的是什么 ──────────────────────────────────────────────────────────
// 权限请求是**队列**(`tab.perms`):谨慎模式下 AI 一次改五个文件,就是五条请求排着队,
// 一条答完弹下一条。人看到的是"点五遍同一张卡",而每一遍都要重新读一次卡上的字才敢点 ——
// 于是真实行为退化成闭着眼连点五下「允许」,那比不问还危险(问了但没被读到)。
//
// ── 合并的判据 ──────────────────────────────────────────────────────────────
// 只合并**同一件事的重复**,不合并"看起来差不多"。三条闸,缺一不可:
//  ① `danger === 'irreversible'` 的一条都不合并 —— 红线项永远单独问,这条没有例外。
//  ② 同一个 `tool`。Edit 和 Bash 不是同一件事,哪怕都落在同一个目录里。
//  ③ 同一个**目录**,而且两边都得带 `change`(= Edit/Write/MultiEdit 这类改文件的工具)。
//     没有 `change` 的工具(Bash / WebFetch / MCP)一律不合并:它们的"同类"没有可靠判据,
//     `Bash` + `Bash` 相同的只有工具名,而两条 bash 命令之间可以毫无关系。
//
// ⚠️ 判目录不判文件:同一个文件的两条请求本来就该分开看(第二条多半是在改第一条的结果)。
// ⚠️ 这里**不碰放行名单的语义**(`allow` / `allow-always` / `allow-persist` 怎么匹配是
//    主进程 permission.ts 的 `matchesToolRule`)。这个文件只回答一个问题:
//    「界面上这几条能不能画成一张卡」。

import type { PermissionRequest } from '../../shared/agent'

/**
 * 这条请求动的是哪个目录。没有 `change`(不是改文件的工具)就是 null ——
 * **null 永不与 null 相等**,这正是"没有 change 的一律不合并"的实现。
 */
export function permDir(req: PermissionRequest): string | null {
  const p = req.change?.filePath
  if (!p) return null
  const i = p.lastIndexOf('/')
  // 没有分隔符 = 相对的裸文件名,归到 '.'(而不是空串 —— 空串和"取不到"长得一样)。
  return i < 0 ? '.' : p.slice(0, i) || '/'
}

/**
 * 队列里能画成**同一张卡**的那一批,队首在最前。
 *
 * 队列为空就返回空数组;不合并任何东西时返回的就是 `[队首]`(长度 1)—— 调用方不需要
 * 分「有批 / 没批」两种写法,`batch.length > 1` 才是"要不要画那颗『全部允许(N)』"的判据。
 *
 * ⚠️ 顺序照队列原样,**不重排**:卡上列出来的文件名顺序要和 AI 实际发起的顺序一致,
 * 否则人核对"它到底要改哪几个"时对不上。
 */
export function permBatch(perms: readonly PermissionRequest[]): PermissionRequest[] {
  const head = perms[0]
  if (!head) return []
  if (head.danger === 'irreversible') return [head]
  const dir = permDir(head)
  if (dir == null) return [head]
  return perms.filter(
    (p) => p === head || (p.danger === 'normal' && p.tool === head.tool && permDir(p) === dir)
  )
}
