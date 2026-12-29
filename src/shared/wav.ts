// 把裸 PCM 包成 WAV。纯函数、零依赖、**两端共用**(主进程 Node 与手机浏览器)。
//
// 为什么需要:采集链路的产物是裸的 16k/16-bit/mono PCM,而火山的录音文件识别接口要的是一个
// **自带格式说明**的容器 —— 给它 44 字节的 WAV 头,它就知道采样率、位深、声道数,不用我们在
// 请求体里再声明一遍、也不会因为哪个字段填错而按错误的采样率去解码。
//
// 用 `Uint8Array` + `DataView` 而不是 `Buffer`:手机端没有 Buffer。反过来是兼容的 ——
// Buffer 本身就是 Uint8Array 的子类,主进程把 Buffer 直接传进来照样对。

/** 标准 WAV 头长度。 */
const HEADER_BYTES = 44

/** 标准 44 字节 WAV 头 + PCM 数据。`rate` 只影响头里的声明,不做重采样。 */
export function pcmToWav(pcm: Uint8Array, rate = 16000): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + pcm.length)
  const v = new DataView(out.buffer)
  const ascii = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  v.setUint32(4, 36 + pcm.length, true)
  ascii(8, 'WAVEfmt ')
  v.setUint32(16, 16, true) // fmt chunk 长度
  v.setUint16(20, 1, true) // 1 = PCM,未压缩
  v.setUint16(22, 1, true) // 单声道
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true) // 字节率 = 采样率 × 2(16-bit 单声道)
  v.setUint16(32, 2, true) // 块对齐
  v.setUint16(34, 16, true) // 位深
  ascii(36, 'data')
  v.setUint32(40, pcm.length, true)
  out.set(pcm, HEADER_BYTES)
  return out
}
