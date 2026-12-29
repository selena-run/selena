// 壳的兜底 + 真机读数。
//
// ⚠️ **那 50px 空白最终不是在这里解决的,是在 index.html 里** —— 第六版把 `viewport-fit=cover`
//    去掉,安全区还给 iOS。理由、以及为它失败的四条路,全写在那个 meta 上面。**这个文件里
//    曾经有过的 `--vvh` / 抖 meta / 拉高壳 / `reloadOnce` 全部删净了,别再加回来。**
//
// 现在这里剩三件事:
//  ① **文档永远不该滚**(壳是 fixed 的)。iOS 给输入框让位时会去滚布局视口,收起键盘后
//     **不一定滚回来** —— 那时整屏上移、底下露白,而且触摸坐标跟着错位(用户报的"上下滑动
//     没效果、过一会儿又好了"就是这个)。见到 scrollY 非 0 就归零。
//  ② **键盘弹起时把壳收紧**(`--kb`,见下面 `keyboardInset`)。这是①的**另一半**:守住"文档
//     不该滚"就等于把 iOS 那套"滚一下让输入框露出来"的补偿掐掉了,于是必须由我们自己让位 ——
//     不让位,输入框和底部导航就压在键盘底下(用户报:PWA 里键盘一弹看不见输入框)。
//  ③ **`#dbg` 真机读数**。这类毛病在电脑上复现不出来(CDP 伪装不出 display-mode: standalone,
//     更伪装不出 iOS 的软键盘),所以留一块能截图的读数 —— 长按顶栏 0.7 秒调出来
//     (装到主屏之后没有地址栏,`#dbg` 加不上去)。`shortBy` 现在**只服务于它**:视口和屏幕
//     差多少,一眼就看得见 —— 万一那条空白还在,这个数就是下一步的判据。

import { nearBottom } from './chat-view'

/** 文档滚出去多少算"被 iOS 挪过"(1px 的抖动不算)。 */
const SCROLL_EPS = 1

/**
 * 可视视口比窗口矮多少才算"软键盘弹起来了"(而不是别的什么在占地方)。
 *
 * 软键盘最矮的形态(横屏 iPhone)约 200px,竖屏 330px 上下;误伤源都远低于这个数:
 * Safari 的折叠工具栏 60~90px、候选词条 40px 上下。卡在 120px 是留了一倍余量。
 *
 * ⚠️ **已知有一种不管**:接了蓝牙/硬件键盘时 iOS 只留一条 ~55px 的辅助栏,够不到这个阈值 ——
 * 那时输入框会被那条挡住一点。宁可漏掉它,也不能把 Safari 的工具栏误判成键盘 —— 那会在浏览器
 * 里凭空多出一条空白,而"底下凭空一条空白"正是这一带栽过六次的那个毛病。
 */
const KB_MIN = 120

/**
 * 聚焦之后等多久再补量一次键盘(ms)。
 *
 * iOS 报键盘这件事**不可靠**:`visualViewport` 的 resize 有时在键盘动画中途拿旧值触发、
 * 偶尔一次都不报(尤其从别的 app 切回来、或键盘换布局那几下)。而"漏一次就永久错着"正是
 * 这一带最贵的失效模式,所以聚焦之后无条件补量一次。350ms ≈ iOS 键盘上滑动画(~250ms)
 * 再留一档余量。
 */
const KB_SETTLE = 350

/** 这个元素是不是能打字的框(= 键盘此刻大概率是弹着的)。 */
function isTextField(el: Element | null | undefined): boolean {
  const tag = el?.tagName ?? ''
  return tag === 'INPUT' || tag === 'TEXTAREA'
}

/**
 * 软键盘吃掉了底下多少像素(0 = 没弹 / 量不出来)。
 *
 * ⚠️ **为什么这件事必须 JS 来做。** index.html 那句 `interactive-widget=resizes-content` 的
 * 意思正是"键盘弹起时压缩**布局视口**" —— 真压缩的话,壳(`position:fixed; inset:0`)自己
 * 就跟着收紧,一行 JS 都不用写。**但 WebKit 至今没实现它**(bug 259770,只在 Safari Tech
 * Preview 的 feature flag 里;那条 meta 上面原来写着"iOS 17 起支持",是错的)。iOS 的实际
 * 行为是:布局视口一点不动,只把**可视视口**压矮,再靠"滚一下"把输入框顶出来 —— 而滚这条路
 * 被①掐掉了(也必须掐:它收起键盘后不保证滚回来)。两头一夹,输入框就永久压在键盘底下。
 *
 * 参照取 `innerHeight` 而**不是** `documentElement.clientHeight`:两者在 standalone 里一样,
 * 但在**浏览器**里 clientHeight 是"工具栏展开时"的大视口、不跟着工具栏收放走 —— 拿它当参照
 * 会把那 60~90px 工具栏一起算进"键盘"里。
 *
 * 三道闸:
 *  · **捏合放大不算**:`scale > 1` 时可视视口本来就小一圈,那是人自己放大的。
 *  · **`offsetTop` 要扣掉**:iOS 真会把可视视口整体下移(捏合、或它自己那套补偿),那时底下
 *    剩的空间比 `innerHeight - height` 还要少。
 *  · **KB_MIN**:见上。
 *
 * 反过来的安全性:Android Chrome 认 `resizes-content`,那儿布局视口真的会缩、`innerHeight`
 * 跟着缩 → 差值算出来 ~0 → 这里不动手,不会和它叠着收两遍。
 */
export function keyboardInset(win: Window): number {
  const vv = win.visualViewport
  if (!vv) return 0
  if ((vv.scale ?? 1) > 1.01) return 0
  const kb = Math.round(win.innerHeight - vv.height - vv.offsetTop)
  return kb >= KB_MIN ? kb : 0
}

/**
 * 布局视口比屏幕矮多少之内,才认定是"启动时报短了"。
 *
 * 上限卡在这儿是为了**把键盘排除掉**:软键盘至少 250px,弹起时布局视口的缩水远超这个数
 * (而那时的缩水是对的,不该去纠正)。用户实测那一次差 52px。
 */
const SHORT_MAX = 140

/**
 * 布局视口比屏幕矮多少(0 = 不矮 / 不该管)。**现在只给读数用**,不再驱动任何布局 ——
 * 驱动布局的那四版全部失败了(见 index.html 里 viewport meta 上面那段)。
 *
 * 判据用 `screen.height` —— 它是**唯一不跟着这次缩水一起变**的参照(innerHeight、svh、
 * visualViewport 在这个故障里全是那个错的值,拿它们互相验等于自证)。
 *
 * 三道闸,少一道就会误伤:
 *  · **只在 standalone**:浏览器里窗口本来就比屏幕矮(地址栏/工具栏),差值是正常的。
 *    用户实测也正是"浏览器从不出现、PWA 30~50%"。
 *  · **只在整宽窗口**(`innerWidth === screen.width`):iPad 分屏、横屏下某些 iOS 版本
 *    `screen` 不跟着转 —— 那时宽度对不上,一律不管。
 *  · **没有输入框被聚焦**:键盘弹起时缩水是对的。SHORT_MAX 是第二道保险。
 */
export function shortBy(win: Window): number {
  if (!win.matchMedia('(display-mode: standalone)').matches) return 0
  const s = win.screen
  if (!s || win.innerWidth !== s.width) return 0
  if (isTextField(win.document.activeElement)) return 0
  const gap = s.height - win.innerHeight
  return gap > 1 && gap <= SHORT_MAX ? gap : 0
}

/**
 * 兜底 + 读数。返回摘监听的函数(测试用;运行时这页活到进程结束)。
 *
 * 非 standalone 也开:①那条规矩在浏览器里同样成立(壳是 fixed 的,文档不该滚)。
 */
export function guardViewport(win: Window = window): () => void {
  const doc = win.document
  const reset = (): void => {
    // ⚠️⚠️ **正在打字就一律不归零。** 这一条是 2026-08-05 用户实测"键盘弹出后还是看不到
    //    输入框,**要自己向上滑一下**才看得到"补上的 —— 那句"滑一下就看到了"说明 iOS(或他
    //    的手指)确实把内容挪到位过,**是我们又给扯回去了**:键盘弹着的时候 `visualViewport`
    //    的 resize/scroll 一直在报,每报一次这里就把文档拽回 y=0。
    //    归零这条规矩本来是为了收拾"**收起键盘之后**没滚回来"(那时确实是错位),所以把它
    //    限制在"没在打字"的时刻:`focusout` 那一下 `activeElement` 已经是 body,照旧生效 ——
    //    要收拾的那个场景一点没丢。
    if (isTextField(doc.activeElement)) return
    // ⚠️ 只在真滚出去了才动 —— 无条件 scrollTo 会和 iOS 自己的动画打架。
    if (Math.abs(win.scrollY) > SCROLL_EPS) win.scrollTo(0, 0)
  }

  /**
   * 把键盘高度写进 `--kb`(壳靠它收紧,见 style.css 的 `.shell`)。
   *
   * ⚠️ **只在数变了的那一下动手**,而且收紧之后要补两件事 —— 收紧壳会让内容区当场矮一截,
   * 而浏览器不会替你把该看的东西挪回视野里:
   *  · 本来贴在底部的内容区(正在看的那段对话)要重新贴回底部 —— 判据借 chat-view 的
   *    `nearBottom`,**不在这儿再写一遍**"算不算在看底部"(那种副本会慢慢漂开)。
   *    ⚠️ 必须在改 `--kb` **之前**问,之后 clientHeight 已经变了。
   *  · 聚焦的输入框如果在内容区**里面**(秘书的草稿框、待办详情里那几格),它可能整个
   *    在视野之外 —— `block:'nearest'` 让它露出来,已经露着的就是空操作。
   *    语音那条输入框在内容区外面(壳的一格),收紧之后自然就在键盘上面,不靠这一句。
   */
  let lastKb = -1
  const syncKb = (): void => {
    const kb = keyboardInset(win)
    if (kb === lastKb) return
    const pane = doc.querySelector('.pane') as HTMLElement | null
    const stick = pane ? nearBottom(pane) : false
    const style = doc.documentElement.style
    if (kb > 0) style.setProperty('--kb', `${kb}px`)
    else style.removeProperty('--kb')
    lastKb = kb
    if (kb === 0) return
    if (pane && stick) pane.scrollTop = pane.scrollHeight
    reveal()
  }

  /** 把聚焦的框拉进视野。已经露着的就是空操作 —— `nearest` 不会白挪一下。 */
  const reveal = (): void => {
    const a = doc.activeElement as HTMLElement | null
    if (isTextField(a)) a?.scrollIntoView?.({ block: 'nearest' })
  }

  const sync = (): void => {
    reset()
    syncKb()
  }

  // 聚焦之后补量一次(见 KB_SETTLE)。⚠️ **`reveal()` 要单独叫一遍** —— `syncKb` 在"数没变"
  // 时会直接返回(那是对的:打字时候选词条会让 vv 抖,每抖一次都拉一下就把人正在看的扯走),
  // 而这一次恰恰是"数可能一次都没报过"的那次兜底。
  let settle: ReturnType<Window['setTimeout']> | undefined
  const onFocusIn = (e: Event): void => {
    if (!isTextField(e.target as Element | null)) return
    win.clearTimeout(settle)
    settle = win.setTimeout(() => {
      syncKb()
      reveal() // ⚠️ 变异验证过:去掉这句,「聚焦之后补量一次」那条当场变红
    }, KB_SETTLE)
  }
  win.addEventListener('focusin', onFocusIn)

  // `focusout` 是关键的那一个:iOS 正是在输入框失焦、键盘收起时把文档留在挪过的位置上。
  // 其余几个是"回到前台/转屏/可视视口变了"这些同样会暴露错位的时刻。
  // 键盘的两次(弹起/收起)都由 `visualViewport` 的 resize 报出来 —— iOS 上**只有它报**,
  // window 的 resize 在键盘弹起时根本不发(布局视口没变)。

  const on = ['focusout', 'orientationchange', 'pageshow', 'resize'] as const
  for (const t of on) win.addEventListener(t, sync)
  doc.addEventListener('visibilitychange', sync)
  win.visualViewport?.addEventListener('resize', sync)
  win.visualViewport?.addEventListener('scroll', sync)
  sync()

  // 读数面板的两个入口。⚠️ **长按那个是必需的**:装到主屏之后没有地址栏,`#dbg` 根本
  //    加不上去 —— 而这块毛病恰恰只在装到主屏之后才出现(第一版只做了 #dbg,等于把工具
  //    放在了它唯一用不上的地方)。
  let stopDbg = win.location.hash.includes('dbg') ? mountDebug(win) : null
  // `win.setTimeout` 在 DOM 里返回 number(不是 node 的 Timeout)—— 用它自己的返回类型。
  let press: ReturnType<Window['setTimeout']> | undefined
  const down = (e: Event): void => {
    if (!(e.target as HTMLElement | null)?.closest?.('.topbar')) return
    press = win.setTimeout(() => {
      stopDbg?.()
      stopDbg = stopDbg ? null : mountDebug(win)
    }, 700)
  }
  const up = (): void => win.clearTimeout(press)
  doc.addEventListener('touchstart', down, { passive: true })
  doc.addEventListener('touchend', up, { passive: true })
  doc.addEventListener('touchmove', up, { passive: true })

  return () => {
    for (const t of on) win.removeEventListener(t, sync)
    win.removeEventListener('focusin', onFocusIn)
    win.clearTimeout(settle)
    doc.removeEventListener('visibilitychange', sync)
    doc.removeEventListener('touchstart', down)
    doc.removeEventListener('touchend', up)
    doc.removeEventListener('touchmove', up)
    win.visualViewport?.removeEventListener('resize', sync)
    win.visualViewport?.removeEventListener('scroll', sync)
    win.clearTimeout(press)
    stopDbg?.()
    // ⚠️ 摘监听必须连 `--kb` 一起收走 —— 留着它就是一条谁也不会再更新的死内边距
    //    (壳永久矮一截、底下一条空白,和这一带栽过六次的那个毛病长得一模一样)。
    doc.documentElement.style.removeProperty('--kb')
  }
}

/**
 * 真机读数面板(URL 里带 `#dbg` 才挂)。
 *
 * 为什么值得进仓库:壳短一截、滑不动这类毛病**只在真机的 standalone 里出现**,而那儿没有
 * DevTools。有这一块之后,"下次再遇到截个图"就是一条确定的取证路径。
 */
function mountDebug(win: Window): () => void {
  const box = win.document.createElement('div')
  box.className = 'dbg'
  win.document.body.appendChild(box)

  const paint = (): void => {
    const vv = win.visualViewport
    const cs = win.getComputedStyle(win.document.documentElement)
    const shell = win.document.querySelector('.shell')
    box.textContent = [
      `inner ${win.innerWidth}×${win.innerHeight} dpr${win.devicePixelRatio}`,
      // ★ 这两行才是这次要判的:layout = 布局视口(壳的高度就等于它),screen = 屏幕。
      //   两者差多少,就是底部那条空白有多高。
      `layout ${win.document.documentElement.clientWidth}×${win.document.documentElement.clientHeight}`,
      `screen ${win.screen?.width}×${win.screen?.height} avail ${win.screen?.availHeight} · focus ${win.document.activeElement?.tagName ?? '-'}`,
      `SHORT BY ${shortBy(win)}px`,
      `vv ${Math.round(vv?.width ?? 0)}×${Math.round(vv?.height ?? 0)} top${Math.round(vv?.offsetTop ?? 0)} scale${(vv?.scale ?? 1).toFixed(2)}`,
      // ★ 键盘弹起时要看的就是这一行:kb 是我们量出来的键盘高度,--kb 是真的落到 CSS 上
      //   的那个值。两个数不一致 = 写进去了但样式没吃到(比如 .shell 那条规则被谁盖了)。
      `kb ${keyboardInset(win)}px · --kb ${cs.getPropertyValue('--kb').trim() || '-'}`,
      `scrollY ${Math.round(win.scrollY)} · standalone ${win.matchMedia('(display-mode: standalone)').matches}`,
      `shell ${shell ? Math.round(shell.getBoundingClientRect().height) : '-'} · svh ${cs.getPropertyValue('--probe-svh').trim() || '?'}`,
      `safe ${cs.getPropertyValue('--probe-sat').trim()}/${cs.getPropertyValue('--probe-sab').trim()}`
    ].join('\n')
  }
  paint()
  const t = win.setInterval(paint, 500)
  return () => {
    win.clearInterval(t)
    box.remove()
  }
}
