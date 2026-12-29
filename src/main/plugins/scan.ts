// 扫三个来源的插件目录,读清单。只读文件系统,不碰 electron(路径由调用方给)。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { MANIFEST_FILE, validateManifest, type PluginSource } from '../../shared/plugins'
import type { Discovered } from './plan'

/** 读一个目录的清单。目录本身不存在也返回一条(带错误),让设置页看得见「本地目录被删了」。 */
export function readPluginDir(dir: string, source: PluginSource): Discovered {
  const fallbackId = basename(dir)
  const file = join(dir, MANIFEST_FILE)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    const why = err.code === 'ENOENT' ? (existsSync(dir) ? `目录里没有 ${MANIFEST_FILE}` : '目录不存在') : `${MANIFEST_FILE} 读不出来:${err.message}`
    return { id: fallbackId, dir, source, manifestErrors: [why] }
  }
  const check = validateManifest(raw)
  if (!check.ok) {
    // 清单里写了 id 就用它(哪怕别处有错),用户在列表里认得出来。
    const id = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : fallbackId
    return { id, dir, source, manifestErrors: check.errors, ...(check.needsUpdate ? { needsUpdate: check.needsUpdate } : {}) }
  }
  const m = check.manifest
  // 外观插件(只有 `skins`)没有入口,不起宿主进程。皮的 CSS 文件在不在由加载闸(main/skins)判,
  // 那边的问题只让那一套皮不加载,不判整个插件无效。
  if (m.main === undefined) return { id: m.id, dir, source, manifest: m }
  const mainAbs = resolve(dir, m.main)
  // 清单校验已经挡了 `..`;这里再按解析后的绝对路径核一次(符号链接之外的情况)。
  if (!mainAbs.startsWith(resolve(dir) + sep)) return { id: m.id, dir, source, manifestErrors: [`"main" 解析到了插件目录外面:${mainAbs}`] }
  // 入口没打出来(源码目录直接当插件用、忘了构建):在这儿说清楚,别等宿主 require 时报一句 Cannot find module。
  if (!existsSync(mainAbs)) {
    return { id: m.id, dir, source, manifestErrors: [`入口文件不存在:${m.main}(插件还没构建?在 Selena 仓库根目录跑 node scripts/build-plugins.mjs ${m.id})`] }
  }
  return { id: m.id, dir, source, manifest: m }
}

/** 一个装插件的父目录下的每个子目录。点开头的(.staging / .trash)跳过。父目录不存在 = 空。 */
function childDirs(parent: string): string[] {
  let names: string[]
  try {
    names = readdirSync(parent)
  } catch {
    return []
  }
  return names
    .filter((n) => !n.startsWith('.'))
    .map((n) => join(parent, n))
    .filter((p) => {
      try {
        return statSync(p).isDirectory()
      } catch {
        return false
      }
    })
    .sort()
}

/**
 * dev 下当自带插件扫的目录:`plugins/` 下的每一组本地插件(public 是随仓库发布的,lib 是共用代码,都不算)。
 * 同 scripts/plugin-roots.mjs 的分组规矩(这里 import 不了 .mjs),scripts/plugin-roots.test.mjs 核一致。
 */
export function devBuiltinDirs(appRoot: string): string[] {
  return childDirs(join(appRoot, 'plugins')).filter((d) => !['public', 'lib'].includes(basename(d)))
}

/**
 * dev 下另外当自带插件加载的**单个目录**:`plugins/public/` 里的外观插件(样例除外)。
 * 那一组别的插件要自己装;外观没有代码、不起宿主进程,只是「设置 → 外观」里多几套可选,
 * 直接带上,改皮和逐皮探针都不用先装一遍。
 */
export function devBuiltinSkins(appRoot: string): string[] {
  return childDirs(join(appRoot, 'plugins', 'public')).filter((d) => {
    try {
      const m = JSON.parse(readFileSync(join(d, MANIFEST_FILE), 'utf8')) as Record<string, unknown>
      return m.main === undefined && Array.isArray(m.skins) && m.category !== 'sample'
    } catch {
      return false
    }
  })
}

export interface ScanRoots {
  /** 自带插件的目录(可以几个;同 id 出现两次照常只用一份)。 */
  builtinDirs: string[]
  /** 另外单个列的自带插件目录(dev 下 = devBuiltinSkins)。 */
  builtinPlugins?: readonly string[]
  /** 自带插件只认这几个(按目录名 = 插件 id);不给 = 全部。dev 下照发行配置挑,见 distribution.ts 的 devBuiltinIds。 */
  builtinIds?: readonly string[] | null
  installedDir: string
  devPaths: string[]
}

export function scanPlugins(roots: ScanRoots): Discovered[] {
  const only = roots.builtinIds
  return [
    ...[...roots.builtinDirs.flatMap(childDirs), ...(roots.builtinPlugins ?? [])]
      .filter((d) => !only || only.includes(basename(d)))
      .map((d) => readPluginDir(d, 'builtin')),
    // 本地开发目录就放在这底下的,只算本地目录:再列一份「已安装」,点卸载删的就是正在写的源码。
    ...childDirs(roots.installedDir)
      .filter((d) => !roots.devPaths.some((p) => resolve(p) === resolve(d)))
      .map((d) => readPluginDir(d, 'installed')),
    ...roots.devPaths.map((d) => readPluginDir(d, 'dev'))
  ]
}
