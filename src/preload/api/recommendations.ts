// `recommendations` namespace factory for window.api. Returns SelenaApi['recommendations'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createRecommendationsApi(): SelenaApi['recommendations'] {
  return {
    repos: (opts) => ipcRenderer.invoke(CH.recommend.repos, opts),
    news: (opts) => ipcRenderer.invoke(CH.recommend.news, opts)
  }
}
