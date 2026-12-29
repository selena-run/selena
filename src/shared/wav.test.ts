import { describe, it, expect } from 'vitest'
import { pcmToWav } from './wav'

// WAV 头写错不会报错,只会让服务端按错误的采样率解码 —— 出来的文字像是"识别不准",
// 排查时根本想不到是头的问题。所以逐字段钉死。
describe('pcmToWav', () => {
  const pcm = new Uint8Array(3200).fill(7) // 100ms @16k/16bit/mono
  const wav = pcmToWav(pcm)
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  const ascii = (from: number, to: number): string => String.fromCharCode(...wav.subarray(from, to))

  it('44 字节头 + 原样的 PCM', () => {
    expect(wav.length).toBe(44 + pcm.length)
    expect([...wav.subarray(44)]).toEqual([...pcm])
  })

  it('RIFF/WAVE/fmt/data 四个块标记都在位', () => {
    expect(ascii(0, 4)).toBe('RIFF')
    expect(ascii(8, 12)).toBe('WAVE')
    expect(ascii(12, 16)).toBe('fmt ')
    expect(ascii(36, 40)).toBe('data')
  })

  it('声明的就是采集链路的真实格式:PCM / 单声道 / 16k / 16-bit', () => {
    expect(view.getUint16(20, true), '1 = 未压缩 PCM').toBe(1)
    expect(view.getUint16(22, true), '单声道').toBe(1)
    expect(view.getUint32(24, true), '采样率').toBe(16000)
    expect(view.getUint16(34, true), '位深').toBe(16)
    expect(view.getUint32(28, true), '字节率 = 16000 × 2').toBe(32000)
    expect(view.getUint16(32, true), '块对齐').toBe(2)
  })

  it('两处长度字段跟着数据走(填错会被解码器截断或读越界)', () => {
    expect(view.getUint32(4, true), 'RIFF 块大小 = 36 + 数据长度').toBe(36 + pcm.length)
    expect(view.getUint32(40, true), 'data 块大小 = 数据长度').toBe(pcm.length)
  })

  it('换采样率时头里跟着变', () => {
    const w = pcmToWav(pcm, 48000)
    const d = new DataView(w.buffer, w.byteOffset, w.byteLength)
    expect(d.getUint32(24, true)).toBe(48000)
    expect(d.getUint32(28, true)).toBe(96000)
  })

  // 主进程传进来的是 Buffer(Uint8Array 的子类)—— 这条钉住那份兼容性,
  // 因为 stt-ipc 的 dump 和 stt 的 base64 都是拿 Buffer 进来的。
  it('接受 Buffer(主进程那条路)', () => {
    const w = pcmToWav(Buffer.alloc(320, 3))
    expect(w.length).toBe(44 + 320)
    expect(new DataView(w.buffer, w.byteOffset, w.byteLength).getUint32(40, true)).toBe(320)
  })
})
