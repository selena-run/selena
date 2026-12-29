// ─────────────────────────────────────────────────────────────────────────────
// 秘书原生 view 的「出血」余量 —— main 进程和秘书自己的文档**共用这一份**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么需要它(2026-10-04,用户报「动画应该是从上淡入,往上淡出」):
// 秘书卡摘成独立 WebContentsView 之后,view 的 bounds 正好等于卡自己的 border box
// (butler-view.ts 的 `recompute()`),而卡在那份文档里贴死左上角。可是开合动画**是往卡
// 外面走的** —— `bh-bounce-panel` 第一帧是 `translateY(calc(-1 * var(--bh-gap)))`、
// `bh-sway-panel` 还要绕支点摆 ±1.5deg —— 探出 border box 的那部分被 view 的边缘整个裁掉,
// 屏幕上只剩 opacity 在变,读成"原地淡入淡出"。卡的投影(`--butler-shell-shadow`,最远一档
// 是 70px 模糊)同样被裁成直边。
//
// 治法:view 按这份余量放大一圈,文档里的卡用 `--butler-bleed-top/right` 往内缩**同样的量**
// (styles.css `.butler-drawer` 那条 top/right),两边抵消 ⇒ 卡落到屏幕上的位置逐像素不变,
// 而动画终于有地方可走。
//
// ⚠️ 代价,是认下来的:原生 view 的命中测试**不认像素透明度**(见 butler-view.ts 文件头的
//    spike 排雷记录③),所以出血那一圈是一条**吃点击的死区**。正因为这样,下面每个数都卡在
//    "刚好够用"上,不留富余:
//      top    = 秘书按钮底边(41.5,styles.css `--bh-top` 的兜底值)到卡顶边(58,= butler-view.ts
//               的 `TOP_MARGIN`)那道缝,取整 17。动画第一帧正好把卡顶推到按钮底边、不多走
//               一步 —— 也就是说这条死区**恰好就是绳子垂下来的那道缝**,上面本来就没有任何
//               可点的东西。
//      bottom = `bh-bounce-panel` 55% 那一帧的 `translateY(4px)`,落在卡下方的外边距里。
//      左右   = 只有 sway 要:卡底边绕支点扫出 `h × sin(1.5deg)`。h 取 `--butler-h` 的**上限**
//               920 ⇒ 26px。取上限而不是当前高度是故意的:当前高度每变一点就要改一次 bleed,
//               而"改 bleed"= 改 view bounds(主进程)+ 改 CSS 变量(渲染层),两者不在同一帧
//               落地,会看到卡横跳。常数就没有这个问题。
//
// ⚠️ 这几个数是从 styles.css 那几组关键帧**反推**的,**改了那边就要改这里** —— 和
//    butler-vine-physics.ts 的 `trackFor()` 一字不差复刻 `bh-*-panel` 关键帧是同一类约定。
//
// ── 2026-10-04 第二笔:吊挂装饰搬进这块 view 之后,出血还要罩住它们 ──────────────
// 用户要求「绳子与面板放在一个进程主体中」。绳身/顶篷/跨缝茎/联机线全部从主窗口文档挪进了
// 秘书自己的文档(只有 `.bhang__crown` —— 绕秘书按钮那一株 —— 留在主窗口,理由见
// butler-hanger.tsx 的 `ButlerVineCrown` 头注)。它们**本来就长在卡外面那道缝里**,
// 所以出血从"够动画走"变成"够动画走 **且** 装到下装饰":
//   · `.bhang__stud`  绳头那颗 5px 的疙瘩,`top: -2px` ⇒ 按钮底边再往上 2
//   · `.blink-cable__wire` 点阵皮的线身,`top: -4px` ⇒ 按钮底边再往上 4(最深的一件)
//   · v3 顶篷:画布 420×230 但 `overflow: visible`,右缘那条垂藤连叶子探到 x≈436 ⇒ 右溢出 16
// 盖住它们要的是「缝(gap)+ 4.5」,**不是**写死的一个数——下面那次回归就是把这个加法焊死成
// 了 `21`(按缝 16.5 算的),吃掉了「缝本身会变」这件事。
//
// ── 2026-10-04 第三笔(回归修复):`top` 必须跟着**真实的 gap** 走,不能焊死 ──────────
// 用户报「绳子顶端的珠子不见了」。查下来:上一版 `top = GAP(21)` 是按 `--bh-top` 的兜底值
// (41.5)反推的「缝 = 16.5」算的,但那只是**没有真实测量时**的兜底假设。真机量到的缝
// (main 进程用 `TOP_MARGIN(58) − 按钮底边` 算、经 `hangerSync` 推过来的那个,不是兜底值)
// 默认态(项目工具条默认打开,不影响按钮位置,但这条路径下实测仍然)普遍落在 22~25 之间
// (皮肤之间还有差 —— 倒影皮的按钮比 selena 矮几像素),没有一个是 16.5。`top = 21` 吃不住
// 「缝 22~25 + 4.5」,stud/wire 的 `-2`/`-4` 就探出了出血区的上沿,被 view 的边缘整个裁掉。
// 治法:把 `gap` 作为参数传进来,`top = gap + STUD_MARGIN`——缝多宽都够盖住探进去的那 4.5。
// 两个调用方(main/butler-view.ts 的 `recompute()`/`showProvisional()`,renderer
// butler-hanger.tsx 的 `applyHangerLocal()`)手头都已经有这个数,不是新增一条数据流。
// 真没有(`attach()` 那一拍,主窗口还没量过按钮)才退回 `GAP_FALLBACK`。

export interface ButlerBleed {
  top: number
  right: number
  bottom: number
  left: number
}

/** 缝到按钮底边再往上盖住 `.bhang__stud`(−2)/`.blink-cable__wire`(−4)需要的余量。 */
const STUD_MARGIN = 4.5
/** 还没量到真实 gap 时的兜底(attach() 那一拍),和 butler-hanger.tsx 的 `BH_GAP_FALLBACK`
 *  保持一致 —— 两处都是「没有真实测量时」的同一个假设,改一处要记得改另一处。 */
const GAP_FALLBACK = 16.5
/** sway 绕支点摆 ±1.5deg 时卡底边扫出的横向最大值:ceil(920 × sin(1.5deg)) + 1。 */
const SWAY_SWING = 26
/** v3 顶篷右缘那条垂藤的溢出量(16),夹到卡到窗口右缘那 14px 的边距上 —— 再大也只是把 view
 *  推出窗口外被裁掉,白赔一条死区。所以认下最外侧那 2px 的裁切。 */
const VINE_SPILL = 14

/**
 * 当前这版落法(`data-hanger-anim`)+ 吊法(`data-hanger`)+ 真实缝宽(`gap`)需要多大的出血。
 *
 * `anim` 认不出来时退回**老的 `butler-summon`**(`translateY(-10px) scale(0.9)`,原点
 * top right)—— 那是没有 `data-hanger-anim` 时 styles.css 真正会跑的那条,不是瞎给一个默认值。
 * 但 `top` 不退回:装饰在不在、跑哪版动画无关,缝那一截始终要留出来。
 *
 * `gap` 缺省或非法(非正数/NaN)时退回 `GAP_FALLBACK` —— 只应该发生在 `attach()` 那一拍,
 * 真机的每一次 `pushHanger()`/`applyHangerLocal()` 都带着量出来的真值。
 */
export function butlerBleedFor(anim: string | undefined | null, style?: string | null, gap?: number | null): ButlerBleed {
  const g = typeof gap === 'number' && Number.isFinite(gap) && gap > 0 ? gap : GAP_FALLBACK
  const top = g + STUD_MARGIN
  const side = style === 'v3' ? VINE_SPILL : 0
  if (anim === 'sway') {
    // 顶上多 2:0% 那一帧除了 translateY(-gap) 还有绕**高于卡顶**的支点做的 scaleY(0.92),
    // 两者叠起来卡的右上角比单纯的 gap 再高约 1.3px(实测几何,见上面那段推导)。
    return { top: top + 2, right: Math.max(SWAY_SWING, side), bottom: 0, left: SWAY_SWING }
  }
  if (anim === 'bounce') return { top, right: side, bottom: 4, left: 0 }
  return { top, right: side, bottom: 0, left: 0 }
}
