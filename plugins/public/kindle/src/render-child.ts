// 渲染子进程那一侧:stdin 读一份 JSON({ model, layout } 画一套图,{ pack } 出一份离线包),stdout 写一份 JSON
// (整套图 / 包里几个文件的 base64,见 render-wire.ts),退出。
//
// 为什么单独起进程:resvg-wasm 要把整份中文字体读进 wasm 内存,Mac 上 PingFang 78MB,
// 进程 RSS 到 400MB 上下,而 wasm 内存只涨不缩 —— 放在插件宿主里就常驻了;worker_thread 结束也不还(实测)。
// 每次刷新起一个子进程、画完就退,内存跟着进程一起还给系统。
//
// 子进程跑的是插件自己那份 dist/main.cjs(`ELECTRON_RUN_AS_NODE=1` + `SELENA_KINDLE_RENDER=1`),入口见 index.ts。
// 本文件只经入口的动态 import 进来,所以 wasm 那 2.5MB 字节只在子进程里求值。
//
// 退出码:0 成功;2 没找到中文字体;1 其他。stderr 最后一行是一段 JSON 摘要(给父进程放进状态里)。

import { readFileSync } from 'node:fs'
import wasm from '@resvg/resvg-wasm/index_bg.wasm'
import { findCjkFonts } from './fonts'
import lxgw from './fonts/LXGWMarkerGothic-subset.ttf'
import kuaile from './fonts/ZCOOLKuaiLe-subset.ttf'
import { isLayoutId, type LayoutId } from './layout-ids'
import type { DashModel } from './model'
import { createRaster } from './raster'
import { renderSet } from './render-set'
import { packToWire, toWire, type PackInput } from './render-wire'
import { buildPack } from './scene-pack'

export interface ChildRequest {
  model: DashModel
  /** 版式原型;不认识的按经典版画(新旧两份 dist 交叉时不至于画不出来)。 */
  layout?: LayoutId
}

/** 出离线包(scene-pack.ts)。 */
export interface PackRequest {
  pack: PackInput
}

export interface ChildSummary {
  /** 实际跑渲染的那颗二进制(排查 Mac 上 utilityProcess 的 execPath 是不是 Helper 用)。 */
  exe?: string
  family?: string
  fontMB?: number
  ms?: number
  error?: string
}

export const EXIT_NO_FONTS = 2

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    process.stdin.on('data', (c: Buffer) => chunks.push(c))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

function finish(code: number, summary: ChildSummary, out?: string): void {
  process.stderr.write(`\n${JSON.stringify(summary)}\n`)
  if (out) process.stdout.write(out, () => process.exit(code))
  else process.exit(code)
}

export async function runChild(): Promise<void> {
  const t0 = Date.now()
  try {
    const req = JSON.parse(await readStdin()) as ChildRequest | PackRequest
    const pick = findCjkFonts()
    if (!pick) {
      finish(EXIT_NO_FONTS, { error: '这台机器上没找到能用的中文字体' })
      return
    }
    const fonts = pick.files.map((f) => readFileSync(f))
    const pack = 'pack' in req
    const raster = await createRaster(wasm, [...fonts, kuaile, lxgw], pick.family)
    const out = JSON.stringify(pack ? packToWire(buildPack(raster, req.pack)) : toWire(renderSet(raster, req.model, isLayoutId(req.layout) ? req.layout : 'classic')))
    const fontMB = Math.round(fonts.reduce((n, b) => n + b.length, 0) / 1e5) / 10
    finish(0, { exe: process.execPath, family: pick.family, fontMB, ms: Date.now() - t0 }, out)
  } catch (e) {
    finish(1, { error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 })
  }
}
