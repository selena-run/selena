// 整套图的类型和子进程 stdout 上的编码。单独一个文件:插件宿主那一侧(render.ts、index.ts)只要这些,
// 不该因此把排版和 resvg 的 JS 拽进来(render-set.ts 才是画图的那半)。

import type { PluginWeatherDay } from '../../../../src/plugin-api'
import { ORIENTATIONS, type Orientation } from './png'

/** 两个横向各一张「转到头了」:同一张横版底下盖一条提示,keys.sh 按到头时整张换上去(README §3.4)。 */
export type EdgeImage = 'landscape_left_edge' | 'landscape_right_edge'
export const EDGE_IMAGES: readonly EdgeImage[] = ['landscape_left_edge', 'landscape_right_edge']
/** 推上设备的那几张,名字就是设备上 state/set/ 里的文件名(去掉 .png)。 */
export type SetImage = Orientation | EdgeImage
export const SET_IMAGES: readonly SetImage[] = [...ORIENTATIONS, ...EDGE_IMAGES]

export type DeviceSet = Record<SetImage, Buffer>

export interface RenderSet {
  /** 三个方向各一张 600×800,加两张横向转到头的提示图,都是上设备的。 */
  device: DeviceSet
  /** 横版原样(800×600),只给人看。 */
  landscape: Buffer
}

/** 子进程 stdout 上的形状:各张图的 base64。六张合计两三百 KB,JSON 足够。 */
export type WireSet = Record<SetImage | 'landscape', string>

export function toWire(s: RenderSet): WireSet {
  const w = { landscape: s.landscape.toString('base64') } as WireSet
  for (const k of SET_IMAGES) w[k] = s.device[k].toString('base64')
  return w
}

export function fromWire(w: WireSet): RenderSet {
  const b = (k: keyof WireSet): Buffer => {
    if (typeof w[k] !== 'string') throw new Error(`渲染子进程没交回 ${k}`)
    return Buffer.from(w[k], 'base64')
  }
  const device = {} as DeviceSet
  for (const k of SET_IMAGES) device[k] = b(k)
  return { device, landscape: b('landscape') }
}

// ── 离线包(scene-pack.ts)──────────────────────────────────────────────────

/** 版面、文案、画、切段的方式改了就加一:设备上那份会重推;上一版在这台上显示不了的,也再试一次。 */
export const PACK_FORMAT = 1

export interface PackInput {
  /** 第一天 `YYYY-MM-DD`,连着出 `days` 天。 */
  start: string
  days: number
  forecast: PluginWeatherDay[]
  /** 预报下面那行小字:哪儿的、什么时候取的。 */
  fetched: string
  /** 没有当天预报的那几天写什么(没开天气 = 空)。 */
  expired: string
}

/** 包里的几个文件,名字就是设备上 state/scene/ 里的文件名。 */
export const PACK_FILES = ['head', 'pack.bin', 'pack.idx', 'pack.md5'] as const
export type PackFiles = Record<(typeof PACK_FILES)[number], Buffer>
export type WirePack = Record<(typeof PACK_FILES)[number], string>

export function packToWire(p: PackFiles): WirePack {
  return Object.fromEntries(PACK_FILES.map((k) => [k, p[k].toString('base64')])) as WirePack
}

export function packFromWire(w: WirePack): PackFiles {
  return Object.fromEntries(
    PACK_FILES.map((k) => {
      if (typeof w[k] !== 'string' || !w[k]) throw new Error(`渲染子进程没交回 ${k}`)
      return [k, Buffer.from(w[k], 'base64')]
    })
  ) as PackFiles
}
