// foreground —— 回答活动采样器的「此刻前台是谁」(能力 `foreground`,插件 API 0.1.3)。
//
// 核心的采样器(src/main/activity-sampler.ts)只记它自己知道的事:人在不在、手机、钟、视频会、焦点在不在
// Selena 上。都不是,才问到这里。本插件:
//   1. `lsappinfo` 问前台 App 的名字 + bundle id(系统自带,不要授权);
//   2. 前台是 Chrome / Safari 时,用 osascript 读当前标签页的 host + 标题(要「自动化」授权,每个浏览器
//      第一次读时系统弹框问一次;拒了就只记"浏览器")。
//   3. 前台是别的 App 时,读它最前面那个窗口的标题(要「屏幕录制」授权,但**不主动要**:没给就只记名字)。
// 哪个 App 算 IM 不归这里管 —— 那是 IM 插件自己声明的(`evidence.imApps`),核心拿到前台 App 后对表。
//
// 不装 / 停用本插件:采样器在「其他 App」那一支一律记「没采到」,别的分支不受影响。

import type { PluginContext, PluginForegroundSample } from '../../../../src/plugin-api'
import { isReadableBrowser, readBrowserTab, type BrowserTabResult } from './browser-tab'
import { frontApp } from './lsappinfo'
import { readWindowTitle } from './window-title'

export interface SampleDeps {
  frontApp(): Promise<{ name: string; bundleId: string } | null>
  isBrowser(bundleId: string): boolean
  readTab(bundleId: string): Promise<BrowserTabResult>
  readTitle(bundleId: string): Promise<string | null>
}

/** 锁屏界面。它在前台时核心记「离开」,没有标题可读。 */
const LOCK_SCREEN = 'com.apple.loginwindow'

/** 一跳:前台 App → 是能读的浏览器就再读标签页,不是就读窗口标题。失败一律回 null(核心记「没采到」),不抛。 */
export async function sampleForeground(d: SampleDeps): Promise<PluginForegroundSample | null> {
  try {
    const front = await d.frontApp()
    if (!front) return null
    // 名字取不到时拿 bundle id 顶上:核心不收没有 app 名的回答,而 IM 对表要的就是 bundle id。
    const app = front.name || front.bundleId
    const base: PluginForegroundSample = { app, ...(front.bundleId ? { bundleId: front.bundleId } : {}) }
    if (!front.bundleId || front.bundleId === LOCK_SCREEN) return base
    if (!d.isBrowser(front.bundleId)) {
      const title = await d.readTitle(front.bundleId)
      return title ? { ...base, title } : base
    }
    const r = await d.readTab(front.bundleId)
    return { ...base, tab: r.status === 'ok' ? { status: 'ok', host: r.host, title: r.title } : { status: r.status } }
  } catch {
    return null
  }
}

const realDeps: SampleDeps = { frontApp, isBrowser: isReadableBrowser, readTab: readBrowserTab, readTitle: readWindowTitle }

export function activate(ctx: PluginContext): void {
  if (!ctx.foreground) {
    ctx.log.warn('清单里没有 foreground 能力(或 Selena 早于 0.1.3),不登记')
    return
  }
  if (process.platform !== 'darwin') return
  const off = ctx.foreground.provide(() => sampleForeground(realDeps))
  ctx.onDispose(off)
}
