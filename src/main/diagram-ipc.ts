// 画图的 IPC。渲染全在 ./svgbob.ts,这里只做通道 + 收窄不可信入参。

import { app, ipcMain } from 'electron'
import { join } from 'node:path'
import { renderSvgbob, type SvgbobResult } from './svgbob'
import { GRAPHVIZ_MAX, renderGraphviz, type GraphvizResult } from './graphviz'
import { D2_MAX, renderD2, type D2Result } from './d2'
import { inlineD2Icons } from './d2-icons'
import { CH } from '../shared/api/channels'

/** 别让一段畸形输入把主进程按在 wasm 里。8 KB 的 ASCII 图 ≈ 100 行 × 80 列,够画任何东西了。 */
const MAX = 8192

/** D2 图标的磁盘缓存目录。拿不到 userData(测试 / 极早期)就只用内存。 */
function d2IconDir(): string | null {
  try {
    return join(app.getPath('userData'), 'd2-icons')
  } catch {
    return null
  }
}

export function registerDiagramHandlers(): void {
  ipcMain.handle(CH.diagram.svgbob, (_event, raw: unknown): SvgbobResult => {
    if (typeof raw !== 'string' || !raw.trim()) return { skip: '空的' }
    if (raw.length > MAX) return { skip: `太长了(${raw.length} 字符,上限 ${MAX})` }
    return renderSvgbob(raw)
  })
  // 上限的来由(同步 wasm 布局会按住主进程)见 graphviz.ts 文件头。
  ipcMain.handle(CH.diagram.graphviz, async (_event, raw: unknown): Promise<GraphvizResult> => {
    if (typeof raw !== 'string' || !raw.trim()) return { err: '空的' }
    if (raw.length > GRAPHVIZ_MAX) return { err: `太长了(${raw.length} 字符,上限 ${GRAPHVIZ_MAX}):布局是同步的,图太大会卡住整个应用` }
    return renderGraphviz(raw)
  })
  // D2 在 worker 线程里跑(见 d2.ts 文件头),上限防的是 worker 内存,不是主线程。
  // opts 是渲染层给的,只认两个布尔,别的一律当 false —— 不让任何字符串顺着这条路进 D2 的选项。
  ipcMain.handle(CH.diagram.d2, async (_event, raw: unknown, opts: unknown): Promise<D2Result> => {
    if (typeof raw !== 'string' || !raw.trim()) return { err: '空的' }
    if (raw.length > D2_MAX) return { err: `太长了(${raw.length} 字符,上限 ${D2_MAX})` }
    const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
    const r = await renderD2(raw, { sketch: o.sketch === true, dark: o.dark === true })
    if (!r.svg) return r
    // `icon:` 的远程图标:白名单内的取回来内联(见 d2-icons.ts),别的原样留给渲染层消毒删掉。
    const { svg, missing } = await inlineD2Icons(r.svg, { fetchImpl: fetch, cacheDir: d2IconDir() })
    return missing ? { svg, iconsMissing: missing } : { svg }
  })
}
