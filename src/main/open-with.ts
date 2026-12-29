// Opening links OUTSIDE the app — MAIN PROCESS ONLY.
//
// Three destinations for a clicked link (the renderer's right-click menu picks one):
//   1. Selena's own hardened window ...... ./browser.ts (openInBrowser)
//   2. the OS default handler ........... openExternalUrl() here
//   3. a specific installed app ......... listOpenWithApps() + openUrlWith() here
//
// ⚠️ URLs here are UNTRUSTED (they come out of model output, chat messages, task notes).
// Two rules make that safe and both are load-bearing:
//   • Only http/https/mailto ever leave the app. `shell.openExternal('file:///…')` — or an
//     `open -a <app> <path>` — is "launch an arbitrary program on an arbitrary file"; a
//     custom scheme is worse (it hits whatever handler is registered on the machine).
//   • Every child process is execFile with an ARGUMENT ARRAY (never a shell string), and
//     the app to launch is resolved from ids that MAIN itself minted — the renderer can
//     name an id but never a filesystem path.

import { execFile } from 'child_process'
import { writeJsonAtomic } from './store-file'
import { readFileSync } from 'fs'
import { join } from 'path'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { MAX_EXTERNAL_URL, type OpenWithApp } from '../shared/api/system'

/** Schemes we are willing to hand to the OS. See the file header for why it is this short. */
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:'])

/**
 * Validate an untrusted URL for external opening. Returns the normalized string, or null
 * if it must not leave the app. Pure — the unit tests live on this.
 */
export function externalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_EXTERNAL_URL) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (!EXTERNAL_SCHEMES.has(u.protocol)) return null
  return u.toString()
}

/** Hand a validated URL to the OS default handler. False = refused (bad scheme/garbage). */
export function openExternalUrl(raw: unknown): boolean {
  const url = externalUrl(raw)
  if (!url) return false
  void shell.openExternal(url)
  return true
}

// ── 「用其他程序打开」 ────────────────────────────────────────────────────────────
//
// macOS has no public "show the system Open With panel" API, so we build the list
// ourselves: probe a known set of browser bundle ids via Spotlight, plus whatever the
// user has picked through the file dialog before. Other platforms return an empty list
// and the menu item hides itself — a half-working "open with" is worse than none
// (Windows would need registry parsing, Linux .desktop parsing; neither is verifiable
// from this machine).

/** Bundle ids probed on macOS, in menu order. Anything not installed silently drops out. */
const KNOWN_APPS: readonly { id: string; name: string }[] = [
  { id: 'com.apple.Safari', name: 'Safari' },
  { id: 'com.google.Chrome', name: 'Google Chrome' },
  { id: 'org.mozilla.firefox', name: 'Firefox' },
  { id: 'com.microsoft.edgemac', name: 'Microsoft Edge' },
  { id: 'com.brave.Browser', name: 'Brave' },
  { id: 'company.thebrowser.Browser', name: 'Arc' },
  { id: 'com.vivaldi.Vivaldi', name: 'Vivaldi' },
  { id: 'com.operasoftware.Opera', name: 'Opera' },
  { id: 'com.kagi.kagimacOS', name: 'Orion' }
]

/** A user-picked .app gets this id prefix. The path is only ever trusted after it is
 *  matched against the persisted list — see resolveAppPath. */
const CUSTOM_PREFIX = 'custom:'

type CustomApp = { path: string; name: string }

function customFile(): string {
  return join(app.getPath('userData'), 'open-with.json')
}

function loadCustom(): CustomApp[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(customFile(), 'utf8'))
    if (!Array.isArray(raw)) return []
    return raw
      .filter((e): e is CustomApp => {
        const o = e as Record<string, unknown> | null
        return Boolean(o) && typeof o?.['path'] === 'string' && typeof o?.['name'] === 'string'
      })
      .slice(0, 20)
  } catch {
    return [] // absent / corrupt — the list just falls back to the probed apps
  }
}

function saveCustom(list: CustomApp[]): void {
  // 记不住这个选择绝不该反过来让链接打不开 —— writeJsonAtomic 自己吞异常。
  writeJsonAtomic(customFile(), list.slice(0, 20), false)
}

/** First .app path Spotlight knows for a bundle id, or null. */
function findByBundleId(id: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('mdfind', [`kMDItemCFBundleIdentifier == '${id}'`], { timeout: 4000 }, (err, stdout) => {
      if (err) return resolve(null)
      const hit = stdout.split('\n').find((l) => l.trim().endsWith('.app'))
      resolve(hit ? hit.trim() : null)
    })
  })
}

/** Resolved bundle id → .app path, filled in by listOpenWithApps. */
const knownPaths = new Map<string, string>()

/**
 * Apps offered in the right-click menu. macOS only; `[]` elsewhere. Probing is a handful
 * of short mdfind calls in parallel, and the result is cached for the session (installing
 * a browser mid-session is not worth a spawn per menu open).
 */
export async function listOpenWithApps(): Promise<OpenWithApp[]> {
  if (process.platform !== 'darwin') return []
  if (knownPaths.size === 0) {
    const found = await Promise.all(KNOWN_APPS.map(async (a) => [a.id, await findByBundleId(a.id)] as const))
    for (const [id, path] of found) if (path) knownPaths.set(id, path)
  }
  const known = KNOWN_APPS.filter((a) => knownPaths.has(a.id)).map((a) => ({ id: a.id, name: a.name }))
  const custom = loadCustom().map((c) => ({ id: CUSTOM_PREFIX + c.path, name: c.name }))
  return [...known, ...custom]
}

/**
 * Map a renderer-supplied app id to a launchable path — the trust boundary. An id is only
 * honored if it is one we probed, or one that is in the persisted custom list; a
 * `custom:` id naming any other path is refused. Pure enough to unit-test.
 */
export function resolveAppPath(appId: unknown, known: Map<string, string>, custom: CustomApp[]): string | null {
  if (typeof appId !== 'string' || appId.length === 0) return null
  if (appId.startsWith(CUSTOM_PREFIX)) {
    const path = appId.slice(CUSTOM_PREFIX.length)
    return custom.some((c) => c.path === path) ? path : null
  }
  return known.get(appId) ?? null
}

/** Pop the native picker for an .app, remember it, and return its path. */
async function pickApp(win: BrowserWindow | null): Promise<string | null> {
  const opts = {
    title: '选择用来打开链接的程序',
    defaultPath: '/Applications',
    properties: ['openFile' as const],
    filters: [{ name: '应用程序', extensions: ['app'] }]
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  const path = res.canceled ? undefined : res.filePaths[0]
  if (!path || !path.endsWith('.app')) return null
  const name = path.split('/').pop()?.replace(/\.app$/, '') ?? path
  const list = loadCustom()
  if (!list.some((c) => c.path === path)) saveCustom([...list, { path, name }])
  return path
}

/**
 * Open an untrusted URL with a specific app. `appId === 'choose'` pops the picker first.
 * False = refused (bad URL, unknown app, canceled picker, non-macOS).
 */
export async function openUrlWith(rawUrl: unknown, appId: unknown, win: BrowserWindow | null): Promise<boolean> {
  const url = externalUrl(rawUrl)
  if (!url || process.platform !== 'darwin') return false
  let path: string | null
  if (appId === 'choose') {
    path = await pickApp(win)
  } else {
    if (knownPaths.size === 0) await listOpenWithApps() // cold menu → resolve ids first
    path = resolveAppPath(appId, knownPaths, loadCustom())
  }
  if (!path) return false
  // Argument array (no shell). `url` is guaranteed to start with a validated scheme, so it
  // can never be read by `open` as a flag.
  execFile('open', ['-a', path, url], { timeout: 8000 }, () => {})
  return true
}
