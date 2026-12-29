// 主进程 CPU 采样,`SELENA_MAIN_CPUPROF=<写到哪个文件>` 才开;平时一个字节都不做。
//
// 为什么要它:2026-09-29 查 md-block-edit(MDB-3)间歇性红时量到,**应用起来后的头十几秒里
// 主进程事件循环会被同步堵住**(`app.evaluate(() => 1)` 这条 ping 最慢一次 17.6s),同期渲染层
// 一帧没卡。堵在主线程上就意味着"从主线程里埋计时"这条路走不通 —— 被堵住的时候它自己也不
// 转。V8 的采样分析器是**另一条线程**在按固定周期抓栈,主线程同步阻塞期间照样能采到,所以这是
// 唯一能看见"那十几秒里主线程到底在跑什么"的工具。
//
// 用法:
//   SELENA_MAIN_CPUPROF=/tmp/main.cpuprofile SELENA_MAIN_CPUPROF_MS=30000 <起应用>
// 到时(默认 30s)自动 dump 一份 Chrome DevTools 能直接打开的 .cpuprofile,也可以用
// e2e/_cpuprof-top.mjs 在命令行里按时间窗切开看。
//
// ⚠️ 这个模块必须是 index.ts 的**第一个 import** —— ESM/CJS 都是按 import 顺序求值,排在后面
//    就采不到"求值那 1.6MB bundle"本身的成本,而那正是嫌疑之一。
import { Session } from 'node:inspector'
import { writeFileSync } from 'node:fs'

const OUT = process.env['SELENA_MAIN_CPUPROF']

if (OUT) {
  const session = new Session()
  session.connect()
  // 默认 1000μs;这里加密到 200μs,十几秒的窗口也就几万个样本,解析起来不费劲,
  // 但能把"一次 80ms 的同步调用"这种粒度也分出来。
  session.post('Profiler.enable')
  session.post('Profiler.setSamplingInterval', { interval: 200 })
  session.post('Profiler.start')
  const ms = Number(process.env['SELENA_MAIN_CPUPROF_MS'] || 30_000)
  const timer = setTimeout(() => {
    session.post('Profiler.stop', (err, res) => {
      if (err) {
        console.warn('[cpuprof] stop 失败:', err.message)
        return
      }
      try {
        // 这不是 sidecar:落点是调用方用环境变量点名的诊断转储,写坏了重跑一次就是,
        // 没有"半截文件被下次启动读进来"那条路,所以不必走 store-file 的原子写。
        // eslint-disable-next-line no-restricted-syntax
        writeFileSync(OUT, JSON.stringify(res.profile))
        console.warn(`[cpuprof] 已写 ${OUT}(${res.profile.samples?.length ?? 0} 个样本)`)
      } catch (e) {
        console.warn('[cpuprof] 写盘失败:', (e as Error).message)
      }
      session.disconnect()
    })
  }, ms)
  // 采样是诊断用的,别让它把进程吊着不退。
  timer.unref?.()
}
