// `gesture` namespace factory for window.api. Returns SelenaApi['gesture'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createGestureApi(): SelenaApi['gesture'] {
  return {
    onDoubleTap: (callback: () => void): (() => void) => {
      const listener = (): void => callback()
      ipcRenderer.on(CH.gesture.doubleTap, listener)
      return () => {
        ipcRenderer.removeListener(CH.gesture.doubleTap, listener)
      }
    },
    onSwipe: (callback: (nav: 'back' | 'forward') => void): (() => void) => {
      // 载荷只有方向,而且只可能是那两个串(主进程那边由 navOfSwipe 筛过)—— 这里仍旧照
      // 桥的规矩不放行别的值:preload 是不可信输入的最后一道闸,哪天上游变了,坏值该在这儿
      // 停住,而不是变成渲染层里一个"既不是 back 也不是 forward"的分支。
      const listener = (_e: unknown, nav: unknown): void => {
        if (nav === 'back' || nav === 'forward') callback(nav)
      }
      ipcRenderer.on(CH.gesture.swipe, listener)
      return () => {
        ipcRenderer.removeListener(CH.gesture.swipe, listener)
      }
    }
  }
}
