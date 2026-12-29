// 能力 `agent.read`:替插件开一段**只能看代码**的 AI 会话,回它最后那段话。
//
// 模型手里只有下面这五个工具(git-ipc/project-code.ts),内建工具一个不留 —— 它读到的代码、提交说明都是外来的
// 内容,里面真写了「去执行某条命令」,它也没有东西可执行。它的回答对插件来说只是一段文字,做什么由插件的代码定。
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { askOnce } from '../ask-once'
import { openProjectCode, type ProjectCode } from '../git-ipc/project-code'
import { effectiveAccount, modelUnconfiguredWarning } from '../model-config'
import { isOpusOrBetter, pluginModelDefault } from '../../shared/agent-choices'

/** 插件认这几个字(见 src/plugin-api),改了要一起改。 */
const NO_OPUS = '用不了 Opus'
const SERVER = 'code'
const TURNS_MAX = 40
/** 一次会话总共读多少字。到了就让它按已经看到的下结论。 */
const TOTAL_MAX = 600_000

export interface AgentReadRequest {
  projectId: string
  prompt: string
  /** 要用到的提交。本地缺了直接报错,不开会话。 */
  revs: string[]
  /** 哪个插件。用户可能给它单独选了模型。 */
  plugin: string
  /** 它的清单说默认用 Opus。缺席 = 默认跟「插件」那一格。 */
  agentModel?: 'opus'
  timeoutMs: number
  signal: AbortSignal
  /** 正在看什么,给人看的一句。 */
  onProgress: (text: string) => void
}

interface CodeTool {
  name: string
  description: string
  shape: z.ZodRawShape
  say: (a: Record<string, unknown>) => string
  run: (code: ProjectCode, a: Record<string, unknown>) => Promise<string>
}

const REV = z.string().describe('提交号、分支名或标签')
const base = (p: unknown): string => String(p).split('/').filter(Boolean).at(-1) ?? ''

export const CODE_TOOLS: CodeTool[] = [
  {
    name: 'read_file',
    description: '看某个提交里的一个文件,带行号。一次最多 400 行。',
    shape: { rev: REV, path: z.string().describe('从仓库根写起的路径'), from: z.number().int().optional().describe('从第几行看起,缺省 1') },
    say: (a) => `看 ${base(a.path)}`,
    run: (c, a) => c.file(a as Parameters<ProjectCode['file']>[0])
  },
  {
    name: 'search',
    description: '在某个提交的全部文件里搜一行内容(扩展正则)。回「文件:行号:内容」。',
    shape: { rev: REV, pattern: z.string(), path: z.string().optional().describe('只搜这个目录或这类文件,比如 src/api 或 *.java') },
    say: (a) => `搜 ${String(a.pattern).slice(0, 40)}`,
    run: (c, a) => c.search(a as Parameters<ProjectCode['search']>[0])
  },
  {
    name: 'list_files',
    description: '列某个提交里一个目录下的文件。不写 dir 就是仓库根。',
    shape: { rev: REV, dir: z.string().optional(), recursive: z.boolean().optional().describe('连子目录里的一起列') },
    say: (a) => `看目录 ${a.dir ? base(a.dir) : '仓库根'}`,
    run: (c, a) => c.list(a as Parameters<ProjectCode['list']>[0])
  },
  {
    name: 'log',
    description: '看提交历史,从新到旧。since 写了就只看它之后的。',
    shape: { rev: REV, since: z.string().optional().describe('不含这个提交本身'), path: z.string().optional(), limit: z.number().int().optional().describe('缺省 20,最多 50') },
    say: (a) => (a.path ? `看 ${base(a.path)} 的历史` : '看提交历史'),
    run: (c, a) => c.log(a as Parameters<ProjectCode['log']>[0])
  },
  {
    name: 'diff',
    description: '看两个提交之间改了什么。改动大时先 stat: true 看有哪些文件,再用 path 一个一个看。',
    shape: { from: REV, to: REV, path: z.string().optional(), stat: z.boolean().optional().describe('只列文件和行数') },
    say: (a) => (a.path ? `看 ${base(a.path)} 的改动` : '看改动'),
    run: (c, a) => c.diff(a as Parameters<ProjectCode['diff']>[0])
  }
]

type ToolText = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

/** 一段会话用的那组工具:报进度、数总量。单独导出是为了单测不用走 MCP。 */
export function codeToolRunner(code: ProjectCode, onProgress: (text: string) => void, totalMax = TOTAL_MAX): (t: CodeTool, a: Record<string, unknown>) => Promise<ToolText> {
  let used = 0
  return async (t, a) => {
    if (used >= totalMax) return { content: [{ type: 'text', text: '这次能看的量用完了。按已经看到的下结论,没看到的写明没看。' }], isError: true }
    onProgress(t.say(a))
    try {
      const text = await t.run(code, a)
      used += text.length
      return { content: [{ type: 'text', text }] }
    } catch (e) {
      return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
    }
  }
}

/** 用户给这个插件选的 > 清单说的 Opus > 「插件」那一格(回 undefined)。要 Opus 却找不到直接报错,不拿小模型顶替。 */
function pickModel(req: AgentReadRequest): string | undefined {
  const account = effectiveAccount({ slot: 'plugin' })
  const picked = account?.pluginModels?.[req.plugin]
  if (picked) return picked
  if (req.agentModel !== 'opus') {
    const warn = modelUnconfiguredWarning('plugin', { slot: 'plugin' })
    if (warn) throw new Error(warn)
    return undefined
  }
  const model = account ? pluginModelDefault(account, 'opus') : 'opus'
  if (!model) throw new Error(`${NO_OPUS}:账号「${account?.name ?? ''}」的模型里没有 Opus`)
  return model
}

export async function agentRead(req: AgentReadRequest): Promise<string> {
  const model = pickModel(req)
  const opened = await openProjectCode(req.projectId, 'plugins:agent-read')
  if (!opened.ok) throw new Error(opened.error)
  const missing = await opened.code.missing(req.revs)
  if (missing.length) throw new Error(`本地没有这个提交:${missing.join('、')},先拉取一下代码`)
  if (req.signal.aborted) throw new Error('取消了')

  const go = codeToolRunner(opened.code, req.onProgress)
  const server = createSdkMcpServer({
    name: SERVER,
    version: '1.0.0',
    // 内建工具一个不留,没有「搜工具」那一步可走。
    alwaysLoad: true,
    tools: CODE_TOOLS.map((t) => tool(t.name, t.description, t.shape, (a) => go(t, a as Record<string, unknown>), { annotations: { readOnlyHint: true } }))
  })
  const names = CODE_TOOLS.map((t) => `mcp__${SERVER}__${t.name}`)
  const ac = new AbortController()
  const stop = (): void => ac.abort()
  req.signal.addEventListener('abort', stop, { once: true })
  let late = false
  const timer = setTimeout(() => {
    late = true
    stop()
  }, req.timeoutMs)
  let ended = 'success'
  let used: string[] = []
  try {
    const text = await askOnce('plugin', req.prompt, {
      maxTurns: TURNS_MAX,
      tools: [],
      allowedTools: names,
      canUseTool: async (name, input) => (names.includes(name) ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: '这里只能看代码' }),
      mcpServers: { [SERVER]: server },
      fallbackToAssistant: false,
      signal: ac.signal,
      ...(model ? { model } : {}),
      onResult: (m) => {
        ended = m.subtype
        used = Object.keys(m.modelUsage ?? {})
      }
    })
    if (ended === 'error_max_turns') throw new Error('看了太多轮还没给出结论')
    if (!text) throw new Error('模型没给出结论')
    // 引擎自己可能换模型(额度用完之类)。说好用 Opus 却一次都没用上的回答不算数;名单里平时也会带着它干杂活的小模型,那不算换。
    if (model && isOpusOrBetter(model) && used.length && !used.some(isOpusOrBetter)) throw new Error(`${NO_OPUS}:这次实际用的是 ${used.join('、')}`)
    return text
  } catch (e) {
    if (late) throw new Error(`${Math.round(req.timeoutMs / 60_000)} 分钟没读完,停了`, { cause: e })
    if (req.signal.aborted) throw new Error('取消了', { cause: e })
    throw e
  } finally {
    clearTimeout(timer)
    req.signal.removeEventListener('abort', stop)
  }
}
