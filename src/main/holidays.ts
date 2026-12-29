// 法定节假日表的落盘 / 刷新 / 合并 —— MAIN PROCESS ONLY。判据本身在 shared/workcal.ts。
//
// 三层文件(用户 2026-11-20 定「节假日文件作为程序文件单独存放」):
//  ① 内置种子:仓库 resources/holidays-cn/<year>.json(holiday-cn 原文件),打包经 electron-builder.yml
//     的 extraResources 拷到 Selena.app/Contents/Resources/holidays-cn/。.app 是只读的,刷新写不回这里。
//  ② 运行时:userData/holidays-cn/<year>.json(一年一个,刷新整年替换)+ meta.json(上次检查 / 失败原因 /
//     最近几次变化)。启动时种子里有、这里没有的年份拷进来;两边都有以这里为准(后拉的)—— 种子里的更正
//     由下一次联网刷新带过来。
//  ③ 人手覆盖:userData/holidays-overrides.json(年假 / 公司额外放假 / 某天要上班)。刷新永远不碰它。
//
// 刷新(用户定「低频,一周一次」):上次成功检查超过 7 天(失败的 1 天后重试)就拉今年 + 明年,
// 先 jsDelivr、失败换 raw.githubusercontent。看板翻到一个没收录的年份时可以按需补拉一次,同一年一天最多一次。
// 合并规则见 shared/workcal.ts 的 mergeHolidayYears(按年:新增保留、变了整年替换、空的不覆盖)。
//
// 不带任何用户信息出门:请求就是两个公开静态文件的 GET,不加自定义头。

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import {
  MAX_CHANGES,
  coerceHolidayYear,
  coerceOverrides,
  mergeHolidayYears,
  setWorkcal,
  type DayOverride,
  type HolidayYear,
  type WorkcalChange,
  type WorkcalSnapshot
} from '../shared/workcal'
import { writeJsonAtomic } from './store-file'

export const CHECK_EVERY_MS = 7 * 86_400_000
export const RETRY_AFTER_FAIL_MS = 86_400_000
export const DEMAND_EVERY_MS = 86_400_000

export const HOLIDAY_SOURCES = [
  (y: number) => `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${y}.json`,
  (y: number) => `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${y}.json`
]

/** 一次 GET 的结果:拿到 JSON / 这一年还没发布(404)/ 失败(带原因)。 */
export type FetchYear = (year: number) => Promise<{ ok: true; json: unknown } | { ok: false; notFound: boolean; error: string }>

interface Meta {
  checkedAt?: string
  checkError?: string
  changes: WorkcalChange[]
  /** year → 上次按需补拉的 ISO 时刻。 */
  demandAt: Record<string, string>
}

const YEAR_FILE = /^(\d{4})\.json$/

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function coerceMeta(raw: unknown): Meta {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const changes = Array.isArray(o['changes'])
    ? (o['changes'] as unknown[])
        .filter(
          (c): c is WorkcalChange =>
            !!c &&
            typeof c === 'object' &&
            Number.isInteger((c as WorkcalChange).year) &&
            ((c as WorkcalChange).kind === 'added' || (c as WorkcalChange).kind === 'updated') &&
            typeof (c as WorkcalChange).at === 'string'
        )
        .slice(0, MAX_CHANGES)
    : []
  const demandAt: Record<string, string> = {}
  if (o['demandAt'] && typeof o['demandAt'] === 'object') {
    for (const [k, v] of Object.entries(o['demandAt'] as Record<string, unknown>)) if (/^\d{4}$/.test(k) && typeof v === 'string') demandAt[k] = v
  }
  return {
    ...(typeof o['checkedAt'] === 'string' ? { checkedAt: o['checkedAt'] } : {}),
    ...(typeof o['checkError'] === 'string' ? { checkError: o['checkError'] } : {}),
    changes,
    demandAt
  }
}

/**
 * 节假日表的仓库。纯 fs + 注入的 fetch / 时钟 —— electron 那一层只负责给路径、接广播(见文件尾)。
 */
export function createHolidayStore(opts: {
  /** userData/holidays-cn */
  dir: string
  /** userData/holidays-overrides.json */
  overridesPath: string
  /** 内置种子目录(找不到给 null)。 */
  bundleDir: string | null
  fetchYear: FetchYear
  now?: () => number
  /** 表变了(合并出新年份 / 覆盖改了 / 检查状态变了)。 */
  onChange?: (snap: WorkcalSnapshot) => void
}) {
  const now = opts.now ?? Date.now
  const metaPath = join(opts.dir, 'meta.json')
  let years: HolidayYear[] = []
  let overrides: Record<string, DayOverride> = {}
  let meta: Meta = { changes: [], demandAt: {} }
  let inflight: Promise<WorkcalSnapshot> | null = null

  const snapshot = (): WorkcalSnapshot => ({
    years,
    overrides,
    changes: meta.changes,
    ...(meta.checkedAt ? { checkedAt: meta.checkedAt } : {}),
    ...(meta.checkError ? { checkError: meta.checkError } : {})
  })
  const publish = (): WorkcalSnapshot => {
    const s = snapshot()
    setWorkcal(s)
    opts.onChange?.(s)
    return s
  }

  /** 读盘(启动一次)。种子里有、userData 没有的年份先拷进来。 */
  function load(): WorkcalSnapshot {
    mkdirSync(opts.dir, { recursive: true })
    if (opts.bundleDir && existsSync(opts.bundleDir)) {
      for (const name of readdirSync(opts.bundleDir)) {
        if (!YEAR_FILE.test(name)) continue
        const dest = join(opts.dir, name)
        if (existsSync(dest)) continue
        // 种子本身也要是一份读得懂的年文件 —— 坏的不拷(否则那一年会被当成「有表」却是空的)。
        if (!coerceHolidayYear(readJsonFile(join(opts.bundleDir, name)))) continue
        try {
          copyFileSync(join(opts.bundleDir, name), dest)
        } catch {
          /* 拷不进去就下次再说,不挡启动 */
        }
      }
    }
    const ys: HolidayYear[] = []
    for (const name of readdirSync(opts.dir)) {
      const m = YEAR_FILE.exec(name)
      if (!m) continue
      const y = coerceHolidayYear(readJsonFile(join(opts.dir, name)))
      // 文件名和内容的年份要对得上;对不上的当坏文件跳过。
      if (y && y.year === Number(m[1]) && y.days.length) ys.push(y)
    }
    years = ys.sort((a, b) => a.year - b.year)
    overrides = coerceOverrides(readJsonFile(opts.overridesPath))
    meta = coerceMeta(readJsonFile(metaPath))
    return publish()
  }

  /** 拉一组年份、合并、写变了的那几年。失败不抛,记进 checkError。 */
  async function refresh(want: readonly number[]): Promise<WorkcalSnapshot> {
    if (inflight) return inflight
    inflight = (async () => {
      const remote: HolidayYear[] = []
      const errors: string[] = []
      for (const y of [...new Set(want)]) {
        const r = await opts.fetchYear(y)
        if (!r.ok) {
          if (!r.notFound) errors.push(`${y}: ${r.error}`)
          continue
        }
        const parsed = coerceHolidayYear(r.json)
        if (!parsed || parsed.year !== y) {
          errors.push(`${y}: 返回的不是 ${y} 年的数据`)
          continue
        }
        remote.push(parsed)
      }
      const { years: next, changed } = mergeHolidayYears(years, remote)
      const at = new Date(now()).toISOString()
      for (const c of changed) {
        const y = next.find((x) => x.year === c.year) as HolidayYear
        writeJsonAtomic(join(opts.dir, `${c.year}.json`), y)
      }
      years = next
      meta = {
        ...meta,
        checkedAt: at,
        changes: [...changed.map((c) => ({ ...c, at })), ...meta.changes].slice(0, MAX_CHANGES)
      }
      if (errors.length) meta.checkError = errors.join(';')
      else delete meta.checkError
      writeJsonAtomic(metaPath, meta)
      return publish()
    })()
    try {
      return await inflight
    } finally {
      inflight = null
    }
  }

  /** 今年 + 明年。 */
  const defaultYears = (): number[] => {
    const y = new Date(now()).getFullYear()
    return [y, y + 1]
  }

  /** 到期了吗(上次成功 7 天、失败 1 天)。 */
  function due(): boolean {
    if (!meta.checkedAt) return true
    const last = Date.parse(meta.checkedAt)
    if (!Number.isFinite(last)) return true
    return now() - last >= (meta.checkError ? RETRY_AFTER_FAIL_MS : CHECK_EVERY_MS)
  }

  /** 到期才拉;没到期原样回快照。 */
  async function refreshIfDue(): Promise<WorkcalSnapshot> {
    return due() ? refresh(defaultYears()) : snapshot()
  }

  /**
   * 看板翻到了没收录的年份 —— 补拉一次那一年(连同今年 / 明年)。同一年一天最多一次,
   * 已经有表的年份直接跳过。
   */
  async function ensureYear(year: unknown): Promise<WorkcalSnapshot> {
    const y = Number(year)
    if (!Number.isInteger(y) || y < 1990 || y > 2200) return snapshot()
    if (years.some((x) => x.year === y)) return snapshot()
    const last = Date.parse(meta.demandAt[String(y)] ?? '')
    if (Number.isFinite(last) && now() - last < DEMAND_EVERY_MS) return snapshot()
    meta = { ...meta, demandAt: { ...meta.demandAt, [String(y)]: new Date(now()).toISOString() } }
    return refresh([...defaultYears(), y])
  }

  /** 人手标一天:`off` true 休息 / false 上班;`null` = 去掉覆盖。 */
  function setOverride(date: unknown, value: unknown): WorkcalSnapshot {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return snapshot()
    const next = { ...overrides }
    if (value === null) delete next[date]
    else {
      const v = coerceOverrides({ [date]: value })[date]
      if (!v) return snapshot()
      next[date] = v
    }
    overrides = next
    writeJsonAtomic(opts.overridesPath, overrides)
    return publish()
  }

  return { load, refresh, refreshIfDue, ensureYear, setOverride, snapshot, due }
}

export type HolidayStore = ReturnType<typeof createHolidayStore>

/** 全局 fetch(undici,不走 net.fetch —— 后者会写 userData/Cache,见 html-preview.ts)按源顺序试。 */
export function makeFetchYear(fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): FetchYear {
  return async (year) => {
    let lastErr = ''
    let notFound = 0
    for (const src of HOLIDAY_SOURCES) {
      try {
        const r = await fetchImpl(src(year), { signal: AbortSignal.timeout(timeoutMs) })
        if (r.status === 404) {
          notFound++
          continue
        }
        if (!r.ok) {
          lastErr = `HTTP ${r.status}`
          continue
        }
        return { ok: true, json: await r.json() }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err)
      }
    }
    // 所有源都 404 = 这一年还没发布,不是错误;有一个源是 404、另一个网络失败,也按没发布算
    // (能回 404 的那个源是通的,它说没有就是没有)。
    if (notFound > 0) return { ok: false, notFound: true, error: '' }
    return { ok: false, notFound: false, error: lastErr || '未知错误' }
  }
}

/**
 * 内置种子的候选路径:dev 是仓库根的 resources/,打包后是
 * process.resourcesPath 下(extraResources 拷进去的)。
 */
export function holidayBundleSearchPaths(opts: { appPath: string; resourcesPath: string; packaged: boolean }): string[] {
  const dev = join(opts.appPath, 'resources/holidays-cn')
  const packed = join(opts.resourcesPath, 'holidays-cn')
  return opts.packaged ? [packed, dev] : [dev, packed]
}

// ── electron 那一层 ─────────────────────────────────────────────────────────

let store: HolidayStore | null = null
let timer: ReturnType<typeof setInterval> | null = null

/** 启动:读盘(同步)+ 稍后按需刷新 + 每 6 小时看一眼到没到期(app 一开好几天的情况)。 */
export function initHolidays(broadcast: (snap: WorkcalSnapshot) => void): HolidayStore {
  if (store) return store
  const { app } = require('electron') as typeof import('electron')
  const ud = app.getPath('userData')
  const bundleDir =
    holidayBundleSearchPaths({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath ?? '', packaged: app.isPackaged }).find((p) =>
      existsSync(p)
    ) ?? null
  store = createHolidayStore({
    dir: join(ud, 'holidays-cn'),
    overridesPath: join(ud, 'holidays-overrides.json'),
    bundleDir,
    fetchYear: makeFetchYear(),
    onChange: broadcast
  })
  try {
    store.load()
  } catch (err) {
    console.error('[holidays] 读盘失败,按周末规则跑:', err)
  }
  const s = store
  // 启动 30s 后再联网:别和启动抢。
  setTimeout(() => void s.refreshIfDue(), 30_000).unref?.()
  timer = setInterval(() => void s.refreshIfDue(), 6 * 3_600_000)
  timer.unref?.()
  return store
}

export function holidayStore(): HolidayStore | null {
  return store
}
