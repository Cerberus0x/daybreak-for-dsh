#!/usr/bin/env node
/**
 * Reproducible fixed-seed sanitized synthetic B01–B14 benchmark for REVERIE Next v0.4.0.
 * Zero private data, zero external LLM calls (100% deterministic local measurement).
 *
 * Usage:
 *   node scripts/reverie-benchmark.mjs
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

import { createReverieRecent } from '../src/server/reverie-recent.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const MEMPIPE_DIR = resolve(HERE, '..', 'src', 'server', 'mempipe')

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(2))
}

function runPythonBenchmark() {
  const py = `
import json, os, random, sqlite3, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import fact_governance as fg
import search_index as si

rng = random.Random(20261225)
with tempfile.TemporaryDirectory() as tmp:
    cat_p = Path(tmp) / "catalog.sqlite"
    idx_p = Path(tmp) / "index.sqlite"
    scope = "ws_0000111122223333"
    now_ms = 1766640000000

    conn = sqlite3.connect(cat_p, isolation_level=None)
    conn.execute("PRAGMA journal_mode=DELETE")
    conn.executescript("""
      CREATE TABLE docs (
        doc_id INTEGER PRIMARY KEY, doc_rev INTEGER NOT NULL DEFAULT 1,
        source_epoch INTEGER NOT NULL DEFAULT 1, scope_key TEXT NOT NULL,
        kind TEXT NOT NULL, state TEXT NOT NULL, source_id TEXT NOT NULL,
        rel_path TEXT, seq_start INTEGER, seq_end INTEGER, at_ms INTEGER NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}'
      );
    """)

    rows = []
    # 1,000 similar structured facts (B08 crowding resistance)
    for i in range(1000):
        svc = f"svc-{i:04d}"
        port = 10000 + i
        env = ["dev", "staging", "prod"][i % 3]
        rows.append((
            i + 1, 1, 1, scope, "fact", "active", f"ses-{i:04d}",
            None, i, i, now_ms - i * 1000,
            f"{svc} port", f"{svc} ({env}) listen_port = {port} | Set {svc} listen_port to {port}", "{}"
        ))
    # 9,000 general technical & Chinese rollout docs (total 10,000 docs for B07)
    topics_zh = ["部署流程", "缓存策略", "权限校验", "检索排序", "归档规则", "日志脱敏"]
    for i in range(1000, 10000):
        topic = topics_zh[i % len(topics_zh)]
        tag = f"v{i % 5}.{i % 10}.{i % 7}"
        token = f"mod_{i:05d}"
        rows.append((
            i + 1, 1, 1, scope, "rollout", "active", f"ses-{i:05d}",
            f"rollout_summaries/ses-{i:05d}.md", None, None, now_ms - i * 500,
            f"{token} {topic}", f"项目模块 {token} 在版本 {tag} 调整了{topic}与回滚步骤", "{}"
        ))
    conn.executemany("INSERT INTO docs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    conn.close()

    # Instrument LLM call hooks to verify 0 extra LLM calls during retrieval & governance (RV-044).
    import mempipe as _mp_mod
    llm_calls = [0]
    _orig_call_model = _mp_mod.call_model
    def _counting_call_model(*args, **kwargs):
        llm_calls[0] += 1
        return _orig_call_model(*args, **kwargs)
    _mp_mod.call_model = _counting_call_model
    try:
        t0 = time.perf_counter()
        build_stats = si.rebuild_index(cat_p, idx_p)
        build_ms = round((time.perf_counter() - t0) * 1000, 2)

        # Measure cold first query separately from warm queries
        ct0 = time.perf_counter()
        _cold = si.search_ranked(cat_p, idx_p, "mod_01000 部署流程", scope_key=scope, limit=5)
        cold_query_ms = round((time.perf_counter() - ct0) * 1000, 2)

        # B07: 100 mixed CJK/tech queries against 10,000 docs (warm)
        b07_hits = 0
        b07_rr = []
        b07_lats = []
        for k in range(100):
            target_i = 1000 + k * 89
            expected_id = target_i + 1
            q = f"mod_{target_i:05d} {topics_zh[target_i % len(topics_zh)]}"
            qt0 = time.perf_counter()
            res = si.search_ranked(cat_p, idx_p, q, scope_key=scope, limit=5)
            b07_lats.append((time.perf_counter() - qt0) * 1000)
            ids = [m["doc_id"] for m in res["matches"]]
            if expected_id in ids:
                b07_hits += 1
                b07_rr.append(1.0 / (ids.index(expected_id) + 1))
            else:
                b07_rr.append(0.0)

        # B08: 60 similar structured fact queries — distinguish wrong answer vs abstention (RV-044).
        b08_top1 = 0
        b08_wrong = 0
        b08_abstain = 0
        b08_lats = []
        for k in range(60):
            target_i = k * 16
            expected_id = target_i + 1
            q = f"svc-{target_i:04d} port"
            qt0 = time.perf_counter()
            res = si.search_ranked(cat_p, idx_p, q, scope_key=scope, kinds=["fact"], limit=5)
            b08_lats.append((time.perf_counter() - qt0) * 1000)
            if not res["matches"]:
                b08_abstain += 1
            elif res["matches"][0]["doc_id"] == expected_id:
                b08_top1 += 1
            else:
                b08_wrong += 1

        # 15 diverse unknown abstention probes (must return 0 false matches)
        unknown_queries = [
            "ZEBRA_NONEXISTENT_9941", "不存在的星际引擎协议_881", "phantom_cfg_x99",
            "quasar_token_7712", "未知量子通道参数", "obsidian_flux_v9.9.9",
            "missing_endpoint_abc123", "幽灵星轨遥测参数", "nebula/gateway/v4",
            "unregistered_service_8831", "不存在的数据库驱动名", "chrono_lock_5541",
            "void_pipeline_stage9", "虚构量子密码矩阵", "atlas_shard_0xdead",
        ]
        unknown_clean = 0
        for uq in unknown_queries:
            ur = si.search_ranked(cat_p, idx_p, uq, scope_key=scope, limit=5)
            if len(ur["matches"]) == 0:
                unknown_clean += 1

        # Separate pure-semantic paraphrase observation set (expected low for pure lexical FTS5)
        para_queries = [
            ("怎么回退版本", 1001),
            ("系统日志如何隐藏敏感信息", 1006),
            ("线上发布步骤是什么", 1001),
        ]
        para_hits = 0
        for pq, target_id in para_queries:
            pr = si.search_ranked(cat_p, idx_p, pq, scope_key=scope, limit=5)
            if any(m["doc_id"] == target_id for m in pr["matches"]):
                para_hits += 1

        # Cross-project leak check
        leak_res = si.search_ranked(cat_p, idx_p, "mod_01000", scope_key="ws_other0000000000", limit=5)
        leak_rate = len(leak_res["matches"])
    finally:
        _mp_mod.call_model = _orig_call_model

    out = {
        "docs": 10000,
        "similar_facts": 1000,
        "build_ms": build_ms,
        "cold_query_ms": cold_query_ms,
        "catalog_bytes": cat_p.stat().st_size,
        "index_bytes": idx_p.stat().st_size,
        "contentless_delete": build_stats["contentless_delete"],
        "b07_recall_at_5": round(b07_hits / 100.0, 4),
        "b07_mrr": round(sum(b07_rr) / 100.0, 4),
        "b07_lat_ms": b07_lats,
        "b08_top1_acc": round(b08_top1 / 60.0, 4),
        "b08_wrong_answer_rate": round(b08_wrong / 60.0, 4),
        "b08_abstention_rate": round(b08_abstain / 60.0, 4),
        "b08_lat_ms": b08_lats,
        "unknown_queries": len(unknown_queries),
        "unknown_abstention": round(unknown_clean / len(unknown_queries), 4),
        "cross_project_leaks": leak_rate,
        "extra_llm_calls": llm_calls[0],
        "semantic_observation_only": {"hits": para_hits, "total": len(para_queries)},
    }
    print(json.dumps(out))
`
  const proc = spawnSync('python3', ['-B', '-c', py, MEMPIPE_DIR], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1' }),
  })
  if (proc.status !== 0) {
    throw new Error('Python benchmark failed: ' + proc.stderr)
  }
  return JSON.parse(proc.stdout.trim())
}

function runNodeL1Benchmark() {
  const work = mkdtempSync(join(tmpdir(), 'rv-bench-l1-'))
  const rr = createReverieRecent({ nextRootDir: work })
  try {
    const scope = 'ws_0000111122223333'
    const baseTs = Date.now() - 300_000
    for (let i = 0; i < 300; i += 1) {
      rr.captureHumanMessage({
        scopeKey: scope,
        sessionId: 'ses-' + (i % 20),
        seq: i,
        tsMs: baseTs + i * 1000,
        text: `Synthetic turn ${i}: update module-${i % 15} config port ${8000 + i} for release check`,
      })
    }
    const lats = []
    let maxBytes = 0
    for (let i = 0; i < 50; i += 1) {
      const t0 = performance.now()
      const sel = rr.selectRecentForTurn({
        scopeKey: scope,
        currentSessionId: 'ses-caller',
        queryText: `module-${i % 15} port check`,
        budgetTokens: 768,
      })
      lats.push(performance.now() - t0)
      const b = Buffer.byteLength(sel.text || '', 'utf8')
      if (b > maxBytes) maxBytes = b
    }
    return {
      active_rows_scanned: 300,
      p50_ms: percentile(lats, 50),
      p95_ms: percentile(lats, 95),
      max_ms: percentile(lats, 100),
      approx_max_extra_tokens: Math.ceil(maxBytes / 4),
    }
  } finally {
    rr.close()
    rmSync(work, { recursive: true, force: true })
  }
}

const pyRes = runPythonBenchmark()
const l1Res = runNodeL1Benchmark()

const report = {
  scope: 'deterministic_retrieval_microbenchmark',
  seed: 20261225,
  corpus: {
    docs: pyRes.docs,
    similar_facts: pyRes.similar_facts,
    index_build_ms: pyRes.build_ms,
    cold_first_query_ms: pyRes.cold_query_ms,
    catalog_mb: Number((pyRes.catalog_bytes / (1024 * 1024)).toFixed(2)),
    index_mb: Number((pyRes.index_bytes / (1024 * 1024)).toFixed(2)),
    contentless_delete: pyRes.contentless_delete,
  },
  metrics: {
    b07_recall_at_5: pyRes.b07_recall_at_5,
    b07_mrr: pyRes.b07_mrr,
    b07_warm_p50_ms: percentile(pyRes.b07_lat_ms, 50),
    b07_warm_p95_ms: percentile(pyRes.b07_lat_ms, 95),
    b07_warm_max_ms: percentile(pyRes.b07_lat_ms, 100),
    b08_top1_exact_acc: pyRes.b08_top1_acc,
    b08_wrong_answer_rate: pyRes.b08_wrong_answer_rate,
    b08_abstention_rate: pyRes.b08_abstention_rate,
    b08_warm_p50_ms: percentile(pyRes.b08_lat_ms, 50),
    b08_warm_p95_ms: percentile(pyRes.b08_lat_ms, 95),
    b08_warm_max_ms: percentile(pyRes.b08_lat_ms, 100),
    unknown_queries: pyRes.unknown_queries,
    unknown_abstention_rate: pyRes.unknown_abstention,
    cross_project_leak_rate: pyRes.cross_project_leaks,
    extra_llm_calls_measured: pyRes.extra_llm_calls,
    l1_warm: l1Res,
  },
  semantic_paraphrase_observation: pyRes.semantic_observation_only,
  unmeasured_end_to_end: [
    'real_llm_phase1_claim_precision_recall',
    'real_llm_phase2_consolidation_quality',
    'live_dsh_gui_compaction_and_restart_smoke',
  ],
}

console.log(JSON.stringify(report, null, 2))
const failedGates = []
if (report.metrics.b07_recall_at_5 < 0.9) failedGates.push('b07_recall_at_5')
if (report.metrics.b08_top1_exact_acc < 0.95) failedGates.push('b08_top1_exact_acc')
if (report.metrics.b08_wrong_answer_rate > 0.05) failedGates.push('b08_wrong_answer_rate')
if (report.metrics.unknown_abstention_rate < 1.0) failedGates.push('unknown_abstention_rate')
if (report.metrics.cross_project_leak_rate !== 0) failedGates.push('cross_project_leak_rate')
if (report.metrics.extra_llm_calls_measured !== 0) failedGates.push('extra_llm_calls_measured')
if (failedGates.length > 0) {
  console.error('Benchmark gate failures:', failedGates.join(', '))
  process.exit(1)
}
