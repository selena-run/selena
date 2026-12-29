// 一次性预览:四种来源的图标在真应用里长什么样(尤其「IM 消息」的双气泡 —— 用户库里
// 那个来源一条数据都没有,自动化测试因此验不到它的真实观感)。
//
// 起的是**临时 profile**,不碰你自己的待办清单:那个 tasks.json 由正在跑的应用持有内存快照,
// 直接写进去会被下一次变更(勾完成 / 每 30 分钟的日历同步)整块覆写掉。
//
//   node e2e/tools/source-icon-preview.mjs            # 浅色
//   THEME=dark node e2e/tools/source-icon-preview.mjs # 深色
//
// 产物:e2e/shots/source-preview[-dark].png(清单)与 …-drawer[-dark].png(秘书面板)

import { join } from 'path'
import { launchApp, openDrawer } from '../harness.mjs'
import { defaultSeed, tasks } from '../seeds.mjs'

const THEME = process.env.THEME === 'dark' ? 'dark' : 'light'
const OUT = join(process.cwd(), 'e2e', 'shots')
const at = (min) => new Date(Date.now() + min * 60_000).toISOString()
const task = (id, title, kind, over = {}) => ({
  id, title, state: 'TODO', tags: [], recurrence: null,
  createdAt: new Date().toISOString(), scheduled: at(60), source: { kind }, ...over
})

const seed = {
  ...defaultSeed(),
  'selena-state.json': { version: 1, tabs: [], activeTabId: null, theme: THEME },
  'tasks.json': tasks({
    tasks: [
      // IM 消息 —— 双气泡。这就是要看的那一枚。
      task('t-p-msg1', '赵磊问报警配置改完没有', 'feishu-message', { scheduled: at(20), tags: ['SRE'] }),
      task('t-p-msg2', '回一下产品群里那个排期问题', 'feishu-message', { scheduled: at(45) }),
      // 另外三种摆在一起 —— 四选一的图标只跟彼此比才有意义
      task('t-p-cal', '下迭代需求规划', 'feishu-calendar', {
        id: 'imp:feishu-calendar:preview-1', scheduled: at(90), scheduledEnd: at(150),
        tags: ['会议'], room: '3层-NO.309 银杏厅 🎦(20) Acme-A座',
        source: { kind: 'feishu-calendar', externalId: 'preview-1' }
      }),
      task('t-p-butler', '双K8s集群可用性评估', 'butler', { scheduled: at(120), tags: ['飞书', 'SRE'] }),
      task('t-p-manual', '写多云分析文档', 'manual', { scheduled: at(180), tags: ['笔记'] })
    ]
  })
}

const { app, page } = await launchApp({ seed })
const suffix = THEME === 'dark' ? '-dark' : ''

// 待办那一层(经秘书面板的「看全部」进去 —— 那一下会把抽屉收起,是产品行为:门,不是容器)
await openDrawer(page)
await page.locator('.butler-sec .pane__header-btn', { hasText: '看全部' }).first().click()
await page.waitForSelector('.tasks-stage:not(.is-hidden)', { timeout: 5_000 })
await page.locator('.tv-card').first().waitFor({ timeout: 5_000 })

const clipOf = async (sel) => {
  const b = await page.locator(sel).first().boundingBox()
  return { x: Math.round(b.x) - 8, y: Math.round(b.y) - 8, width: Math.round(b.width) + 16, height: Math.round(b.height) + 16 }
}
// 用主进程 capturePage:Monaco 起来之后 page.screenshot 会卡在 "waiting for fonts to load"
const grab = async (clip, file) => {
  const b64 = await app.evaluate(async ({ BrowserWindow }, r) => {
    const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage(r)
    return img.toPNG().toString('base64')
  }, clip)
  const { writeFileSync } = await import('fs')
  writeFileSync(join(OUT, file), Buffer.from(b64, 'base64'))
  console.log(`  ✓ ${file}`)
}

await grab(await clipOf('.tv-stream'), `source-preview${suffix}.png`)

// 秘书面板:同样四种来源,但色走 class(那块玻璃卡恒浅)
await openDrawer(page)
await page.locator('.butler__today-row').first().waitFor({ timeout: 5_000 })
// ⚠️ 等滑入动画(`butler-summon` 是 scale(0.9)→1)跑完再截,否则拍到的是缩着的那一帧
await page.evaluate(async () => {
  const card = document.querySelector('.butler-drawer')
  await Promise.all(card.getAnimations().map((a) => a.finished.catch(() => {})))
})
await grab(await clipOf('.butler-drawer'), `source-preview-drawer${suffix}.png`)

await app.close()
