// 图标组件的**源码文件清单** —— 给按源码静态扫图标的探针/量具共用(PI1、DI1、e2e/labs 里那几张对照页)。
//
// 为什么要单独一个文件:2026-10-31(A6)glyphs.tsx 拆成了 re-export + `glyphs/*.tsx` 十个子文件,
// 而这些扫描器原来各自写死 `['src/renderer/src/glyphs.tsx', 'src/renderer/src/ui-shared.tsx']`。
// 拆完不改的话它们扫到的是一个**没有任何 function 的 barrel** —— 表现不是报错,是"一枚都没缺"
// (missing 恒为空);只有 PI1/DI1 尾巴上那条覆盖数棘轮会红,labs 的对照页则是静默少一大半。
// 所以清单收成一处、目录现读:以后子文件增减,这里不用跟着改。
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')

/** 仓库相对路径。顺序:barrel、glyphs/ 下按文件名排序、ui-shared(IconPanel/Multi 等在那儿)。 */
export const GLYPH_SOURCE_FILES = [
  'src/renderer/src/glyphs.tsx',
  ...readdirSync(resolve(ROOT, 'src/renderer/src/glyphs'))
    .filter((f) => f.endsWith('.tsx'))
    .sort()
    .map((f) => `src/renderer/src/glyphs/${f}`),
  'src/renderer/src/ui-shared.tsx'
]
