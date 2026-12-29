// 两套 Git 界面(经典两栏 / magit buffer)共用的那些件。
//
// ## 为什么先抽再写,而不是各写一份
//
// 抄一份的代价在**第二次改动**时才出现,而那时已经没人记得有两份了:`friendlyGitError` 加一
// 条翻译、`runNet` 里那颗「强制推送」的提示、两步确认的 3 秒回弹 —— 每一条都必然有一套漏掉,
// 而漏掉的那套不会报错,只是行为不一样。经典面板里那颗 force 按钮的历史本身就是这个形状。
//
// ⚠️ 这里只放**与界面形态无关**的东西。凡是"两栏怎么排"「section 怎么折」这类,各自留在
// 各自的文件里 —— 硬凑的复用会让两边都不敢改。

import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitCommitFile, GitNetResult, GitOpResult, GitRetrack, GitStatusFile } from '../../../shared/git'
import type { GitSequencer } from '../../../shared/git-state'

/**
 * 一条提交里的**子模块**行右边那截字 —— 直接说出「指向的提交从哪换到哪」。
 *
 * ⚠️ 只写"子模块"等于没说。人在这一行上要判断的就是这一件事:新指针对不对。
 * emacs-magit 把这两个 sha 画在 diff 正文里(`-/+Subproject commit …`),而那得点开才看得到 ——
 * 既然建文件列表那条命令已经把它们带回来了(见 main 侧 parseRawDiff),就写在行上。
 *
 * 不是子模块时返回 undefined,调用方照常画自己那截(目录名 / 状态词)。
 */
export function commitSubHint(f: GitCommitFile): string | undefined {
  if (!f.submodule) return undefined
  const a = f.subFrom?.slice(0, 7)
  const b = f.subTo?.slice(0, 7)
  if (a && b) return `子模块 ${a} → ${b}`
  // 只有一侧:这条提交**加进来**或**移掉了**这个子模块 —— 和"换了个指针"不是一回事,
  // 说成箭头的话会让人去找一个根本不存在的旧 sha。
  if (b) return `子模块 · 这条提交加进来的(${b})`
  if (a) return `子模块 · 这条提交移掉的(原先 ${a})`
  return '子模块'
}

export const GIT_STATUS_LABEL: Record<GitStatusFile['status'], string> = {
  M: '改动',
  A: '新增',
  D: '已删除',
  R: '改名',
  U: '新文件',
  C: '冲突'
}

/** 大白话 relative time for commit rows (detail views show the full date). */
export function timeAgo(unixSec: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - unixSec)
  if (s < 60) return '刚刚'
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`
  const d = new Date(unixSec * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * Map git's English stderr to 大白话 for the common failures; else show it raw.
 *
 * ⚠️ 判据是**英文子串** —— 这是 `gitEnv()` 把 `LC_ALL` 钉死在 C 的全部理由(main/git-run.ts)。
 * 中文 locale 下这五条一条都不匹配,而失效是静默的:面板上直接甩一段生的 git 输出。
 */
export function friendlyGitError(err: string): string {
  if (/tell me who you are|user\.name|user\.email/i.test(err))
    return 'git 还不知道你的署名。可以让 AI 帮你设置(git config user.name / user.email)。'
  if (/would be overwritten by checkout|local changes/i.test(err))
    return '有未提交的改动和目标分支冲突——先提交或撤销改动,再切换分支。'
  if (/not fully merged/i.test(err)) return '这个分支还有未合并的提交,git 拒绝删除(先合并或确认不再需要)。'
  if (/nothing to commit/i.test(err)) return '没有可提交的改动。'
  if (/already exists/i.test(err)) return '同名分支已存在,换个名字。'
  return err.length > 300 ? `${err.slice(0, 300)}…` : err
}

/** One %D decoration → badge kind (current branch / local / remote / tag). */
export function refBadge(r: string): { label: string; kind: 'head' | 'branch' | 'remote' | 'tag' } {
  if (r.startsWith('tag: ')) return { label: r.slice(5), kind: 'tag' }
  if (r.startsWith('HEAD -> ')) return { label: r.slice(8), kind: 'head' }
  if (r === 'HEAD') return { label: 'HEAD', kind: 'head' }
  if (r.includes('/')) return { label: r, kind: 'remote' }
  return { label: r, kind: 'branch' }
}

/** 一条提交的装饰,合并之后要画的东西 —— 见 {@link mergeRefBadges}。 */
export type RefDeco =
  | { kind: 'head' | 'branch'; label: string }
  | { kind: 'remote'; label: string }
  | { kind: 'tag'; label: string }
  | { kind: 'merged'; ns: string; name: string; nameKind: 'head' | 'branch' }

/**
 * 合并「本地分支和跟踪它的远程分支指着同一条提交」这种装饰 —— emacs magit log buffer
 * 的画法:不画 `online` 和 `origin/online` 两个徽章,画一个 `origin/online`,`origin/`
 * 用远程那档色(绿)、`online` 用本地分支那档色(color 区分本地/远程,current 靠方框,不靠
 * 再多一种颜色);方框只箍 `online`,`origin/` 在框外 —— 见 `.gitref--merged`。
 * 省的是「两个徽标其实同一件事」这部分空间。
 *
 * ⚠️ 判定"是不是同一件事"只能靠名字相等(远程 ref 去掉最后一节 `/` 之前的部分)——
 * `%D` 里本地分支和它的 remote-tracking ref 是两条独立的装饰,没有更强的信号能确认它们
 * 是"同一条分支的两个视角"而不是恰好同名。这和真实 git 的判定标准一致(magit 也只按名字比)。
 */
export function mergeRefBadges(refs: readonly string[]): RefDeco[] {
  const parsed = refs.map((r) => refBadge(r))
  const usedRemote = new Set<number>()
  const mergedRemoteOf = new Map<number, number>()
  parsed.forEach((p, i) => {
    if (p.kind !== 'head' && p.kind !== 'branch') return
    const j = parsed.findIndex(
      (q, k) => !usedRemote.has(k) && q.kind === 'remote' && q.label.slice(q.label.lastIndexOf('/') + 1) === p.label
    )
    if (j < 0) return
    usedRemote.add(j)
    mergedRemoteOf.set(i, j)
  })
  const out: RefDeco[] = []
  parsed.forEach((p, i) => {
    if (usedRemote.has(i)) return
    const j = mergedRemoteOf.get(i)
    if (j === undefined) {
      out.push(p)
      return
    }
    const remote = parsed[j]
    const slash = remote.label.lastIndexOf('/')
    // `mergedRemoteOf` 只在上面那个 forEach 判过 `p.kind === 'head' || p.kind === 'branch'`
    // 才会写入 —— 这里的类型系统看不到两个 forEach 之间的这层约束,断言是安全的。
    out.push({ kind: 'merged', ns: remote.label.slice(0, slash + 1), name: p.label, nameKind: p.kind as 'head' | 'branch' })
  })
  return out
}

// ── 「这一下会发生什么」:危险确认的说辞 ──────────────────────────────────────
//
// ⚠️ 这一段是**两套界面唯一的一份**。理由不是省字数,是这些句子**本身就是安全机制**:
// 一句「没提交的东西会丢」漏在其中一边,那一边就变成"点两下就没了,而且没人告诉你"。
// 抄一份的话第二次改动必然只改一边,而漏掉的那边**不报错**——它只是少说了一句话。
//
// 写法上两条纪律,照抄 magit 那边定下来的:
//  ① 说**后果**,不说命令名。「reset --hard」对不认识它的人等于没说;
//     「没提交的东西会丢」谁都读得懂。
//  ② 带上**具体对象**(哪个分支、哪个 ref、几个文件)—— 泛泛的「确定吗?」等于没问。
export const gitWarn = {
  /** 改写已经推上去的提交(amend / fixup --now / rebase 到上游 …)。 */
  amendPublished: '上一条已经推上去了 —— 改了它,本地就和远端分叉,之后只能强推(P 菜单里的 -f)。',
  discardFiles: (n: number): string => `丢掉 ${n} 个文件的全部改动`,
  /** `label` 是 magit 那边算出来的「这 3 行 / 这一块」。 */
  discardPart: (label: string): string => `丢掉这 ${label}`,
  /**
   * 「连工作区一起回退」这件事的后果,单独一条。
   *
   * 它被**四个地方**用:reset --hard 的确认、把当前分支倒回去的确认、`b X` 的提示、
   * `X h` 的提示 —— 四处说法不一致(「会丢」/「会被覆盖」/「全部作废」)时,人得逐条重新
   * 判断"这次是不是那个意思",而它们说的其实是同一件事。
   */
  losesUncommitted: '没提交的东西会丢',
  resetHard: (ref: string): string => `reset --hard 到 ${ref} —— ${gitWarn.losesUncommitted}`,
  branchResetCurrent: (name: string, to: string): string =>
    `把当前分支 ${name} 倒回 ${to} —— ${gitWarn.losesUncommitted}`,
  /**
   * ⚠️ 「整个仓库」四个字不能省:cwd 是仓库根(git-ipc 的 withRepoDir),子目录项目里这一下连项目
   *    目录之外、兄弟目录里没提交的改动也一起覆盖(main/git-ipc/commit.ts 的 resetWorktree)。
   */
  checkoutOverwrite: (ref: string): string => `把整个仓库的工作区换成 ${ref} 的样子 —— 没提交的改动会被覆盖`,
  dropStash: (label: string): string => `丢掉 ${label}(不可逆)`,
  forcePushHard: '裸强推 —— 会覆盖远端上别人的提交',
  sequencerAbort: '放弃这次操作,退回起点(已解掉的冲突全部作废)',
  untrack: (path: string): string => `让 git 不再跟踪「${path}」—— 文件**留在盘上**,只是从索引里拿掉`,
  deleteTag: (name: string): string => `删掉标签 ${name}(本地的;已经推上去的还在远端)`,
  removeRemote: (name: string): string => `删掉远端 ${name} —— 它下面那些 remote-tracking 分支会一起没`,
  /** 工作树:**不带 --force**,所以里面有没提交的东西时 git 自己会拒绝(见 git-ipc 那条测试)。 */
  removeWorktree: (at: string): string => `移除工作树 ${at}(目录会被删掉)`,
  /**
   * 子模块的彻底移除。⚠️ 这句要把「三样东西一起没」说全 —— 人按 `o k` 时脑子里往往只有
   * "把这个目录拿掉",而 `.gitmodules` 里那一条和索引里那一条也跟着走了。
   */
  removeSubmodule: (path: string): string => `彻底移掉子模块 ${path} —— 目录、索引里那条、.gitmodules 里那条一起没`
} as const

// ── 退路:动手**之后**必须打出来的那句「怎么捞回来」────────────────────────
//
// ⚠️ 留了备份却不说等于没留。这几句和上面那些成对:上面是"要不要做",这里是"做完了怎么后悔"。
// 同样只此一份 —— 两边各写的话,措辞会漂成"看起来是两种不同的保证"。
export const gitUndo = {
  /** stash 备份。`sha` 可能取不到 —— 那时**说出取不到**,别编一个。 */
  stash: (sha: string | null | undefined): string =>
    `gc 之前还能捞:git stash apply ${sha ?? '(没拿到备份 sha)'}`,
  /** ⚠️ 整棵工作树的快照:捞回来时**别的改动会一起回来**,这句必须跟着。 */
  stashWholeTree: (sha: string | null | undefined): string =>
    `${gitUndo.stash(sha)} —— ⚠️ 那是**整棵工作树**动手前的快照,别的改动会一起回来。`,
  /** reset 的退路。`previous` 是主进程在动手**之前**回读的 HEAD —— reflog 的 `HEAD@{1}`
   *  会随下一次操作滑动,不能当凭据。 */
  reset: (previous: string | null | undefined): string =>
    `回得去:git reset --hard ${previous ?? '(没拿到原来的 sha)'}`
} as const

/**
 * 「这一条会不会改到已经推上去的历史」。
 *
 * 判据:有上游、而且 HEAD 之上一条未推的都没有 ⇒ HEAD 就是远端那一条。这时 amend / reset
 * 之后本地与远端会分叉,**只能强推**才推得上去 —— 那句话必须在确认里说出来(见
 * {@link gitWarn.amendPublished}),否则人下一步会撞在一个看不懂的 non-fast-forward 上。
 *
 * 参数取**结构最小的那个形状**,不认 GitRepoState —— 经典面板读的是 status/branches
 * 那套更薄的返回,认死一个大类型会逼它多读一次仓库。
 */
export function willRewritePublished(s: { hasUpstream: boolean; ahead: number }): boolean {
  return s.hasUpstream && s.ahead === 0
}

// ── 中间态(rebase / merge / cherry-pick / revert / am / bisect 停在半路)──────
//
// 两套界面画法完全不同(magit 是一段可展开的 section,经典面板是一条横幅),但**说的话必须
// 是同一句** —— 「正在把 X 变基到 Y」这类描述是人判断"我现在该按什么"的唯一依据。

const shortSha = (s: string): string => s.slice(0, 7)

/** 中间态那一段的标题 —— 说清在做什么、做到第几步。 */
export function sequencerLabel(s: GitSequencer): string {
  switch (s.kind) {
    case 'none':
      return ''
    case 'merge':
      return `正在合并 ${s.heads.map(shortSha).join(' ')}`
    case 'rebase':
      return `正在把 ${s.headName || 'HEAD'} 变基到 ${shortSha(s.onto)}`
    case 'am':
      return '正在应用邮件补丁(am)'
    case 'cherry-pick':
      return `正在拣选 ${shortSha(s.head)}`
    case 'revert':
      return `正在回退 ${shortSha(s.head)}`
    case 'bisect':
      // ⚠️ 定位到了也**还在 bisect 里**(BISECT_* 全在、HEAD 还游离着),所以这一档照样出现,
      //    只是话不一样。说成"二分完成"会让人以为可以走了 —— 而他其实还站在游离 HEAD 上。
      //    (经典面板的横幅和 magit 的段名共用这一句,两处必须说同一件事。)
      return s.tally.firstBad
        ? `二分查找:找到了 ${shortSha(s.tally.firstBad)} —— 还没收摊,B r 回去`
        : '正在二分查找(bisect)'
  }
}

/**
 * 中间态那四个动作的名字。
 *
 * ⚠️ 只共用**名字**,不共用 magit 那边的 `hint` —— 那些 hint 是**按菜单分别写的**
 * (rebase 里说"已解掉的冲突全部作废",am 里说"已打上的补丁全部作废"),压成一句通用的
 * 就等于把更准的那句话删掉。经典面板的横幅是通用入口,所以它用 {@link gitWarn.sequencerAbort}。
 */
export const SEQ_ACT_LABEL = {
  continue: '继续',
  skip: '跳过这一条',
  abort: '放弃,退回起点',
  quit: '退出,留在原地'
} as const

/** 两步确认的自动回弹时长。 */
const CONFIRM_REVERT_MS = 3000

/** 脏工作区导致切换失败的那个目标分支。`remote` = 它来自远程分支组,重试要走 checkoutRemote。 */
export interface ConflictBranch {
  name: string
  remote: boolean
}

export interface GitOps {
  opBusy: boolean
  opError: string
  opNote: string
  forceOffer: boolean
  /** 拉取报 `upstream-mismatch` 时的修法(把 branch 的 upstream 从 from 改成 to)。 */
  retrackOffer: GitRetrack | null
  conflictBranch: ConflictBranch | null
  /** 当前被"武装"的那颗危险按钮的键('push' / `delbr:x` / `discard:x` / …)。 */
  confirmKey: string | null
  /** 成功一次 +1 —— 调用方拿它当刷新的 key。 */
  tick: number
  /** 手动 +1(界面上那颗 ↻)。写操作成功后 runOp/runNet 会自己 bump,不用再调。 */
  bump: () => void
  setOpError: (v: string) => void
  setOpNote: (v: string) => void
  setForceOffer: (v: boolean) => void
  setConflictBranch: (v: ConflictBranch | null) => void
  setConfirmKey: (v: string | null) => void
  runOp: (op: () => Promise<GitOpResult>, after?: () => void) => Promise<GitOpResult | null>
  runNet: (op: () => Promise<GitNetResult>, what: string, opts?: { slow?: string; after?: () => void }) => Promise<void>
}

/**
 * 一次写操作的执行体 + 两步确认 —— 两套界面共用同一条路径。
 *
 * 合成**一个** hook 而不是两个:`runOp` 成功后要清掉那颗武装着的按钮,拆开的话调用方必须
 * 记得把 setter 传进来,而"记得"正是这一层反复在躲的东西。
 */
export function useGitOps(): GitOps {
  const [opBusy, setOpBusy] = useState(false)
  const [opError, setOpError] = useState('')
  const [opNote, setOpNote] = useState('')
  const [forceOffer, setForceOffer] = useState(false)
  const [retrackOffer, setRetrackOffer] = useState<GitRetrack | null>(null)
  const [conflictBranch, setConflictBranch] = useState<ConflictBranch | null>(null)
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  // opBusy 的**当前**值 —— runOp/runNet 是 useCallback 包的,闭包里那个会过期。
  const busyRef = useRef(false)
  busyRef.current = opBusy
  const bump = useCallback(() => setTick((t) => t + 1), [])

  // 没确认的危险按钮过一会儿自己回弹(防手滑)。
  useEffect(() => {
    if (!confirmKey) return
    const t = setTimeout(() => {
      // ⚠️ 键盘正停在那颗按钮上时**不回弹**。这条回弹防的是"点歪了就走开",而焦点在按钮上
      // 说明人正对着它读那行字(推到哪个远端、几个提交)—— 3 秒读不完,回弹等于把确认从
      // 他手里抽走,而且他按下的回车会落在一颗已经变回"推送"的按钮上,于是又要从头来。
      // 只跳过这一次、不重排:焦点是他自己挪上去的,那就由他决定什么时候按。
      const el = document.activeElement
      if (el instanceof HTMLElement && el.classList.contains('is-confirm')) return
      setConfirmKey(null)
    }, CONFIRM_REVERT_MS)
    return () => clearTimeout(t)
  }, [confirmKey])

  /** Run one write operation: serialize, surface errors in 大白话, refresh on
   *  success. Returns the raw result (null if skipped) for caller-side reactions. */
  const runOp = useCallback(async (op: () => Promise<GitOpResult>, after?: () => void): Promise<GitOpResult | null> => {
    if (busyRef.current) return null
    busyRef.current = true
    setOpBusy(true)
    setOpError('')
    // 上一条回执(取回完成、丢掉了 X…)说的是上一个动作,你又点了别的,它就该下去了。
    setOpNote('')
    setConflictBranch(null)
    setRetrackOffer(null)
    const r = await op()
    setOpBusy(false)
    busyRef.current = false
    setConfirmKey(null)
    if (!r.ok) {
      setOpError(friendlyGitError(r.error))
    } else {
      after?.()
      setTick((t) => t + 1)
    }
    return r
  }, [])

  /**
   * 跑一条**联网**的 git(取回 / 拉取 / 推送)。
   *
   * 与 runOp 的区别只有两处,而两处都关乎"这一下到底成了没有":
   *  · **成功也要说一句**(`opNote`)—— fetch 成功时工作区一个字都不变,不说话就和"点了没反应"
   *    长得一模一样;
   *  · 失败时**直接用主进程给的那句话**,不再过 `friendlyGitError` —— 联网失败已经在主进程按
   *    `kind` 归过类、而且给了能照着做的下一步(见 git-classify 的 classifyNet),再翻一次只会
   *    把那句话糊掉。
   * `not-fast-forward` 时顺手把「强制推送」亮出来 —— 那正是你此刻要做的决定。
   *
   * `opts.slow` 是给推送用的:装了 pre-push 钩子的仓库,推送要先在本地跑完检查(本仓库 93.8s),
   * 而一个一分半不动的 spinner 和"卡死了"长得一模一样 —— 必须当场说出它在等什么。
   *
   * `opts.after` 和 runOp 的那个同义:**只在成功时**跑(收起就地起名的表单这一类)。
   * ⚠️ 它是个参数而不是"调用方自己在 await 之后写一行":失败时不能收表单 —— 收了的话人刚打
   * 的名字和地址一起没了,而他多半只是打错一个字母。
   */
  const runNet = useCallback(
    async (op: () => Promise<GitNetResult>, what: string, opts?: { slow?: string; after?: () => void }): Promise<void> => {
      if (busyRef.current) return
      busyRef.current = true
      setOpBusy(true)
      setOpError('')
      setOpNote(opts?.slow ? `正在${what} —— ${opts.slow}` : `正在${what}…`)
      setForceOffer(false)
      setRetrackOffer(null)
      const r = await op()
      setOpBusy(false)
      busyRef.current = false
      setConfirmKey(null)
      if (!r.ok) {
        setOpNote('')
        setOpError(r.error ?? `${what}失败了。`)
        if (r.kind === 'not-fast-forward') setForceOffer(true)
        // ⚠️ upstream 指歪时**不**亮强制推送:分叉的是你和 master,不是你和自己的远端分支,
        //    那时该做的是改跟踪,强推只会把人引到一个和问题无关的危险动作上。
        if (r.kind === 'upstream-mismatch' && r.retrack) setRetrackOffer(r.retrack)
        return
      }
      setOpNote(r.summary ?? `${what}完成。`)
      opts?.after?.()
      setTick((t) => t + 1)
    },
    []
  )

  return {
    opBusy,
    opError,
    opNote,
    forceOffer,
    retrackOffer,
    conflictBranch,
    confirmKey,
    tick,
    bump,
    setOpError,
    setOpNote,
    setForceOffer,
    setConflictBranch,
    setConfirmKey,
    runOp,
    runNet
  }
}
