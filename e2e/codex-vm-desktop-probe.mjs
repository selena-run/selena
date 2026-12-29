// ─────────────────────────────────────────────────────────────────────────────
// VM 上的 Codex,**真桌面**这一侧(多引擎方案 P4)—— out/ 产物 + 一台假 VM + 真 codex
// ─────────────────────────────────────────────────────────────────────────────
//
// `codex-node-probe` 直接拨节点,跳过了桌面:选引擎、登记记录、推 bundle、起隧道、设置页那块「这台 VM 上的
// Codex」、重启后续聊、退出时收干净。这支走的是人走的那条路。「VM」是 e2e/fake-vm.mjs(PATH 上的假 ssh/scp),
// 它验不到真 sshd 的 PTY / SIGHUP 和 colima 自己开机。
//
// ── 前置(没有就整支 SKIP)─────────────────────────────────────────────────────
//   · `CODEX_E2E_BASE_URL` + `CODEX_E2E_KEY` + `CODEX_E2E_MODEL`:同 codex-engine-probe。令牌只进 profile 里的加密存储。
//   · `npm run build`、`npm run build:harness-node` 跑过。
//   · VM 里的 codex 由这支自己点设置页的「安装」装(npm 源沿用本机的),约 400MB,跑完跟着临时目录删掉。
//   · `CODEX_E2E_ONLY`(可选):只跑这几条;CV1–CV3 要一直带着。
//   · `CODEX_VM_E2E_PORT`(可选,默认 8806):假 VM 里节点听的口;mac 这头用它 + 10000。
//   · `CODEX_VM_E2E_LINGER=1`(可选,只在 Linux):CV6 换成「隧道断了、VM 里的旧节点还没退」那种情形。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/codex-vm-desktop-probe.mjs

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { trackTemp } from './cleanup.mjs'
import { fakeVm } from './fake-vm.mjs'
import { api, check as runCheck, eq, events, group, has, launchApp, ok, openSettings, report, shot, skip, until } from './harness.mjs'
import { butler, modelConfig, tasks } from './seeds.mjs'

process.env.SELENA_E2E_REAL_CLOCK = '1'

const BASE_URL = process.env.CODEX_E2E_BASE_URL
const KEY = process.env.CODEX_E2E_KEY
delete process.env.CODEX_E2E_KEY // 被测 app 继承这份 env,别让令牌顺着它漏进 agent 的 shell
const MODEL = process.env.CODEX_E2E_MODEL
const NODE_PORT = Number(process.env.CODEX_VM_E2E_PORT ?? 8806)
const LOCAL_PORT = NODE_PORT + 10000
const PROFILE = 'e2ecx'
const VM_CLAUDE = 'vm-claude'
const GW = 'cx-gw'
const PROJECT_ID = 'pVm'
const TAB = 'vm-tab'
const FILE = 'vm-hello.txt'

const IDS = [
  ['CV1', '项目浮层里能直接选 Codex;同一台 VM 自动多一条记录,VM 没登录 Claude 也不碍事'],
  ['CV2', '设置页:看得到 VM 里没装 codex,点一下装好,登录那颗按钮打开的是 VM 里的终端'],
  ['CV3', '一轮对话:卡在桌面上批,文件写在 VM 里'],
  ['CV4', '两条记录共用一条隧道、一个节点'],
  ['CV5', '历史列得出、读得出;文件树和 Git 照常'],
  ['CV6', '隧道断了:下一句自己连回来,还记得前面的话'],
  ['CV7', '重启 Selena 后接着聊'],
  ['CV8', '换回 Claude Code:目录不动、不留第三条记录'],
  ['CV9', '退出 Selena:隧道、节点、codex 都收干净']
]
const name = Object.fromEntries(IDS)

/** `CODEX_E2E_ONLY=CV1,CV2,CV3,CV6`:只跑这几条。CV1–CV3 是后面每一条的底子,要一直带着。 */
const ONLY = process.env.CODEX_E2E_ONLY?.split(',').map((x) => x.trim())
const check = (id, n, fn) => (ONLY && !ONLY.includes(id) ? skip(id, n, '不在 CODEX_E2E_ONLY 里') : runCheck(id, n, fn))

const missing = !BASE_URL || !KEY || !MODEL ? '没设 CODEX_E2E_BASE_URL / CODEX_E2E_KEY / CODEX_E2E_MODEL' : null

/** 隧道断了而 VM 那头还没察觉(fake-vm.mjs 的 `lingering`)。只在 Linux 上跑得了:认旧节点靠 /proc。 */
const LINGER = process.env.CODEX_VM_E2E_LINGER === '1'

/** 工作目录在 `home` 下面的节点进程(命令行里只有文件名,靠目录和这台机器上真的那个节点分开)。 */
const nodesIn = (home) =>
  procs('selena-harness-node.cjs')
    .map((l) => Number(l.split(' ')[0]))
    .filter((pid) => {
      try {
        return readlinkSync(`/proc/${pid}/cwd`).startsWith(home)
      } catch {
        return false
      }
    })

/** 命令行里带 `needle` 的进程。 */
const procs = (needle) =>
  execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes(needle) && !l.includes('ps -eo'))

function seed(projectDir, vm) {
  const slots = ['main', 'butler', 'suggestions', 'greeting', 'classify', 'scan', 'reply', 'alarm', 'tasktag']
  // 终端走登录 shell,/etc/profile 会重写 PATH ⇒ 假 ssh 也得写进用户自己那份里。
  const rc = `export PATH="${vm.bin}:$PATH"\n`
  return {
    'model-config.json': modelConfig({ permissions: { allow: [], deny: [] } }),
    'butler.json': butler(),
    'tasks.json': tasks(),
    ...Object.fromEntries(['.bash_profile', '.bashrc', '.zprofile', '.profile'].map((f) => [f, rc])),
    ...vm.sshConfig(PROFILE),
    'accounts.json': {
      accounts: [
        { id: 'subscription', name: 'Claude 订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} },
        {
          id: GW,
          name: 'Codex 网关',
          short: '网关',
          protocol: 'openai',
          kind: 'gateway',
          baseUrl: BASE_URL,
          models: Object.fromEntries(slots.map((s) => [s, MODEL])),
          modelCatalog: { fetchedAt: Date.now(), items: [{ id: MODEL }] }
        }
      ]
    },
    'harnesses.json': {
      harnesses: [
        { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local', builtin: true },
        {
          id: VM_CLAUDE,
          name: 'VM Claude Code',
          runtime: 'claude-code',
          location: 'remote',
          transport: { kind: 'colima', profile: PROFILE, localPort: LOCAL_PORT }
        }
      ]
    },
    'projects.json': {
      projects: [{ id: PROJECT_ID, name: 'VM 项目', kind: 'opened', dir: projectDir, harnessId: VM_CLAUDE }],
      currentProjectId: PROJECT_ID
    }
  }
}

async function turn(page, prompt, opts = {}) {
  const mark = (await events(page)).length
  const seen = new Set((await api(page, () => window.__perms)).map((p) => p.requestId))
  await api(page, ([t, p, o]) => window.api.agent.send(t, p, o), [TAB, prompt, { projectId: PROJECT_ID, ...opts }])
  const cards = []
  const evs = async () => (await events(page)).slice(mark)
  const busyAt = (list, v) => list.findIndex((e) => e.kind === 'busy' && e.busy === v && e.runId === TAB)
  await until(
    async () => {
      for (const p of await api(page, () => window.__perms)) {
        if (seen.has(p.requestId)) continue
        seen.add(p.requestId)
        cards.push(`${p.tool}:${p.title ?? ''}`)
        await api(page, (id) => window.api.agent.respondPermission(id, { behavior: 'allow' }), p.requestId)
      }
      const list = await evs()
      const at = busyAt(list, true)
      // 会话没起来的那种只有报错和一句「不在忙」,前面没有「在忙」。
      if (at < 0) return busyAt(list, false) >= 0 && list.some((e) => e.kind === 'notice' && e.level === 'error')
      return busyAt(list.slice(at + 1), false) >= 0
    },
    { timeout: 60_000, interval: 400, label: `这一轮跑完(${prompt.slice(0, 20)}…)` }
  ).catch(async (e) => {
    throw new Error(`${e.message}\n      收到的:${JSON.stringify((await evs()).map((x) => (x.kind === 'busy' ? `busy:${x.busy}` : x.kind === 'notice' ? `[${x.level}] ${x.text}` : x.kind)))}`, { cause: e })
  })
  const list = await evs()
  return {
    evs: list,
    cards,
    text: list
      .filter((e) => e.kind === 'assistant-text' || e.kind === 'assistant-delta')
      .map((e) => e.text ?? '')
      .join(''),
    errors: list.filter((e) => e.kind === 'notice' && e.level === 'error').map((e) => e.text)
  }
}

const project = async (page) => (await api(page, () => window.api.project.list())).projects.find((p) => p.id === PROJECT_ID)
const harnesses = (page) => api(page, () => window.api.harness.list())

/** 换完引擎后浮层上说的那句话(「正在问…」是中间态,不算)。 */
const engineSaid = (page) =>
  until(
    async () => {
      const s = (await page.locator('.engpop [role="status"]').allTextContents()).join('')
      return s && !s.startsWith('正在问') ? s : null
    },
    { timeout: 30_000, label: '浮层上说换得怎么样' }
  )

/** 在项目浮层那个下拉里选一项(按可见的字)。 */
async function pickEngine(page, group, option) {
  const pill = page.locator('.projbar__engine')
  if ((await pill.getAttribute('aria-expanded')) !== 'true') await pill.click()
  const sel = page.locator('select[aria-label="这个项目用哪个引擎和账号"]')
  await sel.waitFor({ timeout: 15_000 })
  const value = await until(
    () =>
      sel.evaluate(
        (el, [g, o]) => {
          const og = [...el.querySelectorAll('optgroup')].find((x) => x.label === g)
          return el.disabled ? null : ([...(og?.children ?? [])].find((x) => x.textContent.includes(o))?.value ?? null)
        },
        [group, option]
      ),
    { timeout: 15_000, label: `下拉里有「${group} › ${option}」` }
  )
  await sel.selectOption(value)
}

const main = async () => {
  group('VM 上的 Codex · 真桌面')
  if (missing) {
    for (const [id, n] of IDS) skip(id, n, `前置不满足:${missing}`)
    return report()
  }
  const base = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-vmcx-')))
  const vm = fakeVm(base, { nodePort: NODE_PORT, lingering: LINGER })
  process.env.PATH = `${vm.bin}:${process.env.PATH}`
  // 真 VM 上 codex 的 plugins 一启动就去 GitHub 拉仓库,这里用不着(同 codex-engine-probe)。
  mkdirSync(join(vm.home, '.codex'))
  writeFileSync(join(vm.home, '.codex', 'config.toml'), '[features]\nplugins = false\n')
  const dir = join(vm.work, 'demo')
  mkdirSync(dir)
  writeFileSync(join(dir, 'README.md'), '# vm demo\n')
  const git = (...a) => execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@selena.local', ...a], { cwd: dir })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'init')

  let { app, page, profile } = await launchApp({ seed: seed(dir, vm) })
  // 主进程的话只在红了的时候打。
  const mainLog = []
  const tap = () => {
    for (const s of [app.process().stdout, app.process().stderr]) s?.on('data', (d) => mainLog.push(String(d)))
  }
  tap()
  const set = await api(page, ([id, k]) => window.api.account.setToken(id, k), [GW, KEY])
  ok(set && set.ok !== false, '令牌存进去了')
  let codexId = null
  let threadId = null
  /** 前面断了就别让后面各等一轮超时。 */
  const need = (v, what) => ok(v, `前面那条没走通(缺${what})`)

  await check('CV1', name.CV1, async () => {
    await pickEngine(page, 'Codex', 'Codex 网关')
    const p = await until(
      async () => {
        const x = await project(page)
        return x.harnessId !== VM_CLAUDE ? x : null
      },
      { timeout: 60_000, label: '项目换到另一条记录上' }
    ).catch(async (e) => {
      throw new Error(`${e.message};浮层上说:${await page.locator('.engpop [role="status"]').allTextContents()}`)
    })
    codexId = p.harnessId
    const rec = (await harnesses(page)).find((h) => h.id === codexId)
    eq(rec?.runtime, 'codex', '新记录的引擎')
    eq(rec?.location, 'remote', '新记录的位置')
    eq(rec?.transport, { kind: 'colima', profile: PROFILE, localPort: LOCAL_PORT }, '和原来那条同一台机器、同一个口')
    eq(p.dir, dir, '项目目录没动')
    ok(!existsSync(join(vm.home, '.claude', '.credentials.json')), '这台 VM 没登录过 Claude(前提)')
    ok(existsSync(join(vm.home, 'selena-node', 'selena-harness-node.cjs')), 'bundle 推进去了')
    const msg = await engineSaid(page)
    ok(/已换成 Codex/.test(msg) && /还没有装 Codex/.test(msg), `当场说清楚还差安装(${msg})`)
    await shot(page, 'codex-vm-1-popover')
    await page.keyboard.press('Escape')
  })

  await check('CV2', name.CV2, async () => {
    need(codexId, ' Codex 记录')
    await openSettings(page, '节点')
    const card = page.locator('.harness__record', { has: page.locator(`code:text-is("${codexId}")`) })
    await card.locator('button', { hasText: '编辑' }).click()
    await card.locator('text=这台 VM 上还没有装').first().waitFor({ timeout: 15_000 })
    await shot(page, 'codex-vm-2-missing')
    await card.locator('button', { hasText: '在那台机器上安装' }).click()
    await card.locator('text=/装好了 \\d+\\.\\d+\\.\\d+/').waitFor({ timeout: 100_000 })
    await shot(page, 'codex-vm-3-installed')
    // 装好以后这一行多出一长串没有空格的路径:撑宽了,右边的「重新检测」就被切掉。
    const row = await card.locator('[data-engine-detect]').evaluate((el) => ({ need: el.scrollWidth, has: el.clientWidth }))
    ok(row.need <= row.has, `「命令行」那一行没撑出面板(${JSON.stringify(row)})`)
    // 这条记录还没单独选账号 ⇒ 用的是 VM 里 codex 自己的登录,这时才有「登录」。
    await card.locator('button', { hasText: /^登录/ }).first().click()
    const term = page.locator('.perm-overlay[role="dialog"]', { hasText: '登录 Codex' })
    await term.waitFor({ timeout: 15_000 })
    // 终端是画布 / 分行渲染,读它的无障碍树不可靠;认 ssh 那一头真的在 VM 里起了 `codex login --device-auth`。
    await until(() => procs('login --device-auth').some((l) => l.includes(vm.home)), { timeout: 20_000, label: 'VM 里起了 codex login --device-auth' })
    await page.waitForTimeout(2500)
    await shot(page, 'codex-vm-4-login')
    await term.locator('[data-plugin-terminal-close]').click()
    await until(() => procs('login --device-auth').every((l) => !l.includes(vm.home)), { timeout: 15_000, label: '关掉终端,VM 里那条登录也停了' })
    await card.locator('text=终端关掉了,还没登录上').waitFor({ timeout: 15_000 })
    await page.keyboard.press('Escape')
  })

  await check('CV3', name.CV3, async () => {
    need(codexId, ' Codex 记录')
    const r = await turn(page, `用一条 shell 命令创建文件 ${FILE},内容只有一行:in-the-vm。另外记住暗号「青柠」。做完用一句话告诉我。`, { mode: 'manual' })
    eq(r.errors, [], 'error 级 notice')
    ok(r.cards.length >= 1, `弹过卡(${JSON.stringify(r.cards)})`)
    has(readFileSync(join(dir, FILE), 'utf8'), 'in-the-vm', FILE)
    const sess = r.evs.find((e) => e.kind === 'session' && e.runId === TAB)
    eq(sess?.runtime, 'codex', '这段会话记的引擎')
    threadId = sess.sessionId
    ok(existsSync(join(vm.home, '.codex', 'sessions')), '会话记录落在 VM 的家目录里')
    ok(!existsSync(join(profile, '.codex', 'sessions')), 'mac 这边没有')
  })

  await check('CV4', name.CV4, async () => {
    need(threadId, '会话')
    // Claude 那条在这台 VM 上没登录,问它的能力 / 目录照样要走同一个节点。
    const ls = await api(page, (id) => window.api.harness.listDir(id), VM_CLAUDE)
    ok(JSON.stringify(ls).includes('demo'), `Claude 那条也列得出目录(${JSON.stringify(ls).slice(0, 300)})`)
    eq(procs(`${LOCAL_PORT}:127.0.0.1:8790`).length, 1, '隧道条数')
    // 节点进程就是 `node selena-harness-node.cjs`;线上那台也叫这个名,用 cwd 认是不是假 VM 里的。
    const nodes = procs('selena-harness-node.cjs').filter((l) => {
      try {
        return execFileSync('readlink', [`/proc/${l.split(' ')[0]}/cwd`], { encoding: 'utf8' }).startsWith(vm.home)
      } catch {
        return false
      }
    })
    eq(nodes.length, 1, '节点进程数')
  })

  await check('CV5', name.CV5, async () => {
    need(threadId, '会话')
    const listing = await api(page, () => window.api.agent.sessions(50))
    const row = (listing.sessions ?? []).find((s) => s.id === threadId)
    ok(row, `历史里有这一段(${JSON.stringify(listing).slice(0, 300)})`)
    const t = await api(page, (id) => window.api.agent.sessionTranscript(id), threadId)
    has(JSON.stringify(t?.items ?? t), FILE, '正文')
    const ls = await api(page, (id) => window.api.fs.list('', id), PROJECT_ID)
    has(JSON.stringify(ls), 'README.md', '文件树')
    const st = await api(page, (id) => window.api.git.status(id), PROJECT_ID)
    has(JSON.stringify(st), FILE, 'Git 面板看得到新文件')
  })

  await check('CV6', name.CV6, async () => {
    need(threadId, '会话')
    const [line] = procs(`${LOCAL_PORT}:127.0.0.1:8790`)
    ok(line, '隧道在')
    process.kill(Number(line.split(' ')[0]), 'SIGKILL') // 像网络突然断掉:连收尾的机会都没有
    await page.waitForTimeout(1500)
    if (LINGER) {
      // 那头的旧节点还占着端口:这一句要收得了场、说得出原因;旧节点退掉之后下一句照常。
      const first = await turn(page, '我让你记住的暗号是什么?只回答暗号本身。')
      ok(first.errors.some((t) => t.includes('端口还被占着')), `说得出是端口被占(${JSON.stringify(first.errors)})`)
      const old = nodesIn(vm.home)
      eq(old.length, 1, '旧节点还在(前提)')
      process.kill(old[0])
      await until(() => nodesIn(vm.home).length === 0, { timeout: 10_000, label: '旧节点退掉' })
      // 端口被占过之后主进程隔 3 秒才肯再试(colima-node.ts 的 PORT_BUSY_COOLDOWN_MS)。
      await page.waitForTimeout(3500)
    }
    const r = await turn(page, '我让你记住的暗号是什么?只回答暗号本身。')
    has(r.text, '青柠', `还记得(notice:${JSON.stringify(r.evs.filter((e) => e.kind === 'notice').map((e) => e.text))})`)
    eq(r.evs.find((e) => e.kind === 'session')?.sessionId ?? threadId, threadId, '还是同一段')
  })

  await check('CV7', name.CV7, async () => {
    need(threadId, '会话')
    await app.close()
    ;({ app, page } = await launchApp({ profile }))
    tap()
    const r = await turn(page, '再说一遍暗号,只回答暗号本身。', { resume: threadId })
    eq(r.errors, [], 'error 级 notice')
    has(r.text, '青柠', '还记得')
    eq((await harnesses(page)).filter((h) => h.location === 'remote').length, 2, '远程记录还是两条')
  })

  await check('CV8', name.CV8, async () => {
    need(threadId, '会话')
    // Claude 在这台 VM 上没登录:换得过去,但当场说清楚还差登录,不等到发第一句话才冒出来。
    await pickEngine(page, 'Claude Code', 'Claude 订阅')
    await until(async () => (await project(page)).harnessId === VM_CLAUDE, { timeout: 30_000, label: '换回 Claude 那条记录' })
    const msg = await engineSaid(page)
    ok(/已换成 Claude Code/.test(msg) && /没有 Claude 凭据/.test(msg), `说的是换过去了、还没登录(${msg})`)
    eq((await project(page)).dir, dir, '目录没动')
    eq((await harnesses(page)).filter((h) => h.location === 'remote').length, 2, '没有多出第三条')
    await page.keyboard.press('Escape')
  })

  await check('CV9', name.CV9, async () => {
    await app.close()
    app = null
    await until(() => procs(vm.home).length === 0 && procs(`${LOCAL_PORT}:127.0.0.1:8790`).length === 0, { timeout: 15_000, label: '没有留下进程' }).catch((e) => {
      throw new Error(`${e.message}:${JSON.stringify([...procs(vm.home), ...procs(`${LOCAL_PORT}:127`)])}`)
    })
  })

  if (app) await app.close()
  const green = report()
  if (!green) console.log(`\n主进程日志(末 60 行):\n${mainLog.join('').split('\n').slice(-60).join('\n')}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
