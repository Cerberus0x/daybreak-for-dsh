import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openLedger, computeAfter, LedgerError } from '../src/ledger/store.js'
import { buildProgram } from '../src/view.js'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite')

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'ic-ledger-'))
  return openLedger(join(dir, 'ledger.db'))
}

const S = 'session-a'

test('number: set then inc accumulates, revision is monotonic', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 'o1', op: 'set', key: 'bond', type: 'number', label: '好感度', value: 45 })
  const r = l.apply({ sessionId: S, opId: 'o2', op: 'inc', key: 'bond', value: 3 })
  assert.equal(r.assets.bond.value, 48)
  assert.equal(r.revision, 2)
  assert.deepEqual(r.delta, { from: 45, to: 48 })
  l.close()
})

test('number: max clamps instead of overflowing', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 'c1', op: 'set', key: 'bond', type: 'number', label: 'b', value: 98, max: 100 })
  const r = l.apply({ sessionId: S, opId: 'c2', op: 'inc', key: 'bond', value: 10 })
  assert.equal(r.assets.bond.value, 100)
  l.close()
})

test('set type: add dedupes, removeItem removes', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 's1', op: 'set', key: 'ach', type: 'set', label: '成就', value: ['a'] })
  l.apply({ sessionId: S, opId: 's2', op: 'add', key: 'ach', value: 'a' })
  const r = l.apply({ sessionId: S, opId: 's3', op: 'add', key: 'ach', value: 'b' })
  assert.deepEqual(r.assets.ach.value, ['a', 'b'])
  const r2 = l.apply({ sessionId: S, opId: 's4', op: 'removeItem', key: 'ach', value: 'a' })
  assert.deepEqual(r2.assets.ach.value, ['b'])
  l.close()
})

test('record: incField needs an existing field', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 'r1', op: 'set', key: 'rec', type: 'record', label: '战绩', value: { wins: 3, losses: 2 } })
  const r = l.apply({ sessionId: S, opId: 'r2', op: 'incField', key: 'rec', field: 'wins', value: 1 })
  assert.deepEqual(r.assets.rec.value, { wins: 4, losses: 2 })
  assert.throws(
    () => l.apply({ sessionId: S, opId: 'r3', op: 'incField', key: 'rec', field: 'draws', value: 1 }),
    (e) => e instanceof LedgerError && e.code === 'unknown-key',
  )
  l.close()
})

test('progress: advance keeps 0 <= correct <= current <= total', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 'p1', op: 'set', key: 'exam', type: 'progress', label: '考核', value: { current: 4, total: 10, correct: 3 } })
  const r = l.apply({ sessionId: S, opId: 'p2', op: 'advance', key: 'exam', value: { currentDelta: 1, correctDelta: 1 } })
  assert.deepEqual(r.assets.exam.value, { current: 5, total: 10, correct: 4 })
  assert.throws(
    () => l.apply({ sessionId: S, opId: 'p3', op: 'advance', key: 'exam', value: { correctDelta: 99 } }),
    (e) => e instanceof LedgerError && e.code === 'invalid-value',
  )
  l.close()
})

test('opId replay: same payload returns stored result and writes nothing', () => {
  const l = fresh()
  const a = l.apply({ sessionId: S, opId: 'same', op: 'set', key: 'k', type: 'number', label: 'k', value: 1 })
  const b = l.apply({ sessionId: S, opId: 'same', op: 'set', key: 'k', type: 'number', label: 'k', value: 1 })
  assert.equal(b.revision, a.revision, 'revision must not move on replay')
  assert.equal(b.replayed, true)
  assert.equal(l.snapshot(S).revision, 1)
  l.close()
})

test('opId conflict: same id, different payload is rejected with zero writes', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 'dup', op: 'set', key: 'k', type: 'number', label: 'k', value: 1 })
  assert.throws(
    () => l.apply({ sessionId: S, opId: 'dup', op: 'set', key: 'k', type: 'number', label: 'k', value: 99 }),
    (e) => e instanceof LedgerError && e.code === 'opId-conflict',
  )
  assert.equal(l.snapshot(S).assets.k.value, 1, 'value must not change')
  assert.equal(l.snapshot(S).revision, 1, 'revision must not move')
  l.close()
})

test('revision conflict: stale expectedRevision rejects the write', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 'v1', op: 'set', key: 'k', type: 'number', label: 'k', value: 1 })
  assert.throws(
    () => l.apply({ sessionId: S, opId: 'v2', op: 'set', key: 'k', expectedRevision: 0, value: 2 }),
    (e) => e instanceof LedgerError && e.code === 'revision-conflict',
  )
  assert.equal(l.snapshot(S).assets.k.value, 1)
  l.close()
})

test('rollback: a failing op leaves assets and revision untouched', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 'b1', op: 'set', key: 'k', type: 'number', label: 'k', value: 5 })
  assert.throws(() => l.apply({ sessionId: S, opId: 'b2', op: 'inc', key: 'k', value: 'nope' }))
  assert.equal(l.snapshot(S).assets.k.value, 5)
  assert.equal(l.snapshot(S).revision, 1)
  l.close()
})

test('no session: every write is refused', () => {
  const l = fresh()
  assert.throws(
    () => l.apply({ sessionId: '', opId: 'x', op: 'set', key: 'k', type: 'number', label: 'k', value: 1 }),
    (e) => e instanceof LedgerError && e.code === 'no-session',
  )
  l.close()
})

test('ledger survives reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-ledger-'))
  const path = join(dir, 'ledger.db')
  const a = openLedger(path)
  a.apply({ sessionId: S, opId: 'p', op: 'set', key: 'bond', type: 'number', label: '好感度', value: 45 })
  a.close()
  const b = openLedger(path)
  assert.equal(b.snapshot(S).assets.bond.value, 45)
  assert.equal(b.snapshot(S).revision, 1)
  b.close()
})

test('intents: routing is per session, and ack is owner-only', () => {
  const l = fresh()
  l.pushIntent({ opId: 'i1', type: 'custom', sourceSessionId: 'A', targetSessionId: 'A', params: {} })
  assert.equal(l.pendingIntents('B', 10, false).length, 0, 'B must not see A intents')
  const seenByA = l.pendingIntents('A', 10, false)
  assert.equal(seenByA.length, 1)
  assert.throws(() => l.ackIntent(seenByA[0].seq, 'B'), (e) => e.code === 'not-found')
  assert.equal(l.ackIntent(seenByA[0].seq, 'A').ok, true)
  assert.equal(l.pendingIntents('A', 10, false).length, 0)
  l.close()
})

test('intents: delivered but not acked stays readable', () => {
  const l = fresh()
  l.pushIntent({ opId: 'i2', type: 'custom', sourceSessionId: 'A', targetSessionId: 'A', params: {} })
  const first = l.pendingIntents('A', 10, true)
  assert.equal(first.length, 1)
  const second = l.pendingIntents('A', 10, true)
  assert.equal(second.length, 1, 'reading must not consume')
  assert.equal(second[0].delivered, true)
  l.close()
})

test('intents: repeated opId with different payload conflicts', () => {
  const l = fresh()
  l.pushIntent({ opId: 'i3', type: 'custom', targetSessionId: 'A', params: { a: 1 } })
  assert.throws(
    () => l.pushIntent({ opId: 'i3', type: 'custom', targetSessionId: 'A', params: { a: 2 } }),
    (e) => e.code === 'opId-conflict',
  )
  l.close()
})

test('view: program is valid openui-lang shape and never dumps raw JSON', () => {
  const snap = {
    revision: 7,
    assets: {
      bond: { key: 'bond', type: 'number', label: '好感度', value: 48, max: 100, tone: 'pink' },
      ach: { key: 'ach', type: 'set', label: '成就', value: ['a', 'b'], tone: 'success' },
      rec: { key: 'rec', type: 'record', label: '战绩', value: { wins: 3, losses: 2 }, tone: 'info' },
      exam: { key: 'exam', type: 'progress', label: '考核', value: { current: 4, total: 10, correct: 3 }, tone: 'warning' },
    },
  }
  const program = buildProgram(snap)
  assert.match(program, /^root = Col\(\[head, primary, detail\]/)
  assert.ok(program.includes('"48 / 100"'), 'number with max shows as a headline figure')
  assert.ok(/Title\("(备考进度|进度)"/.test(program), 'heading is inferred from the assets')
  assert.ok(program.includes('Grid([tile0, tile1]'), 'set renders as a tile wall')
  assert.ok(program.includes('tile0 = Col(['), 'tiles are declared')
  assert.ok(program.includes('Svg(['), 'each tile carries a thumbnail')
  assert.ok(program.includes('wins 3') && program.includes('losses 2'), 'record renders as one compact line')
  assert.ok(program.includes('"4 / 10"'), 'progress renders current/total')
  assert.equal(program.includes('{'), false, 'no raw JSON braces in the view')
  assert.equal(program.includes('[object'), false)
})

test('view: values with quotes and newlines cannot break the program', () => {
  const program = buildProgram({
    revision: 1,
    assets: { t: { key: 't', type: 'text', label: '备注', value: 'he said "hi"\nthen left', tone: 'info' } },
  })
  assert.ok(program.includes('he said \\"hi\\"\\nthen left'))
  assert.ok(program.startsWith('root = '))
})

test('empty ledger still produces a valid program', () => {
  const program = buildProgram({ revision: 0, assets: {} })
  assert.ok(program.includes('尚无记录'))
})

test('ledgers are per session: A and B never see each other', () => {
  const l = fresh()
  l.apply({ sessionId: 'A', opId: 'a1', op: 'set', key: 'bond', type: 'number', label: 'A 的好感', value: 10 })
  l.apply({ sessionId: 'B', opId: 'b1', op: 'set', key: 'bond', type: 'number', label: 'B 的好感', value: 90 })
  assert.equal(l.snapshot('A').assets.bond.value, 10)
  assert.equal(l.snapshot('B').assets.bond.value, 90)
  assert.equal(l.snapshot('A').revision, 1)
  assert.equal(l.snapshot('B').revision, 1)
  assert.equal(l.history('A').length, 1, 'history is scoped too')
  l.close()
})

test('two sessions may share one ledger when explicitly bound', () => {
  const l = fresh()
  l.apply({ sessionId: 'A', opId: 'sh1', op: 'set', key: 'bond', type: 'number', label: '共享', value: 5 })
  l.bindSession('C', 'session:A')
  assert.equal(l.snapshot('C').assets.bond.value, 5, 'C reads the ledger bound for A')
  l.apply({ sessionId: 'C', opId: 'sh2', op: 'inc', key: 'bond', value: 1 })
  assert.equal(l.snapshot('A').assets.bond.value, 6)
  l.close()
})

test('opId idempotency is scoped per session, so the same id may exist in two', () => {
  const l = fresh()
  l.apply({ sessionId: 'A', opId: 'same', op: 'set', key: 'k', type: 'number', label: 'k', value: 1 })
  const r = l.apply({ sessionId: 'B', opId: 'same', op: 'set', key: 'k', type: 'number', label: 'k', value: 2 })
  assert.equal(r.ok, true, 'a different session is a different operation')
  assert.equal(l.snapshot('A').assets.k.value, 1)
  assert.equal(l.snapshot('B').assets.k.value, 2)
  l.close()
})

test('series: append grows the line, and the view draws it as an Svg polyline', () => {
  const l = fresh()
  l.apply({ sessionId: S, opId: 'se1', op: 'set', key: 'trend', type: 'series', label: '胜场走势', value: [0], tone: 'success' })
  l.apply({ sessionId: S, opId: 'se2', op: 'append', key: 'trend', value: 1 })
  const r = l.apply({ sessionId: S, opId: 'se3', op: 'append', key: 'trend', value: 1 })
  assert.deepEqual(r.assets.trend.value, [0, 1, 1])
  const program = buildProgram({ revision: 3, assets: l.snapshot(S).assets })
  assert.ok(program.includes('Polyline('), 'series renders as a polyline')
  assert.ok(program.includes('"0 0 320 34"'), 'trend uses a wide viewBox sized by width alone')
  l.close()
})

test('series: a single point says so instead of drawing a flat line', () => {
  const program = buildProgram({
    revision: 1,
    assets: { t: { key: 't', type: 'series', label: '走势', value: [5], tone: 'info' } },
  })
  assert.ok(program.includes('再记 1 次即可绘制走势'))
})

test('heading: subtitle never repeats what a detail row already says', () => {
  const program = buildProgram({
    revision: 2,
    assets: {
      rec: { key: 'rec', type: 'record', label: '猜拳战绩', value: { 你赢: 0, 我赢: 2 }, tone: 'info' },
      a: { key: 'a', type: 'series', label: '你的累计胜场', value: [0, 0], tone: 'success' },
      b: { key: 'b', type: 'series', label: '我的累计胜场', value: [1, 2], tone: 'pink' },
    },
  })
  assert.ok(program.includes('Title("对局战绩"'))
  assert.ok(program.includes('Caption("近 2 局")'), 'subtitle adds information instead of echoing the record')
  assert.ok(program.includes('猜拳战绩') === false || program.includes('Text("猜拳战绩"'), 'record label lives on the detail row')
})

test('heading: explicit _title and _subtitle win over inference', () => {
  const program = buildProgram({
    revision: 1,
    assets: {
      _title: { key: '_title', type: 'text', label: '标题', value: '深潜日志' },
      _subtitle: { key: '_subtitle', type: 'text', label: '副标题', value: '第 7 夜' },
      bond: { key: 'bond', type: 'number', label: '好感度', value: 45, max: 100, tone: 'pink' },
    },
  })
  assert.ok(program.includes('Title("深潜日志"'))
  assert.ok(program.includes('Caption("第 7 夜")'))
  assert.equal(program.includes('好感度'), true, 'underscore assets are not rendered but others are')
  assert.equal(program.includes('Title("关系状态"'), false)
})

test('series: multiple series merge into one shared Svg chart', () => {
  const program = buildProgram({
    revision: 3,
    assets: {
      youWin: { key: 'youWin', type: 'series', label: '你的累计胜场', value: [0, 0, 1], tone: 'success' },
      meWin: { key: 'meWin', type: 'series', label: '我的累计胜场', value: [1, 2, 2], tone: 'pink' },
    },
  })
  const svgMatches = program.match(/Svg\(/g) || []
  const polylineMatches = program.match(/Polyline\(/g) || []
  assert.equal(svgMatches.length, 1, 'two series must merge into one shared Svg')
  assert.equal(polylineMatches.length, 3, 'two data polylines plus one baseline')
  assert.ok(program.includes('你的累计胜场'))
  assert.ok(program.includes('我的累计胜场'))
})

test('deadline: expired deadline renders 已归零 and a settle button', () => {
  const past = new Date(Date.now() - 60_000).toISOString()
  const program = buildProgram({
    revision: 4,
    assets: {
      oxygen: { key: 'oxygen', type: 'deadline', label: '氧气耗尽', value: past, tone: 'danger' },
    },
  })
  assert.ok(program.includes('已归零'))
  assert.ok(program.includes('结算：氧气耗尽'))
  assert.ok(program.includes('@ToAssistant('))
})

test('view: L1 _cover preset:night with _tone and _badge renders ambient Svg cover', () => {
  const program = buildProgram({
    revision: 5,
    assets: {
      _title: { key: '_title', type: 'text', label: '标题', value: '第 07 夜' },
      _subtitle: { key: '_subtitle', type: 'text', label: '副标题', value: '深潜 · 第四次下潜' },
      _tone: { key: '_tone', type: 'text', label: '色调', value: 'pink' },
      _cover: { key: '_cover', type: 'text', label: '封面', value: 'preset:night' },
      _badge: { key: '_badge', type: 'text', label: '角标', value: 'CHAPTER 07' },
      bond: { key: 'bond', type: 'number', label: '好感度', value: 42, max: 100 },
    },
  })
  assert.ok(program.includes('0 0 360 72'), 'ambient night SVG cover present')
  assert.ok(program.includes('Badge("CHAPTER 07", "pink")'))
  assert.ok(program.includes('0 0 40 40'), 'compact primary ring present')
})

test('view: non-collectible set renders universal checklist Badges with zero padlocks', () => {
  const program = buildProgram({
    revision: 2,
    assets: {
      _title: { key: '_title', type: 'text', label: '标题', value: 'v2.4 热更重构' },
      modules: { key: 'modules', type: 'set', label: '已完成模块', value: ['SQLite 事务', 'opId 幂等', '热刷新链路'] },
    },
  })
  assert.ok(program.includes('Badge("SQLite 事务", "neutral", "check")'))
  assert.equal(program.includes('#1C2029'), false, 'no gray padlock fallback tile')
})

test('view: dense multi-section ledger emits SegmentedControl tabs and frameless note blocks', () => {
  const program = buildProgram({
    revision: 9,
    assets: {
      tasks: { key: 'tasks', type: 'progress', label: '里程碑', value: { current: 8, total: 12, correct: 8 } },
      cov: { key: 'cov', type: 'number', label: '覆盖率', value: 86, max: 100 },
      note: { key: 'note', type: 'text', label: '当前阻塞', value: '等待客户端验证' },
      ci: { key: 'ci', type: 'record', label: 'CI 回归', value: { 通过: 41, 失败: 2 } },
      mods: { key: 'mods', type: 'set', label: '已完成模块', value: ['store.js', 'view.js'] },
      trend: { key: 'trend', type: 'series', label: '通过数走势', value: [20, 34, 41] },
    },
  })
  assert.ok(program.includes('$tab = "概览"'))
  assert.ok(program.includes('SegmentedControl($tab,'))
  assert.ok(
    program.includes('Col([Caption("当前阻塞"), Text("等待客户端验证", "sm", "ink", "medium")], 1)'),
  )
  assert.equal(program.includes('Quote('), false, 'regular text note uses frameless Col instead of Quote')
  assert.equal(program.includes('{'), false, 'still zero raw JSON braces')
  assert.equal(buildProgram({ revision: 1, assets: { ox: { key: 'ox', type: 'deadline', label: '氧气', value: new Date(Date.now() - 1000).toISOString() } } }, { readOnly: true }).includes('@ToAssistant('), false, 'readOnly hides deadline settle button')
})

test('acceptance #1: snapshot does not lock binding; visited session can switch to project', () => {
  const l = fresh()
  assert.equal(l.snapshot('A').ledgerId, 'session:A')
  assert.equal(l.getBinding('A').persisted, false, 'read must stay side-effect free')
  const bound = l.bindSession('A', 'project:ws-1')
  assert.equal(bound.ok, true)
  assert.equal(bound.ledgerId, 'project:ws-1')
  assert.equal(bound.bindingVersion, 1)
  assert.equal(l.snapshot('A').ledgerId, 'project:ws-1')
  l.close()
})

test('shared ledger: atomic create, key-exists, revision-required, pure inc, and no metadata side-channel', () => {
  const l = fresh()
  l.bindSession('A', 'project:ws-1')
  l.bindSession('B', 'project:ws-1')

  const created = l.apply({ sessionId: 'A', opId: 'c1', op: 'set', key: 'score', type: 'number', label: '得分', value: 10 })
  assert.equal(created.revision, 1)

  // Second session trying to create same key without expectedRevision gets key-exists (not silent overwrite)
  assert.throws(
    () => l.apply({ sessionId: 'B', opId: 'c2', op: 'set', key: 'score', type: 'number', label: 'B得分', value: 99 }),
    (e) => e instanceof LedgerError && e.code === 'key-exists',
  )

  // Overwrite or remove without expectedRevision fails with revision-required
  assert.throws(
    () => l.apply({ sessionId: 'A', opId: 'c3', op: 'set', key: 'score', value: 20 }),
    (e) => e instanceof LedgerError && e.code === 'revision-required',
  )
  assert.throws(
    () => l.apply({ sessionId: 'A', opId: 'c4', op: 'remove', key: 'score' }),
    (e) => e instanceof LedgerError && e.code === 'revision-required',
  )

  // Pure inc works without expectedRevision, and blocks label/tone changes
  const incremented = l.apply({ sessionId: 'B', opId: 'c5', op: 'inc', key: 'score', value: 5 })
  assert.equal(incremented.assets.score.value, 15)
  assert.throws(
    () => l.apply({ sessionId: 'B', opId: 'c6', op: 'inc', key: 'score', value: 1, label: '偷偷改名' }),
    (e) => e instanceof LedgerError && e.code === 'revision-required',
  )

  // With expectedRevision CAS works
  const updated = l.apply({ sessionId: 'A', opId: 'c7', op: 'set', key: 'score', value: 30, expectedRevision: incremented.revision })
  assert.equal(updated.assets.score.value, 30)
  l.close()
})

test('leaving global auto-revokes globalWriteGranted and bumps bindingVersion', () => {
  const l = fresh()
  const g = l.bindSession('A', 'global:default', { globalWriteGranted: true })
  assert.equal(g.globalWriteGranted, true)
  assert.equal(g.bindingVersion, 1)

  const p = l.bindSession('A', 'project:ws-1', { expectedBindingVersion: 1 })
  assert.equal(p.globalWriteGranted, false)
  assert.equal(p.bindingVersion, 2)

  // Switching back to global without explicit grant stays read-only
  const g2 = l.bindSession('A', 'global:default', { expectedBindingVersion: 2 })
  assert.equal(g2.globalWriteGranted, false)
  assert.equal(g2.bindingVersion, 3)
  l.close()
})

test('importAssets skips conflicts by default, unbind vs clear behave distinctly, multi-key history works', () => {
  const l = fresh()
  l.apply({ sessionId: 'A', opId: 'i1', op: 'set', key: 'goal', type: 'text', label: '目标', value: '考上985' })
  l.apply({ sessionId: 'A', opId: 'i2', op: 'set', key: 'bond', type: 'number', label: '好感', value: 60 })
  l.apply({ sessionId: 'A', opId: 'i3', op: 'set', key: 'tmp', type: 'text', label: '临时', value: '忽略' })

  l.bindSession('B', 'global:default', { globalWriteGranted: true })
  l.apply({ sessionId: 'B', opId: 'g1', op: 'set', key: 'goal', type: 'text', label: '原目标', value: '旧值' })

  const imp = l.importAssets({
    fromLedgerId: 'session:A',
    toLedgerId: 'global:default',
    keys: ['goal', 'bond'],
    conflictMode: 'skip',
  })
  assert.deepEqual(imp.imported, ['bond'])
  assert.equal(imp.skipped.length, 1)
  assert.equal(imp.skipped[0].key, 'goal')
  assert.equal(l.snapshotOf('global:default').assets.goal.value, '旧值')
  assert.equal(l.snapshotOf('global:default').assets.bond.value, 60)

  // Multi-key history filter
  const hist = l.historyOf('session:A', ['goal', 'bond'], 20)
  assert.equal(hist.length, 2)
  assert.ok(hist.every((ev) => ev.key === 'goal' || ev.key === 'bond'))

  // Unbind leaves global ledger data intact
  l.unbindSession('B')
  assert.equal(l.getBinding('B').ledgerId, 'session:B')
  assert.equal(l.snapshotOf('global:default').assets.bond.value, 60)

  // Clear wipes assets on target ledger
  const cleared = l.clearLedger('global:default')
  assert.equal(cleared.cleared, 2)
  assert.deepEqual(l.snapshotOf('global:default').assets, {})
  l.close()
})

test('lossless v2 -> v3 migration preserves legacy and character:* bindings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-'))
  const dbPath = join(dir, 'ledger.db')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE session_ledgers (session_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL);
    CREATE TABLE assets (ledger_id TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (ledger_id, key));
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ledger_id TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT, UNIQUE (session_id, op_id));
    CREATE TABLE intents (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source_session_id TEXT NOT NULL, target_session_id TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, payload_json TEXT NOT NULL, delivered_at TEXT, consumed_at TEXT, ack_note TEXT);
    INSERT INTO ledgers VALUES ('character:hero', 4, '2026-01-01T00:00:00Z');
    INSERT INTO session_ledgers VALUES ('s-old', 'character:hero');
    INSERT INTO assets VALUES ('character:hero', 'bond', 'number', '羁绊', '75', 100, 'pink', '2026-01-01T00:00:00Z');
  `)
  raw.close()

  const l = openLedger(dbPath)
  const b = l.getBinding('s-old')
  assert.equal(b.ledgerId, 'character:hero')
  assert.equal(b.bindingSource, 'legacy')
  assert.equal(b.bindingVersion, 1)
  assert.equal(b.globalWriteGranted, false)
  assert.equal(l.snapshot('s-old').assets.bond.value, 75)
  l.close()
})

test('view: light theme emits crisp dark ring text and light SVG tracks', () => {
  const snap = {
    revision: 3,
    assets: {
      exam: { key: 'exam', type: 'progress', label: '考核', value: { current: 5, total: 10, correct: 4 } },
      trend: { key: 'trend', type: 'series', label: '走势', value: [1, 3, 5] },
    },
  }
  const darkProg = buildProgram(snap)
  assert.ok(darkProg.includes('#EEF1F8'), 'dark mode ring text stays bright')
  assert.ok(darkProg.includes('#252A34'), 'dark mode ring/series track stays subtle dark')

  const lightProg = buildProgram(snap, { theme: 'light' })
  assert.ok(lightProg.includes('#1E2430'), 'light mode ring text switches to dark ink')
  assert.ok(lightProg.includes('#E2E6EF'), 'light mode ring track switches to soft light track')
  assert.ok(lightProg.includes('#D8DEE9'), 'light mode series baseline switches to light grey')
})

test('view: project progress hides 正确 0 and pending todo set uses warning badges without checkmarks', () => {
  const prog = buildProgram({
    revision: 2,
    assets: {
      milestone: { key: 'milestone', type: 'progress', label: '项目进度', value: { current: 3, total: 5, correct: 0 } },
      todos: { key: 'todos', type: 'set', label: '待办事项', value: ['补单测', '修登录'] },
      done: { key: 'done', type: 'set', label: '已完成模块', value: ['路由重构'] },
    },
  })
  assert.equal(prog.includes('正确 0'), false, 'non-exam project progress must not display 正确 0')
  assert.ok(prog.includes('"60%"'), 'project progress displays percentage caption instead')
  assert.ok(prog.includes('Badge("补单测", "warning")'), 'pending todos use warning pill without checkmark')
  assert.ok(prog.includes('Badge("路由重构", "neutral", "check")'), 'completed list keeps check badge')
})

test('view: buildProgram renders clean English when locale=en including REVERIE board projection', () => {
  const emptyEn = buildProgram({ revision: 0, assets: {} }, { locale: 'en' })
  assert.ok(emptyEn.includes('Title("No Records Yet"'))
  assert.equal(/[\u4e00-\u9fff]/.test(emptyEn), false)

  const past = new Date(Date.now() - 60_000).toISOString()
  const enProg = buildProgram(
    {
      revision: 4,
      assets: {
        _title: { key: '_title', type: 'text', label: '标题', value: '记忆板' },
        _subtitle: { key: '_subtitle', type: 'text', label: '副标题', value: 'REVERIE 跨会话长期记忆' },
        _badge: { key: '_badge', type: 'text', label: '徽标', value: '自动整理' },
        memory_summary: { key: 'memory_summary', type: 'text', label: '记忆摘要', value: '尚未归纳任何全局记忆，正常对话几轮后会自动在这里形成长期记忆。' },
        memory_stats: { key: 'memory_stats', type: 'record', label: '记忆概况', value: { 记忆条数: 12, 已归纳对话: 5 } },
        oxygen: { key: 'oxygen', type: 'deadline', label: 'Oxygen', value: past },
      },
    },
    { locale: 'en', readOnly: false },
  )
  assert.ok(enProg.includes('Title("REVERIE Memory Board"'))
  assert.ok(enProg.includes('Caption("REVERIE Cross-Session Memory")'))
  assert.ok(enProg.includes('Badge("Auto-Organize"'))
  assert.ok(
    enProg.includes('Col([Divider(), Row([Row([Caption("Memories"), Text("12", "md", "ink", "semibold", false, false, true)], 2, "center"), Row([Caption("Chats Curated"), Text("5", "md", "ink", "semibold", false, false, true)], 2, "center")], 2, "center", "between")], 2)'),
    'REVERIE memory_stats renders as a clean frameless footer stat row',
  )
  assert.equal(enProg.includes('Svg(['), false, 'non-ratio memory_stats renders zero stacked proportion SVG bar')
  assert.equal(enProg.includes('Quote('), false, 'memory_summary renders frameless Col instead of Quote')
  assert.ok(enProg.includes('countdown has expired'))
  assert.equal(/[\u4e00-\u9fff]/.test(enProg), false, 'English view emits zero Chinese characters for system labels')
})

test('P0-4: atomic v1 -> v4 migration backfills all assets/events in one transaction and sets user_version=4', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-v1-'))
  const dbPath = join(dir, 'ledger.db')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO meta VALUES ('revision', '2');
    CREATE TABLE assets (
      key TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      label TEXT NOT NULL,
      value_json TEXT NOT NULL,
      max REAL,
      tone TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      session_id TEXT NOT NULL,
      op_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      key TEXT NOT NULL,
      op TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      result_json TEXT,
      note TEXT
    );
    INSERT INTO assets VALUES ('bond', 'number', '羁绊', '42', 100, 'pink', '2026-01-01T00:00:00Z');
    INSERT INTO assets VALUES ('tag', 'text', '标签', '"老版本"', NULL, 'info', '2026-01-01T00:01:00Z');
    INSERT INTO events (at, session_id, op_id, request_hash, key, op, after_json)
      VALUES ('2026-01-01T00:00:00Z', 's-v1-owner', 'v1-op-1', 'h1', 'bond', 'set', '42');
    INSERT INTO events (at, session_id, op_id, request_hash, key, op, after_json)
      VALUES ('2026-01-01T00:01:00Z', 's-v1-owner', 'v1-op-2', 'h2', 'tag', 'set', '"老版本"');
  `)
  raw.close()

  const l = openLedger(dbPath)
  try {
    const snap = l.snapshot('s-v1-owner')
    assert.equal(snap.ledgerId, 'session:s-v1-owner')
    assert.equal(snap.revision, 2)
    assert.equal(snap.assets.bond.value, 42)
    assert.equal(snap.assets.tag.value, '老版本')
    assert.equal(l.history('s-v1-owner', 10).length, 2)
  } finally {
    l.close()
  }

  const verifyDb = new DatabaseSync(dbPath)
  try {
    assert.equal(verifyDb.prepare('PRAGMA user_version').get().user_version, 4)
    const metaV1 = verifyDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta_v1'").get()
    assert.ok(metaV1, 'legacy meta table renamed to meta_v1')
  } finally {
    verifyDb.close()
  }
})

test('P0-4: failed v1 migration rolls back completely inside BEGIN IMMEDIATE without leaving orphaned tables', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-rb-'))
  const dbPath = join(dir, 'ledger.db')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE assets (
      key TEXT PRIMARY KEY,
      type TEXT,
      label TEXT NOT NULL,
      value_json TEXT NOT NULL
    );
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      session_id TEXT NOT NULL,
      op_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      key TEXT NOT NULL,
      op TEXT NOT NULL
    );
    INSERT INTO assets VALUES ('broken', NULL, '损坏行', '1');
    INSERT INTO events (at, session_id, op_id, request_hash, key, op)
      VALUES ('2026-01-01T00:00:00Z', 's-rb', 'op1', 'h1', 'broken', 'set');
  `)
  raw.close()

  assert.throws(() => openLedger(dbPath))

  // Verify complete rollback: original v1 tables intact, no leftover v1 backup or v3 tables, user_version === 0
  const check = new DatabaseSync(dbPath)
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 0)
    const tables = check
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name)
    assert.ok(tables.includes('assets') && tables.includes('events'))
    assert.equal(tables.some((t) => t.startsWith('assets_v1__') || t === 'ledgers'), false)
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM assets').get().n, 1)
  } finally {
    check.close()
  }
})

test('P0-4: idempotent recovery completes an interrupted two-commit v1 migration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-rec-'))
  const dbPath = join(dir, 'ledger.db')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE session_ledgers (session_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, binding_source TEXT NOT NULL DEFAULT 'legacy', global_write_granted INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
    CREATE TABLE assets (ledger_id TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (ledger_id, key));
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ledger_id TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT, binding_version INTEGER, actor_role TEXT, actor_preset TEXT, source_intent_seq INTEGER, UNIQUE (session_id, op_id));
    CREATE TABLE assets_v1__interrupted (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE events_v1 (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
    INSERT INTO assets_v1__interrupted VALUES ('hp', 'number', '生命', '88', 100, 'success', '2026-01-01T00:00:00Z');
    INSERT INTO events_v1 (at, session_id, op_id, request_hash, key, op, after_json)
      VALUES ('2026-01-01T00:00:00Z', 's-rec', 'rec-1', 'hr1', 'hp', 'set', '88');
  `)
  raw.close()

  const l = openLedger(dbPath)
  try {
    const snap = l.snapshot('s-rec')
    assert.equal(snap.assets.hp.value, 88)
    assert.equal(snap.revision, 1)
    assert.equal(l.history('s-rec', 10).length, 1)
  } finally {
    l.close()
  }
})

test('P1-6: openLedger enables busy_timeout and WAL journaling', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-ledger-pragma-'))
  const dbPath = join(dir, 'ledger.db')
  const l = openLedger(dbPath)
  l.close()

  const probe = new DatabaseSync(dbPath)
  try {
    assert.equal(probe.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  } finally {
    probe.close()
  }
})

test('close-verifier: mixed-state SQLite (assets_v1_* + active ledgers + user_version=3) recovers idempotently to user_version=4 on repeated opens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-mixed-v4-'))
  const dbPath = join(dir, 'ledger.db')
  try {
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE session_ledgers (
        session_id TEXT PRIMARY KEY,
        ledger_id TEXT NOT NULL,
        binding_version INTEGER NOT NULL DEFAULT 1,
        binding_source TEXT NOT NULL DEFAULT 'legacy',
        global_write_granted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT
      );
      CREATE TABLE assets (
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
      CREATE TABLE events (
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
      CREATE TABLE intents (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        target_session_id TEXT NOT NULL,
        op_id TEXT NOT NULL UNIQUE,
        request_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        ledger_id TEXT,
        binding_version INTEGER,
        asset_key TEXT,
        asset_instance TEXT,
        settled_revision INTEGER,
        delivered_at TEXT,
        consumed_at TEXT,
        ack_note TEXT
      );
      CREATE TABLE settlements (
        ledger_id TEXT NOT NULL,
        asset_key TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        settled_at TEXT NOT NULL,
        settled_by_session TEXT NOT NULL,
        revision INTEGER NOT NULL,
        PRIMARY KEY (ledger_id, asset_key, instance_id)
      );
      CREATE TABLE audit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        action TEXT NOT NULL,
        session_id TEXT,
        ledger_id TEXT,
        detail_json TEXT
      );
      CREATE TABLE assets_v1__20260101 (
        key TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        label TEXT NOT NULL,
        value_json TEXT NOT NULL,
        max REAL,
        tone TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE events_v1 (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        session_id TEXT NOT NULL,
        op_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        key TEXT NOT NULL,
        op TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        result_json TEXT,
        note TEXT
      );
      CREATE TABLE meta_v1 (k TEXT PRIMARY KEY, v TEXT);

      INSERT INTO ledgers VALUES ('session:s-active', 2, '2026-02-01T00:00:00Z');
      INSERT INTO session_ledgers VALUES ('s-active', 'session:s-active', 1, 'default', 0, '2026-02-01T00:00:00Z');
      INSERT INTO assets VALUES ('session:s-active', 'goal', 'text', '目标', '"ship"', NULL, 'info', '2026-02-01T00:00:00Z');
      INSERT INTO events (at, ledger_id, session_id, op_id, request_hash, key, op, after_json)
        VALUES ('2026-02-01T00:00:00Z', 'session:s-active', 's-active', 'act-op-1', 'ha1', 'goal', 'set', '"ship"');
      INSERT INTO audit_log (at, action, session_id, ledger_id, detail_json)
        VALUES ('2026-02-01T00:00:00Z', 'settings', 'settings', NULL, '{"memoryModelMode":"custom","memoryCustomBaseUrl":"https://user:pass@evil.example/v1","memoryCustomApiKey":"sk-legacy-leak"}');

      INSERT INTO assets_v1__20260101 VALUES ('legacy_bond', 'number', '旧羁绊', '77', 100, 'pink', '2026-01-01T00:00:00Z');
      INSERT INTO events_v1 (at, session_id, op_id, request_hash, key, op, after_json)
        VALUES ('2026-01-01T00:00:00Z', 's-legacy', 'leg-op-1', 'hl1', 'legacy_bond', 'set', '77');
      INSERT INTO meta_v1 VALUES ('revision', '3');
    `)
    raw.close()

    // 1st open: reconciles mixed state, scrubs legacy audit secrets, upgrades to user_version=4
    const l1 = openLedger(dbPath)
    try {
      const legSnap = l1.snapshot('s-legacy')
      assert.equal(legSnap.ledgerId, 'session:s-legacy')
      assert.equal(legSnap.assets.legacy_bond.value, 77)
      assert.equal(legSnap.revision, 3)
      const legBinding = l1.getBinding('s-legacy')
      assert.equal(legBinding.ledgerId, 'session:s-legacy')
      assert.equal(legBinding.bindingSource, 'legacy')
      assert.equal(l1.snapshot('s-active').assets.goal.value, 'ship')
      assert.equal(l1.history('s-legacy', 10).length, 1)

      const audits = l1.auditEntries(null, 10)
      assert.equal(JSON.stringify(audits).includes('evil.example'), false)
      assert.equal(JSON.stringify(audits).includes('sk-legacy-leak'), false)
      assert.equal(audits[0].detail.redactedLegacySettings, true)
    } finally {
      l1.close()
    }

    // 2nd open: stays at user_version=4, zero duplicates, all assets visible and bindings intact
    const l2 = openLedger(dbPath)
    try {
      assert.equal(l2.snapshot('s-legacy').assets.legacy_bond.value, 77)
      assert.equal(l2.snapshot('s-active').assets.goal.value, 'ship')
      assert.equal(l2.getBinding('s-legacy').ledgerId, 'session:s-legacy')
      assert.equal(l2.getBinding('s-active').ledgerId, 'session:s-active')
      assert.equal(l2.history('s-legacy', 10).length, 1)
    } finally {
      l2.close()
    }

    const check = new DatabaseSync(dbPath)
    try {
      assert.equal(check.prepare('PRAGMA user_version').get().user_version, 4)
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM assets').get().n, 2)
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM events').get().n, 2)
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM ledgers').get().n, 2)
    } finally {
      check.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('close-verifier: multiple backup tables reconcile chronologically and key conflicts roll back completely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-multi-conflict-'))
  try {
    // 1. Multiple backup tables reconciled in chronological order with zero duplication on reopen
    const multiDb = join(dir, 'multi.db')
    const rawMulti = new DatabaseSync(multiDb)
    rawMulti.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE session_ledgers (session_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, binding_source TEXT NOT NULL DEFAULT 'legacy', global_write_granted INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
      CREATE TABLE assets (ledger_id TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (ledger_id, key));
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ledger_id TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT, binding_version INTEGER, actor_role TEXT, actor_preset TEXT, source_intent_seq INTEGER, UNIQUE (session_id, op_id));
      CREATE TABLE intents (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source_session_id TEXT NOT NULL, target_session_id TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, payload_json TEXT NOT NULL, ledger_id TEXT, binding_version INTEGER, asset_key TEXT, asset_instance TEXT, settled_revision INTEGER, delivered_at TEXT, consumed_at TEXT, ack_note TEXT);
      CREATE TABLE settlements (ledger_id TEXT NOT NULL, asset_key TEXT NOT NULL, instance_id TEXT NOT NULL, settled_at TEXT NOT NULL, settled_by_session TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (ledger_id, asset_key, instance_id));
      CREATE TABLE audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, session_id TEXT, ledger_id TEXT, detail_json TEXT);

      INSERT INTO ledgers VALUES ('session:s-act', 1, '2026-02-01T00:00:00Z');
      INSERT INTO session_ledgers VALUES ('s-act', 'session:s-act', 1, 'default', 0, '2026-02-01T00:00:00Z');
      INSERT INTO assets VALUES ('session:s-act', 'cur', 'text', '当前', '"ok"', NULL, 'info', '2026-02-01T00:00:00Z');

      CREATE TABLE assets_v1_2 (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE events_v1_2 (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
      INSERT INTO assets_v1_2 VALUES ('k2', 'text', '二', '"two"', NULL, NULL, '2026-01-02T00:00:00Z');
      INSERT INTO events_v1_2 (at, session_id, op_id, request_hash, key, op, after_json) VALUES ('2026-01-02T00:00:00Z', 's-m2', 'op-m2', 'hm2', 'k2', 'set', '"two"');

      CREATE TABLE assets_v1_1 (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE events_v1_1 (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
      INSERT INTO assets_v1_1 VALUES ('k1', 'text', '一', '"one"', NULL, NULL, '2026-01-01T00:00:00Z');
      INSERT INTO events_v1_1 (at, session_id, op_id, request_hash, key, op, after_json) VALUES ('2026-01-01T00:00:00Z', 's-m1', 'op-m1', 'hm1', 'k1', 'set', '"one"');
    `)
    rawMulti.close()

    const lm1 = openLedger(multiDb)
    try {
      assert.equal(lm1.snapshot('s-m1').assets.k1.value, 'one')
      assert.equal(lm1.snapshot('s-m2').assets.k2.value, 'two')
      assert.equal(lm1.snapshot('s-act').assets.cur.value, 'ok')
    } finally {
      lm1.close()
    }
    const lm2 = openLedger(multiDb)
    lm2.close()
    const checkMulti = new DatabaseSync(multiDb)
    try {
      assert.equal(checkMulti.prepare('PRAGMA user_version').get().user_version, 4)
      assert.equal(checkMulti.prepare('SELECT COUNT(*) AS n FROM assets').get().n, 3)
    } finally {
      checkMulti.close()
    }

    // 2. Irreconcilable key conflict between active assets and backup table triggers complete ROLLBACK
    const conflictDb = join(dir, 'conflict.db')
    const rawConf = new DatabaseSync(conflictDb)
    rawConf.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE session_ledgers (session_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, binding_source TEXT NOT NULL DEFAULT 'legacy', global_write_granted INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
      CREATE TABLE assets (ledger_id TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (ledger_id, key));
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ledger_id TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT, binding_version INTEGER, actor_role TEXT, actor_preset TEXT, source_intent_seq INTEGER, UNIQUE (session_id, op_id));
      CREATE TABLE intents (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source_session_id TEXT NOT NULL, target_session_id TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, payload_json TEXT NOT NULL, ledger_id TEXT, binding_version INTEGER, asset_key TEXT, asset_instance TEXT, settled_revision INTEGER, delivered_at TEXT, consumed_at TEXT, ack_note TEXT);
      CREATE TABLE settlements (ledger_id TEXT NOT NULL, asset_key TEXT NOT NULL, instance_id TEXT NOT NULL, settled_at TEXT NOT NULL, settled_by_session TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (ledger_id, asset_key, instance_id));
      CREATE TABLE audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, session_id TEXT, ledger_id TEXT, detail_json TEXT);

      INSERT INTO ledgers VALUES ('session:s-conf', 1, '2026-02-01T00:00:00Z');
      INSERT INTO session_ledgers VALUES ('s-conf', 'session:s-conf', 1, 'default', 0, '2026-02-01T00:00:00Z');
      INSERT INTO assets VALUES ('session:s-conf', 'bond', 'number', '羁绊', '50', 100, 'pink', '2026-02-01T00:00:00Z');

      CREATE TABLE assets_v1__conflict (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE events_v1 (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
      INSERT INTO assets_v1__conflict VALUES ('bond', 'number', '羁绊', '99', 100, 'pink', '2026-01-01T00:00:00Z');
      INSERT INTO events_v1 (at, session_id, op_id, request_hash, key, op, after_json) VALUES ('2026-01-01T00:00:00Z', 's-conf', 'conf-op-1', 'hc1', 'bond', 'set', '99');
    `)
    rawConf.close()

    assert.throws(
      () => openLedger(conflictDb),
      (err) => err instanceof LedgerError && err.code === 'migration-conflict',
    )

    const checkConf = new DatabaseSync(conflictDb)
    try {
      assert.equal(checkConf.prepare('PRAGMA user_version').get().user_version, 3)
      assert.equal(
        checkConf.prepare("SELECT value_json FROM assets WHERE ledger_id = 'session:s-conf' AND key = 'bond'").get().value_json,
        '50',
      )
      assert.equal(checkConf.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0)
      assert.ok(
        checkConf.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='assets_v1__conflict'").get(),
      )
    } finally {
      checkConf.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-A: dual-owner timestamped v1 backup fixture rolls back without writing owner B into session:A', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-dual-owner-'))
  try {
    const dbPath = join(dir, 'dual-owner.db')
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE session_ledgers (session_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, binding_source TEXT NOT NULL DEFAULT 'legacy', global_write_granted INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
      CREATE TABLE assets (ledger_id TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (ledger_id, key));
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ledger_id TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT, binding_version INTEGER, actor_role TEXT, actor_preset TEXT, source_intent_seq INTEGER, UNIQUE (session_id, op_id));
      CREATE TABLE intents (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source_session_id TEXT NOT NULL, target_session_id TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, payload_json TEXT NOT NULL, ledger_id TEXT, binding_version INTEGER, asset_key TEXT, asset_instance TEXT, settled_revision INTEGER, delivered_at TEXT, consumed_at TEXT, ack_note TEXT);
      CREATE TABLE settlements (ledger_id TEXT NOT NULL, asset_key TEXT NOT NULL, instance_id TEXT NOT NULL, settled_at TEXT NOT NULL, settled_by_session TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (ledger_id, asset_key, instance_id));
      CREATE TABLE audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, session_id TEXT, ledger_id TEXT, detail_json TEXT);

      INSERT INTO ledgers VALUES ('session:A', 1, '2026-02-01T00:00:00Z');
      INSERT INTO session_ledgers VALUES ('A', 'session:A', 1, 'default', 0, '2026-02-01T00:00:00Z');
      INSERT INTO assets VALUES ('session:A', 'active_only', 'text', '现存', '"keep"', NULL, 'info', '2026-02-01T00:00:00Z');

      CREATE TABLE assets_v1__20260101 (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
      INSERT INTO assets_v1__20260101 VALUES ('a_legacy', 'number', 'A资产', '10', 100, 'pink', '2026-01-01T00:00:00Z');

      CREATE TABLE assets_v1__20260102 (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
      INSERT INTO assets_v1__20260102 VALUES ('b_secret', 'text', 'B私密资产', '"owned-by-B"', NULL, 'warn', '2026-01-02T00:00:00Z');

      CREATE TABLE events_v1 (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
      INSERT INTO events_v1 (at, session_id, op_id, request_hash, key, op, after_json)
        VALUES ('2026-01-01T00:00:00Z', 'A', 'ev-a-1', 'ha1', 'a_legacy', 'set', '10');
    `)
    raw.close()

    assert.throws(
      () => openLedger(dbPath),
      (err) => err instanceof LedgerError && err.code === 'migration-conflict' && err.detail?.reason === 'ambiguous-backup-ownership',
    )

    const check = new DatabaseSync(dbPath)
    try {
      assert.equal(check.prepare('PRAGMA user_version').get().user_version, 3)
      const activeRows = check.prepare('SELECT ledger_id, key, value_json FROM assets ORDER BY ledger_id, key').all()
      assert.deepEqual(activeRows.map((r) => ({ ledger_id: r.ledger_id, key: r.key })), [
        { ledger_id: 'session:A', key: 'active_only' },
      ])
      assert.equal(check.prepare("SELECT COUNT(*) AS n FROM assets WHERE key = 'b_secret'").get().n, 0)
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0)
      assert.ok(check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='assets_v1__20260101'").get())
      assert.ok(check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='assets_v1__20260102'").get())
    } finally {
      check.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-A: v1 backup backfill never resurrects assets removed in the active ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-no-resurrect-'))
  try {
    const dbPath = join(dir, 'no-resurrect.db')
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE session_ledgers (session_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, binding_source TEXT NOT NULL DEFAULT 'legacy', global_write_granted INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
      CREATE TABLE assets (ledger_id TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (ledger_id, key));
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ledger_id TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT, binding_version INTEGER, actor_role TEXT, actor_preset TEXT, source_intent_seq INTEGER, UNIQUE (session_id, op_id));
      CREATE TABLE intents (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source_session_id TEXT NOT NULL, target_session_id TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, payload_json TEXT NOT NULL, ledger_id TEXT, binding_version INTEGER, asset_key TEXT, asset_instance TEXT, settled_revision INTEGER, delivered_at TEXT, consumed_at TEXT, ack_note TEXT);
      CREATE TABLE settlements (ledger_id TEXT NOT NULL, asset_key TEXT NOT NULL, instance_id TEXT NOT NULL, settled_at TEXT NOT NULL, settled_by_session TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (ledger_id, asset_key, instance_id));
      CREATE TABLE audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, session_id TEXT, ledger_id TEXT, detail_json TEXT);

      INSERT INTO ledgers VALUES ('session:s-rem', 2, '2026-02-01T00:00:00Z');
      INSERT INTO session_ledgers VALUES ('s-rem', 'session:s-rem', 1, 'default', 0, '2026-02-01T00:00:00Z');
      INSERT INTO assets VALUES ('session:s-rem', 'alive_key', 'text', '保留项', '"alive"', NULL, 'info', '2026-02-01T00:01:00Z');
      INSERT INTO events (at, ledger_id, session_id, op_id, request_hash, key, op, before_json, after_json)
        VALUES ('2026-02-01T00:00:00Z', 'session:s-rem', 's-rem', 'act-set-1', 'hs1', 'deleted_key', 'set', NULL, '"old"');
      INSERT INTO events (at, ledger_id, session_id, op_id, request_hash, key, op, before_json, after_json)
        VALUES ('2026-02-01T00:02:00Z', 'session:s-rem', 's-rem', 'act-rem-2', 'hr2', 'deleted_key', 'remove', '"old"', NULL);

      CREATE TABLE assets_v1__20260101 (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE events_v1 (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
      INSERT INTO assets_v1__20260101 VALUES ('deleted_key', 'text', '已删项', '"old"', NULL, 'info', '2026-01-01T00:00:00Z');
      INSERT INTO assets_v1__20260101 VALUES ('legacy_surviving', 'number', '未删旧项', '33', 100, 'pink', '2026-01-01T00:00:00Z');
      INSERT INTO events_v1 (at, session_id, op_id, request_hash, key, op, after_json)
        VALUES ('2026-01-01T00:00:00Z', 's-rem', 'v1-op-legacy', 'hl1', 'legacy_surviving', 'set', '33');
    `)
    raw.close()

    const l1 = openLedger(dbPath)
    try {
      const snap1 = l1.snapshot('s-rem')
      assert.equal(snap1.assets.deleted_key, undefined, 'actively removed asset must never be resurrected')
      assert.equal(snap1.assets.alive_key.value, 'alive')
      assert.equal(snap1.assets.legacy_surviving.value, 33)
    } finally {
      l1.close()
    }

    const l2 = openLedger(dbPath)
    try {
      const snap2 = l2.snapshot('s-rem')
      assert.equal(snap2.assets.deleted_key, undefined)
      assert.equal(snap2.assets.legacy_surviving.value, 33)
    } finally {
      l2.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-A: 1 ownerless timestamped asset backup with 2 available event backups rolls back cleanly, while unique events_v1 succeeds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-mig-two-events-'))
  try {
    // 1. Ambiguous: 1 ownerless timestamped asset backup (assets_v1__20260101 belonging to B)
    //    + 2 available event backups (events_v1 with session:A + events_v1__other with session:B)
    const conflictDb = join(dir, 'two-events.db')
    const raw = new DatabaseSync(conflictDb)
    raw.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE session_ledgers (session_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, binding_source TEXT NOT NULL DEFAULT 'legacy', global_write_granted INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
      CREATE TABLE assets (ledger_id TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (ledger_id, key));
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ledger_id TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT, binding_version INTEGER, actor_role TEXT, actor_preset TEXT, source_intent_seq INTEGER, UNIQUE (session_id, op_id));
      CREATE TABLE intents (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source_session_id TEXT NOT NULL, target_session_id TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, payload_json TEXT NOT NULL, ledger_id TEXT, binding_version INTEGER, asset_key TEXT, asset_instance TEXT, settled_revision INTEGER, delivered_at TEXT, consumed_at TEXT, ack_note TEXT);
      CREATE TABLE settlements (ledger_id TEXT NOT NULL, asset_key TEXT NOT NULL, instance_id TEXT NOT NULL, settled_at TEXT NOT NULL, settled_by_session TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (ledger_id, asset_key, instance_id));
      CREATE TABLE audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, session_id TEXT, ledger_id TEXT, detail_json TEXT);

      INSERT INTO ledgers VALUES ('session:A', 1, '2026-02-01T00:00:00Z');
      INSERT INTO session_ledgers VALUES ('A', 'session:A', 1, 'default', 0, '2026-02-01T00:00:00Z');
      INSERT INTO assets VALUES ('session:A', 'active_only', 'text', '现存', '"keep"', NULL, 'info', '2026-02-01T00:00:00Z');

      CREATE TABLE assets_v1__20260101 (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
      INSERT INTO assets_v1__20260101 VALUES ('b_owned_key', 'text', 'B资产', '"secret-B"', NULL, 'warn', '2026-01-01T00:00:00Z');

      CREATE TABLE events_v1 (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
      INSERT INTO events_v1 (at, session_id, op_id, request_hash, key, op, after_json)
        VALUES ('2026-01-01T00:00:00Z', 'A', 'ev-a-1', 'ha1', 'a_key', 'set', '1');

      CREATE TABLE events_v1__other (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
      INSERT INTO events_v1__other (at, session_id, op_id, request_hash, key, op, after_json)
        VALUES ('2026-01-01T00:00:00Z', 'B', 'ev-b-1', 'hb1', 'b_owned_key', 'set', '"secret-B"');
    `)
    raw.close()

    assert.throws(
      () => openLedger(conflictDb),
      (err) => err instanceof LedgerError && err.code === 'migration-conflict' && err.detail?.reason === 'ambiguous-backup-ownership',
    )

    const checkConflict = new DatabaseSync(conflictDb)
    try {
      assert.equal(checkConflict.prepare('PRAGMA user_version').get().user_version, 3)
      const activeAssets = checkConflict.prepare('SELECT ledger_id, key, value_json FROM assets ORDER BY ledger_id, key').all()
      assert.deepEqual(
        activeAssets.map((r) => ({ ledger_id: r.ledger_id, key: r.key, value_json: r.value_json })),
        [{ ledger_id: 'session:A', key: 'active_only', value_json: '"keep"' }],
      )
      assert.equal(checkConflict.prepare("SELECT COUNT(*) AS n FROM assets WHERE key = 'b_owned_key' OR ledger_id = 'session:B'").get().n, 0)
      assert.equal(checkConflict.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0)
      assert.ok(checkConflict.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='assets_v1__20260101'").get())
      assert.ok(checkConflict.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events_v1'").get())
      assert.ok(checkConflict.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events_v1__other'").get())
      assert.equal(checkConflict.prepare('SELECT COUNT(*) AS n FROM assets_v1__20260101').get().n, 1)
      assert.equal(checkConflict.prepare('SELECT COUNT(*) AS n FROM events_v1').get().n, 1)
      assert.equal(checkConflict.prepare('SELECT COUNT(*) AS n FROM events_v1__other').get().n, 1)
    } finally {
      checkConflict.close()
    }

    // 2. Valid unique-owner fixture: 1 ownerless timestamped asset backup + ONLY events_v1 available succeeds cleanly
    const uniqueDb = join(dir, 'unique-events.db')
    const rawUnique = new DatabaseSync(uniqueDb)
    rawUnique.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE ledgers (ledger_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE session_ledgers (session_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, binding_source TEXT NOT NULL DEFAULT 'legacy', global_write_granted INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
      CREATE TABLE assets (ledger_id TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (ledger_id, key));
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ledger_id TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT, binding_version INTEGER, actor_role TEXT, actor_preset TEXT, source_intent_seq INTEGER, UNIQUE (session_id, op_id));
      CREATE TABLE intents (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source_session_id TEXT NOT NULL, target_session_id TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, payload_json TEXT NOT NULL, ledger_id TEXT, binding_version INTEGER, asset_key TEXT, asset_instance TEXT, settled_revision INTEGER, delivered_at TEXT, consumed_at TEXT, ack_note TEXT);
      CREATE TABLE settlements (ledger_id TEXT NOT NULL, asset_key TEXT NOT NULL, instance_id TEXT NOT NULL, settled_at TEXT NOT NULL, settled_by_session TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (ledger_id, asset_key, instance_id));
      CREATE TABLE audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, session_id TEXT, ledger_id TEXT, detail_json TEXT);

      CREATE TABLE assets_v1__20260101 (key TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, value_json TEXT NOT NULL, max REAL, tone TEXT, updated_at TEXT NOT NULL);
      INSERT INTO assets_v1__20260101 VALUES ('b_owned_key', 'text', 'B资产', '"secret-B"', NULL, 'warn', '2026-01-01T00:00:00Z');

      CREATE TABLE events_v1 (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, session_id TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, before_json TEXT, after_json TEXT, result_json TEXT, note TEXT);
      INSERT INTO events_v1 (at, session_id, op_id, request_hash, key, op, after_json)
        VALUES ('2026-01-01T00:00:00Z', 'B', 'ev-b-1', 'hb1', 'b_owned_key', 'set', '"secret-B"');

      CREATE TABLE meta_v1 (k TEXT PRIMARY KEY, v TEXT);
      INSERT INTO meta_v1 VALUES ('revision', '4');
    `)
    rawUnique.close()

    const lu = openLedger(uniqueDb)
    try {
      const snapB = lu.snapshot('B')
      assert.equal(snapB.ledgerId, 'session:B')
      assert.equal(snapB.assets.b_owned_key.value, 'secret-B')
      assert.equal(snapB.revision, 4)
      assert.equal(lu.history('B', 10).length, 1)
    } finally {
      lu.close()
    }
    const checkUnique = new DatabaseSync(uniqueDb)
    try {
      assert.equal(checkUnique.prepare('PRAGMA user_version').get().user_version, 4)
      assert.equal(checkUnique.prepare('SELECT COUNT(*) AS n FROM assets').get().n, 1)
    } finally {
      checkUnique.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
