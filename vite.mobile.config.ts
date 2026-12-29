// 手机端 bundle 的独立构建 —— **刻意不并进 electron.vite.config.ts 的 renderer**。
//
// 决定性理由:`build.target` **不能按入口区分**。electron-vite 把 renderer 钉在
// `chrome142`(按 Electron 版本推的),而这份要发给 iOS Safari。合成一个构建就只有两条路:
// 要么把没降级的 JS/CSS 发给 Safari(某个 iOS 版本上白屏,而且是静默的),
// 要么把**桌面包也永久降级**,为一个其实就是 Chromium 142 的运行时买单。
//
// 附带的好处同样重要:服务端的静态根**就是**手机能取到的全部文件。共享 chunk 的话,
// 服务手机就等于把 out/renderer 那 27MB(含 11.8MB 的 monaco/xterm chunk)一起暴露在端口上。

import { defineConfig } from 'vite'
import { resolve } from 'path'

export default defineConfig({
  root: 'src/mobile',
  // 相对基址:这样同一份产物挂在 `/` 还是 `/m/` 都不用重新构建。
  base: './',
  resolve: { alias: { '@shared': resolve('src/shared') } },
  build: {
    outDir: resolve('out/mobile'),
    emptyOutDir: true,
    // iOS 16 是还在用的最老的一档;它已经有 :has()、容器查询、dvh/svh、overscroll-behavior
    // —— 这份设计依赖的全在里面。⚠️ 桌面那份是 chrome142,两者不能共用一个构建。
    target: ['safari16', 'es2022'],
    cssTarget: 'safari16',
    // 桌面那边是 0(1046KB 的图标被内联进主包);手机这边相反:隔着蜂窝网络,
    // 30 个 300 字节的图标各来一次往返,比多 9KB base64 贵得多。
    assetsInlineLimit: 4096,
    modulePreload: { polyfill: false },
    minify: 'esbuild',
    sourcemap: false,
    rollupOptions: {
      output: {
        // **纯第三方的按需 chunk 单独放一个目录。** 这不是整理癖,是为了让体积那道闸分得开
        // 两件事(见 mobile/src/boundary.test.ts):
        //   · 我们自己的按需 chunk —— 上限该卡得很死(200kB),红了就是代码在乱长;
        //   · 一整个第三方库按需拉进来(mermaid 那 30 个 chunk,核心一个就 683kB)——
        //     判据不可能是"小",只能是"不进冷启动";那一条由 index.html 那节守着。
        // 混在一个目录里的话,唯一的写法是"把上限抬到 700kB",而那等于把这道闸拆了:
        // 哪天有人把 monaco 按需拉进手机端,它一声不响就过去了。
        //
        // ⚠️ 判据是**这个 chunk 里的模块全在 node_modules 下**。`chunkFileNames` 只管
        //    非入口 chunk(入口走 `entryFileNames`),所以这儿看到的恰好就是按需加载的那些。
        //
        // `\0` 开头的是 rollup 的**虚拟模块**,不是磁盘上的文件,自然没有 node_modules 这一段
        // —— 典型是 @rollup/plugin-commonjs 给 CJS 包塞的那几个 helper(`\0commonjsHelpers.js`、
        // `\0…?commonjs-module`)。不放过它们的话,任何一个 CJS 第三方库都会被判成"我们自己的
        // 代码":elkjs(它就是 CJS)进来那天,2.1MB 的 chunk 落在 assets/ 下,直接把 200kB
        // 那道闸撞红,而它其实一行自家代码都没有。
        chunkFileNames: (chunk) => {
          const real = chunk.moduleIds.filter((id) => !id.startsWith('\0'))
          return real.length && real.every((id) => id.includes('node_modules'))
            ? 'assets/vendor/[name]-[hash].js'
            : 'assets/[name]-[hash].js'
        }
      }
    }
  }
})
