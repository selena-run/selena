// 「主对话的工具名单变了」的通知口。
//
// 本机会话不需要它:引擎每次工具调用都现读 `getAgentPermissions`。远程会话不行 —— 名单在 `create`
// 时过了 wire,执行节点手里是快照,不推它就永远是开会话那一刻的。最坏的情形在安全方向上:用户加了
// 一条「永不允许」,正在跑的那段远程会话照旧能用那个工具,界面上看不出任何异样。
//
// **通知不带名单**。每段会话实际用的是「全局 ⊕ 节点 ⊕ 项目 ⊕ 会话」合出来的,发通知的人只认得自己
// 那一层。以前这里带着全局那份,ipc-context 原样推给每段会话,节点拿它整份换掉手里合好的 —— 全局名单
// 一改(连卡上点一次「永久允许」都算),项目和节点两层的「永不允许」就从那段对话里没了(2026-12-24)。
//
// 单独一个文件:三层名单分别住在 model-config / harness-store / projects,后两个被 model-config import,
// 谁都不能反过来 import 它。

import { emptyPermRules, samePermRules, type PermissionRules } from '../shared/perm-rules'

const listeners = new Set<() => void>()

/** 订阅。返回退订函数。 */
export function onAgentPermissionsChanged(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/**
 * 某一层写完之后调:这一层的名单真变了才通知(同一个写入口还管账号、压缩窗口这些,不比对就成了每次
 * 保存都往 VM 推一圈)。⚠️ 必须在新值**已经读得到**之后调 —— 订阅者会当场回读。
 */
export function notifyIfPermsChanged(before: PermissionRules | undefined, after: PermissionRules | undefined): void {
  if (samePermRules(before ?? emptyPermRules(), after ?? emptyPermRules())) return
  notifyPermsChanged()
}

/** 名单没人改,但读出来的已经不一样了(设置文件从读不出来变成读得出来)。其余一律走上面那个。 */
export function notifyPermsChanged(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch (err) {
      console.warn('[agent-perm-events] 名单变更订阅者抛了:', err)
    }
  }
}
