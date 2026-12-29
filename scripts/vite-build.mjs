// ─────────────────────────────────────────────────────────────────────────────
// vite-build —— 带**够用的堆上限**去跑 electron-vite / vite 的生产构建。
// ─────────────────────────────────────────────────────────────────────────────
//
//  跑法(只给 package.json 用):
//    node scripts/vite-build.mjs electron   → electron-vite build(main + preload + renderer)
//    node scripts/vite-build.mjs mobile     → vite build -c vite.mobile.config.ts
//    node scripts/vite-build.mjs ios        → vite build -c vite.ios.config.ts
//    node scripts/vite-build.mjs vendor     → vite build -c vite.vendor.config.ts(别直接用,见下)
//
//  ⚠️ 为什么要包这一层:**V8 的默认老年代上限是按机器内存推的**,不是按活儿的大小推的。
//     node 22 在内存小的机器上把它定到 ~2GB —— 而 renderer 那一坨(单文件 11.9MB,里面有
//     mermaid / cytoscape 这些大家伙)在 minify 阶段实测就要 2GB 出头,于是:
//
//       FATAL ERROR: Ineffective mark-compacts near heap limit
//       Allocation failed - JavaScript heap out of memory
//
//     踩点在 2026-08-29 的一台 7GB 内存的 Linux 上:`npm run build` 必炸在
//     "building client environment for production",而同一份代码在 32GB 的 mac 上永远不炸
//     (那儿的默认就是 4GB)。也就是说这不是"谁的机器不行",是**默认值本身在跟机器走**。
//     实测:3072 过、4096 过、默认(≈2048)炸 —— 所以下面按 4096 起步、留三分之一余量。
//
//  ⚠️ 走 **NODE_OPTIONS 而不是命令行 `node --max-old-space-size=…`**:命令行参数只作用于
//     被启动的那一个进程,而 electron-vite 会**再起 vite 的构建进程**,炸的正是后者;
//     NODE_OPTIONS 是环境变量,整棵进程树都继承得到。
//
//  留了两个后门,都排在我们给的值**后面** —— node 取最后一个同名选项,所以你写的赢:
//    · SELENA_BUILD_HEAP_MB=6144 npm run build   ← 只改这一个数
//    · NODE_OPTIONS=--max-old-space-size=8192 …  ← 连别的 node 选项一起接管
//
//  ⚠️⚠️ "排在后面的赢"这条规则会反过来咬人,而且已经咬过一次:`e2e/build-if-stale.mjs`
//     里曾经写死一句 `--max-old-space-size=6144` **追加**进 NODE_OPTIONS,于是下面这段
//     按机器算堆的逻辑从写完那天起就一次都没生效过 —— 每一条 `npm run e2e:*` 都以那句
//     build 开头,每一次都拿 6144 去跑,在这台 7.9GB 的机器上必被内核 OOM killer 打死,
//     而 SIGKILL 是**没有任何输出**的。2026-09-04 删掉了那一行。往后要改堆上限,改这里,
//     或者用上面那两个后门;**不要在别处再追加一次同名选项**,它会静默地盖掉这里。

import { spawnSync } from 'node:child_process'
import { totalmem } from 'node:os'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const MB = 1024 * 1024

/**
 * 现在**还能拿到**多少内存(MB)。
 *
 * ⚠️ 刻意用 available 而不是 total:决定会不会被 OOM killer 打死的是前者。这台机器
 *    total 7.9GB,但常态下已经有 2GB 被占(Electron、别的会话的 vite、编辑器),按 total
 *    算出来的上限拿到手就是超发。Linux 的 `MemAvailable` 是内核自己估的"不触发换出就能给
 *    出去的量"(已经把可回收的 page cache 算进去了),比 `free` 那一列准得多。
 *    读不到就退回 total(mac / Windows 走这条路,那儿的余量本来也宽)。
 */
function availableMb() {
  try {
    const m = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'))
    if (m) return Math.floor(Number(m[1]) / 1024)
  } catch {
    /* 非 Linux,或 /proc 没挂 —— 下面退回 total */
  }
  return Math.floor(totalmem() / MB)
}

// 上限取 available 的 60%,封顶 4096,下限**按 target 分档**(见 TARGETS 的 floorMb):
//   · 4096 —— 够用 + 留余量的实测值(见上面 2026-08-29 那段),再高纯属浪费。
//   · 60%  —— **堆上限不等于进程 RSS**。实测这台机器上堆给 2700MB 时峰值 RSS ≈3.5GB:
//              源码字符串、sourcemap、rollup 的原生结构都在堆外。留 40% 就是留给这部分 +
//              系统本身;超发的代价是 SIGKILL(无输出),不是变慢。
const CEIL_MB = 4096

// ── 下限为什么要分档 ─────────────────────────────────────────────────────────
//
// 原来是**一个全局 2560**,理由是"renderer 主 chunk 12.4MB 的 minify 要 2GB 出头"
// (2026-09-05:avail=2774 被夹到 2048 下限,跑了 47s 后 V8 abort/SIGABRT)。当时那段注释
// 自己留了话:"真正的根治是把那个 chunk 拆小,拆完这个下限还能再降回去"。
//
// 2026-10-22 拆完了(mermaid + monaco 外部化成 vendor,主 chunk 12.4MB → 2.6MB),于是
// 重新量了一遍。量具 `scripts/_peak-rss.mjs`(遍历 /proc 读 VmHWM —— 这台机器没有
// /usr/bin/time,而 process.resourceUsage() 只覆盖当前进程,吃内存的在孙子进程里)。
// 下表是**各档堆上限下 build 的真实存活** + 单进程峰值 VmHWM:
//
//   堆上限   electron        vendor                      mobile          ios
//   1024     ✅ 1137MB       ❌                          ❌              ❌
//   1536     —               ❌                          ✅ 1788MB       ✅ 1786MB
//   1792     —               ❌                          ✅ 1922MB       ✅ 1875MB
//   2048     —               ✅ 2352 / 2335MB(两趟)    —               —
//   2304     —               ✅ 2499 / 2513MB(两趟)    —               —
//   2560     ✅ 1210MB       ✅ 2565MB                   ✅ 1964MB       ✅ 1940MB
//
// 结论:担子整个从 renderer 挪到了 vendor 身上。继续用一个 2560 的全局下限,代价是
// **每一趟增量构建都要交 vendor 的门票** —— 闸要求 `avail × 0.6 ≥ FLOOR`,也就是
// available ≥ 4267MB,而这台 7GB 机器光 mysqld + 几个 SDK 进程就占掉 ~2.6GB,这根线
// 经常够不着(2026-10-22 实测被拦三次,avail 4254/4257/4254,而被拦下的是峰值仅
// 1137MB 的 electron)。vendor 自己有指纹闸(scripts/vendor-renderer.mjs),日常根本不跑。
//
// ⚠️ 下面每个 floorMb 都是"实测过的那一档**再留一点余量**",不是精确的二分边界:
//    mobile/ios 的真实边界在 1024(炸)↔1536(过)之间,electron 的在 1024 以下,
//    都没有继续往下二分。要动这些数,**先用 _peak-rss.mjs 量**,别照着感觉调 ——
//    调小的代价是 SIGABRT(有话说,还能看懂),调大的代价是 SIGKILL(一声不吭)。
export const TARGETS = {
  // 主 chunk 拆完之后这一趟已经很轻了:1024 就能跑完,峰值才 1137MB。1536 是留给
  // "renderer 又长回去"的余量 —— 真长回去了会在这儿 SIGABRT,比静默慢下去好。
  electron: { bin: 'electron-vite/bin/electron-vite.js', args: ['build'], floorMb: 1536 },
  mobile: { bin: 'vite/bin/vite.js', args: ['build', '-c', 'vite.mobile.config.ts'], floorMb: 2048 },
  // 原生 app 包里那张「内容层」网页(md / mermaid / diff)。产物进仓,见 vite.ios.config.ts。
  ios: { bin: 'vite/bin/vite.js', args: ['build', '-c', 'vite.ios.config.ts'], floorMb: 2048 },
  // renderer 的第三方预构建(mermaid 一家 + monaco 一家)。**不要直接跑这一条** ——
  // 它没有判据,每次都全打(实测 28s)。要判据走 `node scripts/vendor-renderer.mjs`。
  // 入口是 `scripts/vendor-renderer.mjs`(脏了才打 + 同步进 out/renderer/vendor)。
  //
  // 全场唯一还要 2560 的:1792 炸、2048 过(两趟),峰值 RSS 2335~2565MB —— 堆外那部分
  // (源码字符串 / sourcemap / rollup 的原生结构)实打实地比堆上限还高出 300MB。
  vendor: { bin: 'vite/bin/vite.js', args: ['build', '-c', 'vite.vendor.config.ts'], floorMb: 2560 }
}

/**
 * 纯函数:这一趟给多大的堆,要不要直接拦下来。抽出来是为了能单测 ——
 * 真实的 availableMb() 跟着机器当下的负载走,拿它当夹具的话断言只能写成同义反复。
 *
 * @param {{target: string, availMb: number, envHeapMb?: string|number}} o
 * @returns {{floorMb: number, heapMb: number, blocked: boolean}}
 */
export function planHeap({ target, availMb, envHeapMb }) {
  const floorMb = TARGETS[target].floorMb
  const budget = Math.floor(availMb * 0.6)
  const override = Number(envHeapMb) || 0
  return {
    floorMb,
    heapMb: override || Math.max(floorMb, Math.min(CEIL_MB, budget)),
    // 有 override 就不拦 —— 那是"算你说了算"的后门,拦了它就不是后门了。
    blocked: !override && budget < floorMb
  }
}

function main() {
  const name = process.argv[2]
  const target = TARGETS[name]
  if (!target) {
    console.error(`用法: node scripts/vite-build.mjs <${Object.keys(TARGETS).join('|')}>`)
    process.exit(2)
  }

  const avail = availableMb()
  const { floorMb, heapMb, blocked } = planHeap({
    target: name,
    availMb: avail,
    envHeapMb: process.env.SELENA_BUILD_HEAP_MB
  })

  // 用 process.execPath 而不是 node_modules/.bin/xxx:后者在 Windows 上是 .cmd,要 shell 才跑得动,
  // 而 shell 一插进来引号转义就成了另一门学问。直接拿当前这个 node 去跑那支 .js 最省事。
  const env = { ...process.env, NODE_OPTIONS: `--max-old-space-size=${heapMb} ${process.env.NODE_OPTIONS ?? ''}`.trim() }
  console.log(`==> ${name} 构建(堆上限 ${heapMb}MB / 此刻可用 ${avail}MB / ${name} 的下限 ${floorMb}MB)`)
  // 撞到下限 = 这台机器此刻**给不出**这个 target 要的内存。原来这儿只 warn 然后照跑 ——
  // 结果就是 47 秒后一个注定的 SIGABRT(2026-09-05 实测),把"必炸"提前说成人话不如干脆
  // **当场红**:同样看得懂,还省下那 47 秒和期间白占的 2GB(那 2GB 常常正是隔壁会话的
  // build 被挤死的原因)。同一个工作区里常有别的会话也在跑 build,那是头号嫌疑。
  // 真要硬来,SELENA_BUILD_HEAP_MB 顶上去就绕开这道闸(算你说了算)。
  if (blocked) {
    console.error(
      `✗ 可用内存只有 ${avail}MB,按 60% 算不到 ${name} 的下限 ${floorMb}MB —— 撑不过去,不开跑。\n` +
        `  先看看是不是有别人在占:\`ps -eo pid,rss,args --sort=-rss | head\`;\n` +
        `  确认要硬来的话:\`SELENA_BUILD_HEAP_MB=${floorMb} npm run build\`(后果自负,大概率 SIGABRT/SIGKILL)。`
    )
    process.exit(1)
  }
  const r = spawnSync(process.execPath, [join(root, 'node_modules', target.bin), ...target.args], {
    cwd: root,
    stdio: 'inherit',
    env
  })
// ⚠️ 被信号打死时 `r.status` 是 **null**,`?? 1` 会把它变成一个**没有任何输出的 exit 1** ——
// 而这正是上面那段注释里说的那种死法:堆上限没炸(V8 会打印 FATAL ERROR),是**内核的
// OOM killer 发了 SIGKILL**。日志停在 "building client environment for production /
// transforming..." 就没了,一行错误都没有。2026-09-03 在这台 7GB 机器上踩到:同一个工作区
// 里另一个会话也在跑 `npm run build`,两个 minify 阶段撞一起,内核挑了一个杀。
// 所以这里把信号说出来 —— 不说的话下一个人会去查 electron/vite 的版本,而答案是"内存不够"。
//
// ⚠️ 两种死法方向**相反**,给的建议必须分开说,不然只会把人推向错的那一边:
//     SIGKILL  = 内核 OOM killer —— 堆上限给**大了**(或者机器上同时有别的大家伙),
//                要**调小** SELENA_BUILD_HEAP_MB。特征:一行输出都没有。
//     SIGABRT  = V8 自己 abort —— 堆上限给**小了**,要**调大**。特征:上面刚打过
//                `FATAL ERROR: Ineffective mark-compacts near heap limit`。
//   (execSync 那条路上这俩长成 status 137 / 134,更看不出区别 —— 所以判据放在这儿。)
  if (r.signal) {
    const now = availableMb()
    const shrink = r.signal === 'SIGKILL'
    console.error(
      `\n✗ ${name} 构建进程被信号 ${r.signal} 打死 —— 不是构建报错,是进程被外力终止。` +
        `\n  这次的堆上限 ${heapMb}MB;开跑时可用 ${avail}MB,现在 ${now}MB,总内存 ${Math.floor(totalmem() / MB)}MB。` +
        (shrink
          ? `\n  SIGKILL 几乎肯定是**内核 OOM killer**:堆上限比机器实际能给的还大,V8 一路涨到被杀,` +
            `所以它连那句 FATAL ERROR 都没机会打。往**小**了调:\`SELENA_BUILD_HEAP_MB=${Math.max(1024, heapMb - 512)} npm run build\`。` +
            `\n  另外先确认没有**第二个** build 在同时跑(\`ps -eo pid,rss,args --sort=-rss | head\`)——` +
            `同一个工作区里两个会话各来一次,两个 minify 阶段撞一起,内核挑一个杀。`
          : r.signal === 'SIGABRT'
            ? `\n  SIGABRT 是 **V8 自己 abort**:往上翻,应该有一句 \`FATAL ERROR: Ineffective mark-compacts\` ——` +
              `堆上限给**小**了。往**大**了调:\`SELENA_BUILD_HEAP_MB=${heapMb + 512} npm run build\`;` +
              `要是反复撞,说明 ${name} 的 floorMb(现在 ${floorMb}MB)该往上抬了 —— 先用 scripts/_peak-rss.mjs 量一遍。` +
              `\n  ⚠️ 但别一路加上去:加到超过可用内存,死法就从这个(有话说)变成 SIGKILL(一声不吭)。`
            : `\n  既不是 SIGKILL 也不是 SIGABRT —— 大概率是人为中断或上层 timeout,先排除这个再怀疑内存。`)
    )
    process.exit(1)
  }
  process.exit(r.status ?? 1)
}

// 被 `node scripts/vite-build.mjs <target>` 直接跑时才动手;被单测 import 时只拿 planHeap/TARGETS。
if (process.argv[1] && process.argv[1].endsWith('vite-build.mjs')) main()
