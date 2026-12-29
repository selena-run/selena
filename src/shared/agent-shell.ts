// ─────────────────────────────────────────────────────────────────────────────
// 「agent 命令用的 shell」—— 设置项的形状与校验(纯函数,两侧共用)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 一个设置,两个读者(都在 mac 主进程):
//   · 本机项目:注入 `CLAUDE_CODE_SHELL`,CLI 的 Bash 工具改用它(`main/model-config.ts`);
//   · run_on_host:宿主上那条脚本改用它执行(`main/harness/host-exec.ts`)。
// 人自己的终端 tab、「运行」按钮、hooks **不读**它 —— 那些是人的 shell,不是 agent 的。
//
// **留空 = 逐字节等同这功能上线前**:不注入环境变量,argv 也不变。
//
// 为什么只认 bash / zsh:CLI 对 `CLAUDE_CODE_SHELL` 的校验就是这两种(它的报错原文是
// `is not a valid bash/zsh path, falling back to detection`)。这边放过一个 CLI 不认的值,
// 本机项目会静默退回自动检测,而设置页上却显示"已生效" —— 那比直接说不行更坏。
// 名字按**精确**匹配(和 `shell-env.ts` 的 `noRcArgs` 白名单同一口径):`bash5` 这种改过名的
// 认不出"别读 rc"该怎么说,宁可在这里就拦下。

/** 设置页 / 两个读者看到的状态。 */
export interface AgentShellState {
  /** 人填的原文(trim 过)。'' = 没配。 */
  path: string
  /** 解析出来的绝对路径。null = 没配,或者配了但不可用(看 `problem`)。 */
  resolved: string | null
  /** 配了但不可用时,给人看的原因。没配 / 可用时为 null。 */
  problem: string | null
}

export interface AgentShellProbe {
  state: AgentShellState
  /** `<shell> --version` 的第一行。只在 resolved 非空且跑通时有。 */
  version?: string
  /** 跑 `--version` 本身失败的原话。 */
  error?: string
}

export const AGENT_SHELL_NAMES = ['bash', 'zsh'] as const

const MAX_LEN = 1024

/** 落盘 / IPC 进来的值归一成一个字符串。坏形状一律当没配。 */
export function coerceAgentShellPath(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const s = raw.trim()
  return s.length > MAX_LEN ? '' : s
}

function baseName(p: string): string {
  return p.split('/').pop() ?? ''
}

export interface ResolveDeps {
  /** 这个绝对路径是不是一个可执行文件。 */
  isExecutable(absPath: string): boolean
  /** 程序名 → 绝对路径(PATH + Homebrew 两个前缀),找不到回 null。 */
  resolveTool(name: string): string | null
}

/**
 * 原文 → 状态。规则照 CLI 那条:绝对路径,或者 PATH 上的程序名;`~` 不展开。
 * 程序名在这里就解析成绝对路径再交出去 —— 两个读者拿到的 PATH 不一定一样(CLI 子进程、
 * 宿主脚本),先解析掉就不存在"设置页说找得到、跑的时候找不到"。
 */
export function resolveAgentShell(raw: unknown, deps: ResolveDeps): AgentShellState {
  const path = coerceAgentShellPath(raw)
  if (!path) return { path, resolved: null, problem: null }
  const bad = (problem: string): AgentShellState => ({ path, resolved: null, problem })

  if (path.startsWith('~')) return bad('不展开 ~,请写绝对路径(如 /opt/homebrew/bin/bash)')
  const name = baseName(path)
  if (!(AGENT_SHELL_NAMES as readonly string[]).includes(name)) {
    return bad(`只支持 bash 或 zsh(Claude Code 只认这两种),这里是「${name || path}」`)
  }
  if (path.startsWith('/')) {
    return deps.isExecutable(path) ? { path, resolved: path, problem: null } : bad('这个路径不存在,或者不可执行')
  }
  if (path.includes('/')) return bad('要么写绝对路径,要么只写程序名(bash / zsh),不支持相对路径')
  const found = deps.resolveTool(path)
  return found ? { path, resolved: found, problem: null } : bad(`PATH 和 Homebrew 目录里都找不到 ${path}`)
}

/**
 * run_on_host 输出第一行的那句提示(配了但不可用时)。**不许静默退回** —— 人配了 bash、
 * 这一趟实际跑在 zsh 里,输出里得看得出来,不然 zsh 的报错会被读成"bash 也这样"。
 */
export function agentShellFallbackNote(state: AgentShellState): string | null {
  if (!state.path || state.resolved) return null
  return `selena: 设置里的 agent shell(${state.path})不可用:${state.problem ?? '原因未知'}。这一趟改用 $SHELL。`
}

/**
 * 把上面那句话变成脚本的第一行(`printf '%s\n' '<原文>'`)。人填的路径里什么字符都可能有,
 * 按 POSIX 单引号规则转义(`'` → `'\''`),zsh / bash / sh 都认。没有要说的回 ''。
 */
export function agentShellNoteLine(state: AgentShellState): string {
  const note = agentShellFallbackNote(state)
  if (!note) return ''
  return `printf '%s\\n' '${note.replace(/'/g, `'\\''`)}'\n`
}
