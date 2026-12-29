// 临时探针:外部化那句 `import('mermaid')` 之后,产物里到底写的是什么路径。
// 用一个 1 行的假入口代替整个 renderer(后者 30s,这儿 0.3s),只看 rollup 怎么改写 specifier。
import { build } from 'vite'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = resolve(ROOT, '.selena-out/_extern-probe')
mkdirSync(join(TMP, 'src/deep/deeper'), { recursive: true })
// 刻意放深一层,看 rollup 会不会拿**源码位置**去算相对路径(那样就是错的,产物是扁平的 assets/)
writeFileSync(join(TMP, 'src/deep/deeper/lazy.js'), `export const go = () => import('mermaid').then((m) => m.default)\n`)
writeFileSync(join(TMP, 'src/main.js'), `export const boot = () => import('./deep/deeper/lazy.js')\n`)

const variants = {
  "external:'relative'": { id: '../vendor/mermaid.js', external: 'relative' },
  'external:true + 相对': { id: '../vendor/mermaid.js', external: true },
  'external:true + 绝对伪路径': { id: '/vendor/mermaid.js', external: true }
}

for (const [label, ret] of Object.entries(variants)) {
  const out = join(TMP, 'out', label.replace(/\W+/g, '_'))
  try {
    await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        outDir: out,
        emptyOutDir: true,
        minify: false,
        lib: { entry: join(TMP, 'src/main.js'), formats: ['es'], fileName: 'main' }
      },
      plugins: [
        {
          name: 'extern',
          enforce: 'pre',
          resolveId: (s) => (s === 'mermaid' ? ret : null)
        }
      ]
    })
    const hits = []
    for (const f of readdirSync(out)) {
      const code = readFileSync(join(out, f), 'utf8')
      for (const m of code.matchAll(/import\(\s*(["'])([^"']*)\1\s*\)/g)) hits.push(`${f}: ${m[2]}`)
    }
    console.log(`\n── ${label} ──`)
    for (const h of hits) console.log('   ' + h)
  } catch (e) {
    console.log(`\n── ${label} ── ✗ ${String(e.message).split('\n')[0]}`)
  }
}
