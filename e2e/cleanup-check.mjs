// 残留清理的自检 —— **直接跑 cleanup.mjs / probe-sandbox.mjs 里的真函数**,在临时夹具上验。
//
// 为什么值得单独一个文件:这套逻辑的破坏方式全是「静默」的 —— 少扫一类残留、误删一条真会话、
// 或者判据写反了把真实历史当成测试残留。正常跑一遍 e2e 一条都测不到(它只在**清理过头或不够**
// 时才显现,而两种都不会让任何断言变红)。零成本、一秒跑完。
// `node e2e/cleanup-check.mjs`(已并进 npm run e2e)。
//
// ⚠️ 夹具**只在临时目录里造**,一个字节都不碰真实 ~/.claude —— 自检本身不能变成新的污染源。

import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  E2E_PROMPTS,
  PROJECTS,
  REAL_SWEEP_DIRS,
  REAL_WATCH_DIRS,
  isTestTempName,
  makeDeadSlugJudge,
  newRealSessions,
  slugFor,
  snapshotRealSessions
} from './cleanup.mjs'
import { assertSafeCwd, cleanEnv, probeSandbox } from './probe-sandbox.mjs'

let bad = 0
const fail = (m) => {
  console.log(`  \x1b[31m✗\x1b[0m ${m}`)
  bad++
}
const ok = (cond, m) => {
  if (!cond) fail(m)
}

// ── ① slug 规则:与 Claude Code 的目录命名一致 ────────────────────────────────
ok(
  slugFor('/private/var/folders/_l/32bq/T/selena-e2e-01DtTi') === '-private-var-folders--l-32bq-T-selena-e2e-01DtTi',
  'slugFor 与 Claude Code 的命名规则不一致'
)

// ── ② 探针沙箱:cwd 永远是临时的,连 realHome 也不例外 ─────────────────────────
{
  const TMP = realpathSync(tmpdir())
  for (const realHome of [false, true]) {
    const sbx = probeSandbox({ realHome, linkClaude: false, label: 'selfcheck' })
    ok(realpathSync(sbx.cwd).startsWith(TMP), `probeSandbox({realHome:${realHome}}) 的 cwd 必须在临时目录里`)
    ok(sbx.env.SELENA_HOME === sbx.dir, `probeSandbox({realHome:${realHome}}) 必须把 SELENA_HOME 指进沙箱`)
    // realHome 的语义:只放开 HOME,cwd 照旧隔离(所以真实历史仍然一条都不多)
    ok(
      realHome ? sbx.env.HOME !== sbx.dir : sbx.env.HOME === sbx.dir,
      `realHome:${realHome} 时 HOME 的指向不对`
    )
    rmSync(sbx.dir, { recursive: true, force: true })
  }
}

// ── ③ cleanEnv:铁律 2/4/5 的每一条都要摘掉 ──────────────────────────────────
{
  const e = cleanEnv({
    PATH: '/usr/bin',
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_RENDERER_URL: 'http://localhost:5173',
    NODE_ENV: 'development',
    CLAUDE_CODE_ENTRYPOINT: 'claude-vscode',
    CLAUDE_CODE_ENABLE_TASKS: '0',
    npm_lifecycle_script: 'electron-vite dev'
  })
  for (const k of [
    'ELECTRON_RUN_AS_NODE',
    'ELECTRON_RENDERER_URL',
    'NODE_ENV',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_ENABLE_TASKS',
    'npm_lifecycle_script'
  ])
    ok(!(k in e), `cleanEnv 漏摘了 ${k}(它会改变应用形态 → 假绿/假红)`)
  ok(e.PATH === '/usr/bin', 'cleanEnv 不该动无关变量')
}

// ── ④ assertSafeCwd:真实目录必须拦下,临时目录必须放行 ────────────────────────
{
  const threw = (fn) => {
    try {
      fn()
      return false
    } catch {
      return true
    }
  }
  ok(threw(() => assertSafeCwd(join(process.env.HOME ?? '/Users/x', 'Selena'))), 'assertSafeCwd 应拦下真实日常工作台')
  ok(threw(() => assertSafeCwd('/Users/x/workspace/selena')), 'assertSafeCwd 应拦下真实项目目录')
  ok(!threw(() => assertSafeCwd(join(tmpdir(), 'selena-probe-x'))), 'assertSafeCwd 不该拦临时目录')
}

// ── ⑤ 死历史判据:目录没了才算死,还在的一条都不许动 ──────────────────────────
//
// 调的是 cleanup.mjs 导出的**真判据**(`makeDeadSlugJudge`),夹具是真的临时目录 ——
// 这条曾经在自检里复算过一份判据,而复算的那份**和实现同时写错**(把根 slug 也放进 live 集合,
// 于是每个候选都被前缀匹配成"活的",一条都删不掉)。判据只能有一份。
{
  const root = mkdtempSync(join(tmpdir(), 'selena-selfcheck-root-'))
  const alive = join(root, 'alive-profile')
  mkdirSync(join(alive, 'Selena'), { recursive: true })
  const goneName = 'gone-profile'
  const rootSlug = slugFor(realpathSync(root))
  const isDead = makeDeadSlugJudge(realpathSync(root))

  ok(!isDead(slugFor(realpathSync(alive))), '目录还在的 slug 不该被判死')
  ok(!isDead(`${slugFor(realpathSync(alive))}-Selena`), '子目录(日常工作台)派生的 slug 不该被判死')
  ok(isDead(`${rootSlug}-${goneName}`), '目录已消失的 slug 必须判死')
  ok(!isDead(rootSlug), '临时根自己不该被判死(可能是别的工具留下的)')
  ok(!isDead('-Users-someone-Selena'), '真实目录的 slug 绝不能被判死')
  // slug 是有损的:`x.y` 和 `x-y` 压成同一个名字。真机上撞到过这一例(`tmp.ZET7198yGX`)——
  // 有一个现存路径能解释这个 slug,就不许判死。删目录这档事,漏删只是多占几 KB,误删是毁历史。
  mkdirSync(join(root, 'coll.ision'), { recursive: true })
  const collided = makeDeadSlugJudge(realpathSync(root))
  ok(!collided(`${rootSlug}-coll-ision`), 'slug 撞了(x.y 与 x-y 同名)时必须保守地当成活的')
  rmSync(root, { recursive: true, force: true })
}

// ── ⑥ 两档范围各自的边界(收紧了会漏、放宽了会天天误报)────────────────────────
{
  ok(
    REAL_WATCH_DIRS.length === 1 && REAL_WATCH_DIRS[0].endsWith('/Selena'),
    '实时警告只该盯日常工作台 —— 加上 userData 会被后台任务刷成每轮必响(120/269 天生零助手回复)'
  )
  ok(
    REAL_SWEEP_DIRS.some((d) => d.includes('Application Support')),
    '内容签名那一关必须也扫 userData —— 实测在那儿逮到过一条漏出去的「你好」'
  )
  ok(REAL_SWEEP_DIRS.length > REAL_WATCH_DIRS.length, '扫描范围应当宽于警告范围')
  for (const d of REAL_SWEEP_DIRS) ok(!d.startsWith(tmpdir()), `真实目录清单里不该有临时目录:${d}`)
}

// ── ⑦ 内容签名:全在名单里才算测试残留,混进一句真话就必须放过 ────────────────
{
  ok(E2E_PROMPTS.has('你好') && E2E_PROMPTS.has('hi'), '两次真实漏出的首句必须在名单里')
  const judge = (texts) => texts.length > 0 && texts.every((t) => E2E_PROMPTS.has(t))
  ok(judge(['hi']), '纯 hi 的会话应判为测试残留')
  ok(judge(['你好', 'hi']), '全在名单里的多轮会话应判为测试残留')
  ok(!judge(['hi', '帮我看下这个报错']), '混进用户真话的会话绝不能判成测试残留')
  ok(!judge([]), '空会话不该判定(拿不到证据)')
}

// ── ⑧ 看门狗必须**真的会响** ─────────────────────────────────────────────────
//
// 这条是全自检里最要紧的一条。收尾那句「真实对话历史里多出了会话」在正常情况下永远不响,
// 而**一条永远不响的警告和没有这条警告长得一模一样** —— 本仓已经因为"沉默被当成成功"栽过
// 好几次(消息扫描 0 条、日程同步 0 条、插件"读不到会议室名")。所以这里亲手种一条,要求它报出来。
//
// 走的是**真实代码路径**(snapshotRealSessions / newRealSessions,连 PROJECTS 都是真的),
// 只把「被盯的目录」换成一个临时目录 —— 于是它派生的 slug 目录天生带临时前缀,
// 事后自己删掉,而且即便漏删也会被 sweepDeadTempSlugs 收走。用户数据一个字节不碰。
{
  const fakeCwd = mkdtempSync(join(tmpdir(), 'selena-selfcheck-watch-'))
  const slugDir = join(PROJECTS, slugFor(realpathSync(fakeCwd)))
  try {
    mkdirSync(slugDir, { recursive: true })
    const line = (t) => `${JSON.stringify({ type: 'user', cwd: fakeCwd, message: { content: [{ type: 'text', text: t }] } })}\n`
    writeFileSync(join(slugDir, 'old.jsonl'), line('基线里就有的一段'))

    const snap = snapshotRealSessions([fakeCwd])
    ok(newRealSessions(snap, [fakeCwd]).length === 0, '什么都没发生时看门狗不该响(误报会把人训练成不再读它)')

    writeFileSync(join(slugDir, 'leaked.jsonl'), line('hi'))
    const found = newRealSessions(snap, [fakeCwd])
    ok(found.length === 1, `种了一条就必须报出一条,实际 ${found.length} 条`)
    ok(found[0]?.file === 'leaked.jsonl', '报出来的应当是新种的那个文件')
    ok(found[0]?.firstPrompt === 'hi', `报告里要带上首句(才判断得出是不是自己聊的),实际「${found[0]?.firstPrompt}」`)
    ok(found[0]?.cwd === fakeCwd, '报告里要带上是哪个 cwd 写的')
  } finally {
    rmSync(slugDir, { recursive: true, force: true })
    rmSync(fakeCwd, { recursive: true, force: true })
  }
}

// ── ⑨ 前缀判据的边界:测试夹具全收,别人的东西一个不碰 ────────────────────────
//
// 这一档是**删目录**,所以两侧都要钉住。收进 vitest 夹具是刻意的,但绝不能只凭"在临时目录里"
// 就下手 —— 那会去删别的工具的临时文件,更会去删**我们自己的生产运行态**(见下面那条)。
{
  for (const n of ['selena-e2e-abc', 'selena-badurl-x', 'selena-probe-x', 'selena-git-clone-x', 'selena-store-x'])
    ok(isTestTempName(n), `应认出测试临时目录:${n}`)
  for (const n of ['tmp-ZET7198yGX', 'com.apple.something', 'nix-build-x', 'selena', 'vscode-typescript'])
    ok(!isTestTempName(n), `不该把别人的临时目录当成测试残留:${n}`)
  // ⚠️ 执行节点的运行态根(src/main/harness/node/runtime-tmp.ts 的 RUNTIME_TMP_DIR)。
  //    2026-09-04 的真事故:节点的技能缓存/装配目录当时直接开在 tmpdir 顶层、名字命中这条正则,
  //    被 sweepStale 删掉 ⇒ 用户的技能**静默**整份挂不上。改法是把运行态收进这个固定名目录,
  //    而它成立的**唯一**理由就是这个名字不匹配 `selena-[a-z0-9]+-`(后面没有第二个 `-`)。
  //    谁哪天想把它改成 `selena-node-runtime` 之类,这条断言会当场红给他看。
  ok(!isTestTempName('selena-runtime'), '生产运行态根不能被当成测试残留:selena-runtime')
}

// 自检自己不许留下东西(它正是在测清理,自己漏一个目录就太讽刺了)
{
  const leftover = readdirSync(tmpdir()).filter((n) => n.startsWith('selena-selfcheck'))
  ok(leftover.length === 0, `自检留下了临时目录:${leftover.join(', ')}`)
}

if (bad) {
  console.log(`\x1b[31m残留清理自检:${bad} 条不通过\x1b[0m`)
  process.exit(1)
}
console.log('\x1b[32m残留清理自检:通过\x1b[0m(slug 规则 / 沙箱 cwd / cleanEnv / 死历史判据 / 内容签名 / 新增判据)')
