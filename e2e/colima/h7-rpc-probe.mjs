// H7 真机探针(在 **mac 宿主** 执行):把 `POST /rpc` 那套闸放到真的 colima VM 上验一遍。
//
// 单测(src/main/harness/node/rpc.test.ts,55 条)验的是**逻辑**:fs-core 全打成哨兵,
// 沙箱根是 mac 的 tmpdir。它证明不了三件只有真机能回答的事:
//   ① 这套代码**真的部署在那儿**吗 —— 打包产物里有没有 /rpc 这条路由(旧产物根本没有);
//   ② `fs.watch` 的 `recursive:true` 在 **VM 的 Linux** 上到底走哪一支(mac 上恒 true,
//      Linux 上 node 22 才支持,再往下就是 `watching:false` 那条降级路 —— 哪一支会发生没验过);
//   ③ `raw.stat` 的 `executable` 位跨 mac↔Linux 还准不准(`hasHook` 的远程判据就是这一位)。
// 外加一件拍脑袋定的数需要量:`fs.search` / `fs.listAll` 在**隧道那头**要多久。
//
// ⚠️ 不碰 8790 上那个节点。这个探针连的是**第二实例**(另一个端口 + 另一个沙箱根 +
//    另一个 bundle 文件名),编排见 h7-probe.sh —— 那台机器上可能正跑着人的会话。
//
// env:RPC_URL / SELENA_NODE_TOKEN / VM_ROOT(节点的沙箱根绝对路径)/ VM_HOME

const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8791/rpc'
const TOKEN = process.env.SELENA_NODE_TOKEN ?? ''
const ROOT = process.env.VM_ROOT ?? ''
const HOME = process.env.VM_HOME ?? ''
const HEALTH_URL = RPC_URL.replace(/\/rpc$/, '/health')

if (!TOKEN || !ROOT || !HOME) {
  console.error('需要 SELENA_NODE_TOKEN / VM_ROOT / VM_HOME')
  process.exit(64)
}

const PROJ = `${ROOT}/proj`
const BIG = `${ROOT}/bigrepo`

// ── 记分板 ────────────────────────────────────────────────────────────────────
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
/** 只记事实、不判对错的观测项(比如「Linux 上 recursive 到底行不行」)。 */
function note(name, detail) {
  console.log(`  · ${name}: ${detail}`)
}

// ── RPC ───────────────────────────────────────────────────────────────────────
// 传输层出事一律回 `{__err}` 而不是抛 —— isOk/isBad 都会是 false,于是**那一条**判废、
// 后面 60 条照跑。第一次跑就吃过亏:A2 抛了个 ECONNRESET,整个进程当场死掉,A~F 六组
// 一条结果都没拿到(而那个 RST 其实跟被测代码无关,是本地端口被别人占了)。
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
async function timed(body) {
  const t0 = performance.now()
  const out = await rpc(body)
  return { out, ms: performance.now() - t0 }
}
const isOk = (r) => r && r.ok === true
const isBad = (r) => r && r.ok === false

// ══ A. 握手 + 沙箱闸真的部署在那儿 ═════════════════════════════════════════════
G('A. 握手 + 沙箱闸(任务 #9)')

const health = await fetch(HEALTH_URL)
  .then((r) => r.json())
  .catch((e) => ({ __err: e?.cause?.code ?? e?.message }))
check('A1 /health 报的 cwdRoot 就是我们起的那个', health?.cwdRoot === ROOT, JSON.stringify(health))
if (health?.cwdRoot !== ROOT) {
  // 后面 60 条全建立在「打的是这一轮起的那个节点」上。这条不成立就别往下跑了,
  // 否则拿到的是一份打给别人的成绩单。
  console.error('\n✗ A1 不成立:端口那头不是本轮的节点,余下判定无意义,中止。')
  process.exit(94)
}

const noTok = await rpc({ op: 'fs.list', root: PROJ, path: '' }, { token: '' })
check('A2 无令牌 → 401(不是 200 的 ok:false)', noTok.__status === 401, `status=${noTok.__status}`)

const badTok = await rpc({ op: 'fs.list', root: PROJ, path: '' }, { token: 'x'.repeat(48) })
check('A3 错令牌 → 401', badTok.__status === 401, `status=${badTok.__status}`)

const listed = await rpc({ op: 'fs.list', root: PROJ, path: '' })
const names = isOk(listed) ? listed.value.map((e) => e.name).sort() : []
check('A4 fs.list 读到的是 VM 的盘', names.includes('a.txt') && names.includes('sub'), names.join(','))

// 沙箱根**外**:$HOME/selena-node 是根的父目录
const outside = await rpc({ op: 'fs.list', root: `${HOME}/selena-node`, path: '' })
check('A5 root 越界(父目录)→ ok:false', isBad(outside), outside?.reason ?? JSON.stringify(outside))

// 前缀误判:`<root>-evil` 与 `<root>` 共前缀,但不是它的子目录
const evil = await rpc({ op: 'fs.list', root: `${ROOT}-evil`, path: '' })
check('A6 `<root>-evil` 不算在 `<root>` 里(前缀误判)→ ok:false', isBad(evil), evil?.reason ?? JSON.stringify(evil))

// 软链穿越:proj/escape → $HOME/selena-node(根外)。rootWithin 会 realpath 后二次判。
const link = await rpc({ op: 'fs.list', root: `${PROJ}/escape`, path: '' })
check('A7 root 是指向根外的软链 → realpath 后被拒', isBad(link), link?.reason ?? JSON.stringify(link))

// 绝对路径:判据是「绝不绝对」,**不是**「越不越界」——根内的绝对路径也必须拒
const absOut = await rpc({ op: 'fs.read', root: PROJ, path: '/etc/passwd' })
check('A8 path 用绝对路径(根外)→ ok:false', isBad(absOut), absOut?.reason ?? JSON.stringify(absOut))
const absIn = await rpc({ op: 'fs.read', root: PROJ, path: `${PROJ}/a.txt` })
check('A9 path 用绝对路径(**根内**)也拒 —— 判据是绝对不绝对', isBad(absIn), absIn?.reason ?? JSON.stringify(absIn))

// 相对路径里的 ..:由 fs-core 的 safeResolve 关第二道
const dotdot = await rpc({ op: 'fs.read', root: PROJ, path: '../../.token' })
check('A10 相对路径里的 .. 爬出项目 → 读不到(null)', isOk(dotdot) && dotdot.value === null, JSON.stringify(dotdot).slice(0, 90))

// 软链穿越的第二种打法:root 合法,但 path 走软链出去
const viaLink = await rpc({ op: 'fs.read', root: PROJ, path: 'escape/outside-secret.txt' })
check(
  'A11 path 经软链爬出项目 → 读不到',
  isOk(viaLink) && viaLink.value === null,
  JSON.stringify(viaLink).slice(0, 90)
)

const unknownOp = await rpc({ op: 'fs.nope', root: PROJ })
check('A12 不认识的 op → ok:false 并点名', isBad(unknownOp) && /fs\.nope/.test(unknownOp.reason ?? ''), unknownOp?.reason)

const missingRoot = await rpc({ op: 'fs.list', path: '' })
check('A13 缺 root 不当成「对沙箱根干」→ ok:false', isBad(missingRoot), missingRoot?.reason)

// ══ B. 读 + 写全链(用户拍的那一档)═════════════════════════════════════════════
G('B. 读写全链')

const stamp = `h7-${process.pid}`
const w1 = await rpc({ op: 'fs.write', root: PROJ, path: `${stamp}/new.txt`, content: 'first\n', expectMtime: 0 })
check('B1 fs.write 新文件(顺带建父目录)', isOk(w1) && w1.value.ok === true, JSON.stringify(w1.value))
const mtime1 = isOk(w1) ? w1.value.mtime : 0

const r1 = await rpc({ op: 'fs.read', root: PROJ, path: `${stamp}/new.txt` })
check('B2 fs.read 读回来内容一致', isOk(r1) && r1.value?.content === 'first\n', JSON.stringify(r1.value)?.slice(0, 80))

// 冲突检测:拿一个**过期**的 mtime 去覆盖
const w2 = await rpc({ op: 'fs.write', root: PROJ, path: `${stamp}/new.txt`, content: 'second\n', expectMtime: mtime1 })
check('B3 fs.write 用当前 mtime 覆盖 → 放行', isOk(w2) && w2.value.ok === true, JSON.stringify(w2.value))
const w3 = await rpc({ op: 'fs.write', root: PROJ, path: `${stamp}/new.txt`, content: 'third\n', expectMtime: 1 })
check('B4 fs.write 拿远古 mtime 覆盖 → conflict', isOk(w3) && w3.value.conflict === true, JSON.stringify(w3.value))

const mk = await rpc({ op: 'fs.create', root: PROJ, path: `${stamp}/dir`, isDir: true })
check('B5 fs.create 建目录', isOk(mk) && mk.value.ok === true, JSON.stringify(mk.value))

const mv = await rpc({ op: 'fs.rename', root: PROJ, from: `${stamp}/new.txt`, to: `${stamp}/dir/moved.txt` })
check('B6 fs.rename 移动', isOk(mv) && mv.value.ok === true, JSON.stringify(mv.value))

const cp = await rpc({ op: 'fs.copy', root: PROJ, from: `${stamp}/dir/moved.txt`, toDir: stamp })
check('B7 fs.copy 复制回上层', isOk(cp) && cp.value.ok === true, JSON.stringify(cp.value))

const tr = await rpc({ op: 'fs.trash', root: PROJ, path: `${stamp}/dir/moved.txt` })
check('B8 fs.trash(远程不硬 rm)', isOk(tr) && tr.value.ok === true, JSON.stringify(tr.value))
const trashDir = await rpc({ op: 'raw.readdir', path: `${PROJ}/.selena-trash` })
check(
  'B9 删掉的东西真的进了 <root>/.selena-trash/<时间戳-随机>/',
  isOk(trashDir) && Array.isArray(trashDir.value) && trashDir.value.length > 0,
  JSON.stringify(trashDir.value)?.slice(0, 80)
)

const img = await rpc({ op: 'fs.image', root: PROJ, path: 'a.txt' })
check('B10 fs.image 对非图片 → null(不是报错)', isOk(img) && img.value === null, JSON.stringify(img).slice(0, 60))

const srch = await rpc({
  op: 'fs.search',
  root: PROJ,
  query: 'hello from vm',
  flags: { caseSensitive: false, wholeWord: false, regex: false }
})
check('B11 fs.search 在 VM 里搜完、回成品', isOk(srch) && srch.value.hits.length > 0, `${srch.value?.hits?.length} 处`)

const badFlags = await rpc({ op: 'fs.search', root: PROJ, query: 'x', flags: { caseSensitive: false, regex: false } })
check('B12 flags 缺一个布尔 → 整条判废(不补默认值)', isBad(badFlags), badFlags?.reason)

const ff = await rpc({ op: 'fs.findFiles', root: PROJ, query: 'a.txt', limit: 20 })
check('B13 fs.findFiles(⌘P)', isOk(ff) && ff.value.some((p) => p.endsWith('a.txt')), JSON.stringify(ff.value)?.slice(0, 80))

const ffNaN = await rpc({ op: 'fs.findFiles', root: PROJ, query: 'a', limit: Number.NaN })
check('B14 limit=NaN → 拒(JSON 里是 null,asNum 不收)', isBad(ffNaN), ffNaN?.reason)

const all = await rpc({ op: 'fs.listAll', root: PROJ })
check('B15 fs.listAll 建索引', isOk(all) && all.value.length > 0, `${all.value?.length} 个文件`)

// ══ C. watch —— Linux 上到底走哪一支(任务 #10)═════════════════════════════════
G('C. fs.watch 在 VM 的 Linux 上(任务 #10)')

const wch = await rpc({ op: 'fs.watch', root: PROJ })
check('C1 fs.watch 挂得上', isOk(wch), JSON.stringify(wch.value))
const watching = isOk(wch) ? wch.value.watching : null
note('C2 ★ recursive 在这台 Linux 上', watching === true ? 'watching=true(原生递归可用)' : `watching=${watching}(走降级支)`)

const before = await rpc({ op: 'fs.poll', root: PROJ })
const fs0 = isOk(before) ? before.value.fs : -1
const git0 = isOk(before) ? before.value.git : -1

// 顶层改一个文件
await rpc({ op: 'fs.write', root: PROJ, path: `${stamp}/tick-top.txt`, content: 'x', expectMtime: 0 })
await new Promise((r) => setTimeout(r, 700))
const afterTop = await rpc({ op: 'fs.poll', root: PROJ })
check(
  'C3 顶层改动被计到 fs 上',
  isOk(afterTop) && afterTop.value.fs > fs0,
  `fs ${fs0} → ${afterTop.value?.fs}`
)

// **深层**子目录改一个文件 —— recursive 的真正判据
const fs1 = isOk(afterTop) ? afterTop.value.fs : fs0
await rpc({ op: 'fs.write', root: PROJ, path: `${stamp}/dir/deep/deeper/tick.txt`, content: 'y', expectMtime: 0 })
await new Promise((r) => setTimeout(r, 700))
const afterDeep = await rpc({ op: 'fs.poll', root: PROJ })
check(
  'C4 ★ 三层深的子目录改动也被计到(递归真的生效)',
  isOk(afterDeep) && afterDeep.value.fs > fs1,
  `fs ${fs1} → ${afterDeep.value?.fs}`
)

// .git 里的改动要计到 git 这一路,不是 fs
const fs2 = isOk(afterDeep) ? afterDeep.value.fs : fs1
await rpc({ op: 'raw.write', path: `${PROJ}/.git/selena-tick`, content: 'z' })
await new Promise((r) => setTimeout(r, 700))
const afterGit = await rpc({ op: 'fs.poll', root: PROJ })
check(
  'C5 .git 里的改动计到 git 这一路,不是 fs',
  isOk(afterGit) && afterGit.value.git > git0,
  `git ${git0} → ${afterGit.value?.git}(fs ${fs2} → ${afterGit.value?.fs})`
)

const unw = await rpc({ op: 'fs.unwatch', root: PROJ })
check('C6 fs.unwatch', isOk(unw) && unw.value.ok === true, JSON.stringify(unw.value))
const unw2 = await rpc({ op: 'fs.unwatch', root: PROJ })
check('C7 fs.unwatch 幂等(没挂过也不炸)', isOk(unw2), JSON.stringify(unw2.value))

// 没 watch 过就 poll:应该顺手挂上,而不是回一个假的 0
const poll0 = await rpc({ op: 'fs.poll', root: BIG })
check('C8 未 watch 就 poll → 顺手挂上', isOk(poll0), JSON.stringify(poll0.value))
await rpc({ op: 'fs.unwatch', root: BIG })

// ══ D. git.run 真跑(任务 #11)══════════════════════════════════════════════════
G('D. git.run 真跑(任务 #11)')

const gv = await rpc({ op: 'git.run', cwd: PROJ, argv: ['--version'], timeoutMs: 10_000, maxBuffer: 1 << 20 })
const gvv = isOk(gv) ? gv.value : null
check(
  'D1 六字段齐全 + 真的跑起来了',
  !!gvv &&
    gvv.code === 0 &&
    gvv.signal === null &&
    /^git version/.test(gvv.stdout) &&
    gvv.timedOut === false &&
    gvv.bufferOverflow === false,
  JSON.stringify(gvv)?.slice(0, 110)
)

const st = await rpc({ op: 'git.run', cwd: PROJ, argv: ['status', '--porcelain'], timeoutMs: 10_000, maxBuffer: 1 << 20 })
check('D2 git status --porcelain', isOk(st) && st.value.code === 0, `${st.value?.stdout?.split('\n').length ?? 0} 行`)

// ★ env 直传:不做白名单,merge 进节点的 process.env
await rpc({ op: 'git.run', cwd: PROJ, argv: ['add', '-A'], timeoutMs: 20_000, maxBuffer: 1 << 20 })
const commit = await rpc({
  op: 'git.run',
  cwd: PROJ,
  argv: ['commit', '-m', 'h7 probe'],
  env: {
    GIT_AUTHOR_NAME: 'H7 Probe',
    GIT_AUTHOR_EMAIL: 'h7@probe.invalid',
    GIT_AUTHOR_DATE: '2001-02-03T04:05:06+00:00',
    GIT_COMMITTER_NAME: 'H7 Probe',
    GIT_COMMITTER_EMAIL: 'h7@probe.invalid',
    GIT_COMMITTER_DATE: '2001-02-03T04:05:06+00:00'
  },
  timeoutMs: 20_000,
  maxBuffer: 1 << 20
})
check('D3 带 env 的 commit 跑通', isOk(commit) && commit.value.code === 0, commit.value?.stderr?.slice(0, 80) || 'ok')
const logged = await rpc({
  op: 'git.run',
  cwd: PROJ,
  argv: ['log', '-1', '--format=%an|%ae|%ad', '--date=iso-strict'],
  timeoutMs: 10_000,
  maxBuffer: 1 << 20
})
check(
  'D4 ★ env 真的传到了 git 进程里(作者名/邮箱/日期都是我传的)',
  isOk(logged) && logged.value.stdout.trim() === 'H7 Probe|h7@probe.invalid|2001-02-03T04:05:06+00:00',
  logged.value?.stdout?.trim()
)

const envBad = await rpc({
  op: 'git.run',
  cwd: PROJ,
  argv: ['--version'],
  env: { GOOD: 'x', BAD: 42 },
  timeoutMs: 5_000,
  maxBuffer: 1 << 20
})
check('D5 env 有一个值不是字符串 → 整条判废', isBad(envBad), envBad?.reason)

const stdinRun = await rpc({
  op: 'git.run',
  cwd: PROJ,
  argv: ['hash-object', '--stdin'],
  stdin: 'hello\n',
  timeoutMs: 10_000,
  maxBuffer: 1 << 20
})
check(
  'D6 stdin 送得进去(hash-object 认了)',
  isOk(stdinRun) && stdinRun.value.stdout.trim() === 'ce013625030ba8dba906f756967f9e9ca394464a',
  stdinRun.value?.stdout?.trim()
)

const stdinBad = await rpc({ op: 'git.run', cwd: PROJ, argv: ['--version'], stdin: 42, timeoutMs: 5_000, maxBuffer: 1 << 20 })
check('D7 stdin 形状不对有独立文案', isBad(stdinBad) && /stdin/.test(stdinBad.reason ?? ''), stdinBad?.reason)

const failed = await rpc({
  op: 'git.run',
  cwd: PROJ,
  argv: ['rev-parse', '--verify', 'no-such-ref'],
  timeoutMs: 10_000,
  maxBuffer: 1 << 20
})
check(
  'D8 命令失败仍是 ok:true(是 git 说不,不是 RPC 说不)',
  isOk(failed) && failed.value.code !== 0,
  `code=${failed.value?.code}`
)

const overflow = await rpc({
  op: 'git.run',
  cwd: PROJ,
  argv: ['log', '--format=%H%n%B'],
  timeoutMs: 10_000,
  maxBuffer: 4
})
check(
  'D9 maxBuffer 撑爆 → bufferOverflow(不是 timedOut)',
  isOk(overflow) && overflow.value.bufferOverflow === true && overflow.value.timedOut === false,
  JSON.stringify({ b: overflow.value?.bufferOverflow, t: overflow.value?.timedOut, c: overflow.value?.code })
)

const cwdOut = await rpc({ op: 'git.run', cwd: `${HOME}/selena-node`, argv: ['--version'], timeoutMs: 5_000, maxBuffer: 1 << 20 })
check('D10 cwd 越出沙箱根 → ok:false', isBad(cwdOut), cwdOut?.reason)

const argvBad = await rpc({ op: 'git.run', cwd: PROJ, argv: ['--version', 7], timeoutMs: 5_000, maxBuffer: 1 << 20 })
check('D11 argv 混了非字符串 → ok:false', isBad(argvBad), argvBad?.reason)

const seq = await rpc({ op: 'git.sequencer', gitDir: `${PROJ}/.git` })
check('D12 git.sequencer 读得动(干净仓库 = none)', isOk(seq) && seq.value?.kind === 'none', JSON.stringify(seq.value))
const seqOut = await rpc({ op: 'git.sequencer', gitDir: `${HOME}/.git` })
check('D13 git.sequencer 的 gitDir 越界 → ok:false', isBad(seqOut), seqOut?.reason)

// ══ E. raw.*(任务 #12:executable 位跨 mac↔Linux)══════════════════════════════
G('E. raw.* 与 executable 位(任务 #12)')

const hookDir = `${PROJ}/.git/hooks`
const hookPath = `${hookDir}/pre-commit`
const wrote = await rpc({ op: 'raw.write', path: hookPath, content: '#!/bin/sh\nexit 0\n', mode: 0o755 })
check('E1 raw.write 带 mode', isOk(wrote) && wrote.value.ok === true, JSON.stringify(wrote.value))
const hookStat = await rpc({ op: 'raw.stat', path: hookPath })
check(
  'E2 ★ mode 0755 写下去,executable 位在 Linux 上读得出来(hasHook 靠它)',
  isOk(hookStat) && hookStat.value.exists === true && hookStat.value.file === true && hookStat.value.executable === true,
  JSON.stringify(hookStat.value)
)

const plainPath = `${PROJ}/.git/hooks/not-a-hook`
await rpc({ op: 'raw.write', path: plainPath, content: 'x\n' })
const plainStat = await rpc({ op: 'raw.stat', path: plainPath })
check(
  'E3 ★ 不带 mode 写的文件 executable=false(否则 hasHook 会把每个文件都当钩子)',
  isOk(plainStat) && plainStat.value.executable === false,
  JSON.stringify(plainStat.value)
)

// 反向:VM 里 chmod 出来的可执行文件(不是 RPC 写的)也要认
const preexisting = await rpc({ op: 'raw.stat', path: `${PROJ}/run.sh` })
check(
  'E4 VM 里 chmod +x 出来的文件也认(不是只有自己写的才对)',
  isOk(preexisting) && preexisting.value.executable === true,
  JSON.stringify(preexisting.value)
)
const preplain = await rpc({ op: 'raw.stat', path: `${PROJ}/plain.txt` })
check('E5 644 的文件 executable=false', isOk(preplain) && preplain.value.executable === false, JSON.stringify(preplain.value))

const dirStat = await rpc({ op: 'raw.stat', path: PROJ })
check(
  'E6 目录:dir=true 且 executable=false(目录的 x 位不是「可执行」)',
  isOk(dirStat) && dirStat.value.dir === true && dirStat.value.executable === false,
  JSON.stringify(dirStat.value)
)

const goneStat = await rpc({ op: 'raw.stat', path: `${PROJ}/no-such-file` })
check(
  'E7 不存在 → ok:true + exists:false(「读不到」不是「不办」)',
  isOk(goneStat) && goneStat.value.exists === false,
  JSON.stringify(goneStat.value)
)

const rawReadGone = await rpc({ op: 'raw.read', path: `${PROJ}/no-such-file` })
check('E8 raw.read 不存在 → ok:true + null', isOk(rawReadGone) && rawReadGone.value === null, JSON.stringify(rawReadGone))

const rawReadOut = await rpc({ op: 'raw.read', path: '/etc/passwd' })
check('E9 raw.read 越界 → ok:false(和「读不到」分开)', isBad(rawReadOut), rawReadOut?.reason)

const tmp = await rpc({ op: 'raw.mkdtemp', prefix: `${PROJ}/.git/h7-tmp-` })
check(
  'E10 raw.mkdtemp(git 的临时目录)',
  isOk(tmp) && typeof tmp.value === 'string' && tmp.value.startsWith(`${PROJ}/.git/h7-tmp-`),
  tmp.value
)

const rmOk = await rpc({ op: 'raw.unlink', path: plainPath })
check('E11 raw.unlink', isOk(rmOk) && rmOk.value.ok === true, JSON.stringify(rmOk.value))
const rmGone = await rpc({ op: 'raw.unlink', path: plainPath })
check('E12 raw.unlink 删已经没了的 → ok:true + {ok:false}', isOk(rmGone) && rmGone.value.ok === false, JSON.stringify(rmGone.value))

// ══ F. 时延 —— 把拍的数换成量的数(任务 #13)════════════════════════════════════
G('F. 真实时延(任务 #13)')

const bigStat = await rpc({ op: 'fs.listAll', root: BIG })
const bigCount = isOk(bigStat) ? bigStat.value.length : 0
note('F0 测量对象', `${BIG}(索引到 ${bigCount} 个文件)`)

async function median(label, body, n = 5) {
  const xs = []
  for (let i = 0; i < n; i++) {
    const { ms } = await timed(body)
    xs.push(ms)
  }
  xs.sort((a, b) => a - b)
  const mid = xs[Math.floor(n / 2)]
  note(label, `中位 ${mid.toFixed(0)}ms(${xs.map((x) => x.toFixed(0)).join('/')})`)
  return mid
}

await median('F1 fs.list 一层目录', { op: 'fs.list', root: BIG, path: '' })
await median('F2 fs.read 一个文件', { op: 'fs.read', root: PROJ, path: 'a.txt' })
// listAll 有 5s 索引缓存 —— 第一次是真扫,后面是缓存。两个数都报。
const cold = await timed({ op: 'fs.listAll', root: `${BIG}` })
note('F3 fs.listAll(命中 5s 缓存)', `${cold.ms.toFixed(0)}ms`)
const searchTimed = await timed({
  op: 'fs.search',
  root: BIG,
  query: 'export function',
  flags: { caseSensitive: false, wholeWord: false, regex: false }
})
note(
  'F4 ★ fs.search 全文搜(节点里搜完只回成品)',
  `${searchTimed.ms.toFixed(0)}ms,${searchTimed.out?.value?.hits?.length ?? '?'} 处,truncated=${searchTimed.out?.value?.truncated}`
)
// ⚠️ F4 命中很多 ⇒ `truncated:true` ⇒ 它**没有扫完**就返回了,那个数不能当"全文搜的时延"。
// 真正要对标超时上限的是**最坏情况**:一个必然不存在的词 —— 只有把每个文件读完才能说"没有"。
const missTimed = await timed({
  op: 'fs.search',
  root: BIG,
  query: 'zzq-h7-needle-that-cannot-exist-zzq',
  flags: { caseSensitive: true, wholeWord: false, regex: false }
})
note(
  'F4b ★★ fs.search 最坏情况(搜一个不存在的词 = 必须扫完每个文件)',
  `${missTimed.ms.toFixed(0)}ms,${missTimed.out?.value?.hits?.length ?? '?'} 处,truncated=${missTimed.out?.value?.truncated}`
)
const findTimed = await timed({ op: 'fs.findFiles', root: BIG, query: 'ipc', limit: 50 })
note('F5 fs.findFiles(⌘P)', `${findTimed.ms.toFixed(0)}ms,${findTimed.out?.value?.length ?? '?'} 条`)
const gitStatusTimed = await timed({
  op: 'git.run',
  cwd: PROJ,
  argv: ['status', '--porcelain'],
  timeoutMs: 10_000,
  maxBuffer: 1 << 20
})
note('F6 git.run status', `${gitStatusTimed.ms.toFixed(0)}ms`)

// ── 汇总 ──────────────────────────────────────────────────────────────────────
const failed2 = rows.filter((r) => !r.pass)
console.log(`\n${'═'.repeat(70)}`)
console.log(`判定项 ${rows.length} 条,通过 ${rows.length - failed2.length},失败 ${failed2.length}`)
if (failed2.length) {
  console.log('失败项:')
  for (const r of failed2) console.log(`  ✗ [${r.group}] ${r.name}`)
}
console.log(failed2.length === 0 ? 'H7_REAL_PASS ✅' : 'H7_REAL_FAIL ❌')
process.exit(failed2.length === 0 ? 0 : 5)
