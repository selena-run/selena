// 项目工具条的 IPC —— MAIN PROCESS ONLY.
//
// 扫盘与落盘在 run-store.ts,纯逻辑在 shared/run-*.ts;这一层只做三件事:校验参数、
// 把命令交给 pty、把"谁在跑"广播出去。
//
// ## termId 的编法,以及"同一条命令只有一路"
//
//   run-<projectId>-<commandId>      无自增、无随机
//
// 完全确定是刻意的,它一次买到三样:
//   ① React 的 StrictMode 会 mount→cleanup→mount,termId 确定才能命中 `terms` 里的幂等分支,
//      **物理上开不出第二个 deploy**;
//   ② 重复跑 = 同一个 termId 重开(上一路退出时已经从表里删掉了);
//   ③ tab 数天然被命令条数封顶,不会越攒越多。
// 代价是同一条命令不能同时跑两次 —— 那是 bug 不是需求。
//
// 真正的闸是 `terms` 这个 Map(同一个 key 不能有两个 value),不是 UI 上那个 disabled ——
// disabled 是说给人听的,Map 才是说了算的。

import { join } from 'path'
import { ipcMain, type WebContents } from 'electron'
import { dirForRequest, harnessForRequest, idForRequest, remoteHarnessForPath } from './projects'
import { broadcast } from './fanout'
import { isTermAlive, listTerms, startTerm, stopTerm } from './terminal'
import { catalogFor, configFor, lastScan, mergeFor, updateConfig } from './run-store'
import { catalogRemote } from './run-remote'
import { hostExecReady, hostPrepFor } from './harness/host-prep'
import { buildHostExecScript } from './harness/host-exec'
import { buildNodeRunCommand, nodeRunLauncherCwd, nodeRunTargetFor } from './harness/node-run'
import { KIND_INFO, makeCustomId, type CommandOverride, type MergedCommand } from '../shared/run-commands'
import { needsAutoLabel } from '../shared/run-labels'
import { nameCommands } from './run-naming'
import { quickCommand, quickOf, rememberQuick } from './quickrun'
import type { QuickRunError, RunError, RunHostChoice, RunListing, RunStartResult } from '../shared/api/run'
import { CH } from '../shared/api/channels'

/** 命令按钮起的 pty 的 id。**唯一的编法**,别在别处手拼。 */
export function runTermId(projectId: string, commandId: string): string {
  return `run-${projectId}-${commandId}`
}

/**
 * pty 起手的尺寸。宽起窄收安全,窄起宽收会把已经折行的输出**永久**折在那儿 ——
 * vite / webpack-dev-server 的启动横幅在 80 列下会把 URL 折断。面板挂上之后再 resize 到实际宽度。
 */
const RUN_COLS = 200
const RUN_ROWS = 50

interface Resolved {
  projectId: string
  dir: string
  /**
   * 这个项目绑在哪台引擎上。**和 dir 一起在 `resolve()` 里定死**,而不是让下游各自按路径反查 ——
   * 反查(`remoteTargetForPath`)在两台引擎有同名绝对路径时说不出是哪一台(B9,见 projects.ts
   * 那段注释)。手上既然有 projectId,答案本来就是已知的,不该去猜。
   */
  harnessId: string
}

/** projectId 必须显式传(有生命周期的通道,见 projects.ts 的 RULE)。 */
function resolve(pid: unknown): Resolved | null {
  if (typeof pid !== 'string' || !pid) return null
  const projectId = idForRequest(pid)
  const dir = projectId ? dirForRequest(projectId) : null
  return projectId && dir ? { projectId, dir, harnessId: harnessForRequest(projectId) } : null
}

/**
 * 这个项目有哪些命令。**远程项目走 RPC(异步)、本机走扫盘(同步)** —— 见 run-remote.ts。
 *
 * 远程那侧读不到时给 `error` 而不是空表:一条空工具条和「这个项目确实没有 Makefile」在屏幕上
 * 长得一模一样,而前者该去重连引擎(§8.2 / H7)。
 */
async function listFor(r: Resolved, force = false): Promise<RunListing> {
  const harnessId = remoteHarnessForPath(r.dir, r.harnessId)
  if (!harnessId) return { list: catalogFor(r.projectId, r.dir, force) }
  const host = hostChoiceFor(r.projectId, harnessId)
  const list = await catalogRemote(r.projectId, r.dir, harnessId, force)
  return list ? { list, host } : { list: [], error: '读不到那台执行节点,命令表暂时列不出来。', host }
}

/**
 * 「这个项目的按钮在哪儿跑」的当前答案。跟着命令表一起下去 —— 开关和按钮必须说同一件事。
 *
 * `hostExecReady` 是**现读**的:引擎那个开关在设置页随时能关,关了之后工具条上这枚开关就该
 * 变灰(而不是让人点进去撞一句 `remote-node`)。
 */
function hostChoiceFor(projectId: string, harnessId: string): RunHostChoice {
  const ready = hostExecReady(harnessId)
  const want = configFor(projectId).runOnHost === true
  // 通道关掉之后,存着的 `true` 不该继续对外说「在 mac 上跑」—— 真跑起来也会被拦回 VM。
  return { remote: true, onHost: ready && want, hostExecReady: ready }
}

/**
 * 改完配置之后要回的那份表:**不重新扫盘、也不再发一趟 RPC**,只把最新配置并上去。
 *
 * 改名、钉住、调顺序动的全是配置,发现结果一个字都没变。本机那侧重扫是几毫秒无所谓,远程
 * 那侧是三个隧道往返 —— 为一次改名去发三趟 RPC,是把「点一下就好」变成「点一下转两秒」。
 */
function relistFor(r: Resolved): MergedCommand[] {
  return remoteHarnessForPath(r.dir, r.harnessId)
    ? mergeFor(r.projectId, lastScan(r.projectId) ?? [])
    : catalogFor(r.projectId, r.dir)
}

/** 这个项目此刻在跑的 commandId。真相在 main 的 pty 表里,不在渲染层的内存里。 */
function runningIds(sender: WebContents, projectId: string): string[] {
  return listTerms(sender.id, projectId)
    .map((t) => t.commandId)
    .filter((x): x is string => typeof x === 'string')
}

function announce(sender: WebContents, projectId: string): void {
  broadcast(CH.run.runsChanged, { projectId, running: runningIds(sender, projectId) })
}

// ── 参数校验 ──────────────────────────────────────────────────────────────────

const OVERRIDE_KEYS = new Set(['label', 'kind', 'target', 'confirm', 'pinned', 'hidden'])

/**
 * 把渲染层递过来的 patch 应用到一条 override 上。`null` = 清掉这个字段。
 *
 * 逐键白名单 + 逐值判型:这份东西会落盘、会决定"点下去要不要先确认",不能照单全收。
 */
function applyPatch(target: CommandOverride, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (!OVERRIDE_KEYS.has(k)) continue
    const key = k as keyof CommandOverride
    if (v === null || v === undefined) {
      delete target[key]
      continue
    }
    if (key === 'label' && typeof v === 'string') {
      const s = v.trim().slice(0, 24)
      if (s) target.label = s
      else delete target.label
    } else if (key === 'kind' && typeof v === 'string' && v in KIND_INFO) {
      target.kind = v as CommandOverride['kind']
    } else if (key === 'target' && (v === 'prod' || v === 'nonprod')) {
      target.target = v
    } else if (key === 'confirm' && typeof v === 'boolean') {
      target.confirm = v
    } else if (key === 'pinned') {
      if (v === true) target.pinned = true
      else delete target.pinned
    } else if (key === 'hidden') {
      if (v === true) target.hidden = true
      else delete target.hidden
    }
  }
}

function strArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && !!x) : []
}

// ── 起 / 停 ───────────────────────────────────────────────────────────────────

/**
 * `startOnHost` 的 `prep()` 要跑一趟 rsync(「几分钟」级),这段 await 期间 `terms` 还没占住
 * 那个 key —— 两次点击(双击 / 等得不耐烦又点一下)会一起钻过 `isTermAlive` 那道闸,先到的
 * `startTerm` 占住 key 之后,后到的那次照样会跑到 `startTerm` 才被拒,拿到一句光秃秃的
 * `spawn-failed`(渲染层接着翻成不说明原因的「起不来」,见 App.tsx 的兜底文案)。
 *
 * 用同一个 termId 的 key 把并发调用并成**同一个 Promise**:后到的那次不再重新跑一遍 prep,
 * 直接等第一次的结果、原样转发(成功/失败都转发,不能猜成 `already:true` —— 猜错的话第一次
 * 真失败时,第二个调用方会拿着一条"已经在跑"的 tab 永远等不到任何输出)。
 */
const hostStartInFlight = new Map<string, Promise<RunStartResult | { error: RunError; message?: string }>>()

/**
 * 远程项目的按钮:**在这台 mac 的验证镜像里跑**,和 agent 的 `run_on_host` 同一条通道
 * (同一份镜像、同一把 rsync 锁、同一道红线闸)。用户 2026-08-25 原话:「对于 vm 中的工具
 * 按钮,点击后询问是否在 mac 上执行,若在 mac 上执行则将执行放在底部面板,样式与本地项目
 * 执行一样的逻辑」。
 *
 * 「样式一样」不是抄一遍 CSS —— 这里起的就是**同一个 termId 编法**(`run-<pid>-<cid>`)、
 * 同一个 `run` 元信息、同一套 `watchUrl`。于是停止按钮、运行中高亮、预览 tab、退出后仍留着
 * 的输出全部原样生效,一行渲染层代码都不用改。
 *
 * ⚠️ 它是一份**快照**:rsync 把 VM 里那一刻的代码拉过来,人接着在 VM 里改代码,这边的
 *    dev server **不会**热更新。这句话由渲染层在同意那一步说给人听(拍板 #2)。
 */
async function startOnHost(
  sender: WebContents,
  cmd: MergedCommand,
  r: Resolved,
  harnessId: string
): Promise<RunStartResult | { error: RunError; message?: string }> {
  const prep = hostPrepFor(harnessId)
  if (!prep) return { error: 'host-failed', message: `没有这台节点(${harnessId})的记录。` }
  const termId = runTermId(r.projectId, cmd.id)
  // 已经在跑就别重来一趟 rsync —— 那一步带 --delete,而人要的只是"切到那个 tab"。
  if (isTermAlive(sender.id, termId)) return { termId, already: true }
  const flightKey = `${sender.id}:${termId}`
  const inFlight = hostStartInFlight.get(flightKey)
  if (inFlight) return inFlight
  const run = (async (): Promise<RunStartResult | { error: RunError; message?: string }> => {
    try {
      const got = await prep({ command: cmd.exec, nodeDir: r.dir })
      if (!got.ok) {
        // 能力位关着这一档保持原来的说法:界面上那句「这个项目在执行引擎里」的文案没变。
        if (got.error === 'caps-off') return { error: 'remote-node' }
        return { error: 'host-failed', message: got.message }
      }
      // 起手就跑准备脚本(npm ci → build → 那条命令),和 agent 那条路跑的是同一段 ——
      // 镜像是新同步下来的,node_modules 不在里面(rsync 排除了它)。
      const longRunning = KIND_INFO[cmd.kind].longRunning
      const ok = startTerm(sender, {
        termId,
        cols: RUN_COLS,
        rows: RUN_ROWS,
        command: buildHostExecScript(cmd.exec),
        projectId: r.projectId,
        // cwd 是**主进程自己派生**的镜像路径,不经项目表(见 StartSpec.hostCwd)。cwdRel 在这儿
        // 就拼进去:hostCwd 那一路是终点,terminal.ts 不再往下拼。顺带把 npm ci 放对地方 ——
        // 子目录里的 package-lock.json 才是那条命令真正的依赖。
        hostCwd: cmd.cwdRel ? join(got.verifyDir, cmd.cwdRel) : got.verifyDir,
        run: { commandId: cmd.id, label: cmd.label, kind: cmd.kind },
        env: longRunning ? { BROWSER: 'none' } : {},
        watchUrl: longRunning
      })
      if (!ok) return { error: 'spawn-failed' }
      announce(sender, r.projectId)
      return { termId, already: false }
    } finally {
      hostStartInFlight.delete(flightKey)
    }
  })()
  hostStartInFlight.set(flightKey, run)
  return run
}

/**
 * 远程项目的按钮:**就在执行节点(VM)里跑**。这是默认那条路 —— 代码和依赖都在那边。
 *
 * 机制是一路本机 pty 跑 `ssh -tt …`(见 harness/node-run.ts 的文件头):停止、退出码、
 * 输出缓冲、预览 tab 全部沿用本机命令那一套,termId 编法也是同一个。
 */
function startInNode(
  sender: WebContents,
  cmd: MergedCommand,
  r: Resolved,
  harnessId: string
): RunStartResult | { error: RunError; message?: string } {
  const termId = runTermId(r.projectId, cmd.id)
  if (isTermAlive(sender.id, termId)) return { termId, already: true }
  let command: string
  try {
    command = buildNodeRunCommand({
      target: nodeRunTargetFor(harnessId),
      dir: r.dir, // 节点上的 POSIX 路径(§8.2:远程项目的 dir 不在这台 mac 上)
      cwdRel: cmd.cwdRel,
      exec: cmd.exec,
      longRunning: KIND_INFO[cmd.kind].longRunning
    })
  } catch (e) {
    // 认不出坐标(记录没了 / 不是 colima 承载)。原话直接给人看,别翻译成「起不来」。
    return { error: 'vm-failed', message: e instanceof Error ? e.message : String(e) }
  }
  const ok = startTerm(sender, {
    termId,
    cols: RUN_COLS,
    rows: RUN_ROWS,
    command,
    projectId: r.projectId,
    // ssh 启动器落在本机的 $HOME —— 真正的 cwd 是远端脚本里那行 `cd`(cwdRel 已经拼进去了)。
    // 顺带绕开 terminal.ts 里那道「远程项目不给起 pty」的后备闸:这一路本来就是为它准备的。
    hostCwd: nodeRunLauncherCwd(),
    run: { commandId: cmd.id, label: cmd.label, kind: cmd.kind },
    // BROWSER=none 要设在**远端**(见 buildNodeRunScript),本机这个 ssh 进程的环境没意义。
    watchUrl: KIND_INFO[cmd.kind].longRunning,
    // 嗅到的那个端口在**VM 里**。告诉 terminal.ts 去哪台引擎上把它转过来,不然预览打开的是
    // 这台 mac 上恰好同号的那个服务 —— 看起来完全正常的另一个项目的页面。(§3.5(A))
    forwardVia: harnessId
  })
  if (!ok) return { error: 'spawn-failed' }
  announce(sender, r.projectId)
  return { termId, already: false }
}

async function startCommand(
  sender: WebContents,
  id: string,
  r: Resolved,
  onHost: boolean
): Promise<RunStartResult | { error: RunError; message?: string }> {
  const quick = quickOf(r.projectId, id)
  const cmd = quick ?? (await listFor(r)).list.find((c) => c.id === id)
  // 认不出的 id 一律拒 —— 主进程 spawn 的字符串永远来自这个项目自己的命令表(或者 quickrun.ts
  // 拼好的那条),而不是跨进程递过来的任意文本。
  if (!cmd || cmd.missing || !cmd.exec) return { error: 'unknown-command' }
  // ── 远程执行节点上的项目 ────────────────────────────────────────────────────
  // `startTerm` 自己也有一道闸,但它只能回一个 false —— 那会变成「起不来」,把人送去查
  // 自己 mac 上的 PATH。这条命令要跑的地方根本不在这台机器上。
  const harnessId = remoteHarnessForPath(r.dir, r.harnessId)
  if (harnessId) {
    // 手上这个文件就在节点上,那枚「在 Mac 上跑」的开关管不着它。
    if (quick) return startInNode(sender, cmd, r, harnessId)
    const cfg = configFor(r.projectId)
    // ⚠️ 分流看的是**落盘的那个开关**,不是渲染层传来的 `onHost`(后者只是"人答过那一问了")。
    //    一个陈旧的 UI 状态不该有能力把命令打到另一台机器上 —— 开关关着就一律进 VM。
    //    引擎的宿主执行通道被关掉时同样回落到 VM:那条路此刻根本走不通,而 VM 这条走得通。
    if (cfg.runOnHost !== true || !hostExecReady(harnessId)) return startInNode(sender, cmd, r, harnessId)
    // 每项目问一次(见 ProjectRunConfig.hostExecOk)。**问在渲染层**,因为人刚点了按钮,
    // 该说的是「这会跑在你 mac 上的一份快照里,继续吗」,不是一张权限卡。
    if (!onHost && cfg.hostExecOk !== true) return { error: 'needs-host-consent' }
    if (onHost && cfg.hostExecOk !== true) updateConfig(r.projectId, (c) => void (c.hostExecOk = true))
    return startOnHost(sender, cmd, r, harnessId)
  }
  const termId = runTermId(r.projectId, id)
  if (isTermAlive(sender.id, termId)) return { termId, already: true }
  const ok = startTerm(sender, {
    termId,
    cols: RUN_COLS,
    rows: RUN_ROWS,
    command: cmd.exec,
    projectId: r.projectId,
    cwdRel: cmd.cwdRel,
    run: { commandId: id, label: cmd.label, kind: cmd.kind },
    // dev server 自己开系统浏览器会抢走焦点,而预览就在旁边那块面板里。
    env: KIND_INFO[cmd.kind].longRunning ? { BROWSER: 'none' } : {},
    // 同一个判据也决定"要不要在输出里找监听地址"—— 这两件事本来就是一回事:
    // 拦住它自己开浏览器,然后我们自己把那一页接到预览面板里。
    watchUrl: KIND_INFO[cmd.kind].longRunning
  })
  if (!ok) return { error: 'spawn-failed' }
  announce(sender, r.projectId)
  return { termId, already: false }
}

// ── 注册 ──────────────────────────────────────────────────────────────────────

export function registerRunHandlers(): void {
  ipcMain.handle(CH.run.list, async (_e, pid: unknown): Promise<RunListing> => {
    const r = resolve(pid)
    return r ? listFor(r) : { list: [] }
  })

  ipcMain.handle(CH.run.refresh, async (_e, pid: unknown): Promise<RunListing> => {
    const r = resolve(pid)
    return r ? listFor(r, true) : { list: [] }
  })

  // 只拼好、记下,不跑:先存盘、要不要问一句、停掉还在跑的那次,都是渲染层的事,跑走 `run:start`。
  ipcMain.handle(CH.run.quick, (_e, rel: unknown, code: unknown, pid: unknown): { cmd: MergedCommand } | { error: QuickRunError } => {
    const r = resolve(pid)
    if (!r) return { error: 'no-project' }
    const cmd = quickCommand(rel, code)
    if ('error' in cmd) return cmd
    rememberQuick(r.projectId, cmd)
    return { cmd }
  })

  ipcMain.handle(CH.run.setOverride, (_e, id: unknown, patch: unknown, pid: unknown): MergedCommand[] => {
    const r = resolve(pid)
    if (!r || typeof id !== 'string' || !id || !patch || typeof patch !== 'object') return r ? relistFor(r) : []
    updateConfig(r.projectId, (cfg) => {
      const next: CommandOverride = { ...(cfg.overrides[id] ?? {}) }
      applyPatch(next, patch as Record<string, unknown>)
      // 一个有效字段都不剩就把整条删掉,别在 sidecar 里攒空对象。
      if (Object.keys(next).length === 0) delete cfg.overrides[id]
      else cfg.overrides[id] = next
    })
    return relistFor(r)
  })

  ipcMain.handle(CH.run.setOrder, (_e, ids: unknown, pid: unknown): MergedCommand[] => {
    const r = resolve(pid)
    if (!r) return []
    updateConfig(r.projectId, (cfg) => {
      cfg.order = strArray(ids)
    })
    return relistFor(r)
  })

  // ⚠️ 这里原先有 `run:set-preview`(把某条命令指为「实时预览」要跑的那条)。I4 删了 ——
  //    见 shared/run-commands.ts 里 `previewCommandId` 那条注释。

  ipcMain.handle(CH.run.markSeen, (_e, ids: unknown, pid: unknown): void => {
    const r = resolve(pid)
    if (!r) return
    updateConfig(r.projectId, (cfg) => {
      const merged = new Set([...cfg.seen, ...strArray(ids)])
      cfg.seen = [...merged].slice(-500)
    })
  })

  ipcMain.handle(
    CH.run.addCustom,
    (_e, draft: unknown, pid: unknown): { id: string; list: MergedCommand[] } | null => {
      const r = resolve(pid)
      if (!r || !draft || typeof draft !== 'object') return null
      const dd = draft as Record<string, unknown>
      const exec = typeof dd.exec === 'string' ? dd.exec.trim() : ''
      if (!exec) return null // 没有命令体的按钮点了没反应,不如不让它存在
      const cwdRel = typeof dd.cwdRel === 'string' ? dd.cwdRel : ''
      let id = ''
      updateConfig(r.projectId, (cfg) => {
        // seq 用已有条数,不用随机数/时间戳 —— 好复现,也让 shared 那层保持纯函数。
        let seq = cfg.custom.length
        id = makeCustomId(cwdRel, seq)
        while (cfg.custom.some((c) => c.id === id)) {
          seq += 1
          id = makeCustomId(cwdRel, seq)
        }
        cfg.custom.push({
          id,
          name: (typeof dd.name === 'string' && dd.name ? dd.name : exec).slice(0, 60),
          exec,
          cwdRel,
          doc: typeof dd.doc === 'string' ? dd.doc.slice(0, 200) : '',
          origin: 'user'
        })
      })
      return { id, list: relistFor(r) }
    }
  )

  ipcMain.handle(CH.run.removeCustom, (_e, id: unknown, pid: unknown): MergedCommand[] => {
    const r = resolve(pid)
    if (!r || typeof id !== 'string') return r ? relistFor(r) : []
    updateConfig(r.projectId, (cfg) => {
      cfg.custom = cfg.custom.filter((c) => c.id !== id)
      delete cfg.overrides[id]
      cfg.order = cfg.order.filter((x) => x !== id)
    })
    return relistFor(r)
  })

  // 「彻底忘掉」:消失了的那些,用户在浮层里确认移除。**要连 override 一起删** ——
  // 复活的判据就是"在 overrides 里",留着它下次扫描又会冒出来。
  ipcMain.handle(CH.run.forget, (_e, id: unknown, pid: unknown): MergedCommand[] => {
    const r = resolve(pid)
    if (!r || typeof id !== 'string') return r ? relistFor(r) : []
    updateConfig(r.projectId, (cfg) => {
      delete cfg.overrides[id]
      cfg.order = cfg.order.filter((x) => x !== id)
      cfg.seen = cfg.seen.filter((x) => x !== id)
    })
    return relistFor(r)
  })

  // 第 3 级:请模型给剩下那几条起个中文名。**用户点一下才跑**,不是自动的(见 run-naming
  // 的头注)。结果落 autoLabels,所以同一条命令只花一次钱;也永远压在用户手改的名字之下。
  ipcMain.handle(CH.run.autoName, async (_e, pid: unknown): Promise<MergedCommand[]> => {
    const r = resolve(pid)
    if (!r) return []
    const cfg = configFor(r.projectId)
    // 用缓存那份(relistFor):要命名的那些命令刚刚才在工具条上画出来过,为一次「起名字」
    // 再往远程发三趟 RPC 没有意义 —— 而模型那一步本来就是秒级的。
    const todo = relistFor(r)
      .filter((c) => !c.missing && !cfg.autoLabels[c.id] && needsAutoLabel(c, { userLabel: cfg.overrides[c.id]?.label }))
      .map((c) => ({ id: c.id, name: c.name, exec: c.exec, body: c.body, doc: c.doc }))
    if (todo.length === 0) return relistFor(r)
    const named = await nameCommands(todo)
    if (Object.keys(named).length > 0) {
      updateConfig(r.projectId, (c) => {
        Object.assign(c.autoLabels, named)
      })
    }
    return relistFor(r)
  })

  ipcMain.handle(
    CH.run.start,
    async (event, id: unknown, pid: unknown, opts: unknown): Promise<RunStartResult | { error: RunError; message?: string }> => {
      const r = resolve(pid)
      if (!r) return { error: 'no-project' }
      if (typeof id !== 'string' || !id) return { error: 'unknown-command' }
      // `onHost` 只是"人已经答过那一问了",不是权限:main 侧照样过红线闸、照样把同意落盘。
      const onHost = !!opts && typeof opts === 'object' && (opts as Record<string, unknown>)['onHost'] === true
      return startCommand(event.sender, id, r, onHost)
    }
  )

  // 工具条上那枚开关。回的是**改完之后**的实况(含 hostExecReady),渲染层照它重画 ——
  // 不让渲染层自己推断结果:那道「通道关着就不给开」的规则只该有一份实现。
  ipcMain.handle(CH.run.setOnHost, (_e, pid: unknown, value: unknown): RunHostChoice | null => {
    const r = resolve(pid)
    if (!r) return null
    const harnessId = remoteHarnessForPath(r.dir, r.harnessId)
    // 本机项目没有这个选择。回 null 而不是编一份 `remote: false` —— 渲染层本来就不该问。
    if (!harnessId) return null
    const want = value === true && hostExecReady(harnessId)
    updateConfig(r.projectId, (c) => {
      if (want) c.runOnHost = true
      else delete c.runOnHost
    })
    return hostChoiceFor(r.projectId, harnessId)
  })

  ipcMain.on(CH.run.stop, (event, id: unknown, pid: unknown): void => {
    const r = resolve(pid)
    if (!r || typeof id !== 'string' || !id) return
    stopTerm(event.sender, runTermId(r.projectId, id))
    announce(event.sender, r.projectId)
  })
}

/** 给 project-ipc 用:移出项目前问一句"还有什么在跑",好把话说出来再动手。 */
export function runningCommandLabels(senderId: number, projectId: string): string[] {
  return listTerms(senderId, projectId)
    .filter((t) => t.commandId)
    .map((t) => t.label ?? t.commandId ?? '')
    .filter(Boolean)
}

/** 单测用:这个项目配置里存了什么。 */
export function __configForTest(projectId: string): ReturnType<typeof configFor> {
  return configFor(projectId)
}
