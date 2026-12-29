// Main-process IPC aggregator. The renderer reaches these handlers only through the
// narrow, typed bridge exposed in src/preload/index.ts — never via a raw ipcRenderer.
//
// Each domain owns its own register*Handlers file; the ones that touch live session
// state receive the shared `ipcContext` (see ipc-context.ts). Adding a handler means
// editing ONE domain file, so parallel work on different domains never collides here.
// setPreview/clearPreview are re-exported for index.ts (per-window preview wiring).

import { registerFsHandlers } from './fs-ipc'
import { registerVerifyIpc } from './verify-ipc'
import { registerNotesIpc } from './notes-ipc'
import { registerLspIpc } from './lsp-ipc'
import { registerFilesHandlers } from './files-ipc'
import { registerGitHandlers } from './git-ipc'
import { registerTerminalHandlers } from './terminal'
import { ipcContext } from './ipc-context'
import { registerSystemHandlers } from './system-ipc'
import { registerStoreHandlers } from './store-ipc'
import { registerMcpHandlers } from './mcp-ipc'
import { registerUserConfigHandlers } from './user-config-ipc'
import { registerSttHandlers } from './stt-ipc'
import { registerModelHandlers } from './model-ipc'
import { registerRemoteHandlers } from './phone-ipc'
import { registerAgentHandlers } from './agent-ipc'
import { registerPreviewHandlers } from './preview-ipc'
import { registerButlerViewHandlers } from './butler-view-ipc'
import { registerProjectHandlers } from './project-ipc'
import { registerTasksHandlers } from './tasks-ipc'
import { registerActivityHandlers } from './activity-ipc'
import { registerButlerHandlers } from './butler-ipc'
import { registerScratchHandlers } from './scratch-ipc'
import { registerMemoryHandlers } from './memory-ipc'
import { registerRunHandlers } from './run-ipc'
import { registerLogsHandlers } from './logs-ipc'
import { registerHarnessHandlers } from './harness-ipc'
import { registerAccountHandlers } from './account-ipc'
import { registerSlotBindingsHandlers } from './slot-bindings-ipc'
import { registerDiagramHandlers } from './diagram-ipc'
import { registerRecommendHandlers } from './recommend-ipc'
import { registerIpLookupHandlers } from './ip-lookup-ipc'
import { registerStallHandlers } from './stall-ipc'
import { registerProfileHandlers } from './profile-ipc'

export { setPreview, clearPreview, setButlerView, clearButlerView } from './ipc-context'

export function registerIpcHandlers(): void {
  registerSystemHandlers()
  registerStoreHandlers()
  registerMcpHandlers()
  registerUserConfigHandlers()
  registerSttHandlers()
  registerModelHandlers()
  registerRemoteHandlers()
  registerAgentHandlers(ipcContext)
  registerPreviewHandlers(ipcContext)
  registerButlerViewHandlers(ipcContext)
  registerProjectHandlers(ipcContext)
  registerFsHandlers()
  registerVerifyIpc()
  registerNotesIpc()
  registerLspIpc()
  registerFilesHandlers()
  registerGitHandlers()
  registerTerminalHandlers()
  registerRunHandlers()
  registerTasksHandlers()
  registerActivityHandlers()
  registerScratchHandlers()
  registerIpLookupHandlers()
  registerButlerHandlers()
  registerMemoryHandlers()
  registerLogsHandlers()
  registerHarnessHandlers()
  registerAccountHandlers()
  registerSlotBindingsHandlers()
  registerDiagramHandlers()
  registerRecommendHandlers()
  registerStallHandlers()
  registerProfileHandlers()
}
