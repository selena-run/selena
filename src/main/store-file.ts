// ─────────────────────────────────────────────────────────────────────────────
// sidecar 落盘的共用底座 —— MAIN PROCESS ONLY.(设计文档 P0-2 / P1-1)
// ─────────────────────────────────────────────────────────────────────────────
//
// 12 份 sidecar(store / tasks / memory / butler / projects / session-tags /
// session-titles / model-config / stt-secrets / mcp / suggestions)本来各自手抄同一套
// 「读→coerce→缓存→250ms 去抖→writeFileSync」,而且抄出了分歧。真正的代价不是重复,是
// **原子写这一个修法要落在 12 个地方,漏一个等于没修**。
//
// ## 为什么非原子写是真风险
//
// `writeFileSync` 用 'w' 打开 = **先把文件截断到 0,再写**。322 KB 的 selena-state.json 要跨
// 多次 write 系统调用。进程在这中间死掉,盘上就是空的或半截的 —— 而读路径的 catch 会把它安静
// 降级成默认值,用户看到的是「我的对话全没了」,日志里一个字都没有。
//
// 而这个进程**确实会在任意时刻硬退**:`uncaughtException → app.exit(1)` 是无条件的,172 个
// IPC handler / SDK 回调 / fs watcher 回调里任何一次未捕获抛出都会当场杀掉它。
//
// 写 tmp → rename 之后,盘上永远只有"旧的完整内容"或"新的完整内容"两种状态(同目录 rename
// 在 POSIX 上是原子的),截断这个失效模式**从此不存在**。
//
// ## 两处刻意偏离原方案
//
// ① **不做 defineStore 全托管,只抽"写"这一半。** 各 sidecar 的读/coerce/缓存本来就一行,
//    而它们的 mutate 语义差别很大(tasks 就地改快照、store 整块覆写、model-config 双文件加密)。
//    全托管要把这些差异变成一堆配置项,收益是省几十行、代价是 12 个模块一起重写 —— 在一个
//    有并行会话的仓库里不划算。抽出去的是**唯一真正需要收口的那件事**:写。
//
// ② **不做「一代备份」。** 想清楚它防什么之后发现防不住:原子 rename 之后截断已经不可能,
//    备份只剩下"防写进了合法但错误的数据"(比如 coerce 有 bug 把字段抹了)—— 而 250ms 后写的
//    .bak 装的是同一份错数据。真正有用的是下面 `readJson` 那条:**文件存在却解析不了时,先把
//    它另存为 .corrupt 再降级**,这样既留了痕、又能手工捞回来,成本几乎为零。

import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, watch, writeSync, type FSWatcher } from 'fs'
import { promises as fsp } from 'fs'
import { basename, dirname } from 'path'
import { noteSwallowed } from './swallow'

/** 写盘失败时喊一声(index.ts 接到崩溃日志上)。默认吞掉 —— 落盘永远不许把调用方搞崩。 */
let onError: (path: string, err: unknown) => void = () => {}
export function setStoreErrorReporter(fn: (path: string, err: unknown) => void): void {
  onError = fn
}

// ── 跨实例:侦测「别的进程动了同一份 sidecar」 ────────────────────────────────
//
// 为什么需要:调试版(`electron-vite dev`)和打包版 `Selena.app` 的 `app.getName()` 都是
// package.json 里的 `"selena"`(`productName: Selena` 只改 .app 的名字,不改 userData),所以
// 两边**曾经默认共用** `~/Library/Application Support/selena/`。2026-08-21 起调试版默认换到
// `selena-dev`(见 user-data.ts) —— 但共用仍然会发生:`npm run dev:live` 就是显式共用,而且
// 同一个打包版开两个实例(没有单实例锁)也一样。所以下面这两条防护一条都不能撤。
// 而每个 store 都是「启动读一次进内存 →
// 之后只改内存 → 落盘整份覆写」:于是 A 建的待办 B 看不见,更糟的是 B 下一次写盘会拿它启动时
// 的旧快照把 A 的改动整份盖掉 —— 无声无息,日志里一个字都没有。
//
// 两件事收口在这儿:
//  ① `watchExternal` —— 盘上被别人改了就喊一声,让 store 重读并广播(双向可见);
//  ② writer 的 `rebase` —— 真正写盘前若盘比自己新,先给 store 一次三方合并的机会(不再盖掉)。
//
// ⚠️ **watch 的是目录,不是文件**:原子写是 tmp→rename,rename 换掉了 inode,而
//    `fs.watch(file)` 盯的是那个 inode —— 第一次原子写之后它就再也不响了(静默失效,最难查的
//    那种)。盯目录 + 按 filename 过滤才对。
//
// ⚠️ 判「是不是自己写的」用 `mtimeMs:size:ino` 三元组而不是只看 mtime:同一毫秒内的两次写
//    mtime 可能相同,而 rename 必然换 ino,三元组几乎不会撞。真撞上了也只是漏一次,下一个
//    watch 事件会兜底。

/** 每份文件「自己最后一次读到/写出的那一版」的指纹。不在表里 = 还没碰过,无从比较。 */
const ownStamp = new Map<string, string>()

function stampOf(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}:${st.ino}`
  } catch {
    return 'absent' // 不存在也是一种状态:之后被别人创建出来,同样算「变了」
  }
}

/** 记下「盘上现在这一版就是我手里这一版」。读完/写完都要调。 */
function markSeen(path: string): void {
  ownStamp.set(path, stampOf(path))
}

/**
 * 盘上这份文件是不是被**别的进程**动过了(相对本进程最后一次读/写)。
 *
 * 从没读过也没写过的文件一律返回 false —— 没有基准就没有「变了」可言。
 */
export function isExternallyChanged(path: string): boolean {
  const own = ownStamp.get(path)
  if (own === undefined) return false
  return stampOf(path) !== own
}

/**
 * 盯着一份 sidecar,别的进程改了它就调 `onChange()`(自己写的那次不会触发)。
 * 返回停止函数。**永不抛** —— watch 建不起来(平台不支持/目录不在)就静默降级成"不侦测",
 * 那只是回到旧行为,不该让 store 起不来。
 */
export function watchExternal(path: string, onChange: () => void, debounceMs = 150): () => void {
  const base = basename(path)
  let timer: ReturnType<typeof setTimeout> | null = null
  let watcher: FSWatcher | null = null

  const fire = (): void => {
    timer = null
    // 判定放在**去抖到期时**而不是收到事件时:rename 的事件可能先于 stat 看到新内容到达,
    // 那一刻比对会得出"没变"而白白丢掉这次通知。
    if (!isExternallyChanged(path)) return
    try {
      onChange()
    } catch {
      /* 订阅方炸了不该把 watcher 带走 */
    }
  }

  try {
    watcher = watch(dirname(path), (_event, filename) => {
      // filename 在个别平台会是 null → 放行,交给去抖到期时的指纹比对兜底。
      // 我们自己的 `<name>.tmp` 会被这条挡掉(它不等于 base),正好。
      if (filename && basename(filename.toString()) !== base) return
      if (timer) return
      timer = setTimeout(fire, debounceMs)
    })
    // 不能让它挡住进程退出(以及 vitest 收工)。
    watcher.unref?.()
    watcher.on('error', () => {
      /* 目录被删/句柄失效:降级成不侦测,别把主进程带崩 */
    })
  } catch {
    return () => {}
  }

  return () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    try {
      watcher?.close()
    } catch {
      /* ignore */
    }
  }
}

// ── 跨进程互斥:「查盘 → 合并 → 写」这一段不能被对方穿插 ──────────────────────
//
// 光有 `isExternallyChanged` 是不够的:从 stat 到 rename 之间要读盘、三方合并、
// `JSON.stringify` 一份上百 KB 的 JSON、再 fsync —— **好几毫秒**。对方的 rename 落在这段里,
// 我们查到的"盘没变"就成了过期结论,一 rename 把它整份盖掉。2026-08-17 的双实例探针实测到
// 两次 writeNow 相差 1ms,查指纹的那一下比对方的 rename 早了 1ms,那条待办就没了。
//
// 这个窗口靠"写完再查一次"是关不掉的:我们自己的 rename 已经把证据删了。只能上锁。
//
// 只给**做合并的 store**(传了 `rebase`)上锁:另外 11 份 sidecar 本来就是整份覆写、后写的赢,
// 给它们加锁只是白花开销。
//
// 陈旧锁按 mtime 判并抢过来 —— 持有者被 SIGKILL 时锁文件是会留在盘上的,不能让它把两个实例
// 的写永久卡死。拿不到锁就**照旧写**(退回旧行为):丢一次别人的改动,总好过这次改动写不下去。

/**
 * 同步自旋最多这么久。**这段是真的阻塞主进程**(界面不响应),所以必须短:拿不到就返回
 * `LOCK_BUSY`,让调用方把主进程让出去、下一个去抖窗口再来 —— 而不是在这儿硬等。
 */
const LOCK_SPIN_BUDGET_MS = 50
/** 退出前那一刷没有"下一个窗口"了,只能就地多等一会儿。 */
const LOCK_FLUSH_SPIN_MS = 400
/** 陈旧锁:持有者被 SIGKILL 时锁文件会留在盘上,超过这个岁数就抢过来,不然两边永久卡死。 */
const LOCK_STALE_MS = 3000
const LOCK_SPIN_STEP_MS = 4

/** 同步睡一小会儿(自旋一步)。 */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* SharedArrayBuffer 不可用就退化成不等,自旋变忙等 */
  }
}

/** `withMergeLock` 在自旋预算内没拿到锁 —— `fn` **一次都没跑**,调用方自己决定重排还是降级。 */
export const LOCK_BUSY = Symbol('lock-busy')

/**
 * 在 `<path>.lock` 的保护下跑 `fn`。拿不到锁就返回 `LOCK_BUSY`(**不跑 `fn`**)。
 *
 * 为什么不像常见实现那样"等到拿到为止":这是 Electron 主进程,同步自旋期间整个界面是死的。
 * 压测实测 4 个写手抢同一份文件时排队能排到几百毫秒 —— 那种卡顿用户是看得见的。所以这里只
 * 花 50ms 试一下,拿不到就把主进程还回去,由 writer 在下一个去抖窗口再试(见 `writeNow`)。
 */
export function withMergeLock<T>(path: string, fn: () => T, spinMs = LOCK_SPIN_BUDGET_MS): T | typeof LOCK_BUSY {
  const lock = `${path}.lock`
  let fd: number
  const deadline = Date.now() + spinMs
  for (;;) {
    try {
      mkdirSync(dirname(path), { recursive: true })
      fd = openSync(lock, 'wx') // O_CREAT|O_EXCL —— 建成功 = 拿到锁
      break
    } catch {
      // 已经有人持着。先看是不是死人手里的锁。
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { force: true })
          continue
        }
      } catch {
        continue // 锁刚好被释放了(stat 都 stat 不到)—— 立刻重试
      }
      if (Date.now() >= deadline) return LOCK_BUSY
      sleepSync(LOCK_SPIN_STEP_MS)
    }
  }
  try {
    return fn()
  } finally {
    try {
      closeSync(fd)
    } catch {
      /* ignore */
    }
    try {
      rmSync(lock, { force: true })
    } catch {
      /* ignore */
    }
  }
}

/**
 * 中转文件的路径。**必须带进程标识** —— 两个实例共用一个 userData(见上),而它们写的是同一份
 * sidecar:固定叫 `<name>.tmp` 的话,A 的 `rename` 会把 B 正在用的那个中转文件搬走,B 随后的
 * `rename` 撞上 ENOENT → `writeFileAtomic` 返回 false → 那次改动**静默消失**(去抖 timer 已经
 * 清零,不会再重试)。2026-08-17 的双实例探针就是这么现场抓到的:B 内存里有那条待办,盘上没有。
 *
 * 导出是给测试用的(要制造"中转文件写不出去"的场景就得知道它叫什么)。
 */
export function tmpPathFor(path: string): string {
  return `${path}.${process.pid}.tmp`
}

/**
 * 原子地写一个文件(文本或二进制)。**永不抛**,返回是否成功。
 *
 * tmp → fsync → rename。fsync 那一步保证 rename 生效时数据已经落到 OS 层,不会出现
 * "目录项更新了、内容还在页缓存里"的顺序颠倒(进程崩溃这个主要威胁下已经足够;macOS 的
 * fsync 不等于 F_FULLFSYNC,断电仍可能丢最后一次写 —— 那不是本仓要防的层级)。
 */
export function writeFileAtomic(path: string, data: string | Buffer): boolean {
  const tmp = tmpPathFor(path)
  try {
    mkdirSync(dirname(path), { recursive: true })
    const fd = openSync(tmp, 'w')
    try {
      if (typeof data === 'string') writeSync(fd, data, 0, 'utf8')
      else writeSync(fd, data, 0, data.length, 0)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path) // ← 原子替换。到这一步为止,path 上一直是旧的完整内容。
    markSeen(path) // 记下「这一版是我写的」,免得自己的写把自己的 watcher 吵醒
    return true
  } catch (err) {
    onError(path, err)
    // 清掉半截的 tmp,免得在 userData 里越攒越多。
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    return false
  }
}

/**
 * 内容已经一模一样就不写,不一样(或没有)才原子写。**永不抛**,返回"落盘的是不是 `data`"。
 *
 * 给"随代码发布的固定脚本"用(askpass helper 那几份):原先的写法是 `if (!existsSync) 写`,
 * 结果是**第一次装上的那一版永远不会被换掉** —— 2026-12-13 在他 Mac 上看到的还是 10-19 的
 * 44 字节版本,后来补的 socat/python3 兜底一行都没到他手上。
 */
export function writeFileIfChanged(path: string, data: string): boolean {
  try {
    if (readFileSync(path, 'utf8') === data) return true
  } catch {
    /* 没有/读不了 → 下面照写 */
  }
  return writeFileAtomic(path, data)
}

/** 原子地把 `value` 写成 JSON。**永不抛**,返回是否成功。 */
export function writeJsonAtomic(path: string, value: unknown, pretty = true): boolean {
  return writeFileAtomic(path, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value))
}

/**
 * 读 JSON 并 coerce。**永不抛** —— 读不到/解析不了就交给 `coerce(null)` 出默认值。
 *
 * 关键的一条:**文件存在却解析不了时,先另存为 `<name>.corrupt` 再降级**。原实现把"文件不在"
 * 和"文件坏了"降级成同一个结果,于是一次静默的数据损坏在界面上长得跟"首次启动"一模一样,
 * 事后连捞回来的机会都没有。只留最近一份(坏文件通常是同一个原因反复产生的)。
 */
export function readJson<T>(path: string, coerce: (raw: unknown) => T): T {
  // 指纹在**读之前**取:先 stat 再 read,万一这中间别人写了,我们记下的是"旧指纹"、内容却是
  // 新的 —— 那只会多判一次"外部变更"(白重读一次),无害。反过来(先读后 stat)会把别人的写
  // 记成自己的,那是真丢数据。
  markSeen(path)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return coerce(null) // 不存在 = 首次启动,正常路径,不留痕
  }
  try {
    return coerce(JSON.parse(text))
  } catch (err) {
    quarantineCorrupt(path, err)
    return coerce(null)
  }
}

/**
 * 「文件在、却用不了」时的留痕:另存为 `<name>.corrupt`(只留最近一份)并喊一声。**永不抛。**
 *
 * 单独导出是给**自己读文件**的那几处用的 —— 它们的"用不了"不止 JSON 解析失败一种:
 * `projects.ts` 的 coerce 对"解析成功但一条可用登记都没有"也回 null,而 `readJson` 只在
 * `JSON.parse` 抛的时候留痕,那一支会被当成首次启动、种子覆盖原文件,留不下任何东西。
 */
export function quarantineCorrupt(path: string, err: unknown): void {
  try {
    copyFileSync(path, `${path}.corrupt`)
  } catch {
    /* 留痕是尽力而为,不能反过来阻止降级 */
  }
  onError(path, err)
}

// ── 去抖写 + 全局 flush 注册表 ────────────────────────────────────────────────

export interface StoreWriter {
  /** 标记脏了,安排一次去抖写。 */
  schedule(): void
  /** 立刻同步写掉待写的内容(退出前 / 测试)。没有待写内容时是 no-op。 */
  flush(): void
  /** 是否有待写内容。 */
  readonly dirty: boolean
  /**
   * **不写**、作废待写和在途的那次,并从全局注册表里摘掉。之后 `schedule()`/`flush()` 都是 no-op。
   *
   * 给"按 id 一个文件、文件会被删"的那类 store 用(tab-cold.ts 的 GC):只是从自己的 Map 里删掉
   * writer 不够 —— 排着的 setTimeout 不会跟着取消,250ms 后会把刚删的文件**重新写出来**;而它还挂在
   * 全局注册表里,退出时 `flushAllStores` 也会把它刷一遍。
   */
  dispose(): void
}

const writers = new Set<StoreWriter>()

/** 一次写失败后再试几回(见 `writeNow`)。够扛瞬时冲突,又不至于在真写不进去时刷屏。 */
const MAX_WRITE_RETRIES = 2
/**
 * 锁被对方占着时,最多让几个去抖窗口(× 250ms = 2s)。一次「合并 + 写」只有个位数毫秒,
 * 2s 远超两个实例真实的争抢;真到点了说明对面卡住了,那时降级硬写反而是对的。
 */
const MAX_LOCK_WAITS = 8

export interface WriterOptions {
  /** 去抖窗口,默认 250ms。 */
  debounceMs?: number
  /** 缩进落盘,默认 true。memory.json 关掉(一万条时缩进白占 30%)。 */
  pretty?: boolean
  /** 真正写盘前跑一次(tasks 用它盖 heartbeatAt)。 */
  beforeWrite?: () => void
  /**
   * 写盘前发现**盘上这一版不是自己手里那一版**(别的实例写过)时调一次,让 store 把盘上的
   * 内容合并进自己的快照 —— 不给这个钩子的 store 维持旧行为(整份覆写,后写的赢)。
   *
   * 时机在 `beforeWrite` 之前:合并完再让 store 盖它自己的派生字段。
   */
  rebase?: () => void
  /**
   * **写成功之后**跑一次(失败不跑)。给做三方合并的 store 推进「上次与盘一致的那份」用。
   *
   * 为什么非得分出这个钩子、不能在 `beforeWrite` 里顺手做:写是会失败的(磁盘忙、双实例互抢
   * 中转文件),而在 `beforeWrite` 里推进合并祖先 = 把「盘上根本没有的内容」记成了共同祖先。
   * 下一次 rebase 看到这条祖先里有、盘上没有,判定就是**「对方删的」→ 删掉** —— 一次写失败
   * 于此变成一条待办永久消失。2026-08-17 的双实例探针抓到的第二个失效模式就是这个。
   */
  afterWrite?: () => void
  /**
   * 去抖到点之后的那次写走 libuv 线程池(写 + fsync 不占主线程),只有最后那一下 rename
   * 回到主线程同步做。**退出前的 `flush()` 仍然是同步写** —— 退出时待定的回调不会再跑。
   *
   * 为什么要:主线程被堵的那段时间,鼠标键盘事件全在排队(Electron 的输入从主进程转给渲染层),
   * 20MB 的 selena-state.json 一次同步写 + fsync 在他机器上实测堵 100–390ms,每次切 tab 都来一回。
   *
   * ⚠️ 只给**不带 `rebase`** 的 store 用:合并型那几份要在跨进程锁里「查盘→合并→rename」,
   *    拆成异步就保不住锁的范围。
   */
  async?: boolean
}

/**
 * `writeFileAtomic` 的异步版:写和 fsync 在线程池里做,**rename 同步做、并且先问一句
 * `stillCurrent()`** —— 退出前的同步 `flush()` 可能已经把更新的一版写上去了,这时候在途的
 * 这份是旧的,丢掉它,不能拿旧内容盖新内容。检查和 rename 都在主线程同一个 tick 里,中间
 * 插不进别的写。**永不抛**,返回是否成功(被作废也算成功:更新的那版已经在盘上了)。
 *
 * 中转文件和同步版**不是同一个名字**:两边并存时(在途异步写 + 退出 flush)不能互相截断。
 */
export async function writeFileAtomicAsync(
  path: string,
  data: string,
  stillCurrent: () => boolean = () => true
): Promise<boolean> {
  const tmp = `${tmpPathFor(path)}.async`
  try {
    await fsp.mkdir(dirname(path), { recursive: true })
    const fh = await fsp.open(tmp, 'w')
    try {
      await fh.writeFile(data, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    if (!stillCurrent()) {
      rmSync(tmp, { force: true })
      return true
    }
    renameSync(tmp, path) // ← 同步:和上面那句检查之间不让出主线程
    markSeen(path)
    return true
  } catch (err) {
    onError(path, err)
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    return false
  }
}

/**
 * 建一个去抖的原子写手。**会自动登记进全局注册表**,`flushAllStores()` 退出前会把它刷掉。
 *
 * `getPath`/`getValue` 是回调而不是值:路径要等 `app.getPath('userData')` 可用(模块加载时
 * 还没 ready),而值要在**真正写的那一刻**取(去抖窗口内可能又改了好几次)。
 */
export function createWriter(getPath: () => string, getValue: () => unknown, opts: WriterOptions = {}): StoreWriter {
  const { debounceMs = 250, pretty = true, beforeWrite, rebase, afterWrite, async: useAsync = false } = opts
  if (useAsync && rebase) throw new Error('createWriter: async 不能和 rebase 同用(见 WriterOptions.async)')
  const toText = (v: unknown): string => (pretty ? JSON.stringify(v, null, 2) : JSON.stringify(v))
  let timer: ReturnType<typeof setTimeout> | null = null
  let retries = 0
  let lockWaits = 0
  /**
   * 重试耗尽、内存里这版还没落盘。**和 `timer` 分开记**:以前放弃时 timer 一清零,`dirty` 就成了
   * false,于是退出前的 `flushAllStores()` 直接跳过它 —— 之后没有新改动来触发 `schedule()` 的话,
   * 这版改动 Cmd+Q 时连再试一次的机会都没有。
   */
  let unsaved = false
  /** 有一次异步写在途(只有 `async` 档会有)。 */
  let inflight = false
  /** 在途期间又被 schedule 过 —— 那次写完再排一回(写的是那时的最新值)。 */
  let again = false
  /**
   * 写的代数。每开始一次异步写 +1,每次同步 `flush()` 也 +1;在途的异步写 rename 之前核对它,
   * 对不上 = 退出前的 flush 已经把更新的一版写上去了,这份作废(见 writeFileAtomicAsync)。
   */
  let gen = 0
  /** dispose 过了:不再写任何东西。 */
  let disposed = false

  /** 一次「(必要时)合并 → 派生字段 → 原子写」。返回是否写成功。 */
  const attempt = (path: string): boolean => {
    if (rebase && isExternallyChanged(path)) {
      try {
        rebase()
      } catch (err) {
        // 合并失败就照旧写自己的:丢一点别人的改动,总好过整个写不下去。
        // 但"丢了别人的改动"是真丢东西 —— 必须留痕,不然那条消失的待办永远查不到去向(R4)。
        noteSwallowed('store:rebase', err, { ctx: basename(path) })
      }
    }
    try {
      beforeWrite?.()
    } catch {
      /* beforeWrite 出错不该挡住落盘 */
    }
    let text: string
    try {
      text = toText(getValue())
    } catch (err) {
      onError(path, err)
      return false
    }
    if (!writeFileAtomic(path, text)) return false
    try {
      afterWrite?.()
    } catch {
      /* 同 beforeWrite:钩子出错不该影响已经成功的这次写 */
    }
    return true
  }

  const writeNow = (fromFlush = false): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    const path = getPath()
    // 合并型 store 的这一整段(查盘→合并→rename)必须跨进程互斥,见 withMergeLock 上那段。
    let ok: boolean
    if (rebase) {
      const r = withMergeLock(path, () => attempt(path), fromFlush ? LOCK_FLUSH_SPIN_MS : undefined)
      if (r === LOCK_BUSY) {
        // 别的实例正在写同一份。**拿不到锁不算写失败**:它是必然会过去的,而且我们手里的改动
        // 一点没丢(还在内存里)。把主进程让回去,下一个去抖窗口再来 —— 这比在锁上同步硬等好,
        // 那种等法用户是能看见的(界面卡住)。
        if (!fromFlush && lockWaits < MAX_LOCK_WAITS) {
          lockWaits += 1
          timer = setTimeout(writeNow, debounceMs)
          return
        }
        // 等够了(或正在退出,没有下一个窗口了):降级成不加锁照旧写。丢一点别人的改动,总好过
        // 这次改动写不下去 —— 而在此之前 watch + rebase 已经把绝大多数情况兜住了。
        lockWaits = 0
        ok = attempt(path)
      } else {
        lockWaits = 0
        ok = r
      }
    } else {
      ok = attempt(path)
    }
    settle(path, ok, fromFlush)
  }

  /** 一次写的结局:成功清账;失败按有限次重试,用完了记 `unsaved` 等下次改动/退出再写。 */
  const settle = (path: string, ok: boolean, fromFlush: boolean): void => {
    if (ok) {
      retries = 0
      unsaved = false
      return
    }
    // 写失败过去是**静默丢弃**:timer 已经清零,这一版改动就此消失。瞬时失败是真会发生的
    // (磁盘忙、被杀毒/备份软件锁住、以及双实例下的中转文件互抢),所以退一步再试。
    // 只试有限次:真正写不进去的路径(权限/磁盘满)重试到天荒地老也没用,徒增日志。
    //
    // ⚠️ `flush()` 路径下不重排:它只在**退出前**和测试里用,而退出后待定的 timer 根本不会跑
    // (`flushAllStores` 的注释里就是这条),排一个只会把假的"还没写完"留给下一个人。
    if (!fromFlush && retries < MAX_WRITE_RETRIES) {
      retries += 1
      timer = setTimeout(fire, debounceMs)
    } else {
      // 收手不等于放弃这版内容:不再排 timer(不刷屏),但记着"没落盘" —— 下一次改动、或退出前的
      // flush 会再写一次(写的是那时的完整值,所以这版不会缺)。每次失败 writeFileAtomic 已经各喊过
      // 一声;这一句补的是**结局**,否则日志里只有几条失败,看不出最后到底救回来没有。
      if (!fromFlush && !unsaved) {
        onError(path, new Error(`重试 ${MAX_WRITE_RETRIES} 次仍写不进去,先停手;改动还在内存里,下次改动或退出时会再写一次`))
      }
      retries = 0
      unsaved = true
    }
  }

  /** 异步档的一次写。值在**这一刻**取、串在主线程上出,落盘交给线程池。 */
  const writeAsyncNow = (): void => {
    const path = getPath()
    try {
      beforeWrite?.()
    } catch {
      /* 同 attempt */
    }
    let text: string
    try {
      text = toText(getValue())
    } catch (err) {
      onError(path, err)
      settle(path, false, false)
      return
    }
    const mine = ++gen
    inflight = true
    void writeFileAtomicAsync(path, text, () => mine === gen).then((ok) => {
      inflight = false
      if (mine !== gen) return // 退出前的 flush 已经接手了,结局归它
      if (ok) {
        try {
          afterWrite?.()
        } catch {
          /* 同 attempt */
        }
      }
      settle(path, ok, false)
      if (again) {
        again = false
        writer.schedule()
      }
    })
  }

  /** 去抖到点(或重试到点)。异步档下有一次在途就不叠第二次 —— 记一笔,等它落地再排。 */
  const fire = (): void => {
    timer = null
    if (disposed) return
    if (!useAsync) return writeNow()
    if (inflight) {
      again = true
      return
    }
    writeAsyncNow()
  }

  const writer: StoreWriter = {
    schedule(): void {
      if (disposed) return
      if (timer) return // 已经排上了,合并
      if (inflight) {
        again = true // 在途那次落地后再排;现在排只会在它后面空等
        return
      }
      timer = setTimeout(fire, debounceMs)
    },
    flush(): void {
      if (disposed) return
      if (!timer && !unsaved && !inflight && !again) return
      // 同步写**最新值**;在途的那份(若有)凭 gen 作废,落地时不会拿旧内容盖回来。
      gen += 1
      again = false
      writeNow(true)
    },
    get dirty(): boolean {
      return !disposed && (timer !== null || unsaved || inflight || again)
    },
    dispose(): void {
      disposed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      gen += 1 // 在途的异步写(若有)落地时核对不上 → 不 rename
      again = false
      unsaved = false
      writers.delete(writer)
    }
  }
  writers.add(writer)
  return writer
}

/**
 * 把所有待写内容同步刷到盘上。挂在 `before-quit` 上。
 *
 * 为什么需要:写是 250ms 去抖的,而退出时 Node 的待定 timer **根本不会跑**。所以
 * 「打勾一件待办 → 立刻 Cmd+Q」这 250ms 内的改动此前是直接丢掉的(不是丢在崩溃里,是
 * 正常退出就丢)。
 */
export function flushAllStores(): void {
  for (const w of writers) {
    try {
      w.flush()
    } catch {
      /* 一个 store 刷失败不该挡住其它的 */
    }
  }
}

/** 单测用:清空注册表(否则用例之间的 writer 会互相刷)。 */
export function resetStoreRegistry(): void {
  writers.clear()
}

/** 单测/迁移用:安全地删掉一个 sidecar 及其 tmp 残留。 */
export function removeStoreFile(path: string): void {
  for (const p of [path, tmpPathFor(path), `${path}.lock`]) {
    try {
      if (existsSync(p)) unlinkSync(p)
    } catch {
      /* ignore */
    }
  }
}
