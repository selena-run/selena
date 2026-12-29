// 顶部「项目工具条」—— 这个项目天天要敲的那几条命令,一颗按钮一条。
//
// 命令是**自动发现**的(Makefile 的目标、package.json 的 scripts、justfile、根上的可执行
// .sh),名字优先用作者自己写的说明。用户能钉住、排序、改名 —— 改过名的就锁死,任何自动
// 命名都不再碰它(见 shared/run-labels.ts 的文件头)。
//
// 输出去底部终端(每条命令一路 pty),所以这里只管"按钮长什么样、点下去发生什么"。
//
// ## 两步确认为什么和 git 面板那套不完全一样
//
// 骨架抄的是 editor/git.tsx 的 menuConfirm(不弹模态,按钮原地变文案),但有三处必须不同,
// 每一处都对应一种真会发生的误发:
//   ① tooltip 里要说出**在哪个项目**。多项目常驻的界面里,发错项目比发错命令更常见。
//   ② 4 秒自动撤销。git 那儿只有一颗按钮,这儿是一排 —— 留一颗停在「确认发布」态,
//      下一次误点就是发生产。
//   ③ 切项目立刻撤销。在 A 点了「部署」,切到 B,再点一下 = 发了 B 的生产。

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { describeProject, docStatusVersion, subscribeDocStatus } from './editor/diag-status'
import { DiagDots, dotsLabel } from './editor/diag-dots'
import type { MergedCommand, RunGlyphName } from '../../shared/run-commands'
import { KIND_INFO } from '../../shared/run-commands'
import type { GitRepoStatus } from '../../shared/git'
import type { StatusChip } from './project-status'
import { statusChips, statusSummary, statusTitle } from './project-status'
import { IconBranchGlyph } from './glyphs'
import { Svg } from './ui-shared'
import { RunPopover } from './run-popover'
import { ProjectEngine } from './project-engine'
import type { HarnessCaps, ProjectList } from '../../shared/api'
import type { RunHostChoice } from '../../shared/api/run'
import type { ProjectCommands } from './useProjectCommands'

// ── 图标 ──────────────────────────────────────────────────────────────────────
//
// 这张表是 `Record<RunGlyphName, …>` —— shared 那边加一枚 glyph 而这里没画,**当场类型报错**。
// 画法照 ui-shared 的 Svg:16 网格 / 线宽 1 / 坐标落 .5。

const GLYPHS: Record<RunGlyphName, () => React.JSX.Element> = {
  /** 部署 —— 箭头出到托盘外(上传),不是火箭:火箭在 16px 上只剩一团。 */
  upload: () => (
    <Svg>
      <path d="M8 10.5V2.5" />
      <path d="M4.5 6 8 2.5 11.5 6" />
      <path d="M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2" />
    </Svg>
  ),
  /**
   * 变更 —— 两道滑杆。**不画扳手**:扳手的开口 C 头在 1px 描边下只剩一个疙瘩,
   * 而这一档要和 `upload` 挨着出现(两者都是 danger 色),轮廓必须一眼分得开。
   * 滑杆的两条横线在 16px 上是最稳的形,和箭头/三角/箱子/烧瓶/圆点都不撞。
   *
   * 横线在旋钮处断开(而不是从圆后面穿过去)—— 穿过去会让 4px 的圆糊成一团。
   */
  sliders: () => (
    <Svg>
      <path d="M1.5 5.5h6.5M12 5.5h2.5" />
      <circle cx="10" cy="5.5" r="2" />
      <path d="M1.5 10.5h1.5M7.5 10.5h7" />
      <circle cx="5.5" cy="10.5" r="2" />
    </Svg>
  ),
  /** 开发 —— 播放三角(长驻,跑起来后按钮自己会变成「停止」)。 */
  play: () => (
    <Svg>
      <path d="M4.5 2.5 13 8l-8.5 5.5z" />
    </Svg>
  ),
  /** 构建 —— 一只箱子。锤子在 16px 上糊。 */
  box: () => (
    <Svg>
      <path d="M8 1.5 14.5 5v6L8 14.5 1.5 11V5z" />
      <path d="M1.5 5 8 8.5 14.5 5M8 8.5v6" />
    </Svg>
  ),
  /** 测试 —— 烧瓶。 */
  flask: () => (
    <Svg>
      <path d="M6.5 1.5v4.2L2.7 12a1 1 0 0 0 .85 1.5h8.9a1 1 0 0 0 .85-1.5L9.5 5.7V1.5z" />
      <path d="M5.5 1.5h5" />
    </Svg>
  ),
  /** 其它 —— 空心小圆,不占眼(同 task-sources 的兜底)。 */
  dot: () => (
    <Svg>
      <circle cx="8" cy="8" r="3" />
    </Svg>
  )
}

/** 跑起来之后那颗方块(停止)。 */
function IconStop(): React.JSX.Element {
  return (
    <Svg glyph="run-stop">
      <rect x="3.5" y="3.5" width="9" height="9" rx="1" />
    </Svg>
  )
}

// ── 一颗按钮 ──────────────────────────────────────────────────────────────────

/** tooltip 必须说出**在哪个项目、什么后果**。差异①。 */
function buttonTitle(c: MergedCommand, projectName: string, projectDir: string): string {
  const what = c.kind === 'deploy' && c.target === 'prod' ? `${c.exec}(生产发布)` : c.exec
  const where = c.cwdRel ? `${projectDir}/${c.cwdRel}` : projectDir
  const doc = c.doc ? `\n${c.doc}` : ''
  return `跑 ${what} · 项目 ${projectName} · ${where}${doc}`
}

interface ButtonProps {
  cmd: MergedCommand
  running: boolean
  /** 上一次跑完的结果(null = 没跑过 / 已消掉)。 */
  outcome: Outcome | null
  confirming: boolean
  projectName: string
  projectDir: string
  onActivate: () => void
}

function CommandButton({
  cmd,
  running,
  outcome,
  confirming,
  projectName,
  projectDir,
  onActivate
}: ButtonProps): React.JSX.Element {
  const info = KIND_INFO[cmd.kind]
  const Glyph = GLYPHS[info.glyph]
  const stopping = running && info.longRunning
  const label = confirming ? `确认${cmd.label}` : stopping ? `停止${cmd.label}` : cmd.label
  return (
    <button
      type="button"
      className={
        `projbar__btn is-${info.tone}` +
        (confirming ? ' is-confirm' : '') +
        (running ? ' is-running' : '') +
        (outcome ? (outcome.ok ? ' is-ok' : ' is-fail') : '')
      }
      title={buttonTitle(cmd, projectName, projectDir)}
      aria-label={label}
      onClick={onActivate}
    >
      <span className="projbar__glyph" aria-hidden="true">
        {stopping ? <IconStop /> : running ? <span className="projbar__spin spin spin--ring" /> : <Glyph />}
      </span>
      <span className="projbar__label">{label}</span>
      {/* 结果必须说一句 —— 用户很可能没开底部终端,不说的话"跑完了"和"点了没反应"长得一样。 */}
      {!running && outcome && (
        <span className="projbar__outcome">{outcome.ok ? '✓' : `✕ ${outcome.code}`}</span>
      )}
      {/* 生产部署常驻一枚警示,不靠颜色单独承担(色盲 + 深浅主题下对比度会变)。 */}
      {cmd.kind === 'deploy' && cmd.target === 'prod' && !running && (
        <span className="projbar__warn" aria-hidden="true">
          ⚠
        </span>
      )}
    </button>
  )
}

// ── 这排按钮在哪儿跑 ──────────────────────────────────────────────────────────
//
// 只有**远程项目**有这枚开关。默认关 = 在执行节点(VM)里跑 —— 项目的代码、依赖都在那边,
// 那才是「就地编译」。打开 = 在这台 mac 上跑(rsync 一份镜像过来、用本机工具链),给「VM 里
// 没有浏览器 / 缺某个只有 mac 上才有的东西」用。用户 2026-08-25 原话:「默认是关闭…开关打开后
// 是在宿主机中执行,否则是在 VM 中执行」。
//
// ⚠️ **宽度定长**(CSS 里的 min-width),文案在「VM 里跑 / Mac 上跑」之间切换时一个像素都不许动。
//    它就贴在第一颗命令按钮左边,一跳就是一次误点 —— 和文件头那三条防误发注释同一件事。
// ⚠️ 可访问名来自**可见文字**,所以这里没有 aria-label(WCAG 2.5.3:aria-label 写「执行位置」
//    而屏幕上是「VM 里跑」,语音控制两句都点不到。仓库里在「全部 3」那颗上踩过一次)。

interface WhereSwitchProps {
  host: RunHostChoice
  onToggle: () => void
}

function WhereSwitch({ host, onToggle }: WhereSwitchProps): React.JSX.Element {
  // 通道没开 = 这个选择此刻只有一个可能值。**灰掉 + 说清为什么**,而不是让人点了再撞一句错
  // ——「点了没反应」和「点了报个看不懂的错」是同一类失败,都比一句说明差。
  const locked = !host.hostExecReady
  const title = locked
    ? '这台节点没开「在我的 Mac 上跑」那条通道(设置 → 节点),所以命令只能在执行节点里跑。'
    : host.onHost
      ? '现在:在这台 Mac 上跑 —— 项目的一份 rsync 快照 + 本机工具链(VM 里改了代码它不会热更新)。点一下改回在 VM 里跑。'
      : '现在:在执行节点(VM)里跑 —— 代码和依赖都在那边,就地编译。点一下改成在这台 Mac 上跑。'
  return (
    <button
      type="button"
      role="switch"
      aria-checked={host.onHost}
      className={`projbar__where${host.onHost ? ' is-on' : ''}`}
      title={title}
      disabled={locked}
      onClick={onToggle}
    >
      <span className="projbar__where-track" aria-hidden="true">
        <span className="projbar__where-knob" />
      </span>
      <span className="projbar__where-text">{host.onHost ? 'Mac 上跑' : 'VM 里跑'}</span>
    </button>
  )
}

// ── 左侧:仓库状态 ────────────────────────────────────────────────────────────
//
// 「读」的那一半。显示什么由 project-status.ts 决定(纯的,有测试),这儿只管取数和点击。
//
// ## 两条变更信号都要订,而且节奏不同
//
// `.git` 里的动静走 `git.onChanged`,工作区的动静走 `fs.onChanged` —— 两条**互斥**
// (见 main/fs-ipc.ts 的 classifyWatchPath),各订一条才是完整的:
//   · 只订 git:改一个源文件,「N 改动」纹丝不动 —— 而那正是这条状态最该动的时候;
//   · 只订 fs:一次 commit **只动 `.git`**,工作区一个字节都不变 —— 提交完还挂着刚提交掉的
//     那些改动(git 面板报过这个 bug,见 shared/api/git.ts 的 onChanged 注释)。
// 节奏也不同:git 那条**立刻**拉(提交完还挂着旧数字是最刺眼的一种"办完了还催我"),fs 那条
// 去抖 1.5s(编辑器每保存一次都来一发)。

/** 一枚 chip 的 tone → class 后缀。空串 = 用默认色。 */
const CHIP_TONE: Record<string, string> = { plain: '', accent: ' is-accent', warn: ' is-warn', danger: ' is-danger' }

/**
 * 一枚计数:数字一截、单位一截。
 *
 * 分两个 span 不是为了好看 —— 是为了让**数字**能单独拿到 `tabular-nums` 和重一档的字号:
 * 扫这一行时要的是"欠了多少",单位只是让那个数可读。合成一个 span 的话两者只能同一档,
 * 于是「9 改动 484 未推」四段同粗同大,读回一串散字(这正是改之前的样子)。
 */
function CountChip({ chip }: { chip: StatusChip }): React.JSX.Element {
  return (
    <span className={`projbar__c projbar__c--${chip.key}${CHIP_TONE[chip.tone] ?? ''}`}>
      <span className="projbar__n">{chip.n}</span>
      <span className="projbar__u">{chip.unit}</span>
    </span>
  )
}

function ProjectStatus({ projectId, onOpenGit }: { projectId: string; onOpenGit: () => void }): React.JSX.Element | null {
  const [st, setSt] = useState<GitRepoStatus | null>(null)

  useEffect(() => {
    // 切项目先清空。不清的话旧项目的分支名会一直挂到新项目的结果回来为止 —— 而"在 A 的条上
    // 读到 B 的分支"是这一行所有错法里最坏的一种(它正是这条状态存在的理由的反面)。
    setSt(null)
    if (!projectId) return
    let alive = true
    const pull = (): void => {
      void window.api.git.status(projectId).then((s) => {
        // ⚠️ `alive` 不只是防 React 警告:切项目后旧请求照样会回来,落进 state 就是上面那种错。
        if (alive) setSt(s)
      })
    }
    pull()
    let timer: ReturnType<typeof setTimeout> | null = null
    const offGit = window.api.git.onChanged((changed) => {
      if (changed === projectId) pull()
    })
    const offFs = window.api.fs.onChanged((changed) => {
      if (changed && changed !== projectId) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(pull, 1500)
    })
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      offGit()
      offFs()
    }
  }, [projectId])

  const chips = statusChips(st)
  // 分支名永远是第一枚(statusChips 的约定),其余都是计数。分开取而不是在渲染里 `c.key === 'branch'`
  // 三元 —— 中间那条竖线要知道"后面还有没有东西",拆开之后它就是一个 length 判断。
  const branch = chips[0]
  const counts = chips.slice(1)
  // 不是 git 仓库 ⇒ 整块不渲染。**这不会让条变矮**:高度钉在 .projbar 上(28px),状态区只是
  // 让出横向空间。工具条的高度必须恒定 —— 右侧预览是原生 WebContentsView,面板一变高它的 rect
  // 就要 resync,跳一次错一次位(见 styles.css 里 .projbar 那段)。
  if (chips.length === 0) return null

  return (
    <button
      type="button"
      className="projbar__status"
      title={statusTitle(st)}
      aria-label={statusSummary(st)}
      onClick={onOpenGit}
    >
      {/* ⚠️ 原来这儿是个 `⎇` **文字字符**。条上其它图标全是 16 网格 / 1px 描边的 SVG,只有它
          靠字体渲染 —— 粗细和基线这边一点都控制不了(放大看:比旁边的字细一档、又高一点)。 */}
      <span className="projbar__status-ico" aria-hidden="true">
        <IconBranchGlyph size={13} />
      </span>
      <span className="projbar__branch">{branch.text}</span>
      {/* 「在哪个分支」和「欠了多少」之间劈一刀。分组交给间距和这条线,不再全押在颜色上
          —— 之前四段同字号、两两之间都是 6px,「m1-agent-chat-ux 9」会先被读成一体。 */}
      {counts.length > 0 && <span className="projbar__sep" aria-hidden="true" />}
      {counts.length > 0 && (
        <span className="projbar__counts">
          {counts.map((c) => (
            <CountChip key={c.key} chip={c} />
          ))}
        </span>
      )}
    </button>
  )
}

/**
 * 代码诊断那一枚(方案 §18.4)—— git 状态之后,「点 + 数」,点一下打开底部「诊断」tab。
 *
 * ⚠️ **定长或可省略**,这是左半边的不变式(见下面 `return` 上那段):`ProjectStatus` 是唯一
 *    允许被挤压的那块。所以这里只画点和数,**不画字** —— 最长那档「3 个语言服务没启用」放上来
 *    就把分支名挤没了。全文和口径声明进 `title`。
 * ⚠️ `null` ⇒ 整块不渲染,同 `ProjectStatus` 的 `chips.length === 0`。**条不会变矮**,高度
 *    钉在 `.projbar` 上。
 */
function ProjectDiag({ projectId, onOpen }: { projectId: string; onOpen: () => void }): React.JSX.Element | null {
  // 快照是那个**每次变化都换值的标量**,不是表本身 —— 理由见 diag-status 的 `version`。
  useSyncExternalStore(subscribeDocStatus, docStatusVersion)
  const pd = describeProject(projectId)
  if (!pd || !pd.dots.length) return null
  return (
    <button
      type="button"
      className="projbar__diag"
      title={pd.title}
      aria-label={`代码诊断:${dotsLabel(pd.dots)}。打开详情`}
      onClick={onOpen}
    >
      <DiagDots dots={pd.dots} />
    </button>
  )
}

// ── 主体 ──────────────────────────────────────────────────────────────────────

export interface Outcome {
  ok: boolean
  code: number
}

export interface ProjectToolbarProps {
  projectId: string
  projectName: string
  projectDir: string
  /** 日常工作台没有"项目命令"这回事。 */
  isGeneral: boolean
  // ⚠️ 这里原先有一个 `canRun?: boolean`(= `caps.run`),右半边整排按钮按它显隐。
  //    2026-08-25 删了:远程项目的按钮现在默认在执行节点里跑,那位为 false 不再等于"这排按钮
  //    不成立"。它当年带的那条不变式**仍然成立、仍然要守**,搬到这儿:
  //    **左半边那条仓库状态无论如何都渲染** —— 远程项目的 git 是通的(git-run 走 RPC 进节点),
  //    整条藏掉等于把"看一眼这个项目脏没脏"也一起拿走了。
  /** 这个项目绑的节点 id + 那台节点的能力矩阵 —— 最左那颗节点药丸要的(§6)。 */
  harnessId: string
  caps: HarnessCaps
  /**
   * 药丸里换了节点 / 修了坏绑定 —— 注册表变了,**必须回灌 App**。渲染层没有"项目变了"的
   * 推送通道(靠 IPC 返回值),不回灌就只改了 main 那一半。
   */
  onProjects: (list: ProjectList) => void
  /** 药丸里换引擎的结果没人看着时,从这儿说出去。 */
  onNotice: (title: string, body: string, level: 'warn' | 'error') => void
  /** 正在跑的 commandId。 */
  running: ReadonlySet<string>
  /** commandId -> 上次跑完的结果。 */
  outcomes: Readonly<Record<string, Outcome>>
  /** 起不来时说的那句话。空 = 没话说。 */
  note?: string
  /**
   * 那句话的悬停提示。默认「点一下消掉」,但它并不总是消掉 —— App 会在等人点头的时候
   * 把这句话当确认按钮用(见 startProjectCommand 的 needs-host-consent 一档),那时候
   * tooltip 必须跟着改口,否则提示和真实行为是反的。
   */
  noteHint?: string
  onDismissNote?: () => void
  /** 点了左侧那条仓库状态 —— 摆出这个项目的代码库管理。 */
  onOpenGit: () => void
  /** 点了 git 状态旁边那枚诊断点 —— 打开底部面板的「诊断」tab(方案 §18)。 */
  onOpenDiag: () => void
  /** 点了一条命令(App 负责起 pty、开终端、记结果)。 */
  onRun: (cmd: MergedCommand) => void
  onStop: (cmd: MergedCommand) => void
  /**
   * 这个项目的命令表。**2026-09-18 起从 App 传下来**,不再是这个组件自己拉的 ——
   * 工具条是 `{toolbarOpen && ...}` 条件渲染的,而 leader 的 `p T` / `p c` / `p u`
   * 收起来的时候也得能按。整段搬去了 renderer/useProjectCommands.ts,那儿有理由。
   */
  commands: ProjectCommands
}

/** 条上最多几颗,再多进浮层。不换行:换行会让面板高度跳变,而预览那块原生视图要跟着 resync。 */
const MAX_ON_BAR = 6

export function ProjectToolbar({
  projectId,
  projectName,
  projectDir,
  isGeneral,
  harnessId,
  caps,
  onProjects,
  onNotice,
  running,
  outcomes,
  note,
  noteHint,
  onDismissNote,
  onOpenGit,
  onOpenDiag,
  onRun,
  onStop,
  commands
}: ProjectToolbarProps): React.JSX.Element | null {
  const { list, listError, host, ready, reload, patchLoaded } = commands
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [popAnchor, setPopAnchor] = useState<HTMLElement | null>(null)
  const [busy, setBusy] = useState(false)

  // ⚠️ 这里原先有一道 `canList = canRun || caps.hostExec` 的闸:`caps.run` 为 false(项目在
  //    执行节点上)且宿主执行通道关着时,右半边整排按钮换成一句「命令跑不到远程执行节点上」。
  //    **2026-08-25 去掉了** —— 远程项目的按钮现在默认就在那台 VM 里跑(main/harness/node-run.ts),
  //    不再需要那台节点开任何东西。那句话此刻是和事实相反的,而条件恒真的闸不如没有。
  //    `caps` 这个 prop 留着(最左那颗节点药丸要它);`canRun` 连 prop 一起删了 —— 它当年
  //    承载的那条不变式(**左半边仓库状态无论如何都渲染**)搬去了 `ProjectToolbarProps` 里
  //    `isGeneral` 下面那段注释,那儿才是它现在唯一的落脚点。
  //    ⓘ **2026-08-26**:`caps.run` 也跟着翻成 true 了(设计文档 §3.1),所以那道闸即便留着
  //    也已恒真。这段考古的价值因此从"解释我们为什么绕开一位假话"变成"记住这里曾经有一道闸,
  //    别照着老直觉把它加回来"。

  /**
   * 切「在哪儿跑」。**用 main 回的那份实况覆盖本地状态**,不做乐观翻转 —— 那道「节点没开宿主
   * 执行通道就不给开」的规则只该有一份实现(在 main),乐观翻转会让开关显示 Mac、命令其实还
   * 打进 VM,那是这枚开关最坏的一种错。
   */
  const toggleWhere = useCallback((): void => {
    if (!projectId || !host) return
    void window.api.run.setOnHost(projectId, !host.onHost).then((next) => {
      if (next) patchLoaded({ host: next })
    })
  }, [projectId, host, patchLoaded])

  // ── 差异②:4 秒没动就撤销确认态 ────────────────────────────────────────────
  // 一排按钮里留一颗停在「确认发布」上,下一次误点就是发生产。
  useEffect(() => {
    if (!confirmId) return
    const t = setTimeout(() => setConfirmId(null), 4000)
    return () => clearTimeout(t)
  }, [confirmId])

  // ── 差异③:切项目立刻撤销 ─────────────────────────────────────────────────
  // 在 A 点了「部署」,切到 B,再点一下 = 发了 B 的生产。
  useEffect(() => {
    setConfirmId(null)
  }, [projectId])

  const activate = (c: MergedCommand): void => {
    if (running.has(c.id)) {
      if (KIND_INFO[c.kind].longRunning) onStop(c)
      else onRun(c) // 一次性的:点它 = 切到那个 tab(App 那边处理 already)
      return
    }
    if (!c.confirm) {
      onRun(c)
      return
    }
    if (confirmId === c.id) {
      setConfirmId(null)
      onRun(c)
    } else {
      setConfirmId(c.id)
    }
  }

  // ⚠️ 2026-08-31 用户指出的真问题:这道闸原来是"日常工作台整块不渲染",连带把最左那颗
  //    `ProjectEngine`(节点/账号)药丸也一起藏了——于是日常工作台**没有任何入口**能看/改
  //    它烧谁的额度,只能死死跟着全局默认账号。翻 git blame confirmed 这不是故意的:这道闸
  //    是 2026-08-07 建这个组件时立的,当时理由纯粹是"日常工作台没有 Makefile,没命令可跑
  //    可读",`ProjectEngine` 那颗药丸是 8/24 才补进来的,补的时候没人回头看这道早期返回——
  //    `setProjectLayer`(main/projects.ts)对 `kind:'general'` 没有任何限制,`resolveMain`
  //    也不区分项目种类,数据层其实完全支持;`EnginePopover` 自己那句"日常工作台恒绑本机,
  //    搬不走"(§6.2⑤)才是这个页面唯一一处真正需要 `isGeneral` 特判的地方。
  //    所以这里只精简到药丸本身:命令列表/仓库状态/在哪儿跑开关对日常工作台确实没有意义
  //    (它没有 Makefile、没有 git 仓库、恒在本机),继续不渲染;账号入口不再陪葬。
  if (isGeneral) {
    return (
      <section className="projbar" aria-label="项目工具条">
        <ProjectEngine
          projectId={projectId}
          projectName={projectName}
          projectDir={projectDir}
          harnessId={harnessId}
          isGeneral={isGeneral}
          caps={caps}
          onProjects={onProjects}
          onNotice={onNotice}
        />
        <span className="projbar__spacer" />
      </section>
    )
  }

  // 上条的:钉住的、没隐藏、没消失。
  // ⚠️ 原先还要 `&& !c.isPreview` —— 被指为预览命令的那条藏起来,入口只留预览面板上的
  //    「实时预览」。I4 之后那个入口没了,dev 命令**必须**画在条上:点它才有服务,有服务
  //    才有预览标签。
  const onBar = list.filter((c) => c.pinned && !c.hidden && !c.missing).slice(0, MAX_ON_BAR)
  const newCount = list.filter((c) => c.isNew).length

  return (
    // ── 一行两半:左「读」右「点」,中间一根弹簧 ────────────────────────────────
    //
    // **不是中间一分为二**,是按需 —— 两边的密度天然不对称:状态是变长的(干净仓库只有一个
    // 分支名,乱的时候是「分支 · 12 改动 · 3 未推 · 2 搁置」),而按钮是定长的(MAX_ON_BAR 封顶,
    // 超出进浮层)。50/50 的结果是干净时左半边全是空白、乱的时候右半边挤不下按钮 —— 恰恰在你
    // 最需要看状态的时候最挤。
    //
    // 状态在左、按钮在右,顺序不能反,理由不是阅读习惯而是**误点**:按钮是肌肉记忆的目标,
    // 位置必须稳。状态在左时它变长只推自己那侧的空白(弹簧吸收),按钮的右对齐位纹丝不动;
    // 反过来放,改动数从 9 变成 10 就会把「构建」挪走几个像素 —— 那正是文件头那三条防误发
    // 注释在防的同一类事故。
    <section className="projbar" aria-label="项目工具条">
      {/* 最左:项目管理区(§6)——「这个项目在哪台机器、哪个目录」。**定长**,所以它推的是
          `ProjectStatus`(变长的那块),右侧按钮的右对齐位纹丝不动 —— 上面那三段防误点的注释
          说的正是这条不变式。 */}
      <ProjectEngine
        projectId={projectId}
        projectName={projectName}
        projectDir={projectDir}
        harnessId={harnessId}
        isGeneral={isGeneral}
        caps={caps}
        onProjects={onProjects}
        onNotice={onNotice}
      />
      <ProjectStatus projectId={projectId} onOpenGit={onOpenGit} />
      {/* 诊断那一枚:**紧跟** git 状态(用户点的位置),在弹簧**之前** —— 所以它属于左半边
          「读」的那一侧,变不变都只推自己这侧的空白,右侧按钮纹丝不动。它定长(只有点和数)。 */}
      <ProjectDiag projectId={projectId} onOpen={onOpenDiag} />
      <span className="projbar__spacer" />
      {/* 「在哪儿跑」。放在**第一颗命令按钮之前**(用户原话:「扫描出来的工具前面加一个开关」)。
          它定长,而右半边是右对齐的 —— 所以加上它、以及切换它,命令按钮的位置都纹丝不动。 */}
      {host?.remote && <WhereSwitch host={host} onToggle={toggleWhere} />}
      {listError ? (
        // 读不到那台节点。**不是**「这个项目没有命令」—— 这条工具条此刻是没画出来,不是空的。
        <span className="projbar__empty" title={listError}>
          {listError}
        </span>
      ) : !ready ? (
        // 还没拿到这个项目的表。**必须和「这个项目没有命令」分开说**:本机项目上这一帧只有
        // 几毫秒,而远程项目在节点连不上时要等满 15s —— 那十几秒里说"没有命令"是撒谎,而
        // 照旧画上一个项目的按钮是更贵的一种错(点下去真的会跑)。
        <span className="projbar__empty">正在读取这个项目的命令…</span>
      ) : list.length === 0 ? (
        // 空态**不能渲染成 0 高**:用户按了 ⌘⌥T 却什么都没出现,只会以为坏了。
        // 它和按钮同侧(而不是留在最左)—— 它占的正是按钮的位置,说的也是操作这一半的事。
        <span className="projbar__empty">
          这个项目还没发现可运行的命令
          <button type="button" className="projbar__link" onClick={(e) => setPopAnchor(e.currentTarget)}>
            添加
          </button>
        </span>
      ) : (
        onBar.map((c) => (
          <CommandButton
            key={c.id}
            cmd={c}
            running={running.has(c.id)}
            outcome={outcomes[c.id] ?? null}
            confirming={confirmId === c.id}
            projectName={projectName}
            projectDir={projectDir}
            onActivate={() => activate(c)}
          />
        ))
      )}
      {note && (
        <button type="button" className="projbar__note" title={noteHint ?? '点一下消掉'} onClick={onDismissNote}>
          {note}
        </button>
      )}
      {/* ⚠️ 可访问名**必须含可见文字**。原先可见的是「全部 3」、aria-label 是「全部命令」——
          两者没有交集,于是 macOS 语音控制说「点全部 3」点不到(它照可见文字念),
          说「点全部命令」也点不到(屏幕上没这四个字)。WCAG 2.5.3 Label in Name 说的就是这条。
          ⚠️ 空态**不渲染这颗**:`list.length === 0` 时它显示「全部 0」,而左边那句「这个项目还没
             发现可运行的命令」说的是同一件事 —— 一整条 28px 的行用两句话说一遍同一个信息,
             信息量为零。空态下只留左边那句 + 「添加」,那颗按钮的可点区域也顺势变大。 */}
      {list.length > 0 && (
        <button
          type="button"
          className={`projbar__more${newCount > 0 ? ' has-new' : ''}`}
          title={newCount > 0 ? `全部命令(${newCount} 条新的)` : '全部命令 · 钉住 / 排序 / 改名'}
          aria-label={`全部 ${list.length} 条命令`}
          aria-haspopup="dialog"
          aria-expanded={popAnchor !== null}
          onClick={(e) => setPopAnchor(popAnchor ? null : e.currentTarget)}
          disabled={busy}
        >
          <span className="projbar__more-text">全部 {list.length}</span>
          {newCount > 0 && <span className="projbar__dot" aria-hidden="true" />}
        </button>
      )}
      {popAnchor && (
        <RunPopover
          anchor={popAnchor}
          list={list}
          projectId={projectId}
          running={running}
          onClose={() => {
            setPopAnchor(null)
            // 关掉的时候才把「见过了」记下来 —— 打开就清会让"扫一眼没细看"变成永远错过。
            const fresh = list.filter((c) => c.isNew).map((c) => c.id)
            if (fresh.length > 0) void window.api.run.markSeen(fresh, projectId).then(() => void reload())
          }}
          onChanged={(next) => patchLoaded({ list: next })}
          onBusy={setBusy}
          onRun={(c) => activate(c)}
          onRescan={() => void reload(true)}
        />
      )}
    </section>
  )
}
