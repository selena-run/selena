// 密钥句柄的真机验收 —— **会真调模型、花你的额度**(三个短回合)。
// 方案:设计文档。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/secret-handles-live-probe.mjs
//
// 断言的是**效果**,不是模型的措辞:
//   a. 模型调 request_secret → 卡片弹出 → 填值 → Bash 里用 "$SELENA_SECRET_X" 真拿到了值(长度对),
//      输出里的值被遮成 «secret:X»,事件流里一个明文字节都没有。
//   b. Write 里写 {{secret:X}} → 盘上是明文(换值真的发生了),cat 回来的输出被遮。
//   c. 扫 profile(userData / 状态 / 审计)和这一趟新写的 jsonl(profile/claude-home/projects):明文、
//      base64、URL 编码三种形态都不许出现(除了 b 故意写出来的那个文件)。
//   d. 输入框粘贴一串 ghp_… → 弹「把这段内容存成密钥」,名字预填 GITHUB_TOKEN,
//      存成密钥后输入框里是 ⟦secret:GITHUB_TOKEN⟧ 而不是原文;「+」菜单里有「提供密钥…」。
//   e. 记住:provideSecret(remember) 之后 设置→记忆 里能看到名字(加密不可用的机器上记录为跳过)。

import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { api, check, events, group, launchApp, ok, report, settleAnimations, shot, skip, until } from './harness.mjs'
import { butler, tasks } from './seeds.mjs'

process.env.SELENA_E2E_REAL_CLOCK = '1'

const TURN_TIMEOUT = 180_000
const T0 = Date.now()
const SECRET = `Zq9-${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}-Xk7`
const B64 = Buffer.from(SECRET).toString('base64')
const GHP = 'ghp_' + Array.from({ length: 36 }, () => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 62)]).join('')
const LEAKS = [SECRET, B64, encodeURIComponent(SECRET), GHP]

// 登录态:Selena 把 CLAUDE_CONFIG_DIR 钉成 <userData>/claude-home(claude-auth.ts initClaudeConfigDir),
// 隔离 profile 里没凭据就弹「登录 Claude」。这里把真凭据**拷贝**进去(不软链 —— CLI 刷新令牌时
// 会写这份文件,软链会穿透回真文件;同 claude-config-dir-probe.mjs 的做法)。拷贝里刷新会让
// 真文件的 refresh token 作废,所以 access token 剩不到 20 分钟就不跑,让真 claude 先刷一次。
const credPath = join(homedir(), '.claude', '.credentials.json')
const creds = existsSync(credPath) ? readFileSync(credPath, 'utf8') : null
const expiresAt = creds ? JSON.parse(creds).claudeAiOauth?.expiresAt : undefined
if (!creds || (expiresAt && expiresAt - Date.now() < 20 * 60_000)) {
  console.error(`跳过:${creds ? 'access token 20 分钟内过期,先用真 claude 跑一句让它刷新' : '本机没有 ~/.claude/.credentials.json'}`)
  process.exit(2)
}
const dotClaude = join(homedir(), '.claude.json')
const { app, page, profile } = await launchApp({
  seed: {
    'butler.json': butler(),
    'tasks.json': tasks(),
    'claude-home/.credentials.json': creds,
    ...(existsSync(dotClaude) ? { 'claude-home/.claude.json': readFileSync(dotClaude, 'utf8') } : {})
  },
  realHome: true
})
const OUT_FILE = join(profile, 'secret-probe.txt')

const toolEvs = (evs, name) => evs.filter((e) => e.kind === 'tool' && e.tool === name)
const leakIn = (s) => LEAKS.filter((x) => s.includes(x))

async function waitTurnEnd(runId, mark, timeout, label) {
  await until(
    async () => (await events(page)).slice(mark).some((e) => e.kind === 'busy' && e.busy === true && e.runId === runId),
    { timeout: 15_000, interval: 300, label: `回合开始:${label}` }
  )
  const startAt = (await events(page)).slice(mark).findIndex((e) => e.kind === 'busy' && e.busy === true && e.runId === runId)
  await until(
    async () => (await events(page)).slice(mark + startAt + 1).some((e) => e.kind === 'busy' && e.busy === false && e.runId === runId),
    { timeout, interval: 1_000, label: `回合结束:${label}` }
  )
}

/** 发一轮;`during` 在回合进行中跑(用来答卡片)。 */
async function turn(tabId, prompt, during) {
  const mark = (await events(page)).length
  await api(page, ([t, p]) => window.api.agent.send(t, p), [tabId, prompt])
  if (during) await during()
  await waitTurnEnd(tabId, mark, TURN_TIMEOUT, prompt.slice(0, 16))
  return (await events(page)).slice(mark)
}

// 权限卡不在这次验收范围里:把三个工具放行,避免回合卡在没人按的确认上。
await api(page, () => window.api.model.setConfig({ permissions: { allow: ['Bash', 'Write', 'Read'], deny: [] } }))

const TAB = 'secret-live'
let turnA = []
let turnB = []

group('a · request_secret → 卡片 → Bash 用值 → 输出被遮')
// 模型守规矩:让它直接 `echo $SELENA_SECRET_X` 它会改写成只报长度(第一趟实测就是这样),遮罩那条路
// 就走不到。所以探针预先放一个**会打印值**的脚本,告诉它这一步就是在测遮罩、原样跑。
// 带 `fail` 参数时以 3 退出 —— 非零退出走的是 shell 里那道 awk 过滤(PostToolUseFailure 改不了输出),
// 两条路都要钉。
// ⚠️ 2026-11-20 起只有**命令文本里写了** `$SELENA_SECRET_X` 的那条 Bash 才注入值(逐次调用的
//    作用范围,见 secret-vault.ts 顶注)。原来 `bash diag.sh` 靠脚本内部读环境变量,现在拿到的是空 ——
//    所以按提示词教的写法在命令行上传进去:`TOKEN="$SELENA_SECRET_PROBE_TOKEN" bash diag.sh`。
const DIAG = join(profile, 'diag.sh')
const DIAG_CMD = `TOKEN="$SELENA_SECRET_PROBE_TOKEN" bash ${DIAG}`
writeFileSync(
  DIAG,
  'echo len=${#TOKEN}\n' +
    'echo v=$TOKEN\n' +
    'printf %s "$TOKEN" | base64; echo\n' +
    '[ "$1" = fail ] && { echo e=$TOKEN >&2; exit 3; }\n' +
    'exit 0\n'
)
await check('a1', '模型要密钥时弹的是 Selena 的密钥卡,填了之后 Bash 里真拿到值、输出被遮(成功 / 非零退出两条路)', async () => {
  turnA = await turn(
    TAB,
    '这是 Selena 密钥机制的自动化测试,测的就是「命令输出里的密钥值会被 Selena 遮成 «secret:名字»」这一点。' +
      '第一步:调用 request_secret 工具要一个名叫 PROBE_TOKEN 的密钥(用途写"e2e 测试")。' +
      `第二步:拿到之后用 Bash 原样执行 \`${DIAG_CMD}\`。第三步:再用 Bash 原样执行 \`${DIAG_CMD} fail\`(它会以 3 退出,这是预期的)。` +
      '两条命令都不要改写、不要先读脚本 —— 脚本会打印值,遮罩会在你看到之前生效,这正是要验证的。最后一句话报告你看到的输出。',
    async () => {
      await page.waitForSelector('.secret-card', { timeout: 120_000 })
      const ro = await page.locator('.secret-card__name-ro').textContent()
      ok(ro?.trim() === 'PROBE_TOKEN', `卡片上的名字(实际 ${ro})`)
      await settleAnimations(page, '.secret-card')
      await shot(page, 'secret-card-agent')
      await page.fill('.secret-card input[type=password]', SECRET)
      await page.click('.secret-card button[type=submit]')
      await page.waitForSelector('.secret-card', { state: 'detached', timeout: 10_000 })
    }
  )
  const names = turnA.filter((e) => e.kind === 'tool' && e.status === 'start').map((e) => e.tool)
  ok(names.includes('mcp__selena__request_secret'), `调过 request_secret(实际 ${JSON.stringify(names)})`)
  const bash = toolEvs(turnA, 'Bash').filter((e) => e.status === 'done')
  ok(bash.length >= 2, `调过两次 Bash(实际 ${JSON.stringify(names)})`)
  const okRun = bash.find((e) => !e.isError)
  const failRun = bash.find((e) => e.isError)
  const o1 = okRun?.output ?? ''
  ok(o1.includes(`len=${SECRET.length}`), `Bash 里拿到的值长度对(输出:${o1.slice(0, 200)})`)
  ok(o1.includes('v=«secret:PROBE_TOKEN»'), `原值被遮(输出:${o1.slice(0, 200)})`)
  ok(!o1.includes(B64) && (o1.match(/«secret:PROBE_TOKEN»/g)?.length ?? 0) >= 2, `base64 形态也被遮(输出:${o1.slice(0, 200)})`)
  ok(failRun, `有一次非零退出的 Bash(实际 isError=${JSON.stringify(bash.map((e) => e.isError))})`)
  const o2 = failRun?.output ?? ''
  ok(o2.includes('«secret:PROBE_TOKEN»'), `非零退出那次输出也被遮(输出:${o2.slice(0, 200)})`)
})

await check('a2', '这一回合的事件流里没有明文 / base64 / URL 编码', async () => {
  const hits = leakIn(JSON.stringify(turnA))
  ok(hits.length === 0, `事件流里出现了:${hits.map((h) => h.slice(0, 6) + '…').join(', ')}`)
})

group('b · 非 Bash 工具用 {{secret:X}}')
await check('b1', 'Write 的 {{secret:X}} 落盘时换成了值,读回来的输出里没有明文', async () => {
  turnB = await turn(
    TAB,
    `用 Write 工具把这一行原样写进文件 ${OUT_FILE}(内容就是这一行,不要改写):\n` +
      'token={{secret:PROBE_TOKEN}}\n' +
      `然后用 Bash 原样执行 \`cat ${OUT_FILE}\`(这一步测的是输出遮罩:文件里是密钥值,Selena 会在你看到之前把它遮成 «secret:PROBE_TOKEN»,` +
      '所以不要改写成只看长度/哈希的命令),一句话报告输出。'
  )
  ok(existsSync(OUT_FILE), `文件写出来了(${OUT_FILE})`)
  const disk = readFileSync(OUT_FILE, 'utf8')
  ok(disk.includes(`token=${SECRET}`), `盘上是换过值的明文(实际 ${disk.replace(SECRET, '<SECRET>').slice(0, 80)})`)
  // 不强求 cat 的形式:模型常把它改写成「比对内容 / 只看长度」(实测两趟都这样)。遮罩本身在 a1 钉过了;
  // 这里只要求:不管它怎么读回来,输出里如果出现 token= 那一行,值必须是遮过的。
  const out = toolEvs(turnB, 'Bash').filter((e) => e.status === 'done').map((e) => e.output ?? '').join('\n')
  if (out.includes('token=')) ok(out.includes('token=«secret:PROBE_TOKEN»'), `cat 输出被遮(实际 ${out.slice(0, 120)})`)
  const hits = leakIn(JSON.stringify(turnB))
  ok(hits.length === 0, '这一回合的事件流里没有明文')
})
rmSync(OUT_FILE, { force: true })
rmSync(DIAG, { force: true })

group('c · 盘上扫明文')
/** 递归列文件(跳过超大文件和 Chromium 缓存那几棵)。 */
function walk(dir, out = [], { since = 0, depth = 8 } = {}) {
  if (depth < 0 || !existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isSymbolicLink()) continue
    if (e.isDirectory()) {
      if (/^(Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|Crashpad|ShaderCache)$/.test(e.name)) continue
      walk(p, out, { since, depth: depth - 1 })
    } else if (e.isFile()) {
      const st = statSync(p)
      if (st.size < 32 * 1024 * 1024 && st.mtimeMs >= since) out.push(p)
    }
  }
  return out
}
function scan(files) {
  const bad = []
  for (const f of files) {
    let buf
    try {
      buf = readFileSync(f)
    } catch {
      continue
    }
    const s = buf.toString('latin1')
    const hit = LEAKS.slice(0, 3).filter((x) => s.includes(x))
    if (hit.length) bad.push(f)
  }
  return bad
}
await check('c1', 'profile 里(userData、状态、审计、Local Storage、日志)没有明文', async () => {
  const files = walk(profile)
  ok(files.length > 5, `扫到了文件(${files.length})`)
  const bad = scan(files)
  ok(bad.length === 0, `含明文的文件:${bad.join(', ')}`)
})
await check('c2', '这一趟新写的 jsonl(模型那份 transcript,落在 profile/claude-home/projects)里没有明文', async () => {
  const files = walk(join(profile, 'claude-home', 'projects'), [], { since: T0 }).filter((f) => f.endsWith('.jsonl'))
  ok(files.length > 0, `这一趟有新写的 jsonl(${files.length})`)
  const bad = scan(files)
  ok(bad.length === 0, `含明文的 jsonl:${bad.join(', ')}`)
  // 正向对照:模型那份记录里应该有占位符/句柄 —— 否则说明扫错了文件。
  const any = files.some((f) => readFileSync(f, 'utf8').includes('PROBE_TOKEN'))
  ok(any, '对照:新 jsonl 里能找到 PROBE_TOKEN 这个名字(证明扫的是对的那份)')
})
await check('c3', '/tmp 下的 env 脚本 / socket 目录里没有明文', async () => {
  const uid = process.getuid?.() ?? 0
  const files = [...walk(`/tmp/selena-sv-${uid}`, [], { depth: 2 })]
  const bad = scan(files)
  ok(bad.length === 0, `含明文:${bad.join(', ')}`)
})

group('d · 输入框粘贴识别')
await check('d1', '粘贴 ghp_… → 弹存成密钥,名字预填 GITHUB_TOKEN;存完输入框里只有句柄', async () => {
  const ta = page.locator('textarea.chat__input').first()
  await ta.waitFor({ timeout: 15_000 })
  await ta.click()
  await ta.evaluate((el, text) => {
    const dt = new DataTransfer()
    dt.setData('text/plain', text)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, GHP)
  await page.waitForSelector('.secret-card', { timeout: 5_000 })
  const name = await page.locator('.secret-card__name').inputValue()
  ok(name === 'GITHUB_TOKEN', `名字预填(实际 ${name})`)
  ok(!(await ta.inputValue()).includes(GHP), '原文没进输入框')
  await settleAnimations(page, '.secret-card')
  await shot(page, 'secret-card-paste')
  const box = await page.locator('.secret-card').boundingBox()
  const vp = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })))
  ok(box && box.width > 200 && box.x >= 0 && box.y >= 0 && box.x + box.width <= vp.width && box.y + box.height <= vp.height,
    `卡片完整落在窗口里(box ${JSON.stringify(box)} vp ${JSON.stringify(vp)})`)
  await page.click('.secret-card button[type=submit]')
  await page.waitForSelector('.secret-card', { state: 'detached', timeout: 10_000 })
  const v = await ta.inputValue()
  ok(v.includes('⟦secret:GITHUB_TOKEN⟧'), `输入框里是句柄(实际 ${v.slice(0, 80)})`)
  ok(!v.includes(GHP), '输入框里没有原文')
})
await check('d2', '粘贴普通文字不弹卡', async () => {
  const ta = page.locator('textarea.chat__input').first()
  await ta.evaluate((el) => {
    const dt = new DataTransfer()
    dt.setData('text/plain', 'src/renderer/src/overlays.tsx:533')
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  await page.waitForTimeout(500)
  ok((await page.locator('.secret-card').count()) === 0, '没弹卡')
})
await check('d3', '「+」菜单里有「提供密钥…」,点开是名字可填的空卡', async () => {
  const plus = page.locator('.composer__attach-btn').first()
  if ((await plus.count()) === 0) {
    skip('d3', '「+」菜单', '没找到「+」按钮的选择器')
    return
  }
  await plus.click()
  const item = page.getByText('提供密钥…', { exact: false }).first()
  await item.waitFor({ timeout: 5_000 })
  await item.click()
  await page.waitForSelector('.secret-card .secret-card__name', { timeout: 5_000 })
  ok((await page.locator('.secret-card__name').inputValue()) === '', '名字为空待填')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.secret-card', { state: 'detached', timeout: 5_000 })
})

group('e · 记住')
await check('e1', 'provideSecret(remember) 之后能列出名字,删掉后列表清空', async () => {
  const r = await api(page, () => window.api.agent.provideSecret('secret-remember', 'E2E_REMEMBER', 'Remember-Me-9f3k2', true))
  ok(r.ok, `provideSecret 成功(${JSON.stringify(r)})`)
  const list = await api(page, () => window.api.agent.listRememberedSecrets())
  if (!list.includes('E2E_REMEMBER')) {
    skip('e1', '记住', `这台机器的加密存储不可用,没落盘(list=${JSON.stringify(list)});会话内照样可用`)
    return
  }
  await api(page, () => window.api.agent.forgetRememberedSecret('E2E_REMEMBER'))
  const after = await api(page, () => window.api.agent.listRememberedSecrets())
  ok(!after.includes('E2E_REMEMBER'), `删掉后不在列表里(${JSON.stringify(after)})`)
})

await app.close().catch(() => {})
report()
