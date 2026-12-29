// ⌘Q 每次都确认一次(分析文档里的 UX-2 ①)。
//
// ── 立场换了两次 ──────────────────────────────────────────────────────────────
// 最早是「⌘Q 人已经按过一次我要走了,再问是二次打扰」,于是退出一路放行:跑着的对话被杀、
// 停在卡上等人答的那条跟着没、输入框里没发出去的草稿(只住在渲染层,不落盘)全丢,没有撤销。
// 2026-11-07 用户拍板「拦一次」,做成了**有条件地问**:有对话在跑 / 有卡在等 / 有草稿才问,
// 三样都没有直接退。
// 2026-11-11 用户又拍板:**和点关闭按钮一样,每次都问**(条件版在"没东西可丢"时一声不吭就退了,
// 和关窗那道确认不一致)。现在:
//
//   · 除了下面那几条豁免,⌘Q 一律先问;
//   · 正文照旧带计数(对话在跑 / 卡在等 / 草稿),三样都没有时说"没有会丢的东西",让人放心按;
//   · 确认之后这一次退出直接走完,不再问第二次;框开着时再按 ⌘Q 不叠第二个框。
//
// ── 这个文件里有什么 ──────────────────────────────────────────────────────────
// 三块,**都不 import electron**(单测直接跑,见 quit-guard.test.ts):
//   ① `planQuitConfirm` —— 问不问、问什么。纯函数。
//   ② `createQuitGuard` —— 一次退出尝试的小状态机(idle / asking / proceeding)。依赖全靠注入,
//      真的弹框、真的 app.quit() 由 index.ts 接上。
//   ③ 草稿计数表 —— 渲染层推上来的「这份文档里有几个输入框带着草稿」,按 (webContents, 来源) 分桶。
//
// ── 不拦的场景(每一条都在 index.ts 的接线处有对应的一行)──────────────────────────
//   · 系统关机 / 注销 / 重启 —— 'system-shutdown'。拦了就挡住关机。
//   · e2e / 测试 harness 的退出 —— 'test-harness'。框没人按,整套套件会挂死。
//   · 非 macOS 关掉最后一扇窗后的自动退出 —— 'last-window-closed'。关窗有它自己那套确认。
//   · 启动失败的兜底退出 —— 'startup-failed'。
//   · 安卓模拟器那条会**再触发一次** before-quit 的路 —— 不需要豁免名目:第一次放行之后状态机
//     停在 'proceeding',之后每一次 before-quit 都直接过(见 createQuitGuard)。
//   · 自动更新 / relaunch —— 仓库里**目前没有**这两条路(没有 autoUpdater、没有 app.relaunch)。
//     哪天加了,退出前先 `exempt('relaunch')`,否则更新装到一半会弹一句"真要退出吗"。
//   · `app.exit()`(crash-log.ts 的兜底硬退)根本不发 before-quit,不经过这里。

import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

// ── ① 问不问、问什么 ──────────────────────────────────────────────────────────

/** 不问的理由。只用来进日志和测试 —— 不问就是不问,理由不改变行为。 */
export type QuitExemption = 'system-shutdown' | 'test-harness' | 'last-window-closed' | 'startup-failed' | 'relaunch'

/** 这次退出会丢的东西。三个数都是"条数",不是布尔 —— 框里要带计数。 */
export interface QuitLosses {
  /** 还在跑的对话(本机 + 远程节点;一轮在跑或名下还有后台活)。 */
  running: number
  /** 在等人答的卡(权限卡 / 提问 / 方案确认 / sudo 密码)。 */
  cards: number
  /** 带着没发出去的东西的输入框(所有窗口的对话输入框 + 秘书面板)。 */
  drafts: number
}

/** 喂给 `dialog.showMessageBox` 的那几格。形状和 index.ts 关窗兜底那个原生框(askNative)一致。 */
export interface QuitDialog {
  type: 'warning'
  buttons: [string, string]
  defaultId: number
  cancelId: number
  message: string
  detail: string
}

export type QuitPlan = { ask: false; why: 'exempt'; exemption: QuitExemption } | { ask: true; dialog: QuitDialog }

/** 「退出」那颗按钮的下标。⚠️ 和 `buttons` 的顺序绑死,改一处必须改另一处。 */
export const QUIT_CONFIRM_INDEX = 1

/**
 * 正文第一行:会丢什么,带计数。只列不为零的那几样,顺序固定(对话 → 卡 → 草稿)。
 * 例:「2 个对话还在跑、1 张卡在等你答、3 个输入框有草稿」。全为零时返回空串。
 */
export function quitLossLine(l: QuitLosses): string {
  const parts: string[] = []
  if (l.running > 0) parts.push(`${l.running} 个对话还在跑`)
  if (l.cards > 0) parts.push(`${l.cards} 张卡在等你答`)
  if (l.drafts > 0) parts.push(`${l.drafts} 个输入框有草稿`)
  return parts.join('、')
}

/** 三样都没有时的正文。说清"没东西会丢",人才敢放心按「退出」。 */
export const QUIT_DETAIL_NOTHING = '没有在跑的对话、在等你答的卡或没发出去的草稿。'
/** 数不出会丢什么(losses 抛了)时的正文。不能说"没东西会丢" —— 那可能是假话。 */
export const QUIT_DETAIL_UNKNOWN = '所有窗口和对话都会一起关掉。'

/** 正文。`losses` 为 null = 数不出来。 */
function quitDetail(losses: QuitLosses | null): string {
  if (!losses) return QUIT_DETAIL_UNKNOWN
  const line = quitLossLine(losses)
  if (!line) return QUIT_DETAIL_NOTHING
  // 后果那半句按实际情况拼:卡在等的那条对话本身也会被停下,所以 cards 和 running 落在同一句上。
  const consequences: string[] = []
  if (losses.running > 0 || losses.cards > 0) consequences.push('这些对话会被停下')
  if (losses.drafts > 0) consequences.push('草稿不会保存')
  return `${line}。\n退出后${consequences.join(',')}。`
}

/**
 * 问不问、问什么。纯函数。
 *
 * `exemption` 非空时**一律不问**,不管丢多少 —— 那几条(关机 / 测试 / 关窗之后的自动退出……)
 * 不是"人想走",拦下来没有任何人会去回答。其余情况**一律问**(2026-11-11),
 * `losses` 只决定正文怎么写;为 null 表示数不出来,照样问、正文用不带计数的那句。
 */
export function planQuitConfirm(losses: QuitLosses | null, exemption: QuitExemption | null): QuitPlan {
  if (exemption) return { ask: false, why: 'exempt', exemption }
  return {
    ask: true,
    dialog: {
      type: 'warning',
      // ⚠️ 顺序就是屏幕上从左到右的顺序,defaultId / cancelId 是**下标**。防误触的闸只有一条:
      //    默认项必须是"什么都不发生"那一个 —— 回车和 Esc 都落在「取消」上(同关窗那个框)。
      buttons: ['取消', '退出'],
      defaultId: 0,
      cancelId: 0,
      message: '退出 Selena?',
      detail: quitDetail(losses)
    }
  }
}

// ── ⓪ 脚本发起的退出:重装 Selena 时不问(2026-11-11)──────────────────────────
//
// `scripts/package.sh --install`(以及套在它外面的 reinstall-detached.sh)用
// `osascript -e 'quit app "Selena"'` 让旧版退出,再把新包装进 /Applications。⌘Q 改成每次都问之后,
// 这一下也会弹「退出 Selena?」等人点 —— 而脚本只等 15s 就照样 mv 旧包、`open -a` 新包,
// `pgrep` 认得出的还是旧进程(命令行没变),于是报"新版起来了",屏幕上却是旧版 + 一个确认框。
// AppleScript 的 quit 和 Dock→退出是同一个 Apple Event,主进程分不出谁发的,所以由脚本先在
// userData 里放一个标记,before-quit 第一行看到**新鲜的**标记就豁免('relaunch' —— 文件头那条
// "哪天加了 relaunch 就 exempt" 说的就是它)。
//
// 新鲜 = 2 分钟内写的:脚本死在 touch 和 quit 之间时,留下的标记不能变成"之后一直不问"。
// 读一次就删,不管新不新鲜。

/** 标记文件名,放在 userData 下。⚠️ 和 scripts/package.sh 里的字面量绑死,改一处必须改另一处。 */
export const SCRIPTED_QUIT_MARKER = '.quit-without-confirm'
/** 标记多久之内算数。脚本里 touch 完紧接着就 quit,正常是毫秒级。 */
export const SCRIPTED_QUIT_MAX_AGE_MS = 120_000

/** 有新鲜的标记 ⇒ true。无论如何都把标记删掉;读不到 / 删不掉都不抛。 */
export function consumeScriptedQuitMarker(dir: string, now: number = Date.now()): boolean {
  const p = join(dir, SCRIPTED_QUIT_MARKER)
  let mtime: number
  try {
    mtime = statSync(p).mtimeMs
  } catch {
    return false
  }
  try {
    rmSync(p, { force: true })
  } catch {
    // 删不掉也只影响下一次:2 分钟后它自己就不新鲜了
  }
  const age = now - mtime
  // 未来时间(时钟被拨过)给一点余量,超出就不认 —— 宁可多问一次。
  return age >= -5_000 && age <= SCRIPTED_QUIT_MAX_AGE_MS
}

// ── ①' 关窗那句确认问什么(2026-11-11)─────────────────────────────────────────
//
// 和 ⌘Q 那句**同一套计数**(同一个 QuitLosses),后果按这次关窗实际会发生什么写 —— 用户问
// 「有会话在跑时 ⌘Q 提示有会话在跑、关窗却是一句固定话,为什么不一致」。此前关窗是写死的
// 一段文案,两处说错/漏说:
//   · 漏说草稿:草稿只住在渲染层(draft-report.ts),窗口一关渲染进程就没了,字跟着丢;
//   · Linux / Windows 上说错:关掉最后一扇窗会直接退出(index.ts 的 window-all-closed →
//     'last-window-closed',不再问 ⌘Q 那句),框里却说"agent 不会被停下、应用仍留在后台"。
//
// 关窗(应用留着)时三样东西的去向,每一条都有出处:
//   · 在跑的对话 → 照跑。会话的键是 `local:<tabId>`(ipc-context.ts),不挂在窗口上。
//   · 在等的卡 → 照等。卡住在主进程(pending.ts),重开窗口时渲染层用 `agent:livePrompts` 拉回来,
//     手机上也答得了。
//   · 草稿 → 丢。

/** 关窗那句确认的内容(界面和原生兜底框共用)。`ok` = 确认那颗按钮的字。 */
export interface CloseText {
  message: string
  /** 第一行是会丢/会留什么,第二行是后果 —— 和 ⌘Q 那句同一个格式,界面按 '\n' 拆成两段。 */
  detail: string
  ok: string
}

export interface CloseWhere {
  /** 关掉这扇窗应用就会退出(非 macOS 且这是最后一扇窗)。 */
  willQuit: boolean
  /** macOS:关窗后点 Dock 图标能再开一扇,值得说一句。 */
  darwin: boolean
}

export function planCloseConfirm(losses: QuitLosses | null, where: CloseWhere): CloseText {
  // 会退出的那一档就是 ⌘Q:正文一字不差地用 ⌘Q 那句,对话会被停下。
  if (where.willQuit) return { message: '关掉窗口并退出 Selena?', detail: quitDetail(losses), ok: '关闭并退出' }
  const message = '关掉整扇 Selena 窗口?'
  const ok = '关闭窗口'
  const reopen = where.darwin ? '点 Dock 图标可以再开一扇。' : ''
  if (!losses) {
    // 数不出来:不能说"没东西会丢",把三样的去向都说一遍。
    return { message, ok, detail: `所有对话、面板和预览会一起关掉。\n在跑的对话不会被停下,没发出去的草稿会丢。${reopen}` }
  }
  const line = quitLossLine(losses)
  if (!line) return { message, ok, detail: `${QUIT_DETAIL_NOTHING}\n应用仍留在后台。${reopen}` }
  const after: string[] = []
  if (losses.running > 0) after.push('对话在后台接着跑')
  if (losses.cards > 0) after.push('卡留着等你回来答')
  if (losses.drafts > 0) after.push('草稿不会保存')
  return { message, ok, detail: `${line}。\n关窗后${after.join(',')}。${reopen}` }
}

// ── ② 一次退出尝试的状态机 ────────────────────────────────────────────────────

export interface QuitGuardDeps {
  /** 此刻会丢什么(只决定正文)。抛错照样问,正文换成不带计数的那句。 */
  losses: () => QuitLosses
  /** 环境决定的豁免(测试 harness)。不随时间变的那种;会变的走 `exempt()`。 */
  staticExemption: () => QuitExemption | null
  /**
   * 弹框,解析为被按下的按钮下标。`signal` 用来在框开着时被系统关机抢走 —— ⚠️ macOS 上
   * 不挂父窗口的框是**同步**跑的,Electron 不认这个 signal(见 index.ts 接线处)。
   */
  ask: (dialog: QuitDialog, signal: AbortSignal) => Promise<number>
  /** 真的退出(app.quit())。会再触发一次 before-quit —— 那一次状态机已经是 'proceeding',直接过。 */
  quit: () => void
  log?: (msg: string, err?: unknown) => void
}

export type QuitGuardState = 'idle' | 'asking' | 'proceeding'

export interface QuitGuard {
  /**
   * 挂在 before-quit **第一行**。返回 true = 这次退出被拦下了(调用方立刻 return,
   * 后面的落盘 / 收摊**一样都不能跑** —— 人可能按取消,而那几步里有不可逆的:拆远程节点、
   * 删草稿纸的崩溃保险、杀语言服务)。
   */
  intercept: (e: { preventDefault: () => void }) => boolean
  /**
   * 从此以后的退出都不问(关机 / 关最后一扇窗 / 启动失败 / relaunch)。框正开着的话撤掉它、
   * 直接走完退出 —— 关机时那个框留着,就是一台"被 Selena 挡住"的关不了的机器。
   */
  exempt: (reason: QuitExemption) => void
  state: () => QuitGuardState
}

export function createQuitGuard(deps: QuitGuardDeps): QuitGuard {
  let state: QuitGuardState = 'idle'
  let exemption: QuitExemption | null = null
  let abort: AbortController | null = null
  const log = deps.log ?? ((msg: string, err?: unknown): void => console.warn(msg, err ?? ''))

  const proceed = (): void => {
    state = 'proceeding'
    abort = null
    deps.quit()
  }

  const safeLosses = (): QuitLosses | null => {
    try {
      return deps.losses()
    } catch (err) {
      log('[quit-guard] 数不出会丢什么,照样问,正文不带计数:', err)
      return null
    }
  }

  return {
    intercept(e) {
      // 已经决定走了(人按了「退出」,或者这次退出被豁免)。模拟器那条路异步关完虚拟机会
      // 再调一次 app.quit(),这一次必须直接过 —— 否则就是"确认过了还问第二次"。
      //
      // ⚠️ 已知的不对称:'proceeding' 之后万一这次退出被别的东西中途取消(某扇窗的 close 被
      //    拦下),下一次 ⌘Q 不会再问。index.ts 的 appQuitting 是同一个形状,今天没有任何
      //    东西会在退出路上拦 close(close 守卫看到 appQuitting 第一行就放行),所以不补。
      if (state === 'proceeding') return false
      // 框已经在屏幕上了。**吞掉**这一记,不叠第二个框 —— 没有这道闸,连按几次 ⌘Q 会
      // 叠出一摞一模一样的确认框(关窗那个守卫的 closeAsking 是同一个理由)。
      if (state === 'asking') {
        e.preventDefault()
        return true
      }
      const ex = exemption ?? deps.staticExemption()
      const plan = planQuitConfirm(ex ? null : safeLosses(), ex)
      if (!plan.ask) {
        state = 'proceeding'
        return false
      }
      e.preventDefault()
      state = 'asking'
      const ac = new AbortController()
      abort = ac
      let asked: Promise<number>
      try {
        asked = deps.ask(plan.dialog, ac.signal)
      } catch (err) {
        asked = Promise.reject(err)
      }
      asked.then(
        (response) => {
          // 框开着的时候被 exempt()(关机)接管了 —— 那边已经在退,这里什么都别做。
          if (state !== 'asking' || abort !== ac) return
          abort = null
          if (response === QUIT_CONFIRM_INDEX) proceed()
          else state = 'idle'
        },
        (err: unknown) => {
          if (state !== 'asking' || abort !== ac) return
          // ⚠️ 弹不出来时**照样退**,和关窗守卫(弹不出来就不关)正好相反。理由是退路:
          //    关窗弹不出来,人还有 ⌘Q;⌘Q 弹不出来,人就只剩「强制退出」—— 那条连
          //    flushAllStores 都不跑,丢得比这里多。确认框是安全网,网坏了不能变成笼子。
          log('[quit-guard] 确认框弹不出来,直接退出:', err)
          proceed()
        }
      )
      return true
    },

    exempt(reason) {
      exemption ??= reason
      if (state !== 'asking') return
      log(`[quit-guard] 确认框开着时收到 ${reason},撤掉框直接退出`)
      abort?.abort()
      proceed()
    },

    state: () => state
  }
}

// ── ③ 草稿计数表 ──────────────────────────────────────────────────────────────
//
// 渲染层在数变了时推一次(shared/api/system.ts 的 reportDrafts),这里只记。退出时同步求和,
// **从不回头问渲染层** —— 那样渲染层挂死时退出会卡在一个等不到的回答上,而没窗口时
// (macOS 上关了窗应用还活着)根本没人可问。
//
// 分桶键是 (webContents.id, 来源):多扇窗各报各的、秘书 view 是另一份文档,求和就是全部。
// 文档没了(destroyed / 渲染进程崩了)由 index.ts 调 forgetDraftSender 清掉 —— 那份文档里的
// 草稿已经跟着它一起没了,留着就是一个永远问"你有草稿"的假数。

const DRAFT_SOURCES = new Set(['chat', 'butler'])
/** 单份文档单个来源的上限。跨进程来的数不可信,封顶防一个坏数把框里的计数撑成天文数字。 */
const DRAFT_CAP = 999
const drafts = new Map<number, Map<string, number>>()

/**
 * 记下一次上报。返回这个 sender 是不是**第一次**报 —— 调用方据此挂一次 destroyed 监听。
 * 形状不对(来源不认识 / 数不是有限数)整条丢掉,不改动已有记录。
 */
export function noteDraftCount(senderId: number, source: unknown, count: unknown): boolean {
  if (typeof source !== 'string' || !DRAFT_SOURCES.has(source)) return false
  if (typeof count !== 'number' || !Number.isFinite(count)) return false
  const n = Math.min(DRAFT_CAP, Math.max(0, Math.floor(count)))
  const fresh = !drafts.has(senderId)
  const bucket = drafts.get(senderId) ?? new Map<string, number>()
  bucket.set(source, n)
  drafts.set(senderId, bucket)
  return fresh
}

export function forgetDraftSender(senderId: number): void {
  drafts.delete(senderId)
}

/** 所有文档、所有来源的草稿数之和。 */
export function draftTotal(): number {
  let total = 0
  for (const bucket of drafts.values()) for (const n of bucket.values()) total += n
  return total
}

/** 测试用 —— 生产里这是进程级单例。 */
export function __resetDraftsForTest(): void {
  drafts.clear()
}

// ── ④ 框画在哪儿:先界面,后原生 ──────────────────────────────────────────────
//
// 用户 2026-11-11:「⌘Q 弹的是系统框,风格不好看,统一成关窗那个」。关窗那道确认 08-16 起就是
// **界面自己画**(overlays.tsx 的 CloseConfirm),原生框只当兜底。这里照抄那套形状:
//
//   发问 → 等一声 showing(框真的画出来了)→ 等 answer
//
//   · 没有可用的窗口(macOS 上关了窗应用还活着、渲染进程崩了)⇒ 直接原生框;
//   · `ackMs` 内没等到 showing(渲染层白屏 / 卡死)⇒ 撤掉界面那边、退回原生框;
//   · 问到一半那扇窗没了 ⇒ 同上,退回原生框;
//   · 关机抢走(signal abort)⇒ 撤掉界面那边的框,按「取消」解析 —— 那时 guard 已经在退了,
//     这个解析值它不看(见 createQuitGuard 里 `state !== 'asking'` 那道闸)。
//
// ⚠️ 退回原生之后,界面那句**迟到的回答一律不认**(同 index.ts 的 closeAsking 三态):否则就是
//    「点了原生框的取消,应用却被那句迟到的确认退掉了」。
//
// 不 import electron:端口由 index.ts 拿真 webContents / ipcMain 接上,这里只管状态机。

/** 界面那一侧。index.ts 用当前主窗口的 webContents 实现。 */
export interface QuitAskPort {
  /** 发问。回 false = 这扇窗现在问不了(已销毁 / 渲染进程崩了),调用方直接退回原生。 */
  send: (dialog: QuitDialog) => boolean
  /** 撤掉界面上的框(ACK 超时退原生 / 关机抢走)。框不在也得安全。 */
  dismiss: () => void
  /**
   * 订阅这次发问的回话。`gone` = 那扇窗在问到一半时没了(关掉 / 渲染进程崩了)。
   * 返回退订函数 —— 一次发问结束(不管怎么结束)都会调它。
   */
  listen: (on: { showing: () => void; answer: (confirmed: boolean) => void; gone: () => void }) => () => void
}

export interface AskQuitOpts {
  /** 界面端口;null = 没有可用的窗口。 */
  port: QuitAskPort | null
  /** 原生框(兜底)。解析为按钮下标,形状同 QuitGuardDeps.ask。 */
  native: (dialog: QuitDialog, signal: AbortSignal) => Promise<number>
  /** 等 showing 的时限。同关窗那道的 CLOSE_ACK_MS。 */
  ackMs: number
  log?: (msg: string) => void
  /** 测试注入。 */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
}

/** 喂给 `createQuitGuard` 的 `ask`:先在界面里问,问不了 / 不应声再退回原生框。 */
export function askQuitWithFallback(opts: AskQuitOpts, dialog: QuitDialog, signal: AbortSignal): Promise<number> {
  const log = opts.log ?? ((m: string): void => console.warn(m))
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? ((h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>))
  const maybePort = opts.port
  if (!maybePort) return opts.native(dialog, signal)
  const port: QuitAskPort = maybePort

  return new Promise<number>((resolve, reject) => {
    // 'renderer' = 在等界面;'native' = 已经交给原生框;'done' = 这次发问已经有结论。
    let phase: 'renderer' | 'native' | 'done' = 'renderer'
    let timer: unknown = null
    let unlisten: (() => void) | null = null

    const cleanup = (): void => {
      if (timer !== null) clearTimer(timer)
      timer = null
      unlisten?.()
      unlisten = null
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (n: number): void => {
      if (phase === 'done') return
      phase = 'done'
      cleanup()
      resolve(n)
    }
    const toNative = (why: string): void => {
      if (phase !== 'renderer') return
      log(`[quit-guard] ${why},退回原生确认框`)
      phase = 'native'
      cleanup()
      port.dismiss()
      opts.native(dialog, signal).then(
        (n) => {
          phase = 'done'
          resolve(n)
        },
        (err: unknown) => {
          phase = 'done'
          reject(err)
        }
      )
    }
    function onAbort(): void {
      if (phase !== 'renderer') return
      port.dismiss()
      finish(dialog.cancelId)
    }

    unlisten = port.listen({
      showing: () => {
        if (phase !== 'renderer' || timer === null) return
        clearTimer(timer)
        timer = null
      },
      answer: (confirmed) => {
        if (phase !== 'renderer') return
        finish(confirmed ? QUIT_CONFIRM_INDEX : dialog.cancelId)
      },
      gone: () => toNative('问到一半那扇窗没了')
    })
    signal.addEventListener('abort', onAbort)
    if (signal.aborted) return onAbort()

    let sent = false
    try {
      sent = port.send(dialog)
    } catch (err) {
      log(`[quit-guard] 发问失败:${String(err)}`)
    }
    if (!sent) return toNative('界面问不了(窗口已销毁 / 渲染进程不在)')
    timer = setTimer(() => {
      timer = null
      toNative(`界面 ${opts.ackMs}ms 内没应声`)
    }, opts.ackMs)
  })
}
