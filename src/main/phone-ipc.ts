// 手机远程的生命周期 + IPC。
//
// ⚠️ **`phone-server.ts` 只在这里被 `await import()`**,而且只在真要启动时。
// 从没打开过这个开关的人:不加载 ws 的服务端代码、不建 socket、不起定时器。
// "关掉就彻底不存在"能不能成立,全看这一行 import 的写法。别改成顶层 import。

// ⚠️ **别把 `safeStorage` 加回这个 import**。全仓只有 `secret-box.ts` 一处 import 它,那是刻意
// 立的一道墙 —— 它的每一次调用(连 `isEncryptionAvailable()` 都算)在 macOS 上都会弹钥匙串框。
import { ipcMain, shell, app, powerMonitor } from 'electron'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { addPeer, backlogSince, removePeer } from './fanout'
import { safeResolve } from './fs-ipc'
import { mimeFor } from './html-preview'
import { dropPreviewTicketsFor, ticketTarget } from './preview-tickets'
import { livePrompts } from './pending'
import { readImageById, saveImageBytes } from './images'
import { appendAudit } from './audit'
import { caFingerprint, ensureCert, ensureRelayLeaf, nameKey, opensslAvailable } from './phone-cert'
import { addressIsUp, listBindCandidates, publicNames, relayCertNames, suggestAddress } from './phone-net'
import { mintPepper } from './phone-auth'
import {
  addDevice,
  certDir,
  getPepper,
  getRemoteConfig,
  listDevices,
  renameDevice,
  revokeAllDevices,
  revokeDevice,
  secureAvailable,
  setRemoteConfig,
  tokenHashes,
  touchDevice
} from './phone-store'
import type { ServerHandle } from './phone-server'
import { runRemoteOp } from './phone-ops'
import { sharingRealUserData } from './user-data'
import type { PairingOffer, RemoteStatus } from '../shared/remote'
import { CH } from '../shared/api/channels'

let handle: ServerHandle | null = null
/** 上一次启动失败的原因 —— 没有 handle 时状态从这儿来。 */
let lastFailure: { state: 'waiting-network' | 'error'; message: string } | null = null
/** 「等 ZeroTier 上线」时的重连定时器。 */
let retryTimer: NodeJS.Timeout | null = null
/** 闲置回收。 */
let idleTimer: NodeJS.Timeout | null = null
/** 醒着换网的巡检。见 {@link scheduleNetWatch}。 */
let netTimer: NodeJS.Timeout | null = null
let lastActivity = Date.now()
/** 非 0 = 正卡在钥匙串授权上,值是开始等的时刻。 */
let keychainWait = 0
/**
 * 上一次签证书时用的那份名单(`publicNames()` 的结果)—— 开屏重连检查靠它判断
 * "网卡是不是真的变了",不是靠"有没有收到一个事件"。见 {@link reconcileAfterWake}。
 */
let lastCertNames: string[] | null = null
/** 开屏之后的几次补检时间点。见 {@link scheduleWakeRecheck} 文件头那段。 */
let wakeTimers: NodeJS.Timeout[] = []
/** reconcileAfterWake 的重入闸:同一轮检查没跑完,下一次触发(resume 和 unlock-screen
 *  可能前后脚都来)不该叠加出第二次并发的 stop()+start()。 */
let reconciling = false

const RETRY_MS = 15_000
const IDLE_TICK_MS = 60_000
/** 单个预览资源的上限 —— 见 {@link readPreviewFile}。 */
const MAX_PREVIEW_BYTES = 32 * 1024 * 1024
/**
 * 开屏(resume / unlock-screen)之后,隔多久再看一眼网卡有没有变。
 *
 * ⚠️ **为什么不是一次就够**:系统的 resume 事件在 CPU 恢复供电那一刻就触发,
 * 这时候 WiFi 还没重新关联、DHCP 还没发完,`ifaces()` 这一刻多半还是旧的/不完整的 ——
 * 2026-10-20 真机踩过:开盖立刻 start() 一次,签出来的证书仍然没有新网络的地址,
 * 而且从此再没有任何触发点替它补一次。几个递增的时间点把"网络多久能就绪"这件事
 * 当成一个分布去撞,而不是赌一个固定延迟。
 *
 * ⚠️ **拖到 5 分钟,不是 15 秒**:公司 WiFi 要过 captive portal、VPN 客户端重连、
 * DHCP 服务器排队发租约,都见过卡到一两分钟的情形 ——15 秒那版在真机上验证时不够用。
 * 越往后拍得越稀(0/3/8/15/30/60/120/300 秒),没就绪的概率本来就随时间下降,
 * 没必要每一拍都按同样的密度排查。
 *
 * 每一拍都走 {@link reconcileAfterWake},名单没变就是个空操作(比对一次 ifaces(),
 * 代价是几十微秒),所以多测几拍不心疼;**真发现变了并重启过一次,`stop()` 会把这一轮
 * 剩下的拍子全部取消掉**(见 `clearTimers()`)—— 没必要继续守着一个已经办完的事。
 */
const WAKE_RECHECK_DELAYS_MS = [0, 3_000, 8_000, 15_000, 30_000, 60_000, 120_000, 300_000]
/**
 * 服务跑着的时候,隔多久看一眼网卡名单有没有变。
 *
 * ⚠️ 开屏那组拍子管不到**醒着换网**:醒着从公司 WiFi 切到手机热点,没有 resume / unlock-screen,
 * 证书 SAN 和 Host 白名单就一直停在旧网 —— 手机就算拨对了 `172.20.10.x` 也是 TLS 失败 / 403
 * (2026-10-31 热点场景排出来的缺口)。名单没变时一拍只是一次 ifaces() 比对,所以拍得密一点不心疼。
 */
const NET_WATCH_MS = 10_000

function ifaces(): NodeJS.Dict<Array<{ address: string; family: string; internal: boolean }>> {
  return networkInterfaces() as NodeJS.Dict<Array<{ address: string; family: string; internal: boolean }>>
}

function clearTimers(): void {
  if (retryTimer) clearTimeout(retryTimer)
  if (idleTimer) clearInterval(idleTimer)
  if (netTimer) clearInterval(netTimer)
  retryTimer = null
  idleTimer = null
  netTimer = null
  wakeTimers.forEach(clearTimeout)
  wakeTimers = []
}

/**
 * 一张预览票 + URL 里那段还没解码的相对路径 → 该给的字节。**这是预览这条路唯一的闸门。**
 *
 * 三道,缺一不可:
 *  ① 票还在、还没过期 → 拿到它的根目录(已 realpath);
 *  ② `safeResolve(rel, true, root)` —— 和桌面编辑器那条路**同一个函数**:resolve 之后做前缀
 *     比对(`..` 在这一步被正规化掉),再 realpath 一次(工作区里指向 /etc/passwd 的软链
 *     跟不出去)。刻意不在这儿另写一份:一份闸门写两遍,改了一处不改另一处的失效是静默的;
 *  ③ 必须是**普通文件** —— 目录不给列,也不自动找 index.html。
 *
 * 逐段解码而不是整串 `decodeURIComponent(rest)`:整串解的话 `%2F` 会解出一个新的路径分隔符,
 * 相当于让编码后的字符串重新参与分段。②那一关拦得住,但让它压根到不了那一关更省心。
 *
 * ── 远程票(§8.2 / H7)──────────────────────────────────────────────────────────
 * 票上记着引擎(`ticketTarget().engine`)时,上面那三道**一道都不在这台机器上做** ——
 * 文件在 VM 里,`safeResolve` 的 realpath 在 mac 上必然失败,而失败的样子是 404,也就是
 * 「手机上一片空白」。改成把 root + 相对路径原样递给节点,三道闸由节点自己按它的沙箱根判
 * (`fs-core.safeResolve` 在 VM 里跑的是**同一份**代码)。
 *
 * 2026-08-27(§3.5(B))起走节点的 `GET /file` 而不是 `fs.image`:后者只通那 9 种图片后缀
 * (`fs-core.ts:IMG_MIME`),html / pdf / 音视频一律回 null。换成 `/file` 之后**放行名单和本机
 * 完全同一张**(`needsPreviewTicket`),签发那一侧那句"这个格式在远程引擎上还看不了"也随之删了。
 *
 * ⚠️ 这一支**不透传 Range**:手机这条路是整份读进内存再回(下面那道 32 MB 的上限就是为它
 *    立的),没有 206 这回事。桌面 `selena-preview://` 那条才透传(html-preview.ts 的 ②) ——
 *    两条路对着同一个 `/file`,但一条是流、一条是缓冲,别把它们看成同一件事。
 * ⚠️ 失败一律 null ⇒ 404,**刻意不分开说**(和桌面那条正好相反)。这条路朝网络,把
 *    「文件不存在 / 引擎不通 / 节点太旧」分开说等于送人一份目录探测器。
 */
async function readPreviewFile(ticket: string, rest: string): Promise<{ bytes: Buffer; mediaType: string } | null> {
  const target = ticketTarget(ticket)
  if (!target) return null
  const { root, engine } = target
  let rel: string
  try {
    rel = rest.split('/').map(decodeURIComponent).join('/')
  } catch {
    return null // 畸形的 %xx
  }
  if (engine) {
    const { remoteFileFetch } = await import('./harness/registry')
    const got = await remoteFileFetch(engine, root, rel)
    if (!got.ok || got.res.status !== 200) return null
    // 上限在**读之前**先按 content-length 判一次:32 MB 的东西读进内存已经晚了。节点那边
    // 一定带 content-length(它 statSync 过),这条是常走的路;下面那次复判只兜住没头的情形。
    const len = Number(got.res.headers.get('content-length'))
    if (Number.isFinite(len) && len > MAX_PREVIEW_BYTES) {
      void got.res.body?.cancel() // 不 cancel 的话这条连接和它的字节会一直流下去
      return null
    }
    let bytes: Buffer
    try {
      bytes = Buffer.from(await got.res.arrayBuffer())
    } catch {
      return null
    }
    if (bytes.byteLength > MAX_PREVIEW_BYTES) return null
    // mime 用节点报的:它是按**那台机器上**的文件名判的。两边其实是同一张表
    // (`shared/preview-mime.ts`),但让报字节的那一方连 mime 一起报,少一处能分叉的地方。
    return { bytes, mediaType: got.res.headers.get('content-type') ?? mimeFor(rel) }
  }
  const file = safeResolve(rel, true, root)
  if (!file) return null
  try {
    const st = statSync(file)
    if (!st.isFile()) return null
    // 上限。预览是隔着 ZeroTier 看一个稿子,不是文件传输 —— 一个几百 MB 的东西走这条路
    // 只会让手机上转很久然后超时。超了当读不到(404),别把它读进内存再说。
    if (st.size > MAX_PREVIEW_BYTES) return null
    return { bytes: readFileSync(file), mediaType: mimeFor(file) }
  } catch {
    return null
  }
}

/** 这条失败是外部条件变了就能好的吗(据此决定要不要自己重试)。 */
function isRecoverable(message: string | undefined): boolean {
  return Boolean(message && message.includes('本地网络'))
}

/** ZeroTier 还没上线时不断重试 —— 开机顺序不该决定这个功能能不能用。 */
function scheduleRetry(): void {
  if (retryTimer) return
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (getRemoteConfig().enabled && !handle) void start()
  }, RETRY_MS)
}

function scheduleIdleReap(): void {
  if (idleTimer) return
  idleTimer = setInterval(() => {
    const mins = getRemoteConfig().idleMinutes
    if (!mins || !handle) return
    if (handle.connectedDevices().length > 0) {
      lastActivity = Date.now()
      return
    }
    if (Date.now() - lastActivity > mins * 60_000) {
      // 最常见的失效不是被攻击,是用过一次之后端口开了三个星期。
      void stop('idle')
    }
  }, IDLE_TICK_MS)
}

/**
 * 醒着换网的巡检 —— 名单变了就走 {@link reconcileAfterWake} 那一套(停 → 重签 → 起)。
 *
 * ⚠️ **只在服务真跑着时才动**(`handle` 非空)。没在跑的几种原因 —— 锁屏暂停、闲置回收、
 *    用户关了 —— 都不该被这条巡检悄悄拉起来;而 reconcileAfterWake 在没 handle 时会直接
 *    start(),所以这道闸必须在这儿,不能指望它。定时器随 stop() 的 clearTimers() 一起没。
 */
function scheduleNetWatch(): void {
  if (netTimer) return
  netTimer = setInterval(() => {
    if (handle) void reconcileAfterWake()
  }, NET_WATCH_MS)
}

/**
 * 记一次启动失败。**必须同时打日志** —— 以前只写内存里的 `lastFailure`,于是从外面
 * (终端、日志文件)完全看不见为什么没起来,排查时只能靠界面上那一行。
 */
function failStart(state: 'waiting-network' | 'error', message: string): void {
  lastFailure = { state, message }
  console.warn('[remote] 启动失败:', message)
}

async function start(): Promise<void> {
  if (handle) return
  let config = getRemoteConfig()
  if (!config.enabled) return
  console.warn('[remote] 尝试启动:', config.address || '(未选地址)', config.port)

  if (!secureAvailable()) {
    failStart('error', '这台电脑的系统钥匙串用不了,没法安全保存手机的登录凭据,所以「手机远程」开不了。')
    return
  }
  if (!(await opensslAvailable())) {
    failStart('error', '找不到 openssl(系统自带的),没法生成 HTTPS 证书。')
    return
  }
  // 没选过地址就替他选一个(优先 ZeroTier),并落盘 —— 界面据此显示选中了哪个。
  // 不这么做的话「打开开关」会停在一句"还没选地址"上,而下拉里 `192.168.1.51` 这种
  // 看着完全正常的地址一选就是个静默无用的配置(实测踩过)。
  if (!config.address) {
    const guess = suggestAddress(ifaces())
    if (guess) config = setRemoteConfig({ address: guess })
  }

  /**
   * ⚠️ **网卡快照只取一次,后面全用它。**
   *
   * 证书 SAN 和 Host 白名单都是从 `publicNames(…, ifaces)` 算出来的,而绑 `0.0.0.0` 时那份
   * 清单**含探测到的本机地址** —— 于是它是个会变的输入。各调一次 `ifaces()` 而中间换了网络
   * (插网线、ZeroTier 上线、WiFi 漫游)的话:SAN 里是 A、白名单里是 B,症状是证书错和 403
   * 交替出现,而两处代码看着都对。一份快照贯穿整个启动,这个竞态在结构上就没有。
   */
  const snapshot = ifaces()

  if (!config.address || !addressIsUp(config.address, snapshot)) {
    failStart(
      'waiting-network',
      config.address
        ? `${config.address} 现在不在这台电脑上 —— 多半是 ZeroTier 还没连上。连上就会自动开始。`
        : '还没选服务地址,在下面选一个(多半是 ZeroTier 那个)。'
    )
    if (config.address) scheduleRetry()
    return
  }

  // ⚠️ **这一行会同步阻塞**:`safeStorage` 读钥匙串,而 macOS 在应用的代码签名变了之后
  // (ad-hoc 签名每次重新打包都会变)会弹一个授权框,并且**一直等到你点它为止**。
  // 期间整个启动卡在这儿:不打日志、不监听、界面显示的还是上一次的旧错误 —— 排查时
  // 完全瞎(实测栈:SecItemCopyMatching → SecKeychainItemCopyContent)。
  // 所以前后各留一条日志,并把「正在等钥匙串」做成一个能显示出来的状态。
  keychainWait = Date.now()
  console.warn('[remote] 读钥匙串(若系统弹了授权框,会一直等到你点它)…')
  const pepper = getPepper(() => mintPepper(randomBytes))
  keychainWait = 0
  console.warn('[remote] 钥匙串读到了')
  if (!pepper) {
    failStart('error', '安全存储不可用,开不了。')
    return
  }

  // 喂给证书的是**对外名字清单**,不是绑定地址。用 `snapshot` 而不是重新读一次网卡 ——
  // 理由在上面那段 ⚠️ 上。顺带记一份下来:{@link reconcileAfterWake} 要拿它跟"这一刻
  // 探测到的名单"比,判断网卡是不是真的变了。
  // 中继另签一张只含中继域名的叶证书(同一个 CA),握手时按 SNI 挑 —— 直连名字不进公网那一跳
  // 的证书。见 phone-cert 的 LeafStem、phone-server 里 relayCtx 那段。
  const names = publicNames(config.address, config.hostnames, snapshot)
  const relayNames = relayCertNames(config.relayHosts, config.port)
  let cert: Awaited<ReturnType<typeof ensureCert>>
  let relayLeaf: Awaited<ReturnType<typeof ensureRelayLeaf>> | undefined
  try {
    cert = await ensureCert(certDir(), names)
    relayLeaf = relayNames.length ? await ensureRelayLeaf(certDir(), relayNames) : undefined
  } catch (e) {
    failStart('error', `生成 HTTPS 证书失败:${String(e)}`)
    return
  }
  // 只记直连那份:网卡变了才需要 reconcile;中继名单变只会经 applyConfig,那条路自己会重启。
  lastCertNames = names

  const { startRemoteServer } = await import('./phone-server')
  const h = await startRemoteServer(config, snapshot, {
    pepper,
    // 不让 phone-server 自己拿 __dirname 拼:它是懒加载的,会被拆进 out/main/chunks/(见那边 DEFAULT_MOBILE_DIR)。
    // getAppPath:dev = 仓库根,打包 = Resources/app,out/ 都在它下面(同 build-stamp.ts)。
    mobileDir: join(app.getAppPath(), 'out/mobile'),
    cert: relayLeaf ? { ...cert, relay: relayLeaf } : cert,
    tokenHashes,
    addDevice,
    touchDevice,
    deviceLabel: (id) => listDevices().find((d) => d.id === id)?.label ?? '手机',
    audit: (decision, title, danger = 'normal') => appendAudit({ runId: '-', tool: '-', danger, decision, title }),
    addPeer,
    removePeer,
    backlogSince,
    livePrompts,
    readImage: (id) => readImageById(id),
    // 手机传上来的图,落进和桌面粘贴/拖拽**同一个**内容寻址边车库(纪律②:别开第二条存储
    // 路径)。⚠️ 刻意**不开 `allowSvg`** —— 这些图是要发给模型的,而 Claude 的 image 块不收
    // image/svg+xml(理由的完整版在 images.ts 的 DISPLAY_ONLY_EXT_BY_MEDIA 上)。
    saveImage: (bytes, mediaType) => saveImageBytes(bytes, mediaType)?.id ?? null,
    readPreview: (ticket, rest) => readPreviewFile(ticket, rest),
    // 白名单内的操作。进白名单的三条门槛写在 shared/remote.ts 的 REMOTE_OPS 上,
    // 加一条之前请逐条过。
    //
    // ⚠️ **惰性 import,不要改成顶层**。`index.ts` 在模块加载时就 import 本文件
    // (为了 maybeAutostartRemote),而 tasks/butler 又绕得回来 —— 顶层引它们会形成
    // 循环导入,症状是**整个 app 起不来、一行错都不打**(实测:harness 等窗口直接超时)。
    // 顺带也对:没打开远程的人不该为此把这两个模块拉进启动路径。
    runOp: (op, arg, deviceId) => runRemoteOp(op, arg, deviceId),
    // 复用主进程现成的识别(凭据、热词、重试都在里面)—— 手机只负责把 16k PCM 送到。
    transcribe: async (pcm) => (await import('./stt')).transcribe(pcm)
  })

  if (h.state !== 'running') {
    failStart(h.state === 'waiting-network' ? 'waiting-network' : 'error', h.message ?? '')
    // 两类失败都是**外部条件变了就能好**的:ZeroTier 连上、或者用户去系统设置里把
    // 「本地网络」打开。所以自己重试,别让用户不停地手动开关。
    //
    // ⚠️ 「本地网络」那一条**光重试往往不够** —— macOS 是在进程启动时定这个权限的,
    // 改完开关通常要整个 app 重开。重试只是兜住"改完就好"的那部分情形,提示语里仍要
    // 明说要重开(实测:开关打开后不重启,还是被拒)。
    if (h.state === 'waiting-network' || isRecoverable(h.message)) scheduleRetry()
    return
  }
  handle = h
  lastFailure = null
  console.warn('[remote] 已启动:', h.url)
  lastActivity = Date.now()
  scheduleIdleReap()
  scheduleNetWatch()
}

async function stop(reason: 'user' | 'idle' | 'lock' | 'suspend' | 'quit' | 'network'): Promise<void> {
  clearTimers()
  const h = handle
  handle = null
  if (!h) return
  await h.stop()
  if (reason === 'idle') lastFailure = { state: 'error', message: '闲置太久,已自动关闭。再打开一次就好。' }
  // 睡眠 / 锁屏是"暂停",不是错误;网卡变了也不是错误(紧接着就会 start() 回来)——
  // 都别把它显示成一条红字。
  if (reason === 'lock' || reason === 'suspend' || reason === 'network') lastFailure = null
}

/**
 * 开屏之后的一次检查:网卡是不是真的变了,变了就重起一次。
 * (醒着换网的巡检 {@link scheduleNetWatch} 也走这儿,只是它自己先挡掉了"没在跑"那一支。)
 *
 * ⚠️ **判据是"名单变没变",不是"收到了一个事件"**。`resume`/`unlock-screen` 只说明
 * "电脑可能换了个地方",不说明网卡这一刻已经就绪 —— 真正要不要重启,得靠这一刻探测到的
 * `publicNames()` 跟上次签证书时那份(`lastCertNames`)比对。相等就是个空操作,
 * 真正的昂贵动作(停服务、重签证书、断开已连的手机)只在确实变了的时候才发生。
 *
 * 没在跑(被 `pauseOnLock` 停过,或者上次因为地址没上线而失败)时直接走 `start()`——
 * 它自己会用这一刻的快照重新算一切,不需要跟谁比。
 *
 * ⚠️ `reconciling` 是带着锁 await `stop()`/`start()` 的 —— 两者**必须有界**。任何一次挂住,
 * 之后所有巡检和唤醒复查都会在入口被锁挡回去,而且一声不吭(2026-11-30:`h.stop()` 挂了一个多
 * 小时,换网后手机一直绕中继)。`stop()` 的界在 phone-server 的 `STOP_GRACE_MS`。
 */
async function reconcileAfterWake(): Promise<void> {
  if (reconciling) return
  reconciling = true
  try {
    if (!getRemoteConfig().enabled) return
    if (!handle) {
      await start()
      return
    }
    const config = getRemoteConfig()
    const fresh = publicNames(config.address, config.hostnames, ifaces())
    if (lastCertNames && nameKey(fresh) === nameKey(lastCertNames)) return
    console.warn('[remote] 对外名单变了,重签重启:', lastCertNames?.join(','), '→', fresh.join(','))
    await stop('network')
    await start()
  } finally {
    reconciling = false
  }
}

/**
 * 排几拍 {@link reconcileAfterWake}。**不是只查一次** —— 见 `WAKE_RECHECK_DELAYS_MS`
 * 上那段关于 resume 时机的 ⚠️。`resume` 和 `unlock-screen` 前后脚都可能来(开盖之后
 * 如果还要输密码,`unlock-screen` 会比 `resume` 晚好几秒,那正好是网络更可能就绪的时候),
 * 所以这个函数被连续调用也没关系:后一次重新排自己的几拍,不会叠加成两组定时器。
 */
function scheduleWakeRecheck(): void {
  wakeTimers.forEach(clearTimeout)
  wakeTimers = WAKE_RECHECK_DELAYS_MS.map((ms) => setTimeout(() => void reconcileAfterWake(), ms))
}

function certInfo(): RemoteStatus['cert'] {
  const dir = certDir()
  const caPath = `${dir}/ca.crt`
  try {
    // 存在即算 ready;到期时间只在服务跑起来时才准,这里给个够用的近似。
    const fs = require('node:fs') as typeof import('node:fs')
    if (!fs.existsSync(caPath)) return { ready: false }
    // 指纹每次现算。ca.crt 一千多字节,一次 readFile + 一次 SHA-256 几十微秒,
    // 而设置页三秒轮询一次 —— 不值得为它缓存,缓存反而会在"重新生成了 CA"之后发呆。
    // 算不出来(文件半截、被改坏)就只是不显示指纹,**不能**把整张证书判成 not ready:
    // 服务照样跑得起来,少一行指纹不该让设置页显示成"证书没准备好"。
    let caSha256: string | undefined
    try {
      caSha256 = caFingerprint(fs.readFileSync(caPath, 'utf8'))
    } catch {
      caSha256 = undefined
    }
    return { ready: true, caPath, ...(caSha256 ? { caSha256 } : {}) }
  } catch {
    return { ready: false }
  }
}

function status(): RemoteStatus {
  const config = getRemoteConfig()
  const candidates = listBindCandidates(ifaces())
  // 卡在钥匙串授权上时,别显示成"启动失败" —— 它其实在等你点一个系统弹窗。
  const waitingKeychain = keychainWait > 0 && Date.now() - keychainWait > 1500
  // 「几台连着」和「哪几台连着」取自同一次调用 —— 分两次取的话,恰好在这两行之间掉线的
  // 那台会让个数和列表对不上(界面就会显示「连着 1 台」却一行都没标)。
  const connectedIds = handle?.connectedDevices() ?? []
  const state = handle ? 'running' : !config.enabled ? 'off' : waitingKeychain ? 'waiting-network' : (lastFailure?.state ?? 'error')
  return {
    config,
    state,
    ...(handle
      ? {}
      : waitingKeychain
        ? {
            message:
              '正在等系统钥匙串授权 —— 屏幕上应该有一个「Selena 想要使用您存储在钥匙串中的机密信息」的弹窗(可能被别的窗口挡住了),点「始终允许」。' +
              '(每次重新打包 Selena 都会问一次:ad-hoc 签名的指纹每次都不一样,钥匙串认不出来。)'
          }
        : lastFailure
          ? { message: lastFailure.message }
          : {}),
    url: handle?.url ?? '',
    candidates,
    devices: listDevices(),
    connectedIds,
    connected: connectedIds.length,
    ...(handle?.lastIssue?.() ? { lastIssue: handle.lastIssue() } : {}),
    secureStorage: secureAvailable(),
    cert: certInfo()
  }
}

/** 改配置就重起一次 —— 地址/域名/端口变了,证书 SAN 和二维码都得跟着变。 */
async function applyConfig(patch: unknown): Promise<RemoteStatus> {
  const before = getRemoteConfig()
  const after = setRemoteConfig(patch)
  const restartNeeded =
    after.enabled !== before.enabled ||
    after.address !== before.address ||
    after.port !== before.port ||
    // ⚠️ **域名也要算进来。** 名字清单在启动时算一次就固定(Host 白名单、CSP、SAN 全从它来),
    // 不重启的话:改完域名界面上显示的是新的,而服务端认的还是旧的 —— 手机会拿到 403,
    // 而屏幕上那张二维码看着完全正常。
    after.hostnames.join(',') !== before.hostnames.join(',') ||
    // 中继同理:Host/Origin 白名单、中继那张叶证书、SNI 闸认的名单,全是启动时固定的。
    // ⚠️ reconcileAfterWake 只比直连名单(lastCertNames),中继名单变了**只**靠这一行重启。
    after.relayHosts.join(',') !== before.relayHosts.join(',')
  if (restartNeeded) {
    await stop('user')
    lastFailure = null
    if (after.enabled) await start()
  }
  return status()
}

export function registerRemoteHandlers(): void {
  ipcMain.handle(CH.remote.status, () => status())
  ipcMain.handle(CH.remote.setConfig, (_e, patch: unknown) => applyConfig(patch))

  ipcMain.handle(CH.remote.pair, (): PairingOffer | null => handle?.mintPairing() ?? null)

  ipcMain.handle(CH.remote.renameDevice, (_e, id: unknown, label: unknown) => {
    renameDevice(id, label)
    return status()
  })
  ipcMain.handle(CH.remote.revoke, (_e, id: unknown) => {
    if (typeof id === 'string' && revokeDevice(id)) {
      handle?.dropDevice(id)
      // 它手上那几张预览票也要作废 —— 票不验身份(核销时没有令牌可验),只删记录、掐连接
      // 的话,被吊销的这台还能拿旧 URL 再读五分钟。
      dropPreviewTicketsFor(id)
      appendAudit({ runId: '-', tool: '-', danger: 'normal', decision: 'remote-revoke', title: '已吊销一台手机' })
    }
    return status()
  })
  ipcMain.handle(CH.remote.revokeAll, () => {
    for (const d of listDevices()) {
      handle?.dropDevice(d.id)
      dropPreviewTicketsFor(d.id)
    }
    revokeAllDevices()
    appendAudit({ runId: '-', tool: '-', danger: 'normal', decision: 'remote-revoke-all', title: '已吊销全部手机' })
    return status()
  })

  /** 「在访达中显示」—— AirDrop 给手机是装 CA 最省事的一条路。 */
  ipcMain.handle(CH.remote.revealCa, () => {
    const p = certInfo().caPath
    if (p) shell.showItemInFolder(p)
    return Boolean(p)
  })

  /** 没配过地址时,设置页拿它当默认。 */
  ipcMain.handle(CH.remote.suggestAddress, () => suggestAddress(ifaces()))

  /**
   * 「发一条测试通知」。
   *
   * **这是产品该有的入口,不是脚手架**:换手机、重装 app、iOS 升级之后,"推送还通不通"
   * 只有真推一条才知道 —— 而在那之前唯一的验证方式是等她下次真卡住(那时候才发现不通就太晚了)。
   *
   * 回的是一句人话(`describeNotifyResult`),设置页原样显示。**刻意不回结构体** ——
   * 这几种情况(没人订 / 被苹果拒 / 连不上苹果 / 订阅失效已清)该说的话完全不同,
   * 而把那套判断放在渲染层就等于造第二处真值。
   */
  ipcMain.handle(CH.remote.pushTest, async () => {
    const { notifyPhones, describeNotifyResult } = await import('./push-notify')
    return describeNotifyResult(
      await notifyPhones({
        title: 'Selena',
        body: '这是一条测试通知 —— 你在手机上看到它,说明推送通了。',
        tag: 'test'
      })
    )
  })
}

/** 启动时按配置决定要不要拉起。**没开就什么都不做**(连 server 模块都不加载)。 */
export function maybeAutostartRemote(): void {
  if (!getRemoteConfig().enabled) return

  // `npm run dev:live` 是显式和正式实例共用真实 userData,于是读到的是**同一份**
  // remote-config.json —— 同一个地址、同一个端口,而端口在正式实例手里。启了必然
  // EADDRINUSE,而 EADDRINUSE 刻意不自动换端口(phone-net.ts),结果就是永久停在 error。
  //
  // 所以这里干脆不启,并且**写一条明确的 lastFailure**:状态归约那行末尾是 `?? 'error'`
  // (见 status()),什么都不写的话药丸照样红,还只有「手机远程出错」四个字、连原因都没有。
  if (sharingRealUserData()) {
    failStart('error', '调试实例(dev:live)不启手机远程:端口在正式实例手里。要调这块就用 npm run dev。')
    return
  }
  void start()

  // 锁屏/睡眠只在 macOS 和 Windows 上有这两个事件;Linux 上不注册,免得挂一个永不触发的监听。
  if (process.platform === 'darwin' || process.platform === 'win32') {
    powerMonitor.on('lock-screen', () => {
      if (getRemoteConfig().pauseOnLock) void stop('lock')
    })
    // 不再只在 `pauseOnLock` 时才动 —— `reconcileAfterWake` 自己会判断"该不该启动/
    // 该不该重启",`pauseOnLock` 关着时它就是个比对名单的空操作。解锁常常比开盖晚几秒
    // (要输密码),那几秒恰好是 WiFi 重新关联、DHCP 落定的窗口,白捡一次检查的机会。
    powerMonitor.on('unlock-screen', scheduleWakeRecheck)
  }
  powerMonitor.on('suspend', () => void stop('suspend'))
  // 开盖/唤醒。**不直接 start()** —— 见 `WAKE_RECHECK_DELAYS_MS` 头上那段:这一刻的网卡
  // 快照多半还跟不上(WiFi 没重新关联完),直接签一次证书只会把"不完整"焊死。
  powerMonitor.on('resume', scheduleWakeRecheck)
  app.on('before-quit', () => void stop('quit'))
}

/**
 * 「手机远程」此刻**真在跑**吗。
 *
 * `handle` 只在 `h.state === 'running'` 那一支才赋值(见 start()),所以这个判据没有中间态:
 * 不是"开关开着",而是"手机此刻连得上"。
 *
 * 给推送用(push-stuck.ts 的最后一道闸):服务没跑的时候往手机推一张权限卡是**死路** ——
 * 他点开只会看到"还没连上"。默认 `pauseOnLock: true`,所以锁屏走人恰好落在这一档里,
 * 而那正是"他不在电脑前"最典型的情形 —— 这个耦合在设置页里明说了,别让人自己撞。
 */
export function remoteServerRunning(): boolean {
  return handle !== null
}

// 这里原先有个 `remoteSecureStorageAvailable()`,body 是 `safeStorage.isEncryptionAvailable()`。
// 2026-09-04 删掉,理由两条,第二条才是重点:
//   · 它**一个调用方都没有**,而 `phone-store.ts` 的 `secureAvailable()` 是逐字同样的东西、
//     早就换成了 `secretBox` —— 留着只是同一判据的第二份、且是过时的那份。
//   · ⚠️ macOS 上 `safeStorage.isEncryptionAvailable()` **不是一次便宜的探测**:底下是
//     `OSCrypt::IsEncryptionAvailable()` → `GetEncryptionKey()` → `KeychainPassword::GetPassword()`
//     → `SecItemCopyMatching`,**光问一句"能不能用"就会弹钥匙串授权框**。整个 secret-box 换后端
//     就是为了消掉那个框(见 `secret-box.ts` 头注),把这么一个签名人畜无害的函数导出着,等于
//     给后面接设置页的人留了一颗踩上就复发的雷。要判可用性,调 `remoteStore.secureAvailable()`。
