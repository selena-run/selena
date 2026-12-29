// @vitest-environment jsdom
//
// 快照服务的串行队列。隐藏图只有一个:两张图同时要快照(聊天时间线每张图是独立组件,会同时问),
// 后一张的 purge / newPlot 不能插进前一张「画 → 读」的中间。真 Electron 探针里撞不撞得上看挂载时序,
// 同一个变异(去掉队列)两趟一红一绿;这里把 newPlot 做慢,让撞车每次都发生。
//
// Plotly 是假的:jsdom 没有 WebGL,合成那条路第一步(`_fullLayout._size`)就探测失败、走官方 toImage 降级 ——
// 降级路径同样在队列里,够用来钉顺序。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const log: string[] = []
let drawing = 0
let overlap = 0
const tag = (data: { name?: string }[]): string => data.map((t) => t.name).join('+')

vi.mock('plotly.js-gl3d-dist-min', () => ({
  default: {
    purge: () => {
      if (drawing) overlap++
      log.push('purge')
    },
    newPlot: async (el: HTMLElement, data: { name?: string }[]) => {
      if (drawing) overlap++
      drawing++
      log.push(`newPlot ${tag(data)}`)
      el.appendChild(document.createElement('div'))
      await new Promise((r) => setTimeout(r, 20))
      drawing--
      if (tag(data) === 'BOOM') throw new Error('炸了')
      return el
    },
    react: async (el: HTMLElement, data: { name?: string }[]) => {
      if (drawing) overlap++
      drawing++
      log.push(`react ${tag(data)}`)
      await new Promise((r) => setTimeout(r, 20))
      drawing--
      return el
    },
    toImage: async (fig: { data: { name?: string }[] }) => {
      log.push(`toImage ${tag(fig.data)}`)
      return `data:image/svg+xml,${tag(fig.data)}`
    }
  }
}))

const { plotlyImg, resetPlotlyHost } = await import('./plotly-render')
const THEME = { fg: '#222', muted: '#888', border: '#ddd', accent: '#36c', font: 'sans-serif' }
const surf = (name: string): string => JSON.stringify({ data: [{ type: 'surface', name, z: [[1, 2], [3, 4]] }] })
const flat = (name: string): string => JSON.stringify({ data: [{ type: 'scatter', name, x: [1, 2], y: [3, 4] }] })

beforeEach(() => {
  resetPlotlyHost()
  log.length = 0
  overlap = 0
})

describe('plotly-render 串行队列', () => {
  it('三张图同时要快照:隐藏图上一次只画一张,每张拿回自己的图', async () => {
    const [a, b, c] = await Promise.all([plotlyImg(surf('A'), THEME), plotlyImg(flat('B'), THEME), plotlyImg(surf('C'), THEME)])
    expect(overlap).toBe(0)
    // 每张都是「画完 → 读完」才轮到下一张
    expect(log.filter((l) => l !== 'purge')).toEqual(['newPlot A', 'toImage A', 'newPlot B', 'toImage B', 'newPlot C', 'toImage C'])
    expect([a.html, b.html, c.html].map((h) => /src="([^"]*)"/.exec(h ?? '')?.[1])).toEqual([
      'data:image/svg+xml,A',
      'data:image/svg+xml,B',
      'data:image/svg+xml,C'
    ])
  })

  it('结构不变的下一张走 react,不重建', async () => {
    await Promise.all([plotlyImg(surf('A'), THEME), plotlyImg(surf('B'), THEME)])
    expect(log.filter((l) => l !== 'purge')).toEqual(['newPlot A', 'toImage A', 'react B', 'toImage B'])
    expect(overlap).toBe(0)
  })

  it('排在前面的那张在 newPlot 里炸了,后面的照常出图', async () => {
    const [bad, good] = await Promise.all([plotlyImg(surf('BOOM'), THEME), plotlyImg(flat('A'), THEME)])
    expect(bad.err).toBe('炸了')
    expect(good.html).toContain('data:image/svg+xml,A')
  })
})
