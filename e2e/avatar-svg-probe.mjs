// 秘书头像支持 SVG 的专项验收。
//
// 为什么要真跑:这条路上有三道**静态推理说得通、但只有跑起来才算数**的闸。
//   1. CSP(`img-src 'self' data: selena-img:`)—— selena-img: 已放行,但 SVG 是新的
//      content-type,拦掉时 <img> 照样在 DOM 里、只是永远画不出来。
//   2. 主进程 parseAvatar 用 isImageId 白名单校验 —— .svg 没进 ID_RE 的话,持久化的头像会被
//      静默降级回内置预设,而 UI 上看着就像"上传没生效"。
//   3. images.ts 给 SVG 响应加了 `default-src 'none'; style-src 'unsafe-inline'` ——
//      收得过紧会连自己都画不出来。
//
// 判据是 **naturalWidth > 0**,同 icons-probe.mjs:取不到时 complete=true 但 naturalWidth=0。
//
// 跑法:node e2e/avatar-svg-probe.mjs(需要先 npx electron-vite build)

import { createHash } from 'node:crypto'
import { launchApp, api, group, check, report, ok, eq, until, sleep, butlerPage } from './harness.mjs'
import { defaultSeed, butler } from './seeds.mjs'

group('助理头像支持 SVG')

// 刻意带 <style>(验证那条 style-src 'unsafe-inline' 留对了)和 <script>(验证它进不了 DOM
// 也跑不起来 —— <img> 上下文本身就不执行脚本,加上响应头的 default-src 'none' 是第二道)。
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64">
  <style>.c{fill:#c9a227}</style>
  <script>window.__SVG_SCRIPT_RAN__ = true</script>
  <circle class="c" cx="12" cy="12" r="10"/>
</svg>`
const ID = `${createHash('sha256').update(Buffer.from(SVG)).digest('hex')}.svg`

const M = await launchApp({
  seed: {
    ...defaultSeed({
      'butler.json': butler({ profile: { name: '秘书', avatar: { kind: 'image', id: ID } } })
    }),
    // 内容寻址边车:文件名就是内容的 sha256(images.ts 的口径),所以这里必须一字不差。
    [`images/${ID}`]: SVG
  }
})

await check('A1', '主进程认这个 .svg 头像(没被 parseAvatar 静默降级回预设)', async () => {
  const profile = await api(M.page, async () => (await window.api.butler.get()).profile)
  eq(profile.avatar, { kind: 'image', id: ID }, '持久化后读回的头像')
})

await check('A2', '标题栏头像真的画出来了(naturalWidth>0)', async () => {
  await sleep(400) // <img> 要一轮真正的取文件时间
  const shot = await until(
    async () =>
      await M.page.evaluate(() => {
        const img = document.querySelector('.titlebar__butler-btn img')
        if (!img) return null
        return { src: img.currentSrc || img.src, complete: img.complete, w: img.naturalWidth, box: img.clientWidth }
      }),
    { timeout: 10_000, label: '标题栏出现头像 <img>' }
  )
  ok(shot.src.startsWith('selena-img://'), `src 应走 selena-img:(实际 ${shot.src.slice(0, 60)})`)
  // 全场重点:CSP 拦掉或 content-type 不对时 complete=true 而 naturalWidth=0
  ok(shot.w > 0, `SVG 应真的解码出来(naturalWidth=${shot.w},src=${shot.src.slice(0, 80)})`)
  ok(shot.box > 0, `头像盒子应有尺寸(clientWidth=${shot.box})`)
})

await check('A3', '每条助理消息/抽屉头上的头像同样画得出来', async () => {
  // ⚠️ 2026-10-01 起 `.butler-drawer` 活在秘书自己的 WebContentsView 里(Stage 3e),
  //    不在主窗口的 M.page 里了。点击按钮仍在主窗口,找抽屉要去 butlerPage(M.app)。
  await M.page.locator('.titlebar__butler-btn').click()
  const bp = await butlerPage(M.app)
  await bp.waitForSelector('.butler-drawer', { timeout: 5_000 })
  await sleep(400)
  const shot = await bp.evaluate(() => {
    const imgs = [...document.querySelectorAll('.butler-drawer img')].filter((i) =>
      (i.currentSrc || i.src).startsWith('selena-img://')
    )
    return { total: imgs.length, painted: imgs.filter((i) => i.complete && i.naturalWidth > 0).length }
  })
  ok(shot.total > 0, `抽屉里应有头像 <img>(实际 ${shot.total} 个)`)
  eq(shot.painted, shot.total, '画出来的个数')
})

await check('A4', 'SVG 里的 <script> 没有跑(<img> 上下文 + 响应头 default-src none)', async () => {
  const ran = await api(M.page, () => window.__SVG_SCRIPT_RAN__ === true)
  eq(ran, false, 'SVG 内嵌脚本是否执行')
})

await check('A5', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()
report()
