// 插件登记的账号接入方式(能力 `account.provider`)—— 设置页的「接入方式」下拉和登录框的插件登录入口共用。
// 主进程那份变了(插件开 / 关 / 重新登记)会广播,这里跟着重拉。
import { useEffect, useState } from 'react'
import type { AccountProviderView } from '../../shared/account'

export function useAccountProviders(): AccountProviderView[] {
  const [list, setList] = useState<AccountProviderView[]>([])
  useEffect(() => {
    let alive = true
    const reload = (): void => void window.api.account.providers().then((l) => alive && setList(l))
    reload()
    const off = window.api.account.onProvidersChanged(reload)
    return () => {
      alive = false
      off()
    }
  }, [])
  return list
}
