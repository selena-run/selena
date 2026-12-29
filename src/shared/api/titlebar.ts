// Bridge contract fragment: the `titlebar` namespace of window.api. See ./index.ts.

import type { BrandMarkMetrics } from '../traffic-lights'

/**
 * 顶栏里**只有渲染层量得到、而主进程必须知道**的那点几何。
 *
 * 目前只有一件事:品牌磁贴的中心在哪儿 —— 红黄绿灯要对着它摆,而灯是 AppKit 画在窗口
 * 坐标里的原生件,CSS 一个字都管不到。整段理由(以及"为什么从构造参数里的一个常数改成
 * 运行时下发")在 shared/traffic-lights.ts 的文件头。
 *
 * ⚠️ 这个命名空间**只在 macOS 上有意义**。别的平台没有红黄绿灯,主进程那侧收到也直接
 *    丢掉 —— 但契约上不设平台开关:渲染层按平台决定报不报,比让它拿着一个"在这台机器上
 *    根本不存在"的方法要好判断。
 */
export interface TitlebarApi {
  /**
   * 报一次品牌磁贴的中心纵坐标(CSS px)。
   *
   * **单向、无回值**:这是「我这边变了,你跟一下」的通知。它会在挂载后 / 换皮 / 字体就位 /
   * 顶栏改尺寸时连着来好几趟,每趟都等一个 round-trip 没有意义。
   *
   * ⚠️ 报的是 **CSS px**,不是 DIP。zoom≠1 时这两个单位不等,而换算需要 `getZoomFactor()`
   *    —— 那个值的权威在主进程,渲染层只能从 `devicePixelRatio` 反推,除不掉显示器自己的
   *    缩放倍率。所以渲染层只报它能报准的,换算留给主进程(详见 shared/traffic-lights.ts)。
   */
  reportBrandMark: (metrics: BrandMarkMetrics) => void
}
