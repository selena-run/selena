// 插件源码放在哪 —— 全仓库唯一的出口。构建、打包、测试、探针都从这里取,不要再各自写路径。
//
//   plugins/public/<id>   随仓库一起发布的插件和 SDK 样例
//   plugins/<组>/<id>     你自己的插件:在 plugins/ 下另建一个目录(名字随意)就是一组「本地插件」,
//                         不用在哪儿登记;dev 下会当自带插件加载
//   plugins/lib/          几组本地插件共用的代码(可以没有),插件里用 ../../../lib 引;它不是一组插件
//
// 除了 public,别的目录都可以不存在 —— 下面的函数容忍目录不在。
//
// 运行期(src/main/plugins/scan.ts 的 devBuiltinDirs / devBuiltinSkins)是 TS,import 不了这里,另写了一份;
// plugin-roots.test.mjs 核两边一致。

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const PUBLIC = 'public'
const LIB = 'lib'

/**
 * plugins/ 下有哪几组:public 在前,其余按名字排(lib 不算组)。
 * @param {string} repoRoot 仓库根(绝对路径)
 * @returns {string[]}
 */
export function pluginGroups(repoRoot) {
  const abs = join(repoRoot, 'plugins')
  if (!existsSync(abs)) return [PUBLIC]
  const local = readdirSync(abs, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== PUBLIC && e.name !== LIB)
    .map((e) => e.name)
    .sort()
  return [PUBLIC, ...local]
}

/** 这份仓库里各组的根(相对仓库根)。 */
export const PLUGIN_ROOTS = pluginGroups(REPO_ROOT).map((g) => `plugins/${g}`)
/** 本地插件组的根(public 以外的)。 */
export const LOCAL_PLUGIN_ROOTS = PLUGIN_ROOTS.filter((r) => r !== `plugins/${PUBLIC}`)
/** 本地插件共用的代码。 */
export const PLUGIN_LIB = `plugins/${LIB}`

/**
 * 列出插件目录:各组根下有 selena-plugin.json 的子目录。
 * @param {string} repoRoot 仓库根(绝对路径)
 * @param {{ roots?: readonly string[] }} [opts] 只看哪几组的根,默认全部
 * @returns {{ id: string, dir: string, rel: string, group: string }[]} dir 绝对路径,rel 相对仓库根
 */
export function pluginDirs(repoRoot, { roots = pluginGroups(repoRoot).map((g) => `plugins/${g}`) } = {}) {
  const out = []
  for (const r of roots) {
    const abs = join(repoRoot, r)
    if (!existsSync(abs)) continue
    for (const id of readdirSync(abs).sort()) {
      const dir = join(abs, id)
      if (existsSync(join(dir, 'selena-plugin.json'))) out.push({ id, dir, rel: `${r}/${id}`, group: r.slice('plugins/'.length) })
    }
  }
  return out
}

/**
 * dev 下自带的外观插件:本地组里的全部,加 public 里不是样例的(hello-skin 是样例,要用自己装)。跨组按 id 排。
 * @param {string} repoRoot 仓库根(绝对路径)
 */
export function builtinSkinDirs(repoRoot) {
  return pluginDirs(repoRoot)
    .filter(({ dir, group }) => {
      const m = JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8'))
      return m.main === undefined && Array.isArray(m.skins) && !(group === PUBLIC && m.category === 'sample')
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/**
 * 按 id 找插件目录(相对仓库根),找不到回 null。id 在各组之间不许重名(plugin-roots.test.mjs 核)。
 * @param {string} repoRoot
 * @param {string} id
 */
export function pluginDir(repoRoot, id) {
  return pluginDirs(repoRoot).find((p) => p.id === id)?.rel ?? null
}
