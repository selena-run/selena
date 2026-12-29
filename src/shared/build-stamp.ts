// 版本戳的**形状**与**怎么写成一句人话** —— 主进程 / 渲染层 / 探针三边共用。
//
// 产出那一侧是 `scripts/build-stamp.mjs`(build 时跑,纯 node,不进产物)。
// 两边要**说同一句话**:关于页上显示的那行、主进程启动打的那行、探针断言的那行,
// 必须一模一样,否则"跑的是不是同一版"这个问题会退化成三处各自的猜测。
//
// ⚠️ 这个文件**不读盘、不 import electron** —— 它就是形状 + 一个格式化函数。
//    读盘在 main/build-stamp.ts(那边才知道 app.getAppPath())。

/** `out/build-stamp.json` 的内容。 */
export interface BuildStamp {
  /**
   * 源码内容的指纹(12 位十六进制)。**这是主键。**
   *
   * 为什么不是 git sha:`.git` 在 rsync 排除项里(验证镜像上根本没有 git),而且开发期
   * 工作区基本一直是脏的 —— sha 描述上一次提交,你调的却是未提交的改动。
   * 完整论证在 `scripts/build-stamp.mjs` 的文件头。
   */
  srcHash: string
  /** 这个产物是什么时候打出来的(ISO8601)。 */
  builtAt: string
  /** git 那一笔,**只给人看**。镜像里没有 .git ⇒ `null`,那是正常状态不是故障。 */
  git: { sha: string; branch: string; dirty: boolean } | null
}

/**
 * 一行人话。三处共用,所以放在 shared。
 *
 * ⚠️ `null`(没有戳)和 `git: null`(有戳但没 git)是**两件完全不同的事**,不能写成同一句:
 *  · 没有戳   = 这个产物根本不是 `npm run build` 打的(可能是手搓的、可能是上古残留)——
 *              这时任何"版本对不对"的判断都没有依据,必须说出来;
 *  · 没有 git = 正常,就是在验证镜像上打的。
 * 写成一句「版本信息不可用」的话,前一种会被当成后一种放过去,而前一种恰恰是最该停下来的。
 */
export function formatBuildStamp(s: BuildStamp | null): string {
  if (!s) return '(没有版本戳 —— 这个产物不是 npm run build 打的)'
  const git = s.git ? `${s.git.sha}${s.git.dirty ? '+脏' : ''}@${s.git.branch}` : '无 git'
  return `${s.srcHash} · ${git} · ${s.builtAt}`
}

/** 入站(从盘上读来的 JSON)一律 UNTRUSTED:认不出就 `null`,**不补默认值**。 */
export function coerceBuildStamp(raw: unknown): BuildStamp | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (typeof o['srcHash'] !== 'string' || !o['srcHash']) return null
  if (typeof o['builtAt'] !== 'string' || !o['builtAt']) return null
  const g = o['git']
  let git: BuildStamp['git'] = null
  if (g && typeof g === 'object') {
    const go = g as Record<string, unknown>
    // 三个字段**缺一就整个当没有 git**,不拼半份出来 —— 半份 git 信息比没有更误导。
    if (typeof go['sha'] === 'string' && typeof go['branch'] === 'string' && typeof go['dirty'] === 'boolean') {
      git = { sha: go['sha'], branch: go['branch'], dirty: go['dirty'] }
    }
  }
  return { srcHash: o['srcHash'], builtAt: o['builtAt'], git }
}
