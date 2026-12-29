// Owns ONLY the settings dialog's open flag, extracted from App() (P-step 10) so the
// modal-open state sits with its siblings (useButler / useHistory) rather than in App()'s
// preamble. Deliberately thin: the applied settings VALUES (theme, keybindings,
// auto-save, …) are read across App() and stay there — pulling them into a
// hook would mean threading them all back through the shell for no conflict-reduction gain.

import { useState, type Dispatch, type SetStateAction } from 'react'

export interface SettingsDialogState {
  settingsOpen: boolean
  setSettingsOpen: Dispatch<SetStateAction<boolean>>
}

export function useSettings(): SettingsDialogState {
  const [settingsOpen, setSettingsOpen] = useState(false)
  return { settingsOpen, setSettingsOpen }
}
