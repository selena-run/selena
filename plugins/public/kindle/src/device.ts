// 碰设备的那几步:ssh 到 Kindle(USB 网络,默认 192.168.2.2),把 PNG 从 stdin 灌过去,调 show.sh 显示。
// 命令和 ssh 选项照抄 tools/kindle-ctl.sh(都在真机上跑过);这里只是不经 bash、直接 spawn ssh。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { ORIENTATIONS, type Orientation } from './png'
import { PACK_FILES, SET_IMAGES, type DeviceSet, type PackFiles } from './render-wire'

export const DEFAULT_HOST = '192.168.2.2'

/** Kindle 上的 dropbear 是 2015 年的,只会 SHA1 的 ssh-rsa;主机密钥每次重刷 USBNetwork 都变,所以不记 known_hosts。 */
export const SSH_OPTS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=8',
  '-o', 'HostKeyAlgorithms=+ssh-rsa',
  '-o', 'PubkeyAcceptedAlgorithms=+ssh-rsa',
  '-o', 'StrictHostKeyChecking=no',
  '-o', 'UserKnownHostsFile=/dev/null',
  '-o', 'LogLevel=ERROR'
]

/** 远端非交互 shell 的 PATH 里没有 /usr/sbin(eips、hwclock 在那儿)。 */
const REMOTE_PATH = 'export PATH=$PATH:/usr/sbin:/sbin:/mnt/us/usbnet/bin; '
const INBOX = '/mnt/us/dash/inbox/push.png'

/** noscene 只有 {@link lockScene} 会回:设备上没有能用的离线包,屏上没动。 */
export type PushKind = 'shown' | 'unchanged' | 'invalid' | 'busy' | 'error' | 'unreachable' | 'noscene'

export interface PushResult {
  kind: PushKind
  /** show.sh 报的那张图的 md5(shown / unchanged 才有)。 */
  md5?: string
  /** 给人看的一句。 */
  detail: string
}

/**
 * show.sh 的退出码:0 `shown <md5>` / 3 `unchanged <md5>` / 2 `invalid <原因>` / 1 `busy` 或 `error …`。
 * ssh 自己连不上是 255。
 */
export function parsePush(code: number | null, stdout: string, stderr: string): PushResult {
  const line = stdout.trim().split('\n').pop()?.trim() ?? ''
  const [word, ...rest] = line.split(/\s+/)
  const tail = rest.join(' ')
  const why = (stderr.trim().split('\n').pop() ?? '').trim()
  if (code === 0 && word === 'shown') return { kind: 'shown', md5: tail || undefined, detail: '已显示' }
  if (code === 3 && word === 'unchanged') return { kind: 'unchanged', md5: tail || undefined, detail: '和屏上那张一样,没刷' }
  if (code === 2 && word === 'invalid') return { kind: 'invalid', detail: `设备说图不合规:${tail}` }
  if (code === 4 && word === 'noscene') return { kind: 'noscene', detail: '设备上没有能用的离线包' }
  if (code === 1 && word === 'busy') return { kind: 'busy', detail: '设备上一张还在刷,这次跳过' }
  if (code === 255) return { kind: 'unreachable', detail: `连不上 Kindle${why ? `:${why}` : ''}` }
  if (code === 127) return { kind: 'error', detail: OUTDATED }
  return { kind: 'error', detail: line || why || `ssh 退出 ${code}` }
}

/** 设备上的 sh 找不到脚本 = 退出 127:插件比设备上的脚本新(P4 加了 present.sh / orient.sh / keys.sh)。 */
export const OUTDATED = 'Kindle 上的脚本是旧版(缺这一步要用的脚本):在 Mac 上跑一次 plugins/public/kindle/tools/kindle-ctl.sh deploy'

export interface SshOpts {
  host?: string
  /** 不给就用 ssh 默认的那把。 */
  key?: string
  timeoutMs?: number
  /** 单测换成假的 ssh。 */
  ssh?: string
}

function sshBin(o: SshOpts): string {
  if (o.ssh) return o.ssh
  // Selena 从 Dock 起时 PATH 可能很短;mac / Linux 上 ssh 都在 /usr/bin
  return existsSync('/usr/bin/ssh') ? '/usr/bin/ssh' : 'ssh'
}

/** 在 Kindle 上跑一条命令,stdin 可喂字节。 */
export function kindleRun(cmd: string, stdin: Buffer | null, o: SshOpts = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const args = [...SSH_OPTS, ...(o.key ? ['-i', o.key] : []), `root@${o.host ?? DEFAULT_HOST}`, REMOTE_PATH + cmd]
  const timeoutMs = o.timeoutMs ?? 60_000
  return new Promise((resolve) => {
    // ⚠️ 插件宿主的环境里可能带着 ELECTRON_RUN_AS_NODE,ssh 再起的东西(ProxyCommand 之类)里有 node 就会变成 Electron
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.SELENA_KINDLE_RENDER
    const child = spawn(sshBin(o), args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (r: { code: number | null; stdout: string; stderr: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      // 不等 close:ssh 派生的孙进程(ProxyCommand 之类)要是还攥着管道,close 会跟着它一起拖
      child.stdout.destroy()
      child.stderr.destroy()
      finish({ code: null, stdout, stderr: `${Math.ceil(timeoutMs / 1000)} 秒没跑完,已掐掉` })
    }, timeoutMs)
    child.stdout.on('data', (c: Buffer) => {
      stdout = (stdout + c.toString('utf8')).slice(-8192)
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString('utf8')).slice(-8192)
    })
    child.on('error', (e) => finish({ code: null, stdout, stderr: `起不来 ssh:${e.message}` }))
    child.on('close', (code) => finish({ code, stdout, stderr }))
    child.stdin.on('error', () => {})
    child.stdin.end(stdin ?? undefined)
  })
}

/** 探 22 端口通不通(只连 TCP,不做 ssh 握手 —— 设备上的 dropbear 握一次要一秒多)。 */
export function probe(o: { host?: string; port?: number; timeoutMs?: number } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host: o.host ?? DEFAULT_HOST, port: o.port ?? 22 })
    const done = (ok: boolean): void => {
      s.destroy()
      resolve(ok)
    }
    s.setTimeout(o.timeoutMs ?? 3000, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

/** 传图并显示。`force` = 和屏上一样也重刷(show.sh -f)。 */
export async function pushPng(png: Buffer, o: SshOpts & { force?: boolean } = {}): Promise<PushResult> {
  const r = await kindleRun(`cat > ${INBOX} && /mnt/us/dash/show.sh ${o.force ? '-f ' : ''}${INBOX}`, png, o)
  return parsePush(r.code, r.stdout, r.stderr)
}

// ── 横屏(P4):整套图、方向、方向键 ────────────────────────────────────────

/**
 * 最小的 ustar 打包:只有普通文件、名字不超过 100 字节。busybox 1.7 的 tar 不认 pax 扩展头,
 * 所以不用库(库默认会写 pax),自己按 POSIX ustar 拼 512 字节的头。
 */
export function ustar(files: Array<{ name: string; data: Buffer }>, mtimeS = Math.floor(Date.now() / 1000)): Buffer {
  const blocks: Buffer[] = []
  const oct = (n: number, len: number): string => n.toString(8).padStart(len - 1, '0') + '\0'
  for (const f of files) {
    if (Buffer.byteLength(f.name) > 100) throw new Error(`tar 名字太长:${f.name}`)
    const h = Buffer.alloc(512)
    h.write(f.name, 0, 'utf8')
    h.write(oct(0o644, 8), 100, 'ascii')
    h.write(oct(0, 8), 108, 'ascii')
    h.write(oct(0, 8), 116, 'ascii')
    h.write(oct(f.data.length, 12), 124, 'ascii')
    h.write(oct(mtimeS, 12), 136, 'ascii')
    h.write('        ', 148, 'ascii') // 算校验和时这 8 字节按空格算
    h.write('0', 156, 'ascii')
    h.write('ustar\0', 257, 'ascii')
    h.write('00', 263, 'ascii')
    h.write('root', 265, 'ascii')
    h.write('root', 297, 'ascii')
    let sum = 0
    for (const b of h) sum += b
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
    blocks.push(h, f.data)
    const padLen = (512 - (f.data.length % 512)) % 512
    if (padLen) blocks.push(Buffer.alloc(padLen))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

const SET_DIR = '/mnt/us/dash/inbox/set'

/** pushSet 的远端命令:旧的半套先清掉(上次中途断了的话),解包,present.sh 收进 state/set/ 并显示当前方向那张。 */
export function pushSetCommand(force: boolean, locked = false): string {
  // PRIVATE:这套是锁屏页,断线时 Kindle 不用再换成离线页(旧版脚本不看这个变量)
  return `rm -rf ${SET_DIR} && mkdir -p ${SET_DIR} && cd ${SET_DIR} && tar -xf - && ${locked ? 'PRIVATE=1 ' : ''}/mnt/us/dash/present.sh${force ? ' -f' : ''}`
}

/**
 * 整套图一起推(一条 ssh,一个 tar):三个方向各一张,加两张横向转到头的提示图。设备显示它当前方向那张,
 * 其余的留在设备上,按转屏键时不用等 Mac。输出和退出码同 show.sh,所以 {@link parsePush} 照用。
 */
export async function pushSet(set: DeviceSet, o: SshOpts & { force?: boolean; locked?: boolean } = {}): Promise<PushResult> {
  const tar = ustar(SET_IMAGES.map((k) => ({ name: `${k}.png`, data: set[k] })))
  const r = await kindleRun(pushSetCommand(Boolean(o.force), Boolean(o.locked)), tar, o)
  return parsePush(r.code, r.stdout, r.stderr)
}

/** 让设备自己换成锁屏页,之后钟点、日期、天气由它自己走(scene.sh lock)。要先推过离线包。 */
export async function lockScene(o: SshOpts = {}): Promise<PushResult> {
  const r = await kindleRun('/mnt/us/dash/scene.sh lock', null, o)
  return parsePush(r.code, r.stdout, r.stderr)
}

const SCENE_DIR = '/mnt/us/dash/inbox/scene'

export interface PackResult {
  ok: boolean
  /** 装上的版本(= 包的 md5),和 status 报的 scene 对得上。 */
  version?: string
  detail: string
}

export function parseInstall(code: number | null, stdout: string, stderr: string): PackResult {
  const line = stdout.trim().split('\n').pop()?.trim() ?? ''
  const why = (stderr.trim().split('\n').pop() ?? '').trim()
  const m = /^installed ([0-9a-f]{32})$/.exec(line)
  if (code === 0 && m) return { ok: true, version: m[1], detail: '已装上' }
  if (code === 127) return { ok: false, detail: OUTDATED }
  if (code === 255) return { ok: false, detail: `连不上 Kindle${why ? `:${why}` : ''}` }
  if (line === 'bad-pack') return { ok: false, detail: '传到 Kindle 上的包不完整(线松了,或者 Kindle 存储满了)' }
  if (line === 'busy') return { ok: false, detail: '设备一直在刷屏,没换上' }
  return { ok: false, detail: why || line || `ssh 退出 ${code}` }
}

/** 推离线包(十几 MB):解到 inbox/scene/,scene.sh 核对过才换上。 */
export async function pushPack(p: PackFiles, o: SshOpts = {}): Promise<PackResult> {
  const tar = ustar(PACK_FILES.map((k) => ({ name: k, data: p[k] })))
  const r = await kindleRun(`rm -rf ${SCENE_DIR} && mkdir -p ${SCENE_DIR} && cd ${SCENE_DIR} && tar -xf - && /mnt/us/dash/scene.sh install`, tar, { timeoutMs: 180_000, ...o })
  return parseInstall(r.code, r.stdout, r.stderr)
}

export interface OrientResult {
  ok: boolean
  orientation?: Orientation
  /** show.sh 的第一个词(shown / unchanged / busy …),或 saved(普通模式只记下)/ noimage(设备上还没有那张)。 */
  outcome?: string
  detail: string
}

const asOrientation = (v: unknown): Orientation | null => (ORIENTATIONS.includes(v as Orientation) ? (v as Orientation) : null)

export function parseOrient(code: number | null, stdout: string, stderr: string): OrientResult {
  const line = stdout.trim().split('\n').pop()?.trim() ?? ''
  const [o, outcome] = line.split(/\s+/)
  const orientation = asOrientation(o)
  const why = (stderr.trim().split('\n').pop() ?? '').trim()
  if (code === 127) return { ok: false, detail: OUTDATED }
  if (code === 255) return { ok: false, detail: `连不上 Kindle${why ? `:${why}` : ''}` }
  if (code === 0 && orientation && outcome) {
    const detail =
      outcome === 'saved' ? '已记下;切回看板模式时按这个方向显示'
      : outcome === 'noimage' ? '已记下;设备上还没有这个方向的图,推一次就有'
      : outcome === 'busy' ? '已记下;设备一直在刷别的,下次推送时转过来'
      : '已换向'
    return { ok: true, orientation, outcome, detail }
  }
  return { ok: false, orientation: orientation ?? undefined, outcome, detail: line || why || `ssh 退出 ${code}` }
}

/** 设方向(orient.sh):看板模式下立刻换成设备上已有的那张。 */
export async function setOrientation(orientation: Orientation, o: SshOpts = {}): Promise<OrientResult> {
  // orient.sh 撞上正在推的那一趟会等锁,最多 8 秒
  const r = await kindleRun(`/mnt/us/dash/orient.sh ${orientation}`, null, { timeoutMs: 40_000, ...o })
  return parseOrient(r.code, r.stdout, r.stderr)
}

export const LEARN_S = 30

/** 转屏键的方向:cw = 顺时针键(画面跟着顺时针转 90°),ccw = 逆时针键。 */
export type RotDir = 'cw' | 'ccw'
export const ROT_LABEL: Record<RotDir, string> = { cw: '顺时针键', ccw: '逆时针键' }

export interface LearnResult {
  ok: boolean
  key?: number
  detail: string
}

export function parseLearn(code: number | null, stdout: string, stderr: string, dir?: RotDir): LearnResult {
  const line = stdout.trim().split('\n').pop()?.trim() ?? ''
  const why = (stderr.trim().split('\n').pop() ?? '').trim()
  if (code === 127) return { ok: false, detail: OUTDATED }
  if (code === 255) return { ok: false, detail: `连不上 Kindle${why ? `:${why}` : ''}` }
  const m = /^learned (\d+)(?: (cw|ccw))?$/.exec(line)
  // 旧脚本不认方向参数,照旧记成「来回切」的键,回的那行不带方向
  if (code === 0 && m && dir && m[2] !== dir) return { ok: false, detail: `Kindle 上的脚本是旧版,键码 ${m[1]} 被记成了不分方向的来回切键:在 Mac 上跑一次 plugins/public/kindle/tools/kindle-ctl.sh deploy 再设` }
  if (code === 0 && m) return { ok: true, key: Number(m[1]), detail: `${dir ? ROT_LABEL[dir] : '方向键'}设成了键码 ${m[1]}` }
  if (code === 0 && line === 'timeout') return { ok: false, detail: `${LEARN_S} 秒里 Kindle 上没读到按键` }
  if (code === 0 && line === 'not-dash') return { ok: false, detail: 'Kindle 在普通模式:键归原生界面,先切到看板模式再设' }
  return { ok: false, detail: line || why || `ssh 退出 ${code}` }
}

/** 等人在 Kindle 上按一个键,记成顺时针 / 逆时针键(keys.sh learn)。要等人,ssh 超时给足。 */
export async function learnKey(dir: RotDir, o: SshOpts = {}): Promise<LearnResult> {
  const r = await kindleRun(`/mnt/us/dash/keys.sh learn ${LEARN_S} ${dir}`, null, { timeoutMs: (LEARN_S + 20) * 1000, ...o })
  return parseLearn(r.code, r.stdout, r.stderr, dir)
}

// ── 设备状态 / 校时 / 切模式(P3)──────────────────────────────────────────────

/** status.sh 那一行 JSON 里插件用得上的几项(README §6.2)。 */
export interface DeviceStatus {
  /** Kindle 本地钟点 `YYYY-MM-DD HH:MM:SS`。 */
  time: string
  epoch: number
  battery: number | null
  charging: boolean
  /** `dash` = 原生界面停着(看板模式);`normal` = 普通 Kindle。 */
  mode: 'dash' | 'normal'
  usbnet: boolean
  /** 最后一次真刷屏的时刻(秒)。 */
  lastShow: number | null
  /** 设备当前方向(按方向键会变);旧版脚本不报 = portrait。 */
  orientation: Orientation
  /** 按键监听在跑。旧版脚本不报 = null。 */
  keys: boolean | null
  /** 旧式「竖放 <-> 横放来回切」的键码(不带方向的;还没设 = 空)。 */
  orientKeys: number[]
  /** 顺时针键 / 逆时针键的键码(orient_keys 里的「191:cw」「104:ccw」)。 */
  cwKeys: number[]
  ccwKeys: number[]
  /** 设备上的电池保护配置(batt.sh);旧版脚本没有 batt.sh = null。 */
  battGuard: BattGuard | null
  /** 充电开关(charger_state ≠ 0)。读不到那个节点(不是 K3 / 旧脚本)= null。 */
  chargeEnabled: boolean | null
  /** 电池保护停充的时刻(秒,设备钟);没在停 = null。 */
  battHold: number | null
  /** cron 里有每分钟的 batt.sh tick。旧脚本 = null。 */
  battCron: boolean | null
  /** 断线换页(link.sh)在跑。旧版脚本没有它 = null。 */
  linkGuard: boolean | null
  /** 屏上是离线页,等这边推新的换掉。 */
  away: boolean
  /** 设备上离线包的版本;空串 = 还没有,`bad` = 有,但这台显示不了。旧版脚本没有 scene.sh = null。 */
  scene: string | null
}

/** 电池保护(README §6.8):到 hi% 停充,降到 lo% 再充。 */
export interface BattGuard {
  on: boolean
  lo: number
  hi: number
}
export const BATT_DEFAULT: BattGuard = { on: false, lo: 40, hi: 80 }
/** batt.sh 认的范围:下限 ≥ 20,上限 ≤ 100,上限比下限至少高 5。 */
export const BATT_MIN_LO = 20
export const BATT_MIN_GAP = 5

export function battGuardOk(g: BattGuard): boolean {
  return Number.isInteger(g.lo) && Number.isInteger(g.hi) && g.lo >= BATT_MIN_LO && g.hi <= 100 && g.hi - g.lo >= BATT_MIN_GAP
}

/** status.sh 的 batt_guard:"on 40 80" / "off"。 */
function parseBattGuard(v: unknown): BattGuard | null {
  if (v === 'off') return { ...BATT_DEFAULT, on: false }
  const m = typeof v === 'string' ? /^on (\d+) (\d+)$/.exec(v) : null
  return m ? { on: true, lo: Number(m[1]), hi: Number(m[2]) } : null
}

/** orient_keys 那串拆成三类:光键码 = 来回切,「键码:cw」「键码:ccw」= 带方向。 */
function parseOrientKeys(v: unknown): Pick<DeviceStatus, 'orientKeys' | 'cwKeys' | 'ccwKeys'> {
  const out: Pick<DeviceStatus, 'orientKeys' | 'cwKeys' | 'ccwKeys'> = { orientKeys: [], cwKeys: [], ccwKeys: [] }
  if (typeof v !== 'string') return out
  for (const t of v.split(/\s+/)) {
    const m = /^(\d+)(?::(cw|ccw))?$/.exec(t)
    if (!m) continue
    const k = Number(m[1])
    if (m[2] === 'cw') out.cwKeys.push(k)
    else if (m[2] === 'ccw') out.ccwKeys.push(k)
    else out.orientKeys.push(k)
  }
  return out
}

export function parseStatus(line: string): DeviceStatus | null {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || typeof j['epoch'] !== 'number') return null
  const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return {
    time: typeof j['time'] === 'string' ? j['time'] : '',
    epoch: j['epoch'],
    battery: n(j['battery']),
    charging: j['charging'] === true,
    mode: j['mode'] === 'normal' ? 'normal' : 'dash',
    usbnet: j['usbnet'] === true,
    lastShow: n(j['last_show']),
    orientation: asOrientation(j['orientation']) ?? 'portrait',
    keys: typeof j['keys'] === 'boolean' ? j['keys'] : null,
    ...parseOrientKeys(j['orient_keys']),
    battGuard: parseBattGuard(j['batt_guard']),
    chargeEnabled: typeof j['charge_enabled'] === 'boolean' ? j['charge_enabled'] : null,
    battHold: n(j['batt_hold']),
    battCron: typeof j['batt_cron'] === 'boolean' ? j['batt_cron'] : null,
    linkGuard: typeof j['link_guard'] === 'boolean' ? j['link_guard'] : null,
    away: j['away'] === true,
    scene: typeof j['scene'] === 'string' ? j['scene'] : null
  }
}

/** busybox 1.7 的 date 只认 `MMDDhhmmYYYY.ss`;Kindle 时区是 GMT+8(实测),所以直接给本机本地时间。 */
export function kindleStamp(ms: number): string {
  const d = new Date(ms)
  const p = (x: number): string => String(x).padStart(2, '0')
  return `${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${d.getFullYear()}.${p(d.getSeconds())}`
}

/** 偏差超过这么多秒才校(含一次 ssh 握手的延迟,约 1 秒;不必每 5 分钟写一次硬件时钟)。 */
export const CLOCK_TOLERANCE_S = 5

export interface TendResult {
  /** ssh 通了、status.sh 也回了。 */
  ok: boolean
  status?: DeviceStatus
  /** 校时前 Kindle 比本机快多少秒(负 = 慢)。含握手延迟,只当量级看。 */
  skewS?: number
  /** 这一趟校了时钟。 */
  clockSet?: boolean
  /** 这一趟把普通模式切回了看板。 */
  switchedToDash?: boolean
  detail: string
}

/**
 * 一条 ssh 里做完例行的几件事(dropbear 握一次手要一秒多,别分三次):
 *  1. 校时(F10):偏差超过 {@link CLOCK_TOLERANCE_S} 秒才 `date … && hwclock -w`;
 *  2. `wantDash` 且原生界面在跑(= 普通模式)→ `mode.sh dash`(F9;它会顺手重画 current.png);
 *  3. 看板模式下确保按键监听在跑(P4);
 *  4. 给了 `batt` 就把设备上的电池保护对齐成这样(`batt.sh ensure`:一样就只检查一次);不给 = 不碰;
 *  5. 给了 `linkGuard` 就开 / 关断线换页(`link.sh ensure`);不给 = 不碰;
 *  6. `status.sh` 回一行 JSON(F7)。
 */
export function tendCommand(now: number, wantDash: boolean, batt?: BattGuard, linkGuard?: boolean): string {
  const epoch = Math.floor(now / 1000)
  return [
    `B=$(date +%s); D=$((B-${epoch}))`,
    `if [ $D -gt ${CLOCK_TOLERANCE_S} -o $D -lt -${CLOCK_TOLERANCE_S} ]; then if date ${kindleStamp(now)} >/dev/null 2>&1 && hwclock -w >/dev/null 2>&1; then echo "clock $D set"; else echo "clock $D failed"; fi; else echo "clock $D kept"; fi`,
    ...(wantDash ? ['if pidof cvm >/dev/null 2>&1; then /mnt/us/dash/mode.sh dash >/dev/null 2>&1 && echo "mode switched"; fi'] : []),
    // 看板模式下按键监听该在跑(mode.sh dash 会起它;设备在看板模式时换了脚本、或者监听自己死了,靠这里拉起来)。
    // 旧版脚本没有 keys.sh,跳过
    'if ! pidof cvm >/dev/null 2>&1 && [ -x /mnt/us/dash/keys.sh ]; then /mnt/us/dash/keys.sh start >/dev/null 2>&1; fi',
    // 旧版脚本没有 batt.sh,跳过(status.sh 的 batt_guard 是 null,设置页据此说要 deploy)
    ...(batt && battGuardOk(batt) ? [`if [ -x /mnt/us/dash/batt.sh ]; then /mnt/us/dash/batt.sh ensure ${batt.on ? `on ${batt.lo} ${batt.hi}` : 'off'} >/dev/null 2>&1; fi`] : []),
    ...(linkGuard === undefined ? [] : [`if [ -x /mnt/us/dash/link.sh ]; then /mnt/us/dash/link.sh ensure ${linkGuard ? 'on' : 'off'} >/dev/null 2>&1; fi`]),
    '/mnt/us/dash/status.sh'
  ].join('; ')
}

export function parseTend(code: number | null, stdout: string, stderr: string): TendResult {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean)
  const out: TendResult = { ok: false, detail: '' }
  for (const l of lines) {
    const c = /^clock (-?\d+) (set|kept|failed)$/.exec(l)
    if (c) {
      out.skewS = Number(c[1])
      if (c[2] === 'set') out.clockSet = true
    }
    if (l === 'mode switched') out.switchedToDash = true
  }
  const st = parseStatus(lines.filter((l) => l.startsWith('{')).pop() ?? '')
  if (code === 0 && st) {
    out.ok = true
    out.status = st
    // 切完模式后 status.sh 才跑,所以 status.mode 已经是切过之后的
    out.detail = 'ok'
    return out
  }
  const why = (stderr.trim().split('\n').pop() ?? '').trim()
  out.detail = code === 255 ? `连不上 Kindle${why ? `:${why}` : ''}` : why || lines.pop() || `ssh 退出 ${code}`
  return out
}

export async function tend(o: SshOpts & { now?: number; wantDash?: boolean; batt?: BattGuard; linkGuard?: boolean } = {}): Promise<TendResult> {
  const now = o.now ?? Date.now()
  // mode.sh dash 停原生界面要 3 秒左右
  const r = await kindleRun(tendCommand(now, Boolean(o.wantDash), o.batt, o.linkGuard), null, { timeoutMs: 40_000, ...o })
  return parseTend(r.code, r.stdout, r.stderr)
}

/** 手动切模式。`normal` 起原生界面要 60–75 秒才出主页,mode.sh 把它放到后台了,这里很快就回。 */
export async function setMode(mode: 'dash' | 'normal', o: SshOpts = {}): Promise<{ ok: boolean; detail: string }> {
  const r = await kindleRun(`/mnt/us/dash/mode.sh ${mode}`, null, { timeoutMs: 40_000, ...o })
  const last = r.stdout.trim().split('\n').pop()?.trim() ?? ''
  if (r.code === 0 && last === mode) return { ok: true, detail: mode === 'dash' ? '已切到看板模式' : '已切到普通模式(原生界面约一分钟后出来)' }
  const why = (r.stderr.trim().split('\n').pop() ?? '').trim()
  return { ok: false, detail: r.code === 255 ? `连不上 Kindle${why ? `:${why}` : ''}` : why || last || `ssh 退出 ${r.code}` }
}

// ── Mac 这一侧的 USB 网卡(F13)──────────────────────────────────────────────

export const MAC_IP = '192.168.2.1'
export const NET_SERVICE = 'RNDIS/Ethernet Gadget'

export type NetKind = 'ok' | 'set' | 'no-service' | 'failed' | 'skipped'
export interface NetResult {
  kind: NetKind
  detail: string
}

/** Mac 这边有没有 192.168.2.1 这个地址:Kindle 那块 USB 网卡一拔就没、一插就有。只查本机,不碰网络。 */
export const macLinkUp = (): boolean => Object.values(networkInterfaces()).some((l) => l?.some((a) => a.address === MAC_IP))

type Exec = (file: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>

const execFile: Exec = (file, args) =>
  new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')))
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })

/**
 * 确保 Mac 上 Kindle 那块 USB 网卡是 192.168.2.1/24(照 `kindle-ctl.sh net`)。只在 macOS 上做;
 * 地址已经对就什么都不改。`networksetup -setmanual` 不要 sudo(管理员账号,2026-12-20 实测),
 * 还原是 `networksetup -setdhcp "RNDIS/Ethernet Gadget"`。
 */
export async function ensureMacNet(o: { platform?: string; exec?: Exec; bin?: string } = {}): Promise<NetResult> {
  if ((o.platform ?? process.platform) !== 'darwin') return { kind: 'skipped', detail: '不是 macOS,网卡要自己配' }
  const run = o.exec ?? execFile
  const bin = o.bin ?? '/usr/sbin/networksetup'
  const list = await run(bin, ['-listallnetworkservices'])
  if (list.code !== 0) return { kind: 'failed', detail: `networksetup 列不出网络服务:${list.stderr.trim() || `退出 ${list.code}`}` }
  // 停用的服务前面带 *
  const names = list.stdout.split('\n').map((l) => l.trim().replace(/^\*\s*/, ''))
  if (!names.includes(NET_SERVICE)) return { kind: 'no-service', detail: `Mac 上没有「${NET_SERVICE}」:Kindle 没插,或者没开 USB 网络` }
  const info = await run(bin, ['-getinfo', NET_SERVICE])
  if (info.code === 0 && info.stdout.split('\n').some((l) => l.trim() === `IP address: ${MAC_IP}`)) return { kind: 'ok', detail: `网卡已是 ${MAC_IP}` }
  const set = await run(bin, ['-setmanual', NET_SERVICE, MAC_IP, '255.255.255.0'])
  if (set.code !== 0) return { kind: 'failed', detail: `设网卡地址失败:${set.stderr.trim() || set.stdout.trim() || `退出 ${set.code}`}` }
  return { kind: 'set', detail: `已把「${NET_SERVICE}」设为 ${MAC_IP}/24` }
}
