// Bridge contract fragment: the `gesture` namespace of window.api. See ./index.ts.

/**
 * macOS 的鼠标/触控板手势里,**渲染层自己收不到**的那一类(2026-09-09)。
 *
 * 为什么要过一趟 IPC:双指轻点(smart zoom)在 macOS 上是 `NSEventTypeSmartMagnify`,
 * Chromium 翻成 blink 的 `kGestureDoubleTap` —— 它**没有对应的 DOM 事件**,页面侧一个
 * 监听器都挂不上。整段理由(以及"横扫为什么不在这个命名空间里")在 main/gestures.ts 的
 * 文件头。
 *
 * ⚠️ **横扫为什么最终也在这里**(2026-09-09 第二版):第一版让主进程直接 `fireAction` 那对
 *   跳转环动作(`shortcut:jump-back` / `shortcut:jump-forward`),理由是"同一件事别修第二
 *   条路"。那个理由本身没错,但它答的是**另一个问题** —— 用户要的是「横扫只在预览里前进
 *   后退」,而"指针压着的是不是一块预览面板"主进程压根答不出来(那几块面板是 DOM,不是
 *   原生视图)。所以这一版把**方向**送到渲染层,由它按指针位置决定要不要动;真要动的时候
 *   调的仍然是跳转环那**同一个**入口(App.tsx 里的 `jumpStep`,和 ⌥, / ⌥.、md 工具条那两颗
 *   箭头共用),所以"两条路分叉"这件事并没有发生。
 */
export interface GestureApi {
  /**
   * 双指轻点了一下 —— 「把指针底下那块内容放大一档 / 还原」。
   *
   * **载荷是空的**:事件里没有坐标(Electron 只把 `type`/`modifiers` 转成 JS,几何量只在
   * 鼠标类事件上有),所以"点在哪块面板上"由渲染层拿**自己记的最后一次指针位置**去判,
   * 见 renderer/gesture-zoom.ts。
   */
  onDoubleTap: (callback: () => void) => () => void
  /**
   * 横扫了一下 —— `'back'` = 右扫、`'forward'` = 左扫(判据在 shared/gestures.ts)。
   *
   * ⓘ 收到**不等于**该动:只有指针压在一块预览面板上才算,否则一个字都不做(在对话上横扫
   *   时人的眼睛在对话上,悄悄把他跳到别处比一记哑火更糟)。
   * ⓘ 右侧那块原生 site 预览上的横扫**不会到这儿** —— 主进程先按指针位置问过它自己的
   *   浏览历史了(main/preview.ts 的 `navAt`)。
   */
  onSwipe: (callback: (nav: 'back' | 'forward') => void) => () => void
}
