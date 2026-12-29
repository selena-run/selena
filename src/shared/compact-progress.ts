// 整理记忆那根进度条的读数。
//
// **它是时间估计,不是真实进度** —— 这一点必须写在最前面,因为它决定了这段代码能不能被
// 后来的人当成 bug 改掉。压缩的过程里 SDK/CLI **不上报任何进度**:通道上只有开头一条
// `status:'compacting'` 和结束时的 `compact_boundary`,中间几十秒是全黑的。想要一根会动的
// 条子,就只能拿"已经等了多久"去估。
//
// ── 2026-08-19:不再照抄 CLI 的 τ=90 曲线,改成按**期望耗时**标定 ──────────────────
// 原来这里抄的是命令行自己那根(`1-Math.exp(-t/90)`,封顶 95)。用户报「爬到 76% 就一下子
// 完事」—— 那不是错觉,是曲线的落点系统性偏低。量了本机 transcript 里真实的压缩耗时
// (compact_boundary 的时间戳 − 它前一条的时间戳;压缩期间 CLI 不往 jsonl 写任何东西,所以
// 这个间隔就是压缩墙上时间。样本 203 个,已剔除 <5s / >900s 的伪样本 —— 后者是隔了几小时
// 才手动 /compact 的那种):
//
//   p10=92s  p25=123s  p50=149s  p75=175s  p90=208s  mean=159s
//   τ=90 的曲线在这些点上只读到  64% / 75% / 81% / 86% / 90%
//
// 两条结论,都和抄来的那套假设相反:
//  · **耗时和上下文大小基本无关**:pre_tokens ↔ 耗时 r=0.135,斜率 0.08s/1k tok、截距 144s;
//    按 60–120k / 120–180k / 180–260k / 260k+ 分桶,p50 分别是 149/150/138/153 秒 —— 平的。
//    所以原注释里"压缩耗时和上下文大小强相关"这条**在实测下不成立**(压缩是一次输出长度
//    主导的摘要调用,输入那头基本是缓存命中)。指数形状保留,但保留的理由换成了"末尾要留
//    余量给长尾",不再是"要覆盖几个数量级的耗时"。
//  · 耗时分布**很窄**(IQR 123–175s)。既然窄,就该把曲线钉在一个具体的期望耗时上,而不是
//    用一根照顾从 10 秒到 10 分钟的通用曲线 —— 后者在真实落点上必然读低。
//
// 于是改成分段:eta 之前爬到 {@link KNEE_PCT}(减速,读起来"越往后越慢"照旧),之后拿一根
// 慢尾巴从 90 爬向封顶 95。落点从 76% 抬到 ~90%,收尾那一跳只剩 10 个点。
//
// **封顶还是 95,永远不自己走到 100%** —— 100% 只由"真的压完了"那一下画上去(见 App.tsx 的
// `useCompactBar`:收工时把它推满 100% 再停一下才收,这样"做完了"是看得见的,而不是半截消失)。
//
// eta 从**本机学到的耗时**来(main/compact-eta.ts 落盘最近若干次,随 `compacting` 事件下发),
// 默认值就是上面那个 p50。见 {@link etaFromSamples}。
//
// ⛔ 命令行的条子旁边还有一句**阶段提示**(`compactingHintText`:在跑 hook / 在压 / 压完了)。
//    别再去找怎么接上它 —— 已经核对过,拿不到。驱动它的是命令行**进程内**的 QueryEvent
//    `compact_progress`,binary 里那条类型的文档明写着 `@internal`:
//      "@internal Emitted while compaction is running (hook phase, compact start, compact end).
//       Distinct from system/compact_boundary… From internal QueryEvent 'compact_progress'."
//    同一批 @internal 里还有 `stream_mode`(压缩期 spinner 阶段)和 `response_length`。它们只走
//    命令行自己的 onCompactEvent 回调,不过 SDK 协议 —— `sdk.d.ts` 里 `compact_progress` 出现 0 次
//    (SDK 0.3.220 复核过;升到 0.3.259 时再复核一次,仍是 0 次)。我们通道上只有开头一条
//    status:'compacting' 和结束的 compact_boundary,
//    所以只有一句固定文案。

/**
 * 没有任何历史时用的期望耗时(ms)。= 本机实测的 p50(见文件头那组数)。
 *
 * 装上就用得对,不必等它学 —— 这个数是量出来的,不是拍的。
 */
export const DEFAULT_COMPACT_ETA_MS = 150_000

/** 走到期望耗时那一刻的读数(%)。剩下的 5 个点留给长尾,见文件头。 */
const KNEE_PCT = 90

/** 自己走不到的上限(%)。100% 只能由收工那一下画。 */
export const COMPACT_PROGRESS_CAP = 95

/**
 * 膝盖之前那段的弯度。2.2 是这么定的:它同时决定"开头多快"和"末尾多慢" ——
 * K→0 是直线(前段太慢、看着像没启动),K 太大则开头冲到 60% 再几乎不动(那就成了另一种说谎)。
 * K=2.2 时 eta 的 1/5 处读 36%、一半处读 59%、4/5 处读 84%,是一根人看着"一直在动、越来越慢"的条子。
 */
const CURVE_K = 2.2

/** 长尾的时间常数 = eta × 这个系数。超时 0.4·eta 时读 93%,再久渐近 95%。 */
const TAIL_FRAC = 0.4

/** 学到的耗时只取最近这么多次 —— 换模型 / 换 compactWindow 之后要能跟上。 */
export const ETA_SAMPLE_KEEP = 10

/** 学到的 eta 的取值区间(ms)。防的是两头:单次异常快/慢样本把曲线带跑。 */
export const ETA_MIN_MS = 45_000
export const ETA_MAX_MS = 420_000

/**
 * 开跑 `elapsedMs` 毫秒之后,进度条该显示百分之几(0–95 的整数)。
 *
 * `etaMs` = 这次压缩预计要多久(本机学到的,见 {@link etaFromSamples})。曲线在 `etaMs` 处
 * 正好读到 {@link KNEE_PCT},之后转入长尾。
 *
 * 负数/NaN 一律当 0:`Date.now() - startedAt` 在系统时钟被调回去时会是负的,而一根倒着走的
 * 条子比停着更像坏了。
 */
export function compactProgressPct(elapsedMs: number, etaMs: number = DEFAULT_COMPACT_ETA_MS): number {
  const sec = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) / 1000 : 0
  const eta = Number.isFinite(etaMs) && etaMs > 0 ? etaMs / 1000 : DEFAULT_COMPACT_ETA_MS / 1000
  if (sec <= eta) {
    // 归一化到 [0,1] 再乘 KNEE:除以 (1-e^-K) 是为了让 t=eta 处**正好**落在 KNEE_PCT,
    // 而不是差着 e^-K 那一截(那样膝盖处会有一个肉眼可见的台阶)。
    const shape = (1 - Math.exp((-CURVE_K * sec) / eta)) / (1 - Math.exp(-CURVE_K))
    return Math.round(KNEE_PCT * shape)
  }
  const tail = 1 - Math.exp(-(sec - eta) / (eta * TAIL_FRAC))
  return Math.min(COMPACT_PROGRESS_CAP, Math.round(KNEE_PCT + (COMPACT_PROGRESS_CAP - KNEE_PCT) * tail))
}

/**
 * 从"最近几次真实耗时"估这次的期望耗时(ms)。
 *
 * 取**中位数**而不是均值/EWMA:偶发的一次 800 秒(压缩失败重试、机器睡过去)对中位数几乎
 * 没有影响,对均值是灾难。样本少的时候中位数也照样成立 —— 一个样本时它就是那个样本。
 *
 * 夹在 [{@link ETA_MIN_MS}, {@link ETA_MAX_MS}] 里:**先取中位数再夹**,不是先过滤再取中位数 ——
 * 过滤会把"这台机器真的就是慢"这条信息丢掉,夹只是不让它把曲线带到离谱的地方。
 */
export function etaFromSamples(samples: readonly number[], fallback = DEFAULT_COMPACT_ETA_MS): number {
  const ok = samples.filter((n) => Number.isFinite(n) && n > 0).slice(-ETA_SAMPLE_KEEP).sort((a, b) => a - b)
  if (!ok.length) return fallback
  const mid = ok.length >> 1
  const med = ok.length % 2 ? ok[mid] : (ok[mid - 1] + ok[mid]) / 2
  return Math.round(Math.min(ETA_MAX_MS, Math.max(ETA_MIN_MS, med)))
}

/**
 * 棘轮记的东西:哪一次整理(`since`)、爬到过多少(`pct`)。
 *
 * `since` 一起记而不是只记 pct —— 见 {@link advanceCompactPeak},那是这里唯一有意思的一行。
 */
export type CompactPeak = { since: number; pct: number }

/** 没在整理。`since: 0` 配不上任何真实时刻(1970),用它当"空"比 null 少一层判空。 */
export const NO_COMPACT_PEAK: CompactPeak = { since: 0, pct: 0 }

/**
 * 把棘轮推到 `now` —— 读数只增不减。
 *
 * 为什么要棘轮:曲线对 t 单调,但 t = `now - since` 里的 `now` 不单调(系统时钟被回拨时往回跳),
 * 而一根倒着走的进度条比停着更像坏了。命令行同一处也是这么兜的(`Math.max(ze.current, J0p(D-y))`)。
 *
 * 为什么峰值要**跟 `since` 绑在一起**(这条是命令行没有的):调用方那个组件是复用的,`since` 会
 * **直接从上一次整理的时刻跳到这一次的**、中间不经过空值。只记 pct 的裸棘轮在那一刻会把上一次的
 * 峰值顶给这一次(它可能刚开始、该显示 3%)。`since` 变了就等于换了一次整理,峰值必须归零。
 *
 * `etaMs` 变了**不**归零:它是同一次整理的读数标定(理论上一次整理期间不会变,但真变了也只
 * 该影响接下来的读数,棘轮的语义是"到过的最高点")。
 */
export function advanceCompactPeak(
  prev: CompactPeak,
  since: number | null | undefined,
  now: number,
  etaMs: number = DEFAULT_COMPACT_ETA_MS
): CompactPeak {
  if (!since) return prev.pct === 0 && prev.since === 0 ? prev : NO_COMPACT_PEAK
  const base = prev.since === since ? prev : { since, pct: 0 }
  const pct = compactProgressPct(now - since, etaMs)
  return pct > base.pct ? { since, pct } : base
}
