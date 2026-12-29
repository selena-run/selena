import { afterAll } from 'vitest'

// 单测的环境地基 —— 每个 worker 起来之前先跑一遍这一份。
//
// ⚠️ 抹掉 `CLAUDE_CONFIG_DIR`(2026-09-04 踩到,而且踩得很险)。
//
// `transcript-dir.ts` 的 `claudeHomeDir()` 是这么算的:
//
//     process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude')
//
// env 那一支**优先级高于 homedir**。而 transcript / transcript-migrate / projects 这几组
// 测试是靠 `vi.mock('node:os', …)` 把 homedir 换成临时目录来做隔离的 —— 环境里一旦有这个
// 变量,那个桩**整个被绕过去**,被测代码转头去读真实的 Claude 家目录。
//
// 怎么撞上的:`run_on_host` 那条通道的命令是 **Selena 主进程**派生的,而主进程启动时
// `claude-auth.ts` 的 `initClaudeConfigDir` 把这个变量钉成了 `userData/claude-home`,
// 子进程一路继承。于是同一份代码在 VM 里全绿(没这个变量)、在 mac 上 38 条红、而经 launchd
// 派出去的那份又全绿(launchd 的 env 是干净的)—— 三个环境三种结果,而且失败集合互不重叠,
// 查起来非常费劲。
//
// 但真正的理由不是"测试会红",是**测试会读写你真实的会话历史**:`transcript-migrate.test.ts`
// 里那几条叫「真的搬」「搬空之后源目录被收掉」的,是真的 `renameSync` + `rmSync`。这次没出事
// 靠的是两件运气 —— 夹具用的是合成路径(`/Users/me/workspace/proj`),真实的 20 个 slug 里
// 恰好没有它;以及 `fixHistoryProject` 里那道 `changed === 0` 早返回,让 `history.jsonl` 一个
// 字节没动(实测 mtime 停在 09-02 18:39:45)。**指望运气不是机制。**
//
// 抹掉之后 `claudeHomeDir()` 退回 `homedir()/.claude`,而那正是各组测试桩住的那一支。
// 反过来依赖这个变量的只有 `claude-auth.test.ts:113`,它自己设自己删,在这之后跑,不受影响。
delete process.env['CLAUDE_CONFIG_DIR']

// 带 DOM 的测试文件收尾时多等一个宏任务,让已经排上的 0ms 定时器在 jsdom 拆掉**之前**跑完。
// 不等的话它们偶尔落在拆掉之后(`echo.ts` 说完一句话要延一拍才挂监听),报 `window is not defined` ——
// 每条用例都是绿的,整趟却以失败退出,而且只在机器忙时出现。
// 先存下真的 setTimeout:用例可能正开着假时钟,那样等的是一个永远不会到的点。
const realSetTimeout = globalThis.setTimeout
afterAll(async () => {
  if (typeof window !== 'undefined') await new Promise((r) => realSetTimeout(r, 0))
})
