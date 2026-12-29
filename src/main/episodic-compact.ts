// ─────────────────────────────────────────────────────────────────────────────
// 压实历史索引 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// `pruneIndex()` 删掉的行不会让文件变小:SQLite 只是把腾出来的页挂进 freelist 留着复用。
// 要真的还给磁盘得 `VACUUM`,而 2026-10-13 在真库(789MB)上实测,那一下要 **16.6~22.5 秒**,
// 而且是一条不可中断的原子调用 —— 在主进程里跑就是界面冻二十秒,正是这两天刚修掉的那个病。
//
// 所以这里走子进程:
//   ① 子进程 `VACUUM INTO <临时文件>` —— 只**读**源库,一路不碰它;
//   ② 子进程自己 `PRAGMA quick_check` 验一遍产物,不 ok 就非零退出;
//   ③ 父进程这才松句柄、换文件名、重新打开。主进程只在第 ③ 步停一下(毫秒级)。
//
// 失败是安全的:第 ③ 步之前源库一个字节都没动过,子进程怎么挂都只是「这次没压成」。
//
// ⚠️ 需要和索引库等大的临时磁盘空间(789MB 的库就要再来 789MB)。空间不够的表现是子进程
//    报错退出、源库完好 —— 这一条如实转述给用户,别吞成"压实失败"。

import { execFile } from 'node:child_process'
import { existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './store-file'
import { acquireIndexLock, closeIndex, indexDbPath, indexState, releaseIndexLock } from './episodic'
import type { EpisodicCompactResult } from '../shared/api/memory'

/**
 * 子进程脚本本体。**唯一的一份** —— 单测把这个字符串写出去用真 node 跑,
 * 所以不存在「测的是另一份拷贝」那种分歧(同 git-seq-editor.ts 的做法)。
 *
 * `argv[2]` = 源库,`argv[3]` = 产物。
 *
 * 两个细节都是先验过才这么写的:
 *  · 源库用 `readOnly: true` 打开 —— `VACUUM INTO` 本来就只读源,只读打开还顺带保证了
 *    我们不会在源库旁边留下回滚日志;
 *  · 目标路径走**参数绑定**(`VACUUM INTO ?`)而不是拼进 SQL 字面量 —— 路径里的单引号
 *    不需要我们自己去转义。
 */
export const COMPACT_SCRIPT = `
const { DatabaseSync } = require('node:sqlite')
const src = process.argv[2]
const dst = process.argv[3]
const a = new DatabaseSync(src, { readOnly: true })
a.prepare('VACUUM INTO ?').run(dst)
a.close()
// 自己验一遍再说成功:换名那一步是不可逆的,拿一个坏文件去换掉好库是这条路上唯一
// 真正危险的结局。
const b = new DatabaseSync(dst, { readOnly: true })
const q = b.prepare('PRAGMA quick_check').get()
const verdict = q && Object.values(q)[0]
const n = b.prepare('SELECT count(*) AS n FROM docs').get()
b.close()
if (verdict !== 'ok') {
  process.stderr.write('quick_check: ' + String(verdict))
  process.exit(2)
}
process.stdout.write(JSON.stringify({ docs: (n && n.n) || 0 }))
`

/** 子进程最多跑多久。真库 22 秒,给到十分钟是留给更大的库和更慢的盘,不是预期值。 */
const COMPACT_TIMEOUT_MS = 10 * 60_000

function sizeOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/**
 * 压实一次。十几秒级的重活,只在用户明确点「压实」的时候跑 —— 不挂在任何定时任务上。
 *
 * 返回 `ok:false` 时源库**保持原样**,可以直接重试。
 */
export async function compactIndex(): Promise<EpisodicCompactResult> {
  const src = indexDbPath()
  const before = sizeOf(src)
  if (before === 0) {
    return { ok: false, beforeBytes: 0, afterBytes: 0, ms: 0, detail: '还没有索引文件,没什么可压实的。' }
  }
  // 索引跳和清理跳都用这把锁。压实期间放它们进来的话,它们会往一个马上要被换掉的文件里
  // 写 —— 那些写入在换名的瞬间无声无息地消失,而且外面看起来一切正常。
  if (!acquireIndexLock()) {
    return { ok: false, beforeBytes: before, afterBytes: before, ms: 0, detail: '索引正在更新,等这一跳跑完再压实。' }
  }
  const started = Date.now()
  const dst = `${src}.compacting`
  const script = join(dirname(src), 'selena-episodic-compact.cjs')
  try {
    // 上一次压实被硬杀留下的残骸。留着的话 VACUUM INTO 会因为"目标已存在"直接报错。
    rmSync(dst, { force: true })
    if (!writeFileAtomic(script, COMPACT_SCRIPT)) {
      return { ok: false, beforeBytes: before, afterBytes: before, ms: 0, detail: '写不出压实脚本(磁盘满?)。' }
    }
    await new Promise<void>((resolve, reject) => {
      execFile(
        process.execPath,
        [script, src, dst],
        // ELECTRON_RUN_AS_NODE 让 Selena 自己这颗二进制当 node 用 —— 机器上不需要装 node,
        // 脚本也不用打进 asar(同 git-seq-editor.ts)。
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: COMPACT_TIMEOUT_MS, maxBuffer: 1 << 20 },
        (err, _stdout, stderr) => {
          if (err) reject(new Error(String(stderr || err.message).trim() || '子进程没说原因'))
          else resolve()
        }
      )
    })
    const after = sizeOf(dst)
    if (after === 0) throw new Error('压实产物是空的')

    // ── 不可逆的那一步从这里开始 ──
    closeIndex()
    renameSync(dst, src)
    // 陈年回滚日志一起清掉:它只可能来自上一次崩溃,内容对应的是**已经被换掉**的那个文件。
    // (2026-10-13 真造了一个热日志量过:SQLite 自己也认得出日志和库对不上,不会往新库上
    //  回滚 —— 所以这行是第二道保险,不是唯一那道。留着是因为它零成本,而一旦哪天真被回滚,
    //  坏掉的是用户攒了几个月的索引。)
    for (const leftover of [`${src}-journal`, `${src}-wal`, `${src}-shm`]) rmSync(leftover, { force: true })
    const st = await indexState() // 顺手把库重新打开;打不开的话这里的 available=false 就是证据
    if (!st.available) {
      return {
        ok: false,
        beforeBytes: before,
        afterBytes: after,
        ms: Date.now() - started,
        detail: `压实完成了,但新文件打不开:${st.detail ?? '未知原因'}`
      }
    }
    return { ok: true, beforeBytes: before, afterBytes: after, ms: Date.now() - started }
  } catch (e) {
    rmSync(dst, { force: true })
    return {
      ok: false,
      beforeBytes: before,
      afterBytes: sizeOf(src),
      ms: Date.now() - started,
      detail: e instanceof Error ? e.message : String(e)
    }
  } finally {
    if (existsSync(script)) rmSync(script, { force: true })
    releaseIndexLock()
  }
}
