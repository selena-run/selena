// 预览票。
//
// 这张票是 `/preview/` 那条路上**唯一**的凭据(那条路没有 Authorization —— iframe 和它的
// 子资源都设不了请求头),所以这里钉的是它的三条性质:形状认得准、会过期、吊销即作废。

import { describe, it, expect, beforeEach } from 'vitest'
import {
  clearPreviewTickets,
  dropPreviewTicketsFor,
  grantPreviewTicket,
  parsePreviewPath,
  previewTicketCount,
  PREVIEW_TTL_MS,
  ticketRoot
} from './preview-tickets'

beforeEach(() => clearPreviewTickets())

describe('签发与核销', () => {
  it('签出来的票能换回它的根目录', () => {
    const { id, url } = grantPreviewTicket('/work/selena', 'design-mockups/a.html', 'd-abc123abc123')
    expect(url).toBe(`preview/${id}/design-mockups/a.html`)
    expect(ticketRoot(id)).toBe('/work/selena')
  })

  // ★ 票是 URL 里的明文,所以形状必须窄到猜不出来 —— 128 位随机 + 固定前缀。
  //   形状不对的在这一步就该拒,压根不该走到查表。
  it('形状不对的一律不认', () => {
    expect(ticketRoot('nope')).toBeNull()
    expect(ticketRoot('p-短了')).toBeNull()
    expect(ticketRoot(`p-${'A'.repeat(32)}`)).toBeNull() // 大写 hex 不认(签发的一律小写)
    expect(ticketRoot(`p-${'a'.repeat(31)}`)).toBeNull()
  })

  it('两张票不会重号', () => {
    const a = grantPreviewTicket('/work/a', 'x.html', 'd-1')
    const b = grantPreviewTicket('/work/b', 'x.html', 'd-1')
    expect(a.id).not.toBe(b.id)
    expect(ticketRoot(a.id)).toBe('/work/a')
    expect(ticketRoot(b.id)).toBe('/work/b')
  })

  // ★ 路径里有空格 / # / ? 是常事。不编码的话 `#` 之后整段会被当成 fragment 丢掉 ——
  //   表现是 404,而文件明明在那儿。
  it('相对路径逐段编码', () => {
    const { url, id } = grantPreviewTicket('/work', 'a b/c#d.html', 'd-1')
    expect(url).toBe(`preview/${id}/a%20b/c%23d.html`)
  })
})

describe('过期', () => {
  // 票不验设备身份(核销时没有令牌可验),所以"短"是它主要的护栏。
  it('到点就不认了', () => {
    const t0 = 1_000_000
    const { id } = grantPreviewTicket('/work', 'a.html', 'd-1', t0)
    expect(ticketRoot(id, t0 + PREVIEW_TTL_MS - 1)).toBe('/work')
    expect(ticketRoot(id, t0 + PREVIEW_TTL_MS)).toBeNull()
  })

  it('过期的会被清掉,不是留着占地方', () => {
    const t0 = 1_000_000
    grantPreviewTicket('/work', 'a.html', 'd-1', t0)
    expect(previewTicketCount()).toBe(1)
    grantPreviewTicket('/work', 'b.html', 'd-1', t0 + PREVIEW_TTL_MS + 1)
    expect(previewTicketCount()).toBe(1)
  })
})

describe('吊销', () => {
  // ★ 吊销一台手机时只删记录、掐连接是不够的 —— 它手上那张票还能再读五分钟,
  //   而那条路根本不看令牌。
  it('一台设备被吊销,它签的票立刻作废;别人的不动', () => {
    const mine = grantPreviewTicket('/work', 'a.html', 'd-mine')
    const other = grantPreviewTicket('/work', 'b.html', 'd-other')
    dropPreviewTicketsFor('d-mine')
    expect(ticketRoot(mine.id)).toBeNull()
    expect(ticketRoot(other.id)).toBe('/work')
  })
})

describe('拆 URL', () => {
  const T = `p-${'a'.repeat(32)}`

  it('拆得出票和相对路径', () => {
    expect(parsePreviewPath(`/preview/${T}/a/b.css`)).toEqual({ ticket: T, rest: 'a/b.css' })
  })

  // ★ **不在这里解码**:解码是 readPreviewFile 那一步的活。两处都解 = 解两遍,
  //   而 `%252e%252e` 解两遍就变成了 `..`。
  it('原样交出还没解码的那一段', () => {
    expect(parsePreviewPath(`/preview/${T}/a%20b/c%23d.html`)?.rest).toBe('a%20b/c%23d.html')
  })

  it('形状不对的一律 null', () => {
    expect(parsePreviewPath('/img/x.png')).toBeNull()
    expect(parsePreviewPath(`/preview/${T}`)).toBeNull() // 没有文件那一段
    expect(parsePreviewPath(`/preview/${T}/`)).toEqual({ ticket: T, rest: '' }) // 空文件名 → 交给闸门去拒
    expect(parsePreviewPath('/preview//a.html')).toBeNull()
    expect(parsePreviewPath('/preview/not-a-ticket/a.html')).toBeNull()
  })
})
