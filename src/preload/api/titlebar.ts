// `titlebar` namespace factory for window.api. Returns SelenaApi['titlebar'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createTitlebarApi(): SelenaApi['titlebar'] {
  return {
    reportBrandMark: ({ centerY }): void => {
      // preload 是不可信输入的最后一道闸(同 gesture.ts 里那条注释的理由)。这里挡的不是
      // 恶意值,是**测量失败的那一档**:`getBoundingClientRect()` 在元素还没上版面时回 0,
      // 四份 `.brand__mark` 全没尺寸时渲染层那边会算出 NaN。让它在这儿停住,别变成主进程
      // 里一句 `setWindowButtonPosition({ x: 16, y: NaN })` —— 那个调用不报错,灯会直接
      // 跳到窗口外面去,而且没有任何日志。
      if (!Number.isFinite(centerY)) return
      ipcRenderer.send(CH.titlebar.brandMark, centerY)
    }
  }
}
