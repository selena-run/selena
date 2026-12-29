// 渲染子进程的父进程这一侧(跑在插件宿主里):起一个 Selena 自己当 node 用的子进程,喂模型、收整套 PNG(render-set.ts)。
// 子进程那一侧见 render-child.ts。这里不碰 wasm、不碰字体。

import { spawn } from 'node:child_process'
import type { ChildRequest, ChildSummary, PackRequest } from './render-child'
import type { LayoutId } from './layout-ids'
import type { DashModel } from './model'
import { checkKindlePng, KINDLE_H, KINDLE_W } from './png'
import { fromWire, packFromWire, SET_IMAGES, type PackFiles, type PackInput, type RenderSet, type WirePack, type WireSet } from './render-wire'

export interface RenderResult {
  set: RenderSet
  summary: ChildSummary
}

export interface RenderOpts {
  /** 子进程跑哪份脚本:插件自己的 dist/main.cjs。 */
  entry: string
  /** 默认 process.execPath(Selena 自己;单测里是 node)。 */
  execPath?: string
  timeoutMs?: number
}

/** 子进程 stderr 只留尾巴 —— 出错时报给人看,不是日志。 */
const STDERR_KEEP = 4096

function lastJson(stderr: string): ChildSummary {
  const line = stderr.trimEnd().split('\n').pop() ?? ''
  try {
    const v: unknown = JSON.parse(line)
    if (v && typeof v === 'object') return v as ChildSummary
  } catch {
    // 不是摘要行(子进程半路崩了):落到下面,把 stderr 尾巴当原因
  }
  // 崩溃栈的尾巴是一串 at …,人要看的是那句 `Error: …`
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean)
  const msg = lines.find((l) => /^\w*Error\b/.test(l)) ?? lines.pop()
  return { error: msg?.slice(0, 300) }
}

/** 起子进程、喂请求,收 stdout 那份 JSON。 */
function runChildFor<T>(req: ChildRequest | PackRequest, o: RenderOpts, timeoutMs: number): Promise<{ wire: T; summary: ChildSummary }> {
  return new Promise((resolve, reject) => {
    const child = spawn(o.execPath ?? process.execPath, [o.entry], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SELENA_KINDLE_RENDER: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const out: Buffer[] = []
    let err = ''
    let settled = false
    const done = (f: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      f()
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
      done(() => reject(new Error(`渲染子进程 ${Math.ceil(timeoutMs / 1000)} 秒没画完,已杀掉`)))
    }, timeoutMs)
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => {
      err = (err + c.toString('utf8')).slice(-STDERR_KEEP)
    })
    child.on('error', (e) => done(() => reject(new Error(`起不来渲染子进程:${e.message}`))))
    child.on('close', (code, signal) =>
      done(() => {
        const summary = lastJson(err)
        if (code !== 0) {
          reject(new Error(summary.error ?? `渲染子进程退出 ${code ?? signal}`))
          return
        }
        try {
          resolve({ wire: JSON.parse(Buffer.concat(out).toString('utf8')) as T, summary })
        } catch (e) {
          reject(new Error(`${UNREADABLE}:${errText(e)}`))
        }
      })
    )
    // 子进程先死了(比如起来就崩)时写 stdin 会 EPIPE;原因由 close 那边报,这里吞掉
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(req))
  })
}

const UNREADABLE = '渲染子进程交回的东西读不懂'
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
function decode<T>(f: () => T): T {
  try {
    return f()
  } catch (e) {
    throw new Error(`${UNREADABLE}:${errText(e)}`, { cause: e })
  }
}

export async function renderInChild(model: DashModel, o: RenderOpts, layout: LayoutId = 'classic'): Promise<RenderResult> {
  const { wire, summary } = await runChildFor<WireSet>({ model, layout }, o, o.timeoutMs ?? 30_000)
  const set = decode(() => fromWire(wire))
  // 上设备的几张都按 show.sh 的规矩查;横版预览(800×600,宽高对调)只查形状。
  // 不从 layout.ts 取横版尺寸:那会把排版和 resvg 的 JS 拽进插件宿主。
  for (const k of SET_IMAGES) {
    const bad = checkKindlePng(set.device[k])
    if (bad) throw new Error(`渲染子进程交回的图不合规(${k}):${bad}`)
  }
  const bad = checkKindlePng(set.landscape, KINDLE_H, KINDLE_W)
  if (bad) throw new Error(`渲染子进程交回的横版预览不对:${bad}`)
  return { set, summary }
}

/** 出一份离线包:几百张图,节点上 5 秒左右,时限给宽。 */
export async function packInChild(pack: PackInput, o: RenderOpts): Promise<PackFiles> {
  const { wire } = await runChildFor<WirePack>({ pack }, o, o.timeoutMs ?? 90_000)
  return decode(() => packFromWire(wire))
}
