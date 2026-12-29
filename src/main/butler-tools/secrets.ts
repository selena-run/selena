// request_secret —— 向用户要一个有名字的密钥(设计文档)。
//
// 只有主对话会话有这个工具(buildMcpServers / buildInProcessMcpServers 的 ctx 带了 `secrets` 才挂);秘书不传,就没有。
// 工具的回包里**永远没有值**:只回「X 已提供,在 Bash 里用 "$SELENA_SECRET_X",别处用 {{secret:X}}」。

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { text } from './shared'
import { SECRET_ENV_PREFIX, normalizeSecretName, placeholderOf } from '../../shared/secret-handles'

/** 弹卡要值。`provided` = 值已进了这个会话的保险箱;`cancelled` = 用户点了取消/卡片超时。 */
export type SecretRequester = (name: string, purpose: string) => Promise<'provided' | 'cancelled'>

export interface SecretToolsCtx {
  /** 这个会话已经有哪些名字(含本轮自动激活的「记住」项)。 */
  has: (name: string) => boolean
  /** 「记住」里有这个名字就拷进会话桶,返回 true。 */
  activateRemembered: (name: string) => boolean
  request: SecretRequester
  /**
   * 只有 shell 命令拿得到值(Codex,harness/codex/codex-secrets.ts):别的工具的参数里不做替换,用法只教 shell 那种。
   */
  shellOnly?: boolean
}

const shellUsage = (n: string): string =>
  `shell 命令里写 "$${SECRET_ENV_PREFIX}${n}"(带双引号;只有命令文本里写了它的那条命令才注入,命令文本里不会有明文;` +
  `脚本要用就在命令行上传:TOKEN="$${SECRET_ENV_PREFIX}${n}" ./x.sh)。` +
  `只有 shell 命令拿得到值:apply_patch 和其它工具的参数里不会替换,要写进文件就用 shell 重定向(printf '%s' "$${SECRET_ENV_PREFIX}${n}" > 文件)。` +
  `这些命令(以及之后读写过它的文件的命令)的输出里,值会被遮成 «secret:${n}»。`

const fullUsage = (n: string): string =>
  `Bash 里写 "$${SECRET_ENV_PREFIX}${n}"(带双引号;只有命令文本里写了它的那条命令才注入,命令文本里不会有明文;` +
  `脚本要用就在命令行上传:TOKEN="$${SECRET_ENV_PREFIX}${n}" ./x.sh);` +
  `Write/Edit/其它工具的参数里写 ${placeholderOf(n)}(执行前替换成明文)。这些调用(以及之后读写过它的文件)的输出里,值会被遮成 «secret:${n}»。`

export function secretTools(ctx: SecretToolsCtx): Array<SdkMcpToolDefinition<any>> {
  const usage = ctx.shellOnly ? shellUsage : fullUsage
  return [
    tool(
      'request_secret',
      [
        '向用户要一个密钥/密码/token/凭据。用户会在一张专门的卡片里粘贴,值**不会**出现在对话、日志或你看到的任何内容里 ——',
        '你只拿到一个名字,在命令里引用它。任何需要用户提供凭据的场景都必须用这个工具:',
        '不要让用户把密码贴进对话,不要用 osascript 弹窗、`read -s`、`sudo -S` 自己收密码。',
        '名字用大写下划线(如 GITHUB_TOKEN、NAS_PASSWORD);同一个名字已经提供过就不必再要。',
        ctx.shellOnly
          ? '(本机 sudo 不用这个:直接写 sudo 并申请在沙箱外执行,Selena 有自己的管理员密码卡片。)'
          : '(本机 sudo 不用这个:直接写 sudo,Selena 有自己的管理员密码卡片。)'
      ].join(''),
      {
        name: z.string().describe('密钥名,大写字母开头,只含大写字母/数字/下划线,如 GITHUB_TOKEN'),
        purpose: z.string().describe('一句话说明要它做什么(卡片上给用户看),如「推送到 NAS 上的 git 仓库」')
      },
      async (args) => {
        const n = normalizeSecretName(args.name)
        if (!n || n === 'SOCK' || n === 'NAMES') return text(`名字不合法:「${args.name}」。用大写字母开头、只含大写字母/数字/下划线的名字,如 GITHUB_TOKEN。`)
        if (ctx.has(n)) return text(`${n} 已经提供过了。${usage(n)}`)
        if (ctx.activateRemembered(n)) return text(`${n} 用户之前存过,已启用。${usage(n)}`)
        const purpose = String(args.purpose ?? '').trim().slice(0, 300)
        const r = await ctx.request(n, purpose)
        if (r === 'cancelled') return text(`用户没有提供 ${n}(取消了)。不要换别的方式索要;告诉用户需要它做什么,等用户决定。`)
        return text(`用户已提供 ${n}。${usage(n)}`)
      }
    )
  ]
}
