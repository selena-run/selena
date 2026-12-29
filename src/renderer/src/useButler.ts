// State cluster extracted from App(): the ✦ 秘书 drawer +
// the in-app notification center feed + the open flags for the ✦ 秘书 hub and the 🔔
// notification center. App still owns PERSISTENCE (the notifications field of the
// state blob save/restore) and reads these back through the returned object — this hook
// holds the cluster and the pushNotice helper so they stop occupying App()'s state preamble.
//
// It also owns a small live mirror of the 秘书 sidecar's inbox count (for the ✦ badge) and
// pipes butler 'notice' events into the notification center — the butler's data itself lives
// in main (butler.json); the hub/settings read it directly via window.api.butler.

import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { AppNotification } from '../../shared/store'
import type { Profile } from '../../shared/butler'
import { activeAttentionCount as activeCount, DEFAULT_ATTENTION_OPTIONS, DEFAULT_PROFILE } from '../../shared/butler'
import { ackByKey, addNotice, resolveHandled, type NoticeLevel } from './notices'
import { prefersStill } from './motion'

export interface ButlerState {
  /** ✦ 秘书 hub (AI assistant home) open flag. */
  butlerOpen: boolean
  setButlerOpen: Dispatch<SetStateAction<boolean>>
  /**
   * 这一次露面是**她自己弹出来的**(会议提醒等 autoOpen),还是你叫的。
   *
   * 唯一的用处:决定要不要抢焦点。你叫她出来 ⇒ 光标立刻进她的输入框(不然打字会打进主对话
   * 那个框,用户报过);她自己弹出来 ⇒ **不抢** —— 那一刻你可能正在主对话里打字,把键盘
   * 从人手里抽走是典型的"焦点被偷"。见 ButlerHub 里那个聚焦 effect(2026-08-04 用户拍板)。
   */
  butlerSelfOpened: boolean
  setButlerSelfOpened: Dispatch<SetStateAction<boolean>>
  /** 🔔 notification center open flag. */
  notifOpen: boolean
  setNotifOpen: Dispatch<SetStateAction<boolean>>
  notices: AppNotification[]
  setNotices: Dispatch<SetStateAction<AppNotification[]>>
  /** Prepend a notification to the center feed (capped at 100, newest first; same-title
   *  entries within a few minutes merge into one with a count — see notices.ts).
   *  `level` 默认 'info' = 只记账不催你;'warn'/'error' 才会点亮角标。
   *  `src` = 关联的「需要你关注」条目 id,那件事办掉后这条自动从角标里扣除。
   *  `key` = 事件身份(见 store.ts 的 `AppNotification.key`),和同一件事的系统横幅共用 ——
   *  点掉横幅这条就跟着灰。**和 `src` 不是一回事**,别互相顶替。 */
  pushNotice: (title: string, body: string, level?: NoticeLevel, src?: string, key?: string) => void
  /** 「这件事我在别处回应过了」—— 把同 `key` 的通知标成 acked,并撤掉它的系统横幅。
   *  🔔 列表里点某一行、以及 main 送来的 `notify:ack`(你点了横幅)都走它,两条路共用一个判据。 */
  ackNotice: (key: string) => void
  /** Live count of pending inbox proposals (drives the ✦ badge). */
  proposalCount: number
  /** 「需要你关注」的条数(驱动标题栏头像上的告警角标)。 */
  attentionCount: number
  /**
   * **新条目**到达的次数 —— 自动收起那口钟靠它重置(butler-autohide 的闸门 ⑥)。
   *
   * 只在"这一轮出现了以前没见过的 id"时才 +1:每次 attention 事件都 +1 的话,后台每分钟一跳的
   * 轮询会把计时无限续命 —— 抽屉就永远收不起来了。
   */
  attentionSeq: number
  /**
   * 「需要你关注」里**当前仍然成立**的条目 id 集合 —— 通知中心用它区分"这条我还没办"
   * 和"这条只是记账"(见 notices.ts 的 `isPending` / `markSeen`)。
   */
  liveAttentionSrc: ReadonlySet<string>
  /** Live secretary identity (name + avatar) — drives the titlebar button avatar. */
  profile: Profile
  /** 自弹的抽屉多少秒后自己收起(设置→秘书;0 = 不自动收)。 */
  autoHideSec: number
}

export function useButler(): ButlerState {
  const [butlerOpen, setButlerOpen] = useState(false)
  const [butlerSelfOpened, setButlerSelfOpened] = useState(false)
  /** butlerOpen 的镜像 —— 事件回调(deps 为 [])里要读"她弹之前是开着的还是关着的"。 */
  const openRef = useRef(false)
  openRef.current = butlerOpen
  const [notifOpen, setNotifOpen] = useState(false)
  const [notices, setNotices] = useState<AppNotification[]>([])
  const [proposalCount, setProposalCount] = useState(0)
  const [attentionCount, setAttentionCount] = useState(0)
  const [attentionSeq, setAttentionSeq] = useState(0)
  const [autoHideSec, setAutoHideSec] = useState(DEFAULT_ATTENTION_OPTIONS.autoHideSec)
  const [profile, setProfile] = useState<Profile>(DEFAULT_PROFILE)
  const [liveAttentionSrc, setLiveAttentionSrc] = useState<ReadonlySet<string>>(() => new Set<string>())
  const noticeSeq = useRef(0)
  const pushNotice = (title: string, body: string, level: NoticeLevel = 'info', src?: string, key?: string): void => {
    setNotices((prev) =>
      addNotice(prev, { title, body, level, src, key }, Date.now(), `n-${Date.now()}-${(noticeSeq.current += 1)}`)
    )
  }
  /**
   * 「这件事我回应过了」。两件事一起做,而且**必须一起做**:
   *   ① 把 🔔 里同 key 的标成 acked(于是角标扣掉、那行变淡);
   *   ② 把它还挂在系统通知中心里的横幅撤掉 —— 否则你在应用内处理完了,通知中心里还躺着
   *      一张,下次瞄见还得再划一次。这就是「反向」那条路。
   * 收在一个函数里,是为了让"ack 了却忘了撤横幅"写不出来。
   */
  const ackNotice = (key: string): void => {
    if (!key) return
    setNotices((prev) => ackByKey(prev, key))
    // ⚠️ 这里发的是 `ackHere`(轴 B)而**不是** `dismiss`(轴 A):main 收到会一次做三件 ——
    //    撤横幅、以后不再为它弹、把秘书「需要你关注」里对应那条降级。发成 dismiss 的话
    //    后两件静默不发生,表现是"我点掉了 🔔 那条,✦ 那个红点还亮着"。
    window.api.notify.ackHere(key)
  }

  /**
   * main 到底送过一次「需要你关注」的全量列表没有。
   *
   * ⚠️ 这个闸不能省:`resolveHandled` 判"已办完"靠的是"不在列表里",而冷启动那一刻列表是空的 ——
   * 没有它,一进应用就会把上次遗留的待处理提醒全部当成"都办完了"清光。
   */
  const attentionSynced = useRef(false)
  /** 上一轮见过的 id —— 只为判"这一轮有没有**新**条目"(见 attentionSeq 的注释)。 */
  const seenAttentionRef = useRef<Set<string>>(new Set())
  const noteAttention = (ids: readonly string[]): void => {
    attentionSynced.current = true
    // 新条目 = 以前没见过的 id。⚠️ 不能拿"条数变多了"当判据:一条办掉、同时来一条新的,
    // 条数不变而确实有新东西该看(那正是自动收起最该被重置的一跳)。
    if (ids.some((id) => !seenAttentionRef.current.has(id))) setAttentionSeq((n) => n + 1)
    // 消失的 id 要从记忆里去掉:同一条提醒被「稍后」压 10 分钟之后会**原样回来**,那时它是
    // 一件重新需要你看的事。留着的话它回来时不算新的,计时不会重置。
    seenAttentionRef.current = new Set(ids)
    setLiveAttentionSrc(new Set(ids))
  }

  // Mirror the butler inbox count + surface butler notices in the 🔔 center. main is the
  // sole trusted sender on 'butler:event'; the guard drops malformed payloads.
  useEffect(() => {
    let alive = true
    window.api.butler
      .get()
      .then((s) => {
        if (alive) {
          setProposalCount(s.proposals.length)
          if (s.profile) setProfile(s.profile)
          if (s.attention) setAutoHideSec(s.attention.autoHideSec)
        }
      })
      .catch(() => {})
    // 角标的冷启动值:main 的首次补算要等下面那声报到,在那之前先自己问一次。
    window.api.butler
      .attention()
      .then((items) => {
        if (alive) {
          setAttentionCount(activeCount(items))
          noteAttention(items.map((it) => it.id))
        }
      })
      .catch(() => {})
    const off = window.api.butler.onChange((ev) => {
      if (ev.kind === 'change') {
        setProposalCount(ev.snapshot.proposals.length)
        if (ev.snapshot.profile) setProfile(ev.snapshot.profile)
        // 设置里把秒数改了要**立刻**对眼前这次露面生效(同秘书权限那条的分寸:改了就算)。
        if (ev.snapshot.attention) setAutoHideSec(ev.snapshot.attention.autoHideSec)
      } else if (ev.kind === 'notice') {
        // 秘书主动开口默认算 'warn'(她说话就是要你看一眼,该点亮角标);"办完了"这类回执由 main
        // 显式标成 'info'(见 butler.ts 的 emitNotice)。`src` 让这条通知跟着那件事一起消失;
        // `key` 是事件身份,和同一件事的系统横幅共用(main 那边由 notifyEvent 同时给出两个面)。
        pushNotice(ev.title, ev.body, ev.level ?? 'warn', ev.src, ev.key)
      } else if (ev.kind === 'attention') {
        // 秘书主动露面:main 只在"这一轮出现了以前没有的条目"且用户没关自动弹出/没静音时
        // 才把 autoOpen 置真 —— 所以这里可以无条件照做,不会在你把抽屉收起后又被顶回来。
        // 收起的逃生门是现成的 `yieldRightPane()`(去点右侧任何东西她就让位)。
        setAttentionCount(activeCount(ev.items))
        noteAttention(ev.items.map((it) => it.id))
        if (ev.autoOpen && ev.items.length > 0) {
          // 记下"这次是她自己弹的" —— 只在原本关着的时候记:本来就开着(而且很可能焦点已经
          // 在她的输入框里)时又来一条提醒,不该把这次露面改判成"她自己弹的"。
          if (!openRef.current) setButlerSelfOpened(true)
          setButlerOpen(true)
        }
      }
    })
    // ⚠️ **必须在 onChange 之后**:这一声是告诉 main「可以广播了,这边有人听」。main 的首次
    // 静默补算等的就是它 —— 那一跳原先挂在定时器上,广播赶在监听之前发出去就永远丢了,而丢掉
    // 那一次会让自动弹出**永久失效**(prevIds 已被填满 ⇒ 此后 fresh 恒为空)。顺序反了,
    // 修的这个 bug 就原样回来了。
    window.api.butler.rendererReady()
    return () => {
      alive = false
      off()
    }
  }, [])

  // 「提醒过的事我已经处理了」→ 从角标里扣掉。放在 effect 而不是事件回调里,是为了同时覆盖
  // 两条路:①列表变了(你把事办掉了);②通知刚从磁盘恢复(上次退出前遗留的那些,这时列表
  // 早已同步完)。`resolveHandled` 无事发生时返回同一个数组引用 ⇒ setState 不会引起额外渲染,
  // 依赖里带着 notices 也不会自激。
  useEffect(() => {
    if (!attentionSynced.current) return
    setNotices((prev) => resolveHandled(prev, liveAttentionSrc))
  }, [liveAttentionSrc, notices])

  return {
    butlerOpen,
    setButlerOpen,
    butlerSelfOpened,
    setButlerSelfOpened,
    notifOpen,
    setNotifOpen,
    notices,
    setNotices,
    pushNotice,
    ackNotice,
    proposalCount,
    attentionCount,
    attentionSeq,
    liveAttentionSrc,
    profile,
    autoHideSec
  }
}

/** 退场那一段的时长(ms):读 `:root` 上的 `--butler-leave-dur`,CSS 是唯一的那口时钟。 */
export function butlerLeaveMs(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--butler-leave-dur').trim()
  const ms = raw.endsWith('ms') ? parseFloat(raw) : parseFloat(raw) * 1000
  // 读不到(测试环境没加载 styles.css / 变量被删)就退到 0 —— **宁可没有退场也不要卡一个死状态**:
  // 返回一个猜的数,万一 CSS 那边的动画其实更长,卡就会在演到一半时被 display:none 切掉。
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

/**
 * 「关」和「真的消失」之间的那 0.24s(2026-08-13 用户 #1:「弹出时有动画,隐藏时缺少动画」)。
 *
 * 抽屉一直是**常驻挂载**的,收起只是 `.is-hidden { display: none }` —— 一帧就没了,而出场有
 * 0.62s 的落下动画。补退场不能靠 CSS 单独解决,原因有两条:
 *   ① `display: none` 一挂上,动画就没有可跑的帧。要么改成 `transition-behavior: allow-discrete`
 *      (那要把出场也从 keyframes 改成 transition,而出场那套 bounce/sway 是三块东西对着帧写的,
 *      改不动),要么像这里一样:多留一小会儿,期间挂 `.is-leaving`。
 *   ② 卡不是一个人走的。绳身(`.bhang`)和顶篷(`.bhang__canopy`)是它的**兄弟**,由 App 按
 *      `open` 渲染 —— 卡在演退场、绳子却已经 unmount 掉,读成"卡自己飘走了"。所以这个标记
 *      要在 App 那一层,三块一起延后。
 *
 * ⚠️ 少动效档位下**直接不进这个态**:那一档整套 CSS 动画被置 none(见 styles.css 开头那张网),
 *    真进了就是"卡原样停在屏幕上 0.24s 再瞬间消失",比没有退场更差。
 * ⚠️ 时长读 CSS 变量而不是写死:定时器比动画短会把动画切掉,长了会让一张点不动的卡多留一会儿
 *    (所以 `.is-leaving` 里有 `pointer-events: none`)。两处各写一个数迟早分叉。
 * ⚠️⚠️ **必须是 `useLayoutEffect`**(逐帧探针当场抓到过):用 `useEffect` 的话,`shown` 落下
 *    那一次渲染会先按 `is-hidden`(= `display: none`)**画出一帧**,effect 之后才翻成
 *    `is-leaving`。于是退场变成"先整块消失一帧、再冒出来淡掉" —— 比没有退场更难看。
 *    实测那一帧是真的:`open → hidden(display:none)→ leaving`,采样里躺着一行 none。
 *    layout effect 在绘制**之前**跑完,类名直接从 `is-open` 走到 `is-leaving`。
 *
 * ⚠️ 2026-09-02 之前这里只判系统的「减弱动态效果」,应用内 设置 → 外观 → 动效 那个三档开关
 *    压根碰不到它(用户报的「动效开关对秘书面板没生效」)。改用 `prefersStill()`(motion.ts)
 *    ——两个信号一起判,和 CSS 那边 `:root[data-motion]` 的判据对齐,不再各判各的。
 *    ⚠️ 这不是把整块秘书面板都接回 motion.ts 那一套(仍然不用它的 `useLeave`/`cssMs`/
 *       token 化 CSS —— 那部分逐帧调过,2026-08-14 的禁区没解除),只是把「要不要进退场态」
 *       这一个布尔判据换成同一个真相来源。开合链之外那些持续跑的指示灯(办事扫光/头像脉冲/
 *       麦克风脉冲/光标闪等)依旧只跟系统走,是刻意留下的下一步。
 */
export function useButlerLeave(shown: boolean): boolean {
  const [leaving, setLeaving] = useState(false)
  /** 上一次的 `shown` —— 首次挂载时就是 false,不能把"从来没开过"当成"刚关上"。 */
  const wasShown = useRef(shown)
  useLayoutEffect(() => {
    const was = wasShown.current
    wasShown.current = shown
    // 又开了(包括退场演到一半就再点一次):立刻退出退场态,出场动画照常从头跑。
    if (shown) {
      setLeaving(false)
      return
    }
    if (!was) return
    if (prefersStill()) return
    const ms = butlerLeaveMs()
    if (!ms) return
    setLeaving(true)
    const id = window.setTimeout(() => setLeaving(false), ms)
    return () => window.clearTimeout(id)
  }, [shown])
  return leaving
}
