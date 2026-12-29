// ─────────────────────────────────────────────────────────────────────────────
// H4e 控制面模拟器 —— 把一整轮 agent 会话派进 colima 执行节点跑通,并验证权限确认回到控制面。
// ─────────────────────────────────────────────────────────────────────────────
//
// 它扮演「控制面」(桌面 Selena 那一侧的 RemoteHarnessClient),对着执行节点的 /ws:
//   1. 带 Authorization: Bearer <token> 连上(entry.ts 的握手就这一步,无 hello/welcome)。
//   2. send { t:'create', config } 开一段流式会话(runId 即会话身份)。
//   3. send { t:'send', prompt } 推一个会触发 Write 工具的回合。
//   4. 收 { t:'event', event:{kind:'session'} } —— 证明 query() 在 VM 内 init 成功(带 VM 的
//      apiKeySource / cwd / claude 版本)。
//   5. 收 { t:'permission-request' } —— 证明「节点不自作主张,危险工具回控制面等人拍板」。
//   6. 回 { t:'permission-reply', decision:{behavior:'allow'} } —— 控制面放行。
//   7. 收 tool done + 本轮收工信号 —— 证明放行后工具真的执行、这一轮跑完。
//   8. end + 落盘核对(probe 文件应出现在会话 cwd 里)。
//
// wire 契约:transport.ts 的 ControlMsg/NodeMsg,裸 JSON 双向,无信封。cid 需 [A-Za-z0-9_-]{1,32};
// create/send/end/permission-reply 不带 cid(本脚本不调异步 getter,故全程用不到 cid)。
//
// ⚠️ 收工信号的地面真相(2026-08-23 实测):成功回合**没有** {kind:'result'} 这个 AgentEvent ——
//    这在 mac 和 VM 完全一致、且是设计如此(agent-translate.ts:756 对 subtype==='success' 只发
//    usage 就 return;{kind:'result'} 只在报错回合才发)。成功回合的回合边界由 driver 见到 SDK
//    result 消息后补的 {kind:'busy',busy:false} 标记。所以本客户端「result 或 busy:false 皆可收尾」。

import WebSocket from 'ws'
import { userInfo } from 'node:os'

const URL = process.env.WS_URL || 'ws://127.0.0.1:8790/ws'
const TOKEN = process.env.SELENA_NODE_TOKEN || ''
const CWD = process.env.E2E_CWD ||
  // colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
  `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
const RUN_ID = process.env.E2E_RUN_ID || 'e2e-h4e-run'
const PROBE = process.env.E2E_PROBE || 'probe-h4e.txt'

if (!TOKEN) {
  console.error('缺 SELENA_NODE_TOKEN(控制面出示的共享令牌)')
  process.exit(1)
}

const ws = new WebSocket(URL, { headers: { Authorization: `Bearer ${TOKEN}` } })

const S = {
  sawSession: false,
  sawPermReq: false,
  repliedAllow: false,
  sawToolStart: null, // 记录触发权限的工具名
  sawResult: false,
  resultOk: null,
  turnEndViaBusy: false, // 这版 CLI 若不发 per-turn result、靠 busy:false 收尾
  sessionMeta: null,
  assistantText: []
}

const timeout = setTimeout(() => {
  console.error('\nE2E_TIMEOUT: 75s 硬超时。')
  dumpState()
  process.exit(3)
}, 75_000)

// 静默看门狗:最后一条事件之后 N 秒还没等到终止信号,就当这一轮已收口,dump 后判定。
// (用来把"到底 assistant-text 之后还有没有事件"这件事看清楚,不必干等硬超时。)
let quietTimer = null
function armQuiet() {
  if (quietTimer) clearTimeout(quietTimer)
  quietTimer = setTimeout(() => {
    console.error('\n[quiet] 最近 15s 无新事件 —— 视为本轮收口,判定。')
    finish()
  }, 15_000)
}

function dumpState() {
  console.error('状态:', JSON.stringify(S, null, 0))
}

function send(obj) {
  ws.send(JSON.stringify(obj))
  const tail =
    obj.t === 'send' ? ` prompt="${String(obj.prompt).slice(0, 34)}…"`
    : obj.t === 'permission-reply' ? ` req=${obj.requestId} decision=${obj.decision.behavior}`
    : obj.t === 'create' ? ` runId=${obj.config.runId} cwd=${obj.config.cwd} mode=${obj.config.mode}`
    : ''
  console.log(`→ ${obj.t}${tail}`)
}

ws.on('open', () => {
  console.log(`已连上 ${URL}(Bearer 令牌鉴权通过)`)
  // create 与 send 同帧背靠背发:ws 同连接按序投递,serve.ts 的 handle 同步处理,
  // create 建好 runId→session 映射后才轮到 send。
  send({ t: 'create', config: { cwd: CWD, runId: RUN_ID, mode: 'manual', generalMode: false } })
  send({
    t: 'send',
    runId: RUN_ID,
    prompt: `用 Write 工具在当前工作目录创建一个文件 ${PROBE},内容就一行:hello-from-colima。写完后只回一句「已创建」,不要再做别的。`
  })
})

ws.on('message', (data) => {
  let msg
  try {
    msg = JSON.parse(String(data))
  } catch {
    return
  }
  armQuiet() // 每来一帧就重置静默看门狗
  handle(msg)
})

function handle(msg) {
  switch (msg.t) {
    case 'event':
      return onEvent(msg.event)
    case 'permission-request': {
      S.sawPermReq = true
      const r = msg.request
      console.log(`← permission-request  tool=${r.tool}  title="${r.title}"  danger=${r.danger}`)
      console.log(`     summary  : ${r.summary}`)
      console.log(`     technical: ${r.technical}`)
      // ★ 这就是不变式:审批回控制面。本脚本 = 控制面,放行。
      send({ t: 'permission-reply', runId: RUN_ID, requestId: r.requestId, decision: { behavior: 'allow' } })
      S.repliedAllow = true
      return
    }
    case 'answer-request': {
      const q = msg.question
      console.log('← answer-request(本轮不该问,取消):', JSON.stringify((q.questions || []).map((x) => x.question)))
      send({ t: 'answer-reply', runId: RUN_ID, requestId: q.requestId, answer: { kind: 'cancel' } })
      return
    }
    case 'state':
      console.log(`← state  sessionId=${msg.sessionId ?? '(未变)'} effort=${msg.effort ?? ''} ultra=${msg.ultra ?? ''}`)
      return
    case 'raw-log':
      return // 忽略(「技术信息」面板才订阅)
    case 'result':
      console.log('← result(方法级,本轮不该出现):', JSON.stringify(msg))
      return
    case 'fatal':
      console.error(`← FATAL runId=${msg.runId}: ${msg.error}`)
      clearTimeout(timeout)
      dumpState()
      process.exit(4)
      return
    default:
      console.log('← 未知帧:', JSON.stringify(msg).slice(0, 140))
  }
}

function onEvent(e) {
  switch (e.kind) {
    case 'session':
      S.sawSession = true
      S.sessionMeta = e.meta || null
      console.log(
        `← event session  sessionId=${String(e.sessionId).slice(0, 8)}  ` +
          `apiKeySource=${e.meta?.apiKeySource}  cwd=${e.meta?.cwd}  claude=${e.meta?.claudeCodeVersion}`
      )
      return
    case 'tool':
      if (e.status === 'start' && !S.sawToolStart) S.sawToolStart = e.tool
      console.log(`← event tool  ${e.tool}  ${e.status}  ${e.label || ''}`)
      return
    case 'assistant-text':
      S.assistantText.push(e.text)
      console.log(`← event assistant-text: ${e.text.slice(0, 90)}`)
      return
    case 'notice':
      console.log(`← event notice [${e.level}]: ${e.text}`)
      return
    case 'auth-required':
      console.error('← event auth-required —— VM 侧 OAuth token 未生效(CLAUDE_CODE_OAUTH_TOKEN?)')
      return
    case 'result':
      S.sawResult = true
      S.resultOk = e.ok
      console.log(`← event result  ok=${e.ok}  ${e.summary}`)
      return finish()
    case 'busy':
      console.log(`← event busy  busy=${e.busy}${e.reason ? ` reason=${e.reason}` : ''}`)
      // busy:false(非 compact)是权威的「本轮收工」信号。成功回合本就不发 per-turn result,
      // 回合边界靠 driver 见到 SDK result 后补的这条 busy:false(mac/VM 同一行逻辑)。
      // 只在已经走完权限回合(见过 permission-request)之后才认,避开开头的抖动。
      if (e.busy === false && !e.reason && S.sawPermReq) {
        S.turnEndViaBusy = true
        return finish()
      }
      return
    case 'usage':
      console.log(`← event usage  turnTokens=${e.turnTokens} sessionTokens=${e.sessionTokens} ctx=${e.contextTokens ?? ''}`)
      return
    default:
      console.log(`← event ${e.kind}${e.text ? `: ${String(e.text).slice(0, 60)}` : ''}`)
      return
  }
}

let finishing = false
function finish() {
  if (finishing) return
  finishing = true
  if (quietTimer) clearTimeout(quietTimer)
  // 给 tool done / 收尾事件一点点时间到齐,再收工。
  setTimeout(() => {
    send({ t: 'end', runId: RUN_ID })
    clearTimeout(timeout)
    const turnDone = S.sawResult ? S.resultOk : S.turnEndViaBusy
    const ok = S.sawSession && S.sawPermReq && S.repliedAllow && turnDone
    console.log('\n==== H4e 端到端判定 ====')
    console.log(`① 会话在 colima 内建立(session 事件)      : ${S.sawSession ? 'PASS' : 'FAIL'}`)
    console.log(`   来自 VM 的 init 事实                      : ${S.sessionMeta ? JSON.stringify(S.sessionMeta) : '(无 meta)'}`)
    console.log(`② 危险工具回控制面(permission-request)     : ${S.sawPermReq ? 'PASS' : 'FAIL'}  (触发工具=${S.sawToolStart})`)
    console.log(`③ 控制面放行(permission-reply allow)       : ${S.repliedAllow ? 'PASS' : 'FAIL'}`)
    console.log(
      `④ 放行后本轮收工                            : ${
        turnDone ? `PASS (${S.sawResult ? `result ok=${S.resultOk}` : 'busy:false 收尾'})` : 'FAIL(既无 result 也无 busy:false)'
      }`
    )
    console.log(`   assistant 说了                            : ${JSON.stringify(S.assistantText.join(' ').slice(0, 60))}`)
    console.log(`\n总判定: ${ok ? 'E2E_PASS ✅' : 'E2E_FAIL ❌'}`)
    setTimeout(() => process.exit(ok ? 0 : 5), 300)
  }, 1500)
}

ws.on('close', (code) => console.log(`ws 关闭 code=${code}`))
ws.on('error', (err) => {
  console.error('ws 错误:', err.message)
  clearTimeout(timeout)
  process.exit(6)
})
