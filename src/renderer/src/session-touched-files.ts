// 「这段会话里她碰过哪些文件」—— ⌥M f r 那块 helm 和会话区右下角那颗文件钮的数据。
//
// ⚠️ 别和 main/session-files.ts 搞混:那个是**手机端打开文件的授权集合**(进程级、不分会话、
// 没有顺序、只答"能不能读")。这个是**一条会话自己的清单**,从它的 ChatItem[] 现算,分档、
// 有先后,答的是"刚才她都动过什么,我想挑一个去看"。
//
// ## 三档,一个文件只落一档
//
// 新建 > 改过 > 读过,取它在这段会话里**最高**的那一档:先读后改的文件只出现在「改过」。
// 同一个文件在两档里各占一行的话,helm 的标记身份按源 id 分(emacs/helm.ts 的 entryKey),
// ⌃⎵ 标一次只标一边 —— 这是 `⌥M p f` 三档定下的同一条规矩(recent-files-frecency.md §5.2)。
//
// ## 数据来源(和 turn-changes.ts 同三路,外加 Read)
//
//   · `tool.change` + `created`      → 新建(Write 到一个不存在的文件)
//   · `tool.change`                  → 改过(Edit / MultiEdit / 覆盖写)
//   · `checkpoint.files`             → 改过(Bash 里 `sed -i`、跑生成脚本 —— 只有检查点知道)
//   · `tool.fileRef`                 → 读过
//
// 失败的工具调用(`isError`)不算:一次没匹配上的 Edit、一次读了不存在路径的 Read,文件都没被碰到。
//
// ## 已知盲区
//
// 子代理(Explore 之类)读过的文件拿不到 —— 它的时间线本来就不带 fileRef
// (shared/agent-events.ts 的 subagent 那段)。Bash 改的文件要等回合封口落了检查点才出现。

import type { ChatItem } from './chat-types'
import { samePath } from './turn-changes'

export type TouchTier = 'created' | 'edited' | 'read'

export interface TouchedFile {
  /** 原样的路径 —— 有绝对路径时取绝对的那份(检查点 / 工具入参里任一处给过就用它)。 */
  path: string
  tier: TouchTier
  /** 最后一次碰它是第几轮(第几条提问之后,1 起)。还没有任何提问时为 0。 */
  turn: number
  /** 最后一次碰它在时间线里的先后(越大越近)。档内排序用。 */
  order: number
}

export interface TouchedFiles {
  created: TouchedFile[]
  edited: TouchedFile[]
  read: TouchedFile[]
}

const RANK: Record<TouchTier, number> = { read: 0, edited: 1, created: 2 }

/**
 * 把一整条会话里碰过的文件收成三档。**纯函数**。
 *
 * 档内顺序 = 最后一次碰它的先后,最近的在最前 —— 人找的多半是"刚才那个"。
 */
export function touchedFiles(items: readonly ChatItem[]): TouchedFiles {
  const rows: TouchedFile[] = []
  let turn = 0
  let order = 0

  const touch = (p: string, tier: TouchTier, fromCheckpoint = false): void => {
    if (!p) return
    order += 1
    const row = rows.find((r) => samePath(r.path, p))
    if (!row) {
      rows.push({ path: p, tier, turn, order })
      return
    }
    // 绝对路径优先:相对路径在展示前还要猜它属于哪个根,绝对的不用猜。
    if (!row.path.startsWith('/') && p.startsWith('/')) row.path = p
    if (RANK[tier] > RANK[row.tier]) row.tier = tier
    // ⚠️ 检查点在回合**末尾**把这一轮改过的文件再报一遍。让它刷新先后的话,这一轮里
    //    "先改 A 后改 B"会被检查点的列表顺序盖掉 —— 同一轮里已经有卡的,检查点只补档位。
    if (fromCheckpoint && row.turn === turn) return
    row.turn = turn
    row.order = order
  }

  for (const it of items) {
    if (it.kind === 'user') {
      turn += 1
      continue
    }
    if (it.kind === 'checkpoint') {
      for (const p of it.files ?? []) touch(p, 'edited', true)
      continue
    }
    if (it.kind !== 'tool' || it.isError) continue
    if (it.change?.filePath) touch(it.change.filePath, it.change.created ? 'created' : 'edited')
    else if (it.fileRef?.filePath) touch(it.fileRef.filePath, 'read')
  }

  const byRecent = (a: TouchedFile, b: TouchedFile): number => b.order - a.order
  const of = (tier: TouchTier): TouchedFile[] => rows.filter((r) => r.tier === tier).sort(byRecent)
  return { created: of('created'), edited: of('edited'), read: of('read') }
}
