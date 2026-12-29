// `butlerView` namespace factory for window.api. Returns SelenaApi['butlerView'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

/** 只在秘书自己的文档里调用的 `send` 一律不校验回执(没有回执);主窗口这半边的 `on*`
 *  订阅要防脏数据(见 preview.ts 的 onFound/onError 同一套写法)。 */
function onSignal(channel: string, callback: () => void): () => void {
  const listener = (): void => callback()
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

function onStringPayload(channel: string, callback: (value: string) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (typeof raw === 'string') callback(raw)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

function onBoolPayload(channel: string, callback: (value: boolean) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (typeof raw === 'boolean') callback(raw)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

function onSizePayload(channel: string, callback: (width: number, height: number) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    const o = raw as Partial<{ width: number; height: number }> | null
    if (o && typeof o.width === 'number' && typeof o.height === 'number') callback(o.width, o.height)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

function onBoundsPayload(
  channel: string,
  callback: (rect: { x: number; y: number; width: number; visible: boolean } | null) => void
): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (raw === null) {
      callback(null)
      return
    }
    const o = raw as Partial<{ x: number; y: number; width: number; visible: boolean }> | null
    if (
      o &&
      typeof o.x === 'number' &&
      typeof o.y === 'number' &&
      typeof o.width === 'number' &&
      typeof o.visible === 'boolean'
    ) {
      callback({ x: o.x, y: o.y, width: o.width, visible: o.visible })
    }
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

function onOpenPayload(
  channel: string,
  callback: (open: boolean, leaving: boolean, selfOpened: boolean) => void
): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    const o = raw as Partial<{ open: boolean; leaving: boolean; selfOpened: boolean }> | null
    // ⚠️ `selfOpened` 不进"格式不对就整条丢掉"那道闸(2026-10-04):它只决定要不要抢焦点,
    //    少一位远不如整条 open/leaving 丢掉严重(那会让面板卡在上一个态)。缺了按 false 读,
    //    等价于"当你叫的"——和这位补进来之前的行为一致。
    if (o && typeof o.open === 'boolean' && typeof o.leaving === 'boolean') {
      callback(o.open, o.leaving, o.selfOpened === true)
    }
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

function onHangerPayload(
  channel: string,
  callback: (style: string, anim: string, hang: number | null, gap: number, toolbarOpen: boolean) => void
): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    const o = raw as Partial<{
      style: string
      anim: string
      hang: number | null
      gap: number
      toolbarOpen: boolean
    }> | null
    if (
      o &&
      typeof o.style === 'string' &&
      typeof o.anim === 'string' &&
      typeof o.gap === 'number' &&
      (o.hang === null || typeof o.hang === 'number')
    ) {
      callback(o.style, o.anim, o.hang, o.gap, o.toolbarOpen === true)
    }
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

export function createButlerViewApi(): SelenaApi['butlerView'] {
  return {
    sync: (open, leaving, selfOpened): void => {
      ipcRenderer.send(CH.butlerView.sync, { open, leaving, selfOpened })
    },
    reportSize: (width, height): void => {
      ipcRenderer.send(CH.butlerView.reportSize, { width, height })
    },
    openTasks: (): void => {
      ipcRenderer.send(CH.butlerView.openTasks)
    },
    openProject: (projectId): void => {
      ipcRenderer.send(CH.butlerView.openProject, projectId)
    },
    openSettings: (): void => {
      ipcRenderer.send(CH.butlerView.openSettings)
    },
    closeRequest: (): void => {
      ipcRenderer.send(CH.butlerView.closeRequest)
    },
    busyChange: (busy): void => {
      ipcRenderer.send(CH.butlerView.busyChange, busy)
    },
    holdChange: (hold): void => {
      ipcRenderer.send(CH.butlerView.holdChange, hold)
    },
    activityPing: (): void => {
      ipcRenderer.send(CH.butlerView.activityPing)
    },
    hoverChange: (inside): void => {
      ipcRenderer.send(CH.butlerView.hoverChange, inside)
    },
    openLink: (url): void => {
      ipcRenderer.send(CH.butlerView.openLink, url)
    },
    onOpenTasks: (callback) => onSignal(CH.butlerView.openTasks, callback),
    onOpenProject: (callback) => onStringPayload(CH.butlerView.openProject, callback),
    onOpenSettings: (callback) => onSignal(CH.butlerView.openSettings, callback),
    onCloseRequest: (callback) => onSignal(CH.butlerView.closeRequest, callback),
    onBusyChange: (callback) => onBoolPayload(CH.butlerView.busyChange, callback),
    onHoldChange: (callback) => onBoolPayload(CH.butlerView.holdChange, callback),
    onActivityPing: (callback) => onSignal(CH.butlerView.activityPing, callback),
    onHoverChange: (callback) => onBoolPayload(CH.butlerView.hoverChange, callback),
    onOpenLink: (callback) => onStringPayload(CH.butlerView.openLink, callback),
    onHostSize: (callback) => onSizePayload(CH.butlerView.hostSize, callback),
    onBounds: (callback) => onBoundsPayload(CH.butlerView.bounds, callback),
    hangerSync: (style, anim, hang, gap, toolbarOpen): void => {
      ipcRenderer.send(CH.butlerView.hangerSync, { style, anim, hang, gap, toolbarOpen })
    },
    onHangerPush: (callback) => onHangerPayload(CH.butlerView.hangerPush, callback),
    onOpenPush: (callback) => onOpenPayload(CH.butlerView.openPush, callback),
    keybindingsSync: (keybindings): void => {
      ipcRenderer.send(CH.butlerView.keybindingsSync, keybindings)
    },
    // main 那边已经 coerce 过一遍,这里不再校验
    onKeybindings: (callback) => {
      const listener = (_event: IpcRendererEvent, raw: Parameters<typeof callback>[0]): void => callback(raw)
      ipcRenderer.on(CH.butlerView.keybindingsPush, listener)
      return () => {
        ipcRenderer.removeListener(CH.butlerView.keybindingsPush, listener)
      }
    }
  }
}
