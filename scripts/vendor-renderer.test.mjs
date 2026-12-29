// `scripts/vendor-renderer.mjs` —— mermaid / monaco 预构建那道闸。
//
// 这里测的三件事,坏掉之后**都不会有任何断言变红**,所以必须在这一层钉死:
//
//  ① `inputSignature` 漏判 → 换了 mermaid 版本、或者改了 `src/renderer/src/monaco.ts`,
//     却继续用旧 vendor。表现:图照常画得出来、编辑器照常打得开,只是跑的是上一版。
//     没有报错,没有视觉异常(除非正好撞上行为变更)。
//  ② `syncInto` 漏拷/漏删 → `out/renderer/vendor/` 里留着上一版的 chunk。更坏的是漏删:
//     文件名带哈希,旧 chunk 不会被覆盖,只会**越攒越多**,而且其中某一份可能仍被引用。
//  ③ 跨文件的**字面量约定**被单方面改掉 → 运行期 404,图是白的 / 编辑器没样式。
//     `electron.vite.config.ts` 写死 `'../vendor/mermaid.js'` 和那条 `<link>` 的 href,
//     `vite.vendor.config.ts` 写死产物目录和 CSS 文件名,几边谁改了都不会惊动对方 ——
//     所以在这儿对账。
//
// 用临时目录造数据,不碰真的 .selena-out —— 这个工作区可能同时有别的进程在用。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  CACHE_DIR,
  DEST_DIR,
  EXPECTED_CSS,
  INPUTS,
  REQUIRED_ENTRIES,
  inputSignature,
  syncInto
} from './vendor-renderer.mjs'
import { filesIn } from './out-signature.mjs'

const made = []
function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'vendor-renderer-'))
  made.push(dir)
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, text)
  }
  return dir
}

afterEach(() => {
  while (made.length) rmSync(made.pop(), { recursive: true, force: true })
})

describe('inputSignature —— 决定要不要重打 vendor 的那半判据', () => {
  const FIXTURE_INPUTS = ['package-lock.json', 'src/renderer/vendor/mermaid.ts', 'vite.vendor.config.ts']
  const FILES = {
    'package-lock.json': '{"packages":{"node_modules/mermaid":{"version":"11.4.0"}}}',
    'src/renderer/vendor/mermaid.ts': "export { default } from 'mermaid'\n",
    'vite.vendor.config.ts': 'export default {}\n'
  }

  it('同样的输入 = 同样的指纹', () => {
    expect(inputSignature(fixture(FILES), FIXTURE_INPUTS)).toBe(inputSignature(fixture(FILES), FIXTURE_INPUTS))
  })

  // 逐个改,每一个都得认出来 —— 少认一个就是一条静默漏判的路。package-lock 那条尤其要紧:
  // 它是**唯一**能反映"mermaid 换版本了"的输入。
  for (const rel of FIXTURE_INPUTS) {
    it(`改 ${rel} 一个字节,指纹就变`, () => {
      const a = inputSignature(fixture(FILES), FIXTURE_INPUTS)
      const b = inputSignature(fixture({ ...FILES, [rel]: FILES[rel] + ' ' }), FIXTURE_INPUTS)
      expect(b).not.toBe(a)
    })
  }

  it('★★ 只改 mtime 不改内容,指纹不动 —— npm ci / rsync 都会重置时间,混进去就是每趟重打', () => {
    const dir = fixture(FILES)
    const before = inputSignature(dir, FIXTURE_INPUTS)
    const old = new Date(Date.now() - 365 * 24 * 3600 * 1000)
    for (const rel of FIXTURE_INPUTS) utimesSync(join(dir, rel), old, old)
    expect(inputSignature(dir, FIXTURE_INPUTS)).toBe(before)
  })

  // 输入文件被删掉(改名、挪位置)时要照常给出一个值,不能 ENOENT 炸掉整个 build ——
  // 炸掉的话现象是 `npm run build` 红在一个跟源码无关的地方,而人在改的是别的东西。
  it('输入文件缺了也要能算出指纹,而且和"文件还在"不一样', () => {
    const { 'src/renderer/vendor/mermaid.ts': _gone, ...withoutIt } = FILES
    const absent = fixture(withoutIt)
    expect(() => inputSignature(absent, FIXTURE_INPUTS)).not.toThrow()
    expect(inputSignature(absent, FIXTURE_INPUTS)).not.toBe(inputSignature(fixture(FILES), FIXTURE_INPUTS))
  })
})

// ── 输入清单本身 ──────────────────────────────────────────────────────────────
// 上面那组测的是"给定清单,指纹算得对不对";这一组测的是**清单本身全不全**。
// 后者才是真正会出事的地方:少一项不会让任何东西变红,只会让那一项的改动被静默吃掉。
describe('INPUTS —— 清单少一项 = 一条静默漏判的路', () => {
  it('★★ 必须含 package-lock.json —— 它是唯一能反映"mermaid 换版本了"的输入', () => {
    expect(INPUTS).toContain('package-lock.json')
  })

  it('★★ 必须含本脚本自己 —— 改了判据逻辑却不重打,新逻辑永远验证不到', () => {
    expect(INPUTS).toContain('scripts/vendor-renderer.mjs')
  })

  it('★★ 每个入口的源文件都要在清单里', () => {
    for (const name of REQUIRED_ENTRIES) {
      expect(INPUTS).toContain(`src/renderer/vendor/${name.replace(/\.js$/, '.ts')}`)
    }
  })

  it('必须含 vite.vendor.config.ts —— 改 target / minify 会改出不一样的产物', () => {
    expect(INPUTS).toContain('vite.vendor.config.ts')
  })

  // monaco 那档独有的一条:它的入口不是第三方包,而是**我们自己的 barrel**
  // (`src/renderer/src/monaco.ts`,理由见 src/renderer/vendor/monaco.ts 的文件头)。
  // 其它输入都靠 package-lock.json 兜住,只有它不在任何 lock 文件里 —— 漏了它,
  // 改语言高亮 / 改键位之后产物根本不重打,而**所有测试都绿**:单测 vi.mock 掉了 monaco,
  // e2e 跑的是没更新的产物,看起来一切正常,只是改动没生效。
  it('★★ 必须含 src/renderer/src/monaco.ts —— 它不在任何 lock 文件里,没人替它兜底', () => {
    expect(INPUTS).toContain('src/renderer/src/monaco.ts')
  })

  it('清单里的文件现在都真的在仓库里(拼错了就等于把那一项从判据里删了)', () => {
    for (const rel of INPUTS) {
      expect(existsSync(new URL(`../${rel}`, import.meta.url)), `${rel} 不存在`).toBe(true)
    }
  })
})

describe('syncInto —— 把缓存镜像进 out/renderer/vendor', () => {
  const SRC = { 'mermaid.js': 'export default 1\n', 'chunk-aaa.js': 'x'.repeat(100) }

  it('目标不存在时整份拷过去', () => {
    const src = fixture(SRC)
    const dest = join(fixture({}), 'vendor')
    const r = syncInto(src, dest)
    expect(r).toMatchObject({ copied: 2, removed: 0, kept: 0 })
    expect(filesIn(dest)).toEqual(['chunk-aaa.js', 'mermaid.js'])
  })

  it('内容一模一样就一个字节都不动(copied=0)—— 否则每趟 build 白拷 12MB', () => {
    const src = fixture(SRC)
    const dest = fixture(SRC)
    expect(syncInto(src, dest)).toMatchObject({ copied: 0, removed: 0, kept: 2 })
  })

  it('★★ 目标里多出来的文件要删掉 —— 文件名带哈希,不删就只会越攒越多', () => {
    const src = fixture(SRC)
    const dest = fixture({ ...SRC, 'chunk-OLD.js': 'y'.repeat(100) })
    const r = syncInto(src, dest)
    expect(r.removed).toBe(1)
    expect(filesIn(dest)).not.toContain('chunk-OLD.js')
  })

  it('★★ 大小相同、内容不同、而且目标更新 —— 照样要覆盖(按 mtime 判就会漏掉这一种)', () => {
    const src = fixture({ 'a.js': 'AAAA' })
    const dest = fixture({ 'a.js': 'BBBB' })
    // 把目标的时间拨到未来:任何"目标比源新就跳过"的实现都会在这里漏拷。
    const future = new Date(Date.now() + 3600 * 1000)
    utimesSync(join(dest, 'a.js'), future, future)
    expect(statSync(join(dest, 'a.js')).size).toBe(statSync(join(src, 'a.js')).size)

    const r = syncInto(src, dest)
    expect(r.copied).toBe(1)
    expect(readFileSync(join(dest, 'a.js'), 'utf8')).toBe('AAAA')
  })

  it('子目录也要跟着建(vendor 目前是扁平的,但别指望它一直是)', () => {
    const src = fixture({ 'a.js': '1', 'sub/b.js': '2' })
    const dest = join(fixture({}), 'vendor')
    syncInto(src, dest)
    expect(filesIn(dest)).toEqual(['a.js', 'sub/b.js'])
  })
})

describe('跨文件的字面量约定 —— 改一边不改另一边,构建全绿,运行期 404', () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

  it('vite.vendor.config.ts 的 outDir 就是 CACHE_DIR', () => {
    expect(read('vite.vendor.config.ts')).toContain(`'${CACHE_DIR}'`)
  })

  it('DEST_DIR 落在 out/renderer 下,且最后一段是 vendor', () => {
    // `electron.vite.config.ts` 里那条 `../vendor/…` 是从 `out/renderer/assets/` 往上一层算的,
    // 所以 DEST_DIR 必须正好是 out/renderer/vendor。
    expect(DEST_DIR).toBe('out/renderer/vendor')
  })

  it('★★ 每个入口在 electron.vite.config.ts 里都有对应的 ../vendor/<名字>', () => {
    const cfg = read('electron.vite.config.ts')
    for (const name of REQUIRED_ENTRIES) expect(cfg).toContain(`'../vendor/${name}'`)
  })

  it('★★ vite.vendor.config.ts 的 lib.entry 名字拼出来正好是那几个入口', () => {
    const cfg = read('vite.vendor.config.ts')
    // entry 名 `foo` + `fileName: () => \`${entryName}.js\`` ⇒ 产物是 `foo.js`
    for (const name of REQUIRED_ENTRIES) {
      const stem = name.replace(/\.js$/, '')
      expect(cfg).toMatch(new RegExp(`['"]?${stem}['"]?\\s*:\\s*resolve\\(`))
    }
  })

  // 反方向也要钉。上面那条管"REQUIRED_ENTRIES 里的都得有 entry",这条管"entry 里的都得进
  // REQUIRED_ENTRIES" —— 少了它,给 vendor 加一个入口却忘了加断言,那个入口哪天打不出来
  // 构建照样全绿,等运行期 404。
  it('★★ lib.entry 里出现的每个名字都在 REQUIRED_ENTRIES 里', () => {
    const cfg = read('vite.vendor.config.ts')
    const block = /lib:\s*\{\s*entry:\s*\{([^}]*)\}/.exec(cfg)
    expect(block, 'vite.vendor.config.ts 里找不到 lib.entry 那个对象字面量').toBeTruthy()
    const names = [...block[1].matchAll(/^\s*'?([\w-]+)'?\s*:\s*resolve\(/gm)].map((m) => m[1])
    expect(names.length, 'lib.entry 里一个名字都没解析出来 —— 正则该跟着排版改了').toBeGreaterThan(0)
    for (const n of names) expect(REQUIRED_ENTRIES, `lib.entry 有 ${n} 但 REQUIRED_ENTRIES 没有`).toContain(`${n}.js`)
  })

  // ── CSS 那条链:三个文件、三处字面量,断一处就是"编辑器一点样式都没有" ──────────
  //
  // vite.vendor.config.ts(不带 hash 地吐出来)→ vendor-renderer.mjs(断言它在)
  //   → electron.vite.config.ts(往 index.html 写 <link>)
  //
  // 这条链特别值得钉,因为它的坏法在**每一层都是绿的**:vendor 照常打出 CSS,
  // renderer 照常构建,e2e 里编辑器照常能打开能打字 —— 只是长得不对。
  it('★★ EXPECTED_CSS 的每一个,在 electron.vite.config.ts 里都有对应的 <link>', () => {
    const cfg = read('electron.vite.config.ts')
    for (const css of EXPECTED_CSS) expect(cfg).toContain(`./vendor/${css}`)
  })

  it('★★ vite.vendor.config.ts 的 assetFileNames 对 .css 不能带 hash —— 带了那条 <link> 就永远指错', () => {
    const cfg = read('vite.vendor.config.ts')
    // 认的是那个三元:`.endsWith('.css') ? '[name].css' : …`
    expect(cfg).toMatch(/endsWith\(['"]\.css['"]\)\s*\?\s*['"]\[name\]\.css['"]/)
  })

  // 外部化 monaco 走的是**绝对路径匹配**(三个 importer 写的都是 `'../monaco'`,但在不同目录
  // 下),所以 electron.vite.config.ts 里有一条 `resolve('…/monaco.ts')`。这个路径拼错 /
  // 文件挪窝的症状是:resolveId 永远不命中 → monaco 被原样打回 renderer 里 →
  // **功能全对,只是构建慢回去了**,没有任何测试会红。
  it('★★ electron.vite.config.ts 里被外部化的那个 barrel 路径,文件真的在', () => {
    const cfg = read('electron.vite.config.ts')
    const m = /\[resolve\(['"]([^'"]+)['"]\)\]:\s*['"]\.\.\/vendor\//.exec(cfg)
    expect(m, 'electron.vite.config.ts 里找不到 `[resolve(\'…\')]: \'../vendor/…\'` 这条').toBeTruthy()
    expect(existsSync(new URL(`../${m[1]}`, import.meta.url)), `${m[1]} 不存在`).toBe(true)
    expect(INPUTS).toContain(m[1])
  })

  // monaco 内建那个**永远执行不到**的 worker 回落(见 vite.vendor.config.ts 的
  // `dropMonacoFallbackWorkers`)。摘它的插件要是没了 / 被注释掉,2.1MB 会原样回到产物里,
  // 而构建、单测、e2e 探针**全绿** —— 唯一的症状是包大了。所以在这儿钉插件还在,
  // 在 `assertShape` 里钉产物真的干净,两头各一道。
  it('★★ vite.vendor.config.ts 里摘 monaco 内建 worker 的插件还在,且接进了 plugins', () => {
    const cfg = read('vite.vendor.config.ts')
    expect(cfg, '没找到 dropMonacoFallbackWorkers() 这个插件').toContain(
      'function dropMonacoFallbackWorkers()'
    )
    expect(cfg, '插件定义了但没接进 plugins —— 那它等于不存在').toMatch(
      /plugins:\s*\[[^\]]*dropMonacoFallbackWorkers\(\)/
    )
  })

  // 上面那条只认得出"插件在不在",认不出"它还匹不匹配得上"。monaco 升级改了
  // `workerManager.js` 第 40 行的写法,正则就失配 —— 插件自己会抛,但那要等到下一次**冷打**
  // vendor,而 vendor 几个月才冷打一次。这条当场对着 node_modules 里的真源码核。
  it('★★ 那条正则现在还匹配得上 node_modules 里 monaco 的真源码', () => {
    const cfg = read('vite.vendor.config.ts')
    const m = /const FALLBACK_WORKER =\s*\n?\s*(\/.+\/)\s*\n/.exec(cfg)
    expect(m, 'vite.vendor.config.ts 里找不到 FALLBACK_WORKER 那条正则').toBeTruthy()
    const re = new RegExp(m[1].slice(1, -1))
    const src = new URL(
      '../node_modules/monaco-editor/esm/vs/languages/features/css/workerManager.js',
      import.meta.url
    )
    expect(existsSync(src), 'monaco 的 css/workerManager.js 不在了 —— 路径变了?').toBe(true)
    expect(
      re.test(readFileSync(src, 'utf8')),
      'FALLBACK_WORKER 不再匹配 monaco 的源码 —— 对着新写法改正则,否则那 2.1MB 死 worker 会回来'
    ).toBe(true)
  })
})
