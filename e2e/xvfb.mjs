// Linux 上自己把 X 显示准备好 —— **import 即生效**,没有导出。
//
// 2026-08-31 起 e2e 也在 colima VM(Linux)里跑。那里没有 X 显示,Electron 起不来。
// 修在这里而不是 package.json:那是 128 条 `node e2e/xxx.mjs`,逐条加前缀既是 128 处重复,
// 又必然漏 —— 而漏掉的那几条的失败长相是 Electron 的一句 "Missing X server",
// 看不出跟显示有关。
//
// 做法是**把自己重新 exec 一遍**(而不是在这里 spawn 一个 Xvfb 再自己管它的生死):
// xvfb-run 会挑一个空闲显示号(`-a`)、跑完把 X 服务器收干净,这两件事自己做都容易留下
// 僵尸 Xvfb 进程 —— 而这台机器上跑一轮是一百多次冷启动。
//
// ⚠️ **单独成文件,不是留在 harness 里**:不走 `launchApp` 却自己 spawn electron 的探针
//    (preview-cache-probe 就是,它 `spawnSync` 起一个自带 main 的实例)压根不 import
//    harness,当初留在 harness 里就漏掉了它 —— 实测那支报的正是 "Missing X server"。
//    这类脚本只要在**所有副作用之前**加一句 `import './xvfb.mjs'` 就接上了。
if (
  process.platform === 'linux' &&
  !process.env.DISPLAY &&
  !process.env.SELENA_E2E_XVFB // ← 递归闸:xvfb-run 会设 DISPLAY,这条只是双保险
) {
  const { spawnSync } = await import('child_process')
  // `execArgv` 必须带上,不能只有 `argv.slice(1)`:`node -e "import('./e2e/harness.mjs')…"`
  // 这种用法(只想读一下 buildFreshness,压根不开窗)的 argv.slice(1) 是**空的** —— 脚本正文
  // 在 execArgv 里。丢了它就等于 exec 出一个没有输入的 node,静默产出零行,看着像函数没返回值。
  const r = spawnSync(
    'xvfb-run',
    ['-a', '-s', '-screen 0 1920x1200x24', process.execPath, ...process.execArgv, ...process.argv.slice(1)],
    { stdio: 'inherit', env: { ...process.env, SELENA_E2E_XVFB: '1' } }
  )
  if (r.error) {
    console.error(
      `\x1b[31m起不了 X 显示:${r.error.message}\x1b[0m\n` +
        '  Linux 上跑 e2e 需要 xvfb-run(`sudo apt-get install -y xvfb`),或者自己给一个 DISPLAY。'
    )
    process.exit(1)
  }
  process.exit(r.status ?? 1)
}
