// Speech-to-text IPC handlers (火山 Seed-ASR). Credentials stay in the main process;
// the renderer only sends PCM audio. Thin — no shared session state.

import { ipcMain } from 'electron'
import { join } from 'path'
import { transcribe } from './stt'
import { writeFileAtomic } from './store-file'
import { setSttConfig, setSttCredentials, sttStatus } from './stt-secrets'
import { pcmToWav } from '../shared/wav'
import { CH } from '../shared/api/channels'

/**
 * `SELENA_STT_DUMP=<目录>` 时,把渲染层送上来的整段 PCM 存成 wav。
 *
 * 存在的理由只有一个:调识别效果时要能**反复重放同一段音频**(.stt-e2e/run.cjs 拿它做
 * 热词开/关、整段/切段的 A/B)。用 QuickTime 另录一段替代不了 —— 那条路没经过采集链上的
 * 16k 重采样、回声消除和降噪,而降噪本身就是可能伤识别的嫌疑人之一,拿没降噪的音频去测
 * 等于把嫌疑人放走了。
 *
 * 默认关闭。它会把你说的话原样写进磁盘,只在本机调试时开。
 */
function dumpPcm(pcm: Buffer): void {
  const dir = process.env['SELENA_STT_DUMP']
  if (!dir) return
  try {
    // 和真正发给服务端的是同一个 pcmToWav —— 落下来的这份就是它收到的那份字节。
    // (pcmToWav 现在回 Uint8Array,两端共用;这里包一层**零拷贝**的 Buffer 视图给 writeFileAtomic。)
    const file = join(dir, `rec-${new Date().toISOString().replace(/[:.]/g, '-')}.wav`)
    const wav = pcmToWav(pcm)
    writeFileAtomic(file, Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength))
    console.error('[stt] dumped', file, (pcm.length / 32000).toFixed(1) + 's')
  } catch (e) {
    console.error('[stt] dump failed', e)
  }
}

export function registerSttHandlers(): void {
  // 语音输入(火山 Seed-ASR):密钥留在主进程,渲染层只送 PCM。
  ipcMain.handle(CH.stt.status, () => sttStatus())
  ipcMain.handle(CH.stt.setCredentials, (_e, appId: unknown, accessToken: unknown) => setSttCredentials(appId, accessToken))
  ipcMain.handle(CH.stt.setConfig, (_e, patch: unknown) => setSttConfig(patch))
  ipcMain.handle(CH.stt.transcribe, async (_e, pcm: unknown, opts: unknown) => {
    let buf: Buffer | null = null
    if (pcm instanceof ArrayBuffer) buf = Buffer.from(pcm)
    else if (ArrayBuffer.isView(pcm)) buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    if (!buf) return { ok: false, text: '', error: '音频数据无效。' }
    dumpPcm(buf)
    const o = opts && typeof opts === 'object' ? (opts as Record<string, unknown>) : {}
    // 不传 hotwords(undefined)= 用设置页存的那份;传空数组 = 这一段明确不要热词。
    const hotwords = Array.isArray(o['hotwords']) ? (o['hotwords'] as unknown[]).filter((x): x is string => typeof x === 'string') : undefined
    return transcribe(buf, { hotwords })
  })
}
