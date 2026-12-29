// ─────────────────────────────────────────────────────────────────────────────
// 把 @cursor/sdk 装进 Selena 自己的目录
// ─────────────────────────────────────────────────────────────────────────────
//
// 先装在旁边的 `<root>.installing`,真加载过一次没问题才改名过去。装到一半 Selena 退了,留下的是那个旁边的目录,
// 不会被当成装好的;重装时原来那份也一直能用到换过去的那一刻。
//
// R7:不许 import electron。npm 和「加载一次」由调用方给(本机和执行节点用的环境不一样)。

import { existsSync, mkdirSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { EngineInstall } from '../../../shared/engine-detect'
import { writeFileAtomic } from '../../store-file'
import { npmErrorTail, type NpmResult } from '../node/npm-install'
import { CURSOR_INSTALL_SPEC, detectCursorSdk } from './cursor-launch'

export interface CursorInstallerDeps {
  /** 装好之后的位置(cursorSdkRoot)。 */
  root: () => string
  npm: (dir: string, spec: string) => Promise<NpmResult>
  /** 真加载一次(宿主的 `check`)。用不了就回原因,能用回 null。 */
  check: (dir: string) => Promise<string | null>
}

export interface CursorInstaller {
  /** 开始装,立刻回当前状态;已经在装就回那一次的。 */
  start(): EngineInstall
  /** 进行中 / 最近一次的;这次启动以来没装过 → null。 */
  state(): EngineInstall | null
}

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createCursorInstaller(deps: CursorInstallerDeps): CursorInstaller {
  let cur: EngineInstall | null = null
  return {
    state: () => cur,
    start() {
      if (cur?.phase === 'installing') return cur
      const started: EngineInstall = { phase: 'installing' }
      cur = started
      void run(deps)
        .catch((e: unknown): EngineInstall => ({ phase: 'failed', error: `安装过程出错:${why(e)}` }))
        .then((s) => {
          cur = s
        })
      return started
    }
  }
}

async function run(deps: CursorInstallerDeps): Promise<EngineInstall> {
  const root = deps.root()
  const stage = `${root}.installing`
  await rm(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  // 没有 package.json 的话 npm 会往上找,装进别的树里。
  if (!writeFileAtomic(join(stage, 'package.json'), '{"private":true}\n')) return { phase: 'failed', error: `写不了 ${stage}` }
  const fail = async (error: string): Promise<EngineInstall> => {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
    return { phase: 'failed', error }
  }
  const r = await deps.npm(stage, CURSOR_INSTALL_SPEC)
  if (r.code !== 0) return fail(/ENOENT/.test(r.err) && r.code === null ? '没找到 npm。先装好 Node.js(自带 npm),再点一次安装。' : npmErrorTail(r))
  const d = detectCursorSdk(stage, 'npm 说装好了,但没找到装进来的东西。')
  if (d.state !== 'ok') return fail(d.state === 'broken' ? d.error : d.state === 'missing' ? d.hint : '版本不对。')
  const bad = await deps.check(stage)
  if (bad) return fail(`装完了,但加载不起来:${bad}`)
  // 先挪开再换上,最后才删:删一整棵树要一会儿,中途退出的话就两份都没了。
  const old = `${root}.old`
  await rm(old, { recursive: true, force: true })
  if (existsSync(root)) await rename(root, old)
  try {
    await rename(stage, root)
  } catch (e) {
    if (existsSync(old)) await rename(old, root).catch(() => {})
    throw e
  }
  await rm(old, { recursive: true, force: true }).catch(() => {})
  return { phase: 'done', version: d.version }
}
