// Harness IPC — 控制面把「有哪些执行面、每台支持哪些控制能力、这个项目绑哪台」这三件事
// 交给 renderer。renderer 永远只拿 `id` 和纯值(Harness / HarnessCaps),driver 实例留在 main。
//
// §5.1 #3:UI 从第一天就按 capabilities() 降级 —— 这三个口子就是那份能力的**唯一来源**。
// §8:项目⇄harness 绑定的写入口(set-for-project)也在这里,权威落在 projects.json(main 独占)。

import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { forgetEngineCommands } from './commands-cache'
import {
  capsForHarness,
  clearRemoteDownCooldown,
  forgetHarnessRuntime,
  getHarness,
  listHarnesses,
  listRemoteDir,
  liveRemoteCwdRoot,
  moveRemoteTree,
  remoteCwdRoot,
  remoteRuntimeProblem,
  removeRemoteTree,
  remoteTreeStat,
  restartVm
} from './harness/registry'
import { movedPathsFor, takeMovedSource } from './tree-migrate'
import { addRemoteProject, listProjects, setProjectHarness } from './projects'
import { rewriteIoFor } from './fs-ipc'
import { applyPathRewrites, scanPathRefs } from './path-rewrite'
import type { PathRefScan, PathRewriteDone } from '../shared/api/harness'
import { LOCAL_CLAUDE_HARNESS_ID, vmKeyOf, type HarnessCaps, type HarnessPatch } from '../shared/harness'
import {
  createHarness,
  deleteHarness,
  harnessRecord,
  harnessesOnVm,
  isRemoteHarness,
  listHarnessRecords,
  updateHarness
} from './harness-store'
import { listSlotBindings } from './slot-bindings'
import { listAccounts } from './account-store'
import { slotPick } from '../shared/engine-binding'
import { MODEL_SLOT_META } from '../shared/model-config'
import {
  cancelAuth,
  checkAuthStatus,
  coerceVmSpec,
  deployBlocked,
  deployNode,
  prepareRuntime,
  probeTooling,
  startAuth,
  startVm,
  submitAuthCode,
  vmWasAlreadyRunning
} from './harness/colima-provision'
import type {
  DeleteMovedSourceResult,
  HarnessBindOutcome,
  HarnessDirOutcome,
  HarnessMutateOutcome,
  HarnessProbe,
  ProvisionResult,
  ProvisionStep
} from '../shared/api/harness'
import type { Harness } from '../shared/harness'
import type { WebContents } from 'electron'
import { CH } from '../shared/api/channels'
import type { EngineDetect, EngineInstall, EngineLogin, EngineLoginRun } from '../shared/engine-detect'
import { ENGINES, isHarnessRuntime } from '../shared/engines'
import { openCoreTerminal } from './core-terminal'
import { runEngineLogin } from './engine-login'
import { ENGINE_MAIN } from './harness/engines'
import { remoteEngineInstall, remoteEngineLogin, remoteEngineStatus } from './harness/remote-engine'
import {
  checkNodeVersion,
  checkUpstream,
  pollSdkInstall,
  startSdkInstall
} from './harness/version-check'
import type {
  NodeVersionReport,
  SdkInstallAnswer,
  UpstreamReport
} from '../shared/harness-version'

/** 一台 harness 不存在(既不在注册表、又不是内建 'local')时,能力矩阵回落到本机 Claude。
 *  安全网:失效/未实现的绑定绝不能让设置页崩,也不该凭空冒出它其实给不了的能力。 */
function safeCaps(id: string): HarnessCaps {
  try {
    return capsForHarness(id)
  } catch {
    return capsForHarness(LOCAL_CLAUDE_HARNESS_ID)
  }
}

export function registerHarnessHandlers(): void {
  // 有哪些执行面(给项目绑定选择器、手机目标选择、设置页清单用)。目前只有内建那台。
  ipcMain.handle(CH.harness.list, () => listHarnesses())

  // 某台 harness 的控制能力矩阵。UI 据此决定显不显示某个按钮/面板(§5.1 #3)。
  // 缺省(renderer 不传 id)= 内建本机 Claude,和抽象之前逐字节等价。
  ipcMain.handle(CH.harness.caps, (_event, id: unknown) =>
    safeCaps(typeof id === 'string' && id ? id : LOCAL_CLAUDE_HARNESS_ID)
  )

  // 把一个项目绑到一台 harness。写权威在 projects.json。
  //  · harnessId 必须是已知记录('local' 恒合法,它是安全网);未知 id 直接拒 ——
  //    绝不让项目绑到一台根本不存在的执行面上。
  //  · 未知 projectId 由 setProjectHarness 判。
  //
  // ★ 为什么这条是 **async**:绑到远程引擎时,项目的工作目录必须跟着落进那台引擎的沙箱根
  //   (节点侧 `sandboxDriver` 是硬闸,越界的 cwd 一律拒;见 setProjectHarness 的大段注释)。
  //   而那个根**只有节点自己知道** —— 所以得先把它叫起来、问出根,再决定往哪搬。
  //   问不出来就**拒绝改绑定**:留下一条注定被拒的绑定,换来的是「切引擎看着成功了,可这个项目
  //   一句话都发不出去」,比让人过一会儿重切一次糟得多(H4h 现场踩的就是这个)。
  //
  // ★★ `confirmMigration` 是**人点过头**的那一位(H4j)。目录一搬,这个项目已有的会话就落在一个
  //   没人指向的仓库目录里 —— 所以有东西可搬时,第一次调用什么都不改、只回一份 `needsConfirm`
  //   账单。这一位只能由 renderer 在显示完账单、人按了确认之后带上来;**默认 false** ⇒ 忘了传
  //   的后果是"多问一次",而不是"悄悄改写了一堆记录"(两种失败模式里选那个看得见的)。
  //
  // ★★★ `moveFiles` 同一条纪律(B5):默认 false ⇒ 忘了传只是「只换绑定」,而不是悄悄搬一棵 20GB
  //   的树。搬运那两条能力(数远程的树 / tar over ssh)由这里从 registry 取好再递进去 ——
  //   `projects.ts` 不许 import registry(会把 driver + SDK 链拉进那个底层模块,见它的文件头)。
  ipcMain.handle(
    CH.harness.setForProject,
    async (
      _event,
      projectId: unknown,
      harnessId: unknown,
      confirmMigration: unknown,
      opts: unknown
    ): Promise<HarnessBindOutcome> => {
      if (typeof projectId !== 'string' || !projectId) return { projects: null, reason: '没说是哪个项目。' }
      if (typeof harnessId !== 'string' || !harnessId) return { projects: null, reason: '没说切到哪台节点。' }
      const known = harnessId === LOCAL_CLAUDE_HARNESS_ID || !!getHarness(harnessId)
      if (!known) return { projects: null, reason: `没有「${harnessId}」这台节点。` }
      // 只有目标是远程时才去叫节点 —— 切回本机不该顺手起一条 SSH 隧道。
      const remote = isRemoteHarness(harnessId)
      // 先问那台机器跑不跑得了这条记录的引擎(节点是旧的、机器起不来),跑不了就原话报、什么都不改 ——
      // 不问的话绑得上,到发第一句话才发现用不了。
      const problem = remote ? await remoteRuntimeProblem(harnessId) : null
      if (problem) return { projects: null, reason: problem }
      const root = remote ? await remoteCwdRoot(harnessId) : null
      const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
      return setProjectHarness(projectId, harnessId, root, {
        confirmMigration: confirmMigration === true,
        moveFiles: o['moveFiles'] === true,
        ...(Array.isArray(o['exclude']) ? { exclude: o['exclude'] as string[] } : {}),
        // 判空用 `.trim()` 而不是真值:`'   '` 是真值,但拿它当"搬到哪"会在本机造出一个名字是
        // 空格的目录。**传下去的仍是原串**(不 trim)—— POSIX 路径里的尾空格是合法的,这层只负责
        // 把"整条都是空白"这种明显的垃圾当成没给,不负责替用户改路径。
        ...(typeof o['localDest'] === 'string' && o['localDest'].trim() ? { localDest: o['localDest'] } : {}),
        deps: { statRemote: remoteTreeStat, moveRemote: moveRemoteTree }
      })
    }
  )

  // 挑一个本机父目录。原本只为「把远程项目搬回本机」当落点开的,**刻意不复用
  // `project:open-folder`**(那条会顺手登记一个新项目,在列表里留下一个指向空目录的僵尸项)——
  // 这条只回一个路径。现在还给新建项目卡、设置里的默认存放目录复用,`title` 就是让对话框的措辞
  // 对上各自的场景;不传就还是搬迁那句老词,原调用点(project-engine.tsx)一个字不用改。
  ipcMain.handle(CH.harness.pickLocalParent, async (event, title: unknown): Promise<string | null> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const dialogTitle = typeof title === 'string' && title ? title : '选一个目录,把项目搬到它下面'
    const r = await (win
      ? dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: dialogTitle })
      : dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] }))
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
  })

  // 删掉上一次搬迁留下的源目录。
  //  ★ 渲染层**给不了路径** —— 只能说「删掉这个项目那次搬迁的源」,路径由 main 从自己那份
  //    「刚搬完」的记忆里取(tree-migrate.ts 的 movedSources)。一条能收任意路径的删除 IPC
  //    等于把 `rm -rf` 的参数交给渲染进程,那是这个仓库里最不该开的口子。
  //  ★ `take`(取出即忘)而不是 `peek`:删成功或失败都不该再留着那颗按钮指向同一个路径 ——
  //    失败时人该去看看那边到底怎么了,而不是连点三次。
  ipcMain.handle(CH.harness.deleteMovedSource, async (_event, projectId: unknown): Promise<DeleteMovedSourceResult> => {
    if (typeof projectId !== 'string' || !projectId) return { ok: false, error: '没说是哪个项目。' }
    const src = takeMovedSource(projectId)
    if (!src) return { ok: false, error: '没有待删的源目录(可能已经删过了,或者 Selena 重启过)。' }
    if (src.harnessId) return await removeRemoteTree(src.harnessId, src.path)
    // 本机那份走 Electron 的**回收站**,不是 rm -rf:这条按钮之后没有撤销,而 Finder 里有。
    try {
      await shell.trashItem(src.path)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: `移到废纸篓失败:${(e as Error).message}(路径:${src.path})` }
    }
  })

  // ── B5b:项目文件里写死的旧绝对路径 ────────────────────────────────────────────
  //
  // 两条都遵守 `delete-moved-source` 的同一条纪律:**渲染层给不了 from/to**。它只能说「扫一下
  // 这个项目」/「改这几个文件」,换的是哪条路径由 main 从自己那份「刚搬完」的记忆里取
  // (`tree-migrate.ts` 的 movedPaths)。一条能收任意 from/to 的改写 IPC 等于开了个"把这个项目
  // 里所有 X 换成 Y"的通用接口,那比它要解决的问题危险得多。
  //
  // `movedPathsFor`(peek,不是 take):扫完可以反悔、可以只改一半再改另一半、改完还能再扫一遍
  // 核对。和那颗删除按钮不一样 —— 那个按完就该忘,因为它没有第二次。

  ipcMain.handle(CH.harness.scanPathRefs, async (_event, projectId: unknown): Promise<PathRefScan | null> => {
    if (typeof projectId !== 'string' || !projectId) return null
    const paths = movedPathsFor(projectId)
    if (!paths) return null
    const io = rewriteIoFor(projectId)
    // 项目认不出来(被删了 / dir 在这台机器上 realpath 不了)—— 回 null 让界面整块不出现,
    // 而不是一个 0 命中的空结果(那会被读成"扫过了,干净的")。
    if (!io) return null
    return await scanPathRefs(io, paths.from, paths.to)
  })

  ipcMain.handle(
    CH.harness.rewritePathRefs,
    async (_event, projectId: unknown, files: unknown): Promise<PathRewriteDone[]> => {
      if (typeof projectId !== 'string' || !projectId) return []
      // 只认字符串数组,而且**逐项挑**而不是整条判废:界面传来的清单里混进一个非字符串是纯坏
      // 数据,但为它把整批改写取消掉,对已经勾了十个文件的人来说是更坏的结果。
      const list = Array.isArray(files) ? files.filter((f): f is string => typeof f === 'string' && !!f) : []
      if (!list.length) return []
      const paths = movedPathsFor(projectId)
      if (!paths) return list.map((p) => ({ path: p, ok: false, replaced: 0, reason: '不知道这个项目是从哪搬来的。' }))
      const io = rewriteIoFor(projectId)
      if (!io) return list.map((p) => ({ path: p, ok: false, replaced: 0, reason: '这个项目的文件现在够不着。' }))
      return await applyPathRewrites(io, paths.from, paths.to, list)
    }
  )

  // 登记一个**在执行节点上**的项目(§8:远程项目的 dir 是 VM 里的路径,宿主上不存在)。
  //  · 为什么要单开一条而不复用 project:open —— 那条走系统文件选择器 + realpath,**要求目录在 mac
  //    上存在**,而这里的路径恰恰只在 VM 里有。三条既有注册路径无一可用,详见 addRemoteProject。
  //  · 校验(拒 → null):路径非空且绝对、harness 是**已知的远程**记录。本机 harness 走这条 = 登记
  //    一个宿主上不存在的本机项目,是纯坏数据,由 addRemoteProject 一并拒掉。
  //  · 返回新的项目列表(不是单个项目)—— renderer 拿到就能直接刷标签条/选择器,少一次往返。
  ipcMain.handle(CH.harness.addRemoteProject, (_event, dir: unknown, harnessId: unknown, name: unknown) => {
    if (typeof dir !== 'string' || typeof harnessId !== 'string') return null
    if (!isRemoteHarness(harnessId) || !getHarness(harnessId)) return null
    const created = addRemoteProject(dir, harnessId, typeof name === 'string' ? name : undefined)
    return created ? listProjects() : null
  })

  // 列一台远程引擎上的目录(H4i:挑项目根)。**失败一律带原因** —— 空目录树和「问不出来」
  // 在屏幕上长得一样,而误读的代价是人手输一个路径去撞沙箱闸(见 HarnessDirOutcome)。
  //  · 本机引擎走这条 = 拿远程通道去列本机目录:直接拒,本机有系统文件选择器(project:open-folder)。
  //  · `dir` 只做形状校验(绝对路径);**是否在沙箱根内由节点自己判**,不在这儿抄一份规矩
  //    (抄了就会漂:根是远端 shell 展开的,mac 侧的副本随时可能是旧的)。
  ipcMain.handle(
    CH.harness.listDir,
    async (_event, harnessId: unknown, dir: unknown): Promise<HarnessDirOutcome> => {
      if (typeof harnessId !== 'string' || !harnessId) return { listing: null, reason: '没说是哪台节点。' }
      if (!isRemoteHarness(harnessId) || !getHarness(harnessId)) {
        return { listing: null, reason: `「${harnessId}」不是一台远程节点 —— 本机目录用「打开文件夹…」挑。` }
      }
      if (dir !== undefined && (typeof dir !== 'string' || !dir.startsWith('/'))) {
        return { listing: null, reason: '目录得是那台机器上的绝对路径(以 / 开头)。' }
      }
      const listing = await listRemoteDir(harnessId, dir)
      if (!listing) {
        return {
          listing: null,
          reason: dir
            ? `问不出「${dir}」下面有什么 —— 它可能不在那台机器上、或者不在它的沙箱根里面。`
            : '问不出那台节点上有哪些目录 —— 它没起来(看看 colima 在不在跑)。'
        }
      }
      return { listing }
    }
  )

  // 「这台引擎现在够得着吗」—— 工具条最左那颗连接灯(§6.2)。**默认只读缓存,零副作用**:
  // 一颗看状态的灯顺手把一台 VM 叫起来,是最坏的那种副作用(人只是把浮层点开了)。
  // `connect === true` 才真去连一次 —— 那一位只由人按下「连一下试试」时带上来,可能十几秒。
  //
  // 为什么不复用 `caps`:那是 driver 的**静态声明**(它能干什么),和"此刻连不连得上"是两回事;
  // 一台停着的 VM 的 caps 照样答得出来,而那正是「点了转圈」的来源。
  ipcMain.handle(CH.harness.probe, async (_event, id: unknown, connect: unknown): Promise<HarnessProbe> => {
    if (typeof id !== 'string' || !id) return { local: false, live: false, cwdRoot: null, reason: '没说是哪台节点。' }
    const h = getHarness(id)
    // 未知 id:按本机报(和 safeCaps / 项目绑定的兜底同一条口径 —— 未知一律落回本机,
    // 而本机永远是活的)。真正的坏绑定由「在哪」那一块自己说,不靠这颗灯报错。
    if (!h || h.location === 'local') return { local: true, live: true, cwdRoot: null }
    if (connect !== true) {
      const cached = liveRemoteCwdRoot(id)
      return { local: false, live: cached !== null, cwdRoot: cached }
    }
    // 人按下了「连一下试试」⇒ 先把「刚刚起不来」那条冷却清掉(colima-node 的 `downUntil`)。
    // 不清的话这次点击会秒回上一次的错误,读作「点了没反应」—— 冷却是给背景路径省 12 秒的,
    // 不该替人做决定。
    clearRemoteDownCooldown(id)
    const root = await remoteCwdRoot(id)
    if (root) return { local: false, live: true, cwdRoot: root }
    return {
      local: false,
      live: false,
      cwdRoot: null,
      reason: `连不上「${h.name}」—— 看看它的 VM 在不在跑(colima list),以及本地端口有没有被别的节点占掉。`
    }
  })

  // 本机外部引擎 CLI 的检测(多引擎 R3)。只认描述表里的 runtime;没有 detect 的回 null。
  ipcMain.handle(CH.harness.detectEngine, async (_e, runtime: unknown): Promise<EngineDetect | null> => {
    if (!isHarnessRuntime(runtime)) return null
    const detect = ENGINE_MAIN[runtime].detect
    if (!detect) return null
    try {
      return await detect()
    } catch (err) {
      return { state: 'broken', path: '', error: err instanceof Error ? err.message : String(err) }
    }
  })

  // 由 Selena 装的引擎(Cursor 的 SDK)。装什么、装哪儿都写死在主进程,渲染层只说是哪个引擎。
  const installOf = (runtime: unknown): (typeof ENGINE_MAIN)[keyof typeof ENGINE_MAIN]['install'] => (isHarnessRuntime(runtime) ? ENGINE_MAIN[runtime].install : undefined)
  ipcMain.handle(CH.harness.engineInstall, (_e, runtime: unknown): EngineInstall | null => installOf(runtime)?.start() ?? null)
  ipcMain.handle(CH.harness.engineInstallState, (_e, runtime: unknown): EngineInstall | null => installOf(runtime)?.state() ?? null)

  // 引擎 CLI 自己的登录(§4.7)。命令在主进程拼,渲染层只说「给哪个引擎登」。
  ipcMain.handle(CH.harness.engineLogin, async (_e, runtime: unknown): Promise<EngineLogin | null> => {
    const login = isHarnessRuntime(runtime) ? ENGINE_MAIN[runtime].login : undefined
    return login ? login.status() : null
  })
  ipcMain.handle(CH.harness.engineLoginRun, async (_e, runtime: unknown): Promise<EngineLoginRun | null> => {
    const login = isHarnessRuntime(runtime) ? ENGINE_MAIN[runtime].login : undefined
    return login ? runEngineLogin(login, ENGINES[runtime as keyof typeof ENGINES].label, openCoreTerminal) : null
  })
  // 同样三件事,在执行节点上:按记录 id 问那台机器(harness/remote-engine.ts)。
  ipcMain.handle(CH.harness.nodeEngine, (_e, id: unknown, ifLive: unknown) => remoteEngineStatus(asId(id), ifLive === true))
  ipcMain.handle(CH.harness.nodeEngineInstall, (_e, id: unknown) => remoteEngineInstall(asId(id)))
  ipcMain.handle(CH.harness.nodeEngineLogin, (_e, id: unknown) => remoteEngineLogin(asId(id), openCoreTerminal))

  // ── 版本检测两格 + 一键升级 ──────────────────────────────────────────────────
  //
  // 四条全部只收 `harnessId`(升级那条多一个版本号),判据和闸都在底下那一层 ——
  // 这里只做「id 是不是一个字符串」这种最表层的事。
  //
  // ⚠️ 失败**不抛**:这四条的失败全是"说给人听"的东西(连不上、节点旧了、npm 报错),
  //    抛给渲染层就变成一个 Error 对象,那句话在路上就丢了。见 version-check.ts 文件头。

  // ★ `ifLive` 只认**严格的 true**。写成 `!!ifLive` 也一样,但这里要说清楚的是另一半:
  //   缺席(渲染层没传)= `false` = **可以把引擎叫起来**,而那是分钟级的 `colima start`。
  //   所以这一位的默认值是"贵的那一档",传不传得由调用点想清楚 —— 自动那趟传 true,
  //   人按按钮那趟不传。
  ipcMain.handle(
    CH.harness.versionCheck,
    async (_e, id: unknown, ifLive: unknown): Promise<NodeVersionReport> => {
      const harnessId = asId(id)
      return await checkNodeVersion(harnessId, { ifLive: ifLive === true })
    }
  )

  ipcMain.handle(
    CH.harness.versionUpstream,
    async (_e, id: unknown, nodeSdk: unknown, ifLive: unknown): Promise<UpstreamReport> => {
      const harnessId = asId(id)
      // `nodeSdk` 读不出来时渲染层传的就是 `null` —— 那是个真实状态(第一格也没问出来),
      // 底下的判据会把它变成 unknown。这里不替它补一个数。
      return await checkUpstream(harnessId, typeof nodeSdk === 'string' ? nodeSdk : null, {
        ifLive: ifLive === true
      })
    }
  )

  ipcMain.handle(
    CH.harness.versionInstall,
    async (_e, id: unknown, version: unknown): Promise<SdkInstallAnswer> => {
      const harnessId = asId(id)
      // 非字符串直接交给底下那道 `isExactVersion` 拒 —— 别在这儿 String() 转一道,
      // 那会把 `undefined` 变成 `"undefined"`,报错信息就从"没传版本号"变成了"版本号格式不对"。
      return await startSdkInstall(harnessId, version as string)
    }
  )

  ipcMain.handle(CH.harness.versionInstallStatus, async (_e, id: unknown): Promise<SdkInstallAnswer> => {
    const harnessId = asId(id)
    return await pollSdkInstall(harnessId)
  })

  registerHarnessMutators()
  registerProvisionHandlers()
}

// ── 增 / 改 / 删一台引擎(§3:设置页真的能操作这张表了)───────────────────────────
//
// 不变式的大头在 store 里(id 唯一、builtin 不可删、isDefault 至多一条、本地端口不撞)——
// 那里才拦得住每一条写路径。这一层只管三件 store **做不到**的事:
//  ① 入参是 IPC 来的,形状要先摘干净(store 收的是类型化的 patch,不是 unknown);
//  ② 「还有项目绑在这台引擎上」那道闸(§3.1)——store 要查它就得 import `projects.ts`,而
//     `projects.ts` 已经 import store,成环。这一层两个 store 都看得见,闸只能在这儿;
//  ③ 写完**让旧状态失效**(不做的话「界面显示 8791、活在 8790 上跑」,而且不报错)。分两种:
//     只动了这一条记录 → `forgetHarnessRuntime`;动了整台机器共用的隧道 → `restartVm`,
//     后者会断掉那台机器上所有引擎的会话,所以改个名字、设个默认不许走到它。

/** 回包统一在这儿组:`harnesses` 成功失败都带**当下真实的表**(见 HarnessMutateOutcome)。 */
function mutated(extra?: { error?: string; blockedBy?: Array<{ id: string; name: string }> }): HarnessMutateOutcome {
  const out: HarnessMutateOutcome = { ok: !extra?.error, harnesses: listHarnesses() }
  if (extra?.error) out.error = extra.error
  if (extra?.blockedBy) out.blockedBy = extra.blockedBy
  return out
}

/**
 * renderer 送来的 patch 摘成类型化的 `HarnessPatch`。
 *
 * 为什么不直接把 raw 丢给 `updateHarness`:那边收的是**已经是 HarnessPatch** 的东西,
 * 它对 `isDefault` 只做真值判断(`if (patch.isDefault)`)。一个字符串 `'false'` 是真值 ——
 * 于是「取消默认」会变成「设为默认」。摘在这一层,store 那边就能继续假定入参是类型化的。
 *
 * `null` 与缺席的区别原样保留(缺席=不动,null=清掉),这是 `HarnessPatch` 的语义。
 */
function pickPatch(raw: unknown): HarnessPatch {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const patch: HarnessPatch = {}
  if (typeof o['name'] === 'string') patch.name = o['name']
  if (typeof o['isDefault'] === 'boolean') patch.isDefault = o['isDefault']
  // transport / layer / git 的**内容**由 `coerceHarness` 兜(store 合并完会过一遍),
  // 这里只分辨「有没有说这一项」和「是不是要清掉」。
  if (o['transport'] !== undefined) patch.transport = o['transport'] as HarnessPatch['transport']
  if (o['layer'] !== undefined) patch.layer = o['layer'] === null ? null : (o['layer'] as HarnessPatch['layer'])
  if (o['git'] !== undefined) patch.git = o['git'] === null ? null : (o['git'] as HarnessPatch['git'])
  // 宿主执行通道:只认**字面 boolean**(和上面 isDefault 同写法)。`'true'` 这种字符串一律不算 ——
  // 这一格开着的含义是「这台引擎可以往我桌面上打命令」,它不该被一个宽松的真值判断打开。
  if (typeof o['hostExec'] === 'boolean') patch.hostExec = o['hostExec']
  // VM 规格:同 transport,内容由 store 的 `coerceVmSpecStrict` 兜(越界会回一句人话),
  // 这一层只分辨「有没有说这一项」和「是不是要清掉」。
  if (o['vmSpec'] !== undefined) patch.vmSpec = o['vmSpec'] === null ? null : (o['vmSpec'] as HarnessPatch['vmSpec'])
  return patch
}

/** 还绑在这台引擎上的项目(§3.1 那道闸的证据)。`harnessId` 缺席 = 本机,和别处口径一致。 */
function projectsOn(harnessId: string): Array<{ id: string; name: string }> {
  return listProjects()
    .projects.filter((p) => (p.harnessId ?? LOCAL_CLAUDE_HARNESS_ID) === harnessId)
    .map((p) => ({ id: p.id, name: p.name }))
}

/** 删掉这台之后就没地方跑的后台槽位(它们单独选了这个引擎,而这是本机最后一台)。 */
function slotsStrandedBy(harnessId: string): string[] {
  const all = listHarnessRecords()
  const left = all.filter((h) => h.id !== harnessId)
  const accounts = listAccounts()
  const slots = listSlotBindings()
  return MODEL_SLOT_META.filter((s) => {
    const layer = s.id === 'main' ? undefined : slots[s.id]
    return slotPick(layer, all, accounts) && !slotPick(layer, left, accounts)
  }).map((s) => s.name)
}

/**
 * 改完一条记录之后,按**真正变了什么**决定断多大范围。比的是改前改后的两份,不是 patch 里带了哪些键:
 * 编辑表单每次都整份交上来,端口没动也会带着 `transport`。
 *
 *  · 换到了另一台机器 → 只挪走自己,两台机器上别的引擎都不动;
 *  · 端口 / git 变了 → 隧道和 VM 里的 ssh 配置都是起的那一刻定的,整台重来;
 *  · 账号层 / 宿主执行变了 → 只重建自己的连接。宿主执行的放行是现读的,但「有没有这个工具」跟着
 *    建连接时那份能力表走,不重建的话新开的会话还是没有它;
 *  · 名字 / 设为默认 / VM 规格 → 什么都不断。规格只在下次开机时才用得上。
 */
function releaseAfterUpdate(before: Harness, after: Harness): void {
  const changed = (...keys: Array<keyof Harness>): boolean =>
    keys.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
  if (vmKeyOf(before) !== vmKeyOf(after)) return forgetHarnessRuntime(after.id, before)
  if (changed('transport', 'git')) return restartVm(after.id)
  if (changed('layer', 'hostExec')) forgetHarnessRuntime(after.id)
}

const asId = (id: unknown): string => (typeof id === 'string' ? id : '')

function registerHarnessMutators(): void {
  // 建一台。**只登记记录**,不起 VM、不装节点(那是 §3.4 的向导 / B4)——所以新建完的 colima
  // 引擎能不能真跑,取决于那个 profile 的 VM 在不在。UI 必须把这句说出来。
  ipcMain.handle(CH.harness.create, (_event, input: unknown): HarnessMutateOutcome => {
    const r = createHarness(input)
    if (!r.ok) return mutated({ error: r.error })
    // 缓存驱逐:同一个 id 被删了又建(改端口时最省的路子就是删了重建)时,缓存里那条**旧的**
    // driver / 隧道还在,新记录一句话都发不出去,而且不报错。
    forgetHarnessRuntime(r.harness.id)
    return mutated()
  })

  // 改一台。身份三件套改不了(store 判),这里只把 patch 摘干净 + 写完让旧状态失效。
  ipcMain.handle(CH.harness.update, (_event, id: unknown, patch: unknown): HarnessMutateOutcome => {
    if (typeof id !== 'string' || !id) return mutated({ error: '没说改哪台节点。' })
    const before = harnessRecord(id)
    const r = updateHarness(id, pickPatch(patch))
    if (!r.ok) return mutated({ error: r.error })
    // ★ 这一句是「改了端口/profile 却仍走老隧道」的唯一解药,别当成清理代码删掉。
    if (before) releaseAfterUpdate(before, r.harness)
    return mutated()
  })

  // 删一台 —— 三道闸(§3.1)。顺序有讲究:先查「有没有项目绑着」再查「是不是默认」,
  // 因为前者要人去搬项目(重活),后者只要点一下别的引擎(轻活)—— 先报重的那件,
  // 免得人先去改默认引擎、回来才发现真正的障碍是那三个项目。
  //
  // ⚠️ 只删**这条记录**:VM(`colima delete`)、那台机器上的项目文件、会话历史一个字节都不动。
  //    会话本来就留在原引擎(§5.5 拍板 D),而销毁 VM 是不可逆的,不该藏在设置页一颗按钮后面。
  ipcMain.handle(CH.harness.delete, (_event, id: unknown): HarnessMutateOutcome => {
    if (typeof id !== 'string' || !id) return mutated({ error: '没说删哪台节点。' })
    const cur = harnessRecord(id)
    if (!cur) return mutated({ error: '没有这台节点(可能刚被删掉)。' })
    if (cur.builtin) return mutated({ error: '本机节点删不掉 —— 它是所有兜底路径的落点。' })
    const bound = projectsOn(id)
    if (bound.length > 0) {
      return mutated({
        error: `还有 ${bound.length} 个项目绑在「${cur.name}」上,先把它们迁到别的节点再删。`,
        blockedBy: bound
      })
    }
    if (cur.isDefault) return mutated({ error: '它是当前的默认节点 —— 先把别的一台设为默认,再来删它。' })
    const stranded = slotsStrandedBy(id)
    if (stranded.length > 0) {
      return mutated({ error: `「${stranded.join('」「')}」单独选了 ${ENGINES[cur.runtime].label},而这是本机最后一台 —— 先在「各处用哪个模型」里换掉,再删。` })
    }
    const r = deleteHarness(id)
    if (!r.ok) return mutated({ error: r.error })
    // 表里没有它了,它的连接/driver 也不该留着(握的是那条已经不存在的记录)。同一台机器上别的引擎不动。
    forgetHarnessRuntime(id, cur)
    // `/` 菜单的冷启动缓存也按 id 存(见 commands-cache 头注)。不删的后果不是多占几 KB:
    // **harness id 会被复用**(删掉再按同样的配置建一条),于是新引擎的菜单会先列出旧引擎的
    // 命令,直到第一次会话把它换掉 —— 而那一列命令在新机器上可能根本不存在。
    forgetEngineCommands(id)
    return mutated()
  })

  // 令牌不再按引擎分桶(设计文档 §1.1④)—— 一台引擎只是引用某个 `Account`,
  // 令牌是那个账号自己的机密。要换令牌:`account:token-status` / `account:set-token`(account-ipc.ts)。
}

// ── colima 向导(§3.4 / B4)────────────────────────────────────────────────────────
//
// 四条独立的 IPC,一步一条。为什么不做成「按一下全自动跑完」:见 `ProvisionStep` 的注释 ——
// 简言之,这四步失败率不低、原因五花八门,而一条大命令跑到一半失败之后人只能整条重按,
// 那意味着重跑一次十几分钟的拉镜像。
//
// 三条这一层特有的规矩:
//  ① **profile 一律从记录里取**(`colimaProfileOf`),渲染层只传 harnessId。让它传 profile 的
//     下场是「向导把 selena-b 建好了、引擎记录里写的是 selena-c」——向导全绿、一发话就连不上。
//  ② ②(VM 真的开了机)和 ⑤(重装节点)让**整台机器**重来(`restartVm`):VM 刚换了身/节点要重推,
//     那台机器上每个引擎手里的隧道都是旧的。登录(④)不算 —— 它只关乎用 Claude 登录的那条记录。
//  ③ 实时输出走 `event.sender.send`,**发给发起那一侧的 webContents**,不广播 —— 手机端和另一个
//     窗口没在跑这个向导,给它们推 `colima start` 的日志只会让它们的监听器无谓地醒着。

const PROVISION_LOG_CHANNEL = CH.harness.provisionLog

/** 一台引擎的 colima profile。不是 colima 承载 → null(那台机器不是向导管得着的)。 */
function colimaProfileOf(h: Harness): string | null {
  return h.transport?.kind === 'colima' ? h.transport.profile : null
}

/**
 * 摘出 `{harness, profile}`,顺带把「这台引擎向导管不了」的两种情况变成人话。
 *
 * 为什么四步都要过这一道:向导是能被"停在半路然后引擎被删掉/改成别的承载"的
 * (设置页两块并存)。每一步各自校验,最坏情况是这一步拒掉;不校验的话 `resolveColimaTarget`
 * 会拿一个 undefined 的 profile 去拼 ssh.config 路径,报出来的是一句 ENOENT。
 */
function provisionTarget(id: unknown): { harness: Harness; profile: string } | { reason: string } {
  if (typeof id !== 'string' || !id) return { reason: '没说是哪台节点。' }
  const h = getHarness(id)
  if (!h) return { reason: `没有「${id}」这台节点(可能刚被删掉)。` }
  const profile = colimaProfileOf(h)
  if (!profile) return { reason: `「${h.name}」不是一台 colima 节点 —— 这个向导只管 colima 承载的。` }
  return { harness: h, profile }
}

/** 失败回包(形状同成功那份:`command`/`output` 一定在,UI 那边不用分支)。 */
function provisionFail(reason: string): ProvisionResult {
  return { ok: false, command: '', output: '', reason }
}

/** 把某一步的实时输出推给**发起方那一侧**。`isDestroyed` 那道判是必要的:向导开着时人可以关窗。 */
function logSink(sender: WebContents, harnessId: string, step: ProvisionStep): (chunk: string) => void {
  return (chunk) => {
    if (sender.isDestroyed()) return
    sender.send(PROVISION_LOG_CHANNEL, { harnessId, step, chunk })
  }
}

function registerProvisionHandlers(): void {
  // ① 只读探测。什么都不改 —— 所以它是唯一一条「随便点」的,UI 打开向导时就能自动跑一次。
  ipcMain.handle(CH.harness.provisionTooling, async (_event, id: unknown): Promise<ProvisionResult> => {
    const t = provisionTarget(id)
    if ('reason' in t) return provisionFail(t.reason)
    return probeTooling(t.profile)
  })

  // ② colima start。**分钟级**,输出流式回去(见 logSink)。
  ipcMain.handle(CH.harness.provisionVm, async (event, id: unknown, spec: unknown): Promise<ProvisionResult> => {
    const t = provisionTarget(id)
    if ('reason' in t) return provisionFail(t.reason)
    // 规格越界一律拒并说清哪一格 —— 让 colima 去报它自己那句错,人得先看懂它才知道是这儿填坏的。
    const coerced = coerceVmSpec(spec)
    if (typeof coerced === 'string') return provisionFail(coerced)
    const r = await startVm(t.profile, coerced, logSink(event.sender, t.harness.id, 'vm'))
    // VM 刚起/刚重建 ⇒ 那台机器上每个引擎手里的隧道要么早断了、要么指向一台已经换过身的机器。
    // 本来就在跑的话 `colima start` 什么都没做,别为一次空操作断掉别人正在跑的会话。
    if (r.ok && !vmWasAlreadyRunning(r.output)) restartVm(t.harness.id)
    return r
  })

  // ③ VM 里装运行时(node / claude / 执行节点依赖)。**分钟级**,输出流式回去。
  //
  // 不驱逐运行时缓存:这一步只往 VM 里装东西,不动隧道、也不改引擎坐标。真正会让缓存过期的是
  // ②(VM 换了身)和 ⑤(节点被重推),它们各自驱逐了。
  ipcMain.handle(CH.harness.provisionRuntime, async (event, id: unknown): Promise<ProvisionResult> => {
    const t = provisionTarget(id)
    if ('reason' in t) return provisionFail(t.reason)
    return prepareRuntime(t.harness, logSink(event.sender, t.harness.id, 'runtime'))
  })

  // ⑤ 装执行节点。**复用运行时连节点那条路**(不是向导专用的另一套,见 deployNode 注释)。
  //
  // ⚠️ 这几条 handler 的**注册顺序和向导的步骤顺序无关**(ipcMain.handle 谁先注册都一样),编号
  //    以注释为准:向导是 ① tooling → ② vm → ③ runtime → ④ auth → ⑤ node。这一步会因
  //    「VM 里还没有 Claude 凭据」失败,而按顺序走时 ④ 已经把凭据落好了 —— 真撞上说明人跳过了 ④。
  //    判断留给 UI:它有整个向导的上下文,知道 ④ 走没走。
  ipcMain.handle(CH.harness.provisionNode, async (_event, id: unknown): Promise<ProvisionResult> => {
    const t = provisionTarget(id)
    if ('reason' in t) return provisionFail(t.reason)
    // 停机器会断掉那台上每个引擎正在跑的会话,所以注定装不成的(没登 Claude)先拦下来,谁都不动。
    const blocked = await deployBlocked(t.harness)
    if (blocked) return blocked
    // 先停掉再装:活着的节点不会重推,上一次失败留下的半死连接也会让它以为"已经有一条活的"。
    restartVm(t.harness.id)
    return deployNode(t.harness)
  })

  // ④a 起 auth login,拿授权 URL。那条 ssh 会**留在 main 里等着**粘 code(5 分钟 TTL)。
  ipcMain.handle(CH.harness.provisionAuthStart, async (event, id: unknown): Promise<ProvisionResult> => {
    const t = provisionTarget(id)
    if ('reason' in t) return provisionFail(t.reason)
    return startAuth(t.harness, logSink(event.sender, t.harness.id, 'auth'))
  })

  // ④b 粘 code。在途会话按**机器**存(登录文件是那台机器的),从哪条引擎记录打开的向导都接得上。
  ipcMain.handle(CH.harness.provisionAuthCode, async (_event, id: unknown, code: unknown): Promise<ProvisionResult> => {
    if (typeof code !== 'string') return provisionFail('没收到 code。')
    const t = provisionTarget(id)
    if ('reason' in t) return provisionFail(t.reason)
    return submitAuthCode(vmKeyOf(t.harness)!, code)
  })

  // ④c 验收闸:`claude auth status`。ok 为 true 才算这台引擎建完了。
  ipcMain.handle(CH.harness.provisionAuthStatus, async (_event, id: unknown): Promise<ProvisionResult> => {
    const t = provisionTarget(id)
    if ('reason' in t) return provisionFail(t.reason)
    const r = await checkAuthStatus(t.harness)
    // 登上了 ⇒ 用 Claude 登录的那条记录重新连一次,之前那次「没登录」的连接已经过时。
    // 只动它:同一台机器上别的引擎不靠这份登录,正在跑的会话不该因此断掉。
    if (r.ok) {
      for (const h of harnessesOnVm(vmKeyOf(t.harness)!)) if (h.runtime === 'claude-code') forgetHarnessRuntime(h.id)
    }
    return r
  })

  // 取消在途授权(向导关掉/切走时)。幂等,没有会话也不报错。
  ipcMain.handle(CH.harness.provisionAuthCancel, (_event, id: unknown): void => {
    const t = provisionTarget(id)
    if (!('reason' in t)) cancelAuth(vmKeyOf(t.harness)!)
  })
}
