// ─────────────────────────────────────────────────────────────────────────────
// git 这一层问「这条路径在哪台机器上」和「那台机器上的盘怎么摸」的唯一出口。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 单独一份,是为了让 git-run / git-fs / turn-snapshot / turn-restore 能**原样打进执行节点的 bundle**
// (Codex 上 VM 之后,回退快照要在节点里拍):这两件事是那几个文件里仅有的 electron 牵连 ——
// `projects.ts` 背后是项目清单那一整条链,`remote-fs` 背后是 registry → driver。
//
// 节点里没有「远程」这回事,它自己就是那台机器。打包时(scripts/harness-node-esbuild.mjs)这个模块
// 整个换成 `harness/node/git-where.ts`,那一份恒答「本机」。
//
// ⚠️ 只许上面那几个 git 文件 import 它。别的地方要判远程,照旧直接用 projects.ts。
import { remoteHarnessForPath } from './projects'

/** 这条路径归哪台远程执行节点管;本机的回 null。判据见 projects.ts。 */
export function harnessAt(path: string): string | null {
  return remoteHarnessForPath(path)
}

/**
 * 摸远端盘的那个入口。**惰性 import**:它背后是 registry → driver → Agent SDK 那一整条链,
 * 而 git-run 是每条 git 都要经过的咽喉,不该为一条多数时候不走的分支把那条链拽进静态图里。
 */
export async function loadRemoteFs(): Promise<(typeof import('./harness/remote-fs'))['remoteFs']> {
  return (await import('./harness/remote-fs')).remoteFs
}
