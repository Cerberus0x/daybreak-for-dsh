/**
 * Bridge between the companion's Global ("Memory Board" / 记忆板) scope
 * and an optional Codex-style external memory service in DSH.
 *
 * Design principles:
 *   1. Single source of truth: when an external memory provider is attached and
 *      active, the companion panel reads from it in read-only mode so the AI
 *      never double-writes or drifts from the external memory consolidator.
 *   2. Independent switch: `memoryBoardEnabled` (plus external `useMemories`)
 *      gates Global/Memory Board access cleanly without affecting session or
 *      project scopes.
 *   3. Single renderer: external snapshots project into standard ledger asset
 *      shapes rendered by the existing `@openuidev/react-lang` pipeline.
 */

export const MEMORY_BOARD_LEDGER_ID = 'global:default'
export const ALLOWED_MEMORY_SOURCES = ['auto', 'external', 'builtin']

function safeString(v, fallback = '') {
  return typeof v === 'string' ? v.trim() : fallback
}

function cleanMemoryBoardItem(raw) {
  let s = safeString(raw).replace(/\s*(?:[;；]\s*|\(\s*)thread_id\s*=\s*[^\s)）]+[)）]?/gi, '').trim()
  const dated = /^rollout_summaries\/(\d{4})-(\d{2})-(\d{2})[^\s]*\.md\s*(?:—|–|-)\s*(.+)$/i.exec(s)
  if (dated) return Number(dated[2]) + '/' + Number(dated[3]) + ' · ' + dated[4].trim()
  const undated = /^rollout_summaries\/[^\s]+\.md\s*(?:—|–|-)\s*(.+)$/i.exec(s)
  if (undated) return undated[1].trim()
  return s
}

function clipText(v, maxLen = 280) {
  const s = safeString(v).replace(/\s+/g, ' ')
  if (!s) return ''
  return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s
}

/**
 * Project a normalized Codex-style memory snapshot into standard OpenUI ledger assets.
 */
export function projectMemorySnapshotToAssets(snapshot) {
  const src = snapshot && typeof snapshot === 'object' ? snapshot : {}
  const enabled = src.enabled !== false && src.useMemories !== false
  const updating = src.updateMemories !== false
  const assets = {}

  const rawTitle = safeString(src.label)
  assets._title = {
    type: 'text',
    label: '标题',
    value: !rawTitle || rawTitle === '记忆板' ? 'REVERIE 记忆板' : rawTitle,
  }

  const unhealthy = Boolean(
    enabled && src.health && (src.health.status === 'error' || src.health.status === 'warning'),
  )
  let subtitle = enabled ? '跨对话长期记忆' : 'REVERIE 记忆板已关闭'
  const scopeName = safeString(src.scopeName)
  if (unhealthy) {
    const errCode = String(src.health.errorCode || '')
    subtitle = /quota|rate.?limit|429/i.test(errCode)
      ? '模型额度不足，暂未更新'
      : errCode === 'AUTH'
        ? '模型授权未通过，暂未更新'
        : errCode === 'INVALID_REQUEST'
          ? '当前模型暂不兼容，请更换'
          : '最近整理未完成，请检查模型'
  } else if (
    enabled &&
    src.stats &&
    typeof src.stats.lastConsolidatedAt === 'string' &&
    src.stats.lastConsolidatedAt.trim()
  ) {
    const ts = Date.parse(src.stats.lastConsolidatedAt)
    if (Number.isFinite(ts)) {
      const organizedText =
        '上次整理 ' +
        new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      subtitle = scopeName ? '当前项目 · ' + scopeName + ' · ' + organizedText : organizedText
    }
  } else if (enabled && scopeName) {
    subtitle = '当前项目 · ' + scopeName
  }
  assets._subtitle = {
    type: 'text',
    label: '副标题',
    value: subtitle,
  }
  assets._badge = {
    type: 'text',
    label: '徽标',
    value: !enabled ? '已暂停' : unhealthy ? '需要检查模型' : updating ? '自动整理' : '仅查看',
  }
  assets._tone = {
    type: 'text',
    label: '色调',
    value: !enabled ? 'neutral' : unhealthy ? 'amber' : 'purple',
  }
  assets._setStyle = {
    type: 'text',
    label: '样式',
    value: 'checklist',
  }

  const summary = clipText(src.summaryText, 360)
  if (summary) {
    assets.memory_summary = {
      type: 'text',
      label: '记忆摘要',
      value: summary,
    }
  }

  const sections = Array.isArray(src.sections) ? src.sections.slice(0, 5) : []
  sections.forEach((sec, idx) => {
    if (!sec || typeof sec !== 'object') return
    const items = Array.isArray(sec.items)
      ? sec.items
          .map((item) => {
            if (typeof item === 'string') return clipText(cleanMemoryBoardItem(item), 140)
            if (!item || typeof item !== 'object') return ''
            const txt = clipText(cleanMemoryBoardItem(item.text), 120)
            if (!txt) return ''
            return item.tag ? '[' + clipText(item.tag, 16) + '] ' + txt : txt
          })
          .filter(Boolean)
          .slice(0, 8)
      : []
    if (items.length === 0) return
    const rawId = safeString(sec.id, 'section_' + (idx + 1)).replace(/[^a-zA-Z0-9_]/g, '_')
    const key = 'mem_' + (rawId.replace(/^_+/, '') || 'sec_' + (idx + 1))
    assets[key] = {
      type: 'set',
      label: safeString(sec.title, '记忆条目'),
      value: items,
    }
  })

  if (Array.isArray(src.crossProjectItems) && src.crossProjectItems.length > 0) {
    const cleanedCross = src.crossProjectItems
      .map((item) => clipText(cleanMemoryBoardItem(item), 160))
      .filter(Boolean)
      .slice(0, 6)
    if (cleanedCross.length > 0) {
      assets.mem_cross_project = {
        type: 'set',
        label: '跨项目档案',
        value: cleanedCross,
      }
    }
  }

  if (src.stats && typeof src.stats === 'object') {
    const rec = {}
    if (Number.isFinite(Number(src.stats.total))) rec['记忆条数'] = Math.max(0, Math.round(Number(src.stats.total)))
    if (Number.isFinite(Number(src.stats.rollouts))) rec['已归纳对话'] = Math.max(0, Math.round(Number(src.stats.rollouts)))
    if (Object.keys(rec).length > 0) {
      assets.memory_stats = {
        type: 'record',
        label: '记忆概况',
        value: rec,
      }
    }
  }

  return assets
}

export function createMemoryBoardBridge({ ledger, loadSettings, noteLine }) {
  let externalProvider = null
  let externalName = null

  function log(msg) {
    if (typeof noteLine === 'function') noteLine(msg)
  }

  function attachProvider(provider, name = 'external') {
    if (!provider || typeof provider.getSnapshot !== 'function') return false
    externalProvider = provider
    externalName = String(name || 'external')
    log('attached memory provider: ' + externalName)
    return true
  }

  function hasExternal() {
    return externalProvider !== null
  }

  function readExternalStatus() {
    if (!externalProvider) return null
    try {
      if (typeof externalProvider.getStatus === 'function') {
        const s = externalProvider.getStatus()
        if (s && typeof s.then === 'function') {
          return { available: true }
        }
        return s && typeof s === 'object' ? s : { available: true }
      }
      return { available: true }
    } catch {
      return null
    }
  }

  function getStatus(settingsOverride) {
    const settings = settingsOverride || (typeof loadSettings === 'function' ? loadSettings() : {})
    const localEnabled = settings.memoryBoardEnabled !== false
    const modePref = ALLOWED_MEMORY_SOURCES.includes(settings.memoryBoardSource) ? settings.memoryBoardSource : 'auto'
    const extConnected = externalProvider !== null
    const extStatus = extConnected ? readExternalStatus() : null

    const wantExternal = modePref !== 'builtin' && extConnected
    const externalAllowsUse = !extStatus || extStatus.useMemories !== false
    const enabled = localEnabled && (!wantExternal || externalAllowsUse)

    let source = 'builtin'
    if (!enabled) source = 'disabled'
    else if (wantExternal) source = 'external'

    return {
      enabled,
      localEnabled,
      source,
      modePref,
      externalConnected: extConnected,
      externalName: extNameOrNull(externalName, extConnected),
      useMemories: extStatus && extStatus.useMemories !== undefined ? Boolean(extStatus.useMemories) : enabled,
      updateMemories: extStatus && extStatus.updateMemories !== undefined ? Boolean(extStatus.updateMemories) : false,
      readOnly: source === 'external',
      label: extConnected || !localEnabled ? 'REVERIE 记忆板' : '全部共用',
    }
  }

  async function getStatusAsync(settingsOverride) {
    const syncStatus = getStatus(settingsOverride)
    if (!externalProvider || syncStatus.modePref === 'builtin') return syncStatus
    try {
      if (typeof externalProvider.getStatus === 'function') {
        const res = await externalProvider.getStatus()
        if (res && typeof res === 'object') {
          const localEnabled = (settingsOverride || loadSettings()).memoryBoardEnabled !== false
          const extUse = res.useMemories !== false
          const enabled = localEnabled && extUse
          return {
            ...syncStatus,
            enabled,
            source: enabled ? 'external' : 'disabled',
            useMemories: res.useMemories !== false,
            updateMemories: res.updateMemories !== false,
            readOnly: enabled,
          }
        }
      }
    } catch {
      /* keep sync fallback */
    }
    return syncStatus
  }

  async function readSnapshot(settingsOverride, context = {}) {
    const settings = settingsOverride || (typeof loadSettings === 'function' ? loadSettings() : {})
    const status = await getStatusAsync(settings)
    if (status.source === 'external' && externalProvider) {
      try {
        const raw = await externalProvider.getSnapshot(context)
        const normalized = raw && typeof raw === 'object' ? raw : {}
        const revision = Number.isInteger(normalized.revision) ? normalized.revision : 1
        return {
          revision,
          assets: projectMemorySnapshotToAssets({
            ...normalized,
            enabled: status.enabled,
            useMemories: status.useMemories,
            updateMemories: status.updateMemories,
            source: 'external',
            scopeName: context && typeof context.scopeName === 'string' ? context.scopeName : '',
            crossProjectItems: context && Array.isArray(context.crossProjectItems) ? context.crossProjectItems : undefined,
          }),
          status,
          raw: normalized,
          pendingUpgradeConfirm: Boolean(context && context.pendingUpgradeConfirm),
          legacyUnassignedCount: Number(context && context.legacyUnassignedCount) || 0,
        }
      } catch (error) {
        log('external memory getSnapshot failed: ' + (error && error.message))
      }
    }

    const snap = ledger ? ledger.snapshotOf(MEMORY_BOARD_LEDGER_ID) : { revision: 0, assets: {} }
    return {
      revision: snap.revision,
      assets: snap.assets,
      status,
      raw: null,
    }
  }

  return {
    attachProvider,
    hasExternal,
    getStatus,
    getStatusAsync,
    readSnapshot,
  }
}

function extNameOrNull(name, connected) {
  return connected ? name : null
}
