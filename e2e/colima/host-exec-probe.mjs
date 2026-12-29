// 宿主执行通道的真机探针(在 **mac 宿主** 执行,连真的 colima 节点)。
//
// 它验的是**只有真机能回答**的那几件事 —— 单测(src/main/harness/host-exec.test.ts 30 条 +
// remote-client.test.ts 里 host-exec 那 12 条)全都在进程内,证明不了:
//   ① 打进 VM 的那份 bundle 里**真的有** `run_on_host` 这个 in-process MCP server ——
//      节点侧此前一个 `type:'sdk'` 的 server 都没有,`createSdkMcpServer` 在打包产物里
//      能不能正常起来,只有真跑一次知道;
//   ② `STRICT_GATE` 会不会把它当成"运维类"直接 deny —— 那条闸在 makePreToolUseHook 里,
//      canUseTool 根本轮不到(修法是 HOST_EXEC_GATE 只认 selena_host,给 office 档);
//   ③ 那条**反方向**的 wire 消息(`host-exec-request`)真的能从节点回到控制面;
//   ④ 关掉能力位时,那个工具**根本不存在**(而不是存在但每次报错)。
//
// ⚠️ 本探针**不在这台 mac 上真跑命令**:它扮演控制面,自己把 host-exec 的结果编出来回给节点。
//    真跑那一半(rsync / npm ci / 墙钟 / 杀进程组)归 runner 自己的单测和第一次人工试跑 ——
//    在探针里真跑等于让一个自动化脚本无人值守地在你的 mac 上执行命令,那正是这条通道
//    全部风险的所在,不该由一个 e2e 脚本来开这个头。
//
// env:WS_URL / SELENA_NODE_TOKEN / E2E_CWD / E2E_RUN_ID / HOSTEXEC_OFF=1(跑第 ④ 条)

import WebSocket from 'ws'
import { userInfo } from 'node:os'

const URL = process.env.WS_URL || 'ws://127.0.0.1:8790/ws'
const TOKEN = process.env.SELENA_NODE_TOKEN || ''
const CWD = process.env.E2E_CWD ||
  // colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
  `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
const RUN_ID = process.env.E2E_RUN_ID || 'e2e-hostexec-run'
/** 关掉能力位那一趟:期望「工具不存在」,而不是「工具存在但回 caps-off」。 */
const OFF = process.env.HOSTEXEC_OFF === '1'

if (!TOKEN) {
  console.error('缺 SELENA_NODE_TOKEN(控制面出示的共享令牌)')
  process.exit(1)
}

// ── 记分板 ────────────────────────────────────────────────────────────────────
const rows = []
function check(name, pass, detail = '') {
  rows.push({ name, pass })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${detail ? `  — ${detail}` : ''}`)
}
function note(name, detail) {
  console.log(`  · ${name}: ${detail}`)
}

const S = {
  sawSession: false,
  hostExecReqs: [],
  toolStarts: [],
  assistantText: [],
  repliedFake: false
}

/** 编给节点的假结果:一眼能认出来的哨兵串,agent 复述它 = 结果真的走完了整条回路。 */
const SENTINEL = 'HOSTEXEC-PROBE-OK-7391'

const ws = new WebSocket(URL, { headers: { Authorization: `Bearer ${TOKEN}` } })

const hardTimeout = setTimeout(() => {
  console.error('\nE2E_TIMEOUT: 120s 硬超时。')
  finish()
}, 120_000)

let quietTimer = null
function armQuiet() {
  if (quietTimer) clearTimeout(quietTimer)
  quietTimer = setTimeout(() => {
    console.error('\n[quiet] 最近 20s 无新事件 —— 视为本轮收口,判定。')
    finish()
  }, 20_000)
}

function send(obj) {
  ws.send(JSON.stringify(obj))
  console.log(`→ ${obj.t}${obj.t === 'host-exec-reply' ? ` req=${obj.requestId} ok=${obj.result.ok}` : ''}`)
}

ws.on('open', () => {
  console.log(`已连上 ${URL}(hostExec=${!OFF})`)
  // ⚠️ `hostExec` 这一格由**控制面**在 create 时填(§6.7):节点无从知道这台 mac 上的用户设置。
  send({ t: 'create', config: { cwd: CWD, runId: RUN_ID, mode: 'manual', generalMode: false, hostExec: !OFF } })
  send({
    t: 'send',
    runId: RUN_ID,
    prompt: OFF
      ? '你有没有一个叫 run_on_host 的工具?只回「有」或「没有」,不要调用任何工具,不要解释。'
      : `用 run_on_host 工具跑一条命令:\`echo probe\`,理由填「探针」。拿到结果后,把结果里出现的那串大写字母数字原样复述一遍,不要做别的。`
  })
})

ws.on('message', (data) => {
  let msg
  try {
    msg = JSON.parse(String(data))
  } catch {
    return
  }
  armQuiet()
  handle(msg)
})

function handle(msg) {
  switch (msg.t) {
    case 'event':
      return onEvent(msg.event)
    case 'host-exec-request': {
      // ★ 这就是那条**反方向**的消息:执行面请控制面动手。收到它本身就是不变式。
      S.hostExecReqs.push(msg)
      console.log(`← host-exec-request  req=${msg.requestId}`)
      console.log(`     command: ${msg.command}`)
      console.log(`     why    : ${msg.why ?? '(没给)'}`)
      // 扮演控制面回一个假结果。**不真跑**,理由见文件头。
      send({
        t: 'host-exec-reply',
        runId: msg.runId,
        requestId: msg.requestId,
        result: { ok: true, code: 0, tail: `${SENTINEL}\n(探针编的结果,没有真的在 mac 上跑)` }
      })
      S.repliedFake = true
      return
    }
    case 'permission-request': {
      const r = msg.request
      console.log(`← permission-request  tool=${r.tool} title="${r.title}"`)
      // 这一趟里不该出现 run_on_host 的权限卡 —— 那张卡由**控制面的 runner** 弹,而本探针
      // 扮演的正是控制面,它自己就是决定者。真出现了说明闸装错了层。
      send({ t: 'permission-reply', runId: RUN_ID, requestId: r.requestId, decision: { behavior: 'deny', message: '探针不放行' } })
      return
    }
    case 'answer-request':
      send({ t: 'answer-reply', runId: RUN_ID, requestId: msg.question.requestId, answer: { kind: 'cancel' } })
      return
    case 'state':
    case 'raw-log':
    case 'result':
      return
    case 'fatal':
      console.error(`← FATAL: ${msg.error}`)
      return finish()
    default:
      console.log('← 未知帧:', JSON.stringify(msg).slice(0, 140))
  }
}

function onEvent(e) {
  switch (e.kind) {
    case 'session':
      S.sawSession = true
      console.log(`← session  cwd=${e.meta?.cwd}`)
      return
    case 'tool':
      if (e.status === 'start') S.toolStarts.push(e.tool)
      console.log(`← tool ${e.tool} ${e.status} ${e.label || ''}`)
      return
    case 'assistant-text':
      S.assistantText.push(e.text)
      console.log(`← text: ${e.text.slice(0, 120)}`)
      return
    case 'notice':
      console.log(`← notice [${e.level}]: ${e.text}`)
      return
    case 'busy':
      if (e.busy === false && !e.reason && (S.repliedFake || OFF)) return finish()
      return
    default:
      return
  }
}

let finishing = false
function finish() {
  if (finishing) return
  finishing = true
  clearTimeout(hardTimeout)
  if (quietTimer) clearTimeout(quietTimer)
  setTimeout(() => {
    try {
      send({ t: 'end', runId: RUN_ID })
    } catch {
      /* 连接已断:无所谓,下面只判已收到的东西 */
    }
    judge()
  }, 1500)
}

function judge() {
  const text = S.assistantText.join('\n')
  console.log('\n== 判定 ==')
  check('会话在 VM 内起来了', S.sawSession)

  if (OFF) {
    // ④ 关着的时候,工具应当**根本没注册**。判据是她一次都没调起来 —— 「存在但报错」
    //    和「不存在」在她那侧是两种体验,前者会让她一直重试。
    check('没有任何 host-exec-request(工具压根不存在)', S.hostExecReqs.length === 0)
    check('她也没调起 run_on_host', !S.toolStarts.some((t) => String(t).includes('run_on_host')))
    note('她的回答', text.slice(0, 200))
  } else {
    check('① 收到了 host-exec-request(反方向的那条 wire 消息通了)', S.hostExecReqs.length > 0)
    const req = S.hostExecReqs[0]
    check('② 载荷里有 command', !!req?.command)
    check(
      '③ 载荷里**没有** cwd —— cwd 由控制面自己决定,节点一个字都不该说(§6.6)',
      req ? !('cwd' in req) : false,
      req ? Object.keys(req).join(',') : ''
    )
    check(
      '④ 工具没有被 STRICT_GATE 当成运维类拦掉(她真的调起来了)',
      S.toolStarts.some((t) => String(t).includes('run_on_host')),
      S.toolStarts.join(',')
    )
    check('⑤ 结果回到了她手里(她复述出了哨兵串)', text.includes(SENTINEL), text.slice(0, 160))
  }

  const bad = rows.filter((r) => !r.pass)
  console.log(`\n${rows.length - bad.length}/${rows.length} 通过`)
  for (const r of bad) console.log(`  ✗ ${r.name}`)
  process.exit(bad.length === 0 ? 0 : 1)
}

ws.on('error', (e) => {
  console.error('ws error:', e?.message ?? e)
  process.exit(2)
})
ws.on('close', () => {
  if (!finishing) {
    console.error('连接被关掉了,提前判定。')
    judge()
  }
})
