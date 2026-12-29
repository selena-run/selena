// APP_COMMANDS 那一族里要算的部分:路径写成什么样、下一处诊断是哪一处、手上的字怎么变成一条
// 搜得到它的查询。都是纯函数;拿数据、动界面在 App.tsx 的 runAppCommand。

import { absFilePath } from './file-drag'
import type { AppCommand } from '../../shared/store'

/** 手上的那个文件。 */
export interface FileAtHand {
  /** 项目里的是相对路径,项目外的是绝对路径。 */
  path: string
  /** 相对路径相对的那个目录:项目目录;验证镜像里的文件是镜像目录。 */
  root: string
  isDir: boolean
  /** 光标在哪一行。文件树上的、预览着的没有。 */
  line: number | null
  /** 在那一行的第几列,从 1 数;和 `line` 同有同无。 */
  column: number | null
  selection: { from: number; to: number } | null
}

export type CopyPathCommand = Extract<AppCommand, `copy-path${string}`>
export const isCopyPathCommand = (c: AppCommand): c is CopyPathCommand => c.startsWith('copy-path')

/** 「路径:行」;选中了一段就是「路径:起-止」。没有行号可给时就是路径本身。 */
export function pathWithLines(path: string, f: Pick<FileAtHand, 'line' | 'selection'>): string {
  const { selection: s, line } = f
  if (s && s.to > s.from) return `${path}:${s.from}-${s.to}`
  return line === null ? path : `${path}:${s ? s.from : line}`
}

/** 复制路径七种写法里的一种。空串 = 拼不出绝对路径(不知道项目在哪个目录)。 */
export function pathText(cmd: CopyPathCommand, f: FileAtHand): string {
  switch (cmd) {
    case 'copy-path':
      return absFilePath(f.path, f.root)
    case 'copy-path-relative':
      return f.path
    case 'copy-path-line': {
      const abs = absFilePath(f.path, f.root)
      return abs && pathWithLines(abs, f)
    }
    case 'copy-path-relative-line':
      return pathWithLines(f.path, f)
    // 列从 1 数:编译器报错、聊天里能点开的 `路径:行:列` 都是这么数的。
    case 'copy-path-line-column': {
      const abs = absFilePath(f.path, f.root)
      return abs && f.line !== null && f.column !== null ? `${abs}:${f.line}:${f.column}` : abs
    }
    case 'copy-path-name':
      return f.path.replace(/\/+$/, '').split('/').pop() ?? ''
    // 结尾留着 `/`(同 Spacemacs):一看就是目录,后面接着打文件名也不用补。
    case 'copy-path-dir': {
      const abs = absFilePath(f.path, f.root).replace(/\/+$/, '')
      return abs.slice(0, abs.lastIndexOf('/') + 1)
    }
  }
}

/** 诊断单子里的一处。 */
export interface DiagSpot {
  path: string
  line: number
  column: number
  message: string
}

const isAfter = (a: { line: number; column: number }, b: { line: number; column: number }): boolean =>
  a.line > b.line || (a.line === b.line && a.column > b.column)

/**
 * 从 `at` 往下(`n` 为负往上)第 n 处诊断。`spots` 按面板上的次序排好:一个文件接一个文件,文件里按行列。
 *
 * 光标所在的文件不在单子上时,往下从头一处起,往上从最后一处起。步子迈过了头就停在最边上那处;
 * 已经在最边上给 null。
 */
export function stepDiag<T extends DiagSpot>(spots: readonly T[], at: Omit<DiagSpot, 'message'> | null, n: number): T | null {
  const first = at ? spots.findIndex((s) => s.path === at.path) : -1
  const ahead =
    at && first >= 0
      ? spots.filter((s, i) =>
          n > 0 ? i >= first && (s.path !== at.path || isAfter(s, at)) : i < first || (s.path === at.path && isAfter(at, s))
        )
      : spots
  return ahead[n > 0 ? Math.min(n, ahead.length) - 1 : Math.max(ahead.length + n, 0)] ?? null
}

/**
 * 一段字 → 项目搜索里搜得到它本身的查询串(规则见 shared/ag-query.ts:空格分词、每个词是正则)。
 * 搜索是逐行的,选中了好几行就取头一行有字的。
 */
export function agQueryFor(text: string): string {
  const line = text.split('\n').find((l) => l.trim())?.trim() ?? ''
  return line.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replace(/ /g, '\\ ').replace(/^!/, '\\!')
}
