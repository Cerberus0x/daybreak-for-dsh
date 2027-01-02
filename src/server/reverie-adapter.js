/**
 * Seam 3 — Thin host-agnostic REVERIE service adapter.
 *
 * Defines a clean contract keyed by generic `scopeKey` (plus optional
 * `sessionId`) without requiring Cordis `ctx`. Composes directly over the
 * existing JS/Python memory runtime (`memory-provider.js`, `ledger.js`,
 * `mempipe-runtime.js`, `reverie-recent.js`, `reverie-profile.js`).
 */
import { projectMemorySnapshotToAssets } from './memory-provider.js'

export const REVERIE_SERVICE_METHODS = Object.freeze([
  'retrieve',
  'record',
  'profile',
  'feedback',
  'health',
  'delete',
  'export',
  'consolidate',
  'projectBoardAssets',
])

function normalizeScopeKey(raw) {
  return typeof raw === 'string' ? raw.trim() : ''
}

function normalizeHealthStatus(raw) {
  if (!raw || typeof raw !== 'object') {
    return { status: 'unknown', available: false, errorCode: null, lastConsolidatedAt: null, memoryCount: 0 }
  }
  const available = raw.available !== false
  const rawStatus = String(raw.health?.status || raw.status || '').toLowerCase()
  const enabled =
    raw.memoryEnabled !== false &&
    raw.enabled !== false &&
    raw.useMemories !== false &&
    rawStatus !== 'disabled'
  const lastConsolidatedAt =
    raw.stats?.lastConsolidatedAt ||
    raw.lastConsolidatedAt ||
    raw.stats?.lastUpdatedAt ||
    raw.lastUpdatedAt ||
    null
  const memoryCount =
    Number(raw.stats?.itemCount) ||
    Number(raw.stats?.total) ||
    Number(raw.itemCount) ||
    Number(raw.totalSessions) ||
    0
  if (!enabled) {
    return {
      status: 'disabled',
      available,
      errorCode: null,
      lastConsolidatedAt,
      memoryCount,
    }
  }
  const status = !available || rawStatus === 'error' || rawStatus === 'warning' || rawStatus === 'degraded'
    ? 'degraded'
    : 'healthy'
  const errorCode = raw.health?.errorCode
    ? String(raw.health.errorCode)
    : raw.errorCode
      ? String(raw.errorCode)
      : (raw.unavailableReason ? String(raw.unavailableReason) : null)
  return {
    status,
    available,
    errorCode,
    lastConsolidatedAt,
    memoryCount,
  }
}

export function createDshReverieAdapter({
  getReverieData,
  consolidateReverie,
  deleteReverieSession,
  recordEvent,
  recordFeedback,
  exportMemories,
  getHealth,
  projectSnapshot = projectMemorySnapshotToAssets,
} = {}) {
  async function retrieve({ scopeKey = '', sessionId = '', query = '', selectedThreadId = '' } = {}) {
    const cleanScopeKey = normalizeScopeKey(scopeKey)
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (typeof getReverieData !== 'function') {
      return {
        scopeKey: cleanScopeKey,
        scopeName: '',
        enabled: false,
        available: false,
        summaryText: '',
        sections: [],
        crossProjectItems: [],
        recentThreads: [],
        selectedDetail: null,
        stats: { itemCount: 0, rolloutCount: 0, summaryChars: 0, lastConsolidatedAt: null },
        health: { status: 'unknown', available: false, errorCode: 'adapter-unconfigured' },
      }
    }
    const raw = await getReverieData(cleanSessionId, {
      scopeKey: cleanScopeKey,
      query: typeof query === 'string' ? query : '',
      selectedThreadId: typeof selectedThreadId === 'string' ? selectedThreadId : '',
    })
    const src = raw && typeof raw === 'object' ? raw : {}
    const overview = src.overview && typeof src.overview === 'object' ? src.overview : null
    const enabled = src.memoryEnabled !== false && src.enabled !== false && src.useMemories !== false
    const available = src.available !== false
    const summaryText = typeof overview?.summaryText === 'string'
      ? overview.summaryText
      : (typeof src.summaryText === 'string' ? src.summaryText : '')
    const sections = Array.isArray(overview?.sections)
      ? overview.sections
      : (Array.isArray(src.sections) ? src.sections : [])
    const sectionItemSum = sections.reduce(
      (sum, sec) => sum + (Array.isArray(sec?.items) ? sec.items.length : 0),
      0,
    )
    const stats = src.stats && typeof src.stats === 'object'
      ? {
          itemCount: Number(src.stats.itemCount ?? src.stats.total ?? sectionItemSum) || 0,
          rolloutCount: Number(src.stats.rolloutCount ?? src.stats.rollouts ?? src.totalSessions) || 0,
          summaryChars: Number(src.stats.summaryChars ?? summaryText.length) || 0,
          lastConsolidatedAt: src.stats.lastConsolidatedAt || src.stats.lastUpdatedAt || null,
        }
      : {
          itemCount: Number.isFinite(Number(overview?.itemCount))
            ? Number(overview.itemCount)
            : sectionItemSum,
          rolloutCount: Number.isFinite(Number(overview?.rolloutCount))
            ? Number(overview.rolloutCount)
            : (Number(src.totalSessions) || 0),
          summaryChars: summaryText.length,
          lastConsolidatedAt: overview?.lastUpdatedAt || src.lastConsolidatedAt || null,
        }
    return {
      scopeKey: normalizeScopeKey(src.scopeKey || cleanScopeKey),
      scopeName: typeof src.scopeName === 'string' ? src.scopeName : '',
      enabled,
      available,
      summaryText,
      sections,
      crossProjectItems: Array.isArray(src.crossProjectItems) ? src.crossProjectItems : [],
      recentThreads: Array.isArray(src.sessions)
        ? src.sessions
        : (Array.isArray(src.recentThreads)
            ? src.recentThreads
            : (Array.isArray(src.recentItems) ? src.recentItems : [])),
      selectedDetail: src.selectedSession || null,
      stats,
      health: normalizeHealthStatus({ ...src, enabled, available, health: overview?.health || src.health, stats }),
    }
  }

  return {
    retrieve,

    async record(entry = {}) {
      if (typeof recordEvent !== 'function') {
        return { ok: false, reason: 'unsupported' }
      }
      return recordEvent(entry)
    },

    async profile({ scopeKey = '', sessionId = '' } = {}) {
      const snap = await retrieve({ scopeKey, sessionId })
      return {
        scopeKey: snap.scopeKey,
        enabled: snap.enabled,
        items: snap.crossProjectItems,
        summaryText: snap.summaryText,
      }
    },

    async feedback(entry = {}) {
      if (typeof recordFeedback !== 'function') {
        return { ok: false, reason: 'unsupported' }
      }
      return recordFeedback(entry)
    },

    async health({ scopeKey = '', sessionId = '' } = {}) {
      if (typeof getHealth === 'function') {
        const raw = await getHealth({ scopeKey: normalizeScopeKey(scopeKey), sessionId })
        return normalizeHealthStatus(raw)
      }
      const snap = await retrieve({ scopeKey, sessionId })
      return snap.health
    },

    async delete({ scopeKey = '', sessionId = '', threadId = '' } = {}) {
      const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : ''
      if (!cleanThreadId) {
        return { ok: false, reason: 'thread_id_required' }
      }
      if (typeof deleteReverieSession !== 'function') {
        return { ok: false, reason: 'unsupported' }
      }
      return deleteReverieSession(typeof sessionId === 'string' ? sessionId.trim() : '', {
        scopeKey: normalizeScopeKey(scopeKey),
        threadId: cleanThreadId,
      })
    },

    async export({ scopeKey = '', sessionId = '' } = {}) {
      const cleanScopeKey = normalizeScopeKey(scopeKey)
      if (typeof exportMemories === 'function') {
        return exportMemories({ scopeKey: cleanScopeKey, sessionId })
      }
      const snap = await retrieve({ scopeKey: cleanScopeKey, sessionId })
      return {
        version: 1,
        exportedAt: new Date().toISOString(),
        scopeKey: snap.scopeKey,
        enabled: snap.enabled,
        summaryText: snap.summaryText,
        sections: snap.sections,
        crossProjectItems: snap.crossProjectItems,
        recentThreads: snap.recentThreads,
        stats: snap.stats,
      }
    },

    async consolidate({ scopeKey = '', sessionId = '' } = {}) {
      if (typeof consolidateReverie !== 'function') {
        return { ok: false, reason: 'unsupported' }
      }
      return consolidateReverie(typeof sessionId === 'string' ? sessionId.trim() : '', {
        scopeKey: normalizeScopeKey(scopeKey),
      })
    },

    projectBoardAssets(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') {
        return projectSnapshot(snapshot)
      }
      const normalized = {
        ...snapshot,
        enabled: snapshot.enabled !== false && snapshot.useMemories !== false && snapshot.memoryEnabled !== false,
        scopeName: typeof snapshot.scopeName === 'string' ? snapshot.scopeName : '',
      }
      if (snapshot.stats && typeof snapshot.stats === 'object') {
        normalized.stats = {
          ...snapshot.stats,
          total: snapshot.stats.total ?? snapshot.stats.itemCount,
          rollouts: snapshot.stats.rollouts ?? snapshot.stats.rolloutCount,
          lastConsolidatedAt: snapshot.stats.lastConsolidatedAt ?? snapshot.stats.lastUpdatedAt ?? null,
        }
      }
      if (snapshot.health && typeof snapshot.health === 'object') {
        normalized.health = {
          ...snapshot.health,
          status: snapshot.health.status === 'degraded' ? 'error' : snapshot.health.status,
        }
      }
      return projectSnapshot(normalized)
    },
  }
}
