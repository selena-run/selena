// 设置 → 秘书「快捷按钮」:插件交来的 chip 钉不钉、钉第几格(「插件建议 + 你点头」)。
//
// 插件只能在 chip 上带一个 `suggestSlot` 建议;真正生效的只有这里点下去的(`ButlerSnapshot.chipPins`,main 落盘)。
// 列的是**此刻交了 chip 的插件** + **钉着但此刻不在的**(插件停了 / 说现在办不了):后者也得看得见、能取消,
// 否则一条看不见的钉位会在插件回来那一刻突然占格子。

import { useEffect, useState } from 'react'
import type { PluginChipView, PluginInfo } from '../../shared/plugins'
import { CHIP_SLOTS } from '../../shared/butler'
import { fieldId } from './settings-shared'

/** 第 2 格由内置的「看待裁决 · N」在有候选时占着(butler-chips.ts 的 scan-inbox)。 */
const INBOX_SLOT = 2

interface Row {
  key: string
  label: string
  plugin: string
  suggestSlot?: number
  /** 此刻这颗在不在池子里(插件在跑、而且交了它)。 */
  live: boolean
}

export function chipPinRows(chips: readonly PluginChipView[], pins: Readonly<Record<string, number>>): Row[] {
  const rows: Row[] = chips.map((c) => ({ key: c.key, label: c.label, plugin: c.plugin, suggestSlot: c.suggestSlot, live: true }))
  const seen = new Set(rows.map((r) => r.key))
  for (const key of Object.keys(pins).sort()) {
    if (seen.has(key)) continue
    const i = key.indexOf('/')
    rows.push({ key, label: key.slice(i + 1), plugin: key.slice(0, i), live: false })
  }
  return rows
}

export function ButlerChipPins() {
  const [chips, setChips] = useState<PluginChipView[]>([])
  const [pins, setPins] = useState<Record<string, number>>({})
  const [names, setNames] = useState<Record<string, string>>({})

  useEffect(() => {
    let alive = true
    const loadChips = (): void => {
      window.api.plugins
        .chips()
        .then((l) => alive && setChips(l))
        .catch(() => {})
    }
    const nameMap = (list: PluginInfo[]): Record<string, string> => Object.fromEntries(list.map((p) => [p.id, p.name]))
    loadChips()
    window.api.butler
      .get()
      .then((s) => alive && setPins(s.chipPins ?? {}))
      .catch(() => {})
    window.api.plugins
      .list()
      .then((s) => alive && setNames(nameMap(s.plugins)))
      .catch(() => {})
    const offChips = window.api.plugins.onChipsChanged(loadChips)
    const offPlugins = window.api.plugins.onChanged((s) => setNames(nameMap(s.plugins)))
    const offButler = window.api.butler.onChange((ev) => {
      if (ev.kind === 'change') setPins(ev.snapshot.chipPins ?? {})
    })
    return () => {
      alive = false
      offChips()
      offPlugins()
      offButler()
    }
  }, [])

  const setPin = (key: string, slot: number | null): void => {
    void window.api.butler
      .setChipPin(key, slot)
      .then((s) => setPins(s.chipPins ?? {}))
      .catch(() => {})
  }

  const rows = chipPinRows(chips, pins)
  const owner = (slot: number): string | undefined => Object.entries(pins).find(([, v]) => v === slot)?.[0]
  const pinnedSlots = new Set(Object.values(pins)).size

  return (
    <div className="settings__field" id={fieldId('chip-pins')} data-chip-pins>
      <span className="settings__label">快捷按钮</span>
      <span className="settings__hint">
        助理面板底下那排按钮一共 {CHIP_SLOTS} 格,按你平时点的频率轮换。插件交来的按钮可以钉在某一格,每次打开都在那儿;
        插件只能建议钉第几格,你点了才算。第 {INBOX_SLOT} 格在「待裁决」有候选时先让给「看待裁决」。
      </span>
      {rows.length === 0 ? (
        <div className="mcp__empty empty-state">现在没有插件交按钮过来。</div>
      ) : (
        rows.map((r) => {
          const slot = pins[r.key]
          const suggest = r.suggestSlot && slot === undefined ? r.suggestSlot : undefined
          const taken = suggest ? owner(suggest) : undefined
          return (
            <div className="butler__chippin" key={r.key} data-chip-pin={r.key}>
              <span className="butler__job-text">
                <span className="butler__job-name">{r.label}</span>
                <span className="settings__hint">
                  来自插件「{names[r.plugin] ?? r.plugin}」
                  {r.live ? '' : ' · 现在不在(插件没在跑,或它说现在办不了)—— 钉位留着,它回来就占那一格'}
                  {suggest ? ` · 插件建议钉在第 ${suggest} 格${taken ? `(现在是「${taken}」在那儿,钉了它会让出来)` : ''}` : ''}
                </span>
              </span>
              <select
                className="settings__input"
                value={slot === undefined ? '' : String(slot)}
                aria-label={`「${r.label}」钉在第几格`}
                onChange={(e) => setPin(r.key, e.target.value ? Number(e.target.value) : null)}
              >
                <option value="">不钉(轮换)</option>
                {Array.from({ length: CHIP_SLOTS }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    钉在第 {n} 格
                  </option>
                ))}
              </select>
              {suggest ? (
                <button type="button" className="btn btn--ghost" data-chip-pin-accept onClick={() => setPin(r.key, suggest)}>
                  按建议钉住
                </button>
              ) : null}
            </div>
          )
        })
      )}
      {pinnedSlots >= CHIP_SLOTS - 1 ? (
        <span className="settings__hint" data-chip-pins-crowded>
          已经钉了 {pinnedSlots} 格,只剩 {CHIP_SLOTS - pinnedSlots} 格轮换 —— 新加的按钮很难露面。
        </span>
      ) : null}
    </div>
  )
}
