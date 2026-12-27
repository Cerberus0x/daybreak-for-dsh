/**
 * The ledger: one SQLite file, four tables, every write a transaction.
 *
 * Why not a JSON file plus an event log: this needs atomicity, idempotency and
 * crash recovery at the same time, and a database gives all three for free.
 * The design is deliberately small — assets hold current values, events hold
 * the audit trail, intents hold actions waiting for the model.
 *
 * Invariants this module is responsible for:
 *   - `meta.revision` only moves inside a committed transaction.
 *   - A repeated (sessionId, opId) with the same payload returns the stored
 *     result and writes nothing.
 *   - A repeated opId with a *different* payload is rejected, never replayed.
 *   - Nothing is ever silently discarded: a failure rolls the whole write back.
 */

import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'

const require = createRequire(import.meta.url)

/**
 * node:sqlite is resolved lazily: the host may run an Electron Node older than
 * the one that shipped it, and a missing binding must degrade to a clear tool
 * error instead of taking the whole plugin down at import time.
 */
let DatabaseSync = null
let sqliteError = null
try {
  ;({ DatabaseSync } = require('node:sqlite'))
} catch (error) {
  sqliteError = error
}

const SCHEMA_VERSION = 4

function qIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"'
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function tableColumns(db, name) {
  if (!tableExists(db, name)) return []
  return db.prepare(`PRAGMA table_info(${qIdent(name)})`).all()
}

function listBackupTables(db, basePrefix) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  return rows
    .map((r) => r.name)
    .filter((name) => name === basePrefix || name.startsWith(basePrefix + '_'))
}

function parseSuffixSortParts(tableName, basePrefix) {
  const suffix = tableName.slice(basePrefix.length)
  if (suffix === '') return { kind: 0, num: 0, text: '' }
  const m = /^_(\d+)$/.exec(suffix)
  if (m) return { kind: 1, num: Number(m[1]), text: suffix }
  return { kind: 2, num: Number.MAX_SAFE_INTEGER, text: suffix }
}

function sortBackupTablesChronologically(db, tableNames, basePrefix, timeColumns) {
  const meta = tableNames.map((name) => {
    const cols = new Set(tableColumns(db, name).map((c) => c.name))
    let minTimeMs = Number.POSITIVE_INFINITY
    for (const col of timeColumns) {
      if (!cols.has(col)) continue
      const row = db
        .prepare(
          `SELECT MIN(${qIdent(col)}) AS t FROM ${qIdent(name)} WHERE ${qIdent(col)} IS NOT NULL AND length(${qIdent(col)}) > 0`,
        )
        .get()
      if (row && typeof row.t === 'string') {
        const parsed = Date.parse(row.t)
        if (Number.isFinite(parsed) && parsed < minTimeMs) {
          minTimeMs = parsed
        }
      }
    }
    return {
      name,
      minTimeMs,
      suffixParts: parseSuffixSortParts(name, basePrefix),
    }
  })

  meta.sort((a, b) => {
    if (Number.isFinite(a.minTimeMs) && Number.isFinite(b.minTimeMs) && a.minTimeMs !== b.minTimeMs) {
      return a.minTimeMs - b.minTimeMs
    }
    if (a.suffixParts.kind !== b.suffixParts.kind) {
      return a.suffixParts.kind - b.suffixParts.kind
    }
    if (a.suffixParts.kind === 1 && a.suffixParts.num !== b.suffixParts.num) {
      return a.suffixParts.num - b.suffixParts.num
    }
    return a.name.localeCompare(b.name)
  })

  return meta.map((m) => m.name)
}

function deepEqualJson(a, b) {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false
      if (!deepEqualJson(a[k], b[k])) return false
    }
    return true
  }
  return false
}

function canonicalNullableJsonEqual(aStr, bStr) {
  const aNorm = aStr === undefined || aStr === null ? null : String(aStr)
  const bNorm = bStr === undefined || bStr === null ? null : String(bStr)
  if (aNorm === bNorm) return true
  if (aNorm === null || bNorm === null) return false
  try {
    return deepEqualJson(JSON.parse(aNorm), JSON.parse(bNorm))
  } catch {
    return false
  }
}

function assetsEquivalent(existingRow, incoming) {
  return (
    existingRow.type === incoming.type &&
    existingRow.label === incoming.label &&
    (existingRow.max ?? null) === (incoming.max ?? null) &&
    (existingRow.tone ?? null) === (incoming.tone ?? null) &&
    canonicalNullableJsonEqual(existingRow.value_json, incoming.value_json)
  )
}

function eventsEquivalent(existingRow, incoming) {
  return (
    existingRow.ledger_id === incoming.ledger_id &&
    existingRow.key === incoming.key &&
    existingRow.op === incoming.op &&
    (existingRow.request_hash || '') === (incoming.request_hash || '') &&
    canonicalNullableJsonEqual(existingRow.before_json, incoming.before_json) &&
    canonicalNullableJsonEqual(existingRow.after_json, incoming.after_json)
  )
}

function sanitizeSettingsAuditDetail(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return detail
  if (!('memoryCustomBaseUrl' in detail) && !('memoryCustomApiKey' in detail)) return detail
  const sanitized = {
    redactedLegacySettings: true,
    customEndpointConfigured: Boolean(detail.memoryCustomBaseUrl),
  }
  if (typeof detail.defaultScope === 'string') sanitized.defaultScope = detail.defaultScope
  if (typeof detail.memoryModelMode === 'string') sanitized.memoryModelMode = detail.memoryModelMode
  if (detail.memoryBoardEnabled !== undefined) sanitized.memoryBoardEnabled = Boolean(detail.memoryBoardEnabled)
  if (detail.memoryToolsEnabled !== undefined) sanitized.memoryToolsEnabled = Boolean(detail.memoryToolsEnabled)
  if (detail.proactiveAssist !== undefined) sanitized.proactiveAssist = Boolean(detail.proactiveAssist)
  if (detail.lockGlobalUnderscoreKeys !== undefined) {
    sanitized.lockGlobalUnderscoreKeys = Boolean(detail.lockGlobalUnderscoreKeys)
  }
  if (detail.globalPresetWhitelistEnabled !== undefined) {
    sanitized.globalPresetWhitelistEnabled = Boolean(detail.globalPresetWhitelistEnabled)
  }
  if (typeof detail.memoryBoardSource === 'string') sanitized.memoryBoardSource = detail.memoryBoardSource
  if (Number.isFinite(Number(detail.memoryBudgetTokens))) {
    sanitized.memoryBudgetTokens = Number(detail.memoryBudgetTokens)
  }
  if (Array.isArray(detail.changedFields)) {
    sanitized.changedFields = detail.changedFields.filter((x) => typeof x === 'string')
  }
  return sanitized
}

function scrubLegacySettingsAuditRows(db) {
  if (!tableExists(db, 'audit_log')) return
  const rows = db
    .prepare("SELECT seq, detail_json FROM audit_log WHERE action = 'settings' AND detail_json IS NOT NULL")
    .all()
  const updateStmt = db.prepare('UPDATE audit_log SET detail_json = ? WHERE seq = ?')
  for (const row of rows) {
    const parsed = parse(row.detail_json, null)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    if ('memoryCustomBaseUrl' in parsed || 'memoryCustomApiKey' in parsed) {
      updateStmt.run(JSON.stringify(sanitizeSettingsAuditDetail(parsed)), row.seq)
    }
  }
}

function migrateV3(db) {
  const ensureColumn = (table, column, def) => {
    const cols = tableColumns(db, table)
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`)
    }
  }
  ensureColumn('session_ledgers', 'binding_version', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn('session_ledgers', 'binding_source', "TEXT NOT NULL DEFAULT 'legacy'")
  ensureColumn('session_ledgers', 'global_write_granted', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn('session_ledgers', 'updated_at', 'TEXT')

  ensureColumn('events', 'binding_version', 'INTEGER')
  ensureColumn('events', 'actor_role', 'TEXT')
  ensureColumn('events', 'actor_preset', 'TEXT')
  ensureColumn('events', 'source_intent_seq', 'INTEGER')

  ensureColumn('intents', 'ledger_id', 'TEXT')
  ensureColumn('intents', 'binding_version', 'INTEGER')
  ensureColumn('intents', 'asset_key', 'TEXT')
  ensureColumn('intents', 'asset_instance', 'TEXT')
  ensureColumn('intents', 'settled_revision', 'INTEGER')
}

function uniqueTableName(db, base) {
  if (!tableExists(db, base)) return base
  let idx = 1
  while (tableExists(db, `${base}_${idx}`)) idx += 1
  return `${base}_${idx}`
}

function resolveEventsTableOwner(db, eventsTable) {
  if (!eventsTable) return 'legacy'
  const cols = new Set(tableColumns(db, eventsTable).map((c) => c.name))
  if (!cols.has('session_id')) return 'legacy'
  const orderCol = cols.has('seq') ? 'seq DESC' : 'rowid DESC'
  const last = db
    .prepare(
      `SELECT session_id FROM ${qIdent(eventsTable)}
       WHERE session_id IS NOT NULL AND length(session_id) > 0
       ORDER BY ${orderCol} LIMIT 1`,
    )
    .get()
  return last && typeof last.session_id === 'string' && last.session_id.length > 0 ? last.session_id : 'legacy'
}

function readMetaRevision(db, metaTable) {
  if (!metaTable) return 0
  const cols = new Set(tableColumns(db, metaTable).map((c) => c.name))
  if (!cols.has('k') || !cols.has('v')) return 0
  const row = db.prepare(`SELECT v FROM ${qIdent(metaTable)} WHERE k = 'revision'`).get()
  if (!row || row.v === null || row.v === undefined) return 0
  const num = Number(row.v)
  return Number.isInteger(num) && num >= 0 ? num : 0
}

function ensureRecoveredLedgerAndBinding(db, ledgerId, owner, stamp, existingBindingsSnapshot) {
  db.prepare('INSERT OR IGNORE INTO ledgers (ledger_id, revision, created_at) VALUES (?, 0, ?)').run(
    ledgerId,
    stamp,
  )
  if (owner && ledgerId === 'session:' + owner) {
    db.prepare(
      `INSERT OR IGNORE INTO session_ledgers
         (session_id, ledger_id, binding_version, binding_source, global_write_granted, updated_at)
       VALUES (?, ?, 1, 'legacy', 0, ?)`,
    ).run(owner, ledgerId, stamp)
  }
  const ledgerRow = db.prepare('SELECT ledger_id, revision FROM ledgers WHERE ledger_id = ?').get(ledgerId)
  if (!ledgerRow) {
    throw new LedgerError('migration-failed', { stage: 'verify-ownership', ledgerId })
  }
  if (owner && ledgerId === 'session:' + owner) {
    const bindingRow = db.prepare('SELECT ledger_id FROM session_ledgers WHERE session_id = ?').get(owner)
    const preExistedDifferent =
      existingBindingsSnapshot.has(owner) && existingBindingsSnapshot.get(owner) !== ledgerId
    if (!bindingRow || (!preExistedDifferent && bindingRow.ledger_id !== ledgerId)) {
      throw new LedgerError('migration-failed', { stage: 'verify-ownership', owner, ledgerId })
    }
  }
}

function assetTableNeedsPairedOwner(db, backupAssetsTable) {
  const assetCols = new Set(tableColumns(db, backupAssetsTable).map((c) => c.name))
  if (!assetCols.has('key') || !assetCols.has('type') || !assetCols.has('label') || !assetCols.has('value_json')) {
    throw new LedgerError('migration-failed', { stage: 'invalid-backup-schema', table: backupAssetsTable })
  }
  const hasLedgerCol = assetCols.has('ledger_id')
  const hasSessionCol = assetCols.has('session_id')
  const rows = db.prepare(`SELECT rowid AS _rid, * FROM ${qIdent(backupAssetsTable)}`).all()
  if (rows.length === 0) return false
  for (const row of rows) {
    const hasLedgerVal = hasLedgerCol && typeof row.ledger_id === 'string' && row.ledger_id.length > 0
    const hasSessionVal = hasSessionCol && typeof row.session_id === 'string' && row.session_id.length > 0
    if (!hasLedgerVal && !hasSessionVal) {
      return true
    }
  }
  return false
}

function reconcileSingleAssetsTable(db, backupAssetsTable, defaultOwner, stamp, existingBindingsSnapshot) {
  const assetCols = new Set(tableColumns(db, backupAssetsTable).map((c) => c.name))
  if (!assetCols.has('key') || !assetCols.has('type') || !assetCols.has('label') || !assetCols.has('value_json')) {
    throw new LedgerError('migration-failed', { stage: 'invalid-backup-schema', table: backupAssetsTable })
  }

  const rows = db.prepare(`SELECT rowid AS _rid, * FROM ${qIdent(backupAssetsTable)} ORDER BY rowid ASC`).all()
  const stmtGetAsset = db.prepare('SELECT type, label, value_json, max, tone FROM assets WHERE ledger_id = ? AND key = ?')
  const stmtLatestAssetEvent = db.prepare(
    'SELECT op, at FROM events WHERE ledger_id = ? AND key = ? ORDER BY seq DESC LIMIT 1',
  )
  const stmtInsertAsset = db.prepare(
    'INSERT INTO assets (ledger_id, key, type, label, value_json, max, tone, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )

  const touchedLedgers = new Set()
  const checkedKeysByLedger = new Map()

  for (const row of rows) {
    let owner = defaultOwner
    let ledgerId = 'session:' + owner
    if (assetCols.has('ledger_id') && typeof row.ledger_id === 'string' && row.ledger_id.length > 0) {
      ledgerId = row.ledger_id
      owner = ledgerId.startsWith('session:') ? ledgerId.slice('session:'.length) : null
    } else if (assetCols.has('session_id') && typeof row.session_id === 'string' && row.session_id.length > 0) {
      owner = row.session_id
      ledgerId = 'session:' + owner
    }

    ensureRecoveredLedgerAndBinding(db, ledgerId, owner, stamp, existingBindingsSnapshot)
    touchedLedgers.add(ledgerId)

    const rawRowUpdatedAt =
      assetCols.has('updated_at') && typeof row.updated_at === 'string' && row.updated_at.length > 0
        ? row.updated_at
        : null
    const incoming = {
      key: row.key,
      type: row.type,
      label: row.label,
      value_json: row.value_json,
      max: assetCols.has('max') ? row.max : null,
      tone: assetCols.has('tone') ? row.tone : null,
      updated_at: rawRowUpdatedAt || stamp,
    }

    const existing = stmtGetAsset.get(ledgerId, incoming.key)
    if (!existing) {
      const latestEvent = stmtLatestAssetEvent.get(ledgerId, incoming.key)
      const latestEventMs = latestEvent && typeof latestEvent.at === 'string' ? Date.parse(latestEvent.at) : NaN
      const rowUpdatedMs = rawRowUpdatedAt ? Date.parse(rawRowUpdatedAt) : NaN
      const hasLaterRemoval = Boolean(
        latestEvent &&
          (latestEvent.op === 'remove' || latestEvent.op === 'settle') &&
          (latestEvent.op === 'remove' ||
            !Number.isFinite(rowUpdatedMs) ||
            !Number.isFinite(latestEventMs) ||
            latestEventMs >= rowUpdatedMs),
      )
      if (hasLaterRemoval) {
        continue
      }
      stmtInsertAsset.run(
        ledgerId,
        incoming.key,
        incoming.type,
        incoming.label,
        incoming.value_json,
        incoming.max,
        incoming.tone,
        incoming.updated_at,
      )
    } else if (!assetsEquivalent(existing, incoming)) {
      throw new LedgerError('migration-conflict', {
        stage: 'reconcile-assets',
        table: backupAssetsTable,
        ledgerId,
        key: incoming.key,
      })
    }

    if (!checkedKeysByLedger.has(ledgerId)) checkedKeysByLedger.set(ledgerId, new Set())
    checkedKeysByLedger.get(ledgerId).add(incoming.key)
  }

  for (const [ledgerId, keys] of checkedKeysByLedger.entries()) {
    for (const key of keys) {
      const row = stmtGetAsset.get(ledgerId, key)
      if (!row) {
        throw new LedgerError('migration-failed', {
          stage: 'verify-assets',
          table: backupAssetsTable,
          ledgerId,
          key,
        })
      }
    }
  }

  return { rowCount: rows.length, touchedLedgers: Array.from(touchedLedgers) }
}

function reconcileSingleEventsTable(
  db,
  backupEventsTable,
  owner,
  stamp,
  existingBindingsSnapshot,
  ledgerRevisionsBeforeMeta,
) {
  const eventCols = new Set(tableColumns(db, backupEventsTable).map((c) => c.name))
  const ledgerId = 'session:' + owner
  ensureRecoveredLedgerAndBinding(db, ledgerId, owner, stamp, existingBindingsSnapshot)

  const orderExpr = eventCols.has('seq') ? 'seq ASC' : 'rowid ASC'
  const rows = db.prepare(`SELECT rowid AS _rid, * FROM ${qIdent(backupEventsTable)} ORDER BY ${orderExpr}`).all()
  const stmtGetEvent = db.prepare(
    'SELECT ledger_id, key, op, request_hash, before_json, after_json FROM events WHERE session_id = ? AND op_id = ?',
  )
  const stmtInsertEvent = db.prepare(
    `INSERT INTO events
       (at, ledger_id, session_id, op_id, request_hash, key, op, before_json, after_json, result_json, note, binding_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  )

  const preRevision = ledgerRevisionsBeforeMeta.get(ledgerId) || 0
  let newlyInserted = 0
  const checkedOps = []

  for (const row of rows) {
    const sessionId =
      eventCols.has('session_id') && typeof row.session_id === 'string' && row.session_id.length > 0
        ? row.session_id
        : owner
    const opId =
      eventCols.has('op_id') && typeof row.op_id === 'string' && row.op_id.length > 0
        ? row.op_id
        : backupEventsTable === 'events_v1'
          ? 'v1-' + row._rid
          : 'v1-' + backupEventsTable + '-' + row._rid
    const incoming = {
      at: eventCols.has('at') && row.at ? row.at : stamp,
      ledger_id: ledgerId,
      session_id: sessionId,
      op_id: opId,
      request_hash: eventCols.has('request_hash') && row.request_hash !== null ? String(row.request_hash) : '',
      key: eventCols.has('key') && row.key !== null ? String(row.key) : '',
      op: eventCols.has('op') && row.op !== null ? String(row.op) : 'set',
      before_json: eventCols.has('before_json') ? row.before_json : null,
      after_json: eventCols.has('after_json') ? row.after_json : null,
      result_json: eventCols.has('result_json') ? row.result_json : null,
      note: eventCols.has('note') ? row.note : null,
    }

    const existing = stmtGetEvent.get(incoming.session_id, incoming.op_id)
    if (!existing) {
      stmtInsertEvent.run(
        incoming.at,
        incoming.ledger_id,
        incoming.session_id,
        incoming.op_id,
        incoming.request_hash,
        incoming.key,
        incoming.op,
        incoming.before_json,
        incoming.after_json,
        incoming.result_json,
        incoming.note,
      )
      newlyInserted += 1
    } else if (!eventsEquivalent(existing, incoming)) {
      throw new LedgerError('migration-conflict', {
        stage: 'reconcile-events',
        table: backupEventsTable,
        sessionId: incoming.session_id,
        opId: incoming.op_id,
      })
    }
    checkedOps.push([incoming.session_id, incoming.op_id])
  }

  for (const [sid, oid] of checkedOps) {
    if (!stmtGetEvent.get(sid, oid)) {
      throw new LedgerError('migration-failed', {
        stage: 'verify-events',
        table: backupEventsTable,
        sessionId: sid,
        opId: oid,
      })
    }
  }

  const totalLedgerEvents = db.prepare('SELECT COUNT(*) AS n FROM events WHERE ledger_id = ?').get(ledgerId).n
  const targetRevision = Math.max(preRevision + newlyInserted, totalLedgerEvents)
  ledgerRevisionsBeforeMeta.set(ledgerId, targetRevision)
  db.prepare('UPDATE ledgers SET revision = MAX(revision, ?) WHERE ledger_id = ?').run(targetRevision, ledgerId)

  return { rowCount: rows.length, ledgerId }
}

function getRecoveryMap(db) {
  const map = new Map()
  if (!tableExists(db, 'legacy_v1_recoveries')) return map
  for (const row of db.prepare('SELECT table_name, row_count FROM legacy_v1_recoveries').all()) {
    map.set(row.table_name, row.row_count)
  }
  return map
}

function getUnsettledBackupTables(db) {
  const recorded = getRecoveryMap(db)
  const filterUnsettled = (names) =>
    names.filter((name) => {
      if (!recorded.has(name)) return true
      const cnt = db.prepare(`SELECT COUNT(*) AS n FROM ${qIdent(name)}`).get().n
      return recorded.get(name) !== cnt
    })

  return {
    assets: sortBackupTablesChronologically(db, filterUnsettled(listBackupTables(db, 'assets_v1')), 'assets_v1', [
      'updated_at',
    ]),
    events: sortBackupTablesChronologically(db, filterUnsettled(listBackupTables(db, 'events_v1')), 'events_v1', ['at']),
    meta: sortBackupTablesChronologically(db, filterUnsettled(listBackupTables(db, 'meta_v1')), 'meta_v1', []),
  }
}

/**
 * Reconcile all unsettled v1 backup tables (`assets_v1*`, `events_v1*`, `meta_v1*`)
 * chronologically and idempotently without gating on active tables being empty.
 */
function backfillFromV1Tables(db) {
  const stamp = new Date().toISOString()
  const unsettled = getUnsettledBackupTables(db)
  if (unsettled.assets.length === 0 && unsettled.events.length === 0 && unsettled.meta.length === 0) {
    return
  }

  const allAssets = sortBackupTablesChronologically(db, listBackupTables(db, 'assets_v1'), 'assets_v1', [
    'updated_at',
  ])
  const allEvents = sortBackupTablesChronologically(db, listBackupTables(db, 'events_v1'), 'events_v1', ['at'])
  const allMeta = sortBackupTablesChronologically(db, listBackupTables(db, 'meta_v1'), 'meta_v1', [])

  const eventOwners = new Map()
  for (const eTbl of allEvents) {
    eventOwners.set(eTbl, resolveEventsTableOwner(db, eTbl))
  }

  const existingBindingsSnapshot = new Map()
  for (const row of db.prepare('SELECT session_id, ledger_id FROM session_ledgers').all()) {
    existingBindingsSnapshot.set(row.session_id, row.ledger_id)
  }

  const ledgerRevisionsBeforeMeta = new Map()
  for (const row of db.prepare('SELECT ledger_id, revision FROM ledgers').all()) {
    ledgerRevisionsBeforeMeta.set(row.ledger_id, Number(row.revision || 0))
  }

  // Strictly pair each asset backup table 1-to-1 with at most one event/meta backup table.
  const consumedEventTables = new Set()
  const consumedMetaTables = new Set()
  const pairedEventByAsset = new Map()
  const pairedMetaByAsset = new Map()
  const unmatchedAssets = []

  // (a) Exact suffix match (`assets_v1<suffix>` <-> `events_v1<suffix>` / `meta_v1<suffix>`).
  for (const aTbl of allAssets) {
    const suffix = aTbl.slice('assets_v1'.length)
    const exactEvent = 'events_v1' + suffix
    if (allEvents.includes(exactEvent) && !consumedEventTables.has(exactEvent)) {
      pairedEventByAsset.set(aTbl, exactEvent)
      consumedEventTables.add(exactEvent)
    } else {
      unmatchedAssets.push(aTbl)
    }
    const exactMeta = 'meta_v1' + suffix
    if (allMeta.includes(exactMeta) && !consumedMetaTables.has(exactMeta)) {
      pairedMetaByAsset.set(aTbl, exactMeta)
      consumedMetaTables.add(exactMeta)
    }
  }

  // (b) Only allow pairing a single remaining timestamped asset table (without self-contained row owners)
  // with a single unconsumed unsuffixed `events_v1`; any multi-table ambiguity aborts & rolls back.
  const unmatchedNeedingOwner = unmatchedAssets.filter((aTbl) => assetTableNeedsPairedOwner(db, aTbl))
  if (unmatchedNeedingOwner.length >= 2) {
    throw new LedgerError('migration-conflict', {
      reason: 'ambiguous-backup-ownership',
      tables: unmatchedNeedingOwner,
    })
  }
  if (unmatchedNeedingOwner.length === 1) {
    const aTbl = unmatchedNeedingOwner[0]
    const suffix = aTbl.slice('assets_v1'.length)
    const unconsumedEvents = allEvents.filter((eTbl) => !consumedEventTables.has(eTbl))
    const canPairUnsuffixedEvents =
      suffix.startsWith('__') && unconsumedEvents.length === 1 && unconsumedEvents[0] === 'events_v1'
    if (canPairUnsuffixedEvents) {
      pairedEventByAsset.set(aTbl, 'events_v1')
      consumedEventTables.add('events_v1')
      const unconsumedMeta = allMeta.filter((mTbl) => !consumedMetaTables.has(mTbl))
      if (!pairedMetaByAsset.has(aTbl) && unconsumedMeta.length === 1 && unconsumedMeta[0] === 'meta_v1') {
        pairedMetaByAsset.set(aTbl, 'meta_v1')
        consumedMetaTables.add('meta_v1')
      }
    } else if (unconsumedEvents.length > 0) {
      throw new LedgerError('migration-conflict', {
        reason: 'ambiguous-backup-ownership',
        tables: unmatchedNeedingOwner,
      })
    }
  }

  const markRecovered = db.prepare(
    'INSERT OR REPLACE INTO legacy_v1_recoveries (table_name, row_count, recovered_at) VALUES (?, ?, ?)',
  )

  const recoveredLedgers = new Set()
  const metaRevisionsToApply = []
  const pairedMetaTables = new Set()

  for (const aTbl of unsettled.assets) {
    const pairedEvent = pairedEventByAsset.get(aTbl) || null
    const defaultOwner = pairedEvent ? eventOwners.get(pairedEvent) : 'legacy'
    const res = reconcileSingleAssetsTable(db, aTbl, defaultOwner, stamp, existingBindingsSnapshot)
    for (const lid of res.touchedLedgers) recoveredLedgers.add(lid)
    const pairedMeta = pairedMetaByAsset.get(aTbl) || null
    if (pairedMeta) {
      pairedMetaTables.add(pairedMeta)
      const metaRev = readMetaRevision(db, pairedMeta)
      if (metaRev > 0) {
        for (const lid of res.touchedLedgers) metaRevisionsToApply.push([lid, metaRev])
      }
    }
    markRecovered.run(aTbl, res.rowCount, stamp)
  }

  for (const eTbl of unsettled.events) {
    const owner = eventOwners.get(eTbl) || 'legacy'
    const suffix = eTbl.slice('events_v1'.length)
    const exactMeta = 'meta_v1' + suffix
    let pairedMeta = null
    if (allMeta.includes(exactMeta) && !consumedMetaTables.has(exactMeta)) {
      pairedMeta = exactMeta
      consumedMetaTables.add(exactMeta)
    }
    const res = reconcileSingleEventsTable(
      db,
      eTbl,
      owner,
      stamp,
      existingBindingsSnapshot,
      ledgerRevisionsBeforeMeta,
    )
    recoveredLedgers.add(res.ledgerId)
    if (pairedMeta) {
      pairedMetaTables.add(pairedMeta)
      const metaRev = readMetaRevision(db, pairedMeta)
      if (metaRev > 0) metaRevisionsToApply.push([res.ledgerId, metaRev])
    }
    markRecovered.run(eTbl, res.rowCount, stamp)
  }

  for (const mTbl of unsettled.meta) {
    const metaRev = readMetaRevision(db, mTbl)
    if (metaRev > 0 && !pairedMetaTables.has(mTbl) && !consumedMetaTables.has(mTbl) && recoveredLedgers.size === 1) {
      metaRevisionsToApply.push([Array.from(recoveredLedgers)[0], metaRev])
    }
    const rowCount = db.prepare(`SELECT COUNT(*) AS n FROM ${qIdent(mTbl)}`).get().n
    markRecovered.run(mTbl, rowCount, stamp)
  }

  for (const [lid, metaRev] of metaRevisionsToApply) {
    db.prepare('UPDATE ledgers SET revision = MAX(revision, ?) WHERE ledger_id = ?').run(metaRev, lid)
  }
}

function isSchemaCurrent(db) {
  const uv = db.prepare('PRAGMA user_version').get()
  const userVersion = uv && Number.isInteger(uv.user_version) ? uv.user_version : 0
  if (userVersion < SCHEMA_VERSION) return false
  const required = [
    'ledgers',
    'session_ledgers',
    'assets',
    'events',
    'intents',
    'settlements',
    'audit_log',
    'legacy_v1_recoveries',
  ]
  for (const t of required) {
    if (!tableExists(db, t)) return false
  }
  const assetCols = tableColumns(db, 'assets')
  if (!assetCols.some((c) => c.name === 'ledger_id')) return false
  const bindingCols = tableColumns(db, 'session_ledgers')
  if (!bindingCols.some((c) => c.name === 'binding_version')) return false
  const unsettled = getUnsettledBackupTables(db)
  if (unsettled.assets.length > 0 || unsettled.events.length > 0 || unsettled.meta.length > 0) return false
  return true
}

/**
 * v1 kept one global ledger in `assets` keyed by `key` alone. v2/v3/v4 scopes every
 * asset to a ledger id. Run the entire check, rename/DDL, in-DB idempotent backfill,
 * count/ownership verification, audit scrubbing, and user_version bump inside ONE
 * `BEGIN IMMEDIATE` transaction so an interrupted migration never leaves orphaned data.
 */
function migrate(db) {
  let inTx = false
  db.exec('BEGIN IMMEDIATE')
  inTx = true
  try {
    if (isSchemaCurrent(db)) {
      db.exec('COMMIT')
      inTx = false
      return
    }

    const assetsCols = tableColumns(db, 'assets')
    const hasLegacyV1Assets = assetsCols.length > 0 && !assetsCols.some((column) => column.name === 'ledger_id')

    if (hasLegacyV1Assets) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '')
      const backupAssetsTable = uniqueTableName(db, 'assets_v1__' + stamp)
      db.exec(`ALTER TABLE assets RENAME TO ${qIdent(backupAssetsTable)}`)

      const eventsCols = tableColumns(db, 'events')
      if (eventsCols.length > 0 && !eventsCols.some((column) => column.name === 'ledger_id')) {
        const backupEventsTable = uniqueTableName(db, 'events_v1')
        db.exec(`ALTER TABLE events RENAME TO ${qIdent(backupEventsTable)}`)
      }

      if (tableExists(db, 'meta')) {
        const backupMetaTable = uniqueTableName(db, 'meta_v1')
        db.exec(`ALTER TABLE meta RENAME TO ${qIdent(backupMetaTable)}`)
      }
    }

    db.exec(SCHEMA)
    migrateV3(db)
    backfillFromV1Tables(db)
    scrubLegacySettingsAuditRows(db)

    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec('COMMIT')
    inTx = false
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure; preserve original migration error */
      }
    }
    throw error
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ledgers (
  ledger_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_ledgers (
  session_id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL,
  binding_version INTEGER NOT NULL DEFAULT 1,
  binding_source TEXT NOT NULL DEFAULT 'legacy',
  global_write_granted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS assets (
  ledger_id TEXT NOT NULL,
  key TEXT NOT NULL,
  type TEXT NOT NULL,
  label TEXT NOT NULL,
  value_json TEXT NOT NULL,
  max REAL,
  tone TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (ledger_id, key)
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  ledger_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  op_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  key TEXT NOT NULL,
  op TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  result_json TEXT,
  note TEXT,
  binding_version INTEGER,
  actor_role TEXT,
  actor_preset TEXT,
  source_intent_seq INTEGER,
  UNIQUE (session_id, op_id)
);
CREATE TABLE IF NOT EXISTS intents (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  op_id TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  delivered_at TEXT,
  consumed_at TEXT,
  ack_note TEXT,
  ledger_id TEXT,
  binding_version INTEGER,
  asset_key TEXT,
  asset_instance TEXT,
  settled_revision INTEGER
);
CREATE TABLE IF NOT EXISTS settlements (
  ledger_id TEXT NOT NULL,
  asset_key TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  settled_at TEXT NOT NULL,
  settled_by_session TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (ledger_id, asset_key, instance_id)
);
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  session_id TEXT,
  ledger_id TEXT,
  detail_json TEXT
);
CREATE TABLE IF NOT EXISTS legacy_v1_recoveries (
  table_name TEXT PRIMARY KEY,
  row_count INTEGER NOT NULL,
  recovered_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS intents_target ON intents (target_session_id, consumed_at);
CREATE INDEX IF NOT EXISTS events_ledger ON events (ledger_id, seq);
CREATE INDEX IF NOT EXISTS audit_log_ledger ON audit_log (ledger_id, seq);
`

/** Ledger failures carry a machine-readable code the tool layer maps to output. */
export class LedgerError extends Error {
  constructor(code, detail) {
    super(code)
    this.code = code
    this.detail = detail || {}
  }
}

const TYPES = ['number', 'text', 'set', 'record', 'progress', 'series', 'deadline']

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function now() {
  return new Date().toISOString()
}

function parse(json, fallback) {
  if (json === null || json === undefined) return fallback
  try {
    return JSON.parse(json)
  } catch {
    return fallback
  }
}

/** Escape a value as an openui-lang string literal. */
function q(value) {
  const text = String(value === null || value === undefined ? '' : value)
  return '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '') + '"'
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/* --------------------------------------------------------------- validation */

function validateType(type) {
  if (TYPES.indexOf(type) < 0) throw new LedgerError('invalid-value', { field: 'type', got: type, allowed: TYPES })
}

function validateValue(type, value, max) {
  switch (type) {
    case 'number': {
      if (!finite(value)) throw new LedgerError('invalid-value', { field: 'value', got: value })
      if (finite(max) && value > max) return max
      return value
    }
    case 'text': {
      if (typeof value !== 'string') throw new LedgerError('invalid-value', { field: 'value', got: typeof value })
      return value.slice(0, 2000)
    }
    case 'set': {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new LedgerError('invalid-value', { field: 'value', got: value })
      }
      return Array.from(new Set(value))
    }
    case 'record': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new LedgerError('invalid-value', { field: 'value', got: value })
      }
      const out = {}
      for (const [field, count] of Object.entries(value)) {
        if (!finite(count)) throw new LedgerError('invalid-value', { field, got: count })
        out[field] = count
      }
      return out
    }
    case 'deadline': {
      if (typeof value !== 'string') throw new LedgerError('invalid-value', { field: 'value', got: typeof value })
      const at = Date.parse(value)
      if (!Number.isFinite(at)) throw new LedgerError('invalid-value', { field: 'value', got: value, hint: 'ISO timestamp' })
      return new Date(at).toISOString()
    }
    case 'series': {
      if (!Array.isArray(value) || value.some((item) => !finite(item))) {
        throw new LedgerError('invalid-value', { field: 'value', got: value })
      }
      return value.slice(-100)
    }
    case 'progress': {
      if (value === null || typeof value !== 'object') throw new LedgerError('invalid-value', { field: 'value' })
      const total = finite(value.total) ? value.total : 0
      const current = finite(value.current) ? value.current : 0
      const correct = finite(value.correct) ? value.correct : 0
      if (total <= 0) throw new LedgerError('invalid-value', { field: 'total', got: value.total })
      if (!(0 <= correct && correct <= current && current <= total)) {
        throw new LedgerError('invalid-value', { field: 'progress', got: value })
      }
      return { current, total, correct }
    }
    default:
      throw new LedgerError('invalid-value', { field: 'type', got: type })
  }
}

/**
 * Pure: current asset -> next asset. Kept free of IO so the rules can be tested
 * on their own, which is where most ledger bugs live.
 */
export function computeAfter(current, args) {
  const op = args.op
  const declaredType = current ? current.type : args.type
  if (current === null && (declaredType === undefined || declaredType === null)) {
    throw new LedgerError('unknown-key', { key: args.key, hint: 'first write needs type + label' })
  }
  const type = declaredType
  if (current === null) validateType(type)
  if (current !== null && args.type !== undefined && args.type !== type) {
    throw new LedgerError('type-mismatch', { key: args.key, expected: type, got: args.type })
  }

  const base = current ? parse(current.value_json, null) : null
  const max = finite(args.max) ? args.max : current ? current.max : undefined

  if (op === 'remove') return null

  if (op === 'set') return validateValue(type, args.value, max)

  if (current === null) throw new LedgerError('unknown-key', { key: args.key })

  switch (op) {
    case 'inc': {
      if (type !== 'number') throw new LedgerError('type-mismatch', { key: args.key, expected: 'number', got: type })
      if (!finite(args.value)) throw new LedgerError('invalid-value', { field: 'value', got: args.value })
      return validateValue('number', base + args.value, max)
    }
    case 'add': {
      if (type !== 'set') throw new LedgerError('type-mismatch', { key: args.key, expected: 'set', got: type })
      if (typeof args.value !== 'string') throw new LedgerError('invalid-value', { field: 'value', got: args.value })
      return Array.from(new Set(base.concat([args.value])))
    }
    case 'removeItem': {
      if (type !== 'set') throw new LedgerError('type-mismatch', { key: args.key, expected: 'set', got: type })
      if (typeof args.value !== 'string') throw new LedgerError('invalid-value', { field: 'value', got: args.value })
      return base.filter((item) => item !== args.value)
    }
    case 'incField': {
      if (type !== 'record') throw new LedgerError('type-mismatch', { key: args.key, expected: 'record', got: type })
      if (typeof args.field !== 'string' || args.field.length === 0) {
        throw new LedgerError('invalid-value', { field: 'field', hint: 'incField needs field' })
      }
      if (!finite(args.value)) throw new LedgerError('invalid-value', { field: 'value', got: args.value })
      if (!Object.prototype.hasOwnProperty.call(base, args.field)) {
        throw new LedgerError('unknown-key', { key: args.key, field: args.field, hint: 'declare the field with set first' })
      }
      const next = Object.assign({}, base)
      next[args.field] = base[args.field] + args.value
      return validateValue('record', next, max)
    }
    case 'append': {
      if (type !== 'series') throw new LedgerError('type-mismatch', { key: args.key, expected: 'series', got: type })
      if (!finite(args.value)) throw new LedgerError('invalid-value', { field: 'value', got: args.value })
      return base.concat([args.value]).slice(-100)
    }
    case 'advance': {
      if (type !== 'progress') throw new LedgerError('type-mismatch', { key: args.key, expected: 'progress', got: type })
      const delta = args.value !== null && typeof args.value === 'object' ? args.value : {}
      const next = {
        total: base.total,
        current: base.current + (finite(delta.currentDelta) ? delta.currentDelta : 0),
        correct: base.correct + (finite(delta.correctDelta) ? delta.correctDelta : 0),
      }
      return validateValue('progress', next, max)
    }
    default:
      throw new LedgerError('invalid-value', { field: 'op', got: op, allowed: ['set', 'inc', 'add', 'removeItem', 'incField', 'advance', 'remove'] })
  }
}

/* ------------------------------------------------------------------ ledger */

const INCREMENTAL_OPS = new Set(['inc', 'add', 'removeItem', 'incField', 'append', 'advance'])
const GLOBAL_META_KEYS = new Set(['_title', '_subtitle', '_badge', '_tone', '_cover', '_setStyle', '_action'])

export function isSharedLedger(ledgerId) {
  return typeof ledgerId === 'string' && (ledgerId.startsWith('project:') || ledgerId === 'global:default')
}

export function configureJournalMode(db, { busyTimeoutMs = 5000 } = {}) {
  const timeoutMs = Number.isFinite(busyTimeoutMs) && busyTimeoutMs >= 0 ? Math.trunc(busyTimeoutMs) : 5000
  let walOk = false
  try {
    const row = db.prepare('PRAGMA journal_mode = WAL').get()
    const raw =
      row && typeof row === 'object'
        ? typeof row.journal_mode === 'string'
          ? row.journal_mode
          : Object.values(row)[0]
        : row
    walOk = typeof raw === 'string' && raw.trim().toLowerCase() === 'wal'
  } catch {
    walOk = false
  }
  if (walOk) {
    return { mode: 'wal', fallback: false }
  }
  db.exec('PRAGMA journal_mode = DELETE')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec(`PRAGMA busy_timeout = ${timeoutMs}`)
  return { mode: 'delete', fallback: true }
}

export function openLedger(path) {
  if (DatabaseSync === null) {
    throw new LedgerError('ledger-unavailable', {
      hint: 'node:sqlite is not available in this runtime',
      cause: String(sqliteError && sqliteError.message ? sqliteError.message : sqliteError),
    })
  }
  const db = new DatabaseSync(path)
  let stmt
  try {
    db.exec('PRAGMA busy_timeout = 1500')
    const journal = configureJournalMode(db, { busyTimeoutMs: 5000 })
    if (!journal.fallback) {
      db.exec('PRAGMA synchronous = FULL')
    }
    migrate(db)

    stmt = {
      ledger: db.prepare('SELECT ledger_id, revision, created_at FROM ledgers WHERE ledger_id = ?'),
      ledgersSummary: db.prepare(
        `SELECT l.ledger_id, l.revision, l.created_at,
          (SELECT COUNT(*) FROM assets a WHERE a.ledger_id = l.ledger_id) AS asset_count,
          (SELECT COUNT(*) FROM session_ledgers s WHERE s.ledger_id = l.ledger_id) AS session_count
         FROM ledgers l ORDER BY l.created_at DESC`,
      ),
      insertLedger: db.prepare('INSERT OR IGNORE INTO ledgers (ledger_id, revision, created_at) VALUES (?, 0, ?)'),
      sessionLedger: db.prepare(
        'SELECT session_id, ledger_id, binding_version, binding_source, global_write_granted, updated_at FROM session_ledgers WHERE session_id = ?',
      ),
      allBindings: db.prepare(
        'SELECT session_id, ledger_id, binding_version, binding_source, global_write_granted, updated_at FROM session_ledgers ORDER BY updated_at DESC, session_id ASC',
      ),
      upsertBinding: db.prepare(
        `INSERT INTO session_ledgers (session_id, ledger_id, binding_version, binding_source, global_write_granted, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           ledger_id = excluded.ledger_id,
           binding_version = excluded.binding_version,
           binding_source = excluded.binding_source,
           global_write_granted = excluded.global_write_granted,
           updated_at = excluded.updated_at`,
      ),
      bump: db.prepare('UPDATE ledgers SET revision = revision + 1 WHERE ledger_id = ?'),
      asset: db.prepare('SELECT * FROM assets WHERE ledger_id = ? AND key = ?'),
      assets: db.prepare('SELECT * FROM assets WHERE ledger_id = ? ORDER BY rowid'),
      upsert: db.prepare(
        `INSERT INTO assets (ledger_id, key, type, label, value_json, max, tone, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ledger_id, key) DO UPDATE SET
           type = excluded.type, label = excluded.label, value_json = excluded.value_json,
           max = excluded.max, tone = excluded.tone, updated_at = excluded.updated_at`,
      ),
      drop: db.prepare('DELETE FROM assets WHERE ledger_id = ? AND key = ?'),
      dropAllAssets: db.prepare('DELETE FROM assets WHERE ledger_id = ?'),
      eventByOp: db.prepare('SELECT * FROM events WHERE session_id = ? AND op_id = ?'),
      insertEvent: db.prepare(
        `INSERT INTO events (at, ledger_id, session_id, op_id, request_hash, key, op, before_json, after_json, result_json, note, binding_version, actor_role, actor_preset, source_intent_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      updateEventResult: db.prepare('UPDATE events SET result_json = ? WHERE session_id = ? AND op_id = ?'),
      history: db.prepare('SELECT * FROM events WHERE ledger_id = ? ORDER BY seq DESC LIMIT ?'),
      intentByOp: db.prepare('SELECT * FROM intents WHERE op_id = ?'),
      insertIntent: db.prepare(
        `INSERT INTO intents (at, source_session_id, target_session_id, op_id, request_hash, payload_json, ledger_id, binding_version, asset_key, asset_instance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      pendingCount: db.prepare('SELECT COUNT(*) AS n FROM intents WHERE consumed_at IS NULL'),
      pending: db.prepare(
        'SELECT * FROM intents WHERE target_session_id = ? AND consumed_at IS NULL ORDER BY seq ASC LIMIT ?',
      ),
      markDelivered: db.prepare('UPDATE intents SET delivered_at = ? WHERE seq = ? AND delivered_at IS NULL'),
      ack: db.prepare(
        'UPDATE intents SET consumed_at = ?, ack_note = ?, settled_revision = ? WHERE seq = ? AND target_session_id = ? AND consumed_at IS NULL',
      ),
      settlement: db.prepare(
        'SELECT * FROM settlements WHERE ledger_id = ? AND asset_key = ? AND instance_id = ?',
      ),
      insertSettlement: db.prepare(
        `INSERT INTO settlements (ledger_id, asset_key, instance_id, settled_at, settled_by_session, revision)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ),
      insertAudit: db.prepare(
        'INSERT INTO audit_log (at, action, session_id, ledger_id, detail_json) VALUES (?, ?, ?, ?, ?)',
      ),
      auditAll: db.prepare('SELECT * FROM audit_log ORDER BY seq DESC LIMIT ?'),
      auditByLedger: db.prepare('SELECT * FROM audit_log WHERE ledger_id = ? ORDER BY seq DESC LIMIT ?'),
    }
  } catch (error) {
    try {
      db.close()
    } catch {
      /* ignore close failure after initialization error */
    }
    throw error
  }

  let txDepth = 0

  function transaction(fn) {
    const isOuter = txDepth === 0
    if (isOuter) db.exec('BEGIN IMMEDIATE')
    txDepth += 1
    try {
      const result = fn()
      if (isOuter) db.exec('COMMIT')
      return result
    } catch (error) {
      if (isOuter) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* The original failure is the one worth reporting. */
        }
      }
      throw error
    } finally {
      txDepth -= 1
    }
  }

  function readTransaction(fn) {
    if (txDepth > 0) return fn()
    db.exec('BEGIN')
    txDepth += 1
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    } finally {
      txDepth -= 1
    }
  }

  function formatBindingRow(sessionId, row) {
    if (!row) {
      return {
        sessionId,
        ledgerId: 'session:' + sessionId,
        bindingVersion: 0,
        bindingSource: 'unpersisted',
        globalWriteGranted: false,
        persisted: false,
        updatedAt: null,
      }
    }
    return {
      sessionId,
      ledgerId: row.ledger_id,
      bindingVersion: Number.isInteger(row.binding_version) ? row.binding_version : 1,
      bindingSource: row.binding_source || 'legacy',
      globalWriteGranted: Boolean(row.global_write_granted),
      persisted: true,
      updatedAt: row.updated_at || null,
    }
  }

  /**
   * Read-only binding lookup: NEVER writes a row to SQLite.
   * Reads (`GET /state`, `immersive_read`) stay side-effect free so future explicit
   * switches or default-scope updates work cleanly without stale implicit bindings.
   */
  function getBinding(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('no-session')
    const row = stmt.sessionLedger.get(sessionId)
    return formatBindingRow(sessionId, row)
  }

  /**
   * Persist an initial default binding inside a transaction only when one does
   * not exist yet. Existing bindings are never overwritten here.
   */
  function ensureBinding(sessionId, defaultLedgerId, source = 'default') {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('no-session')
    return transaction(() => {
      const existing = stmt.sessionLedger.get(sessionId)
      if (existing) return formatBindingRow(sessionId, existing)
      const targetLedger =
        typeof defaultLedgerId === 'string' && defaultLedgerId.length > 0
          ? defaultLedgerId
          : 'session:' + sessionId
      const stamp = now()
      stmt.insertLedger.run(targetLedger, stamp)
      stmt.upsertBinding.run(sessionId, targetLedger, 1, source, 0, stamp)
      return formatBindingRow(sessionId, stmt.sessionLedger.get(sessionId))
    })
  }

  function rowToAsset(row) {
    const out = {
      key: row.key,
      type: row.type,
      label: row.label,
      value: parse(row.value_json, null),
      updated: row.updated_at,
    }
    if (row.max !== undefined && row.max !== null) out.max = row.max
    if (row.tone !== undefined && row.tone !== null) out.tone = row.tone
    return out
  }

  function snapshotOf(ledgerId) {
    if (typeof ledgerId !== 'string' || ledgerId.length === 0) throw new LedgerError('invalid-value', { field: 'ledgerId' })
    return readTransaction(() => {
      const row = stmt.ledger.get(ledgerId)
      const assets = {}
      for (const assetRow of stmt.assets.all(ledgerId)) assets[assetRow.key] = rowToAsset(assetRow)
      return { ledgerId, revision: row === undefined ? 0 : row.revision, assets }
    })
  }

  function snapshot(sessionId) {
    return snapshotOf(getBinding(sessionId).ledgerId)
  }

  function apply(args) {
    const sessionId = args.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('no-session')

    return transaction(() => {
      let ledgerId
      let bindingVersion
      if (typeof args.targetLedgerId === 'string' && args.targetLedgerId.length > 0) {
        ledgerId = args.targetLedgerId
        stmt.insertLedger.run(ledgerId, now())
        bindingVersion = getBinding(sessionId).bindingVersion
      } else {
        const binding = ensureBinding(
          sessionId,
          args.defaultLedgerId || 'session:' + sessionId,
          args.defaultBindingSource || 'default',
        )
        ledgerId = binding.ledgerId
        bindingVersion = binding.bindingVersion
      }

      if (typeof args.expectedLedgerId === 'string' && args.expectedLedgerId !== ledgerId) {
        throw new LedgerError('binding-changed', {
          expectedLedgerId: args.expectedLedgerId,
          actualLedgerId: ledgerId,
          actualBindingVersion: bindingVersion,
        })
      }
      if (Number.isInteger(args.expectedBindingVersion) && args.expectedBindingVersion !== bindingVersion) {
        throw new LedgerError('binding-changed', {
          expected: args.expectedBindingVersion,
          actual: bindingVersion,
          actualLedgerId: ledgerId,
        })
      }
      if (args.readOnly === true) {
        throw new LedgerError('scope-read-only', {
          ledgerId,
          reason: args.readOnlyReason || 'read-only',
        })
      }
      if (args.lockUnderscoreKeys === true && typeof args.key === 'string' && args.key.startsWith('_')) {
        throw new LedgerError('underscore-locked', { key: args.key, ledgerId })
      }

      const requestHash = hash({
        ledgerId,
        sessionId,
        key: args.key,
        op: args.op,
        field: args.field,
        type: args.type,
        value: args.value,
        max: args.max,
        label: args.label,
        tone: args.tone,
        expectedRevision: args.expectedRevision,
      })

      const seen = stmt.eventByOp.get(sessionId, args.opId)
      if (seen) {
        if (seen.ledger_id !== ledgerId) {
          throw new LedgerError('binding-changed', {
            opId: args.opId,
            expectedLedgerId: seen.ledger_id,
            actualLedgerId: ledgerId,
          })
        }
        if (seen.request_hash !== requestHash) {
          throw new LedgerError('opId-conflict', { opId: args.opId, hint: 'same opId with a different payload' })
        }
        const replay = parse(seen.result_json, null)
        if (replay !== null) return Object.assign({}, replay, { replayed: true })
        throw new LedgerError('opId-conflict', { opId: args.opId, hint: 'stored result unreadable' })
      }

      const current = stmt.asset.get(ledgerId, args.key) || null
      const meta = stmt.ledger.get(ledgerId)
      const revision = meta === undefined ? 0 : meta.revision
      if (args.skipExistingUnderscore === true && typeof args.key === 'string' && args.key.startsWith('_') && current !== null) {
        return {
          ok: true,
          ledgerId,
          bindingVersion,
          revision,
          changed: [],
          skipped: true,
          assets: snapshotOf(ledgerId).assets,
        }
      }

      const shared = isSharedLedger(ledgerId)
      const allowOverwrite = args.allowOverwrite === true
      const isIncremental = INCREMENTAL_OPS.has(args.op)

      if (shared && !allowOverwrite && isIncremental && current !== null) {
        const labelChanged = typeof args.label === 'string' && args.label.length > 0 && args.label !== current.label
        const maxChanged = finite(args.max) && args.max !== current.max
        const toneChanged = typeof args.tone === 'string' && args.tone.length > 0 && args.tone !== current.tone
        if (labelChanged || maxChanged || toneChanged) {
          throw new LedgerError('revision-required', {
            key: args.key,
            ledgerId,
            actualRevision: revision,
            hint: 'metadata changes on shared ledgers require set with expectedRevision',
          })
        }
      }

      if (args.op === 'set' || args.op === 'remove') {
        if (Number.isInteger(args.expectedRevision)) {
          if (args.expectedRevision !== revision) {
            throw new LedgerError('revision-conflict', {
              expected: args.expectedRevision,
              actual: revision,
              ledgerId,
            })
          }
        } else if (shared && !allowOverwrite) {
          if (args.op === 'set' && current === null) {
            /* Atomic insert-if-not-exists inside BEGIN IMMEDIATE is allowed without expectedRevision. */
          } else if (args.op === 'set' && current !== null) {
            if (args.type !== undefined || args.createOnly === true) {
              throw new LedgerError('key-exists', {
                key: args.key,
                ledgerId,
                actualRevision: revision,
                hint: 'key already exists on shared ledger; read first and pass expectedRevision to overwrite',
              })
            }
            throw new LedgerError('revision-required', {
              key: args.key,
              ledgerId,
              actualRevision: revision,
              hint: 'shared ledger overwrite requires expectedRevision',
            })
          } else {
            throw new LedgerError('revision-required', {
              key: args.key,
              ledgerId,
              actualRevision: revision,
              hint: 'shared ledger remove requires expectedRevision',
            })
          }
        }
      }

      const after = computeAfter(current, args)
      const stamp = now()

      if (after === null) stmt.drop.run(ledgerId, args.key)
      else {
        const type = current ? current.type : args.type
        const label = isIncremental && current
          ? current.label
          : typeof args.label === 'string' && args.label.length > 0
            ? args.label
            : current
              ? current.label
              : args.key
        const nextMax = isIncremental && current
          ? (finite(current.max) ? current.max : null)
          : finite(args.max)
            ? args.max
            : current && finite(current.max)
              ? current.max
              : null
        const nextTone = isIncremental && current
          ? (current.tone || null)
          : args.tone || (current ? current.tone : null)
        stmt.upsert.run(
          ledgerId,
          args.key,
          type,
          label,
          JSON.stringify(after),
          nextMax,
          nextTone,
          stamp,
        )
      }

      stmt.bump.run(ledgerId)
      const nextRevision = revision + 1
      const beforeValue = current ? parse(current.value_json, null) : null
      const result = {
        ok: true,
        ledgerId,
        bindingVersion,
        revision: nextRevision,
        changed: [args.key],
        delta: after === null ? null : { from: beforeValue, to: after },
        assets: snapshotOf(ledgerId).assets,
      }

      stmt.insertEvent.run(
        stamp,
        ledgerId,
        sessionId,
        args.opId,
        requestHash,
        args.key,
        args.op,
        current ? current.value_json : null,
        after === null ? null : JSON.stringify(after),
        JSON.stringify(result),
        typeof args.note === 'string' ? args.note.slice(0, 500) : null,
        bindingVersion,
        typeof args.actorRole === 'string' ? args.actorRole : null,
        typeof args.actorPreset === 'string' ? args.actorPreset : null,
        Number.isInteger(args.sourceIntentSeq) ? args.sourceIntentSeq : null,
      )

      return result
    })
  }

  function applyBatch(args) {
    const sessionId = args.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('no-session')
    if (!Array.isArray(args.ops) || args.ops.length === 0 || args.ops.length > 20) {
      throw new LedgerError('invalid-value', {
        field: 'ops',
        hint: 'batch ops must be a non-empty array of at most 20 operations',
      })
    }

    return transaction(() => {
      let ledgerId
      let bindingVersion
      if (typeof args.targetLedgerId === 'string' && args.targetLedgerId.length > 0) {
        ledgerId = args.targetLedgerId
        stmt.insertLedger.run(ledgerId, now())
        bindingVersion = getBinding(sessionId).bindingVersion
      } else {
        const binding = ensureBinding(
          sessionId,
          args.defaultLedgerId || 'session:' + sessionId,
          args.defaultBindingSource || 'default',
        )
        ledgerId = binding.ledgerId
        bindingVersion = binding.bindingVersion
      }

      if (typeof args.expectedLedgerId === 'string' && args.expectedLedgerId !== ledgerId) {
        throw new LedgerError('binding-changed', {
          expectedLedgerId: args.expectedLedgerId,
          actualLedgerId: ledgerId,
          actualBindingVersion: bindingVersion,
        })
      }
      if (Number.isInteger(args.expectedBindingVersion) && args.expectedBindingVersion !== bindingVersion) {
        throw new LedgerError('binding-changed', {
          expected: args.expectedBindingVersion,
          actual: bindingVersion,
          actualLedgerId: ledgerId,
        })
      }
      if (args.readOnly === true) {
        throw new LedgerError('scope-read-only', {
          ledgerId,
          reason: args.readOnlyReason || 'read-only',
        })
      }
      for (const rawOp of args.ops) {
        if (!rawOp || typeof rawOp !== 'object' || typeof rawOp.key !== 'string' || rawOp.key.length === 0) {
          throw new LedgerError('invalid-value', { field: 'ops', hint: 'each batch op requires op and non-empty key' })
        }
        if (rawOp.op === 'batch') {
          throw new LedgerError('invalid-value', { field: 'op', got: 'batch', hint: 'nested batch ops are not supported' })
        }
        if (args.lockUnderscoreKeys === true && rawOp.key.startsWith('_')) {
          throw new LedgerError('underscore-locked', { key: rawOp.key, ledgerId })
        }
      }

      const batchHash = hash({ batch: true, ledgerId, sessionId, ops: args.ops })
      const seen = stmt.eventByOp.get(sessionId, args.opId)
      if (seen) {
        if (seen.ledger_id !== ledgerId) {
          throw new LedgerError('binding-changed', {
            opId: args.opId,
            expectedLedgerId: seen.ledger_id,
            actualLedgerId: ledgerId,
          })
        }
        if (seen.request_hash !== batchHash) {
          throw new LedgerError('opId-conflict', { opId: args.opId, hint: 'same opId with a different payload' })
        }
        const replay = parse(seen.result_json, null)
        if (replay !== null) return Object.assign({}, replay, { replayed: true })
        throw new LedgerError('opId-conflict', { opId: args.opId, hint: 'stored result unreadable' })
      }

      const meta = stmt.ledger.get(ledgerId)
      let revision = meta === undefined ? 0 : meta.revision
      const shared = isSharedLedger(ledgerId)
      const allowOverwrite = args.allowOverwrite === true
      const changed = []
      const stamp = now()
      let firstInsertedOpId = null

      if (Number.isInteger(args.expectedRevision) && args.expectedRevision !== revision) {
        throw new LedgerError('revision-conflict', {
          expected: args.expectedRevision,
          actual: revision,
          ledgerId,
        })
      }

      for (let idx = 0; idx < args.ops.length; idx += 1) {
        const subOp = args.ops[idx]
        const current = stmt.asset.get(ledgerId, subOp.key) || null
        if (args.skipExistingUnderscore === true && subOp.key.startsWith('_') && current !== null) {
          continue
        }
        if (subOp.op === 'remove' && current === null) {
          continue
        }
        const isIncremental = INCREMENTAL_OPS.has(subOp.op)
        if (shared && !allowOverwrite && !Number.isInteger(args.expectedRevision)) {
          if (isIncremental && current !== null) {
            const labelChanged = typeof subOp.label === 'string' && subOp.label.length > 0 && subOp.label !== current.label
            const maxChanged = finite(subOp.max) && subOp.max !== current.max
            const toneChanged = typeof subOp.tone === 'string' && subOp.tone.length > 0 && subOp.tone !== current.tone
            if (labelChanged || maxChanged || toneChanged) {
              throw new LedgerError('revision-required', {
                key: subOp.key,
                ledgerId,
                actualRevision: revision,
                hint: 'metadata changes on shared ledgers require set with expectedRevision',
              })
            }
          } else if (subOp.op === 'set' && current !== null) {
            throw new LedgerError(subOp.type !== undefined ? 'key-exists' : 'revision-required', {
              key: subOp.key,
              ledgerId,
              actualRevision: revision,
            })
          } else if (subOp.op === 'remove') {
            throw new LedgerError('revision-required', {
              key: subOp.key,
              ledgerId,
              actualRevision: revision,
            })
          }
        }

        const after = computeAfter(current, subOp)
        if (after === null) {
          stmt.drop.run(ledgerId, subOp.key)
        } else {
          const type = current ? current.type : subOp.type
          const label = isIncremental && current
            ? current.label
            : typeof subOp.label === 'string' && subOp.label.length > 0
              ? subOp.label
              : current
                ? current.label
                : subOp.key
          const nextMax = isIncremental && current
            ? (finite(current.max) ? current.max : null)
            : finite(subOp.max)
              ? subOp.max
              : current && finite(current.max)
                ? current.max
                : null
          const nextTone = isIncremental && current
            ? (current.tone || null)
            : subOp.tone || (current ? current.tone : null)
          stmt.upsert.run(
            ledgerId,
            subOp.key,
            type,
            label,
            JSON.stringify(after),
            nextMax,
            nextTone,
            stamp,
          )
        }

        stmt.bump.run(ledgerId)
        revision += 1
        if (!changed.includes(subOp.key)) changed.push(subOp.key)
        const opRowId = firstInsertedOpId === null ? args.opId : args.opId + ':b' + idx
        const opRowHash = firstInsertedOpId === null ? batchHash : hash({ ledgerId, sessionId, idx, subOp })
        if (firstInsertedOpId === null) firstInsertedOpId = opRowId
        stmt.insertEvent.run(
          stamp,
          ledgerId,
          sessionId,
          opRowId,
          opRowHash,
          subOp.key,
          subOp.op,
          current ? current.value_json : null,
          after === null ? null : JSON.stringify(after),
          '{}',
          typeof (subOp.note || args.note) === 'string' ? String(subOp.note || args.note).slice(0, 500) : null,
          bindingVersion,
          typeof args.actorRole === 'string' ? args.actorRole : null,
          typeof args.actorPreset === 'string' ? args.actorPreset : null,
          Number.isInteger(args.sourceIntentSeq) ? args.sourceIntentSeq : null,
        )
      }

      const result = {
        ok: true,
        ledgerId,
        bindingVersion,
        revision,
        changed,
        assets: snapshotOf(ledgerId).assets,
      }
      if (firstInsertedOpId !== null) {
        stmt.updateEventResult.run(JSON.stringify(result), sessionId, firstInsertedOpId)
      }
      return result
    })
  }

  function settleDeadline(args) {
    const sessionId = args.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('no-session')
    if (typeof args.key !== 'string' || args.key.length === 0) throw new LedgerError('invalid-value', { field: 'key' })
    const instanceId = String(args.instanceId === undefined || args.instanceId === null ? '' : args.instanceId)
    if (instanceId.length === 0) throw new LedgerError('invalid-value', { field: 'instanceId' })

    return transaction(() => {
      const binding = ensureBinding(
        sessionId,
        args.defaultLedgerId || 'session:' + sessionId,
        args.defaultBindingSource || 'default',
      )
      const ledgerId = binding.ledgerId
      const bindingVersion = binding.bindingVersion

      if (typeof args.expectedLedgerId === 'string' && args.expectedLedgerId !== ledgerId) {
        throw new LedgerError('binding-changed', {
          expectedLedgerId: args.expectedLedgerId,
          actualLedgerId: ledgerId,
          actualBindingVersion: bindingVersion,
        })
      }
      if (Number.isInteger(args.expectedBindingVersion) && args.expectedBindingVersion !== bindingVersion) {
        throw new LedgerError('binding-changed', {
          expected: args.expectedBindingVersion,
          actual: bindingVersion,
          actualLedgerId: ledgerId,
        })
      }
      if (args.readOnly === true) {
        throw new LedgerError('scope-read-only', {
          ledgerId,
          reason: args.readOnlyReason || 'read-only',
        })
      }

      const settled = stmt.settlement.get(ledgerId, args.key, instanceId)
      if (settled) {
        return {
          ok: false,
          error: 'already-settled',
          ledgerId,
          key: args.key,
          instanceId,
          revision: settled.revision,
        }
      }

      const current = stmt.asset.get(ledgerId, args.key) || null
      const currentVal = current ? String(parse(current.value_json, '')) : ''
      if (!current || current.type !== 'deadline' || currentVal !== instanceId) {
        return {
          ok: false,
          error: 'already-settled',
          ledgerId,
          key: args.key,
          instanceId,
          revision: (stmt.ledger.get(ledgerId) || { revision: 0 }).revision,
        }
      }

      const meta = stmt.ledger.get(ledgerId)
      const revision = meta === undefined ? 0 : meta.revision
      const nextRevision = revision + 1
      const stamp = now()
      const opId =
        typeof args.opId === 'string' && args.opId.length > 0
          ? args.opId
          : 'settle-' + ledgerId + '-' + args.key + '-' + instanceId + '-' + Date.now()

      stmt.drop.run(ledgerId, args.key)
      stmt.bump.run(ledgerId)
      stmt.insertSettlement.run(ledgerId, args.key, instanceId, stamp, sessionId, nextRevision)

      const assets = snapshotOf(ledgerId).assets
      const result = {
        ok: true,
        ledgerId,
        bindingVersion,
        key: args.key,
        instanceId,
        revision: nextRevision,
        changed: [args.key],
        assets,
      }

      stmt.insertEvent.run(
        stamp,
        ledgerId,
        sessionId,
        opId,
        hash({ settle: true, ledgerId, key: args.key, instanceId }),
        args.key,
        'settle',
        current.value_json,
        null,
        JSON.stringify(result),
        typeof args.note === 'string' ? args.note.slice(0, 500) : 'deadline settled',
        bindingVersion,
        typeof args.actorRole === 'string' ? args.actorRole : null,
        typeof args.actorPreset === 'string' ? args.actorPreset : null,
        Number.isInteger(args.intentSeq) ? args.intentSeq : null,
      )

      if (Number.isInteger(args.intentSeq)) {
        stmt.ack.run(stamp, 'deadline settled', nextRevision, args.intentSeq, sessionId)
      }

      stmt.insertAudit.run(
        stamp,
        'settle-deadline',
        sessionId,
        ledgerId,
        JSON.stringify({ key: args.key, instanceId, revision: nextRevision }),
      )

      return result
    })
  }

  function historyOf(ledgerId, keys, limit) {
    if (typeof ledgerId !== 'string' || ledgerId.length === 0) throw new LedgerError('invalid-value', { field: 'ledgerId' })
    const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
    let rows
    if (Array.isArray(keys) && keys.length > 0) {
      const cleaned = keys.filter((k) => typeof k === 'string' && k.length > 0)
      if (cleaned.length > 0) {
        const placeholders = cleaned.map(() => '?').join(', ')
        const qStmt = db.prepare(
          `SELECT * FROM events WHERE ledger_id = ? AND key IN (${placeholders}) ORDER BY seq DESC LIMIT ?`,
        )
        rows = qStmt.all(ledgerId, ...cleaned, cap)
      } else {
        rows = stmt.history.all(ledgerId, cap)
      }
    } else {
      rows = stmt.history.all(ledgerId, cap)
    }
    return rows.map((row) => ({
      seq: row.seq,
      at: row.at,
      ledgerId: row.ledger_id,
      sessionId: row.session_id,
      key: row.key,
      op: row.op,
      before: parse(row.before_json, null),
      after: parse(row.after_json, null),
      note: row.note,
      bindingVersion: row.binding_version ?? null,
      actorRole: row.actor_role ?? null,
      actorPreset: row.actor_preset ?? null,
    }))
  }

  function history(sessionId, keys, limit) {
    return historyOf(getBinding(sessionId).ledgerId, keys, limit)
  }

  function pushIntent(envelope) {
    if (typeof envelope.targetSessionId !== 'string' || envelope.targetSessionId.length === 0) {
      throw new LedgerError('no-session', { field: 'targetSessionId' })
    }
    const requestHash = hash(envelope)
    return transaction(() => {
      const seen = stmt.intentByOp.get(envelope.opId)
      if (seen) {
        if (seen.request_hash !== requestHash) throw new LedgerError('opId-conflict', { opId: envelope.opId })
        return { ok: true, seq: seen.seq, replayed: true }
      }
      const info = stmt.insertIntent.run(
        now(),
        envelope.sourceSessionId || envelope.targetSessionId,
        envelope.targetSessionId,
        envelope.opId,
        requestHash,
        JSON.stringify(envelope),
        typeof envelope.ledgerId === 'string' ? envelope.ledgerId : null,
        Number.isInteger(envelope.bindingVersion) ? envelope.bindingVersion : null,
        typeof envelope.assetKey === 'string' ? envelope.assetKey : null,
        envelope.assetInstance !== undefined && envelope.assetInstance !== null ? String(envelope.assetInstance) : null,
      )
      return { ok: true, seq: Number(info.lastInsertRowid) }
    })
  }

  function pendingIntents(sessionId, limit, markDelivered) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('no-session')
    const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
    const rows = stmt.pending.all(sessionId, cap)
    const items = rows.map((row) => ({
      seq: row.seq,
      at: row.at,
      targetSessionId: row.target_session_id,
      delivered: row.delivered_at !== null,
      ledgerId: row.ledger_id || null,
      bindingVersion: row.binding_version ?? null,
      assetKey: row.asset_key || null,
      assetInstance: row.asset_instance || null,
      payload: parse(row.payload_json, null),
    }))
    if (markDelivered !== false) {
      const stamp = now()
      for (const row of rows) stmt.markDelivered.run(stamp, row.seq)
    }
    return items
  }

  function pendingCount() {
    return stmt.pendingCount.get().n
  }

  function ackIntent(seq, sessionId, note, revision) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('no-session')
    const info = stmt.ack.run(
      now(),
      typeof note === 'string' ? note.slice(0, 500) : null,
      Number.isInteger(revision) ? revision : null,
      seq,
      sessionId,
    )
    if (Number(info.changes) === 0) {
      throw new LedgerError('not-found', { seq, hint: 'unknown, already acked, or owned by another session' })
    }
    return { ok: true, seq }
  }

  /**
   * Explicit sharing/switching: updates or inserts the session -> ledger binding,
   * increments binding_version, enforces expectedBindingVersion when given,
   * and automatically revokes global_write_granted whenever leaving global:default.
   */
  function bindSession(sessionId, ledgerId, opts = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('no-session')
    if (typeof ledgerId !== 'string' || ledgerId.length === 0) throw new LedgerError('invalid-value', { field: 'ledgerId' })
    return transaction(() => {
      const existing = stmt.sessionLedger.get(sessionId)
      const curVersion = existing
        ? (Number.isInteger(existing.binding_version) ? existing.binding_version : 1)
        : 0
      if (Number.isInteger(opts.expectedBindingVersion) && opts.expectedBindingVersion !== curVersion) {
        throw new LedgerError('binding-changed', {
          expected: opts.expectedBindingVersion,
          actual: curVersion,
          actualLedgerId: existing ? existing.ledger_id : 'session:' + sessionId,
        })
      }
      const nextVersion = curVersion + 1
      const source = typeof opts.source === 'string' && opts.source.length > 0 ? opts.source : 'manual'
      const grant = ledgerId === 'global:default' && opts.globalWriteGranted === true ? 1 : 0
      const stamp = now()

      stmt.insertLedger.run(ledgerId, stamp)
      stmt.upsertBinding.run(sessionId, ledgerId, nextVersion, source, grant, stamp)
      stmt.insertAudit.run(
        stamp,
        'bind',
        opts.actorSessionId || sessionId,
        ledgerId,
        JSON.stringify({
          fromLedgerId: existing ? existing.ledger_id : null,
          toLedgerId: ledgerId,
          bindingVersion: nextVersion,
          source,
          globalWriteGranted: Boolean(grant),
        }),
      )

      return {
        ok: true,
        sessionId,
        ledgerId,
        bindingVersion: nextVersion,
        bindingSource: source,
        globalWriteGranted: Boolean(grant),
      }
    })
  }

  function listLedgers() {
    return stmt.ledgersSummary.all().map((row) => ({
      ledgerId: row.ledger_id,
      revision: row.revision,
      createdAt: row.created_at,
      assetCount: row.asset_count,
      sessionCount: row.session_count,
    }))
  }

  function listBindings() {
    return stmt.allBindings.all().map((row) => formatBindingRow(row.session_id, row))
  }

  function importAssets({
    fromLedgerId,
    toLedgerId,
    keys,
    conflictMode = 'skip',
    includeUnderscore = false,
    actorSessionId = 'settings',
    expectedToRevision,
  }) {
    if (typeof fromLedgerId !== 'string' || fromLedgerId.length === 0) {
      throw new LedgerError('invalid-value', { field: 'fromLedgerId' })
    }
    if (typeof toLedgerId !== 'string' || toLedgerId.length === 0) {
      throw new LedgerError('invalid-value', { field: 'toLedgerId' })
    }
    if (fromLedgerId === toLedgerId) {
      throw new LedgerError('invalid-value', { field: 'toLedgerId', hint: 'source and target ledgers must differ' })
    }

    return transaction(() => {
      const fromSnap = snapshotOf(fromLedgerId)
      const stamp = now()
      stmt.insertLedger.run(toLedgerId, stamp)
      const targetMeta = stmt.ledger.get(toLedgerId)
      let targetRev = targetMeta ? targetMeta.revision : 0

      if (Number.isInteger(expectedToRevision) && expectedToRevision !== targetRev) {
        throw new LedgerError('revision-conflict', {
          expected: expectedToRevision,
          actual: targetRev,
          ledgerId: toLedgerId,
        })
      }

      const sourceRows = stmt.assets.all(fromLedgerId)
      const filterSet = Array.isArray(keys) && keys.length > 0 ? new Set(keys) : null
      const batchId = 'imp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7)
      const imported = []
      const skipped = []

      for (const row of sourceRows) {
        if (filterSet && !filterSet.has(row.key)) continue
        if (!includeUnderscore && row.key.startsWith('_')) {
          skipped.push({ key: row.key, reason: 'underscore-excluded' })
          continue
        }
        const existingTarget = stmt.asset.get(toLedgerId, row.key)
        if (existingTarget && conflictMode !== 'overwrite') {
          skipped.push({ key: row.key, reason: 'conflict' })
          continue
        }
        stmt.upsert.run(
          toLedgerId,
          row.key,
          row.type,
          row.label,
          row.value_json,
          row.max,
          row.tone,
          stamp,
        )
        imported.push(row.key)
      }

      if (imported.length > 0) {
        stmt.bump.run(toLedgerId)
        targetRev += 1
        const afterSnap = snapshotOf(toLedgerId)
        for (const importedKey of imported) {
          const copied = afterSnap.assets[importedKey]
          stmt.insertEvent.run(
            stamp,
            toLedgerId,
            actorSessionId,
            batchId + ':' + importedKey,
            hash({ batchId, fromLedgerId, toLedgerId, importedKey }),
            importedKey,
            'import',
            null,
            copied ? JSON.stringify(copied.value) : null,
            JSON.stringify({ ok: true, batchId, fromLedgerId, fromRevision: fromSnap.revision, revision: targetRev }),
            'imported from ' + fromLedgerId + ' @ rev ' + fromSnap.revision,
            null,
            'user',
            null,
            null,
          )
        }
      }

      stmt.insertAudit.run(
        stamp,
        'import',
        actorSessionId,
        toLedgerId,
        JSON.stringify({
          batchId,
          fromLedgerId,
          fromRevision: fromSnap.revision,
          toLedgerId,
          revision: targetRev,
          conflictMode,
          imported,
          skipped,
        }),
      )

      return {
        ok: true,
        batchId,
        fromLedgerId,
        fromRevision: fromSnap.revision,
        toLedgerId,
        revision: targetRev,
        imported,
        skipped,
      }
    })
  }

  function clearLedger(ledgerId, actorSessionId = 'settings') {
    if (typeof ledgerId !== 'string' || ledgerId.length === 0) throw new LedgerError('invalid-value', { field: 'ledgerId' })
    return transaction(() => {
      const stamp = now()
      stmt.insertLedger.run(ledgerId, stamp)
      const info = stmt.dropAllAssets.run(ledgerId)
      stmt.bump.run(ledgerId)
      const meta = stmt.ledger.get(ledgerId)
      const revision = meta ? meta.revision : 0
      const cleared = Number(info.changes || 0)
      stmt.insertAudit.run(
        stamp,
        'clear-ledger',
        actorSessionId,
        ledgerId,
        JSON.stringify({ cleared, revision }),
      )
      return { ok: true, ledgerId, cleared, revision }
    })
  }

  function unbindSession(sessionId, actorSessionId = 'settings') {
    return bindSession(sessionId, 'session:' + sessionId, {
      source: 'manual',
      globalWriteGranted: false,
      actorSessionId,
    })
  }

  function writeGlobalMeta({ updates, actorSessionId = 'settings' }) {
    if (!updates || typeof updates !== 'object') throw new LedgerError('invalid-value', { field: 'updates' })
    return transaction(() => {
      const ledgerId = 'global:default'
      const stamp = now()
      stmt.insertLedger.run(ledgerId, stamp)
      const meta = stmt.ledger.get(ledgerId)
      let revision = meta ? meta.revision : 0
      const changed = []

      for (const [key, rawVal] of Object.entries(updates)) {
        if (!GLOBAL_META_KEYS.has(key)) {
          throw new LedgerError('invalid-value', { field: 'key', got: key, allowed: Array.from(GLOBAL_META_KEYS) })
        }
        const current = stmt.asset.get(ledgerId, key) || null
        const strVal = rawVal === null || rawVal === undefined ? '' : String(rawVal).trim()
        if (strVal.length === 0) {
          if (current) {
            stmt.drop.run(ledgerId, key)
            changed.push(key)
          }
        } else {
          const clipped = strVal.slice(0, 2000)
          stmt.upsert.run(ledgerId, key, 'text', key, JSON.stringify(clipped), null, null, stamp)
          changed.push(key)
        }
      }

      if (changed.length > 0) {
        stmt.bump.run(ledgerId)
        revision += 1
        stmt.insertAudit.run(
          stamp,
          'global-meta',
          actorSessionId,
          ledgerId,
          JSON.stringify({ changed, revision }),
        )
      }

      return { ok: true, ledgerId, revision, changed, assets: snapshotOf(ledgerId).assets }
    })
  }

  function recordAudit(action, sessionId, ledgerId, detail) {
    const act = String(action)
    const safeDetail = act === 'settings' && detail ? sanitizeSettingsAuditDetail(detail) : detail
    stmt.insertAudit.run(
      now(),
      act,
      sessionId || null,
      ledgerId || null,
      safeDetail ? JSON.stringify(safeDetail) : null,
    )
  }

  function auditEntries(ledgerId, limit = 30) {
    const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 30
    const rows =
      typeof ledgerId === 'string' && ledgerId.length > 0
        ? stmt.auditByLedger.all(ledgerId, cap)
        : stmt.auditAll.all(cap)
    return rows.map((row) => {
      const parsed = parse(row.detail_json, null)
      return {
        seq: row.seq,
        at: row.at,
        action: row.action,
        sessionId: row.session_id,
        ledgerId: row.ledger_id,
        detail: row.action === 'settings' && parsed ? sanitizeSettingsAuditDetail(parsed) : parsed,
      }
    })
  }

  let closed = false

  return {
    getBinding,
    ensureBinding,
    snapshot,
    snapshotOf,
    apply,
    applyBatch,
    settleDeadline,
    history,
    historyOf,
    pushIntent,
    pendingIntents,
    pendingCount,
    ackIntent,
    bindSession,
    unbindSession,
    clearLedger,
    importAssets,
    writeGlobalMeta,
    listLedgers,
    listBindings,
    recordAudit,
    auditEntries,
    close: () => {
      if (closed) return
      closed = true
      db.close()
    },
    raw: db,
  }
}

/* ------------------------------------------------------------------- view */

/**
 * Render the ledger as an openui program. One fixed shape, typed per asset:
 * a number reads as a big badge, a record as a table, a set as a count, a
 * progress as current/total. Never JSON.stringify into the view — that is what
 * made the first attempt feel like a debug panel.
 */
