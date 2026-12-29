/**
 * Selena 自己起的每一条 git 都带在最前面的配置。零依赖,主进程和 VM 节点共用。
 *
 * `core.fsmonitor` 可以是一个程序的路径,查一次状态就执行它;而 Selena 会在没人操作的时候自己查状态(文件一变就刷 Git
 * 面板、数未提交改动)。`.git/config` 被谁改过一行,打开项目就等于执行。面板不靠它也能用,所以一律关掉。
 *
 * 代价:自己开了 fsmonitor 的大仓库,在 Selena 里查状态要整棵扫一遍。终端里跑的 git 照用自己的设置,只是 Selena
 * 写过索引(暂存、提交)之后头一次要重建那份缓存。
 *
 * ⚠️ 只是第二道:`filter.*.clean`、`core.hooksPath` 这些照样能让 git 执行程序,没法一条条关。真正的闸是不让 AI 不问
 *    就改 `.git`(permission-core 的 `isProtectedPath`)。
 */
export const GIT_SAFE_CONFIG: readonly string[] = ['-c', 'core.fsmonitor=false']
