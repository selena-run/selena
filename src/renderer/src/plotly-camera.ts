// ```plotly 图「转过的视角」(P1,2026-12-17)。查看层里转到哪,关掉时写回这里,快照按它重画。
//
// 关掉查看层时角度写回快照。这里是那份角度存在哪、谁来听:
//   · 键是**源码**(哈希)。同一段源码在聊天里、md 预览里、隔天再打开,都是同一张图,看到同一个角度;
//     源码改一个字就是另一张图,回到作者 / 默认机位 —— 角度跟着「这张图」走,不跟着「这个位置」走。
//   · 值是每个 scene 的 camera(eye / center / up / projection),原样是 plotly layout 的写法,
//     preparePlotly 直接盖到对应 scene 上(盖过作者写的:作者写的是起点,手转的是他后来要的)。
//   · 存 localStorage,重启还在。只是几个数,不算正文内容;封顶 300 张,按最近用过的留。
//   · 改了就在 window 上发 `selena:plotlycamera`(detail.src),聊天和 md 预览两条路各自只重画 src 相同的。
//
// 这个文件在主 bundle 里(diagram-blocks 要同步读它算缓存键),不能 import plotly。

export type Vec3 = { x: number; y: number; z: number }
export type SceneCamera = { eye: Vec3; center: Vec3; up: Vec3; projection?: { type: string } }
/** sceneId(`scene` / `scene2` …)→ camera */
export type Cameras = Record<string, SceneCamera>

export const PLOTLY_CAMERA_EVENT = 'selena:plotlycamera'
const STORE_KEY = 'selena.plotlyCameras.v1'
export const MAX_ENTRIES = 300

/** cyrb53 —— 53 位,够区分几百张图;源码可能几 MB,不直接当键。 */
export function srcKey(src: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + ':' + src.length.toString(36)
}

/** 插入顺序 = 最近用过的顺序(Map 迭代按插入序,读到就挪到最后)。 */
let mem: Map<string, Cameras> | null = null

const isVec = (v: unknown): v is Vec3 =>
  !!v && typeof v === 'object' && ['x', 'y', 'z'].every((k) => Number.isFinite((v as Record<string, unknown>)[k]))

function validCameras(v: unknown): v is Cameras {
  if (!v || typeof v !== 'object') return false
  const all = Object.entries(v as Record<string, unknown>)
  return (
    all.length > 0 &&
    all.every(([id, c]) => /^scene\d*$/.test(id) && !!c && typeof c === 'object' && isVec((c as SceneCamera).eye) && isVec((c as SceneCamera).center) && isVec((c as SceneCamera).up))
  )
}

function load(): Map<string, Cameras> {
  if (mem) return mem
  mem = new Map()
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? '[]') as unknown
    if (Array.isArray(raw))
      for (const e of raw) if (Array.isArray(e) && typeof e[0] === 'string' && validCameras(e[1])) mem.set(e[0], e[1])
  } catch {
    /* 坏了就当没有:最坏是图回到默认角度 */
  }
  return mem
}

function save(m: Map<string, Cameras>): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify([...m]))
  } catch {
    /* 存满 / 隐私模式:这次会话里照样生效,只是重启不在 */
  }
}

/** 这张图转过的视角;没转过 undefined。 */
export function plotlyCamerasOf(src: string): Cameras | undefined {
  const m = load()
  const k = srcKey(src)
  const v = m.get(k)
  if (v) {
    // 挪到最近用过的一头;只动内存,下次写回时一起落盘(读的频率远高于写,不为它写 localStorage)
    m.delete(k)
    m.set(k, v)
  }
  return v
}

/** 写回(`null` = 清掉,回到作者 / 默认机位),并通知画着这张图的地方重画。 */
export function setPlotlyCameras(src: string, cams: Cameras | null): void {
  const m = load()
  const k = srcKey(src)
  const before = m.get(k)
  if (!cams && !before) return
  if (cams && before && JSON.stringify(cams) === JSON.stringify(before)) return
  m.delete(k)
  if (cams) {
    m.set(k, cams)
    while (m.size > MAX_ENTRIES) m.delete(m.keys().next().value as string)
  }
  save(m)
  window.dispatchEvent(new CustomEvent(PLOTLY_CAMERA_EVENT, { detail: { src } }))
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-4
const sameVec = (a: Vec3, b: Vec3): boolean => near(a.x, b.x) && near(a.y, b.y) && near(a.z, b.z)

/** 两份机位是不是同一个(浮点容差;没写 projection 当 perspective)。 */
export function sameCamera(a: SceneCamera, b: SceneCamera): boolean {
  return (
    sameVec(a.eye, b.eye) &&
    sameVec(a.center, b.center) &&
    sameVec(a.up, b.up) &&
    (a.projection?.type ?? 'perspective') === (b.projection?.type ?? 'perspective')
  )
}

/** 关掉时要不要写回:每个 scene 都和基准一样 → null(清掉覆盖);否则整份存。 */
export function camerasToStore(now: Cameras, base: Cameras): Cameras | null {
  const ids = Object.keys(now)
  if (!ids.length) return null
  return ids.every((id) => base[id] && sameCamera(now[id], base[id])) ? null : now
}

/** 给测试:丢掉内存里那份,下次从 localStorage 重读。 */
export function resetPlotlyCameraMemo(): void {
  mem = null
}
