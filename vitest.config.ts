import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

// Unit tests for the main-process pure logic (permission redlines, SDK→event
// translation, coercion). Node environment — no DOM. esbuild strips the `import type`
// SDK imports at transform time, so no runtime SDK load; the one value import that
// reaches Electron (./mcp) is stubbed per-test with vi.mock.
export default defineConfig({
  // `ios/web` 用 `@shared/*`(vite.ios.config.ts / tsconfig.ios.json 里配的)。这里也得认,否则
  // 那边的测试连模块都解析不出来。
  resolve: {
    alias: { '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)) }
  },
  test: {
    environment: 'node',
    // 环境地基 —— 见 vitest.setup.ts 顶注。一句话:抹掉 `CLAUDE_CONFIG_DIR`,否则从 Selena
    // 主进程派生出来的那条通道里跑单测,会绕过 homedir 桩落到**真实**的会话历史上。
    setupFiles: ['./vitest.setup.ts'],
    // .tsx 也收进来:ErrorBoundary 必须**真渲染**才验得到(挂错层级/fallback 自己再抛/retry
    // 复用坏实例,这几种坏法静态都看不出来)。那一份用文件级 `@vitest-environment jsdom`
    // docblock 单独开 DOM —— 全局仍是 node,主进程那批纯逻辑测试不为此付启动成本。
    // `e2e/**/*.test.mjs`:e2e 那一侧**只收纯逻辑**(判据 / 解析 / 格式化),真窗口探针仍然
    // 是各自的 `.mjs` 脚本,跑法不变(它们要起 Electron,不归 vitest 管)。开这道口子是因为
    // `build-if-stale` 的判据判错时**没有任何断言会红** —— 探针拿旧 bundle 跑一片绿 ——
    // 那种东西不能只靠"跑一趟看看",得进 `npm run verify`。
    // `scripts/**/*.test.mjs`:同一道口子、同一个理由。`build-targets` 的 per-target 判据
    // 判错时也是**没有任何断言会红** —— 它会跳过一个其实脏了的 target,装出来的 app 跑的是
    // 上一版代码,而构建一路绿灯。这种东西必须进 `npm run verify`。
    // `plugins/**`:插件(各组 + 本地插件共用的 plugins/lib)自己的单测,和插件放在一起。
    // `ios/web`:原生壳子里那张内容层网页(公开树里没有这棵)。
    // 没有的目录 glob 空着不报错;各插件的 dist/、node_modules/ 由 vitest 默认 exclude 挡掉。
    include: [
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
      'e2e/**/*.test.mjs',
      'scripts/**/*.test.mjs',
      'plugins/**/*.test.ts',
      'ios/web/**/*.test.ts',
      'private/export/**/*.test.mjs'
    ],
    // Keep the app's own build tooling out of vitest's way.
    globals: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      // Scope coverage to the modules we deliberately test (pure logic + IPC boundaries).
      // NOT the whole app: process-spawning / SDK-loop / pty / app-bootstrap code is e2e
      // territory — measuring it would only invite a
      // brittle chase for a number. No hard threshold for the same reason.
      include: [
        'src/main/permission.ts',
        'src/main/agent-helpers.ts',
        'src/main/agent-translate.ts',
        'src/main/fs-ipc.ts',
        'src/main/git-ipc.ts',
        'src/main/images.ts',
        'src/renderer/src/chat-log.ts'
      ]
    }
  }
})
