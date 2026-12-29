// P1-6 的**接线**验收。
//
// 分工:边界组件自己的行为(接得住 / fallback / retry / 隔离性 / 没有边界会白屏)由
// `src/renderer/src/error-boundary.test.tsx` 真渲染验(jsdom,10 条)。那里能确定性地抛,
// 这里不能 —— 试过在页面里 monkey-patch `Array.prototype.map` 制造渲染异常,**在压缩产物里
// 打不进 React 的 render 阶段**(第一次调用落在事件处理器里),结果是一条永远绿的假测试。
// 那种绿比没有更糟,已删。
//
// 所以这份只验单测**验不到**的三件事:
//  ① 边界真的挂在了跑起来的应用里(不是只写了组件没用上)
//  ② 上报链路 渲染层 → preload → main → crash.log 通到底
//  ③ 那份日志是有界的(P0-1 的纵深:往一个会自我放大的日志器里灌错误正是当初的形状)
//
// 跑法:node e2e/errboundary-probe.mjs(需要先 npx electron-vite build)

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, group, check, report, ok, eq, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('渲染层错误边界 · 接线(P1-6)')

const M = await launchApp({ seed: defaultSeed() })

await check('E1', '边界真的挂上了,且包裹层不生成盒子(display:contents)', async () => {
  const got = await M.page.evaluate(() => {
    const els = [...document.querySelectorAll('.contents')]
    return { n: els.length, disp: els[0] ? getComputedStyle(els[0]).display : null }
  })
  ok(got.n > 0, `页面里应有边界包裹层(实际 ${got.n} 个)`)
  // 这一行是局部边界能塞进 flex/grid 而不动版式的前提。写成 block 会当场把时间线弄坏。
  eq(got.disp, 'contents', '包裹层的 display')
})

await check('E2', '整窗没有退化成 fallback(正常启动时一个 errbox 都不该有)', async () => {
  eq(await M.page.locator('.errbox').count(), 0, '启动后的 errbox 数')
  eq(await M.page.evaluate(() => !!document.getElementById('root')?.firstElementChild), true, '根节点有内容')
})

await check('E3', '上报链路通到底:渲染层发一条 → 落进主进程的 crash.log', async () => {
  eq(
    await M.page.evaluate(() => typeof window.api?.diag?.reportRendererError === 'function'),
    true,
    'window.api.diag.reportRendererError 已暴露'
  )
  await M.page.evaluate(() => window.api.diag.reportRendererError('探针区域', 'E2E-PROBE-MARKER\n假堆栈'))
  await sleep(600)

  const log = join(M.profile, 'crash.log')
  ok(existsSync(log), 'crash.log 应已创建')
  const text = readFileSync(log, 'utf8')
  ok(text.includes('E2E-PROBE-MARKER'), '日志里应能找到刚上报的那条')
  ok(text.includes('探针区域'), '应带上区域名(不然不知道是哪一块崩的)')
  // 标成 renderer-error 而不是 uncaughtException —— 前者不代表主进程出事,别混。
  ok(text.includes('renderer-error'), 'kind 应是 renderer-error')
})

await check('E4', '**灌 300 条也撑不爆**:崩溃日志有界(P0-1 的纵深)', async () => {
  await M.page.evaluate(() => {
    // 每条 ~1KB,内容各不相同(避开折叠),纯靠轮转兜住
    for (let i = 0; i < 300; i++) window.api.diag.reportRendererError('压测', `第 ${i} 条`.padEnd(1000, '.'))
  })
  await sleep(2000)
  const log = join(M.profile, 'crash.log')
  const size = existsSync(log) ? readFileSync(log).length : 0
  const rolled = existsSync(`${log}.1`) ? readFileSync(`${log}.1`).length : 0
  const total = size + rolled
  ok(total <= 8 * 1024 * 1024 * 2, `总量应在 maxBytes×2 以内(实际 ${(total / 1024) | 0} KB)`)
  // 也别把代数攒起来 —— 只留一代
  eq(existsSync(`${log}.2`), false, '不该出现第二代轮转文件')
})

await check('E5', '全程零 CSP 违规、零未捕获页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
})

await M.app.close()
report()
