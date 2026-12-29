// 扫到的那张码认不认 —— `readPairingQr` 是扫码这条路上唯一的纯判断,所以只测它。
//
// (摄像头和解码循环没法在单测里跑;那部分由 e2e 的探针在真页面上验"扫码那颗键在、
// 按下去有取景框"。)

import { describe, it, expect } from 'vitest'
import { readPairingQr } from './scan'

const ORIGIN = 'https://10.144.8.222:7317'

describe('扫到的码认不认', () => {
  it('自家的码:取出配对码', () => {
    expect(readPairingQr(`${ORIGIN}/#p=ABCDEFGH2345JKMN`, ORIGIN)).toEqual({ ok: true, code: 'ABCDEFGH2345JKMN' })
  })

  it('小写也收(手输那条路不分大小写,扫的这条不该更严)', () => {
    expect(readPairingQr(`${ORIGIN}/#p=abcdefgh`, ORIGIN)).toEqual({ ok: true, code: 'ABCDEFGH' })
  })

  // ★ 扫到别的二维码(公交码、名片、随便一张海报)是最常发生的事 —— 得说清"这不是那张",
  //   而不是拿一段乱码去兑换然后报「配对码不对」。
  it('不是 Selena 的码:说清是哪一种', () => {
    const r = readPairingQr('https://example.com/hello', ORIGIN)
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.error).toContain('不是 Selena 的配对码')
  })

  it('压根不是 URL 也不炸', () => {
    expect(readPairingQr('随便一段文字', ORIGIN).ok).toBe(false)
  })

  // ★ 这条是这个函数存在的主要理由。令牌按 origin 存(见 net.ts ②),拿另一台电脑的码在
  //   这个页面上兑换只会得到一句「配对码不对」—— 而真正的原因是"你开错地址了"。
  //   不分开说的话,人会在配对码上白折腾很久。
  it('是别台电脑的码:指出该去哪个地址,而不是说码不对', () => {
    const r = readPairingQr('https://10.9.8.7:7317/#p=ABCDEFGH', ORIGIN)
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.error).toContain('10.9.8.7:7317')
  })

  it('同一个地址、带别的 query/路径也算自家的', () => {
    expect(readPairingQr(`${ORIGIN}/?x=1#p=ABCD`, ORIGIN)).toEqual({ ok: true, code: 'ABCD' })
  })

  // ★ 2026-10-10 电脑端在码后面接了一段 `&f=<CA 指纹>`(给原生端 fail-closed 用的,
  //   见 `src/main/phone-auth.ts` 的 `pairingUrl`)。网页端**不看**它:它的信任锚是
  //   系统证书库,不是我们存的那份 DER,没有可核的东西。
  //   这条钉的是"多出来的那一段不会把码本身吃掉" —— 正则 `[0-9A-HJKMNP-TV-Z]+` 不含 `&`,
  //   所以它在 `&` 处停住。真漏了的话症状是"扫得出来,但兑换时说码不对"。
  it('码后面跟着 &f=<指纹> 时,只取码那一段', () => {
    const fp = 'a1b2c3d4e5f60718'
    expect(readPairingQr(`${ORIGIN}/#p=ABCD&f=${fp}`, ORIGIN)).toEqual({ ok: true, code: 'ABCD' })
  })

  // ★ 前缀相同但不是同一个源(`…:7317` vs `…:73170`)必须判成"别台" ——
  //   `startsWith(origin)` 少了那一刀斜杠就会把它当自家的。
  it('端口只是前缀相同,不算自家的', () => {
    expect(readPairingQr('https://10.144.8.222:73170/#p=ABCD', ORIGIN).ok).toBe(false)
  })
})
