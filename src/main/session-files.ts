// 「这段会话里她碰过哪些文件」—— 手机端打开文件的**唯一授权依据**。
//
// 为什么授权不按项目根来(那是最顺手的写法,fs-ipc 全篇都是那么做的):
// `REMOTE_OPS` 进表的三条门槛里,第①条是**不读进程级的「当前项目」**,第③条是**入参形状窄到
// 只够办这一件事**(见 shared/remote.ts)。按项目根授权要么得读当前项目(违反①),要么得让
// 手机传 projectId + 相对路径 —— 那等于把整个工作区的读权限开给网络那头(违反②的精神:
// 远程不该比本地有更大的面)。
//
// 这里换一个模型:**授权集合 = 事件流里出现过的那些绝对路径**,逐字匹配。于是
//
//   · 手机能打开的,恰好就是它屏幕上画得出来的那些文件行 —— 这条不变式是这个功能的全部;
//   · 手机构造不出任何新路径:集合里的字符串是主进程自己产生的(从 SDK 事件里摘的),
//     网络那头只能挑一条已经在里面的,`../` 拼不出东西来,也就不需要再写一道遍历检查;
//   · 软链绕过在结构上不成立 —— 不做前缀比对就没有"前缀之内"可绕。她 Read 过哪个文件,
//     那个文件就是能看的那个。
//
// ⚠️ **预览的子资源不走这里**(`./x.css` 从没在事件里出现过)。那条路授权的是一个**根目录**,
// 判定在 html-preview.ts 的 `resolvePreviewRequest`(realpath + 前缀),两套授权刻意分开:
// 一套管"哪个文件能读",一套管"哪个目录能当预览的源"。
//
// ⚠️ **2026-09:多出了第二条能往这个集合里写的路**(`phone-ops.ts` 的 `mention.resolve`)。
// 上面那条不变式因此要改一个字:「恰好是它屏幕上画得出来的」→「恰好是它屏幕上画得出来的,
// 或者它按项目根现查、确认真实存在的」。这是用户拍板的取舍(已配对设备本来就信任,不必再
// 靠"这段会话碰没碰过"多加一道限制),写在 `shared/remote.ts` 的 `'mention.resolve'` 条目上,
// 别在这儿重新论证。`noteSessionFile` 本身**没有变**——写入口多了一个,判定逻辑还是那一句
// `seen.has(normalize(p))`。

import { isAbsolute, normalize } from 'path'

/**
 * 上限。一段长会话能碰上千个文件,而这个集合是**进程级、不落盘**的 —— 留着不清是纯泄漏。
 * 超了就丢最老的:手机上要看的永远是刚刚那几条,而"很久以前那个文件打不开了"的代价,
 * 比让一个后台进程的 Set 无限涨小得多。
 */
const MAX_FILES = 2000

/** 插入序 = 迭代序(JS Set 的保证),所以"丢最老的"就是丢第一个。 */
const seen = new Set<string>()

/**
 * 登记一条她碰过的路径。**只收绝对路径** —— SDK 给的 `filePath` 一向是绝对的,
 * 收到相对路径说明来源不是我们以为的那个,那时候"猜一个根拼上去"是最坏的做法
 * (拼错了会静默指向另一个项目的同名文件)。
 */
export function noteSessionFile(p: unknown): void {
  if (typeof p !== 'string' || !p || !isAbsolute(p)) return
  // normalize 而不是 realpath:登记这一刻文件**可能还不存在**(Write 的 start 事件先于落盘),
  // realpath 会直接抛。存字符串、查的时候再落到真实文件上。
  const abs = normalize(p)
  // 已经在里面就重新插一次(delete + add),让它回到队尾 —— 反复编辑的那个文件不该被挤掉。
  seen.delete(abs)
  seen.add(abs)
  if (seen.size > MAX_FILES) {
    const oldest = seen.values().next()
    if (!oldest.done) seen.delete(oldest.value)
  }
}

/**
 * 从一条 `agent:event` 里摘路径。两个字段都要收:
 *  · `change.filePath` —— Edit/Write/MultiEdit(「她正在编辑」那条)
 *  · `fileRef.filePath` —— Read(手机端此刻还没画这一行,但授权层先认,免得以后加 UI 时
 *    忘了这儿,表现成"看得见却点不开")
 */
export function noteSessionFilesFromEvent(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return
  const ev = payload as Record<string, unknown>
  if (ev['kind'] !== 'tool') return
  const change = ev['change'] as Record<string, unknown> | undefined
  if (change) noteSessionFile(change['filePath'])
  const ref = ev['fileRef'] as Record<string, unknown> | undefined
  if (ref) noteSessionFile(ref['filePath'])
}

/**
 * 从一份**冷底稿**(`Line[]`)里摘路径 —— 打开历史会话那条路。
 *
 * 没有它的话,手机上翻一段昨天的对话,那些文件行全都点不开:事件环只有这次启动之后的
 * 尾巴,而历史是从磁盘解析出来的,一条广播都没走过。入参用最松的形状(`unknown`),
 * 免得为了一个类型把 shared/chat-lines 拉进这个模块的依赖里。
 */
export function noteSessionFilesFromLines(lines: unknown): void {
  if (!Array.isArray(lines)) return
  for (const l of lines) {
    const files = (l as { tool?: { files?: unknown } } | null)?.tool?.files
    if (!Array.isArray(files)) continue
    for (const f of files) noteSessionFile((f as { path?: unknown } | null)?.path)
  }
}

/**
 * 这个路径她碰过吗。**逐字相等,不做任何前缀/包含判断** —— 见文件头。
 *
 * ⚠️ 别把它改成 `startsWith` 之类的"宽松一点"。这个集合里有绝对路径,一旦允许前缀匹配,
 * `/a/b.ts` 就会给 `/a/b.ts.bak`、乃至 `/a/b` 目录下的一切开门。
 */
export function isSessionFile(p: unknown): boolean {
  if (typeof p !== 'string' || !p || !isAbsolute(p)) return false
  return seen.has(normalize(p))
}

/** 测试用 —— 生产里这是进程级单例。 */
export function __resetSessionFilesForTest(): void {
  seen.clear()
}

/** 测试/排查用:此刻登记了多少条。 */
export function sessionFileCount(): number {
  return seen.size
}
