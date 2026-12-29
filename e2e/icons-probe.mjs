// P1-3 的专项验收:改 `assetsInlineLimit: 0` 之后,1225 个文件类型图标从"内联进主包的
// data URI"变成了"独立的 .svg 文件"。主包因此瘦了 31.7%,但换来一个**只有真跑才知道**的风险:
// 打包后经 file:// 加载、CSP 是严格的(`img-src 'self' data: selena-img:`),那些新产出的
// 相对路径 svg 到底取不取得到?
//
// 静态推理说"同源文件,'self' 覆盖",但本仓在 file:// 下的资源解析已经踩过一次
// (modulePreload 的 <link> 取不到),所以不实测不算数。
//
// 判据刻意是 **naturalWidth > 0** 而不是"元素在不在":CSP 拦掉或路径错时 <img> 照样在 DOM 里,
// 只是永远画不出来 —— 那正是这个 bug 会长的样子。
//
// 跑法:node e2e/icons-probe.mjs(需要先 npx electron-vite build)

import { readdirSync, readFileSync } from 'node:fs'
import { launchApp, api, group, check, report, ok, eq, until, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

group('文件树图标在 file:// + 严格 CSP 下取得到(P1-3)')

await check('I1', '主包里已经没有内联的 svg data URI 了(构建层面)', async () => {
  const html = readFileSync('out/renderer/index.html', 'utf8')
  const entry = /assets\/index-[A-Za-z0-9_-]+\.js/.exec(html)?.[0]
  ok(entry, '找得到入口 chunk')
  const js = readFileSync(`out/renderer/${entry}`, 'utf8')
  // 真判据是这两条:一条说"没内联",一条说"外置真的发生了"。
  eq(js.includes('data:image/svg'), false, '主包内联 svg')
  const svgs = readdirSync('out/renderer/assets').filter((f) => f.endsWith('.svg')).length
  ok(svgs > 1000, `图标被拆成了独立文件(实际 ${svgs} 个 .svg)`)
  // ⚠️ 这条从「< 2.6 MB」放宽到 4 MB,并且**降级成粗闸**。原来那个数是 2026-07-31 P1-3
  //    当天的体积快照(内联版 ~3.4 MB → 外置后 ~2.3 MB),拿绝对体积当"有没有内联"的代理。
  //    十八天后主包自然长到 3.2 MB —— 已经超过"当年内联版"的绝对值,这个代理**彻底失效**了
  //    (它这时报红的是"业务代码变多了",不是"图标又内联回去了")。所以判"有没有内联"交给
  //    上面两条,这里只留一个防体积失控的量级闸。
  ok(js.length < 4 * 1024 * 1024, `主包体积没失控(实际 ${(js.length / 1024) | 0} KB)`)
})

const G = gitProject()
const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    // iconTheme 必须显式设成 material ——
    // **默认是手绘的 'selena' 主题**,那 1225 个 material 图标只有用户主动切过去才渲染。
    // (这本身就让 P1-3 更划算:主包里 34% 的体积属于一个非默认主题。)
    'selena-state.json': {
      version: 1,
      tabs: [],
      activeTabId: null,
      iconTheme: 'material'
    }
  }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pG'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

await check('I2', '打开代码 tab,文件树真的画出了图标(naturalWidth>0)', async () => {
  await clickPanelToggle(M.page, '展开预览')
  await M.page.locator('.tab--code').first().click()
  await M.page.waitForSelector('.editor[data-project="pG"]', { timeout: 20_000 })
  await sleep(800) // 图标是 <img>,给它一轮真正的取文件时间

  const shot = await until(
    async () =>
      await M.page.evaluate(() => {
        const imgs = [...document.querySelectorAll('.editor img')].filter((i) =>
          /\.svg(\?|$)/.test(i.currentSrc || i.src)
        )
        if (!imgs.length) return null
        return {
          total: imgs.length,
          painted: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
          sample: (imgs[0].getAttribute('src') || '').slice(0, 90)
        }
      }),
    { timeout: 20_000, label: '文件树里出现 svg <img>' }
  )

  ok(shot.total > 0, `文件树里应有 svg 图标(实际 ${shot.total} 个)`)
  // 这一条是全场重点:取不到时 complete=true 但 naturalWidth=0
  eq(shot.painted, shot.total, `真正画出来的图标数(样例 src: ${shot.sample})`)
  ok(!shot.sample.startsWith('data:'), 'src 应是独立文件路径而非 data URI')
})

await check('I3', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()
report()
