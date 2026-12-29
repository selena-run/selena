// **具体的 helm 源** —— 「文件」「命令」「对话」这些各是什么、能对它们做什么。
//
// 框架在 renderer/helm.tsx(界面)与 renderer/emacs/helm.ts(数据 + 纪律),这个文件只回答
// 一句话:**某一类东西是什么样的候选**。
//
// ⚠️ 纪律 ③ 在这里兑现:一个源在**所有入口里是同一个对象** —— 「文件源」在 ⌘P 里和在
// helm-mini 里动作完全一样。所以源是**工厂函数**(要注入 open / attach 这些落点),
// 而不是四个入口各自现拼一份 actions 数组。现拼的话迟早出现"在这个入口能 @ 进对话、
// 在那个入口不能",而那种差别没有任何界面痕迹。

import { message } from './echo'
import { aliasKeyLabels, baseName, dirName, formatSignature, formatStoredPath } from './ui-shared'
import type { HelmAction, HelmSource } from './emacs/helm'
import { NO_ARG, toArg, type Given } from './emacs/prefix-arg'
import { usedArg } from './prefix-arg'
import type { HelmSession } from './helm'
import type { FileIndexStatus, SearchHit } from '../../shared/fs'
import type { MergedCommand } from '../../shared/run-commands'
import { matchRanges, preparePaths, rankIndex, type PathIndex } from '../../shared/path-match'
import { agHighlights, parseAgQuery, type AgQuery } from '../../shared/ag-query'
import { candidateHits, rankCandidates } from './emacs/minibuffer'
import { rankCommands } from './emacs/command-match'
import { directKeyAt } from '../../shared/focus-tabs'
import { commandsInStack, resolveKey, type LayerStack } from '../../shared/keymap'
import type { Command, CommandId } from '../../shared/commands'
import type { KeybindAction } from '../../shared/store'
import { effectiveLeaderKeys } from '../../shared/leader'
import { HELM_FILE_CHORDS } from '../../shared/helm-keys'

/** 一次列多少个文件。键盘列表是从上往下读的 —— 比这更多是"该再打一个字"的信号,
 *  不是"该滚更久"。数值沿用 overlays.tsx 的 QUICK_OPEN_MAX(主进程那侧上限 500)。 */
const FILE_MAX = 100

/**
 * **空查询串时**这个源最多列几条(helm-mini 里给的那个数)。
 *
 * 它和上面那个上限是两件事:`FILE_MAX` 管的是"打了字之后命中太多",这个管的是"还没打字"。
 * helm-mini 一个框里叠着五个源,任何一个在空查询串下摊开一百行,后面几个源就被挤到屏幕
 * 外面去了 —— 而这块面板的空间记忆(「命令永远在最后」)全靠所有源都看得见。
 *
 * ⚠️ 抬头仍然只写「文件」,不写「最近 6 个」。**2026-09-08 之后这份数据有了**
 * (renderer/frecency.ts 的两张表),helm-mini 的文件档空串时喂进来的确实是最近碰过的 6 条
 * (见 App.tsx 的 openMiniRef)—— 但那个框里**刻意不分档**:用户拍板过「其他源也都没有
 * 按照时间来分,否则都包含『最近 xx』等分类,就太复杂了」。截断本身照常报(`overflow`),
 * 于是抬头读作「6 · 还有 3812 条没列」,那句话是真的,而且它说的正是此刻该做的事:
 * 再打一个字。分档那套在 `⌥M p f` 里(那个入口只有文件,分得开)。
 */
export const IDLE_MAX = 6

/**
 * 索引满了时抬头上那半句(空串 = 没满 / 说不清,什么都不加)。
 *
 * ⚠️ 满了就**必须**说:5 万条之外的文件(Orbit 的 repos/ 下那几百个 clone 的后半截)
 * 在这个面板里搜不到,而"搜不到"和"不存在"在界面上长得一模一样 —— 不说就是一句假话。
 */
export function indexCapNote(s: FileIndexStatus | null): string {
  if (!s?.capped) return ''
  const cap = s.cap >= 10_000 && s.cap % 10_000 === 0 ? `${s.cap / 10_000} 万条` : `${s.cap} 条`
  const rest = s.nestedRepos > 0 ? `嵌套仓库收了 ${s.nestedListed}/${s.nestedRepos} 个` : '其余没收'
  return `索引满 ${cap},${rest}`
}

/** 会动磁盘的那几条。确认、落盘、通知编辑器全在 App 那边 —— 这里只管"有这条动作"。 */
export interface FileOps {
  trash: (paths: readonly string[]) => void
  rename: (path: string) => void
  copy: (paths: readonly string[]) => void
  /** 在这个目录里搜内容(→ helm-ag)。 */
  ag: (dir: string) => void
}

export interface FileSourceDeps {
  /** 在编辑器里打开(⌘P 原来的那条回车)。 */
  open: (path: string) => void
  /** 挂成下一轮的附件(走 App 的 attachSink → 活跃那份 Composer 的 addAttachment)。 */
  attach: (path: string, isDir?: boolean) => void
  /** 不给就没有删除 / 改名 / 复制 / 搜这个目录那四条。 */
  ops?: FileOps
}

/**
 * **文件能干的事,整个仓库就这一串**(纪律 ③)—— 「项目里找文件」、helm-mini 的文件档、
 * 「找文件」三处拿的是同一份。后者的候选不只是文件,所以路径和"是不是目录"由调用方抽。
 *
 * 键位照 helm:⌃S = 在这儿 grep,⌥⇧R / ⌥⇧C / ⌥⇧D = 改名 / 复制 / 删除。
 */
export function fileActions<T>(
  deps: FileSourceDeps & { openDir?: (dir: string) => void },
  pathOf: (t: T) => string,
  isDir: (t: T) => boolean = () => false
): HelmAction<T>[] {
  const paths = (ts: readonly T[]): string[] => ts.map(pathOf)
  const out: HelmAction<T>[] = [
    // ⚠️ 第一条就是回车(纪律 ②)。
    {
      key: 'o',
      label: '打开',
      hint: '在「代码」里打开',
      run: (ts) => {
        for (const t of ts) (isDir(t) ? (deps.openDir ?? deps.open) : deps.open)(pathOf(t))
      }
    },
    {
      key: 'a',
      label: '@ 进对话',
      hint: '挂成下一轮的附件(按路径引用,她自己去读)',
      run: (ts) => {
        // 项目根(空串)不挂:她本来就站在那儿,挂一枚空路径的 chip 说不出任何东西。
        const real = ts.filter((t) => pathOf(t))
        if (real.length === 0) return message('项目根目录不用挂 —— 她本来就在这儿')
        for (const t of real) {
          if (isDir(t)) deps.attach(pathOf(t), true)
          else deps.attach(pathOf(t))
        }
        message(real.length > 1 ? `挂上了 ${real.length} 个文件` : `挂上了 ${pathOf(real[0])}`)
      }
    },
    {
      key: 'w',
      label: '复制相对路径',
      // 多条时一行一个 —— 那正是要粘进对话或命令行的形状。
      run: (ts) => {
        const ps = paths(ts).map((p) => p || '.')
        window.api.clipboard.writeText(ps.join('\n'))
        message(ps.length > 1 ? `复制了 ${ps.length} 条路径` : `复制了 ${ps[0]}`)
      }
    }
  ]
  const ops = deps.ops
  if (!ops) return out
  // 项目根(空串)不许动:删它、改它的名都不是"对一个文件做的事"。
  const guard = (ts: readonly T[], f: (ps: string[]) => void): void => {
    const ps = paths(ts).filter(Boolean)
    if (ps.length === 0) message('项目根目录不能这么动')
    else f(ps)
  }
  return [
    ...out,
    {
      key: 's',
      label: '在这个目录里搜内容',
      chord: HELM_FILE_CHORDS.ag,
      bulk: false,
      run: (ts) => ops.ag(isDir(ts[0]) ? pathOf(ts[0]) : dirName(pathOf(ts[0])))
    },
    {
      key: 'r',
      label: '改名 / 移动',
      chord: HELM_FILE_CHORDS.rename,
      hint: '写的是整条路径,改目录那一段就是移动',
      bulk: false,
      run: (ts) => guard(ts, (ps) => ops.rename(ps[0]))
    },
    {
      key: 'c',
      label: '复制到…',
      chord: HELM_FILE_CHORDS.copy,
      hint: '问一个目标目录;重名的自动另起名字',
      run: (ts) => guard(ts, ops.copy)
    },
    {
      key: 'd',
      label: '移到回收站',
      chord: HELM_FILE_CHORDS.trash,
      hint: '先列出来问一句',
      run: (ts) => guard(ts, ops.trash)
    }
  ]
}

/**
 * 动手**之前**给人看的那张单子(emacs 删文件时也是把清单摆在旁边问)。
 * 回车 = 整份照做,同 renameEditSource:这条动作自己不干活,调用方认 `openHelm` 回来的布尔。
 */
export function confirmPathsSource(title: string, label: string, paths: readonly string[]): HelmSource<string> {
  return {
    id: 'confirm-paths',
    title,
    keyOf: (p) => p,
    candidates: (q) => rankBy(q, paths, (p) => p),
    render: (p, q) => ({ main: p, mainHits: candidateHits(q, p), icon: baseName(p) }),
    markable: false,
    actions: [{ key: 'y', label, bulk: false, run: () => {} }]
  }
}

/**
 * 文件源的**这一次**长什么样。全是**展示与取材**的事 —— **动作串一个字不改**(纪律 ③:
 * 一个源在所有入口里能做的事必须相同,所以这里没有、也不许有 `actions`)。
 *
 * 它存在的理由是 `⌥M p f` 里那三档(「新文件」/「最近打开」/「文件」)**是同一个源**的
 * 三次装配:换个抬头、换个取材池、把上面画过的减掉。另写两个源的话,那两档的回车、
 * ⌃Z「@ 进对话」、标记批量就要各自再实现一遍 —— 而漏掉一条没有任何界面痕迹。
 */
export interface FileSourceOpts {
  /**
   * 覆盖源 id。
   *
   * ⚠️ **同一个面板里的两个源不许同 id**:标记的身份是 `sourceId + NUL + keyOf(候选)`
   * (见 emacs/helm.ts 的 `entryKey`),同 id 的话「新文件」里标的那条会同时点亮「文件」
   * 档里的同一行,批量动作也会把它算两遍。
   */
  id?: string
  /** 覆盖抬头(默认「文件」)。 */
  title?: string
  /** 这一档不列的路径 —— 见 shared/path-match.ts 的 `RankOpts.exclude`(含那条"只减这一轮画过的")。 */
  exclude?: ReadonlySet<string>
  /** 「最近碰过」的弱排序信号 —— 见 `RankOpts.recent`。只在同档内起作用。 */
  recent?: readonly string[]
  /**
   * **空查询串**时列这几条,而不是索引里的头几条(仍受 `idleLimit` 截断)。
   *
   * helm-mini 的文件档要的就是这个:它不分档,所以"还没打字时该看到什么"这个问题只有
   * 一个答案 —— 最近碰过的那几条(见 renderer/frecency.ts 的 `mergedRecent`)。索引里的头
   * 几条除了"目录树排在最前面"没有任何含义。
   *
   * ⚠️ 和 `fixed` 是两件事:`fixed` 把池子**整个**换掉(打了字也只在那几条里找),这个
   * 只管空串那一屏,一打字就回到全量索引。
   * ⚠️ 截断的分母仍然是**整个索引**(见 capped 里那句)—— 不然抬头读作「就这 6 个文件」。
   */
  idlePool?: readonly string[]
  /**
   * 第 5 列那句话(「12 分钟前」)。给了就画,`undefined` 的行留空。
   *
   * 由调用方格式化(App.tsx 那边的 `relTime`),这个文件不碰时间 —— 一是免得为一列字
   * 把时间格式化搬进来,二是"多久以前"这句话在本仓已经有唯一实现了(history-sidebar)。
   */
  when?: (path: string) => string | undefined
}

/**
 * **项目文件**源。
 *
 * 性能上照搬 QuickOpen 的做法:开面板时**一次**拿走全量文件名索引(主进程那边有缓存),
 * 之后每敲一个键只在本地打分(rankIndex)。原来那种"每个键都 fs.findFiles"是一趟 IPC +
 * 主进程重走整棵树(大仓实测 19–42ms,还压着 120ms 防抖)——那正是它比 VSCode 迟钝的原因。
 *
 * ⚠️ 索引在**工厂里**取,不在 candidates 里 —— candidates 每记按键调一次。
 * 拿到之前 candidates 返回 Promise(面板画「正在找…」),拿到之后就是同步返回,
 * 于是打字路径上一个 await 都没有。
 */
export function fileSource(
  projectId: string,
  deps: FileSourceDeps,
  /** 空查询串时只列这么几条(见 IDLE_MAX)。⌘P 那个入口**不给** —— 它只有这一个源,
   *  摊开一百行正是它该干的事。 */
  idleLimit?: number,
  /**
   * 给了就**不问索引**,候选恒定是这几条(仍然按查询串筛/排,只是池子小)。
   *
   * 为什么要这个口子:正文里 `skins/{selena,ink,mint}.css` 那种一名多指的写法,点下去
   * 时**哪几个文件真的存在已经算出来了**(file-mentions.ts 的 ⓪)。把那个结论换成一个搜索
   * 词再让人搜一遍,等于把查到的东西扔掉 —— 而且搜出来的一堆邻居文件反而盖住了正主。
   *
   * ⚠️ 走这条时一趟 IPC 都不发:候选是调用方给的,`listAllFiles` 那份全量索引在这儿没用。
   */
  fixed?: readonly string[],
  /** 这一次的抬头 / 取材 / 去重 / 相对时间。见 {@link FileSourceOpts}。 */
  opts?: FileSourceOpts
): HelmSource<string> {
  let all: readonly string[] | null = fixed ?? null
  // 打分用的预算版(小写、文件名起点、字符位掩码 —— 见 shared/path-match.ts 的 PathIndex)。
  // 第一次打字时建一次,之后每个键都复用;连打时它还记着上一轮的幸存者,只在那些里面接着筛。
  let index: PathIndex | null = null
  const title = opts?.title ?? '文件'
  const loading: Promise<readonly string[]> = fixed
    ? Promise.resolve(fixed)
    : window.api.fs
        .listAllFiles(projectId)
        .then(async (r) => {
          // 满没满紧跟着问(主进程 5s 缓存里是同一次建出来的那份)。问不到 = 不加那半句,
          // 不是把列表也赔进去 —— 所以单独 catch。⚠️ 要在 `all` 赋值**之前**写好抬头:
          // 面板画出这一档的第一帧读的就是 src.title。
          const status = await Promise.resolve()
            .then(() => window.api.fs.indexStatus(projectId))
            .catch(() => null)
          const note = indexCapNote(status)
          if (note) src.title = `${title} · ${note}`
          all = r
          return r
        })
        .catch(() => {
          all = []
          return all as readonly string[]
        })

  /**
   * 筛 + 截,顺手报**截掉了几条**(见 HelmSource.overflow)—— 只画「100」等于说
   * "就这些了",而那是句假话:再打一个字很可能冒出一条更像的。
   *
   * ⚠️ 截掉几条用 rankIndex 的 `total`(命中总数,减过 exclude、截断之前)。它只把前
   * `lim` 条排好序,后面的只计数 —— 5 万条的池子里打一个 `a` 命中三万多条,全排一遍就是
   * 每个键几十毫秒。要 `FILE_MAX + 1` 那种只答得出"有没有被截"、答不出"截了几条"的半句
   * 实话,比不说更容易误导。
   */
  const capped = (r: readonly string[], q: string): readonly string[] => {
    const idle = !q.trim()
    // 空串那一屏可以换个池子(helm-mini 的「最近碰过的 6 条」),一打字就回到 `r`。
    // `r` 在一个源的一生里恒定(`fixed` 或拿回来的 `all`),所以 `index` 建一次就一直对。
    // ⚠️ 池子是**空数组**时不换:新项目 / 刚清过 profile 时还没碰过任何文件,`[]` 是 truthy,
    //    换过去的结果是这档 0 行 → 渲染层 `return null` → 整个「文件」源从面板上消失,读作
    //    "这项目没有文件"。那是比「6」更离谱的一句假话 —— 回落到索引本身的前几条。
    const idlePool = idle && opts?.idlePool?.length ? opts.idlePool : undefined
    // ⚠️ **没有"打了字也照样收着"这一档上限**。`⌥M p f` 的前两档一度有过(6 / 8),而它
    //    和「文件」档那道 exclude 撞在一起的结果是:命中 12 条、这档画 8 条,剩下 4 条又被
    //    第三档减掉 —— 那 4 个文件在整块面板上哪儿都不在(用户:「最近打开和新方案我不希望
    //    隐藏」)。收着只发生在**还没打字**的时候,而那一屏本来就不是在找什么具体的东西。
    const lim = idle && idleLimit ? idleLimit : FILE_MAX
    const rankOpts = { recent: opts?.recent, exclude: opts?.exclude }
    // 小池子(最近碰过的 6 条)现算就行;全量索引走预算版,建一次、每个键复用。
    const res = idlePool ? rankIndex(q, preparePaths(idlePool), lim, rankOpts) : rankIndex(q, (index ??= preparePaths(r)), lim, rankOpts)
    // ⚠️ 走 `idlePool` 时"没列出来的还有几条"的分母是**整个索引**(`r`),不是那个小池子:
    //    按池子算的话 overflow 恒为 0,抬头就读作「6」= "这个项目只有 6 个文件"。
    const total = idlePool ? r.length : res.total
    src.overflow = Math.max(0, total - res.hits.length)
    return res.hits
  }

  const src: HelmSource<string> = {
    id: opts?.id ?? 'file',
    title,
    keyOf: (p) => p,
    candidates: (q) => (all ? capped(all, q) : loading.then((r) => capped(r, q))),
    render: (p, q) => {
      const name = baseName(p)
      const hits = matchRanges(q, p)
      // 命中区间的下标落在**整条路径**上,而这一行拆成了文件名和目录两段 ——
      // 所以两段各带自己的位移(同 QuickOpen 里那两行)。
      return {
        main: name,
        mainHits: hits,
        mainOffset: p.length - name.length,
        meta: dirName(p),
        metaHits: hits,
        metaOffset: 0,
        icon: name,
        // 相对时间放**最右那列**(平时画快捷键的那格):它和文件名之间隔着整条目录,
        // 不会跟命中高亮抢注意力,而"两档都在同一列出现同一种字"本身就是"这两档是一类
        // 东西"的暗示。⚠️ 必须带 `keyProse` —— 那一列默认按键帽画(见 helm.tsx 的 Row)。
        key: opts?.when?.(p),
        keyProse: true,
        // 悬停给**整条路径**:这一行拆成了文件名 + 目录两段,而目录那半截还带省略号,
        // 两段拼起来都不是一条能复制的路径(原 .qopen__row 的 title 也是这么给的)。
        title: p
      }
    },
    actions: fileActions(deps, (p) => p)
  }
  return src
}

// ── 按查询串筛一份**对象**列表 ──────────────────────────────────────────────

/**
 * `rankCandidates` 只吃字符串,而下面这几个源的候选都是对象(对话、历史、待办)。
 *
 * 做法是"抽一段文字去排,再把对象按那个顺序还回来"——**不是**自己再写一套打分:
 * 打分那件事只该有一处(renderer/emacs/minibuffer.ts 的三档 + 拼音兜底),两处的表现是"同一个
 * 查询串在这个源里命中、在那个源里不命中",而那种差别没有任何界面痕迹。
 *
 * ⚠️ 文字**允许重复**(两条对话同名很常见),所以中间过一层多值表 —— 直接 `indexOf`
 *    会让第二条同名的永远拿到第一条的位置。同名之间保持原始顺序。
 */
export function rankBy<T>(q: string, items: readonly T[], text: (t: T) => string): T[] {
  if (!q.trim()) return [...items]
  const buckets = new Map<string, T[]>()
  for (const it of items) {
    const k = text(it)
    const b = buckets.get(k)
    if (b) b.push(it)
    else buckets.set(k, [it])
  }
  return rankCandidates(q, [...buckets.keys()]).flatMap((k) => buckets.get(k) ?? [])
}

// ── 走过的位置(跳转栈)──────────────────────────────────────────────────────

/**
 * 跳转栈里的一条。App 那边把 `JumpSite` 压成这个形状再交过来 —— 这个文件不认识 JumpSite
 * (同 TabCandidate 对 Tab 的关系:那边拖着 region/projectId/scrollTop,这里只画一行)。
 */
export interface JumpCandidate {
  /** 在**摊平列表**里的下标(jump-ring.ts 的 `ringList`)。回车就是 `goTo(index)`。 */
  index: number
  /** 文件(项目相对路径)。没有文件的位置(对话区、待办、git)是 undefined。 */
  file?: string
  /**
   * 那一节标题的 **slug**,不是标题原文。
   *
   * 拿原文得去 DOM 里找那个 `<h2>`,而历史里**别的**文档此刻并不在 DOM 上 —— 于是同一张
   * 列表里会一半是标题、一半是 slug。slug 读起来够用(中文标题的 slug 基本就是原文去标点),
   * 而且它和 `describeSite` / 链接里的写法是同一个,能直接贴回搜索框。
   */
  anchor?: string
  line?: number
  /** 没有文件时画的那句人话(App 那边用 regionName 翻好交过来:「对话记录」「待办」)。 */
  region: string
  /** 离当前位置差几步。负 = 往回(⌥,),正 = 往前(⌃⌥,),0 = 就是当前位置。 */
  delta: number
  /** 悬停时那句完整原文。App 那边用 `describeSite` 算好 —— 那份逻辑不该在这儿有第二份。 */
  title: string
}

export interface JumpSourceDeps {
  /** ⌃J / 高亮走到哪条:把那个位置**摆出来但不抢焦点**(helm 的 follow-mode)。 */
  preview: (c: JumpCandidate) => void
  /** 回车:真的跳过去(= 连按 N 次 ⌥,)。 */
  go: (c: JumpCandidate) => void
}

/**
 * 右边那列小字:优先「哪一节」(同一份文档里的几条只靠它分得开),其次行号,再退到目录。
 *
 * ⚠️ **导出是给 jump-nav.tsx 那张小菜单用的**(2026-09-10 用户:「历史按钮点击后弹出一个
 *    小菜单」)。两条路摊的是同一个环,一行上写什么必须是同一份代码 —— 各写一遍的下场是
 *    同一条位置在小菜单里显「第 12 行」、在 helm 里显目录名。
 */
export function jumpMeta(c: JumpCandidate): string {
  if (c.anchor) return `§ ${c.anchor}`
  if (c.line) return `第 ${c.line} 行`
  return c.file ? dirName(c.file) : ''
}

/**
 * 右缘那格「差几步」。同上,小菜单共用。
 *
 * 相对步数,不画键位:`⌥,` 在非 mac 上是 Alt,而这一列不该为了好看说错话
 * (tabSource 那边靠 deps.mac 分,这儿的信息量本来就在"几步"上)。
 */
export function jumpStepLabel(c: JumpCandidate): string {
  if (c.delta === 0) return '此处'
  return c.delta < 0 ? `←${-c.delta}` : `→${c.delta}`
}

/**
 * **走过的位置**源(emacs 的 `helm-mark-ring`)—— ⌥, / ⌥. 那条环摊平成一张能挑的单子。
 *
 * 它解决的不是"少按几下键",而是**一格格按的每一步都真的落地**:`⌥,` 每按一次都会
 * openFile(一趟 IPC + 渲染一整份 markdown)、抢一次焦点、动一次面板 —— 要从环底跳到第 6 条,
 * 中间那 5 个位置会被真的跳一遍。配上 follow(只摆出来、不抢焦点)之后,只有你真正选中的
 * 那一条会落地。
 *
 * ⚠️ **`markable: false`。** 标记三条位置再"跳过去"没有意义,而 helm 的标记是跨查询串活着
 * 的 —— 留着它只会让 ⌃⎵ 攒出一堆没有任何动作能消化的选中态。
 *
 * ⚠️ **顺序在 App 那边定**(最近的在最上,同浏览器长按后退那个下拉)。这儿空查询串时原样
 * 返回 —— 那个顺序本身就是信息,按文件名重排只该发生在真的打了字之后。
 */
export function jumpSource(items: readonly JumpCandidate[], deps: JumpSourceDeps): HelmSource<JumpCandidate> {
  return {
    id: 'jump',
    title: '走过的位置',
    keyOf: (c) => String(c.index),
    candidates: (q) => rankBy(q, items, (c) => c.file ?? c.region),
    render: (c, q) => {
      const main = c.file ? baseName(c.file) : c.region
      return {
        main,
        mainHits: candidateHits(q, main),
        mainProse: !c.file, // 「对话记录」是一句中文,不是路径
        icon: c.file ? baseName(c.file) : undefined,
        meta: jumpMeta(c),
        key: jumpStepLabel(c),
        title: c.title
      }
    },
    markable: false,
    follow: deps.preview,
    followAuto: true,
    // ⚠️ 第一条就是回车(纪律 ②)。这个源只有这一条动作 —— "跳过去"之外,对一个位置能做的
    //    事一件也没有(复制路径那类是文件源的地盘,而这儿的候选可能压根没有文件)。
    actions: [{ key: 'o', label: '跳过去', bulk: false, run: (cs) => deps.go(cs[0]) }]
  }
}

// ── 定义的多个候选(⌥.)────────────────────────────────────────────────────────

/**
 * 「跳到定义」拿回来不止一条时的那张单子。
 *
 * **什么时候会不止一条**(两种,而且都不罕见):
 *  · 一个文件被多个 server 认领(§3.4),两个各给一条 —— 这是 Selena 的常态,不是异常
 *  · 一个符号本来就有多处定义:重载、`#if` 两套平台实现、接口 + 实现
 *
 * ⚠️ **不替他挑。** 随手跳第一条看起来"更顺",但那是在替他做一个他看不见的决定 ——
 *    跳到了另一个平台的那份实现上,而屏幕上没有任何迹象说"还有第二条"。
 */
export interface DefCandidate {
  /** 项目相对路径。 */
  file: string
  /** 1-based。 */
  line: number
  column: number
  /** 哪个 server 给的 —— 两条长得一样时,这是唯一能把它们分开的东西。 */
  serverId: string
}

export function definitionSource(
  items: readonly DefCandidate[],
  deps: { preview: (c: DefCandidate) => void; go: (c: DefCandidate) => void }
): HelmSource<DefCandidate> {
  return {
    id: 'definition',
    title: '定义在这些地方',
    // ⚠️ 键里**必须带 serverId**:两个 server 指向同一处时主进程那边已经去重了,所以
    //    到这儿还剩两条就说明它们**真的不同**;键里漏掉 serverId 会让 helm 把它们当成
    //    同一条,列表上凭空少一行。
    keyOf: (c) => `${c.file}:${c.line}:${c.column}:${c.serverId}`,
    candidates: (q) => rankBy(q, items, (c) => c.file),
    render: (c, q) => ({
      main: baseName(c.file),
      mainHits: candidateHits(q, baseName(c.file)),
      icon: baseName(c.file),
      meta: `第 ${c.line} 行`,
      // 右边那记小字写 server —— 同一个文件同一行的两条只能靠它分开。
      key: c.serverId,
      title: `${c.file}:${c.line}:${c.column}(${c.serverId})`
    }),
    markable: false,
    follow: deps.preview,
    followAuto: true,
    actions: [{ key: 'o', label: '跳过去', bulk: false, run: (cs) => deps.go(cs[0]) }]
  }
}

// ── 引用(⌥⇧/) ─────────────────────────────────────────────────────────────────

/** 一处引用。`preview` 是磁盘上那一行的文本,见 `shared/lsp.ts` 的 `LspReference`。 */
export interface RefCandidate {
  /** 项目相对路径。 */
  file: string
  /** 1-based。 */
  line: number
  column: number
  serverId: string
  preview?: string
}

/**
 * 「谁用到了这个符号」那张单子。
 *
 * ⚠️ **主文本是那一行代码,不是文件名** —— 这是它和 `definitionSource` 最要紧的差别。
 *    跳定义的候选通常一两条,文件名就够挑;找引用一来几十条,其中十几条可能在同一份文件里,
 *    全写 `foo.ts 第 12 行 / foo.ts 第 48 行` 的话用户**没有任何依据**挑一条 ——
 *    他只能一条条跳过去看,那还不如全文搜索。
 */
export function referenceSource(
  items: readonly RefCandidate[],
  deps: { preview: (c: RefCandidate) => void; go: (c: RefCandidate) => void }
): HelmSource<RefCandidate> {
  // 拿不到那一行文本时的退路(文件读不到 / 太大 / 在项目外)。写成「第 N 行」而不是空串 ——
  // 空的主文本在单子上是一行看不见的东西,用户会以为列表坏了。
  const mainOf = (c: RefCandidate): string => c.preview ?? `第 ${c.line} 行`
  return {
    id: 'reference',
    title: '用到它的地方',
    keyOf: (c) => `${c.file}:${c.line}:${c.column}:${c.serverId}`,
    // ⚠️ 排序用的字符串里**带上整条路径**,不只是主文本 —— 「只看 src/main 下的那几处」
    //    是找引用时最常见的收窄方式,只按代码内容筛的话那件事做不到。
    //    代价:输路径筛选时 `mainHits` 高亮不出来(高亮是对主文本算的)。
    //    筛得到比高亮准要紧,这个取舍是有意的。
    candidates: (q) => rankBy(q, items, (c) => `${c.file} ${c.preview ?? ''}`),
    render: (c, q) => ({
      main: mainOf(c),
      mainHits: candidateHits(q, mainOf(c)),
      icon: baseName(c.file),
      meta: `${baseName(c.file)}:${c.line}`,
      key: c.serverId,
      title: `${c.file}:${c.line}:${c.column}(${c.serverId})`
    }),
    markable: false,
    follow: deps.preview,
    followAuto: true,
    actions: [{ key: 'o', label: '跳过去', bulk: false, run: (cs) => deps.go(cs[0]) }]
  }
}

// ── 文件内的符号(⌥M j s) ───────────────────────────────────────────────────────

/** 一个符号。`kind` 是 **LSP 的 1-based SymbolKind**,见 `shared/lsp.ts` 的 `LspSymbol`。 */
export interface SymbolCandidate {
  name: string
  kind: number
  container?: string
  line: number
  column: number
  serverId: string
  depth: number
}

/** LSP `SymbolKind`(1-based)→ 单子右边那记小字。越界的落到空串,不编一个假名字。 */
const SYMBOL_KIND_LABEL: Record<number, string> = {
  1: '文件',
  2: '模块',
  3: '命名空间',
  4: '包',
  5: '类',
  6: '方法',
  7: '属性',
  8: '字段',
  9: '构造',
  10: '枚举',
  11: '接口',
  12: '函数',
  13: '变量',
  14: '常量',
  15: '字符串',
  16: '数字',
  17: '布尔',
  18: '数组',
  19: '对象',
  20: '键',
  21: '空',
  22: '枚举值',
  23: '结构',
  24: '事件',
  25: '运算符',
  26: '类型参数'
}

/**
 * 缩进用的空白。
 *
 * ⚠️ 用**全角空格**(U+3000),不是半角。两个理由,缺一条这行就看着别扭:
 *    ① 连续的半角空格在 HTML 里会被折叠成一个,缩进直接消失;
 *    ② 符号名常常带中文(注释生成的符号、中文标识符),半角空格在等宽字体里是汉字宽度的
 *       一半,缩进对不齐 —— 同一层的几个符号左边界参差不齐,读起来比没有缩进更糟。
 *
 * 封到 4 层:再深的嵌套把主文本挤没了,而「它很深」这个信息读到第四层就已经传达到了。
 */
function symbolIndent(depth: number): string {
  return '　'.repeat(Math.max(0, Math.min(depth, 4)))
}

/**
 * 「这份文件里有哪些符号」那张单子(emacs 的 imenu)。
 *
 * ⚠️ 落点一律在**当前这份文件**里 —— `deps.go` 收到的应该是一个"就地挪光标"的动作,
 *    不是"打开那个文件"。重开当前文件会静默吞掉没保存的改动(editor/code-nav.ts 的
 *    `CodeNavSite.reveal` 注释里有实测记录)。
 */
export function symbolSource(
  items: readonly SymbolCandidate[],
  deps: { preview: (c: SymbolCandidate) => void; go: (c: SymbolCandidate) => void }
): HelmSource<SymbolCandidate> {
  return {
    id: 'symbol',
    title: '这份文件里的符号',
    // 键里带 serverId:两个 server 认同一份文件时各给一套大纲,主进程**刻意不去重**
    // (两套粒度不同,去重会拼出一张谁的大纲都不是的表)。漏掉 serverId 会让 helm
    // 把两套里同名的那些当成一条,列表上凭空少几行。
    keyOf: (c) => `${c.serverId}:${c.name}:${c.line}:${c.column}`,
    // 排序按**符号名**,不带缩进 —— 带上缩进的话,打字筛选时那几个全角空格也参与匹配,
    // 深层符号会因为前缀多了几个字符而排到后面去。
    candidates: (q) => rankBy(q, items, (c) => (c.container ? `${c.container} ${c.name}` : c.name)),
    render: (c, q) => ({
      main: symbolIndent(c.depth) + c.name,
      // 高亮是对**不带缩进**的名字算的,所以要把偏移补回去;candidateHits 吃的是整条主文本,
      // 直接拿它算缩进后的串即可 —— 缩进里不含任何可匹配字符,不会多出假命中。
      mainHits: candidateHits(q, symbolIndent(c.depth) + c.name),
      icon: c.name,
      meta: c.container ?? `第 ${c.line} 行`,
      key: SYMBOL_KIND_LABEL[c.kind] ?? '',
      title: `${c.container ? c.container + '.' : ''}${c.name} —— 第 ${c.line} 行(${c.serverId})`
    }),
    markable: false,
    follow: deps.preview,
    followAuto: true,
    actions: [{ key: 'o', label: '跳过去', bulk: false, run: (cs) => deps.go(cs[0]) }]
  }
}

/** 一份目录里的一条:文档的一节标题。`depth` 从 0 数,`meta` 是右边那列小字。 */
export interface OutlineCandidate {
  id: string
  text: string
  depth: number
  meta?: string
}

/** 文档的标题(⌥G i)。和上面那张符号单子一样,落点在当前这份文件里。 */
export function outlineSource(
  items: readonly OutlineCandidate[],
  deps: { preview: (id: string) => void; go: (id: string) => void }
): HelmSource<OutlineCandidate> {
  return {
    id: 'outline',
    title: '标题',
    keyOf: (c) => c.id,
    candidates: (q) => rankBy(q, items, (c) => c.text),
    render: (c, q) => {
      const main = symbolIndent(c.depth) + c.text
      return { main, mainHits: candidateHits(q, main), mainProse: true, meta: c.meta, title: c.text }
    },
    markable: false,
    follow: (c) => deps.preview(c.id),
    followAuto: true,
    actions: [{ key: 'o', label: '跳过去', bulk: false, run: (cs) => deps.go(cs[0].id) }]
  }
}

// ── 改名预览(⌥⇧R) ─────────────────────────────────────────────────────────────

/** 改名会动的一处。`newText` 是这一处会变成的字。 */
export interface RenameEditCandidate {
  /** 项目相对路径。 */
  file: string
  /** 1-based。 */
  line: number
  column: number
  newText: string
  /** 这份文件此刻**开在编辑器里**(⇒ 走 executeEdits,⌘Z 撤得回来)。 */
  open: boolean
}

/**
 * 「这一刀会改这些地方」—— 落盘**之前**给人看的那张单子。
 *
 * ⚠️ 这张单子和另外三张的语义不一样,差别要在界面上说死:**它不是让你挑一条**。
 *    回车的意思是「**整份清单都照做**」,不是"只改选中这条"。所以动作的 label 写的是
 *    「全改」而不是「改这条」—— 一个写着「改这条」的回车,点下去改了四十处,
 *    是这条路上最坏的那种意外。
 *
 * ⚠️ `open` 要画出来。两条落盘路的可撤销性**不一样**:开着的那几份走编辑器、⌘Z 能撤;
 *    没开的直接落磁盘、撤不回来。用户有权在按回车**之前**知道哪几份是后者。
 */
export function renameEditSource(
  items: readonly RenameEditCandidate[],
  deps: { preview: (c: RenameEditCandidate) => void }
): HelmSource<RenameEditCandidate> {
  return {
    id: 'rename-edit',
    title: '这一刀会改这些地方',
    keyOf: (c) => `${c.file}:${c.line}:${c.column}`,
    candidates: (q) => rankBy(q, items, (c) => c.file),
    render: (c, q) => ({
      main: `${baseName(c.file)}:${c.line}`,
      mainHits: candidateHits(q, `${baseName(c.file)}:${c.line}`),
      icon: baseName(c.file),
      meta: c.newText,
      // 右边那记小字只区分"撤得回来 / 撤不回来"这一件事。
      key: c.open ? '编辑器' : '磁盘',
      title: `${c.file}:${c.line}:${c.column} → ${c.newText}${c.open ? '' : '(直接写磁盘,⌘Z 撤不回)'}`
    }),
    markable: false,
    // ⚠️ `followAuto` **关着**。另外三张单子一弹出来就自动预览第一条,这张不行:
    //    预览要把编辑器滚到别处去,而此刻那块编辑器里的内容正是这份清单算出来的依据。
    //    人按 ↑↓ 主动去看是他自己的决定,一弹出来就滚不是。
    follow: deps.preview,
    followAuto: false,
    // ⚠️ 这条动作**自己不干活**,它存在的意义只是"他按了回车"。真正那一刀由调用方在
    //    `openHelm(...)` 回来的布尔(true = 跑了动作)之后下 —— 这张单子只负责问,不负责改。
    //    别在这里接一个由调用方传进来的旗子让它翻:旗子被读到的时机早于被翻的时机
    //    (微任务 FIFO),回车会恒等于 esc,而且两边都不报错(2026-10-22 查出来的那条)。
    actions: [{ key: 'a', label: `全改(${items.length} 处)`, bulk: false, run: () => {} }]
  }
}

// ── 打开的对话 ──────────────────────────────────────────────────────────────

/**
 * 一条**开着的**对话。App 那边把 `Tab` 压成这个形状再交过来 —— 这个文件不认识 `Tab`
 * (它拖着 items / perms / rightTabs 一整棵树,而这里只画一行)。
 */
export interface TabCandidate {
  id: string
  /** 已经落成人话的标题(还没有标题的那条在 App 那边就填好了「新对话」)。 */
  title: string
  running: boolean
  /** 在**当前项目**的标签条里排第几(1 起)。≤9 的那些画得出 ⌘N 的键帽。 */
  nth: number
  /** 有多少条消息 —— 用来把"空标签"和"聊了半天的"分开。 */
  messages: number
  /** 就是你现在待着的那条。它排在最后 —— 回车恒是「切回上一条」(emacs 的 buffers 就这样)。 */
  current?: boolean
  /** 对话里的字,`@词` 按它筛。**现取**:整条对话拼一遍不便宜,没打 `@` 就不该付。 */
  body?: () => string
}

export interface TabSourceDeps {
  mac: boolean
  select: (id: string) => void
  /** 看一眼:切过去,面板不关(取消时调用方切回来)。 */
  peek?: (id: string) => void
  close: (id: string) => void
}

/** `方案 @迁移 @回滚` → 标题里找「方案」,对话内容里「迁移」「回滚」都要有(helm 的 `@`)。 */
export function splitTabQuery(q: string): { title: string; body: string[] } {
  const words = q.split(/\s+/)
  return {
    title: words.filter((w) => !w.startsWith('@')).join(' ').trim(),
    body: words.filter((w) => w.startsWith('@') && w.length > 1).map((w) => w.slice(1).toLowerCase())
  }
}

/**
 * **打开的对话**源。helm-mini 的第一档 —— 「我刚才那条在哪」是这个框最常被问的问题。
 *
 * ⇥ = 看一眼(2026-12-25 照 helm-mini 加的):背后真的切过去、面板不关;Esc 切回原来那条。
 * 不自动跟随 —— 上下走一遍等于把每条对话都挂出来一次。
 */
export function tabSource(items: readonly TabCandidate[], deps: TabSourceDeps): HelmSource<TabCandidate> {
  return {
    id: 'tab',
    title: '打开的对话',
    keyOf: (t) => t.id,
    candidates: (q) => {
      const { title, body } = splitTabQuery(q)
      const hit = rankBy(title, items, (t) => t.title)
      if (body.length === 0) return hit
      return hit.filter((t) => {
        const text = t.body?.().toLowerCase() ?? ''
        return body.every((w) => text.includes(w))
      })
    },
    render: (t, q) => ({
      main: t.title,
      mainHits: candidateHits(splitTabQuery(q).title, t.title),
      mainProse: true, // 对话标题是一句中文,不是标识符
      meta: [t.current ? '当前' : '', t.running ? '在跑' : t.messages > 0 ? `${t.messages} 条消息` : '空的']
        .filter(Boolean)
        .join(' · '),
      // ⌘1–9 只到第 9 条(store.ts 的 select-tab 是 `${mod}+num`)。第 10 条起**不画**
      // 占位符 —— 画一个灰的「—」只是把每一行都撑宽,而"按不出来"本来就该看起来什么都没有。
      key: t.nth <= 9 ? (deps.mac ? `⌘${t.nth}` : `Ctrl+${t.nth}`) : '',
      title: t.title
    }),
    ...(deps.peek ? { follow: (t: TabCandidate) => deps.peek?.(t.id), followAuto: false } : {}),
    actions: [
      { key: 'o', label: '切过去', bulk: false, run: (ts) => deps.select(ts[0].id) },
      {
        key: 'k',
        label: '关掉',
        chord: HELM_FILE_CHORDS.trash,
        hint: '同 ⌘W —— 关错了 ⌘⇧T 能拿回来(草稿和滚动位置一起)',
        run: (ts) => {
          for (const t of ts) deps.close(t.id)
          message(ts.length > 1 ? `关掉了 ${ts.length} 条` : `关掉了「${ts[0].title}」`)
        }
      }
    ]
  }
}

/**
 * helm-mini 的最后一档:打的字不是任何一条开着的对话的标题 ⇒ 拿它新开一条
 * (emacs 的 `Create buffer`)。
 */
export function newTabSource(
  items: readonly TabCandidate[],
  deps: { create: (title: string) => void }
): HelmSource<string> {
  return {
    id: 'tab-new',
    title: '新建对话',
    keyOf: (t) => t,
    candidates: (q) => {
      const { title, body } = splitTabQuery(q)
      return !title || body.length > 0 || items.some((t) => t.title === title) ? [] : [title]
    },
    render: (t) => ({ main: t, mainProse: true, meta: '用这个标题开一条新的' }),
    markable: false,
    actions: [{ key: 'n', label: '新建', bulk: false, run: (ts) => deps.create(ts[0]) }]
  }
}

// ── 最近关掉的 ──────────────────────────────────────────────────────────────

export interface ClosedCandidate {
  id: string
  title: string
  messages: number
  /** 关掉的时候输入框里还有没发出去的字。**这是这一档最要紧的一列** —— ⌘⇧T 存在的
   *  理由就是别再吃掉任何人的字(见 App.tsx 的 closeTab)。 */
  hasDraft: boolean
}

/**
 * **最近关掉的**源(⌘⇧T 那个栈,只在这次运行内活着,最多 10 条)。
 *
 * 它和下面那个「历史对话」是**两件事**,并排放着才看得清:
 *   · 这一档是**撤销** —— 草稿、滚动位置、sessionId 原样回来,像没关过;
 *   · 那一档是**历史** —— 从磁盘上把一次对话读回来,草稿不在里面。
 * 合成一档的话「⌘⇧T 能翻多久以前」就成了一个没有答案的问题(App.tsx 那段注释说的就是它)。
 */
export function closedTabSource(
  items: readonly ClosedCandidate[],
  deps: { reopen: (id: string) => void }
): HelmSource<ClosedCandidate> {
  return {
    id: 'closed',
    title: '最近关掉的',
    keyOf: (c) => c.id,
    candidates: (q) => rankBy(q, items, (c) => c.title),
    render: (c, q) => ({
      main: c.title,
      mainHits: candidateHits(q, c.title),
      mainProse: true,
      meta: c.hasDraft ? `${c.messages} 条 · 有没发出去的字` : `${c.messages} 条`,
      title: c.title
    }),
    actions: [
      {
        key: 'o',
        label: '重新打开',
        hint: '草稿和滚动位置一起回来',
        run: (cs) => {
          for (const c of cs) deps.reopen(c.id)
        }
      }
    ]
  }
}

// ── 历史对话 ────────────────────────────────────────────────────────────────

export interface SessionCandidate {
  /** SDK 的 session id —— 「接着聊」拿它当 resume 的凭据。 */
  id: string
  title: string
  /** 最后一次动它是什么时候(已经在 App 那边格式化成「昨天 23:40」这种人话)。 */
  when: string
}

/**
 * **历史对话**源 —— 磁盘上那些,不含此刻开着的(那些在上面第一档里)。
 *
 * ⚠️ **刻意没有「删掉」**。侧栏那条删除是**先确认再删**的,而且理由写得很死:
 * 「键盘不该比鼠标更容易误删」(history-sidebar.tsx 的 delete-item)。helm 的动作一回车就
 * 执行、没有第二步,把删除搬进来等于绕过那道确认 —— 那不是多一个入口,
 * 是把一条已经想清楚的规矩拆了。
 */
export function sessionSource(
  items: readonly SessionCandidate[],
  deps: { resume: (id: string, title: string) => void }
): HelmSource<SessionCandidate> {
  return {
    id: 'session',
    title: '历史对话',
    keyOf: (s) => s.id,
    candidates: (q) => rankBy(q, items, (s) => s.title),
    render: (s, q) => ({
      main: s.title,
      mainHits: candidateHits(q, s.title),
      mainProse: true,
      meta: s.when,
      title: s.title
    }),
    actions: [
      {
        key: 'o',
        label: '接着聊',
        hint: '在新标签里把它读回来(AI 那边的上下文是全的)',
        bulk: false,
        run: (ss) => deps.resume(ss[0].id, ss[0].title)
      },
      {
        key: 'w',
        label: '复制标题',
        run: (ss) => {
          window.api.clipboard.writeText(ss.map((s) => s.title).join('\n'))
          message(ss.length > 1 ? `复制了 ${ss.length} 条标题` : `复制了「${ss[0].title}」`)
        }
      }
    ]
  }
}

// ── 项目 ────────────────────────────────────────────────────────────────────

export interface ProjectCandidate {
  id: string
  name: string
  /** 绝对路径,只用来分辨同名的两个项目(界面上别的地方也是这么用的)。 */
  dir: string
  /** 标签条上有它吗。关着的项目**照样列**,而且正是这个源存在的主要理由。 */
  open: boolean
  /** 就是你现在待着的那个。 */
  current: boolean
  /** 有对话在跑,或者有一条停在那儿等你回答(projectSignals 的聚合)。 */
  busy: boolean
  /** ⌘⌥N 的那个编号,没有就是 0。 */
  nth: number
}

/**
 * **切换项目**源(leader `p p`,spacemacs 的 `SPC p p`)。
 *
 * ⚠️ **关着的项目必须在里面** —— 这是它和 ⌘/ ⌘⇧/ 唯一但要命的区别:那对只在标签条上
 * 那几个之间绕,一个项目被 `p d` 关掉之后,键盘上就再也回不去了(只剩去翻「+」菜单)。
 * 「日常工作台」也在里面:标签条上它单独钉在最左边,但键盘入口没有"钉住"这回事,
 * 漏掉它就成了一个键盘到不了的项目。
 *
 * ⚠️ **刻意只有一条动作,没有「关闭」。** 关项目在标签条上是有二段确认的(有对话在跑时
 * 那颗 × 先变成「仍要关闭」),而 helm 的动作一回车就执行、没有第二步 ——
 * 把关闭搬进来等于绕过那道确认。同 `sessionSource` 拒掉「删掉」的理由:键盘不该比鼠标
 * 更容易把正在跑的东西掐断。
 */
export function projectSource(
  items: readonly ProjectCandidate[],
  deps: {
    /** 切过去。**必须是 openProject 而不是 switchProject** —— 关着的项目要先上标签条,
     *  否则界面切过去了、标签条上却没有它。 */
    open: (id: string) => void
    mac: boolean
  }
): HelmSource<ProjectCandidate> {
  return {
    id: 'project',
    title: '项目',
    keyOf: (p) => p.id,
    candidates: (q) => rankBy(q, items, (p) => p.name),
    render: (p, q) => ({
      main: p.name,
      mainHits: candidateHits(q, p.name),
      // 项目名是人起的一句话(「路人日记皮肤」),不是路径 —— 别用等宽。
      mainProse: true,
      meta: p.dir,
      // 最右那列画**状态**,不画键位:这个源里九成的行没有编号,而"关着的"才是这一列
      // 真正要说的事(它是这块面板相对 ⌘/ 多出来的那一半)。
      key: p.current
        ? '当前'
        : !p.open
          ? '已关闭'
          : p.busy
            ? '在跑'
            : p.nth > 0 && p.nth <= 9
              ? deps.mac
                ? `⌘⌥${p.nth}`
                : `Ctrl+Alt+${p.nth}`
              : '',
      // ⚠️ 只有走到编号那一支时这一列画的才是键帽,别的几支是**字** —— 不带 keyProse
      //    的话「已关闭」三个字会被套进一个键帽框里(见 helm.tsx 的 Row)。
      keyProse: !(p.nth > 0 && p.nth <= 9 && p.open && !p.current && !p.busy),
      title: `${p.name} —— ${p.dir}`
    }),
    actions: [
      {
        key: 'o',
        label: '切过去',
        hint: '关着的会先重新打开(对话都还在)',
        bulk: false,
        run: (ps) => deps.open(ps[0].id)
      }
    ]
  }
}

// ── 运行命令(p T / p c / p u)─────────────────────────────────────────────────

/**
 * **这一档里的命令挑哪条跑** —— leader 的 `p T`(测试)/ `p c`(构建)/ `p u`(运行)
 * 在同一档里撞上不止一条时摆出来的那块面板。
 *
 * ⚠️ **喂进来的必须是已经筛过的那一档**(`useProjectCommands.ts` 的 `commandsOfKind`),
 * 这个源自己不筛 —— 它连 `hidden` / `missing` 都不认识。理由是那道筛工具条也要用,
 * 分成两份迟早出现"按钮上四条、快捷键三条"。
 *
 * ⚠️ **只有一条动作,而且它不一定真的跑**:标了「要确认」的那些走 `deps.run` 回到
 * App 那边的二段(回声区说一句、再按一次那记快捷键才真跑)。helm 的动作一回车就
 * 执行、没有第二步,在这儿直接跑等于把用户亲手勾上的那个确认绕过去 —— 同 `projectSource`
 * 拒掉「关闭」的理由。
 */
export function runCommandSource(
  items: readonly MergedCommand[],
  deps: {
    /** 落到 App 的 `runOne` —— 它自己判「要不要先确认一次」。 */
    run: (cmd: MergedCommand) => void
    /** 此刻已经在跑的 commandId。长驻的那些(dev server)按下去是"切过去看它",不是再起一份。 */
    running: ReadonlySet<string>
  }
): HelmSource<MergedCommand> {
  return {
    id: 'run-command',
    title: '命令',
    keyOf: (c) => c.id,
    // 搜的是**显示名**(人脑子里是「跑单测」或者 `test:unit`),不是那行 shell ——
    // 那行里 `npm run` 三个字每条都有,拿它当搜索面等于每条都命中。
    candidates: (q) => rankBy(q, items, (c) => c.label),
    render: (c, q) => ({
      main: c.label,
      mainHits: candidateHits(q, c.label),
      // 显示名可能是人手改的一句中文(labelLocked),不是路径 —— 别用等宽。
      mainProse: true,
      // 这一列画**真要执行的那行 shell**:同一档里三条候选的区别往往只在这儿
      //(`vitest run` / `vitest run --coverage` / `npm run test:e2e`)。
      meta: c.cwdRel ? `${c.cwdRel}/ · ${c.exec}` : c.exec,
      key: deps.running.has(c.id) ? '在跑' : c.confirm ? '要确认' : '',
      // 这一列这个源里**从来不是键帽**(没有任何一条命令有自己的键位),恒为字。
      keyProse: true,
      title: c.doc ? `${c.exec}\n\n${c.doc}` : c.exec
    }),
    actions: [
      {
        key: 'r',
        label: '跑',
        hint: '标了「要确认」的会先回一句,再按一次那记快捷键才真跑',
        bulk: false,
        run: (cs) => deps.run(cs[0])
      }
    ]
  }
}

/** 好几条命令在跑时挑哪条停(⌥M c k)。标记几条就一起停。 */
export function stopCommandSource(
  items: readonly { id: string; label: string }[],
  stop: (id: string) => void
): HelmSource<{ id: string; label: string }> {
  return {
    id: 'stop-command',
    title: '正在跑的',
    keyOf: (r) => r.id,
    candidates: (q) => rankBy(q, items, (r) => r.label),
    render: (r, q) => ({ main: r.label, mainHits: candidateHits(q, r.label), mainProse: true }),
    actions: [{ key: 'k', label: '停掉', run: (rs) => rs.forEach((r) => stop(r.id)) }]
  }
}

/** 最近按过的一串键,和它跑了什么(⌃H l)。 */
export interface LossageRow {
  id: string
  keys: string
  what: string
}

export function lossageSource(rows: readonly LossageRow[]): HelmSource<LossageRow> {
  const copy = (rs: readonly LossageRow[]): void => {
    window.api.clipboard.writeText(rs.map((r) => `${r.keys}  ${r.what}`).join('\n'))
    message(rs.length > 1 ? `复制了 ${rs.length} 条` : `已复制 ${rs[0].keys}`)
  }
  return {
    id: 'lossage',
    title: `最近 ${rows.length} 次,新的在上`,
    keyOf: (r) => r.id,
    candidates: (q) => rankBy(q, rows, (r) => `${r.keys} ${r.what}`),
    render: (r, q) => ({ main: r.what, mainHits: candidateHits(q, r.what), mainProse: true, key: r.keys }),
    actions: [
      { key: 'w', label: '复制', run: copy },
      { key: 'a', label: '全部复制', hint: '按时间先后排,好贴给别人看', bulk: false, run: () => copy([...rows].reverse()) }
    ]
  }
}

// ── 命令(M-x)────────────────────────────────────────────────────────────────
//
// **这一档就是 M-x 本人**(2026-08-17 三期起)。在这之前它是 renderer/command-palette.tsx
// 里一块自己的贴底面板;那块面板整个删掉了,它的行为原样搬进这个源。下面这几段是从那儿
// 搬过来的 —— 它们解释的是"为什么 M-x 长这样",和面板是谁画的无关:
//
// ── 三条与「找文件」刻意不同的地方 ──────────────────────────────────────────
// ① **只列此刻真能执行的**(shared/keymap.ts 的 commandsInStack)。列一条按下去没反应的
//    命令,就是本仓反复写的那句「面板撒谎比面板不存在更糟」。
// ② **每行右侧画出它的键位**。这一条顺带就是 emacs 的 `C-h w`(「这个命令绑在哪」)——
//    面板用着用着就把键位教会了,而这正是 M-x 在 emacs 里的第二个作用。
// ③ **最近用过的排最前**(renderer/emacs/command-match.ts)。emacs 的 M-x 也这么排;没有它的话,
//    一个四十条起步、以后只会更长的列表每次都要从头找。
//
// ── 英文 id 在前、中文在后 ──────────────────────────────────────────────────
// 2026-08-14 用户要求,emacs / helm 就是这个次序。原先反过来(中文当主、id 灰在右边)。
// 改的理由是这块面板是**按名字调命令**的地方,而"名字"指的就是 id:他脑子里想的是
// `git-push` 而不是「推送」,眼睛要扫的那一列必须是同一个东西。中文退成 meta 那一列,
// 它的作用是"这条到底干什么",不是被搜的那个词。
//
// ── 变成 helm 的源之后**多**出来的东西 ──────────────────────────────────────
// ⌃Z 摆出「执行 / 复制命令名」,⌃⎵ 能一次标几条命令名复制走(写文档、写 DECISIONS 时
// 常要)。少掉的是那块面板自己的一份焦点抢夺、一份 ⌃V 翻页登记、一份 markHits ——
// 那正是 renderer/emacs/helm.ts 文件头说的"别再摆第五块贴底面板"。

export interface CommandSourceDeps {
  /** 此刻活着的层 —— 决定列哪些命令。**在工厂里读一次**:面板一开,helm 自己那层就叠上去了,
   *  晚一拍读到的是 `['helm']`(它一个父都不认),那时这个源会一条命令都列不出来。 */
  layers: LayerStack
  /** 当前生效的直接键位(默认值 + 用户覆盖)。 */
  bindings: Record<KeybindAction, string>
  /** 当前生效的前缀树路径。和直接键两样都有就两样都画。null = 前缀键关着,一条都按不出来。 */
  leaderKeys: Partial<Record<KeybindAction, string>> | null
  /** 前缀键自己的签名,用来把前缀路径画成 `⌥M f s`。 */
  leaderSig: string
  recent: readonly CommandId[]
  mac: boolean
  /** 执行 —— **它自己不干活**,把 id 交回主进程,走和快捷键完全同一条路(App 里的
   *  runCommand)。这样「M-x 运行推送」和「⌥M g p」从结构上就是同一件事。 */
  run: (id: CommandId) => void
}

/**
 * 组装 M-x / helm-mini 共用的那份 {@link CommandSourceDeps}(P3-1 从 App.tsx 挪过来 ——
 * "命令源装配"那一簇,计划见 设计文档 P3-1)。
 *
 * 除了 `run` 这个回调,别的字段都是纯计算:`leaderSig` 从 `bindings['leader']` 派生
 * (不用单独传一份,两处各传一份是"改了键位表、这儿忘同步"的一个新机会);
 * `leaderKeys` 在这里过一道 `effectiveLeaderKeys`——调用方传**原始**的用户覆盖表就够了。
 */
export function buildCommandSourceDeps(args: {
  layers: LayerStack
  bindings: Record<KeybindAction, string>
  /** 原始的、还没套用户覆盖的那份 —— `effectiveLeaderKeys` 在这个函数内部套。 */
  rawLeaderKeys: Partial<Record<KeybindAction, string>> | null
  recent: readonly CommandId[]
  mac: boolean
  run: (id: CommandId) => void
}): CommandSourceDeps {
  return {
    layers: args.layers,
    bindings: args.bindings,
    leaderKeys: args.rawLeaderKeys && effectiveLeaderKeys(args.rawLeaderKeys),
    leaderSig: args.bindings['leader'],
    recent: args.recent,
    mac: args.mac,
    run: args.run
  }
}

/**
 * 这条命令**怎么按得出来** —— 直接键和前缀路径,两样都有就都给;两样都没有才轮到附加键里的第一个
 * (附加键多的有四五个,全画上这一列就盖过命令名了。全部的按 ⌥M h k 看)。
 *
 * 都没有时给空的(那条命令只能从这个面板里调),**不画占位符** ——
 * 画一个灰色的「未绑定」只是把每一行都撑宽,而"没有键位"本来就该看起来什么都没有。
 */
export function commandKeyHint(
  cmd: Command,
  deps: Pick<CommandSourceDeps, 'bindings' | 'leaderKeys' | 'leaderSig' | 'mac'> & { layers?: LayerStack }
): string[] {
  // ⌘W / ⌘1–9 / ⇧⌘T 跟着焦点走:人在右侧时,⌘W 画在「关右侧标签」那一行。
  const direct = deps.layers ? directKeyAt(cmd.id, deps.bindings, deps.layers) : deps.bindings[cmd.id]
  // 从终端里叫出 M-x 时,⌥. 这类归 shell 的键按不出这条命令,别教人按它。
  const works = !deps.layers || resolveKey(direct, deps.layers, deps.bindings) !== null
  const path = deps.leaderKeys?.[cmd.id]
  const main = [
    direct && works ? formatSignature(direct, deps.mac) : '',
    // 画出来是空串 = 前缀键被清空了,那条按不出来。
    path ? formatStoredPath(path, deps.leaderSig, deps.mac) : ''
  ].filter(Boolean)
  return main.length > 0 ? main : aliasKeyLabels(cmd.id, deps, deps.mac).slice(0, 1)
}

/** M-x 列哪些:此刻活着的那些,去掉「取消」—— 面板一关它就没有东西可撤,选中等于空按。 */
const runnable = (layers: LayerStack): Command[] => commandsInStack(layers).filter((c) => c.id !== 'cancel')

/**
 * M-x 的上面那一档:最近跑过的,**按跑的先后**(emacs 的 `Emacs Commands history`)。
 *
 * 同一条命令在下面那档里照样列着 —— 原版如此:上面这档是"刚才干过啥",下面那档是全部,
 * 少列一条的话按字母往下找的人会以为它没了。
 */
export function commandHistorySource(deps: CommandSourceDeps): HelmSource<Command> {
  const live = new Map(runnable(deps.layers).map((c) => [c.id, c]))
  const pool = [...new Set(deps.recent)].flatMap((id) => live.get(id) ?? [])
  const base = commandSource(deps)
  return {
    ...base,
    id: 'command-history',
    title: '命令历史',
    candidates: (q) => rankCommands(q, pool, { recent: deps.recent, limit: Number.MAX_SAFE_INTEGER })
  }
}

/** `byRecent` 关掉 = 按登记表顺序(M-x 里最近用过的已经在上面那一档了)。 */
export function commandSource(
  deps: CommandSourceDeps,
  idleLimit?: number,
  byRecent = true
): HelmSource<Command> {
  const pool = runnable(deps.layers)
  const src: HelmSource<Command> = {
    id: 'command',
    // 抬头里带上「此刻可执行 N」—— 那是这块面板与「找文件」最本质的差别(它列什么取决于
    // 你从哪儿把它叫出来的),而在 M-x 变成 helm 之前这个数就画在输入行右端,不能丢。
    // 抬头右端那个数是**筛剩几条**,两个数说的是两件事。
    title: `命令 · 此刻可执行 ${pool.length}`,
    keyOf: (c) => c.id,
    candidates: (q) => {
      const hit = rankCommands(q, pool, { recent: byRecent ? deps.recent : [], limit: Number.MAX_SAFE_INTEGER })
      const lim = !q.trim() && idleLimit ? idleLimit : hit.length
      src.overflow = Math.max(0, hit.length - lim)
      return hit.length > lim ? hit.slice(0, lim) : hit
    },
    render: (c, q) => ({
      main: c.id,
      mainHits: candidateHits(q, c.id),
      meta: c.label,
      metaHits: candidateHits(q, c.label),
      key: commandKeyHint(c, deps),
      title: `${c.id} —— ${c.label}`
    }),
    persist: (c) => {
      // 再按一次收起 —— 面板那头认"同一句话再来一次"。
      const key = commandKeyHint(c, deps).join('、')
      return { say: `${c.id} —— ${c.label}${key ? `(${key})` : '(没绑键)'}` }
    },
    persistHint: '说明',
    actions: [
      {
        key: 'x',
        label: '执行',
        // **一次只执行一条**。批量执行看起来像是纪律 ① 的自然延伸,其实不是:三条命令
        // 按什么顺序、前一条弹出的面板会不会把后一条吃掉,这两个问题都没有答案。
        // 标记在这一档的用处是下面那条(一次复制几个命令名)。
        bulk: false,
        run: (cs) => deps.run(cs[0].id)
      },
      {
        key: 'w',
        label: '复制命令名',
        run: (cs) => {
          window.api.clipboard.writeText(cs.map((c) => c.id).join('\n'))
          message(cs.length > 1 ? `复制了 ${cs.length} 条命令名` : `复制了 ${cs[0].id}`)
        }
      }
    ]
  }
  return src
}

/**
 * M-x 那一块。`given` 是前面按的 ⌃U(没按是 null):归选中的那条命令,**只给一次** —— 取消了、
 * 或者 helm-resume 再开回来,都不带着它,左边的名字上也就不再写着。
 */
export function mxSession(given: Given, depsOf: (arg: () => Given) => CommandSourceDeps): HelmSession {
  let arg = toArg(given)
  const deps = depsOf(() => {
    // 面板里回车前按的 ⌃5 比打开前按的那个新(helm-M-x 也是这个先后)。
    const once = usedArg() ?? arg
    arg = NO_ARG
    return once
  })
  return {
    // 现问:helm-resume 把整份 session 重新摊开,写死的话还回来的那块照样写着「5 M-x」。
    get name() {
      return !arg.given ? 'M-x' : arg.bare && arg.n === 4 ? 'C-u M-x' : `${arg.n} M-x`
    },
    historyKey: 'M-x',
    placeholder: '命令名 / 中文 / 拼音',
    onCancel: () => {
      arg = NO_ARG
    },
    sources: [commandHistorySource(deps), commandSource(deps, undefined, false)]
  }
}

// ── 项目全文搜索(helm-ag)──────────────────────────────────────────────────
//
// 一张**平铺**的单子,每行 `路径:行号` + 那一行的正文 —— emacs 的 helm-ag 就是这个样子
// (2026-12-25 前这儿是一个文件一个源、每个最多 8 条;按用户要求改回原版)。「跳到下一个文件」
// 是 ← / →(`groupOf`),不靠分源。
//
// 候选要等一趟全仓搜索才知道,口子是 `HelmSession.sourcesFor`(见 helm.tsx 上那段),
// 这里只管把一次搜索的结果包成源。

/** 少于这么宽就不搜(helm-ag 的 `requires-pattern`)。**数的是宽度**:汉字算 2,「会议」两个字
 *  就该搜得出来 —— 照字符数卡 3 的话中文里最常见的那类词全被挡在外面。 */
export const AG_MIN_WIDTH = 3

export function agWide(q: string): boolean {
  let w = 0
  for (const c of q.replace(/\s/g, '')) w += /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/.test(c) ? 2 : 1
  return w >= AG_MIN_WIDTH
}

/**
 * 每记按键之后等这么久再真去搜。
 *
 * 和「找文件」那条路的差别就在这儿:那边开面板时**一次**拿走全量文件名索引,之后每记按键
 * 只在本地打分(零 IPC);这边每次都得真走一趟全仓,不防抖就是"打八个字跑八趟全仓
 * 搜索",而前七趟的结果都会被第八趟顶掉。180ms 取的是编辑器里那个「搜索」tab 的 250ms
 * 打了个折 —— 这块面板是浮层,人按 Esc 的手比在左列里慢慢看要快。
 */
export const AG_DEBOUNCE_MS = 180

/** render 每行调一次;同一个查询串只解析一遍(一屏几十行,每行重编几条正则不值得)。 */
let agParseMemo: { q: string; parsed: AgQuery } | null = null
function parsedAg(q: string): AgQuery {
  if (agParseMemo?.q !== q) agParseMemo = { q, parsed: parseAgQuery(q) }
  return agParseMemo.parsed
}

export interface AgSourceDeps {
  /** 在编辑器里打开并跳到那一行。 */
  open: (path: string, line: number) => void
  /** 挂成下一轮的附件(整个文件,不是那一行 —— 附件的单位就是文件)。 */
  attach: (path: string) => void
  /** 「只搜这个目录」:拿这个目录重开一块 helm-ag(查询串一起带过去)。 */
  narrow: (dir: string) => void
  /** 批量编辑:把这几条命中摊成一块能改的正文,改完一次写回(editor/ag-edit-pane.tsx)。 */
  edit: (hits: readonly SearchHit[]) => void
}

/**
 * 一次搜索的全部命中,顺序就是后端给的顺序(走树的顺序,稳定且可预期)。
 *
 * ⚠️ `candidates` **不再本地筛一遍**:筛已经由后端(`fs:search`)做完了,这里再套一层本地打分等于
 * 让同一个查询串在两处按两套规则匹配,而两套规则给出的结果不一样时,人看到的是"面板
 * 列出来的比真实命中少",没有任何报错。
 */
export function agSource(hits: readonly SearchHit[], deps: AgSourceDeps): HelmSource<SearchHit> {
  return {
    id: 'ag',
    title: `命中 · ${new Set(hits.map((h) => h.path)).size} 个文件`,
    keyOf: (h) => `${h.path}:${h.line}`,
    groupOf: (h) => h.path,
    candidates: () => hits,
    render: (h, q) => ({
      main: `${h.path}:${h.line}`,
      icon: baseName(h.path),
      meta: h.preview,
      // 2026-11-11 起查询串按 helm-ag 的规则解释(空格分词 / !排除 / 正则 / smart-case),
      // 亮的是**每个正向词**的每一处 —— 和后端拿去匹配的是同一份解析结果。
      metaHits: agHighlights(parsedAg(q), h.preview),
      title: `${h.path}:${h.line}  ${h.preview}`
    }),
    // 看一眼不关(⌃J):真的在编辑器里翻到那一行。
    follow: (h) => deps.open(h.path, h.line),
    // ⚠️ **不自动跟随**,和比稿画的不一样(§7 那张图上标着「跟随预览」)。理由是这条
    //    follow 走的是编辑器的 `openFile`,而那条路上有一道「有未保存改动怎么办」的关卡
    //    (脏了先 save,存不下去就摆一条保存/不保存/取消的横幅)。让方向键去踩那道关卡
    //    等于"按一下 ↓ 弹一个对话框"。swoop 能自动跟是因为它的 follow 只是滚动 DOM。
    followAuto: false,
    actions: [
      {
        key: 'o',
        label: '跳过去',
        hint: '在「代码」里打开并停在这一行',
        // 一次只跳一处 —— 三处命中"同时跳过去"没有意义(编辑器只有一个光标)。
        // 标记在这一档的用处是下面那两条(一次 @ 几个文件 / 一次复制几条 路径:行号)。
        bulk: false,
        run: (hs) => deps.open(hs[0].path, hs[0].line)
      },
      {
        key: 'a',
        label: '@ 进对话',
        hint: '挂成下一轮的附件(整个文件 —— 附件的单位是文件,不是行)',
        run: (hs) => {
          // 同一个文件里标了三处 ⇒ 只挂一次。挂三份一模一样的附件是纯噪音。
          const files = [...new Set(hs.map((h) => h.path))]
          for (const p of files) deps.attach(p)
          message(files.length > 1 ? `挂上了 ${files.length} 个文件` : `挂上了 ${files[0]}`)
        }
      },
      {
        key: 'w',
        label: '复制 路径:行号',
        // `src/a.ts:31` 正是能直接粘进对话、也能直接喂给编辑器的那个形状。
        run: (hs) => {
          window.api.clipboard.writeText(hs.map((h) => `${h.path}:${h.line}`).join('\n'))
          message(hs.length > 1 ? `复制了 ${hs.length} 条位置` : `复制了 ${hs[0].path}:${hs[0].line}`)
        }
      },
      {
        key: 'd',
        label: '只搜这个目录',
        hint: '拿这条命中所在的目录重开一次(查询串一起带过去)',
        bulk: false,
        run: (hs) => deps.narrow(dirName(hs[0].path))
      },
      {
        key: 'e',
        label: '批量编辑',
        chord: 'ctrl+c ctrl+e',
        hint: '摊成一块正文,改完一次写回各个文件(没标记就是全部命中)',
        whole: true,
        run: (hs) => deps.edit(hs)
      }
    ]
  }
}
