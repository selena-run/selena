// `mcp` namespace factory for window.api. Returns SelenaApi['mcp'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createMcpApi(): SelenaApi['mcp'] {
  return {
    list: () => ipcRenderer.invoke(CH.mcp.list),
    add: (input) => ipcRenderer.invoke(CH.mcp.add, input),
    update: (id, input) => ipcRenderer.invoke(CH.mcp.update, id, input),
    remove: (id) => ipcRenderer.invoke(CH.mcp.remove, id),
    toggle: (id, enabled) => ipcRenderer.invoke(CH.mcp.toggle, id, enabled),
    setSecret: (id, name, value) => ipcRenderer.invoke(CH.mcp.setSecret, id, name, value),
    secretsStatus: () => ipcRenderer.invoke(CH.mcp.secretsStatus),
    getFlags: () => ipcRenderer.invoke(CH.mcp.getFlags),
    setFlags: (flags) => ipcRenderer.invoke(CH.mcp.setFlags, flags),
    listSkillNames: () => ipcRenderer.invoke(CH.mcp.listSkillNames),
    syncClaudeCode: () => ipcRenderer.invoke(CH.mcp.syncClaudeCode),
    capabilities: (force) => ipcRenderer.invoke(CH.mcp.capabilities, force === true),
  }
}
