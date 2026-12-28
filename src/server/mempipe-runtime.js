/**
 * Node-side lifecycle, loopback DSH-LLM Responses bridge, and async worker
 * manager for the REVERIE / `mempipe` subsystem.
 *
 * Guarantees:
 *   - Write & consolidate run sequentially on a single dedicated Python worker
 *     so sqlite connections never cross threads and user turns never block.
 *   - Read & retrieval (list/read/search) run on an independent read-only worker
 *     that never touches external model endpoints or API keys.
 *   - Strict model routing: `dsh` mode never falls back to third-party endpoints,
 *     and `custom` mode validates explicit http(s) URLs with zero embedded credentials.
 *   - No secrets or memory prose are ever written to logs, settings.json, or SQLite.
 */

import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateCustomEndpointUrl as validateSettingsCustomEndpointUrl } from './settings.js'

const APPROX_BYTES_PER_TOKEN = 4
const DEFAULT_READ_MAX_TOKENS = 20_000
const DEBOUNCE_CAPTURE_MS = 3_000

function truncateUtf8SafeRuntime(text, maxBytes) {
  const str = String(text || '')
  const buf = Buffer.from(str, 'utf8')
  if (buf.length <= maxBytes) return { content: str, truncated: false }
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return { content: buf.slice(0, end).toString('utf8'), truncated: true }
}
const MAX_CONTINUATION_WINDOWS = 32
const MAX_FRAME_BYTES = 4 * 1024 * 1024
const DEFAULT_READ_TIMEOUT_MS = 15_000
const DEFAULT_RECORD_TIMEOUT_MS = 120_000
const DEFAULT_CONSOLIDATE_TIMEOUT_MS = 300_000
const DEFAULT_CLOSE_TIMEOUT_MS = 2_500
const KILL_GRACE_MS = 500
const BACKOFF_SCHEDULE_MS = [0, 0, 200, 1000, 3000]

const DEFAULT_BRIDGE_MAX_REQUEST_BYTES = 2 * 1024 * 1024
const DEFAULT_BRIDGE_MAX_CONCURRENT = 2
const DEFAULT_BRIDGE_MAX_RESPONSE_BYTES = 512 * 1024
const DEFAULT_BRIDGE_TIMEOUT_MS = 180_000

const SCOPE_KEY_RE = /^(?:ws_[0-9a-f]{16}|ses_[0-9a-f]{16}|_legacy_unassigned)$/
const FILE_IPC_THRESHOLD_BYTES = 1_500_000
const MAX_TOOL_RESULT_BYTES = 64 * 1024
const MAX_TOOL_CALL_ARG_BYTES = 4 * 1024
const PENDING_ORPHAN_MAX_AGE_MS = 60 * 60 * 1000

const REQUIRED_MEMPIPE_FILES = [
  'LICENSE-APACHE-2.0.txt',
  'NOTICE.md',
  'adapter.py',
  'agent.py',
  'baseline.py',
  'engine.py',
  'fact_governance.py',
  'mempipe.py',
  'migrator.py',
  'retrieval.py',
  'search_index.py',
  join('templates', 'stage_one_input_v2.md'),
  join('templates', 'stage_one_system_v2.md'),
  join('templates', 'consolidation_v2.md'),
]

const FALLBACK_PYTHON_PATHS = [
  '/opt/dsh-go/python/bin/python3',
  '/usr/local/bin/python3',
  '/usr/bin/python3',
]

const PYTHON_UNAVAILABLE_ERRNO_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOSYS'])

function isPythonUnavailableSpawnError(err) {
  return Boolean(err && typeof err === 'object' && PYTHON_UNAVAILABLE_ERRNO_CODES.has(err.code))
}

function isExecutableRegularFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) return false
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolvePythonBinary(
  configuredBin = 'python3',
  { env = process.env, isExecutable = isExecutableRegularFile } = {},
) {
  const configured = typeof configuredBin === 'string' && configuredBin.length > 0 ? configuredBin : 'python3'
  if (configured !== 'python3') {
    return configured
  }

  const safeEnv = env && typeof env === 'object' ? env : {}
  const checkExec = typeof isExecutable === 'function' ? isExecutable : isExecutableRegularFile

  const envOverride = typeof safeEnv.DAYBREAK_PYTHON === 'string' ? safeEnv.DAYBREAK_PYTHON.trim() : ''
  if (envOverride && checkExec(envOverride)) {
    return envOverride
  }

  const rawPath = typeof safeEnv.PATH === 'string' ? safeEnv.PATH : ''
  if (rawPath) {
    for (const dir of rawPath.split(delimiter)) {
      const cleanDir = dir.trim()
      if (!cleanDir) continue
      const candidate = join(cleanDir, 'python3')
      if (checkExec(candidate)) {
        return candidate
      }
    }
  }

  for (const candidate of FALLBACK_PYTHON_PATHS) {
    if (checkExec(candidate)) {
      return candidate
    }
  }

  return 'python3'
}

export function isReadableRegularFile(filePath) {
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size <= 0) return false
    accessSync(filePath, constants.R_OK)
    return true
  } catch {
    return false
  }
}

function safeErrorCode(error, fallback = 'internal_error') {
  const raw = error && typeof error === 'object' ? error.code : null
  if (typeof raw === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw)) return raw
  return fallback
}

function makeCodeError(code, extra = null) {
  const safeCode = typeof code === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(code) ? code : 'internal_error'
  const err = new Error(safeCode)
  err.code = safeCode
  if (extra && typeof extra === 'object') Object.assign(err, extra)
  return err
}

function inspectMempipeDir(dirPath) {
  const missing = []
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    return { ok: false, dir: null, missing: REQUIRED_MEMPIPE_FILES.slice() }
  }
  const cleanDir = dirPath.trim()
  for (const rel of REQUIRED_MEMPIPE_FILES) {
    if (!isReadableRegularFile(join(cleanDir, rel))) {
      missing.push(rel)
    }
  }
  return { ok: missing.length === 0, dir: cleanDir, missing }
}

function resolveMempipeDirDetails() {
  const envDir = process.env.MEMPIPE_DIR
  if (typeof envDir === 'string' && envDir.trim().length > 0) {
    const check = inspectMempipeDir(envDir.trim())
    if (check.ok) {
      return { dir: check.dir, reason: null, missing: [], source: 'env' }
    }
    return { dir: null, reason: 'mempipe-incomplete', missing: check.missing, source: 'env' }
  }

  const here = dirname(fileURLToPath(import.meta.url))
  const bundled = join(here, 'mempipe')
  const bundledCheck = inspectMempipeDir(bundled)
  if (bundledCheck.ok) {
    return { dir: bundledCheck.dir, reason: null, missing: [], source: 'bundled' }
  }

  const sourceDir = join(here, '..', 'src', 'server', 'mempipe')
  const sourceCheck = inspectMempipeDir(sourceDir)
  if (sourceCheck.ok) {
    return { dir: sourceCheck.dir, reason: null, missing: [], source: 'source' }
  }

  return { dir: null, reason: 'mempipe-unavailable', missing: bundledCheck.missing, source: 'none' }
}

function resolveWorkerScript() {
  const here = dirname(fileURLToPath(import.meta.url))
  const direct = join(here, 'mempipe-worker.py')
  if (isReadableRegularFile(direct)) return direct
  const sibling = join(here, '..', 'src', 'server', 'mempipe-worker.py')
  if (isReadableRegularFile(sibling)) return sibling
  return null
}

export function resolveMempipeDir() {
  return resolveMempipeDirDetails().dir
}

export function validateCustomEndpointUrl(rawUrl) {
  return validateSettingsCustomEndpointUrl(rawUrl, { allowEmpty: false })
}

function truncateUtf8ByBytes(text, maxBytes) {
  const buf = Buffer.from(String(text || ''), 'utf8')
  if (buf.length <= maxBytes) return String(text || '')
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.slice(0, end).toString('utf8')
}

export function isValidScopeKey(scopeKey) {
  return typeof scopeKey === 'string' && SCOPE_KEY_RE.test(scopeKey)
}

function compactEventsForIpc(events) {
  if (!Array.isArray(events) || events.length === 0) return []
  return events.map((ev) => {
    if (!ev || typeof ev !== 'object') return ev
    if (ev.type === 'tool/result' && ev.data && ev.data.message && Array.isArray(ev.data.message.content)) {
      let remaining = MAX_TOOL_RESULT_BYTES
      let changed = false
      const nextContent = ev.data.message.content.map((part) => {
        if (!part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string') return part
        const byteLen = Buffer.byteLength(part.text, 'utf8')
        if (byteLen <= remaining) {
          remaining -= byteLen
          return part
        }
        changed = true
        const clipped = remaining > 0 ? truncateUtf8ByBytes(part.text, remaining) + '\n[truncated]' : '[truncated]'
        remaining = 0
        return Object.assign({}, part, { text: clipped })
      })
      if (changed) {
        return Object.assign({}, ev, {
          data: Object.assign({}, ev.data, {
            message: Object.assign({}, ev.data.message, { content: nextContent }),
          }),
        })
      }
      return ev
    }
    if (ev.type === 'tool/call' && ev.data && typeof ev.data === 'object') {
      const rawArgs = ev.data.arguments
      if (typeof rawArgs === 'string' && Buffer.byteLength(rawArgs, 'utf8') > MAX_TOOL_CALL_ARG_BYTES) {
        return Object.assign({}, ev, {
          data: Object.assign({}, ev.data, {
            arguments: truncateUtf8ByBytes(rawArgs, MAX_TOOL_CALL_ARG_BYTES),
          }),
        })
      }
      if (rawArgs && typeof rawArgs === 'object') {
        const serialized = JSON.stringify(rawArgs)
        if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_CALL_ARG_BYTES) {
          return Object.assign({}, ev, {
            data: Object.assign({}, ev.data, {
              arguments: truncateUtf8ByBytes(serialized, MAX_TOOL_CALL_ARG_BYTES),
            }),
          })
        }
      }
    }
    if (ev.type === 'assistant/message' && ev.data && ev.data.message && Array.isArray(ev.data.message.content)) {
      let changed = false
      const nextContent = ev.data.message.content.map((part) => {
        if (!part || part.type !== 'tool-call') return part
        const rawArgs = part.arguments
        if (typeof rawArgs === 'string' && Buffer.byteLength(rawArgs, 'utf8') > MAX_TOOL_CALL_ARG_BYTES) {
          changed = true
          return Object.assign({}, part, { arguments: truncateUtf8ByBytes(rawArgs, MAX_TOOL_CALL_ARG_BYTES) })
        }
        if (rawArgs && typeof rawArgs === 'object') {
          const serialized = JSON.stringify(rawArgs)
          if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_CALL_ARG_BYTES) {
            changed = true
            return Object.assign({}, part, { arguments: truncateUtf8ByBytes(serialized, MAX_TOOL_CALL_ARG_BYTES) })
          }
        }
        return part
      })
      if (changed) {
        return Object.assign({}, ev, {
          data: Object.assign({}, ev.data, {
            message: Object.assign({}, ev.data.message, { content: nextContent }),
          }),
        })
      }
    }
    return ev
  })
}

export async function readSessionEvents(session, { signal, includeInherited = false } = {}) {
  if (!session) return []
  if (typeof session.readEvents === 'function') {
    const out = []
    // Real DSH Session exposes `session.seq` (length); test fakes may expose `lastEventSeq`.
    const lastSeq = Number.isInteger(session.lastEventSeq) && session.lastEventSeq >= 0
      ? session.lastEventSeq
      : Number.isInteger(session.seq) && session.seq > 0
        ? session.seq - 1
        : null
    if (lastSeq !== null) {
      const target = lastSeq + 1
      const pageSize = 1000
      for (let off = 0; off < target; off += pageSize) {
        if (signal && signal.aborted) throw makeCodeError('aborted')
        const end = Math.min(off + pageSize, target)
        const batch = await session.readEvents(off, end)
        if (!Array.isArray(batch) || batch.length === 0) break
        for (const ev of batch) {
          if (!ev || typeof ev !== 'object') continue
          if (!includeInherited && typeof session.isOwnSeq === 'function' && Number.isInteger(ev.seq)) {
            if (!session.isOwnSeq(ev.seq)) continue
          }
          out.push(ev)
        }
        if (batch.length < end - off) break
      }
      return out
    }
    const batch = await session.readEvents(0, 10_000_000)
    if (!Array.isArray(batch)) return []
    return batch.filter((ev) => {
      if (!ev || typeof ev !== 'object') return false
      if (!includeInherited && typeof session.isOwnSeq === 'function' && Number.isInteger(ev.seq)) {
        return session.isOwnSeq(ev.seq)
      }
      return true
    })
  }
  if (typeof session.read === 'function') {
    const out = []
    const start =
      !includeInherited && Number.isInteger(session.inheritedEventCount) && session.inheritedEventCount > 0
        ? session.inheritedEventCount
        : 0
    let offset = start
    const pageSize = 500
    while (true) {
      if (signal && signal.aborted) throw makeCodeError('aborted')
      const res = await session.read(offset, pageSize, signal ? { signal } : undefined)
      const batch = res && Array.isArray(res.events) ? res.events : []
      if (batch.length === 0) break
      for (const ev of batch) out.push(ev)
      offset += batch.length
      if (batch.length < pageSize) break
    }
    return out
  }
  if (Array.isArray(session.log)) return session.log
  return []
}

function stripJsonFence(text) {
  const s = String(text || '').trim()
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s)
  return m ? m[1].trim() : s
}

function isQuotaErrorCode(code) {
  const s = String(code || '')
  return /^quota$/i.test(s) || /rate.?limit|too_many_requests|429/i.test(s)
}

function isPlaceholderMemoryItem(text) {
  const cleaned = String(text || '').trim().replace(/[.。]+$/g, '').trim()
  if (!cleaned) return true
  if (/^(?:none|n\/a|nil|null|empty|nothing|tbd|待补充|无|暂无|暂无记录|暂无内容|尚未记录|未记录|无记录)$/i.test(cleaned)) {
    return true
  }
  if (/^(?:none|nothing)\s+(?:recorded|stored|captured|noted|available|found|yet)(?:\s+yet)?$/i.test(cleaned)) {
    return true
  }
  if (/^no\s+(?:[\w'-]+\s+){0,8}(?:recorded|stored|captured|noted|available|found|saved|present|yet)(?:\s+yet)?$/i.test(cleaned)) {
    return true
  }
  if (/^(?:目前|当前|暂时|尚)?(?:无|没有|未)(?:任何)?(?:可用|有效|相关|历史|长期)?(?:记录|内容|信息|条目|记忆|偏好|提示|工作项)(?:可展示|记录)?$/.test(cleaned)) {
    return true
  }
  return false
}

export function parseSummaryMarkdown(markdown) {
  const raw = String(markdown || '').trim()
  if (!raw) {
    return { summaryText: '', sections: [], itemCount: 0, effectiveChars: 0, isEmpty: true }
  }
  const lines = raw.split(/\r?\n/)
  const intro = []
  const rawSections = []
  let current = null

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/^v\d+(?:\.\d+)*$/i.test(trimmed)) continue
    const h2 = /^##\s+(.+?)\s*$/.exec(trimmed)
    if (h2) {
      current = {
        title: h2[1].trim(),
        items: [],
      }
      rawSections.push(current)
      continue
    }
    if (/^#{1,6}(?:\s+.*)?$/.test(trimmed)) continue
    if (/^[-*•]\s*$/.test(trimmed)) continue
    const bullet = /^[-*•]\s+(.+)$/.exec(trimmed)
    const text = bullet ? bullet[1].trim() : trimmed
    if (!text || isPlaceholderMemoryItem(text)) continue
    if (current) {
      current.items.push(text)
    } else {
      intro.push(text)
    }
  }

  const sections = rawSections
    .filter((sec) => sec.items.length > 0)
    .map((sec, idx) => ({
      id: 'sec_' + (idx + 1),
      title: sec.title,
      items: sec.items,
    }))

  const introText = intro.join(' ').trim()
  let summaryText = introText
  if (!summaryText && sections.length > 0) {
    summaryText = sections
      .slice(0, 2)
      .map((s) =>
        s.title +
        '：' +
        s.items
          .slice(0, 2)
          .map((item) => item.replace(/[。.;；\s]+$/g, ''))
          .filter(Boolean)
          .join('；'),
      )
      .join(' | ')
  }

  const sectionItemCount = sections.reduce((sum, sec) => sum + sec.items.length, 0)
  const itemCount = sectionItemCount > 0 ? sectionItemCount : summaryText.length > 0 ? 1 : 0
  const effectiveChars =
    introText.length +
    sections.reduce((sum, sec) => sum + sec.items.reduce((s, item) => s + item.length, 0), 0)
  const isEmpty = effectiveChars === 0

  return { summaryText, sections, itemCount, effectiveChars, isEmpty }
}

function toTimestampMs(val) {
  if (typeof val === 'boolean' || val === null || val === undefined) return 0
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return val > 10_000_000_000 ? Math.trunc(val) : Math.trunc(val * 1000)
  }
  if (typeof val === 'string' && val.trim().length > 0) {
    const parsed = Date.parse(val.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  return 0
}

function extractSessionCursorMeta(session, events) {
  const header = (session && session.header) || {}
  let maxMs = Math.max(
    toTimestampMs(session && session.updatedAt),
    toTimestampMs(header.updatedAt),
    toTimestampMs(header.createdAt),
  )
  let maxSeq = Number.isInteger(session && session.lastEventSeq) ? session.lastEventSeq : -1

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object') continue
    const tMs = Math.max(toTimestampMs(ev.time), toTimestampMs(ev.createdAt), toTimestampMs(ev.timestamp))
    if (tMs > maxMs) maxMs = tMs
    if (Number.isInteger(ev.seq) && ev.seq > maxSeq) maxSeq = ev.seq
  }

  if (maxSeq < 0) maxSeq = events.length
  if (maxMs <= 0) maxMs = Date.now()
  return { lastEventSeq: maxSeq, updatedAtMs: maxMs }
}

/**
 * Localhost-only /v1/responses SSE shim backed by DSH's `ctx.llm.stream()`.
 * Enforces bearer auth, payload size caps, concurrency caps, response caps,
 * per-request timeout, client-disconnect abort propagation, and clean shutdown.
 */
export function createLoopbackBridge({
  getLlm,
  noteLine,
  onOutcome,
  maxRequestBytes = DEFAULT_BRIDGE_MAX_REQUEST_BYTES,
  maxConcurrent = DEFAULT_BRIDGE_MAX_CONCURRENT,
  maxResponseBytes = DEFAULT_BRIDGE_MAX_RESPONSE_BYTES,
  requestTimeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS,
}) {
  const token = randomBytes(24).toString('hex')
  const bridgeSessionId = 'session-reverie-' + randomBytes(12).toString('hex')
  let server = null
  let port = 0
  let startPromise = null
  let closePromise = null
  let closed = false
  let inFlightCount = 0
  let reqSeq = 0
  const activeControllers = new Set()

  function reportOutcome(outcome) {
    if (typeof onOutcome === 'function') {
      try {
        onOutcome(outcome)
      } catch {
        /* ignore observer error */
      }
    }
  }

  function logSafe(reqId, code, ms, upstreamStatus = null) {
    if (typeof noteLine === 'function') {
      const statusPart = Number.isInteger(upstreamStatus) ? ' status=' + upstreamStatus : ''
      noteLine('loopback method=POST reqId=' + reqId + ' code=' + code + statusPart + ' ms=' + ms)
    }
  }

  async function resolveRoute(modelSpec) {
    const llm = typeof getLlm === 'function' ? getLlm() : null
    if (!llm || typeof llm.stream !== 'function') {
      throw makeCodeError('provider_unavailable')
    }
    if (typeof modelSpec === 'string' && modelSpec.includes('::')) {
      const idx = modelSpec.indexOf('::')
      const provider = modelSpec.slice(0, idx).trim()
      const model = modelSpec.slice(idx + 2).trim()
      if (provider && model) return { provider, model }
    }
    const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
    for (const p of providers) {
      const pName = p && (p.provider || p.id || p.name)
      if (!pName) continue
      const models = typeof llm.listModels === 'function' ? await llm.listModels(pName).catch(() => []) : []
      if (Array.isArray(models) && models.length > 0) {
        return { provider: pName, model: modelSpec && modelSpec !== 'auto' ? modelSpec : models[0].id }
      }
    }
    throw makeCodeError('no_registered_model')
  }

  function sendJson(res, status, payload, extraHeaders = null) {
    if (res.headersSent || res.writableEnded) return
    res.writeHead(status, Object.assign({ 'content-type': 'application/json' }, extraHeaders || {}))
    res.end(JSON.stringify(payload))
  }

  async function readLimitedJsonBody(req, res, reqId, raceAbort) {
    const rawContentLength = Number(req.headers['content-length'])
    if (Number.isFinite(rawContentLength) && rawContentLength > maxRequestBytes) {
      sendJson(res, 413, { error: 'payload_too_large', requestId: reqId }, { connection: 'close' })
      try {
        req.resume()
      } catch {
        /* ignore */
      }
      return null
    }

    const chunks = []
    let totalBytes = 0
    const reqIter = req[Symbol.asyncIterator]()
    try {
      while (true) {
        const step = await raceAbort(reqIter.next())
        if (!step || step.done) break
        const ch = step.value
        const buf = Buffer.isBuffer(ch) ? ch : Buffer.from(ch)
        totalBytes += buf.length
        if (totalBytes > maxRequestBytes) {
          sendJson(res, 413, { error: 'payload_too_large', requestId: reqId }, { connection: 'close' })
          try {
            req.resume()
          } catch {
            /* ignore */
          }
          if (typeof reqIter.return === 'function') {
            void Promise.resolve(reqIter.return()).catch(() => {})
          }
          return null
        }
        chunks.push(buf)
      }
    } catch (err) {
      if (typeof reqIter.return === 'function') {
        void Promise.resolve(reqIter.return()).catch(() => {})
      }
      throw err
    }

    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, { error: 'invalid_json', requestId: reqId })
        return null
      }
      return parsed
    } catch {
      sendJson(res, 400, { error: 'invalid_json', requestId: reqId })
      return null
    }
  }

  async function handleResponses(req, res) {
    const reqId = 'lb-' + (++reqSeq)
    const startedAt = Date.now()

    if (closed) {
      sendJson(res, 503, { error: 'loopback_closed', requestId: reqId })
      return
    }

    const auth = req.headers.authorization || ''
    if (auth !== 'Bearer ' + token) {
      sendJson(res, 401, { error: 'unauthorized', requestId: reqId })
      return
    }

    if (inFlightCount >= maxConcurrent) {
      logSafe(reqId, 'too_many_requests', Date.now() - startedAt)
      sendJson(res, 429, { error: 'too_many_requests', requestId: reqId })
      return
    }

    inFlightCount += 1
    const ac = new AbortController()
    activeControllers.add(ac)
    const effectiveTimeoutMs =
      Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : DEFAULT_BRIDGE_TIMEOUT_MS
    let timeoutTimer = null
    let rejectAbort = null
    const abortPromise = new Promise((_, reject) => {
      rejectAbort = reject
    })
    abortPromise.catch(() => {})

    const settleAbort = (err) => {
      if (rejectAbort) {
        const fn = rejectAbort
        rejectAbort = null
        fn(err)
      }
    }
    const triggerAbort = (code) => {
      const err = makeCodeError(code)
      if (!ac.signal.aborted) ac.abort(err)
      settleAbort(ac.signal.reason || err)
    }
    const onSignalAbort = () => {
      settleAbort(ac.signal.reason || makeCodeError('client_aborted'))
    }
    const raceAbort = (promise) => {
      if (ac.signal.aborted) {
        return Promise.reject(ac.signal.reason || makeCodeError('client_aborted'))
      }
      return Promise.race([Promise.resolve(promise), abortPromise])
    }

    const onAbort = () => triggerAbort('client_aborted')
    const onReqClose = () => {
      if (!req.complete) onAbort()
    }
    const onResClose = () => {
      if (!res.writableEnded) onAbort()
    }

    ac.signal.addEventListener('abort', onSignalAbort, { once: true })
    req.on('aborted', onAbort)
    req.on('close', onReqClose)
    res.on('close', onResClose)

    // Start the full-request hard deadline as soon as the concurrency slot is acquired.
    timeoutTimer = setTimeout(() => {
      triggerAbort('loopback_timeout')
    }, effectiveTimeoutMs)
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref()

    try {
      const body = await readLimitedJsonBody(req, res, reqId, raceAbort)
      if (!body) return
      if (ac.signal.aborted || closed) {
        throw closed ? makeCodeError('loopback_closed') : ac.signal.reason || makeCodeError('client_aborted')
      }

      const inputItems = Array.isArray(body.input) ? body.input : []
      const sysParts = []
      const userParts = []
      for (const item of inputItems) {
        if (!item || item.type !== 'message') continue
        const texts = (Array.isArray(item.content) ? item.content : [])
          .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join('\n')
        if (!texts) continue
        if (item.role === 'developer' || item.role === 'system') sysParts.push(texts)
        else userParts.push(texts)
      }

      const fmt = body.text && body.text.format
      const wantsJsonSchema = Boolean(fmt && fmt.type === 'json_schema' && fmt.schema)
      if (wantsJsonSchema) {
        sysParts.push(
          'CRITICAL OUTPUT FORMAT: Return ONLY a single valid raw JSON object matching this JSON Schema (no markdown fences, no commentary):\n' +
            JSON.stringify(fmt.schema),
        )
      }

      const { provider, model } = await raceAbort(resolveRoute(body.model))
      if (ac.signal.aborted) {
        throw ac.signal.reason || makeCodeError('client_aborted')
      }

      const llm = typeof getLlm === 'function' ? getLlm() : null
      if (!llm || typeof llm.stream !== 'function') {
        throw makeCodeError('provider_unavailable')
      }

      const reqSessionId =
        (typeof body.session_id === 'string' && body.session_id.trim()) ||
        (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()) ||
        bridgeSessionId

      const stream = llm.stream({
        provider,
        model,
        system: sysParts.join('\n\n') || undefined,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: userParts.join('\n\n') || 'Proceed.' }],
          },
        ],
        sessionId: reqSessionId,
        purpose: 'compaction',
        signal: ac.signal,
      })

      const streamIter =
        stream && typeof stream[Symbol.asyncIterator] === 'function' ? stream[Symbol.asyncIterator]() : null
      if (!streamIter) {
        throw makeCodeError('upstream_error')
      }

      let rawText = ''
      let rawBytes = 0
      try {
        while (true) {
          const step = await raceAbort(streamIter.next())
          if (ac.signal.aborted) {
            throw ac.signal.reason || makeCodeError('client_aborted')
          }
          if (!step || step.done) break
          const chunk = step.value
          if (!chunk) continue
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            const chunkBytes = Buffer.byteLength(chunk.text, 'utf8')
            if (rawBytes + chunkBytes > maxResponseBytes) {
              const sizeErr = makeCodeError('response_too_large')
              ac.abort(sizeErr)
              throw sizeErr
            }
            rawBytes += chunkBytes
            rawText += chunk.text
          } else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
            const failure = chunk.reason.failure
            const code = safeErrorCode(failure, 'upstream_stream_error')
            const upstreamStatus = failure && Number.isInteger(failure.status) ? failure.status : null
            throw makeCodeError(code, upstreamStatus !== null ? { upstreamStatus } : null)
          } else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'aborted') {
            const failure = chunk.reason.failure
            const code = safeErrorCode(failure, 'upstream_stream_aborted')
            const upstreamStatus = failure && Number.isInteger(failure.status) ? failure.status : null
            throw makeCodeError(code, upstreamStatus !== null ? { upstreamStatus } : null)
          }
        }
      } finally {
        if (typeof streamIter.return === 'function') {
          void Promise.resolve(streamIter.return()).catch(() => {})
        }
      }

      if (ac.signal.aborted) {
        throw ac.signal.reason || makeCodeError('client_aborted')
      }

      const finalText = wantsJsonSchema ? stripJsonFence(rawText) : rawText
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      if (finalText.length > 0) {
        res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: finalText }) + '\n\n')
      }
      res.write('data: ' + JSON.stringify({ type: 'response.completed', response: { output_text: finalText } }) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
      reportOutcome({ ok: true })
    } catch (error) {
      const code = ac.signal.aborted
        ? safeErrorCode(ac.signal.reason, safeErrorCode(error, 'upstream_aborted'))
        : safeErrorCode(error, 'upstream_error')
      const upstreamStatus = error && Number.isInteger(error.upstreamStatus) ? error.upstreamStatus : null
      logSafe(reqId, code, Date.now() - startedAt, upstreamStatus)
      reportOutcome({ ok: false, code })
      if (!res.headersSent && !res.writableEnded) {
        const status =
          code === 'loopback_timeout'
            ? 504
            : code === 'loopback_closed'
              ? 503
              : code === 'client_aborted'
                ? 499
                : isQuotaErrorCode(code)
                  ? 429
                  : code === 'AUTH'
                    ? 401
                    : code === 'INVALID_REQUEST'
                      ? 400
                      : 502
        const extraHeaders = code === 'loopback_timeout' || code === 'loopback_closed' ? { connection: 'close' } : null
        if (extraHeaders && !req.complete) {
          res.once('finish', () => {
            try {
              if (!req.destroyed) req.destroy()
            } catch {
              /* ignore */
            }
          })
        }
        sendJson(res, status, { error: code, requestId: reqId }, extraHeaders)
      } else if (!res.writableEnded) {
        res.end()
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      ac.signal.removeEventListener('abort', onSignalAbort)
      activeControllers.delete(ac)
      inFlightCount -= 1
      req.removeListener('aborted', onAbort)
      req.removeListener('close', onReqClose)
      res.removeListener('close', onResClose)
    }
  }

  async function ensureStarted() {
    if (closed) throw makeCodeError('loopback_closed')
    if (server && port > 0) return { baseUrl: 'http://127.0.0.1:' + port + '/v1', apiKey: token }
    if (startPromise) return startPromise

    const srv = http.createServer((req, res) => {
      if (req.method === 'POST' && (req.url === '/v1/responses' || req.url === '/responses')) {
        void handleResponses(req, res)
        return
      }
      res.writeHead(404)
      res.end()
    })

    // Register server and startPromise immediately before calling listen() to prevent close() races.
    server = srv
    startPromise = new Promise((resolve, reject) => {
      const onError = (err) => {
        if (server === srv) {
          server = null
          port = 0
        }
        startPromise = null
        reject(err)
      }
      srv.once('error', onError)
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', onError)
        if (closed || server !== srv) {
          try {
            if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections()
            srv.close()
          } catch {
            /* ignore */
          }
          startPromise = null
          reject(makeCodeError('loopback_closed'))
          return
        }
        const addr = srv.address()
        port = addr && typeof addr === 'object' ? addr.port : 0
        if (typeof srv.unref === 'function') srv.unref()
        resolve({ baseUrl: 'http://127.0.0.1:' + port + '/v1', apiKey: token })
      })
    })

    return startPromise
  }

  async function close() {
    closed = true
    for (const ac of activeControllers) {
      if (!ac.signal.aborted) ac.abort(makeCodeError('loopback_closed'))
    }
    if (closePromise) return closePromise

    const srv = server
    const pendingStart = startPromise
    server = null
    port = 0
    startPromise = null

    if (!srv) return

    closePromise = (async () => {
      if (pendingStart) {
        let startWaitTimer = null
        await Promise.race([
          pendingStart.catch(() => {}),
          new Promise((r) => {
            startWaitTimer = setTimeout(r, 300)
          }),
        ])
        if (startWaitTimer) clearTimeout(startWaitTimer)
      }
      await new Promise((resolve) => {
        let done = false
        let safety = null
        const finish = () => {
          if (done) return
          done = true
          if (safety) clearTimeout(safety)
          resolve()
        }
        safety = setTimeout(finish, 1000)
        try {
          if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections()
          srv.close(() => {
            finish()
          })
        } catch {
          finish()
        }
      })
    })().finally(() => {
      closePromise = null
    })

    return closePromise
  }

  return { ensureStarted, close }
}

/**
 * Serialized single-process client around mempipe-worker.py with per-instance
 * state, bounded frame parsing, per-method timeouts, crash/ENOENT protection,
 * bounded backoff recovery, and graceful shutdown.
 */
export function createWorkerClient({
  role,
  mempipeDir,
  workerScript,
  noteLine,
  pythonBin = 'python3',
  getConfigGeneration,
  onPythonMissing,
  timeouts = {},
  spawnFn = spawn,
  killGraceMs,
}) {
  let activeInst = null
  let nextId = 1
  let reqSeq = 0
  let queue = Promise.resolve()
  let closing = false
  let closed = false
  let closeInFlightPromise = null
  let pythonMissing = false
  let consecutiveFailures = 0
  let nextRetryAt = 0
  const inFlightReaps = new Set()
  const lingeringChildren = new Map()
  const effectiveKillGraceMs =
    Number.isFinite(timeouts.killGrace) && timeouts.killGrace >= 0
      ? timeouts.killGrace
      : Number.isFinite(killGraceMs) && killGraceMs >= 0
        ? killGraceMs
        : KILL_GRACE_MS

  function timeoutForMethod(method) {
    if (method === 'consolidate') {
      return Number.isFinite(timeouts.consolidate) ? timeouts.consolidate : DEFAULT_CONSOLIDATE_TIMEOUT_MS
    }
    if (
      method === 'record_dsh_events' ||
      method === 'record_dsh_events_file' ||
      method === 'record_payload'
    ) {
      return Number.isFinite(timeouts.record) ? timeouts.record : DEFAULT_RECORD_TIMEOUT_MS
    }
    if (method === 'delete_session' || method === 'migrate_v022' || method === 'purge_legacy_root') {
      return Number.isFinite(timeouts.record) ? timeouts.record : 60_000
    }
    if (method === 'close') {
      return Number.isFinite(timeouts.close) ? timeouts.close : DEFAULT_CLOSE_TIMEOUT_MS
    }
    return Number.isFinite(timeouts.read) ? timeouts.read : DEFAULT_READ_TIMEOUT_MS
  }

  function logSafe(method, reqIdStr, code, ms) {
    if (typeof noteLine === 'function') {
      noteLine('mempipe[' + role + '] method=' + method + ' reqId=' + reqIdStr + ' code=' + code + ' ms=' + ms)
    }
  }

  function recordFailureBackoff() {
    consecutiveFailures += 1
    const idx = Math.min(consecutiveFailures, BACKOFF_SCHEDULE_MS.length - 1)
    const waitMs = BACKOFF_SCHEDULE_MS[idx]
    nextRetryAt = waitMs > 0 ? Date.now() + waitMs : 0
  }

  function clearBackoff() {
    consecutiveFailures = 0
    nextRetryAt = 0
  }

  function rejectPending(inst, code) {
    for (const [id, entry] of inst.pending.entries()) {
      inst.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(makeCodeError(code, { reqId: entry.reqIdStr }))
    }
  }

  async function killAndReap(inst = activeInst, graceMs = effectiveKillGraceMs) {
    if (!inst) return { exited: true, timedOut: false, pid: null }
    if (inst.reapPromise) return inst.reapPromise
    inst.killing = true
    if (activeInst === inst) activeInst = null

    inst.reapPromise = (async () => {
      try {
        if (inst.child.stdin && !inst.child.stdin.destroyed && typeof inst.child.stdin.destroy === 'function') {
          inst.child.stdin.destroy()
        }
      } catch {
        /* ignore */
      }

      if (!inst.exited) {
        try {
          inst.child.kill('SIGTERM')
        } catch {
          /* ignore */
        }
        let graceTimer = null
        await Promise.race([
          inst.exitPromise,
          new Promise((r) => {
            graceTimer = setTimeout(r, graceMs)
          }),
        ])
        if (graceTimer) clearTimeout(graceTimer)
      }

      if (!inst.exited) {
        try {
          inst.child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        let killTimer = null
        await Promise.race([
          inst.exitPromise,
          new Promise((r) => {
            killTimer = setTimeout(r, graceMs)
          }),
        ])
        if (killTimer) clearTimeout(killTimer)
      }

      try {
        if (inst.child.stdout && !inst.child.stdout.destroyed && typeof inst.child.stdout.destroy === 'function') {
          inst.child.stdout.destroy()
        }
        if (inst.child.stderr && !inst.child.stderr.destroyed && typeof inst.child.stderr.destroy === 'function') {
          inst.child.stderr.destroy()
        }
      } catch {
        /* ignore */
      }

      const pid = typeof inst.child.pid === 'number' ? inst.child.pid : inst.pid
      if (inst.exited) {
        return { exited: true, timedOut: false, pid }
      }

      // Never fabricate inst.exited = true when SIGKILL grace window expires without a real exit/close event.
      lingeringChildren.set(inst, {
        pid,
        child: inst.child,
        exitedPromise: inst.exitPromise,
      })
      logSafe('reap', 'cleanup', 'cleanup_timeout', graceMs)
      return { exited: false, timedOut: true, reason: 'cleanup_timeout', pid }
    })()

    return inst.reapPromise
  }

  function trackReap(inst, graceMs = effectiveKillGraceMs) {
    if (!inst) return Promise.resolve({ exited: true, timedOut: false, pid: null })
    if (inst.trackedReapPromise) return inst.trackedReapPromise
    const p = killAndReap(inst, graceMs).finally(() => {
      inFlightReaps.delete(p)
    })
    inst.trackedReapPromise = p
    inFlightReaps.add(p)
    return p
  }

  function handleInstanceFault(inst, reason, error = null, meta = null) {
    if (!inst) return Promise.resolve()

    const code = safeErrorCode(error || reason, typeof reason === 'string' ? reason : 'worker_error')
    if (activeInst === inst) activeInst = null

    if (inst.faultHandled) {
      if (inst.pending.size > 0) rejectPending(inst, code)
      return inst.trackedReapPromise || inst.reapPromise || Promise.resolve()
    }
    inst.faultHandled = true

    const first = inst.pending.values().next().value
    const reqIdStr = (meta && meta.reqIdStr) || (first && first.reqIdStr) || 'none'
    const method = (meta && meta.method) || (first && first.method) || (typeof reason === 'string' ? reason : 'worker')
    const ms =
      meta && Number.isFinite(meta.startedAt)
        ? Date.now() - meta.startedAt
        : first
          ? Date.now() - first.startedAt
          : 0

    if (code === 'python-missing') {
      pythonMissing = true
      if (typeof onPythonMissing === 'function') onPythonMissing()
      logSafe(method, reqIdStr, code, ms)
      rejectPending(inst, code)
      return Promise.resolve()
    }

    if (!inst.killing && !closing && !closed && code !== 'worker_closed') {
      recordFailureBackoff()
    }
    logSafe(method, reqIdStr, code, ms)
    rejectPending(inst, code)
    return trackReap(inst)
  }

  function failProtocol(inst, code, method = 'protocol') {
    void handleInstanceFault(inst, code, null, { method })
  }

  function handleStdoutLine(inst, line) {
    const trimmed = line.trim()
    if (!trimmed) return

    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      failProtocol(inst, 'protocol_error')
      return
    }

    if (
      !msg ||
      typeof msg !== 'object' ||
      Array.isArray(msg) ||
      (typeof msg.id !== 'number' && typeof msg.id !== 'string') ||
      typeof msg.ok !== 'boolean'
    ) {
      failProtocol(inst, 'protocol_error')
      return
    }

    const entry = inst.pending.get(msg.id)
    if (!entry) {
      failProtocol(inst, 'protocol_error')
      return
    }

    inst.pending.delete(msg.id)
    if (entry.timer) clearTimeout(entry.timer)

    if (msg.ok) {
      entry.resolve(msg.result)
    } else {
      const code = typeof msg.code === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(msg.code) ? msg.code : 'worker_error'
      entry.reject(makeCodeError(code, { reqId: entry.reqIdStr }))
    }
  }

  function attachBoundedLineReader(inst) {
    let chunks = []
    let bufferedBytes = 0

    const onData = (rawChunk) => {
      if (inst.killing) return
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      let offset = 0

      while (offset < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, offset)
        if (nlIdx === -1) {
          const restLen = chunk.length - offset
          if (bufferedBytes + restLen > MAX_FRAME_BYTES) {
            chunks = []
            bufferedBytes = 0
            failProtocol(inst, 'frame_too_large')
            return
          }
          chunks.push(offset === 0 ? chunk : chunk.subarray(offset))
          bufferedBytes += restLen
          break
        }

        const segLen = nlIdx - offset
        if (bufferedBytes + segLen > MAX_FRAME_BYTES) {
          chunks = []
          bufferedBytes = 0
          failProtocol(inst, 'frame_too_large')
          return
        }

        const part = chunk.subarray(offset, nlIdx)
        const fullLine =
          chunks.length === 0 ? part.toString('utf8') : Buffer.concat([...chunks, part]).toString('utf8')
        chunks = []
        bufferedBytes = 0
        offset = nlIdx + 1

        handleStdoutLine(inst, fullLine.endsWith('\r') ? fullLine.slice(0, -1) : fullLine)
        if (inst.killing) return
      }
    }

    inst.child.stdout.on('data', onData)
    inst.child.stdout.on('error', (err) => {
      if (!inst.killing && !inst.exited) {
        void handleInstanceFault(inst, 'stdout_error', err)
      }
    })
  }

  function spawnInstance() {
    if (closed || closing) throw makeCodeError('worker_closed')
    if (pythonMissing) throw makeCodeError('python-missing')
    if (activeInst && !activeInst.exited && activeInst.child.exitCode === null && !activeInst.killing) {
      return activeInst
    }

    let child
    try {
      child = spawnFn(pythonBin, [workerScript, '--mempipe-dir', mempipeDir, '--role', role], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1' }),
      })
    } catch (err) {
      if (isPythonUnavailableSpawnError(err)) {
        pythonMissing = true
        if (typeof onPythonMissing === 'function') onPythonMissing()
        logSafe('spawn', 'init', 'python-missing', 0)
        throw makeCodeError('python-missing')
      }
      throw err
    }
    if (typeof child.unref === 'function') child.unref()

    let resolveExit = null
    const exitPromise = new Promise((r) => {
      resolveExit = r
    })

    const inst = {
      child,
      pid: typeof child.pid === 'number' ? child.pid : null,
      pending: new Map(),
      exited: false,
      spawnFailed: false,
      exitPromise,
      resolveExit,
      initializedSig: '',
      capabilities: new Set(),
      capabilitiesNegotiated: false,
      killing: false,
      faultHandled: false,
      reapPromise: null,
      trackedReapPromise: null,
    }

    const markChildExited = () => {
      inst.exited = true
      if (activeInst === inst) activeInst = null
      lingeringChildren.delete(inst)
      inst.resolveExit()
    }

    attachBoundedLineReader(inst)

    if (child.stdin) {
      child.stdin.on('error', (err) => {
        if (inst.killing || inst.exited) {
          if (inst.pending.size > 0) rejectPending(inst, closing || closed ? 'worker_closed' : 'stdin_error')
          return
        }
        void handleInstanceFault(inst, closing || closed ? 'worker_closed' : 'stdin_error', err)
      })
    }

    if (child.stderr) {
      // Drain stderr to prevent pipe backpressure; never log raw stderr text (may contain sensitive snippets).
      child.stderr.on('data', () => {})
      child.stderr.on('error', () => {})
    }

    child.on('error', (err) => {
      if (inst.child.pid == null) inst.spawnFailed = true
      const isMissing = isPythonUnavailableSpawnError(err)
      const code = isMissing ? 'python-missing' : safeErrorCode(err, 'worker_spawn_error')
      void handleInstanceFault(inst, code, { code }, { method: 'spawn', reqIdStr: 'init', startedAt: Date.now() })
    })

    child.on('exit', () => {
      markChildExited()
    })

    child.on('close', (code) => {
      markChildExited()
      if (inst.pending.size > 0) {
        if (!inst.killing && !closing && !inst.faultHandled) recordFailureBackoff()
        rejectPending(inst, code === 0 ? 'worker_closed' : 'worker_exited')
      }
    })

    activeInst = inst
    return inst
  }

  function writeJsonLine(inst, payloadObj, id, method, reqIdStr, startedAt) {
    let line
    try {
      line = JSON.stringify(payloadObj) + '\n'
    } catch (error) {
      return { ok: false, error }
    }

    const stdin = inst.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return { ok: false, error: makeCodeError('stdin_closed') }
    }

    try {
      stdin.write(line, 'utf8', (writeErr) => {
        if (!writeErr) return
        if (inst.killing || inst.exited) {
          const pendingEntry = inst.pending.get(id)
          if (pendingEntry) {
            inst.pending.delete(id)
            if (pendingEntry.timer) clearTimeout(pendingEntry.timer)
            pendingEntry.reject(makeCodeError(closing || closed ? 'worker_closed' : safeErrorCode(writeErr, 'stdin_write_error'), { reqId: reqIdStr }))
          }
          return
        }
        void handleInstanceFault(
          inst,
          closing || closed ? 'worker_closed' : 'stdin_write_error',
          writeErr,
          { method, reqIdStr, startedAt },
        )
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  }

  function sendRaw(inst, method, params, reqIdStr) {
    return new Promise((resolve, reject) => {
      if (closed || closing) {
        reject(makeCodeError('worker_closed', { reqId: reqIdStr }))
        return
      }
      if (inst.exited || inst.killing || inst.faultHandled || inst.child.exitCode !== null) {
        reject(makeCodeError('worker_exited', { reqId: reqIdStr }))
        return
      }

      const id = nextId++
      const startedAt = Date.now()
      const timeoutMs = timeoutForMethod(method)
      const timer = setTimeout(() => {
        if (!inst.pending.has(id)) return
        void handleInstanceFault(inst, 'worker_timeout', null, { method, reqIdStr, startedAt })
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      inst.pending.set(id, { resolve, reject, timer, method, reqIdStr, startedAt })
      const wrote = writeJsonLine(inst, { id, method, params }, id, method, reqIdStr, startedAt)
      if (!wrote.ok) {
        void handleInstanceFault(inst, 'stdin_write_error', wrote.error, { method, reqIdStr, startedAt })
      }
    })
  }

  function call(method, params, getConfig) {
    const reqIdStr = role + '-' + (++reqSeq)
    const task = queue.then(async () => {
      if (closed || closing) throw makeCodeError('worker_closed', { reqId: reqIdStr })
      if (pythonMissing) throw makeCodeError('python-missing', { reqId: reqIdStr })
      if (consecutiveFailures >= 2 && Date.now() < nextRetryAt) {
        throw makeCodeError('worker_backoff', { reqId: reqIdStr })
      }

      const cfg = typeof getConfig === 'function' ? await getConfig() : null
      if (cfg && cfg.available === false) {
        throw makeCodeError(cfg.reason || 'config_unavailable', { reqId: reqIdStr })
      }

      const inst = spawnInstance()
      if (cfg) {
        const gen = typeof getConfigGeneration === 'function' ? getConfigGeneration() : 0
        const sig = JSON.stringify([
          cfg.home,
          Boolean(cfg.read_only),
          cfg.base_url || '',
          cfg.extract_model || '',
          cfg.consolidation_model || '',
          cfg.api_key ? '1' : '0',
          gen,
        ])
        if (sig !== inst.initializedSig) {
          const workerCfg = Object.assign({}, cfg)
          delete workerCfg.available
          delete workerCfg.reason
          const initRes = await sendRaw(inst, 'init', workerCfg, reqIdStr + ':init')
          if (!initRes || typeof initRes !== 'object' || initRes.protocol_version !== 1) {
            await handleInstanceFault(inst, 'protocol_version_mismatch', null, {
              method: 'init',
              reqIdStr,
              startedAt: Date.now(),
            })
            throw makeCodeError('protocol_version_mismatch', { reqId: reqIdStr })
          }
          inst.initializedSig = sig
          // RV-040: store negotiated capability set per worker generation (cleared on restart).
          inst.capabilities = new Set(Array.isArray(initRes.capabilities) ? initRes.capabilities.map(String) : [])
          inst.capabilitiesNegotiated = true
          clearBackoff()
        }
      }

      const result = await sendRaw(inst, method, params, reqIdStr)
      clearBackoff()
      return result
    })
    queue = task.catch(() => {})
    return task
  }

  function hasCapability(cap) {
    if (!activeInst || activeInst.exited || activeInst.killing) return false
    if (!activeInst.capabilitiesNegotiated) return false
    return activeInst.capabilities.has(String(cap))
  }

  async function ensureInitialized(getConfig) {
    const reqIdStr = role + '-cap-' + (++reqSeq)
    const task = queue.then(async () => {
      if (closed || closing) throw makeCodeError('worker_closed', { reqId: reqIdStr })
      if (pythonMissing) throw makeCodeError('python-missing', { reqId: reqIdStr })
      const cfg = typeof getConfig === 'function' ? await getConfig() : null
      if (cfg && cfg.available === false) {
        throw makeCodeError(cfg.reason || 'config_unavailable', { reqId: reqIdStr })
      }
      const inst = spawnInstance()
      if (cfg && !inst.capabilitiesNegotiated) {
        const gen = typeof getConfigGeneration === 'function' ? getConfigGeneration() : 0
        const sig = JSON.stringify([
          cfg.home,
          Boolean(cfg.read_only),
          cfg.base_url || '',
          cfg.extract_model || '',
          cfg.consolidation_model || '',
          cfg.api_key ? '1' : '0',
          gen,
        ])
        const workerCfg = Object.assign({}, cfg)
        delete workerCfg.available
        delete workerCfg.reason
        const initRes = await sendRaw(inst, 'init', workerCfg, reqIdStr + ':init')
        if (!initRes || typeof initRes !== 'object' || initRes.protocol_version !== 1) {
          await handleInstanceFault(inst, 'protocol_version_mismatch', null, {
            method: 'init',
            reqIdStr,
            startedAt: Date.now(),
          })
          throw makeCodeError('protocol_version_mismatch', { reqId: reqIdStr })
        }
        inst.initializedSig = sig
        inst.capabilities = new Set(Array.isArray(initRes.capabilities) ? initRes.capabilities.map(String) : [])
        inst.capabilitiesNegotiated = true
      }
      return inst.capabilities
    })
    queue = task.catch(() => {})
    return task
  }

  async function close() {
    closing = true
    closed = true
    if (closeInFlightPromise) return closeInFlightPromise

    closeInFlightPromise = (async () => {
      const inst = activeInst
      activeInst = null
      if (inst && !inst.exited && inst.child.exitCode === null && !inst.spawnFailed) {
        // Reject any existing non-close pending work cleanly while sending close directly over stdin.
        const closeId = nextId++
        const closeTimeoutMs = timeoutForMethod('close')
        const reqIdStr = role + '-close-' + closeId
        const startedAt = Date.now()

        const closeReply = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            inst.pending.delete(closeId)
            reject(makeCodeError('worker_close_timeout', { reqId: reqIdStr }))
          }, closeTimeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
          inst.pending.set(closeId, { resolve, reject, timer, method: 'close', reqIdStr, startedAt })
        })
        closeReply.catch(() => {})

        const wrote = writeJsonLine(inst, { id: closeId, method: 'close', params: {} }, closeId, 'close', reqIdStr, startedAt)
        if (!wrote.ok) {
          rejectPending(inst, 'worker_closed')
          await trackReap(inst, effectiveKillGraceMs)
        } else {
          const closeReplyFailed = closeReply.then(
            () => new Promise(() => {}),
            () => false,
          )

          let closeWaitTimer = null
          const exitedGracefully = await Promise.race([
            inst.exitPromise.then(() => true),
            closeReplyFailed,
            new Promise((r) => {
              closeWaitTimer = setTimeout(() => r(false), closeTimeoutMs)
            }),
          ])
          if (closeWaitTimer) clearTimeout(closeWaitTimer)

          if (!exitedGracefully) {
            logSafe('close', reqIdStr, 'worker_close_timeout', Date.now() - startedAt)
            rejectPending(inst, 'worker_closed')
            await trackReap(inst, effectiveKillGraceMs)
          } else if (inst.pending.size > 0) {
            rejectPending(inst, 'worker_closed')
          }
        }
      } else if (inst) {
        rejectPending(inst, 'worker_closed')
      }

      while (inFlightReaps.size > 0) {
        await Promise.allSettled(Array.from(inFlightReaps))
      }

      const lingering = Array.from(lingeringChildren.values()).map((entry) => ({
        role,
        pid: entry.pid,
        child: entry.child,
        exitedPromise: entry.exitedPromise,
      }))
      if (lingering.length > 0) {
        return {
          ok: false,
          exited: false,
          timedOut: true,
          reason: 'cleanup_timeout',
          lingeringPids: lingering.map((entry) => entry.pid).filter((p) => p !== null),
          lingeringCount: lingering.length,
          lingeringChildren: lingering,
        }
      }
      return {
        ok: true,
        exited: true,
        timedOut: false,
        lingeringPids: [],
        lingeringCount: 0,
        lingeringChildren: [],
      }
    })().finally(() => {
      closeInFlightPromise = null
    })

    return closeInFlightPromise
  }

  return {
    hasCapability,
    ensureInitialized,
    call,
    close,
    killAndReap,
    lingeringChildren,
    getActiveInstance: () => activeInst,
  }
}

export function createMempipeRuntime({
  homeDir,
  keyFilePath,
  loadSettings,
  getLlm,
  noteLine,
  onRecordResult,
  onUnavailableChange,
  mempipeDir: explicitDir,
  pythonBin = 'python3',
  timeouts,
  bridgeLimits,
  spawnFn = spawn,
  killGraceMs,
  maxContinuationWindows = MAX_CONTINUATION_WINDOWS,
}) {
  const dirCheck = explicitDir ? inspectMempipeDir(explicitDir) : resolveMempipeDirDetails()
  const mempipeDir = explicitDir ? (dirCheck.ok ? dirCheck.dir : null) : dirCheck.dir
  const workerScript = resolveWorkerScript()

  let unavailableReason = null
  let missingFiles = []
  if (!mempipeDir) {
    unavailableReason = explicitDir ? 'mempipe-incomplete' : dirCheck.reason || 'mempipe-unavailable'
    missingFiles = dirCheck.missing || []
    if (typeof noteLine === 'function') {
      noteLine(
        'mempipe unavailable: reason=' +
          unavailableReason +
          (missingFiles.length > 0 ? ' missing=' + missingFiles.join(',') : ''),
      )
    }
  } else if (!workerScript || !isReadableRegularFile(workerScript)) {
    unavailableReason = 'worker-script-missing'
    if (typeof noteLine === 'function') {
      noteLine('mempipe unavailable: reason=' + unavailableReason)
    }
  }

  const available = Boolean(mempipeDir && workerScript && isReadableRegularFile(workerScript))
  let lastHealthError = null
  let bridgeErrorSeq = 0
  let statusRefreshInFlight = null
  let closed = false

  function recordHealthError(code) {
    if (closed || !code || code === 'loopback_closed' || code === 'memory-board-disabled') return
    lastHealthError = { code: String(code), at: new Date().toISOString() }
  }

  function clearHealthError() {
    lastHealthError = null
  }

  const bridge = createLoopbackBridge({
    getLlm,
    noteLine,
    onOutcome: (outcome) => {
      if (outcome && outcome.ok) {
        clearHealthError()
      } else if (outcome && outcome.code) {
        bridgeErrorSeq += 1
        recordHealthError(outcome.code)
      }
    },
    ...(bridgeLimits && typeof bridgeLimits === 'object' ? bridgeLimits : {}),
  })

  let configGeneration = 1
  let pythonMissing = false

  function bumpConfigGeneration() {
    configGeneration += 1
    return configGeneration
  }

  function markPythonMissing() {
    const wasUnavailable = !available || pythonMissing
    pythonMissing = true
    unavailableReason = 'python-missing'
    if (!wasUnavailable && typeof onUnavailableChange === 'function') {
      try {
        onUnavailableChange('python-missing')
      } catch {
        /* callback isolation */
      }
    }
  }

  const effectiveMaxContinuationWindows =
    Number.isInteger(maxContinuationWindows) && maxContinuationWindows > 0
      ? maxContinuationWindows
      : MAX_CONTINUATION_WINDOWS

  const effectivePythonBin =
    pythonBin === 'python3' && spawnFn === spawn ? resolvePythonBinary(pythonBin) : pythonBin

  const writeWorker = available
    ? createWorkerClient({
        role: 'write',
        mempipeDir,
        workerScript,
        noteLine,
        pythonBin: effectivePythonBin,
        getConfigGeneration: () => configGeneration,
        onPythonMissing: markPythonMissing,
        timeouts,
        spawnFn,
        killGraceMs,
      })
    : null

  const readWorker = available
    ? createWorkerClient({
        role: 'read',
        mempipeDir,
        workerScript,
        noteLine,
        pythonBin: effectivePythonBin,
        getConfigGeneration: () => configGeneration,
        onPythonMissing: markPythonMissing,
        timeouts,
        spawnFn,
        killGraceMs,
      })
    : null

  const debounceTimers = new Map()
  const continuationTimers = new Map()
  const summaryCaches = new Map()
  let summaryCache = { mtimeMs: -1, size: -1, raw: '' }
  const consolidatingByScope = new Map()
  const consolidateDirtyScopes = new Set()
  let cachedStatusStats = null
  const scopeStatusStats = new Map()

  function nextRootDir() {
    return join(homeDir, 'next')
  }

  function pendingDir() {
    return join(nextRootDir(), 'pending')
  }

  function scopeHomeDir(scopeKey = '') {
    if (!scopeKey) return homeDir
    if (!isValidScopeKey(scopeKey)) throw makeCodeError('invalid_scope_key')
    return join(nextRootDir(), 'scopes', scopeKey)
  }

  function sweepPendingDir() {
    try {
      const dir = pendingDir()
      if (!existsSync(dir)) return
      const now = Date.now()
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue
        const p = join(dir, name)
        try {
          const st = lstatSync(p)
          if (st.isFile() && now - st.mtimeMs > PENDING_ORPHAN_MAX_AGE_MS) {
            unlinkSync(p)
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  function writePendingIpcFile(payloadObj) {
    const dir = pendingDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(dir, 0o700)
    } catch {
      /* ignore */
    }
    const target = join(dir, randomUUID() + '.json')
    const raw = JSON.stringify(payloadObj)
    const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    try {
      writeFileSync(fd, raw, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    return target
  }

  sweepPendingDir()

  function refreshStatusStatsNonBlocking() {
    if (statusRefreshInFlight || closed || !available || !readWorker || pythonMissing) return
    statusRefreshInFlight = readWorker
      .call('status', {}, resolveReadConfig)
      .then((st) => {
        if (st && typeof st === 'object') cachedStatusStats = st
      })
      .catch(() => {
        /* ignore non-blocking cold-start status refresh failures */
      })
      .finally(() => {
        statusRefreshInFlight = null
      })
  }

  function cancelPendingCaptures() {
    for (const timer of debounceTimers.values()) clearTimeout(timer)
    debounceTimers.clear()
    for (const entry of continuationTimers.values()) clearTimeout(entry && entry.timer ? entry.timer : entry)
    continuationTimers.clear()
  }

  function memoryRootV2(scopeKey = '') {
    return join(scopeHomeDir(scopeKey), 'memories_v2')
  }

  function summaryPath(scopeKey = '') {
    return join(memoryRootV2(scopeKey), 'memory_summary.md')
  }

  function rolloutsDir(scopeKey = '') {
    return join(memoryRootV2(scopeKey), 'rollout_summaries')
  }

  function atomicWriteKeyFile(targetPath, content) {
    const dir = dirname(targetPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(dir, 0o700)
    } catch {
      /* ignore if fs disallows */
    }

    try {
      const st = lstatSync(targetPath)
      if (!st.isFile()) throw makeCodeError('invalid_key_target')
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }

    const tmp = join(dir, '.memory-key.tmp-' + process.pid + '-' + randomBytes(8).toString('hex'))
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    let fd = -1
    try {
      fd = openSync(tmp, flags, 0o600)
      writeFileSync(fd, content, typeof content === 'string' ? 'utf8' : undefined)
      fsyncSync(fd)
      closeSync(fd)
      fd = -1
      chmodSync(tmp, 0o600)
      renameSync(tmp, targetPath)
      chmodSync(targetPath, 0o600)
    } catch (error) {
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
      throw error
    }
  }

  function readCustomApiKeyState() {
    if (!keyFilePath) {
      const envKey = process.env.MEMPIPE_API_KEY || ''
      return {
        ok: true,
        key: envKey,
        source: envKey ? 'env' : 'none',
        state: envKey ? 'env' : 'none',
        errorCode: null,
      }
    }

    let st
    try {
      st = lstatSync(keyFilePath)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        const envKey = process.env.MEMPIPE_API_KEY || ''
        return {
          ok: true,
          key: envKey,
          source: envKey ? 'env' : 'none',
          state: envKey ? 'env' : 'none',
          errorCode: null,
        }
      }
      // Permission / IO error: never silently fall back to env!
      return { ok: false, key: '', source: 'error', state: 'error', errorCode: safeErrorCode(error, 'key_read_error') }
    }

    if (!st.isFile()) {
      return { ok: false, key: '', source: 'error', state: 'error', errorCode: 'invalid_key_target' }
    }

    let raw
    try {
      raw = readFileSync(keyFilePath, 'utf8')
    } catch (error) {
      // Unreadable file (e.g., EACCES / 000): never silently fall back to env!
      return { ok: false, key: '', source: 'error', state: 'error', errorCode: safeErrorCode(error, 'key_read_error') }
    }

    if ((st.mode & 0o077) !== 0) {
      try {
        chmodSync(keyFilePath, 0o600)
      } catch {
        /* ignore if fs disallows */
      }
    }
    try {
      const dir = dirname(keyFilePath)
      const dirSt = statSync(dir)
      if ((dirSt.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    } catch {
      /* ignore */
    }

    const cleaned = raw.trim()
    if (!cleaned) {
      // Explicit empty sentinel file: stays cleared forever, never falls back to MEMPIPE_API_KEY!
      return {
        ok: true,
        key: '',
        source: 'empty_file',
        state: 'cleared',
        errorCode: null,
      }
    }
    return {
      ok: true,
      key: cleaned,
      source: 'file',
      state: 'configured',
      errorCode: null,
    }
  }

  function readCustomApiKey() {
    const state = readCustomApiKeyState()
    return state.ok ? state.key : ''
  }

  function clearCustomApiKey() {
    if (!keyFilePath) return
    atomicWriteKeyFile(keyFilePath, '')
    bumpConfigGeneration()
  }

  function saveCustomApiKey(keyText) {
    if (!keyFilePath) return
    const cleaned = String(keyText || '').trim()
    if (!cleaned) {
      clearCustomApiKey()
      return
    }
    atomicWriteKeyFile(keyFilePath, cleaned + '\n')
    bumpConfigGeneration()
  }

  /**
   * Capture an opaque rollback callback for `.memory-key` without exposing key
   * material to callers outside this module. Only ENOENT is treated as absent;
   * unreadable targets or symlinks/directories fail before any settings write.
   */
  function captureKeySnapshot() {
    if (!keyFilePath) return () => {}
    let existed = false
    let prevBytes = null
    let st = null
    try {
      st = lstatSync(keyFilePath)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        existed = false
      } else {
        throw makeCodeError(safeErrorCode(error, 'key_read_error'))
      }
    }

    if (st) {
      if (!st.isFile()) {
        throw makeCodeError('invalid_key_target')
      }
      existed = true
      try {
        prevBytes = readFileSync(keyFilePath)
      } catch (error) {
        throw makeCodeError(safeErrorCode(error, 'key_read_error'))
      }
    }

    return () => {
      if (!existed) {
        try {
          unlinkSync(keyFilePath)
        } catch (error) {
          if (!error || error.code !== 'ENOENT') throw error
        }
        bumpConfigGeneration()
        return
      }
      atomicWriteKeyFile(keyFilePath, prevBytes)
      bumpConfigGeneration()
    }
  }

  function hasCustomApiKey() {
    const state = readCustomApiKeyState()
    return Boolean(state.ok && state.key)
  }

  function readSummaryRawSync(scopeKey = '') {
    const cacheKey = scopeKey || ''
    try {
      const p = summaryPath(cacheKey)
      if (!existsSync(p)) {
        if (!cacheKey) summaryCache = { mtimeMs: -1, size: -1, raw: '' }
        else summaryCaches.delete(cacheKey)
        return ''
      }
      const st = statSync(p)
      const prev = !cacheKey ? summaryCache : summaryCaches.get(cacheKey) || { mtimeMs: -1, size: -1, raw: '' }
      if (st.mtimeMs === prev.mtimeMs && st.size === prev.size) {
        return prev.raw
      }
      const raw = readFileSync(p, 'utf8')
      const next = { mtimeMs: st.mtimeMs, size: st.size, raw }
      if (!cacheKey) summaryCache = next
      else summaryCaches.set(cacheKey, next)
      return raw
    } catch {
      return ''
    }
  }

  function invalidateSummaryCache(scopeKey = '') {
    if (!scopeKey) {
      summaryCache.mtimeMs = -1
      summaryCaches.clear()
      return
    }
    summaryCaches.delete(scopeKey)
  }

  function injectBlockSync(budgetTokens = 2500, header = '## Agent memory (long-term)', scopeKey = '') {
    const raw = readSummaryRawSync(scopeKey).trim()
    if (!raw) return ''
    const budget = Math.max(200, Number(budgetTokens) || 2500)
    const clipped = truncateUtf8ByBytes(raw, budget * APPROX_BYTES_PER_TOKEN).trim()
    if (!clipped) return ''
    return header + '\n\n' + clipped + '\n'
  }

  function countRolloutFiles(scopeKey = '') {
    try {
      const dir = rolloutsDir(scopeKey)
      if (!existsSync(dir)) return { count: 0, latestMs: 0 }
      const entries = readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('.'))
      let latestMs = 0
      for (const f of entries) {
        try {
          const st = statSync(join(dir, f))
          if (st.mtimeMs > latestMs) latestMs = st.mtimeMs
        } catch {
          /* ignore */
        }
      }
      return { count: entries.length, latestMs }
    } catch {
      return { count: 0, latestMs: 0 }
    }
  }

  function resolveReadConfig() {
    return {
      home: homeDir,
      version: 'v2',
      read_only: true,
    }
  }

  async function resolveEngineConfig(settingsOverride) {
    const settings = settingsOverride || loadSettings()
    if (settings.memoryModelMode === 'custom') {
      const rawUrl = settings.memoryCustomBaseUrl
      if (rawUrl === undefined || rawUrl === null || (typeof rawUrl === 'string' && /^[ ]*$/.test(rawUrl))) {
        return { available: false, reason: 'custom_endpoint_missing' }
      }
      const urlCheck = validateCustomEndpointUrl(rawUrl)
      if (!urlCheck.ok) {
        return { available: false, reason: 'invalid_custom_endpoint' }
      }
      const keyState = readCustomApiKeyState()
      if (!keyState.ok) {
        return { available: false, reason: keyState.errorCode || 'key_read_error' }
      }
      const out = {
        available: true,
        home: homeDir,
        version: 'v2',
        read_only: false,
        base_url: urlCheck.url,
        api_key: keyState.key,
        extract_model: (settings.memoryCustomExtractModel || process.env.MEMPIPE_EXTRACT_MODEL || '').trim(),
        consolidation_model: (settings.memoryCustomConsolidateModel || process.env.MEMPIPE_CONSOLIDATION_MODEL || '').trim(),
      }
      if (Number.isFinite(Number(settings.memoryRetentionDays)) && Number(settings.memoryRetentionDays) !== 30) {
        out.max_unused_days = Math.round(Number(settings.memoryRetentionDays))
      }
      return out
    }

    const llm = typeof getLlm === 'function' ? getLlm() : null
    if (!llm || typeof llm.stream !== 'function') {
      return { available: false, reason: 'provider_unavailable' }
    }

    const srv = await bridge.ensureStarted()
    const exSpec =
      settings.memoryExtractProvider && settings.memoryExtractModel
        ? settings.memoryExtractProvider + '::' + settings.memoryExtractModel
        : 'auto'
    const coSpec =
      settings.memoryConsolidateProvider && settings.memoryConsolidateModel
        ? settings.memoryConsolidateProvider + '::' + settings.memoryConsolidateModel
        : 'auto'
    const out = {
      available: true,
      home: homeDir,
      version: 'v2',
      read_only: false,
      base_url: srv.baseUrl,
      api_key: srv.apiKey,
      extract_model: exSpec,
      consolidation_model: coSpec,
    }
    if (Number.isFinite(Number(settings.memoryRetentionDays)) && Number(settings.memoryRetentionDays) !== 30) {
      out.max_unused_days = Math.round(Number(settings.memoryRetentionDays))
    }
    return out
  }

  async function resolveLocalWriteConfig() {
    try {
      const cfg = await resolveEngineConfig()
      if (cfg && cfg.available !== false) return cfg
    } catch {
      /* fall through to local-only write handle (no external LLM calls) */
    }
    const s = loadSettings()
    return {
      home: homeDir,
      version: 'v2',
      read_only: false,
      max_unused_days: s.memoryRetentionDays || 30,
      base_url: 'http://127.0.0.1:1/v1',
      api_key: 'local',
      extract_model: 'local',
      consolidation_model: 'local',
    }
  }

  function scheduleContinuationCapture(session, opts = {}) {
    if (!available || closed || pythonMissing || !session) return
    const settings = loadSettings()
    if (settings.memoryBoardEnabled === false) {
      cancelPendingCaptures()
      return
    }
    const header = session.header || {}
    const sid = typeof session.id === 'string' && session.id ? session.id : header.id || '__anon__'
    const prev = continuationTimers.get(sid)
    if (prev) clearTimeout(prev.timer || prev)
    const autoConsolidate = opts && opts.autoConsolidate !== undefined ? Boolean(opts.autoConsolidate) : true
    const priorClaimed = Boolean((opts && opts.priorClaimed) || (prev && prev.priorClaimed))
    const scopeKey = typeof opts.scopeKey === 'string' && opts.scopeKey ? opts.scopeKey : ''
    const excludeSeqRanges = Array.isArray(opts.excludeSeqRanges) ? opts.excludeSeqRanges : undefined
    const timer = setTimeout(() => {
      continuationTimers.delete(sid)
      if (closed || pythonMissing) return
      if (loadSettings().memoryBoardEnabled === false) {
        cancelPendingCaptures()
        return
      }
      void recordDshSession(session, { autoConsolidate, priorClaimed, scopeKey, excludeSeqRanges })
    }, 20)
    if (typeof timer.unref === 'function') timer.unref()
    continuationTimers.set(sid, { timer, priorClaimed, autoConsolidate, excludeSeqRanges })
  }

  async function recordDshSession(session, opts = {}) {
    if (!available || !writeWorker || closed) {
      return { outcome: 'unavailable', reason: unavailableReason || 'mempipe-unavailable' }
    }
    if (pythonMissing) {
      return { outcome: 'unavailable', reason: 'python-missing' }
    }
    if (!session) return { outcome: 'skipped-empty' }

    const settings = loadSettings()
    if (settings.memoryBoardEnabled === false) {
      cancelPendingCaptures()
      return { outcome: 'disabled' }
    }
    const header = session.header || {}
    if (header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) {
      return { outcome: 'skipped-subagent' }
    }
    if (header.memoryMode === 'disabled' || session.memoryMode === 'disabled') {
      return { outcome: 'skipped-disabled' }
    }

    const scopeKey = typeof opts.scopeKey === 'string' && opts.scopeKey ? opts.scopeKey : ''
    if (scopeKey && !isValidScopeKey(scopeKey)) {
      return { outcome: 'error', code: 'invalid_scope_key' }
    }
    const sid = typeof session.id === 'string' && session.id ? session.id : header.id || '__anon__'
    const pendingCont = continuationTimers.get(sid)
    const inheritedPriorClaimed = Boolean(pendingCont && pendingCont.priorClaimed)
    const inheritedExcl = pendingCont && Array.isArray(pendingCont.excludeSeqRanges) ? pendingCont.excludeSeqRanges : undefined
    if (pendingCont) {
      clearTimeout(pendingCont.timer || pendingCont)
      continuationTimers.delete(sid)
    }
    // RV-005: carry excludeSeqRanges across every scheduled continuation.
    const excludeSeqRanges = Array.isArray(opts.excludeSeqRanges)
      ? opts.excludeSeqRanges
      : inheritedExcl
    const autoConsolidate = opts && opts.autoConsolidate !== undefined ? Boolean(opts.autoConsolidate) : true
    const priorClaimed = Boolean((opts && opts.priorClaimed) || inheritedPriorClaimed)

    const startedAt = Date.now()
    let errSeqBefore = bridgeErrorSeq

    try {
      // RV-041: keep event acquisition, compaction, and cursor extraction inside the error boundary.
      const eventsRaw = await readSessionEvents(session, { includeInherited: false })
      if (!Array.isArray(eventsRaw) || eventsRaw.length === 0) return { outcome: 'skipped-empty' }
      const events = compactEventsForIpc(eventsRaw)
      const cursorMeta = extractSessionCursorMeta(session, events)

      const preCfg = await resolveEngineConfig(settings)
      if (!preCfg || preCfg.available === false) {
        const reason = (preCfg && preCfg.reason) || 'provider_unavailable'
        recordHealthError(reason)
        if (typeof noteLine === 'function') {
          noteLine('mempipe method=record_dsh_events reqId=preflight code=' + reason + ' ms=' + (Date.now() - startedAt))
        }
        return { outcome: 'skipped', reason }
      }

      let windowsProcessed = 0
      let lastRes = null
      let anyClaimed = false
      let hasMorePending = false

      while (windowsProcessed < effectiveMaxContinuationWindows) {
        if (closed) break
        if (windowsProcessed > 0) {
          const loopSettings = loadSettings()
          if (loopSettings.memoryBoardEnabled === false) {
            cancelPendingCaptures()
            return { outcome: 'disabled' }
          }
        }

        errSeqBefore = bridgeErrorSeq
        const rpcBase = {
          header,
          thread_id: session.id || header.id,
          cwd: opts.cwd || header.cwd || '',
          event_count: events.length,
          last_event_seq: cursorMeta.lastEventSeq,
          updated_at_ms: cursorMeta.updatedAtMs,
        }
        if (scopeKey) rpcBase.scope_key = scopeKey
        if (excludeSeqRanges) rpcBase.exclude_seq_ranges = excludeSeqRanges
        const inlinePayload = Object.assign({ events }, rpcBase)
        const approxBytes = Buffer.byteLength(JSON.stringify(inlinePayload), 'utf8')
        let method = 'record_dsh_events'
        let rpcParams = inlinePayload
        let tempIpcFile = null
        if (approxBytes > FILE_IPC_THRESHOLD_BYTES) {
          tempIpcFile = writePendingIpcFile(inlinePayload)
          method = 'record_dsh_events_file'
          rpcParams = Object.assign({ file_path: tempIpcFile }, rpcBase)
        }
        let res
        try {
          res = await writeWorker.call(method, rpcParams, async () => {
            const freshSettings = loadSettings()
            if (freshSettings.memoryBoardEnabled === false) {
              cancelPendingCaptures()
              return { available: false, reason: 'memory-board-disabled' }
            }
            return resolveEngineConfig(freshSettings)
          })
        } finally {
          if (tempIpcFile) {
            try {
              unlinkSync(tempIpcFile)
            } catch {
              /* worker normally unlinks first */
            }
          }
        }

        windowsProcessed += 1
        lastRes = res
        if (res && res.outcome === 'Claimed') {
          anyClaimed = true
          clearHealthError()
        } else if (res && res.outcome === 'error') {
          if (bridgeErrorSeq > errSeqBefore && lastHealthError) {
            lastRes = Object.assign({}, res, { code: res.code || lastHealthError.code })
          } else {
            recordHealthError(res.code || 'upstream_error')
          }
        }
        if (!res || res.outcome !== 'Claimed' || res.has_more !== true) {
          hasMorePending = false
          break
        }
        hasMorePending = true
      }

      if (hasMorePending && !closed && loadSettings().memoryBoardEnabled !== false) {
        scheduleContinuationCapture(session, {
          autoConsolidate,
          priorClaimed: priorClaimed || anyClaimed,
          scopeKey,
          excludeSeqRanges,
        })
      } else if ((anyClaimed || priorClaimed) && autoConsolidate && !closed && loadSettings().memoryBoardEnabled !== false) {
        void triggerConsolidateInBackground({ scopeKey })
      }

      if (
        typeof onRecordResult === 'function' &&
        lastRes &&
        lastRes.fact_effects &&
        ((Array.isArray(lastRes.fact_effects.retracted) && lastRes.fact_effects.retracted.length > 0) ||
          (Array.isArray(lastRes.fact_effects.superseded) && lastRes.fact_effects.superseded.length > 0))
      ) {
        try {
          onRecordResult({ scopeKey, sessionId: sid, result: lastRes })
        } catch {
          /* non-fatal callback */
        }
      }
      if (anyClaimed && lastRes && (lastRes.outcome === 'SkippedUpToDate' || lastRes.outcome === 'SkippedEmpty')) {
        return Object.assign({}, lastRes, { outcome: 'Claimed', has_more: false })
      }
      return lastRes
    } catch (error) {
      const code = safeErrorCode(error, 'record_error')
      if (code === 'memory-board-disabled') return { outcome: 'disabled' }
      if (code === 'python-missing') {
        recordHealthError('python-missing')
        return { outcome: 'unavailable', reason: 'python-missing' }
      }
      if (
        code === 'provider_unavailable' ||
        code === 'custom_endpoint_missing' ||
        code === 'invalid_custom_endpoint' ||
        code === 'key_read_error' ||
        code === 'invalid_key_target'
      ) {
        recordHealthError(code)
        return { outcome: 'skipped', reason: code }
      }
      const effectiveCode =
        bridgeErrorSeq > errSeqBefore && lastHealthError ? lastHealthError.code : code
      if (!(bridgeErrorSeq > errSeqBefore && lastHealthError)) {
        recordHealthError(code)
      }
      const reqId = (error && error.reqId) || 'none'
      if (typeof noteLine === 'function') {
        noteLine('mempipe method=record_dsh_events reqId=' + reqId + ' code=' + effectiveCode + ' ms=' + (Date.now() - startedAt))
      }
      return { outcome: 'error', code: effectiveCode, requestId: reqId }
    }
  }

  async function clearFailedJobBackoffs(kind = null, scopeKey = '') {
    if (!available || !writeWorker || closed || pythonMissing) return 0
    const settings = loadSettings()
    if (settings.memoryBoardEnabled === false) return 0
    try {
      const preCfg = await resolveEngineConfig(settings)
      if (!preCfg || preCfg.available === false) return 0
      const params = {}
      if (typeof kind === 'string' && kind.trim()) params.kind = kind.trim()
      if (scopeKey && isValidScopeKey(scopeKey)) params.scope_key = scopeKey
      const res = await writeWorker.call('clear_retry_backoffs', params, async () => {
        const freshSettings = loadSettings()
        if (freshSettings.memoryBoardEnabled === false) {
          return { available: false, reason: 'memory-board-disabled' }
        }
        return resolveEngineConfig(freshSettings)
      })
      return res && Number.isFinite(res.cleared) ? res.cleared : 0
    } catch {
      return 0
    }
  }

  function triggerConsolidateInBackground({ forceRetry = false, scopeKey = '' } = {}) {
    if (!available || !writeWorker || closed) {
      return Promise.resolve({ exit_code: 1, status: 'failed', error: unavailableReason || 'mempipe-unavailable' })
    }
    if (pythonMissing) {
      return Promise.resolve({ exit_code: 1, status: 'failed', error: 'python-missing', reason: 'python-missing' })
    }
    const initialSettings = loadSettings()
    if (initialSettings.memoryBoardEnabled === false) {
      cancelPendingCaptures()
      return Promise.resolve({ exit_code: 1, status: 'disabled', error: 'memory-board-disabled' })
    }
    if (scopeKey && !isValidScopeKey(scopeKey)) {
      return Promise.resolve({ exit_code: 1, status: 'failed', error: 'invalid_scope_key' })
    }
    const mapKey = scopeKey || ''
    // RV-021: key in-flight consolidation by scopeKey with dirty-rerun flag.
    const existing = consolidatingByScope.get(mapKey)
    if (existing) {
      consolidateDirtyScopes.add(mapKey)
      return existing
    }

    const startedAt = Date.now()
    let errSeqBefore = bridgeErrorSeq
    const p = Promise.resolve()
      .then(async () => {
        const currentSettings = loadSettings()
        if (currentSettings.memoryBoardEnabled === false) {
          cancelPendingCaptures()
          return { exit_code: 1, status: 'disabled', error: 'memory-board-disabled' }
        }
        const preCfg = await resolveEngineConfig(currentSettings)
        if (!preCfg || preCfg.available === false) {
          const reason = (preCfg && preCfg.reason) || 'provider_unavailable'
          recordHealthError(reason)
          if (typeof noteLine === 'function') {
            noteLine('mempipe method=consolidate reqId=preflight code=' + reason + ' ms=' + (Date.now() - startedAt))
          }
          return { exit_code: 1, status: 'skipped', skipped: true, configUnavailable: true, reason, error: reason }
        }

        errSeqBefore = bridgeErrorSeq
        const rpcParams = { force_retry: Boolean(forceRetry) }
        if (scopeKey) rpcParams.scope_key = scopeKey
        const res = await writeWorker.call('consolidate', rpcParams, async () => {
          const freshSettings = loadSettings()
          if (freshSettings.memoryBoardEnabled === false) {
            cancelPendingCaptures()
            return { available: false, reason: 'memory-board-disabled' }
          }
          return resolveEngineConfig(freshSettings)
        })
        invalidateSummaryCache(scopeKey)
        const exitCode = res && typeof res.exit_code === 'number' ? res.exit_code : 0
        const status =
          res && typeof res.status === 'string'
            ? res.status
            : res && res.skipped
              ? 'skipped'
              : exitCode === 0
                ? 'completed'
                : 'failed'
        const reason =
          res && typeof res.reason === 'string' && res.reason
            ? res.reason
            : status === 'completed'
              ? 'ok'
              : status === 'skipped'
                ? 'no_changes'
                : 'consolidate_failed'
        if (status === 'completed' && exitCode === 0) {
          clearHealthError()
        } else if (status === 'failed' || exitCode !== 0) {
          if (!(bridgeErrorSeq > errSeqBefore && lastHealthError)) {
            recordHealthError((res && res.error) || reason)
          }
        }
        return Object.assign({}, res, { exit_code: exitCode, status, reason })
      })
      .catch((error) => {
        const code = safeErrorCode(error, 'consolidate_error')
        if (code === 'memory-board-disabled') {
          return { exit_code: 1, status: 'disabled', error: 'memory-board-disabled' }
        }
        if (
          code === 'provider_unavailable' ||
          code === 'custom_endpoint_missing' ||
          code === 'invalid_custom_endpoint' ||
          code === 'key_read_error' ||
          code === 'invalid_key_target'
        ) {
          recordHealthError(code)
          return { exit_code: 1, status: 'skipped', skipped: true, configUnavailable: true, reason: code, error: code }
        }
        const effectiveCode =
          bridgeErrorSeq > errSeqBefore && lastHealthError ? lastHealthError.code : code
        if (!(bridgeErrorSeq > errSeqBefore && lastHealthError)) {
          recordHealthError(code)
        }
        const reqId = (error && error.reqId) || 'none'
        if (typeof noteLine === 'function') {
          noteLine('mempipe method=consolidate reqId=' + reqId + ' code=' + effectiveCode + ' ms=' + (Date.now() - startedAt))
        }
        return { exit_code: 1, status: 'failed', reason: effectiveCode, error: effectiveCode, requestId: reqId }
      })
      .finally(() => {
        consolidatingByScope.delete(mapKey)
        if (consolidateDirtyScopes.delete(mapKey) && !closed && loadSettings().memoryBoardEnabled !== false) {
          void triggerConsolidateInBackground({ forceRetry: false, scopeKey: mapKey })
        }
      })
    consolidatingByScope.set(mapKey, p)
    return p
  }

  function scheduleSessionCapture(session, opts = {}) {
    if (!available || closed || pythonMissing || !session || typeof session.id !== 'string') return
    const settings = loadSettings()
    if (settings.memoryBoardEnabled === false) {
      cancelPendingCaptures()
      return
    }
    const header = session.header || {}
    if (header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) {
      return
    }
    if (header.memoryMode === 'disabled' || session.memoryMode === 'disabled') return

    const scopeKey = typeof opts.scopeKey === 'string' ? opts.scopeKey : ''
    const prev = debounceTimers.get(session.id)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      debounceTimers.delete(session.id)
      void recordDshSession(session, { scopeKey })
    }, DEBOUNCE_CAPTURE_MS)
    if (typeof timer.unref === 'function') timer.unref()
    debounceTimers.set(session.id, timer)
  }

  async function consolidateNow(activeSessions = [], opts = {}) {
    const scopeKey = opts && typeof opts.scopeKey === 'string' ? opts.scopeKey : ''
    if (!available || !writeWorker || closed) {
      return { ok: false, status: 'failed', error: unavailableReason || 'mempipe-unavailable' }
    }
    if (pythonMissing) {
      return { ok: false, status: 'failed', error: 'python-missing', reason: 'python-missing' }
    }
    if (loadSettings().memoryBoardEnabled === false) {
      cancelPendingCaptures()
      return { ok: false, status: 'disabled', error: 'memory-board-disabled' }
    }

    await clearFailedJobBackoffs(null, scopeKey)

    let failedCaptures = 0
    let totalCaptures = 0
    let skippedDisabled = 0
    let skippedSubagent = 0
    let skippedEmpty = 0
    let skippedSessions = 0
    let lastCaptureError = null
    let skippedConfigReason = null

    for (const s of activeSessions) {
      if (loadSettings().memoryBoardEnabled === false) {
        cancelPendingCaptures()
        return { ok: false, status: 'disabled', error: 'memory-board-disabled' }
      }
      totalCaptures += 1
      const rec = await recordDshSession(s, { autoConsolidate: false, scopeKey })
      if (!rec) {
        failedCaptures += 1
        lastCaptureError = 'capture_failed'
        continue
      }
      if (rec.outcome === 'disabled') {
        cancelPendingCaptures()
        return { ok: false, status: 'disabled', error: 'memory-board-disabled' }
      }
      if (rec.outcome === 'skipped-disabled') {
        skippedDisabled += 1
        skippedSessions += 1
        continue
      }
      if (rec.outcome === 'skipped-subagent') {
        skippedSubagent += 1
        skippedSessions += 1
        continue
      }
      if (rec.outcome === 'skipped-empty') {
        skippedEmpty += 1
        skippedSessions += 1
        continue
      }
      if (rec.outcome === 'unavailable') {
        return { ok: false, status: 'failed', error: rec.reason || 'mempipe-unavailable', reason: rec.reason }
      }
      if (rec.outcome === 'skipped' && rec.reason) {
        skippedConfigReason = rec.reason
      } else if (rec.outcome === 'error') {
        failedCaptures += 1
        lastCaptureError = rec.code || (lastHealthError && lastHealthError.code) || 'capture_failed'
      }
    }

    if (loadSettings().memoryBoardEnabled === false) {
      cancelPendingCaptures()
      return { ok: false, status: 'disabled', error: 'memory-board-disabled' }
    }

    const res = await triggerConsolidateInBackground({ forceRetry: true, scopeKey })
    if (res && res.status === 'disabled') {
      return { ok: false, status: 'disabled', error: 'memory-board-disabled' }
    }
    if (res && (res.configUnavailable || (res.skipped && res.exit_code !== 0))) {
      return {
        ok: false,
        status: 'failed',
        error: res.error || res.reason || skippedConfigReason || 'provider_unavailable',
        reason: res.reason || skippedConfigReason || 'provider_unavailable',
        exitCode: 1,
      }
    }

    const exitCode = res && typeof res.exit_code === 'number' ? res.exit_code : 1
    const workerStatus =
      res && typeof res.status === 'string'
        ? res.status
        : res && res.skipped
          ? 'skipped'
          : exitCode === 0
            ? 'completed'
            : 'failed'
    const workerReason =
      res && typeof res.reason === 'string' && res.reason
        ? res.reason
        : workerStatus === 'completed'
          ? 'ok'
          : workerStatus === 'skipped'
            ? 'no_changes'
            : 'consolidate_failed'

    const phase2Failed = Boolean(!res || res.error || workerStatus === 'failed' || exitCode !== 0)
    const normalizePromotedCode = (val) => {
      const s = String(val || '')
      if (isQuotaErrorCode(s)) return /^quota$/i.test(s) ? 'QUOTA' : s
      if (s === 'AUTH' || s === 'INVALID_REQUEST') return s
      return null
    }
    const activePromotedCode =
      normalizePromotedCode(lastHealthError && lastHealthError.code) ||
      normalizePromotedCode(lastCaptureError)

    if (phase2Failed) {
      const surfacedError = activePromotedCode || (res && res.error) || lastCaptureError || workerReason || 'consolidate_failed'
      const surfacedReason = activePromotedCode || workerReason
      return {
        ok: false,
        status: 'failed',
        reason: surfacedReason,
        error: surfacedError,
        exitCode,
        failedCaptures,
        totalCaptures,
        skippedSessions,
        skippedDisabled,
        skippedSubagent,
        skippedEmpty,
        requestId: res && res.requestId,
      }
    }

    if (failedCaptures > 0) {
      if (workerStatus === 'skipped' && activePromotedCode) {
        return {
          ok: false,
          status: 'failed',
          reason: activePromotedCode,
          error: activePromotedCode,
          exitCode: 1,
          failedCaptures,
          totalCaptures,
          skippedSessions,
          skippedDisabled,
          skippedSubagent,
          skippedEmpty,
        }
      }
      return {
        ok: false,
        status: 'partial',
        reason: workerReason,
        error: 'partial-capture-failure',
        exitCode: 0,
        failedCaptures,
        totalCaptures,
        skippedSessions,
        skippedDisabled,
        skippedSubagent,
        skippedEmpty,
      }
    }

    if (workerStatus === 'completed') {
      clearHealthError()
    }
    return {
      ok: true,
      status: workerStatus === 'skipped' ? 'skipped' : 'completed',
      reason: workerReason,
      exitCode: 0,
      totalCaptures,
      skippedSessions,
      skippedDisabled,
      skippedSubagent,
      skippedEmpty,
    }
  }

  async function list(params = {}) {
    if (!available || !readWorker) throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    if (pythonMissing) throw makeCodeError('python-missing')
    return readWorker.call('list', params, resolveReadConfig)
  }

  async function read(params = {}) {
    if (!available || !readWorker) throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    if (pythonMissing) throw makeCodeError('python-missing')
    return readWorker.call('read', params, resolveReadConfig)
  }

  async function search(params = {}) {
    if (!available || !readWorker) throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    if (pythonMissing) throw makeCodeError('python-missing')
    return readWorker.call('search', params, resolveReadConfig)
  }

  async function searchRanked(params = {}) {
    if (!available || !readWorker) throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    if (pythonMissing) throw makeCodeError('python-missing')
    // RV-040: negotiate fts5_v1 capability per worker generation before issuing RPC.
    const caps = await readWorker.ensureInitialized(resolveReadConfig)
    if (!caps || !caps.has('fts5_v1')) {
      return {
        matches: [],
        facts: [],
        degraded: true,
        degraded_reason: 'worker_capability_missing',
        tier: 'capability_degraded',
        index_stats: {},
      }
    }
    return readWorker.call('search_ranked', params, resolveReadConfig)
  }

  async function readEvidence(params = {}) {
    if (!available || !readWorker) throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    if (pythonMissing) throw makeCodeError('python-missing')
    const caps = await readWorker.ensureInitialized(resolveReadConfig)
    if (!caps || !caps.has('evidence_v1')) {
      throw makeCodeError('worker_capability_missing')
    }
    return readWorker.call('read_evidence', params, resolveReadConfig)
  }

  async function rebuildIndex(scopeKey = '') {
    if (!available || !writeWorker || closed || pythonMissing) {
      throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    }
    const caps = await writeWorker.ensureInitialized(resolveLocalWriteConfig)
    if (!caps || !caps.has('fts5_v1')) {
      return { ok: false, error: 'worker_capability_missing', index_error: 'worker_capability_missing' }
    }
    const params = {}
    if (scopeKey) {
      if (!isValidScopeKey(scopeKey)) throw makeCodeError('invalid_scope_key')
      params.scope_key = scopeKey
    }
    return writeWorker.call('rebuild_index', params, resolveLocalWriteConfig)
  }

  function _seqInRangesRuntime(seq, ranges) {
    if (!Number.isInteger(seq) || !Array.isArray(ranges)) return false
    for (const r of ranges) {
      if (!Array.isArray(r) || r.length < 1) continue
      const lo = r[0]
      const hi = r.length > 1 ? r[1] : null
      if (!Number.isInteger(lo)) continue
      if (hi === null || hi === undefined) {
        if (seq >= lo) return true
      } else if (Number.isInteger(hi) && seq >= lo && seq <= hi) {
        return true
      }
    }
    return false
  }

  async function readColdEvidenceFromPersistence(
    sessionPersistence,
    sessionId,
    targetSeq,
    { timeoutMs = 5000, maxTokens = DEFAULT_READ_MAX_TOKENS, excludeSeqRanges = [] } = {},
  ) {
    if (!sessionPersistence || typeof sessionPersistence.open !== 'function' || !sessionId || !Number.isInteger(targetSeq)) {
      return { ok: false, provenance_level: 'summary_only', reason: 'persistence_unavailable' }
    }
    const rawTokens = Number(maxTokens)
    const effectiveTokens = Number.isFinite(rawTokens) && rawTokens > 0 ? Math.floor(rawTokens) : DEFAULT_READ_MAX_TOKENS
    const budgetBytes = Math.max(1, effectiveTokens) * APPROX_BYTES_PER_TOKEN
    // RV-032: enforce ONE end-to-end deadline across open(), read(), and bounded close().
    const deadlineMs = Math.max(50, Number(timeoutMs) || 5000)
    const deadlineAt = Date.now() + deadlineMs
    let timedOut = false
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timer = setTimeout(() => {
      timedOut = true
      if (ac) {
        try { ac.abort() } catch { /* ignore */ }
      }
    }, deadlineMs)
    if (typeof timer.unref === 'function') timer.unref()
    const withDeadline = (promise) => {
      const rem = Math.max(1, deadlineAt - Date.now())
      if (timedOut) return Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), rem)
          if (typeof t.unref === 'function') t.unref()
        }),
      ])
    }
    let handle = null
    try {
      const openPromise = sessionPersistence.open(sessionId, 'read')
      // Guard against late resolution leaking an unclosed handle after timeout.
      openPromise.then(
        (lateHandle) => {
          if (timedOut && lateHandle && typeof lateHandle.close === 'function') {
            lateHandle.close().catch(() => {})
          }
        },
        () => {},
      )
      handle = await withDeadline(openPromise)
      if (!handle || typeof handle.read !== 'function') {
        return { ok: false, provenance_level: 'summary_only', reason: 'handle_unavailable' }
      }
      const start = Number.isInteger(handle.inheritedEventCount) && handle.inheritedEventCount > 0
        ? handle.inheritedEventCount
        : 0
      let offset = start
      const pageSize = 500
      while (true) {
        if (timedOut || Date.now() >= deadlineAt) {
          return { ok: false, provenance_level: 'summary_only', reason: 'timeout' }
        }
        const res = await withDeadline(
          handle.read(offset, pageSize, ac ? { signal: ac.signal } : undefined),
        )
        const batch = res && Array.isArray(res.events) ? res.events : []
        if (batch.length === 0) break
        for (const ev of batch) {
          if (!ev || ev.seq !== targetSeq) continue
          const msg = ev.data && ev.data.message
          const src = (ev.data && ev.data.source) || (msg && msg.source) || null
          if (src && src.removed === true) {
            return { ok: false, blocked: true, provenance_level: 'summary_only', reason: 'removed_event' }
          }
          if (Array.isArray(excludeSeqRanges) && excludeSeqRanges.length > 0 && _seqInRangesRuntime(targetSeq, excludeSeqRanges)) {
            const isHumanUser = ev.type === 'user/message' && (!src || !src.kind || src.kind === 'user')
            if (!isHumanUser) {
              return { ok: false, blocked: true, provenance_level: 'summary_only', reason: 'excluded_taint_seq' }
            }
          }
          const content = (msg && msg.content) || (ev.data && ev.data.content)
          const text = typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n')
              : ''
          // RV-032: never label an empty event as usable raw_event evidence.
          if (!text.trim()) {
            return { ok: false, provenance_level: 'summary_only', reason: 'empty_event' }
          }
          const clipped = truncateUtf8SafeRuntime(text, budgetBytes)
          return {
            ok: true,
            session_id: sessionId,
            seq: targetSeq,
            role: (msg && msg.role) || (ev.type === 'user/message' ? 'user' : ev.type === 'tool/result' ? 'tool' : 'assistant'),
            content: clipped.content,
            truncated: clipped.truncated,
            provenance_level: 'raw_event',
          }
        }
        offset += batch.length
        if (batch.length < pageSize) break
      }
      return { ok: false, provenance_level: 'summary_only', reason: 'event_not_found' }
    } catch (err) {
      const code = err && (err.name === 'TimeoutError' || err.name === 'AbortError' || err.message === 'timeout')
        ? 'timeout'
        : safeErrorCode(err, 'read_failed')
      return { ok: false, provenance_level: 'summary_only', reason: code }
    } finally {
      clearTimeout(timer)
      if (handle && typeof handle.close === 'function') {
        const closePromise = handle.close().catch(() => {})
        await Promise.race([
          closePromise,
          new Promise((r) => {
            const ct = setTimeout(r, 150)
            if (typeof ct.unref === 'function') ct.unref()
          }),
        ])
      }
    }
  }

  async function flushUsage(scopeKey, events = []) {
    if (!available || !writeWorker || closed || pythonMissing) return { committed_ack_ids: [] }
    if (!Array.isArray(events) || events.length === 0) return { committed_ack_ids: [] }
    const params = { events }
    if (scopeKey) {
      if (!isValidScopeKey(scopeKey)) throw makeCodeError('invalid_scope_key')
      params.scope_key = scopeKey
    }
    return writeWorker.call('flush_usage', params, resolveLocalWriteConfig)
  }

  async function getL2Meta(scopeKey = '') {
    if (!available || !readWorker || closed || pythonMissing) {
      return { scope_key: scopeKey || '', source_epoch: 1, pub_epoch: 0, pub_digest: '' }
    }
    const params = scopeKey ? { scope_key: scopeKey } : {}
    return readWorker.call('get_l2_meta', params, resolveReadConfig)
  }

  async function getL2Bundle(scopeKey = '') {
    if (!available || !readWorker || closed || pythonMissing) {
      return { scope_key: scopeKey || '', source_epoch: 1, pub_epoch: 0, pub_digest: '', summary: '', digest_matches: false, is_skeleton: true }
    }
    const params = scopeKey ? { scope_key: scopeKey } : {}
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await readWorker.call('get_l2_bundle', params, resolveReadConfig)
      if (!res) return { scope_key: scopeKey || '', source_epoch: 1, pub_epoch: 0, pub_digest: '', summary: '', digest_matches: false, is_skeleton: true }
      if (res.is_skeleton || res.digest_matches) return res
    }
    return { scope_key: scopeKey || '', source_epoch: 1, pub_epoch: 0, pub_digest: '', summary: '', digest_matches: false, is_skeleton: true }
  }

  async function queryAffectedL2Epochs(scopeKey, threadIds = []) {
    if (!available || !readWorker || closed || pythonMissing) return { lineage: [] }
    const params = { thread_ids: threadIds }
    if (scopeKey) params.scope_key = scopeKey
    return readWorker.call('query_affected_l2_epochs', params, resolveReadConfig)
  }

  async function extractDeleteFingerprint(scopeKey, threadId, extraTexts = []) {
    if (!available || !readWorker || closed || pythonMissing) {
      return { thread_id: threadId, sidecars: [], terms: [], strong_terms: [], fact_values: [] }
    }
    const params = { thread_id: threadId, extra_texts: extraTexts }
    if (scopeKey) params.scope_key = scopeKey
    return readWorker.call('extract_delete_fingerprint', params, resolveReadConfig)
  }

  async function findL2TaintedSessions(scopeKey, threadId, fingerprint = null, excludeIds = [], candidateSessionIds = undefined) {
    if (!available || !readWorker || closed || pythonMissing) return { tainted_session_ids: [] }
    const params = { thread_id: threadId, fingerprint, exclude_ids: excludeIds }
    if (scopeKey) params.scope_key = scopeKey
    if (Array.isArray(candidateSessionIds)) params.candidate_session_ids = candidateSessionIds
    return readWorker.call('find_l2_tainted_sessions', params, resolveReadConfig)
  }

  async function markTaintReextract(scopeKey, threadId, pending = true, excludeSeqRanges = undefined) {
    if (!available || !writeWorker || closed || pythonMissing) {
      throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    }
    const params = { thread_id: threadId, pending: Boolean(pending) }
    if (scopeKey) params.scope_key = scopeKey
    if (Array.isArray(excludeSeqRanges) && excludeSeqRanges.length > 0) params.exclude_seq_ranges = excludeSeqRanges
    const res = await writeWorker.call('mark_taint_reextract', params, resolveLocalWriteConfig)
    invalidateSummaryCache(scopeKey)
    return res
  }

  async function sealExcludeRanges(scopeKey, threadId, sealRanges = [], sealOpenAt = undefined) {
    if (!available || !writeWorker || closed || pythonMissing) return { ok: false }
    if (!threadId) return { ok: false }
    const params = { thread_id: threadId }
    if (scopeKey) params.scope_key = scopeKey
    if (Array.isArray(sealRanges) && sealRanges.length > 0) params.seal_ranges = sealRanges
    if (Number.isInteger(sealOpenAt)) params.seal_open_at = sealOpenAt
    return writeWorker.call('seal_taint_exclude_ranges', params, resolveLocalWriteConfig)
  }

  async function deleteSession({
    scopeKey = '',
    threadId,
    isPreV030 = false,
    extraTexts = [],
    extraSecrets = [],
  } = {}) {
    if (!available || !writeWorker || closed || pythonMissing) {
      throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    }
    if (scopeKey && !isValidScopeKey(scopeKey)) throw makeCodeError('invalid_scope_key')
    const params = {
      thread_id: threadId,
      is_pre_v030: Boolean(isPreV030),
      legacy_home: isPreV030 ? homeDir : null,
      backup_db: isPreV030 ? join(nextRootDir(), 'backups', 'pre-v030', 'memories_v2_1.sqlite') : null,
      extra_texts: Array.isArray(extraTexts) ? extraTexts : [],
      extra_secrets: Array.isArray(extraSecrets) ? extraSecrets : [],
    }
    if (scopeKey) params.scope_key = scopeKey
    const res = await writeWorker.call('delete_session', params, resolveLocalWriteConfig)
    invalidateSummaryCache(scopeKey)
    return res
  }

  async function reextractClean(session, { scopeKey = '', excludeSeqRanges = [], cwd = '' } = {}) {
    if (!session) return { outcome: 'skipped-empty' }
    return recordDshSession(session, {
      scopeKey,
      excludeSeqRanges,
      cwd,
      autoConsolidate: false,
    })
  }

  async function migrateV022({
    workspaceMappings = {},
    sessionCwds = {},
    deniedIds = [],
    claimedMap = {},
    lastRollbackAtMs = null,
  } = {}) {
    if (!available || !writeWorker || closed || pythonMissing) {
      return { ok: false, reason: unavailableReason || 'mempipe-unavailable', migrated: 0 }
    }
    return writeWorker.call(
      'migrate_v022',
      {
        legacy_home: homeDir,
        next_root: nextRootDir(),
        workspace_mappings: workspaceMappings,
        session_cwds: sessionCwds,
        denied_ids: deniedIds,
        claimed_map: claimedMap,
        last_rollback_at_ms: lastRollbackAtMs,
        version: 'v2',
      },
      resolveLocalWriteConfig,
    )
  }

  async function listLegacyUnassigned() {
    if (!available || !readWorker || closed || pythonMissing) return { items: [] }
    return readWorker.call(
      'list_legacy_unassigned',
      { next_root: nextRootDir(), version: 'v2' },
      resolveReadConfig,
    )
  }

  async function claimLegacyThreads(threadIds = [], targetScopeKey = '') {
    if (!available || !writeWorker || closed || pythonMissing) {
      throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    }
    if (!isValidScopeKey(targetScopeKey) || targetScopeKey === '_legacy_unassigned') {
      throw makeCodeError('invalid_scope_key')
    }
    const res = await writeWorker.call(
      'claim_legacy_threads',
      {
        next_root: nextRootDir(),
        thread_ids: threadIds,
        target_scope_key: targetScopeKey,
        version: 'v2',
      },
      resolveLocalWriteConfig,
    )
    invalidateSummaryCache(targetScopeKey)
    invalidateSummaryCache('_legacy_unassigned')
    return res
  }

  async function purgeLegacyRoot({ deniedThreadIds = [], forbiddenSecrets = [] } = {}) {
    if (!available || !writeWorker || closed || pythonMissing) {
      throw makeCodeError(unavailableReason || 'mempipe-unavailable')
    }
    return writeWorker.call(
      'purge_legacy_root',
      {
        legacy_home: homeDir,
        backup_db: join(nextRootDir(), 'backups', 'pre-v030', 'memories_v2_1.sqlite'),
        denied_thread_ids: deniedThreadIds,
        forbidden_secrets: forbiddenSecrets,
        version: 'v2',
      },
      resolveLocalWriteConfig,
    )
  }

  async function reconfigure() {
    clearHealthError()
    bumpConfigGeneration()
    summaryCache.mtimeMs = -1
    if (loadSettings().memoryBoardEnabled === false) {
      cancelPendingCaptures()
    } else {
      void clearFailedJobBackoffs()
    }
    if (!available || !readWorker || pythonMissing) return null
    try {
      cachedStatusStats = await readWorker.call('status', {}, resolveReadConfig)
      return cachedStatusStats
    } catch {
      return null
    }
  }

  function getStatsSync(scopeKey = '') {
    const raw = readSummaryRawSync(scopeKey)
    const parsed = parseSummaryMarkdown(raw)
    const { count, latestMs } = countRolloutFiles(scopeKey)
    let summaryMtimeMs = 0
    try {
      const sp = summaryPath(scopeKey)
      if (existsSync(sp)) summaryMtimeMs = statSync(sp).mtimeMs
    } catch {
      /* ignore */
    }
    const hasRealContent = parsed.effectiveChars > 0 || count > 0
    const newest = parsed.effectiveChars > 0 ? Math.max(latestMs, summaryMtimeMs) : latestMs
    const effectiveAvailable = available && !pythonMissing
    const stObj = scopeKey ? scopeStatusStats.get(scopeKey) || null : cachedStatusStats
    const jobs = stObj && Array.isArray(stObj.jobs) ? stObj.jobs : []
    const failedJobCount = jobs.filter((j) => j && j.status === 'error').length
    return {
      available: effectiveAvailable,
      reason: effectiveAvailable ? null : unavailableReason || 'mempipe-unavailable',
      missingFiles: effectiveAvailable ? undefined : missingFiles,
      homeDir: scopeKey ? scopeHomeDir(scopeKey) : homeDir,
      scopeKey: scopeKey || null,
      rolloutCount: count,
      summaryChars: parsed.effectiveChars,
      stage1Rows: stObj ? stObj.stage1_rows : count,
      lastUpdatedAt: hasRealContent && newest > 0 ? new Date(newest).toISOString() : null,
      consolidating: consolidatingByScope.has(scopeKey || ''),
      itemCount: parsed.itemCount,
      hasRealContent,
      lastErrorCode: lastHealthError ? lastHealthError.code : null,
      lastErrorAt: lastHealthError ? lastHealthError.at : null,
      failedJobCount,
    }
  }

  function asProvider() {
    return {
      getStatus: () => {
        const s = loadSettings()
        const effectiveAvailable = available && !pythonMissing
        return {
          available: effectiveAvailable,
          reason: effectiveAvailable ? undefined : unavailableReason || 'mempipe-unavailable',
          useMemories: s.memoryBoardEnabled !== false,
          updateMemories: s.memoryBoardEnabled !== false,
        }
      },
      getSnapshot: async (opts = {}) => {
        const scopeKey = opts && typeof opts.scopeKey === 'string' && isValidScopeKey(opts.scopeKey) ? opts.scopeKey : ''
        if (!scopeKey && cachedStatusStats === null && available && readWorker && !pythonMissing) {
          refreshStatusStatsNonBlocking()
        } else if (scopeKey && !scopeStatusStats.has(scopeKey) && available && readWorker && !pythonMissing) {
          void readWorker
            .call('status', { scope_key: scopeKey }, resolveReadConfig)
            .then((st) => {
              if (st && typeof st === 'object') scopeStatusStats.set(scopeKey, st)
            })
            .catch(() => {})
        }
        const s = loadSettings()
        const raw = readSummaryRawSync(scopeKey)
        const parsed = parseSummaryMarkdown(raw)
        const stats = getStatsSync(scopeKey)
        const rev = stats.hasRealContent && stats.lastUpdatedAt ? Math.floor(Date.parse(stats.lastUpdatedAt) / 1000) : 0
        const errorCode = stats.lastErrorCode || null
        const healthStatus = errorCode
          ? 'error'
          : !stats.hasRealContent && stats.failedJobCount > 0
            ? 'warning'
            : 'ok'
        const health = {
          status: healthStatus,
          errorCode,
          failedJobs: stats.failedJobCount,
        }
        let summaryText = parsed.summaryText
        if (parsed.isEmpty) {
          if (health.status === 'error' || health.status === 'warning') {
            summaryText = isQuotaErrorCode(health.errorCode)
              ? '当前选用的整理模型额度不足，请在设置里换一个可用模型'
              : health.errorCode === 'AUTH'
                ? '当前选用的整理模型授权未通过，请在设置里检查或换一个模型'
                : health.errorCode === 'INVALID_REQUEST'
                  ? '当前选用的整理模型暂不兼容，请在设置里换一个模型'
                  : '近期记忆整理未能完成，请检查设置里选用的模型是否可用'
          } else if (stats.rolloutCount > 0) {
            summaryText = '已沉淀 ' + stats.rolloutCount + ' 份对话笔记，等待汇总为长期记忆'
          } else {
            summaryText = '还没有沉淀下长期记忆，正常聊几轮后会自动整理到这里'
          }
        }
        return {
          revision: Math.max(1, rev),
          enabled: s.memoryBoardEnabled !== false,
          useMemories: s.memoryBoardEnabled !== false,
          updateMemories: s.memoryBoardEnabled !== false,
          source: 'external',
          label: 'REVERIE 记忆板',
          summaryText,
          sections: parsed.sections,
          stats: {
            total: parsed.itemCount,
            rollouts: stats.rolloutCount,
            lastConsolidatedAt: stats.hasRealContent && stats.lastUpdatedAt ? stats.lastUpdatedAt : undefined,
          },
          health,
        }
      },
    }
  }

  async function listAvailableDshModels() {
    const llm = typeof getLlm === 'function' ? getLlm() : null
    if (!llm || typeof llm.listProviders !== 'function') return []
    const providers = llm.listProviders() || []
    const out = []
    for (const p of providers) {
      const pName = p && (p.provider || p.id || p.name)
      if (!pName || typeof llm.listModels !== 'function') continue
      try {
        const models = await llm.listModels(pName)
        if (!Array.isArray(models)) continue
        for (const m of models) {
          if (!m || !m.id) continue
          out.push({
            provider: pName,
            providerName: p.name || pName,
            id: m.id,
            name: m.name || m.id,
            value: pName + '::' + m.id,
          })
        }
      } catch {
        /* skip failing provider catalog */
      }
    }
    return out
  }

  function getLingeringChildren() {
    const out = []
    for (const [workerRole, worker] of [
      ['write', writeWorker],
      ['read', readWorker],
    ]) {
      if (!worker || !worker.lingeringChildren) continue
      for (const entry of worker.lingeringChildren.values()) {
        out.push({
          role: workerRole,
          pid: entry.pid,
          child: entry.child,
          exitedPromise: entry.exitedPromise,
        })
      }
    }
    return out
  }

  async function close() {
    closed = true
    cancelPendingCaptures()
    const [writeOutcome, readOutcome] = await Promise.allSettled([
      writeWorker ? writeWorker.close() : Promise.resolve(null),
      readWorker ? readWorker.close() : Promise.resolve(null),
    ])
    await bridge.close()

    const writeRes = writeOutcome.status === 'fulfilled' ? writeOutcome.value : null
    const readRes = readOutcome.status === 'fulfilled' ? readOutcome.value : null
    const lingering = [
      ...(writeRes && Array.isArray(writeRes.lingeringChildren) ? writeRes.lingeringChildren : []),
      ...(readRes && Array.isArray(readRes.lingeringChildren) ? readRes.lingeringChildren : []),
    ]
    if (lingering.length > 0) {
      return {
        ok: false,
        exited: false,
        timedOut: true,
        reason: 'cleanup_timeout',
        lingeringPids: lingering.map((entry) => entry.pid).filter((p) => p !== null),
        lingeringCount: lingering.length,
      }
    }
    return {
      ok: true,
      exited: true,
      timedOut: false,
      lingeringPids: [],
      lingeringCount: 0,
    }
  }

  return {
    get available() {
      return available && !pythonMissing
    },
    get unavailableReason() {
      return pythonMissing ? 'python-missing' : unavailableReason
    },
    mempipeDir,
    homeDir,
    nextRootDir,
    scopeHomeDir,
    readSessionEvents,
    injectBlockSync,
    recordDshSession,
    scheduleSessionCapture,
    consolidateNow,
    list,
    read,
    search,
    searchRanked,
    readEvidence,
    rebuildIndex,
    readColdEvidenceFromPersistence,
    flushUsage,
    getL2Meta,
    getL2Bundle,
    queryAffectedL2Epochs,
    extractDeleteFingerprint,
    findL2TaintedSessions,
    markTaintReextract,
    sealExcludeRanges,
    deleteSession,
    reextractClean,
    migrateV022,
    listLegacyUnassigned,
    claimLegacyThreads,
    purgeLegacyRoot,
    reconfigure,
    resolveEngineConfig,
    bumpConfigGeneration,
    saveCustomApiKey,
    clearCustomApiKey,
    captureKeySnapshot,
    hasCustomApiKey,
    getStatsSync,
    listAvailableDshModels,
    asProvider,
    getLingeringChildren,
    close,
    writeRawPayload: async (payload) => {
      if (!available || !writeWorker || closed) throw makeCodeError(unavailableReason || 'mempipe-unavailable')
      if (pythonMissing) throw makeCodeError('python-missing')
      const settings = loadSettings()
      if (settings.memoryBoardEnabled === false) throw makeCodeError('memory-board-disabled')
      return writeWorker.call('record_payload', { payload }, async () => {
        const fresh = loadSettings()
        if (fresh.memoryBoardEnabled === false) return { available: false, reason: 'memory-board-disabled' }
        return resolveEngineConfig(fresh)
      })
    },
    triggerConsolidate: (opts) => triggerConsolidateInBackground(opts),
  }
}
