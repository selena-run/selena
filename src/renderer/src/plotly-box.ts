// ```plotly 图出成多大(2026-12-17)。单放一个小文件是因为它要被**静态** import:聊天时间线在快照出来之前
// 就得按最终的宽高比占位(虚拟列表「挂上才量高」,出图前后高度一变,拖着滚动条就丢一步 —— 见聊天的 thumbFreeze);
// 真正干活的 plotly-render.ts 是懒加载的大 chunk,不能为了这几行被拉进主 chunk。

/** 默认逻辑尺寸。快照按 2 倍像素出(1280×960),页面上按宽度等比缩放,不跟容器重画。 */
export const PLOTLY_DEFAULT_W = 640
export const PLOTLY_DEFAULT_H = 480
const MIN_W = 240
const MAX_W = 1200
const MIN_H = 180
const MAX_H = 1200

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(v)))

/** 一张图最多几个三维 scene(并排对比,2026-12-17 P2)。再多每格太小,而且每个 scene 一个 WebGL 画布。 */
export const MAX_SCENES = 4

/**
 * 多 scene 时的默认尺寸(作者没写 width / height 才用):每格大约和单图的高一样见方。
 * 3 个排一行、4 个 2×2 —— 和 plotly-spec.ts 的自动 domain 是一套,改一边要改另一边。
 */
const MULTI_BOX: Record<number, { w: number; h: number }> = { 2: { w: 960, h: 480 }, 3: { w: 1200, h: 440 }, 4: { w: 960, h: 800 } }

/**
 * trace 实际用到的三维 scene,按编号排(`scene` 是 1)。只数 trace 点名的:layout 里写了 `scene2`、却没有
 * trace 放在上面的,plotly 不画,也就不该占一格。2D `scatter` 不算(它在 xaxis / yaxis 上)。
 * `scene1` 和 plotly 一样当 `scene`。
 */
export function sceneIdsOf(data: unknown): string[] {
  const nums = new Set<number>()
  if (Array.isArray(data))
    for (const tr of data) {
      if (!tr || typeof tr !== 'object') continue
      const t = tr as Record<string, unknown>
      if ((t.type ?? 'scatter') === 'scatter') continue
      const m = typeof t.scene === 'string' ? /^scene(\d*)$/.exec(t.scene) : null
      nums.add(m && m[1] ? Number(m[1]) || 1 : 1)
    }
  return [...nums].sort((a, b) => a - b).map((n) => (n === 1 ? 'scene' : `scene${n}`))
}

/**
 * 从已解析的 layout 取尺寸:作者写了 width / height 就照他的(各自封顶),没写的那一边用默认。
 * @param scenes 有几个三维 scene(sceneIdsOf 的个数);2~4 个时默认尺寸换成 MULTI_BOX。
 */
export function boxOfLayout(layout: unknown, scenes = 1): { w: number; h: number } {
  const l = layout && typeof layout === 'object' ? (layout as Record<string, unknown>) : {}
  const d = MULTI_BOX[scenes] ?? { w: PLOTLY_DEFAULT_W, h: PLOTLY_DEFAULT_H }
  const w = typeof l.width === 'number' && Number.isFinite(l.width) ? clamp(l.width, MIN_W, MAX_W) : d.w
  const h = typeof l.height === 'number' && Number.isFinite(l.height) ? clamp(l.height, MIN_H, MAX_H) : d.h
  return { w, h }
}

/** 源码 → 尺寸;JSON 还不完整(流式中途)或不是对象 → null,调用方照旧显示代码块。 */
export function plotlyBox(src: string): { w: number; h: number } | null {
  try {
    const v: unknown = JSON.parse(src)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const o = v as Record<string, unknown>
    return boxOfLayout(o.layout, sceneIdsOf(o.data).length)
  } catch {
    return null
  }
}
