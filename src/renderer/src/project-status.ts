// ─────────────────────────────────────────────────────────────────────────────
// 顶部工具条左侧那条常驻状态 —— 把 GitRepoStatus 读成几枚 chip。纯函数。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么单独一个文件:这里全是"什么时候该显示什么"的判断,而它们**在界面上错了看不出来**
// —— 一个多数出来的改动数看起来和真的一模一样。放在纯函数里才有地方钉住。
//
// ## 常驻位的准入标准
//
// 三条**同时**成立才配占这一行:①它会在你不看的时候变化;②变化会改变你下一步动作;
// ③现在别处看不见。按这条筛掉的东西同样重要,记在这儿免得又被加回来:
//   · **dev server 在不在跑** —— 项目标签上已经有一颗绿点(App 的 projectSignals.dev),
//     重复。local-signals.ts 的文件头为此写过一整段。
//   · **agent 忙 / 在等权限** —— 同上,标签的 busy / attention 在承担。
//   · **上次命令跑成没跑成** —— 已经在按钮自己身上(project-toolbar 的 projbar__outcome)。
//
// ## 为什么 behind 不上条
//
// `behind` 读的是上次 fetch 留下的 remote-tracking ref,**不联网**(见 shared/git.ts)。
// 这个应用里没有任何定时 fetch,所以不点「取回」的话它**永远是 0**。常驻一个永远是 0 的
// 「↓0」会被读成"我是最新的" —— 那比不显示更糟。它只进 tooltip,并且带上"上次取回时"这句
// 限定语。

import type { GitRepoStatus } from '../../shared/git'

/**
 * 一枚 chip。`tone` 只决定颜色,不决定有没有 —— 有没有是 {@link statusChips} 的事。
 *
 * `n` / `unit` 是**给排版用的拆分**:条上数字要重一档 + 等宽(9→10 不跳宽度),单位要灰一档,
 * 两截各画一个 span。`text` 仍是拼好的整句 —— 读屏({@link statusSummary})和 tooltip
 * ({@link statusTitle})照旧读它,那两处要的是"一句话",不是散字。
 *
 * ⚠️ 拆出来之后**两边必须说同一件事**:`text` 是由 `n`/`unit` 拼的,不是另写一份。分开写的话
 *    某天改了单位用词只会改一边,而屏幕上看到的和读屏念出来的从此不一致 —— 这种错没人看得见。
 *    分支那枚没有数字,`n`/`unit` 缺席。
 */
export interface StatusChip {
  key: 'branch' | 'conflict' | 'dirty' | 'ahead' | 'stash'
  text: string
  tone: 'plain' | 'accent' | 'warn' | 'danger'
  n?: number
  unit?: string
}

/** 造一枚带数字的 chip —— `text` 由 `n`/`unit` 拼出来,杜绝两边各写一份。 */
function count(key: StatusChip['key'], n: number, unit: string, tone: StatusChip['tone']): StatusChip {
  return { key, text: `${n} ${unit}`, tone, n, unit }
}

/**
 * 改动了几个**文件**。
 *
 * ⚠️ 不是 `files.length`:一个路径在 GitStatusFile 里可以出现**两次** —— 一次 staged(索引 vs
 * HEAD)、一次 unstaged(工作区 vs 索引),这是 git 面板要的 VSCode 式拆分(见 shared/git.ts)。
 * 直接数长度的话,「改了一个文件、暂存了一半」会显示成「2 改动」,而这种错在界面上和真的
 * 长得一模一样。按 path 去重。
 */
export function changedCount(st: GitRepoStatus): number {
  return new Set(st.files.map((f) => f.path)).size
}

/** 冲突了几个文件(status 'C')。同样按 path 去重 —— 冲突条目本来只会出现在未暂存那一侧,
 *  但去重的成本是零,而"哪天 pushStatusEntries 改了"的成本不是。 */
export function conflictCount(st: GitRepoStatus): number {
  return new Set(st.files.filter((f) => f.status === 'C').map((f) => f.path)).size
}

/**
 * 条上显示哪几枚,从左到右。
 *
 * 分支名**永远在**(哪怕仓库很干净)—— 它才是这一行存在的第一理由:多项目常驻的界面里切回来
 * 时,分支不一定是你记得的那个,而「以为在 feature 上、其实在 main 上改」是真会发生的事故。
 * 其余几枚都是 0 就不占位(见文件头的准入标准:没有的东西不该占着眼睛)。
 *
 * 冲突排在改动数**前面**:正在冲突时"改了几个文件"根本不是你关心的事,你只能先解冲突。
 */
export function statusChips(st: GitRepoStatus | null): StatusChip[] {
  if (!st || !st.isRepo) return []
  const out: StatusChip[] = []
  out.push({ key: 'branch', text: st.branch, tone: 'plain' })
  const conflicts = conflictCount(st)
  if (conflicts > 0) out.push(count('conflict', conflicts, '冲突', 'danger'))
  const changed = changedCount(st)
  // 冲突文件本身也算在 changed 里(它确实是改动),不减掉 —— 减掉的话「1 冲突」旁边会出现
  // 「0 改动」或者干脆没有改动 chip,而工作区明明是脏的。两枚各说各的更诚实。
  if (changed > 0) out.push(count('dirty', changed, '改动', 'accent'))
  if (st.ahead > 0) out.push(count('ahead', st.ahead, '未推', 'warn'))
  if (st.stashes > 0) out.push(count('stash', st.stashes, '搁置', 'plain'))
  return out
}

/** 一句话总结,给 aria-label 用(chip 是几段分开的 span,读屏会念成散字)。 */
export function statusSummary(st: GitRepoStatus | null): string {
  const chips = statusChips(st)
  if (chips.length === 0) return '不是 git 仓库'
  return `仓库状态:${chips.map((c) => c.text).join('、')}`
}

/**
 * tooltip 全文。**behind 只在这里出现**,而且必须带着"上次取回时"那句限定 —— 见文件头。
 *
 * 「没有上游」也只在这里说:它不满足准入标准第①条(不会在你不看的时候变),但你点「推送」
 * 之前会想知道,而 tooltip 正是"点之前扫一眼"的地方。
 */
export function statusTitle(st: GitRepoStatus | null): string {
  if (!st || !st.isRepo) return '这个项目不是 git 仓库'
  const lines: string[] = [`分支:${st.branch}`]
  if (st.unborn) lines.push('还没有任何提交(unborn HEAD)')
  const conflicts = conflictCount(st)
  if (conflicts > 0) lines.push(`${conflicts} 个文件有冲突 —— 先解决冲突`)
  const changed = changedCount(st)
  lines.push(changed > 0 ? `${changed} 个文件有未提交的改动` : '工作区干净')
  if (!st.hasUpstream) {
    lines.push('这个分支还没有上游 —— 推送时会同时设为上游')
  } else {
    lines.push(`领先上游 ${st.ahead} 个提交,落后 ${st.behind} 个`)
    lines.push('⚠️ 落后几个是**上次「取回」时**的样子 —— 不联网算不出更新的')
  }
  if (st.stashes > 0) lines.push(`${st.stashes} 组改动放在一边(stash)`)
  lines.push('点一下 → 打开代码库管理')
  return lines.join('\n')
}
