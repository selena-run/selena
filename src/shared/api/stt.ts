// Bridge contract fragment: the `stt` namespace of window.api. See ./index.ts.

import type { SttConfig, SttResult, SttStatus } from '../stt'

/**
 * 语音输入(火山引擎 Seed-ASR). The AppID + Access Token are encrypted in the main
 * process and never reach the page; the renderer only sends 16k mono PCM and learns
 * which fields are set. Recognition — including the hotword boost — runs in main, which
 * reads the configured hotwords itself; the renderer normally passes no options at all.
 */
export interface SttApi {
  status: () => Promise<SttStatus>
  /** Store credentials (empty field = leave unchanged). False if secure storage is off. */
  setCredentials: (appId: string, accessToken: string) => Promise<boolean>
  setConfig: (patch: Partial<SttConfig>) => Promise<SttConfig>
  /** 识别一段语音(16kHz/16-bit/mono PCM)。渲染层按句切段(VAD),逐段调用。 */
  transcribe: (pcm: ArrayBuffer, opts?: { hotwords?: string[] }) => Promise<SttResult>
}
