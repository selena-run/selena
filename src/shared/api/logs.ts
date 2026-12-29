// Bridge contract fragment: 运行日志(设置→日志)。只读 + 一个清空。
// 形状与筛选判据在 ../logs.ts(纯函数,两端共用)。

import type { LogEntry } from '../logs'

export interface LogPage {
  entries: LogEntry[]
  /** 当前最新序号 —— 下一次 `list({ since })` 用它当游标。 */
  latest: number
  /** 被 `limit` 截掉了头。界面必须说出来:「只显示最近 N 条」和「一共就这么多」长得一模一样。 */
  truncated: boolean
  /** 本次运行的起点序号:`seq > bootSeq` 就是这次启动之后的。 */
  bootSeq: number
  /** 本次运行的起点时刻(epoch ms)。 */
  bootAt: number
}

export interface LogsApi {
  /**
   * 取一页。
   *  · `scope: 'boot'` = 只要本次启动之后的(界面默认);
   *  · `scope: 'all'` / 都不给 = 盘上那份的尾巴,含上一次运行留下的;
   *  · `since` = 只要更新的那些(跟随轮询走这条,优先于 `scope`)。
   */
  list: (opts?: { since?: number; limit?: number; scope?: 'boot' | 'all' }) => Promise<LogPage>
  /** 清掉盘上那份(含滚存的 .1)。序号不回退。 */
  clear: () => Promise<{ ok: boolean }>
  /** 日志文件的绝对路径。 */
  path: () => Promise<string>
  /** 在访达里选中它;返回那条路径。 */
  reveal: () => Promise<string>
}
