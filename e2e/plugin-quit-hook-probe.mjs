// 插件退出回调(`ctx.onQuit`,能力 quitHook)在真宿主上:退出要等它做完,回调还没跑完时再来的退出也不能放行。
//
// 夹具插件 probe-quit 登记一个退出回调:落一行 start,等 HOOK_MS,再落一行 done(时间戳写进 plugin-data)。
//
//   QH1 插件起来了;没退出之前回调一行都没跑
//   QH2 退出 → 回调跑到一半再退一次(⌘Q 连按、关最后一扇窗、系统关机都是这形状):
//       进程要等回调落下 done 才退 —— 第二次退出不能把回调腰斩(2026-12-20 插件化 5.4 查出:第二遍
//       before-quit 不 preventDefault,进程当场退,插件钩子里等着的收尾命令做不完)
//   QH3 回调永远不回:连发几次退出,进程仍在 QUIT_HOOKS_BUDGET_MS(10s)封顶后退 —— 拦第二次不能变成卡死
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/plugin-quit-hook-probe.mjs
// Linux 无头:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/plugin-quit-hook-probe.mjs

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, group, launchApp, ok, report, sleep, until } from './harness.mjs'
import { defaultSeed, pluginsOnly } from './seeds.mjs'

group('插件退出回调 —— 等它做完,第二次退出也等')

const ID = 'probe-quit'
const HOOK_MS = 3000
const BUDGET_MS = 10_000

const main = (mode) => `
const fs = require('node:fs')
const path = require('node:path')
exports.activate = (ctx) => {
  const log = path.join(ctx.storagePath, 'quit.log')
  ctx.onQuit(async () => {
    fs.appendFileSync(log, 'start ' + Date.now() + '\\n')
    ${mode === 'hang' ? 'await new Promise(() => {})' : `await new Promise((r) => setTimeout(r, ${HOOK_MS}))`}
    fs.appendFileSync(log, 'done ' + Date.now() + '\\n')
  })
}
`

const seedFor = (mode) => ({
  ...defaultSeed(),
  [`plugins/${ID}/selena-plugin.json`]: {
    id: ID,
    name: '探针退出',
    version: '1.0.0',
    engines: { selena: '^0.1.0' },
    main: 'main.cjs',
    capabilities: ['quitHook'],
    egress: [],
    description: '退出回调探针'
  },
  [`plugins/${ID}/main.cjs`]: main(mode),
  'plugins.json': pluginsOnly([ID])
})

/** 起一份、等插件 active;返回进程退出的 promise(resolve 成退出那一刻的时间戳)。 */
async function boot(mode) {
  const A = await launchApp({ seed: seedFor(mode) })
  const proc = A.app.process()
  const exited = new Promise((r) => (proc.exitCode !== null ? r(Date.now()) : proc.once('exit', () => r(Date.now()))))
  await until(
    async () => (await A.page.evaluate(() => window.api.plugins.list())).plugins.find((p) => p.id === ID)?.state === 'active',
    { timeout: 20_000, label: `${ID} active` }
  )
  const log = join(A.profile, `plugin-data/${ID}/quit.log`)
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [])
  const at = (tag) => Number(lines().find((l) => l.startsWith(tag + ' '))?.split(' ')[1] ?? NaN)
  /** 在主进程里发一次退出(e2e 默认 SELENA_QUIT_GUARD=0,⌘Q 确认不拦)。 */
  const quit = () => A.app.evaluate(({ app }) => void setTimeout(() => app.quit(), 0)).catch(() => {})
  return { ...A, exited, lines, at, quit }
}

let B = await boot('slow')

await check('QH1', '插件起来了;没退出之前回调没跑', async () => {
  // 登记是 activate 里异步发的 RPC;active 之后再给一拍。
  await sleep(300)
  ok(B.lines().length === 0, `还没退出就不该有记录(${JSON.stringify(B.lines())})`)
})

await check('QH2', '退出 → 回调跑到一半再退一次:等回调做完才退', async () => {
  await B.quit()
  await until(() => B.lines().length > 0, { timeout: 5000, label: '回调开始' })
  // 回调这时在 sleep 里;第二次退出落在它中间。
  await sleep(500)
  await B.quit()
  const exitAt = await Promise.race([B.exited, sleep(BUDGET_MS + 10_000).then(() => NaN)])
  ok(Number.isFinite(exitAt), '进程退了(没卡死)')
  const done = B.at('done')
  ok(Number.isFinite(done), `回调落下了 done(记录:${JSON.stringify(B.lines())})—— 第二次退出把它腰斩了的话没有这行`)
  ok(exitAt >= done, `进程在 done 之后才退(done ${done} / 退出 ${exitAt})`)
})
await B.app.close().catch(() => {})

B = await boot('hang')

await check('QH3', '回调永远不回:连发退出,仍在封顶时长后退', async () => {
  const t0 = Date.now()
  await B.quit()
  await until(() => B.lines().length > 0, { timeout: 5000, label: '回调开始' })
  for (let i = 0; i < 3; i++) {
    await sleep(1000)
    await B.quit()
  }
  const exitAt = await Promise.race([B.exited, sleep(BUDGET_MS + 15_000).then(() => NaN)])
  ok(Number.isFinite(exitAt), `进程在封顶 ${BUDGET_MS}ms 之后退了(没被第二次拦截卡死)`)
  ok(exitAt - t0 >= BUDGET_MS - 500, `确实等到了封顶(等了 ${exitAt - t0}ms)`)
  ok(!Number.isFinite(B.at('done')), '回调本身没做完(它永远不回)')
})
await B.app.close().catch(() => {})

report()
