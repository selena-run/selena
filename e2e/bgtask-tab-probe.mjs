// 「后台还有活」那一档 + 关掉它的 8 秒撤销浮条 —— 在**真实应用**里逐皮量一遍。
//
// 为什么非真跑不可:这两件东西的失败方式全是 CSS 的,tsc / 单测 / 静态棘轮一条都看不见。
// 单测证明得了"类名挂上去了",证明不了"这套皮下两档长得一样"。
//
// 已经有机器盯着的(别在这儿重复):
//   · `--spin-ink` 单旋钮、转头/轨道同源 —— styles.lint.test.ts『四枚转圈』那组(静态扫 CSS)
//   · 凡是写给 `.tab__loader` 的 animation,时长必须读 `var(--spin-dur)` —— 同文件下一组
// 静态棘轮管到"写法对不对",管不到"**算出来**拉不拉得开"。这个探针只答后者。
//
// 四组:
//   ① 后台那一档真能被事件点亮 —— 推一条 `bg-tasks` 就该出现 `.tab__loader--bg`(端到端,
//      从主进程广播一路到 DOM),`bg-tasks: []` 就该收掉。
//   ② 前台 / 后台两档在**每一支皮下**都拉得开。判据是**运动**不是颜色:倒影皮的
//      muted/accent/text 是同一支蓝的三档明度,只改色在那支皮下等于没改(见那条踩过的账)。
//      所以量 `animationDuration` 和 `opacity`,而且**元素本体和 ::before 一起采** ——
//      点阵皮把动画整个挪去了伪元素,只采本体会读到 `none`,那是假绿。
//   ③ 撤销浮条在每支皮下都还是一块**看得出边界**的浮层。`border: var(--bw)` 在倒影皮下
//      是 0(那支皮的 --bw 就是 0,已经踩过两次),所以这里不许断言"有边框",要断言的是
//      「边框、阴影、底色对身后那层的反差」三条里**至少还剩一条在撑边界**。
//   ④ 8 秒那条淡出的起点。它是 App.tsx 里内联算的 `calc(8000ms - var(--dur-2))`,
//      而 `--dur-2` 每支皮不一样 —— 静态读 CSS 读不出这个数。
//
// 变异验证(两条都真跑过,不是推理):
//   · `.tab__loader--bg` 的 `--spin-dur: 2.4s` 改成 `0.7s`(= 后台档不再放慢)
//        → BT6 四支皮**全红**(24/28)
//   · `.tabundo` 的 `box-shadow: var(--elev-2)` 改成 `none`
//        → BT8 **只有倒影皮红**(27/28)。这正是它该有的形状:那支皮 `--bw` 是 0、
//          `--panel` 对 `--bg` 只有 1.03:1,整块浮层的边界**全压在那道阴影上**。
//          换句话说这条不是"顺手加的保险",倒影皮距离没有边界只差一条声明。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/build-if-stale.mjs && node e2e/bgtask-tab-probe.mjs

import { check, eq, group, launchApp, mountAllSkinCss, ok, pushAgentEvent, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

/** 浮条那条内联式子 —— 必须和 App.tsx 里那一句**一字不差**,G1 会去核对。 */
const UNDO_DELAY = '0s, calc(8000ms - var(--dur-2))'

const { app, page } = await launchApp({ seed: defaultSeed() })
await page.waitForSelector('.tabbar .tab', { timeout: 15_000 })
/** 全部皮(内置 + 外观包),插件皮的 CSS 先全挂上 —— 逐皮改 data-skin 才量得到那套皮(harness mountAllSkinCss)。 */
const SKINS = await mountAllSkinCss(page)

/** 第一条标签的 id(= runId)。`data-flip` 就是它,见 chat-views.tsx 的 TabBar。 */
const TAB = await page.evaluate(() => document.querySelector('.tabbar .tab')?.dataset.flip ?? '')
if (!TAB) {
  console.error('拿不到标签 id —— 种子里一条对话都没有,后面全是假绿,直接停。')
  process.exit(1)
}

/** 把 <html data-skin> 打成某支皮。返回这一刻的几个 token,给"真的换了吗"当证据。 */
async function setSkin(id) {
  await page.evaluate((v) => document.documentElement.setAttribute('data-skin', v), id)
  await sleep(120)
  return page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement)
    return {
      skin: document.documentElement.dataset.skin ?? '',
      // 拿三个各自独立的 token 当指纹 —— 单看一个可能两支皮恰好同值。
      fp: ['--bw', '--dur-2', '--accent', '--font-ui'].map((k) => cs.getPropertyValue(k).trim()).join(' | ')
    }
  })
}

/** 让这条标签进「前台在跑」。`busy` 边沿就是渲染层认 running 的那条。 */
const runFg = () => pushAgentEvent(app, { kind: 'busy', runId: TAB, busy: true })
/** 让这条标签进「主循环闲着、后台还有活」。先落 busy,再给一条非空的后台电平。 */
async function runBg(n = 1) {
  await pushAgentEvent(app, { kind: 'busy', runId: TAB, busy: false })
  await pushAgentEvent(app, {
    kind: 'bg-tasks',
    runId: TAB,
    tasks: Array.from({ length: n }, (_, i) => ({ taskId: `bg-${i}`, taskType: 'local_agent', description: '子代理' }))
  })
}
/** 全部收干净。 */
async function runIdle() {
  await pushAgentEvent(app, { kind: 'bg-tasks', runId: TAB, tasks: [] })
  await pushAgentEvent(app, { kind: 'busy', runId: TAB, busy: false })
}

/**
 * 采一枚转圈的运动参数。**本体和 ::before 一起采** —— 点阵皮把动画整个挪去了伪元素,
 * 只采本体会读到 `animationName: none`,而那是"这支皮没动画"和"这支皮把动画搬走了"
 * 分不出来的一种假绿。取两者里**真的在动**的那一份。
 */
const motionOf = (sel) =>
  page.evaluate((s) => {
    const el = document.querySelector(s)
    if (!el) return null
    const read = (pseudo) => {
      const cs = getComputedStyle(el, pseudo)
      const secs = (v) => (v || '').split(',').map((x) => parseFloat(x) || 0)
      return {
        name: cs.animationName,
        dur: Math.max(0, ...secs(cs.animationDuration)),
        opacity: parseFloat(cs.opacity) || 0,
        borderTopColor: cs.borderTopColor,
        borderTopWidth: cs.borderTopWidth
      }
    }
    const self = read(null)
    const before = read('::before')
    // 本体的 opacity 才是那一档"淡"的旋钮(修饰类写在本体上),所以 opacity 恒取本体;
    // 只有"谁在动"这一路看伪元素。
    const moving = self.name !== 'none' && self.dur > 0 ? self : before
    return { self, before, movingOn: moving === self ? 'self' : '::before', dur: moving.dur, name: moving.name, opacity: self.opacity }
  }, sel)

// ── ① 端到端:事件点得亮、也收得掉 ──────────────────────────────────────────
group('① 后台那一档由 bg-tasks 电平点亮(端到端:主进程广播 → DOM)')

await check('BT1', '推一条非空 bg-tasks ⇒ 出现 .tab__loader--bg', async () => {
  await runBg(1)
  await until(() => page.locator('.tab__loader--bg').count().then((n) => n === 1), {
    label: '.tab__loader--bg 出现'
  })
  // 前台那一档不该同时在:两者是 if/else 的两支,同时出现说明判据写岔了。
  eq(await page.locator('.tab__loader:not(.tab__loader--bg)').count(), 0, '同时还挂着前台那一档的数量')
})

await check('BT2', '★ 推一条空集 ⇒ 当场收掉(不是靠边沿配对,所以不会卡住)', async () => {
  await pushAgentEvent(app, { kind: 'bg-tasks', runId: TAB, tasks: [] })
  await until(() => page.locator('.tab__loader--bg').count().then((n) => n === 0), {
    label: '.tab__loader--bg 消失'
  })
})

await check('BT3', 'ambient 的不算 —— 全是 ambient 的一集等于没有活', async () => {
  await pushAgentEvent(app, {
    kind: 'bg-tasks',
    runId: TAB,
    tasks: [{ taskId: 'a', taskType: 'local_agent', description: '整理记忆', ambient: true }]
  })
  await sleep(200)
  eq(await page.locator('.tab__loader--bg').count(), 0, '全 ambient 时那一档的数量')
})

// ── ②③④ 逐皮 ───────────────────────────────────────────────────────────────
const seenFp = new Map()
const table = []

for (const skin of SKINS) {
  const s = await setSkin(skin)

  group(`皮:${skin}`)

  await check(`BT4·${skin}`, '<html data-skin> 真的换过去了,而且换出了不同的 token', () => {
    eq(s.skin, skin, 'data-skin')
    // ⚠️ 这一条是**防假绿**的:属性打上去了但 React 下一帧把它写回默认皮,后面四支皮
    //    就会量到同一组数字、条条全绿。指纹撞了 ⇒ 这一趟根本没换皮。
    const clash = [...seenFp.entries()].find(([, fp]) => fp === s.fp)
    ok(!clash, `和 ${clash?.[0]} 的 token 指纹完全相同(${s.fp}) —— 多半是压根没换过去`)
    seenFp.set(skin, s.fp)
    console.log(`      \x1b[2m${s.fp}\x1b[0m`)
  })

  // ── ② 两档拉不拉得开 ──────────────────────────────────────────────────────
  await runFg()
  await until(() => page.locator('.tab__loader:not(.tab__loader--bg)').count().then((n) => n === 1), {
    label: '前台那一档出现'
  })
  const fg = await motionOf('.tab__loader')
  await runBg(1)
  await until(() => page.locator('.tab__loader--bg').count().then((n) => n === 1), {
    label: '后台那一档出现'
  })
  const bg = await motionOf('.tab__loader--bg')
  table.push({ skin, fgDur: fg.dur, bgDur: bg.dur, fgOp: fg.opacity, bgOp: bg.opacity, on: bg.movingOn })

  await check(`BT5·${skin}`, '两档都真的在动(不是一枚不动的圈)', () => {
    console.log(
      `      \x1b[2m前台 ${fg.name} ${fg.dur}s op${fg.opacity}(动在 ${fg.movingOn}) · ` +
        `后台 ${bg.name} ${bg.dur}s op${bg.opacity}(动在 ${bg.movingOn})\x1b[0m`
    )
    ok(fg.dur > 0, `前台那一档 animationDuration 是 ${fg.dur}s —— 一枚不转的圈`)
    ok(bg.dur > 0, `后台那一档 animationDuration 是 ${bg.dur}s —— 一枚不转的圈`)
  })

  await check(`BT6·${skin}`, '★ 后台那一档明显更慢(≥2×)—— 区别靠运动,不靠颜色', () => {
    // 为什么是运动:倒影皮的 muted/accent/text 是同一支蓝的三档明度,只改色在那支皮下
    // ΔE 只有 40 出头,等于没改(踩过的账)。所以这条要求的是时长本身拉开。
    ok(
      bg.dur >= fg.dur * 2,
      `后台 ${bg.dur}s 只有前台 ${fg.dur}s 的 ${(bg.dur / fg.dur).toFixed(2)}× —— ` +
        '多半是这支皮把 animation 时长写死了,那条 `--spin-dur: 2.4s` 成了空拨'
    )
  })

  await check(`BT7·${skin}`, '后台那一档更淡(第二条区分轴,单独也站得住)', () => {
    ok(bg.opacity < fg.opacity, `后台 op${bg.opacity} 不低于前台 op${fg.opacity}`)
  })

  // ── ③④ 撤销浮条 ─────────────────────────────────────────────────────────
  const undo = await page.evaluate(
    ([delay]) => {
      document.getElementById('__undo')?.remove()
      // 造一份和真浮条同构的:`.tabundo` 的规则不依赖任何祖先(它是 position:fixed 的浮层),
      // 所以这里量到的就是真那一条的值。内联的 animationDelay 是从 App.tsx 抄过来的同一句,
      // G1 负责核对两边没漂。
      const host = document.createElement('div')
      host.id = '__undo-host'
      // 身后那层:浮条压在对话区上,底色是 --bg。要答"看不看得出边界"就得有这一层。
      host.style.cssText = 'position:fixed;left:40px;top:200px;z-index:999999;padding:40px;background:var(--bg)'
      const el = document.createElement('div')
      el.id = '__undo'
      el.className = 'tabundo'
      el.style.position = 'static'
      el.style.animationDelay = delay
      el.innerHTML =
        '<span class="tabundo__text">已关闭「一段对话」,8 秒内可撤销</span>' +
        '<button class="tabundo__btn" type="button">撤销</button>' +
        '<kbd class="tabundo__kbd">⌘⇧T</kbd>'
      host.appendChild(el)
      document.body.appendChild(host)
      const cs = getComputedStyle(el)
      const back = getComputedStyle(host).backgroundColor
      const rgb = (v) => (v.match(/-?[\d.]+/g) || []).slice(0, 3).map(Number)
      return {
        borderTopWidth: parseFloat(cs.borderTopWidth) || 0,
        borderTopColor: cs.borderTopColor,
        boxShadow: cs.boxShadow,
        bg: rgb(cs.backgroundColor),
        back: rgb(back),
        // 两条动画:[淡入, 淡出]。要的是第二个。
        delays: (cs.animationDelay || '').split(',').map((x) => parseFloat(x) || 0),
        durs: (cs.animationDuration || '').split(',').map((x) => parseFloat(x) || 0),
        names: cs.animationName
      }
    },
    [UNDO_DELAY]
  )

  await check(`BT8·${skin}`, '★ 浮条仍然看得出边界(边框 / 阴影 / 底色反差,至少剩一条)', () => {
    // ⚠️ **不许**断言"有边框":`border: var(--bw)`,而倒影皮的 --bw 就是 0 ——
    //    那是那支皮的语言,不是 bug。要守的是"这块浮层和身后分得开"这件事本身。
    const lin = (c) => {
      const x = c / 255
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    }
    const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    const contrast = (() => {
      const [a, b] = [lum(undo.bg), lum(undo.back)].sort((p, q) => q - p)
      return (a + 0.05) / (b + 0.05)
    })()
    const hasBorder = undo.borderTopWidth > 0
    const hasShadow = undo.boxShadow !== 'none' && undo.boxShadow !== ''
    const hasFill = contrast >= 1.1
    console.log(
      `      \x1b[2m边框 ${undo.borderTopWidth}px · 阴影 ${hasShadow ? '有' : '无'} · ` +
        `底色对身后 ${contrast.toFixed(2)}:1(rgb(${undo.bg}) on rgb(${undo.back}))\x1b[0m`
    )
    ok(
      hasBorder || hasShadow || hasFill,
      '边框 0、没有阴影、底色又和身后同值 —— 这块浮层在这支皮下没有任何边界,读作"字直接飘在对话上"'
    )
  })

  await check(`BT9·${skin}`, '★ 淡出起点落在 (0, 8s) 之间,而且贴着落刀那一刻', () => {
    // 式子是 `calc(8000ms - var(--dur-2))`。--dur-2 每支皮不一样,所以这个数只有真跑才知道。
    const [, out] = undo.delays
    const outDur = undo.durs[1] ?? 0
    console.log(`      \x1b[2m${undo.names} · delay ${undo.delays.join('s, ')}s · dur ${undo.durs.join('s, ')}s\x1b[0m`)
    ok(out > 0, `淡出延迟算出来是 ${out}s —— calc 整条 IACVT 作废了(多半是某个 token 在这支皮下是裸值)`)
    ok(out < 8, `淡出延迟 ${out}s 不小于宽限期 8s —— 那样刀落下了浮条还在`)
    // 最后一帧要和落刀同一时刻:delay + duration ≈ 8s。留 80ms 的余量给取整。
    ok(
      Math.abs(out + outDur - 8) < 0.08,
      `淡出结束在 ${(out + outDur).toFixed(3)}s,和 8s 的落刀差了 ${Math.abs(out + outDur - 8).toFixed(3)}s`
    )
  })

  await page.evaluate(() => document.getElementById('__undo-host')?.remove())
  await runIdle()
}

// ── 两边那句内联式子不许漂 ──────────────────────────────────────────────────
group('真浮条:内联那句式子必须和探针用的同一句')

await check('BTA', '★ 关掉一条还有后台活的对话 ⇒ 真浮条出现,且内联 animationDelay 一字不差', async () => {
  // ⚠️ 上面四支皮量的是**造出来的**那一份。造得再像,只要 App.tsx 里那句改了(比如 8000
  //    改成 6000、或者 --dur-2 换成别的 token),上面九条照样全绿而真浮条已经错了。
  //    所以这里去关一条真的标签,把那句原样读回来对一遍。
  await setSkin('selena')
  await runBg(1)
  await until(() => page.locator('.tab__loader--bg').count().then((n) => n === 1), { label: '后台档出现' })
  await page.locator('.tabbar .tab').first().locator('.tab__close').click()
  await page.waitForSelector('.tabundo', { timeout: 5_000 })
  const got = await page.evaluate(() => {
    const el = document.querySelector('.tabundo')
    return { inline: el.style.animationDelay, text: el.querySelector('.tabundo__text')?.textContent ?? '' }
  })
  eq(got.inline, UNDO_DELAY, '真浮条上的内联 animationDelay')
  console.log(`      \x1b[2m浮条文案:${got.text}\x1b[0m`)
  await shot(page, 'bgtask-tab-undo')
})

await check('BTC', '★ 浮条上的倒计时真在走:秒数往下跳、底边细条往回缩,且细条看得见', async () => {
  // 接着 BTA 那条还在宽限期里的浮条采。读两次,隔 1.2s —— 秒数必须少 1 或 2,
  // 细条的 scaleX(computed transform 矩阵的 a)必须变小。只验"元素在"是假绿:
  // 动画没挂上的话细条是满格、一动不动,DOM 照样在。
  const read = () =>
    page.evaluate(() => {
      const sec = document.querySelector('.tabundo__sec')?.textContent ?? ''
      const bar = document.querySelector('.tabundo__bar')
      if (!bar) return { sec, scale: NaN, h: 0, bg: '' }
      const cs = getComputedStyle(bar)
      const m = cs.transform.match(/^matrix\(([^,]+)/)
      return { sec, scale: m ? Number(m[1]) : cs.transform === 'none' ? 1 : NaN, h: bar.getBoundingClientRect().height, bg: cs.backgroundColor }
    })
  const a = await read()
  await sleep(1200)
  const b = await read()
  console.log(`      \x1b[2m秒数 ${a.sec} → ${b.sec};细条 scaleX ${a.scale.toFixed(3)} → ${b.scale.toFixed(3)};高 ${a.h}px;色 ${a.bg}\x1b[0m`)
  ok(/^\d+s$/.test(a.sec) && /^\d+s$/.test(b.sec), `秒数格式(${a.sec} / ${b.sec})`)
  const d = parseInt(a.sec) - parseInt(b.sec)
  ok(d >= 1 && d <= 2, `1.2s 后秒数少了 1~2(实际少 ${d})`)
  ok(b.scale < a.scale - 0.05, `细条在缩(${a.scale} → ${b.scale})`)
  ok(a.h >= 2, `细条高度 ≥ 2px(${a.h})`)
  ok(a.bg !== '' && a.bg !== 'rgba(0, 0, 0, 0)' && a.bg !== 'transparent', `细条有颜色(${a.bg})`)
  await shot(page, 'bgtask-tab-undo-countdown')
})

// ── 一张汇总表 ──────────────────────────────────────────────────────────────
console.log('\n  逐皮实测(时长单位 s):')
console.log('  皮        前台时长  后台时长   倍数   前台op  后台op   动在')
for (const r of table)
  console.log(
    `  ${r.skin.padEnd(9)} ${String(r.fgDur).padEnd(9)} ${String(r.bgDur).padEnd(9)} ` +
      `${(r.bgDur / r.fgDur).toFixed(2)}×  ${String(r.fgOp).padEnd(7)} ${String(r.bgOp).padEnd(7)} ${r.on}`
  )

await app.close()
process.exit(report() ? 0 : 1)
