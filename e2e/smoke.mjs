import { _electron as electron } from 'playwright-core'
import { mkdtempSync, writeFileSync, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { cleanupProfile } from './cleanup.mjs'
import { cleanEnv } from './probe-sandbox.mjs'

const profile = mkdtempSync(join(tmpdir(), 'selena-e2e-'))
writeFileSync(
  join(profile, 'model-config.json'),
  JSON.stringify({ source: 'custom', baseUrl: 'http://127.0.0.1:9', models: {}, permissions: { allow: [], deny: [] } })
)
writeFileSync(
  join(profile, 'butler.json'),
  JSON.stringify({ version: 1, jobs: { 'daily-scan': { enabled: false } }, proposals: [] })
)
// `cleanEnv` = harness 铁律 2/4/5 那一整套摘除(ELECTRON_RUN_AS_NODE / CLAUDE_CODE_* /
// ELECTRON_RENDERER_URL / NODE_ENV / npm_*)。这儿原先是手抄的一份、**漏了 CLAUDE_CODE_***
// —— 同一套规则抄两遍就一定会漏一条,所以改成共用。
const env = cleanEnv()
env.SELENA_HOME = profile // 别让「日常工作台」的会话记录落进真实 ~/Selena(见 cleanup.mjs)
env.HOME = profile // 铁律 7:cwd 全落在 profile 里,真实历史一条都不多
const app = await electron.launch({ args: ['.', `--user-data-dir=${profile}`], cwd: process.cwd(), env })
const page = await app.firstWindow()
await page.waitForLoadState('domcontentloaded')
await new Promise((r) => setTimeout(r, 2500))
console.log('userData =', await app.evaluate(({ app }) => app.getPath('userData')))
console.log('profile  =', profile)
console.log('files    =', readdirSync(profile).join(', '))
console.log('title    =', await page.title())
console.log('butler btn =', await page.locator('[aria-label="助理"]').count())
console.log('settings btn =', await page.locator('[aria-label="设置"]').count())
await page.screenshot({ path: join(process.env.SHOT_DIR ?? '/tmp', 'smoke.png') })
await app.close()
if (process.env.SELENA_E2E_KEEP !== '1') cleanupProfile(profile)
