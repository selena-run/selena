// 灯组几何 —— 这几个数是**跨三个文件的约定**,不是随便的常量:
//   · styles.css 的 `:root[data-platform='darwin'] .titlebar { padding-left }` 和全屏阅读工具条的
//     padding-left 都由 `--tl-right`(= rightEdge,main.tsx 盖上)推出来;
//   · main/traffic-lights.ts 按「中心 → 左上角」下发;
//   · e2e/labs 的两支探针按旧的 12/20 摆替身灯(历史对拍,不跟着改)。
// 谁改了这里而没改那几处,净空就会悄悄变一档 —— 没有报错,只是看起来又挤了。

import { describe, it, expect } from 'vitest'
import {
  LEGACY_TRAFFIC_LIGHTS,
  MODERN_TRAFFIC_LIGHTS,
  trafficLightGeometry,
  trafficLightTopFromMarkCenter
} from './traffic-lights'

describe('灯组几何', () => {
  it('★ 旧尺寸(≤15):组宽 52,右缘 68,净空 8', () => {
    expect(LEGACY_TRAFFIC_LIGHTS).toEqual({ diameter: 12, pitch: 20, groupWidth: 52, rightEdge: 68 })
  })

  it('★ 新尺寸(≥26):组宽 60,右缘 76 —— macOS 27.0 上 AppKit 实测 frame {9,9,14,14},x=9/32/55', () => {
    expect(MODERN_TRAFFIC_LIGHTS).toEqual({ diameter: 14, pitch: 23, groupWidth: 60, rightEdge: 76 })
  })

  it('★ 按 process.getSystemVersion() 的主版本挑', () => {
    expect(trafficLightGeometry('27.0.0')).toBe(MODERN_TRAFFIC_LIGHTS)
    expect(trafficLightGeometry('26.1')).toBe(MODERN_TRAFFIC_LIGHTS)
    expect(trafficLightGeometry('15.7.2')).toBe(LEGACY_TRAFFIC_LIGHTS)
    expect(trafficLightGeometry('11.0')).toBe(LEGACY_TRAFFIC_LIGHTS)
    // 解析不了 ⇒ 回旧尺寸(= 改动之前的行为),不抛。
    expect(trafficLightGeometry('')).toBe(LEGACY_TRAFFIC_LIGHTS)
    expect(trafficLightGeometry('garbage')).toBe(LEGACY_TRAFFIC_LIGHTS)
  })

  it('★ 中心 → 左上角:差半个灯高(按实际直径)', () => {
    expect(trafficLightTopFromMarkCenter(20, 12)).toBe(14)
    expect(trafficLightTopFromMarkCenter(20, 14)).toBe(13)
    expect(trafficLightTopFromMarkCenter(26, 14)).toBe(19)
  })

  it('★★ 2026-12-03 那张截图:工具条中心 14.5,灯顶应落 7(灯心 14),不是旧算法的 9(灯心 16)', () => {
    // 旧算法 = Math.round(14.5 − 12/2) = 9,真直径 14 ⇒ 灯心 16,比按钮心 14.5 低 1.5px。
    expect(Math.round(14.5 - 12 / 2)).toBe(9)
    // 新算法:14.5 − 7 = 7.5,半像素往上取 ⇒ 7,灯心 14,比按钮心高 0.5(round 会是 8,低 0.5)。
    expect(trafficLightTopFromMarkCenter(14.5, 14)).toBe(7)
  })

  it('★ 半像素一律往上偏(floor),不是四舍五入', () => {
    expect(trafficLightTopFromMarkCenter(20.5, 14)).toBe(13)
    expect(trafficLightTopFromMarkCenter(20.9, 14)).toBe(13)
  })

  it('★★ zoom 是在**换算之后**才对得上的 —— 这一步错了就是修之前的样子', () => {
    // 磁贴中心在渲染层是 20 CSS px(倒影皮)。zoom=1.25 时它落在 25 点上。
    const cssCenter = 20
    expect(trafficLightTopFromMarkCenter(cssCenter * 1, 14)).toBe(13)
    expect(trafficLightTopFromMarkCenter(cssCenter * 1.25, 14)).toBe(18)
    // 反过来:拿未换算的 CSS px 直接下发(= 旧代码的等价物),和正确值差的正是缩放那一截。
    expect(
      trafficLightTopFromMarkCenter(cssCenter * 1.25, 14) - trafficLightTopFromMarkCenter(cssCenter, 14)
    ).toBe(5)
  })
})
