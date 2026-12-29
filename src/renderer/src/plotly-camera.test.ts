// @vitest-environment jsdom
//
// 查看层写回的视角:存、取、封顶、事件、坏数据容错;以及 preparePlotly 把它盖到对应 scene 上。
import { describe, it, expect, beforeEach } from 'vitest'
import {
  camerasToStore,
  MAX_ENTRIES,
  PLOTLY_CAMERA_EVENT,
  plotlyCamerasOf,
  resetPlotlyCameraMemo,
  sameCamera,
  setPlotlyCameras,
  srcKey,
  type Cameras,
  type SceneCamera
} from './plotly-camera'
import { DEFAULT_EYE, preparePlotly, type Prepared } from './plotly-spec'

const THEME = { fg: 'rgb(1, 1, 1)', muted: 'rgb(2, 2, 2)', border: 'rgb(3, 3, 3)', accent: 'rgb(200, 0, 0)', font: 'Inter' }
const CAM: SceneCamera = { eye: { x: 0.3, y: -2, z: 0.4 }, center: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } }
const STORE = 'selena.plotlyCameras.v1'

beforeEach(() => {
  localStorage.clear()
  resetPlotlyCameraMemo()
})

describe('plotly-camera 存取', () => {
  it('写进去读得回来,重启(清内存)后从 localStorage 读回', () => {
    setPlotlyCameras('A', { scene: CAM })
    expect(plotlyCamerasOf('A')).toEqual({ scene: CAM })
    expect(plotlyCamerasOf('B')).toBeUndefined()
    resetPlotlyCameraMemo()
    expect(plotlyCamerasOf('A')).toEqual({ scene: CAM })
  })

  it('null 清掉;只差一个字的源码是另一张图', () => {
    setPlotlyCameras('{"data":[1]}', { scene: CAM })
    expect(plotlyCamerasOf('{"data":[1] }')).toBeUndefined()
    setPlotlyCameras('{"data":[1]}', null)
    expect(plotlyCamerasOf('{"data":[1]}')).toBeUndefined()
    resetPlotlyCameraMemo()
    expect(plotlyCamerasOf('{"data":[1]}')).toBeUndefined()
  })

  it('改了才发事件(带 src);值没变、清一个本来就没有的,都不发', () => {
    const got: unknown[] = []
    const on = (e: Event): void => void got.push((e as CustomEvent).detail)
    window.addEventListener(PLOTLY_CAMERA_EVENT, on)
    setPlotlyCameras('A', { scene: CAM })
    setPlotlyCameras('A', { scene: structuredClone(CAM) })
    setPlotlyCameras('B', null)
    setPlotlyCameras('A', null)
    window.removeEventListener(PLOTLY_CAMERA_EVENT, on)
    expect(got).toEqual([{ src: 'A' }, { src: 'A' }])
  })

  it(`封顶 ${MAX_ENTRIES} 张,丢最久没用过的;读一次算用过`, () => {
    for (let i = 0; i < MAX_ENTRIES; i++) setPlotlyCameras(`s${i}`, { scene: CAM })
    expect(plotlyCamerasOf('s0')).toBeDefined() // s0 挪到最新
    setPlotlyCameras('new', { scene: CAM })
    expect(plotlyCamerasOf('s0')).toBeDefined()
    expect(plotlyCamerasOf('s1')).toBeUndefined()
    resetPlotlyCameraMemo()
    expect(JSON.parse(localStorage.getItem(STORE) ?? '[]')).toHaveLength(MAX_ENTRIES)
  })

  it('localStorage 里是坏数据 / 形状不对的条目:当没有,不抛', () => {
    localStorage.setItem(STORE, '{not json')
    expect(plotlyCamerasOf('A')).toBeUndefined()
    resetPlotlyCameraMemo()
    const good: Cameras = { scene: CAM }
    localStorage.setItem(
      STORE,
      JSON.stringify([
        [srcKey('bad1'), { scene: { eye: { x: 1 } } }],
        [srcKey('bad2'), { notAScene: CAM }],
        [srcKey('bad3'), {}],
        [srcKey('ok'), good]
      ])
    )
    expect(plotlyCamerasOf('bad1')).toBeUndefined()
    expect(plotlyCamerasOf('bad2')).toBeUndefined()
    expect(plotlyCamerasOf('bad3')).toBeUndefined()
    expect(plotlyCamerasOf('ok')).toEqual(good)
  })

  it('srcKey 区分长度相同、内容不同的源码', () => {
    expect(srcKey('abc')).not.toBe(srcKey('abd'))
    expect(srcKey('abc')).toBe(srcKey('abc'))
  })

  it('sameCamera:浮点容差内算同一个;projection 没写当 perspective', () => {
    const b = structuredClone(CAM)
    b.eye.x += 1e-6
    expect(sameCamera(CAM, b)).toBe(true)
    expect(sameCamera(CAM, { ...b, projection: { type: 'perspective' } })).toBe(true)
    expect(sameCamera(CAM, { ...b, projection: { type: 'orthographic' } })).toBe(false)
    expect(sameCamera(CAM, { ...b, up: { x: 0, y: 1, z: 0 } })).toBe(false)
  })
})

describe('preparePlotly 吃覆盖机位', () => {
  const prep = (spec: unknown, cams?: Cameras): Prepared => {
    const r = preparePlotly(JSON.stringify(spec), THEME, cams)
    if ('err' in r) throw new Error(r.err)
    return r
  }
  const scene = (p: Prepared, id = 'scene'): Record<string, unknown> => p.layout[id] as Record<string, unknown>

  it('盖过默认机位,也盖过作者写的 camera(整个换,不按分量合并)', () => {
    expect(scene(prep({ data: [{ type: 'surface', z: [[1]] }] }, { scene: CAM })).camera).toEqual(CAM)
    const authored = { data: [{ type: 'surface', z: [[1]] }], layout: { scene: { camera: { eye: { x: 2, y: 2, z: 2 }, projection: { type: 'orthographic' } } } } }
    expect(scene(prep(authored, { scene: CAM })).camera).toEqual(CAM)
    // 不给覆盖时照旧
    expect(scene(prep(authored)).camera).toEqual({ eye: { x: 2, y: 2, z: 2 }, projection: { type: 'orthographic' } })
    expect((scene(prep({ data: [{ type: 'surface', z: [[1]] }] })).camera as { eye: unknown }).eye).toEqual(DEFAULT_EYE)
  })

  it('只盖图里确实有的 scene;覆盖对象是拷贝,改结果不污染存的那份', () => {
    const cams: Cameras = { scene: CAM, scene2: CAM }
    const p = prep({ data: [{ type: 'surface', z: [[1]] }] }, cams)
    expect(p.layout.scene2).toBeUndefined()
    ;(scene(p).camera as SceneCamera).eye.x = 99
    expect(cams.scene.eye.x).toBe(0.3)
  })
})

describe('关掉查看层时写不写回(camerasToStore)', () => {
  it('每个 scene 都和基准一样 → null(清掉覆盖);有一个不一样 → 整份存;读不到机位 → null', () => {
    const base: Cameras = { scene: CAM, scene2: CAM }
    expect(camerasToStore({ scene: structuredClone(CAM), scene2: structuredClone(CAM) }, base)).toBeNull()
    const moved = { scene: CAM, scene2: { ...CAM, eye: { x: 2, y: 0, z: 0 } } }
    expect(camerasToStore(moved, base)).toBe(moved)
    expect(camerasToStore({}, base)).toBeNull()
    // 基准里没有的 scene(不该发生,但别当成「一样」)
    expect(camerasToStore({ scene3: CAM }, base)).toEqual({ scene3: CAM })
  })
})
