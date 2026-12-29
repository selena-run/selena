// ─────────────────────────────────────────────────────────────────────────────
// 她自己弹出来的那次抽屉,事情过去了就自己收回去。
// ─────────────────────────────────────────────────────────────────────────────
//
// 修的是一件每天要发生好几次的小事:提醒弹出来 → 你把事办了 → **还得亲手按一下 Esc** 才收。
// 自弹那一下的语义是"她来打断你一下",不是"你打开了一块要驻留的工作面",所以退场也该由她负责。
//
// 判据刻意**不看"这条办完没有"**:那件事在外部服务那边本来就拿不准(settings.tsx 的
// AttentionRow 里好几处用 `snooze` 而不是 `dismiss`,就是在绕这个坑)。这里用的是一个确定得多
// 的信号 —— **窗口在前台 + 你在别处干活 + 她这边没有新东西**。
//
// 六个闸门(每一条都对应一种"做出来你会亲手把它关掉"的误伤):
//   ① 只管**她自弹**的那次(`selfOpened`)。你自己点头像叫她出来时永不自动收 —— 那时你在读简报、
//      翻待办、复制草稿,焦点本来就不在她的输入框里。
//   ② 「焦点不在」放宽成「没在动」:焦点/点击/按键/滚轮落在抽屉子树内都算活跃,**鼠标悬在
//      抽屉上时暂停**(toast 的老规矩)。只看 activeElement 的话,用鼠标读一行字、划词复制一段
//      草稿全都不算"在用"。
//   ③ 她 `busy`(流式回话/办事)时不起算 —— 否则话说到一半抽屉滑走,等于把她的输出藏了。
//   ④ `hold`:输入框里有字、有待发的图/附件、语音在录 —— 你正跟她说话,收了就是打断。
//   ⑤ **整个窗口失焦 = 暂停,不是收起**。用户 2026-08-21 否掉了"失焦照样计时":同时来两条提醒,
//      他切走处理第一条,收起后只剩一个角标数字、第二条的内容看不见,回来极易忘掉。回到窗口后
//      **重新起算完整一轮**(不是接着走),于是第二条还在眼前,看见了它才收。
//   ⑥ 有**新条目**到达就重置计时。否则第二条在你走神的第 9 秒送到,1 秒后就被收走 —— 和 ⑤ 同源。
//
// 收起不丢事:抽屉常驻挂载(收起只是 CSS),草稿和对话原样留着,`attentionCount` 角标照旧亮着。
//
// 暂停的实现口径是**续命**(把"上次活跃"推到现在)而不是"冻结剩余时间" —— 这样 ⑤ 的"重新起算
// 完整一轮"是自然结果,不用额外记一份剩余量。

import { useEffect, useRef } from 'react'

/** 心跳(ms)。10 秒的档位上 0.5s 的粒度看不出来,而它省掉了一整套 timer 的排布/清理。 */
export const AUTOHIDE_TICK_MS = 500

/** 这一刻的处境 —— 六个闸门的全部输入。 */
export interface AutoHideState {
  /** 配置的秒数,0 = 不自动收。 */
  seconds: number
  /** 抽屉开着没有。 */
  open: boolean
  /** ① 这次是她自弹的(不是你点头像叫的)。 */
  selfOpened: boolean
  /** ③ 她此刻在办事(流式回话中)。 */
  busy: boolean
  /** ④ 你正跟她说话:输入框有字 / 有待发的图或附件 / 语音在用。 */
  hold: boolean
  /** ② 鼠标悬在抽屉上。 */
  pointerInside: boolean
  /** ⑤ Selena 窗口在前台。 */
  windowFocused: boolean
}

/**
 * 一跳心跳的结论。
 *
 * - `'hide'` 收起;
 * - `'reset'` 续命(不满足计时条件 —— 把"上次活跃"推到现在,下次符合条件时是完整一轮);
 * - `'wait'` 正在倒数,还没到点。
 */
export type AutoHideAction = 'hide' | 'reset' | 'wait'

/** 纯判定:六个闸门都在这儿,所以测试也都钉在这儿。 */
export function autoHideTick(s: AutoHideState, idleMs: number): AutoHideAction {
  // 0 = 关(和「需要你关注」那三个阈值同口径);没开着、或者不是她自弹的那次,一律不参与。
  if (!(s.seconds > 0) || !s.open || !s.selfOpened) return 'reset'
  // 暂停的四种:她在说话、你在跟她说话、鼠标压在她身上、窗口不在前台。
  if (s.busy || s.hold || s.pointerInside || !s.windowFocused) return 'reset'
  return idleMs >= s.seconds * 1000 ? 'hide' : 'wait'
}

/**
 * 把上面那套挂成一口跑着的钟。
 *
 * ⚠️ 窗口是否在前台**每跳现读 `document.hasFocus()`**,不订 focus/blur:那两个事件在多窗口 +
 * 原生子视图(预览面板是真的 WebContentsView)之间的顺序不好保证,而这个判定每 0.5s 才用一次,
 * 现读一次的代价可以忽略,却省掉一类"状态和现实劈叉"的 bug。
 */
export function useButlerAutoHide(cfg: {
  seconds: number
  open: boolean
  selfOpened: boolean
  busy: boolean
  hold: boolean
  /** ⑥ 新条目到达的序号 —— 变了就重置计时(见 useButler 的 attentionSeq)。 */
  arrivalSeq: number
  /**
   * ② 的落点——抽屉子树内一次 focusin/pointerdown/keydown/wheel 算一次"在用她"。
   *
   * 2026-10-04 之前这里是本文档自己挂 DOM 监听判定(`isDrawerActivity`),但抽屉已经挪进
   * 秘书自己的独立 WebContentsView(Stage 3e),这份文档里永远等不到那些事件——现在只能
   * 靠对面文档把同一批事件转发过来(见 butler-standalone.tsx 的 activityPing),这里收的
   * 是一个单调递增的序号,**变了**就算一次新活跃,不看具体值。
   */
  activitySeq: number
  /**
   * ②/⑤ 的鼠标悬停判定——同样因为抽屉挪了文档,`:hover` 现读不到真相,只能靠对面镜像
   * pointerenter/pointerleave 传进来(见 butler-standalone.tsx 的 hoverChange)。
   */
  pointerInside: boolean
  onHide: () => void
}): void {
  const { seconds, open, selfOpened, busy, hold, arrivalSeq, activitySeq, pointerInside, onHide } = cfg
  /** 上次"在用她"的时刻。 */
  const lastActiveRef = useRef(0)
  // 每次渲染刷新一份最新的判定输入:下面那口钟只挂一次(空 deps),不能靠闭包读这些值。
  const stateRef = useRef({ seconds, open, selfOpened, busy, hold, pointerInside })
  stateRef.current = { seconds, open, selfOpened, busy, hold, pointerInside }
  const hideRef = useRef(onHide)
  hideRef.current = onHide

  // 抽屉刚露面 / 来了新条目 → 从这一刻开始重新数(⑥)。
  useEffect(() => {
    lastActiveRef.current = Date.now()
  }, [open, arrivalSeq])

  // 对面文档报来一次新的"在用她" → 续命(②)。首次挂载那一下(activitySeq 从初值变到
  // 自己,严格说没有"变化")不需要特殊处理:上面那条 effect 已经在抽屉露面时续过一次命。
  useEffect(() => {
    lastActiveRef.current = Date.now()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在意"变没变",初次挂载无害
  }, [activitySeq])

  /**
   * 这口钟根本用不上的情形 —— 关掉、抽屉没在屏上、或者不是她自弹的那次。
   *
   * 拿它当 deps 是为了**不在闲时挂一个 2Hz 的定时器**:抽屉关着是这个应用绝大多数时间的
   * 状态。⚠️ 只能用这三项:其余四个闸门(busy/hold/指针/窗口焦点)是**暂停**语义,拿它们
   * 卸载定时器会顺手把"上次活跃"的记账丢掉,于是鼠标一挪开就重新数 —— 那和续命的口径打架。
   */
  const enabled = seconds > 0 && open && selfOpened

  useEffect(() => {
    if (!enabled) return
    // 这口钟刚被启用(她刚弹出来、或者你刚把秒数从 0 改成 10)—— 从这一刻起算,别接着用上一轮
    // 留下的时刻:那可能是几小时前,一启用就立刻满足"到点了"。
    lastActiveRef.current = Date.now()
    const timer = window.setInterval(() => {
      const s = stateRef.current
      const action = autoHideTick(
        { ...s, windowFocused: document.hasFocus() },
        Date.now() - lastActiveRef.current
      )
      if (action === 'reset') lastActiveRef.current = Date.now()
      else if (action === 'hide') {
        // 先续命再收:收起会让 `open` 翻假,但那一跳之后 state 才更新 —— 不推这一下,下一跳
        // 仍然读到"到点了"(open 还是真的那一帧),onHide 会被调第二次。
        lastActiveRef.current = Date.now()
        hideRef.current()
      }
    }, AUTOHIDE_TICK_MS)
    return () => {
      window.clearInterval(timer)
    }
  }, [enabled])
}
