// **草稿纸** —— emacs 的 `*scratch*`,以及「我想留一下」时的 `open-junk-file`。
//
// 两档,搬的就是他 .spacemacs 里那两档:
//   ① `*scratch*` —— 纯草稿纸,**零摩擦零承诺**:不问文件名、不问存哪、不留痕。
//      他的配置写着 `dotspacemacs-scratch-buffer-persistent nil`(明确关了持久化)、
//      `dotspacemacs-initial-scratch-message nil`(不要欢迎语)。
//   ② `open-junk-file` —— 一记键把它落成一个带时间戳的真文件,从此归编辑器管。
//
// **默认不承诺、想留时有一记键升级** —— 这才是 scratch 的设计意图,不是"一个自动保存的记事本"。
//
// ── 「不落盘」与「崩溃恢复」不矛盾,别把它俩合并 ────────────────────────────
// 正文活在**内存**里。另外去抖写一份 `scratch-recovery.txt`,退出前再写一次。
//
// 那份 recovery **不是文档,是崩溃保险**:界面上不出现、用户永远不用管理它、不进任何列表、
// **正常退出后清空**。这正是 emacs `auto-save` 与真文件的区别。
// ⚠️ 下一个人很容易把它"顺手做成持久化" —— 那就把「零承诺的草稿纸」变成了「一份要管理的
// 文件」,和这功能的意图正好相反。要长期留的东西走 ② 那条路。

import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic } from './store-file'

/** 正文。**全局唯一一份**,不按项目分格 —— 照 emacs:「随手一张纸」不该让人先想自己在哪。 */
let text = ''
/** 启动时从 recovery 捡回来的那份(非空 = 上次没退干净)。只报一次,读过就清。 */
let recovered: string | null = null

const recoveryPath = (): string => join(app.getPath('userData'), 'scratch-recovery.txt')

/**
 * 去抖 5s 的落盘。
 *
 * ⚠️ **刻意不用 store-file 的 `createWriter`**,尽管本仓所有 sidecar 都走它:
 * 那个写手最后一定会调 `writeJsonAtomic`(把值 JSON.stringify 一遍),于是多行草稿在盘上
 * 会变成 `"第一行\n第二行"` 那种一坨转义。而这个文件**唯一会被人打开的时刻**,正是
 * 「应用崩了、想把没存的东西捞出来」那一刻 —— 那时它必须是能直接读的纯文本。
 *
 * 代价是它不进 `flushAllStores()` 的注册表,所以退出时要**自己刷**(见 onQuitScratch,
 * 挂在 before-quit 上)。这是个具名的取舍,不是漏了。
 *
 * 5s 比别的写手(250ms)慢得多也是故意的:草稿纸是一边想一边打字的地方,250ms 去抖等于
 * 每停顿一下就写一次盘,而它的价值只在"崩了别全丢",不在"每一秒都不丢"。
 */
const DEBOUNCE_MS = 5000
let timer: ReturnType<typeof setTimeout> | null = null

function writeNow(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  if (!text.trim()) {
    clearRecovery()
    return
  }
  writeFileAtomic(recoveryPath(), text)
}

function schedule(): void {
  if (timer) return // 已经排上了,合并
  timer = setTimeout(() => {
    timer = null
    writeNow()
  }, DEBOUNCE_MS)
}

/** 启动时读一次 recovery。**非空 = 上次没退干净**,内容捡回来给用户,并原地清掉那个文件。 */
export function initScratch(): void {
  try {
    const raw = readFileSync(recoveryPath(), 'utf8')
    if (raw.trim()) {
      text = raw
      recovered = raw
    }
  } catch {
    /* 没有那个文件 = 上次正常退出,这是**最常见**的情况,不是错误 */
  }
  // 捡完就删:留着的话下次启动会再"恢复"一遍同样的内容,而那时用户早就处理过了。
  clearRecovery()
}

function clearRecovery(): void {
  try {
    rmSync(recoveryPath(), { force: true })
  } catch {
    /* 删不掉不致命:下次启动顶多多恢复一次 */
  }
}

export function getScratch(): { text: string; recovered: boolean } {
  const wasRecovered = recovered !== null
  recovered = null // 只报一次 —— 提示语不该每次打开面板都跳出来
  return { text, recovered: wasRecovered }
}

export function setScratch(next: string): void {
  text = typeof next === 'string' ? next : ''
  // 空了就把 recovery 一起清掉:留着一份"上次崩溃前的内容"而当前是空的,下次启动会把
  // 已经被用户清掉的东西又端回来(writeNow 里也有同一道,这里是为了**立刻**生效)。
  if (!text.trim()) clearRecovery()
  schedule()
}

/**
 * 正常退出。**清掉 recovery** —— 它是崩溃保险,正常退出就不该留下任何痕迹
 * (留着的话下次启动会弹一句"上次没退干净",而其实退干净了)。
 *
 * ⚠️ 这里**不是 flush 而是删**,和别的 sidecar 正好相反 —— 别照着 flushAllStores 的
 * 直觉改成"退出前再写一次",那会让恢复提示每次启动都出现。
 */
export function onQuitScratch(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  clearRecovery()
}

/** junk 文件落在哪。`~/Documents/selena-junk/` —— 用户**找得到**的地方(userData 里他找不到)。 */
const junkDir = (): string => join(homedir(), 'Documents', 'selena-junk')

/**
 * 把草稿存成一个带时间戳的文件(`open-junk-file`),并**清空草稿纸** ——
 * 「这张纸我要留着」的意思就是它不再是草稿了。
 *
 * 时间戳带秒:同一分钟里存两次是很正常的事(改一版再存一版)。
 *
 * 失败要**说清楚**(返回 error),不能静默 —— 用户按了这一记就是不想丢东西,
 * 而"存了但其实没存"是最坏的那种失效。
 */
export function saveScratchAsJunk(now: number): { ok: true; path: string } | { ok: false; error: string } {
  const body = text
  if (!body.trim()) return { ok: false, error: '草稿是空的,没有可存的东西' }
  const d = new Date(now)
  const p = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  // 同一秒里存第二次(存完撤回来接着又存)不能盖掉前一份。
  let full = join(junkDir(), `${stamp}.md`)
  for (let n = 2; existsSync(full); n++) full = join(junkDir(), `${stamp}-${n}.md`)
  try {
    mkdirSync(junkDir(), { recursive: true })
  } catch (err) {
    return {
      ok: false,
      error: `建不了目录 ${junkDir()}:${err instanceof Error ? err.message : String(err)}`
    }
  }
  // 走 writeFileAtomic,不用裸 writeFileSync —— 本仓有一条 eslint 规矩挡着它
  // (裸写会先截断,进程中途死掉就是一份半截文件,见 设计文档 P0-2)。
  // 我一开始想"新建文件不需要原子性"就绕开它,那个理由站不住:这条会真的把用户的东西
  // 写进家目录,而它**唯一的职责就是别丢**。
  if (!writeFileAtomic(full, body)) {
    return { ok: false, error: `写不进 ${full}` }
  }
  text = ''
  clearRecovery()
  return { ok: true, path: full }
}
