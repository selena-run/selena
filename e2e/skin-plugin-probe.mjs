// 插件皮(设计文档 第 2 期)的验收:样例 plugins/public/hello-skin 走一遍
// 「第三方作者 / 用户会走的那条路」,外加每条加载闸一个反例包。
//
//   SK1 「添加本地开发目录」→ 同意卡写「不含代码」、带 ui.skin 那句提醒 → 点下去,插件运行中(不起宿主)
//   SK2 设置 → 外观 → 风格包多出「薄荷」→ 点它:<html data-skin="mint">、<style data-skin-css> 装着它的 CSS、
//       body 底色 = 清单 bootBg 浅色档;<style> 是 <head> 的最后一个子节点,后插的 <style> 会被挪回它前面
//   SK3 重启(同一个 profile):窗口 backgroundColor = bootBg;渲染层从第一帧起就没有 selena 底色,
//       React 挂上去的那一刻 data-skin 已经是 mint(main.tsx 等注入完才挂)
//   SK4 停用插件 → 回落 selena、<style> 清空、存档里的 skinId 仍是 mint、设置页写明回落原因
//   SK5 重新启用 → 恢复 mint
//   SK5b 开发目录里改了 CSS → 不重启、皮重新注入(外观插件的目录改动不强制重启宿主)
//   SK8 图形槽位(第 3 期):样例换了齿轮(data-glyph='gear')和品牌标志(data-slot='brand-mark')。
//       同一套皮下截两次:原样一次、把皮 CSS 里「图形槽位」那段剪掉再一次。换了的两个必须变,
//       没换的图标必须逐像素不变 —— 换图规则只该命中它点名的槽位
//   SK6 反例包:G1–G7 每条一个,其余条件全部成立、只破一条 → skins.list 里各自只报那一条闸,
//       不进风格包按钮;设置页列出「用不了」那几行。对照组(原样复制的那份)能用。
//   SK7 全程渲染层没有未捕获异常
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/skin-plugin-probe.mjs
// Linux 无头:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/skin-plugin-probe.mjs

import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, decodePng, eq, group, has, launchApp, ok, openSettings, pluginsMenu, report, shot, until } from './harness.mjs'
import { defaultSeed, pluginsOnly } from './seeds.mjs'

group('插件皮 —— hello-skin 样例 + 加载闸反例')

const ID = 'hello-skin'
const SKIN = 'mint'
const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../plugins/public/hello-skin')
if (!existsSync(join(DIR, 'selena-plugin.json'))) throw new Error(`样例不在:${DIR}`)
const MANIFEST = JSON.parse(readFileSync(join(DIR, 'selena-plugin.json'), 'utf8'))
// 装的是一份临时副本(仍走「本地开发目录」来源):SK5b 要改它的 CSS 看热重载,不能动仓库里那份。
const DEV = join(mkdtempSync(join(tmpdir(), 'selena-hello-skin-')), 'hello-skin')
cpSync(DIR, DEV, { recursive: true })
const BOOT_LIGHT = MANIFEST.skins[0].bootBg.light
const SELENA_LIGHT = 'rgb(245, 246, 248)'
const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`

const seed = {
  ...defaultSeed(),
  'plugins.json': pluginsOnly([]),
  // 钉浅色:底色断言只比一档,不受跑测机器的系统明暗影响。
  'selena-state.json': { version: 1, theme: 'light' }
}

// ── 第一段:装、选、看 ──────────────────────────────────────────────────────────

const A = await launchApp({ seed })
const { app, page, profile } = A
const pluginState = async (id) => (await page.evaluate(() => window.api.plugins.list())).plugins.find((p) => p.id === id)
const domSkin = (pg) =>
  pg.evaluate(() => {
    const st = document.querySelector('style[data-skin-css]')
    return {
      skin: document.documentElement.dataset.skin,
      css: st?.textContent?.length ?? -1,
      cssFor: st?.dataset.skinCss ?? null,
      last: document.head.lastElementChild === st,
      bg: getComputedStyle(document.body).backgroundColor,
      inlineBg: document.documentElement.style.getPropertyValue('--bg')
    }
  })
/** 设置已经开着就直接点左栏(openSettings 会去点标题栏的齿轮,开着时和对话框同名、strict 模式撞车)。 */
async function gotoSettings(pg, name) {
  if ((await pg.locator('.settings__navitem').count()) === 0) return openSettings(pg, name)
  await pg.locator('.settings__navitem:not(.settings__navitem--hit)', { hasText: name }).first().click()
}
const savedSkin = () => JSON.parse(readFileSync(join(profile, 'selena-state.json'), 'utf8')).skinId
const skinBtn = (pg, name) => pg.locator(`[role="radiogroup"][aria-label="风格包"] button`, { hasText: name })

await check('SK1', '「添加本地开发目录」→ 同意卡标外观插件、带提醒 → 运行中', async () => {
  await openSettings(page, '插件')
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, DEV)
  await pluginsMenu(page, 'dev')
  const consent = page.locator(`[data-plugin-consent="${ID}"]`)
  await consent.waitFor({ timeout: 10_000 })
  const t = await consent.innerText()
  has(t, 'ui.skin', '能力列出 ui.skin')
  eq(await consent.locator('[data-plugin-codeless]').count(), 1, '「不含代码」')
  has(await consent.locator('[data-plugin-skin-note]').innerText(), '包括权限确认卡上的文字和按钮', 'ui.skin 提醒')
  await shot(page, 'skin-plugin-consent')
  await consent.locator('.lsp__consent-acts button', { hasText: '添加本地目录' }).click()
  await until(async () => (await pluginState(ID))?.state === 'active', { timeout: 20_000, label: 'hello-skin active' })
})

await check('SK2', '风格包里出现「薄荷」→ 点它:属性、注入、底色、<style> 在 <head> 末尾', async () => {
  await gotoSettings(page, '外观')
  const btn = skinBtn(page, '薄荷')
  await btn.first().waitFor({ timeout: 10_000 })
  await btn.first().click()
  await until(async () => (await domSkin(page)).skin === SKIN, { label: 'data-skin=mint' })
  const d = await domSkin(page)
  ok(d.css > 100, `<style data-skin-css> 装着 CSS(${d.css} 字)`)
  eq(d.cssFor, SKIN, '<style> 标的是哪套皮')
  eq(d.bg, rgb(BOOT_LIGHT), 'body 底色 = bootBg 浅色档')
  eq(d.inlineBg, '', '没有残留的行内 --bg')
  ok(d.last, '<style data-skin-css> 是 <head> 的最后一个')
  // 懒加载 chunk 的 CSS 会插到 <head> 末尾:造一个,看它被挪回前面。
  await page.evaluate(() => document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '/* e2e */' })))
  await until(async () => (await domSkin(page)).last, { label: '<style data-skin-css> 被挪回末尾', timeout: 3_000 })
  await until(() => savedSkin() === SKIN, { label: '存档 skinId=mint', timeout: 10_000 })
  await shot(page, 'skin-plugin-mint')
})

await app.close()

// ── 第二段:重启,首帧 ──────────────────────────────────────────────────────────

const B = await launchApp({ profile })
await check('SK3', '重启:窗口底色 = bootBg;第一帧起没有 selena 底色,React 挂上时已是 mint', async () => {
  const winBg = await B.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getBackgroundColor()))
  const boot = await B.page.evaluate(() => window.api.boot)
  eq(boot.skinId, SKIN, 'boot.skinId')
  eq(boot.bg, BOOT_LIGHT, 'boot.bg(主进程解好的底色)')
  if (process.platform !== 'darwin') ok(winBg.some((c) => c.toLowerCase() === BOOT_LIGHT), `窗口 backgroundColor(${winBg.join(',')})`)
  // 冷启动的第一帧在 launchApp 返回前就画完了,抓不到;重载同一个 webContents 走的是同一条开机路径
  // (同一份 additionalArguments → 同一个 window.api.boot),在文档最早的时刻挂好逐帧采样。
  await B.app.context().addInitScript(() => {
    const frames = []
    window.__skinFrames = frames
    let mountedSkin = null
    const tick = () => {
      const root = document.getElementById('root')
      const mounted = !!root && root.childElementCount > 0
      if (mounted && mountedSkin === null) mountedSkin = document.documentElement.dataset.skin ?? ''
      frames.push({
        skin: document.documentElement.dataset.skin ?? '',
        bg: document.body ? getComputedStyle(document.body).backgroundColor : '',
        mounted
      })
      window.__skinMounted = mountedSkin
      if (frames.length < 120) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await B.page.reload()
  await until(() => B.page.evaluate(() => (window.__skinFrames?.length ?? 0) >= 120), { label: '采满 120 帧', timeout: 20_000 })
  const frames = await B.page.evaluate(() => window.__skinFrames)
  const mountedSkin = await B.page.evaluate(() => window.__skinMounted)
  eq(mountedSkin, SKIN, 'React 挂上那一帧的 data-skin')
  const selenaFrames = frames.filter((f) => f.bg === SELENA_LIGHT)
  eq(selenaFrames.length, 0, `画成 selena 底色的帧(前 5 帧 ${JSON.stringify(frames.slice(0, 5))})`)
  ok(frames.some((f) => f.bg === rgb(BOOT_LIGHT)), '采到了薄荷底色')
})

await check('SK4', '停用插件 → 回落 selena、<style> 清空、存档仍是 mint、设置页写明回落', async () => {
  const r = await B.page.evaluate((id) => window.api.plugins.setEnabled(id, false), ID)
  ok(r.ok !== false, `setEnabled false(${JSON.stringify(r)})`)
  await until(async () => (await domSkin(B.page)).skin === 'selena', { label: '回落 selena', timeout: 10_000 })
  const d = await domSkin(B.page)
  eq(d.css, 0, '<style> 清空')
  eq(d.bg, SELENA_LIGHT, 'body 底色回到 selena')
  eq(JSON.parse(readFileSync(join(profile, 'selena-state.json'), 'utf8')).skinId, SKIN, '存档里的 skinId 没被改写')
  await openSettings(B.page, '外观')
  const fb = B.page.locator('[data-skin-fallback]')
  await fb.waitFor({ timeout: 10_000 })
  const fbText = await fb.innerText()
  has(fbText, '薄荷', '回落说明里点名那套皮')
  has(fbText, '已停用', '回落说明写明原因(插件停用)')
  // 当前选中的那套已经在回落行里说了原因,「用不了」列表不再重复它(settings.tsx PluginSkinNotes)。
  eq(await B.page.locator(`[data-skin-unavailable="${SKIN}"]`).count(), 0, '不重复列一行「用不了」')
  eq(await skinBtn(B.page, '薄荷').count(), 0, '风格包里不再有「薄荷」按钮')
  await shot(B.page, 'skin-plugin-disabled')
})

await check('SK5', '重新启用 → 恢复 mint', async () => {
  await B.page.evaluate((id) => window.api.plugins.setEnabled(id, true), ID)
  await until(async () => (await domSkin(B.page)).skin === SKIN, { label: '恢复 mint', timeout: 10_000 })
  const d = await domSkin(B.page)
  eq(d.bg, rgb(BOOT_LIGHT), '底色恢复')
  ok(d.css > 100, 'CSS 重新注入')
})

await check('SK8', '图形槽位:换掉的齿轮和品牌标志画的是插件的图,没换的图标仍是矢量版', async () => {
  const P = B.page
  if ((await P.locator('.settings__navitem').count()) > 0) {
    await P.keyboard.press('Escape')
    await until(async () => (await P.locator('.settings__navitem').count()) === 0, { label: '关掉设置', timeout: 5_000 })
  }
  const info = await P.evaluate(() => {
    const vis = (el) => {
      const r = el.getBoundingClientRect()
      return r.width >= 8 && r.height >= 8 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth && el.checkVisibility()
    }
    const pick = (sel, k, not) => {
      const el = [...document.querySelectorAll(sel)].find((e) => vis(e) && (!not || !not(e)))
      if (!el) return null
      el.setAttribute('data-sk8', k)
      const cs = getComputedStyle(el)
      return {
        name: el.dataset.glyph ?? el.dataset.slot,
        mask: cs.maskImage.slice(0, 40),
        bg: cs.backgroundImage.slice(0, 40),
        kids: [...el.children].map((c) => getComputedStyle(c).display).filter((d) => d !== 'none').length
      }
    }
    return {
      gear: pick("svg[data-glyph='gear']", 'gear'),
      brand: pick("svg[data-slot='brand-mark']", 'brand'),
      ctrl: pick('svg[data-glyph]', 'ctrl', (e) => e.dataset.glyph === 'gear')
    }
  })
  ok(info.gear && info.brand && info.ctrl, `三个都在屏上(${JSON.stringify(info)})`)
  has(info.gear.mask, 'data:image/svg+xml', '齿轮:mask 是插件的图')
  eq(info.gear.kids, 0, '齿轮:原来的矢量子元素全藏了')
  has(info.brand.bg, 'data:image/svg+xml', '品牌标志:background 是插件的图')
  eq(info.brand.kids, 0, '品牌标志:原来的子元素全藏了')
  eq(info.ctrl.mask, 'none', `对照(${info.ctrl.name}):没有 mask`)
  ok(info.ctrl.kids > 0, `对照(${info.ctrl.name}):矢量子元素还在`)

  const grab = async () => {
    await P.mouse.move(0, 0)
    await P.waitForTimeout(300)
    const out = {}
    for (const k of ['gear', 'brand', 'ctrl']) out[k] = decodePng(await P.locator(`[data-sk8="${k}"]`).screenshot())
    return out
  }
  const diff = (a, b) => {
    if (a.width !== b.width || a.height !== b.height) return Infinity
    let n = 0
    for (let y = 0; y < a.height; y++)
      for (let x = 0; x < a.width; x++) {
        const p = a.px(x, y)
        const q = b.px(x, y)
        if (Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2])) > 3) n++
      }
    return n
  }
  const on = await grab()
  // 品牌标志画的是图里写死的薄荷底(#1f8a63):至少四分之一的像素是它
  const plate = (() => {
    const { width, height, px } = on.brand
    let n = 0
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const [r, g, b] = px(x, y)
        if (Math.abs(r - 0x1f) + Math.abs(g - 0x8a) + Math.abs(b - 0x63) < 24) n++
      }
    return n / (width * height)
  })()
  ok(plate > 0.25, `品牌标志里薄荷底占比 ${(plate * 100).toFixed(1)}%`)

  const full = await P.evaluate(() => document.querySelector('style[data-skin-css]').textContent)
  const cut = full.indexOf('── 图形槽位')
  ok(cut > 0, '皮 CSS 里找得到「图形槽位」那段')
  await P.evaluate((t) => (document.querySelector('style[data-skin-css]').textContent = t), full.slice(0, full.lastIndexOf('/*', cut)))
  const off = await grab()
  await P.evaluate((t) => (document.querySelector('style[data-skin-css]').textContent = t), full)

  const dGear = diff(on.gear, off.gear)
  const dBrand = diff(on.brand, off.brand)
  const dCtrl = diff(on.ctrl, off.ctrl)
  ok(dGear > 10, `齿轮:换图前后差 ${dGear} 像素`)
  ok(dBrand > 50, `品牌标志:换图前后差 ${dBrand} 像素`)
  eq(dCtrl, 0, `对照(${info.ctrl.name}):换图规则没碰到它`)
  await shot(P, 'skin-plugin-slots')
})

await check('SK5b', '开发目录里改了 CSS → 不用重启,皮重新注入', async () => {
  const accent = () => B.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim())
  eq(await accent(), '#1b7d59', '改之前的 --accent')
  const cssPath = join(DEV, 'skins/mint.css')
  // 只改浅色块里的 --accent(第一个出现的那条):底色不动,G4 不受牵连。
  writeFileSync(cssPath, readFileSync(cssPath, 'utf8').replace('--accent: #1b7d59;', '--accent: #123456;'))
  await until(async () => (await accent()) === '#123456', { label: '--accent 换成新值', timeout: 10_000 })
  eq((await domSkin(B.page)).skin, SKIN, '仍是 mint')
})

const errsB = B.pageErrors
await B.app.close()

// ── 第三段:加载闸反例 ────────────────────────────────────────────────────────

/** 每个反例包:从样例复制一份,改插件 id 和皮 id,再**只破一条**。 */
const work = mkdtempSync(join(tmpdir(), 'selena-skin-gates-'))
function variant(tag, breakIt) {
  const dir = join(work, tag)
  cpSync(DIR, dir, { recursive: true })
  const skinId = `mint${tag.replace(/[^a-z0-9]/g, '')}`
  let mf = JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8'))
  mf.id = `hello-skin-${tag}`
  mf.name = `反例 ${tag}`
  mf.skins[0].id = skinId
  mf.skins[0].name = `反例皮 ${tag}`
  const cssPath = join(dir, mf.skins[0].css)
  let css = readFileSync(cssPath, 'utf8').replaceAll(`data-skin='mint'`, `data-skin='${skinId}'`)
  ;({ css, mf } = breakIt({ css, mf, skinId }) ?? { css, mf })
  writeFileSync(join(dir, 'selena-plugin.json'), JSON.stringify(mf, null, 2))
  if (css === null) rmSync(cssPath)
  else writeFileSync(cssPath, css)
  return { dir, plugin: mf.id, skin: mf.skins[0].id, tag }
}
const CASES = [
  { gate: null, v: variant('ctrl', () => null) },
  { gate: 'G1', v: variant('g1', ({ css, mf }) => ({ css: css + `\n.brand__name { color: red }\n`, mf })) },
  { gate: 'G2', v: variant('g2', ({ css, mf }) => ({ css: css + `\n@keyframes glow { to { opacity: 1 } }\n`, mf })) },
  {
    gate: 'G3',
    v: variant('g3', ({ css, mf, skinId }) => ({ css: css + `\n:root[data-skin='${skinId}'] .x { background: url(https://example.invalid/a.png) }\n`, mf }))
  },
  { gate: 'G4', v: variant('g4', ({ css, mf }) => ((mf.skins[0].bootBg.light = '#ffffff'), { css, mf })) },
  // 只改深色媒体块里的一个非底色 token:G4 不受牵连,只有 G5 那条孪生约束破了。
  { gate: 'G5', v: variant('g5', ({ css, mf }) => ({ css: css.replace(/(@media[\s\S]*?--accent: )#4fc995/, '$1#000000'), mf })) },
  { gate: 'G6', v: variant('g6', ({ css, mf }) => ({ css: css + `\n/*${'x'.repeat(4 * 1024 * 1024)}*/\n`, mf })) },
  // G7 两种:CSS 文件不在、和另一个插件的皮重名(对照组 ctrl 先占了 id)。
  // 「和内置皮重名」这里造不出来:内置皮只剩 selena,而 id 写 selena 在清单校验那一步就整包拒了
  // (shared/skin-plugin.ts,单测 skin-plugin.test.ts 钉着),根本到不了目录。
  { gate: 'G7', v: variant('g7b', ({ mf }) => ({ css: null, mf })) },
  {
    gate: 'G7',
    v: variant('g7c', ({ css, mf }) => {
      mf.skins[0].id = 'mintctrl'
      return { css: css.replace(/data-skin='mintg7c'/g, `data-skin='mintctrl'`), mf }
    })
  }
]
// G5 的替换要真的替换到了(否则这条反例等于对照组,判据没有分辨力)。
ok(readFileSync(join(CASES[5].v.dir, 'skins/mint.css'), 'utf8').includes('--accent: #000000'), 'G5 反例确实改到了深色媒体块')

const C = await launchApp({
  seed: {
    ...defaultSeed(),
    // 对照组排第一个:G7c 要在它**之后**加载才是「后加载的那个不加载」。
    'plugins.json': pluginsOnly(
      CASES.map((c) => c.v.plugin),
      CASES.map((c) => c.v.dir)
    ),
    'selena-state.json': { version: 1, theme: 'light' }
  }
})
await check('SK6', '加载闸反例:每个包只报自己那一条,不进风格包;对照组能用', async () => {
  const list = await until(
    async () => {
      const s = await C.page.evaluate(() => window.api.skins.list())
      return s.entries.length >= CASES.length ? s : null
    },
    { label: 'skins.list 列全', timeout: 20_000 }
  )
  for (const { gate, v } of CASES) {
    const e = list.entries.find((x) => x.plugin.id === v.plugin)
    ok(e, `${v.tag}:目录里有这个插件的皮`)
    if (!e) continue
    ok(!e.unavailable, `${v.tag}:插件本身是启用的(${e.unavailable ?? ''})`)
    const gates = [...new Set(e.problems.map((p) => p.gate))]
    eq(JSON.stringify(gates), JSON.stringify(gate ? [gate] : []), `${v.tag} 报的闸(${e.problems.map((p) => p.message).join(' | ')})`)
  }
  await openSettings(C.page, '外观')
  await C.page.locator('[data-skin-unavailable]').first().waitFor({ timeout: 10_000 })
  const rows = await C.page.locator('[data-skin-unavailable]').count()
  eq(rows, CASES.length - 1, '设置页「用不了」的行数')
  eq(await skinBtn(C.page, '反例皮 ctrl').count(), 1, '对照组进了风格包')
  for (const { gate, v } of CASES) if (gate) eq(await skinBtn(C.page, `反例皮 ${v.tag}`).count(), 0, `${v.tag} 不进风格包`)
  await shot(C.page, 'skin-plugin-gates')
})

await check('SK7', '渲染层没有未捕获异常', async () => {
  const all = [...A.pageErrors, ...errsB, ...C.pageErrors]
  eq(all.length, 0, `pageErrors(${all.map((e) => e.message ?? e).join(' | ')})`)
})

await C.app.close()
rmSync(work, { recursive: true, force: true })
rmSync(dirname(DEV), { recursive: true, force: true })
report()
