#!/usr/bin/env node
// 把 node_modules 里每个包的许可原文收成一份 dist/licenses/THIRD-PARTY-LICENSES.txt,随安装包带上。
//
// 为什么连构建工具也收:渲染层的库都写在 devDependencies 里(electron-builder.yml 有理由),从 lock 文件分不出
// 哪些真的打进了产物。多收没有害处,漏收才是问题。同样的原文只写一遍,前面列出用它的包。

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = 'dist/licenses/THIRD-PARTY-LICENSES.txt'
const LICENSE_FILE = /^(licen[sc]e|copying|notice)([.\-_].*)?$/i

/** lock 文件里的路径 → 包名(嵌套安装的取最后一段 node_modules/ 之后)。 */
export function nameOf(lockPath) {
  return lockPath.slice(lockPath.lastIndexOf('node_modules/') + 'node_modules/'.length)
}

/** `[{ id, license, texts }]` → 汇总文本。原文相同的包并成一段;没带许可文件的只列名字和声明的许可。 */
export function render(pkgs) {
  const groups = new Map()
  const bare = new Set()
  for (const p of pkgs) {
    if (!p.texts.length) bare.add(`${p.id} (${p.license})`)
    for (const t of p.texts) {
      if (!groups.has(t)) groups.set(t, new Set())
      groups.get(t).add(`${p.id} (${p.license})`)
    }
  }
  const line = '='.repeat(78)
  const parts = ['Third-party licenses\n\nLicense texts of the npm packages Selena is built with or includes.']
  for (const [text, ids] of groups) parts.push(`${line}\n${[...ids].sort().join('\n')}\n${line}\n\n${text}`)
  if (bare.size) parts.push(`${line}\nPackages that ship no license file (license as declared in package.json)\n${line}\n\n${[...bare].sort().join('\n')}`)
  return parts.join('\n\n') + '\n'
}

function collect(root) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages
  const pkgs = []
  for (const path of Object.keys(lock)) {
    const dir = join(root, path)
    if (!path || !existsSync(join(dir, 'package.json'))) continue // 别的平台的可选依赖没装,包里也没有
    const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const license = typeof meta.license === 'string' ? meta.license : (meta.license?.type ?? 'not declared')
    const texts = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && LICENSE_FILE.test(e.name))
      .map((e) => readFileSync(join(dir, e.name), 'utf8').replace(/\r\n/g, '\n').trim())
      .filter(Boolean)
    pkgs.push({ id: `${nameOf(path)}@${meta.version}`, license, texts })
  }
  return pkgs
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const pkgs = collect(root)
  if (pkgs.length < 100) {
    console.error(`✗ 只找到 ${pkgs.length} 个包,node_modules 没装全,先跑 npm ci`)
    process.exit(1)
  }
  mkdirSync(join(root, dirname(OUT)), { recursive: true })
  writeFileSync(join(root, OUT), render(pkgs))
  console.log(`✓ ${OUT}:${pkgs.length} 个包,其中 ${pkgs.filter((p) => !p.texts.length).length} 个没带许可文件`)
}
