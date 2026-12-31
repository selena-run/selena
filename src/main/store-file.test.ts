// sidecar 落盘底座。这里钉的是 设计文档 P0-2 那条**不变式**:
//
//   盘上永远只有"旧的完整内容"或"新的完整内容"两种状态,不存在半截。
//
// 为什么这条最重要:原实现是 `writeFileSync`(用 'w' 打开 = 先截断到 0 再写),而这个进程
// **会在任意时刻硬退**(uncaughtException → app.exit(1) 是无条件的)。322 KB 的
// selena-state.json 写到一半死掉,盘上就是空的/半截的,而读路径的降级会把它安静地变成
// "首次启动" —— 用户看到的是"我的对话全没了",日志里一个字都没有。
//
// 真读写磁盘,不桩 fs:要验的就是文件系统层面的性质,桩掉等于不测。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
  mkdirSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import {
  createWriter,
  flushAllStores,
  isExternallyChanged,
  LOCK_BUSY,
  readJson,
  resetStoreRegistry,
  setStoreErrorReporter,
  tmpPathFor,
  watchExternal,
  withMergeLock,
  writeFileAtomic,
  writeFileAtomicAsync,
  writeJsonAtomic
} from './store-file'

let dir = ''
const p = (name = 'x.json'): string => join(dir, name)
const idn = (raw: unknown): unknown => raw

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'selena-storefile-'))
  resetStoreRegistry()
  setStoreErrorReporter(() => {})
  vi.useRealTimers()
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('writeJsonAtomic — 原子性', () => {
  it('写成功后内容完整可解析', () => {
    expect(writeJsonAtomic(p(), { a: 1, b: '你好' })).toBe(true)
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ a: 1, b: '你好' })
  })

  it('**核心不变式**:写完不留任何 .tmp —— 盘上只有最终文件', () => {
    for (let i = 0; i < 20; i++) writeJsonAtomic(p(), { i })
    expect(readdirSync(dir)).toEqual(['x.json'])
  })

  it('**中转文件带进程号** —— 两个实例写同一份 sidecar 时不会互相抢走对方的 .tmp', () => {
    // 2026-08-17 的双实例探针现场:两边都叫 `tasks.json.tmp` 时,A 的 rename 把 B 的中转文件
    // 搬走了,B 的 rename 撞 ENOENT → 那次改动静默消失(B 内存里有,盘上没有)。
    expect(tmpPathFor(p())).toContain(String(process.pid))
    expect(tmpPathFor(p())).not.toBe(`${p()}.tmp`)
  })

  it('**核心不变式**:覆盖写到一半失败时,旧内容原封不动(不会被截断)', () => {
    writeJsonAtomic(p(), { good: '这是旧的完整内容' })
    const before = readFileSync(p(), 'utf8')

    // 造一个写必失败的场景:把 .tmp 的位置占成一个**目录**,openSync 就打不开它。
    // 真实世界里对应的是磁盘满 / 权限 / IO 错误 —— 无论哪种,rename 都不会发生。
    mkdirSync(tmpPathFor(p()), { recursive: true })
    expect(writeJsonAtomic(p(), { bad: '这份不该落盘' })).toBe(false)

    expect(readFileSync(p(), 'utf8')).toBe(before) // ← 旧内容一字未动
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ good: '这是旧的完整内容' })
  })

  it('失败时会喊一声(不再是静默的空 catch)', () => {
    const seen: string[] = []
    setStoreErrorReporter((path) => seen.push(path))
    mkdirSync(tmpPathFor(p()), { recursive: true })
    writeJsonAtomic(p(), { x: 1 })
    expect(seen).toEqual([p()])
  })

  it('pretty=false 落紧凑格式(memory.json 靠它省 30% 体积)', () => {
    writeJsonAtomic(p(), { a: 1 }, false)
    expect(readFileSync(p(), 'utf8')).toBe('{"a":1}')
    writeJsonAtomic(p(), { a: 1 }, true)
    expect(readFileSync(p(), 'utf8')).toContain('\n  ')
  })

  it('父目录不存在时自己建', () => {
    const deep = join(dir, 'a', 'b', 'c.json')
    expect(writeJsonAtomic(deep, { ok: true })).toBe(true)
    expect(JSON.parse(readFileSync(deep, 'utf8'))).toEqual({ ok: true })
  })

  it('永不抛 —— 路径完全不可写也只返回 false', () => {
    expect(() => writeJsonAtomic(join(dir, 'no-such-dir\0bad', 'x.json'), {})).not.toThrow()
  })
})

describe('writeFileAtomic — 二进制', () => {
  it('Buffer 原样落盘(图片走这条:文件名是内容的 sha256)', () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10])
    expect(writeFileAtomic(p('img.png'), buf)).toBe(true)
    expect(readFileSync(p('img.png')).equals(buf)).toBe(true)
    expect(readdirSync(dir)).toEqual(['img.png']) // 无 .tmp 残留
  })
})

describe('readJson — 坏文件要留痕,不能和"没有文件"混为一谈', () => {
  it('文件不存在 → 走 coerce(null),**不**留 .corrupt(那是正常的首次启动)', () => {
    const out = readJson(p(), (raw) => (raw === null ? { def: true } : raw))
    expect(out).toEqual({ def: true })
    expect(existsSync(`${p()}.corrupt`)).toBe(false)
  })

  it('文件存在但解析不了 → 降级 + **另存为 .corrupt** + 喊一声', () => {
    writeFileSync(p(), '{ 这不是 JSON')
    const seen: string[] = []
    setStoreErrorReporter((path) => seen.push(path))

    const out = readJson(p(), (raw) => (raw === null ? { def: true } : raw))
    expect(out).toEqual({ def: true }) // 仍然降级,不崩
    expect(readFileSync(`${p()}.corrupt`, 'utf8')).toBe('{ 这不是 JSON') // 捞得回来
    expect(seen).toEqual([p()]) // 留了痕
  })

  it('正常文件原样 coerce', () => {
    writeJsonAtomic(p(), { n: 42 })
    expect(readJson(p(), idn)).toEqual({ n: 42 })
  })

  it('coerce 自己抛异常也不炸(当成坏文件降级)', () => {
    writeJsonAtomic(p(), { n: 1 })
    let calls = 0
    const out = readJson(p(), () => {
      calls++
      if (calls === 1) throw new Error('coerce 炸了')
      return { fallback: true }
    })
    expect(out).toEqual({ fallback: true })
  })
})

describe('createWriter — 去抖 + 注册表 + flush', () => {
  it('去抖:连打 5 次只落一次盘,内容是最后一次的值', async () => {
    let v = 0
    const w = createWriter(p, () => ({ v }), { debounceMs: 30 })
    for (let i = 1; i <= 5; i++) {
      v = i
      w.schedule()
    }
    expect(existsSync(p())).toBe(false) // 还没到点
    await new Promise((r) => setTimeout(r, 80))
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ v: 5 })
  })

  it('getValue 在**写的那一刻**取值,不是 schedule 的那一刻', async () => {
    let v = 'old'
    const w = createWriter(p, () => ({ v }), { debounceMs: 30 })
    w.schedule()
    v = 'new' // 去抖窗口内又改了
    await new Promise((r) => setTimeout(r, 80))
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ v: 'new' })
  })

  it('flush 立刻同步写掉待写内容,并清掉 dirty', () => {
    const w = createWriter(p, () => ({ x: 1 }), { debounceMs: 10_000 })
    w.schedule()
    expect(w.dirty).toBe(true)
    w.flush()
    expect(w.dirty).toBe(false)
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ x: 1 })
  })

  it('没有待写内容时 flush 是 no-op(不会平白多写一次)', () => {
    const w = createWriter(p, () => ({ x: 1 }), { debounceMs: 10_000 })
    w.flush()
    expect(existsSync(p())).toBe(false)
  })

  it('**核心**:flushAllStores 刷掉所有 store —— 这就是「Cmd+Q 不丢最后 250ms」', () => {
    const a = createWriter(() => p('a.json'), () => ({ a: 1 }), { debounceMs: 10_000 })
    const b = createWriter(() => p('b.json'), () => ({ b: 2 }), { debounceMs: 10_000 })
    a.schedule()
    b.schedule()
    expect(existsSync(p('a.json'))).toBe(false)

    flushAllStores() // ← app.on('before-quit') 里的那一下

    expect(JSON.parse(readFileSync(p('a.json'), 'utf8'))).toEqual({ a: 1 })
    expect(JSON.parse(readFileSync(p('b.json'), 'utf8'))).toEqual({ b: 2 })
  })

  it('dispose:排着的去抖作废,之后 schedule / flush / flushAllStores 都不再写', async () => {
    const w = createWriter(p, () => ({ x: 1 }), { debounceMs: 20 })
    w.schedule()
    expect(w.dirty).toBe(true)
    w.dispose()
    expect(w.dirty).toBe(false)
    await new Promise((r) => setTimeout(r, 60))
    expect(existsSync(p())).toBe(false)
    w.schedule()
    w.flush()
    flushAllStores()
    await new Promise((r) => setTimeout(r, 60))
    expect(existsSync(p())).toBe(false)
  })

  it('dispose 只摘掉自己:注册表里别的 writer 照常被 flushAllStores 刷', () => {
    const gone = createWriter(() => p('gone.json'), () => ({ g: 1 }), { debounceMs: 10_000 })
    const kept = createWriter(() => p('kept.json'), () => ({ k: 1 }), { debounceMs: 10_000 })
    gone.schedule()
    kept.schedule()
    gone.dispose()
    flushAllStores()
    expect(existsSync(p('gone.json'))).toBe(false)
    expect(JSON.parse(readFileSync(p('kept.json'), 'utf8'))).toEqual({ k: 1 })
  })

  it('一个 store 刷失败不挡住其它的', () => {
    const bad = createWriter(() => p('bad.json'), () => { throw new Error('取值就炸') }, { debounceMs: 10_000 })
    const good = createWriter(() => p('good.json'), () => ({ ok: 1 }), { debounceMs: 10_000 })
    bad.schedule()
    good.schedule()
    expect(() => flushAllStores()).not.toThrow()
    expect(JSON.parse(readFileSync(p('good.json'), 'utf8'))).toEqual({ ok: 1 })
  })

  it('beforeWrite 在写盘前跑(tasks 用它盖 heartbeatAt)', () => {
    const snap: { h: string | null } = { h: null }
    const w = createWriter(p, () => snap, {
      debounceMs: 10_000,
      beforeWrite: () => {
        snap.h = 'stamped'
      }
    })
    w.schedule()
    w.flush()
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ h: 'stamped' })
  })

  it('beforeWrite 抛异常也不挡住落盘', () => {
    const w = createWriter(p, () => ({ x: 1 }), {
      debounceMs: 10_000,
      beforeWrite: () => {
        throw new Error('boom')
      }
    })
    w.schedule()
    expect(() => w.flush()).not.toThrow()
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ x: 1 })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 跨实例:调试版和打包版共用同一个 userData(app.getName() 两边都是 "selena"),
// 同一份 sidecar 被两个进程各拿一份内存快照。这一组钉的就是「认得出别人的写」。
// ─────────────────────────────────────────────────────────────────────────────

describe('isExternallyChanged — 分得清"我写的"和"别人写的"', () => {
  it('从没读过也没写过的文件 → false(没有基准就没有"变了")', () => {
    writeFileSync(p(), '{"外面早就有的":1}')
    expect(isExternallyChanged(p())).toBe(false)
  })

  it('自己写完 → false;别人再写 → true', () => {
    writeJsonAtomic(p(), { mine: 1 })
    expect(isExternallyChanged(p())).toBe(false)
    writeFileSync(p(), '{"theirs":1}') // ← 另一个进程
    expect(isExternallyChanged(p())).toBe(true)
  })

  // ⚠️ 两次写的内容**长度必须不一样**(2026-09-03 在 linux 上栽过):指纹是
  //    `mtimeMs:size:ino`(见 store-file.ts 那段注释)。原来这里写的是 `{"n":1}` → `{"n":2}`
  //    —— 裸 writeFileSync 不换 ino、两串又**同样是 7 字节**,于是只剩 mtimeMs 一个变量;
  //    两次写落在同一毫秒里,三元组就完全相同,`isExternallyChanged` 只能返回 false,用例红。
  //    这不是实现的 bug:store-file.ts 明写了「同一毫秒内的两次写 mtime 可能相同……真撞上了
  //    也只是漏一次,下一个 watch 事件会兜底」。所以要钉的是**指纹认得出变化**这件事,
  //    得让 size 也动,别把用例架在「这两次写会跨毫秒」这个赌注上。
  //    (上面那条用的是 writeJsonAtomic → 多行 JSON,长度天然不同,所以它一直是绿的。)
  it('readJson 也建立基准 —— 读完没人动就是 false', () => {
    writeFileSync(p(), '{"n":1}')
    readJson(p(), idn)
    expect(isExternallyChanged(p())).toBe(false)
    writeFileSync(p(), '{"n":22222}') // ← 别改回等长的值,理由见上
    expect(isExternallyChanged(p())).toBe(true)
  })

  it('文件从"不存在"变成"被别人创建出来"也算变了', () => {
    readJson(p(), idn) // 首次启动:文件不在
    expect(isExternallyChanged(p())).toBe(false)
    writeFileSync(p(), '{"别的实例建的":1}')
    expect(isExternallyChanged(p())).toBe(true)
  })

  // ⚠️ 别把下面那两句改回一句裸 `writeFileSync(p(), same)`(2026-09-03 在 linux 上栽过,
  //    5 次里红 4 次)。裸写是**原地**写:ino 不变、内容等长所以 size 不变 —— 三元组
  //    `mtimeMs:size:ino` 里就只剩 mtimeMs 一个变量了,于是这条用例实际上在赌"两次写会跨过
  //    一次时钟跳变"。而 linux 的 inode 时间戳取自**粗粒度时钟**(按 jiffy 走,不是每次写都动):
  //    实测连续两次等长原地写,**200 轮里有 190 轮 `mtimeNs` 完全相同** —— 连纳秒都救不了,
  //    所以这不是"改用 mtimeNs 就能修"的事,是这个指纹在这种写法下**真的分辨不出来**。
  //    store-file.ts 那段注释早就写明了这一点(「同一毫秒内的两次写 mtime 可能相同…真撞上了
  //    也只是漏一次,下一个 watch 事件会兜底」)—— 用例不该去钉一条实现明说了不保证的性质。
  //
  //    改成 tmp→rename 之后它就**确定**能过,而且更贴真实场景:真正会来抢这份 sidecar 的是
  //    **另一个 selena 实例**,而它走的也是 store-file 的原子写 = tmp→rename,**ino 必变**。
  //    这条用例要钉的"指纹不只看 size",在这条路径上是确定成立的。
  //    (手写 tmp+rename 而不是直接调 writeJsonAtomic,是因为后者末尾会 markSeen —— 那就把这次
  //     写记成"我写的",isExternallyChanged 当然返回 false,用例就白测了。)
  it('**内容不同但大小相同**也认得出来(只比 size 会漏掉这种)', () => {
    writeJsonAtomic(p(), { v: 1 })
    const same = readFileSync(p(), 'utf8').replace('1', '2') // 等长
    const foreignTmp = p() + '.other-instance.tmp'
    writeFileSync(foreignTmp, same)
    renameSync(foreignTmp, p()) // ← 另一个实例的原子写
    expect(isExternallyChanged(p())).toBe(true)
  })
})

describe('createWriter 的 rebase — 别把对方的写整份盖掉', () => {
  it('盘上被别人改过 → 写盘前先调 rebase(且在 beforeWrite 之前)', () => {
    const order: string[] = []
    let value: unknown = { mine: 1 }
    const w = createWriter(p, () => value, {
      debounceMs: 10_000,
      rebase: () => {
        order.push('rebase')
        // 真实的 store 在这儿读盘合并;这里直接模拟合并结果
        const theirs = JSON.parse(readFileSync(p(), 'utf8'))
        value = { ...theirs, mine: 1 }
      },
      beforeWrite: () => order.push('beforeWrite')
    })

    writeJsonAtomic(p(), { seed: 0 }) // 自己写的一版,建立基准
    writeFileSync(p(), '{"theirs":1}') // 另一个进程插了一脚
    w.schedule()
    w.flush()

    expect(order).toEqual(['rebase', 'beforeWrite'])
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ theirs: 1, mine: 1 }) // 两边都在
  })

  it('没人动过盘 → 根本不调 rebase(常态零开销)', () => {
    let called = 0
    const w = createWriter(p, () => ({ x: 1 }), { debounceMs: 10_000, rebase: () => called++ })
    writeJsonAtomic(p(), { x: 0 })
    w.schedule()
    w.flush()
    expect(called).toBe(0)
  })

  it('**写失败不再静默丢掉**:去抖路径下会自己再试一次', async () => {
    // 等第一次失败真的发生就撤障碍,别按钟点猜:总共只写 3 次,机器一卡重试先用完,就等不到它自己救回来了
    const failed = vi.fn()
    setStoreErrorReporter(failed)
    const w = createWriter(p, () => ({ v: ' 要落盘的' }), { debounceMs: 100 })
    mkdirSync(tmpPathFor(p()), { recursive: true }) // 让第一次写必失败
    w.schedule()
    await vi.waitFor(() => expect(failed).toHaveBeenCalled(), { timeout: 5000, interval: 5 })
    expect(existsSync(p())).toBe(false) // 第一次确实失败了
    rmSync(tmpPathFor(p()), { recursive: true, force: true }) // 障碍消失(瞬时失败的样子)
    await vi.waitFor(() => expect(existsSync(p())).toBe(true), { timeout: 5000, interval: 5 })
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ v: ' 要落盘的' }) // ← 重试把它救回来了
  })

  it('一直写不进去也不会无限重排(有限次之后收手)', async () => {
    const seen: string[] = []
    setStoreErrorReporter((path) => seen.push(path))
    const w = createWriter(p, () => ({ v: 1 }), { debounceMs: 20 })
    mkdirSync(tmpPathFor(p()), { recursive: true }) // 永远写不进去
    w.schedule()
    await new Promise((r) => setTimeout(r, 300))
    const settled = seen.length
    expect(settled).toBeLessThanOrEqual(4) // 首次 + 至多两次重试 + 一句"停手了"的结局
    await new Promise((r) => setTimeout(r, 200))
    expect(seen.length).toBe(settled) // 收手了,没留一个永远重排的 timer
    expect(w.dirty).toBe(true) // ……但内容确实还没落盘,dirty 不许撒谎
  })

  // 以前收手时 timer 清零 ⇒ dirty=false ⇒ 退出前 flushAllStores 直接跳过它:
  // 磁盘恢复了,这版改动也再没机会写下去,Cmd+Q 就丢了。
  it('**重试耗尽后,退出前的 flush 仍会再写一次**', async () => {
    setStoreErrorReporter(() => {})
    const w = createWriter(p, () => ({ v: '最后那版' }), { debounceMs: 20 })
    mkdirSync(tmpPathFor(p()), { recursive: true })
    w.schedule()
    await new Promise((r) => setTimeout(r, 300)) // 重试全部耗尽
    expect(existsSync(p())).toBe(false)
    rmSync(tmpPathFor(p()), { recursive: true, force: true }) // 磁盘恢复
    flushAllStores() // Cmd+Q
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ v: '最后那版' })
    expect(w.dirty).toBe(false)
  })

  // 这一条钉的是**丢数据**的那个失效模式,不是"写失败"本身:
  // `base`(三方合并的共同祖先)一度是在 `beforeWrite` 里推进的 —— 也就是**写出去之前**。
  // 于是一次失败的写会把「盘上根本没有的内容」记成祖先,下一轮合并看到"祖先里有、盘上没有",
  // 判定就是**「对方删的」→ 删掉**。用户那边看到的是:建了一条待办,过几秒自己没了。
  it('★ 写失败**不能**推进合并祖先 —— 否则下一轮会把它当"对方删的"抹掉', async () => {
    const failed = vi.fn()
    setStoreErrorReporter(failed)
    let ancestor: unknown = null
    const value = { items: ['我的'] }
    const w = createWriter(p, () => value, {
      debounceMs: 20,
      afterWrite: () => {
        ancestor = JSON.parse(JSON.stringify(value))
      }
    })
    mkdirSync(tmpPathFor(p()), { recursive: true }) // 这次写必失败
    w.schedule()
    await vi.waitFor(() => expect(failed).toHaveBeenCalled(), { timeout: 5000, interval: 5 })
    expect(existsSync(p())).toBe(false)
    expect(ancestor).toBeNull() // ← 写没成,祖先一步都不许往前挪
    rmSync(tmpPathFor(p()), { recursive: true, force: true })
    w.flush() // 重试还排着、或者已经用完,都会再写一次
    expect(ancestor).toEqual({ items: ['我的'] }) // 写成了才推进
  })

  it('afterWrite 自己炸了不影响"这次写成功了"', () => {
    const w = createWriter(p, () => ({ x: 1 }), {
      debounceMs: 10_000,
      afterWrite: () => {
        throw new Error('钩子炸了')
      }
    })
    w.schedule()
    expect(() => w.flush()).not.toThrow()
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ x: 1 })
  })

  it('rebase 自己炸了也照写不误(丢一点合并,总好过完全写不下去)', () => {
    const w = createWriter(p, () => ({ x: 1 }), {
      debounceMs: 10_000,
      rebase: () => {
        throw new Error('合并炸了')
      }
    })
    writeJsonAtomic(p(), { x: 0 })
    // ⚠️ 对方这一笔必须和上面那版**字节数不同**。指纹是 `mtimeMs:size:ino`:原地覆写 ino 不变,
    //    `{"theirs":1}` 和 pretty 的 `{ x: 0 }` 恰好都是 12 字节,两次写落在同一个时间戳上时
    //    指纹完全相同 → 不认为"盘被别人动过" → rebase 根本不跑 → 下面 [store:rebase] 那条断言红
    //    (2026-10-31 全量 verify 撞到,单跑 1/21)。字节数不同就由构造保证一定认得出。
    writeFileSync(p(), '{"theirs":1,"pad":true}')
    expect(isExternallyChanged(p()), '前提:盘必须被认作"别人动过",否则这条测的不是 rebase').toBe(true)
    w.schedule()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => w.flush()).not.toThrow()
      // R4:照写不误 = 对端那次改动被盖掉了。这是真丢东西,日志里必须留一条(带文件名)。
      const logged = warn.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
      expect(logged).toContain('[store:rebase]')
      expect(logged).toContain('合并炸了')
    } finally {
      warn.mockRestore()
    }
    expect(JSON.parse(readFileSync(p(), 'utf8'))).toEqual({ x: 1 })
  })
})

// 跨进程互斥本身(真的两个进程抢同一份文件)在 `e2e/store-lock-probe.mjs` 里压 —— 单测跑在
// 一个进程里,`openSync(lock,'wx')` 对自己不会失败,这里只能钉**接口契约**:占着时返回
// LOCK_BUSY 且不跑 fn、释放后能再拿到、陈旧锁抢得过来、以及 writer 撞锁时的行为。
describe('withMergeLock — 拿不到锁就退开,绝不悄悄往下写', () => {
  it('锁被占着 → 返回 LOCK_BUSY,而且 fn 一次都没跑', () => {
    writeFileSync(`${p()}.lock`, '') // 模拟别的进程持着(mtime 是现在,不算陈旧)
    let ran = 0
    const r = withMergeLock(p(), () => ++ran, 20)
    expect(r).toBe(LOCK_BUSY)
    expect(ran).toBe(0) // ← 这条是要害:降级发生在调用方,不在这儿
  })

  it('拿到锁时跑 fn、把返回值带出来,收工后锁文件不留', () => {
    const r = withMergeLock(p(), () => '结果')
    expect(r).toBe('结果')
    expect(existsSync(`${p()}.lock`)).toBe(false)
  })

  it('fn 抛了也要把锁还回去(否则一次异常锁死到 3 秒陈旧超时)', () => {
    expect(() =>
      withMergeLock(p(), () => {
        throw new Error('炸')
      })
    ).toThrow()
    expect(existsSync(`${p()}.lock`)).toBe(false)
  })

  it('★ 陈旧锁抢得过来 —— 持有者被 SIGKILL 时锁文件会永远留在盘上', () => {
    writeFileSync(`${p()}.lock`, '')
    // 把它做旧到超过 LOCK_STALE_MS(3s)
    utimesSync(`${p()}.lock`, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000))
    let ran = 0
    expect(withMergeLock(p(), () => ++ran, 20)).not.toBe(LOCK_BUSY)
    expect(ran).toBe(1)
  })

  it('writer 撞上别人的锁:**不写、不算失败**,排到下一个去抖窗口再来', async () => {
    let writes = 0
    const w = createWriter(p, () => ({ v: ++writes }), { debounceMs: 20, rebase: () => {} })
    writeFileSync(`${p()}.lock`, '') // 对面正持着
    w.schedule()
    await new Promise((r) => setTimeout(r, 120))
    expect(existsSync(p())).toBe(false) // 一个字节都没写出去
    expect(w.dirty).toBe(true) // 改动还在手里,timer 还排着
    rmSync(`${p()}.lock`, { force: true }) // 对面写完了
    await new Promise((r) => setTimeout(r, 200))
    expect(existsSync(p())).toBe(true) // ← 自己醒过来补上了
  })
})

describe('watchExternal — 别人写了要喊一声,自己写不许喊', () => {
  const settle = (ms = 400): Promise<void> => new Promise((r) => setTimeout(r, ms))

  // ⚠️ 下面这两件事都是 2026-09-04 在 mac 上踩出来的(那台机器上这一组 5 次红 2 次,而 Linux
  //    容器里 5 次全绿 —— 因为两边的 `fs.watch` 后端根本不是一个东西:Linux 是 inotify,
  //    **建立即生效**;macOS 是 FSEvents,**流的建立是异步的**,而且事件投递还带合并延迟)。
  //
  //  ① `armed()` —— 挂上 watcher 之后要等它**真的开始收事件**再写。原来是挂上立刻写,于是
  //     在 mac 上有一定概率整个事件就丢了,回调永远不来。更坏的是:这一组里有三条断言的是
  //     `hits === 0`,watcher 没挂上的话它们**照样绿** —— 也就是说它们可能一直在空转,而
  //     空转的测试比没有测试更糟(它会让人以为这条界线有人守着)。
  //  ② `until()` —— 等"回调来了"这件事本身,而不是等一个拍脑袋的固定时长。固定 400ms 在
  //     Linux 上绰绰有余,在满载的 mac 上不够;而把它一路加大的代价是每条测试都白等。
  //     等条件成立、然后**再等一拍**确认不会多喊,两个方向都钉住了。
  const armed = (): Promise<void> => settle(300)
  const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
    const t0 = Date.now()
    while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20))
  }

  it('别的进程改了文件 → 回调触发一次', async () => {
    writeJsonAtomic(p(), { v: 0 })
    let hits = 0
    // ⚠️ 回调里**必须跟着重读一次**,这不是为了让测试变绿 —— 这是生产里真实发生的事(store
    //    收到通知就重读并广播),而且「一次外部改动只喊一次」这个性质**完全靠它**:
    //    `fire()` 的判据是 `isExternallyChanged()`,比的是 `readJson`/`writeJsonAtomic` 记下
    //    的指纹(store-file.ts:292 在**读之前**就 markSeen)。回调不重读 ⇒ 指纹永远停在旧值
    //    ⇒ 判据恒为真 ⇒ 而去抖是**前沿锁**(:121 `if (timer) return`),`fire()` 跑完就把
    //    timer 置空,于是 FSEvents 每多投递一批就**再喊一次**。
    //    2026-09-04 在 mac 上正是这么红的(`expected 2 to be 1`),而 Linux 那边**恒绿是因为
    //    inotify 一次写只出一个事件** —— 绿的是运气,不是判据。原先那版把重读这一环省了,
    //    于是断言的是一件在 macOS 上根本不成立的事。
    const stop = watchExternal(
      p(),
      () => {
        hits++
        readJson(p(), (r) => r)
      },
      30
    )
    try {
      await armed()
      writeFileSync(p(), '{"v":1}')
      await until(() => hits >= 1)
      await settle() // 再等一拍:确认它不会**多**喊
      expect(hits).toBe(1)
    } finally {
      stop()
    }
  })

  it('**自己**写盘不触发回调(否则每次落盘都自我唤醒一轮重读)', async () => {
    writeJsonAtomic(p(), { v: 0 })
    let hits = 0
    const stop = watchExternal(p(), () => hits++, 30)
    try {
      await armed()
      writeJsonAtomic(p(), { v: 1 }) // 走原子写 → 会记指纹
      writeJsonAtomic(p(), { v: 2 })
      await settle()
      expect(hits).toBe(0)
    } finally {
      stop()
    }
  })

  it('同目录里**别的** sidecar 变了不关我事', async () => {
    writeJsonAtomic(p(), { v: 0 })
    let hits = 0
    const stop = watchExternal(p(), () => hits++, 30)
    try {
      await armed()
      writeFileSync(p('别人的.json'), '{"v":1}')
      await settle()
      expect(hits).toBe(0)
    } finally {
      stop()
    }
  })

  it('停了之后不再喊', async () => {
    writeJsonAtomic(p(), { v: 0 })
    let hits = 0
    // 这条**故意不等 armed()**:它验的是"停了之后",而 stop 是当场生效的(clearTimeout +
    // watcher.close),跟 FSEvents 挂没挂上无关。等了反而没意义。
    watchExternal(p(), () => hits++, 30)()
    writeFileSync(p(), '{"v":1}')
    await settle()
    expect(hits).toBe(0)
  })

  it('目录不存在也不抛(降级成不侦测)', () => {
    expect(() => watchExternal(join(dir, 'no', 'such', 'x.json'), () => {})()).not.toThrow()
  })
})

// ── async 档(2026-12-15:selena-state.json 20MB 的同步写 + fsync 每次切 tab 堵主线程 100ms+)──
//
// 要钉的是「异步」带进来的三种新时序:在途时又改了、在途时退出(同步 flush)、在途时失败。
// 每一种出错的样子都是**旧内容盖掉新内容**或者**最后一版没落盘**,而且都不报错。
describe('createWriter async 档 —— 在途写和新改动/退出 flush 的先后', () => {
  const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
    const t0 = Date.now()
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('等超时')
      await new Promise((r) => setTimeout(r, 5))
    }
  }
  const read = (): unknown => JSON.parse(readFileSync(p(), 'utf8'))

  it('去抖到点后异步落盘;落完 dirty 归零、不留中转文件', async () => {
    const w = createWriter(p, () => ({ n: 1 }), { debounceMs: 10, async: true })
    w.schedule()
    expect(w.dirty).toBe(true)
    await until(() => existsSync(p()) && !w.dirty)
    expect(read()).toEqual({ n: 1 })
    expect(readdirSync(dir)).toEqual(['x.json'])
  })

  it('在途时又 schedule:在途的落完再写一次,盘上是**最新**那版', async () => {
    let v = { n: 1 }
    const w = createWriter(p, () => v, { debounceMs: 5, async: true })
    w.schedule()
    await new Promise((r) => setTimeout(r, 7)) // 去抖已到点,这次写多半在途
    v = { n: 2 }
    w.schedule()
    await until(() => !w.dirty)
    expect(read()).toEqual({ n: 2 })
  })

  it('★ 在途时退出(同步 flush):flush 写的新版不会被随后落地的旧版盖回去', async () => {
    let v: { n: number; pad: string } = { n: 1, pad: 'x'.repeat(2_000_000) } // 大一点,保证 flush 时它还在途
    const w = createWriter(p, () => v, { debounceMs: 1, async: true })
    w.schedule()
    await new Promise((r) => setTimeout(r, 3))
    v = { n: 2, pad: '' }
    w.flush()
    expect(read()).toEqual({ n: 2, pad: '' })
    await new Promise((r) => setTimeout(r, 300)) // 让在途那份落地(或被作废)
    expect(read()).toEqual({ n: 2, pad: '' })
    expect(readdirSync(dir)).toEqual(['x.json'])
  })

  it('写失败会重试;路障撤掉后最后落下去的是当时的值', async () => {
    const errs: unknown[] = []
    setStoreErrorReporter((_p, e) => errs.push(e))
    mkdirSync(`${tmpPathFor(p())}.async`, { recursive: true }) // 中转文件位置被一个目录占着 → open 失败
    const w = createWriter(p, () => ({ ok: 1 }), { debounceMs: 20, async: true })
    w.schedule()
    await until(() => errs.length >= 1)
    rmSync(`${tmpPathFor(p())}.async`, { recursive: true, force: true })
    await until(() => existsSync(p()) && !w.dirty)
    expect(read()).toEqual({ ok: 1 })
  })

  it('★ dispose 时有一份在途:落地时作废,删掉的文件不会被它写回来(tab-cold 的 GC 靠这条)', async () => {
    const w = createWriter(p, () => ({ pad: 'x'.repeat(2_000_000) }), { debounceMs: 1, async: true })
    w.schedule()
    await new Promise((r) => setTimeout(r, 3)) // 去抖已到点,写多半在途
    w.dispose()
    rmSync(p(), { force: true }) // GC 在 dispose 之后 unlink
    await new Promise((r) => setTimeout(r, 300))
    expect(existsSync(p())).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(w.dirty).toBe(false)
  })

  it('async 不能和 rebase 同用(锁的范围拆不开)', () => {
    expect(() => createWriter(p, () => 1, { async: true, rebase: () => {} })).toThrow()
  })

  it('writeFileAtomicAsync:stillCurrent 说过期了就不 rename', async () => {
    writeFileSync(p(), '{"keep":1}')
    expect(await writeFileAtomicAsync(p(), '{"stale":1}', () => false)).toBe(true)
    expect(read()).toEqual({ keep: 1 })
    expect(readdirSync(dir)).toEqual(['x.json'])
  })
})
