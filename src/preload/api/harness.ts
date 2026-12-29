// `harness` namespace factory for window.api. Returns SelenaApi['harness'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import type { ProvisionLogEvent } from '../../shared/api/harness'
import { CH } from '../../shared/api/channels'

/** P4-7(2026-09-06):`harness:provision-log` 以前是 `(_e, payload: ProvisionLogEvent) => cb(payload)` ——
 *  类型标注哄的是 tsc,IPC 那头真给的是 `unknown`。导出成独立函数是为了能不 mock `electron` 直接测。 */
export function coerceProvisionLogEvent(value: unknown): ProvisionLogEvent | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['harnessId'] !== 'string' || typeof o['step'] !== 'string' || typeof o['chunk'] !== 'string') return null
  return { harnessId: o['harnessId'], step: o['step'] as ProvisionLogEvent['step'], chunk: o['chunk'] }
}

export function createHarnessApi(): SelenaApi['harness'] {
  return {
    list: () => ipcRenderer.invoke(CH.harness.list),
    caps: (harnessId) => ipcRenderer.invoke(CH.harness.caps, harnessId),
    setForProject: (projectId, harnessId, confirmMigration, opts) =>
      ipcRenderer.invoke(CH.harness.setForProject, projectId, harnessId, confirmMigration, opts),
    pickLocalParent: (title) => ipcRenderer.invoke(CH.harness.pickLocalParent, title),
    deleteMovedSource: (projectId) => ipcRenderer.invoke(CH.harness.deleteMovedSource, projectId),
    // 两条都只递 projectId(+ 文件清单)—— from/to 由 main 自己记着,见 shared/api/harness.ts。
    scanPathRefs: (projectId) => ipcRenderer.invoke(CH.harness.scanPathRefs, projectId),
    rewritePathRefs: (projectId, files) => ipcRenderer.invoke(CH.harness.rewritePathRefs, projectId, files),
    addRemoteProject: (dir, harnessId, name) => ipcRenderer.invoke(CH.harness.addRemoteProject, dir, harnessId, name),
    listDir: (harnessId, dir) => ipcRenderer.invoke(CH.harness.listDir, harnessId, dir),
    create: (input) => ipcRenderer.invoke(CH.harness.create, input),
    update: (id, patch) => ipcRenderer.invoke(CH.harness.update, id, patch),
    // 通道叫 `delete`,方法叫 `remove` —— `delete` 是 JS 关键字,做成对象方法名读起来别扭
    // (`api.harness.delete(...)` 合法但会让人停一下想它是不是 `delete` 运算符)。
    remove: (id) => ipcRenderer.invoke(CH.harness.delete, id),
    probe: (id, connect) => ipcRenderer.invoke(CH.harness.probe, id, connect),

    // 版本检测两格 + 一键升级。两格是**两条**:第一格读节点本地文件(毫秒),第二格要出网
    // (1.1~1.9s)—— 合成一条的话,每次打开设置页都得等那趟网络才看得见第一格。
    detectEngine: (runtime) => ipcRenderer.invoke(CH.harness.detectEngine, runtime),
    engineInstall: (runtime) => ipcRenderer.invoke(CH.harness.engineInstall, runtime),
    engineInstallState: (runtime) => ipcRenderer.invoke(CH.harness.engineInstallState, runtime),
    engineLogin: (runtime) => ipcRenderer.invoke(CH.harness.engineLogin, runtime),
    engineLoginRun: (runtime) => ipcRenderer.invoke(CH.harness.engineLoginRun, runtime),
    nodeEngine: (harnessId, ifLive) => ipcRenderer.invoke(CH.harness.nodeEngine, harnessId, ifLive),
    nodeEngineInstall: (harnessId) => ipcRenderer.invoke(CH.harness.nodeEngineInstall, harnessId),
    nodeEngineLogin: (harnessId) => ipcRenderer.invoke(CH.harness.nodeEngineLogin, harnessId),
    versionCheck: (id, ifLive) => ipcRenderer.invoke(CH.harness.versionCheck, id, ifLive),
    versionUpstream: (id, nodeSdk, ifLive) =>
      ipcRenderer.invoke(CH.harness.versionUpstream, id, nodeSdk, ifLive),
    versionInstall: (id, version) => ipcRenderer.invoke(CH.harness.versionInstall, id, version),
    versionInstallStatus: (id) => ipcRenderer.invoke(CH.harness.versionInstallStatus, id),

    // colima 向导(§3.4 / B4)。五步各一条 —— 一步一条 IPC 是刻意的,见 ProvisionStep 的注释。
    provisionTooling: (id) => ipcRenderer.invoke(CH.harness.provisionTooling, id),
    provisionVm: (id, spec) => ipcRenderer.invoke(CH.harness.provisionVm, id, spec),
    provisionRuntime: (id) => ipcRenderer.invoke(CH.harness.provisionRuntime, id),
    provisionNode: (id) => ipcRenderer.invoke(CH.harness.provisionNode, id),
    provisionAuthStart: (id) => ipcRenderer.invoke(CH.harness.provisionAuthStart, id),
    provisionAuthCode: (id, code) => ipcRenderer.invoke(CH.harness.provisionAuthCode, id, code),
    provisionAuthStatus: (id) => ipcRenderer.invoke(CH.harness.provisionAuthStatus, id),
    provisionAuthCancel: (id) => ipcRenderer.invoke(CH.harness.provisionAuthCancel, id),
    // 返回退订函数而不是让调用方自己 removeListener:那需要把同一个函数引用递过 contextBridge,
    // 而 contextBridge 会给每次传递包一层代理 —— removeListener 拿到的不是当初 on 进去的那个,
    // 于是"退订"静默失效(向导开一次多一个监听,`colima start` 的日志越刷越多份)。
    onProvisionLog: (cb: (e: ProvisionLogEvent) => void) => {
      const h = (_e: unknown, value: unknown): void => {
        const e = coerceProvisionLogEvent(value)
        if (e) cb(e)
      }
      ipcRenderer.on(CH.harness.provisionLog, h)
      return () => ipcRenderer.removeListener(CH.harness.provisionLog, h)
    }
  }
}
