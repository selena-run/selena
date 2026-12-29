// ─────────────────────────────────────────────────────────────────────────────
// Project registry — MAIN PROCESS ONLY.  (S3: dual-track projects.)
// ─────────────────────────────────────────────────────────────────────────────
//
// Main OWNS the id → dir mapping (persisted in userData/projects.json). The renderer
// only ever names a project by `id`; main resolves it to a directory here. This is the
// authorization boundary: an "opened" (real, arbitrary-path) project can be added ONLY
// through the OS folder dialog below (main-mediated), its realpath is what gets stored,
// and nothing the renderer sends can make the agent run in a path main didn't register
// (plan review S3 model: "authorized dirs + realpath guard").

import { existsSync, mkdirSync, readFileSync, realpathSync } from 'fs'
import { quarantineCorrupt, writeJsonAtomic } from './store-file'
import { basename, isAbsolute, join, relative, resolve } from 'path'
import { app, dialog, type BrowserWindow } from 'electron'
import type { Project, ProjectList, ProjectKind, ProjectLspSettings } from '../shared/project'
import { GENERAL_PROJECT_ID, GENERAL_FOLDER_NAME } from '../shared/project'
import type { LayerSettings } from '../shared/settings-bindings'
import { coerceLayerSettings } from '../shared/settings-bindings'
import { LOCAL_CLAUDE_HARNESS_ID } from '../shared/harness'
import type { Harness } from '../shared/harness'
import { notifyIfPermsChanged } from './agent-perm-events'
// 引擎那张表在 `harness-store`(磁盘上),不再是 shared 里的常量数组。本文件只查表,
// 不 import `harness/registry` —— 那会把 driver + SDK 链拉进来(见 registry.ts 文件头)。
import { BUILTIN_LOCAL_HARNESS, defaultHarnessId, harnessRecord, isRemoteHarness } from './harness-store'
import { machineKeyOf } from './machine-key'
import { ENGINES } from '../shared/engines'
import type { HarnessBindOutcome, TreeMoveAsk, TreeMoveDone } from '../shared/api/harness'
import { fixHistoryProject, migrateSessions, planSessionMigration } from './transcript-migrate'
import {
  DEFAULT_TREE_EXCLUDES,
  moveLocalTree,
  rememberMovedPaths,
  rememberMovedSource,
  sanitizeExcludes,
  statLocalTree,
  treeName,
  type TreeMoveReport,
  type TreeStat
} from './tree-migrate'

/**
 * B5:「搬项目文件」那两条**远程**能力的注入口。
 *
 * ★ 为什么是注入而不是 import:这个文件**不许** import `harness/registry`(见文件头 :20 那段 ——
 * 那会把 driver + SDK 链整个拉进模块图,而 projects.ts 是 session-repo / fs-ipc / 手机端全都引着的
 * 底层)。位置轴的事在 `harness-ipc.ts` 解析好再递进来,和 `remoteRoot` 完全同一条纪律。
 * 顺带的好处是这两条在单测里天然可桩 —— 不用 mock 一整个 registry 才能测三段式。
 *
 * 缺席(`deps` 没传)= 这次搬不了文件,只能换绑定 —— 账单里的 `blocked` 会把这句说出来,
 * 而不是静默地"搬了 0 个文件"。
 */
export interface TreeMoveDeps {
  /** 数一数那台远程引擎上某个目录里有什么。null = 此刻问不出来(**不猜**)。 */
  statRemote: (harnessId: string, dir: string, exclude: readonly string[]) => Promise<TreeStat | null>
  /** 真搬。`in` = 本机 → 那台;`out` = 那台 → 本机。从不抛,失败走 `ok:false` + `error`。 */
  moveRemote: (
    harnessId: string,
    o: { direction: 'in' | 'out'; localPath: string; remotePath: string; exclude: readonly string[] }
  ) => Promise<TreeMoveReport>
}

/** 一个 harness id 的记录 —— 缺席/未知一律当内建本机(和 `harnessForProject` 同一条安全网)。
 *  只用来取 `name`(给人看)和 `runtime`(判「是不是同一种引擎」),不碰 driver。 */
function engineRecord(id: string | undefined): Harness {
  return harnessRecord(id ?? LOCAL_CLAUDE_HARNESS_ID) ?? BUILTIN_LOCAL_HARNESS
}

function registryPath(): string {
  return join(app.getPath('userData'), 'projects.json')
}

/** Root under which managed (Selena-created) project folders live. */
function managedRoot(): string {
  const dir = join(app.getPath('userData'), 'projects')
  mkdirSync(dir, { recursive: true })
  return dir
}

let registry: ProjectList | null = null
let seq = 0

/** Validate a parsed registry, dropping malformed entries; null if unusable. */
function coerce(raw: unknown): ProjectList | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (!Array.isArray(o['projects'])) return null
  const projects: Project[] = []
  for (const p of o['projects']) {
    if (!p || typeof p !== 'object') continue
    const pp = p as Record<string, unknown>
    const id = typeof pp['id'] === 'string' ? pp['id'] : ''
    const dir = typeof pp['dir'] === 'string' ? pp['dir'] : ''
    // Preserve all three kinds — 'general' must NOT be silently downgraded to 'managed'
    // (that would drop the daily-workspace identity across restarts).
    const kind: ProjectKind = pp['kind'] === 'opened' ? 'opened' : pp['kind'] === 'general' ? 'general' : 'managed'
    if (!id || !dir) continue
    // Preserve harnessId across reloads. coerce() rebuilds each row field-by-field, so any
    // field not copied here is silently dropped — that's exactly what would have wiped the
    // harness binding on every load. Absent stays absent (= 'local' by the consumer's ?? default).
    const harnessId = typeof pp['harnessId'] === 'string' ? pp['harnessId'] : undefined
    // 同上:`originDir`(搬去远程之前的本机老家)不抄在这儿就会在重启后消失,而它一丢,
    // 「搬回本机」就只剩「再挑一次目录」这条容易挑错的路。只认绝对路径。
    const originDir = typeof pp['originDir'] === 'string' && isAbsolute(pp['originDir']) ? pp['originDir'] : undefined
    // 项目层覆盖(§2.3/§6.5.6)。同上:不在这儿抄一份就会在每次重启后消失。
    const layer = coerceProjectLayer(pp['layer'])
    // 同上:语言服务的项目开关也必须在这儿抄一份。它存的是**三态**(没表过态 / 开 / 关),
    // 丢了不是"回到默认",是"把用户说过的『这个项目别跑 sourcekit』忘掉,下次再弹一次"。
    const lsp = coerceProjectLsp(pp['lsp'])
    projects.push({
      id,
      name: typeof pp['name'] === 'string' ? pp['name'] : id,
      kind,
      dir,
      ...(harnessId ? { harnessId } : {}),
      ...(originDir ? { originDir } : {}),
      ...(layer ? { layer } : {}),
      ...(lsp ? { lsp } : {})
    })
  }
  if (projects.length === 0) return null
  const cur = typeof o['currentProjectId'] === 'string' && projects.some((p) => p.id === o['currentProjectId'])
    ? (o['currentProjectId'] as string)
    : projects[0].id
  return { projects, currentProjectId: cur }
}

/**
 * 语言服务的项目开关(§9 第二档)。只认布尔 —— 非布尔一律当成**没表过态**而不是 false,
 * 因为"没表过态"是可恢复的(下次会问),而错记成 false 是不可恢复的(永远不再问,
 * 而用户以为自己的 ⌥. 坏了)。两种降级方向不对称,所以挑能自愈的那个。
 */
function coerceProjectLsp(raw: unknown): ProjectLspSettings | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const out: ProjectLspSettings = {}
  if (typeof o['enabled'] === 'boolean') out.enabled = o['enabled']
  if (o['servers'] && typeof o['servers'] === 'object') {
    const servers: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(o['servers'] as Record<string, unknown>)) {
      if (typeof v === 'boolean') servers[k] = v
    }
    if (Object.keys(servers).length > 0) out.servers = servers
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function persist(): void {
  writeJsonAtomic(registryPath(), registry)
}

/** Absolute path of the daily-workspace folder (~/Selena — visible in Finder, so the
 *  chores/notes the user makes there are findable and openable with other tools).
 *
 *  ⚠️ `SELENA_HOME` exists for the e2e suite ONLY. `--user-data-dir` redirects
 *  `getPath('userData')` but NOT `getPath('home')`, so without this override every test
 *  run put its 日常工作台 session transcripts into the REAL `~/.claude/projects/-Users-…-Selena/`
 *  — they then showed up in the user's own 对话历史 as a pile of 「你好」 conversations.
 *  Isolating the folder is what makes those artifacts cleanable (e2e/cleanup.mjs derives
 *  the transcript slug from the profile path). */
function generalDir(): string {
  const home = process.env.SELENA_HOME || app.getPath('home')
  return join(home, GENERAL_FOLDER_NAME)
}

/** Ensure the singleton daily workspace (日常工作台) exists in the registry (pinned
 *  first). Returns true if it was added — caller persists. Does NOT change current. */
function ensureGeneral(reg: ProjectList): boolean {
  if (reg.projects.some((p) => p.kind === 'general')) return false
  const dir = generalDir()
  mkdirSync(dir, { recursive: true })
  reg.projects.unshift({ id: GENERAL_PROJECT_ID, name: '日常工作台', kind: 'general', dir })
  return true
}

/** Load (once). First run seeds ONLY the daily workspace and makes it current (daily
 *  work is the natural landing; website projects are created explicitly). An existing
 *  registry gets the daily workspace added but keeps its current project (no surprise). */
function load(): ProjectList {
  if (registry) return registry
  registry = readRegistryFile()
  if (!registry) {
    const dir = generalDir()
    mkdirSync(dir, { recursive: true })
    registry = {
      projects: [{ id: GENERAL_PROJECT_ID, name: '日常工作台', kind: 'general', dir }],
      currentProjectId: GENERAL_PROJECT_ID
    }
    persist()
  } else if (ensureGeneral(registry)) {
    persist()
  }
  return registry
}

/**
 * 读注册表文件。只有"文件不在"才回 null 且不留痕(那是首次启动,`load()` 会种一份)。
 *
 * ⚠️ **"在但用不了"必须先留痕再回 null**:`load()` 拿到 null 会种子 + `persist()` **覆盖原文件**。
 * 以前这里一个 `catch {}` 把两种情况降级成同一个结果 —— 一次截断/手改坏了的 projects.json
 * 会让全部项目登记(连同引擎绑定、`originDir`、项目层设置)无声消失,界面上长得跟首次启动一样,
 * 事后也捞不回来。"用不了"有三种:读失败(不是 ENOENT)、JSON 解析失败、coerce 出 null
 * (合法 JSON 但一条可用登记都没有 —— `persist()` 永远写至少一条,所以这也只能是坏了)。
 */
function readRegistryFile(): ProjectList | null {
  const path = registryPath()
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') quarantineCorrupt(path, err)
    return null
  }
  try {
    const list = coerce(JSON.parse(text))
    if (!list) quarantineCorrupt(path, new Error('projects.json 解析成功,但没有一条可用的项目登记'))
    return list
  } catch (err) {
    quarantineCorrupt(path, err)
    return null
  }
}

/**
 * 只**看一眼**注册表:内存里有就用内存里那份,没有就自己读一次文件 —— 但 **绝不 seed、绝不落盘**。
 *
 * 和 {@link load} 的区别是全部重点:`load()` 在首次运行时会 `mkdirSync(~/Selena)` 并 `persist()`。
 * 那是"打开应用"该做的事,不是"跑一条 git"该做的事 —— 而 `remoteHarnessForPath` 挂在
 * `git-run.ts:runOnce` 上,**每一条 git 命令**都会问到这儿来(fs-watch 一 tick 就是好几条)。
 * 让一条 `git status` 有能力在用户 home 里造出一个目录,是那种事后完全看不出因果的副作用。
 *
 * 读不到就回 null。在主进程里这几乎不可能发生(`registry` 启动后就一直在内存里);真发生了,
 * "没有已登记的项目"对"这个路径属于哪个远程 harness"来说就是忠实答案。
 */
function peek(): ProjectList | null {
  if (registry) return registry
  try {
    return coerce(JSON.parse(readFileSync(registryPath(), 'utf8')))
  } catch {
    return null
  }
}

/** Unique id (Date.now is fine in the main process; only workflow scripts forbid it). */
function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(seq += 1)}`
}

export function listProjects(): ProjectList {
  return load()
}

/**
 * 一个**新的本机目录**项目绑哪台引擎(0-10,12-22 拍板「新项目落默认引擎」)。
 *
 * 以前新项目一律不写 `harnessId`,`harnessForProject` 兜回本机 Claude —— 于是设置→节点里「设为默认」
 * 只影响秘书 / 后台问答(ask-once),新项目照样是 Claude,标签名不副实。现在:
 *  · `explicit`(新建项目卡上人选的那台)优先;选的是本机 Claude 就是 Claude,**不**被默认顶掉;
 *  · 没选 → 设置里标了「默认」的那台;
 *  · 只认**本机位置**、引擎已实现的:远程节点的项目目录在那台机器上,走 addRemoteProject,
 *    把一个本机路径绑到远程节点上就是 §8 那条踩过的坑(每句话都被沙箱拒)。默认是远程节点时这里回落本机 Claude。
 *  · 结果是本机 Claude 就**不写**(回 undefined):盘上的形状和以前一样,「没表态」和「明确选了本机」仍分得开。
 * 已有项目一律不动(打开一个已登记的目录 = 复用原记录)。
 */
function newLocalProjectHarness(explicit?: string): string | undefined {
  const usable = (id: string | undefined): string | undefined => {
    const h = id === LOCAL_CLAUDE_HARNESS_ID ? BUILTIN_LOCAL_HARNESS : harnessRecord(id)
    return h && h.location === 'local' && ENGINES[h.runtime]?.implemented ? h.id : undefined
  }
  const id = usable(explicit) ?? usable(defaultHarnessId())
  return id && id !== LOCAL_CLAUDE_HARNESS_ID ? id : undefined
}

/** Create a new managed project folder and switch to it. */
export function createManagedProject(rawName?: string, harnessId?: string): Project {
  const reg = load()
  const id = newId('p')
  const dir = join(managedRoot(), id)
  mkdirSync(dir, { recursive: true })
  const name = (typeof rawName === 'string' && rawName.trim()) || `项目 ${reg.projects.length + 1}`
  const engine = newLocalProjectHarness(harnessId)
  const project: Project = { id, name: name.slice(0, 40), kind: 'managed', dir, ...(engine ? { harnessId: engine } : {}) }
  reg.projects.push(project)
  reg.currentProjectId = id
  persist()
  return project
}

/**
 * 建在一个**人自己选的**目录下面(本机新建项目卡的「存放目录」分支,`parentDir` 由
 * `harness:pick-local-parent` 那个系统对话框选出来)。和 {@link createManagedProject} 的差别只有
 * 一处,但是有意的:目录不在 managedRoot 里 —— 所以 `kind` 记 `'opened'`(同 openFolderProject:
 * 它是人自己的地方,不是 Selena 编号管的那份),文件夹名就是显示名(同 addRemoteProject 的规矩:
 * 两边说的是同一件事,不该让人分别输两遍)。
 *
 * `parentDir` 必须是一条**已经存在**的绝对路径(对话框只会给这种);`rawName` 要求非空、
 * 不含 `/`、不是 `.` 或 `..` —— 和渲染层 `isSaneFolderName` 同一套形状校验,挡的是「会拼出
 * 别的目录」的那几种。任何一处不合规就抛 —— 交给 IPC handler 原样让 promise 拒绝,和 mkdir
 * 失败时的表现一致,不用另开一条"半成功"的回包形状。
 */
export function createProjectInFolder(parentDir: string, rawName?: string, harnessId?: string): Project {
  const parent = realpathSync(parentDir)
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!name || name === '.' || name === '..' || name.includes('/')) {
    throw new Error('项目名称不合法')
  }
  const dir = join(parent, name)
  const reg = load()
  const existing = reg.projects.find((p) => p.kind === 'opened' && p.dir === dir)
  if (existing) {
    reg.currentProjectId = existing.id
    persist()
    return existing
  }
  mkdirSync(dir, { recursive: true })
  const engine = newLocalProjectHarness(harnessId)
  const project: Project = { id: newId('o'), name: name.slice(0, 40), kind: 'opened', dir, ...(engine ? { harnessId: engine } : {}) }
  reg.projects.push(project)
  reg.currentProjectId = project.id
  persist()
  return project
}

/** Open an existing real folder via the OS dialog; add (or reuse) it and switch to it. */
export async function openFolderProject(win: BrowserWindow, harnessId?: string): Promise<Project | null> {
  const result = await dialog.showOpenDialog(win, {
    title: '打开一个项目文件夹',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) return null
  let real: string
  try {
    real = realpathSync(result.filePaths[0]) // record the resolved real path as the authorization root
  } catch {
    return null
  }
  const reg = load()
  const existing = reg.projects.find((p) => p.kind === 'opened' && p.dir === real)
  if (existing) {
    reg.currentProjectId = existing.id
    persist()
    return existing
  }
  const engine = newLocalProjectHarness(harnessId)
  const project: Project = { id: newId('o'), name: basename(real) || real, kind: 'opened', dir: real, ...(engine ? { harnessId: engine } : {}) }
  reg.projects.push(project)
  reg.currentProjectId = project.id
  persist()
  return project
}

/**
 * 把一个**已经在盘上的**目录登记成项目,**不切过去**(magit 的 `C` 克隆完调这条)。
 *
 * 和 {@link openFolderProject} 的差别只有两处,但两处都是有意的:
 * - 不弹 dialog —— 路径是调用方(克隆)刚刚亲手造出来的,再让人挑一次是多余的一步。
 * - **不动 `currentProjectId`** —— 人是在项目 A 的 magit 里按的 `C`,切过去会把他那一屏
 *   连同没读完的 diff 一起换掉。克完只是"多了个项目",要不要进去是下一个决定。
 */
export function addFolderProject(dir: string): Project | null {
  let real: string
  try {
    real = realpathSync(dir)
  } catch {
    return null
  }
  const reg = load()
  const existing = reg.projects.find((p) => p.kind === 'opened' && p.dir === real)
  if (existing) return existing
  const engine = newLocalProjectHarness()
  const project: Project = { id: newId('o'), name: basename(real) || real, kind: 'opened', dir: real, ...(engine ? { harnessId: engine } : {}) }
  reg.projects.push(project)
  persist()
  return project
}

/**
 * 登记一个**在执行节点上**的项目(远程 harness 专用)。
 *
 * 为什么现有三条注册路径一条都用不了:`createManagedProject` 在 mac 上 mkdir、
 * `openFolderProject` 走系统文件选择器、`addFolderProject` 要 `realpathSync` —— **全都要求目录在
 * 宿主上真实存在**。而远程项目的目录在 colima VM 的 ext4 里(§8:代码跟着执行面走,宿主上没有它
 * 才是重点),所以这里:
 *  · **不 realpath、不 stat、不 mkdir** —— 路径只是一个交给执行节点的字符串,由节点侧保证存在;
 *  · **不动 `currentProjectId`** —— 同 `addFolderProject`:登记只是"多了个项目",要不要进去是下一个决定;
 *  · `kind` 记 `'opened'` —— 它不是 Selena 自己在 managedRoot 下造的目录,语义上就是"打开的一个
 *    已有目录",只不过那个目录在另一台机器上。**远程与否由 `harnessId` 判**(`isRemoteHarnessId`),
 *    不新开一种 kind:kind 说的是"谁拥有这个目录",位置轴的事归 harness 记录管。
 *
 * 拒掉三种输入:空路径、非绝对路径(执行节点上没有"相对谁"这回事)、非远程 harness
 * (`'local'` 走这条 = 登记了一个宿主上不存在的本机项目,那是纯粹的坏数据)。同一台**机器**上
 * 同一个路径已登记过就复用,不重复建 —— 哪怕那条绑的是这台机器上的另一个引擎:目录是同一个,
 * 登记两条就成了两个标签指着一棵树。它绑的引擎也不改:要换引擎是另一个动作(setProjectEngine)。
 */
export function addRemoteProject(dir: string, harnessId: string, rawName?: string): Project | null {
  const path = typeof dir === 'string' ? dir.trim() : ''
  if (!path || !path.startsWith('/')) return null
  if (!isRemoteHarness(harnessId)) return null
  const reg = load()
  const existing = reg.projects.find((p) => p.dir === path && machineKeyOf(p.harnessId) === machineKeyOf(harnessId))
  if (existing) return existing
  const name = (typeof rawName === 'string' && rawName.trim()) || basename(path) || path
  const project: Project = { id: newId('r'), name: name.slice(0, 40), kind: 'opened', dir: path, harnessId }
  reg.projects.push(project)
  persist()
  return project
}

/**
 * 重排注册表 —— 标签条的顺序就是这个数组的顺序(见 project-strip.ts 的 `stripOrder`),
 * 所以「拖一下标签」和「重新打开一个项目排到最后」到最后都落到这一条。
 *
 * 三条刻意的取舍:
 * - **按名字重排,不是插入/删除**:调用方给一份完整 id 序列,这里只认识里面已登记的那些。
 *   渲染层拿不到 dir、也造不出新项目,所以这条通道不会扩大它的权限面(S3 那条边界不动)。
 * - `ids` 里没点到名的项目**接在末尾**、彼此保持原相对顺序。正常调用给的就是全量(渲染层
 *   拿的是同一份 list),这一步只在版本不齐/并发改动时兜底。
 * - 一个都对不上就**原样不动**,免得一次废调用把整张表洗成随机序。
 */
export function reorderProjects(ids: readonly unknown[]): ProjectList {
  const reg = load()
  const byId = new Map(reg.projects.map((p) => [p.id, p]))
  const next: Project[] = []
  for (const raw of ids) {
    if (typeof raw !== 'string') continue
    const p = byId.get(raw)
    if (!p) continue // 未知 id / 同一个 id 说了两遍(第一次就 delete 掉了)
    byId.delete(raw)
    next.push(p)
  }
  if (next.length === 0) return reg
  for (const p of reg.projects) if (byId.has(p.id)) next.push(p)
  reg.projects = next
  persist()
  return reg
}

/**
 * 给项目改个名。只动注册表里那个 `name` 字段 —— **文件夹一个字节都不动**。
 *
 * 这一点对两种项目都成立,但理由不同:`opened` 的目录是用户自己的地方(改它就是在人家
 * 盘上重命名,那不该是一条快捷键干的事);`managed` 的目录名是 id 而不是名字
 * (`managedRoot()/p-xxx`,见 createManagedProject),本来就和显示名没关系。
 *
 * 空名字 / 全是空白 ⇒ 不改(回 null)。40 字上限和新建那条一致 —— 标签条上放不下的名字
 * 会被 `text-overflow` 截掉,而一个看不全的名字在切项目时等于没有名字。
 */
export function renameProject(id: string, rawName: unknown): Project | null {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!name) return null
  const reg = load()
  const p = reg.projects.find((x) => x.id === id)
  if (!p) return null
  p.name = name.slice(0, 40)
  persist()
  return p
}

/** Switch the current project. Returns true if `id` is a known project. */
export function setCurrentProject(id: string): boolean {
  const reg = load()
  if (!reg.projects.some((p) => p.id === id)) return false
  reg.currentProjectId = id
  persist()
  for (const fn of tabWatchers) fn(id)
  return true
}

/** 项目那一层比节点层多认一个值:`accountId: ''` = 明确用引擎自己的登录(见 shared/engine-binding.ts)。 */
function coerceProjectLayer(raw: unknown): LayerSettings | undefined {
  const layer = coerceLayerSettings(raw)
  return raw && typeof raw === 'object' && (raw as Record<string, unknown>)['accountId'] === '' ? { ...layer, accountId: '' } : layer
}

/** 某个项目的层级覆盖(§2.3)。缺席 = 跟随「项目所在节点 → 全局默认」。未知项目也回 undefined
 *  (和"没设过"长得一样——main/model-config.ts 的解析链本来就把它当缺席处理,不需要另一种"错误"信号)。*/
export function projectLayer(id: string): LayerSettings | undefined {
  return peek()?.projects.find((p) => p.id === id)?.layer
}

/**
 * 改一个项目的层级覆盖(§2.3/§6.5.6):主对话的账号 / 压缩窗口 / 放行名单在这个项目上怎么钉。
 * `null` = 清掉(回到跟随「项目所在节点 → 全局默认」);`raw` 过 `coerceLayerSettings` 兜底,
 * 空对象等价于没有覆盖。工具条项目药丸(§6.6)是这条口子的主要调用方。
 */
export function setProjectLayer(id: string, raw: unknown): Project | null {
  const reg = load()
  const p = reg.projects.find((x) => x.id === id)
  if (!p) return null
  const before = p.layer?.permissions
  if (raw === null) delete p.layer
  else {
    const layer = coerceProjectLayer(raw)
    if (layer) p.layer = layer
    else delete p.layer
  }
  persist()
  notifyIfPermsChanged(before, p.layer?.permissions)
  return p
}

/** 某个项目的语言服务开关(§9 第二档)。缺席 / 未知项目都回 undefined —— 都是「没表过态」。 */
export function projectLsp(id: string): ProjectLspSettings | undefined {
  return peek()?.projects.find((p) => p.id === id)?.lsp
}

/**
 * 改一个项目的语言服务开关。
 *
 * `serverId` 为 undefined = 改项目总开关;否则改那一个 server 的表态。
 * `on` 为 null = **擦掉表态**,回到「没问过」(于是下次 ⌥. 会再弹一次就地开)——
 * 这是设置页「恢复默认」要的那条路,不是 false。
 */
export function setProjectLsp(id: string, serverId: string | undefined, on: boolean | null): Project | null {
  const reg = load()
  const p = reg.projects.find((x) => x.id === id)
  if (!p) return null
  const cur: ProjectLspSettings = { ...(p.lsp ?? {}) }
  if (serverId === undefined) {
    if (on === null) delete cur.enabled
    else cur.enabled = on
  } else {
    const servers = { ...(cur.servers ?? {}) }
    if (on === null) delete servers[serverId]
    else servers[serverId] = on
    if (Object.keys(servers).length > 0) cur.servers = servers
    else delete cur.servers
  }
  if (Object.keys(cur).length > 0) p.lsp = cur
  else delete p.lsp
  persist()
  return p
}

/**
 * `dir` 是否落在 `root` 之内(含等于)—— **控制面侧的预判**。权威闸在执行节点上
 * (`harness/node/root-guard.ts` 的 `isWithinRoot`,每次 createSession 都过)。这里再算一遍,是为了
 * 不把一个注定被拒的路径派出去、换回一句只有远端才看得懂的「会话 cwd 越出沙箱根」。
 *
 * 为什么不直接 import 那一份:`node/entry.ts` 是**节点进程的入口**,顶层就拉 `ws` + http server;
 * 控制面为了一个五行的纯函数把整个节点模块图拽进来不值当。两边都用 `path.relative`(躲开
 * `startsWith` 的前缀误判:`/a` vs `/ab`),语义对齐由 projects.test.ts 里同样的用例钉住。
 */
function withinRoot(root: string, dir: string): boolean {
  const r = resolve(root)
  const d = resolve(dir)
  if (d === r) return true
  const rel = relative(r, d)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Bind a project to a harness (H3d's UI calls this) —— 并且**把它的工作目录一起搬进那台引擎的沙箱**。
 *
 * ★ 为什么绑定必须连 `dir` 一起改:远程节点有一道硬闸(`harness/node/entry.ts` 的 `sandboxDriver`),
 * 会话 cwd 必须落在它的沙箱根之内。只改 `harnessId` 不动 `dir`,拿到的就是那句
 * 「会话 cwd 越出沙箱根:/Users/…/projects/p-xxx ∉ /home/…/selena-node/work」—— 绑定看着成功了,
 * 可这个项目从此**一句话都发不出去**。这就是 H4h 现场那个报错的根。
 *
 * `remoteRoot` = 目标引擎的沙箱根。它**只能**由节点自己在 `/health` 里报(见 colima-node 的
 * `colimaCwdRoot()`:启动命令里写的是 `"$HOME"/selena-node/work`,由远端 shell 展开,mac 侧无从
 * 复现)。绑到远程却没给根 = 控制面此刻不知道该往哪搬 ⇒ **拒绝,一个字节都不改**(fail closed:
 * 宁可让人重试一次,也不要留下一条注定被拒的绑定)。
 *
 * 三种 kind 在这条路上不是一回事,判据是「那些文件在**谁的**机器上」:
 *  · `managed` —— Selena 在 userData 下建的目录,**位置是实现细节**,所以能搬:dir ← `<root>/<id>`。
 *  · `general`(日常工作台)—— 它就是 mac 上的 `~/Selena`,文件面板和 Finder 里的东西都在那儿,
 *    必须留在本机 ⇒ **仍然拒**(唯一一种双向都拒的 kind)。
 *  · `opened` —— 用户自己选的文件夹。**B5 之后双向放开**:去远程时落点用它自己的目录名
 *    (`<root>/<basename>`,人在 VM 里 `ls` 得能认出是哪个仓库),并把老家记进 `originDir`;
 *    搬回来默认回老家,没老家才要求调用方给 `localDest`。B5 之前这里硬拒,因为那时**只换登记项**,
 *    切过去就是指着一个空目录 —— 那条保护现在变成账单上的 `bindOnlyBreaks`。
 * 反向(切回本机)的判据:dir 在 mac 上真实存在 ⇒ 那是「误绑修复」,不动目录;不存在则回老家 /
 * 回 `localDest`;两者都没有 ⇒ 拒并带 `needsLocalDest`(让 UI 去挑一个落点,而不是给一句死路)。
 * 已经落在目标根内的 → 幂等,不动。
 *
 * ★ **远程 A → 远程 B 明说拒**(第一版)。以前这条是静默错的:两台 colima 的沙箱根字符串一模一样,
 * `withinRoot` 会通过、目录不动、绑定改完看着正常 —— 而文件还在 A 那台机器上。
 *
 * ★ **同一台 VM 上换一条引擎记录**(Claude Code → Codex)不是搬家:文件就在原地,只改 `harnessId`。
 * 所以这一支不要 `remoteRoot`(节点没连着也能换)、不动 `dir` / `originDir`、也没有账单可出。
 *
 * `'local'` 依旧存成 **ABSENT** —— delete 而不是写值,"unset == local" 保持唯一真相。
 *
 * ★★ **两笔账,两段式**。目录一换:
 *  · **项目文件**得真搬过去(B5 / §5.2)—— tar over ssh,默认排掉 node_modules 那类"重装就有"的
 *    目录,`.git` 一定带。`moveFiles` **默认 false**:忘了传只会「只换绑定」(看得见、可补救),
 *    而不是悄悄搬 20GB(不可撤销)。**源目录默认不删**,搬完把它报回去(`sourceLeftAt`)让人自己按。
 *  · **会话记录**在 `~/.claude/projects/<slug(cwd)>`,目录一换就落在一个没人指向的地方(历史侧栏
 *    空掉、手机端会话数变 0、CLI 自己 `--resume` 也找不着)。同机才搬(§5.5:跨机器留在原引擎,
 *    切回来还能看到),而且要**改写记录里的路径**、不可逆。
 * ⇒ 有东西要动时第一次调用**什么都不改**,只回一份 `needsConfirm` 账单(两笔都在里面);
 *   带 `confirmMigration` 再调一次才真的动(见 transcript-migrate.ts / tree-migrate.ts)。
 */
export async function setProjectHarness(
  id: string,
  harnessId: string,
  remoteRoot?: string | null,
  opts?: {
    confirmMigration?: boolean
    /** 真搬项目文件(**默认 false**:忘了传只会「只换绑定」,而不是悄悄搬 20GB)。 */
    moveFiles?: boolean
    /** 覆盖默认排除规则(会过 `sanitizeExcludes`,`.git` 无论怎么传都排不掉)。 */
    exclude?: readonly string[]
    /** 从远程搬回本机、而项目没有 `originDir` 老家时的**父目录**(由人挑)。 */
    localDest?: string
    /** 搬树的两条注入口(见 {@link TreeMoveDeps})。缺席 = 这次搬不了文件,只能换绑定。 */
    deps?: TreeMoveDeps
  }
): Promise<HarnessBindOutcome> {
  const reg = load()
  const p = reg.projects.find((x) => x.id === id)
  if (!p) return { projects: null, reason: '找不到这个项目 —— 它可能已经被移除了。' }

  const toLocal = harnessId === LOCAL_CLAUDE_HARNESS_ID
  // 调用方都先核对过,但核对那一下可能等十几秒,记录这期间会被删。不拦的话 `isRemoteHarness` 对它回 false,
  // 往下就当成「搬回本机」:目录改成 mac 上的,绑定指着一条不存在的记录。
  if (!toLocal && !harnessRecord(harnessId)) return { projects: null, reason: '没有这台节点(可能刚被删掉),绑定没动。' }
  const fromRemote = isRemoteHarness(p.harnessId) ? (p.harnessId as string) : null
  const toRemote = isRemoteHarness(harnessId) ? harnessId : null

  // 同一台 VM 上换引擎:机器没变,文件不用动。必须排在下面那道「两台机器」的闸前面。
  if (fromRemote && toRemote && fromRemote !== toRemote && machineKeyOf(fromRemote) === machineKeyOf(toRemote)) {
    p.harnessId = toRemote
    persist()
    return { projects: reg }
  }

  // ★ 方向 ③(远程 A → 远程 B):第一版明说拒,给一条能走的路。
  //   ⚠️ 这条以前是**静默错的**:两台 colima 的沙箱根字符串一模一样(都是
  //   `/home/<user>/selena-node/work`),于是 `withinRoot(remoteRoot, p.dir)` 会通过、`nextDir` 保持
  //   undefined、绑定改完看着一切正常 —— 而文件其实还在 A 那台机器上,B 那边是个空目录。
  if (fromRemote && toRemote && fromRemote !== toRemote) {
    return {
      projects: null,
      reason:
        `「${p.name}」现在在「${engineRecord(fromRemote).name}」上,直接切到「${engineRecord(toRemote).name}」` +
        '会让文件留在前一台机器上(两台的工作根路径长得一模一样,看不出区别)。先切回本机把文件搬回来,再切到那一台。'
    }
  }

  // ⚠️ 先**算**出要改成什么,一个字节都别动 —— 下面可能要停下来问人(needsConfirm)。而 `load()`
  //    交回来的是进程内那份**权威对象**:在人点头之前改它,这个没被确认过的改动就留在内存里了,
  //    之后任何一次 persist()(别处的项目重命名、切当前项目…)都会顺手把它写下去。
  let nextDir: string | undefined // undefined = 目录不动
  let nextHarness: string | null // null = 抹掉这个字段(unset == local)
  let nextOrigin: string | null | undefined // undefined = 不动,null = 抹掉,string = 记下老家

  if (toRemote) {
    if (!remoteRoot || !isAbsolute(remoteRoot)) {
      return { projects: null, reason: '拿不到那台节点的工作根目录(它得先起得来并报一次健康)—— 绑定没动,过一会儿再切一次。' }
    }
    if (!withinRoot(remoteRoot, p.dir)) {
      if (p.kind === 'general') {
        return {
          projects: null,
          reason: `「${p.name}」就是这台 Mac 上的 ~/${GENERAL_FOLDER_NAME},文件面板里的东西都在那儿,它得留在本机。要在远端干活,新建一个项目再切节点,或者用下面「登记一个远端项目」。`
        }
      }
      if (p.kind === 'opened') {
        // ★ B5 放开:以前这里硬拒(「那台引擎看不到它」)—— 因为当时只换登记项、文件不跟着搬,
        //   切过去就是指着一个空目录。现在文件能真搬了,落点用**它自己的目录名**而不是 `p.id`:
        //   人在 VM 里 `ls` 时要能认出那是哪个仓库,`p-1712…` 认不出来。
        const name = treeName(p.dir)
        if (!name) return { projects: null, reason: `「${p.name}」的目录路径(${p.dir})看不出目录名,没法在那台节点上定落点。` }
        nextDir = join(remoteRoot, name)
        nextOrigin = p.originDir ?? p.dir // 记住老家 —— 不然搬回来时无从知道它原来在哪
      } else {
        nextDir = join(remoteRoot, p.id) // managed:位置是实现细节,目录名用 id 就够
      }
    }
    nextHarness = harnessId
  } else if (fromRemote) {
    // 从远程切回来:`dir` 此刻是**执行节点上的**路径。
    if (p.kind === 'managed' || p.kind === 'general') {
      const back = p.kind === 'general' ? generalDir() : join(managedRoot(), p.id)
      if (p.dir !== back) nextDir = back
    } else if (existsSync(p.dir)) {
      // 「本机文件夹被误绑到远程」那种:dir 本来就是真实的 mac 路径 ⇒ 切回来正是**修复**,不动目录。
      nextOrigin = null
    } else if (p.originDir) {
      nextDir = p.originDir // 有老家:默认回老家(空不空由下面那笔账判)
      nextOrigin = null
    } else if (opts?.localDest && isAbsolute(opts.localDest)) {
      const name = treeName(p.dir)
      if (!name) return { projects: null, reason: `那台节点上的路径(${p.dir})看不出目录名,没法决定搬回本机放哪。` }
      nextDir = join(opts.localDest, name)
      nextOrigin = null
    } else {
      return {
        projects: null,
        reason:
          `「${p.name}」登记的是那台节点上的目录(${p.dir}),这台 Mac 上没有它,而且它没在本机待过 ——` +
          '我不知道该把它放哪。先挑一个本机目录当落点,再切回来。',
        needsLocalDest: true
      }
    }
    nextHarness = toLocal ? null : harnessId
  } else if (toLocal) {
    nextHarness = null
  } else {
    nextHarness = harnessId // 本机语义的其它 harness(将来的就地引擎):不动 dir
  }

  // ── 第一段:这次要动的**两笔账**(只看不动)──────────────────────────────────
  //
  // 会话记录那笔在 `~/.claude/projects/<slug(cwd)>` 下,项目文件那笔在 `dir` 下面 —— 两笔独立,
  // 一笔搬得动不代表另一笔搬得动,所以分开算、分开报。
  const exclude = sanitizeExcludes(opts?.exclude ?? DEFAULT_TREE_EXCLUDES)
  const fromEngine = engineRecord(p.harnessId)
  const toEngine = engineRecord(nextHarness ?? LOCAL_CLAUDE_HARNESS_ID)
  // 「只支持同种引擎的迁移」:会话记录是**引擎自己的**格式(三轴模型的运行时轴)。把 Claude 的
  // jsonl 搬进另一种运行时的仓库位置,不是迁移,只是换个地方藏起来 —— 那种情况就留在原处,
  // 但**必须说出来**(needsConfirm.sameRuntime=false),否则人会以为历史跟过去了。
  const sameRuntime = fromEngine.runtime === toEngine.runtime
  // ★ §5.5 拍板:**跨机器不搬会话**。B4.5 之后远程项目的历史是走 RPC 去那台机器读的,把宿主
  //   `~/.claude/projects/<slug>` 搬到一个没人指向的新 slug 是纯粹的可见性损失 —— 留在原引擎上,
  //   切回来还能看到。账单里说这句话(crossMachine),而不是让人以为历史跟着过去了。
  const crossMachine = fromEngine.location !== 'local' || toEngine.location !== 'local'
  const plan = nextDir ? planSessionMigration(p.dir, nextDir) : null
  const willMoveSessions = plan !== null && plan.files > 0 && sameRuntime && !crossMachine

  // 目标路径已经被登记表里**另一个项目**占着 —— 搬过去就是两个项目共用一棵树。
  // 按机器比:占着它的那个项目绑的是同一台机器上的另一个引擎,也一样是共用。
  const clash = nextDir
    ? (reg.projects.find((x) => x.id !== p.id && x.dir === nextDir && machineKeyOf(x.harnessId) === machineKeyOf(nextHarness))?.name ?? null)
    : null
  const tree =
    nextDir !== undefined
      ? await surveyTree({
          kind: p.kind,
          from: p.dir,
          to: nextDir,
          fromRemote,
          toRemote,
          exclude,
          clash,
          deps: opts?.deps
        })
      : null

  const treeHasContent = tree !== null && (tree.files > 0 || tree.exFiles > 0)
  if (!opts?.confirmMigration && ((plan !== null && plan.files > 0) || treeHasContent)) {
    return {
      projects: null,
      needsConfirm: {
        from: plan?.from ?? p.dir,
        to: plan?.to ?? (nextDir as string),
        sessions: plan?.sessions ?? 0,
        files: plan?.files ?? 0,
        hasMemory: plan?.hasMemory ?? false,
        fromEngine: fromEngine.name,
        toEngine: toEngine.name,
        sameRuntime,
        crossMachine,
        ...(tree ? { tree } : {})
      }
    }
  }

  const wantMove = opts?.moveFiles === true && tree !== null && !tree.blocked
  if (tree?.bindOnlyBreaks && !wantMove) {
    return { projects: null, reason: tree.bindOnlyBreaks + (tree.blocked ? ` 而且这次也搬不了:${tree.blocked}` : '') }
  }

  // ── 并发守卫:上面 await 过,期间别人可能改过这条记录 ─────────────────────────
  //
  // 「先算后改」这条纪律在异步化之后必须补这一道:算的时候看到的 `dir`/`harnessId` 和现在不一样,
  // 就说明另一条路径(重命名、切引擎、注册表从磁盘重载)插进来了 —— 这时把算好的 `nextDir` 写下去
  // 是拿一份过期的前提去覆盖新事实。中止并说清楚,让人再切一次(那一次会重新算)。
  const now = load()
  const p2 = now.projects.find((x) => x.id === id)
  if (!p2 || p2 !== p || p2.dir !== p.dir || (p2.harnessId ?? null) !== (p.harnessId ?? null)) {
    return { projects: null, reason: '这个项目在刚才那几秒里被改过了(或被移除了)—— 为了不覆盖那次改动,这次切换中止了。再切一次。' }
  }

  if (nextDir) p.dir = nextDir
  if (nextOrigin === null) delete p.originDir
  else if (nextOrigin !== undefined) p.originDir = nextOrigin
  if (nextHarness === null) delete p.harnessId
  else p.harnessId = nextHarness
  persist()

  // ★ 顺序:**先落绑定,再搬东西**。反过来的失败模式更坏 —— 文件/会话已经到了新位置而
  //   projects.json 没写成功,那些东西就落在一个没人指向的目录里,而且再切一次也搬不回来
  //   (那时旧路径已无从得知)。这个顺序下最坏是「绑定新了、东西只搬了一半」,而下面这两份
  //   账(filesMoved / migrated)会把它原样报出去。
  let filesMoved: TreeMoveDone | undefined
  let sourceLeftAt: string | undefined
  if (wantMove && tree) {
    const r =
      tree.direction === 'local'
        ? await moveLocalTree(tree.from, tree.to, exclude)
        : await (opts?.deps as TreeMoveDeps).moveRemote(tree.direction === 'in' ? (toRemote as string) : (fromRemote as string), {
            direction: tree.direction,
            localPath: tree.direction === 'in' ? tree.from : tree.to,
            remotePath: tree.direction === 'in' ? tree.to : tree.from,
            exclude
          })
    filesMoved = { ok: r.ok, files: r.files, bytes: r.bytes, ...(r.error ? { error: r.error } : {}), ...(r.stderr ? { stderr: r.stderr } : {}) }
    // 源还在吗。跨机器的 tar 是**复制**,源一定还在;同机 rename 走完源就没了(带排除规则时
    // 会退回 tar 复制,那时源目录里剩着被排除的东西 —— 也算"还在",人有权决定删不删)。
    if (r.ok && (tree.direction === 'out' || existsSync(tree.from))) {
      sourceLeftAt = tree.from
      rememberMovedSource(p.id, { path: tree.from, harnessId: tree.direction === 'out' ? fromRemote : null, projectName: p.name })
    }
    // B5b:项目**自己文件里**写死的旧绝对路径,搬完之后得有机会跟着改(`.claude/settings.local.json`
    // 的 allow 规则、`.vscode` 的 cwd、文档里的指引)。这里只**记下这次是从哪搬到哪** —— 扫和改
    // 是人点了之后的第二个独立动作,理由见 `path-rewrite.ts` 顶注 ①。
    // 只在 `r.ok` 时记:搬失败的话新位置上根本没有可改的文件,留个入口只会让人去点一个空结果。
    if (r.ok) rememberMovedPaths(p.id, { from: tree.from, to: tree.to })
  }

  const migrated = willMoveSessions && plan ? migrateSessions(plan.from, plan.to) : null

  // B5.1:命令历史(`~/.claude/history.jsonl`)按**绝对路径**记着每条命令属于哪个项目,换了
  // 目录不改就永久错了。三处和上面那笔会话账刻意不一样:
  //  · **不看 `plan.files`** —— 一条会话记录都没有的项目,命令历史里照样可能有几十行(在终端里
  //    直接 `claude` 敲过的那些)。会话树空 ≠ 这件事没得做。
  //  · **不进确认账单** —— 它是**修正**,不是搬走或删掉东西(唯一的动作是把一个字段从一条失效
  //    路径改成有效路径),而确认前那一屏已经很密(拍板 H-1 第 2 条同一个理由)。改完报在结果里。
  //  · 跨机器 / 跨运行时**不改**,和「不搬会话」同一条理由:宿主这份 history 记的是**在宿主上
  //    敲过的命令**,VM 里的 CLI 有它自己的一份。留在原处的那份才是真的。
  //
  // ⚠️ 和 `willMoveSessions` 里那个 `&& sameRuntime` 一样,这一整条在**今天的引擎表下恒不触发**:
  //    `nextDir` 只在 `toRemote` / `fromRemote` 两支里被赋值,而那两支必然有一端不在本机
  //    ⇒ `crossMachine` 恒为 true。真正会用到它的是「项目在宿主上改名/移动」(§5.5.6 说的那种
  //    同机换目录),而那个功能今天还不存在 —— 判据和实现先摆在这儿,免得那天到了又去重新推一遍
  //    「history.jsonl 该不该跟着改、怎么改」。**能被单测钉住的那一半是反面**(跨机器时一个字节
  //    不动),正面靠 `transcript-migrate.test.ts` 直接测 `fixHistoryProject`。
  const historyFixed = plan && sameRuntime && !crossMachine ? fixHistoryProject(plan.from, plan.to) : null

  // ── 换了目录、却一个文件都没搬:把**为什么**带回去 ────────────────────────────
  //
  // 走到这里且 `filesMoved` 为空只有两种成因:`tree.blocked`(搬不了,连按钮都没给),
  // 或者这次调用没带 `moveFiles: true`(人选了「只换绑定」——**也包括根本没被问过**)。
  // 后者里藏着最容易误读的一支:源目录空/不存在 ⇒ `treeHasContent` 为假 ⇒ 上面那个
  // `needsConfirm` 分支整个跳过 ⇒ 一次调用直通到底,人从没见过账单,却收到一句
  // 「这次只换了绑定,文件没动」。2026-08-25 现场就是这一支(源 `~/workspace/colima_proj`
  // 从来没被创建过),而唯一能解释它的那句 `blocked`/账单永远不会显示。
  //
  // 判据顺序 = 「哪句话更接近根因」:blocked 最硬(它解释了为什么连选择都没有),再是
  // 源里没东西(它解释了为什么没弹账单),最后才是"你自己选的"。
  let bindOnly: string | undefined
  if (nextDir && !filesMoved && tree) {
    bindOnly = tree.blocked
      ? tree.blocked
      : tree.srcMissing
        ? `而且**没有东西可搬**:源目录「${tree.from}」根本不存在(所以刚才也没问你搬不搬)—— 你的文件要么早就在新位置,要么在别处。`
        : tree.files === 0 && tree.exFiles === 0
          ? `不过源目录「${tree.from}」是空的,本来也没东西可搬。`
          : `你选的是「只换绑定」—— ${tree.files} 个文件还在「${tree.from}」。`
  }

  return {
    projects: reg,
    ...(nextDir ? { movedTo: nextDir } : {}),
    ...(filesMoved ? { filesMoved } : {}),
    ...(bindOnly ? { bindOnly } : {}),
    ...(sourceLeftAt ? { sourceLeftAt } : {}),
    ...(migrated
      ? { migrated: { moved: migrated.moved, rewritten: migrated.rewritten, kept: migrated.kept, failed: migrated.failed } }
      : {}),
    // 0 行改动且没出错 = 这个项目在命令历史里没留下过东西,不值得占界面上一句话。
    ...(historyFixed && (historyFixed.changed > 0 || historyFixed.error) ? { historyFixed } : {})
  }
}

/**
 * 项目文件那笔账 —— 「从哪到哪、多少个文件、什么不搬、搬不搬得了」。**只看不动**。
 *
 * 两端各问一次:源那边**有什么**、目标那边**空不空**。目标非空一律不搬(tar 解包到非空目录会
 * 静默合并、同名直接覆盖 —— 那是 `transcript-migrate` 「同名一律不覆盖」的同一条纪律,只是这里
 * 没有逐文件比对的机会,所以整棵树一起拒)。
 */
async function surveyTree(a: {
  kind: ProjectKind
  from: string
  to: string
  /** 源在哪台远程引擎上(null = 本机)。 */
  fromRemote: string | null
  /** 目标在哪台远程引擎上(null = 本机)。 */
  toRemote: string | null
  exclude: string[]
  /** 目标路径已经被别的项目占着的话,它的名字。 */
  clash: string | null
  deps?: TreeMoveDeps
}): Promise<TreeMoveAsk> {
  const direction: TreeMoveAsk['direction'] = a.toRemote ? 'in' : a.fromRemote ? 'out' : 'local'
  const src = a.fromRemote
    ? ((await a.deps?.statRemote(a.fromRemote, a.from, a.exclude)) ?? null)
    : await statLocalTree(a.from, a.exclude)
  // 目标只关心"存在/空不空",所以不带排除规则问(带了会把一个只剩 node_modules 的目录说成空的)。
  const dst = a.toRemote ? ((await a.deps?.statRemote(a.toRemote, a.to, [])) ?? null) : await statLocalTree(a.to, [])

  let blocked: string | undefined
  if (direction !== 'local' && !a.deps) {
    blocked = '这次没接上搬运通道(main 内部没把它递进来)—— 只能换绑定。'
  } else if (!src) {
    blocked = `问不出「${a.from}」里有什么(那台机器可能没在跑)—— 这次只能换绑定。`
  } else if (!dst) {
    blocked = `问不出目标「${a.to}」是空的还是有东西 —— 不敢往里搬。`
  } else if (!dst.empty) {
    blocked = `目标目录里已经有东西了(${a.to})—— 我不会往里面盖。先把它清空或改名,再切一次。`
  } else if (a.clash) {
    blocked = `那个位置已经登记给项目「${a.clash}」了 —— 两个项目共用一棵树只会互相覆盖。`
  }

  // 「只换绑定」这条路走不通的唯一情形:你自己选的文件夹要去远程,而那边是空的(见 TreeMoveAsk)。
  const bindOnlyBreaks =
    a.kind === 'opened' && direction === 'in' && !(dst && !dst.empty)
      ? `「只换绑定」在这里会让项目指着那台节点上一个空目录(${a.to}),之后每一句话都在空仓库里跑。`
      : undefined

  return {
    direction,
    from: a.from,
    to: a.to,
    files: src?.files ?? 0,
    bytes: src?.bytes ?? 0,
    exFiles: src?.exFiles ?? 0,
    exBytes: src?.exBytes ?? 0,
    exDirs: src?.exDirs ?? [],
    links: src?.links ?? 0,
    truncated: src?.truncated ?? false,
    exclude: a.exclude,
    // `src` 为 null(问不出来)时**不报 srcMissing** —— 那是 `blocked` 的事,而"问不出来"
    // 和"确认它不存在"是两回事,别把前者说成后者。
    ...(src && !src.exists ? { srcMissing: true } : {}),
    ...(blocked ? { blocked } : {}),
    ...(bindOnlyBreaks ? { bindOnlyBreaks } : {})
  }
}

/**
 * Resolve a project id to its directory (ensuring Selena-owned dirs exist). Null if unknown.
 *
 * ⚠️ **远程 harness 的项目走另一条语义**(设计文档 §8「代码跟着执行面走」):它的 `dir` 是
 * **执行节点上的路径**(colima VM 里的 ext4 路径),mac 上本就**不存在** —— 那正是躲开宿主上的文件扫描
 * 扫描的全部意义。所以对这种项目:
 *  · **不 `existsSync`** —— 否则每次都判成「目录被移走了」,`runTurn` 的 FAIL CLOSED 分支会把
 *    每一句话都拒掉(这就是 H4g 承载验通了、但从 app 里一句话都发不进 colima 的原因);
 *  · **不 `mkdirSync`** —— 那会在 mac 上凭空造出一个同名空目录,既误导人、又把本该只在 VM 里的
 *    路径落在宿主 FS 上。
 * 目录在**执行节点侧**保证存在(见 `harness/node/headless-query-driver.ts` 起会话前的 mkdir)。
 */
export function dirForProject(id: string): string | null {
  const reg = load()
  const p = reg.projects.find((x) => x.id === id)
  if (!p) return null
  if (isRemoteHarness(p.harnessId)) return p.dir // 执行节点上的路径,宿主不校验、不创建
  if (p.kind === 'managed' || p.kind === 'general') mkdirSync(p.dir, { recursive: true })
  else if (!existsSync(p.dir)) return null // an opened folder that has since vanished
  return p.dir
}

/** Which harness runs this project's turns — 'local' if unset or unknown (safety net: a
 *  missing/dangling binding must never block the built-in local Claude Code). */
export function harnessForProject(id: string): string {
  const reg = load()
  return reg.projects.find((x) => x.id === id)?.harnessId ?? LOCAL_CLAUDE_HARNESS_ID
}

/** True iff `id` names the singleton daily workspace (日常工作台). Drives the neutral,
 *  files-first UX + the non-website system-prompt append for its sessions. */
export function isGeneralProject(id: string): boolean {
  const reg = load()
  return reg.projects.some((p) => p.id === id && p.kind === 'general')
}

/**
 * The current project's directory — the cwd for new sessions / preview / dev server.
 * `null` = **当前项目的目录此刻解析不出来**(用户自己选的文件夹被移走 / 外置盘没挂 / 权限框
 * 点了不允许)。调用方必须 FAIL CLOSED,见下。
 *
 * ⚠️ **绝不回退到别的项目**。这里原来是
 * `dirForProject(current) ?? dirForProject(projects[0].id) ?? managedRoot()`,而 `projects[0]`
 * **恒是日常工作台** —— 于是「当前项目的目录不在了」被静默翻译成「日常工作台的目录」,后果是
 * 一整串张冠李戴:历史侧栏列出 `~/Selena` 的会话(2026-08-25 现场:colima_proj 的侧栏里全是
 * 日常工作台的 49 段)、`agent:session-delete` **删掉日常工作台的那一段**、`runTurn` 拿着
 * A 项目的 `harnessId` 配 B 项目的 cwd 去开会话。三样都在界面上看不出来。
 *
 * 这和 {@link dirForRequest} 白纸黑字立的那条 FAIL CLOSED 是同一条纪律 —— 它在自己那一层
 * 拒了未知 id,却调了一个在下一层偷偷回退的函数,纪律是断的。现在两层同口径。
 */
export function currentProjectDir(): string | null {
  const reg = load()
  return dirForProject(reg.currentProjectId)
}

/** The current project's id. */
export function currentProjectId(): string {
  return load().currentProjectId
}

// ─────────────────────────────────────────────────────────────────────────────
// 标签条上摆着哪几个项目 —— 渲染层的状态,这儿存一份副本。
// ─────────────────────────────────────────────────────────────────────────────
//
// 注册表里的项目分两档:**注册过的**(全量,`load().projects`)和**打开着的**(标签条上
// 那几个)。后一档只存在于渲染层(`useProjects` 的 `openProjectIds` → localStorage),
// 主进程没有读者 —— 直到手机也要问这个问题:2026-10-14 用户说得很直白,
// 「在手机端我不关心客户端当前项目是哪个,我更关心当前已经打开了哪几个项目,因为当前打开的
// 这些项目是我当前正在并行进行中的项目」。
//
// ⚠️ `null` 和 `[]` 不是一回事:
//  · `null` = 渲染层**还没告诉过我**(窗口还没挂上 / 这个版本的渲染层不发这条)。
//  · `[]`   = 渲染层说了"一个都没开" —— 实际上不会发生(`reconcileOpen` 保证「日常」和
//            当前项目永远在里面),但真收到了就照直转述,不替它改成"全量"。
// 下游(手机)只有拿到 `null` 时才退回"全量平铺"。把两者合并成空数组的话,一个暂时为空的
// 真实状态会被读成"不知道",于是手机上悄悄多出一堆早就关掉的项目 —— 那正是要修的症状。
let openIds: string[] | null = null

/** 渲染层报上来的标签条内容(按条上的顺序)。只记,不校验 id —— 校验在读的那头做。 */
export function setOpenProjectIds(ids: readonly string[]): void {
  openIds = [...ids]
  for (const fn of tabWatchers) fn(null)
}

/** 标签条上的项目变了(`null`),或者切到了某个项目(它的 id)。 */
const tabWatchers = new Set<(current: string | null) => void>()
export function onProjectTabs(fn: (current: string | null) => void): () => void {
  tabWatchers.add(fn)
  return () => tabWatchers.delete(fn)
}

/** 标签条上那几个项目的 id,按条上的顺序;`null` = 渲染层还没说过(见上)。 */
export function openProjectIds(): string[] | null {
  return openIds ? [...openIds] : null
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-request project resolution (multi-project tabs).
// ─────────────────────────────────────────────────────────────────────────────
//
// "Which project is this request about?" used to be answered by ONE process-global
// (`currentProjectId`), which made a resident background editor pane a data-corruption
// hazard: an auto-save flush from project A that lands after the user switched to B
// resolved A's relative path inside B's directory. So the project became a REQUEST
// PARAMETER, and these two are how main resolves it.

/**
 * Resolve an OPTIONAL renderer-supplied project id to a directory.
 *   absent/empty → the CURRENT project ("whatever is on screen" — the compat path,
 *                  and ONLY legitimate for stateless reads; see the rule below).
 *                  ⚠️ 这一支也可能是 null:{@link currentProjectDir} 现在只解析当前项目,
 *                  它的目录不在了就回 null,**不再退到 `projects[0]`(= 日常工作台)**。
 *   known id     → that project
 *   unknown/gone → null.  FAIL CLOSED — never silently fall back to current, since a
 *                  stale id resolving to "current" is exactly the cross-project
 *                  clobber this whole mechanism exists to kill.
 *
 * RULE: channels with a lifecycle or that stamp an id (fs:watch/unwatch pairs,
 * terminal:start stamping Term.projectId, preview:start-dev keying a dev server) MUST
 * be called with an explicit id — resolving `undefined` at two different moments can
 * key the start and the stop differently and leak the resource. The fallback is for
 * one-shot reads only.
 */
export function dirForRequest(projectId?: unknown): string | null {
  if (typeof projectId !== 'string' || !projectId) return currentProjectDir()
  return dirForProject(projectId)
}

/** The id a request resolves to — for keying watchers / dev servers. '' if unknown.
 *  Keys must be built from the RESOLVED id, or `undefined` and the current project's
 *  own id would mint two entries for one directory. */
export function idForRequest(projectId?: unknown): string {
  if (typeof projectId !== 'string' || !projectId) return currentProjectId()
  const reg = load()
  return reg.projects.some((p) => p.id === projectId) ? projectId : ''
}

/** The harness a request resolves to — mirrors idForRequest's resolution (absent → current
 *  project; unknown id → 'local'). Keep this aligned with how the cwd is resolved so a
 *  turn's engine and its directory always come from the SAME project. */
export function harnessForRequest(projectId?: unknown): string {
  const id = idForRequest(projectId)
  return id ? harnessForProject(id) : LOCAL_CLAUDE_HARNESS_ID
}

/**
 * 「这个绝对路径是哪台**远程** harness 上的?」—— 不是远程项目里的路径就回 null。  (§8.2 / H7)
 *
 * ★ 为什么要有它:git 那一层(`git-run.ts:runOnce`、`git-ipc.ts` 里九十来处取 dir)手上只有一个
 *   `cwd` 字符串,没有 projectId。要让它们认得「这条 git 该在 VM 里跑」,只有两条路:
 *     (a) 给 `GitRunOpts` 加一个 harnessId —— 那要改九十多个调用点,而漏掉任何一个都是
 *         **静默**走本机、对着一个不存在的路径报 ENOENT;
 *     (b) 就是这一条:按 projects 表里远程项目的 `dir` 做前缀匹配。
 *   选 (b)。它挡住的是「本来该本机跑却被判成远程」这类歧义:远程项目的 `dir` 是 **VM 内**的
 *   绝对路径,mac 上不存在,不可能和本机项目撞。
 *
 *   ⚠️ **但它挡不住「两台远程机器之间」的歧义**(B9,2026-08-29 实测):两台 colima VM 用同一套
 *      镜像、同一个用户名时,`/home/x/work/app` 在两台上都存在也都可以各开成一个项目 ——
 *      这时光看路径**说不出是哪一台**。原来的实现靠 `p.dir.length > best.dir.length` 那个
 *      严格不等静默留下了**先注册的那台**,于是 B 项目的命令跑到了 A 那台 VM 上。
 *      现在的规矩是:**给了 `onHarness` 就只在那台上找;没给而两台都匹配,回 null 不猜。**
 *      「哪台」按机器算,不按记录算:同一台 VM 上 Claude Code 和 Codex 各有一条记录,同一条路径
 *      在它俩下面是同一个文件,不算歧义。
 *
 * ⚠️ 前缀比较用 `dir + '/'`(外加 `=== dir` 那一支),不能裸 `startsWith(dir)`:
 *    `/work/app` 会把 `/work/app-old` 一起吃掉,而那可能是**另一个**项目、甚至是本机项目。
 * ⚠️ 分隔符写死 `'/'` 而不是 `path.sep`:这些 `dir` 是**执行节点(Linux)**上的路径,它的分隔符
 *    属于那台机器,不属于跑这行代码的这台。今天两者都是 `/`,但理由不能记错。
 * ⚠️ 匹配最长的那条。嵌套项目(把子目录也开成一个项目)时,短的那条会先命中却指错 harness。
 * ⚠️ 走 {@link peek} 而**不是** `load()`:见 peek 自己那段注释 —— 一条 git 不该有建目录、写文件的
 *    副作用,而 `runOnce` 每条命令都会问到这儿来。
 */
export function remoteHarnessForPath(abs: unknown, onHarness?: string | null): string | null {
  return remoteTargetForPath(abs, onHarness)?.harnessId ?? null
}

/**
 * 「这条绝对路径**是不是**某台远程机器上的项目路径?」—— 只回是非,不回哪一台。
 *
 * ★ 为什么要和 {@link remoteHarnessForPath} 分开(B9 的连带):那一位在**说不清是哪台**时
 *   回 null(见它下面那段取舍)。而这里的调用方问的是另一个问题 —— 它们拿它当**闸**:
 *     · `terminal.ts` 的「远程路径不许在这台 mac 上跑」;
 *     · `preview-ipc.ts` 的「远程项目要不要按转发口再查一道」;
 *     · `git-ipc.ts` 那两处分支。
 *   对闸来说,「分不清是哪一台」**绝不能**等于「那就不是远程」—— 那是把拦截变成放行。
 *   所以这一位只要**有任何一台**匹配就回 true,歧义照样 true。
 */
export function isRemoteProjectPath(abs: unknown): boolean {
  if (typeof abs !== 'string' || !abs) return false
  const reg = peek()
  if (!reg) return false
  return reg.projects.some(
    (p) =>
      !!p.harnessId &&
      isRemoteHarness(p.harnessId) &&
      (abs === p.dir || abs.startsWith(p.dir + '/'))
  )
}

/**
 * 同 {@link remoteHarnessForPath},但**连项目根一起回** —— 判据、边界、坑全都一样,看那一份注释。
 *
 * 给了 `onHarness` 而且那台机器上有这条路径,回的 `harnessId` 就是 `onHarness` 本身,哪怕占着这个
 * 目录的项目绑的是同机的另一条记录:调用方接着会拿它去问按记录存的东西(run-ipc 的宿主执行开关),
 * 那必须是它自己这个项目的记录。
 *
 * ★ 为什么要多这一个出口:节点的 `fs.*` 那组 RPC 收的是 `root` + **项目内相对路径**
 *   (见 `main/harness-fs.ts` 对 `NodeRpcRequest` 的说明),所以只知道"这是 colima 上的"
 *   还不够 —— 还得知道拿哪个根去减,才能把 `/home/x/proj/src/a.ts` 换成 `src/a.ts`。
 *   `git.run` / `raw.*` 那批收绝对路径,所以它们只要 harnessId 就够,这也是为什么原来只有一个出口。
 *
 * ⚠️ 两个出口**必须共用这一份实现**。分成两份的表现是:某天有人给其中一份加了 `homeDir` 的
 *    兜底/改了最长匹配,而另一份没跟上 —— 于是"这条 git 在 VM 里跑"和"这个文件在 VM 里读"
 *    对同一条路径给出不同答案,而两者都不报错。
 */
export function remoteTargetForPath(
  abs: unknown,
  onHarness?: string | null
): { harnessId: string; root: string } | null {
  if (typeof abs !== 'string' || !abs) return null
  const reg = peek()
  if (!reg) return null
  // 提示的是本机或查不到的记录时 `onKey` 是 null,和任何远程项目都对不上 ⇒ 回 null,正是要的。
  const onKey = onHarness ? machineKeyOf(onHarness) : null
  let best: { dir: string; harnessId: string; machine: string | null } | null = null
  /** 有一条和 `best` 一样长、但在**另一台机器**上 —— 就是歧义(B9)。 */
  let rival = false
  for (const p of reg.projects) {
    const harnessId = p.harnessId
    if (!harnessId || !isRemoteHarness(harnessId)) continue
    if (abs !== p.dir && !abs.startsWith(p.dir + '/')) continue
    const machine = machineKeyOf(harnessId)
    // 给了提示就**只在那台**上找:调用方手里有项目记录时,答案是已知的,不该再按路径猜。
    if (onHarness && machine !== onKey) continue
    if (!best || p.dir.length > best.dir.length) {
      best = { dir: p.dir, harnessId, machine }
      rival = false
    } else if (p.dir.length === best.dir.length && machine !== best.machine) {
      rival = true
    }
  }
  // ⚠️ 歧义时**不猜**(B9,2026-08-29 实测):同一条绝对路径在两台机器上都是项目根时,
  //    原来这儿靠 `>` 的严格不等静默保留了**先注册的那个** —— 于是 B 项目的命令跑到了
  //    A 那台 VM 上(⑥ 号探针撞 EADDRINUSE 才发现)。回 null 是刻意的取舍:
  //    上层会把它当成"不是远程路径"从而失败,而失败远好过**把文件写到另一台机器上**。
  //    要消除这个 null,调用方把 `onHarness` 传上来即可 —— 手上有 projectId 的都能传。
  if (best && rival) return null
  return best ? { harnessId: onHarness || best.harnessId, root: best.dir } : null
}

/**
 * Remove a project from the REGISTRY only — never touches the disk (the folder and its
 * `~/.claude/projects/<slug>` transcripts stay byte-for-byte). Refuses the daily
 * workspace (it is the guaranteed landing place). Removing the current project falls
 * back to 日常. Returns the new list, or null if `id` isn't removable/known.
 */
export function removeProject(id: string): ProjectList | null {
  const reg = load()
  const idx = reg.projects.findIndex((p) => p.id === id)
  if (idx < 0 || reg.projects[idx].kind === 'general') return null
  reg.projects.splice(idx, 1)
  if (reg.currentProjectId === id) {
    const general = reg.projects.find((p) => p.kind === 'general')
    reg.currentProjectId = general?.id ?? reg.projects[0]?.id ?? GENERAL_PROJECT_ID
  }
  persist()
  return reg
}
