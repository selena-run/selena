// **复制一份**(⌥M f c)—— 把手上这份文件写到问来的新路径,人留在原来那份上(Spacemacs 的 save-as)。
//
// 写的是编辑器里**此刻**的内容,没存的改动也算;和「另存为」(write-file.ts)差在写完不切过去,
// 原来那份没存的照旧没存。

import { baseName } from './ui-shared'
import { askWhere, type AskWhereDeps } from './write-file'

export interface CopyFileDeps extends AskWhereDeps {
  /** 这份文件此刻的正文。null = 拿不到完整的:图片、二进制、太大,或者已经没了。 */
  text: (path: string) => Promise<string | null>
  /** 连同还没有的目录一起建。 */
  write: (path: string, text: string) => Promise<{ ok: boolean }>
}

/** 回底栏该说的那句;null = 人自己取消的,不用说。 */
export async function copyFileAs(path: string, deps: CopyFileDeps): Promise<string | null> {
  const text = await deps.text(path)
  if (text === null) return `拿不到「${baseName(path)}」完整的文字(图片、二进制、太大) —— 用文件树右键的「复制副本」`
  // 正文是按 UTF-8 解出来的,解不开的字节都成了 �;照着写出去,那一份里的字就全坏了。
  if (text.includes('\ufffd'))
    return `「${baseName(path)}」不是 UTF-8 编码(或本来就含有 �),这么复制会改坏字 —— 用文件树右键的「复制副本」`
  const where = await askWhere(path, deps, () => `「${path}」就是它自己,换个名字才是复制`)
  if ('said' in where) return where.said
  return (await deps.write(where.to, text)).ok ? `已复制一份到 ${where.to}` : `没写成 ${where.to}`
}
