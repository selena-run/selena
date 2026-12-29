// Ambient typing for the bridge exposed by src/preload/index.ts. Included in the
// renderer's tsconfig (tsconfig.web.json) so `window.api` is fully typed in React.
// This interface is the single source of truth the preload implements and the
// renderer consumes.

import type { SelenaApi } from '../shared/api'

declare global {
  interface Window {
    api: SelenaApi
  }
}

export {}