#!/usr/bin/env node
// stage-distribution —— 打包前按「发行配置」(profile)收好要进安装包的两样东西:
//   ① 自带插件:只构建 profile 里列的那几个,收进 dist/bundled-plugins/<id>/(electron-builder 拷到 Contents/Resources/plugins/)
//   ② dist/distribution/distribution.json:默认插件源等(拷到 Contents/Resources/distribution.json,
//      主进程 src/main/plugins/distribution.ts 读)
//
//   node scripts/stage-distribution.mjs                    不带插件、没有默认源
//   node scripts/stage-distribution.mjs --profile <文件>   按这份配置
//
// profile 的格式(JSON):
//   {
//     "name": "给人看的名字",
//     "plugins": ["foreground"],                          // 插件 id,得在 plugins/<组>/ 下有源码
//     "marketSources": ["https://example.com/index.json"] // 插件管理页的默认源,按优先级排;能停用不能删
//   }
// 写错了一律当场失败(不像运行期那样丢掉坏条目继续):打包时发现比装到别的机器上才发现便宜。
//
// 两个输出目录每次都整个清掉重建 —— 上一趟按别的配置打进去的插件不许残留到这一趟。

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLUGIN_ROOTS, pluginDir, pluginDirs } from './plugin-roots.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const STAGE_PLUGINS = 'dist/bundled-plugins'
export const STAGE_DIST = 'dist/distribution'
const ID_RE = /^[a-z][a-z0-9-]{0,63}$/
const MAX_SOURCES = 20 // 同 src/shared/plugin-market.ts 的 MARKET_MAX_SOURCES

/** 同 src/shared/plugin-market.ts 的 isAllowedMarketUrl(这里是 .mjs,不 import TS)。 */
export function allowedUrl(u) {
  let x
  try {
    x = new URL(u)
  } catch {
    return false
  }
  if (x.username || x.password) return false
  if (x.protocol === 'https:') return true
  return x.protocol === 'http:' && (x.hostname === '127.0.0.1' || x.hostname === 'localhost' || x.hostname === '[::1]')
}

/** 清单里没有 main、有 skins —— 外观插件(同 scripts/skin-build.mjs 的 isSkinOnly)。 */
function skinOnly(dir) {
  try {
    const m = JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8'))
    return m.main === undefined && Array.isArray(m.skins) && m.skins.length > 0
  } catch {
    return false
  }
}

/** 能打进包的插件 id:plugins/<组>/<id>/ 下有清单和 src/index.ts 的,或者有 src/ 的外观插件(同 build-plugins 的 discover)。 */
export function availablePlugins(root = ROOT) {
  return pluginDirs(root)
    .filter(({ dir }) => existsSync(join(dir, 'src', 'index.ts')) || (existsSync(join(dir, 'src')) && skinOnly(dir)))
    .map((p) => p.id)
    .sort()
}

/** 每个插件清单里的 `requires`(依赖的别的插件 id)。读不了的当没有 —— 构建那一步会报清单坏了。 */
export function pluginRequires(ids, root = ROOT) {
  const out = {}
  for (const id of ids) {
    try {
      const rel = pluginDir(root, id)
      if (!rel) throw new Error('no such plugin')
      const r = JSON.parse(readFileSync(join(root, rel, 'selena-plugin.json'), 'utf8')).requires
      out[id] = Array.isArray(r) ? r.filter((x) => typeof x === 'string') : []
    } catch {
      out[id] = []
    }
  }
  return out
}

/**
 * 校验一份 profile。返回 `{ ok: true, dist }` 或 `{ ok: false, errors }`。`raw === null` = 没给 profile。
 * 纯函数,单测直接喂。
 */
export function planDistribution(raw, available, requires = {}) {
  if (raw === null) return { ok: true, dist: { name: '', plugins: [], marketSources: [] } }
  const errors = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['profile 不是 JSON 对象'] }
  const known = new Set(['name', 'plugins', 'marketSources'])
  for (const k of Object.keys(raw)) if (!known.has(k) && !k.startsWith('//')) errors.push(`不认识的字段 ${k}(只认 name / plugins / marketSources;注释请用 "//" 开头的键)`)
  const name = raw.name === undefined ? '' : typeof raw.name === 'string' ? raw.name.trim() : (errors.push('name 要是字符串'), '')
  const plugins = []
  if (raw.plugins !== undefined && !Array.isArray(raw.plugins)) errors.push('plugins 要是数组')
  for (const p of Array.isArray(raw.plugins) ? raw.plugins : []) {
    if (typeof p !== 'string' || !ID_RE.test(p)) errors.push(`plugins 里的 ${JSON.stringify(p)} 不是合法插件 id`)
    else if (plugins.includes(p)) errors.push(`plugins 里 ${p} 写了两次`)
    else if (!available.includes(p)) errors.push(`没有插件 ${p}(${PLUGIN_ROOTS.join(' / ')} 下有:${available.join('、') || '一个都没有'})`)
    else plugins.push(p)
  }
  // 带了 A 就得带 A 依赖的插件:不然装好的包里 A 永远是「缺依赖」,设置页里还装不上(依赖不在任何源里时)。
  for (const p of plugins) for (const dep of requires[p] ?? []) if (!plugins.includes(dep)) errors.push(`${p} 依赖 ${dep},plugins 里也得有它`)
  const marketSources = []
  if (raw.marketSources !== undefined && !Array.isArray(raw.marketSources)) errors.push('marketSources 要是数组')
  for (const u of Array.isArray(raw.marketSources) ? raw.marketSources : []) {
    const url = typeof u === 'string' ? u.trim() : ''
    if (!url || !allowedUrl(url)) errors.push(`marketSources 里的 ${JSON.stringify(u)} 不认:要 https:// 开头的完整地址(指到 index.json),不能带用户名密码`)
    else if (marketSources.includes(url)) errors.push(`marketSources 里 ${url} 写了两次`)
    else marketSources.push(url)
  }
  if (marketSources.length > MAX_SOURCES) errors.push(`marketSources 最多 ${MAX_SOURCES} 个`)
  return errors.length ? { ok: false, errors } : { ok: true, dist: { name, plugins, marketSources } }
}

function main(argv) {
  const at = argv.indexOf('--profile')
  const profile = at >= 0 ? argv[at + 1] : null
  if (at >= 0 && (!profile || profile.startsWith('--'))) {
    console.error('--profile 后面要跟一个文件')
    return 2
  }
  let raw = null
  if (profile) {
    try {
      raw = JSON.parse(readFileSync(resolve(ROOT, profile), 'utf8'))
    } catch (e) {
      console.error(`✗ 读不了发行配置 ${profile}:${e.message}`)
      return 1
    }
  }
  const available = availablePlugins()
  const plan = planDistribution(raw, available, pluginRequires(available))
  if (!plan.ok) {
    console.error(`✗ 发行配置 ${profile} 有问题:`)
    for (const e of plan.errors) console.error(`   · ${e}`)
    return 1
  }
  const { dist } = plan

  const stagePlugins = join(ROOT, STAGE_PLUGINS)
  const stageDist = join(ROOT, STAGE_DIST)
  rmSync(stagePlugins, { recursive: true, force: true })
  rmSync(stageDist, { recursive: true, force: true })
  mkdirSync(stagePlugins, { recursive: true })
  mkdirSync(stageDist, { recursive: true })

  if (dist.plugins.length) {
    // 只给 id:build-plugins 不给 id 时是「全部」,所以空列表绝不能走到这儿。
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/build-plugins.mjs'), '--stage', STAGE_PLUGINS, ...dist.plugins], { cwd: ROOT, stdio: 'inherit' })
    if (r.status !== 0) {
      console.error('✗ 构建插件失败')
      return 1
    }
  }
  if (profile) writeFileSync(join(stageDist, 'distribution.json'), JSON.stringify(dist, null, 2) + '\n')

  const label = profile ? `「${dist.name || profile}」(${profile})` : '无(不带插件、没有默认源)'
  console.log(`✓ 发行配置:${label}`)
  console.log(`   自带插件:${dist.plugins.join('、') || '无'}`)
  console.log(`   默认插件源:${dist.marketSources.join('  ') || '无'}`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
