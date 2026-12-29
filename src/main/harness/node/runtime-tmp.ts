// ─────────────────────────────────────────────────────────────────────────────
// 执行节点的**运行态**临时目录落点 —— 全部收在 `tmpdir()/selena-runtime/` 下。NODE ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// ── 为什么不直接 `mkdtempSync(join(tmpdir(), 'selena-xxx-'))` ──────────────────
// `e2e/cleanup.mjs` 的 `sweepStale()` 会 `readdirSync(tmpdir())`,把**顶层**任何匹配
// `/selena-[a-z0-9]+-/i` 的目录当成测试残留删掉。它那条判据原本立在一句"已核实"的前提上 ——
// 「生产代码从不 mkdtemp」(cleanup.mjs 里原话)。技能内容缓存(skill-blob-cache.ts)和技能
// 装配根(headless-query-driver.ts)落地之后这句话就是假的了:执行节点跟 e2e 跑在同一台机器
// 上,`selena-skill-blobs-XXXX` / `selena-skills-XXXX` 两个名字都命中那条正则。
//
// 后果不是"少清一个目录",是**技能会静默消失**。sweep 的 `freshMs = 10min` 那道闸判的是目录
// mtime,而这两个目录**建完就不再写**:blob 缓存只在收 `skills-blobs` 帧时写,装配根只在会话
// 开头写一次。十分钟后它们就算"陈旧",于是:
//   · 缓存被删,而控制面「这条连接上已经送过这些 sha」的记账还在(节点进程没退出、ws 没断)
//     ⇒ 下一段会话按缺块处理 ⇒ 整份 plugin 不挂,用户看到的就是"技能装了却不存在";
//   · 装配根被删 ⇒ 把**正在跑**的会话的技能目录从 SDK 脚下抽走。
// 这也把 skill-blob-cache.ts 文件头那句「缓存生命期 = 节点进程生命期,两边天然对齐」变成了
// 不成立 —— 对齐的前提是只有进程退出才会让缓存消失。
//
// ── 为什么是这种修法 ─────────────────────────────────────────────────────────
// 换成在 cleanup.mjs 里加一条前缀黑名单(「除了 selena-skills- 和 selena-skill-blobs-」)是
// 治标:下一个运行态 `mkdtemp` 照样会中招,而它中招的样子恰恰是"静默"的。这里选**结构性**的
// 那种 —— 所有运行态目录收进一个固定名目录,`sweepStale` 只扫 tmpdir 顶层,而 `selena-runtime`
// **不匹配** `selena-[a-z0-9]+-`(它后面没有第二个 `-`)。于是新增运行态临时目录时不必再来
// 任何地方登记名字,判据本身就挡住了。
//
// ⚠️ 所以 `RUNTIME_TMP_DIR` 这个名字里**不能再出现第二个 `-`**,否则它自己就落回 sweep 的
//    射程里。e2e/cleanup-check.mjs 有一条断言钉着这件事。

import { mkdirSync, mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

/** 运行态临时目录的固定名。见文件头那条 ⚠️:里面不能有第二个 `-`。 */
export const RUNTIME_TMP_DIR = 'selena-runtime'

/**
 * 在运行态根下开一个临时目录。`prefix` 是根**里面**的前缀(如 `blobs-`),不必再带 `selena-`。
 *
 * 建不出来就**抛**,和 `mkdtempSync` 原来的行为一致 —— 两个调用方本来就各自 try/catch 并
 * 退化成"没有缓存"/"这段会话不带技能",这一层不替它们吞异常。
 */
export function mkRuntimeTemp(prefix: string): string {
  const root = join(tmpdir(), RUNTIME_TMP_DIR)
  // mkdtemp 不会替我们建父目录,所以这一句是必须的(recursive:true 让并发的两个节点进程互不干扰)。
  mkdirSync(root, { recursive: true })
  return mkdtempSync(join(root, prefix))
}
