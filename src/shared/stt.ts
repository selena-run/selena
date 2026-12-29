// 语音输入(火山引擎 Seed-ASR)wire types. Kept in their own file (not the api barrel)
// so the STT feature owns its contract — main (stt-secrets.ts) and renderer both import
// from here. Re-exported from shared/api for back-compat with existing import sites.

/** Non-secret Seed-ASR config (resource id + hotwords), persisted in main. */
export interface SttConfig {
  resourceId: string
  hotwords: string[]
  /**
   * 手机端**直连**火山(而不是把录音传回电脑、由电脑去识别)。
   *
   * 开着的收益是可靠性:电脑那条路要绕 VPN 的路由黑洞(见 main/stt.ts 的 bindPlan),
   * 手机网络本来就干净,不该为电脑买单。代价是**长期 AppID/Token 会下发到手机浏览器**
   * (火山 openspeech 只有静态密钥,没有短期凭据可签)—— 手机端只放内存不落盘,但这条
   * 取舍是真实的,所以给了开关。关掉 = 退回「录音传电脑、电脑识别」那条老路。
   */
  mobileDirect: boolean
}

/** What the renderer may see about the Seed-ASR setup — never the key values. */
export interface SttStatus {
  available: boolean
  hasAppId: boolean
  hasAccessToken: boolean
  resourceId: string
  hotwords: string[]
  mobileDirect: boolean
}

export interface SttResult {
  ok: boolean
  text: string
  error?: string
}
