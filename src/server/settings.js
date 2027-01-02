/**
 * Persistent plugin settings stored in $DSH_HOME/storages/immersive-companion/settings.json.
 * Settings apply to subsequent operations and newly created conversations without mutating
 * existing conversation bindings silently.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

export const ALLOWED_SCOPES = ['session', 'project', 'global']
export const ALLOWED_MEMORY_SOURCES = ['auto', 'external', 'builtin']
export const ALLOWED_MEMORY_MODEL_MODES = ['dsh', 'custom']
export const ALLOWED_UI_DENSITIES = ['rich', 'balanced', 'minimal']
export const ALLOWED_SMART_UI_MODES = ['full', 'coexist', 'companion_only']
export const ALLOWED_MEMORY_SCOPE_MODES = ['project', 'session']
export const ALLOWED_MEMORY_CONSENT_STATES = ['confirmed', 'pending_upgrade_confirm']

const INVALID_CUSTOM_URL_META = Symbol('invalidCustomBaseUrl')

export const DEFAULT_SETTINGS = {
  defaultScope: 'session',
  globalPresetWhitelistEnabled: false,
  globalPresetWhitelist: [],
  lockGlobalUnderscoreKeys: true,
  proactiveAssist: true,
  autoSyncNativeTasks: true,
  uiDensity: 'balanced',
  smartUiMode: 'full',
  devDiagnostics: false,
  memoryBoardEnabled: true,
  memoryBoardSource: 'auto',
  memoryToolsEnabled: true,
  memoryBudgetTokens: 2500,
  memoryRecentEnabled: true,
  memoryRecentConsentState: 'confirmed',
  memoryRecentBudgetTokens: 768,
  memoryGlobalProfileEnabled: true,
  memoryScopeMode: 'project',
  memoryRetentionDays: 30,
  memoryModelMode: 'dsh',
  memoryExtractProvider: '',
  memoryExtractModel: '',
  memoryConsolidateProvider: '',
  memoryConsolidateModel: '',
  memoryCustomBaseUrl: '',
  memoryCustomExtractModel: '',
  memoryCustomConsolidateModel: '',
}

function cleanStr(v) {
  return typeof v === 'string' ? v.trim() : ''
}

function parseStrictPort(portStr) {
  if (!/^[0-9]+$/.test(portStr)) return null
  const p = Number(portStr)
  return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : null
}

export function validateCustomEndpointUrl(rawUrl, { allowEmpty = true } = {}) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, reason: 'invalid_custom_endpoint' }
  }
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    return { ok: false, reason: 'invalid_custom_endpoint' }
  }
  const s = rawUrl.replace(/^ +| +$/g, '')
  if (!s) {
    return allowEmpty ? { ok: true, url: '' } : { ok: false, reason: 'invalid_custom_endpoint' }
  }
  const match = /^(https?):\/\/([^/?#\s\\@]+)(\/[^?#\s\\]*)?$/i.exec(s)
  if (!match) {
    return { ok: false, reason: 'invalid_custom_endpoint' }
  }

  const authority = match[2]
  let portStr = null
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']')
    if (closeIdx <= 1) {
      return { ok: false, reason: 'invalid_custom_endpoint' }
    }
    const ipv6Body = authority.slice(1, closeIdx)
    if (ipv6Body.includes('[') || ipv6Body.includes(']')) {
      return { ok: false, reason: 'invalid_custom_endpoint' }
    }
    const rest = authority.slice(closeIdx + 1)
    if (rest !== '') {
      if (!rest.startsWith(':')) {
        return { ok: false, reason: 'invalid_custom_endpoint' }
      }
      portStr = rest.slice(1)
    }
  } else {
    if (authority.includes('[') || authority.includes(']')) {
      return { ok: false, reason: 'invalid_custom_endpoint' }
    }
    const colonIdx = authority.indexOf(':')
    if (colonIdx !== -1) {
      if (colonIdx === 0 || authority.indexOf(':', colonIdx + 1) !== -1) {
        return { ok: false, reason: 'invalid_custom_endpoint' }
      }
      portStr = authority.slice(colonIdx + 1)
    }
  }

  let expectedPort = null
  if (portStr !== null) {
    expectedPort = parseStrictPort(portStr)
    if (expectedPort === null) {
      return { ok: false, reason: 'invalid_custom_endpoint' }
    }
  }

  let parsed
  try {
    parsed = new URL(s)
  } catch {
    return { ok: false, reason: 'invalid_custom_endpoint' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_custom_endpoint' }
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !parsed.hostname
  ) {
    return { ok: false, reason: 'invalid_custom_endpoint' }
  }
  if (parsed.port !== '' && (expectedPort === null || Number(parsed.port) !== expectedPort)) {
    return { ok: false, reason: 'invalid_custom_endpoint' }
  }
  return { ok: true, url: s }
}

export function normalizeSettings(raw, { isExistingFile = false, forcePendingUpgradeConsent = false } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const defaultScope = ALLOWED_SCOPES.includes(src.defaultScope) ? src.defaultScope : 'session'
  const globalPresetWhitelistEnabled = Boolean(src.globalPresetWhitelistEnabled)
  const rawList = Array.isArray(src.globalPresetWhitelist) ? src.globalPresetWhitelist : []
  const globalPresetWhitelist = Array.from(
    new Set(
      rawList
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter((item) => item.length > 0),
    ),
  )
  const lockGlobalUnderscoreKeys =
    src.lockGlobalUnderscoreKeys === undefined ? true : Boolean(src.lockGlobalUnderscoreKeys)
  const proactiveAssist =
    src.proactiveAssist === undefined ? true : Boolean(src.proactiveAssist)
  const autoSyncNativeTasks =
    src.autoSyncNativeTasks === undefined ? true : Boolean(src.autoSyncNativeTasks)
  const uiDensity = ALLOWED_UI_DENSITIES.includes(src.uiDensity) ? src.uiDensity : 'balanced'
  const smartUiMode = ALLOWED_SMART_UI_MODES.includes(src.smartUiMode) ? src.smartUiMode : 'full'
  const devDiagnostics = Boolean(src.devDiagnostics)
  const memoryBoardEnabled =
    src.memoryBoardEnabled === undefined ? true : Boolean(src.memoryBoardEnabled)
  const memoryBoardSource = ALLOWED_MEMORY_SOURCES.includes(src.memoryBoardSource)
    ? src.memoryBoardSource
    : 'auto'
  const memoryToolsEnabled =
    src.memoryToolsEnabled === undefined ? true : Boolean(src.memoryToolsEnabled)
  const rawBudget = Number(src.memoryBudgetTokens)
  const memoryBudgetTokens = Number.isFinite(rawBudget)
    ? Math.max(500, Math.min(8000, Math.round(rawBudget)))
    : 2500
  const hasExplicitConsent = ALLOWED_MEMORY_CONSENT_STATES.includes(src.memoryRecentConsentState)
  const hasExplicitRecentEnabled = src.memoryRecentEnabled !== undefined
  const isLegacyMissingConsent = Boolean(
    (isExistingFile || forcePendingUpgradeConsent) && !hasExplicitConsent && !hasExplicitRecentEnabled,
  )
  const memoryRecentConsentState = hasExplicitConsent
    ? src.memoryRecentConsentState
    : isLegacyMissingConsent
      ? 'pending_upgrade_confirm'
      : 'confirmed'
  // L1 recent memory defaults ON for both fresh installs and v0.2.2 upgrades,
  // while preserving pending_upgrade_confirm so existing users see a clear dismiss / turn-off notice.
  const memoryRecentEnabled = hasExplicitRecentEnabled
    ? Boolean(src.memoryRecentEnabled)
    : true
  const rawRecentBudget = Number(src.memoryRecentBudgetTokens)
  const memoryRecentBudgetTokens = Number.isFinite(rawRecentBudget)
    ? Math.max(256, Math.min(1536, Math.round(rawRecentBudget)))
    : 768
  const memoryGlobalProfileEnabled =
    src.memoryGlobalProfileEnabled === undefined ? true : Boolean(src.memoryGlobalProfileEnabled)
  const memoryScopeMode = ALLOWED_MEMORY_SCOPE_MODES.includes(src.memoryScopeMode)
    ? src.memoryScopeMode
    : 'project'
  const rawRetention = Number(src.memoryRetentionDays)
  const memoryRetentionDays = Number.isFinite(rawRetention)
    ? Math.max(7, Math.min(365, Math.round(rawRetention)))
    : 30
  const memoryModelMode = ALLOWED_MEMORY_MODEL_MODES.includes(src.memoryModelMode)
    ? src.memoryModelMode
    : 'dsh'

  const hasExplicitUrlProp = Object.prototype.hasOwnProperty.call(src, 'memoryCustomBaseUrl')
  const rawUrlInput = hasExplicitUrlProp && src.memoryCustomBaseUrl !== undefined ? src.memoryCustomBaseUrl : ''
  const urlCheck = validateCustomEndpointUrl(rawUrlInput, { allowEmpty: true })
  const urlWasProvidedAndNonEmpty = typeof rawUrlInput === 'string' && rawUrlInput.trim().length > 0
  const hadInvalidCustomUrl =
    !urlCheck.ok ||
    (!urlWasProvidedAndNonEmpty &&
      (!hasExplicitUrlProp || rawUrlInput === '') &&
      Boolean(src[INVALID_CUSTOM_URL_META] || src.invalidCustomBaseUrl))

  const out = {
    defaultScope,
    globalPresetWhitelistEnabled,
    globalPresetWhitelist,
    lockGlobalUnderscoreKeys,
    proactiveAssist,
    autoSyncNativeTasks,
    uiDensity,
    smartUiMode,
    devDiagnostics,
    memoryBoardEnabled,
    memoryBoardSource,
    memoryToolsEnabled,
    memoryBudgetTokens,
    memoryRecentEnabled,
    memoryRecentConsentState,
    memoryRecentBudgetTokens,
    memoryGlobalProfileEnabled,
    memoryScopeMode,
    memoryRetentionDays,
    memoryModelMode,
    memoryExtractProvider: cleanStr(src.memoryExtractProvider),
    memoryExtractModel: cleanStr(src.memoryExtractModel),
    memoryConsolidateProvider: cleanStr(src.memoryConsolidateProvider),
    memoryConsolidateModel: cleanStr(src.memoryConsolidateModel),
    memoryCustomBaseUrl: urlCheck.ok ? urlCheck.url : '',
    memoryCustomExtractModel: cleanStr(src.memoryCustomExtractModel),
    memoryCustomConsolidateModel: cleanStr(src.memoryCustomConsolidateModel),
  }

  if (hadInvalidCustomUrl) {
    out.invalidCustomBaseUrl = true
    Object.defineProperty(out, INVALID_CUSTOM_URL_META, {
      value: true,
      enumerable: false,
      configurable: true,
    })
  }
  return out
}

export function sanitizeSettingsForPublic(settings) {
  const clean = normalizeSettings(settings)
  const pub = Object.assign({}, clean)
  if (clean[INVALID_CUSTOM_URL_META] || clean.invalidCustomBaseUrl) {
    pub.memoryCustomBaseUrl = ''
    pub.invalidCustomBaseUrl = true
  }
  return pub
}

export function loadSettings(filePath, opts = {}) {
  const forcePending = Boolean(opts && opts.forcePendingUpgradeConsent)
  try {
    if (!existsSync(filePath)) {
      return normalizeSettings({}, {
        isExistingFile: false,
        forcePendingUpgradeConsent: forcePending,
      })
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    return normalizeSettings(raw, {
      isExistingFile: true,
      forcePendingUpgradeConsent: forcePending,
    })
  } catch {
    return normalizeSettings({}, {
      isExistingFile: true,
      forcePendingUpgradeConsent: forcePending,
    })
  }
}

export function saveSettings(filePath, patch, opts = {}) {
  const forcePending = Boolean(opts && opts.forcePendingUpgradeConsent)
  const current = loadSettings(filePath, { forcePendingUpgradeConsent: forcePending })
  const merged = Object.assign({}, current, patch && typeof patch === 'object' ? patch : {})
  if (patch && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'memoryCustomBaseUrl')) {
    delete merged.invalidCustomBaseUrl
  }
  const next = normalizeSettings(merged, {
    isExistingFile: existsSync(filePath),
    forcePendingUpgradeConsent: forcePending,
  })
  const toPersist = Object.assign({}, next)
  delete toPersist.invalidCustomBaseUrl
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    /* keep existing permissions if filesystem disallows chmod */
  }
  const tmp = join(dir, basename(filePath) + '.tmp-' + process.pid + '-' + randomBytes(8).toString('hex'))
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
  let fd = -1
  try {
    fd = openSync(tmp, flags, 0o600)
    writeFileSync(fd, JSON.stringify(toPersist, null, 2) + '\n', 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = -1
    chmodSync(tmp, 0o600)
    renameSync(tmp, filePath)
    chmodSync(filePath, 0o600)
  } catch (err) {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw err
  }
  return next
}
