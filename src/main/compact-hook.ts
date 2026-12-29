// 压缩摘要的保留清单 —— PreCompact hook。
//
// 背景:把 auto-compact 的窗口从「模型上限」调到 150K 之后(见 shared/model-config.ts 的
// compactWindow),长会话会真的开始压缩。压缩的风险不是省不到钱,而是**返工** —— 摘要把还没
// 做完的事丢了,于是要重新解释一遍上下文,省下的 token 又花回去。这个 hook 就是对冲它的:
// 在每次压缩之前告诉摘要器「什么必须留」。
//
// ⚠️ 注入通道是返回值的 `systemMessage`,**不是** payload 里的 `custom_instructions`。
// 后者是**入参**(用户敲 `/compact <指示>` 时的那段话)。以下两段都反编译自本仓库自己那份 CLI
// (SDK 0.3.220;0.3.259 和 0.3.308 两轮都在 linux-arm64 那份 binary 上复核过,两条都还在 ——
// 只是 callback 那句多了个 WorktreeCreate 分支走 hookSpecificOutput.worktreePath,与 PreCompact 无关),
// 别按直觉改:
//
//   // 回调型 hook 的「输出」取自返回值的 systemMessage
//   let P = N.systemMessage || ""
//   return { command:"callback", succeeded:true, output:P, blocked:(N.decision==="block") }
//
//   // PreCompact 把各 hook 的 output 拼起来,当作新的摘要指示
//   return { newCustomInstructions: i.join("\n") }
//
// ⚠️⚠️ **`newCustomInstructions` 不是替换,是合并。原来这里写着"是替换"—— 那是错的**
// (2026-10-22 升 0.3.308 时反编译查实,改掉了据此写的回显逻辑,见下面 `preCompact`)。
// CLI 拿到 hook 的 output 之后还要再过一个两参数的拼接函数,**用户那句话由它自己拼回去**:
//
//   function cpt(e,n){ if(!n) return e||void 0; if(!e) return n; return `${e}\n\n${n}` }
//   y = cpt(y, ze.newCustomInstructions)   // y 既是喂给 hook 的 custom_instructions,又是左操作数
//
// 所以我们**不能**再把入参 `custom_instructions` 回显进 `systemMessage` —— 那会让用户敲的
// 那句话在最终摘要指示里出现两遍。代价是它落在我们这份清单的**前面**(左操作数),
// 失去了"位置靠后 = 优先级更高"那点便宜;这是 CLI 定的顺序,顺着它比自己拼稳。
//
// ⓘ 版本证据(两份 binary 逐字对过,函数体完全相同,只是名字从 `izt` 变成 `cpt`):
//   · 主路径(`/compact`、auto-compact):**0.3.259 和 0.3.308 都是合并** —— 也就是说
//     "是替换"这句话从写下的那天起就不对,不是这次升级改坏的。
//   · precompute 路径:0.3.259 还是 `customInstructions: De.newCustomInstructions`(真替换),
//     **0.3.308 才跟着改成 `cpt(ao, vo.newCustomInstructions)`**。现在两条路都是合并了。

import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk'

/**
 * 给摘要器的保留清单。
 *
 * 取舍的依据是实测的上下文构成:7 天里 Bash + Read + Grep 的返回值占了工具结果的 90%,
 * 而它们绝大多数是「看一眼就没用、但永远躺在上下文里」的东西。所以「该丢的」写得和
 * 「该留的」一样具体 —— 只说该留什么,摘要器往往会保守地把整段工具输出抄一遍,压不下去。
 */
const KEEP_LIST = [
  '压缩这段对话时,以下内容**必须原样保留**,它们决定接下来能不能继续干活:',
  '',
  '1. **没做完的改动计划** —— 还差哪几步、涉及哪些文件,文件路径要带行号(如 `src/main/foo.ts:42`)。',
  '2. **当前正在调试的报错** —— 要**原文**,不要转述成「有个类型错误」。堆栈里指向本项目文件的那几行要留。',
  '3. **本次会话里定过的约束和拍板** —— 尤其「别动 X」「X 是刻意这样的不是 bug」这类否定性结论,',
  '   丢了它们最容易导致把已经推翻的方案又做一遍。',
  '4. **已经实测验证过的事实和数字** —— 哪个命令验证过什么、量出来是多少。留住结论,省掉重跑。',
  '5. **用户明确要求的产出形式** —— 语言、格式、要写进哪个文件。',
  '',
  '以下内容**可以大胆丢弃**:',
  '',
  '- 读过但没有改、也不打算改的文件正文。',
  '- 成功命令的完整输出(留一句结论就够,如「测试全绿,42 passed」)。',
  '- 已经完成并验证过的步骤的过程细节(留「做完了什么」,丢「怎么试出来的」)。',
  '- 探索过程中被否掉的中间猜测(除非它是上面第 3 条那种明确的拍板)。'
].join('\n')

/**
 * PreCompact hook。手动(`/compact`)和自动(到阈值)两种触发都挂同一份清单 ——
 * 两种情况下「压完还能接着干」的要求是一样的,没必要分叉。
 *
 * `trigger` 写进下面那个 cast 类型里只是为了标出它可用(`'manual' | 'auto'`),当前没读它 ——
 * 真要给两种触发不同清单,从这里下手。
 */
export function makePreCompactHook() {
  return async function preCompact(raw: unknown): Promise<HookJSONOutput> {
    const hook = raw as { hook_event_name?: string; trigger?: string; custom_instructions?: string | null }
    if (hook.hook_event_name !== 'PreCompact') return { continue: true }
    // ⚠️ **别把入参 `custom_instructions` 回显进来**(2026-10-22 之前这里拼过一段
    // 「此外,用户对这次压缩的额外要求」)。CLI 自己会把它拼在我们这份清单**前面**,
    // 回显等于让用户敲的那句话出现两遍 —— 理由和反编译证据见文件头那段 ⚠️⚠️。
    return { continue: true, systemMessage: KEEP_LIST }
  }
}
