import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createIpLookupApi(): SelenaApi['ipLookup'] {
  return {
    lookup: (ip) => ipcRenderer.invoke(CH.ipLookup.lookup, ip)
  }
}
