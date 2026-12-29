// 找一套系统自带的中文字体交给 resvg。resvg-wasm 自己不会去扫系统字体目录,字体只能由我们读成字节传进去。
// 不往插件里打字体:一套中文字体十几到几十 MB,看板上的字又是动态的,没法裁子集。
//
// 按顺序找,**第一个有文件的家族就用它**,这个家族里能找到的字重全部读进去(SVG 里写 font-weight,
// resvg 挑最近的字重)。家族名要和字体文件 name 表里的一致,SVG 的 font-family 就写它。

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export interface FontFamilyCandidate {
  family: string
  /** 固定路径;`{assets}` 开头的去 macOS 的可下载字体目录(AssetsV2)里按文件名找。 */
  files: string[]
}

/** macOS 的可下载字体(PingFang 等)在这些目录下的 `<hash>.asset/AssetData/` 里,目录名随系统版本变。 */
const MAC_ASSET_ROOTS = ['/System/Library/AssetsV2', '/System/Library/Assets']

export const FONT_CANDIDATES: Record<string, FontFamilyCandidate[]> = {
  darwin: [
    { family: 'PingFang SC', files: ['/System/Library/Fonts/PingFang.ttc', '{assets}PingFang.ttc'] },
    { family: 'Hiragino Sans GB', files: ['/System/Library/Fonts/Hiragino Sans GB.ttc'] },
    { family: 'Heiti SC', files: ['/System/Library/Fonts/STHeiti Medium.ttc', '/System/Library/Fonts/STHeiti Light.ttc'] }
  ],
  linux: [
    {
      family: 'Noto Sans CJK SC',
      files: ['Regular', 'Medium', 'Bold'].flatMap((w) => [`/usr/share/fonts/opentype/noto/NotoSansCJK-${w}.ttc`, `/usr/share/fonts/noto-cjk/NotoSansCJK-${w}.ttc`, `/usr/share/fonts/google-noto-cjk/NotoSansCJK-${w}.ttc`])
    }
  ]
}

export interface FontFs {
  exists(p: string): boolean
  readdir(p: string): string[]
}

const realFs: FontFs = {
  exists: existsSync,
  readdir: (p) => {
    try {
      return readdirSync(p)
    } catch {
      return []
    }
  }
}

/** 在 AssetsV2 底下找 `<任意>/<任意>.asset/AssetData/<name>`。只往下走两层,不递归整个目录。 */
function findInMacAssets(name: string, fs: FontFs): string | null {
  for (const root of MAC_ASSET_ROOTS) {
    for (const kind of fs.readdir(root)) {
      if (!kind.includes('Font')) continue
      for (const asset of fs.readdir(join(root, kind))) {
        const p = join(root, kind, asset, 'AssetData', name)
        if (fs.exists(p)) return p
      }
    }
  }
  return null
}

export interface FontPick {
  family: string
  files: string[]
}

/** 找不到任何一套就回 null —— 调用方要把「这台机器上没有中文字体」说清楚,别画出一屏豆腐块。 */
export function findCjkFonts(platform: string = process.platform, fs: FontFs = realFs): FontPick | null {
  for (const c of FONT_CANDIDATES[platform] ?? []) {
    const files: string[] = []
    for (const f of c.files) {
      const p = f.startsWith('{assets}') ? findInMacAssets(f.slice('{assets}'.length), fs) : fs.exists(f) ? f : null
      if (p && !files.includes(p)) files.push(p)
    }
    if (files.length) return { family: c.family, files }
  }
  return null
}
