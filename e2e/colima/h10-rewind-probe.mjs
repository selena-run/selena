// H10 真机探针(在 **mac 宿主** 执行):把 设计文档 §3.3「远程项目能回退文件」放到真的
// colima 节点上验一遍 —— 验的是 **`sessions.rewind` 这条 RPC**,也就是"历史标签"那一半。
//
// 单测(node/rewind.test.ts + node/rpc.test.ts + agent-ipc.test.ts + remote-fs.test.ts)验的是
// **逻辑**:SDK 打成哨兵、`remoteFsTry` 打成桩。它们证明不了四件只有真机能回答的事:
//   ① 这条 op **真的部署在那儿**吗(旧 bundle 里根本没有 `sessions.rewind` 这个 case);
//   ② VM 里那份 SDK 的 `rewindFiles` 对**它自己写的**检查点到底成不成(单测里它是个哨兵);
//   ③ ★★ `dryRun: true` 是不是**真的一个字节都没写** —— 这是整条链路上最贵的一格。它在界面上
//      和真回退长得一模一样,漏一个布尔的下场是"点了预览,文件已经被改回去了",而且没有任何征兆。
//      单测能钉住"布尔原样过 wire",钉不住"CLI 收到 dryRun 之后确实没动盘"。**E 组就是它的哨兵。**
//   ④ 那道 60s / 90s 的超时阶梯(节点自杀闸比控制面窄)在真机上够不够 —— 这条只**记事实**
//      (E2 记下一次预览的真实耗时),不判对错:探针打的是 `POST /rpc`,不经过 `remote-client.ts`
//      那把 90s 的闸,量不出它。
//
// ── ⚠️ 破坏性:默认**只做干跑** ────────────────────────────────────────────────
// 和 h9(分叉只多写一份 jsonl,末尾自己删掉)不一样:**真回退会改 VM 上那个真项目的工作区文件,
// 而且没有 undo**。所以:
//   · 默认只跑 A~E(全是只读 / 干跑),F 组整组跳过并在成绩单上说明;
//   · 加 `--real` 才跑 F 组,而且 F 组自己还有两道前置:工作区必须 `git status --porcelain` 干净
//     (否则回退会把**你手上没提交的活**一起卷走),预览必须说得出至少一个文件。
//   `--real` 之后想复原:VM 里 `git checkout -- .`(前提是那些改动本来就在 git 里)。
//
// 跑法(mac 上,Selena 开着、colima 引擎连着):
//   SSH_CONFIG=~/.colima/_lima/colima/ssh.config
//   TOKEN=$(ssh -F $SSH_CONFIG lima-colima 'cat selena-node/.token')
//   ssh -F $SSH_CONFIG -N -L 8790:127.0.0.1:8790 lima-colima &     # app 可能已经开了这条,占用就复用
//   SELENA_NODE_TOKEN=$TOKEN VM_PROJ=/home/<user>.linux/selena-node/work/<项目目录> \
//     node e2e/colima/h10-rewind-probe.mjs            # 只读 + 干跑
//     node e2e/colima/h10-rewind-probe.mjs --real     # 连真回退一起(会改 VM 上的文件!)
//
// env:RPC_URL(默认 http://127.0.0.1:8790/rpc)/ SELENA_NODE_TOKEN / VM_PROJ(节点上那个项目的绝对路径)
// 退出码:0 全过 · 5 有判定项失败 · 64 环境/前置不满足(**不是**被测代码的锅)

const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8790/rpc'
const TOKEN = process.env.SELENA_NODE_TOKEN ?? ''
const PROJ = process.env.VM_PROJ ?? ''
const REAL = process.argv.includes('--real')
const HEALTH_URL = RPC_URL.replace(/\/rpc$/, '/health')

if (!TOKEN || !PROJ) {
  console.error('需要 SELENA_NODE_TOKEN 和 VM_PROJ(节点上那个项目的绝对路径)。用法见本文件头。')
  process.exit(64)
}

// ── 记分板(照 h9-fork-probe.mjs)──────────────────────────────────────────────────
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
  console.log('H10_SKIPPED ⚠️')
  process.exit(64)
}

// 传输层出事一律回 `{__err}` 而不是抛 —— 那一条判废,后面照跑(理由见 h7 头注)。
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

/** 工作区快照:`git status --porcelain` 的原文。E 组靠它证明"干跑真的没写盘"。 */
async function worktree() {
  const r = await rpc({ op: 'git.run', cwd: PROJ, argv: ['status', '--porcelain'], timeoutMs: 20_000, maxBuffer: 1 << 22 })
  if (!isOk(r) || !r.value || r.value.code !== 0) return null
  return r.value.stdout ?? ''
}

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

// ══ B. 找一段真聊过的、而且带检查点的对话 ════════════════════════════════════════
G('B. 素材')

const list = await rpc({ op: 'sessions.list', cwd: PROJ, limit: 10 })
if (!isOk(list) || !Array.isArray(list.value)) {
  bail(`sessions.list 没答好:${JSON.stringify(list).slice(0, 200)}`, '节点是不是旧的?断开重连一次那台引擎。')
}
if (list.value.length === 0) {
  bail('这个项目在节点上一段会话都没有', '在 Selena 里打开这个 VM 项目、发一句话,再跑。')
}
// ⚠️ 字段叫 `sessionId`,不是 `id`(NodeSessionRow,见 main/harness-fs.ts)。
const SRC = list.value[0].sessionId
note('B1 拿最新那一段当素材', `${SRC}(项目下最多列 10 段,实得 ${list.value.length})`)

const tr = await rpc({ op: 'sessions.transcript', cwd: PROJ, sessionId: SRC })
if (!isOk(tr) || !Array.isArray(tr.value)) bail(`sessions.transcript 没答好:${JSON.stringify(tr).slice(0, 200)}`)
const withUuid = tr.value.filter((i) => i && i.kind === 'user' && typeof i.rewindUuid === 'string' && i.rewindUuid)
check('B2 至少有一条提问带 rewindUuid(检查点两行生效了)', withUuid.length > 0, `${withUuid.length} 条`)
if (withUuid.length === 0) {
  bail(
    '这段会话里没有一条提问带 rewindUuid',
    '两种可能:① 它是在开检查点(2026-08-26)之前跑的 —— 去发一句新的再来;' +
      '② 节点上那份 bundle 还是旧的 —— 断开重连那台引擎让它重推。' +
      '这一条不成立时界面上 ↩/✎ 压根不出现,回退做得再对也点不着。'
  )
}
// 拿**最后一个**检查点:回退到它,卷走的改动最少(往前挑一个等于把好几轮的活一起撤掉)。
const UPTO = withUuid[withUuid.length - 1].rewindUuid
note('B3 拿最后一个检查点当回退点', UPTO)

// ══ C. 闸:形状不对的必须被拒 ══════════════════════════════════════════════════
G('C. 闸')

const noUid = await rpc({ op: 'sessions.rewind', cwd: PROJ, sessionId: SRC, dryRun: true })
check('C1 缺 userMessageId ⇒ 拒', isBad(noUid), JSON.stringify(noUid).slice(0, 120))

// ★★ 这条闸是整份探针里最要紧的一道:`dryRun` 不是布尔就判废,**不许补 false**。
for (const [label, v] of [
  ['缺这一格', undefined],
  ['字符串 "true"', 'true'],
  ['数字 1', 1],
  ['null', null]
]) {
  const req = { op: 'sessions.rewind', cwd: PROJ, sessionId: SRC, userMessageId: UPTO }
  if (v !== undefined) req.dryRun = v
  const r = await rpc(req)
  check(`C2 ★★ dryRun ${label} ⇒ 拒(补成 false = 替人按下那个不可撤销的按钮)`, isBad(r), JSON.stringify(r).slice(0, 100))
}

const escaped = await rpc({ op: 'sessions.rewind', cwd: `${PROJ}/../../..`, sessionId: SRC, userMessageId: UPTO, dryRun: true })
check('C3 cwd 越界 ⇒ 拒', isBad(escaped), JSON.stringify(escaped).slice(0, 120))

const badSid = await rpc({ op: 'sessions.rewind', cwd: PROJ, sessionId: '../etc/passwd', userMessageId: UPTO, dryRun: true })
check('C4 sessionId 里带 .. ⇒ 拒', isBad(badSid), JSON.stringify(badSid).slice(0, 120))

const noAuth = await rpc({ op: 'sessions.rewind', cwd: PROJ, sessionId: SRC, userMessageId: UPTO, dryRun: true }, { token: '' })
check('C5 没令牌 ⇒ 401(不是 200 + ok:false)', noAuth?.__status === 401, JSON.stringify(noAuth))

// ══ D. 这条 op 真的部署在那儿了吗 ══════════════════════════════════════════════
G('D. 部署')

const before = await worktree()
if (before === null) {
  bail('git status --porcelain 在节点上跑不起来', `VM_PROJ 是个 git 仓库吗?(${PROJ})`)
}
note('D1 回退前的工作区', before === '' ? '干净' : `${before.trim().split('\n').length} 条改动`)

const t0 = Date.now()
const dry = await rpc({ op: 'sessions.rewind', cwd: PROJ, sessionId: SRC, userMessageId: UPTO, dryRun: true })
const dryMs = Date.now() - t0
if (isBad(dry)) {
  // `bad` 在控制面会被读成"读不到那台引擎"。这里如果是 bad,多半是节点 bundle 旧、根本没这个 case。
  bail(
    `sessions.rewind 回了 ok:false(${JSON.stringify(dry).slice(0, 160)})`,
    '节点上那份 bundle 里有没有这个 case?断开重连那台引擎让它重推一份新的。'
  )
}
check('D2 RPC 层 ok(= 这条 op 部署到位了)', isOk(dry), JSON.stringify(dry).slice(0, 80))

const p = dry?.value
check(
  'D3 回包形状齐全:canRewind / filesChanged / insertions / deletions 四格都在',
  !!p && typeof p.canRewind === 'boolean' && Array.isArray(p.filesChanged) && typeof p.insertions === 'number' && typeof p.deletions === 'number',
  JSON.stringify(p).slice(0, 200)
)
note('D4 一次干跑的真实耗时(控制面那把闸是 90s,节点自己 60s abort)', `${dryMs}ms`)
if (p && p.error) note('D5 节点如实带回了一句 error(这不算探针失败,是它答得诚实)', p.error)
if (p && p.canRewind) {
  note('D6 预览说会动的文件', `${p.filesChanged.length} 个 · +${p.insertions} / -${p.deletions}`)
  for (const f of p.filesChanged.slice(0, 8)) note('   ', f)
}

// ══ E. ★★ 干跑真的没写盘 ══════════════════════════════════════════════════════
G('E. dryRun 一个字节都没动')

const after = await worktree()
check(
  'E1 ★★ 干跑前后 git status 逐字节相同(dryRun 没被当成真回退)',
  after !== null && after === before,
  after === before ? '一致' : `变了:${String(before).length} → ${String(after).length} 字节`
)
// 再来一遍:干跑是幂等的 —— 两次预览该给出同一份清单。若第二次变空了,说明第一次**其实改了盘**。
const dry2 = await rpc({ op: 'sessions.rewind', cwd: PROJ, sessionId: SRC, userMessageId: UPTO, dryRun: true })
const p2 = isOk(dry2) ? dry2.value : null
check(
  'E2 ★ 连做两次干跑,清单不变(变空 = 第一次其实写盘了)',
  !!p2 && !!p && p2.canRewind === p.canRewind && p2.filesChanged.length === p.filesChanged.length,
  p2 ? `${p.filesChanged.length} → ${p2.filesChanged.length} 个文件` : JSON.stringify(dry2).slice(0, 120)
)

// ══ F. 真回退(默认不跑)════════════════════════════════════════════════════════
G('F. 真回退')

if (!REAL) {
  note('F 整组跳过', '默认只跑只读 + 干跑。真回退会改 VM 上那个真项目的文件且没有 undo —— 要跑加 --real')
} else if (before !== '') {
  note('F 整组跳过', `工作区不干净(${before.trim().split('\n').length} 条改动),真回退会把你手上没提交的活一起卷走。先提交或 stash。`)
} else if (!p?.canRewind || p.filesChanged.length === 0) {
  note('F 整组跳过', '预览说这一趟没有文件要动,真回退验不出东西。换一个更早的检查点,或者先让她改点什么。')
} else {
  const t1 = Date.now()
  const real = await rpc({ op: 'sessions.rewind', cwd: PROJ, sessionId: SRC, userMessageId: UPTO, dryRun: false })
  const realMs = Date.now() - t1
  const r = isOk(real) ? real.value : null
  check('F1 真回退 RPC 层 ok', isOk(real), JSON.stringify(real).slice(0, 160))
  check('F2 canRewind 为真(它真的动手了)', r?.canRewind === true, JSON.stringify(r).slice(0, 160))
  note('F3 真回退耗时', `${realMs}ms(干跑 ${dryMs}ms)`)
  check(
    'F4 ★ 动的文件和预览说的一样多(预览没撒谎)',
    !!r && r.filesChanged.length === p.filesChanged.length,
    `预览 ${p.filesChanged.length} 个 → 实际 ${r?.filesChanged?.length ?? '?'} 个`
  )
  // 回退之后再预览一次:已经回到那个点了,该没有东西可动。
  const dry3 = await rpc({ op: 'sessions.rewind', cwd: PROJ, sessionId: SRC, userMessageId: UPTO, dryRun: true })
  const p3 = isOk(dry3) ? dry3.value : null
  check(
    'F5 ★ 回退之后再预览,清单空了(= 文件真的回到那一刻了)',
    !!p3 && p3.filesChanged.length === 0,
    p3 ? `${p3.filesChanged.length} 个` : JSON.stringify(dry3).slice(0, 120)
  )
  const end = await worktree()
  note('F6 回退后的工作区', end === '' ? '干净' : `${String(end).trim().split('\n').length} 条改动 —— 这是被回退掉的那些`)
  note('F7 想复原', `VM 里 cd ${PROJ} && git checkout -- .(前提是那些文件本来就在 git 里)`)
}

// ── 汇总 ──────────────────────────────────────────────────────────────────────
const failed = rows.filter((r) => !r.pass)
console.log(`\n${'═'.repeat(70)}`)
console.log(`判定项 ${rows.length} 条,通过 ${rows.length - failed.length},失败 ${failed.length}`)
if (!REAL) console.log('(F 组未跑 —— 默认不做破坏性回退,加 --real 才跑)')
if (failed.length) {
  console.log('失败项:')
  for (const r of failed) console.log(`  ✗ [${r.group}] ${r.name}`)
}
console.log(failed.length === 0 ? 'H10_REAL_PASS ✅' : 'H10_REAL_FAIL ❌')
process.exit(failed.length === 0 ? 0 : 5)
