// `diagram` namespace factory for window.api. Returns SelenaApi['diagram'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createDiagramApi(): SelenaApi['diagram'] {
  return {
    svgbob: (src) => ipcRenderer.invoke(CH.diagram.svgbob, src),
    graphviz: (src) => ipcRenderer.invoke(CH.diagram.graphviz, src),
    d2: (src, opts) => ipcRenderer.invoke(CH.diagram.d2, src, opts)
  }
}
