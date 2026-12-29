// 「一棵产物树现在长什么样」的指纹。两道闸共用(`ios-content-if-stale.mjs`、`vendor-renderer.mjs`)。
//
// 单独成文件而不是各写一份,是因为下面那条 ⚠️ 太容易在复制的时候被改掉 —— 混进 mtime 之后
// 的失败形态是"每趟都重打",而重打是**正确行为的超集**,测试全绿、屏幕上也没有任何异常,
// 只是优化白做了。这种错不该有第二个藏身处。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** 一棵树里所有文件的相对路径(posix 分隔符),排过序 —— 指纹要稳定就得先定序。 */
export function filesIn(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) filesIn(p, base, out)
    else out.push(relative(base, p).split(sep).join('/'))
  }
  return out.sort()
}

/**
 * 产物指纹:`路径 + 字节数 + 内容 sha256`。
 *
 * ⚠️ **不含 mtime**:rsync 的快速
 *    判据是 size+mtime,一次同步就会把 mtime 刷成源端那份的时间,哪怕内容一字不差;
 *    `npm ci` 之类的操作同样会重置时间。混了 mtime 的后果是指纹每趟都变 → 每趟都重打 →
 *    这道闸等于没有,而且**看不出来**。
 *
 * 目录不在就回 `null`(= 从没打过),调用方据此当脏的。
 */
export function outSignature(dir) {
  if (!existsSync(dir)) return null
  const h = createHash('sha256')
  for (const rel of filesIn(dir)) {
    const abs = join(dir, rel)
    h.update(rel)
    h.update(String(statSync(abs).size))
    h.update(createHash('sha256').update(readFileSync(abs)).digest())
  }
  return h.digest('hex').slice(0, 16)
}
