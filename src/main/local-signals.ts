// ─────────────────────────────────────────────────────────────────────────────
// 本地放着没管的活 —— 扫每个项目的 git 状态。MAIN PROCESS ONLY(I/O 层)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 两个信号,都是**现在任何地方都看不见**的(要逐个项目打开 Git 面板才知道):
//   ① 未提交的改动放了很久 —— 改了一半没提交,过几天回来已经想不起当时在干什么;
//   ② 提交了但一直没推 —— 别人看不到,而且这台机器挂了就没了。
//
// ⚠️ **`dev server 还开着` 刻意不做**:项目标签上本来就有一颗常驻的绿点在显示它
// (`projectSignals.dev`),再加一条可以点「知道了」的提醒是重复 —— "当前正开着"这种**状态**
// 用常驻指示比用提醒合适;提醒该留给"你不知道、而且它不会自己出现在眼前"的事。
//
// ⚠️ **两个"多久"都从 git / 文件系统直接读,不自己记账**:
//   · 未提交:取所有改动路径里**最早**的那个 mtime —— 你还在改的那些 mtime 是新的,自然不算
//     "放着没管"(这正是我们想要的语义);
//   · 未推:取 `@{upstream}..HEAD` 里**最早**那个提交的时间。
// 自己记"第一次看见是什么时候"会多一份要落盘、要清理、还会在重启后失真的状态,而这两个数
// 本来就在盘上。
//
// 成本:这一层由一个**半小时一跳**的 job 驱动,不是 30s 的 attention tick —— 4 个常驻项目
// 一跳就要 spawn 十几个 git(设计文档 记过 isRepo 因此加了 5s memo)。"放了很久"这件事
// 不需要分钟级精度。

import { execFile } from 'child_process'
import { statSync } from 'fs'
import { join } from 'path'
import { GIT_SAFE_CONFIG } from './git-safe-config'
import { listProjects } from './projects'
import type { LocalProjectState } from './attention-plan'

/**
 * 你**在应用里**刚做过一次会改变这两个信号的 git 写操作(提交 / 推送 / 丢弃 / stash)。
 *
 * 半小时那个节拍对"放了很久"是够的,但对"我刚提交完"就不够了 —— 那条提醒会继续挂最多半小时,
 * 而这正是"办完了还催我"里最刺眼的一种:改动是**在这个应用里**做的,它自己明明知道。
 *
 * 发布在这一层(而不是让 git-ipc 直接去调 butler-attention)的理由同 tasks.ts 那条:低层发布、
 * 上层订阅,方向单向。git-ipc 本来就不该认识秘书那一层。
 */
type LocalWorkListener = () => void
const localWorkListeners = new Set<LocalWorkListener>()

export function onLocalWorkChanged(fn: LocalWorkListener): () => void {
  localWorkListeners.add(fn)
  return () => {
    localWorkListeners.delete(fn)
  }
}

/** git 面板刚写完一次(只在**成功**之后调 —— 失败什么都没变,重扫是白 spawn 一堆 git)。 */
export function noteLocalWorkChanged(): void {
  for (const fn of localWorkListeners) {
    try {
      fn()
    } catch {
      /* 旁观者坏掉不该让 git 面板的写操作跟着失败 */
    }
  }
}

/** 单条 git 的墙钟上限。全是本地读操作,慢的话多半是仓库特别大。 */
const GIT_TIMEOUT_MS = 8_000
/** 一次扫几个项目(并发)。别一口气 spawn 十几个 git。 */
const CONCURRENCY = 3

function git(args: string[], cwd: string): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile('git', [...GIT_SAFE_CONFIG, ...args], { cwd, maxBuffer: 4 * 1024 * 1024, timeout: GIT_TIMEOUT_MS }, (err, stdout) => {
      resolve({ ok: !err, stdout: stdout ?? '' })
    })
  })
}

/**
 * `git status --porcelain=v1 -z` 里的路径 → 最早的那个 mtime(毫秒)。
 *
 * ⚠️ rename 的条目是「新\0旧」两个 token,所以按 `-z` 切完之后**不能**假定"一条记录一个路径"。
 * 这里只要"有哪些路径动过",所以两边都看一眼即可(取不到的跳过 —— 删掉的文件没有 mtime)。
 */
function oldestMtime(dir: string, porcelainZ: string): number | undefined {
  let oldest: number | undefined
  for (const entry of porcelainZ.split('\0')) {
    if (!entry) continue
    // 记录形如 `XY path`;非记录 token(rename 的旧路径)没有那三个前缀字符,直接当路径用。
    const path = entry.length > 3 && entry[2] === ' ' ? entry.slice(3) : entry
    if (!path) continue
    try {
      const t = statSync(join(dir, path)).mtimeMs
      if (oldest === undefined || t < oldest) oldest = t
    } catch {
      // 删掉的文件 / 读不到的路径:跳过。**不要**因此把整个项目算成"没有改动" ——
      // 那会把"全删了没提交"这种最该提醒的情形静默吞掉。
    }
  }
  return oldest
}

/** 扫一个项目。不是 git 仓库就返回 null(managed 项目通常不是)。 */
async function scanOne(projectId: string, name: string, dir: string): Promise<LocalProjectState | null> {
  const repo = await git(['rev-parse', '--is-inside-work-tree'], dir)
  if (!repo.ok || repo.stdout.trim() !== 'true') return null
  const [st, unpushed] = await Promise.all([
    git(['status', '--porcelain=v1', '-z'], dir),
    // `@{upstream}..HEAD` 的提交时间,最新在前 —— 没有 upstream 时这条失败(那就没有"未推"这回事:
    // 一个还没有上游的分支谈不上"忘了推",它连推到哪儿都还没定)。
    git(['log', '@{upstream}..HEAD', '--format=%ct'], dir)
  ])
  const entries = st.ok ? st.stdout.split('\0').filter(Boolean) : []
  // ⚠️ 条数按**记录**数算(前缀 `XY ` 的那些),不是按 token 数 —— rename 会多出一个旧路径 token。
  const dirty = entries.filter((e) => e.length > 3 && e[2] === ' ').length
  const stamps = unpushed.ok
    ? unpushed.stdout
        .split('\n')
        .map((l) => Number(l.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
    : []
  const out: LocalProjectState = { projectId, name, dirty, unpushed: stamps.length }
  if (dirty > 0) {
    const m = oldestMtime(dir, st.stdout)
    if (m !== undefined) out.oldestDirtyAt = m
  }
  if (stamps.length > 0) out.oldestUnpushedAt = Math.min(...stamps) * 1000
  return out
}

/**
 * 扫所有**注册过**的项目。
 *
 * 用注册表而不是"打开着的标签":你把一个项目的标签关了,活还在那儿放着 —— 那恰恰是最该提醒的
 * 情形(关闭标签不删项目,见 projects.ts 的「关闭 ≠ 移出」)。
 */
export async function scanLocalProjects(): Promise<LocalProjectState[]> {
  const projects = listProjects().projects
  const out: LocalProjectState[] = []
  for (let i = 0; i < projects.length; i += CONCURRENCY) {
    const batch = projects.slice(i, i + CONCURRENCY)
    const res = await Promise.all(batch.map((p) => scanOne(p.id, p.name, p.dir)))
    for (const r of res) if (r) out.push(r)
  }
  return out
}
