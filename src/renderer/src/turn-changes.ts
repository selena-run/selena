// D 组 —— 「这一轮改了什么」的聚合。
//
// 现状(改之前):单个改动有 diff 卡、回合末尾有一行「已保存一个进度点 · 改动了 N 个文件」,
// **但没有清单** —— 想知道这一轮碰了哪些文件,只能把时间线往回翻,一张卡一张卡地看。
// 这个模块把一段(`groupSections` 的一个 section body)里散落的信息收成一份清单,
// 供会话导航条上那枚 ⛁ 用。
//
// ## 两个数据源,各补各的短板
//
// ① **工具卡**(`kind:'tool'` 上的 `change`):Edit / Write / MultiEdit 的 old→new 文本。
//    只有它能给出 `+x −y`,因为只有它手里有两份文本。**但它漏**:Bash 里的 `sed -i`、
//    `git checkout`、跑一个生成脚本 —— 这些一样改了文件,却没有任何 change。
// ② **检查点**(`kind:'checkpoint'` 上的 `files`):CLI 在回合封口时**真正落盘**的那批文件。
//    它全,但只有文件名,没有行数。而且 2026-08-18 之前的会话历史里根本没有这个字段。
//
// 所以:**条数以 ② 为准(它是地面真相),行数只能来自 ①**。两边都没有的那几个文件照样列出来,
// 只是不带数字 —— 「这一轮碰过它」本身就是人要的信息,为了凑一个数把它藏起来才是错的。
//
// ## 为什么不去跑一次 rewind 的 dry-run
//
// `RewindPreview` 能算出精确的 `insertions`/`deletions`,原计划就是在回合封口时跑一次。
// 没这么做的理由有两条:① 它是一次额外的 SDK 往返,**每一轮**都要花,而这块信息是"想看时
// 才看";② dry-run 算的是「回退到那条提问之前」和**此刻磁盘**的差,只有在回合刚封口那一瞬
// 才等于"这一轮改了什么" —— 事后再补算,拿到的是"从那一轮到现在的全部改动",包括后面几轮
// 和人自己手改的。而这里的数字是从聊天记录里推出来的,**存下来就不会变**,翻三天前的对话
// 也还是那一轮的数。代价是它约等于 diff 卡上显示的那个数,不是 git 意义上的精确 diff。

import type { ChatItem } from './chat-types'

/** 清单里的一行。 */
export interface TurnFileChange {
  /** 原样的路径(工具入参或检查点给的,通常是绝对路径)。展示时再掐短。 */
  path: string
  /** 新增行数。没有卡的文件恒为 0(见头注)。 */
  insertions: number
  /** 移除行数。同上。 */
  deletions: number
  /** 这一轮里新建的(Write 到一个不存在的文件)。 */
  created: boolean
  /**
   * 这一轮里有 diff 卡撑着吗。false = 只有检查点知道它被改过(多半是 Bash 干的),
   * 于是它那一行不显示 `+x −y` —— 显示 `+0 −0` 会被读成"改了个寂寞"。
   */
  carded: boolean
}

export interface TurnChanges {
  files: TurnFileChange[]
  /** 所有有卡的文件的行数合计。 */
  insertions: number
  deletions: number
  /**
   * 这一轮**总共**碰了几个文件 —— 以检查点的 `fileCount` 为准(它连被 CHECKPOINT_FILES_CAP
   * 截掉的那些也数在内),没有检查点时退化成 `files.length`。
   * ⚠️ 它可以**大于** `files.length`:文件太多被截断了。展示层据此说"等等"。
   */
  total: number
}

/** 一段文本占几行。空串是 0 行(Write 的 oldText 就是空串),末尾那个换行不算一行。 */
function lineCount(s: string): number {
  if (!s) return 0
  const body = s.endsWith('\n') ? s.slice(0, -1) : s
  return body.split('\n').length
}

/**
 * 两个路径指的是同一个文件吗。
 *
 * 为什么不能直接 `===`:检查点给的是 CLI 解析过的**绝对**路径,而工具卡上的 `filePath`
 * 是模型写进入参的那一串 —— 多数时候也是绝对路径,但相对路径完全合法。不认这一层,
 * 同一个文件会在清单里出现两次(一次带行数、一次不带),那比少一行更糟。
 *
 * 判据:一模一样,或者其中一个是另一个的**路径后缀**(必须落在 `/` 边界上 ——
 * 否则 `a/foo.ts` 会认领 `a/bar-foo.ts`)。
 */
export function samePath(a: string, b: string): boolean {
  if (a === b) return true
  const [long, short] = a.length >= b.length ? [a, b] : [b, a]
  if (!short) return false
  return long.endsWith(short) && long[long.length - short.length - 1] === '/'
}

/**
 * 把一段(section body)里的文件改动收成一份清单。**纯函数**。
 *
 * 顺序 = 第一次出现的顺序:有卡的按卡在时间线里的先后,只有检查点知道的那些排在后面。
 * 刻意不按行数排 —— 人翻这份清单是为了对上刚才看过的那几张卡,顺序一变就对不上了。
 */
export function turnChanges(body: readonly ChatItem[]): TurnChanges {
  const files: TurnFileChange[] = []
  const find = (p: string): TurnFileChange | undefined => files.find((f) => samePath(f.path, p))

  for (const it of body) {
    if (it.kind !== 'tool' || !it.change?.filePath) continue
    const ch = it.change
    // ⚠️ 只数**做成了的**那些。一次失败的 Edit(old_string 没匹配上)照样带着 change 挂在
    //    卡上,把它算进去的话清单里会多出一个根本没被改过的文件。
    if (it.isError) continue
    let row = find(ch.filePath)
    if (!row) {
      row = { path: ch.filePath, insertions: 0, deletions: 0, created: false, carded: false }
      files.push(row)
    }
    row.carded = true
    row.created = row.created || !!ch.created
    for (const h of ch.hunks) {
      row.deletions += lineCount(h.oldText)
      row.insertions += lineCount(h.newText)
    }
  }

  // 检查点:补上只有它知道的那些文件,并把"这一轮一共几个"定下来。
  // ⚠️ 一段里可能有**多条**检查点(自动压缩会把一轮从中间切开,两半各落一次盘)。
  let counted = 0
  let sawCheckpoint = false
  let allListed = true
  for (const it of body) {
    if (it.kind !== 'checkpoint') continue
    sawCheckpoint = true
    counted += it.fileCount
    // 没带 `files` 的检查点(老会话,或者被 CHECKPOINT_FILES_CAP 截过的那种)= 名单不全,
    // 这时 `files.length` 说了不算,只能退回去信它自报的数。
    if (!it.files || it.files.length < it.fileCount) allListed = false
    for (const p of it.files ?? []) {
      if (find(p)) continue
      files.push({ path: p, insertions: 0, deletions: 0, created: false, carded: false })
    }
  }

  return {
    files,
    insertions: files.reduce((n, f) => n + f.insertions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
    // 名单全 ⇒ 直接数并集(两条检查点碰了同一个文件时,把 fileCount 相加会重复计数)。
    // 名单不全 ⇒ 信自报的数,但不能小于已经列出来的那几行(老检查点没有 files,卡却有)。
    // 压根没有检查点(还在跑、或这一轮没落盘)⇒ 只能按卡数。
    total: sawCheckpoint ? (allListed ? files.length : Math.max(counted, files.length)) : files.length
  }
}
