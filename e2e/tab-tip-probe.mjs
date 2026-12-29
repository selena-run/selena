// 对话标签的悬停浮层(chat-views.tsx 的 TabTip / useTabTip)—— 在真实应用里量一遍。
//
// 为什么有这个浮层:mac 版 Selena 进程里原生 `title` tooltip 只有一半左右弹得出来,标签条上
// 几乎全挂(2026-11-21 实测),那段「后台还有几件活」写对了也没人看得见。改成自绘之后,
// "弹不弹得出来"就成了能在 xvfb 下断言的东西 —— 这个探针就是干这个的。
//
// 四组:
//   ① 时序:停 500ms 才出(不是一进去就出)、离开就收、按下就收且在原地不再出、
//      刚收起时滑到隔壁标签直接出("热"手感)。
//   ② 落点:portal 在 body 下(不在会裁剪的 `.tabbar` 里)、整块在视口内、贴在标签下方。
//   ③ 内容:标题、快捷键、后台活逐件列出,而且**开着的时候**后台活变了浮层跟着变;标签上
//      不再挂原生 title(否则两个叠着出),读屏走 aria-description。
//   ④ 每支皮下浮层都看得出边界(边框 / 阴影 / 底色对身后的反差,至少剩一条)+ 截图。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a sh -c 'node e2e/build-if-stale.mjs && node e2e/tab-tip-probe.mjs'

import { writeFileSync } from 'node:fs'
import { check, eq, group, launchApp, mountAllSkinCss, ok, pushAgentEvent, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'


const { app, page } = await launchApp({ seed: defaultSeed() })
await page.waitForSelector('.tabbar .tab', { timeout: 15_000 })
await page.locator('.pane--chat .tab__new').click()
await page.waitForFunction(() => document.querySelectorAll('.pane--chat .tabbar .tab').length === 2)

const TAB = await page.evaluate(() => document.querySelector('.pane--chat .tabbar .tab')?.dataset.flip ?? '')
if (!TAB) {
  console.error('拿不到标签 id,后面全是假绿,直接停。')
  process.exit(1)
}
const tabTitle = (i) => `.pane--chat .tabbar .tab >> nth=${i} >> .tab__title`
const tipCount = () => page.locator('.tabtip').count()
const away = () => page.mouse.move(700, 600)

async function setBg(n) {
  await pushAgentEvent(app, { kind: 'busy', runId: TAB, busy: false })
  await pushAgentEvent(app, {
    kind: 'bg-tasks',
    runId: TAB,
    tasks: Array.from({ length: n }, (_, i) => ({
      taskId: `bgt${i}`,
      taskType: i % 2 ? 'local_agent' : 'local_bash',
      description: i === 0 ? `npm run watch -- --some-very-long-flag ${'x'.repeat(80)}` : `第 ${i} 件活`
    }))
  })
}

/** 悬停到第 i 枚标签,每 50ms 采一次浮层在不在,返回第一次出现的毫秒数(没出就是 null)。 */
async function hoverAndTime(i, budget = 1500) {
  await away()
  await sleep(500) // 让"热"窗口过去,量的是冷启动
  const t0 = Date.now()
  await page.hover(tabTitle(i))
  while (Date.now() - t0 < budget) {
    if ((await tipCount()) > 0) return Date.now() - t0
    await sleep(50)
  }
  return null
}

// ── ① 时序 ───────────────────────────────────────────────────────────────────
group('① 时序:等半秒才出、离开 / 按下就收、相邻标签热切换')

await check('TT1', '停在标签上 ⇒ 约 500ms 后出现,不是一进去就出', async () => {
  const ms = await hoverAndTime(0)
  console.log(`      \x1b[2m第一次出现在 ${ms}ms\x1b[0m`)
  ok(ms != null, '停了 1.5s 浮层都没出来')
  ok(ms >= 400, `${ms}ms 就出来了 —— 延迟没起作用,扫过标签条就会闪一路`)
  ok(ms <= 900, `${ms}ms 才出来,比 500ms 慢太多`)
})

await check('TT2', '离开标签 ⇒ 收起', async () => {
  await away()
  await until(async () => (await tipCount()) === 0, { timeout: 1000, label: '浮层收起' })
})

await check('TT3', '★ 按下标签 ⇒ 收起,而且人还停在那儿也不会再冒出来', async () => {
  ok((await hoverAndTime(0)) != null, '前置:浮层没出来')
  await page.mouse.down()
  await page.mouse.up()
  await until(async () => (await tipCount()) === 0, { timeout: 500, label: '按下后收起' })
  await sleep(900)
  eq(await tipCount(), 0, '按下之后原地停 900ms 的浮层数')
})

// ⚠️ 连采 5 趟:这条曾经时绿时红(hiddenAt 写在 setTip 的 updater 里,flush 时机不定),
//    单采一趟会把一个一半概率的 bug 读成"通过"。
await check('TT4', '浮层开着时滑到隔壁标签 ⇒ 直接出,不再等半秒(连采 5 趟)', async () => {
  const runs = []
  for (let k = 0; k < 5; k++) {
    ok((await hoverAndTime(k % 2)) != null, '前置:浮层没出来')
    const to = (k + 1) % 2
    const t0 = Date.now()
    await page.hover(tabTitle(to))
    await until(
      async () =>
        (await page.locator('.tabtip__title').innerText().catch(() => '')).includes(
          await page.locator(tabTitle(to)).innerText()
        ) && (await tipCount()) === 1,
      { timeout: 1000, interval: 30, label: '隔壁标签的浮层' }
    )
    runs.push(Date.now() - t0)
  }
  console.log(`      \x1b[2m切到隔壁:${runs.join(' / ')}ms\x1b[0m`)
  ok(Math.max(...runs) < 350, `最慢一趟 ${Math.max(...runs)}ms —— 没吃到"热"手感,又等了一轮`)
})

// ── ② 落点 ───────────────────────────────────────────────────────────────────
group('② 落点:不被标签条裁、贴在标签下方、在视口里')

await check('TT5', 'portal 在 body 下,整块在视口内,顶边贴着标签底边', async () => {
  ok((await hoverAndTime(0)) != null, '前置:浮层没出来')
  const g = await page.evaluate(() => {
    const tip = document.querySelector('.tabtip')
    const tab = document.querySelector('.pane--chat .tabbar .tab')
    const a = tip.getBoundingClientRect()
    const b = tab.getBoundingClientRect()
    return {
      parent: tip.parentElement === document.body,
      inTabbar: !!tip.closest('.tabbar'),
      tip: { l: a.left, t: a.top, r: a.right, b: a.bottom, w: a.width, h: a.height },
      tabBottom: b.bottom,
      tabLeft: b.left,
      vw: innerWidth,
      vh: innerHeight
    }
  })
  console.log(`      \x1b[2m浮层 ${JSON.stringify(g.tip)} · 标签底 ${g.tabBottom} · 视口 ${g.vw}×${g.vh}\x1b[0m`)
  ok(g.parent && !g.inTabbar, '浮层不在 body 直下 —— 会被 .tabbar 的 overflow 裁掉')
  ok(g.tip.w > 40 && g.tip.h > 16, '浮层尺寸是空的')
  ok(g.tip.l >= 0 && g.tip.r <= g.vw && g.tip.b <= g.vh, '浮层探出视口')
  ok(g.tip.t > g.tabBottom && g.tip.t - g.tabBottom < 16, `浮层顶 ${g.tip.t} 没贴着标签底 ${g.tabBottom}`)
})

// ── ③ 内容 ───────────────────────────────────────────────────────────────────
group('③ 内容:后台活逐件列出,开着时跟着变;标签上不再挂原生 title')

await check('TT6', '★ 后台 10 件 ⇒ 首行后果提示 + 列 8 件 + 「另外还有 2 件」', async () => {
  await setBg(10)
  await until(() => page.locator('.tab__loader--bg').count().then((n) => n === 1), { label: '后台档出现' })
  ok((await hoverAndTime(0)) != null, '前置:浮层没出来')
  const txt = await page.locator('.tabtip').innerText()
  ok(txt.includes('后台还有 10 件活在跑'), '首行件数没写对')
  ok(txt.includes('一起掐掉'), '首行后半句(后果)丢了 —— 那是这段存在的全部理由')
  eq(await page.locator('.tabtip__rows > li:not(.tabtip__rest)').count(), 8, '列出的件数')
  ok(txt.includes('bgt0') && txt.includes('bgt7') && !txt.includes('bgt8'), 'taskId 列得不对')
  ok(txt.includes('另外还有 2 件没列出'), '没列全却没明说')
  // 长描述必须在行内截住(省略号),不能把浮层撑到 440px 外面去。
  const w = await page.evaluate(() => document.querySelector('.tabtip').getBoundingClientRect().width)
  ok(w <= 441, `浮层宽 ${w}px,长描述把它撑出了 440 上限`)
})

await check('TT7', '★ 浮层开着时后台活变了 ⇒ 内容当场跟着变,不是冻在打开那一刻', async () => {
  await setBg(2)
  await until(async () => (await page.locator('.tabtip').innerText().catch(() => '')).includes('后台还有 2 件'), {
    timeout: 2000,
    label: '浮层改成 2 件'
  })
  await setBg(0)
  await until(async () => !(await page.locator('.tabtip').innerText().catch(() => '')).includes('后台还有'), {
    timeout: 2000,
    label: '后台段收掉'
  })
})

await check('TT8', '标签不挂原生 title(否则偶尔叠出两层);读屏走 aria-description', async () => {
  await setBg(1)
  await until(() => page.locator('.tab__loader--bg').count().then((n) => n === 1), { label: '后台档出现' })
  const a = await page.evaluate(() => {
    const t = document.querySelector('.pane--chat .tabbar .tab')
    return {
      title: t.getAttribute('title'),
      nested: [...t.querySelectorAll('[title]')].map((n) => n.className),
      desc: t.getAttribute('aria-description')
    }
  })
  eq(a.title, null, '标签上的 title 属性')
  eq(a.nested.length, 0, `标签内部还挂着 title 的元素(${a.nested.join(', ')})`)
  ok((a.desc ?? '').includes('后台还有 1 件') && (a.desc ?? '').includes('bgt0'), `aria-description 是「${a.desc}」`)
})

// ── ④ 每支皮 ─────────────────────────────────────────────────────────────────
group('④ 每支皮下都看得出边界')

await setBg(3)
// 全部皮(内置 + 外观包);插件皮的 CSS 先全挂上,逐皮改 data-skin 才量得到那套皮。
const SKINS = await mountAllSkinCss(page)
for (const skin of SKINS) {
  await page.evaluate((v) => document.documentElement.setAttribute('data-skin', v), skin)
  await sleep(150)
  ok((await hoverAndTime(0)) != null, `${skin}:浮层没出来`)
  await sleep(200) // 淡入走完再量/拍
  const m = await page.evaluate(() => {
    const tip = document.querySelector('.tabtip')
    const cs = getComputedStyle(tip)
    const r = tip.getBoundingClientRect()
    // 浮层 pointer-events:none,elementsFromPoint 会直接穿过它拿到身后那层;往上找第一层不透明底色。
    let back = 'rgba(0, 0, 0, 0)'
    for (let n = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); n; n = n.parentElement) {
      const c = getComputedStyle(n).backgroundColor
      if (!/rgba\(.*,\s*0\)$/.test(c) && c !== 'transparent') {
        back = c
        break
      }
    }
    const rgb = (v) => (v.match(/-?[\d.]+/g) || []).slice(0, 3).map(Number)
    return {
      bw: parseFloat(cs.borderTopWidth) || 0,
      shadow: cs.boxShadow,
      bg: rgb(cs.backgroundColor),
      back: rgb(back)
    }
  })
  // 面差的判据用 ΔL*(CIELAB 明度差)≥ 2.01 —— 倒影皮插件的 CSS「层次 · 形态 B 的补偿」那一节立的及格线,
  // A6 菜单挖底、diff 卡挖底都按它验。别换成 WCAG 对比度:倒影皮贴士底 #f1f5f9 压白底 ΔL* 3.65
  // (和 A6 菜单同一档面差),折成 WCAG 只有 1.0955,拍个 1.1 就会把及格的面差判成"没边界"。
  await check(`TT9·${skin}`, '浮层看得出边界(边框 / 阴影 / 底色面差,至少剩一条)', () => {
    const lin = (c) => {
      const x = c / 255
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    }
    const lstar = ([r, g, b]) => {
      const y = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
      return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (y * 24389) / 27
    }
    const dL = Math.abs(lstar(m.bg) - lstar(m.back))
    const hasShadow = m.shadow !== 'none' && m.shadow !== ''
    console.log(
      `      \x1b[2m边框 ${m.bw}px · 阴影 ${hasShadow ? '有' : '无'} · 底色对身后 ΔL* ${dL.toFixed(2)}` +
        `(rgb(${m.bg}) on rgb(${m.back}))\x1b[0m`
    )
    ok(m.bw > 0 || hasShadow || dL >= 2.01, '边框 0、没阴影、底色和身后面差又不到 ΔL* 2.01 —— 字直接飘在对话上')
  })
  // 一张整窗(看它在整页里的位置)+ 从同一张图里裁出的特写(给人看样式)。
  // ⚠️ 特写不能用 `page.screenshot({ clip })` 另拍:带 clip 的那条路会先让浮层收掉(实测连拍
  //    三轮,clip 那张一次都没拍到浮层,整窗那张每次都在),所以只拍一次、在主进程里裁。
  const box = await page.evaluate(() => {
    const r = document.querySelector('.tabtip').getBoundingClientRect()
    return { x: 0, y: Math.max(0, Math.round(r.top - 60)), width: Math.min(innerWidth, Math.round(r.right + 160)), height: Math.round(r.height + 100), vw: innerWidth }
  })
  await shot(page, `tab-tip-${skin}`)
  const b64 = await app.evaluate(({ nativeImage }, [file, b]) => {
    const img = nativeImage.createFromPath(file)
    const k = img.getSize().width / b.vw
    const r = { x: Math.round(b.x * k), y: Math.round(b.y * k), width: Math.round(b.width * k), height: Math.round(b.height * k) }
    return img.crop(r).toPNG().toString('base64')
  }, [`${process.cwd()}/e2e/shots/tab-tip-${skin}.png`, box])
  writeFileSync(`e2e/shots/tab-tip-${skin}-crop.png`, Buffer.from(b64, 'base64'))
}

await app.close()
report()
