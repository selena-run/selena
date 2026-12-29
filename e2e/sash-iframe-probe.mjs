// 面板分隔条在**有 html 预览时**拖不动 / 松了手还在跟(用户 2026-08-28 报,带截图:
// 右侧是 gateway-plugin-design.html 的内嵌预览)。
//
// 为什么必须真跑:这个 bug 的成因整个在**跨 document 的事件路由**上 —— 右侧预览是
// `<iframe>`,指针飘到它上方时鼠标事件派发进子文档,宿主 window 收不到 mousemove/mouseup。
// jsdom 里没有 iframe 事件路由、没有 pointer capture、也没有 hit-test,`sash.test.ts`
// 只钉得住"收尾逻辑本身不漏";**"iframe 会不会吞掉这一下"只有真 Chromium 答得出来**。
//
// 复现的关键是 clamp:sash 的位置被夹在 25%~80%,指针继续往右推时 sash 停住、**指针越过
// 它落进 iframe**。用户说的"经常无法释放"就是在这儿松的手 —— 那一下 up 进了子文档,
// 旧实现(window 上挂 mouseup)于是永远收不到尾,回到左边一动又跟着走。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/sash-iframe-probe.mjs
//      (无头机器上:xvfb-run -a node e2e/sash-iframe-probe.mjs)

import { writeFileSync } from 'fs'
import { join } from 'path'
import { check, group, launchApp, ok, report, shot, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('分隔条 × html 预览 iframe')

const P = projects()
// 一份够高够宽的 html,保证 iframe 真的铺满右侧预览区(空页面也能复现,但看截图时不直观)。
writeFileSync(
  join(P.dirA, 'page.html'),
  `<!doctype html><meta charset="utf-8"><title>sash probe</title>
<body style="margin:0;background:#eef;font:14px/1.6 system-ui">
${Array.from({ length: 120 }, (_, i) => `<p style="margin:8px 12px">第 ${i} 行 —— 拖分隔条时指针会飘到这块 iframe 上方。</p>`).join('\n')}
</body>`
)

const M = await launchApp({ seed: defaultSeed({ 'projects.json': P.registry }) })

/** 当前对话/预览两块的宽度 + 拖拽全局态。 */
const probe = () =>
  M.page.evaluate(() => {
    const preview = document.querySelector('.pane--preview')
    const frame = document.querySelector('.editor__htmlview')
    const r = frame?.getBoundingClientRect()
    return {
      previewW: preview ? Math.round(preview.getBoundingClientRect().width) : null,
      frame: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
      sashing: document.documentElement.classList.contains('is-sashing'),
      shieldCursor: document.querySelector('.sash-shield')?.style.cursor ?? null,
      selected: String(getSelection())
    }
  })

/**
 * 等宽度**不再变**了再读。拖拽是「原生事件 → React setState → 下一帧」,固定 sleep 在
 * CPU 被抢时会读到中间值,那种 flaky 最后只会让人把测试关掉。
 */
async function settled() {
  let last = null
  for (let i = 0; i < 40; i++) {
    const s = await probe()
    if (last !== null && s.previewW === last) return s
    last = s.previewW
    await M.page.waitForTimeout(50)
  }
  return await probe()
}

await check('SI1', '打开 .html,右侧出内嵌预览 iframe', async () => {
  await M.page.locator('.ptabs__tab', { hasText: '项目A' }).locator('.ptabs__pick').click()
  await clickPanelToggle(M.page, '展开预览')
  await M.page.locator('.tab--code').first().click()
  await until(
    async () =>
      await M.page.evaluate(() => {
        const el = document.querySelector('.editor[data-project="pA"]')
        return !!el && getComputedStyle(el).display !== 'none'
      }),
    { label: 'pA 编辑器可见' }
  )
  const row = M.page.locator('.editor[data-project="pA"] .ftree__row', { hasText: 'page.html' }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await until(async () => await M.page.locator('.editor__htmlview').count(), { label: 'html 预览 iframe 出现' })
  // 把文件树收成窄轨 —— 否则预览面板的宽度大半被左列吃掉,sash 拖到 80% clamp 时
  // iframe 只剩十几 px,指针根本压不到它上面(第一版探针就栽在这儿:量出 [1264,1280])。
  await M.page.locator('.editor[data-project="pA"] [aria-label="收起文件树"]').click()
  await M.page.waitForTimeout(200)
  const s = await probe()
  ok(s.frame && s.frame.w > 100 && s.frame.h > 100, `iframe 有实际尺寸(拿到 ${JSON.stringify(s.frame)})`)
  await shot(M.page, 'sash-iframe-ready')
})

/**
 * 把 sash 一路推到 **超过 clamp** 的地方:sash 被夹在 80% 停住,指针继续往右走就**越过它
 * 落进 iframe**。用户"松不开"的那个现场就在这儿。返回停下时的指针 x 与当时的 iframe 矩形。
 * 调用方负责松手(放 finally 里 —— 断言中途抛了也不能把鼠标按着不放,否则后面全乱)。
 */
async function dragPastClamp() {
  const sash = await M.page.locator('.pane__sash').first().boundingBox()
  const y = Math.round(sash.y + sash.height / 2)
  await M.page.mouse.move(sash.x + sash.width / 2, y)
  await M.page.mouse.down()
  const before = await probe()
  // 先推到 clamp(panes 右缘附近),sash 到此为止不再动。
  const panesRight = await M.page.evaluate(
    () => Math.round(document.querySelector('.panes').getBoundingClientRect().right)
  )
  await M.page.mouse.move(panesRight - 8, y, { steps: 20 })
  // 此刻 sash 停在 80%,右边那块全是 iframe —— 把指针挪到它正中间。
  const clamped = await settled()
  const px = Math.round(clamped.frame.x + clamped.frame.w / 2)
  await M.page.mouse.move(px, y, { steps: 8 })
  const at = await settled()
  ok(
    at.frame && px > at.frame.x && px < at.frame.x + at.frame.w,
    `指针 x=${px} 压在 iframe [${at.frame?.x}, ${at.frame?.x + at.frame?.w}] 上`
  )
  return { x: px, y, before, at }
}

await check('SI2', '拖过 iframe 上方时仍然跟手(事件没被子文档吞掉)', async () => {
  let d
  try {
    d = await dragPastClamp()
    // 先验**行为**再验实现:退化时(事件真被吞了)要看到的是"拖不动/不跟手",而不是
    // "少了个 class" —— 断言顺序决定了红的时候第一眼看到的是哪一句。
    ok(
      d.at.previewW < d.before.previewW - 60,
      `预览确实变窄了(${d.before.previewW} → ${d.at.previewW},至少要缩 60px)`
    )
    // 还按着,从 iframe 上方往回走 —— 事件要是被子文档吞了,这一段完全没反应(涨幅 0)。
    // 阈值不按位移的 300 算:指针是从 iframe **中心**出发的,它到 sash 还有半个 iframe
    // 的距离,净左移只有 150 上下(实测 256→412)。这里只要能把"跟手"和"纹丝不动"分开。
    await M.page.mouse.move(d.x - 300, d.y, { steps: 12 })
    const back = await settled()
    ok(
      back.previewW > d.at.previewW + 100,
      `从 iframe 上方往回拖仍然跟手(${d.at.previewW} → ${back.previewW})`
    )
    ok(d.at.sashing, '拖拽期间 <html> 挂着 .is-sashing(= iframe 的 pointer-events 已关)')
    ok(d.at.shieldCursor === 'col-resize', `拖拽期间盖板在、光标是 col-resize(实为 ${d.at.shieldCursor})`)
    ok(back.selected === '', `拖过正文没有选中文字(实为 "${back.selected.slice(0, 40)}")`)
  } finally {
    await M.page.mouse.up()
  }
})

await check('SI3', '在 iframe 正上方松手 —— 松开就停,不再跟着鼠标走', async () => {
  let d
  try {
    d = await dragPastClamp()
  } finally {
    await M.page.mouse.up() // ← 这一下在旧实现里会丢进子文档,永远收不到尾
  }
  const afterUp = await settled()
  ok(!afterUp.sashing, '松手后 .is-sashing 已摘(否则预览永远点不动了)')
  ok(afterUp.shieldCursor === null, '松手后盖板已摘(否则整个窗口都点不动)')

  // 不按键,单纯把鼠标移回左边一大截 —— 旧实现在这里会继续调整宽度。
  // 这一处**故意不用 settled()**:它等的是"不再变",而这里要问的正是"变没变" ——
  // 拿它来读会把漂移等成稳定值,断言就再也红不了。固定等一手够 React 画完那一帧。
  await M.page.mouse.move(d.x - 400, d.y, { steps: 16 })
  await M.page.waitForTimeout(200)
  const drifted = await probe()
  ok(
    drifted.previewW === afterUp.previewW,
    `松手之后宽度不再变(松手 ${afterUp.previewW} → 移动鼠标后 ${drifted.previewW})`
  )
  await shot(M.page, 'sash-iframe-after-release')
})

await check('SI4', '松手后预览 iframe 恢复可点(pointer-events 没被落下)', async () => {
  const hit = await M.page.evaluate(() => {
    const f = document.querySelector('.editor__htmlview')
    const r = f.getBoundingClientRect()
    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return { tag: el?.tagName.toLowerCase() ?? null, pe: getComputedStyle(f).pointerEvents }
  })
  ok(hit.pe !== 'none', `iframe 的 pointer-events 已恢复(实为 ${hit.pe})`)
  ok(hit.tag === 'iframe', `预览中心的命中目标是 iframe 本身(实为 ${hit.tag})`)
})

await report()
await M.app.close()
