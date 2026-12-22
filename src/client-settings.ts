/**
 * Shared browser-side client settings cache and React hook for Daybreak for DSH.
 *
 * Defaults synchronously to `{ uiDensity: 'balanced', devDiagnostics: false }`,
 * fetches `GET /plugins/immersive-companion/settings` at most once per page session
 * in browser environments, and reacts live to `daybreak:settings-changed` CustomEvents.
 */
import { useEffect, useState } from 'react'

export type UiDensity = 'rich' | 'balanced' | 'minimal'

export interface ClientSettings {
  uiDensity: UiDensity
  devDiagnostics: boolean
}

const SETTINGS_ROUTE = '/plugins/immersive-companion/settings'
const SETTINGS_CHANGED_EVENT = 'daybreak:settings-changed'

const DEFAULT_SETTINGS: ClientSettings = {
  uiDensity: 'balanced',
  devDiagnostics: false,
}

let cachedSettings: ClientSettings = { ...DEFAULT_SETTINGS }
let hasFetched = false
let inFlightFetch: Promise<void> | null = null
let cacheGen = 0
let attachedWindow: Window | null = null
const listeners = new Set<(settings: ClientSettings) => void>()

function isUiDensity(value: unknown): value is UiDensity {
  return value === 'rich' || value === 'balanced' || value === 'minimal'
}

function readDevDiagnosticsOverride(): boolean | undefined {
  try {
    const override = (globalThis as Record<string, unknown>).__DAYBREAK_DEV_DIAGNOSTICS__
    if (typeof override === 'boolean') return override
  } catch {
    /* ignore global lookup errors */
  }
  return undefined
}

function emitChange() {
  const snapshot = getCachedClientSettings()
  for (const listener of Array.from(listeners)) {
    try {
      listener(snapshot)
    } catch {
      /* listener errors must not break notifications */
    }
  }
}

function applyRawSettings(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false
  const record = raw as Record<string, unknown>
  const source =
    record.settings && typeof record.settings === 'object'
      ? (record.settings as Record<string, unknown>)
      : record

  let changed = false
  let nextDensity = cachedSettings.uiDensity
  let nextDiag = cachedSettings.devDiagnostics

  if (isUiDensity(source.uiDensity) && source.uiDensity !== nextDensity) {
    nextDensity = source.uiDensity
    changed = true
  }
  if (typeof source.devDiagnostics === 'boolean' && source.devDiagnostics !== nextDiag) {
    nextDiag = source.devDiagnostics
    changed = true
  }

  if (changed) {
    cachedSettings = { uiDensity: nextDensity, devDiagnostics: nextDiag }
    emitChange()
  }
  return changed
}

function handleSettingsChangedEvent(event: Event) {
  const detail = (event as CustomEvent).detail
  applyRawSettings(detail)
}

function ensureWindowListener() {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  if (attachedWindow === window) return
  detachWindowListener()
  try {
    window.addEventListener(SETTINGS_CHANGED_EVENT, handleSettingsChangedEvent as EventListener)
    attachedWindow = window
  } catch {
    attachedWindow = null
  }
}

function detachWindowListener() {
  if (!attachedWindow) return
  try {
    if (typeof attachedWindow.removeEventListener === 'function') {
      attachedWindow.removeEventListener(SETTINGS_CHANGED_EVENT, handleSettingsChangedEvent as EventListener)
    }
  } catch {
    /* ignore detach errors */
  }
  attachedWindow = null
}

function ensureFetchedOnce() {
  if (hasFetched || inFlightFetch !== null) return
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  const gen = cacheGen
  hasFetched = true
  inFlightFetch = (async () => {
    try {
      const response = await fetch(SETTINGS_ROUTE, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      if (gen !== cacheGen) return
      if (!response || !response.ok) return
      const body = await response.json()
      if (gen !== cacheGen) return
      applyRawSettings(body)
    } catch {
      /* offline or endpoint unavailable: keep safe defaults */
    } finally {
      if (gen === cacheGen) inFlightFetch = null
    }
  })()
}

export function getCachedClientSettings(): ClientSettings {
  const override = readDevDiagnosticsOverride()
  if (override !== undefined) {
    return { ...cachedSettings, devDiagnostics: override }
  }
  return { ...cachedSettings }
}

export function resetClientSettingsCache(): void {
  cacheGen += 1
  detachWindowListener()
  cachedSettings = { ...DEFAULT_SETTINGS }
  hasFetched = false
  inFlightFetch = null
  emitChange()
}

export function subscribeClientSettings(listener: (settings: ClientSettings) => void): () => void {
  if (typeof listener !== 'function') return () => {}
  ensureWindowListener()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useClientSettings(): ClientSettings {
  const [settings, setSettings] = useState<ClientSettings>(() => getCachedClientSettings())

  useEffect(() => {
    ensureWindowListener()
    ensureFetchedOnce()
    setSettings(getCachedClientSettings())
    return subscribeClientSettings((next) => setSettings(next))
  }, [])

  const override = readDevDiagnosticsOverride()
  if (override !== undefined && settings.devDiagnostics !== override) {
    return { ...settings, devDiagnostics: override }
  }
  return settings
}

export function useDevDiagnostics(): boolean {
  return useClientSettings().devDiagnostics
}
