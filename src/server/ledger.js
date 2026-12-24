/**
 * Service side of dsh-immersive-companion.
 *
 * The panel is a ledger of the user's long-lived state with the agent: bond
 * values, unlocked achievements, match records, exam progress. It is not a
 * second transcript — one-off visuals belong to `render_ui`.
 *
 * Scopes:
 *   - session:<id>      isolated per conversation (safe default for new installs)
 *   - project:<wsId>    shared across conversations inside one DSH workspace
 *   - global:default    single global ledger across DSH_HOME (read-only by default;
 *                       requires explicit user write grant + main-session verification)
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { openLedger, isSharedLedger, LedgerError } from '../ledger/store.js'
import {
  loadSettings,
  saveSettings,
  sanitizeSettingsForPublic,
  validateCustomEndpointUrl,
  ALLOWED_SCOPES,
} from './settings.js'
import { createMemoryBoardBridge } from './memory-provider.js'
import { createMempipeRuntime } from './mempipe-runtime.js'

export const LEDGER_NAME = 'immersive-companion'

const STATE_ROUTE = '/plugins/immersive-companion/state'
const BUILD_ROUTE = '/plugins/immersive-companion/build'
const INTENT_ROUTE = '/plugins/immersive-companion/intent'
const BINDING_ROUTE = '/plugins/immersive-companion/binding'
const SETTINGS_ROUTE = '/plugins/immersive-companion/settings'
const LEDGER_ROUTE = '/plugins/immersive-companion/ledger'
const GLOBAL_META_ROUTE = '/plugins/immersive-companion/global-meta'
const IMPORT_ROUTE = '/plugins/immersive-companion/import'
const CLEAR_ROUTE = '/plugins/immersive-companion/clear'
const SETTLE_ROUTE = '/plugins/immersive-companion/settle'
const MEMORY_CONSOLIDATE_ROUTE = '/plugins/immersive-companion/memory/consolidate'
const FONT_SERIF_ROUTE = '/plugins/immersive-companion/assets/daybreak-serif.woff2'

const TOOL_STATE = 'immersive_state'
const TOOL_READ = 'immersive_read'
const TOOL_INBOX = 'immersive_inbox'
const TOOL_ACK = 'immersive_ack'
const TOOL_MEMORY_LIST = 'memory_list'
const TOOL_MEMORY_READ = 'memory_read'
const TOOL_MEMORY_SEARCH = 'memory_search'

// Sit just after DSH's DEPLOYMENT_PERSONA_SUFFIX (10200) so behavioral rules are not buried in the middle.
const PROMPT_ORDER = 10250
// Independent memory summary section right after panel instructions.
const MEMORY_PROMPT_ORDER = 10280
// Sit right after WEB_SURFACE (210) inside <system-reminder> dynamic runtime context.
const CONTEXT_ORDER = 250
const MAX_PINS_PER_SESSION = 32

function storageDir() {
  const home =
    process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'storages', 'immersive-companion')
}

const ledgerPath = () => join(storageDir(), 'ledger.db')
const settingsPath = () => join(storageDir(), 'settings.json')
const memoryHomePath = () => join(storageDir(), 'memory')
const memoryKeyPath = () => join(storageDir(), '.memory-key')

function safeErrorCode(error, fallback = 'internal') {
  const raw = error && typeof error === 'object' ? error.code : null
  if (typeof raw === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw)) return raw
  return fallback
}

function noteLine(text) {
  try {
    const dir = storageDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(dir, 0o700)
    } catch {
      /* ignore chmod error */
    }
    const logPath = join(dir, 'plugin.log')
    appendFileSync(
      logPath,
      new Date().toISOString() + ' ' + String(text) + ' pid=' + process.pid + '\n',
      { encoding: 'utf8', mode: 0o600 },
    )
    try {
      chmodSync(logPath, 0o600)
    } catch {
      /* ignore chmod error */
    }
  } catch {
    /* Diagnostics must never break activation. */
  }
}

/** Recursively omit undefined object keys and normalize non-finite numbers for strict lossless-JSON tool outputs. */
function stripUndefinedDeep(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : stripUndefinedDeep(item)))
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue
    out[k] = stripUndefinedDeep(v)
  }
  return out
}

/** Map a LedgerError (or runtime error) to a sanitized tool/HTTP result without leaking raw bodies/secrets. */
function failure(error) {
  if (error instanceof LedgerError) {
    return stripUndefinedDeep(Object.assign({ ok: false, error: error.code }, error.detail))
  }
  const code = safeErrorCode(error, 'internal')
  const reqId = error && typeof error === 'object' && typeof error.reqId === 'string' ? error.reqId : null
  return reqId ? { ok: false, error: code, requestId: reqId } : { ok: false, error: code }
}

function buildSettingsAuditDetail(next, cleanPatch, { hasKeyInput, wantsClearKey }) {
  const changedFields = Object.keys(cleanPatch).filter(
    (k) => k !== 'memoryCustomApiKey' && k !== 'clearCustomApiKey',
  )
  if (hasKeyInput && !changedFields.includes('memoryCustomApiKey')) changedFields.push('memoryCustomApiKey')
  if (wantsClearKey && !changedFields.includes('clearCustomApiKey')) changedFields.push('clearCustomApiKey')
  changedFields.sort()
  return {
    changedFields,
    defaultScope: next.defaultScope,
    memoryBoardEnabled: Boolean(next.memoryBoardEnabled),
    memoryToolsEnabled: Boolean(next.memoryToolsEnabled),
    memoryModelMode: next.memoryModelMode,
    memoryBoardSource: next.memoryBoardSource,
    proactiveAssist: Boolean(next.proactiveAssist),
    autoSyncNativeTasks: next.autoSyncNativeTasks !== false,
    uiDensity: next.uiDensity,
    devDiagnostics: Boolean(next.devDiagnostics),
    lockGlobalUnderscoreKeys: Boolean(next.lockGlobalUnderscoreKeys),
    globalPresetWhitelistEnabled: Boolean(next.globalPresetWhitelistEnabled),
    memoryBudgetTokens: next.memoryBudgetTokens,
    customEndpointConfigured: Boolean(next.memoryCustomBaseUrl),
    customApiKeyUpdated: Boolean(hasKeyInput && !wantsClearKey),
    customApiKeyCleared: Boolean(wantsClearKey),
  }
}

function buildProactiveUiRule(uiDensity) {
  if (uiDensity === 'rich') {
    return 'Proactive UI rule: 当前为「丰富呈现」模式，积极调用 render_ui。凡涉及结构化清单、对比、表格、图表、计算推演、步骤流程、选项推荐或可交互工具，优先用 render_ui 渲染卡片或网格并附带简洁的 @ToAssistant 快捷按钮；正文留 1–2 句精炼说明，不重复卡片内容；仅 1–2 句简单闲聊、纯代码编辑或终端日志跳过。'
  }
  if (uiDensity === 'minimal') {
    return 'Proactive UI rule: 当前为「精简克制」模式，以清爽 Markdown 为主。仅在用户明确要求交互卡片、图表或可视化，或确实需要交互控件、计算器、图表与复杂多维对比时调用 render_ui（按需附 @ToAssistant 按钮）；普通问答、扁平列表、叙事说明、代码与日志直接用文字回复。'
  }
  return 'Proactive UI rule: 当前为「均衡」模式，按清晰度决定是否调用 render_ui。遇到对比、表格、图表、计算器、交互选择、仪表盘、步骤流程或架构图等确实能显著提升可读性或可操作性的内容时调用 render_ui（按需附 @ToAssistant 快捷按钮），正文只留 1–2 句总结且不重复卡片内容；日常简短问答、普通扁平列表、叙事说明、代码修改与终端日志保持清爽 Markdown。'
}

function buildLiveUiContextHint(uiDensity) {
  if (uiDensity === 'rich') {
    return '默认 UI 优先（render_ui · 丰富）：含清单、对比、表格、图表、计算、步骤或选项时优先调用 render_ui 渲染交互卡片（可附 @ToAssistant 按钮），正文留 1–2 句总结；仅简短闲聊、纯代码或日志跳过。'
  }
  if (uiDensity === 'minimal') {
    return '默认 UI 优先（render_ui · 精简）：默认使用清爽 Markdown；仅在明确需要交互工具、图表、计算器或复杂多维对比时调用 render_ui，普通列表与问答直接用文字回复。'
  }
  return '默认 UI 优先（render_ui · 均衡）：对比、表格、图表、计算、选择与流程用 render_ui 卡片呈现（按需附 @ToAssistant 按钮），正文仅留 1–2 句总结；简短问答、普通扁平列表、叙事、代码与日志保持清爽 Markdown。'
}

function errorStatus(error) {
  if (!(error instanceof LedgerError)) {
    if (error && error.code === 'invalid_key_target') return 400
    return 500
  }
  switch (error.code) {
    case 'binding-changed':
    case 'revision-conflict':
    case 'already-settled':
    case 'key-exists':
    case 'opId-conflict':
      return 409
    case 'scope-read-only':
    case 'subagent-forbidden':
    case 'preset-not-allowed':
    case 'underscore-locked':
      return 403
    case 'not-found':
      return 404
    case 'no-session':
    case 'no-workspace':
    case 'invalid-value':
    case 'unknown-key':
    case 'type-mismatch':
    case 'revision-required':
      return 400
    default:
      return 500
  }
}

export function scopeOf(ledgerId) {
  if (ledgerId === 'global:default') return 'global'
  if (typeof ledgerId === 'string' && ledgerId.startsWith('project:')) return 'project'
  if (typeof ledgerId === 'string' && ledgerId.startsWith('session:')) return 'session'
  return 'custom'
}

function summarizeLedgerForPrompt(assets, revision) {
  const all = assets && typeof assets === 'object' ? assets : {}
  const keys = Object.keys(all).filter((k) => k.charAt(0) !== '_')
  if (keys.length === 0) {
    return 'Current panel (rev ' + revision + '): empty.'
  }
  const shown = keys.slice(0, 10)
  const parts = shown.map((key) => {
    const a = all[key]
    if (!a) return key
    switch (a.type) {
      case 'progress': {
        const cur = a.value && Number.isFinite(a.value.current) ? a.value.current : 0
        const tot = a.value && Number.isFinite(a.value.total) ? a.value.total : 0
        const doneSuffix = tot > 0 && cur >= tot ? ' [已完成]' : ''
        return key + ' (progress ' + cur + '/' + tot + doneSuffix + ')'
      }
      case 'number':
        return key + ' (number ' + a.value + (a.max !== undefined ? '/' + a.max : '') + ')'
      case 'set':
        return key + ' (set: ' + (Array.isArray(a.value) ? a.value.length : 0) + ' items)'
      case 'text': {
        const s = String(a.value || '').replace(/\s+/g, ' ').trim()
        const clipped = s.length > 28 ? s.slice(0, 28) + '...' : s
        return key + ' (text: "' + clipped + '")'
      }
      case 'record': {
        const summary = a.value && typeof a.value === 'object'
          ? Object.entries(a.value).slice(0, 4).map(([k, v]) => k + '=' + v).join(', ')
          : ''
        return key + ' (record: ' + summary + ')'
      }
      case 'series':
        return key + ' (series: ' + (Array.isArray(a.value) ? a.value.length : 0) + ' pts)'
      case 'deadline':
        return key + ' (deadline: ' + a.value + ')'
      default:
        return key + ' (' + a.type + ')'
    }
  })
  const extra = keys.length > shown.length ? ' (+' + (keys.length - shown.length) + ' more)' : ''
  return 'Current panel (rev ' + revision + ', ' + keys.length + ' items): ' + parts.join('; ') + extra + '.'
}

/* ------------------------------------------------------------------ output */

const stateOutput = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      error: { type: 'string' },
      ledgerId: { type: 'string' },
      scope: { type: 'string' },
      bindingVersion: { type: 'integer' },
      revision: { type: 'integer' },
      changed: { type: 'array', items: { type: 'string' } },
      replayed: { type: 'boolean' },
      assets: { type: 'object' },
      delta: { type: 'object' },
      syncedLedgers: { type: 'array', items: { type: 'object' } },
    },
    required: ['ok'],
  },
  render(args, value) {
    if (value.ok === false) {
      return [
        {
          type: 'text',
          text:
            'ledger refused the write: ' +
            value.error +
            (value.hint ? ' (' + value.hint + ')' : value.reason ? ' (' + value.reason + ')' : ''),
        },
      ]
    }
    const lines = Object.entries(value.assets || {}).map(([key, asset]) => {
      return '- ' + key + ' (' + asset.type + ') ' + asset.label + ' = ' + JSON.stringify(asset.value)
    })
    const syncedHeader =
      Array.isArray(value.syncedLedgers) && value.syncedLedgers.length > 1
        ? '[synced: ' + value.syncedLedgers.map((s) => s.scope + '@' + s.revision).join(', ') + '] '
        : value.ledgerId
          ? '[' + value.ledgerId + '] '
          : ''
    return [
      {
        type: 'text',
        text:
          syncedHeader +
          'revision ' +
          value.revision +
          (value.replayed ? ' (replayed, nothing written)' : '') +
          '\n' +
          lines.join('\n'),
      },
    ]
  },
}

const readOutput = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      error: { type: 'string' },
      ledgerId: { type: 'string' },
      scope: { type: 'string' },
      bindingVersion: { type: 'integer' },
      canWrite: { type: 'boolean' },
      readOnlyReason: { type: 'string' },
      revision: { type: 'integer' },
      assets: { type: 'object' },
      events: { type: 'array', items: { type: 'object' } },
      projectSnapshot: { type: 'object' },
    },
    required: ['ok'],
  },
  render(args, value) {
    if (value.ok === false) return [{ type: 'text', text: 'read failed: ' + value.error }]
    const assets = Object.entries(value.assets || {}).map(
      ([key, asset]) => '- ' + key + ' ' + asset.label + ' = ' + JSON.stringify(asset.value),
    )
    const events = (value.events || []).map(
      (event) =>
        '- [' +
        event.at +
        '] ' +
        event.op +
        ' ' +
        event.key +
        ': ' +
        JSON.stringify(event.before) +
        ' -> ' +
        JSON.stringify(event.after) +
        (event.note ? ' // ' + event.note : ''),
    )
    const header =
      (value.ledgerId ? '[' + value.ledgerId + (value.canWrite === false ? ' · read-only' : '') + '] ' : '') +
      'revision ' +
      value.revision
    return [
      {
        type: 'text',
        text: header + '\n' + assets.join('\n') + (events.length > 0 ? '\n\nhistory:\n' + events.join('\n') : ''),
      },
    ]
  },
}

const inboxOutput = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      error: { type: 'string' },
      count: { type: 'integer' },
      items: { type: 'array', items: { type: 'object' } },
    },
    required: ['ok'],
  },
  render(args, value) {
    if (value.ok === false) return [{ type: 'text', text: 'inbox failed: ' + value.error }]
    if (value.count === 0) return [{ type: 'text', text: 'No pending panel actions for this session.' }]
    const lines = value.items.map(
      (item) =>
        '- seq ' +
        item.seq +
        ' @ ' +
        item.at +
        (item.ledgerId ? ' [' + item.ledgerId + ']' : '') +
        ' · ' +
        JSON.stringify(item.payload && item.payload.type) +
        ' ' +
        JSON.stringify(item.payload && item.payload.params),
    )
    return [{ type: 'text', text: value.count + ' pending action(s):\n' + lines.join('\n') }]
  },
}

/* ------------------------------------------------------------------- route */

function send(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 256 * 1024) throw new LedgerError('invalid-value', { reason: 'payload-too-large' })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readJson(req) {
  const raw = await readBody(req)
  if (!raw || raw.trim().length === 0) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new LedgerError('invalid-value', { reason: 'invalid-json' })
  }
}

function sameOrigin(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return true
  const host = req.headers.host
  if (typeof host !== 'string') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------- apply */

export function registerLedger(ctx) {
  noteLine('activated')

  let ledger = null
  try {
    mkdirSync(storageDir(), { recursive: true, mode: 0o700 })
    try {
      chmodSync(storageDir(), 0o700)
    } catch {
      /* ignore */
    }
    ledger = openLedger(ledgerPath())
    noteLine('ledger open')
  } catch (error) {
    noteLine('FAILED ledger: ' + safeErrorCode(error, 'ledger_open_error'))
  }

  const memoryBridge = createMemoryBoardBridge({
    ledger,
    loadSettings: () => loadSettings(settingsPath()),
    noteLine,
  })

  let workspaceRegistry = null
  let sessionStore = null
  let agentPresets = null
  let llmService = null
  let toolsSub = null
  let memoryToolDisposers = []

  const mempipe = createMempipeRuntime({
    homeDir: memoryHomePath(),
    keyFilePath: memoryKeyPath(),
    loadSettings: () => loadSettings(settingsPath()),
    getLlm: () => llmService,
    noteLine,
  })
  if (mempipe.available) {
    memoryBridge.attachProvider(mempipe.asProvider(), 'mempipe')
  }
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(
        () => async () => {
          try {
            const closeRes = await mempipe.close()
            if (closeRes && closeRes.timedOut) {
              noteLine(
                'mempipe close cleanup_timeout lingeringCount=' +
                  closeRes.lingeringCount +
                  ' pids=' +
                  (Array.isArray(closeRes.lingeringPids) ? closeRes.lingeringPids.join(',') : ''),
              )
            }
          } finally {
            if (ledger !== null) {
              try {
                ledger.close()
              } catch {
                /* ignore */
              }
              ledger = null
            }
          }
        },
        'immersive-companion: runtime cleanup',
      )
    } catch {
      /* cleanup optional */
    }
  }

  // Per-turn binding snapshots (retained for cleanup/diagnostics; top-pill switching is pure view switching).
  const turnPins = new Map()
  const sessionTurnOrder = new Map()
  const activeTurnSeq = new Map()
  // Per-session live tracker for DSH native team/task & goal/change events.
  const liveNativeState = new Map()

  function clipGoalText(raw, maxLen = 140) {
    const cleaned = String(raw || '').replace(/\s+/g, ' ').trim()
    if (!cleaned) return ''
    if (cleaned.length <= maxLen) return cleaned
    const slice = cleaned.slice(0, maxLen)
    const boundary = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('；'), slice.lastIndexOf(';'), slice.lastIndexOf(' '))
    if (boundary >= Math.floor(maxLen * 0.6)) return slice.slice(0, boundary).trim() + '…'
    return slice.trim() + '…'
  }

  function applyTeamTaskEventToState(state, event) {
    const data = (event && event.data) || event || {}
    const task = data.task
    if (!task || typeof task.id !== 'string' || !task.id) return false
    const teamId = typeof data.teamId === 'string' && data.teamId.length > 0 ? data.teamId : null
    if (teamId && state.teamId && teamId !== state.teamId && state.tasks.size > 0) {
      state.tasks.clear()
      state.nextOrder = 0
    }
    if (teamId) state.teamId = teamId
    const status = String(task.status || 'pending').toLowerCase()
    if (status === 'deleted' || status === 'cancelled' || status === 'canceled') {
      return state.tasks.delete(task.id)
    }
    const existing = state.tasks.get(task.id)
    const subject = String(task.subject || task.title || (existing && existing.subject) || task.id).replace(/\s+/g, ' ').trim().slice(0, 120)
    const order = existing ? existing.order : state.nextOrder++
    state.tasks.set(task.id, {
      id: task.id,
      order,
      subject,
      status,
      updatedAt: Date.now(),
    })
    return true
  }

  function applyGoalEventToState(state, event) {
    const data = (event && event.data) || event || {}
    const op = String(data.operation || '').toLowerCase()
    const goal = data.goal
    if (op === 'cancel' || op === 'abort' || op === 'deleted') {
      state.goal = null
      return true
    }
    if (!goal || typeof goal !== 'object') return false
    const objective = clipGoalText(goal.objective || (state.goal && state.goal.objective) || '')
    if (!objective) return false
    if (op === 'complete' || op === 'completed') {
      state.goal = {
        id: goal.id || (state.goal && state.goal.id) || 'goal',
        objective,
        completed: true,
        updatedAt: Date.now(),
      }
      return true
    }
    if (op === 'create' || op === 'update' || op === 'resume' || op === 'activate' || !op) {
      state.goal = {
        id: goal.id || (state.goal && state.goal.id) || 'goal',
        objective,
        completed: false,
        updatedAt: Date.now(),
      }
      return true
    }
    return false
  }

  function getOrHydrateNativeState(session) {
    const sid = session.id
    if (liveNativeState.has(sid)) return liveNativeState.get(sid)
    const state = { teamId: null, tasks: new Map(), nextOrder: 0, goal: null }
    if (Array.isArray(session.log)) {
      for (const ev of session.log) {
        if (!ev || typeof ev !== 'object') continue
        if (ev.type === 'team/task') applyTeamTaskEventToState(state, ev)
        else if (ev.type === 'goal/change') applyGoalEventToState(state, ev)
      }
    }
    liveNativeState.set(sid, state)
    return state
  }

  function summarizeLiveTasks(state) {
    if (!state || !state.tasks || state.tasks.size === 0) return null
    const ordered = Array.from(state.tasks.values()).sort((a, b) => a.order - b.order)
    const total = ordered.length
    const done = ordered.filter((t) => t.status === 'completed').length
    const inProgress = ordered.filter((t) => t.status === 'in_progress').length
    return { total, done, inProgress, ordered }
  }

  function syncNativeTasksToLedgers(session, event) {
    if (!ledger || !session || typeof session.id !== 'string' || !event) return
    if (event.type !== 'team/task' && event.type !== 'goal/change') return
    const settings = loadSettings(settingsPath())
    if (settings.autoSyncNativeTasks === false) return
    const actor = inspectActor(session.id, { session })
    if (actor.role === 'subagent') return

    const state = getOrHydrateNativeState(session)
    let ops = []
    let opTag = ''
    if (event.type === 'team/task') {
      if (!applyTeamTaskEventToState(state, event)) return
      const summary = summarizeLiveTasks(state)
      if (!summary) {
        ops = [
          { op: 'remove', key: 'dsh_live_progress' },
          { op: 'remove', key: 'dsh_live_tasks' },
        ]
      } else {
        const items = summary.ordered.map((t) => {
          const prefix = t.status === 'completed' ? '[x] ' : t.status === 'in_progress' ? '[~] ' : '[ ] '
          return prefix + t.subject
        })
        ops = [
          {
            op: 'set',
            key: 'dsh_live_progress',
            type: 'progress',
            label: '当前任务进度',
            value: { current: summary.done, total: summary.total, correct: 0 },
          },
          {
            op: 'set',
            key: 'dsh_live_tasks',
            type: 'set',
            label: '实时任务清单',
            value: items,
          },
        ]
      }
      const evTask = (event.data && event.data.task) || {}
      opTag =
        'native-task-' +
        (event.seq !== undefined ? event.seq : Date.now()) +
        '-' +
        String(evTask.id || 't') +
        '-r' +
        String(evTask.revision ?? 0)
    } else {
      if (!applyGoalEventToState(state, event)) return
      if (!state.goal) {
        ops = [{ op: 'remove', key: 'dsh_live_goal' }]
      } else {
        const textVal = state.goal.completed ? '已完成：' + state.goal.objective : state.goal.objective
        ops = [
          {
            op: 'set',
            key: 'dsh_live_goal',
            type: 'text',
            label: '当前目标',
            value: textVal,
          },
        ]
      }
      const evGoal = (event.data && event.data.goal) || {}
      opTag =
        'native-goal-' +
        (event.seq !== undefined ? event.seq : Date.now()) +
        '-' +
        String(evGoal.id || 'g') +
        '-r' +
        String(evGoal.revision ?? 0)
    }

    if (ops.length === 0) return
    const targets = ['session:' + session.id]
    const ws = resolveWorkspaceSync(session.id, session.header)
    if (ws.available && ws.id) {
      const wsMeta = workspaceMetaForLedger('project:' + ws.id)
      if (!(workspaceRegistry && wsMeta && wsMeta.exists === false)) {
        targets.push('project:' + ws.id)
      }
    }

    for (const targetLedgerId of targets) {
      const opId = targetLedgerId.startsWith('project:') ? opTag + '::project' : opTag
      try {
        ledger.applyBatch({
          sessionId: session.id,
          targetLedgerId,
          allowOverwrite: true,
          skipExistingUnderscore: true,
          actorRole: actor.role,
          actorPreset: actor.agentPreset,
          opId,
          ops,
          note: event.type === 'team/task' ? 'auto-sync DSH team/task' : 'auto-sync DSH goal',
        })
      } catch (error) {
        if (!(error instanceof LedgerError && (error.code === 'opId-conflict' || error.code === 'binding-changed'))) {
          noteLine('native-sync failed (' + targetLedgerId + '): ' + safeErrorCode(error, 'sync_error'))
        }
      }
    }
  }

  function readSessionHeader(sessionId, exec) {
    if (exec && exec.agent && exec.agent.session && exec.agent.session.header) {
      return exec.agent.session.header
    }
    if (sessionStore && typeof sessionStore.get === 'function') {
      try {
        const s = sessionStore.get(sessionId)
        if (s && s.header) return s.header
      } catch {
        /* ignore */
      }
    }
    return null
  }

  function inspectActor(sessionId, exec) {
    const header = readSessionHeader(sessionId, exec)
    if (!header || typeof header !== 'object') {
      return { role: 'unknown', agentPreset: null, identityVerified: false, header: null }
    }
    // Check origin/delegationDepth only; NEVER treat parentSession alone as subagent (normal forks set parentSession).
    const isSubagent =
      header.origin === 'subagent' ||
      (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)
    return {
      role: isSubagent ? 'subagent' : 'main',
      agentPreset: typeof header.agentPreset === 'string' && header.agentPreset.length > 0 ? header.agentPreset : null,
      identityVerified: true,
      header,
    }
  }

  function resolveWorkspaceSync(sessionId, header) {
    if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') {
      return { available: false, id: null, title: null, reason: 'workspace-registry-unavailable' }
    }
    try {
      const list = workspaceRegistry.list() || []
      for (const ws of list) {
        if (ws && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) {
          return { available: true, id: ws.id, title: ws.title || ws.name || ws.id, reason: null }
        }
      }
      const cwd = header && typeof header.cwd === 'string' ? header.cwd : null
      if (cwd) {
        for (const ws of list) {
          if (ws && ws.path === cwd) {
            return { available: true, id: ws.id, title: ws.title || ws.name || ws.id, reason: null }
          }
        }
      }
    } catch {
      /* ignore registry errors */
    }
    return { available: false, id: null, title: null, reason: 'no-workspace' }
  }

  async function resolveWorkspaceForSession(sessionId, header) {
    const sync = resolveWorkspaceSync(sessionId, header)
    if (sync.available) return sync
    const cwd = header && typeof header.cwd === 'string' ? header.cwd : null
    if (workspaceRegistry && cwd && typeof workspaceRegistry.resolveByPath === 'function') {
      try {
        const ws = await workspaceRegistry.resolveByPath(cwd)
        if (ws && ws.id) {
          return { available: true, id: ws.id, title: ws.title || ws.name || ws.id, reason: null }
        }
      } catch {
        /* non-existent dir or unowned */
      }
    }
    return sync
  }

  function workspaceMetaForLedger(ledgerId) {
    if (typeof ledgerId !== 'string' || !ledgerId.startsWith('project:')) return null
    const wsId = ledgerId.slice('project:'.length)
    if (workspaceRegistry && typeof workspaceRegistry.get === 'function') {
      const ws = workspaceRegistry.get(wsId)
      if (ws) return { id: wsId, exists: true, title: ws.title || ws.name || wsId }
      return { id: wsId, exists: false, title: wsId.slice(0, 8) }
    }
    return { id: wsId, exists: null, title: wsId.slice(0, 8) }
  }

  function computeDefaultLedgerSync(sessionId, header, settings) {
    const memoryStatus = memoryBridge.getStatus(settings)
    if (settings.defaultScope === 'global' && memoryStatus.enabled) return 'global:default'
    if (settings.defaultScope === 'project') {
      const ws = resolveWorkspaceSync(sessionId, header)
      if (ws.available && ws.id) return 'project:' + ws.id
    }
    return 'session:' + sessionId
  }

  async function computeDefaultLedgerId(sessionId, header, settings) {
    const memoryStatus = await memoryBridge.getStatusAsync(settings)
    if (settings.defaultScope === 'global' && memoryStatus.enabled) return 'global:default'
    if (settings.defaultScope === 'project') {
      const ws = await resolveWorkspaceForSession(sessionId, header)
      if (ws.available && ws.id) return 'project:' + ws.id
    }
    return 'session:' + sessionId
  }

  async function resolveEffectiveBindingReadOnly(sessionId, header, settings) {
    const existing = ledger.getBinding(sessionId)
    if (existing.persisted) return existing
    const defaultLedgerId = await computeDefaultLedgerId(sessionId, header, settings)
    return {
      sessionId,
      ledgerId: defaultLedgerId,
      bindingVersion: 0,
      bindingSource: 'default-preview',
      globalWriteGranted: false,
      persisted: false,
      updatedAt: null,
    }
  }

  function formatLedgerLabel(ledgerId, binding, memoryStatus) {
    const scope = scopeOf(ledgerId)
    if (scope === 'session') return '仅本对话'
    if (scope === 'project') {
      const meta = workspaceMetaForLedger(ledgerId)
      const name = (meta && meta.title) || ledgerId.slice('project:'.length, 'project:'.length + 8)
      return meta && meta.exists === false ? '项目 · ' + name + '（文件夹已移除）' : '项目 · ' + name
    }
    if (scope === 'global') {
      const st = memoryStatus || memoryBridge.getStatus(loadSettings(settingsPath()))
      if (!st.enabled) return 'REVERIE 记忆板 · 已关闭'
      if (st.source === 'external') return 'REVERIE 记忆板'
      return binding && binding.globalWriteGranted ? '全部共用 · 可修改' : '全部共用 · 只读'
    }
    return ledgerId
  }

  function computePermissions(binding, actor, settings, options = {}) {
    const strictIdentity = Boolean(options.strictIdentity)
    const ledgerId = binding.ledgerId
    const scope = scopeOf(ledgerId)

    if (scope === 'global') {
      const st = options.memoryStatus || memoryBridge.getStatus(settings)
      const lockUnderscoreKeys = settings.lockGlobalUnderscoreKeys !== false || st.source === 'external'
      if (!st.enabled) {
        return { canWrite: false, readOnlyReason: 'memory-board-disabled', lockUnderscoreKeys: true }
      }
      if (st.source === 'external') {
        return { canWrite: false, readOnlyReason: 'external-memory-owned', lockUnderscoreKeys: true }
      }
      if (actor.role === 'subagent') {
        return { canWrite: false, readOnlyReason: 'subagent-forbidden', lockUnderscoreKeys }
      }
      if (strictIdentity && !actor.identityVerified) {
        return { canWrite: false, readOnlyReason: 'identity-unverified', lockUnderscoreKeys }
      }
      if (!binding.globalWriteGranted) {
        return { canWrite: false, readOnlyReason: 'global-read-only', lockUnderscoreKeys }
      }
      if (settings.globalPresetWhitelistEnabled) {
        const list = Array.isArray(settings.globalPresetWhitelist) ? settings.globalPresetWhitelist : []
        if (actor.agentPreset && !list.includes(actor.agentPreset)) {
          return { canWrite: false, readOnlyReason: 'preset-not-allowed', lockUnderscoreKeys }
        }
        if (strictIdentity && (!actor.agentPreset || !list.includes(actor.agentPreset))) {
          return { canWrite: false, readOnlyReason: 'preset-not-allowed', lockUnderscoreKeys }
        }
      }
      return { canWrite: true, readOnlyReason: null, lockUnderscoreKeys }
    }

    if (scope === 'project') {
      if (actor.role === 'subagent') {
        return { canWrite: false, readOnlyReason: 'subagent-forbidden', lockUnderscoreKeys: false }
      }
      const wsMeta = workspaceMetaForLedger(ledgerId)
      if (workspaceRegistry && wsMeta && wsMeta.exists === false) {
        return { canWrite: false, readOnlyReason: 'workspace-deleted', lockUnderscoreKeys: false }
      }
      return { canWrite: true, readOnlyReason: null, lockUnderscoreKeys: false }
    }

    return { canWrite: true, readOnlyReason: null, lockUnderscoreKeys: false }
  }

  function recordTurnPin(sessionId, seq, pin) {
    const k = sessionId + ':' + seq
    turnPins.set(k, pin)
    activeTurnSeq.set(sessionId, seq)
    let order = sessionTurnOrder.get(sessionId)
    if (!order) {
      order = []
      sessionTurnOrder.set(sessionId, order)
    }
    order.push(k)
    while (order.length > MAX_PINS_PER_SESSION) {
      const oldest = order.shift()
      if (oldest) turnPins.delete(oldest)
    }
  }

  function clearSessionPins(sessionId) {
    activeTurnSeq.delete(sessionId)
    liveNativeState.delete(sessionId)
    const order = sessionTurnOrder.get(sessionId)
    if (order) {
      for (const k of order) turnPins.delete(k)
      sessionTurnOrder.delete(sessionId)
    }
  }

  function resolveTurnPin(sessionId, exec) {
    const hasLiveSession = Boolean(exec && exec.agent && exec.agent.session)
    if (!hasLiveSession) return { hasLiveSession: false, pin: null }
    const turnSeq = activeTurnSeq.get(sessionId)
    if (turnSeq === undefined) return { hasLiveSession: true, pin: null }
    const pin = turnPins.get(sessionId + ':' + turnSeq) || null
    return { hasLiveSession: true, pin }
  }

  async function buildStatePayload(sessionId, exec) {
    const settings = loadSettings(settingsPath())
    const actor = inspectActor(sessionId, exec)
    const binding = await resolveEffectiveBindingReadOnly(sessionId, actor.header, settings)
    const ws = await resolveWorkspaceForSession(sessionId, actor.header)
    const scope = scopeOf(binding.ledgerId)
    const memSnap =
      scope === 'global'
        ? await memoryBridge.readSnapshot(settings, { sessionId, cwd: actor.header && actor.header.cwd })
        : null
    const memoryStatus = memSnap ? memSnap.status : await memoryBridge.getStatusAsync(settings)
    const snap = memSnap ? { revision: memSnap.revision, assets: memSnap.assets } : ledger.snapshotOf(binding.ledgerId)
    const perms = computePermissions(binding, actor, settings, { strictIdentity: false, memoryStatus })
    return {
      sourceSessionId: sessionId,
      scope,
      ledgerId: binding.ledgerId,
      ledgerLabel: formatLedgerLabel(binding.ledgerId, binding, memoryStatus),
      bindingVersion: binding.bindingVersion,
      bindingSource: binding.bindingSource,
      globalWriteGranted: binding.globalWriteGranted,
      persisted: binding.persisted,
      workspace: ws,
      permissions: perms,
      memoryBoard: memoryStatus,
      revision: snap.revision,
      assets: snap.assets,
      warnings: [],
    }
  }

  /* ---------------------------------------------- optional host integrations */

  ctx.inject(['workspaceRegistry'], (sub) => {
    workspaceRegistry = sub.workspaceRegistry || null
    noteLine('attached workspaceRegistry')
  })

  ctx.inject(['agentPresets'], (sub) => {
    agentPresets = sub.agentPresets || null
    noteLine('attached agentPresets')
  })

  try {
    ctx.inject(['codexMemory'], (sub) => {
      if (sub && sub.codexMemory) memoryBridge.attachProvider(sub.codexMemory, 'codexMemory')
    })
  } catch {
    /* optional external memory system */
  }

  try {
    ctx.inject(['memory'], (sub) => {
      if (sub && sub.memory && !memoryBridge.hasExternal()) memoryBridge.attachProvider(sub.memory, 'memory')
    })
  } catch {
    /* optional external memory system */
  }

  try {
    ctx.inject(['llm'], (sub) => {
      llmService = (sub && sub.llm) || null
      noteLine('attached llm service')
    })
  } catch {
    /* optional llm service */
  }

  ctx.inject(['sessions'], (sub) => {
    sessionStore = sub.sessions || null
    if (ledger === null || typeof sub.on !== 'function') return
    try {
      sub.on('session/event', (session, event) => {
        if (!session || typeof session.id !== 'string' || !event) return
        if (event.type === 'turn/start') {
          try {
            const settings = loadSettings(settingsPath())
            let binding = ledger.getBinding(session.id)
            if (!binding.persisted) {
              const defLedger = computeDefaultLedgerSync(session.id, session.header, settings)
              binding = ledger.ensureBinding(session.id, defLedger, 'default')
            }
            recordTurnPin(session.id, event.seq, {
              ledgerId: binding.ledgerId,
              bindingVersion: binding.bindingVersion,
            })
          } catch {
            /* Do not break session log append. */
          }
        } else if (event.type === 'turn/end') {
          activeTurnSeq.delete(session.id)
          mempipe.scheduleSessionCapture(session)
        } else if (event.type === 'team/task' || event.type === 'goal/change') {
          try {
            syncNativeTasksToLedgers(session, event)
          } catch {
            /* Do not break session log append. */
          }
        }
      })
      sub.on('session/disposed', (session) => {
        if (session && typeof session.id === 'string') {
          clearSessionPins(session.id)
          void mempipe.recordDshSession(session)
        }
      })
      noteLine('attached sessions turn pinning')
    } catch (error) {
      noteLine('FAILED sessions hook: ' + safeErrorCode(error, 'sessions_hook_error'))
    }
  })

  /* ------------------------------------------------------------------- tools */

  function buildTools() {
    return [
      {
        name: TOOL_STATE,
        description: [
          'Proactively maintain live durable state in the user\'s floating companion panel (project progress,',
          'todos/done, current focus/blockers, study milestones, scores, achievements, and deadlines).',
          'Top-bar switching in the UI is purely a view switch — viewing REVERIE or switching views mid-turn NEVER blocks writes.',
          'Inside a project workspace, default scope="auto" automatically keeps BOTH the current chat board and the project board in sync (non-destructive).',
          'When a previous progress bar is already N/N (100%) and a new wave/phase starts, replace/start new progress + [x]/[~]/[ ] todos + focus.',
          'Prefer op="batch" to update progress + todos + focus atomically in a single call.',
          'One-off visuals (tables/pickers/cards/charts inside a reply) belong to render_ui, never the ledger.',
          '',
          'Types (declare on first write):',
          '  progress { value: {current,total,correct} }  ops: set, advance ({currentDelta, correctDelta}; for project milestones set correct=current or 0)',
          '  set      { value: ["[x] Done","[~] Active","[ ] Todo"] }  ops: set, add, removeItem',
          '  text     { value: "Implementing OAuth" }     ops: set (current focus, blocker, or milestone summary)',
          '  number   { value: 45 }                       ops: set, inc (optional max clamps upper bound)',
          '  record   { value: { wins: 3, losses: 2 } }   ops: set, incField (needs field)',
          '  series   { value: [0, 1, 2] }                ops: set, append',
          '  deadline { value: "2026-12-01T15:00:00Z" }   ops: set (ISO timestamp)',
          '',
          'Global ledger writes (scope="global") still require explicit user permission in the panel header.',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            op: {
              type: 'string',
              enum: ['set', 'inc', 'add', 'removeItem', 'incField', 'advance', 'append', 'remove', 'batch'],
            },
            key: { type: 'string', description: 'Required for all ops except op="batch".' },
            scope: {
              type: 'string',
              enum: ['auto', 'session', 'project', 'both', 'global'],
              description:
                'Target board(s). Default "auto" updates both the current chat and project board when inside a workspace (never blocked by viewing REVERIE).',
            },
            ops: {
              type: 'array',
              items: { type: 'object' },
              description:
                'For op="batch": array of up to 20 mutations ({op, key, type?, label?, value?, field?, max?, tone?, note?}) applied atomically.',
            },
            field: { type: 'string', description: 'incField only: which record field moves.' },
            type: { type: 'string', enum: ['number', 'text', 'set', 'record', 'progress', 'series', 'deadline'] },
            label: {
              type: 'string',
              description:
                'Short human-readable display title in the user\'s conversation language (e.g. "项目进度", "待办事项", "当前焦点", or "Build Progress", "Next Steps"). Never pass raw kebab-case or snake_case keys like "app-todos" as label.',
            },
            value: {
              description:
                'Depends on op and type: a number for number/inc/append, a string for text/removeItem, an array of strings for set, an object for record, {currentDelta?, correctDelta?} for advance, an array of numbers for series, or an ISO timestamp string for deadline.',
            },
            max: { type: 'number' },
            tone: { type: 'string' },
            expectedRevision: { type: 'integer' },
            opId: { type: 'string', description: 'Idempotency key. Defaults to the tool call id.' },
            note: { type: 'string', description: 'Why it changed; stored in the audit trail.' },
          },
          required: ['op'],
        },
        output: stateOutput,
        async execute(args, exec) {
          const sessionId = exec && exec.agent && exec.agent.id
          if (typeof sessionId !== 'string' || sessionId.length === 0) {
            return failure(new LedgerError('no-session'))
          }
          try {
            if (args.op === 'batch') {
              if (!Array.isArray(args.ops) || args.ops.length === 0 || args.ops.length > 20) {
                return failure(
                  new LedgerError('invalid-value', {
                    field: 'ops',
                    hint: 'batch ops must be a non-empty array of at most 20 operations',
                  }),
                )
              }
            } else if (typeof args.key !== 'string' || args.key.length === 0) {
              return failure(new LedgerError('invalid-value', { field: 'key', hint: 'key is required unless op="batch"' }))
            }

            const settings = loadSettings(settingsPath())
            const actor = inspectActor(sessionId, exec)
            const ws = await resolveWorkspaceForSession(sessionId, actor.header)
            const sessionLedgerId = 'session:' + sessionId
            const projectLedgerId = ws.available && ws.id ? 'project:' + ws.id : null
            const viewBinding = ledger.getBinding(sessionId)
            const requestedScope =
              typeof args.scope === 'string' && args.scope.length > 0 ? args.scope : 'auto'

            let targets = []
            let writeOpts = {
              readOnly: false,
              readOnlyReason: null,
              lockUnderscoreKeys: false,
              allowOverwrite: true,
              skipExistingUnderscore: false,
            }

            if (requestedScope === 'global') {
              const memoryStatus = await memoryBridge.getStatusAsync(settings)
              const globalBinding = {
                ledgerId: 'global:default',
                bindingVersion: viewBinding.bindingVersion,
                globalWriteGranted: Boolean(viewBinding.persisted && viewBinding.ledgerId === 'global:default' && viewBinding.globalWriteGranted),
              }
              const perms = computePermissions(globalBinding, actor, settings, {
                strictIdentity: true,
                memoryStatus,
              })
              if (!perms.canWrite) {
                return failure(new LedgerError('scope-read-only', { ledgerId: 'global:default', reason: perms.readOnlyReason }))
              }
              targets = ['global:default']
              writeOpts = {
                readOnly: false,
                readOnlyReason: null,
                lockUnderscoreKeys: perms.lockUnderscoreKeys,
                allowOverwrite: args.expectedRevision === undefined,
                skipExistingUnderscore: false,
              }
            } else if (
              requestedScope === 'auto' &&
              viewBinding.persisted &&
              viewBinding.ledgerId === 'global:default' &&
              viewBinding.globalWriteGranted === true
            ) {
              const memoryStatus = await memoryBridge.getStatusAsync(settings)
              if (memoryStatus.source !== 'external') {
                const perms = computePermissions(viewBinding, actor, settings, {
                  strictIdentity: true,
                  memoryStatus,
                })
                if (!perms.canWrite) {
                  return failure(new LedgerError('scope-read-only', { ledgerId: 'global:default', reason: perms.readOnlyReason }))
                }
                targets = ['global:default']
                writeOpts = {
                  readOnly: false,
                  readOnlyReason: null,
                  lockUnderscoreKeys: perms.lockUnderscoreKeys,
                  allowOverwrite: true,
                  skipExistingUnderscore: false,
                }
              }
            }

            if (targets.length === 0) {
              if (requestedScope === 'project') {
                if (actor.role === 'subagent') return failure(new LedgerError('subagent-forbidden'))
                if (!projectLedgerId) {
                  return failure(new LedgerError('no-workspace', { reason: ws.reason || 'no-workspace' }))
                }
                const perms = computePermissions(
                  { ledgerId: projectLedgerId, bindingVersion: viewBinding.bindingVersion, globalWriteGranted: false },
                  actor,
                  settings,
                )
                if (!perms.canWrite) {
                  return failure(new LedgerError('scope-read-only', { ledgerId: projectLedgerId, reason: perms.readOnlyReason }))
                }
                targets = [projectLedgerId]
              } else if (requestedScope === 'session') {
                targets = [sessionLedgerId]
              } else {
                // Option A ("auto" or "both"): always update session; also update project when in a workspace (main agent only).
                targets = [sessionLedgerId]
                if (projectLedgerId && actor.role !== 'subagent') {
                  const perms = computePermissions(
                    { ledgerId: projectLedgerId, bindingVersion: viewBinding.bindingVersion, globalWriteGranted: false },
                    actor,
                    settings,
                  )
                  if (perms.canWrite) targets.push(projectLedgerId)
                }
              }
            }

            const baseOpId =
              typeof args.opId === 'string' && args.opId.length > 0
                ? args.opId
                : (exec && exec.callId) || 'auto-' + Date.now()
            const results = []
            for (const target of targets) {
              const targetOpId =
                targets.length > 1 && target === projectLedgerId ? baseOpId + '::project' : baseOpId
              const skipExistingUnderscore =
                requestedScope === 'auto' && target === projectLedgerId
              const commonArgs = {
                sessionId,
                targetLedgerId: target,
                readOnly: writeOpts.readOnly,
                readOnlyReason: writeOpts.readOnlyReason,
                lockUnderscoreKeys: writeOpts.lockUnderscoreKeys,
                allowOverwrite: writeOpts.allowOverwrite,
                skipExistingUnderscore,
                actorRole: actor.role,
                actorPreset: actor.agentPreset,
                opId: targetOpId,
                expectedRevision: targets.length === 1 ? args.expectedRevision : undefined,
                note: args.note,
              }
              const res =
                args.op === 'batch'
                  ? ledger.applyBatch(Object.assign({}, commonArgs, { ops: args.ops }))
                  : ledger.apply(
                      Object.assign({}, commonArgs, {
                        op: args.op,
                        key: args.key,
                        field: args.field,
                        type: args.type,
                        label: args.label,
                        value: args.value,
                        max: args.max,
                        tone: args.tone,
                      }),
                    )
              results.push(res)
            }

            const viewedLedgerId = viewBinding.persisted ? viewBinding.ledgerId : sessionLedgerId
            const primary = results.find((r) => r.ledgerId === viewedLedgerId) || results[0]
            const out = Object.assign({}, primary, {
              scope: scopeOf(primary.ledgerId),
              syncedLedgers: results.map((r) => ({
                ledgerId: r.ledgerId,
                scope: scopeOf(r.ledgerId),
                revision: r.revision,
              })),
            })
            return stripUndefinedDeep(out)
          } catch (error) {
            return failure(error)
          }
        },
      },
      {
        name: TOOL_READ,
        description: [
          'Read the companion panel ledger: scope, permissions, current assets, and',
          'optionally change history. Reading is side-effect free and never alters bindings.',
          'Pass scope="both" inside a workspace to inspect both the current chat and project board.',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            keys: { type: 'array', items: { type: 'string' }, description: 'Only these keys.' },
            history: { type: 'integer', description: 'How many past events to include (max 200).' },
            scope: {
              type: 'string',
              enum: ['current', 'session', 'project', 'both', 'global'],
              description: 'Which board to read (defaults to "current" viewed board).',
            },
          },
        },
        output: readOutput,
        async execute(args, exec) {
          try {
            const sessionId = exec && exec.agent && exec.agent.id
            if (typeof sessionId !== 'string' || sessionId.length === 0) {
              return failure(new LedgerError('no-session'))
            }
            const settings = loadSettings(settingsPath())
            const actor = inspectActor(sessionId, exec)
            const viewBinding = await resolveEffectiveBindingReadOnly(sessionId, actor.header, settings)
            const reqScope = typeof args.scope === 'string' && args.scope.length > 0 ? args.scope : 'current'
            const ws = await resolveWorkspaceForSession(sessionId, actor.header)
            const projectLedgerId = ws.available && ws.id ? 'project:' + ws.id : null

            let targetLedgerId = viewBinding.ledgerId
            if (reqScope === 'session' || reqScope === 'both') {
              targetLedgerId = 'session:' + sessionId
            } else if (reqScope === 'project') {
              if (!projectLedgerId) return failure(new LedgerError('no-workspace', { reason: ws.reason || 'no-workspace' }))
              targetLedgerId = projectLedgerId
            } else if (reqScope === 'global') {
              targetLedgerId = 'global:default'
            }

            const scope = scopeOf(targetLedgerId)
            const memSnap =
              scope === 'global'
                ? await memoryBridge.readSnapshot(settings, { sessionId, cwd: actor.header && actor.header.cwd })
                : null
            const memoryStatus = memSnap ? memSnap.status : await memoryBridge.getStatusAsync(settings)
            const snapshot = memSnap
              ? { revision: memSnap.revision, assets: memSnap.assets }
              : ledger.snapshotOf(targetLedgerId)
            const targetBinding =
              targetLedgerId === viewBinding.ledgerId
                ? viewBinding
                : { ledgerId: targetLedgerId, bindingVersion: viewBinding.bindingVersion, globalWriteGranted: false }
            const perms = computePermissions(targetBinding, actor, settings, {
              strictIdentity: scope === 'global',
              memoryStatus,
            })
            const wanted = Array.isArray(args.keys) && args.keys.length > 0 ? args.keys : null
            const assets = {}
            for (const [key, asset] of Object.entries(snapshot.assets)) {
              if (wanted === null || wanted.indexOf(key) >= 0) assets[key] = asset
            }
            const out = {
              ok: true,
              ledgerId: targetLedgerId,
              scope,
              bindingVersion: viewBinding.bindingVersion,
              canWrite: perms.canWrite,
              revision: snapshot.revision,
              assets,
            }
            if (perms.readOnlyReason) out.readOnlyReason = perms.readOnlyReason
            if (args.history && !(scope === 'global' && memoryStatus.source === 'external')) {
              out.events = ledger.historyOf(targetLedgerId, wanted, args.history)
            }
            if (reqScope === 'both' && projectLedgerId) {
              const pSnap = ledger.snapshotOf(projectLedgerId)
              const pAssets = {}
              for (const [key, asset] of Object.entries(pSnap.assets)) {
                if (wanted === null || wanted.indexOf(key) >= 0) pAssets[key] = asset
              }
              out.projectSnapshot = {
                ledgerId: projectLedgerId,
                revision: pSnap.revision,
                assets: pAssets,
              }
            }
            return stripUndefinedDeep(out)
          } catch (error) {
            return failure(error)
          }
        },
      },
      {
        name: TOOL_INBOX,
        description: [
          'Read what the user clicked in the Immersive panel for THIS session.',
          'Reading marks the items delivered but does NOT settle them: call ' + TOOL_ACK + ' once you',
          'have actually applied the consequence, otherwise the action stays pending.',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'integer' },
            markDelivered: { type: 'boolean' },
          },
        },
        output: inboxOutput,
        async execute(args, exec) {
          try {
            const sessionId = exec && exec.agent && exec.agent.id
            const items = ledger.pendingIntents(sessionId, args.limit, args.markDelivered)
            return stripUndefinedDeep({ ok: true, count: items.length, items })
          } catch (error) {
            return failure(error)
          }
        },
      },
      {
        name: TOOL_ACK,
        description: [
          'Settle a panel action after its consequence has been applied to the ledger.',
          'Acking is scoped to your own session: another session\'s action cannot be acked here.',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            seq: { type: 'integer' },
            revision: { type: 'integer', description: 'Ledger revision you applied it at.' },
            note: { type: 'string' },
          },
          required: ['seq'],
        },
        output: {
          schema: {
            type: 'object',
            properties: { ok: { type: 'boolean' }, error: { type: 'string' }, seq: { type: 'integer' } },
            required: ['ok'],
          },
          render(args, value) {
            return [{ type: 'text', text: value.ok ? 'action ' + value.seq + ' settled' : 'ack failed: ' + value.error }]
          },
        },
        async execute(args, exec) {
          try {
            const sessionId = exec && exec.agent && exec.agent.id
            const result = ledger.ackIntent(args.seq, sessionId, args.note, args.revision)
            return { ok: true, seq: result.seq }
          } catch (error) {
            return failure(error)
          }
        },
      },
    ]
  }

  function safeToolErrorMessage(error) {
    const code = safeErrorCode(error, 'retrieval_error')
    switch (code) {
      case 'python-missing':
        return 'python3 is not available on this machine'
      case 'mempipe-unavailable':
      case 'mempipe-incomplete':
      case 'worker-script-missing':
        return 'REVERIE memory runtime is unavailable'
      case 'worker_timeout':
        return 'memory retrieval timed out'
      case 'worker_closed':
        return 'memory worker is closed'
      case 'retrieval_error':
        return 'invalid or unreadable memory path'
      default:
        return 'memory operation failed (' + code + ')'
    }
  }

  function buildMemoryTools() {
    const jsonRender = (args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    return [
      {
        name: TOOL_MEMORY_LIST,
        description:
          'List entries inside the long-term agent memory directory (memory_summary.md and rollout_summaries/). Paths are relative to memory root.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative subdirectory path inside memory root (optional).' },
            cursor: { type: 'string', description: 'Pagination cursor returned by a previous list call.' },
            max_results: { type: 'integer', description: 'Maximum entries to return (cap 2000).' },
          },
        },
        output: { schema: { type: 'object' }, render: jsonRender },
        async execute(args) {
          try {
            const res = await mempipe.list(args || {})
            return stripUndefinedDeep({ ok: true, ...res })
          } catch (error) {
            return { ok: false, error: safeErrorCode(error, 'retrieval_error'), message: safeToolErrorMessage(error) }
          }
        },
      },
      {
        name: TOOL_MEMORY_READ,
        description:
          'Read a long-term memory file or rollout summary sidecar by relative path (e.g. "memory_summary.md" or "rollout_summaries/<file>.md").',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside memory root.' },
            line_offset: { type: 'integer', description: '1-based starting line number.' },
            max_lines: { type: 'integer', description: 'Maximum lines to read.' },
          },
          required: ['path'],
        },
        output: { schema: { type: 'object' }, render: jsonRender },
        async execute(args) {
          try {
            const res = await mempipe.read(args || {})
            return stripUndefinedDeep({ ok: true, ...res })
          } catch (error) {
            return { ok: false, error: safeErrorCode(error, 'retrieval_error'), message: safeToolErrorMessage(error) }
          }
        },
      },
      {
        name: TOOL_MEMORY_SEARCH,
        description:
          'Search long-term memory files and rollout sidecars by keyword queries to recall user preferences, project conventions, or past decisions.',
        parameters: {
          type: 'object',
          properties: {
            queries: { type: 'array', items: { type: 'string' }, description: 'Non-empty list of search terms.' },
            match_mode: { type: 'string', description: 'any | all_on_same_line | all_within_lines:<n>' },
            path: { type: 'string', description: 'Optional relative directory/file scope.' },
            cursor: { type: 'string' },
            context_lines: { type: 'integer', description: 'Lines of surrounding context per match.' },
            case_sensitive: { type: 'boolean' },
            normalized: { type: 'boolean' },
            max_results: { type: 'integer', description: 'Max matches (cap 200).' },
          },
          required: ['queries'],
        },
        output: { schema: { type: 'object' }, render: jsonRender },
        async execute(args) {
          try {
            const res = await mempipe.search(args || {})
            return stripUndefinedDeep({ ok: true, ...res })
          } catch (error) {
            return { ok: false, error: safeErrorCode(error, 'retrieval_error'), message: safeToolErrorMessage(error) }
          }
        },
      },
    ]
  }

  function syncMemoryTools(settingsOverride) {
    if (!toolsSub || !mempipe.available) return
    while (memoryToolDisposers.length > 0) {
      const dispose = memoryToolDisposers.pop()
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* ignore */
      }
    }
    const settings = settingsOverride || loadSettings(settingsPath())
    if (settings.memoryBoardEnabled === false || settings.memoryToolsEnabled === false) return
    for (const tool of buildMemoryTools()) {
      try {
        const reg = toolsSub.tools.register(tool)
        if (typeof reg === 'function') {
          memoryToolDisposers.push(reg)
          if (typeof toolsSub.effect === 'function') toolsSub.effect(() => reg, 'immersive-companion: ' + tool.name)
        }
        noteLine('registered memory tool ' + tool.name)
      } catch (error) {
        noteLine('FAILED memory tool ' + tool.name + ': ' + safeErrorCode(error, 'tool_register_error'))
      }
    }
  }

  ctx.inject(['tools'], (sub) => {
    toolsSub = sub
    if (ledger === null) {
      noteLine('tools skipped: no ledger')
      return
    }
    for (const tool of buildTools()) {
      try {
        sub.effect(() => sub.tools.register(tool), 'immersive-companion: ' + tool.name)
        noteLine('registered tool ' + tool.name)
      } catch (error) {
        noteLine('FAILED tool ' + tool.name + ': ' + safeErrorCode(error, 'tool_register_error'))
      }
    }
    syncMemoryTools()
  })

  function resolvePromptSnapshot(context) {
    if (ledger === null) return null
    let pending = 0
    const expired = []
    let scopeLine = ''
    let digestLine = ''
    let projectDigestLine = ''
    let viewedScope = 'session'
    let activeScope = 'session'
    let hasProject = false
    let canWrite = true
    let readOnlyReason = ''
    let lockUnderscore = false
    let hasLiveNativeTasks = false
    let liveNativeSummary = ''
    const settings = loadSettings(settingsPath())

    try {
      const scopeObj = context && context.scope
      const scoped =
        scopeObj && typeof scopeObj === 'object' && typeof scopeObj.id === 'string' && scopeObj.id.length > 0
          ? scopeObj.id
          : typeof scopeObj === 'string' && scopeObj.length > 0
            ? scopeObj
            : context && context.agent && typeof context.agent.id === 'string' && context.agent.id.length > 0
              ? context.agent.id
              : undefined

      if (scoped) {
        pending = ledger.pendingIntents(scoped, 100, false).length
        const binding = ledger.getBinding(scoped)
        const header =
          (context && context.agent && context.agent.session && context.agent.session.header) ||
          (sessionStore && typeof sessionStore.get === 'function'
            ? (sessionStore.get(scoped) || {}).header || null
            : null)
        const viewedLedgerId = binding.persisted
          ? binding.ledgerId
          : computeDefaultLedgerSync(scoped, header, settings)
        viewedScope = scopeOf(viewedLedgerId)
        const actor = inspectActor(scoped, { agent: context && context.agent, session: header ? { header } : null })
        const sessionLedgerId = 'session:' + scoped
        const ws = resolveWorkspaceSync(scoped, header)
        const projectLedgerId = ws.available && ws.id ? 'project:' + ws.id : null
        const projectMeta = projectLedgerId ? workspaceMetaForLedger(projectLedgerId) : null
        const projectWritable = Boolean(
          projectLedgerId &&
            actor.role !== 'subagent' &&
            !(workspaceRegistry && projectMeta && projectMeta.exists === false),
        )
        hasProject = Boolean(projectLedgerId)
        activeScope = projectWritable ? 'project' : 'session'

        const memStatus = viewedScope === 'global' ? memoryBridge.getStatus(settings) : null
        const isBuiltinGlobalWritable = Boolean(
          viewedScope === 'global' &&
            binding.persisted &&
            binding.globalWriteGranted &&
            memStatus &&
            memStatus.source !== 'external',
        )
        // Decoupled view/write: viewing REVERIE never blocks writing to session + project boards.
        canWrite = true
        readOnlyReason = ''
        lockUnderscore = isBuiltinGlobalWritable ? settings.lockGlobalUnderscoreKeys !== false : false

        const viewingLabel =
          viewedScope === 'global'
            ? 'REVERIE 记忆板'
            : viewedScope === 'project'
              ? 'project board'
              : 'session board'
        scopeLine =
          'Viewing: ' +
          viewingLabel +
          ' | Writable: ' +
          (projectWritable ? sessionLedgerId + ' + ' + projectLedgerId + ' (auto-synced)' : sessionLedgerId + ' (writable)') +
          (isBuiltinGlobalWritable ? ' + global:default' : '') +
          '.'

        const nowMs = Date.now()
        const sessionSnap = ledger.snapshotOf(sessionLedgerId)
        const sessionAssets = sessionSnap.assets || {}
        digestLine = 'Session panel ' + summarizeLedgerForPrompt(sessionAssets, sessionSnap.revision).replace(/^Current panel /, '')
        for (const asset of Object.values(sessionAssets)) {
          if (asset && asset.type === 'deadline') {
            const at = Date.parse(asset.value)
            if (Number.isFinite(at) && at <= nowMs) expired.push({ ledger: 'session', asset })
          }
        }
        if (projectLedgerId) {
          const projectSnap = ledger.snapshotOf(projectLedgerId)
          const projectAssets = projectSnap.assets || {}
          projectDigestLine =
            'Project panel ' + summarizeLedgerForPrompt(projectAssets, projectSnap.revision).replace(/^Current panel /, '')
          for (const asset of Object.values(projectAssets)) {
            if (asset && asset.type === 'deadline') {
              const at = Date.parse(asset.value)
              if (Number.isFinite(at) && at <= nowMs) expired.push({ ledger: 'project', asset })
            }
          }
        }

        const nativeState = liveNativeState.get(scoped)
        const nativeSummary = summarizeLiveTasks(nativeState)
        if (settings.autoSyncNativeTasks !== false) {
          if (nativeSummary) {
            hasLiveNativeTasks = true
            liveNativeSummary = nativeSummary.done + '/' + nativeSummary.total
          } else if (sessionAssets.dsh_live_tasks && sessionAssets.dsh_live_progress) {
            const lp = sessionAssets.dsh_live_progress.value || {}
            const cur = Number.isFinite(lp.current) ? lp.current : 0
            const tot = Number.isFinite(lp.total) ? lp.total : 0
            if (tot > 0 && cur < tot) {
              hasLiveNativeTasks = true
              liveNativeSummary = cur + '/' + tot
            }
          }
        }
      }
    } catch {
      return null
    }

    return {
      pending,
      expired,
      scopeLine,
      digestLine,
      projectDigestLine,
      viewedScope,
      activeScope,
      hasProject,
      canWrite,
      readOnlyReason,
      lockUnderscore,
      hasLiveNativeTasks,
      liveNativeSummary,
      settings,
    }
  }

  ctx.inject(['systemPrompt'], (sub) => {
    try {
      sub.effect(
        () =>
          sub.systemPrompt.section({
            name: 'immersive-companion.panel',
            order: PROMPT_ORDER,
            interpolate: false,
            text: (context) => {
              const info = resolvePromptSnapshot(context)
              if (!info) return ''
              const {
                pending,
                expired,
                scopeLine,
                digestLine,
                projectDigestLine,
                hasProject,
                canWrite,
                lockUnderscore,
                hasLiveNativeTasks,
                liveNativeSummary,
                settings,
              } = info

              const lines = [
                '## Immersive Companion Panel & Smart UI',
                'The floating panel is a durable state ledger between you and the user',
                '(project progress, todo lists, current focus/blockers, study milestones, achievements, scores), not a second chat transcript.',
                'Top-bar switching is pure view navigation — viewing REVERIE or switching tabs mid-turn never blocks writes.',
                'Answer from it when the reply depends on that history: call ' + TOOL_READ + ' (scope="both" reads chat + project).',
                'When state changes, call ' + TOOL_STATE + ' — prefer op="batch" to update progress/todos/focus atomically in one call.',
                'One-off visuals (cards, pickers, tables, charts) belong to render_ui, never the ledger.',
              ]
              if (scopeLine) lines.push(scopeLine)
              if (digestLine) lines.push(digestLine)
              if (projectDigestLine) lines.push(projectDigestLine)

              if (settings.proactiveAssist) {
                lines.push(buildProactiveUiRule(settings.uiDensity))
              }

              if (hasLiveNativeTasks) {
                lines.push(
                  'DSH native task sync active: 本对话任务进度与清单已由 DSH team_task 自动实时同步（当前 ' +
                    liveNativeSummary +
                    '），无需再用 ' +
                    TOOL_STATE +
                    ' 重复写入同一批任务清单或进度；仅需按需更新关键焦点、结论或项目级里程碑。',
                )
              }

              if (canWrite && settings.proactiveAssist) {
                if (hasProject) {
                  lines.push(
                    'Proactive dual-board tracking: 当前处于项目工作区，' +
                      TOOL_STATE +
                      ' 默认 scope="auto" 会自动同步更新「仅本对话」与「项目共用」两块板（不覆盖项目板无关字段）。需要单写一边时可传 scope="session" 或 scope="project"。若旧进度已是 N/N [已完成] 且用户开启新一批任务，立刻开启新阶段并替换/新增 progress、todos（建议用 [x]/[~]/[ ] 前缀）与 focus。每个 label 必须用当前交流语言写简短自然标题，不要填英文 kebab-case/snake_case key。',
                  )
                } else {
                  lines.push(
                    'Proactive tracking: 只要用户开始或推进多步骤任务、项目/功能计划、待办清单、排错、学习或游戏进度，无需等待用户开口要求，同轮主动调用 ' +
                      TOOL_STATE +
                      '（优先 op="batch"）初始化/更新 progress、todos（set，用 [x]/[~]/[ ] 前缀）与 focus（text）。若旧进度已是 N/N [已完成] 且开启新阶段，立刻替换更新。每个 label 必须用当前交流语言写简短自然标题，不要填英文 kebab-case/snake_case key。',
                  )
                }
              }

              if (!lockUnderscore) {
                lines.push(
                  'Optional hidden "_" text keys customize presentation without rendering as rows:',
                  '_title, _subtitle, _badge, _action (button prompt),',
                  '_tone (neutral|emerald|amber|pink|purple),',
                  '_setStyle (checklist|gallery),',
                  '_cover (built-in SVG presets: preset:night|preset:grid|preset:dusk|preset:aurora, or an image URL already present in the conversation).',
                )
              } else {
                lines.push('Presentation keys ("_title", "_tone", "_cover", "_action", etc.) are locked by user settings on Global.')
              }

              if (pending > 0) {
                lines.push(pending + ' panel action(s) waiting. Call ' + TOOL_INBOX + ', apply the consequence, then ' + TOOL_ACK + '.')
              }

              if (expired.length > 0) {
                const sessionExpired = expired.filter((x) => x.ledger === 'session').map((x) => x.asset)
                const projectExpired = expired.filter((x) => x.ledger === 'project').map((x) => x.asset)
                if (sessionExpired.length > 0) {
                  lines.push(
                    'Expired deadline(s): ' +
                      sessionExpired.map((a) => a.key + ' (' + a.label + ', expired at ' + a.value + ')').join('; ') +
                      '. Settle the consequence in this turn, then remove or update the deadline via ' +
                      TOOL_STATE +
                      '.',
                  )
                }
                if (projectExpired.length > 0) {
                  lines.push(
                    'Expired deadline(s) on shared ledger: ' +
                      projectExpired.map((a) => a.key + ' (' + a.label + ')').join('; ') +
                      '. Shared deadlines are settled explicitly from the floating panel button to avoid duplicate settlement across conversations.',
                  )
                }
              }

              return lines.join('\n')
            },
          }),
        'immersive-companion: panel prompt section',
      )
      noteLine('registered prompt section')

      sub.effect(
        () =>
          sub.systemPrompt.section({
            name: 'immersive-companion.memory',
            order: MEMORY_PROMPT_ORDER,
            interpolate: false,
            text: () => {
              const settings = loadSettings(settingsPath())
              if (settings.memoryBoardEnabled === false || !mempipe.available) return ''
              return mempipe.injectBlockSync(settings.memoryBudgetTokens)
            },
          }),
        'immersive-companion: memory prompt section',
      )
      noteLine('registered memory prompt section')

      if (typeof sub.systemPrompt.context === 'function') {
        sub.effect(
          () =>
            sub.systemPrompt.context({
              name: 'immersive-companion:live',
              order: CONTEXT_ORDER,
              interpolate: false,
              text: (context) => {
                const info = resolvePromptSnapshot(context)
                if (!info) return ''
                const {
                  pending,
                  expired,
                  scopeLine,
                  digestLine,
                  projectDigestLine,
                  hasProject,
                  canWrite,
                  hasLiveNativeTasks,
                  liveNativeSummary,
                  settings,
                } = info
                const out = ['[伴生面板 / Companion Panel] ' + (scopeLine || 'Ledger active.')]
                if (digestLine) out.push(digestLine)
                if (projectDigestLine) out.push(projectDigestLine)
                if (pending > 0) {
                  out.push(pending + ' panel action(s) waiting: call ' + TOOL_INBOX + ' -> apply -> ' + TOOL_ACK + '.')
                }
                if (expired.length > 0) {
                  const sessionExpired = expired.filter((x) => x.ledger === 'session').map((x) => x.asset)
                  const projectExpired = expired.filter((x) => x.ledger === 'project').map((x) => x.asset)
                  if (sessionExpired.length > 0) {
                    out.push(
                      'Expired deadline(s): ' +
                        sessionExpired.map((a) => a.key + ' (' + a.label + ')').join('; ') +
                        '.',
                    )
                  }
                  if (projectExpired.length > 0) {
                    out.push(
                      'Expired shared deadline(s): ' +
                        projectExpired.map((a) => a.key + ' (' + a.label + ')').join('; ') +
                        '.',
                    )
                  }
                }
                if (settings.proactiveAssist) {
                  out.push(buildLiveUiContextHint(settings.uiDensity))
                  if (hasLiveNativeTasks) {
                    out.push(
                      'DSH team_task 已自动实时同步（当前 ' +
                        liveNativeSummary +
                        '），无需重复写入同一批任务清单或进度；按需补充关键焦点/结论或项目级里程碑即可。',
                    )
                  } else if (canWrite) {
                    out.push(
                      hasProject
                        ? '默认双板同步记账（' +
                            TOOL_STATE +
                            '，优先 op="batch"）：默认 scope="auto" 会同时更新「仅本对话」和「项目共用」两块板（翻看 REVERIE 也不阻塞写入）；若旧进度已是 N/N [已完成] 且开始新任务，立刻更新为新阶段进度、todos（[x]/[~]/[ ]）与 focus。'
                        : '默认主动记账（' +
                            TOOL_STATE +
                            '，优先 op="batch"）：涉及项目推进、多步任务、排错清单、待办或目标时，同轮主动初始化/更新 progress、todos（[x]/[~]/[ ]）与 focus；若旧进度已是 N/N [已完成] 且开启新阶段，立刻替换更新。',
                    )
                  }
                }
                return out.join('\n')
              },
            }),
          'immersive-companion: live context',
        )
        noteLine('registered runtime context')
      }
    } catch (error) {
      noteLine('FAILED prompt: ' + safeErrorCode(error, 'prompt_register_error'))
    }
  })

  /* ------------------------------------------------------------------ routes */

  ctx.inject(['webServer'], (sub) => {
    const route = (path, handler, label) => {
      try {
        sub.effect(() => sub.webServer.register({ kind: 'exact', path, handler }), label)
        noteLine('registered route ' + path)
      } catch (error) {
        noteLine('FAILED route ' + path + ': ' + safeErrorCode(error, 'route_register_error'))
      }
    }

    route(
      STATE_ROUTE,
      async (req, res) => {
        if (req.method !== 'GET') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1')
          const sessionId = url.searchParams.get('sessionId')
          if (typeof sessionId !== 'string' || sessionId.length === 0) {
            send(res, 400, { error: 'sessionId-required' })
            return
          }
          const payload = await buildStatePayload(sessionId, null)
          send(res, 200, payload)
        } catch (error) {
          send(res, errorStatus(error), failure(error))
        }
      },
      'immersive-companion: state route',
    )

    route(
      BINDING_ROUTE,
      async (req, res) => {
        if (req.method !== 'PUT' && req.method !== 'POST') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (!sameOrigin(req)) {
          send(res, 403, { error: 'origin-rejected' })
          return
        }
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        try {
          const body = await readJson(req)
          const sessionId = body.sessionId
          if (typeof sessionId !== 'string' || sessionId.length === 0) {
            send(res, 400, { error: 'sessionId-required' })
            return
          }
          const mode = body.mode
          if (!ALLOWED_SCOPES.includes(mode)) {
            send(res, 400, { error: 'invalid-mode', allowed: ALLOWED_SCOPES })
            return
          }

          const settings = loadSettings(settingsPath())
          const actor = inspectActor(sessionId, null)

          let targetLedgerId = 'session:' + sessionId
          if (mode === 'project') {
            const ws = await resolveWorkspaceForSession(sessionId, actor.header)
            if (!ws.available || !ws.id) {
              send(res, 400, { error: 'no-workspace', reason: ws.reason || 'no-workspace' })
              return
            }
            targetLedgerId = 'project:' + ws.id
          } else if (mode === 'global') {
            const memStatus = await memoryBridge.getStatusAsync(settings)
            if (!memStatus.enabled) {
              send(res, 409, {
                ok: false,
                error: 'memory-board-disabled',
                hint: 'REVERIE 记忆板开关已关闭，请先在设置中开启后再切换',
              })
              return
            }
            targetLedgerId = 'global:default'
          }

          const memStatusForGrant = mode === 'global' ? await memoryBridge.getStatusAsync(settings) : null
          const requestGrant =
            mode === 'global' &&
            body.globalWriteGranted === true &&
            !(memStatusForGrant && memStatusForGrant.source === 'external')
          if (requestGrant) {
            if (actor.role === 'subagent') {
              send(res, 403, { error: 'subagent-forbidden' })
              return
            }
            if (settings.globalPresetWhitelistEnabled) {
              const list = Array.isArray(settings.globalPresetWhitelist) ? settings.globalPresetWhitelist : []
              if (!actor.agentPreset || !list.includes(actor.agentPreset)) {
                send(res, 403, {
                  error: 'preset-not-allowed',
                  agentPreset: actor.agentPreset,
                  whitelist: list,
                })
                return
              }
            }
          }

          const currentBinding = ledger.getBinding(sessionId)
          if (
            Number.isInteger(body.expectedBindingVersion) &&
            !currentBinding.persisted &&
            body.expectedBindingVersion !== 0
          ) {
            send(res, 409, {
              ok: false,
              error: 'binding-changed',
              expected: body.expectedBindingVersion,
              actual: currentBinding.bindingVersion,
            })
            return
          }

          ledger.bindSession(sessionId, targetLedgerId, {
            source: 'manual',
            expectedBindingVersion: Number.isInteger(body.expectedBindingVersion)
              ? body.expectedBindingVersion
              : undefined,
            globalWriteGranted: requestGrant,
            actorSessionId: sessionId,
          })

          const payload = await buildStatePayload(sessionId, null)
          send(res, 200, Object.assign({ ok: true }, payload))
        } catch (error) {
          send(res, errorStatus(error), failure(error))
        }
      },
      'immersive-companion: binding route',
    )

    route(
      SETTINGS_ROUTE,
      async (req, res) => {
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        if (req.method === 'GET') {
          try {
            const loadedSettings = loadSettings(settingsPath())
            const settings = sanitizeSettingsForPublic(loadedSettings)
            const memoryBoard = await memoryBridge.getStatusAsync(loadedSettings)
            let presets = []
            if (agentPresets && typeof agentPresets.list === 'function') {
              try {
                const listed = await agentPresets.list()
                if (Array.isArray(listed)) {
                  presets = listed.map((p) => ({
                    id: p.id || p.name,
                    title: p.title || p.name || p.id,
                  }))
                }
              } catch {
                /* preset list optional */
              }
            }
            const rawLedgers = ledger.listLedgers()
            // Ensure global:default is always inspectable even before its first write.
            if (!rawLedgers.some((l) => l.ledgerId === 'global:default')) {
              rawLedgers.unshift({
                ledgerId: 'global:default',
                revision: 0,
                createdAt: null,
                assetCount: 0,
                sessionCount: 0,
              })
            }
            const ledgers = rawLedgers.map((item) => {
              const scope = scopeOf(item.ledgerId)
              const wsMeta = scope === 'project' ? workspaceMetaForLedger(item.ledgerId) : null
              return Object.assign({}, item, {
                scope,
                label: formatLedgerLabel(item.ledgerId, { globalWriteGranted: false }, memoryBoard),
                workspace: wsMeta,
              })
            })
            const bindings = ledger.listBindings().map((b) =>
              Object.assign({}, b, {
                scope: scopeOf(b.ledgerId),
                ledgerLabel: formatLedgerLabel(b.ledgerId, b, memoryBoard),
              }),
            )
            const llmModels = await mempipe.listAvailableDshModels()
            const memoryStats = mempipe.getStatsSync()
            const hasCustomApiKey = mempipe.hasCustomApiKey()
            send(res, 200, {
              ok: true,
              settings,
              memoryBoard,
              memoryStats,
              llmModels,
              hasCustomApiKey,
              presets,
              ledgers,
              bindings,
            })
          } catch (error) {
            send(res, errorStatus(error), failure(error))
          }
          return
        }

        if (req.method === 'PUT' || req.method === 'POST') {
          if (!sameOrigin(req)) {
            send(res, 403, { error: 'origin-rejected' })
            return
          }
          try {
            const body = await readJson(req)
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
              send(res, 400, { ok: false, error: 'invalid-value', field: 'body' })
              return
            }
            if (body.memoryCustomApiKey !== undefined && typeof body.memoryCustomApiKey !== 'string') {
              send(res, 400, { ok: false, error: 'invalid-value', field: 'memoryCustomApiKey' })
              return
            }
            if (Object.prototype.hasOwnProperty.call(body, 'memoryCustomBaseUrl')) {
              const endpointCheck = validateCustomEndpointUrl(body.memoryCustomBaseUrl)
              if (!endpointCheck.ok) {
                send(res, 400, { ok: false, error: 'invalid_custom_endpoint' })
                return
              }
            }

            const hasKeyInput = typeof body.memoryCustomApiKey === 'string'
            const wantsClearKey = body.clearCustomApiKey === true
            const keyMutating = hasKeyInput || wantsClearKey

            const sPath = settingsPath()
            const prevSettingsRaw = existsSync(sPath) ? readFileSync(sPath, 'utf8') : null
            const restoreKey = keyMutating ? mempipe.captureKeySnapshot() : null

            const cleanPatch = Object.assign({}, body)
            delete cleanPatch.memoryCustomApiKey
            delete cleanPatch.clearCustomApiKey

            let next
            try {
              next = saveSettings(sPath, cleanPatch)
              if (wantsClearKey) {
                mempipe.clearCustomApiKey()
              } else if (hasKeyInput) {
                mempipe.saveCustomApiKey(body.memoryCustomApiKey)
              }
              ledger.recordAudit(
                'settings',
                'settings',
                null,
                buildSettingsAuditDetail(next, cleanPatch, { hasKeyInput, wantsClearKey }),
              )
            } catch (writeErr) {
              if (restoreKey) {
                try {
                  restoreKey()
                } catch {
                  /* ignore rollback error */
                }
              }
              try {
                if (prevSettingsRaw === null) {
                  try {
                    unlinkSync(sPath)
                  } catch {
                    /* ignore */
                  }
                } else {
                  saveSettings(sPath, JSON.parse(prevSettingsRaw))
                }
              } catch {
                /* ignore settings rollback error */
              }
              throw writeErr
            }

            mempipe.bumpConfigGeneration()
            syncMemoryTools(next)
            void mempipe.reconfigure()
            send(res, 200, {
              ok: true,
              settings: sanitizeSettingsForPublic(next),
              memoryStats: mempipe.getStatsSync(),
              hasCustomApiKey: mempipe.hasCustomApiKey(),
            })
          } catch (error) {
            send(res, errorStatus(error), failure(error))
          }
          return
        }

        send(res, 405, { error: 'method-not-allowed' })
      },
      'immersive-companion: settings route',
    )

    route(
      MEMORY_CONSOLIDATE_ROUTE,
      async (req, res) => {
        if (req.method !== 'POST') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (!sameOrigin(req)) {
          send(res, 403, { error: 'origin-rejected' })
          return
        }
        try {
          const active = []
          if (sessionStore && typeof sessionStore.values === 'function') {
            for (const s of sessionStore.values()) active.push(s)
          }
          const rawResult = await mempipe.consolidateNow(active)
          const memoryStats = mempipe.getStatsSync()
          const result = Object.assign({}, rawResult)
          const isQuotaCode = (val) => {
            const s = String(val || '')
            return /^quota$/i.test(s) || /rate.?limit|too_many_requests|429/i.test(s)
          }
          const isPromotedBridgeCode = (val) => {
            const s = String(val || '')
            return isQuotaCode(s) || s === 'AUTH' || s === 'INVALID_REQUEST'
          }
          if (!result.ok && result.status !== 'disabled' && result.error !== 'memory-board-disabled') {
            const statsErr = memoryStats && memoryStats.lastErrorCode ? String(memoryStats.lastErrorCode) : ''
            const normalizePromoted = (val) => {
              const s = String(val || '')
              return isQuotaCode(s) && /^quota$/i.test(s) ? 'QUOTA' : s
            }
            if (isPromotedBridgeCode(statsErr) && !isPromotedBridgeCode(result.error)) {
              const promoted = normalizePromoted(statsErr)
              result.error = promoted
              result.reason = promoted
              if (result.status === 'partial') result.status = 'failed'
            } else if (isPromotedBridgeCode(result.error) && !isPromotedBridgeCode(result.reason)) {
              result.reason = normalizePromoted(result.error)
            } else if (isPromotedBridgeCode(result.reason) && !isPromotedBridgeCode(result.error)) {
              result.error = normalizePromoted(result.reason)
            }
          }
          const statusCode = result.ok
            ? 200
            : result.status === 'disabled' || result.error === 'memory-board-disabled'
              ? 409
              : isQuotaCode(result.error) || isQuotaCode(result.reason)
                ? 429
                : 502
          send(res, statusCode, Object.assign({}, result, { memoryStats }))
        } catch (error) {
          send(res, 500, Object.assign(failure(error), { memoryStats: mempipe.getStatsSync() }))
        }
      },
      'immersive-companion: memory consolidate route',
    )

    route(
      LEDGER_ROUTE,
      async (req, res) => {
        if (req.method !== 'GET') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1')
          const ledgerId = url.searchParams.get('ledgerId')
          if (typeof ledgerId !== 'string' || ledgerId.length === 0) {
            send(res, 400, { error: 'ledgerId-required' })
            return
          }
          const historyLimit = Number(url.searchParams.get('history') || 30)
          const settings = loadSettings(settingsPath())
          const memStatus = ledgerId === 'global:default' ? await memoryBridge.getStatusAsync(settings) : null
          if (memStatus && memStatus.source === 'external') {
            const memSnap = await memoryBridge.readSnapshot(settings, { source: 'settings' })
            send(res, 200, {
              ok: true,
              ledgerId,
              scope: scopeOf(ledgerId),
              label: formatLedgerLabel(ledgerId, { globalWriteGranted: false }, memSnap.status),
              memoryBoard: memSnap.status,
              revision: memSnap.revision,
              assets: memSnap.assets,
              events: [],
              audit: ledger.auditEntries(ledgerId, 30),
            })
            return
          }
          const snap = ledger.snapshotOf(ledgerId)
          const events = ledger.historyOf(ledgerId, null, Number.isFinite(historyLimit) ? historyLimit : 30)
          const audit = ledger.auditEntries(ledgerId, 30)
          send(res, 200, {
            ok: true,
            ledgerId,
            scope: scopeOf(ledgerId),
            label: formatLedgerLabel(ledgerId, { globalWriteGranted: false }, memStatus || undefined),
            revision: snap.revision,
            assets: snap.assets,
            events,
            audit,
          })
        } catch (error) {
          send(res, errorStatus(error), failure(error))
        }
      },
      'immersive-companion: ledger detail route',
    )

    route(
      GLOBAL_META_ROUTE,
      async (req, res) => {
        if (req.method !== 'POST') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (!sameOrigin(req)) {
          send(res, 403, { error: 'origin-rejected' })
          return
        }
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        try {
          const body = await readJson(req)
          const result = ledger.writeGlobalMeta({
            updates: body.updates,
            actorSessionId: body.actorSessionId || 'settings',
          })
          send(res, 200, result)
        } catch (error) {
          send(res, errorStatus(error), failure(error))
        }
      },
      'immersive-companion: global meta route',
    )

    route(
      IMPORT_ROUTE,
      async (req, res) => {
        if (req.method !== 'POST') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (!sameOrigin(req)) {
          send(res, 403, { error: 'origin-rejected' })
          return
        }
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        try {
          const body = await readJson(req)
          const result = ledger.importAssets({
            fromLedgerId: body.fromLedgerId,
            toLedgerId: body.toLedgerId,
            keys: body.keys,
            conflictMode: body.conflictMode === 'overwrite' ? 'overwrite' : 'skip',
            includeUnderscore: Boolean(body.includeUnderscore),
            actorSessionId: body.actorSessionId || 'settings',
            expectedToRevision: Number.isInteger(body.expectedToRevision) ? body.expectedToRevision : undefined,
          })
          send(res, 200, result)
        } catch (error) {
          send(res, errorStatus(error), failure(error))
        }
      },
      'immersive-companion: import route',
    )

    route(
      CLEAR_ROUTE,
      async (req, res) => {
        if (req.method !== 'POST') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (!sameOrigin(req)) {
          send(res, 403, { error: 'origin-rejected' })
          return
        }
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        try {
          const body = await readJson(req)
          if (body.action === 'unbind') {
            if (typeof body.sessionId !== 'string' || body.sessionId.length === 0) {
              send(res, 400, { error: 'sessionId-required' })
              return
            }
            send(res, 200, ledger.unbindSession(body.sessionId, body.actorSessionId || 'settings'))
            return
          }
          if (body.action === 'clear') {
            if (typeof body.ledgerId !== 'string' || body.ledgerId.length === 0) {
              send(res, 400, { error: 'ledgerId-required' })
              return
            }
            send(res, 200, ledger.clearLedger(body.ledgerId, body.actorSessionId || 'settings'))
            return
          }
          send(res, 400, { error: 'invalid-action', allowed: ['unbind', 'clear'] })
        } catch (error) {
          send(res, errorStatus(error), failure(error))
        }
      },
      'immersive-companion: clear route',
    )

    route(
      SETTLE_ROUTE,
      async (req, res) => {
        if (req.method !== 'POST') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (!sameOrigin(req)) {
          send(res, 403, { error: 'origin-rejected' })
          return
        }
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        try {
          const body = await readJson(req)
          const sessionId = body.sessionId
          if (typeof sessionId !== 'string' || sessionId.length === 0) {
            send(res, 400, { error: 'sessionId-required' })
            return
          }
          const settings = loadSettings(settingsPath())
          const actor = inspectActor(sessionId, null)
          const binding = ledger.getBinding(sessionId)
          const defaultLedgerId = await computeDefaultLedgerId(sessionId, actor.header, settings)
          const effective = binding.persisted
            ? binding
            : ledger.ensureBinding(sessionId, defaultLedgerId, 'default')
          const perms = computePermissions(effective, actor, settings, { strictIdentity: false })

          const result = ledger.settleDeadline({
            sessionId,
            defaultLedgerId,
            expectedLedgerId: body.ledgerId || effective.ledgerId,
            expectedBindingVersion: Number.isInteger(body.bindingVersion)
              ? body.bindingVersion
              : effective.bindingVersion,
            readOnly: !perms.canWrite,
            readOnlyReason: perms.readOnlyReason,
            key: body.key,
            instanceId: body.instanceId,
            opId: body.opId,
            note: body.note,
            actorRole: actor.role === 'unknown' ? 'user' : actor.role,
            actorPreset: actor.agentPreset,
          })

          if (!result.ok) {
            send(res, 409, Object.assign({ sourceSessionId: sessionId, bindingVersion: effective.bindingVersion }, result))
            return
          }
          send(res, 200, Object.assign({ sourceSessionId: sessionId }, result))
        } catch (error) {
          send(res, errorStatus(error), failure(error))
        }
      },
      'immersive-companion: settle route',
    )

    let cachedSerifFont = null
    route(
      FONT_SERIF_ROUTE,
      async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        try {
          if (cachedSerifFont === null) {
            const candidates = [
              fileURLToPath(new URL('./assets/daybreak-serif.woff2', import.meta.url)),
              fileURLToPath(new URL('../assets/daybreak-serif.woff2', import.meta.url)),
            ]
            const found = candidates.find((p) => existsSync(p))
            if (!found) {
              send(res, 404, { error: 'font-not-found' })
              return
            }
            cachedSerifFont = readFileSync(found)
          }
          res.statusCode = 200
          res.setHeader('content-type', 'font/woff2')
          res.setHeader('cache-control', 'public, max-age=31536000, immutable')
          res.setHeader('x-content-type-options', 'nosniff')
          res.end(req.method === 'HEAD' ? undefined : cachedSerifFont)
        } catch {
          send(res, 500, { error: 'font-read-failed' })
        }
      },
      'immersive-companion: serif font route',
    )

    route(
      BUILD_ROUTE,
      async (req, res) => {
        if (req.method !== 'GET') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        try {
          // The browser polled this and reloads itself when the bundle changes,
          // so editing the panel no longer needs a manual refresh.
          const path = fileURLToPath(new URL('./client.js', import.meta.url))
          const stat = statSync(path)
          send(res, 200, { hash: String(stat.mtimeMs) + ':' + String(stat.size) })
        } catch {
          send(res, 200, { hash: 'unknown' })
        }
      },
      'immersive-companion: build route',
    )

    route(
      INTENT_ROUTE,
      async (req, res) => {
        if (req.method !== 'POST') {
          send(res, 405, { error: 'method-not-allowed' })
          return
        }
        if (!sameOrigin(req)) {
          send(res, 403, { error: 'origin-rejected' })
          return
        }
        if (ledger === null) {
          send(res, 503, { error: 'ledger-unavailable' })
          return
        }
        try {
          const envelope = await readJson(req)
          if (envelope === null || typeof envelope !== 'object' || typeof envelope.type !== 'string') {
            send(res, 400, { error: 'type-required' })
            return
          }
          const result = ledger.pushIntent({
            opId: envelope.opId || 'intent-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
            type: envelope.type,
            params: envelope.params,
            formState: envelope.formState,
            sourceSessionId: envelope.sourceSessionId,
            targetSessionId: envelope.targetSessionId,
            ledgerId: envelope.ledgerId,
            bindingVersion: envelope.bindingVersion,
            assetKey: envelope.assetKey,
            assetInstance: envelope.assetInstance,
            at: envelope.at || new Date().toISOString(),
          })
          send(res, 200, result)
        } catch (error) {
          send(res, errorStatus(error), failure(error))
        }
      },
      'immersive-companion: intent route',
    )
  })
}
