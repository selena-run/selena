// 右侧面板「记忆」那一档的 wire 类型 —— agent 在 harness 家目录下替这个项目攒的那份笔记。
//
// ⚠️ 和 `shared/memory.ts` **不是一回事**。那个是 Selena 自己的长期记忆(主进程持有
//    `userData/memory.json`,设置 → 记忆,条目会被拼进系统提示);这里是 **harness 自己**
//    在磁盘上写的 markdown(`<harness 家目录>/projects/<slug>/memory/*.md`),Selena 只读,
//    连格式都不解析。界面上两处都叫「记忆」,代码里一律按 `notes` / `memory` 区分。
//
// 文件名一律**平铺**、不带目录,绝对路径在主进程一律拒(见 main/notes-ipc.ts 文件头)。

/**
 * 这个项目的记忆处在哪一档 —— 面板据此说实话,三档是三句不同的话:
 *   · `dir === null`            问不出目录(项目不认识 / 这个 harness 没有这回事)
 *   · `dir` 有值 + `!exists`    有这回事,但还一条都没写过 —— 她记下第一条就有了
 *   · `dir` 有值 + `exists`     真有东西
 *
 * ⚠️ 合并成「list 回空数组」的坏法同 `VerifyState`:第二档画出来是一张空清单,读起来像
 *    「记过但全丢了」。那是假话,而且不报错。
 */
export interface NotesState {
  /**
   * 记忆目录的绝对路径,null = 没有这回事。
   *
   * ⚠️ 这条路径在**代码所在的那台机器**上:远程项目指的是 VM 里的
   *    `~/.claude/projects/<slug>/memory`,本机项目才是这台 mac 上的。界面上照字面显示没
   *    问题(title),但**别拿它去 `fs.read`** —— 读哪台机器由 `notes.read` 自己分流。
   */
  dir: string | null
  /** 那个目录此刻存在吗。`dir` 为 null 时恒 false。 */
  exists: boolean
}
