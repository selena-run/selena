// 登录过期 → 登录窗口真的弹得出来 —— 端到端。
//
// 上面两层测不到、只有真起一次应用才验得到的几件事:
//   ① `auth-required` 这个**新事件 kind** 真的过得了 preload 的白名单(guards.ts 的
//      AGENT_EVENT_KINDS 漏一个名字,事件是**静默丢弃**的 —— 单测里那条路根本不存在);
//   ② 弹窗**真的看得见**(判据同 whichkey/tabnum:getBoundingClientRect().width > 0);
//   ③ 秘书撞上时也弹得出来 —— 她的 runId 是 `__butler__`,不是任何一个标签页,
//      而用户报的那次正是**先在秘书那儿**看到那句英文的;
//   ④ 核心自己的登录框(**一个插件都不开**)只给命令:带 Selena 的 CLAUDE_CONFIG_DIR、指着自带那份
//      claude、能复制,而且框里不起任何终端(分发方案「档 1」)。
//
// ⚠️ 安全:核心登录框不跑命令,但为防回归时有东西真的去跑 `claude auth login`(会开浏览器、碰凭据),
//    PATH 照旧**换成只有一个假 claude 的目录**,SHELL 钉成 /bin/sh(zsh 的 rc 会把 homebrew 塞回 PATH)。
//
// 跑法:node e2e/auth-expiry-probe.mjs

import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ⚠️ 这一段必须在 import harness **之后、launchApp 之前**改 process.env —— launchApp 是
//    `{ ...process.env }` 拷贝的(见 harness 铁律 5 那段注释)。
import { launchApp, api, group, check, report, ok, eq, has, sleep, pushAgentEvent } from './harness.mjs'
import { defaultSeed, pluginsOnly } from './seeds.mjs'

group('登录过期 → 弹登录窗口')

// ── 假 claude(见文件头的安全说明)────────────────────────────────────────────
const FAKE_BIN = mkdtempSync(join(tmpdir(), 'selena-fakebin-'))
const FAKE = join(FAKE_BIN, 'claude')
writeFileSync(
  FAKE,
  ['#!/bin/sh', 'echo "SELENA-E2E-FAKE-CLAUDE args=$*"', '# 真的登录流程也是停在这儿等人操作的', 'while :; do sleep 1; done', ''].join('\n')
)
chmodSync(FAKE, 0o755)
process.env.PATH = `${FAKE_BIN}:/usr/bin:/bin:/usr/sbin:/sbin`
process.env.SHELL = '/bin/sh'

const TAB = {
  id: 't1',
  title: '对话 1',
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log: []
}

const M = await launchApp({
  // 一个插件都不开:验的是核心自己的登录框(插件的登录入口在 login-paste-probe)。
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: [TAB], activeTabId: 't1' }, 'plugins.json': pluginsOnly([]) }
})
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)

/** 登录弹窗此刻**看得见**吗 —— 量的是盒子,不是类名。 */
const modal = () =>
  api(M.page, () => {
    const el = document.querySelector('.loginmodal')
    if (!el) return { there: false }
    const r = el.getBoundingClientRect()
    return { there: true, w: Math.round(r.width), h: Math.round(r.height), text: el.textContent ?? '' }
  })


await check('A1', '助理撞上登录过期(runId=__butler__)也能把登录窗口弹出来', async () => {
  ok(!(await modal()).there, '一开始不该有登录窗口')
  // 秘书那条路的 runId 不是任何一个标签页 —— 按 runId 过滤的写法在这条上必红。
  await pushAgentEvent(M.app, { kind: 'auth-required', runId: '__butler__' })
  await sleep(600)
  const m = await modal()
  ok(m.there, '登录窗口出现')
  ok(m.w > 0 && m.h > 0, `登录窗口看得见(实际 ${m.w}×${m.h})`)
  has(m.text, '连接你的 Claude 账号', '弹窗标题')
})

await check('A2', '核心登录框只给命令:带 Selena 的 CLAUDE_CONFIG_DIR、跑 auth login、能复制、不起终端', async () => {
  let cmd = ''
  for (let i = 0; i < 20 && !cmd.includes('auth login'); i++) {
    cmd = await api(M.page, () => document.querySelector('.loginmodal [data-login-command]')?.textContent ?? '')
    await sleep(150)
  }
  const want = await M.app.evaluate(() => process.env.CLAUDE_CONFIG_DIR ?? '')
  ok(want.endsWith('claude-home'), `主进程的 CLAUDE_CONFIG_DIR 是 claude-home(实际 ${want})`)
  has(cmd, `CLAUDE_CONFIG_DIR='${want}' `, '命令带上 Selena 自己的配置目录(人自己的终端继承不到)')
  ok(/ auth login$/.test(cmd), `跑的是 auth login 子命令(不是裸 claude —— 裸的会掉进 TUI):${cmd}`)
  console.log(`    登录框给的命令:${cmd}`)
  await M.app.evaluate(({ clipboard }) => clipboard.writeText(''))
  await M.page.click('.loginmodal [data-login-copy]')
  await sleep(200)
  eq(await M.app.evaluate(({ clipboard }) => clipboard.readText()), cmd, '复制进剪贴板的就是显示的那条')
  const inside = await api(M.page, () => ({
    term: document.querySelectorAll('.loginmodal .loginterm, .loginmodal .xterm').length,
    pluginBtns: document.querySelectorAll('.loginmodal [data-plugin-login]').length
  }))
  eq(inside, { term: 0, pluginBtns: 0 }, '没开插件时框里既没有终端,也没有插件登录入口')
})

await check('A3', '人自己关掉之后,后面再撞上不再把弹窗糊回来(静默期)', async () => {
  await M.page.click('.loginmodal [data-login-close]')
  await sleep(300)
  ok(!(await modal()).there, '点了关闭就该收起来')
  // 秘书的定时任务每半小时撞一次 —— 没有静默期的话,人连打完一句话都做不到。
  await pushAgentEvent(M.app, { kind: 'auth-required', runId: 't1' })
  await sleep(600)
  ok(!(await modal()).there, '静默期内不该自动弹回来')
  // 但**回来的路要留着**:那条横幅(点它能重新打开)必须还在。
  const banner = await api(M.page, () => {
    const el = [...document.querySelectorAll('.heal')].find((e) => (e.textContent ?? '').includes('Claude 账号'))
    return el ? { there: true, w: Math.round(el.getBoundingClientRect().width), text: el.textContent ?? '' } : { there: false }
  })
  ok(banner.there && banner.w > 0, '「去登录」的横幅还在')
  has(banner.text, '去登录', '横幅上的按钮')
})

await M.app.close()
report()
