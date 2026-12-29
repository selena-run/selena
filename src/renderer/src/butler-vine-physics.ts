// 青藤顶篷的藤蔓物理 —— 面板落下时,横向主藤拱一下再恢复,两侧垂藤跟着甩。
//
// 为什么必须是 JS、不能像别的落法那样写成 CSS keyframes:
//   形变发生在**路径层**。顶篷有 13 条茎、117 枚叶花,每一帧每条茎都是一串全新的 `d`;
//   烘成关键帧的话,10 帧 × 13 条 ≈ 500KB CSS,叶子的 transform 还各要一套。
//   整幅 transform 做不到这件事:那样藤是一块刚性贴纸,横藤不会拱、垂藤不会甩。
//
// 三件事的物理(参数与幅度都是在 e2e/vine-anim-preview.html 里调、由
// e2e/labs/_vine-preview-probe.mjs 量出来的,不是估的):
//
//   ① 横藤的拱起 —— 惯性驱动的弦
//      关键在参考系:整幅顶篷仍由 CSS 做刚体平移(bh-bounce-canopy / bh-sway-canopy),
//      这里只叠**相对形变** —— 不然藤会和面板脱开。在这个随面板运动的非惯性系里,
//      柔性的藤受到假想体力 −K·a(t):
//        ∂²r/∂t² = c²·∂²r/∂x² − 2γ·∂r/∂t − K·a(t)
//        悬挂点 r=0(面板真钉在藤上)      两端自由 ∂r/∂x=0(藤梢是甩出去的,不是钉住的)
//      面板向下加速 ⇒ 惯性力向上 ⇒ 悬挂点两侧鼓出拱,减速时反向,而后阻尼衰减。
//      悬挂点在整宽的 72% 处偏右,左段 315 / 右段 135,基频 c/(4L) 差 2.3 倍 ⇒
//      右边抖得快、左边晃得慢 —— 这份不对称是几何白送的,不用手写相位差。
//
//   ② 垂藤的舞动 —— 柔链 + 参数激励
//      「弹落」明明只上下动,垂藤为什么会甩?因为藤本身带偏角,竖直加速度被折成横向力
//      f = −a·tilt·(i/n)(力臂随深度线性增长)。tilt 是从藤自己的形状量出来的,所以
//      右边那条本来往右弯的就往右甩。再加沿深度传播的波(cv=600,199 长的右垂藤末端
//      滞后 ≈ 0.33s)⇒ 鞭梢:末端幅度最大、相位最滞后。另有一路纵向场,末端跟不上根部,
//      藤被抻长再回弹。
//
//   ③ 叶片 —— 受迫-自由衰减振子,激励取所在处的局部速度。
//
// ⚠️ 两个坑,改这里之前先看清楚:
//   ·  子步必须按 CFL 自适应(c·h ≤ Δx)。横藤的 Δx 和最短那条垂藤的 Δd 差好几倍,
//      按最紧的取;写死步长时中段那两条只有 20~25 长的短须当场发散(踩过)。
//   ·  加速度要过低通。CSS 关键帧在折点(bounce 的 55%/78%)上速度是**折的**,二阶导
//      是个 δ 脉冲,差分步长取小了能量到 2.5e4,藤直接被拍飞。真实的藤有质量、有有限
//      波速,响应不了无穷加速度 —— 20ms 的差分步长 + 25ms 一阶低通就是它的低通特性。

import { DEFAULT_VINE, type VineParams } from '../../shared/store'

/** 落法。和 shared/store 的 HangerAnim 同名同值。 */
export type VineAnim = 'bounce' | 'sway'

/** 顶篷自己的坐标系:1 用户单位 = 1px(viewBox 0 0 420 230,宽也是 420) */
const VIEW_W = 420
/** y 大于它算「垂下来的藤」,小于算「横铺的藤」。顶篷主藤带在 10~40 之间。 */
const SPLIT = 42
/** 弦的定义域:比顶篷略宽一点,把伸出画布的藤梢也包进去 */
const X0 = -14
const X1 = 436
const NX = 96
const HX = (X1 - X0) / NX
/** 垂藤每段的最小长度。段数按藤长自适应 —— 一律 28 段的话短须的 Δd 会小到破 CFL。 */
const LIMB_H_MIN = 6

// 参数不写死在这儿 —— 它们存在 store 里、在 设置 → 秘书 → 吊挂装饰 的小舞台上现调现看
// (默认值和每一项的含义见 shared/store.ts 的 VineParams / DEFAULT_VINE)。

// ══════════════════════════════════════════════════════════════════════════
// 缓动与关键帧轨道 —— 复刻 styles.css 里那两套 @keyframes
//
// ⚠️ 这几组数必须和 styles.css 的 bh-bounce-panel / bh-sway-panel 一字不差:
//    物理要的是面板运动的**二阶导**,轨道对不上,藤就会在面板已经停住之后才开始晃。
//    改 CSS 那边的关键帧,这里要跟着改(那边留了指回本文件的注释)。
// ══════════════════════════════════════════════════════════════════════════

/** CSS cubic-bezier(x1,y1,x2,y2) 的数值解,牛顿迭代求 t(x) 再取 y。 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (x: number) => number {
  const cx = 3 * x1
  const bx = 3 * (x2 - x1) - cx
  const ax = 1 - cx - bx
  const cy = 3 * y1
  const by = 3 * (y2 - y1) - cy
  const ay = 1 - cy - by
  const fx = (t: number): number => ((ax * t + bx) * t + cx) * t
  const dfx = (t: number): number => (3 * ax * t + 2 * bx) * t + cx
  return (x: number): number => {
    let t = x
    for (let i = 0; i < 8; i++) {
      const e = fx(t) - x
      if (Math.abs(e) < 1e-6) break
      const d = dfx(t)
      if (Math.abs(d) < 1e-6) break
      t -= e / d
    }
    return ((ay * t + by) * t + cy) * t
  }
}

/** 把 [[进度, 值], ...] 插成一条曲线。段与段之间各自套同一条缓动 —— 这是 CSS 的语义。 */
export function makeTrack(keys: [number, number][], ease: (x: number) => number): (p: number) => number {
  return (p: number): number => {
    if (p <= keys[0][0]) return keys[0][1]
    for (let i = 1; i < keys.length; i++) {
      if (p <= keys[i][0]) {
        const [p0, v0] = keys[i - 1]
        const [p1, v1] = keys[i]
        return v0 + (v1 - v0) * ease((p - p0) / (p1 - p0))
      }
    }
    return keys[keys.length - 1][1]
  }
}

const EASE_BOUNCE = cubicBezier(0.3, 0.8, 0.35, 1)
const EASE_SWAY = cubicBezier(0.33, 0.72, 0.3, 1)

interface Track {
  dur: number
  ty: (p: number) => number
  rot: (p: number) => number
}

/** gap = 按钮底到面板顶的那道缝(--bh-gap);它是入场位移的起点,所以要现算。
 *
 *  ⚠️ 2026-08-12 起它还有**第二个用户**:butler-hanger 用这条 ty 曲线算跨缝那段藤的
 *  scaleY 关键帧(见那边的 linkKeyframes)。原先茎的关键帧是逐帧量面板、再手抄进 CSS 的
 *  一串写死值,于是两条曲线在关键帧**之间**的插值对不上(旧注释里记着差 2~3px)。
 *  现在两者读同一个 track,那个误差在原理上就不存在了 —— 别再把茎的值写回 CSS。 */
export function trackFor(anim: VineAnim, gap: number): Track {
  return anim === 'bounce'
    ? {
        dur: 0.62,
        ty: makeTrack(
          [
            [0, -gap],
            [0.55, 4],
            [0.78, -1.5],
            [1, 0],
          ],
          EASE_BOUNCE,
        ),
        rot: () => 0,
      }
    : {
        dur: 0.86,
        ty: makeTrack(
          [
            [0, -gap],
            [0.32, 0],
            [1, 0],
          ],
          EASE_SWAY,
        ),
        rot: makeTrack(
          [
            [0, -1.5],
            [0.32, 1],
            [0.54, -0.52],
            [0.74, 0.26],
            [0.89, -0.11],
            [1, 0],
          ],
          EASE_SWAY,
        ),
      }
}

// ══════════════════════════════════════════════════════════════════════════
// 反解中心线 —— e2e/tools/butler-vine-gen.py 的 taper() 是「沿中心线两侧偏移、L 正序 +
// R 逆序 + Z」,所以第 i 点和第 2N−1−i 点是一对:中点即中心线,半距即半宽。
// 有了中心线才能施加位移场再重新生成 d;直接改 d 的数字是做不到的。
// ══════════════════════════════════════════════════════════════════════════

export interface Centerline {
  /** 中心线,扁平的 [x0,y0, x1,y1, ...] */
  c: Float64Array
  /** 每个中心点处的半宽 */
  w: Float64Array
  n: number
}

const NUM_RE = /-?\d+(?:\.\d+)?/g

export function parseTaperPath(d: string): Centerline | null {
  const nums = d.match(NUM_RE)
  // taper 出来的一定是偶数对点(L 和 R 等长),点数不对就不是它生成的,别猜
  if (!nums || nums.length < 8 || nums.length % 4 !== 0) return null
  const total = nums.length / 2
  const n = total / 2
  const c = new Float64Array(n * 2)
  const w = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const ax = +nums[2 * i]
    const ay = +nums[2 * i + 1]
    const bx = +nums[2 * (total - 1 - i)]
    const by = +nums[2 * (total - 1 - i) + 1]
    c[2 * i] = (ax + bx) / 2
    c[2 * i + 1] = (ay + by) / 2
    w[i] = Math.hypot(ax - bx, ay - by) / 2
  }
  return { c, w, n }
}

export interface LimbSpec {
  /** 根部 x(顶篷坐标系) */
  x: number
  /** 藤长(从 SPLIT 往下量) */
  dmax: number
  /** 固有偏角 [-1.4, 1.4]:藤本来往哪边弯,受纵向激励时就往哪边甩 */
  tilt: number
}

/**
 * 认出垂下来的那几条藤:中心线上 y>SPLIT 的点按 x 聚类,每簇一条。
 *
 * 为什么在运行时聚类、而不是让生成器打好标记:那段坐标是「定过稿、不要手改」的产物,
 * 为了省这一次(启动时跑一遍、不到 1ms)的聚类去重跑生成器、整段替换 SVG,不划算。
 * 实测认出 4 条:x=6 长80 / x=269 长20 / x=355 长25 / x=419 长199。
 */
export function clusterLimbs(pts: [number, number][], split = SPLIT): LimbSpec[] {
  const sorted = [...pts].sort((a, b) => a[0] - b[0])
  const groups: { xmax: number; pts: [number, number][] }[] = []
  for (const p of sorted) {
    const last = groups[groups.length - 1]
    // 26 是间隔阈值:顶篷上几条垂藤彼此离得很开(6 / 269 / 355 / 419),
    // 而同一条藤的左右缘抖动只有几个单位,这个数落在两者中间很宽的空当里。
    if (last && p[0] - last.xmax < 26) {
      last.xmax = Math.max(last.xmax, p[0])
      last.pts.push(p)
    } else {
      groups.push({ xmax: p[0], pts: [p] })
    }
  }
  return groups.map((gp) => {
    const ys = gp.pts.map((p) => p[1])
    const top = Math.min(...ys)
    const bot = Math.max(...ys)
    const rootPts = gp.pts.filter((p) => p[1] < top + 12)
    const rootX = rootPts.reduce((a, p) => a + p[0], 0) / Math.max(1, rootPts.length)
    const tipPts = gp.pts.filter((p) => p[1] > bot - (bot - top) / 3)
    const tipX = tipPts.reduce((a, p) => a + p[0], 0) / Math.max(1, tipPts.length)
    let tilt = (tipX - rootX) / Math.max(12, (bot - top) * 0.35)
    // 长得笔直的藤(偏角量不出来)给一个朝外的初偏,否则纵向激励对它完全无效 —— 它会
    // 直挺挺地不动,而旁边的藤在甩,读起来像掉帧
    if (Math.abs(tilt) < 0.28) tilt = (rootX > VIEW_W / 2 ? 1 : -1) * 0.35
    return { x: rootX, dmax: Math.max(bot - split, 8), tilt: Math.max(-1.4, Math.min(1.4, tilt)) }
  })
}

// ══════════════════════════════════════════════════════════════════════════
// 场
// ══════════════════════════════════════════════════════════════════════════

class Limb {
  readonly x: number
  readonly dmax: number
  readonly h: number
  readonly n: number
  private readonly tilt: number
  private readonly u: Float64Array // 横摆
  private readonly v: Float64Array
  private readonly wArr: Float64Array // 纵向抻长
  private readonly q: Float64Array

  constructor(spec: LimbSpec, private readonly P: VineParams) {
    this.x = spec.x
    this.dmax = Math.max(spec.dmax, 8)
    this.n = Math.max(5, Math.min(32, Math.round(this.dmax / LIMB_H_MIN)))
    this.h = this.dmax / this.n
    this.tilt = spec.tilt
    this.u = new Float64Array(this.n + 1)
    this.v = new Float64Array(this.n + 1)
    this.wArr = new Float64Array(this.n + 1)
    this.q = new Float64Array(this.n + 1)
  }

  step(dt: number, rootU: number, accY: number): void {
    const { n, u, v, wArr: w, q, h, P } = this
    const k = (P.cv * P.cv) / (h * h)
    const cvAxial = P.cv * 2.2 // 纵向比横向硬:藤能甩,但不太能抻
    const kl = (cvAxial * cvAxial) / (h * h)
    for (let i = 1; i <= n; i++) {
      const up = i === n ? u[n - 1] : u[i + 1] // 自由端:ghost 点镜像
      const f = -accY * this.tilt * P.whip * (i / n)
      v[i] += (k * (up - 2 * u[i] + u[i - 1]) - 2 * P.gv * v[i] + f) * dt
      const wp = i === n ? w[n - 1] : w[i + 1]
      q[i] += (kl * (wp - 2 * w[i] + w[i - 1]) - 2 * P.gv * q[i] - P.kv * accY) * dt
    }
    for (let i = 1; i <= n; i++) {
      u[i] += v[i] * dt
      w[i] += q[i] * dt
    }
    v[0] = (rootU - u[0]) / dt // 根部跟着横藤走
    u[0] = rootU
    w[0] = 0
    q[0] = 0
  }

  private sample(arr: Float64Array, d: number): number {
    const fd = Math.max(0, Math.min(this.n - 1e-6, d / this.h))
    const i = Math.floor(fd)
    const f = fd - i
    return arr[i] * (1 - f) + arr[i + 1] * f
  }

  /** 横摆。鞭梢只放大「相对根部的那一份」—— 乘全量会把根部也缩掉,藤就和横藤脱开了。 */
  lateral(d: number): number {
    const s = this.sample(this.u, d)
    return this.u[0] + (s - this.u[0]) * Math.pow(Math.max(d, 0) / this.dmax, this.P.tip - 1)
  }

  axial(d: number): number {
    return this.sample(this.wArr, d)
  }
}

interface Stem {
  el: SVGPathElement
  line: Centerline
  orig: string
  /** 上一帧写过非静止的 d 吗 —— 用来省掉「已经停了还在写」的那些帧 */
  dirty: boolean
}

interface Orn {
  el: SVGElement
  x: number
  y: number
  a: number
  s: number
  orig: string
  phase: number
  freq: number
  energy: number
  px: number
  py: number
  dirty: boolean
}

const TF_RE = /translate\(([-\d.]+)[ ,]([-\d.]+)\)(?:\s*rotate\(([-\d.]+)\))?(?:\s*scale\(([-\d.]+)\))?/

/**
 * 启动顶篷的藤蔓物理。返回 cancel —— 调用它会立刻停帧并把每一条 d / transform
 * 精确写回原值(不是"归零",是原字符串),所以反复开关面板不会累积漂移。
 */
export function runVinePhysics(
  canopy: SVGSVGElement,
  anim: VineAnim,
  hangPx: number,
  gap: number,
  params?: Partial<VineParams>,
): () => void {
  // 逐键合并:调参 UI 传半份进来也不会把某个系数变成 undefined(一乘就是 NaN,藤直接消失)
  const P: VineParams = { ...DEFAULT_VINE, ...params }
  // 顶篷在窄窗口下会被 min(420px, 92vw) 压窄,那时 1 用户单位 ≠ 1px。
  // 物理全在用户单位里算(缩放只影响观感、不影响正确性),但悬挂点是 px 量的,得换算。
  const scale = (canopy.clientWidth || VIEW_W) / VIEW_W
  const hangX = Math.max(X0 + HX, Math.min(X1 - HX, hangPx / (scale || 1)))
  const hangIdx = Math.round((hangX - X0) / HX)

  const stems: Stem[] = []
  for (const el of Array.from(canopy.querySelectorAll<SVGPathElement>('path.bh-stem'))) {
    const orig = el.getAttribute('d') ?? ''
    const line = parseTaperPath(orig)
    if (line) stems.push({ el, line, orig, dirty: false })
  }
  const orns: Orn[] = []
  for (const el of Array.from(canopy.querySelectorAll<SVGElement>('use, g.bh-bloom'))) {
    const orig = el.getAttribute('transform') ?? ''
    const m = TF_RE.exec(orig)
    if (!m) continue
    orns.push({
      el,
      x: +m[1],
      y: +m[2],
      a: m[3] ? +m[3] : 0,
      s: m[4] ? +m[4] : 1,
      orig,
      // 相位/频率各叶不同 —— 整片一起颤会读成"整幅在抖",不是"叶子在动"
      phase: Math.random() * Math.PI * 2,
      freq: 0.7 + Math.random() * 0.6,
      energy: 0,
      px: 0,
      py: 0,
      dirty: false,
    })
  }
  if (!stems.length) return () => {}

  const pts: [number, number][] = []
  for (const s of stems) {
    for (let i = 0; i < s.line.n; i++) {
      if (s.line.c[2 * i + 1] > SPLIT) pts.push([s.line.c[2 * i], s.line.c[2 * i + 1]])
    }
  }
  const limbs = clusterLimbs(pts).map((spec) => new Limb(spec, P))
  const limbHMin = limbs.length ? Math.min(...limbs.map((l) => l.h)) : LIMB_H_MIN
  const limbFor = (x: number): Limb | null => {
    let best: Limb | null = null
    let bd = Infinity
    for (const l of limbs) {
      const d = Math.abs(l.x - x)
      if (d < bd) {
        bd = d
        best = l
      }
    }
    return best
  }

  const track = trackFor(anim, gap)
  const chordY = new Float64Array(NX + 1)
  const chordV = new Float64Array(NX + 1)
  let accSm = 0
  let angSm = 0
  let now = 0

  const chordAt = (x: number): number => {
    const fx = (x - X0) / HX
    const i = Math.max(0, Math.min(NX - 1, Math.floor(fx)))
    const f = Math.max(0, Math.min(1, fx - i))
    return chordY[i] * (1 - f) + chordY[i + 1] * f
  }

  /** 位移场:所有茎/叶/花都只问它一件事 —— 「我这个点该挪到哪」。
   *  上下两段在 y=SPLIT 处天然连续(垂藤 d=0 的位移就是横藤在其根部的位移)。 */
  const field = (x: number, y: number, out: [number, number]): void => {
    if (y <= SPLIT) {
      // 下层次藤受力小:y 越大幅度越低。(相位滞后由弦自己的波动带出来,不另做延时)
      const amp = 1 - (1 - P.lay) * Math.min(1, Math.max(0, y - 13) / 26)
      out[0] = 0
      out[1] = chordAt(x) * amp
      return
    }
    const l = limbFor(x)
    if (!l) {
      out[0] = 0
      out[1] = chordAt(x) * P.lay
      return
    }
    const d = y - SPLIT
    out[0] = l.lateral(d)
    out[1] = chordAt(l.x) * P.lay + l.axial(d)
  }

  const chordStep = (dt: number, accY: number, angAcc: number): void => {
    const k = (P.c * P.c) / (HX * HX)
    for (let i = 0; i <= NX; i++) {
      if (i === hangIdx) continue
      const ym = i === 0 ? chordY[1] : chordY[i - 1] // 两端自由:ghost 镜像 ⇒ ∂r/∂x = 0
      const yp = i === NX ? chordY[NX - 1] : chordY[i + 1]
      const acc = accY + angAcc * (X0 + i * HX - hangX)
      chordV[i] += (k * (yp - 2 * chordY[i] + ym) - 2 * P.g * chordV[i] - P.k * acc) * dt
    }
    for (let i = 0; i <= NX; i++) if (i !== hangIdx) chordY[i] += chordV[i] * dt
    chordY[hangIdx] = 0 // 面板钉住的那一点,相对位移恒为 0
    chordV[hangIdx] = 0
  }

  // 二阶导的差分步长取 20ms(≈一帧):比这更细就会量到关键帧折点上的 δ 脉冲。
  const D2 = (f: (p: number) => number, tk: number): number => {
    const s = 0.02
    const g = (x: number): number => f(Math.max(0, Math.min(1, x / track.dur)))
    return (g(tk + s) - 2 * g(tk) + g(tk - s)) / (s * s)
  }

  const scratch: [number, number] = [0, 0]
  // 按最长那条茎一次分配,别写死容量 —— 茎的点数由 taper 的 per=13 和段数决定,不是常数
  const maxN = stems.reduce((a, s) => Math.max(a, s.line.n), 0)
  const px = new Float64Array(maxN)
  const py = new Float64Array(maxN)

  const redraw = (s: Stem): void => {
    const { c, w, n } = s.line
    let peak = 0
    for (let i = 0; i < n; i++) {
      field(c[2 * i], c[2 * i + 1], scratch)
      px[i] = c[2 * i] + scratch[0]
      py[i] = c[2 * i + 1] + scratch[1]
      const m = Math.abs(scratch[0]) + Math.abs(scratch[1])
      if (m > peak) peak = m
    }
    // 已经停住了就别再写 —— 后半程大多数茎都落在这一支,省掉整幅的路径重解析
    if (peak < 0.06) {
      if (s.dirty) {
        s.el.setAttribute('d', s.orig)
        s.dirty = false
      }
      return
    }
    let left = 'M'
    let right = ''
    for (let i = 0; i < n; i++) {
      const i0 = Math.max(0, i - 1)
      const i1 = Math.min(n - 1, i + 1)
      // 法线由**形变后**的切线重新求:藤弯了,截面要跟着转,否则宽度会在弯处露馅
      const tx = px[i1] - px[i0]
      const ty = py[i1] - py[i0]
      const len = Math.hypot(tx, ty) || 1
      const nx = -ty / len
      const ny = tx / len
      left += (i ? ' ' : '') + (px[i] + nx * w[i]).toFixed(1) + ',' + (py[i] + ny * w[i]).toFixed(1)
      right = ' ' + (px[i] - nx * w[i]).toFixed(1) + ',' + (py[i] - ny * w[i]).toFixed(1) + right
    }
    s.el.setAttribute('d', left + right + 'Z')
    s.dirty = true
  }

  const redrawOrn = (o: Orn, dt: number): void => {
    field(o.x, o.y, scratch)
    const dx = scratch[0]
    const dy = scratch[1]
    // 叶柄:受迫-自由衰减振子。激励取局部速度 —— 藤动得越急,叶子颤得越凶
    const speed = Math.hypot(dx - o.px, dy - o.py) / Math.max(dt, 1e-4)
    o.px = dx
    o.py = dy
    o.energy = o.energy * Math.exp(-dt / 0.26) + speed * dt * 0.9
    if (Math.abs(dx) + Math.abs(dy) + o.energy < 0.06) {
      if (o.dirty) {
        o.el.setAttribute('transform', o.orig)
        o.dirty = false
      }
      return
    }
    // 转角 = 藤在这一点的局部转角(叶子长在藤上,藤弯它就跟着转)+ 叶柄自己的颤
    const e = 2.4
    let grad: number
    if (o.y <= SPLIT) {
      field(o.x - e, o.y, scratch)
      const a0 = scratch[1]
      field(o.x + e, o.y, scratch)
      grad = Math.atan2(scratch[1] - a0, 2 * e)
    } else {
      field(o.x, o.y - e, scratch)
      const a0 = scratch[0]
      field(o.x, o.y + e, scratch)
      grad = -Math.atan2(scratch[0] - a0, 2 * e)
    }
    const flutter = o.energy * P.leafAmp * Math.sin(2 * Math.PI * P.leafHz * o.freq * now + o.phase) * 3.2
    const da = (grad * 180) / Math.PI + flutter
    o.el.setAttribute(
      'transform',
      `translate(${(o.x + dx).toFixed(2)} ${(o.y + dy).toFixed(2)}) rotate(${(o.a + da).toFixed(2)}) scale(${o.s})`,
    )
    o.dirty = true
  }

  // 起点跟 CSS 那条入场动画对齐(effect 比动画晚一点点起跑,不对齐藤会慢半拍),
  // 但**只借它的相位、之后自己走**。
  // ⚠️ 别每帧去读它的 currentTime:动画是 `both` 填充的,跑完 currentTime 就冻结在
  //    duration 上,于是「t < dur + TAIL」永远成立 —— rAF 无限空转,藤还停在结束那一刻
  //    的中间形状上不还原(2026-08-09 实测:370 帧里大半是空转,叶子停在 rotate(28.54)
  //    而不是原值 28)。
  const cssAnim = canopy.getAnimations().find((a) => typeof a.currentTime === 'number')
  const phase = cssAnim && typeof cssAnim.currentTime === 'number' ? cssAnim.currentTime : 0
  const t0 = performance.now() - phase
  const clock = (ms: number): number => (ms - t0) / 1000

  let raf = 0
  let last = -1
  const TAIL = 1.1 // 面板停住之后还让藤晃这么久
  const frame = (ms: number): void => {
    const t = clock(ms)
    const dt = last < 0 ? 1 / 60 : Math.min(0.05, t - last)
    last = t
    if (dt > 0) {
      // 子步按 CFL 取:横藤的 Δx 和最短那条垂藤的 Δd 谁紧听谁的
      const minH = Math.min(HX / Math.max(P.c, 1), limbHMin / Math.max(P.cv * 2.2, 1)) * 0.8
      const sub = Math.max(1, Math.ceil(dt / Math.min(0.0012, minH)))
      const h = dt / sub
      const lp = 1 - Math.exp(-h / 0.025)
      for (let i = 0; i < sub; i++) {
        const tk = t - dt + h * i
        accSm += (D2(track.ty, tk) - accSm) * lp
        angSm += ((anim === 'sway' ? (D2(track.rot, tk) * Math.PI) / 180 : 0) - angSm) * lp
        now = tk
        chordStep(h, accSm, angSm)
        for (const l of limbs) {
          // 根部横向:摆落时面板在转,藤根被带着横移;弹落时根部不横移(全靠参数激励)
          const rootU =
            anim === 'sway'
              ? Math.sin((track.rot(Math.min(1, tk / track.dur)) * Math.PI) / 180) * (SPLIT + gap) * 0.6
              : 0
          l.step(h, rootU, accSm)
        }
      }
      now = t
      for (const s of stems) redraw(s)
      for (const o of orns) redrawOrn(o, dt)
    }
    if (t < track.dur + TAIL) raf = requestAnimationFrame(frame)
    else restore()
  }

  const restore = (): void => {
    for (const s of stems) {
      if (s.dirty) s.el.setAttribute('d', s.orig)
      s.dirty = false
    }
    for (const o of orns) {
      if (o.dirty) o.el.setAttribute('transform', o.orig)
      o.dirty = false
    }
  }

  raf = requestAnimationFrame(frame)
  return () => {
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    restore()
  }
}
