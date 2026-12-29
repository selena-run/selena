// magit 的 `$`(process buffer)的线格式 —— 每一条真正跑过的 git。
//
// 产出在 main/git-proc-log.ts(挂在 git-run 那个唯一的咽喉上),消费在代码库管理面板。

export interface GitProcEntry {
  /** 进程内单调,**永不重置**。界面拿它做增量拉取的游标。 */
  seq: number
  /** epoch ms。 */
  at: number
  /** 触发它的 IPC 通道('git:status' / 'git:apply-selection' …)。 */
  channel: string
  /**
   * 一次**逻辑操作**的分组 id。
   *
   * 一次 repo-state 刷新是 4~6 条命令,`$` 里要能按这个折成一组 —— 否则面板上是一片
   * 分不出批次的流水,而"刚才那一下发生了什么"正是它存在的理由。
   */
  opId: string
  projectId: string
  /** 仓库根的**绝对路径**。刻意不脱敏 —— 本地路径正是要给他看的(纪律②)。 */
  cwd: string
  /** 逐字的参数数组(已脱敏)。面板直接显示它。 */
  argv: string[]
  /** 用的哪套环境:'plain' / 'net' / 'no-edit' / 'net-no-edit'。**只记类别不记内容** ——
   *  git 的 env 继承整个 process.env,记下来等于把所有 token 落进内存环。 */
  envKind: string
  /**
   * 这次**真用的**墙钟上限(毫秒)。
   *
   * ⚠️ 记实际值而不是那个常量:推送可能是 300s 不是 25s,而 classifyNet 已经为「两处各写
   * 一遍那个三元表达式」栽过一次(报出「等了 300 秒」而其实 25 秒就被掐了)。
   */
  timeoutMs: number
  /** 墙上时间(毫秒)。 */
  ms: number
  /** 退出码;被信号杀掉或没起来时 null。 */
  code: number | null
  signal: string | null
  timedOut: boolean
  bufferOverflow: boolean
  /**
   * ⚠️ `*Bytes` 是**完整长度**,`*Head` 只是头部。两者都要:「输出有 3 MB 但我只给你看
   * 前 4 KB」和「输出就这么点」必须分得开。
   */
  stdoutBytes: number
  stdoutHead: string
  stderrBytes: number
  stderrHead: string
  /** 喂进去的 stdin(apply 的补丁 / commit -F - 的信息)。排查 hunk 暂存唯一有用的物证。 */
  stdinBytes?: number
  stdinHead?: string
  /**
   * 脱敏动过手。
   *
   * ⚠️ 必须报出来:「本来就没有 token」和「被抹掉了」不能长得一样 —— 否则看到 `***` 的人
   * 分不清那是凭据还是命令本来就长那样。
   */
  redacted: boolean
}

export interface GitProcPage {
  entries: GitProcEntry[]
  /** 当前最新序号 —— 界面拿它当下一次的游标(即便这次一条都没有)。 */
  latest: number
  /** 这一页被 `limit` 截掉了头。**必须说出来**,同 LogPage.truncated。 */
  truncated: boolean
}
