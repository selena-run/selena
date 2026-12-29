// ─────────────────────────────────────────────────────────────────────────────
// 执行节点侧的技能内容缓存 —— **按内容寻址、进程生命期**。NODE ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是 B(跨会话缓存)的落点。A 把技能文件的内容从 `create` 里拆了出来走 `skills-blobs` 帧,
// B 让同一条连接上的第二段会话**一个字节都不用再传**:
//
//   第 1 段会话:mac 发 N 帧 blob(archify ≈ 9.24 MiB base64)+ 1 帧 create(清单,几十 KB)
//   第 2 段起  :只有那 1 帧 create —— 缓存里已经有全部内容了
//
// ── 为什么是「进程生命期」而不是「会话生命期」或「常驻盘」 ────────────────────────
// 设计文档 §6 第 4 条拍板过「技能文件不落 VM 的常驻盘」。这里**没有推翻它**:
// 缓存根是 `mkdtemp` 出来的临时目录,节点进程退出就随 `/tmp` 一起没了,和原先"每段会话一个
// 临时目录"的区别只是生命期从一段会话放宽到一个进程。之所以正好是"一个进程"而不是别的刻度,
// 是因为**控制面的记账依赖它**:remote-client 按 ws 连接记「这条连接上已经送过哪些 sha」,
// 而 ws 连接是这个节点进程服务的 —— 进程死了连接必断、记账清零。两边的生命期天然对齐,
// 不需要任何握手或版本号来同步。
//
// ── 缺块怎么办 ────────────────────────────────────────────────────────────────
// 上面那条对齐是**通常**成立,不是铁的:/tmp 被系统清理、磁盘写满、LRU 淘汰都能让缓存少几块。
// 2026-09-04 实测到过一次最狠的版本:`e2e/cleanup.mjs` 的 `sweepStale()` 把整个缓存目录删了
// (它按名字把 tmpdir 顶层的 `selena-*` 当测试残留,而这个缓存"建完就不再写",十分钟后必被
// 判陈旧)。记账还在、内容没了,于是**每一段**后续会话的技能都整份挂不上,而且是静默的。
// 落点因此挪进 `tmpdir()/selena-runtime/`,见 runtime-tmp.ts —— 那是结构性的挡法,不是黑名单。
// 所以装配那一侧(headless-query-driver 的 materializeSkillPlugins)发现缺块时**不凑合**:
// 那一份 plugin 整个不挂,并回一条 `skills-missing` 让控制面划掉记账、下一段会话自动补送。
// 「装了个缺文件的技能」正是这轮要修掉的病,不能在这一层把它重新引进来。
//
// ── 入站不可信 ────────────────────────────────────────────────────────────────
// `sha` 是 wire 上带过来的字符串。`put()` **自己重算一遍** sha256 再决定文件名 —— 缓存因此
// 是自校验的:任何一块的内容和它的地址对不上就直接丢,不可能在缓存里放一块"名字是 A、内容
// 是 B"的东西。这条不是防谁,是让"内容寻址"这四个字真的成立。

import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { mkRuntimeTemp } from './runtime-tmp'

/** 缓存总量上限。超了按最近使用时间从旧到新删,直到降到上限之下。 */
const CACHE_MAX_BYTES = 256 * 1024 * 1024

/** 小写 hex 的 sha256 —— 它要当文件名,所以**必须**先过这一关(路径穿越闸)。 */
function isSha(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
}

let root: string | null = null

/**
 * 缓存根(第一次用时才建)。建不出来返回 `null` —— 调用方一律退化成"缓存里什么都没有",
 * 于是技能不挂 + 报缺块,**不抛**:装不了技能不该让整段会话起不来。
 */
function cacheRoot(): string | null {
  if (root && existsSync(root)) return root
  try {
    // ⚠️ 落点在 `tmpdir()/selena-runtime/` 下,**不能**放 tmpdir 顶层:顶层带 `selena-` 的目录
    //    会被 e2e/cleanup.mjs 的 sweepStale 当成测试残留删掉,而这个缓存"建完就不再写",
    //    十分钟后必然被判陈旧 —— 缓存被删而控制面记账还在,技能就静默消失了(见 runtime-tmp.ts)。
    root = mkRuntimeTemp('blobs-')
    return root
  } catch (err) {
    console.warn('[harness-node] 技能内容缓存目录建不出来,这台节点上的技能都不会挂:', err)
    root = null
    return null
  }
}

function blobPath(sha: string): string | null {
  const dir = cacheRoot()
  return dir ? join(dir, sha) : null
}

/**
 * 收一块内容。`sha` 与 base64 都是 wire 入站,一律不信:解 base64 → 重算 sha256 → 对不上就丢。
 * 返回是不是真的进了缓存(false = 这一块作废,调用方不必重试,装配时会按缺块报出去)。
 */
export function putSkillBlob(sha: unknown, b64: unknown): boolean {
  if (!isSha(sha) || typeof b64 !== 'string' || !b64) return false
  let data: Buffer
  try {
    data = Buffer.from(b64, 'base64')
  } catch {
    return false
  }
  // ⚠️ `Buffer.from(x,'base64')` 对非法字符是**跳过**而不是抛 —— 所以这一步不是"多余的
  //    保险",它是唯一挡得住"内容被中间截断/污染"的判据。
  if (createHash('sha256').update(data).digest('hex') !== sha) {
    console.warn('[harness-node] 收到一块技能内容,sha 对不上,已丢弃。')
    return false
  }
  const path = blobPath(sha)
  if (!path) return false
  try {
    // 已经有了就只更新使用时间(LRU),不重写 —— 内容寻址下同名必同容。
    if (existsSync(path)) {
      touch(path)
      return true
    }
    mkdirSync(cacheRoot() as string, { recursive: true })
    // 裸 writeFileSync:目标是**内容寻址**的新文件,从不预先存在(上面刚判过),没有"旧内容
    // 被截断"这回事;整个缓存根在进程退出时随 /tmp 消失,也没有"半截文件活到下一次被读"。
    // 真要担心半截,校验的位置也不在写这一侧 —— 读那一侧本来就该按 sha 复核(见 readSkillBlob)。
    // eslint-disable-next-line no-restricted-syntax
    writeFileSync(path, data)
    evictIfNeeded()
    return true
  } catch (err) {
    console.warn('[harness-node] 技能内容写不进缓存:', err)
    return false
  }
}

function touch(path: string): void {
  try {
    const now = new Date()
    utimesSync(path, now, now)
  } catch {
    /* 更新使用时间失败只影响淘汰顺序,不影响正确性 */
  }
}

/** 这一块在不在缓存里。 */
export function hasSkillBlob(sha: unknown): boolean {
  const path = isSha(sha) ? blobPath(sha) : null
  return !!path && existsSync(path)
}

/**
 * 读一块。读不到 / 内容和 sha 对不上(缓存被外面动过、写到一半掉电)→ `null`,并把那一块删掉
 * ——**宁可报缺块让控制面补送,也不把一块坏内容装进技能目录**。
 */
export function readSkillBlob(sha: unknown): Buffer | null {
  const path = isSha(sha) ? blobPath(sha) : null
  if (!path) return null
  let data: Buffer
  try {
    data = readFileSync(path)
  } catch {
    return null
  }
  if (createHash('sha256').update(data).digest('hex') !== sha) {
    console.warn('[harness-node] 缓存里这一块内容和它的 sha 对不上,已删除:', sha)
    try {
      rmSync(path, { force: true })
    } catch {
      /* 删不掉下次还会再判一次,不影响这次的结论 */
    }
    return null
  }
  touch(path)
  return data
}

/** 超上限就按 mtime 从旧到新删。永不抛。 */
function evictIfNeeded(): void {
  const dir = cacheRoot()
  if (!dir) return
  try {
    const files = readdirSync(dir).map((name) => {
      const st = statSync(join(dir, name))
      return { path: join(dir, name), size: st.size, used: st.mtimeMs }
    })
    let total = files.reduce((n, f) => n + f.size, 0)
    if (total <= CACHE_MAX_BYTES) return
    files.sort((a, b) => a.used - b.used)
    for (const f of files) {
      if (total <= CACHE_MAX_BYTES) break
      try {
        rmSync(f.path, { force: true })
        total -= f.size
      } catch {
        /* 删不掉这一个就跳过,继续删下一个 */
      }
    }
    console.warn(`[harness-node] 技能内容缓存超过 ${CACHE_MAX_BYTES} 字节,已按最近使用时间淘汰到 ${total} 字节。`)
  } catch {
    /* 统计不出来就不淘汰:缓存涨大是性能问题,删错东西是正确性问题 */
  }
}

/** 整个缓存清掉(节点进程退出时;单测每例之间也用它)。 */
export function clearSkillBlobCache(): void {
  if (!root) return
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* 清不掉就留给 /tmp */
  }
  root = null
}
