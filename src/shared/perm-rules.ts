// ─────────────────────────────────────────────────────────────────────────────
// 工具名单(allow / deny)—— 秘书与主对话共用的单一真相。
// ─────────────────────────────────────────────────────────────────────────────
//
// 「额外放行 / 永不使用」这套名单出现在两个地方:秘书权限(设置→秘书)和主对话权限
// (设置→模型,见 MODEL-CONFIG-BACKLOG §3)。语法、上限、兜底逻辑必须完全一致 ——
// 两份实现迟早会对不上(一边限 40 条一边限 20 条,用户改完发现"没生效"),所以放在这里。
//
// 匹配语义由主进程的 `matchesToolRule`(permission.ts)实现:精确匹配(忽略大小写),
// 或结尾 `*` 的前缀通配。这里只管**形状与兜底**,渲染层与主进程都用得到。

/** 一副工具名单。`deny` 压过 `allow`(两边的判定管线都遵守这条)。 */
export interface PermissionRules {
  /** 额外放行的工具名(补在默认判定之上);结尾 `*` 通配,例:`mcp__github__*`。 */
  allow: string[]
  /** 永不放行的工具名(压过一切);同样支持 `*`。 */
  deny: string[]
}

/** 名单的规模上限(条数 / 单条长度),coerce 时截断。 */
export const MAX_PERM_RULES = 40
export const MAX_PERM_RULE_LEN = 80
/**
 * 几层**合起来**的名单上限:全局、节点、项目、会话各自最多 {@link MAX_PERM_RULES} 条。VM 收到的是合好的
 * 那一份,按单层的 40 条去截,全局写满时后面几层整副被切掉,「永不允许」也不例外。
 */
export const MAX_MERGED_PERM_RULES = MAX_PERM_RULES * 4

/** 空名单(default 的公共部分)。每次调用返回新数组,免得被就地改。 */
export const emptyPermRules = (): PermissionRules => ({ allow: [], deny: [] })

/**
 * 一条合法规则的形状:工具名 token(含 `mcp__` 前缀、`cc:` 这种服务名前缀、结尾 `*`),
 * 后面可选一段括号里的**参数限定**(`Bash(curl*)`、`Bash(npm install*)`)。
 *
 * 括号里允许空格、路径字符和 `=` —— 命令本来就长这样(`Bash(SELENA_E2E_XVFB=1 xvfb-run*)`
 * 是「永久允许」对带环境变量前缀的命令记下的规则);括号外不允许,所以一整段说明文字
 * 不会被当成规则(那样里面的 `*` 会意外命中一大片工具)。
 */
const RULE_RE = /^[\w*:.-]+(\([\w*:.\-/ =]*\))?$/

/**
 * 单条名单兜底:逐条 trim + 限长、**按形状丢弃**、去重、限条数。
 *
 * 刻意是"丢掉整条"而不是"删掉坏字符":后者会把 `rm -rf /` 这类说明文字修成 `rm-rf`
 * 这种看着像规则的东西,用户以为写了个规则、实际匹配不到任何工具(或更糟,匹配到别的)。
 */
export function coerceRuleList(raw: unknown, max = MAX_PERM_RULES): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const r of raw) {
    if (typeof r !== 'string') continue
    const s = r.trim().replace(/\s+/g, ' ').slice(0, MAX_PERM_RULE_LEN)
    if (s && RULE_RE.test(s) && !out.includes(s)) out.push(s)
    if (out.length >= max) break
  }
  return out
}

/**
 * 两副名单是不是一样(**逐条按顺序**比)。
 *
 * 用途只有一个:判断「用户这次保存到底改了名单没有」—— 改了才把新名单推给正在跑的远程会话
 * (`AgentSession.setPermissions`)。不比就得每次保存设置都往 VM 里发一遍,而设置页的其它字段
 * (服务地址、模型槽位、compact 窗口)保存时也会走同一个 `setModelConfig`。
 *
 * 刻意**不当集合比**:名单顺序对用户是有意义的(他自己排的),而且 `coerceRuleList` 已经去过重、
 * 顺序稳定 —— 顺序变了也算变了,推一次不亏。
 */
export function samePermRules(a: PermissionRules, b: PermissionRules): boolean {
  const same = (x: string[], y: string[]): boolean => x.length === y.length && x.every((v, i) => v === y[i])
  return same(a.allow, b.allow) && same(a.deny, b.deny)
}

/** 一整副名单的兜底(磁盘/IPC 来的都是 UNTRUSTED:坏数据降级到空名单,**绝不抛**)。 */
export function coercePermRules(raw: unknown, max = MAX_PERM_RULES): PermissionRules {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return { allow: coerceRuleList(o['allow'], max), deny: coerceRuleList(o['deny'], max) }
}

/**
 * 两层名单的**并集**合并(⊕,设计文档 §6.5.2)。
 *
 * ⛔ 不能写成 `override ?? base`(整副替换)—— 那等于「这一层单独配过名单」就让上层的
 * `deny` 整副消失,方向是**变松**,而 `deny` 存在的全部意义就是「无论如何都不许」。
 * 正确的方向是下层只能让事情更严:`allow = base.allow ∪ override.allow`、
 * `deny = base.deny ∪ override.deny`,判定时 deny 压 allow(不在这里做,由调用方的
 * 匹配管线负责)。
 *
 * `allow` 先按 base 再按 override 拼接、去重,保持出现顺序稳定(和 `coerceRuleList` 一致的
 * 「先来先占」)——顺序对用户是有意义的,不当集合去重之外的重排。
 */
export function unionPermRules(base: PermissionRules, override: PermissionRules): PermissionRules {
  const union = (x: string[], y: string[]): string[] => {
    const out = [...x]
    for (const r of y) if (!out.includes(r)) out.push(r)
    return out
  }
  return { allow: union(base.allow, override.allow), deny: union(base.deny, override.deny) }
}
