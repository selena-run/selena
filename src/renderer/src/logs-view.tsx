// 设置 → 日志 —— 主进程那条 `npm run dev` 终端流的**结构化版本**。
//
// 它解决的是同一份内容的三个读法问题:打包后没有终端、终端里没法按类别筛、终端只有正文
// 没有级别/时刻/归属(理由的完整版在 [shared/logs.ts] 的文件头)。
//
// 四条画法上的决定:
//
// ① **默认只看这次启动。** 盘上那份是跨重启累积的,首屏给全量的话第一眼看到的是上一次
//    运行的尾巴 —— 而"刚才我点了那下发生了什么"才是打开这一页的原因。范围是显式的一排,
//    要翻旧的随时切「全部」。
//
// ② **相邻的重复行折成一条 + ×N。** 实测一次运行 949 条错误里 944 条是同一句 React
//    duplicate-key 警告。不折的话这一页就只剩这一句话,另外 5 条真要看的被埋了 ——
//    而"埋掉"和"没有"在界面上是一样的。折叠只在显示层,盘上和复制导出都是原始条数。
//
// ③ **筛选区每一行左边有个固定标签(范围/级别/类别)。** 之前把分组名(「秘书」「连接」)
//    和 chip 混在同一行里平铺,读起来像"有些按钮点不动" —— 组名和选项长得太像了。
//    现在组名整个去掉,只保留组间一条竖分隔:组的信息量本来就低,认得「手机远程」就够了。
//
// ④ **筛选按钮上带条数,而且 0 条的按钮也留着。** 「这类日志一条都没有」是个真结论 ——
//    可能是这一轮确实没发生,也可能是那段代码压根没人写日志(见页脚那句说明)。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  LEVEL_META,
  LOG_LEVELS,
  UNCAT,
  catGroup,
  catName,
  collapseRuns,
  countByCat,
  countByLevel,
  fullCat,
  matchLog,
  LOG_CATS,
  type LogEntry,
  type LogLevel
} from '../../shared/logs'

/** 首次加载拉多少条。够翻一整轮启动 + 几次扫描,再多界面本身就成了瓶颈。 */
const FIRST_LOAD = 2000
/** 内存里最多留多少条 —— 跟随模式跑一晚上不会把这一页撑爆。 */
const KEEP = 4000
/** 跟随时的轮询间隔。日志不是聊天流,1.2s 的滞后读不出来,而每秒一次 IPC 是白花的。 */
const POLL_MS = 1200

/**
 * 时间范围。**`boot` 是默认** —— 理由见文件头 ①。
 *
 * `boot` 用**序号**切(`seq > bootSeq`),不用时刻:时刻会往回跳(改时区、NTP 校时、
 * 睡眠唤醒),而序号是这条流自己的单调计数器。另外三档只能按时刻切,那是它们的定义。
 */
const RANGES = [
  { id: 'boot' as const, name: '本次启动', hint: '这次把 Selena 拉起来之后产生的(默认)' },
  { id: 'hour' as const, name: '最近 1 小时', hint: '按时刻切,可能跨上一次运行' },
  { id: 'today' as const, name: '今天', hint: '今天 00:00 起' },
  { id: 'all' as const, name: '全部', hint: '盘上那份文件里还留着的全部,跨重启' }
]
type RangeId = (typeof RANGES)[number]['id']

const two = (n: number): string => String(n).padStart(2, '0')
/** `10:04:07.312` —— 日志要的是"隔了多久",秒下面那一档不能省(判定链路常在同一秒里)。 */
function clock(ts: number): string {
  const d = new Date(ts)
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

/** 同一天就只给时刻,跨天的行前面补个日期 —— 否则"昨天的报错"读起来像刚发生的。 */
function sameDay(a: number, b: number): boolean {
  const x = new Date(a)
  const y = new Date(b)
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
}

/** 一行导出成文本(复制走的就是这个格式,和盘上那份 JSONL 不是一回事:这份是给人读的)。 */
function toText(e: LogEntry): string {
  return `${new Date(e.ts).toLocaleString()} ${e.level.toUpperCase().padEnd(5)} [${fullCat(e)}] ${e.text}`
}

/** 这个范围的时刻下界。`boot`/`all` 不按时刻切,回 0。 */
function floorOf(range: RangeId): number {
  if (range === 'hour') return Date.now() - 3600_000
  if (range === 'today') {
    const d = new Date()
    d.setHours(0, 0, 0, 0)
    return d.getTime()
  }
  return 0
}

export function LogsView(): React.JSX.Element {
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [cursor, setCursor] = useState(0)
  const [bootSeq, setBootSeq] = useState(0)
  const [bootAt, setBootAt] = useState(0)
  const [truncated, setTruncated] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [path, setPath] = useState('')
  const [range, setRange] = useState<RangeId>('boot')
  const [follow, setFollow] = useState(true)
  const [levels, setLevels] = useState<LogLevel[]>([])
  const [cats, setCats] = useState<string[]>([])
  const [q, setQ] = useState('')
  const listRef = useRef<HTMLDivElement | null>(null)

  // 换范围 = 重新拉一次首屏。`boot` 让 main 按 bootSeq 切(它才知道那个数);另外三档
  // 拉全量再按时刻筛 —— 时刻筛在渲染层做就够了,不值得让 IPC 多一种语义。
  useEffect(() => {
    let alive = true
    setLoaded(false)
    void window.api.logs
      .list({ limit: FIRST_LOAD, scope: range === 'boot' ? 'boot' : 'all' })
      .then((page) => {
        if (!alive) return
        setEntries(page.entries)
        setCursor(page.latest)
        setBootSeq(page.bootSeq)
        setBootAt(page.bootAt)
        setTruncated(page.truncated)
        setLoaded(true)
      })
      .catch(() => alive && setLoaded(true))
    return () => {
      alive = false
    }
  }, [range])

  useEffect(() => {
    let alive = true
    void window.api.logs
      .path()
      .then((p) => alive && setPath(p))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  // 跟随:只问"比这个游标新的有哪些"。**不受范围影响** —— 范围管的是首屏拉哪一段,
  // 而"之后还要不要收新的"是另一件事。停止跟随时连轮询都不发。
  useEffect(() => {
    if (!follow || !loaded) return
    let alive = true
    const tick = (): void => {
      void window.api.logs
        .list({ since: cursor })
        .then((page) => {
          if (!alive) return
          setCursor(page.latest)
          if (page.entries.length > 0) {
            setEntries((prev) => {
              const next = [...prev, ...page.entries]
              return next.length > KEEP ? next.slice(next.length - KEEP) : next
            })
          }
        })
        .catch(() => {})
    }
    const id = setInterval(tick, POLL_MS)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [follow, loaded, cursor])

  // 范围先切一刀,类别/级别的计数才是"这个范围里各有几条" —— 否则按钮上的数和列表对不上。
  const inRange = useMemo(() => {
    if (range === 'boot') return entries.filter((e) => e.seq > bootSeq)
    const floor = floorOf(range)
    return floor > 0 ? entries.filter((e) => e.ts >= floor) : entries
  }, [entries, range, bootSeq])

  const levelCounts = useMemo(() => countByLevel(inRange), [inRange])
  const catCounts = useMemo(() => countByCat(inRange), [inRange])
  const shown = useMemo(() => inRange.filter((e) => matchLog(e, { levels, cats, q })), [inRange, levels, cats, q])
  const runs = useMemo(() => collapseRuns(shown), [shown])

  // 类别按组排一遍(组内条数多的在前),但**不显示组名** —— 只在组之间留一条竖分隔。
  const catGroups = useMemo(() => {
    const groups = new Map<string, string[]>()
    for (const c of Object.keys(catCounts)) groups.set(catGroup(c), [...(groups.get(catGroup(c)) ?? []), c])
    const order = ['对话', '助理', '连接', '系统', '其他']
    return [...groups.entries()]
      .sort((a, b) => {
        const ia = order.indexOf(a[0])
        const ib = order.indexOf(b[0])
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
      })
      .map(([g, list]) => [g, list.sort((x, y) => catCounts[y] - catCounts[x])] as const)
  }, [catCounts])

  // 跟随时贴着底。用户往回翻(离底超过一屏的三分之一)就当他要停下来读 —— 顺手关掉跟随,
  // 而不是"滚动被抢走"这种谁都讨厌的行为。
  useEffect(() => {
    if (!follow) return
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [runs.length, follow])

  const onScroll = useCallback((): void => {
    const el = listRef.current
    if (!el || !follow) return
    if (el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight / 3) setFollow(false)
  }, [follow])

  const toggle = <T,>(list: T[], v: T, set: (next: T[]) => void): void =>
    set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v])

  const clear = (): void => {
    void window.api.logs.clear().then(() => {
      setEntries([])
      setTruncated(false)
    })
  }

  const filtering = levels.length > 0 || cats.length > 0 || q.trim() !== ''

  return (
    <div className="settings__field logs" id="set-logs">
      <div className="settings__label">运行日志</div>
      <span className="settings__hint">
        主进程写进终端的每一行都在这儿,外加渲染层的 console 和崩溃兜底。打包之后没有终端,这一页就是它们唯一的出口。
      </span>

      {/* ── 范围 ──────────────────────────────────────────────────────────── */}
      <div className="logs__frow">
        <span className="logs__flabel">范围</span>
        <div className="logs__chips">
          {RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              className={`logs__chip${range === r.id ? ' is-on' : ''}`}
              onClick={() => setRange(r.id)}
              title={r.hint}
            >
              {r.name}
            </button>
          ))}
        </div>
        {range === 'boot' && bootAt > 0 && <span className="logs__note">本次启动 {clock(bootAt).slice(0, 8)}</span>}
      </div>

      {/* ── 级别 ──────────────────────────────────────────────────────────── */}
      <div className="logs__frow">
        <span className="logs__flabel">级别</span>
        <div className="logs__chips">
          {LOG_LEVELS.map((l) => (
            <button
              key={l}
              type="button"
              className={`logs__chip logs__chip--${LEVEL_META[l].tone}${levels.includes(l) ? ' is-on' : ''}`}
              onClick={() => toggle(levels, l, setLevels)}
              title={levels.includes(l) ? '取消这一档' : '只看这一档(可多选)'}
            >
              <i className="logs__dot" />
              {LEVEL_META[l].name}
              <span className="logs__count">{levelCounts[l]}</span>
            </button>
          ))}
        </div>
      </div>

      {/* ── 类别 ──────────────────────────────────────────────────────────── */}
      <div className="logs__frow">
        <span className="logs__flabel">类别</span>
        <div className="logs__chips">
          {catGroups.length === 0 && <span className="logs__note">这个范围里还没有日志</span>}
          {catGroups.map(([group, list], gi) => (
            <span className="logs__cgroup" key={group}>
              {gi > 0 && <i className="logs__sep" />}
              {list.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`logs__chip${cats.includes(c) ? ' is-on' : ''}`}
                  onClick={() => toggle(cats, c, setCats)}
                  title={LOG_CATS[c]?.hint ?? (c === UNCAT ? '正文没带 [类别] 前缀' : `前缀 [${c}]`)}
                >
                  {catName(c)}
                  <span className="logs__count">{catCounts[c]}</span>
                </button>
              ))}
            </span>
          ))}
        </div>
      </div>

      {/* ── 搜索 ──────────────────────────────────────────────────────────────
          单独一行。此前它和 4 个级别 chip 挤在同一行,结果是 chip 换行、「实时跟随」
          那颗按钮的文字被折成两行 —— 一个输入框和一排 chip 抢同一行,谁都不够宽。 */}
      <div className="logs__frow">
        <span className="logs__flabel">搜索</span>
        <input
          className="settings__input logs__search"
          type="search"
          placeholder="搜正文或类别…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {filtering && (
          <button
            type="button"
            className="logs__chip logs__chip--reset"
            onClick={() => {
              setLevels([])
              setCats([])
              setQ('')
            }}
          >
            清掉筛选
          </button>
        )}
        <label className="logs__follow" title="每 1.2 秒拉一次新的;往回翻会自动停下">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          实时跟随
        </label>
      </div>

      {/* ── 正文 ──────────────────────────────────────────────────────────── */}
      <div className="logs__list" ref={listRef} onScroll={onScroll}>
        {!loaded && <div className="logs__empty empty-state">读日志中…</div>}
        {loaded && runs.length === 0 && (
          <div className="logs__empty empty-state">
            {inRange.length === 0
              ? range === 'boot'
                ? '这次启动之后还没有日志 —— 换个范围能看到更早的。'
                : '这个范围里一条都没有。'
              : `${inRange.length} 条里没有命中筛选条件的。`}
          </div>
        )}
        {runs.map((r, i) => {
          const e = r.entry
          const prev = runs[i - 1]?.entry
          const dayBreak = !prev || !sameDay(prev.ts, e.ts)
          return (
            <div className={`logs__row logs__row--${e.level}`} key={e.seq}>
              {dayBreak && <div className="logs__day">{new Date(e.ts).toLocaleDateString()}</div>}
              <div className="logs__line">
                <span className="logs__time">{clock(e.ts)}</span>
                <span className={`logs__level logs__level--${LEVEL_META[e.level].tone}`}>{LEVEL_META[e.level].name}</span>
                <span className="logs__cat" title={LOG_CATS[e.cat]?.hint ?? ''}>
                  {fullCat(e)}
                </span>
                <pre className="logs__text">{e.text}</pre>
                {r.count > 1 && (
                  <span className="logs__times" title={`连着重复了 ${r.count} 次,最后一次 ${clock(r.lastTs)}`}>
                    ×{r.count}
                  </span>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {/* ── 页脚:口径 + 出口 ─────────────────────────────────────────────── */}
      <div className="logs__foot">
        <span className="settings__hint logs__stat">
          {shown.length} 条{runs.length !== shown.length && `(折成 ${runs.length} 行)`} / 这个范围共 {inRange.length} 条
          {range !== 'all' && ` · 收到 ${entries.length} 条`}
          {truncated && ` · 只到最近 ${FIRST_LOAD} 条,更早的在文件里`}
        </span>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={() => window.api.clipboard.writeText(shown.map(toText).join('\n'))}
          disabled={shown.length === 0}
        >
          复制筛选结果
        </button>
        <button type="button" className="btn btn--ghost" onClick={() => void window.api.logs.reveal()}>
          在访达里打开
        </button>
        <button type="button" className="btn btn--ghost" onClick={clear} disabled={entries.length === 0}>
          清空
        </button>
      </div>
      {path && <code className="logs__path">{path}</code>}
      <span className="settings__hint">
        口径:级别就是 console 的方法名(error/warn/log·info/debug),类别来自正文开头的
        <code> [类别]</code> 前缀 —— 没有前缀的归到「未分类」,不猜。某一类一条都没有,可能是这一轮
        真没发生,也可能是那段代码本来就没写日志,两者这里分不出来。
        <code> [sdk:stderr]</code> 这类<strong>子进程原始输出</strong>仍然只在 <code>SELENA_DEBUG=1</code> 下才产生(量太大)。
        连着重复的行折成了一条并标 ×N;盘上那份和「复制筛选结果」给的都是原始条数。
      </span>
    </div>
  )
}
