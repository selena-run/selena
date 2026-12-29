// `butler` namespace factory for window.api. Returns SelenaApi['butler'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ButlerEvent } from '../../shared/butler'
import type { SelenaApi } from '../../shared/api'
import { isButlerEvent } from '../guards'
import { CH } from '../../shared/api/channels'

export function createButlerApi(): SelenaApi['butler'] {
  return {
    get: () => ipcRenderer.invoke(CH.butler.get),
    setProfile: (name, avatar) => ipcRenderer.invoke(CH.butler.setProfile, name, avatar),
    pickAvatar: () => ipcRenderer.invoke(CH.butler.pickAvatar),
    removeAvatar: (id) => ipcRenderer.invoke(CH.butler.removeAvatar, id),
    setPersona: (persona) => ipcRenderer.invoke(CH.butler.setPersona, persona),
    setPermissions: (permissions) => ipcRenderer.invoke(CH.butler.setPermissions, permissions),
    setJobEnabled: (jobId, enabled) => ipcRenderer.invoke(CH.butler.setJobEnabled, jobId, enabled),
    setRuleEnabled: (id, enabled) => ipcRenderer.invoke(CH.butler.setRuleEnabled, id, enabled),
    removeRule: (id) => ipcRenderer.invoke(CH.butler.removeRule, id),
    runRules: () => ipcRenderer.invoke(CH.butler.runRules),
    ruleEvals: () => ipcRenderer.invoke(CH.butler.ruleEvals),
    attentionAction: (itemId, actionId) => ipcRenderer.invoke(CH.butler.attentionAction, itemId, actionId),
    jobs: () => ipcRenderer.invoke(CH.butler.jobs),
    propose: (draft) => ipcRenderer.invoke(CH.butler.propose, draft),
    acceptProposal: (id) => ipcRenderer.invoke(CH.butler.acceptProposal, id),
    dismissProposal: (id) => ipcRenderer.invoke(CH.butler.dismissProposal, id),
    sendReply: (id, text) => ipcRenderer.invoke(CH.butler.sendReply, id, text),
    discardReply: (id) => ipcRenderer.invoke(CH.butler.discardReply, id),
    setCalendarOptions: (options) => ipcRenderer.invoke(CH.butler.setCalendarOptions, options),
    briefing: () => ipcRenderer.invoke(CH.butler.briefing),
    history: () => ipcRenderer.invoke(CH.butler.history),
    newSession: () => ipcRenderer.invoke(CH.butler.newSession),
    resumeSession: () => ipcRenderer.invoke(CH.butler.resumeSession),
    attention: () => ipcRenderer.invoke(CH.butler.attention),
    rendererReady: () => ipcRenderer.send(CH.butler.rendererReady),
    setAttentionOptions: (options) => ipcRenderer.invoke(CH.butler.setAttentionOptions, options),
    dismissAttention: (id) => ipcRenderer.invoke(CH.butler.dismissAttention, id),
    dismissAllAttention: () => ipcRenderer.invoke(CH.butler.dismissAllAttention),
    snoozeAttention: (id) => ipcRenderer.invoke(CH.butler.snoozeAttention, id),
    muteAttention: () => ipcRenderer.invoke(CH.butler.muteAttention),
    unmuteAttention: () => ipcRenderer.invoke(CH.butler.unmuteAttention),
    attentionMuted: () => ipcRenderer.invoke(CH.butler.attentionMuted),
    noteChipUse: (id, weight, at) => ipcRenderer.send(CH.butler.noteChip, id, weight, at),
    setChipPin: (key, slot) => ipcRenderer.invoke(CH.butler.setChipPin, key, slot),
    openUrl: (url) => ipcRenderer.send(CH.butler.openUrl, url),
    send: (prompt, images, echoId) => ipcRenderer.send(CH.butler.send, prompt, images, echoId),
    interrupt: () => ipcRenderer.send(CH.butler.interrupt),

    /** Subscribe to butler events pushed from main. Malformed payloads dropped. Returns unsubscribe. */
    onChange: (callback: (event: ButlerEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (isButlerEvent(value)) callback(value)
      }
      ipcRenderer.on(CH.butler.event, listener)
      return () => {
        ipcRenderer.removeListener(CH.butler.event, listener)
      }
    }
  }
}
