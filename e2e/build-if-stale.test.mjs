// `build-if-stale.mjs` 的判据。这道闸判错的后果很特别:**没有任何断言会红** —— 探针拿旧
// bundle 跑出一片绿,而绿的是上一版代码。所以它自己必须有测试,不能靠"跑一趟看看"。
//
// 测的是纯函数 `freshVerdict` / `skewNote`,不是 `buildFreshness`:后者读真实的
// `out/.build-stamp` 和 src 的 mtime,而这个工作区常有另一个 session 在用同一份 out/ —— 让单测
// 去写那个文件/改源码时间,是拿别人正在跑的东西当夹具。
import { describe, expect, it } from 'vitest'
import { freshVerdict, skewNote } from './build-if-stale.mjs'

const NOW = 1_700_000_000_000
const base = { now: NOW, outPresent: true, newestPath: 'src/renderer/src/styles.css' }

describe('freshVerdict · out/ 是不是这份 src 的产物', () => {
  it('build 在源码之后 ⇒ fresh', () => {
    expect(freshVerdict({ ...base, srcNewest: NOW - 60_000, stamped: NOW - 30_000 }).fresh).toBe(true)
  })

  it('同一毫秒也算 fresh —— stamp 记的就是 build 前量到的那个 srcNewest', () => {
    expect(freshVerdict({ ...base, srcNewest: NOW - 60_000, stamped: NOW - 60_000 }).fresh).toBe(true)
  })

  it('源码比 build 新 ⇒ stale', () => {
    expect(freshVerdict({ ...base, srcNewest: NOW - 10_000, stamped: NOW - 30_000 }).fresh).toBe(false)
  })

  it('没有 stamp(build 失败过 / 从没 build 过)⇒ stale,哪怕 out/ 里有上一次的产物', () => {
    expect(freshVerdict({ ...base, srcNewest: NOW - 60_000, stamped: 0 }).fresh).toBe(false)
  })

  it('stamp 内容错乱(NaN)⇒ stale', () => {
    expect(freshVerdict({ ...base, srcNewest: NOW - 60_000, stamped: NaN }).fresh).toBe(false)
  })

  it('out/ 不全 ⇒ stale', () => {
    expect(freshVerdict({ ...base, outPresent: false, srcNewest: NOW - 60_000, stamped: NOW - 30_000 }).fresh).toBe(
      false
    )
  })

  it('★ stamp 落在未来 ⇒ stale,即使它「比源码新」', () => {
    // 2026-09-15 真机上的那一幕:某一刻 src 里有个文件 mtime 超前,stamp 于是记成了未来时间。
    // 此后不管源码怎么改,`stamped >= srcNewest` 都成立 —— 旧判据永远回 fresh,探针拿的是
    // 19 分钟前的 bundle,三条新断言全红,差一点就去"修"一个本来是对的实现。
    const v = freshVerdict({ ...base, srcNewest: NOW - 1_000, stamped: NOW + 480_000 })
    expect(v.fresh).toBe(false)
    expect(v.stampSkew).toBe(480_000)
  })

  it('★ 别改成"把 srcNewest 夹到 now 以内":超前的源文件必须仍然判 stale', () => {
    // 反方向的锁。夹 srcNewest 看着更省事,但那样一个被超前标记的源文件会显得比 build 还早
    // ⇒ 主动制造静默的 stale,正是要修的那个 bug 本身。
    const v = freshVerdict({ ...base, srcNewest: NOW + 300_000, stamped: NOW - 30_000 })
    expect(v.fresh).toBe(false)
    expect(v.srcSkew).toBe(300_000)
  })
})

describe('skewNote · 超前时打给人看的那一行', () => {
  it('两边都正常 ⇒ null(调用方据此决定不多打这一行)', () => {
    expect(skewNote(freshVerdict({ ...base, srcNewest: NOW - 60_000, stamped: NOW - 30_000 }))).toBeNull()
  })

  it('★ 只有 stamp 超前(源文件都正常)⇒ **不许点名任何文件**,更不许叫人去 touch', () => {
    // 今晚实测的就是这一种:写脏 stamp 的那个文件后来被覆盖了,此刻盘上没有超前的文件。
    // 这时 `newestPath` 只是"最新的那个",跟脏 stamp 毫无关系 —— 点它的名 = 让人去改一个
    // 无辜的文件。这一档人什么都不用做,重 build 自己就把 stamp 写回来了。
    const note = skewNote(freshVerdict({ ...base, srcNewest: NOW - 1_000, stamped: NOW + 480_000 }))
    expect(note).toContain('480s')
    expect(note).toContain('当脏的重 build')
    expect(note).not.toContain('touch')
    expect(note).not.toContain('src/renderer/src/styles.css')
  })

  it('源文件超前 ⇒ 点名它,并说清不 touch 的话下一趟还会重 build', () => {
    const note = skewNote(freshVerdict({ ...base, srcNewest: NOW + 300_000, stamped: NOW - 30_000 }))
    expect(note).toContain('300s')
    expect(note).toContain('touch src/renderer/src/styles.css')
    // 不说这句的话,人 touch 完还会再看见一次重 build,会以为没修好。
    expect(note).toContain('下一趟接着重 build')
  })

  it('两边都超前 ⇒ 按"源文件"那一档说(罪魁还在盘上),但把 stamp 也报出来', () => {
    const note = skewNote(freshVerdict({ ...base, srcNewest: NOW + 300_000, stamped: NOW + 480_000 }))
    expect(note).toContain('touch src/renderer/src/styles.css')
    expect(note).toContain('480s')
  })
})
