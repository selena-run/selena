// 设置 →「节点」→「本机的会话记录目录」——把系统 `~/.claude` 里的旧会话接过来。
//
// 由来见 设计文档「第三步 —— 接旧历史」:2026-09-02 把 `CLAUDE_CONFIG_DIR`
// 钉死到 `<userData>/claude-home` 之后,老用户 `~/.claude` 下的历史读不到了,一句报错都没有。
// `claude-home-migrate.ts` 的单测(mkdtempSync 出来的合成夹具)已经把搬家逻辑本身钉死了 13 条 +
// 7 条变异验证,**这支探针补的是它够不着的那一半**:真·设置页 →真点按钮 →真主进程 IPC
// →真文件系统,这条链有没有接对(preload 桥、React 状态、二次确认、报告文案、`load()` 重读)。
//
// ── 为什么敢用真的 `os.homedir()` 而不用假的 ────────────────────────────────────
// 这个字段读的是**系统真实家目录**下的 `~/.claude`(`system-ipc.ts` 里 `join(homedir(), '.claude')`,
// 不经 `SELENA_HOME`)——harness 文首铁律 1 的"第二个缺口"点名过这正是 `homedir()` 不受
// `SELENA_HOME` 摆布的那个坑。能安全测它,靠的是 `launchApp` 默认(`realHome` 不传即为 false)
// 就把子进程的 **`HOME` 环境变量本身**指向了临时 profile(harness.mjs:245 `env.HOME = profile`)——
// 而 Node 的 `os.homedir()` 在 POSIX 上优先读 `$HOME`。于是只要不传 `realHome:true`,应用里的
// `homedir()` 和这支探针在起 app **之前**用来造夹具的 `os.homedir()` 是不同的东西:探针进程
// 自己的 `os.homedir()` 还是真实家目录,而**子进程**(被测的 Selena)看到的 `$HOME` 已经是
// profile。所以夹具必须写进 `profile/.claude/...`(把 profile 当成"将来那个子进程的家"来摆),
// 不能写进探针进程自己的 `homedir()/.claude`——那才是会碰真实数据的写法。
// `CLAUDE_CONFIG_DIR` 那边(目标)同一份 profile 也兼着 `--user-data-dir`,所以
// `<profile>/claude-home` 和 `<profile>/.claude` 是同一棵临时树下的两个兄弟目录,零风险。
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { launchApp, check, group, ok, openSettings, report } from './harness.mjs'
import { gatewayAccounts, modelConfig, butler } from './seeds.mjs'

/** 往 `<profile>/.claude/...` 里摆一份**真实形状、体积小**的旧历史:一个项目、一段会话、
 *  一份文件检查点、一条命令历史。字节数刻意都 < 1024,好让 `fmtBytes` 的输出是确定的整数
 *  `"N B"`,断言不必对付四舍五入。
 *
 *  项目目录里额外摆一个不以 `.jsonl` 结尾的文件(`notes.txt`)——用来验证「文件总数」和
 *  「会话数」这两个数**不是同一个东西**:2 个文件里只有 1 个够格算一段会话。
 */
function seedFakeClaudeHome(profile) {
  const claude = join(profile, '.claude')
  const projDir = join(claude, 'projects', '-fake-proj-a')
  mkdirSync(projDir, { recursive: true })
  writeFileSync(join(projDir, 'sess-one.jsonl'), 'S'.repeat(40)) // 40 B,算 1 段会话
  writeFileSync(join(projDir, 'notes.txt'), 'D'.repeat(10)) // 10 B,不是 .jsonl,不算会话

  const fhDir = join(claude, 'file-history', 'hist-uuid-1')
  mkdirSync(fhDir, { recursive: true })
  writeFileSync(join(fhDir, 'checkpoint.json'), 'F'.repeat(30)) // 30 B

  writeFileSync(join(claude, 'history.jsonl'), 'H'.repeat(20)) // 20 B

  return { sessions: 1, files: 4, bytes: 100 } // 40+10+30+20
}

group('设置 → 节点 →「本机的会话记录目录」:计划展示 → 二次确认 → 真的搬 → 报告 → 重读')

// ── 场景 A:有旧数据 —— 全流程 ────────────────────────────────────────────────
const profileA = mkdtempSync(join(tmpdir(), 'selena-e2e-claude-home-'))
const expect = seedFakeClaudeHome(profileA)

const { app, page } = await launchApp({
  profile: profileA,
  seed: { 'model-config.json': modelConfig(), 'accounts.json': gatewayAccounts(), 'butler.json': butler() }
})

await openSettings(page, '节点')
await page.waitForSelector('#set-claude-home')
const fieldText = () => page.locator('#set-claude-home').innerText()

await check('M1', '计划阶段:总账(段数 / 文件数 / 字节数)如实显示,且「文件数」≠「会话数」', async () => {
  const t = await fieldText()
  ok(t.includes(`还躺着 ${expect.sessions} 段`), `没看到「还躺着 ${expect.sessions} 段」——实际:${t}`)
  ok(t.includes(`${expect.files} 个文件`) && t.includes(`${expect.bytes} B`), `总账对不上(期望 ${expect.files} 个文件 / ${expect.bytes} B)——实际:${t}`)
  // projects 那一项:2 个文件但只有 1 段会话 —— 这俩数不该被混成一个。字节数是**整棵子树**
  // 的和(40 B 的会话 + 10 B 的 notes.txt = 50 B),不是只数那段算进「会话」的文件。
  ok(t.includes('1 段 / 2 个文件 · 50 B'), `projects 那一行没分清"会话数"和"文件数",或字节数不对——实际:${t}`)
  ok(t.includes('1 个文件 · 30 B'), `file-history 那一行不对——实际:${t}`)
  ok(t.includes('1 个文件 · 20 B'), `history.jsonl 那一行不对——实际:${t}`)
  ok(!t.includes('调试实例'), `不是 selena-dev 的 profile 却出现了调试实例警告——实际:${t}`)
})

await check('M2', '一颗按钮不直接动手 —— 点「接过来…」先进二次确认,危险按钮报对数', async () => {
  ok((await fieldText()).includes('接过来…'), '没看到「接过来…」入口按钮')
  await page.locator('#set-claude-home button', { hasText: '接过来…' }).click()
  const danger = page.locator('#set-claude-home button.settings__btn--danger')
  await danger.waitFor()
  const t = await danger.textContent()
  ok(t.includes(`确定,把 ${expect.sessions} 段接过来`), `确认按钮文案不对:${t}`)
  ok(await page.locator('#set-claude-home button', { hasText: '算了' }).isVisible(), '「算了」退出按钮不在')
})

await check('M3', '「算了」不动盘 —— 源目录原样还在', async () => {
  await page.locator('#set-claude-home button', { hasText: '算了' }).click()
  await page.waitForTimeout(80)
  ok(!(await page.locator('#set-claude-home button.settings__btn--danger').isVisible()), '点了「算了」危险按钮还在')
  ok(existsSync(join(profileA, '.claude', 'projects', '-fake-proj-a', 'sess-one.jsonl')), '「算了」之后源文件却不见了')
})

await check('M4', '真的点确定:文件从系统 ~/.claude 挪到 Selena 自己的 claude-home,源侧清空', async () => {
  await page.locator('#set-claude-home button', { hasText: '接过来…' }).click()
  await page.locator('#set-claude-home button.settings__btn--danger').click()
  const reportLine = page.locator('#set-claude-home .settings__hint--accent', { hasText: '搬好了' })
  await reportLine.waitFor({ timeout: 10_000 })
  const t = await reportLine.textContent()
  ok(t.includes(`搬好了:${expect.files} 个文件(${expect.bytes} B)`), `报告的总数不对:${t}`)
  ok(t.includes(`其中 ${expect.files} 个是整目录一次搬完的`), `目标侧是空的,理应整棵子树一次 rename、全部走快路——实际:${t}`)
  ok(!/没搬成|⚠️/.test(t), `不该有失败/跳过,实际报告:${t}`)
  ok(t.includes('历史侧栏合上再展开一次就会重读'), `报告漏了"去哪看"的那句提示:${t}`)

  // 不只信文案——直接读盘,证明字节真的挪动了地方。
  const to = join(profileA, 'claude-home')
  ok(existsSync(join(to, 'projects', '-fake-proj-a', 'sess-one.jsonl')), '目标侧没有搬过去的会话文件')
  ok(existsSync(join(to, 'file-history', 'hist-uuid-1', 'checkpoint.json')), '目标侧没有搬过去的检查点')
  ok(existsSync(join(to, 'history.jsonl')), '目标侧没有搬过去的命令历史')
  ok(!existsSync(join(profileA, '.claude', 'projects', '-fake-proj-a')), '源侧的项目目录搬完了还留着空壳')
  ok(!existsSync(join(profileA, '.claude', 'file-history')), '源侧的 file-history 搬完了还留着空壳')
  ok(!existsSync(join(profileA, '.claude', 'history.jsonl')), '源侧的 history.jsonl 搬完了还在')
})

await check('M5', '搬完自动重读:这一格如实说「没有可接的了」,不再给按钮', async () => {
  const t = await fieldText()
  ok(t.includes('系统那份里没有可接的旧记录'), `搬完之后没有变成"空账"的措辞——实际:${t}`)
  ok(!(await page.locator('#set-claude-home button', { hasText: '接过来…' }).isVisible()), '搬完了「接过来…」按钮还在,像是还有东西可搬')
})

await app.close()

// ── 场景 B:调试实例(userData basename 精确等于 selena-dev)—— 警示要出现 ──────
group('设置 → 节点:调试实例(selena-dev)搬的是调试实例自己的目录,界面要大声说')

const devWrap = mkdtempSync(join(tmpdir(), 'selena-e2e-devwrap-'))
const profileB = join(devWrap, 'selena-dev') // basename 必须精确等于 DEV_USER_DATA_DIR 常量
mkdirSync(profileB, { recursive: true })

const B = await launchApp({
  profile: profileB,
  seed: { 'model-config.json': modelConfig(), 'accounts.json': gatewayAccounts(), 'butler.json': butler() }
})
await openSettings(B.page, '节点')
await B.page.waitForSelector('#set-claude-home')

await check('M6', 'userData basename 精确等于 selena-dev 时,红色警示挂出来', async () => {
  const t = await B.page.locator('#set-claude-home').innerText()
  ok(t.includes('调试实例'), `没看到调试实例警示——实际:${t}`)
  ok(t.includes('selena-dev'), `警示里没点名 selena-dev 这个路径——实际:${t}`)
  ok(
    await B.page.locator('#set-claude-home .settings__hint--bad', { hasText: '调试实例' }).isVisible(),
    '警示没有用 --bad 那个醒目样式'
  )
})

await B.app.close()

report()
