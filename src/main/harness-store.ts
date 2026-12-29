// ─────────────────────────────────────────────────────────────────────────────
// 引擎实例表 —— 那张「有哪几台 harness」的表,住在磁盘上。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// B1 之前它是 `shared/harness.ts` 里一个硬编码常量数组(`KNOWN_HARNESSES`),于是
// **加一台引擎 = 改一行源码再重新打包** —— 这就是「在设置页里能看却不能操作」的根。
// 现在它是 `userData/harnesses.json`,由设置页增删(IPC 在 B3)。
//
// ── 为什么在 main 而不在 shared ──────────────────────────────────────────────
// 查表的**全部**在主进程:`projects.ts`(dir 是本机路径还是节点路径)、`fs-ipc.ts`、
// `harness-ipc.ts`、`harness/registry.ts`(按记录建 driver)。手机端只用常量 id 字符串,
// renderer 拿到的是 IPC 回来的**纯值**。原来「表得放 shared,否则 projects.ts 会把 driver +
// SDK 链拉进模块图」的顾虑在这里自动消失 —— 本模块只依赖 `electron.app` + `store-file`,
// 和 registry 是两个模块。
//
// ── 三条刻意的取舍 ───────────────────────────────────────────────────────────
//  · **没有 enabled 开关**(§8 拍板 A)。「临时禁用一台引擎」会在每个选择器和每条 fail-safe
//    路径上多一个分支,而它真正想解决的「我不想再往本机放新项目」由 `isDefault` 指向别处满足。
//  · **本机那条不可删、身份不可改**,但名字和模型覆盖照样能改。它是整套抽象的安全网:
//    任何拿不到有效 harness 的地方都落到它身上。
//  · **表坏了就只剩本机那一条**,不做逐行抢救。`readJson` 已经把坏文件另存 `.corrupt` 留痕,
//    而一台连不上的引擎留在选择器里,比它消失更难查(点一下才炸,炸在哪都不好说)。

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { createWriter, readJson } from './store-file'
import { notifyIfPermsChanged } from './agent-perm-events'
import { ENGINES } from '../shared/engines'
import { localNodeOf } from '../shared/engine-binding'
import {
  DEFAULT_HARNESS_LOCAL_PORT,
  HARNESS_VM_PORT,
  LOCAL_CLAUDE_HARNESS_ID,
  MAX_HARNESS_NAME_LEN,
  coerceHarness,
  coerceVmSpecStrict,
  isReservedLocalPort,
  isValidHarnessId,
  sameVm,
  vmKeyOf,
  type Harness,
  type HarnessPatch,
  type HarnessRuntime
} from '../shared/harness'

// `HarnessPatch` 从 shared 来(IPC 两头共用一个形状),这里 re-export 是为了让既有调用点的
// import 路径不动 —— 它本来就是本模块对外接口的一部分。
export type { HarnessPatch }

function file(): string {
  return join(app.getPath('userData'), 'harnesses.json')
}

/**
 * 内建的本机引擎 —— **唯一一条写死在源码里的记录**,也是整套抽象的兜底。
 *
 * 它的身份(id / runtime / location)在任何情况下都是这三个值:表里没有它就补上,表里那条
 * 身份被人手改坏了就盖回去。名字例外 —— 那是纯展示,用户改了就尊重。
 */
export const BUILTIN_LOCAL_HARNESS: Harness = {
  id: LOCAL_CLAUDE_HARNESS_ID,
  name: '本机 Claude Code',
  runtime: 'claude-code',
  location: 'local',
  builtin: true
}

/**
 * 首次启动时顺手种上的 colima 那条。
 *
 * 为什么非种不可:B1 的验收口径是「纯重构,行为零变化」,而重构之前 `KNOWN_HARNESSES` 里
 * **有两行**。只种本机一条的话,老用户升级上来会发现 colima 引擎凭空消失了。
 *
 * `profile: 'default'` ⇒ lima 实例名 `colima`、ssh host `lima-colima`(见 `limaInstance`)。
 *
 * ⚠️ `localPort` **曾经**是 8790,理由写的是「对齐 colima-node.ts 里写死的那个」—— 那句话是反的:
 *    8790 是 VM **内**节点的口,而 lima 会把它自动转发到宿主同名端口。也就是说种子引擎出厂就带着
 *    一个配了就一定坏的值(单机时看不出来,加第二台 colima 之后必炸)。现在用高位默认口,见
 *    `DEFAULT_HARNESS_LOCAL_PORT`;万一那个也被占,`startNode` 会自动往上挪并回写。
 *
 * ⚠️ 只在**文件根本不存在**时种(见 `load()`)。文件存在但坏掉时不种 —— 那时降级到只剩本机
 *    一条是刻意的:盘上已经有一份用户配置了,拿种子覆盖它等于悄悄把人家改过的东西扔了。
 */
const COLIMA_SEED: Harness = {
  id: 'colima',
  name: 'Colima 执行节点',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'default', localPort: DEFAULT_HARNESS_LOCAL_PORT }
}

/** 盘上那份文件的形状。包一层对象而不是裸数组:将来加 `version` / 全局开关不用再改格式。 */
interface HarnessStoreFile {
  harnesses: Harness[]
}

/**
 * 整份文件的兜底。单条那一层(`coerceHarness`)在 shared,这一层管**跨行不变式**:
 *  ① id 去重(后来的丢掉 —— 先出现的那条更可能是用户先建的);
 *  ② 本机那条必须在,且身份是标准值(名字保留用户改过的);
 *  ③ 本机那条排第一(它是默认落点,选择器里排最前最省事);
 *  ④ `isDefault` **至多一条**(多于一条时留第一条,其余清掉);
 *  ⑤ 同一台 VM 上的几条记录,连接方式 / git / VM 规格必须一致(见 {@link alignVmRows})。
 */
export function coerceHarnessStore(raw: unknown): HarnessStoreFile {
  const rows: unknown[] = Array.isArray((raw as Record<string, unknown> | null)?.['harnesses'])
    ? ((raw as Record<string, unknown>)['harnesses'] as unknown[])
    : []
  const out: Harness[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    // ② 本机那条**先把身份钉回标准值再 coerce**,而不是 coerce 完再盖。
    //
    //    差别不是风格:盘上那行要是被手改成 `location:'remote'`(而远程必须有 transport),
    //    `coerceHarness` 会把**整行**判废丢掉 —— 连带把 name 一起丢了,而 name 是这条内建记录
    //    里唯一属于用户的字段。先钉身份就不会误伤它。
    const o = r && typeof r === 'object' ? (r as Record<string, unknown>) : null
    const h = coerceHarness(
      o?.['id'] === LOCAL_CLAUDE_HARNESS_ID
        ? {
            ...o,
            ...BUILTIN_LOCAL_HARNESS,
            // 名字听盘上的(用户改过就尊重),空/坏的时候才回落标准名。
            name: typeof o['name'] === 'string' && o['name'].trim() ? o['name'] : BUILTIN_LOCAL_HARNESS.name
          }
        : r
    )
    if (!h || seen.has(h.id)) continue
    seen.add(h.id)
    out.push(h)
  }
  // ② 续:整行都没有(首次启动 / 被人删了)时补上。③ 恒排第一。
  const i = out.findIndex((h) => h.id === LOCAL_CLAUDE_HARNESS_ID)
  if (i > 0) out.unshift(...out.splice(i, 1))
  else if (i < 0) out.unshift({ ...BUILTIN_LOCAL_HARNESS })
  // ④:多于一条 isDefault 时只留第一条。两条都留会让「新项目建在哪」取决于遍历顺序。
  let sawDefault = false
  for (const h of out) {
    if (!h.isDefault) continue
    if (sawDefault) delete h.isDefault
    else sawDefault = true
  }
  // ⑤
  alignVmRows(out)
  return { harnesses: out }
}

/** 把「说的是机器、不是引擎」的那几格从 `from` 抄到 `to`(就地改):连接方式、VM 里的 git 配置、VM 规格。 */
function copyVmFields(to: Harness, from: Harness): void {
  if (from.transport) to.transport = { ...from.transport }
  if (from.git) to.git = from.git
  else delete to.git
  if (from.vmSpec) to.vmSpec = from.vmSpec
  else delete to.vmSpec
}

/**
 * 同一台 VM 的几条记录,把说机器的那几格对齐(就地改)。连接方式听先出现的那条,git / 规格听先出现、
 * 有值的那条。
 *
 * 它们共用一条隧道、一个节点进程:两条记录写着两个端口时,用哪个取决于谁先被点开 —— 设置页上另一条
 * 显示的就是假的。写入口(建 / 改)都已经保证一致,这里兜的是手改过的文件。
 */
function alignVmRows(rows: Harness[]): void {
  const first = new Map<string, Harness>()
  for (const h of rows) {
    const key = vmKeyOf(h)
    if (key === null) continue
    const cur = first.get(key)
    if (!cur) first.set(key, { ...h })
    else {
      if (!cur.git && h.git) cur.git = h.git
      if (!cur.vmSpec && h.vmSpec) cur.vmSpec = h.vmSpec
    }
  }
  for (const h of rows) {
    const key = vmKeyOf(h)
    if (key !== null) copyVmFields(h, first.get(key)!)
  }
}

let cache: HarnessStoreFile | null = null
/** id → 记录。`isRemoteHarness()` 走它 —— 见下面那段「为什么必须是 O(1)」。 */
let index = new Map<string, Harness>()

const writer = createWriter(file, () => cache ?? { harnesses: [BUILTIN_LOCAL_HARNESS] })

function reindex(): void {
  index = new Map((cache?.harnesses ?? []).map((h) => [h.id, h]))
}

/**
 * 读表(带内存缓存)。
 *
 * ⚠️ 缓存不是优化,是**必需品**:`projects.ts:remoteHarnessForPath()` 被 `git-run.ts` 的
 *    每一条 git 命令调一次,而它刻意走 projects 的 `peek()` 不走 `load()`(不能有副作用)。
 *    这边要是每次都 `readFileSync`,那条路径上就多了一次同步 IO —— 在这台机器上还得再乘
 *    宿主文件扫描的 ~420µs/文件过路费。
 *
 * 「文件不存在」和「文件坏了」必须分开(见 COLIMA_SEED 上那条 ⚠️),而 `readJson` 把两者
 * 降级成同一个结果,所以在它之前先 `existsSync` 问一次。
 */
function load(): HarnessStoreFile {
  if (cache) return cache
  const path = file()
  const fresh = !existsSync(path)
  cache = readJson(path, coerceHarnessStore)
  if (fresh) {
    cache = coerceHarnessStore({ harnesses: [...cache.harnesses, COLIMA_SEED] })
    writer.schedule()
  }
  reindex()
  return cache
}

// ── 读 ────────────────────────────────────────────────────────────────────────

/** 全部引擎记录,本机那条恒在最前。**返回的是内部对象,调用方别改**(要改走 mutator)。 */
export function listHarnessRecords(): readonly Harness[] {
  return load().harnesses
}

/** 按 id 取记录(纯查表,不碰 driver)。未知 id → undefined。 */
export function harnessRecord(id: string | undefined): Harness | undefined {
  if (!id) return undefined
  load()
  return index.get(id)
}

/**
 * 这台 harness 的**代码在别的机器上**吗?
 *
 * 这是「代码跟着执行面走」的判定点:绑在远程 harness 上的项目,它的 `dir` 是**执行节点上的
 * 路径**,mac 上根本不存在 —— 所以控制面对它**不许** stat、不许 mkdir(见 `dirForProject`)。
 * 缺席 / 未知 id 一律当**本机**(安全网:宁可按本机语义校验,也不要把一个真本机路径当远端
 * 字符串放过去)。
 */
export function isRemoteHarness(id: string | undefined): boolean {
  return harnessRecord(id)?.location === 'remote'
}

/** 某台 VM 上的全部引擎记录(键见 `vmKeyOf`),按表里的顺序。本机记录没有键,永远不在里面。 */
export function harnessesOnVm(vmKey: string): Harness[] {
  return load().harnesses.filter((h) => vmKeyOf(h) === vmKey)
}

/**
 * 新项目默认落在哪台引擎上。
 *
 * 没有任何一条标 `isDefault` 时返回本机 —— **不**给本机那条自动打上 isDefault:那样一来
 * 「用户从没表态」和「用户明确选了本机」在盘上长得一样,以后想区分就没依据了。
 */
export function defaultHarnessId(): string {
  return load().harnesses.find((h) => h.isDefault)?.id ?? LOCAL_CLAUDE_HARNESS_ID
}

// ── 写 ────────────────────────────────────────────────────────────────────────
//
// mutator 放在 store 里(而不是 B3 的 IPC 里):不变式(id 唯一、builtin 不可删、isDefault
// 至多一条、端口不撞)只有在这儿才拦得住每一条写路径。B3 只管 UI + IPC 转发。
//
// ⚠️ **「有项目绑在这台引擎上」这一条不在这里查** —— 那要 import `projects.ts`,而
//    `projects.ts` 已经 import 本模块,成环。那道闸在 IPC 层(B3),那里两个 store 都能看见。

/** mutator 的回包:成功给记录,失败给一句**能直接显示给人**的话(不是错误码)。 */
export type HarnessMutation = { ok: true; harness: Harness } | { ok: false; error: string }

function persist(next: Harness[]): void {
  cache = coerceHarnessStore({ harnesses: next })
  reindex()
  writer.schedule()
}

/**
 * 这个本地端口是不是**别的机器**在用。撞了必须拒 —— 见 HarnessTransport 上那段「health 打到隔壁」。
 * 同一台 VM 上的记录不算撞:它们本来就共用一条隧道、一个端口。
 */
function portTakenBy(port: number, vmKey: string | null): Harness | undefined {
  return load().harnesses.find((h) => h.transport?.localPort === port && vmKeyOf(h) !== vmKey)
}

/** 从 `from` 往上找一个哪条记录都没在用的本地端口。真被别的程序占着也没关系,起节点时会再避让一次。 */
function nextFreePort(from: number): number {
  let port = from + 1
  while (port < 65535 && (isReservedLocalPort(port) || portTakenBy(port, null))) port++
  return port
}

/** 同一台机器上已经有一条同样引擎的记录时的那句话。 */
function dupOnVm(hit: Harness): string {
  return `这台机器上已经有一条 ${ENGINES[hit.runtime].label} 的节点了(「${hit.name}」),直接用它就行`
}

/**
 * 本地端口的**单条**校验(机器之间撞车那条在 `portTakenBy`)。回一句人话 = 拒,回 undefined = 放行。
 *
 * 现在只有一条:不许等于 VM 内节点那个口。理由在 `HARNESS_VM_PORT` 上 —— lima 会把 VM 内监听的
 * 端口自动转发到宿主同名口,所以这个值**配了就一定坏**,而且坏的样子是「连的是 B、活在 A 上」。
 * 这道闸是给手填的人准备的:`startNode` 的自动避让能救回来,但让人在设置页里存下一个已知必坏的
 * 值、等到第一次派活才发现,不如当场拒掉。
 */
function rejectLocalPort(port: number): string | undefined {
  if (isReservedLocalPort(port)) {
    return (
      `本地端口不能是 ${HARNESS_VM_PORT} —— 那是执行节点在 VM 里监听的口,` +
      'lima 会把它自动转发到这台 mac 的同名端口,配上去必然连到别的节点上。换一个(建议 60000 以上)。'
    )
  }
  return undefined
}

/**
 * 把某台 VM 的本地端口改成实际用上的那个 —— **只给 `startNode` 的自动避让回写用**。
 * 按机器(`vmKeyOf` 的键)改,那台 VM 上的**全部**记录一起变(它们共用这一个端口)。不收记录 id:起节点要
 * 十几秒,触发它的那条记录可能已经被删掉或挪走了,按它找就一条都改不到,同机的别的引擎从此按旧端口连。
 *
 * 为什么非回写不可:不写的话,盘上/界面上是 60790、真跑在 60791 上,而这正是 `registry.ts`
 * 里那条注释骂的病(「界面显示 8791、活在 8790 上跑,而这**不会报错**」)。回写之后配置就是真相,
 * 用户 `lsof` 也对得上;而且端口是**稳定**的 —— 只在真撞车的那一次挪,不是每次启动都换一个。
 *
 * 不走 `updateHarness`:那条路会跑 `portTakenBy`,而这里的端口是刚试绑成功的,再校验一遍纯属多余;
 * 更要紧的是它不该因为任何一条无关校验失败而把已经起来的节点变成"配置和现实不符"。
 */
export function setHarnessLocalPort(vmKey: string, port: number): void {
  const stale = harnessesOnVm(vmKey).some((h) => h.transport?.localPort !== port)
  if (!stale) return
  persist(load().harnesses.map((h) => (vmKeyOf(h) === vmKey ? { ...h, transport: { ...h.transport!, localPort: port } } : { ...h })))
}

/**
 * 建一台引擎。入参从 IPC 来,**一律不可信** —— 过 `coerceHarness` 之后才算一条记录。
 *
 * `builtin` 无论入参写什么都会被抹掉:内建只有本机那一条,而它开机就在表里。
 */
export function createHarness(input: unknown): HarnessMutation {
  const raw = input && typeof input === 'object' ? { ...(input as Record<string, unknown>) } : {}
  delete raw['builtin']
  const h = coerceHarness(raw)
  if (!h) {
    // 分开报:这三样是人填错时最可能的那几处,笼统说一句「参数不合法」等于让人猜。
    if (!isValidHarnessId(raw['id'])) return { ok: false, error: 'id 只能是字母/数字/下划线/连字符,1–64 个字符' }
    if (typeof raw['name'] !== 'string' || !raw['name'].trim()) return { ok: false, error: '得给它起个名字' }
    if (raw['location'] === 'remote') return { ok: false, error: '远程节点必须说清怎么连(colima profile 或 ssh 目标)' }
    return { ok: false, error: '节点配置不完整' }
  }
  if (harnessRecord(h.id)) return { ok: false, error: `已经有一台叫 ${h.id} 的节点了` }
  // 运行时闸(描述表,shared/engines.ts):这个位置上还跑不起来的引擎不让建 —— 建出来就是一条一开会话就
  // 报错的记录。盘上已有的这类记录照样读回、不丢(coerceHarness 认它们),只是新建这一步拦住。
  const engine = ENGINES[h.runtime]
  if (!engine.implemented) return { ok: false, error: `${engine.label} 引擎还没接上,先不能新建` }
  if (h.location === 'remote' && !engine.remote) return { ok: false, error: `${engine.label} 还不能在远程执行节点上跑,只能就地跑` }
  if (h.transport) {
    const bad = rejectLocalPort(h.transport.localPort)
    if (bad) return { ok: false, error: bad }
    const onVm = harnessesOnVm(vmKeyOf(h)!)
    const dup = onVm.find((x) => x.runtime === h.runtime)
    if (dup) return { ok: false, error: dupOnVm(dup) }
    if (onVm.length > 0) {
      const port = onVm[0].transport!.localPort
      // 拒而不是悄悄改成那边的端口:人填的数和存下来的数不一样,他会以为自己改成了。
      if (h.transport.localPort !== port) {
        return { ok: false, error: `「${onVm[0].name}」也在这台机器上,本地端口要和它一样填 ${port}(同一台机器只有一条隧道)` }
      }
      // git / 规格说的是那台机器,照那台机器现有的来 —— 新登记一个引擎不该顺手改掉它的 git 配置。
      copyVmFields(h, onVm[0])
    }
    const clash = portTakenBy(h.transport.localPort, vmKeyOf(h))
    if (clash) return { ok: false, error: `本地端口 ${h.transport.localPort} 被「${clash.name}」占了,换一个` }
  }
  // 先浅拷贝再改:`load().harnesses` 里是缓存里那批对象本身,直接 delete 会在 persist 之前
  // 就把内存里那份改了 —— 万一中间有一条 return,表就处于「一半新一半旧」的状态。
  const next = [...load().harnesses.map((x) => ({ ...x })), h]
  if (h.isDefault) for (const x of next) if (x.id !== h.id) delete x.isDefault
  persist(next)
  return { ok: true, harness: harnessRecord(h.id) ?? h }
}

/**
 * 本机跑这个引擎的节点;没有就登记一台。在设置里直接选某个引擎(全局默认 / 后台槽位)时用 ——
 * 不该让人先去「节点」页建一台才选得了。
 */
export function ensureLocalHarness(runtime: HarnessRuntime): HarnessMutation {
  const hit = localNodeOf(runtime, load().harnesses)
  if (hit) return { ok: true, harness: hit }
  let id = `${runtime}-local`
  for (let n = 2; harnessRecord(id); n++) id = `${runtime}-local-${n}`
  return createHarness({ id, name: `本机 ${ENGINES[runtime].label}`, runtime, location: 'local' })
}

/** 同一台机器上另一个引擎的记录叫什么:原名去掉引擎名,后面挂上新引擎的名字(「Colima 执行节点 · Codex」)。 */
function siblingName(sibling: Harness, runtime: HarnessRuntime): string {
  const t = sibling.transport
  const machine = t?.kind === 'ssh' ? t.host : t && t.profile !== 'default' ? t.profile : 'colima'
  // 「Claude Code」和人自己简写的「Claude」都去掉;`claude-box` 这种机器名里的不动。
  const label = ENGINES[sibling.runtime].label
  const bare = sibling.name
    .replace(new RegExp(`(?<![\\w-])(?:${label}|${label.split(' ')[0]})(?![\\w-])`, 'gi'), '')
    .replace(/[(\uff08]\s*[)\uff09]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·\-_|/:@]+|[\s·\-_|/:@]+$/g, '')
  const suffix = ` · ${ENGINES[runtime].label}`
  // 先截前半截再拼:整串交给 coerceHarness 去截,掉的正是最要紧的引擎名。
  return `${(bare || machine).slice(0, MAX_HARNESS_NAME_LEN - suffix.length).trimEnd()}${suffix}`
}

/**
 * `sibling` 那台机器上跑 `runtime` 的记录;没有就登记一条。远程项目换引擎时用 —— 目录在那台机器上,
 * 换的只是谁来跑。
 *
 * 照抄的是说机器的那几格(连接方式 / git / VM 规格)。账号覆盖、宿主执行开关、默认标记**不抄**:
 * 「让它往我桌面上打命令」是逐台逐引擎的信任决定,不能因为换了个引擎就继承过来。
 */
export function ensureRemoteHarness(runtime: HarnessRuntime, sibling: Harness): HarnessMutation {
  const key = vmKeyOf(sibling)
  if (key === null) return { ok: false, error: `「${sibling.name}」不在远程机器上,没有可以共用的连接` }
  const onVm = harnessesOnVm(key)
  const hit = onVm.find((h) => h.runtime === runtime)
  if (hit) return { ok: true, harness: hit }
  // 听表里现在那条,不听调用方手里的:端口可能刚被自动避让改过。
  const from = onVm[0] ?? sibling
  const t = from.transport!
  // `·`、`@`、`.` 这些 id 里不许有(HARNESS_ID_RE);留出 `-2` 这样的序号位。
  const slug = (t.kind === 'colima' ? t.profile : t.host).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  const stem = `${runtime}-${slug || 'vm'}`.slice(0, 60)
  let id = stem
  for (let n = 2; harnessRecord(id); n++) id = `${stem}-${n}`
  return createHarness({
    id,
    name: siblingName(sibling, runtime),
    runtime,
    location: 'remote',
    transport: { ...t },
    ...(from.git ? { git: from.git } : {}),
    ...(from.vmSpec ? { vmSpec: from.vmSpec } : {})
  })
}

/**
 * 改一台引擎。能改哪些字段见 `HarnessPatch`(在 shared —— IPC 两头共用同一个形状),
 * **身份三件套(id / runtime / location)一概不能改**,理由写在那条类型上。
 *
 * 连接方式 / git / VM 规格说的是**那台机器**:改了它们,同一台机器上的几条记录一起改。唯一的例外是改到
 * 另一台机器上去(换 profile / host):那只挪这一条,并且照那边现有的端口 / git / 规格来。
 */
export function updateHarness(id: string, patch: HarnessPatch): HarnessMutation {
  const cur = harnessRecord(id)
  if (!cur) return { ok: false, error: '没有这台节点(可能刚被删掉)' }
  const merged: Harness = { ...cur }
  if (patch.name !== undefined) {
    const name = patch.name.trim()
    if (!name) return { ok: false, error: '名字不能空' }
    merged.name = name
  }
  if (patch.transport !== undefined) {
    if (cur.location !== 'remote') return { ok: false, error: '本机节点没有连接方式可配' }
    merged.transport = patch.transport
  }
  if (patch.layer !== undefined) {
    if (patch.layer === null) delete merged.layer
    else merged.layer = patch.layer
  }
  if (patch.git !== undefined) {
    if (patch.git === null) delete merged.git
    else merged.git = patch.git
  }
  if (patch.isDefault !== undefined) {
    if (patch.isDefault) merged.isDefault = true
    else delete merged.isDefault
  }
  if (patch.hostExec !== undefined) {
    // 本机引擎恒关:它的"宿主"就是它自己 —— 她的 Bash 本来就在这台 mac 上跑,再开一条
    // "请宿主跑"的通道只会多一条绕过本机权限管线的怪路(CLAUDE_CODE_CAPS 那条注释同理)。
    if (patch.hostExec && cur.location !== 'remote')
      return { ok: false, error: '本机节点不需要宿主执行通道(它本来就在这台机器上跑)' }
    if (patch.hostExec) merged.hostExec = true
    else delete merged.hostExec
  }
  if (patch.vmSpec !== undefined) {
    if (patch.vmSpec === null) delete merged.vmSpec
    else {
      if (cur.location !== 'remote') return { ok: false, error: '本机节点没有 VM 可配规格' }
      // 这里**拒**而不是静默丢:调用方是设置页那三格,人刚刚亲手填了一个越界值 ——
      // 悄悄回落成默认值会让他以为存上了(而下次打开又变回 4/8/60,正是这次要修的病)。
      const vm = coerceVmSpecStrict(patch.vmSpec)
      if (!vm) return { ok: false, error: 'VM 规格填得不对(CPU 1~16 核、内存 1~64 GiB、磁盘 20~500 GiB,都要整数)' }
      merged.vmSpec = vm
    }
  }
  const coerced = coerceHarness(merged)
  if (!coerced) return { ok: false, error: '改完之后这条配置不完整(远程节点必须能连上)' }
  const vmKey = vmKeyOf(coerced)
  const moved = vmKey !== vmKeyOf(cur)
  if (coerced.transport) {
    const there = moved ? harnessesOnVm(vmKey!) : []
    const dup = there.find((h) => h.runtime === coerced.runtime)
    if (dup) return { ok: false, error: dupOnVm(dup) }
    if (there.length > 0) copyVmFields(coerced, there[0])
    const bad = rejectLocalPort(coerced.transport.localPort)
    if (bad) return { ok: false, error: bad }
    let clash = portTakenBy(coerced.transport.localPort, vmKey)
    // 换到一台新机器,端口没动过:原来那个留给原来那台机器上的别的引擎,这条自己挪一个。照老话让他「换一个」的话,
    // 他改的是还共用着那条隧道的端口,原来那台机器上正在跑的对话全会断。
    if (clash && moved && coerced.transport.localPort === cur.transport?.localPort) {
      coerced.transport = { ...coerced.transport, localPort: nextFreePort(coerced.transport.localPort) }
      clash = portTakenBy(coerced.transport.localPort, vmKey)
    }
    if (clash) return { ok: false, error: `本地端口 ${coerced.transport.localPort} 被「${clash.name}」占了,换一个` }
  }
  const next = load().harnesses.map((h) => {
    if (h.id === id) return coerced
    const copy = { ...h }
    if (!moved && sameVm(h, coerced)) copyVmFields(copy, coerced)
    return copy
  })
  if (coerced.isDefault) for (const x of next) if (x.id !== id) delete x.isDefault
  persist(next)
  notifyIfPermsChanged(cur.layer?.permissions, coerced.layer?.permissions)
  return { ok: true, harness: harnessRecord(id) ?? coerced }
}

/**
 * 删一台引擎。
 *
 * 只拦「内建」和「不存在」两条。**「还有项目绑在它上面」那道闸在 IPC 层**(见本节开头那条 ⚠️,
 * 成环),而「VM 里的文件和会话怎么办」是 B3 那三道确认闸的事 —— store 只管表。
 */
export function deleteHarness(id: string): { ok: true } | { ok: false; error: string } {
  const cur = harnessRecord(id)
  if (!cur) return { ok: false, error: '没有这台节点' }
  if (cur.builtin) return { ok: false, error: '本机节点删不掉(它是所有兜底路径的落点)' }
  persist(load().harnesses.filter((h) => h.id !== id))
  return { ok: true }
}

/** 测试用:丢掉内存缓存,下次 `load()` 重新读盘。 */
export function __resetHarnessStoreForTest(): void {
  cache = null
  index = new Map()
}
