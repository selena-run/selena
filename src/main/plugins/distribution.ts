// 发行配置(distribution):这份安装包按哪份配置打的 —— 带了哪些插件、默认插件源是哪几个。
//
// 打包时 `scripts/package.sh --profile=<文件>` 交给 scripts/stage-distribution.mjs:按清单里的 `plugins`
// 只构建那几个插件收进 dist/bundled-plugins/,再把规整过的配置写成 dist/distribution/distribution.json,
// electron-builder.yml 的 extraResources 拷到 `Contents/Resources/distribution.json`。
// 公共包用 scripts/profiles/public.json(不带插件,默认带官网的插件源);--no-profile = 空配置,连默认源也没有。
//
// 运行期用 `marketSources`(插件管理页的默认源,能停用不能删)。`plugins` 在打包后只是记录,插件本身照
// `Contents/Resources/plugins/` 里实际有什么加载;dev 下给了配置时它才起作用 —— 见 devBuiltinIds。
//
// 没打包时只认环境变量 `SELENA_DISTRIBUTION=<文件>`(打包后同样认,优先于包里那份):`npm run dev` 默认设成公共包那份;
// e2e 直接起 electron、不设它,也就没有默认源、不会去连一个真实的地址。
//
// 不碰 electron:路径和读文件都由调用方给,单测直接跑。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isAllowedMarketUrl, MARKET_MAX_SOURCES } from '../../shared/plugin-market'
import { isPluginId } from '../../shared/plugins'

export interface Distribution {
  /** 给人看的名字(日志里报一句「按哪份配置打的」)。空串 = 没有配置。 */
  name: string
  /** 打包时带进去的插件 id(只是记录)。 */
  plugins: string[]
  /** 默认插件源,按优先级排。 */
  marketSources: string[]
}

export const EMPTY_DISTRIBUTION: Distribution = { name: '', plugins: [], marketSources: [] }

/** 规整一份配置。坏掉的条目丢掉并记一句 problems,不让整份作废(源写错一个不该连插件一起没了)。 */
export function parseDistribution(raw: unknown): { dist: Distribution; problems: string[] } {
  const problems: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { dist: EMPTY_DISTRIBUTION, problems: ['不是 JSON 对象'] }
  const o = raw as Record<string, unknown>
  const name = typeof o.name === 'string' ? o.name.trim() : ''
  const plugins: string[] = []
  if (o.plugins !== undefined && !Array.isArray(o.plugins)) problems.push('plugins 要是数组')
  for (const p of Array.isArray(o.plugins) ? o.plugins : []) {
    if (typeof p === 'string' && isPluginId(p) && !plugins.includes(p)) plugins.push(p)
    else problems.push(`plugins 里的 ${JSON.stringify(p)} 不是合法插件 id(或重复)`)
  }
  const marketSources: string[] = []
  if (o.marketSources !== undefined && !Array.isArray(o.marketSources)) problems.push('marketSources 要是数组')
  for (const u of Array.isArray(o.marketSources) ? o.marketSources : []) {
    const url = typeof u === 'string' ? u.trim() : ''
    if (!url || !isAllowedMarketUrl(url)) problems.push(`marketSources 里的 ${JSON.stringify(u)} 不认(要 https:// 开头的完整地址,不能带用户名密码)`)
    else if (marketSources.includes(url)) problems.push(`marketSources 里 ${url} 重复`)
    else if (marketSources.length >= MARKET_MAX_SOURCES) problems.push(`marketSources 最多 ${MARKET_MAX_SOURCES} 个,${url} 丢了`)
    else marketSources.push(url)
  }
  return { dist: { name, plugins, marketSources }, problems }
}

/** 这次启动该读哪份配置。null = 不读(dev 且没设环境变量)。 */
export function distributionFile(o: { isPackaged: boolean; resourcesPath?: string; env: NodeJS.ProcessEnv }): string | null {
  const override = o.env.SELENA_DISTRIBUTION?.trim()
  if (override) return override
  if (o.isPackaged && o.resourcesPath) return join(o.resourcesPath, 'distribution.json')
  return null
}

/**
 * 读配置。文件不在 = 空配置、不算问题(打包时没给 --profile 的老包 / 开源包就没有这个文件);
 * 在但读不懂 = 空配置 + 一句 problems。`found` = 真读到了一份 JSON 对象(坏条目丢掉的也算)——
 * 「没有配置」和「配置说一个插件都不带」在 dev 下是两回事,见 devBuiltinIds。
 */
export function loadDistribution(
  file: string | null,
  read: (p: string) => string = (p) => readFileSync(p, 'utf8')
): { dist: Distribution; problems: string[]; found: boolean } {
  if (!file) return { dist: EMPTY_DISTRIBUTION, problems: [], found: false }
  let text: string
  try {
    text = read(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { dist: EMPTY_DISTRIBUTION, problems: [], found: false }
    return { dist: EMPTY_DISTRIBUTION, problems: [`读不了 ${file}:${(e as Error).message}`], found: false }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { dist: EMPTY_DISTRIBUTION, problems: [`${file} 不是合法的 JSON`], found: false }
  }
  const r = parseDistribution(raw)
  const found = !!raw && typeof raw === 'object' && !Array.isArray(raw)
  return { dist: r.dist, problems: r.problems.map((p) => `${file}:${p}`), found }
}

/**
 * dev 下自带插件只认哪几个。null = 不限(仓库根 plugins/ 下本地插件组里的全部)。
 *
 * dev 给了配置就让它连插件一起照着包来 —— 不然起来的 dev 只换了源、
 * 却照样自带全部本地插件,测出来的和按这份配置打的包不是一回事。打包后不管:包里实际带了什么就是什么。
 * 配置读不到 / 读不懂(found=false)也不限,省得一个坏文件把 dev 里的插件全弄没。
 */
export function devBuiltinIds(o: { isPackaged: boolean; found: boolean; dist: Distribution }): readonly string[] | null {
  return !o.isPackaged && o.found ? o.dist.plugins : null
}
