// 账号 API 的渲染层形状(见 `main/account-ipc.ts`)。令牌只进不出,同 `ModelStatus.hasToken` 的口径。

import type { Account, AccountPatch, AccountProviderView } from '../account'

export type AccountMutation = { ok: true; account: Account } | { ok: false; error: string }

/** 账号的令牌状态(不含值)。 */
export interface AccountTokenStatus {
  hasToken: boolean
  secureStorage: boolean
}

export interface AccountApi {
  /** 有哪些账号(设置页账号卡列表、composer 账号 chip 的候选)。 */
  list: () => Promise<Account[]>
  /** 建一个账号。 */
  create: (input: Partial<Account>) => Promise<AccountMutation>
  /** 改一个账号。身份三件套(id/protocol/kind)改不了 —— 见 `AccountPatch`。 */
  update: (id: string, patch: AccountPatch) => Promise<AccountMutation>
  /**
   * 删一个账号。两道闸:它是当前全局默认 → 拒;还有引擎单独钉着它 → 拒并带回哪几台。
   * 都不是的话才真删。
   */
  remove: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>
  /** 这个账号的令牌状态。 */
  tokenStatus: (id: string) => Promise<AccountTokenStatus>
  /** 存这个账号的令牌;空串 = 清除。 */
  setToken: (id: string, token: string) => Promise<boolean>
  /**
   * 拉这个网关账号的模型目录(P3/网关,§3.2),落盘缓存进 `Account.modelCatalog`。
   * 只有 `kind:'gateway'` 且已填服务地址 + 令牌才会成功,否则回一句人话解释缺什么。
   */
  refreshModelCatalog: (id: string) => Promise<AccountMutation>
  /**
   * 拉这个网关账号的本月用量(P3/网关,§3.3)。订阅账号会被拒 —— 它的用量走另一条
   * 会话内推送的路,不经这个按钮。
   */
  refreshUsage: (id: string) => Promise<AccountMutation>
  /** 插件登记的接入方式(设置页网关账号的「接入方式」下拉、登录框的插件登录入口)。 */
  providers: () => Promise<AccountProviderView[]>
  /** 名单变了(插件开关 / 重启)。返回取消订阅。 */
  onProvidersChanged: (cb: () => void) => () => void
  /** 点了插件的登录入口。永不 reject:办不成也回一句话。 */
  providerLogin: (key: string) => Promise<{ ok: true; message?: string } | { ok: false; error: string }>
}
