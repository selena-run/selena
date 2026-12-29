// H9 真机探针(在 **mac 宿主** 执行):把 设计文档 §3.2「远程项目能分叉」放到真的 colima
// 节点上验一遍 —— 验的是 **`sessions.fork` 这条 RPC**,也就是"历史标签"那一半。
//
// 单测(src/main/harness/node/rpc.test.ts + src/main/agent-ipc.test.ts)验的是**逻辑**:SDK 打成
// 哨兵、`remoteFsTry` 打成桩。它们证明不了四件只有真机能回答的事:
//   ① 这条 op **真的部署在那儿**吗(旧 bundle 里根本没有 `sessions.fork` 这个 case);
//   ② VM 里那份 SDK 的 `forkSession` 对**它自己写的** jsonl 到底成不成(单测里它是个哨兵);
//   ③ 分出来的新 id **真的落成了一份文件**吗(`sessions.count` +1、`sessions.transcript` 读得到);
//   ④ ★ 那两个检查点 option 真的在起作用吗 —— 也就是气泡上到底有没有 `rewindUuid`。
//      ④ 是 2026-08-26 收尾时踩到的坑:分叉整条链路全通、单测全绿,而界面上压根没有入口,
//      因为节点侧没开 `enableFileCheckpointing` / `replay-user-messages`,`rewindUuid` 无从产生。
//      **这份探针里的 C 组就是那个坑的哨兵**,而且它只有真机答得了(单测只能钉 Options 字段)。
//
// ── 和 h7 的关键区别:这个探针必须打**活着那个节点** ─────────────────────────────────
// h7 起的是第二实例(8811 + 空沙箱根),那里一段会话都没有,而本探针需要"一段真聊过的对话"。
// 所以它打的是 Selena app 自己拉起来的那个节点(VM 内 8790)。因此:
//   · **只删自己分出来的那一份**(末尾 H 组),`--keep` 可以留着不删;别的一律只读。
//   · 需要那个实例的令牌 —— 它在 VM 里的 `~/selena-node/.token`(mode 600,见 colima-node.ts:666)。
//
// 跑法(mac 上,Selena 开着、colima 引擎连着):
//   SSH_CONFIG=~/.colima/_lima/colima/ssh.config
//   TOKEN=$(ssh -F $SSH_CONFIG lima-colima 'cat selena-node/.token')
//   ssh -F $SSH_CONFIG -N -L 8790:127.0.0.1:8790 lima-colima &     # app 可能已经开了这条,占用就复用
//   SELENA_NODE_TOKEN=$TOKEN VM_PROJ=/home/<user>.linux/selena-node/work/<项目目录> \
//     node e2e/colima/h9-fork-probe.mjs
//   (VM_PROJ 拿不准就先跑一遍:探针会用 /health 报的 cwdRoot 列一句提示。)
//
// env:RPC_URL(默认 http://127.0.0.1:8790/rpc)/ SELENA_NODE_TOKEN / VM_PROJ(节点上那个项目的绝对路径)
// 退出码:0 全过 · 5 有判定项失败 · 64 环境/前置不满足(**不是**被测代码的锅)

const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8790/rpc'
const TOKEN = process.env.SELENA_NODE_TOKEN ?? ''
const PROJ = process.env.VM_PROJ ?? ''
const KEEP = process.argv.includes('--keep')
const HEALTH_URL = RPC_URL.replace(/\/rpc$/, '/health')

if (!TOKEN || !PROJ) {
  console.error('需要 SELENA_NODE_TOKEN 和 VM_PROJ(节点上那个项目的绝对路径)。用法见本文件头。')
  process.exit(64)
}

// ── 记分板(照 h7-rpc-probe.mjs)──────────────────────────────────────────────────
const rows = []
let group = ''
const G = (g) => {
  group = g
  console.log(`\n== ${g} ==`)
}
function check(name, pass, detail = '') {
  rows.push({ group, name, pass })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${detail ? `  — ${detail}` : ''}`)
}
/** 只记事实、不判对错。 */
function note(name, detail) {
  console.log(`  · ${name}: ${detail}`)
}
/** 前置不满足 —— 不是失败,是**没得测**。混进 rows 会变成一份看不懂的成绩单。 */
function bail(why, hint) {
  console.log(`\n${'═'.repeat(70)}`)
  console.log(`⚠️  前置不满足,没跑成:${why}`)
  if (hint) console.log(`    → ${hint}`)
  console.log('H9_SKIPPED ⚠️')
  process.exit(64)
}

// 传输层出事一律回 `{__err}` 而不是抛 —— 那一条判废,后面照跑(h7 第一次跑就栽在一个
// 与被测代码无关的 ECONNRESET 上,整个进程当场死掉、一条结果都没拿到)。
async function rpc(body, { token = TOKEN } = {}) {
  try {
    const res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    })
    if (res.status !== 200) return { __status: res.status }
    return await res.json()
  } catch (e) {
    return { __err: e?.cause?.code ?? e?.message ?? String(e) }
  }
}
const isOk = (r) => r && r.ok === true
const isBad = (r) => r && r.ok === false

// ══ A. 打的是不是那台机器 ══════════════════════════════════════════════════════
G('A. 握手')

const health = await fetch(HEALTH_URL)
  .then((r) => r.json())
  .catch((e) => ({ __err: e?.cause?.code ?? e?.message }))
if (!health || health.__err || typeof health.cwdRoot !== 'string') {
  bail(`/health 打不通(${health?.__err ?? JSON.stringify(health)})`, `隧道起了吗?RPC_URL=${RPC_URL}`)
}
note('A1 节点沙箱根', health.cwdRoot)
if (!PROJ.startsWith(health.cwdRoot)) {
  bail(`VM_PROJ 不在节点的沙箱根下(${PROJ} ⊄ ${health.cwdRoot})`, `VM_PROJ 要是 ${health.cwdRoot}/<项目目录> 这种形状`)
}
check('A2 沙箱根下的项目路径', true, PROJ)

// ══ B. 找一段真聊过的对话 ══════════════════════════════════════════════════════
G('B. 素材')

const list = await rpc({ op: 'sessions.list', cwd: PROJ, limit: 10 })
if (!isOk(list) || !Array.isArray(list.value)) {
  bail(`sessions.list 没答好:${JSON.stringify(list).slice(0, 200)}`, '节点是不是旧的?断开重连一次那台引擎。')
}
if (list.value.length === 0) {
  bail('这个项目在节点上一段会话都没有', '在 Selena 里打开这个 VM 项目、发一句话,再跑。')
}
note('B1 项目下的会话数(最多列 10)', String(list.value.length))
// ⚠️ 字段叫 `sessionId`,不是 `id`(NodeSessionRow,见 main/harness-fs.ts:67)。
const SRC = list.value[0].sessionId
note('B2 拿最新那一段当素材', SRC)

const countBefore = await rpc({ op: 'sessions.count', cwd: PROJ })
check('B3 sessions.count 答得出数', isOk(countBefore) && typeof countBefore.value === 'number', JSON.stringify(countBefore.value))

// ══ C. ★ 检查点那两行到底生效没有(2026-08-26 那个坑的哨兵)══════════════════════
G('C. rewindUuid —— ⑃ 那颗按钮的门槛')

const tr = await rpc({ op: 'sessions.transcript', cwd: PROJ, sessionId: SRC })
if (!isOk(tr) || !Array.isArray(tr.value)) {
  bail(`sessions.transcript 没答好:${JSON.stringify(tr).slice(0, 200)}`)
}
const users = tr.value.filter((i) => i && i.kind === 'user')
const withUuid = users.filter((i) => typeof i.rewindUuid === 'string' && i.rewindUuid)
note('C1 这段会话里的提问条数', String(users.length))
check(
  'C2 ★ 至少有一条提问带 rewindUuid(= 节点侧的检查点两行真生效了)',
  withUuid.length > 0,
  `${withUuid.length}/${users.length} 条带`
)
if (withUuid.length === 0) {
  bail(
    '这段会话里没有一条提问带 rewindUuid',
    '两种可能:① 它是在开检查点(2026-08-26)之前跑的 —— 去发一句新的再来;' +
      '② 节点上那份 bundle 还是旧的 —— 断开重连那台引擎让它重推。' +
      '注意这一条不成立时,界面上 ⑃/↩/✎ 三颗按钮压根不出现,分叉做得再对也点不着。'
  )
}
const UPTO = withUuid[withUuid.length - 1].rewindUuid // 拿最后一个检查点:分出来的那份该几乎一样长
note('C3 拿最后一个检查点当分叉点', UPTO)

// ══ D. 负面:形状不对的必须被拒,而且**不许**产文件 ══════════════════════════════
G('D. 闸')

const noUpto = await rpc({ op: 'sessions.fork', cwd: PROJ, sessionId: SRC })
check('D1 缺 upToMessageId ⇒ 拒(SDK 那边 undefined = 整段全抄,这条闸拦的就是它)', isBad(noUpto), JSON.stringify(noUpto).slice(0, 120))

const escaped = await rpc({ op: 'sessions.fork', cwd: `${PROJ}/../../..`, sessionId: SRC, upToMessageId: UPTO })
check('D2 cwd 越界 ⇒ 拒', isBad(escaped), JSON.stringify(escaped).slice(0, 120))

const badSid = await rpc({ op: 'sessions.fork', cwd: PROJ, sessionId: '../etc/passwd', upToMessageId: UPTO })
check('D3 sessionId 里带 .. ⇒ 拒', isBad(badSid), JSON.stringify(badSid).slice(0, 120))

const noAuth = await rpc({ op: 'sessions.fork', cwd: PROJ, sessionId: SRC, upToMessageId: UPTO }, { token: '' })
check('D4 没令牌 ⇒ 401(不是 200 + ok:false)', noAuth?.__status === 401, JSON.stringify(noAuth))

// ══ E. 正路 ══════════════════════════════════════════════════════════════════
G('E. 真分一份出来')

const fork = await rpc({ op: 'sessions.fork', cwd: PROJ, sessionId: SRC, upToMessageId: UPTO, title: 'H9 探针分叉' })
check('E1 RPC 层 ok', isOk(fork), JSON.stringify(fork).slice(0, 200))
const NEW = fork?.value?.sessionId
check('E2 业务层 ok 且带非空 sessionId(remote-fs 的 forkResult 就是为这条不用 okFlag)', fork?.value?.ok === true && typeof NEW === 'string' && NEW.length > 0, String(NEW))
if (!NEW) {
  // 后面 4 条全建立在"真分出来了"上。这条不成立就别往下跑,否则拿到的是一份读不懂的成绩单。
  console.log(`\n${'═'.repeat(70)}`)
  console.log(`判定项 ${rows.length} 条,失败 ${rows.filter((r) => !r.pass).length}`)
  console.log('H9_REAL_FAIL ❌(分叉没出新 id,F~H 组未跑)')
  process.exit(5)
}
check('E3 新 id ≠ 老 id', NEW !== SRC, `${SRC} → ${NEW}`)

// ══ F. 它真的落成了一份文件 ════════════════════════════════════════════════════
G('F. 落地')

const countAfter = await rpc({ op: 'sessions.count', cwd: PROJ })
check(
  'F1 sessions.count 涨了 1',
  isOk(countAfter) && countAfter.value === countBefore.value + 1,
  `${countBefore.value} → ${countAfter.value}`
)

const info = await rpc({ op: 'sessions.info', cwd: PROJ, sessionId: NEW })
check('F2 sessions.info 认得这个新 id', isOk(info) && info.value && info.value.sessionId === NEW, JSON.stringify(info.value).slice(0, 160))

const trNew = await rpc({ op: 'sessions.transcript', cwd: PROJ, sessionId: NEW })
const newItems = isOk(trNew) && Array.isArray(trNew.value) ? trNew.value : null
check('F3 新会话读得出历史(= 在新标签里 resume 出来的就是这份)', newItems !== null && newItems.length > 0, `${newItems?.length ?? '?'} 条`)
check(
  'F4 抄到分叉点为止:新的不比原来长',
  newItems !== null && newItems.length <= tr.value.length,
  `新 ${newItems?.length} 条 / 原 ${tr.value.length} 条`
)
// uuid 是重映射过的(forkSession 的语义),所以**不能**断言 rewindUuid 相等 —— 只记事实。
const newUsers = (newItems ?? []).filter((i) => i && i.kind === 'user')
note('F5 新会话里的提问条数(uuid 已重映射,故不比对具体值)', `${newUsers.length}(原 ${users.length})`)

// ══ H. 收拾自己(只删自己分出来那一份)════════════════════════════════════════════
G('H. 收拾')

if (KEEP) {
  note('H1 --keep:留着不删', `想手动删:sessions.delete cwd=${PROJ} sessionId=${NEW}`)
} else {
  const del = await rpc({ op: 'sessions.delete', cwd: PROJ, sessionId: NEW })
  check('H1 删掉自己分出来的那一份', isOk(del) && del.value?.ok === true, JSON.stringify(del.value))
  const countEnd = await rpc({ op: 'sessions.count', cwd: PROJ })
  check('H2 数回到跑之前(这台机器上没留下垃圾)', isOk(countEnd) && countEnd.value === countBefore.value, `${countEnd.value} vs ${countBefore.value}`)
}

// ── 汇总 ──────────────────────────────────────────────────────────────────────
const failed = rows.filter((r) => !r.pass)
console.log(`\n${'═'.repeat(70)}`)
console.log(`判定项 ${rows.length} 条,通过 ${rows.length - failed.length},失败 ${failed.length}`)
if (failed.length) {
  console.log('失败项:')
  for (const r of failed) console.log(`  ✗ [${r.group}] ${r.name}`)
}
console.log(failed.length === 0 ? 'H9_REAL_PASS ✅' : 'H9_REAL_FAIL ❌')
process.exit(failed.length === 0 ? 0 : 5)
