#!/usr/bin/env node
/**
 * Safe rollback verifier for reverting Daybreak REVERIE Next (v0.3/v0.4) to v0.2.2.
 *
 * Guarantees B11 + B13 non-resurrection (D15 + D18):
 *   - Inspects next/control.sqlite rv_deny & rv_meta (pre_v030_thread_ids, legacy_root_tainted).
 *   - Purges any deleted pre-v030 threads from legacy memories_v2_1.sqlite, pre-v030 backup,
 *     mempipe-state.json, rollout_summaries/, resets memory_summary.md to SUMMARY_SKELETON,
 *     and resets .git to an empty 0-blob tree when surviving threads exist.
 *   - FAILS CLOSED if purge/verification cannot be proven complete: writes
 *     memoryBoardEnabled=false into settings.json and exits non-zero.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
let DatabaseSync = null
try {
  ;({ DatabaseSync } = require('node:sqlite'))
} catch {
  DatabaseSync = null
}

function parseDshHome(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dsh-home' && argv[i + 1]) return resolve(argv[i + 1])
    if (argv[i].startsWith('--dsh-home=')) return resolve(argv[i].slice('--dsh-home='.length))
  }
  const envHome = process.env.DSH_HOME
  if (envHome && envHome.trim()) return resolve(envHome.trim())
  return join(homedir(), '.dsh')
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = filePath + '.rollback-' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
}

function failClosedDisableMemory(settingsPath, reason) {
  let persistedDisabled = false
  try {
    let cur = {}
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cur = parsed
    }
    cur.memoryBoardEnabled = false
    writeJsonAtomic(settingsPath, cur)
    const verify = JSON.parse(readFileSync(settingsPath, 'utf8'))
    persistedDisabled = Boolean(verify && verify.memoryBoardEnabled === false)
  } catch (err) {
    console.error('[rollback-to-v022] CRITICAL: failed to disable memoryBoardEnabled:', err.message)
  }
  if (persistedDisabled) {
    console.error('[rollback-to-v022] FAIL-CLOSED: disabled memoryBoardEnabled=false (' + reason + ')')
  } else {
    console.error('[rollback-to-v022] FAIL-CLOSED ERROR: could not persist memoryBoardEnabled=false (' + reason + ')')
  }
  process.stdout.write(JSON.stringify({ ok: false, failClosed: persistedDisabled, persistedDisabled, reason }) + '\n')
  process.exit(1)
}

function resolveMempipeDir() {
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(scriptDir, '..', 'lib', 'mempipe'),
    join(scriptDir, '..', 'src', 'server', 'mempipe'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'migrator.py')) && existsSync(join(dir, 'mempipe.py'))) return dir
  }
  return null
}

function main() {
  const dshHome = parseDshHome(process.argv.slice(2))
  const storagesDir = join(dshHome, 'storages', 'immersive-companion')
  const settingsPath = join(storagesDir, 'settings.json')
  const legacyHome = join(storagesDir, 'memory')
  const nextRoot = join(legacyHome, 'next')
  const controlDbPath = join(nextRoot, 'control.sqlite')
  const backupDbPath = join(nextRoot, 'backups', 'pre-v030', 'memories_v2_1.sqlite')

  const legacyDbPath = join(legacyHome, 'memories_v2_1.sqlite')
  const hasAnyNextArtifact =
    existsSync(join(nextRoot, 'scopes')) ||
    existsSync(join(nextRoot, 'backups')) ||
    existsSync(join(nextRoot, 'catalog.sqlite')) ||
    existsSync(join(nextRoot, 'index.sqlite'))

  if (!existsSync(controlDbPath)) {
    // RV-017: only treat missing control.sqlite as skipped if NO Next artifacts exist.
    if (hasAnyNextArtifact) {
      failClosedDisableMemory(settingsPath, 'control-db-missing-with-next-artifacts')
    }
    process.stdout.write(JSON.stringify({ ok: true, skipped: true, reason: 'no-control-db' }) + '\n')
    return
  }
  if (!DatabaseSync) {
    failClosedDisableMemory(settingsPath, 'node-sqlite-unavailable')
  }

  let db
  let preIds = []
  let deniedIds = []
  let tainted = false
  try {
    db = new DatabaseSync(controlDbPath)
    db.exec('PRAGMA busy_timeout = 5000;')
    const metaRows = db.prepare("SELECT key, value FROM rv_meta WHERE key IN ('pre_v030_thread_ids', 'legacy_root_tainted')").all()
    const metaMap = new Map(metaRows.map((r) => [String(r.key), String(r.value)]))
    tainted = metaMap.get('legacy_root_tainted') === '1'
    const rawPre = metaMap.get('pre_v030_thread_ids')
    if (rawPre) {
      const parsed = JSON.parse(rawPre)
      if (Array.isArray(parsed)) preIds = parsed.filter((x) => typeof x === 'string' && x.length > 0)
    }
    deniedIds = db
      .prepare("SELECT target_id FROM rv_deny WHERE kind = 'session'")
      .all()
      .map((r) => String(r.target_id))
  } catch (err) {
    try { db && db.close() } catch { /* ignore */ }
    failClosedDisableMemory(settingsPath, 'control-db-read-failed:' + err.message)
  }

  // RV-017: check ALL denied IDs against actual legacy DB storage (root + backup), never trust pre_v030_thread_ids alone.
  const actualLegacyIds = new Set(preIds)
  for (const lpath of [legacyDbPath, backupDbPath]) {
    if (!existsSync(lpath)) continue
    let ldb = null
    try {
      ldb = new DatabaseSync(lpath, { readOnly: true })
      const tables = new Set(
        ldb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)),
      )
      if (tables.has('stage1_outputs')) {
        for (const r of ldb.prepare('SELECT thread_id FROM stage1_outputs').all()) {
          actualLegacyIds.add(String(r.thread_id))
        }
      }
      if (tables.has('jobs')) {
        for (const r of ldb.prepare("SELECT job_key FROM jobs WHERE kind = 'memory_stage1'").all()) {
          actualLegacyIds.add(String(r.job_key))
        }
      }
    } catch (err) {
      try { ldb && ldb.close() } catch { /* ignore */ }
      try { db.close() } catch { /* ignore */ }
      failClosedDisableMemory(settingsPath, 'legacy-db-inspect-failed:' + err.message)
    } finally {
      try { ldb && ldb.close() } catch { /* ignore */ }
    }
  }
  const targetDenied = deniedIds.filter((id) => actualLegacyIds.has(id))
  const needsPurge = tainted || targetDenied.length > 0

  if (needsPurge) {
    const mempipeDir = resolveMempipeDir()
    if (!mempipeDir) {
      try { db.close() } catch { /* ignore */ }
      failClosedDisableMemory(settingsPath, 'mempipe-dir-missing')
    }
    const pyCode = [
      'import json, sys',
      'sys.path.insert(0, sys.argv[1])',
      'import migrator',
      'res = migrator.purge_legacy_root(sys.argv[2], sys.argv[3] or None, json.loads(sys.argv[4]))',
      'print(json.dumps(res, ensure_ascii=False))',
      'sys.exit(0 if res.get("ok") else 2)',
    ].join('; ')
    const pythonBin =
      typeof process.env.DAYBREAK_PYTHON === 'string' && process.env.DAYBREAK_PYTHON.trim()
        ? process.env.DAYBREAK_PYTHON.trim()
        : 'python3'
    const proc = spawnSync(
      pythonBin,
      ['-B', '-c', pyCode, mempipeDir, legacyHome, existsSync(backupDbPath) ? backupDbPath : '', JSON.stringify(targetDenied)],
      { encoding: 'utf8', env: Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1' }) },
    )
    let parsed = null
    try {
      const lines = (proc.stdout || '').trim().split('\n').filter(Boolean)
      parsed = lines.length > 0 ? JSON.parse(lines[lines.length - 1]) : null
    } catch {
      parsed = null
    }
    if (proc.status !== 0 || !parsed || parsed.ok !== true) {
      try { db.close() } catch { /* ignore */ }
      const errCode = (parsed && parsed.error) || ('exit-' + proc.status)
      failClosedDisableMemory(settingsPath, 'legacy-purge-failed:' + errCode)
    }
  }

  try {
    // RV-017: commit legacy_root_tainted='0' and last_rollback_at_ms atomically in one transaction.
    const nowStr = String(Date.now())
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        "INSERT INTO rv_meta(key, value) VALUES('legacy_root_tainted', '0') " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run()
      db.prepare(
        "INSERT INTO rv_meta(key, value) VALUES('last_rollback_at_ms', ?) " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(nowStr)
      db.exec('COMMIT')
    } catch (txErr) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw txErr
    }
    db.close()
  } catch (err) {
    try { db.close() } catch { /* ignore */ }
    failClosedDisableMemory(settingsPath, 'control-db-update-failed:' + err.message)
  }

  process.stdout.write(JSON.stringify({ ok: true, purgedLegacy: needsPurge, deniedCount: targetDenied.length }) + '\n')
}

main()
