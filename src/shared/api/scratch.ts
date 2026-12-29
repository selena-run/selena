// Bridge contract fragment: the `scratch` namespace of window.api. See ./index.ts.
//
// 草稿纸(emacs 的 `*scratch*`)。正文住在**主进程**,不在渲染层 —— 三个理由:
//  ① 它是**全局唯一一份**,跨项目跨窗口都是同一张纸(照 emacs);
//  ② 崩溃恢复要在进程退出前落盘,那只有主进程做得到;
//  ③ 「存成 junk 文件」要写 `~/Documents/`,渲染层沙箱里没有文件系统。

export interface ScratchApi {
  /**
   * 读当前正文。`recovered` = 这一份是从崩溃恢复里捡回来的(**只报一次**,
   * 提示语不该每次打开面板都跳)。
   */
  get: () => Promise<{ text: string; recovered: boolean }>
  /**
   * 写正文。**单向、不等回执** —— 它跟着打字走,每一记按键一趟往返是纯浪费;
   * 而且丢一次不致命(下一次按键就把最新的整份送过去了)。
   * 落盘在主进程那边去抖 5s(见 main/scratch.ts)。
   */
  set: (text: string) => void
  /**
   * 存成一个带时间戳的文件(`open-junk-file`)并**清空草稿纸**。
   *
   * 失败要**说清楚**(`ok:false` + error):用户按这一记就是不想丢东西,
   * 而"存了但其实没存"是最坏的那种失效。
   */
  saveAsJunk: () => Promise<{ ok: true; path: string } | { ok: false; error: string }>
}
