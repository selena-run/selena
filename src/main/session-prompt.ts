// ─────────────────────────────────────────────────────────────────────────────
// 主对话的系统提示拼装(本机会话,**跟引擎无关**)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 原来住在 agent.ts 里,只有 Claude 会话在用;Codex 会话的装配处(codex-local.ts 的
// buildCodexLocalDriver)没传 `developerInstructions`,Selena 的说话口径、画图规矩、记忆块在 Codex
// 下全部缺席,而界面上看不出来(optimization-review-2026-12-22.md 0-1)。搬到这里两边共用一份。
//
// 和 agent-system-prompt.ts 的分工:那份是 **electron-free** 的纯文本常量(colima 节点 bundle 也读);
// 这份要读 mac 侧的记忆存储(memoryBlockFor),所以不能并进去。

import { CODEX_SUDO_GUIDE, CURSOR_SUDO_GUIDE, GENERAL_SYSTEM_APPEND, SELENA_SYSTEM_APPEND } from './agent-system-prompt'
import { memoryBlockFor } from './memory'
import type { MemoryScope } from '../shared/memory'

/**
 * Compose the system-prompt append: Selena rules + the user's remembered facts
 * (cross-session memory — settingSources:[] means no CLAUDE.md, so this is the only
 * channel). Rebuilt **per session**, never per turn: the append is part of the system
 * prompt, and changing it busts the prompt cache.
 *
 * `general` picks the neutral daily-workspace framing over the website-build one.
 * `projectId` widens the memory scope to that project's own facts (`project:<id>`) on top
 * of the global ones — so "这个项目用 pnpm" reaches this session but not the 秘书's.
 *
 * `secrets`:只有这段会话真的挂了 `request_secret` 才讲密钥规矩(ACP 恒为 false:值送不进它的命令,讲了等于
 * 许诺一个必被拒的工具)。`'codex'` / `'cursor'` = 只有 shell 命令拿得到值的那一版。
 */
export function systemAppend(general: boolean, projectId?: string, secrets: boolean | 'codex' | 'cursor' = false): string {
  const base = general ? GENERAL_SYSTEM_APPEND : SELENA_SYSTEM_APPEND
  const scopes: MemoryScope[] = projectId ? ['global', `project:${projectId}`] : ['global']
  const memory = memoryBlockFor(scopes)
  return [base, MEMORY_TOOL_GUIDE(Boolean(projectId)), ...(secrets ? [secrets === 'codex' ? CODEX_SECRET_GUIDE : secrets === 'cursor' ? CURSOR_SECRET_GUIDE : SECRET_TOOL_GUIDE] : []), ...(memory ? [memory] : [])].join('\n\n')
}

/**
 * 告诉主对话它有记忆与查历史这几个工具。
 *
 * ⚠️ **这几行不是可选的**:`buildMcpServers()` 给**每个**会话都注入了进程内的 `selena` server,
 * 所以主对话一直拿得到 `remember`/`recall`/`forget`/`search_history` —— 但系统提示里一个字没提,
 * 于是它永远不会去用。"有这个工具"和"知道有这个工具"是两件事,后者才决定功能是否存在。
 * Codex 会话经 local-session-mcp.ts 挂的是同一个 `selena` server(buildInProcessMcpServers)。
 *
 * `inProject` 决定要不要讲项目作用域:日常工作台没有项目,讲了她只会去试一个必被拒的参数
 * (同秘书那边"提示不许许诺被拒工具"的纪律)。
 */
const MEMORY_TOOL_GUIDE = (inProject: boolean): string =>
  [
    '你还有两类跨会话的工具(它们属于 Selena 自己,调用会走一次确认):',
    '- **长期记忆**:`mcp__selena__remember` 把长期有效的事实/偏好记下来,以后每次对话都会自动想起。' +
      '用户说「记住…」「以后都…」时就记(`basis` 填 `user-said`);你自己推断出来的填 `inferred`(会先等用户过目)。' +
      (inProject
        ? '和**这个项目**有关的约定(用哪个包管理器、代码风格、部署命令)填 `scope:"project"`;关于用户本人的填 `scope:"global"`。'
        : '这段对话不属于任何项目,所以只用 `scope:"global"`。') +
      '查用 `mcp__selena__recall`,用户说「那条不对」用 `mcp__selena__forget`(归档,可找回)。' +
      '**不要**拿它记待办、记一次性的临时信息、或记你自己的推理过程。',
    '- **翻以前的对话**:`mcp__selena__search_history`(本机索引,不联网)。用户问「这问题上次怎么解决的」' +
      '「我之前让你做的那个 X」时**先查再答**,别直接说"我不记得"。它说查不了的时候如实转告 —— ' +
      '**「查不了」不等于「没这回事」**。'
  ].join('\n')

/**
 * 密钥句柄的规矩(设计文档)。只在这段会话真的挂了 `request_secret`
 * 时才讲 —— 不在 agent-system-prompt.ts 里:VM 侧的收窄 driver 也读那份,而它没有这个工具。
 *
 * ⚠️ 「不要用 osascript / read -s / sudo -S 自己收密码」那一句是这个功能的起因:没有这条规矩时,
 *    模型会自己弹一个系统密码框,值直接进了它看得见的 shell 变量。
 */
const SECRET_TOOL_GUIDE = [
  '凭据(密码、token、API key、私钥)**一律**用 `mcp__selena__request_secret` 向用户要:用户在专门的卡片里粘贴,你只拿到名字,值不进对话。',
  '- **不要**让用户把凭据贴进对话;**不要**用 osascript 弹窗、`read -s`、`sudo -S`、expect 之类自己收密码。本机 `sudo` 直接写,Selena 有自己的管理员密码卡片。',
  '- Bash 里用环境变量 `"$SELENA_SECRET_<名字>"`(带双引号);**只有命令文本里直接写出这个变量名的那条命令才会被注入值**,脚本要用就在命令行上传进去:`TOKEN="$SELENA_SECRET_<名字>" ./deploy.sh`。Write/Edit/其它工具的参数里写 `{{secret:<名字>}}`,执行前替换。两种写法别混:Bash 里写 `{{secret:…}}` 会被拒。',
  '- 用户消息里的 `⟦secret:<名字>⟧` 表示用户已经通过卡片提供了这个密钥,直接按上面的写法用,不必再要。',
  '- 引用了密钥的那次调用、以及读写过它的文件时,输出里的值会被遮成 `«secret:<名字>»` —— 那是被遮住的值,不是可以再写回参数的占位符;不要试图还原、打印或回显值(`echo`、`env`、`cat` 写过它的文件)。',
  '- 需要把凭据落盘时(写 .env、配置文件),先说清写到哪里;能用环境变量传就别落盘。'
].join('\n')

/** 只有 shell 命令拿得到值的引擎共用的那几条(没有 `{{secret:…}}` 替换)。`noSubst` = 不替换的是哪些工具。 */
const shellSecretGuide = (noSubst: string, extra: string[]): string => [
  '凭据(密码、token、API key、私钥)**一律**用 selena 的 `request_secret` 工具向用户要:用户在专门的卡片里粘贴,你只拿到名字,值不进对话。',
  '- **不要**让用户把凭据贴进对话;**不要**用 osascript 弹窗、`read -s`、`sudo -S`、expect 之类自己收密码。',
  `- shell 命令里用环境变量 \`"$SELENA_SECRET_<名字>"\`(带双引号);**只有命令文本里直接写出这个变量名的那条命令才会被注入值**,脚本要用就在命令行上传进去:\`TOKEN="$SELENA_SECRET_<名字>" ./deploy.sh\`。${noSubst}的参数里**不会**替换,要写进文件就用 shell 重定向:\`printf '%s' "$SELENA_SECRET_<名字>" > 文件\`。`,
  '- 用户消息里的 `⟦secret:<名字>⟧` 表示用户已经通过卡片提供了这个密钥,直接按上面的写法用,不必再要。',
  '- 引用了密钥的那条命令、以及读写过它的文件的命令,输出里的值会被遮成 `«secret:<名字>»` —— 那是被遮住的值,不是可以再写回参数的占位符;不要试图还原、打印或回显值。',
  '- 需要把凭据落盘时(写 .env、配置文件),先说清写到哪里;能用环境变量传就别落盘。',
  ...extra
].join('\n')

/**
 * Codex 版(harness/codex/codex-secrets.ts)。命令默认在沙箱里,本机 sudo 要模型自己申请提权才跑得起来 ——
 * 不申请的话 sudo 直接报「no new privileges」,密码卡根本不会弹。
 */
const CODEX_SECRET_GUIDE = shellSecretGuide('apply_patch 和其它工具', [`- ${CODEX_SUDO_GUIDE}`])

/**
 * Cursor 版(harness/cursor/cursor-secrets.ts)。命令不在沙箱里,sudo 直接写就行。
 * 它的读文件 / 搜索工具在工作区里不来问、输出也改不了,只能靠这里讲。
 */
const CURSOR_SECRET_GUIDE = shellSecretGuide('改文件和其它工具', [
  '- 写过密钥的文件**不要**用读文件、搜索工具去看(那里的输出遮不住,值会进对话);要看就用 shell 命令。',
  '- 引用了密钥的命令单独在一个子 shell 里跑,里面的 `cd` 和设的变量不会留到下一条。',
  `- ${CURSOR_SUDO_GUIDE}`
])
