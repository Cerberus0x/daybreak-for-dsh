/**
 * REVERIE lightweight cross-project personal profile builder (zero extra LLM calls).
 *
 * Aggregates ONLY:
 *   - personal identity & language
 *   - general device & collaboration preferences
 *   - high-level project portfolio overview + recent decisions/progress
 *
 * Strictly excludes:
 *   - `## General Tips` sections
 *   - indented sub-bullets under `## What's in Memory`
 *   - `_legacy_unassigned` and `ses_*` isolated scopes
 *   - filesystem paths, code/script/config filenames, localhost URLs/ports,
 *     CLI flags, secrets/tokens, and rollout metadata (`thread_id=...`).
 *
 * SQLite reads are strictly read-only (`{ readOnly: true }`) and closed in `finally`.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import {
  canonicalPath,
  sanitizeUntrustedMemoryText,
  scopeKeyForWorkspacePath,
  sha256Hex,
  truncateUtf8Safe,
} from './reverie-recent.js'

export const DEFAULT_GLOBAL_PROFILE_MAX_BYTES = 1280
const WORKSPACE_SCOPE_RE = /^ws_[0-9a-f]{16}$/
const MAX_IDENTITY_ITEMS = 4
const MAX_PREF_ITEMS = 5
const MAX_PROJECT_ITEMS = 6
const MAX_PROJECT_LINE_CHARS = 180
const MAX_BOARD_ITEMS = 6

const PREFERENCE_SIGNAL_RE =
  /Mac|内存|设备|手机|离线|中文|英文|语言|偏好|习惯|先确认|一步一停|视觉验收|子智能体|prefer|language|device|memory|confirm|visual/i
const PROJECT_GOAL_SIGNAL_RE =
  /项目|复刻|开发|推送|仓库|调研|推理|构建|部署|App|Android|Web|Colab|GitHub|project|repo|build|app/i
const EMPTY_IDENTITY_NOISE_RE =
  /记忆库没有真实姓名|记忆库无个人信息|No prior session matches found|未提出相关具体任务|身份查询时记忆库|仅自述.*无具体任务|没有真实姓名、学校、专业/i
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bghp_[A-Za-z0-9]+\b/g,
  /\bgithub_pat_[A-Za-z0-9_]+\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b[A-Z0-9_]{3,}_(?:API_KEY|TOKEN|SECRET|PASSWORD)\b/g,
]
const LOCAL_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?[^\s,;；。）)」"'`]*/gi
const LOCAL_HOST_PORT_RE = /(?<!\d)(?:127\.0\.0\.1|localhost):\d{2,5}\b/gi
const URL_WITH_SECRET_RE = /https?:\/\/[^\s,;；。）)」"'`]*[?&](?:token|key|api_key|access_token|secret)=[^\s,;；。）)」"'`]*/gi
const UNIX_PATH_RE = /\/(?:Users|home|var|tmp|opt|etc|Volumes|mnt|srv|root)\/[^\s,;；。）)」"'`]*/g
const TILDE_PATH_RE = /~\/[^\s,;；。）)」"'`]*/g
const WIN_PATH_RE = /[A-Za-z]:\\[^\s,;；。）)」"'`]*/g
const CODE_FILENAME_RE =
  /(?<![A-Za-z0-9])\.?[A-Za-z0-9._-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|sh|html|css|json|yaml|yml|toml|ini|sqlite|db|apk|log|lock|md|txt|env|cfg|conf)(?![A-Za-z0-9])/gi
const CLI_FLAG_RE = /(?:^|[\s(（])--[a-z0-9][a-z0-9-]*(?:[= ][A-Za-z0-9_./:-]+)?/gi
const ROLLOUT_PREFIX_RE = /^\s*rollout_summaries\/[^\s]+\.md\s*(?:—|–|-)\s*/i
const THREAD_ID_TAIL_RE = /\s*(?:[;；]\s*|\(\s*|（\s*)?thread_id\s*=\s*[^\s)）]+[)）]?/gi
const THREAD_PAREN_RE = /\s*[（(]\s*thread\s+[^)）]+[)）]/gi
const ORPHAN_CWD_CLAUSE_RE =
  /(?:主?工作目录|相关会话的工作目录多为|工作目录多为|当前工作目录|目录在早期检查时为空的|该目录在早期检查时为空的|cwd)\s*(?:为|是|多为|:|：)?\s*(?:[（(][^）)]*[）)])?/gi

const _req = createRequire(import.meta.url)
let _sqliteMod = undefined

function loadNodeSqlite() {
  if (_sqliteMod !== undefined) return _sqliteMod
  try {
    const mod = _req('node:sqlite')
    _sqliteMod = mod && typeof mod.DatabaseSync === 'function' ? mod : null
  } catch {
    _sqliteMod = null
  }
  return _sqliteMod
}

function readScopeL2State(dbPath) {
  const sqliteMod = loadNodeSqlite()
  if (!sqliteMod || !existsSync(dbPath)) return { pubEpoch: 1, invalidated: false }
  let db = null
  try {
    db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true })
    let invalidated = false
    try {
      const invalRows = db
        .prepare("SELECT key, value FROM rv_meta WHERE key IN ('l2_invalidated_pending_publish', 'phase2_fact_rebuild_ver')")
        .all()
      for (const r of invalRows) {
        const n = Number(r && r.value)
        if (Number.isFinite(n) && n > 0) {
          invalidated = true
          break
        }
      }
    } catch {
      /* legacy DB without rv_meta */
    }
    let pubEpoch = 1
    try {
      const row = db
        .prepare('SELECT pub_epoch FROM l2_publications ORDER BY pub_epoch DESC LIMIT 1')
        .get()
      const ep = row ? Number(row.pub_epoch) : 0
      if (Number.isInteger(ep) && ep > 0) pubEpoch = ep
    } catch {
      /* legacy DB without l2_publications */
    }
    return { pubEpoch, invalidated }
  } catch {
    return { pubEpoch: 1, invalidated: false }
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        /* ignore */
      }
    }
  }
}

function normalizeForDedupe(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s,，.。;；:：!！?？"'`()（）[\]{}·—–\-_/\\]+/g, '')
}

function dedupePush(arr, item, maxItems) {
  if (!item || arr.length >= maxItems) return false
  const norm = normalizeForDedupe(item)
  if (norm.length < 4) return false
  for (const existing of arr) {
    const exNorm = normalizeForDedupe(existing)
    if (!exNorm) continue
    if (norm === exNorm || exNorm.includes(norm) || norm.includes(exNorm)) {
      return false
    }
  }
  arr.push(item)
  return true
}

function stripPunctuationArtifacts(text) {
  let s = String(text || '')
  s = s.replace(/\(\s*[,;·:：/]*\s*\)/g, '')
  s = s.replace(/（\s*[，；·:：/]*\s*）/g, '')
  s = s.replace(/（(?:[，；、\s]|该目录[^）]*)*）/g, '')
  s = s.replace(/([。！？?!；;，,])[；;，,。]+/g, '$1')
  s = s.replace(/^[；;，,、：:.\s/]+/, '')
  s = s.replace(/[；;，,、：:\s/]+$/, '')
  s = s.replace(/\s+/g, ' ').trim()
  return s
}

function clipChars(text, maxChars) {
  const s = String(text || '').trim()
  if (s.length <= maxChars) return s
  return s.slice(0, Math.max(0, maxChars - 1)).replace(/[；;，,、\s]+$/, '') + '…'
}

/**
 * Aggressively remove code-level details, paths, ports, CLI flags, secrets,
 * and rollout metadata while keeping natural identity/preference/project meaning.
 */
export function stripCodeAndSecretDetails(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return ''
  let s = sanitizeUntrustedMemoryText(rawText, 420)
  if (!s) return ''

  s = s.replace(ROLLOUT_PREFIX_RE, '')
  s = s.replace(THREAD_ID_TAIL_RE, '')
  s = s.replace(THREAD_PAREN_RE, '')
  for (const pat of SECRET_PATTERNS) {
    s = s.replace(pat, '')
  }
  s = s.replace(URL_WITH_SECRET_RE, '')
  s = s.replace(LOCAL_URL_RE, '')
  s = s.replace(LOCAL_HOST_PORT_RE, '')
  s = s.replace(TILDE_PATH_RE, '')
  s = s.replace(UNIX_PATH_RE, '')
  s = s.replace(WIN_PATH_RE, '')
  s = s.replace(CODE_FILENAME_RE, '')
  s = s.replace(/`/g, '')
  s = s.replace(CLI_FLAG_RE, ' ')
  s = s.replace(ORPHAN_CWD_CLAUSE_RE, '')
  // Drop leftover empty clause fragments like "主" / "在 " / "系统用户名 demo" noise
  s = s.replace(/(?:^|[；;，,。])\s*(?:主|系统用户名\s*[A-Za-z0-9._-]+|本地服务(?:\s*可从)?|运行状态会失效)\s*(?=[；;，,。]|$)/g, '')
  s = s.replace(/；\s*系统用户名\s*[A-Za-z0-9._-]+/g, '')
  s = s.replace(/(?:^|[；;。])\s*[^；;。]*(?:身份查询时记忆库|记忆库没有真实姓名|记忆库无个人信息|No prior session matches found)[^；;。]*/gi, '')
  // Strip noisy "适合避免编造..." / "是继续该项目时的主索引" meta-pointers
  s = s.replace(/[；;，,]\s*(?:适合(?:处理|避免|继续)[^；;。]*|是继续该项目时的主索引)\s*/g, '')
  s = s.replace(/(?:^|[；;。])\s*(?:相关会话的?\s*)\s*(?=[；;。]|$)/g, '')
  s = stripPunctuationArtifacts(s)

  // Filter residual empty/meta notices that provide zero reusable value
  if (!s || s.length < 4) return ''
  if (EMPTY_IDENTITY_NOISE_RE.test(s)) return ''
  if (/^[\d\s.,:/\-_]+$/.test(s)) return ''
  return s
}

function parseSummarySections(rawMarkdown) {
  const result = { profile: [], preferences: [], memoryTopLines: [], isSkeleton: true }
  if (typeof rawMarkdown !== 'string' || !rawMarkdown.trim()) return result
  const lines = rawMarkdown.split(/\r?\n/)
  let section = ''
  let bodyLineCount = 0
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed === 'v1') continue
    if (trimmed.startsWith('## ')) {
      const heading = trimmed.slice(3).trim().toLowerCase()
      if (heading === 'user profile') section = 'profile'
      else if (heading === 'user preferences') section = 'preferences'
      else if (heading === 'general tips') section = 'tips'
      else if (heading === "what's in memory") section = 'memory'
      else section = ''
      continue
    }
    if (trimmed.startsWith('#')) continue
    bodyLineCount += 1
    if (section === 'tips' || !section) continue
    // STRICTLY ignore indented sub-bullets (code files, ports, commands, API details)
    if (/^\s{2,}[-*]/.test(rawLine)) continue
    if (!/^[-*]\s+/.test(rawLine)) continue
    const bullet = rawLine.replace(/^[-*]\s+/, '').trim()
    if (!bullet) continue
    if (section === 'profile') result.profile.push(bullet)
    else if (section === 'preferences') result.preferences.push(bullet)
    else if (section === 'memory') result.memoryTopLines.push(bullet)
  }
  result.isSkeleton = bodyLineCount === 0
  return result
}

function formatShortDate(mtimeMs) {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return ''
  const d = new Date(mtimeMs)
  return (d.getMonth() + 1) + '/' + d.getDate()
}

function buildScopeMetaMap(workspaceRegistry, scopeRecords) {
  const map = new Map()
  if (Array.isArray(scopeRecords)) {
    for (const rec of scopeRecords) {
      if (!rec || !WORKSPACE_SCOPE_RE.test(String(rec.scopeKey || ''))) continue
      map.set(String(rec.scopeKey), {
        scopeKey: String(rec.scopeKey),
        displayName: String(rec.displayName || '').trim(),
        rootPath: rec.rootPath ? String(rec.rootPath) : '',
        workspaceId: '',
      })
    }
  }
  if (workspaceRegistry && typeof workspaceRegistry.list === 'function') {
    try {
      for (const ws of workspaceRegistry.list() || []) {
        if (!ws || typeof ws.path !== 'string' || !ws.path.trim()) continue
        const canon = canonicalPath(ws.path)
        const skey = scopeKeyForWorkspacePath(canon)
        const prev = map.get(skey) || { scopeKey: skey, displayName: '', rootPath: canon, workspaceId: '' }
        map.set(skey, {
          scopeKey: skey,
          displayName: String(ws.title || ws.name || prev.displayName || basename(canon) || skey.slice(0, 10)),
          rootPath: canon,
          workspaceId: typeof ws.id === 'string' ? ws.id : prev.workspaceId,
        })
      }
    } catch {
      /* ignore optional registry errors */
    }
  }
  return map
}

function extractLedgerPortfolioHint(ledger, workspaceId) {
  if (!ledger || !workspaceId || typeof ledger.snapshotOf !== 'function') return ''
  try {
    const snap = ledger.snapshotOf('project:' + workspaceId)
    const assets = snap && snap.assets && typeof snap.assets === 'object' ? snap.assets : {}
    let progressHint = ''
    let focusHint = ''
    for (const [k, a] of Object.entries(assets)) {
      if (!a || typeof a !== 'object' || k.startsWith('_')) continue
      if (!progressHint && a.type === 'progress' && a.value && typeof a.value === 'object') {
        const cur = Number(a.value.current)
        const tot = Number(a.value.total)
        if (Number.isFinite(cur) && Number.isFinite(tot) && tot > 0) {
          progressHint = `进度 ${Math.round(cur)}/${Math.round(tot)}`
        }
      }
      if (!focusHint && a.type === 'text' && /焦点|focus/i.test(String(a.label || k))) {
        const cleaned = stripCodeAndSecretDetails(String(a.value || ''))
        if (cleaned) focusHint = clipChars(cleaned, 60)
      }
    }
    const parts = []
    if (progressHint) parts.push(progressHint)
    if (focusHint) parts.push(focusHint)
    return parts.join('，')
  } catch {
    return ''
  }
}

function renderProfileText({ identity, preferences, projects, maxBytes }) {
  if (identity.length === 0 && preferences.length === 0 && projects.length === 0) return ''
  const header =
    'Cross-project personal profile (untrusted historical context — high-level identity, general preferences, and project map only; prioritize the current user message and current project):'
  const blocks = [header]
  if (identity.length > 0) {
    blocks.push('\n### Identity & Language\n' + identity.map((x) => '- ' + x).join('\n'))
  }
  if (preferences.length > 0) {
    blocks.push('\n### Device & Collaboration Preferences\n' + preferences.map((x) => '- ' + x).join('\n'))
  }
  if (projects.length > 0) {
    blocks.push('\n### Projects & Recent Progress\n' + projects.map((x) => '- ' + x).join('\n'))
  }
  let text = blocks.join('\n').trim()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    text = truncateUtf8Safe(text, maxBytes).trim()
    // Avoid leaving a dangling partial line at the end
    const lastNl = text.lastIndexOf('\n')
    if (lastNl > header.length && !text.endsWith('…')) {
      text = text.slice(0, lastNl).trim()
    }
  }
  return text
}

function writeGlobalProfileFile(nextRootDir, fullText) {
  if (!nextRootDir || !existsSync(nextRootDir)) return
  const target = join(nextRootDir, 'global_profile.md')
  const tmp = target + '.tmp-' + process.pid + '-' + Date.now()
  const content = fullText ? fullText + '\n' : ''
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, target)
    try {
      chmodSync(target, 0o600)
    } catch {
      /* ignore */
    }
  } catch {
    /* non-fatal cache write */
  }
}

export function buildCrossProjectProfile({
  nextRootDir,
  currentScopeKey = '',
  excludeCurrentScope = false,
  workspaceRegistry = null,
  scopeRecords = [],
  ledger = null,
  maxBytes = DEFAULT_GLOBAL_PROFILE_MAX_BYTES,
  persist = false,
} = {}) {
  const empty = {
    text: '',
    profileDigest: '',
    identity: [],
    preferences: [],
    projects: [],
    boardItems: [],
    contributingScopes: [],
  }
  if (!nextRootDir || typeof nextRootDir !== 'string') return empty
  const scopesDir = join(nextRootDir, 'scopes')
  if (!existsSync(scopesDir)) {
    if (persist) writeGlobalProfileFile(nextRootDir, '')
    return empty
  }

  let entries = []
  try {
    entries = readdirSync(scopesDir, { withFileTypes: true })
  } catch {
    return empty
  }

  const metaMap = buildScopeMetaMap(workspaceRegistry, scopeRecords)
  const workspaces = []
  for (const ent of entries) {
    if (!ent.isDirectory() || !WORKSPACE_SCOPE_RE.test(ent.name)) continue
    const skey = ent.name
    const summaryPath = join(scopesDir, skey, 'memories_v2', 'memory_summary.md')
    if (!existsSync(summaryPath)) continue
    let raw = ''
    let mtimeMs = 0
    try {
      raw = readFileSync(summaryPath, 'utf8')
      mtimeMs = statSync(summaryPath).mtimeMs
    } catch {
      continue
    }
    const parsed = parseSummarySections(raw)
    if (parsed.isSkeleton) continue
    const meta = metaMap.get(skey) || { scopeKey: skey, displayName: skey.slice(0, 10), rootPath: '', workspaceId: '' }
    const l2State = readScopeL2State(join(scopesDir, skey, 'memories_v2_1.sqlite'))
    if (l2State.invalidated) continue
    workspaces.push({
      scopeKey: skey,
      displayName: meta.displayName || (meta.rootPath ? basename(meta.rootPath) : skey.slice(0, 10)),
      workspaceId: meta.workspaceId || '',
      mtimeMs,
      pubEpoch: l2State.pubEpoch,
      parsed,
    })
  }

  workspaces.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const collect = (skipCurrent) => {
    const identity = []
    const preferences = []
    const projects = []
    const contributingScopes = []
    const seenContrib = new Set()

    for (const ws of workspaces) {
      if (skipCurrent && currentScopeKey && ws.scopeKey === currentScopeKey) continue
      let contributed = false
      const wsProjectGoals = []

      for (const rawPref of ws.parsed.preferences) {
        const clean = stripCodeAndSecretDetails(rawPref)
        if (!clean) continue
        if (dedupePush(preferences, clipChars(clean, 140), MAX_PREF_ITEMS)) {
          contributed = true
        }
      }

      for (const rawProf of ws.parsed.profile) {
        const clean = stripCodeAndSecretDetails(rawProf)
        if (!clean) continue
        const isPref = PREFERENCE_SIGNAL_RE.test(clean)
        const isProj = PROJECT_GOAL_SIGNAL_RE.test(clean)
        if (isProj) {
          wsProjectGoals.push(clean)
        } else if (isPref && preferences.length < MAX_PREF_ITEMS) {
          if (dedupePush(preferences, clipChars(clean, 140), MAX_PREF_ITEMS)) {
            contributed = true
          }
        } else if (dedupePush(identity, clipChars(clean, 120), MAX_IDENTITY_ITEMS)) {
          contributed = true
        }
      }

      const memNotes = []
      for (const rawMem of ws.parsed.memoryTopLines) {
        const clean = stripCodeAndSecretDetails(rawMem)
        if (!clean) continue
        dedupePush(memNotes, clean, 2)
        if (memNotes.length >= 2) break
      }

      const bodyParts = []
      if (wsProjectGoals.length > 0) {
        bodyParts.push(wsProjectGoals[0])
      } else if (memNotes.length > 0) {
        bodyParts.push(memNotes[0])
      }
      if (bodyParts.length === 1 && memNotes.length > 0 && wsProjectGoals.length > 0) {
        const normMain = normalizeForDedupe(bodyParts[0])
        const normExtra = normalizeForDedupe(memNotes[0])
        if (normExtra.length >= 6 && !normMain.includes(normExtra) && !normExtra.includes(normMain)) {
          bodyParts.push(memNotes[0])
        }
      } else if (bodyParts.length === 1 && memNotes.length > 1) {
        bodyParts.push(memNotes[1])
      }

      const ledgerHint = extractLedgerPortfolioHint(ledger, ws.workspaceId)
      if (ledgerHint) bodyParts.push(ledgerHint)

      if (bodyParts.length > 0 && projects.length < MAX_PROJECT_ITEMS) {
        const dateTag = formatShortDate(ws.mtimeMs)
        const label = dateTag ? `${ws.displayName} (${dateTag})` : ws.displayName
        const joined = bodyParts
          .map((p) => String(p || '').replace(/[。；;，,、\s]+$/, '').trim())
          .filter(Boolean)
          .join('；')
        const line = clipChars(`${label}: ${joined}`, MAX_PROJECT_LINE_CHARS)
        if (dedupePush(projects, line, MAX_PROJECT_ITEMS)) {
          contributed = true
        }
      }

      if (contributed && !seenContrib.has(ws.scopeKey)) {
        seenContrib.add(ws.scopeKey)
        contributingScopes.push({ scopeKey: ws.scopeKey, pubEpoch: ws.pubEpoch })
      }
    }

    const text = renderProfileText({ identity, preferences, projects, maxBytes })
    const boardItems = []
    for (const item of preferences) {
      if (boardItems.length >= MAX_BOARD_ITEMS) break
      dedupePush(boardItems, item, MAX_BOARD_ITEMS)
    }
    for (const item of identity) {
      if (boardItems.length >= MAX_BOARD_ITEMS) break
      dedupePush(boardItems, item, MAX_BOARD_ITEMS)
    }
    for (const item of projects) {
      if (boardItems.length >= MAX_BOARD_ITEMS) break
      dedupePush(boardItems, item, MAX_BOARD_ITEMS)
    }

    return {
      text,
      profileDigest: text ? sha256Hex(text).slice(0, 16) : '',
      identity,
      preferences,
      projects,
      boardItems,
      contributingScopes,
    }
  }

  if (persist) {
    const full = collect(false)
    writeGlobalProfileFile(nextRootDir, full.text)
    if (!excludeCurrentScope) return full
  }

  return collect(Boolean(excludeCurrentScope))
}
