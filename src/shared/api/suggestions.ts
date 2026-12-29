// Bridge contract fragment: the `suggestions` namespace — daily, AI-generated
// welcome-screen example prompts (the empty-state chips). All context gathering
// (date/weekday + optional coarse geolocation + weather) and the one-shot Agent
// SDK generation happen in the MAIN process; the renderer only calls today() and
// paints. See src/main/suggestions.ts + src/main/suggestions-context.ts.

/** Live context that flavored today's suggestions (shown/used by the renderer if it wants). */
export interface SuggestionMeta {
  /** Local calendar day (YYYY-MM-DD) these suggestions are for — the daily cache key. */
  dateKey: string
  /** Chinese weekday label, e.g. 星期一. */
  weekdayLabel: string
  /** Coarse city (only when the location/weather privacy toggle is on and lookup succeeded). */
  city?: string
  /** Short Chinese weather label, e.g. 晴 22°C (only when available). */
  weather?: string
}

/** A day's worth of example-prompt chips plus the context that shaped them. */
export interface DailySuggestions {
  /** Exactly 3 short (<14 汉字) buildable project ideas to prefill the composer. */
  suggestions: string[]
  meta: SuggestionMeta
}

/** Daily welcome-screen suggestions (cached per local day in the main store). */
export interface SuggestionsApi {
  /**
   * Today's suggestions. Returns the cached set unchanged for the rest of the local
   * day; regenerates only when the day rolls over or `refresh` is true. Never throws
   * and never blocks on the network — falls back to a curated pool on any failure.
   *
   * `avoid` (used on manual refresh) lists the currently-shown chips so the generator
   * produces DIFFERENT ideas instead of repeating them.
   */
  today: (opts?: { refresh?: boolean; avoid?: string[] }) => Promise<DailySuggestions>
}
