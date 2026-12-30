// Bridge contract fragment: the `remote` namespace of window.api. See ./index.ts.

import type { PairingOffer, RemoteConfig, RemoteStatus } from '../remote'

/**
 * 手机远程(设置→连接→手机)。
 *
 * **令牌永不过桥** —— 渲染层看得到"配对过哪几台设备",看不到任何能用来登录的东西
 * (同 model / mcp / stt 的密钥口径)。配对码也只在 `pair()` 那一次返回里出现。
 */
export interface RemoteApi {
  /** 当前状态:配置 + 跑没跑起来 + 可选地址 + 已配对设备 + 证书。 */
  status: () => Promise<RemoteStatus>
  /** 合并写入;地址/端口/开关变了会重起服务。返回新状态。 */
  setConfig: (patch: Partial<RemoteConfig>) => Promise<RemoteStatus>
  /** 生成一次性配对码(带完整 URL,直接编二维码)。服务没跑起来时是 null。 */
  pair: () => Promise<PairingOffer | null>
  renameDevice: (id: string, label: string) => Promise<RemoteStatus>
  /** 吊销一台:删记录 + 立刻掐断它在线的连接。 */
  revoke: (id: string) => Promise<RemoteStatus>
  revokeAll: () => Promise<RemoteStatus>
  /** 没配过地址时的默认建议(优先 ZeroTier 那个)。 */
  suggestAddress: () => Promise<string>
}
