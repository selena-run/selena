// `src/main/git-where.ts` 在执行节点里的替身(打包时由 scripts/harness-node-esbuild.mjs 换进来)。
// 节点自己就是那台机器:它眼里没有「远程」,每条路径都是本地盘。

/** 恒为本机。 */
export function harnessAt(): null {
  return null
}

/** 走不到({@link harnessAt} 恒 null);走到了就是有人在节点里绕过了它,说清楚好查。 */
export function loadRemoteFs(): Promise<never> {
  return Promise.reject(new Error('执行节点里没有别的机器可以转发'))
}

// 两份的形状对不上就在这里编译红(`import type`,不进 bundle)。
import type * as Main from '../../git-where'
void ({ harnessAt, loadRemoteFs } satisfies typeof Main)
