#!/usr/bin/env node
// selena-skin —— 外观插件(皮肤)的作者工具。方案 设计文档 §7,说明见 PLUGINS.md「外观插件」。
//
//   npm run skin -- check <插件目录> [--strict]
//       加载闸 G1–G7(和 Selena 加载时跑的是同一份代码,输出格式和设置页「用不了」那一行一样),
//       外加闸不拦、但会让皮「安静地不对」的几样:对比度静态普查、秘书抽屉就绪度、类名在核心里还在不在、
//       槽位名打没打错、泄漏审计(只算这一份)。
//       退出码:闸不过 = 1;--strict 时有警告也是 1(给 CI 用)。
//   npm run skin -- build <插件目录>
//       src/<皮 id>.css + src/glyphs/ → 清单 skins[].css 写的产物(同 scripts/skin-build.mjs)。
//   npm run skin -- dev <插件目录>
//       盯着 src/ 和清单,一改就重建产物。Selena 里用「添加本地开发目录」装上同一个目录:产物一变,
//       Selena 只重新注入这套皮的 CSS、不重启插件宿主,约 1 秒内看到效果。
//
// 为什么不是 `npx selena-skin`(方案里最初这么写):这个仓库不发 npm 包,npx 在本地找不到同名命令时会去
// npm 公共仓库下载一个叫 selena-skin 的包来跑 —— 那是别人能抢注的名字。所以走 npm run,只跑仓库里这一份。
//
// 不需要先 build 整个应用:加载闸是 TypeScript(src/main/skins/gate.ts),skin-core.mjs 用 esbuild 现场打一份。

import { existsSync, readFileSync, statSync, watch } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { buildSkinPlugin, isSkinOnly, skinCssOf, skinPluginFresh } from './skin-build.mjs'
import { loadCore, ROOT } from './skin-core.mjs'
import { blankUrls, butlerColorTokens, butlerReadiness, classCoverage, coreNameIndex, leakOfSkin, scanContrast, unknownSlotNames } from './skin-lint.mjs'

const C = process.stdout.isTTY ? { dim: '\x1b[2m', red: '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[32m', bold: '\x1b[1m', off: '\x1b[0m' } : { dim: '', red: '', yellow: '', green: '', bold: '', off: '' }

function readManifest(dir) {
  const f = join(dir, 'selena-plugin.json')
  if (!existsSync(f)) throw new Error(`${dir} 下没有 selena-plugin.json`)
  return JSON.parse(readFileSync(f, 'utf8'))
}

/** 一套皮要检查的 CSS:有 src/<id>.css 就按源码现拼(= build 之后会是什么),否则读清单写的那个文件。 */
function skinSource(dir, decl) {
  if (existsSync(join(dir, 'src', `${decl.id}.css`))) return { css: skinCssOf(dir, decl.id), file: `src/${decl.id}.css`, fromSrc: true }
  const abs = resolve(dir, decl.css)
  if (!existsSync(abs)) return { css: null, file: decl.css, fromSrc: false }
  return { css: readFileSync(abs, 'utf8'), file: decl.css, fromSrc: false }
}

async function check(dir, { strict }) {
  const core = await loadCore()
  const raw = readManifest(dir)
  let gateFails = 0
  let warns = 0
  const bad = (s) => (gateFails++, console.log(`  ${C.red}✗${C.off} ${s}`))
  const warn = (s) => (warns++, console.log(`  ${C.yellow}⚠${C.off} ${s}`))
  const good = (s) => console.log(`  ${C.green}✓${C.off} ${s}`)
  const info = (s) => console.log(`  ${C.dim}· ${s}${C.off}`)

  console.log(`\n${C.bold}${raw.name ?? raw.id ?? dir}${C.off} ${C.dim}(${relative(process.cwd(), dir) || '.'})${C.off}\n`)
  console.log('清单')
  const m = core.validateManifest(raw)
  if (!m.ok) {
    for (const e of m.errors) bad(e)
    // 下限写高了也会走到这里:光说「需要更新 Selena」作者不知道是自己写错了。
    if (m.needsUpdate) bad(`${m.needsUpdate}。没有更新的 Selena 的话,是 engines.selena 写高了`)
    console.log(`\n${C.red}清单无效,Selena 不会加载这个插件。${C.off}\n`)
    return 1
  }
  const manifest = m.manifest
  if (!manifest.skins?.length) {
    bad('清单里没有 skins 段 —— 这不是外观插件')
    return 1
  }
  if (!isSkinOnly(manifest)) info('清单里有 main:这是带代码的插件,这里只查它的皮')
  good(`有效(${manifest.skins.length} 套皮)`)
  const range = manifest.engines?.selena
  if (!core.satisfiesRange(core.PLUGIN_API_VERSION, range)) bad(`engines.selena 是 "${range}",这份 Selena 的插件 API 是 ${core.PLUGIN_API_VERSION} —— 够不到它写的最低版本,皮不加载`)
  else good(`engines.selena "${range}" 够得到(这份 Selena 的插件 API 是 ${core.PLUGIN_API_VERSION})`)

  const base = readFileSync(join(ROOT, 'src/renderer/src/styles.css'), 'utf8')
  const baseBg = core.BUILTIN_SKINS[0].bootBg
  const builtinIds = new Set(core.BUILTIN_SKINS.map((s) => s.id))
  const index = coreNameIndex(ROOT)

  for (const decl of manifest.skins) {
    const src = skinSource(dir, decl)
    console.log(`\n皮「${decl.name}」(${decl.id})  ${C.dim}${src.file}${C.off}`)
    if (src.css == null) {
      bad(`G7:CSS 文件不存在:${decl.css}`)
      continue
    }
    if (src.fromSrc && isSkinOnly(manifest) && !skinPluginFresh(dir)) info(`${decl.css} 比源码旧 —— 下面按源码算;装之前跑 npm run skin -- build`)

    // ── 加载闸 ──
    const problems = core.checkSkinCss({ decl, css: src.css, bytes: Buffer.byteLength(src.css), baseBg })
    if (builtinIds.has(decl.id)) problems.unshift({ gate: 'G7', message: `皮的 id "${decl.id}" 和内置皮重名` })
    for (const p of problems) bad(`${p.gate}${p.line ? ` 第 ${p.line} 行` : ''}:${p.message}`)
    if (!problems.length) good(`加载闸 G1–G7 全过(${(Buffer.byteLength(src.css) / 1024).toFixed(0)}KB)`)
    else console.log(`    ${C.dim}(和设置页「用不了」那一行同一种写法;行号对的是 ${src.file})${C.off}`)

    const css = blankUrls(src.css)

    // ── 对比度(静态)──
    // 只把这套皮带来的记成警告。核心自己(Selena 在同一态)这个选择器就不达标的,是核心的债:
    // 皮没让它更低就不提;更低了只记一行信息,带上 Selena 自己的读数,作者自己判要不要管。
    let contrastBad = 0
    for (const mode of decl.modes) {
      const mine = scanContrast({ baseCss: base, skinCss: css, skinId: decl.id, mode })
      const theirs = new Map(scanContrast({ baseCss: base, skinCss: '', skinId: 'selena', mode }).findings.map((f) => [f.sel, f.r]))
      for (const f of mine.findings) {
        const line = `对比度(${mode === 'dark' ? '深' : '浅'}) ${f.r.toFixed(2)}:1,需 ${f.need}  ${f.fg} on ${f.bg}  ${C.dim}${f.sel}${C.off}`
        if (theirs.has(f.sel)) {
          if (f.r < theirs.get(f.sel) - 0.011) info(`${line}  (Selena 这里本来就只有 ${theirs.get(f.sel).toFixed(2)})`)
          continue
        }
        contrastBad++
        warn(line)
      }
    }
    if (!contrastBad) good(`对比度静态普查:${decl.modes.map((x) => (x === 'dark' ? '深' : '浅')).join('、')}档没有新增不达标的自洽对`)
    info('只算「同一条规则里既写了 color 又写了 background」的;底色靠祖先的那一大类要在应用里看')

    // ── 秘书抽屉就绪度 ──
    // 一处都没碰 = 抽屉整套沿用 Selena 的配色,这是一种完整的选择(样例皮就是这样),记信息;
    // 碰了一部分才是警告:改过的和没改的混在一个抽屉里,那才看着不对。
    const r = butlerReadiness({ baseCss: base, skinCss: css })
    const nTokens = butlerColorTokens(base).length
    const untouched = r.butlerMissing.length === nTokens && r.localMissing.length === 3 && r.taskcheckMissing.length === 3
    const list = (xs) => `${xs.slice(0, 12).join(' ')}${xs.length > 12 ? ` …(另 ${xs.length - 12} 个)` : ''}`
    if (untouched) info('助理抽屉没有改:整套沿用 Selena 的抽屉配色。要改就改全 —— 清单见 PLUGINS.md「助理抽屉」')
    else {
      if (r.butlerMissing.length) warn(`助理抽屉:${r.butlerMissing.length}/${nTokens} 个颜色 token 没重新赋值,那几处照用 Selena 的抽屉配色:${list(r.butlerMissing)}`)
      if (r.localMissing.length) warn(`助理抽屉:.butler-drawer 里没有局部重定义 ${r.localMissing.join(' ')}(卡片底色会继承默认值)`)
      if (r.taskcheckMissing.length) warn(`助理抽屉:.taskcheck 没给 ${r.taskcheckMissing.join(' ')}(待办勾选框的圈线 / 高亮 / 完成勾会用 Selena 的色号)`)
      if (!r.butlerMissing.length && !r.localMissing.length && !r.taskcheckMissing.length) good('助理抽屉就绪:颜色 token、三个局部重定义、勾选框三个色号都给了')
    }

    // ── 类名 / 槽位名 ──
    const cov = classCoverage(css, index)
    if (cov.missing.length) warn(`${cov.missing.length} 个类名在核心里找不到(核心改了名,或者拼错了 —— 这些规则不会命中任何东西):${cov.missing.slice(0, 12).join(' ')}${cov.missing.length > 12 ? ' …' : ''}`)
    else if (cov.classes.length) good(`用到的 ${cov.classes.length} 个类名核心里都还在`)
    if (cov.classes.length) info(`类名不在稳定面里:核心改名不另行通知,升级 Selena 后再跑一次这个检查(稳定面见 PLUGINS.md)`)
    const slots = unknownSlotNames(css, { glyphs: core.GLYPH_NAMES, slots: core.SLOT_NAMES })
    if (slots.length) warn(`名字表里没有:${slots.join(' ')}(换图规则命中不了任何东西)`)

    // ── 泄漏审计(只算这一份)──
    const leaks = leakOfSkin(css).filter((x) => x.count > 0 && x.key !== 'radiuspct')
    if (leaks.length) {
      info('使用处写死的字面值(不算错 —— 只是这些值不跟明暗两态 / 抽屉局部 token 走,改它们只能改这份 CSS):')
      for (const l of leaks) info(`  ${l.title} ${l.count} 条  ${C.dim}→ 能走 ${l.axis};最集中 ${l.top.map(([s, n]) => `${s} (${n})`).join('  ')}${C.off}`)
    }
  }

  console.log('')
  if (gateFails) console.log(`${C.red}${gateFails} 条没过 —— Selena 不会加载这套皮(设置页会列在「用不了」里)${C.off}`)
  else console.log(`${C.green}能加载${C.off}${warns ? `,${C.yellow}${warns} 条警告${C.off}(不拦加载,但看着会不对)` : ',没有警告'}`)
  console.log('')
  return gateFails || (strict && warns) ? 1 : 0
}

function doBuild(dir) {
  const outs = buildSkinPlugin(dir)
  for (const o of outs) console.log(`${C.green}✓${C.off} ${relative(dir, o)}(${(statSync(o).size / 1024).toFixed(0)}KB)`)
}

async function dev(dir) {
  const manifest = readManifest(dir)
  if (!existsSync(join(dir, 'src'))) {
    console.log('这个插件没有 src/(CSS 直接写在清单指的文件里),不需要构建:Selena 那边盯着整个目录,改了就重新注入。')
    return
  }
  if (!isSkinOnly(manifest)) throw new Error('dev 只管外观插件(清单里没有 main、有 skins)')
  const rebuild = async () => {
    try {
      doBuild(dir)
      const core = await loadCore()
      const m = readManifest(dir)
      const baseBg = core.BUILTIN_SKINS[0].bootBg
      for (const decl of m.skins) {
        const css = readFileSync(resolve(dir, decl.css), 'utf8')
        const ps = core.checkSkinCss({ decl, css, bytes: Buffer.byteLength(css), baseBg })
        for (const p of ps) console.log(`  ${C.red}✗${C.off} ${p.gate}${p.line ? ` 第 ${p.line} 行` : ''}:${p.message}`)
        if (ps.length) console.log(`  ${C.dim}(没过闸,Selena 会回落 Selena 皮)${C.off}`)
      }
    } catch (e) {
      console.log(`${C.red}✗${C.off} ${e.message}`)
    }
  }
  await rebuild()
  console.log(`${C.dim}盯着 src/ 和 selena-plugin.json(Ctrl-C 退出)。Selena 里用「添加本地开发目录」装上 ${dir}${C.off}`)
  let t = null
  const kick = () => {
    clearTimeout(t)
    t = setTimeout(rebuild, 150)
  }
  watch(join(dir, 'src'), { recursive: true }, kick)
  watch(join(dir, 'selena-plugin.json'), kick)
}

const [cmd, target, ...rest] = process.argv.slice(2)
const USAGE = '用法:npm run skin -- check|build|dev <插件目录> [--strict]'
if (!cmd || !target || !['check', 'build', 'dev'].includes(cmd)) {
  console.error(USAGE)
  process.exit(2)
}
const dir = resolve(target)
try {
  if (cmd === 'check') process.exitCode = await check(dir, { strict: rest.includes('--strict') })
  else if (cmd === 'build') doBuild(dir)
  else await dev(dir)
} catch (e) {
  console.error(`${C.red}✗${C.off} ${e.message}`)
  process.exitCode = 1
}
