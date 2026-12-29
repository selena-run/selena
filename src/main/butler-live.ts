// ─────────────────────────────────────────────────────────────────────────────
// 「正在跑的那段秘书会话」的控制协议把手 —— MAIN PROCESS ONLY,**零依赖叶子模块**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要单独一个文件(而不是让工具层直接去问 butler-session / butler-ipc):
//   butler-ipc → butler-session → mcp.ts → butler-tools/*
// 是一条既有的静态依赖链,所以 `butler-tools/misc.ts` 反向 import 上面任何一个都会造出环
// (`main/import-cycles.test.ts` 会当场判红)。butler-tools/index.ts 文件头记着上一次修环的
// 做法:**把那一个需要的符号挪进一个零依赖的叶子模块**(如 `harness-fs.ts`)。这里用的是同一招 —— 这个文件只有类型和一个模块级变量,不 import
// 任何 Selena 模块,所以谁 import 它都不会成环。
//
// 注册方是 `butler-session.ts` 里 `createButlerLocalSession()`(`q` 只活在那儿),消费方是
// `butler-tools/misc.ts` 的 `reconnect_tools` 工具。全 app 只有一段秘书会话(butler-ipc.ts
// 文件头),所以这里是个单例而不是一张表。

/** 一台 MCP server 此刻在这段会话里的样子。`id` 就是 `mcp__<id>__<tool>` 里的那一段。 */
export interface ButlerMcpServerLive {
  /** 注入时用的 key,也是工具名里的那一段(例:`cc:github` → `mcp__cc:github__…`)。 */
  id: string
  /** 设置页里那个显示名(`getMcpServerMeta`)。认不出来时等于 `id`。 */
  label: string
  /** SDK 报的:`connected` / `failed` / `pending` / `disabled` / `needs-auth` … */
  status: string
  /** 失败原因原文(只有 failed 时有)。**必须原样转给模型** —— 它是"镜像到底起没起来"的唯一线索。 */
  error?: string
  /** 连上之后它提供几个工具。没连上时 undefined(≠ 0:"读不到"和"一个都没有"不是一回事)。 */
  toolCount?: number
}

/** 结果:`setMcpServers(全集)` 那一路的回执。 */
export interface ButlerMcpAddResult {
  added: string[]
  removed: string[]
  errors: Record<string, string>
}

/**
 * 这段会话能对自己的 MCP 做的三件事。实现在 butler-session.ts(那儿才有 `q` 和
 * `buildMcpServers()`),这里只声明形状。
 */
export interface ButlerMcpControl {
  /** 现查一次每台 server 的状态。控制协议调用,**不产生回合、不花 token**。 */
  status: () => Promise<ButlerMcpServerLive[]>
  /**
   * 把**建会话时注入过**的那台重新连一遍:`toggleMcpServer(id,false)` → `(id,true)`。
   *
   * ⚠️ 这个配方是实测出来的,**别改成看着更直觉的那个**(`e2e/labs/_mcp-reconnect-probe.mjs`,
   * 2026-09-15,本机 Linux):对一台**已经在名单里、但当时握手失败**的 stdio server,
   *   · `setMcpServers(同一份全集)` ⛔ **救不活** —— 回执写着 `added:['sre']`,但同时带
   *     `errors:{sre:'Connection closed'}`,状态原地不动还是 `failed`(闸门早开了、还多等了
   *     2 秒才调,所以不是竞态;两趟结果逐字一致);
   *   · `toggleMcpServer(false)` → `toggleMcpServer(true)` ✅ **救得活**,状态回到 `connected`、
   *     工具表也回来了。
   * 设计文档 §6.5.5 那张矩阵测的是「加一个**全新**的 id」,不是这一格。
   */
  reconnect: (id: string) => Promise<void>
  /**
   * 把**建会话时没注入过**的那些补进来:`setMcpServers(想要的全集)`。
   * 用户刚在设置里新加/打开一台 server 时走这条(§6.5.5 实测:全新的加得上,<500ms connected)。
   * ⚠️ 全集由实现方现算(`buildMcpServers()`,它自己会把进程内那颗 `selena` 塞进去)——
   * 调用方不构造 payload,所以不存在"少带一次 selena 把秘书工具整片摘掉"那个坑。
   */
  addMissing: () => Promise<ButlerMcpAddResult>
}

let live: ButlerMcpControl | null = null

/**
 * 登记/注销「现在这段会话」的把手。
 *
 * 注销时**必须把自己那份传进来**(`expect`):会话切换是「先建新的、后拆旧的」还是反过来
 * 取决于调用方(butler-ipc 的 `dropButlerSession` 是先 end 后重建,但 `restartSessionsFor…`
 * 那几条路不保证),旧会话的 `end()` 晚到一步就会把**新会话**的把手清掉 —— 那之后
 * `reconnect_tools` 会一直说"读不到这段会话",而且没有任何报错。
 */
export function registerButlerMcpControl(next: ButlerMcpControl | null, expect?: ButlerMcpControl): void {
  if (next === null && expect && live !== expect) return
  live = next
}

/** 现在这段秘书会话的把手。没有活着的会话(或老 CLI 不支持控制协议)时为 null。 */
export function butlerMcpControl(): ButlerMcpControl | null {
  return live
}
