/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
// 工具条最左那颗「项目管理区」药丸 —— 「这个项目在哪台机器上、哪个目录、够不够得着」。
// 方案 §6。
//
// ## 为什么它在工具条上,而不在设置页里
//
// B3 之前,「当前项目在哪台引擎上跑」那一格住在设置→连接→节点里。搬出来的理由不是布局偏好:
// 那一格答的是**这个项目**的问题(在哪台机器、哪个目录、历史搬不搬),而设置页那一页答的是
// **这台 Mac 有哪些节点**。前者跟着标签切换变,后者不变 —— 混在一页里的症状是「我切了项目,
// 设置页里那一格跟着变了」,读起来像 bug。所以节点页现在只留一句指路,绑定回到项目自己身上。
// ⚠️ 2026-08-31:设置页那颗左栏标签从「引擎」改叫「节点」(设计文档 §10 第 8 条)——
// 底下仍是一条 `Harness` 记录(§8 明确不拆 Node/Engine),这里只是叫法跟着对齐,类型/IPC 一个字没动。
//
// ## 为什么放在最左边、`ProjectStatus` 之前
//
// 三条(§6.1):
//  ① 它答的是"这个项目在**哪台机器**上",比"这个仓库脏不脏"粗一层 —— 粗的在前;
//  ② 它是**定长**的(节点名 + 收窄后的路径),不会把右侧那排命令按钮挤走;
//  ③ `project-toolbar.tsx` 那段"状态在左、按钮在右,顺序不能反"防的是**误点**(改动数 9→10
//     把「构建」挪走几个像素)。在最左加一个定长块不违反它 —— 被推的是 `ProjectStatus`,
//     而 `ProjectStatus` 不是肌肉记忆的目标。
//
// ## 浮层为什么必须走 `AnchoredPopover`
//
// 右侧预览是原生 `WebContentsView`,永远画在窗口 HTML 之上。这个浮层向下展开会插进预览那块
// 地盘 —— 不让位的话它就在预览下面,症状是「点了没反应」(其实渲染了,只是看不见)。所以
// `AnchoredPopover` + `usePreviewPopoverWhile` 两件事在这儿一起用,和 `RunPopover` 同款。
//
// ## 这颗灯的口径:「没连着」不是「连不上」
//
// `harness.probe(id)` 默认**只读缓存、零副作用**——一颗看状态的灯顺手把一台 VM 叫起来
// (推 bundle、起 ssh、等 health,首次十几秒)是最坏的那种副作用:人只是把浮层点开了。
// 所以灰灯写的是「还没连上」,而"到底连不连得上"要人按那颗「连一下试试」才去试。

import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import type {
  Account,
  Harness,
  HarnessCaps,
  HarnessProbe,
  LayerSettings,
  McpServerView,
  ModelConfig,
  PathRefScan,
  PathRewriteDone,
  ProjectList,
  SessionMigrationAsk
} from '../../shared/api'
import { harnessWhere, resolveProjectSkill, sameVm } from '../../shared/harness'
import { ENGINES, engineLabel, ownLoginName } from '../../shared/engines'
import { engineAccountId, engineChoices, isOwnLogin, parsePickKey, pickKey } from '../../shared/engine-binding'
import { resolveProjectMcp } from '../../shared/mcp'
import { AnchoredPopover, CopyButton } from './ui-shared'
import { usePreviewPopoverWhile } from './preview-popover'
import { useEngineSwitch, type EngineSwitch } from './useEngineSwitch'
import { MCP_VM_REACH, OFFLINE_COPY, offlinePanels } from './harness-degrade'
import { EngineMark } from './icons/engine-marks'

/**
 * 路径收窄成药丸上那一小段:只留最后两级。
 *
 * 为什么留**两级**而不是一级:一个 `frontend` 或 `work` 在屏幕上等于什么都没说,而带上一级
 * (`selena/frontend`)恰好就能认出是哪个项目。三级以上会把右边那排按钮挤走,而 §6.1 第②条
 * (这一块必须定长)是它能待在最左边的前提。完整路径在 title 和浮层里,可复制。
 *
 * ⚠️ 一律按 **POSIX** 切:远程项目的 `dir` 是那台 Linux 节点上的路径,不是这台 Mac 的
 * (这也是不能拿 `path.basename` 那套宿主语义来做的原因)。
 */
export function shortDir(dir: string): string {
  if (!dir) return ''
  const parts = dir.split('/').filter((s) => s.length > 0)
  if (parts.length <= 2) return dir
  return `…/${parts.slice(-2).join('/')}`
}

/**
 * 字节数说成人话。**按 1000 进制**(和 Finder 一致)—— 这个数字要拿去和「磁盘还剩多少」比,
 * 而那个数字在 macOS 上也是 1000 进制的;两处不同进制会差 7%,足够让人算错一次。
 */
export function mb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let n = bytes
  while (n >= 1000 && i < u.length - 1) {
    n /= 1000
    i++
  }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`
}

export interface ProjectEngineProps {
  projectId: string
  projectName: string
  /** 项目的工作目录 —— **远程项目里它是那台机器上的路径**,这台 Mac 上不存在。 */
  projectDir: string
  /** 这个项目绑的节点 id(`projects.json` 里缺失 = 本机,和别处口径一致)。 */
  harnessId: string
  /** 日常工作台 —— 它恒绑本机(§2.2),搬不走,所以「搬到别的节点」整块不渲染。 */
  isGeneral: boolean
  /** 这台节点的能力矩阵(App 已经取过一份,别再问一遍 IPC)。 */
  caps: HarnessCaps
  /**
   * 换节点 / 修目录改了注册表 —— **必须回灌 App**。渲染层没有"项目变了"的推送通道
   * (靠 IPC 返回值),不回灌就只改了 main 那一半:main 认为项目在 VM 里,标签条还显示老目录。
   */
  onProjects: (list: ProjectList) => void
  /** 换引擎的结果回来时浮层已经关了:没换成 / 还差一步,得在别处说出来。 */
  onNotice: (title: string, body: string, level: 'warn' | 'error') => void
}

/** 药丸 + 浮层。定长,不参与 `.projbar` 那根弹簧。 */
export function ProjectEngine({
  projectId,
  projectName,
  projectDir,
  harnessId,
  isGeneral,
  caps,
  onProjects,
  onNotice
}: ProjectEngineProps): React.JSX.Element | null {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const engineSwitch = useEngineSwitch({ projectId, projectName, open: anchor !== null, onProjects, onNotice })
  const [harnesses, setHarnesses] = useState<Harness[]>([])
  const [probe, setProbe] = useState<HarnessProbe | null>(null)

  // 节点表跟着项目变化重取:改了名字/端口(设置页)之后再点开这颗药丸,该看到新的那份。
  // 只取表,不 probe —— probe 留给浮层打开的那一刻(见文件头「这颗灯的口径」)。
  useEffect(() => {
    let alive = true
    void window.api.harness
      .list()
      .then((hs) => {
        if (alive) setHarnesses(hs)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectId, harnessId])

  const here = harnesses.find((h) => h.id === harnessId)
  const remote = here?.location === 'remote'

  // 灯:浮层打开时读一次缓存(零副作用)。**不轮询** —— 它答的是"我现在点下去会不会转圈",
  // 而人点开浮层的那一刻正是要答这个问题的时刻;背景里每秒问一次只是给自己添一条噪声。
  useEffect(() => {
    if (!anchor || !remote) return
    let alive = true
    void window.api.harness
      .probe(harnessId)
      .then((p) => {
        if (alive) setProbe(p)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [anchor, remote, harnessId])

  // 药丸本身**永远渲染**(哪怕节点表还没取回来):`.projbar` 的高度钉在 28px,而右侧预览是
  // 原生视图 —— 这一块先不渲染再冒出来会让工具条高度跳一次,跳一次预览的 rect 就错一次位。
  const label = here ? here.name : '本机 Claude Code'
  return (
    <>
      <button
        type="button"
        className={`projbar__engine${remote ? ' projbar__engine--remote' : ''}`}
        title={`${here ? harnessWhere(here) : '这个项目跑在哪台节点上'}\n${projectDir}`}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <EngineMark here={here} />
        <span className="projbar__engine-name">{label}</span>
        <span className="projbar__engine-dir">{shortDir(projectDir)}</span>
      </button>
      {anchor && (
        <EnginePopover
          anchor={anchor}
          onClose={() => setAnchor(null)}
          projectId={projectId}
          projectName={projectName}
          projectDir={projectDir}
          harnessId={harnessId}
          isGeneral={isGeneral}
          caps={caps}
          harnesses={harnesses}
          here={here}
          probe={probe}
          onProbe={setProbe}
          onProjects={onProjects}
          engineSwitch={engineSwitch}
        />
      )}
    </>
  )
}

interface EnginePopoverProps extends Omit<ProjectEngineProps, 'onNotice'> {
  anchor: HTMLElement
  onClose: () => void
  harnesses: Harness[]
  here: Harness | undefined
  probe: HarnessProbe | null
  onProbe: (p: HarnessProbe) => void
  engineSwitch: EngineSwitch
}

/** 四块(§6.2):在哪 / 能力 / 搬到别的节点 / 坏绑定的修法。 */
function EnginePopover({
  anchor,
  onClose,
  projectId,
  projectName,
  projectDir,
  harnessId,
  isGeneral,
  caps,
  harnesses,
  here,
  probe,
  onProbe,
  onProjects,
  engineSwitch
}: EnginePopoverProps): React.JSX.Element {
  // ★ 原生预览让位。和 AnchoredPopover 焊在一起,见文件头。
  usePreviewPopoverWhile(true)

  const [working, setBusy] = useState(false)
  const busy = working || engineSwitch.busy
  const [msg, setMsg] = useState('')
  const [target, setTarget] = useState('')
  // 「这一下会动到已有东西,先问一句」—— main 回的账单 + 它对应的目标节点(确认时原样再发一次)。
  // `localDest` 跟着一起记:它是这一轮算出账单的**前提**,确认那一趟不带上就会又被问一次。
  const [ask, setAsk] = useState<{ target: string; info: SessionMigrationAsk; localDest?: string } | null>(null)
  // 「搬回本机,可不知道放哪」——main 只给理由 + 一位标志,落点得人来挑(§5.2:不猜)。
  const [needDest, setNeedDest] = useState<{ target: string; reason: string } | null>(null)
  // 搬完之后源目录还在(默认不删)。删它是**没有撤销**的操作,所以先亮出完整路径,再要一次确认。
  const [left, setLeft] = useState<string | null>(null)
  const [armed, setArmed] = useState(false)
  /**
   * B5b:文件搬过去了,可文件**里面**写死的旧绝对路径不会自己变。
   *
   * `didMove` 只在**这次真搬成了文件**时置起(`filesMoved.ok`)—— 和 main 那边记 `movedPaths`
   * 的条件是同一个,不然就会亮出一颗点下去只能回 null 的按钮。
   *
   * ⚠️ 它和 `left` 同一个寿命:浮层一关就没了(main 那份记忆还在,重新搬一次才会再亮出来)。
   *    这是刻意跟着 `left` 的既有做法 —— 扫一遍要把项目里的文件读一遍,不是"每次点开药丸都
   *    顺手做一次"的量级;而人真正会看它的时刻,恰好就是刚搬完那一下。
   */
  const [didMove, setDidMove] = useState(false)
  const [scan, setScan] = useState<PathRefScan | null>(null)
  /** 勾了哪些文件要改。`auto` 那档扫完默认勾上,`ask` 默认不勾,`manual` 根本不给勾。 */
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [rewrote, setRewrote] = useState<PathRewriteDone[] | null>(null)

  // ── §6.6②③:账号切换 + MCP 项目层 ──────────────────────────────────────────────
  // 只在浮层**真的开着**时取(同上面「灯」的探测同一条纪律:点开药丸才问,不背景常驻)。
  const [accounts, setAccounts] = useState<Account[]>([])
  const [base, setBase] = useState<ModelConfig | null>(null)
  const [projLayer, setProjLayer] = useState<LayerSettings | undefined>(undefined)
  const [servers, setServers] = useState<McpServerView[]>([])
  const [skillNames, setSkillNames] = useState<Array<{ name: string; description: string }>>([])
  const reloadLayerData = useCallback((): void => {
    // 这三份一起到位(`base` 在 = 都在):只到一半时推出来的账号和选项是错的。
    void Promise.all([window.api.account.list(), window.api.model.status(), window.api.project.list()]).then(([accts, s, list]) => {
      setAccounts(accts)
      setBase(s.config)
      setProjLayer(list.projects.find((p) => p.id === projectId)?.layer)
    })
    void window.api.mcp.list().then(setServers)
    void window.api.mcp.listSkillNames().then(setSkillNames)
  }, [projectId])
  useEffect(reloadLayerData, [reloadLayerData])
  const switched = engineSwitch.done
  useLayoutEffect(() => {
    if (switched) setProjLayer(switched.layer)
  }, [switched])

  // 这个项目此刻实际生效的账号 —— 走**主对话链**(项目 → 项目所在节点 → 这个引擎的全局默认,
  // shared/engine-binding.ts 的 engineAccountId),和 main 进程建会话用的是同一个纯函数。
  const hereRuntime = here?.runtime ?? 'claude-code'
  const resolvedAccountId = base ? engineAccountId(hereRuntime, [projLayer?.accountId, here?.layer?.accountId], base, accounts) : ''
  const followedAccountId = base ? engineAccountId(hereRuntime, [here?.layer?.accountId], base, accounts) : ''
  const resolvedAccount = accounts.find((a) => a.id === resolvedAccountId)
  // 账号在这台节点上跑不了(§2.3 的 bad 态:链兜底到了一个在这台机器上用不了的账号)。
  // ⚠️ 「这台节点上登录过没」这份状态今天没有真实来源(订阅按机器登录的追踪还没做,P4 范围之外)——
  // 这里只判协议:候选本来就按 protocol 过滤过,resolvedAccount 存在就不算 bad。协议不匹配的
  // 账号只是不出现在候选里(§1.1③),不会走到这条判断。
  const acctBad = resolvedAccountId !== '' && !resolvedAccount
  const pinnedAccount = projLayer?.accountId !== undefined && projLayer.accountId === resolvedAccountId
  /** 没单独选时用的那个,是节点自己选的(不是这个引擎的默认账号)。 */
  const nodePinned = here?.layer?.accountId !== undefined && here.layer.accountId === followedAccountId
  // 引擎自己的登录在 VM 上是另一份(在那台机器里登),名字里得说出来,别让人以为是这台 Mac 上那份。
  const vmMark = (id: string | undefined): string => (here?.location === 'remote' && isOwnLogin(id, accounts) ? 'VM 里的 ' : '')
  const accountName = (id: string): string =>
    vmMark(id) + (id ? (accounts.find((a) => a.id === id)?.name ?? `${id}(已不存在)`) : ownLoginName(hereRuntime))
  // 能选的是所有已接通引擎的「引擎 + 账号」,和设置页同一张单子。项目在 VM 上时去掉还不能在 VM 里跑的引擎。
  const pick = { runtime: hereRuntime, ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}) }
  const allChoices = base ? engineChoices(accounts, pinnedAccount ? pick : undefined) : []
  const choices = here?.location === 'remote' ? allChoices.filter((c) => c.runtime === hereRuntime || ENGINES[c.runtime].remote) : allChoices
  const otherEngines = [...new Set(allChoices.filter((c) => !choices.includes(c)).map((c) => c.engine))]
  // 当前引擎排第一组,而且恒在(「默认账号」那一项挂在它下面)。
  const groups = [hereRuntime, ...new Set(choices.map((c) => c.runtime).filter((r) => r !== hereRuntime))]

  /** 整层替换(同 HarnessCard「这台单独配」的规矩)——先展开现有 layer,只改要改的那个字段。 */
  const writeProjectLayer = useCallback(
    (patch: Partial<LayerSettings>): void => {
      const next: LayerSettings = { ...projLayer, ...patch }
      void window.api.project.setLayer(projectId, Object.keys(next).length > 0 ? next : null).then((list) => {
        onProjects(list)
        setProjLayer(list.projects.find((p) => p.id === projectId)?.layer)
      })
    },
    [projLayer, projectId, onProjects]
  )
  const pickEngine = (key: string): void => {
    const to = parsePickKey(key)
    if (to) engineSwitch.pick(to, here)
  }
  const unpinAccount = (): void => {
    engineSwitch.clear()
    const next = { ...projLayer }
    delete next.accountId
    void window.api.project.setLayer(projectId, Object.keys(next).length > 0 ? next : null).then((list) => {
      onProjects(list)
      setProjLayer(list.projects.find((p) => p.id === projectId)?.layer)
    })
  }
  const toggleProjectMcp = (id: string, enabled: boolean): void => {
    writeProjectLayer({ mcp: { ...projLayer?.mcp, [id]: enabled } })
  }
  const unpinProjectMcp = (id: string): void => {
    const mcp = { ...projLayer?.mcp }
    delete mcp[id]
    writeProjectLayer({ mcp: Object.keys(mcp).length > 0 ? mcp : undefined })
  }
  const toggleProjectSkill = (name: string, enabled: boolean): void => {
    writeProjectLayer({ skills: { ...projLayer?.skills, [name]: enabled } })
  }
  const unpinProjectSkill = (name: string): void => {
    const skills = { ...projLayer?.skills }
    delete skills[name]
    writeProjectLayer({ skills: Object.keys(skills).length > 0 ? skills : undefined })
  }
  /**
   * 「去会话那一层」——聚焦当前活跃 tab 的 MCP chip(composer 上那颗,§F 展开态③)。
   * 非活跃的 tab 靠 `.pane__footer` 的 `display:none` 隐藏(见 Composer 组件),所以选择器
   * 从那一层开始筛;没找到就静默不做,这只是个便利跳转,不是硬依赖。
   */
  const focusSessionMcpChip = (): void => {
    const btn = document.querySelector<HTMLButtonElement>(
      '.pane__footer:not([style*="display: none"]) .composer__row .picker__btn[aria-label="MCP"]'
    )
    btn?.focus()
    btn?.click()
    onClose()
  }

  // 同一台 VM 上跑别的引擎的那几条不算「别的节点」:机器没变,那是换引擎,走上面 ② 的下拉。
  const others = harnesses.filter((h) => h.id !== harnessId && !(here && h.runtime !== hereRuntime && sameVm(h, here)))
  const remote = here?.location === 'remote'
  const offline = offlinePanels(caps)
  // 坏绑定:绑在远程节点上、可目录还是一条**本机**路径(`/Users/…`)。执行节点有沙箱硬闸,
  // 这个 cwd 一定越界,于是每一句话都会得到「会话 cwd 越出沙箱根」。只会出现在旧版本留下的
  // 记录里(现在切节点会连目录一起搬,搬不了的当场拒),所以这里给的是修法,不是设计说明。
  const badBinding = remote && projectDir.startsWith('/Users/')
  // P2.5(§6.5.3/§6.6④):这台节点上能用的 MCP 比总共配的少 ⇒ 有能力缺口。判据是能力位
  // `caps.mcpUsable`,不是「这个项目是不是远程的」——本机没配任何服务器时 usable===total===0,
  // 不算缺口(那是"没配",不是"这台节点做不到")。
  const mcpGapCount = servers.length > 0 && caps.mcpUsable < servers.length ? 1 : 0

  /**
   * 换节点。
   *
   * ⚠️ 这里**不能**有 `harnessId === here.id` 的 early return:修一条坏绑定恰恰是「重新绑到
   *    同一台节点」,那是唯一能让 main 把目录搬进沙箱的动作。下拉框选同值本来就不触发 onChange,
   *    所以那道 guard 只挡住了修复,没挡住任何误操作。
   *
   * ★★ 两段式(H4j / B5):目录一搬,两样东西同时悬空 —— 项目文件(得真搬,tar over ssh)和
   *    已有会话(CLI 按 cwd 分目录存)。所以 main 在**有东西要动**时先回一份 `needsConfirm` 账单、
   *    一个字节都不改;这里把两笔账摆出来,人按了确认才带 `confirmMigration` 再调一次。
   *
   * ★ `moveFiles` 也**每次显式带**,而且默认 false:忘了传只会「只换绑定」(看得见、可补救),
   *    而不是悄悄搬 20GB(不可撤销)。同理不做"记住上次选择" —— 改写记录里的路径 / 跨机器搬树
   *    都是不可逆的,每次都值得看一眼数字。
   */
  const assign = useCallback(
    (toId: string, o?: { confirm?: boolean; moveFiles?: boolean; localDest?: string }): void => {
      if (!toId) return
      setBusy(true)
      setMsg('')
      setNeedDest(null)
      // 只在真有东西说的时候带第 4 个参数 —— 一个恒定的 `{}` 会让"这次要不要搬文件"这件事
      // 在 IPC 日志里读不出差别。
      const opts =
        o?.moveFiles || o?.localDest
          ? { ...(o.moveFiles ? { moveFiles: true } : {}), ...(o.localDest ? { localDest: o.localDest } : {}) }
          : undefined
      void window.api.harness
        .setForProject(projectId, toId, o?.confirm ?? false, opts)
        .then((r) => {
          if (r.needsConfirm) {
            setAsk({ target: toId, info: r.needsConfirm, ...(o?.localDest ? { localDest: o.localDest } : {}) })
            return
          }
          setAsk(null)
          if (!r.projects) {
            // 失败理由只有 main 侧知道(那台节点起不起来、这个项目的文件在谁的机器上),
            // 照原文显示,别自己编一句「切不了」。
            setMsg(r.reason ?? '切不了 —— 绑定没动。')
            // ★ 「不知道该搬回本机哪儿」不是死路:亮出挑落点那颗按钮(见 needsLocalDest)。
            if (r.needsLocalDest) setNeedDest({ target: toId, reason: r.reason ?? '' })
            return
          }
          onProjects(r.projects)
          // ★ B5 之前这里那句「注意文件不会跟着搬」是那个缺口的墓碑。现在文件搬没搬是**这次的事实**:
          //   `filesMoved` 缺席 = 人选了只换绑定,那就照实说一遍它现在指着哪。
          const f = r.filesMoved
          const moved = !r.movedTo
            ? '已切过去。'
            : f?.ok
              ? `已切过去,工作目录换成 ${r.movedTo},${f.files} 个文件(${mb(f.bytes)})已经在那边了。`
              : f
                ? `⚠️ 绑定和工作目录已经换成 ${r.movedTo},但文件没搬成:${f.error ?? '不知道为什么'}` +
                  (f.stderr ? `(${f.stderr.trim().split('\n').slice(-2).join(' / ')})` : '') +
                  ' —— 东西还在老地方,可以再切一次重试。'
                : // ★ 「只换了绑定」后面**必须接原因**(`bindOnly`)。光是这半句话,人只能读出
                  //   「文件没跟过来」,读不出「源目录根本不存在,压根没东西可搬」—— 那两件事
                  //   下一步要做的完全相反(一个是再切一次带上搬运,一个是别再找了)。
                  `已切过去。工作目录换成了 ${r.movedTo} —— 这次**只换了绑定**,文件没动。` + (r.bindOnly ? ` ${r.bindOnly}` : '')
          // 迁移的账原样报出来。`kept`/`failed` 不为 0 = **不是所有东西都过去了**,那必须看得见:
          // 只说一句「已迁移」而实际半数留在原处,人会以为历史丢了,然后去翻一个空侧栏。
          const m = r.migrated
          const migrated = m
            ? ` 已把 ${m.moved} 个会话文件搬到新目录名下(其中 ${m.rewritten} 个里的旧路径批量改成了新路径)。` +
              (m.kept ? ` ⚠️ ${m.kept} 个因为目标已有同名文件没敢覆盖,还留在原处。` : '') +
              (m.failed ? ` ⚠️ ${m.failed} 个搬失败了(权限或磁盘)。` : '')
            : ''
          // B5.1:命令历史里那些指向旧目录的行。0 行的时候 main 根本不带这个字段(那是常态,
          // 不值得占一句话);带了就说清改了几行 —— `unparsed`/`error` 意味着**有几行没跟着走**。
          const h = r.historyFixed
          const history = h
            ? (h.error
                ? ` ⚠️ 命令历史(~/.claude/history.jsonl)没改成:${h.error}`
                : ` 命令历史里 ${h.changed} 行的项目归属跟着改到了新目录。`) +
              (h.unparsed ? ` ⚠️ 其中 ${h.unparsed} 行读不成 JSON,原样留着没动。` : '')
            : ''
          setMsg(moved + migrated + history)
          setArmed(false)
          setLeft(r.sourceLeftAt ?? null)
          // B5b 的入口:**只在真搬成了文件**之后。只换绑定 / 搬失败的时候新位置上没有可改的
          // 文件,亮出那颗按钮只会让人去点一个空结果。上一轮的扫描结果一并清掉 —— 它说的是
          // 上一次那对 from/to,留在屏幕上就是过期的账。
          setDidMove(f?.ok === true)
          setScan(null)
          setPicked(new Set())
          setRewrote(null)
        })
        .finally(() => setBusy(false))
    },
    [projectId, onProjects]
  )

  /**
   * 扫一遍「项目文件里写死的旧绝对路径」。
   *
   * from/to 不在这里 —— main 自己记着上次搬的那一对(`tree-migrate.ts` 的 `movedPaths`),
   * 这条 IPC 只递 projectId。让渲染层指定 from/to 就等于开了一个「把这个项目里所有 X 换成 Y」
   * 的通用接口,那是 `delete-moved-source` 同一条纪律。
   *
   * 回 `null` = main 那边没有"刚搬过"的记忆(或者项目的文件够不着)。**不能当成"扫过了,干净的"**
   * —— 那两句话不一样,所以这里把整块收掉而不是画一行"0 处"。
   */
  const runScan = useCallback((): void => {
    setBusy(true)
    setMsg('')
    setRewrote(null)
    void window.api.harness
      .scanPathRefs(projectId)
      .then((s) => {
        setScan(s)
        if (!s) {
          setDidMove(false)
          setMsg('这个项目现在没有"刚搬过"的记录 —— 没什么可改的。')
          return
        }
        // 默认勾选**只勾 auto**:文档和编辑器配置改错了顶多多一行字,而 `ask` 那档(json/yaml/
        // Makefile/脚本)里一条路径可能是别人机器上的挂载点,得人看一眼再决定。
        setPicked(new Set(s.files.filter((f) => f.cls === 'auto').map((f) => f.path)))
      })
      .finally(() => setBusy(false))
  }, [projectId])

  /** 改写勾上的那些。结果**逐文件**摆出来 —— 一句"改完了"盖不住其中三个是冲突没写。 */
  const runRewrite = useCallback((): void => {
    const list = [...picked]
    if (!list.length) return
    setBusy(true)
    setMsg('')
    void window.api.harness
      .rewritePathRefs(projectId, list)
      .then((done) => setRewrote(done))
      .finally(() => setBusy(false))
  }, [projectId, picked])

  /** 挑一个本机父目录当落点,挑到了就**立刻**用它重来一次(不带确认位 —— 先看账单)。 */
  const pickDest = useCallback(
    (toId: string): void => {
      setBusy(true)
      void window.api.harness
        .pickLocalParent()
        .then((dir) => {
          setBusy(false)
          if (dir) assign(toId, { localDest: dir })
        })
        .catch(() => setBusy(false))
    },
    [assign]
  )

  return (
    <AnchoredPopover anchor={anchor} onClose={onClose} className="engpop">
      {/* ── ① 在哪 —— 引擎 / 账号两行事实,远程多一行机器(设计文档 §6.6①)────
          原来是一排并列的 tag(运行时 + 位置 + 传输),读作「三件同级的事」;而它们是三个
          **维度**,可变性各不相同 —— 节点能搬、引擎跟着节点走、账号在同一台节点上还能换
          (下面 ② 就是换的入口)。⚠️ 图标和标题**跟着节点走**,不跟着引擎走(§8 明确不拆
          Node/Engine,今天一条 Harness 记录就是"这台节点"本身,`here.name` 已经是节点名)。 */}
      <div className="engpop__sec">
        <div className="engpop__head">
          <span className="engpop__badge">
            <EngineMark here={here} />
          </span>
          <span className="engpop__title">{here ? here.name : '本机 Claude Code'}</span>
          {remote && <ConnLight probe={probe} name={here?.name ?? ''} harnessId={harnessId} onProbe={onProbe} />}
        </div>
        {here ? (
          <div className="engpop__fact">
            {here.location === 'remote' && (
              <>
                <span className="engpop__fact-k">机器</span>
                <span className="engpop__fact-v">
                  <span className="engpop__tag">
                    {here.transport?.kind === 'colima'
                      ? `colima:${here.transport.profile} · 本地端口 ${here.transport.localPort}`
                      : here.transport?.kind === 'ssh'
                        ? `ssh:${here.transport.host} · 本地端口 ${here.transport.localPort}`
                        : '执行节点'}
                  </span>
                </span>
              </>
            )}
            <span className="engpop__fact-k">引擎</span>
            <span className="engpop__fact-v">{engineLabel(here.runtime)}</span>
            <span className="engpop__fact-k">账号</span>
            <span className="engpop__fact-v">
              {base ? (
                <>
                  <b style={acctBad ? { color: 'var(--err)' } : undefined}>{accountName(resolvedAccountId)}</b>
                  <span className="engpop__tag">{pinnedAccount ? '这个项目单独选的' : nodePinned ? '节点选的' : '默认'}</span>
                </>
              ) : (
                <span className="engpop__hint">(账号还没取回来)</span>
              )}
              {acctBad && <span className="engpop__tag" style={{ color: 'var(--err)', borderColor: 'var(--err)' }}>用不了</span>}
            </span>
          </div>
        ) : (
          <span className="engpop__hint">这个项目没绑节点 —— 按本机跑(和一直以来一样)。</span>
        )}
        <div className="engpop__path">
          <code>{projectDir || '(没有工作目录)'}</code>
          {projectDir && <CopyButton getText={() => projectDir} className="engpop__copy" />}
        </div>
        {remote && (
          <details className="engpop__more">
            <summary>这个路径在哪台机器上?</summary>
            <span className="engpop__hint">
              在<b>那台机器上</b>,这台 Mac 上没有它 —— 代码和运行都在那边,不占这台 Mac 的 CPU。
            </span>
          </details>
        )}
      </div>

      {/* ── ② 这个项目用哪个引擎、烧谁的额度(设计文档 §6.6②)──────────
          写的是**项目层**(引擎变了连节点一起换,见 main/project-engine.ts),和 composer 那颗账号 chip 是
          同一份数据、两种时态:那颗答"这一段现在实际烧谁",这儿答"这个项目默认烧谁"。 */}
      <div className="engpop__sec">
        <span className="engpop__label">这个项目用哪个引擎和账号</span>
        <div className="engpop__row">
          <select
            className="engpop__select"
            aria-label="这个项目用哪个引擎和账号"
            value={pinnedAccount ? pickKey(pick) : '__inh'}
            disabled={busy || !base}
            onChange={(e) => (e.target.value === '__inh' ? unpinAccount() : pickEngine(e.target.value))}
          >
            {groups.map((r) => (
              <optgroup key={r} label={engineLabel(r)}>
                {r === hereRuntime && (
                  <option value="__inh">
                    {nodePinned ? '节点选的账号' : '默认账号'}
                    {base ? `(${accountName(followedAccountId)})` : ''}
                  </option>
                )}
                {choices
                  .filter((c) => c.runtime === r)
                  .map((c) => (
                    <option key={c.key} value={c.key}>
                      {vmMark(c.accountId)}
                      {c.name}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
          {pinnedAccount && (
            <button className="engpop__btn" type="button" disabled={busy} onClick={unpinAccount}>
              改回默认
            </button>
          )}
        </div>
        {engineSwitch.msg && (
          <span className="engpop__hint" role="status">
            {engineSwitch.msg}
          </span>
        )}
        {otherEngines.length > 0 && (
          <span className="engpop__hint">
            {otherEngines.join(' / ')} 还不能在 VM 里跑。要用它,先把项目搬回本机。
          </span>
        )}
        <span className="engpop__hint">
          <b>只对新开的对话生效</b>,正在跑的这段不变。
        </span>
      </div>

      {/* ── ③ 能力:这台节点给不了什么 ───────────────────────────────────────────
          文案全部复用 `harness-degrade.ts` 的 OFFLINE_COPY(工具条右半边说的是同一句)——
          抄一份的下场是同一件事在两处说法不一样,而人会以为那是两个不同的限制。
          MCP 的可用性缺口(P2.5,§6.5.3/§6.6④)也吃进这同一个「N 项能力受限」——人是**在这个
          项目里**发现工具不见了的,比设置页的节点卡近得多。全绿时**一个字都不多**
          (那也是 offlinePanels 的硬要求,MCP 那半同理:配了几个就有几个可用时不该报限制)。 */}
      {(offline.length > 0 || mcpGapCount > 0) && (
        <div className="engpop__sec">
          <details className="engpop__more">
            <summary className="engpop__chip engpop__chip--warn">{offline.length + (mcpGapCount > 0 ? 1 : 0)} 项能力受限</summary>
            <span className="engpop__label">这台节点上关着的几块</span>
            {offline.map((p) => (
              <div key={p} className="engpop__off">
                <b>{OFFLINE_COPY[p].title}</b>
                <span className="engpop__hint">{OFFLINE_COPY[p].hint}</span>
              </div>
            ))}
            {mcpGapCount > 0 && (
              <div className="engpop__off">
                <b>{remote ? 'VM 上允许用的' : '这台节点上可用的'} MCP = {caps.mcpUsable}/{servers.length}</b>
                <span className="engpop__hint">
                  {remote
                    ? `设置里配了 ${servers.length} 个 MCP 服务器,差的 ${servers.length - caps.mcpUsable} 个是「运维(高危)」档的:在 VM 里一律不让用,「运维模式」只管这台 Mac 上的对话;开着的话,配置和密钥仍会随对话送过去。`
                    : `设置里配了 ${servers.length} 个 MCP 服务器,这台节点上的对话能用到 ${caps.mcpUsable} 个。`}
                </span>
              </div>
            )}
          </details>
        </div>
      )}
      {!caps.fileWrite && (
        <div className="engpop__sec">
          <span className="engpop__hint">
            ⚠️ 代码面板在这台节点上是<b>只读</b>的 —— 文件读得回来,写回去那条路还没通(设计文档 §8.2 / H7)。
          </span>
        </div>
      )}

      {/* ── ④ MCP 项目层(设计文档 §6.6③)───────────────────────
          三层三个入口,按持久度分:全局/节点 → 设置页;**项目 → 这儿**;会话 → composer 那颗
          MCP chip(最小粒度)。只放药丸会把"临时开一下"变成"拨一下影响这个项目所有对话",
          正是这次改动要消掉的默认危险 —— 所以会话层永远留在 chip 里,这儿只管项目层。 */}
      {servers.length > 0 && (
        <div className="engpop__sec">
          <span className="engpop__label">
            这个项目默认挂哪些 MCP
            <span className="engpop__hint" style={{ fontWeight: 400 }}>
              {' '}· {remote ? 'VM 上允许用' : '这台节点上可用'} {caps.mcpUsable}/{servers.length}
            </span>
          </span>
          {remote && caps.mcpUsable > 0 && <span className="engpop__hint">{MCP_VM_REACH}</span>}
          {servers.map((s) => {
            const here2 = projLayer?.mcp?.[s.id] !== undefined
            const on = resolveProjectMcp(s, projLayer)
            return (
              <div className="mcprow" key={s.id}>
                <span className="mcprow__l">
                  <span className="mcprow__n">{s.name}</span>
                  <span className="picker__opt-desc">
                    {here2 ? <b style={{ color: 'var(--accent)' }}>项目层设的:{on ? '开' : '关'}</b> : `跟随全局(${s.enabled ? '开' : '关'})`}
                  </span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={on}
                  aria-label={s.name}
                  className={`mcprow__sw${on ? ' is-on' : ''}`}
                  title={here2 ? `项目层设的:${on ? '开' : '关'}` : '跟随全局 —— 点一下写一条项目级覆盖'}
                  onClick={() => toggleProjectMcp(s.id, !on)}
                >
                  <span className="mcprow__sw-track" aria-hidden="true">
                    <span className="mcprow__sw-knob" />
                  </span>
                </button>
                {here2 && (
                  <button type="button" className="mcprow__undo" title="恢复跟随全局" aria-label="恢复跟随全局" onClick={() => unpinProjectMcp(s.id)}>
                    ✕
                  </button>
                )}
              </div>
            )
          })}
          {/* ⚠️ 这颗按钮**不报会话层覆盖的条数** —— 那个数字要知道"当前活跃 tab 的
              `layer.mcp`",而这颗药丸挂在工具条上、和某一条具体会话没有绑定关系(项目下可能
              同时开着好几个 tab)。只给跳转,不猜一个可能文不对题的数字。 */}
          <button className="engpop__btn" type="button" onClick={focusSessionMcpChip}>
            去会话那一层看看 →
          </button>
          <span className="engpop__hint">
            三层三个入口,按<b>持久度</b>分:全局/节点 → 设置页;<b>项目 → 这儿</b>;会话 →
            输入框那颗 MCP chip。
          </span>
        </div>
      )}

      {/* ── 技能项目层(P0.5,会话内技能白名单)─────────────────────────────────────
          没有会话层——SDK 的 `skills` 没有 `setMcpServers` 那种控制协议方法,`Options.skills`
          只是建会话那一刻的一次性快照,中途在这儿勾了不会热推给正在跑的会话(shared/harness.ts
          `HarnessLayer.skills` 的文档已经说清楚这条),所以干脆没做一颗"看着能立刻生效、其实
          要等下一次开新对话"的会话层 chip——那种落差比没有控件更容易把人坑了,直接写清楚
          "下一次新会话生效",落在项目层这个本来就不是"立刻生效"预期的位置最合适。 */}
      {/* ⚠️ 跟 MCP 项目层不一样,这一节**不因为空就整块不渲染**——MCP 那边"0 台服务器"是一眼
          就能看懂的全局事实(设置里压根没配),而技能"候选是空的"背后可能是"启用本地技能"
          那颗开关(设置→扩展→本地技能)没打开,这颗开关不在这个浮层里、用户没有别的办法猜到
          它在哪。整块消失 = 用户以为"这个项目没有技能选项这回事",比露出一句空态解释更容易
          误导人。 */}
      <div className="engpop__sec">
        <span className="engpop__label">这个项目默认启用哪些技能</span>
        {hereRuntime !== 'claude-code' && (
          <span className="engpop__hint">
            这个项目现在用 {engineLabel(hereRuntime)},它有自己的技能目录,<b>不看这份名单</b>;换回 {engineLabel('claude-code')} 时才生效。
          </span>
        )}
        {skillNames.length === 0 ? (
          <span className="engpop__hint">
            现在没有任何技能能按项目开关——去<b>设置 → 扩展</b>打开"启用本地技能",或者写一份自己的技能/批准一份她沉淀的技能,
            这里才会出现能勾的名单。
          </span>
        ) : (
          <>
            {skillNames.map((s) => {
              const here2 = projLayer?.skills?.[s.name] !== undefined
              const on = resolveProjectSkill(s.name, projLayer)
              return (
                <div className="mcprow" key={s.name}>
                  <span className="mcprow__l">
                    <span className="mcprow__n">{s.name}</span>
                    <span className="picker__opt-desc">{here2 ? <b style={{ color: 'var(--accent)' }}>项目层设的:{on ? '开' : '关'}</b> : s.description}</span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={s.name}
                    className={`mcprow__sw${on ? ' is-on' : ''}`}
                    title={here2 ? `项目层设的:${on ? '开' : '关'}` : '默认启用 —— 点一下写一条项目级覆盖'}
                    onClick={() => toggleProjectSkill(s.name, !on)}
                  >
                    <span className="mcprow__sw-track" aria-hidden="true">
                      <span className="mcprow__sw-knob" />
                    </span>
                  </button>
                  {here2 && (
                    <button type="button" className="mcprow__undo" title="恢复默认启用" aria-label="恢复默认启用" onClick={() => unpinProjectSkill(s.name)}>
                      ✕
                    </button>
                  )}
                </div>
              )
            })}
            <span className="engpop__hint">
              关掉的技能,模型连名字/说明都看不见(省的是它逐份技能都要看一眼说明的这份 token)——但
              <b>只对下一次新开的对话生效</b>,SDK 没给 `skills` 配热切换,正在跑的这一段不会跟着变。
            </span>
          </>
        )}
      </div>

      {/* ── ⑤ 搬到别的节点 ─────────────────────────────────────────────────────
          `general`(日常工作台)整块不渲染:它恒绑本机(projects.ts 一条硬编码例外),
          给了下拉也是点一下被拒 —— 一颗注定失败的控件比没有这颗控件更糟。 */}
      {isGeneral ? (
        <div className="engpop__sec">
          <span className="engpop__hint">
            日常工作台<b>恒绑本机</b>,搬不走 —— 它是所有兜底路径的落点。要在别的节点上干活,新建一个项目。
          </span>
        </div>
      ) : others.length === 0 ? (
        <div className="engpop__sec">
          <span className="engpop__hint">
            只有一台节点,没地方可搬。要加一台(比如一台 colima VM),去<b>设置 → 连接 → 节点</b>。
          </span>
        </div>
      ) : (
        <div className="engpop__sec">
          <span className="engpop__label">
            把「{projectName}」搬到别的节点
            <span className="engpop__info-dot" tabIndex={0} aria-label="换节点只对之后新开的会话生效,这个 tab 里正在跑的这一段不会跟着变。绑定按项目存(写进 projects.json)。">
              i
              <span className="engpop__info-tip">
                换节点<b>只对之后新开的会话生效</b>,这个 tab 里正在跑的这一段不会跟着变。绑定按项目存(写进 projects.json)。
              </span>
            </span>
          </span>
          <div className="engpop__row">
            <select
              className="engpop__select"
              value={target}
              disabled={busy}
              aria-label="搬到哪台节点"
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">挑一台…</option>
              {others.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
            <button className="engpop__btn" type="button" disabled={busy || !target} onClick={() => assign(target)}>
              搬过去
            </button>
          </div>
        </div>
      )}

      {/* 「这一下会动到已有东西」的账单(H4j + B5)。main 此刻**一个字节都没改** —— 按了下面那颗才真的动。
          两笔账各一块,刻意分开:项目文件在 `dir` 下面(搬不搬由这颗按钮决定),会话记录在
          `~/.claude/projects/<slug(cwd)>` 下面(跨机器一律留在原节点,§5.5)。一笔搬得动不代表
          另一笔搬得动,混成一段的下场是人以为点一颗按钮两样都跟过去了。 */}
      {ask && (
        <div className="engpop__sec" data-migrate-ask="">
          <span className="engpop__label">切到「{ask.info.toEngine}」之前,先看两笔账</span>
          <span className="engpop__hint">
            工作目录会从 <code>{ask.info.from}</code> 换成 <code>{ask.info.to}</code>。
          </span>

          {/* ── 第一笔:项目文件 ─────────────────────────────────────────────── */}
          {ask.info.tree && (
            <div className="engpop__bill" data-tree-bill="">
              <b>
                ① 项目文件:{ask.info.tree.files} 个({mb(ask.info.tree.bytes)})
                {ask.info.tree.truncated ? ' 以上' : ''}
              </b>
              <span className="engpop__hint">
                {ask.info.tree.direction === 'in'
                  ? '从这台 Mac 打包送进那台节点(tar over ssh,中间不落盘)。'
                  : ask.info.tree.direction === 'out'
                    ? '从那台节点打包取回这台 Mac(tar over ssh,中间不落盘)。'
                    : '都在本机,同卷的话直接改名(不碰文件内容)。'}
                {ask.info.tree.links > 0 ? ` 其中 ${ask.info.tree.links} 个符号链接原样带过去,不跟随。` : ''}
              </span>
              {ask.info.tree.exFiles > 0 && (
                <span className="engpop__hint">
                  不搬:{ask.info.tree.exDirs.join('、')} —— 一共 {ask.info.tree.exFiles} 个文件(
                  {mb(ask.info.tree.exBytes)}),那些是「重装就有」的东西。
                </span>
              )}
              <span className="engpop__hint">
                生效的排除规则:<code>{ask.info.tree.exclude.join(' ')}</code> —— <b>.git 不在里面</b>
                (历史一定跟着走)。
              </span>
              {ask.info.tree.blocked && (
                <span className="engpop__hint">
                  ⚠️ 这次<b>搬不了</b>:{ask.info.tree.blocked}
                </span>
              )}
              {ask.info.tree.bindOnlyBreaks && (
                <span className="engpop__hint">⚠️ {ask.info.tree.bindOnlyBreaks}</span>
              )}
              {ask.info.tree.direction !== 'local' && !ask.info.tree.blocked && (
                <span className="engpop__hint">
                  跨机器搬是<b>复制</b>:搬完源目录还在,删不删由你(下面会给一颗按钮)。
                </span>
              )}
            </div>
          )}

          {/* ── 第二笔:会话历史 ─────────────────────────────────────────────── */}
          {ask.info.sessions > 0 && (
            <div className="engpop__bill" data-session-bill="">
              <b>
                ② 会话历史:{ask.info.sessions} 条({ask.info.files} 个文件
                {ask.info.hasMemory ? ',含 memory/ 长期记忆' : ''})
              </b>
              {ask.info.crossMachine ? (
                <span className="engpop__hint">
                  <b>留在原节点上,不搬也不删</b>(换的是机器)。远程项目的历史是去那台机器上读的,把这边的
                  记录搬到一个没人指向的新名字下只会让它彻底看不见 —— 留着,切回来还能看到。代价是:切过去
                  之后这个项目的历史侧栏是那台机器上的(很可能是空的)。
                </span>
              ) : !ask.info.sameRuntime ? (
                <span className="engpop__hint">
                  ⚠️ <b>{ask.info.fromEngine}</b> 和 <b>{ask.info.toEngine}</b> <b>不是同一种引擎</b>,会话记录的
                  格式不通用 —— 这些<b>搬不了,会留在原处</b>。切回来还能看到它们。
                </span>
              ) : (
                <span className="engpop__hint">
                  会话记录是<b>按工作目录分开存</b>的,所以这 {ask.info.files} 个文件会挪到新目录名下,并把记录里
                  的旧路径<b>批量改成</b>新路径 —— 不改的话那些会话指着一条不存在的路径。<b>这一步不可逆</b>
                  (改写的是记录本身),目标已有同名文件的一律不覆盖。
                </span>
              )}
            </div>
          )}

          <div className="engpop__row">
            {/* 能搬就给「搬过去」;搬不了**不画成灰色让人猜**,这颗按钮直接不出现(TreeMoveAsk.blocked)。 */}
            {ask.info.tree && !ask.info.tree.blocked && (
              <button
                className="engpop__btn"
                type="button"
                disabled={busy}
                onClick={() =>
                  assign(ask.target, { confirm: true, moveFiles: true, ...(ask.localDest ? { localDest: ask.localDest } : {}) })
                }
              >
                搬过去({ask.info.tree.files} 个文件)
              </button>
            )}
            {/* 「只换绑定」在 bindOnlyBreaks 时不给:那条路会让项目指着一个空目录,点了必坏。 */}
            {!ask.info.tree?.bindOnlyBreaks && (
              <button
                className="engpop__btn"
                type="button"
                disabled={busy}
                onClick={() => assign(ask.target, { confirm: true, ...(ask.localDest ? { localDest: ask.localDest } : {}) })}
              >
                {ask.info.tree ? '只换绑定,文件我自己弄' : '就这样切'}
              </button>
            )}
            <button className="engpop__btn" type="button" disabled={busy} onClick={() => setAsk(null)}>
              算了,别切
            </button>
          </div>
        </div>
      )}

      {/* 「搬回本机,可我不知道放哪」——main 只给理由 + 一位标志,落点由人挑(§5.2:绝不猜一个)。 */}
      {needDest && (
        <div className="engpop__sec" data-need-dest="">
          <button className="engpop__btn" type="button" disabled={busy} onClick={() => pickDest(needDest.target)}>
            挑一个本机目录当落点…
          </button>
        </div>
      )}

      {/* 搬完之后**源目录还在**(tree-migrate.ts 的纪律:跨机器搬是复制,默认不删)。这颗按钮是
          唯一会删东西的地方,所以:完整路径原样写出来 + 二次确认;本机那份走废纸篓(Finder 里
          还能找回来),远端那份是真删。 */}
      {left && (
        <div className="engpop__sec engpop__sec--bad" data-source-left="">
          <span className="engpop__label">源目录还在,要删吗</span>
          <div className="engpop__path">
            <code>{left}</code>
            <CopyButton getText={() => left} className="engpop__copy" />
          </div>
          <span className="engpop__hint">
            文件已经在新位置了,这里是<b>搬之前那一份</b>。本机的会进废纸篓(Finder 里还能捞回来),
            那台节点上的是<b>真删,没有撤销</b>。不删也完全没问题 —— 它只是占地方。
          </span>
          {armed ? (
            <div className="engpop__row">
              <button
                className="engpop__btn"
                type="button"
                disabled={busy}
                onClick={() => {
                  setBusy(true)
                  void window.api.harness
                    .deleteMovedSource(projectId)
                    .then((r) => {
                      setMsg(r.ok ? `已删掉 ${left}。` : `没删成:${r.error ?? '不知道为什么'}`)
                      if (r.ok) setLeft(null)
                      setArmed(false)
                    })
                    .finally(() => setBusy(false))
                }}
              >
                确认删除 {left}
              </button>
              <button className="engpop__btn" type="button" disabled={busy} onClick={() => setArmed(false)}>
                算了
              </button>
            </div>
          ) : (
            <button className="engpop__btn" type="button" disabled={busy} onClick={() => setArmed(true)}>
              删掉源目录
            </button>
          )}
        </div>
      )}

      {/* ── 搬完的收尾之二:文件**里面**写死的旧路径(B5b / §5.3)──────────────────
          搬树只保证文件到了新地方,它管不了 README 里那句 `cd /Users/me/code/proj`、
          `.claude/settings.local.json` 里的钩子命令、`.vscode/launch.json` 里的 cwd —— 那些
          还指着老位置,而且**不报错**:钩子静默不跑、调试配置打开一个空目录。

          为什么是搬完之后的独立一步、不是确认前那份账单里的一段(§8 拍板 H):
           ① 要改的是**搬过去那一份**文件。搬之前扫源端,遇上排除规则挑掉文件或中途失败,
              清单就是错的;
           ② 确认前那份账单已经很密(文件数/体积/排除/会话/blocked),再塞进"K 处命中 + 逐文件
              勾选"会淹掉「要不要搬」这个最该看清的决定;
           ③ 只换绑定的时候根本没有可改写的对象 —— post-move 天然不空转。 */}
      {didMove && (
        <div className="engpop__sec" data-path-refs="">
          <span className="engpop__label">文件里写死的旧路径</span>
          {!scan ? (
            <>
              <span className="engpop__hint">
                文件是搬过去了,可文件<b>内容里</b>写着的旧绝对路径不会跟着变(README 里的 <code>cd</code>、
                钩子命令、编辑器配置)。扫一遍要把项目里的文件读一遍,所以<b>由你按</b>,不自动做。
              </span>
              <button className="engpop__btn" type="button" disabled={busy} onClick={runScan}>
                扫一遍旧路径
              </button>
            </>
          ) : (
            <>
              <span className="engpop__hint">
                把 <code>{scan.from}</code> 换成 <code>{scan.to}</code>。
              </span>
              {/* 扫描出错**必须说出口**:一个空清单和"根本没扫成"长得一模一样,那是最坏的沉默。 */}
              {scan.error && <span className="engpop__hint">⚠️ 这次没扫完:{scan.error}</span>}
              {!scan.error && scan.files.length === 0 && (
                <span className="engpop__hint">没有文件写死这条旧路径 —— 这一步不用做。</span>
              )}
              {scan.truncated && (
                <span className="engpop__hint">
                  ⚠️ 命中的文件太多,这里<b>只列了一部分</b>。改完再扫一遍能看到剩下的。
                </span>
              )}
              {scan.files.length > 0 && (
                <ul className="engpop__refs">
                  {scan.files.map((f) => (
                    <li key={f.path} className="engpop__ref">
                      <label className="engpop__ref-head">
                        {/* `manual`(源码)**不给勾**,而不是勾上再在 main 那边拦:一条路径在源码里
                            可能是字符串拼接、可能在注释里,批量替换改坏了不一定当场报错。main 那边
                            也照样再拦一次 —— 只长在界面上的闸不算闸。 */}
                        <input
                          type="checkbox"
                          checked={picked.has(f.path)}
                          disabled={busy || f.cls === 'manual'}
                          onChange={(e) => {
                            // ⚠️ `checked` 必须在这一行**先取出来**:setPicked 的那个更新函数是
                            //    延后到渲染时才跑的,那时 React 已经把 `currentTarget` 清成
                            //    null(读它当场抛 TypeError,整个浮层白掉)。
                            const on = e.currentTarget.checked
                            setPicked((prev) => {
                              const next = new Set(prev)
                              if (on) next.add(f.path)
                              else next.delete(f.path)
                              return next
                            })
                          }}
                        />
                        <code>{f.path}</code>
                        <span className="engpop__ref-n">{f.hits} 处</span>
                        {f.cls === 'manual' && <span className="engpop__ref-n">源码,自己改</span>}
                      </label>
                      {/* 证据行:勾之前得看得见"到底改的是哪一句"。 */}
                      {f.lines.map((l) => (
                        <code key={l.line} className="engpop__ref-line">
                          {l.line}: {l.text}
                        </code>
                      ))}
                    </li>
                  ))}
                </ul>
              )}
              <div className="engpop__row">
                {scan.files.length > 0 && (
                  <button className="engpop__btn" type="button" disabled={busy || picked.size === 0} onClick={runRewrite}>
                    改这 {picked.size} 个文件
                  </button>
                )}
                <button className="engpop__btn" type="button" disabled={busy} onClick={runScan}>
                  再扫一遍
                </button>
              </div>
              {/* 结果**逐文件**摆:一句"改完了"盖不住其中三个是"扫完之后又被改过、没敢覆盖"。 */}
              {rewrote && (
                <div className="engpop__bill" data-rewrite-done="">
                  {rewrote.map((d) => (
                    <span className="engpop__hint" key={d.path}>
                      {d.ok
                        ? d.replaced > 0
                          ? `✓ ${d.path} —— 改了 ${d.replaced} 处`
                          : `${d.path} —— 已经没有旧路径了,没动`
                        : `⚠️ ${d.path} —— ${d.reason ?? '没改成'}`}
                    </span>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── ④ 坏绑定的修法 ─────────────────────────────────────────────────────
          它属于**项目**(不是节点绑定本身),所以从设置页搬到了这儿。 */}
      {badBinding && (
        <div className="engpop__sec engpop__sec--bad" data-bad-binding="">
          <span className="engpop__label">⚠️ 这是一条坏绑定</span>
          <span className="engpop__hint">
            项目绑在远程节点上,可上面那个工作目录是<b>本机路径</b> —— 那台机器上没有它,发问会得到一句
            「会话 cwd 越出沙箱根」。按下面这颗重新绑一次,Selena 会把目录一起搬进它的沙箱,或者当场告诉你
            为什么搬不了。
          </span>
          <button className="engpop__btn" type="button" disabled={busy} onClick={() => assign(harnessId)}>
            重新绑到这台节点(修目录)
          </button>
        </div>
      )}

      {msg && <span className="engpop__msg">{msg}</span>}
    </AnchoredPopover>
  )
}

/**
 * 连接状态灯(远程节点才有)。
 *
 * 三态,而且**灰灯说的是「还没连上」不是「连不上」**:默认那一次 probe 只读缓存(见文件头),
 * 它答不了"连不连得上"。要知道就得真试一次 —— 那是「连一下试试」那颗按钮的事,可能十几秒。
 */
function ConnLight({
  probe,
  name,
  harnessId,
  onProbe
}: {
  probe: HarnessProbe | null
  name: string
  harnessId: string
  onProbe: (p: HarnessProbe) => void
}): React.JSX.Element {
  const [trying, setTrying] = useState(false)
  const state = trying ? 'try' : !probe ? 'unknown' : probe.live ? 'live' : 'idle'
  const text = trying ? '正在连…' : !probe ? '状态未知' : probe.live ? '连着' : '还没连上'
  return (
    <span className="engpop__conn" data-state={state}>
      <span className={`engpop__dot engpop__dot--${state}`} aria-hidden="true" />
      <span className="engpop__conn-text">{text}</span>
      {!trying && !probe?.live && (
        <button
          className="engpop__link"
          type="button"
          title={`真去连一次 ${name} —— 首次可能要十几秒(推 bundle、起隧道、等节点报到)`}
          onClick={() => {
            setTrying(true)
            void window.api.harness
              .probe(harnessId, true)
              .then(onProbe)
              .catch(() => {})
              .finally(() => setTrying(false))
          }}
        >
          连一下试试
        </button>
      )}
      {probe?.reason && <span className="engpop__hint">{probe.reason}</span>}
    </span>
  )
}
