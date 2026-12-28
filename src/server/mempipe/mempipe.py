#!/usr/bin/env python3
"""mempipe v0.2 —— Codex 本地记忆系统参考实现（V2 主干，集成加固版）

相对 v0.1 / v0.2 的生产加固：
1. P0-1: 移除默认第三方 base_url/模型常量，未配置时立即抛出 ConfigError。
2. P1-4: 错误日志与 DB last_error 脱敏，仅记录阶段、异常类型与动作计数。
3. P1-5: 复用 agent._post_responses 的单份严格 SSE 终态解析与 4xx 快速失败。
4. P1-6: SQLite WAL + synchronous=NORMAL、phase2 心跳线程独立短连接 + join、
         原子临时文件+fsync+os.replace 发布、phase1 持有 workspace 锁。
5. P1-10: 长会话保留头部上下文 + 未处理游标/尾部窗口，不因截断丢尾或同秒跳过。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path

import agent as agent_mod
import baseline as baseline_mod
import fact_governance as fg_mod
import search_index as search_index_mod

ConfigError = agent_mod.ConfigError
UpstreamError = agent_mod.UpstreamError
validate_endpoint_config = agent_mod.validate_endpoint_config
atomic_write_bytes = agent_mod.atomic_write_bytes
atomic_write_text = agent_mod.atomic_write_text
redact = agent_mod.redact

HERE = Path(__file__).resolve().parent
REPO = HERE / "templates"

PHASE2_HEARTBEAT_SEC = 90.0
MAX_MERGED_SUMMARY_CHARS = 32_000
MAX_MERGED_RAW_MEMORY_CHARS = 64_000


@dataclass
class Config:
    home: Path = field(default_factory=lambda: Path("./mempipe-home"))
    version: str = "v2"
    max_rollouts_per_startup: int = 2
    max_raw_memories_for_consolidation: int = 256
    max_unused_days: int = 30
    max_rollout_age_days: int = 10
    min_rollout_idle_hours: int = 1
    base_url: str = ""
    api_key: str = ""
    extract_model: str = ""
    consolidation_model: str = ""
    rollout_token_limit: int = 150_000
    read_only: bool = False
    templates_dir: Path | None = None

    @property
    def root(self) -> Path:
        return self.home / ("memories_v2" if self.version == "v2" else "memories")

    @property
    def db_path(self) -> Path:
        return self.home / ("memories_v2_1.sqlite" if self.version == "v2" else "memories_1.sqlite")

    @property
    def state_path(self) -> Path:
        return self.home / "mempipe-state.json"

    @property
    def archive_dir(self) -> Path:
        """Cold rollout archive placed OUTSIDE memories_v2/ so baseline._scan() ignores it."""
        return self.home / "rollout_archive"

    @property
    def catalog_path(self) -> Path:
        return self.home / "catalog.sqlite"

    @property
    def index_path(self) -> Path:
        return self.home / "index.sqlite"


def _templates_dir(cfg: Config) -> Path:
    return Path(cfg.templates_dir) if cfg.templates_dir is not None else REPO


# ---------------------------------------------------------------- 存储（与上游同构）

SCHEMA = """
CREATE TABLE IF NOT EXISTS stage1_outputs (
  thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL,
  raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT,
  generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER,
  selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
  selected_for_phase2_source_updated_at INTEGER,
  needs_sync INTEGER NOT NULL DEFAULT 0,
  sync_cwd TEXT NOT NULL DEFAULT '',
  sync_rollout_path TEXT NOT NULL DEFAULT '',
  output_gen INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS jobs (
  kind TEXT NOT NULL, job_key TEXT NOT NULL, status TEXT NOT NULL,
  worker_id TEXT, ownership_token TEXT,
  started_at INTEGER, finished_at INTEGER, lease_until INTEGER, retry_at INTEGER,
  retry_remaining INTEGER NOT NULL, last_error TEXT,
  input_watermark INTEGER, last_success_watermark INTEGER,
  PRIMARY KEY (kind, job_key));
CREATE TABLE IF NOT EXISTS thread_state (
  thread_id TEXT PRIMARY KEY,
  memory_mode TEXT NOT NULL DEFAULT 'enabled');
CREATE TABLE IF NOT EXISTS consolidation_progress (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  max_thread_count INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO consolidation_progress (singleton) VALUES (1);
CREATE TABLE IF NOT EXISTS stage1_cursors (
  thread_id TEXT PRIMARY KEY,
  input_sec INTEGER NOT NULL DEFAULT -1,
  input_ms INTEGER NOT NULL DEFAULT -1,
  input_seq INTEGER NOT NULL DEFAULT 0,
  last_success_sec INTEGER NOT NULL DEFAULT 0,
  last_success_ms INTEGER NOT NULL DEFAULT 0,
  last_success_seq INTEGER NOT NULL DEFAULT 0,
  processed_item_count INTEGER NOT NULL DEFAULT 0,
  processed_item_offset INTEGER NOT NULL DEFAULT 0,
  processed_raw_seq INTEGER NOT NULL DEFAULT -1,
  raw_seq_mode INTEGER NOT NULL DEFAULT 0,
  has_more INTEGER NOT NULL DEFAULT 0,
  needs_replay INTEGER NOT NULL DEFAULT 0,
  cursor_schema_v INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS stage1_output_gens (
  thread_id TEXT PRIMARY KEY,
  last_gen INTEGER NOT NULL DEFAULT 0);
"""

STAGE1, PHASE2, PHASE2_KEY = "memory_stage1", "memory_consolidate_global", "global"
PHASE2_COOLDOWN, RETRY_REMAINING = 6 * 3600, 3
PHASE2_EARLY_COOLDOWN = 60
PHASE2_MID_COOLDOWN = 600


def _effective_phase2_cooldown(conn: sqlite3.Connection) -> int:
    """Adaptive Phase 2 cooldown: faster while a workspace is still young, longer once mature."""
    row = conn.execute(
        "SELECT COUNT(*) AS cnt FROM stage1_outputs AS so "
        "LEFT JOIN thread_state AS ts ON ts.thread_id = so.thread_id "
        "WHERE COALESCE(ts.memory_mode, 'enabled') = 'enabled' "
        "AND COALESCE(so.retention_state, 'active') = 'active' "
        "AND (length(trim(so.raw_memory)) > 0 OR length(trim(so.rollout_summary)) > 0)"
    ).fetchone()
    active_cnt = int(row["cnt"] or 0) if row is not None else 0
    if active_cnt < 5:
        return PHASE2_EARLY_COOLDOWN
    if active_cnt < 15:
        return PHASE2_MID_COOLDOWN
    return PHASE2_COOLDOWN


def _ensure_columns(conn: sqlite3.Connection) -> None:
    with tx(conn):
        cursor_cols = {r["name"] for r in conn.execute("PRAGMA table_info(stage1_cursors)").fetchall()}
        if "processed_item_offset" not in cursor_cols:
            conn.execute("ALTER TABLE stage1_cursors ADD COLUMN processed_item_offset INTEGER NOT NULL DEFAULT 0")
        if "has_more" not in cursor_cols:
            conn.execute("ALTER TABLE stage1_cursors ADD COLUMN has_more INTEGER NOT NULL DEFAULT 0")
        if "cursor_schema_v" not in cursor_cols:
            conn.execute("ALTER TABLE stage1_cursors ADD COLUMN cursor_schema_v INTEGER NOT NULL DEFAULT 0")
        if "processed_raw_seq" not in cursor_cols:
            conn.execute("ALTER TABLE stage1_cursors ADD COLUMN processed_raw_seq INTEGER NOT NULL DEFAULT -1")
        if "raw_seq_mode" not in cursor_cols:
            conn.execute("ALTER TABLE stage1_cursors ADD COLUMN raw_seq_mode INTEGER NOT NULL DEFAULT 0")
        if "needs_replay" not in cursor_cols:
            conn.execute("ALTER TABLE stage1_cursors ADD COLUMN needs_replay INTEGER NOT NULL DEFAULT 0")
        # Legacy cursors (cursor_schema_v < 2 without explicit migrated needs_replay=1) could have dropped
        # middle items; mark them for a one-time contiguous replay while preserving stage1_outputs.
        conn.execute(
            "UPDATE stage1_cursors "
            "SET processed_item_count=0, processed_item_offset=0, processed_raw_seq=-1, raw_seq_mode=0, "
            "    has_more=1, cursor_schema_v=2 "
            "WHERE cursor_schema_v < 2 AND needs_replay = 0"
        )
        out_cols = {r["name"] for r in conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
        if "needs_sync" not in out_cols:
            conn.execute("ALTER TABLE stage1_outputs ADD COLUMN needs_sync INTEGER NOT NULL DEFAULT 0")
        if "sync_cwd" not in out_cols:
            conn.execute("ALTER TABLE stage1_outputs ADD COLUMN sync_cwd TEXT NOT NULL DEFAULT ''")
        if "sync_rollout_path" not in out_cols:
            conn.execute("ALTER TABLE stage1_outputs ADD COLUMN sync_rollout_path TEXT NOT NULL DEFAULT ''")
        if "output_gen" not in out_cols:
            conn.execute("ALTER TABLE stage1_outputs ADD COLUMN output_gen INTEGER NOT NULL DEFAULT 1")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS stage1_output_gens ("
            "  thread_id TEXT PRIMARY KEY,"
            "  last_gen INTEGER NOT NULL DEFAULT 0)"
        )
        conn.execute(
            "INSERT INTO stage1_output_gens (thread_id, last_gen) "
            "SELECT thread_id, COALESCE(output_gen, 1) FROM stage1_outputs WHERE 1 "
            "ON CONFLICT(thread_id) DO UPDATE SET last_gen = MAX(stage1_output_gens.last_gen, excluded.last_gen)"
        )
        # v0.3.0 additive retention, deny, ack, lineage & metadata extensions (safe for v0.2.2 readers).
        if "retention_state" not in out_cols:
            conn.execute("ALTER TABLE stage1_outputs ADD COLUMN retention_state TEXT NOT NULL DEFAULT 'active'")
        if "scope_key" not in out_cols:
            conn.execute("ALTER TABLE stage1_outputs ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''")
        if "archived_at" not in out_cols:
            conn.execute("ALTER TABLE stage1_outputs ADD COLUMN archived_at INTEGER")
        if "taint_reextract_pending" not in out_cols:
            conn.execute("ALTER TABLE stage1_outputs ADD COLUMN taint_reextract_pending INTEGER NOT NULL DEFAULT 0")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS usage_ack ("
            "  ack_id TEXT PRIMARY KEY,"
            "  thread_id TEXT NOT NULL,"
            "  ts_sec INTEGER NOT NULL)"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS rv_deny ("
            "  kind TEXT NOT NULL,"
            "  target_id TEXT NOT NULL,"
            "  denied_at_ms INTEGER NOT NULL,"
            "  reason TEXT NOT NULL DEFAULT 'user_delete',"
            "  PRIMARY KEY (kind, target_id))"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS rv_meta ("
            "  key TEXT PRIMARY KEY,"
            "  value TEXT NOT NULL)"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS l2_publications ("
            "  pub_epoch INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  pub_digest TEXT NOT NULL,"
            "  created_at_ms INTEGER NOT NULL)"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS l2_source_lineage ("
            "  thread_id TEXT PRIMARY KEY,"
            "  first_pub_epoch INTEGER NOT NULL,"
            "  removed_pub_epoch INTEGER)"
        )
        # v0.4.0 pure-additive tables (ignored cleanly by v0.3.0 readers for zero-migration D->C rollback).
        conn.execute(
            "CREATE TABLE IF NOT EXISTS evidence_spans ("
            "  span_id      INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  dedupe_key   TEXT NOT NULL UNIQUE,"
            "  scope_key    TEXT NOT NULL,"
            "  session_id   TEXT NOT NULL,"
            "  seq          INTEGER,"
            "  role         TEXT NOT NULL,"
            "  ts_ms        INTEGER NOT NULL,"
            "  text         TEXT NOT NULL,"
            "  content_hash TEXT NOT NULL,"
            "  state        TEXT NOT NULL DEFAULT 'active')"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS verified_facts ("
            "  fact_id           INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  scope_key         TEXT NOT NULL,"
            "  subject_norm      TEXT NOT NULL,"
            "  subject_display   TEXT NOT NULL,"
            "  attribute_norm    TEXT NOT NULL,"
            "  value_text        TEXT NOT NULL,"
            "  value_norm        TEXT NOT NULL,"
            "  status            TEXT NOT NULL,"
            "  authority         TEXT NOT NULL,"
            "  source_session_id TEXT NOT NULL,"
            "  source_seq        INTEGER,"
            "  source_ts_ms      INTEGER NOT NULL,"
            "  confirmed_by_seq  INTEGER,"
            "  quote             TEXT NOT NULL,"
            "  superseded_by     INTEGER,"
            "  created_at_ms     INTEGER NOT NULL,"
            "  updated_at_ms     INTEGER NOT NULL)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_vf_lookup "
            "ON verified_facts(scope_key, subject_norm, attribute_norm, status)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_vf_source "
            "ON verified_facts(source_session_id)"
        )
        # Persistent doc_id mapping so doc_id stays stable across rebuilds (RV-022).
        conn.execute(
            "CREATE TABLE IF NOT EXISTS catalog_doc_ids ("
            "  doc_id       INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  kind         TEXT NOT NULL,"
            "  source_key   TEXT NOT NULL,"
            "  content_hash TEXT NOT NULL DEFAULT '',"
            "  doc_rev      INTEGER NOT NULL DEFAULT 1,"
            "  UNIQUE(kind, source_key))"
        )


def configure_sqlite_journal_mode(conn: sqlite3.Connection, busy_timeout_ms: int = 30000) -> str:
    """Enable WAL journaling when supported, falling back to DELETE on PRoot/restricted FS."""
    timeout_ms = max(0, int(busy_timeout_ms))
    wal_ok = False
    try:
        row = conn.execute("PRAGMA journal_mode=WAL").fetchone()
        mode = str(row[0]).strip().lower() if row and row[0] is not None else ""
        wal_ok = mode == "wal"
    except sqlite3.OperationalError:
        wal_ok = False

    if wal_ok:
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute(f"PRAGMA busy_timeout={timeout_ms}")
        return "wal"

    conn.execute("PRAGMA journal_mode=DELETE")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute(f"PRAGMA busy_timeout={timeout_ms}")
    return "delete"


def db(cfg: Config) -> sqlite3.Connection:
    """isolation_level=None：由我们显式控制事务边界，避免隐式 BEGIN 把半成品提交。"""
    if cfg.read_only:
        if cfg.db_path.exists():
            ro_uri = cfg.db_path.resolve().as_uri() + "?mode=ro"
            conn = sqlite3.connect(ro_uri, uri=True, isolation_level=None, timeout=30.0)
        else:
            conn = sqlite3.connect(":memory:", isolation_level=None, timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        conn.execute("PRAGMA busy_timeout=30000")
        return conn

    cfg.home.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(cfg.db_path, isolation_level=None, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only=OFF")
    configure_sqlite_journal_mode(conn, busy_timeout_ms=30000)
    existing = {
        r[0]
        for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name IN ('stage1_outputs','jobs','thread_state','consolidation_progress','stage1_cursors')"
        ).fetchall()
    }
    if len(existing) < 5:
        conn.executescript(SCHEMA)
    elif not conn.execute("SELECT 1 FROM consolidation_progress WHERE singleton=1").fetchone():
        conn.execute("INSERT OR IGNORE INTO consolidation_progress (singleton) VALUES (1)")
    _ensure_columns(conn)
    return conn


def _open_short_conn(cfg: Config) -> sqlite3.Connection:
    conn = sqlite3.connect(cfg.db_path, isolation_level=None, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=30000")
    return conn


@contextmanager
def tx(conn: sqlite3.Connection):
    """BEGIN IMMEDIATE ... COMMIT / 异常 ROLLBACK。跨连接写操作必须走这里。"""
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    else:
        conn.execute("COMMIT")


def _cursor_tuple(sec: int, ms: int | None, seq: int | None) -> tuple[int, int, int]:
    s = int(sec)
    m = int(ms) if ms is not None else s * 1000
    q = int(seq) if seq is not None else 0
    return s, m, q


def _item_raw_seq(it: dict) -> int | None:
    if not isinstance(it, dict):
        return None
    s = it.get("seq")
    if isinstance(s, int) and not isinstance(s, bool) and s >= 0:
        return s
    return None


def _get_stage1_cursor_detail(conn: sqlite3.Connection, thread_id: str) -> dict[str, int | bool]:
    row = conn.execute(
        "SELECT processed_item_count, processed_item_offset, processed_raw_seq, raw_seq_mode, "
        "       has_more, needs_replay, cursor_schema_v "
        "FROM stage1_cursors WHERE thread_id=?",
        (thread_id,),
    ).fetchone()
    if row is None:
        return {
            "processed_item_count": 0,
            "processed_item_offset": 0,
            "processed_raw_seq": -1,
            "raw_seq_mode": 0,
            "has_more": False,
            "needs_replay": False,
            "cursor_schema_v": 2,
        }
    return {
        "processed_item_count": max(0, int(row["processed_item_count"] or 0)),
        "processed_item_offset": max(0, int(row["processed_item_offset"] or 0)),
        "processed_raw_seq": int(row["processed_raw_seq"]) if row["processed_raw_seq"] is not None else -1,
        "raw_seq_mode": 1 if int(row["raw_seq_mode"] or 0) != 0 else 0,
        "has_more": bool(int(row["has_more"] or 0)),
        "needs_replay": bool(int(row["needs_replay"] or 0)),
        "cursor_schema_v": int(row["cursor_schema_v"] or 0),
    }


def _get_stage1_cursor_info(conn: sqlite3.Connection, thread_id: str) -> dict[str, int | bool]:
    detail = _get_stage1_cursor_detail(conn, thread_id)
    return {
        "processed_item_count": int(detail["processed_item_count"]),
        "processed_item_offset": int(detail["processed_item_offset"]),
        "has_more": bool(detail["has_more"]),
        "cursor_schema_v": int(detail["cursor_schema_v"]),
    }


def _get_stage1_cursor(conn: sqlite3.Connection, thread_id: str) -> tuple[int, int, bool]:
    info = _get_stage1_cursor_info(conn, thread_id)
    return (
        int(info["processed_item_count"]),
        int(info["processed_item_offset"]),
        bool(info["has_more"]),
    )


def _get_processed_item_count(conn: sqlite3.Connection, thread_id: str) -> int:
    cnt, _, _ = _get_stage1_cursor(conn, thread_id)
    return cnt


def _clip_merged_text(text: str, max_chars: int) -> str:
    if max_chars <= 0 or len(text) <= max_chars:
        return text
    marker = "\n[... earlier-middle summary compacted ...]\n"
    if max_chars <= len(marker) + 32:
        return text[-max_chars:]
    head_cap = max(16, (max_chars - len(marker)) // 3)
    tail_cap = max_chars - len(marker) - head_cap
    return text[:head_cap].rstrip() + marker + text[-tail_cap:].lstrip()


def _merge_stage1_text(existing: str, incoming: str, *, max_chars: int) -> str:
    old = (existing or "").strip()
    new = (incoming or "").strip()
    if not old:
        return _clip_merged_text(new, max_chars)
    if not new:
        return _clip_merged_text(old, max_chars)
    if new == old or new in old:
        return _clip_merged_text(old, max_chars)
    if old in new:
        return _clip_merged_text(new, max_chars)

    seen: set[str] = set()
    merged_lines: list[str] = []
    structural = {"---", "***", "```"}

    for line in old.splitlines():
        s = line.strip()
        merged_lines.append(line)
        if s and s not in structural:
            seen.add(s)

    new_unique: list[str] = []
    for line in new.splitlines():
        s = line.strip()
        if s and s not in structural and s in seen:
            continue
        new_unique.append(line)
        if s and s not in structural:
            seen.add(s)

    while new_unique and not new_unique[0].strip():
        new_unique.pop(0)
    while new_unique and not new_unique[-1].strip():
        new_unique.pop()

    if not new_unique:
        return _clip_merged_text("\n".join(merged_lines).strip(), max_chars)

    combined = "\n".join(merged_lines).rstrip() + "\n" + "\n".join(new_unique)
    return _clip_merged_text(combined.strip(), max_chars)


def _upsert_claimed_cursor_tx(
    conn: sqlite3.Connection, thread_id: str, wm_sec: int, wm_ms: int, ev_seq: int
) -> None:
    conn.execute(
        "INSERT INTO stage1_cursors(thread_id,input_sec,input_ms,input_seq,cursor_schema_v,needs_replay) "
        "VALUES(?,?,?,?,2,0) ON CONFLICT(thread_id) DO UPDATE SET "
        "input_sec=excluded.input_sec,input_ms=excluded.input_ms,input_seq=excluded.input_seq,"
        "processed_item_count=CASE WHEN stage1_cursors.cursor_schema_v < 2 OR stage1_cursors.needs_replay != 0 THEN 0 ELSE stage1_cursors.processed_item_count END,"
        "processed_item_offset=CASE WHEN stage1_cursors.cursor_schema_v < 2 OR stage1_cursors.needs_replay != 0 THEN 0 ELSE stage1_cursors.processed_item_offset END,"
        "processed_raw_seq=CASE WHEN stage1_cursors.cursor_schema_v < 2 OR stage1_cursors.needs_replay != 0 THEN -1 ELSE stage1_cursors.processed_raw_seq END,"
        "raw_seq_mode=CASE WHEN stage1_cursors.cursor_schema_v < 2 OR stage1_cursors.needs_replay != 0 THEN 0 ELSE stage1_cursors.raw_seq_mode END,"
        "has_more=CASE WHEN stage1_cursors.cursor_schema_v < 2 OR stage1_cursors.needs_replay != 0 THEN 1 ELSE stage1_cursors.has_more END,"
        "cursor_schema_v=CASE WHEN stage1_cursors.needs_replay != 0 THEN stage1_cursors.cursor_schema_v ELSE 2 END",
        (thread_id, wm_sec, wm_ms, ev_seq),
    )


def claim_stage1(
    conn,
    thread_id: str,
    watermark: int,
    lease: int = 3600,
    *,
    watermark_ms: int | None = None,
    event_seq: int | None = None,
    force_clean_rebuild: bool = False,
) -> tuple[str, str | None]:
    """五态 claim，整个判定+占锁在 BEGIN IMMEDIATE 内完成；支持秒+毫秒+序号精确水位。"""
    now = int(time.time())
    wm_sec, wm_ms, ev_seq = _cursor_tuple(watermark, watermark_ms, event_seq)
    with tx(conn):
        row = conn.execute(
            "SELECT source_updated_at FROM stage1_outputs WHERE thread_id=?",
            (thread_id,),
        ).fetchone()
        job = conn.execute(
            "SELECT * FROM jobs WHERE kind=? AND job_key=?",
            (STAGE1, thread_id),
        ).fetchone()
        cur_row = conn.execute(
            "SELECT * FROM stage1_cursors WHERE thread_id=?",
            (thread_id,),
        ).fetchone()

        # Backward compatibility: old DBs have only second-level source_updated_at/last_success_watermark.
        row_sec = int(row["source_updated_at"]) if row is not None else 0
        job_success_sec = int(job["last_success_watermark"] or 0) if job is not None else 0
        prev_success_sec = max(row_sec, job_success_sec)
        has_success = (row is not None) or (job is not None and job["last_success_watermark"] is not None)
        if cur_row is not None and int(cur_row["last_success_ms"] or 0) > 0:
            cur_sec = int(cur_row["last_success_sec"] or 0)
            if cur_sec >= prev_success_sec:
                prev_success_ms = int(cur_row["last_success_ms"])
                prev_success_seq = int(cur_row["last_success_seq"] or 0)
            else:
                prev_success_ms = prev_success_sec * 1000
                prev_success_seq = 0
        else:
            prev_success_ms = prev_success_sec * 1000
            prev_success_seq = 0

        cur_keys = set(cur_row.keys()) if cur_row is not None else set()
        cur_has_more = bool(int(cur_row["has_more"] or 0)) if (cur_row is not None and "has_more" in cur_keys) else False
        cur_needs_replay = (
            cur_row is not None
            and (
                ("cursor_schema_v" in cur_keys and int(cur_row["cursor_schema_v"] or 0) < 2)
                or ("needs_replay" in cur_keys and int(cur_row["needs_replay"] or 0) != 0)
            )
        )
        if not force_clean_rebuild and has_success and not cur_has_more and not cur_needs_replay and (wm_ms, ev_seq) <= (prev_success_ms, prev_success_seq):
            return ("SkippedUpToDate", None)

        prev_in_sec = int(job["input_watermark"]) if (job is not None and job["input_watermark"] is not None) else -1
        if cur_row is not None and int(cur_row["input_ms"] or -1) >= 0 and int(cur_row["input_sec"] or -1) >= prev_in_sec:
            prev_input_ms = int(cur_row["input_ms"])
            prev_input_seq = int(cur_row["input_seq"] or 0)
        else:
            prev_input_ms = prev_in_sec * 1000 if prev_in_sec >= 0 else -1
            prev_input_seq = 0

        is_newer_input = force_clean_rebuild or (wm_ms, ev_seq) > (prev_input_ms, prev_input_seq)
        token = str(uuid.uuid4())

        if job is None:
            conn.execute(
                "INSERT INTO jobs(kind,job_key,status,worker_id,ownership_token,started_at,"
                "lease_until,retry_remaining,input_watermark) "
                "VALUES(?,?,'running','mempipe',?,?,?,?,?)",
                (STAGE1, thread_id, token, now, now + lease, RETRY_REMAINING, wm_sec),
            )
            _upsert_claimed_cursor_tx(conn, thread_id, wm_sec, wm_ms, ev_seq)
            return ("Claimed", token)

        if job["retry_remaining"] <= 0 and not is_newer_input:
            return ("SkippedRetryExhausted", None)
        if job["retry_at"] and job["retry_at"] > now and not is_newer_input:
            return ("SkippedRetryBackoff", None)
        if job["status"] == "running" and (job["lease_until"] or 0) > now:
            return ("SkippedRunning", None)

        new_retry = RETRY_REMAINING if is_newer_input else job["retry_remaining"]
        cur = conn.execute(
            "UPDATE jobs SET status='running',worker_id='mempipe',ownership_token=?,started_at=?,lease_until=?,"
            "finished_at=NULL,retry_at=NULL,last_error=NULL,"
            "retry_remaining=?,input_watermark=? "
            "WHERE kind=? AND job_key=? "
            "  AND (status!='running' OR lease_until IS NULL OR lease_until<=?)",
            (token, now, now + lease, new_retry, wm_sec, STAGE1, thread_id, now),
        )
        if cur.rowcount == 0:
            return ("SkippedRunning", None)
        _upsert_claimed_cursor_tx(conn, thread_id, wm_sec, wm_ms, ev_seq)
        return ("Claimed", token)


def enqueue_phase2(conn, watermark: int) -> None:
    conn.execute(
        "INSERT INTO jobs(kind,job_key,status,retry_remaining,input_watermark,last_success_watermark) "
        "VALUES(?,?,'pending',?,?,0) ON CONFLICT(kind,job_key) DO UPDATE SET "
        "status=CASE WHEN jobs.status='running' THEN 'running' ELSE 'pending' END,"
        "retry_at=CASE WHEN jobs.status='running' THEN jobs.retry_at ELSE NULL END,"
        "retry_remaining=MAX(jobs.retry_remaining,excluded.retry_remaining),"
        "input_watermark=CASE "
        "WHEN excluded.input_watermark > MAX(COALESCE(jobs.input_watermark,0), COALESCE(jobs.last_success_watermark,0)) "
        "THEN excluded.input_watermark "
        "ELSE MAX(COALESCE(jobs.input_watermark,0), COALESCE(jobs.last_success_watermark,0)) + 1 END",
        (PHASE2, PHASE2_KEY, RETRY_REMAINING, watermark),
    )


class OwnershipLost(RuntimeError):
    pass


def _update_stage1_cursor_tx(
    conn: sqlite3.Connection,
    thread_id: str,
    wm_sec: int,
    wm_ms: int,
    ev_seq: int,
    *,
    processed_item_count: int | None,
    processed_item_offset: int,
    processed_raw_seq: int = -1,
    raw_seq_mode: int = 0,
    has_more: bool,
    reset_cursor: bool,
) -> None:
    cur_row = conn.execute(
        "SELECT last_success_sec, last_success_ms, last_success_seq, processed_item_count, "
        "       processed_item_offset, processed_raw_seq, raw_seq_mode "
        "FROM stage1_cursors WHERE thread_id=?",
        (thread_id,),
    ).fetchone()
    item_cnt = max(0, int(processed_item_count)) if processed_item_count is not None else 0
    item_off = max(0, int(processed_item_offset))
    r_seq = int(processed_raw_seq) if processed_raw_seq is not None else -1
    r_mode = 1 if raw_seq_mode else 0
    if cur_row is not None and not reset_cursor:
        old_mode = 1 if int(cur_row["raw_seq_mode"] or 0) != 0 else 0
        old_raw = int(cur_row["processed_raw_seq"]) if cur_row["processed_raw_seq"] is not None else -1
        old_off = int(cur_row["processed_item_offset"] or 0)
        old_cnt = int(cur_row["processed_item_count"] or 0)
        if r_mode == 1 and old_mode == 1:
            if (r_seq, item_off) < (old_raw, old_off):
                r_seq, item_off = old_raw, old_off
        elif (item_cnt, item_off) < (old_cnt, old_off):
            item_cnt, item_off = old_cnt, old_off
    if has_more:
        if cur_row is not None:
            succ_sec = int(cur_row["last_success_sec"] or 0)
            succ_ms = int(cur_row["last_success_ms"] or 0)
            succ_seq = int(cur_row["last_success_seq"] or 0)
        else:
            succ_sec, succ_ms, succ_seq = 0, 0, 0
    else:
        succ_sec, succ_ms, succ_seq = wm_sec, wm_ms, ev_seq
    conn.execute(
        "INSERT INTO stage1_cursors(thread_id,input_sec,input_ms,input_seq,"
        "last_success_sec,last_success_ms,last_success_seq,"
        "processed_item_count,processed_item_offset,processed_raw_seq,raw_seq_mode,has_more,needs_replay,cursor_schema_v) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,2) ON CONFLICT(thread_id) DO UPDATE SET "
        "input_sec=excluded.input_sec,input_ms=excluded.input_ms,input_seq=excluded.input_seq,"
        "last_success_sec=excluded.last_success_sec,last_success_ms=excluded.last_success_ms,"
        "last_success_seq=excluded.last_success_seq,"
        "processed_item_count=excluded.processed_item_count,"
        "processed_item_offset=excluded.processed_item_offset,"
        "processed_raw_seq=excluded.processed_raw_seq,"
        "raw_seq_mode=excluded.raw_seq_mode,"
        "has_more=excluded.has_more,"
        "needs_replay=0,"
        "cursor_schema_v=2",
        (
            thread_id,
            wm_sec,
            wm_ms,
            ev_seq,
            succ_sec,
            succ_ms,
            succ_seq,
            item_cnt,
            item_off,
            r_seq,
            r_mode,
            1 if has_more else 0,
        ),
    )


def mark_stage1_succeeded(
    conn,
    thread_id: str,
    token: str,
    watermark: int,
    raw_memory: str,
    summary: str,
    slug: str | None,
    *,
    watermark_ms: int | None = None,
    event_seq: int | None = None,
    processed_item_count: int | None = None,
    processed_item_offset: int = 0,
    processed_raw_seq: int = -1,
    raw_seq_mode: int = 0,
    has_more: bool = False,
    merge_existing: bool = True,
    reset_cursor: bool = False,
    needs_sync: bool = True,
    sync_cwd: str = "",
    sync_rollout_path: str = "",
    evidence_hook=None,
) -> tuple[int, bool]:
    """job done + 合并输出 + 游标更新 + evidence/facts + enqueue 必须在同一事务；异常时整体回滚 (RV-024)。"""
    now = int(time.time())
    wm_sec, wm_ms, ev_seq = _cursor_tuple(watermark, watermark_ms, event_seq)
    sync_flag = 1 if needs_sync else 0
    with tx(conn):
        if has_more:
            cur = conn.execute(
                "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,last_error=NULL,"
                "retry_remaining=?,input_watermark=? "
                "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
                (now, RETRY_REMAINING, wm_sec, STAGE1, thread_id, token),
            )
        else:
            cur = conn.execute(
                "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,last_error=NULL,"
                "retry_remaining=?,input_watermark=?,last_success_watermark=? "
                "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
                (now, RETRY_REMAINING, wm_sec, wm_sec, STAGE1, thread_id, token),
            )
        if cur.rowcount == 0:
            raise OwnershipLost(f"stage1 {thread_id}: ownership lost before success")

        existing_out = conn.execute(
            "SELECT source_updated_at, raw_memory, rollout_summary, rollout_slug, output_gen "
            "FROM stage1_outputs WHERE thread_id=?",
            (thread_id,),
        ).fetchone()
        gen_row = conn.execute(
            "SELECT last_gen FROM stage1_output_gens WHERE thread_id=?",
            (thread_id,),
        ).fetchone()
        prev_counter = int(gen_row["last_gen"] or 0) if gen_row is not None else 0
        existing_gen = int(existing_out["output_gen"] or 0) if existing_out is not None else 0
        new_gen = max(prev_counter, existing_gen) + 1
        conn.execute(
            "INSERT INTO stage1_output_gens(thread_id, last_gen) VALUES(?, ?) "
            "ON CONFLICT(thread_id) DO UPDATE SET last_gen = MAX(last_gen, excluded.last_gen)",
            (thread_id, new_gen),
        )
        if existing_out is not None:
            prev_wm = int(existing_out["source_updated_at"])
            out_wm_sec = prev_wm if has_more else max(wm_sec, prev_wm)
            if merge_existing:
                final_raw = _merge_stage1_text(
                    existing_out["raw_memory"], raw_memory, max_chars=MAX_MERGED_RAW_MEMORY_CHARS
                )
                final_summary = _merge_stage1_text(
                    existing_out["rollout_summary"], summary, max_chars=MAX_MERGED_SUMMARY_CHARS
                )
                final_slug = existing_out["rollout_slug"] or slug
            else:
                final_raw = raw_memory
                final_summary = summary
                final_slug = slug
            conn.execute(
                "UPDATE stage1_outputs SET source_updated_at=?,raw_memory=?,rollout_summary=?,"
                "rollout_slug=?,generated_at=?,needs_sync=?,sync_cwd=?,sync_rollout_path=?,output_gen=? "
                "WHERE thread_id=?",
                (
                    out_wm_sec,
                    final_raw,
                    final_summary,
                    final_slug,
                    now,
                    sync_flag,
                    sync_cwd or "",
                    sync_rollout_path or "",
                    new_gen,
                    thread_id,
                ),
            )
        else:
            out_wm_sec = max(0, wm_sec - 1) if has_more else wm_sec
            conn.execute(
                "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,"
                "rollout_slug,generated_at,needs_sync,sync_cwd,sync_rollout_path,output_gen) "
                "VALUES(?,?,?,?,?,?,?,?,?,?)",
                (
                    thread_id,
                    out_wm_sec,
                    raw_memory,
                    summary,
                    slug,
                    now,
                    sync_flag,
                    sync_cwd or "",
                    sync_rollout_path or "",
                    new_gen,
                ),
            )

        _update_stage1_cursor_tx(
            conn,
            thread_id,
            wm_sec,
            wm_ms,
            ev_seq,
            processed_item_count=processed_item_count,
            processed_item_offset=processed_item_offset,
            processed_raw_seq=processed_raw_seq,
            raw_seq_mode=raw_seq_mode,
            has_more=has_more,
            reset_cursor=reset_cursor,
        )
        if callable(evidence_hook):
            evidence_hook(conn)
        enqueue_phase2(conn, out_wm_sec)
    return (new_gen, bool(needs_sync))


def mark_stage1_window_no_new_output(
    conn,
    thread_id: str,
    token: str,
    *,
    watermark: int,
    watermark_ms: int | None = None,
    event_seq: int | None = None,
    processed_item_count: int | None = None,
    processed_item_offset: int = 0,
    processed_raw_seq: int = -1,
    raw_seq_mode: int = 0,
    has_more: bool = False,
    reset_cursor: bool = False,
    evidence_hook=None,
) -> bool:
    """Continuation window produced no new summary: advance cursor/watermark while preserving prior outputs."""
    now = int(time.time())
    wm_sec, wm_ms, ev_seq = _cursor_tuple(watermark, watermark_ms, event_seq)
    with tx(conn):
        if has_more:
            cur = conn.execute(
                "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,last_error=NULL,"
                "retry_remaining=?,input_watermark=? "
                "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
                (now, RETRY_REMAINING, wm_sec, STAGE1, thread_id, token),
            )
        else:
            cur = conn.execute(
                "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,last_error=NULL,"
                "retry_remaining=?,input_watermark=?,last_success_watermark=? "
                "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
                (now, RETRY_REMAINING, wm_sec, wm_sec, STAGE1, thread_id, token),
            )
        if cur.rowcount == 0:
            raise OwnershipLost(f"stage1 {thread_id}: ownership lost (no-new-output)")
        _update_stage1_cursor_tx(
            conn,
            thread_id,
            wm_sec,
            wm_ms,
            ev_seq,
            processed_item_count=processed_item_count,
            processed_item_offset=processed_item_offset,
            processed_raw_seq=processed_raw_seq,
            raw_seq_mode=raw_seq_mode,
            has_more=has_more,
            reset_cursor=reset_cursor,
        )
        if not has_more:
            conn.execute(
                "UPDATE stage1_outputs SET source_updated_at=MAX(source_updated_at, ?) WHERE thread_id=?",
                (wm_sec, thread_id),
            )
        if callable(evidence_hook):
            evidence_hook(conn)
    return True


def mark_stage1_succeeded_no_output(
    conn,
    thread_id: str,
    token: str,
    *,
    watermark: int | None = None,
    watermark_ms: int | None = None,
    event_seq: int | None = None,
    processed_item_count: int | None = None,
    processed_item_offset: int = 0,
    processed_raw_seq: int = -1,
    raw_seq_mode: int = 0,
    has_more: bool = False,
    reset_cursor: bool = False,
    evidence_hook=None,
) -> bool:
    """成功但无输出：推进水位、删除旧行；仅当真删到行时用 claim 水位 enqueue。"""
    now = int(time.time())
    with tx(conn):
        if watermark is None:
            if has_more:
                cur = conn.execute(
                    "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,last_error=NULL,"
                    "retry_remaining=? "
                    "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
                    (now, RETRY_REMAINING, STAGE1, thread_id, token),
                )
            else:
                cur = conn.execute(
                    "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,last_error=NULL,"
                    "retry_remaining=?,last_success_watermark=input_watermark "
                    "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
                    (now, RETRY_REMAINING, STAGE1, thread_id, token),
                )
            if cur.rowcount == 0:
                raise OwnershipLost(f"stage1 {thread_id}: ownership lost (no-output)")
            wm_sec = int(
                conn.execute("SELECT input_watermark FROM jobs WHERE kind=? AND job_key=?", (STAGE1, thread_id)).fetchone()[0]
                or 0
            )
        else:
            wm_sec = int(watermark)
            if has_more:
                cur = conn.execute(
                    "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,last_error=NULL,"
                    "retry_remaining=?,input_watermark=? "
                    "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
                    (now, RETRY_REMAINING, wm_sec, STAGE1, thread_id, token),
                )
            else:
                cur = conn.execute(
                    "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,last_error=NULL,"
                    "retry_remaining=?,input_watermark=?,last_success_watermark=? "
                    "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
                    (now, RETRY_REMAINING, wm_sec, wm_sec, STAGE1, thread_id, token),
                )
            if cur.rowcount == 0:
                raise OwnershipLost(f"stage1 {thread_id}: ownership lost (no-output)")

        _, wm_ms, ev_seq = _cursor_tuple(wm_sec, watermark_ms, event_seq)
        _update_stage1_cursor_tx(
            conn,
            thread_id,
            wm_sec,
            wm_ms,
            ev_seq,
            processed_item_count=processed_item_count,
            processed_item_offset=processed_item_offset,
            processed_raw_seq=processed_raw_seq,
            raw_seq_mode=raw_seq_mode,
            has_more=has_more,
            reset_cursor=reset_cursor,
        )
        deleted = conn.execute("DELETE FROM stage1_outputs WHERE thread_id=?", (thread_id,)).rowcount
        if deleted > 0:
            enqueue_phase2(conn, wm_sec)
        if callable(evidence_hook):
            evidence_hook(conn)
    return True


def get_pending_sync(conn: sqlite3.Connection, thread_id: str) -> dict[str, object] | None:
    row = conn.execute(
        "SELECT sync_cwd, sync_rollout_path, output_gen FROM stage1_outputs WHERE thread_id=? AND needs_sync=1",
        (thread_id,),
    ).fetchone()
    if row is None:
        return None
    return {
        "cwd": row["sync_cwd"] or "",
        "rollout_path": row["sync_rollout_path"] or f"<{thread_id}>",
        "output_gen": int(row["output_gen"] or 1),
    }


def clear_stage1_needs_sync(conn: sqlite3.Connection, thread_id: str, expected_gen: int) -> bool:
    if expected_gen is None or isinstance(expected_gen, bool) or not isinstance(expected_gen, int) or expected_gen < 1:
        raise ValueError("expected_gen must be a positive integer")
    with tx(conn):
        cur = conn.execute(
            "UPDATE stage1_outputs SET needs_sync=0 WHERE thread_id=? AND output_gen=?",
            (thread_id, expected_gen),
        )
        return cur.rowcount > 0


def mark_stage1_failed(conn, thread_id: str, token: str, reason: str, delay: int = 3600) -> bool:
    """独立事务记失败；只匹配本次 token 的 running 行。"""
    now = int(time.time())
    safe_reason = redact(reason)[:200]
    with tx(conn):
        cur = conn.execute(
            "UPDATE jobs SET status='error',finished_at=?,lease_until=NULL,retry_at=?,"
            "retry_remaining=retry_remaining-1,last_error=? "
            "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
            (now, now + delay, safe_reason, STAGE1, thread_id, token),
        )
        return cur.rowcount > 0


def _has_table(conn: sqlite3.Connection, table_name: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            (table_name,),
        ).fetchone()
        is not None
    )


def get_rv_meta(conn: sqlite3.Connection, key: str, default: str = "") -> str:
    if not _has_table(conn, "rv_meta"):
        return default
    row = conn.execute("SELECT value FROM rv_meta WHERE key=?", (key,)).fetchone()
    return str(row["value"]) if row is not None and row["value"] is not None else default


def set_rv_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO rv_meta(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, str(value)),
    )


def is_session_denied(conn: sqlite3.Connection, thread_id: str) -> bool:
    if not _has_table(conn, "rv_deny"):
        return False
    return (
        conn.execute(
            "SELECT 1 FROM rv_deny WHERE kind='session' AND target_id=?",
            (thread_id,),
        ).fetchone()
        is not None
    )


def _get_delete_tombstone_threads(conn: sqlite3.Connection) -> list[str]:
    raw = get_rv_meta(conn, "phase2_needs_rebuild_after_delete", "")
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict) and isinstance(parsed.get("thread_ids"), list):
            return [str(x) for x in parsed["thread_ids"] if isinstance(x, str) and x]
    except (json.JSONDecodeError, TypeError):
        pass
    return []


def _get_fact_rebuild_ver(conn: sqlite3.Connection) -> int:
    raw = get_rv_meta(conn, "phase2_fact_rebuild_ver", "0")
    try:
        return max(0, int(raw))
    except (ValueError, TypeError):
        return 0


def _get_l2_invalidation_ver(conn: sqlite3.Connection) -> int:
    raw = get_rv_meta(conn, "l2_invalidated_pending_publish", "0")
    try:
        return max(0, int(raw))
    except (ValueError, TypeError):
        return 0


def claim_phase2_ex(conn, lease: int = 3600) -> tuple[str | None, int, str]:
    now = int(time.time())
    has_delete_tombstone = bool(get_rv_meta(conn, "phase2_needs_rebuild_after_delete", ""))
    has_fact_rebuild = _get_fact_rebuild_ver(conn) > 0
    has_l2_inval = _get_l2_invalidation_ver(conn) > 0
    with tx(conn):
        job = conn.execute("SELECT * FROM jobs WHERE kind=? AND job_key=?", (PHASE2, PHASE2_KEY)).fetchone()
        if job is None:
            token = str(uuid.uuid4())
            conn.execute(
                "INSERT INTO jobs(kind,job_key,status,ownership_token,started_at,lease_until,"
                "retry_remaining,input_watermark,last_success_watermark) VALUES(?,?,'running',?,?,?,?,0,0)",
                (PHASE2, PHASE2_KEY, token, now, now + lease, RETRY_REMAINING),
            )
            return (token, 0, "claimed")
        if job["status"] == "running" and (job["lease_until"] or 0) > now:
            return (None, int(job["input_watermark"] or 0), "workspace_busy")
        in_wm = int(job["input_watermark"] or 0)
        done_wm = int(job["last_success_watermark"] or 0)
        max_out_row = conn.execute(
            "SELECT MAX(so.source_updated_at) AS max_updated "
            "FROM stage1_outputs AS so "
            "LEFT JOIN thread_state AS ts ON ts.thread_id = so.thread_id "
            "WHERE COALESCE(ts.memory_mode, 'enabled') = 'enabled' "
            "AND (length(trim(so.raw_memory)) > 0 OR length(trim(so.rollout_summary)) > 0)"
        ).fetchone()
        max_out_wm = int(max_out_row["max_updated"] or 0) if max_out_row is not None else 0
        effective_wm = max(in_wm, max_out_wm)
        has_newer_work = (in_wm > done_wm) or (max_out_wm > done_wm)
        if not has_delete_tombstone and not has_l2_inval:
            if job["retry_at"] and job["retry_at"] > now:
                return (None, effective_wm, "retry_backoff")
            if (
                not has_fact_rebuild
                and job["last_error"] is None
                and job["finished_at"]
                and job["finished_at"] > now - _effective_phase2_cooldown(conn)
            ):
                reason = "cooldown_deferred" if has_newer_work else "nothing_pending"
                return (None, effective_wm, reason)
        token = str(uuid.uuid4())
        conn.execute(
            "UPDATE jobs SET status='running',ownership_token=?,started_at=?,lease_until=?,retry_at=NULL,"
            "last_error=NULL WHERE kind=? AND job_key=?",
            (token, now, now + lease, PHASE2, PHASE2_KEY),
        )
        return (token, effective_wm, "claimed")


def claim_phase2(conn, lease: int = 3600) -> tuple[str, int] | None:
    token, watermark, _ = claim_phase2_ex(conn, lease=lease)
    if token is None:
        return None
    return (token, watermark)


def mark_phase2_succeeded(conn, token: str, completed: int, selected: list[tuple[str, int]]) -> bool:
    """job done + 基线回写 + 峰值更新同一事务；按 (thread_id, source_updated_at) 精确回写。"""
    now = int(time.time())
    with tx(conn):
        cur = conn.execute(
            "UPDATE jobs SET status='done',finished_at=?,lease_until=NULL,"
            "last_success_watermark=MAX(COALESCE(last_success_watermark,0),?) "
            "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
            (now, completed, PHASE2, PHASE2_KEY, token),
        )
        if cur.rowcount == 0:
            raise OwnershipLost("phase2: ownership lost before success")
        conn.execute(
            "UPDATE stage1_outputs SET selected_for_phase2=0,"
            "selected_for_phase2_source_updated_at=NULL"
        )
        for tid, source_updated_at in selected:
            conn.execute(
                "UPDATE stage1_outputs SET selected_for_phase2=1,"
                "selected_for_phase2_source_updated_at=? "
                "WHERE thread_id=? AND source_updated_at=?",
                (source_updated_at, tid, source_updated_at),
            )
        conn.execute("UPDATE consolidation_progress SET max_thread_count=MAX(max_thread_count,?)", (len(selected),))
    return True


def mark_phase2_failed(conn, token: str, reason: str, delay: int = 3600) -> None:
    now = int(time.time())
    safe_reason = redact(reason)[:200]
    with tx(conn):
        conn.execute(
            "UPDATE jobs SET status='error',finished_at=?,lease_until=NULL,retry_at=?,"
            "retry_remaining=MAX(retry_remaining-1,0),last_error=? "
            "WHERE kind=? AND job_key=? AND status='running' AND ownership_token=?",
            (now, now + delay, safe_reason, PHASE2, PHASE2_KEY, token),
        )


def set_thread_mode(conn, thread_id: str, mode: str, cfg: Config | None = None) -> None:
    with tx(conn):
        conn.execute(
            "INSERT INTO thread_state(thread_id,memory_mode) VALUES(?,?) "
            "ON CONFLICT(thread_id) DO UPDATE SET memory_mode=excluded.memory_mode",
            (thread_id, mode),
        )
    if cfg is not None and mode in ("disabled", "polluted"):
        _remove_thread_sidecars(cfg, thread_id, conn=conn)
        if not cfg.read_only:
            scope_key = get_rv_meta(conn, "scope_key", "")
            rebuild_catalog(cfg, conn, scope_key)


def _remove_thread_sidecars_checked(
    cfg: Config, thread_id: str, conn: sqlite3.Connection | None = None
) -> tuple[list[str], list[str]]:
    """Remove active and archived sidecars for thread_id, surfacing unlink/read errors (RV-016)."""
    removed: list[str] = []
    errors: list[str] = []
    target_names: set[str] = set()
    if conn is not None:
        row = conn.execute("SELECT * FROM stage1_outputs WHERE thread_id=?", (thread_id,)).fetchone()
        if row is not None:
            target_names.add(rollout_summary_stem(row) + ".md")
    dirs = [cfg.root / "rollout_summaries", cfg.archive_dir]
    needle = f"thread_id: {thread_id}"
    for d in dirs:
        if not d.is_dir():
            continue
        try:
            entries = list(d.glob("*.md"))
        except OSError as exc:
            errors.append(f"listdir:{d.name}:{type(exc).__name__}")
            continue
        for f in entries:
            if f.name.startswith(".") or f.is_symlink():
                continue
            should_rm = f.name in target_names
            if not should_rm:
                try:
                    head = f.read_text(encoding="utf-8", errors="replace").splitlines()[:6]
                    if any(ln.strip() == needle for ln in head):
                        should_rm = True
                except OSError as exc:
                    errors.append(f"read:{f.name}:{type(exc).__name__}")
                    continue
            if should_rm:
                try:
                    f.unlink()
                    removed.append(str(f.name))
                except OSError as exc:
                    errors.append(f"unlink:{f.name}:{type(exc).__name__}")
    return removed, errors


def _remove_thread_sidecars(cfg: Config, thread_id: str, conn: sqlite3.Connection | None = None) -> list[str]:
    removed, _errors = _remove_thread_sidecars_checked(cfg, thread_id, conn=conn)
    return removed


def thread_enabled(conn, thread_id: str) -> bool:
    if is_session_denied(conn, thread_id):
        return False
    row = conn.execute("SELECT memory_mode FROM thread_state WHERE thread_id=?", (thread_id,)).fetchone()
    return row["memory_mode"] == "enabled" if row else True


def select_phase2_inputs(conn, cfg: Config) -> list[sqlite3.Row]:
    """Select active phase-2 inputs using MAX(last_usage, source_updated_at) and excluding denied/tainted rows."""
    cutoff = int(time.time()) - cfg.max_unused_days * 86400
    page = max(1, min(cfg.max_raw_memories_for_consolidation, 512))
    has_deny = _has_table(conn, "rv_deny")
    out_cols = {r["name"] for r in conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
    taint_clause = "AND COALESCE(so.taint_reextract_pending, 0) = 0 " if "taint_reextract_pending" in out_cols else ""
    deny_clause = (
        "AND NOT EXISTS (SELECT 1 FROM rv_deny AS d WHERE d.kind='session' AND d.target_id=so.thread_id) "
        if has_deny
        else ""
    )
    selected: list[sqlite3.Row] = []
    offset = 0
    while len(selected) < cfg.max_raw_memories_for_consolidation:
        keys = conn.execute(
            "SELECT so.thread_id, so.source_updated_at FROM stage1_outputs AS so "
            "LEFT JOIN thread_state AS ts ON ts.thread_id = so.thread_id "
            "WHERE COALESCE(ts.memory_mode,'enabled')='enabled' "
            "AND (length(trim(so.raw_memory))>0 OR length(trim(so.rollout_summary))>0) "
            f"{taint_clause}"
            f"{deny_clause}"
            "AND MAX(COALESCE(so.last_usage, 0), so.source_updated_at) >= ? "
            "ORDER BY COALESCE(so.usage_count,0) DESC, MAX(COALESCE(so.last_usage, 0), so.source_updated_at) DESC, "
            "so.source_updated_at DESC, so.thread_id DESC LIMIT ? OFFSET ?",
            (cutoff, page, offset),
        ).fetchall()
        if not keys:
            break
        for key in keys:
            row = conn.execute(
                "SELECT * FROM stage1_outputs WHERE thread_id=? AND source_updated_at=?",
                (key["thread_id"], key["source_updated_at"]),
            ).fetchone()
            if row is None:
                continue
            if not thread_enabled(conn, row["thread_id"]):
                continue
            if "taint_reextract_pending" in row.keys() and int(row["taint_reextract_pending"] or 0) != 0:
                continue
            selected.append(row)
            if len(selected) >= cfg.max_raw_memories_for_consolidation:
                break
        offset += len(keys)
    return sorted(selected, key=lambda r: r["thread_id"])


def _content_text(content) -> str:
    out = []
    for part in content or []:
        t = part.get("type")
        if t in ("input_text", "output_text", "text"):
            out.append(part.get("text", ""))
        elif t == "input_image":
            out.append("[image omitted]")
        elif t == "input_audio":
            out.append("[audio omitted]")
    return "".join(out)


TIER_LABEL = {
    "human": "human user",
    "final": "assistant final",
    "commentary": "assistant commentary",
    "other_agent": "other agent",
    "context": "harness context",
    "tool": "tool",
}


def tier_of(item: dict) -> str:
    t = item.get("type")
    if t in ("agent_message", "function_call", "function_call_output"):
        return "other_agent" if t == "agent_message" else "tool"
    if t == "message":
        text = _content_text(item.get("content"))
        if "<subagent_notification>" in text:
            return "other_agent"
        if item.get("phase") == "commentary":
            return "commentary"
        if item.get("role") == "user":
            return "context" if "<environment_context>" in text else "human"
        return "final"
    return "tool"


MAX_RECORD_BYTES = 1024 * 1024


def read_rollout(path: Path, max_bytes: int = 8 * 1024 * 1024,
                 max_record_bytes: int = MAX_RECORD_BYTES) -> tuple[dict, list[dict]]:
    """从尾部向前保留最近 max_bytes 的证据，再恢复时间序（对齐上游 ReverseJsonlScanner）。"""
    raw_lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    if not raw_lines:
        raise ValueError(f"empty rollout: {path}")
    first = raw_lines[0]
    if len(first.encode()) > max_record_bytes:
        raise ValueError("session metadata exceeds record limit")
    try:
        head = json.loads(first)
    except json.JSONDecodeError as e:
        raise ValueError(f"invalid session metadata: {e}") from e
    if head.get("type") != "session_meta":
        raise ValueError("rollout must start with session_meta")
    meta = head.get("payload", {})

    kept, budget = [], max_bytes
    for line in reversed(raw_lines[1:]):
        size = len(line.encode())
        if size > max_record_bytes:
            continue
        if size > budget:
            break
        budget -= size
        kept.append(line)
    kept.reverse()

    items = []
    for line in kept:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("type") != "response_item":
            continue
        items.append(obj.get("payload", {}))
    return meta, items


def last_activity_ts(path: Path) -> int | None:
    """线程最后活动时间（近似 threads.updated_at）：取 rollout 里最大时间戳。"""
    best = None
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines()[-200:]:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        ts = obj.get("timestamp")
        if not ts:
            continue
        try:
            v = int(datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp())
        except ValueError:
            continue
        best = v if best is None else max(best, v)
    return best


def serialize_item(it: dict) -> str:
    tier = tier_of(it)
    text = _content_text(it.get("content")) if it.get("type") == "message" else json.dumps(it, ensure_ascii=False)
    if text.strip():
        seq = it.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool):
            header = f"[{TIER_LABEL[tier]} | seq={seq}]"
        else:
            header = f"[{TIER_LABEL[tier]}]"
        return f"{header}\n{redact(text)}\n"
    return ""


def serialize_v1(items: list[dict]) -> str:
    out = []
    for it in items:
        block = serialize_item(it)
        if block:
            out.append(block)
    return "\n".join(out)


def build_rollout_window_with_items(
    items: list[dict],
    char_budget: int,
    *,
    start_index: int = 0,
    start_offset: int = 0,
) -> tuple[str, int, int, bool, list[dict]]:
    """Build contiguous window returning exact covered item fragments (never future items, RV-025)."""
    n = len(items)
    if n == 0:
        return ("", 0, 0, False, [])
    budget = max(1, int(char_budget))
    blocks = [serialize_item(it) for it in items]

    raw_idx = int(start_index)
    if raw_idx < 0 or raw_idx > n:
        idx = 0
        off = 0
    else:
        idx = raw_idx
        off = max(0, int(start_offset))

    while idx < n:
        b = blocks[idx]
        if not b or off >= len(b):
            idx += 1
            off = 0
        else:
            break

    if idx >= n:
        return ("", n, 0, False, [])

    parts: list[str] = []
    window_items: list[dict] = []
    used = 0
    next_idx = idx
    next_off = off

    while next_idx < n:
        b = blocks[next_idx]
        if not b:
            next_idx += 1
            next_off = 0
            continue
        rem = b[next_off:] if next_off > 0 else b
        if not rem:
            next_idx += 1
            next_off = 0
            continue
        sep = "\n" if parts else ""
        if used + len(sep) + len(rem) <= budget:
            if sep:
                parts.append(sep)
            parts.append(rem)
            used += len(sep) + len(rem)
            if next_off == 0:
                window_items.append(items[next_idx])
            else:
                it_copy = dict(items[next_idx])
                if it_copy.get("type") == "message":
                    it_copy["content"] = [{"type": "input_text", "text": rem}]
                else:
                    it_copy["output"] = rem
                window_items.append(it_copy)
            next_idx += 1
            next_off = 0
        elif not parts:
            # Single item (or remaining tail) alone exceeds budget: split strictly by offset.
            piece = rem[:budget]
            parts.append(piece)
            it_copy = dict(items[next_idx])
            if it_copy.get("type") == "message":
                it_copy["content"] = [{"type": "input_text", "text": piece}]
            else:
                it_copy["output"] = piece
            window_items.append(it_copy)
            next_off += len(piece)
            if next_off >= len(b):
                next_idx += 1
                next_off = 0
            break
        else:
            break

    while next_idx < n:
        b = blocks[next_idx]
        if not b or next_off >= len(b):
            next_idx += 1
            next_off = 0
        else:
            break

    has_more = next_idx < n
    return ("".join(parts), next_idx, next_off, has_more, window_items)


def build_rollout_window(
    items: list[dict],
    char_budget: int,
    *,
    start_index: int = 0,
    start_offset: int = 0,
) -> tuple[str, int, int, bool]:
    text, next_idx, next_off, has_more, _window_items = build_rollout_window_with_items(
        items, char_budget, start_index=start_index, start_offset=start_offset
    )
    return (text, next_idx, next_off, has_more)


# ---------------------------------------------------------------- 报文层（统一复用 agent._post_responses）


def _post_responses(url: str, body: dict, api_key: str, attempts: int = 3):
    return agent_mod._post_responses(url, body, api_key, attempts=attempts, opener=urllib.request.urlopen)


def call_model(cfg: Config, model: str, developer: str, user: str,
               schema: dict | None = None, schema_name: str = "mempipe") -> str:
    base_url = validate_endpoint_config(cfg)
    body = {
        "model": model,
        "input": [
            {"type": "message", "role": "developer",
             "content": [{"type": "input_text", "text": developer}]},
            {"type": "message", "role": "user",
             "content": [{"type": "input_text", "text": user}]},
        ],
        "text": {"verbosity": "low"},
        "reasoning": {"effort": "low", "context": "all_turns"},
        "store": False,
        "include": ["reasoning.encrypted_content"],
    }
    if schema:
        body["text"]["format"] = {"type": "json_schema", "name": schema_name, "strict": True, "schema": schema}
    data = _post_responses(base_url + "/responses", body, cfg.api_key)
    if isinstance(data.get("output_text"), str):
        return data["output_text"]
    return "".join(
        c.get("text", "")
        for item in data.get("output", [])
        for c in (item.get("content") or [])
        if c.get("type") in ("output_text", "text")
    )


# ---------------------------------------------------------------- 工作区文件

def _uuid_timestamp(value: str) -> datetime | None:
    """UUIDv7 的前 48 bit 是毫秒时间戳；UUIDv1 用 .time（100ns since 1582）。"""
    try:
        u = uuid.UUID(value)
    except ValueError:
        return None
    if u.version == 7:
        ms = u.int >> 80
        try:
            return datetime.fromtimestamp(ms / 1000, timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    if u.version == 1:
        try:
            from datetime import timedelta
            return datetime(1582, 10, 15, tzinfo=timezone.utc) + timedelta(microseconds=u.time / 10)
        except Exception:  # noqa: BLE001
            return None
    return None


def rollout_summary_stem(row) -> str:
    tid = row["thread_id"]
    seed = 0
    try:
        seed = uuid.UUID(tid).int & 0xFFFF_FFFF
    except ValueError:
        for b in tid.encode():
            seed = (seed * 31 + b) & 0xFFFFFFFF
    alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
    v = seed % (62 ** 4)
    chars = ["0"] * 4
    for i in range(3, -1, -1):
        chars[i] = alphabet[v % 62]
        v //= 62
    ts_dt = _uuid_timestamp(tid) or datetime.fromtimestamp(row["source_updated_at"], timezone.utc)
    prefix = f"{ts_dt.strftime('%Y-%m-%dT%H-%M-%S')}-{''.join(chars)}"
    slug = row["rollout_slug"]
    if not slug:
        return prefix
    s = re.sub(r"[^a-z0-9]", "_", slug.lower())[:60].rstrip("_")
    return f"{prefix}-{s}" if s else prefix


def _meta_for(cfg: Config, tid: str) -> dict:
    if cfg.state_path.exists():
        try:
            return json.loads(cfg.state_path.read_text(encoding="utf-8")).get(tid, {})
        except (json.JSONDecodeError, OSError):
            return {}
    return {}


SUMMARY_SKELETON = "v1\n\n## User Profile\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n"


def seed_summary(cfg: Config) -> None:
    """与上游一致：workspace 初始化时播种四标题骨架（实测 79B）。"""
    p = cfg.root / "memory_summary.md"
    if not p.exists():
        atomic_write_text(p, SUMMARY_SKELETON)


def _iso(ts: int) -> str:
    """上游用 RFC3339 带 +00:00，不是 Z。"""
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def _render_sidecar_text(cfg: Config, row: sqlite3.Row) -> str:
    meta = _meta_for(cfg, row["thread_id"])
    row_keys = set(row.keys())
    rollout_path = meta.get("rollout_path") or (row["sync_rollout_path"] if "sync_rollout_path" in row_keys else "") or ""
    cwd = meta.get("cwd") or (row["sync_cwd"] if "sync_cwd" in row_keys else "") or ""
    lines = [
        f"thread_id: {row['thread_id']}",
        f"updated_at: {_iso(row['source_updated_at'])}",
        f"rollout_path: {rollout_path}",
        f"cwd: {cwd}",
    ]
    if meta.get("git_branch"):
        lines.append(f"git_branch: {meta['git_branch']}")
    lines += ["", row["rollout_summary"]]
    return "\n".join(lines) + "\n"


def sync_workspace(cfg: Config, rows, conn: sqlite3.Connection | None = None) -> bool:
    """Sync active & archived sidecars; return True if any file or retention row changed (RV-035)."""
    root = cfg.root
    root.mkdir(parents=True, exist_ok=True)
    seed_summary(cfg)
    summaries = root / "rollout_summaries"
    summaries.mkdir(exist_ok=True)
    archive_dir = cfg.archive_dir
    archive_dir.mkdir(parents=True, exist_ok=True)
    changed = False
    keep = set()
    active_tids: set[str] = set()
    for row in rows:
        tid = row["thread_id"]
        active_tids.add(tid)
        stem = rollout_summary_stem(row)
        fname = stem + ".md"
        keep.add(fname)
        dst = summaries / fname
        rendered = _render_sidecar_text(cfg, row)
        if not dst.is_file() or dst.read_text(encoding="utf-8", errors="replace") != rendered:
            atomic_write_text(dst, rendered)
            changed = True
        archived_copy = archive_dir / fname
        if archived_copy.is_file() and not archived_copy.is_symlink():
            try:
                archived_copy.unlink()
                changed = True
            except OSError:
                pass
    for f in summaries.glob("*.md"):
        if f.name.startswith("."):
            continue
        if f.name not in keep:
            f.unlink()
            changed = True

    # Decouple active consolidation pool from cold archive (D3: archive sits OUTSIDE memories_v2/).
    if conn is not None and not cfg.read_only:
        now_sec = int(time.time())
        keep_archive: set[str] = set()
        out_cols = {r["name"] for r in conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
        all_rows = conn.execute("SELECT * FROM stage1_outputs").fetchall()
        archived_updates: list[tuple[int, str]] = []
        active_updates: list[str] = []
        for r in all_rows:
            tid = r["thread_id"]
            if tid in active_tids:
                if "retention_state" in out_cols and (r["retention_state"] != "active" or r["archived_at"] is not None):
                    active_updates.append(tid)
                continue
            if not thread_enabled(conn, tid):
                continue
            if "taint_reextract_pending" in out_cols and int(r["taint_reextract_pending"] or 0) != 0:
                continue
            has_text = bool((r["raw_memory"] or "").strip() or (r["rollout_summary"] or "").strip())
            if not has_text:
                continue
            stem = rollout_summary_stem(r)
            fname = stem + ".md"
            keep_archive.add(fname)
            arch_dst = archive_dir / fname
            arch_rendered = _render_sidecar_text(cfg, r)
            if not arch_dst.is_file() or arch_dst.read_text(encoding="utf-8", errors="replace") != arch_rendered:
                atomic_write_text(arch_dst, arch_rendered)
                changed = True
            if "retention_state" in out_cols and r["retention_state"] != "archived":
                archived_updates.append((now_sec, tid))
        for f in archive_dir.glob("*.md"):
            if f.name.startswith("."):
                continue
            if f.name not in keep_archive:
                try:
                    f.unlink()
                    changed = True
                except OSError:
                    pass
        if archived_updates or active_updates:
            changed = True
            with tx(conn):
                if archived_updates:
                    conn.executemany(
                        "UPDATE stage1_outputs SET retention_state='archived', archived_at=? WHERE thread_id=?",
                        archived_updates,
                    )
                if active_updates:
                    conn.executemany(
                        "UPDATE stage1_outputs SET retention_state='active', archived_at=NULL WHERE thread_id=?",
                        [(t,) for t in active_updates],
                    )

    if cfg.version == "v1":
        raw = ["# Raw Memories", ""]
        if not rows:
            raw.append("No raw memories yet.")
        else:
            raw.append("Merged stage-1 raw memories (stable ascending thread-id order):")
            raw.append("")
            for row in rows:
                meta = _meta_for(cfg, row["thread_id"])
                row_keys = set(row.keys())
                rollout_path = meta.get("rollout_path") or (row["sync_rollout_path"] if "sync_rollout_path" in row_keys else "") or ""
                cwd = meta.get("cwd") or (row["sync_cwd"] if "sync_cwd" in row_keys else "") or ""
                raw += [
                    f"## Thread `{row['thread_id']}`",
                    f"updated_at: {_iso(row['source_updated_at'])}",
                    f"cwd: {cwd}",
                    f"rollout_path: {rollout_path}",
                    f"rollout_summary_file: {rollout_summary_stem(row)}.md",
                    "",
                    row["raw_memory"].strip(),
                    "",
                ]
        atomic_write_text(root / "raw_memories.md", "\n".join(raw) + "\n")
    return changed


def _alloc_stable_doc_id(conn: sqlite3.Connection, kind: str, source_key: str, content_hash: str) -> tuple[int, int]:
    """Allocate a persistent stable doc_id by (kind, source_key) and bump doc_rev only on content change (RV-022)."""
    if not _has_table(conn, "catalog_doc_ids"):
        conn.execute(
            "CREATE TABLE IF NOT EXISTS catalog_doc_ids ("
            "  doc_id       INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  kind         TEXT NOT NULL,"
            "  source_key   TEXT NOT NULL,"
            "  content_hash TEXT NOT NULL DEFAULT '',"
            "  doc_rev      INTEGER NOT NULL DEFAULT 1,"
            "  UNIQUE(kind, source_key))"
        )
    row = conn.execute(
        "SELECT doc_id, content_hash, doc_rev FROM catalog_doc_ids WHERE kind=? AND source_key=?",
        (kind, source_key),
    ).fetchone()
    if row is None:
        cur = conn.execute(
            "INSERT INTO catalog_doc_ids(kind, source_key, content_hash, doc_rev) VALUES(?, ?, ?, 1)",
            (kind, source_key, content_hash),
        )
        return (int(cur.lastrowid), 1)
    did = int(row["doc_id"])
    rev = int(row["doc_rev"] or 1)
    if str(row["content_hash"] or "") != content_hash:
        rev += 1
        conn.execute(
            "UPDATE catalog_doc_ids SET content_hash=?, doc_rev=? WHERE doc_id=?",
            (content_hash, rev, did),
        )
    return (did, rev)


def rebuild_catalog_detailed(cfg: Config, conn: sqlite3.Connection, scope_key: str = "") -> dict[str, Any]:
    """Atomically materialize DELETE-mode catalog.sqlite + index.sqlite with shared catalog_gen (RV-006/022/023/031)."""
    if cfg.read_only:
        return {"doc_count": 0, "catalog_gen": "", "index_ok": True, "index_error": None, "index_stats": {}}
    cfg.home.mkdir(parents=True, exist_ok=True)
    effective_scope = scope_key or get_rv_meta(conn, "scope_key", "")
    epoch_raw = get_rv_meta(conn, "source_epoch", "1")
    try:
        source_epoch = max(1, int(epoch_raw))
    except ValueError:
        source_epoch = 1

    out_cols = {r["name"] for r in conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
    has_deny = _has_table(conn, "rv_deny")
    denied_ids = (
        {r["target_id"] for r in conn.execute("SELECT target_id FROM rv_deny WHERE kind='session'").fetchall()}
        if has_deny
        else set()
    )
    active_dir = cfg.root / "rollout_summaries"
    archive_dir = cfg.archive_dir
    rows = conn.execute("SELECT * FROM stage1_outputs ORDER BY source_updated_at DESC, thread_id ASC").fetchall()

    # Centralized source eligibility map (RV-006 + RV-031).
    quarantined_ids: set[str] = set()
    retention_by_tid: dict[str, str] = {}
    for r in rows:
        tid = str(r["thread_id"])
        if "taint_reextract_pending" in out_cols and int(r["taint_reextract_pending"] or 0) != 0:
            quarantined_ids.add(tid)
        ret_state = str(r["retention_state"] or "active") if "retention_state" in out_cols else "active"
        retention_by_tid[tid] = ret_state

    def _source_eligible(sid: str) -> bool:
        return bool(sid) and sid not in denied_ids and sid not in quarantined_ids and thread_enabled(conn, sid)

    with tx(conn):
        prev_gen_raw = get_rv_meta(conn, "catalog_gen", "0")
        try:
            next_gen = int(prev_gen_raw) + 1
        except ValueError:
            next_gen = 1
        catalog_gen = str(next_gen)
        set_rv_meta(conn, "catalog_gen", catalog_gen)

        pending_docs: list[tuple] = []
        for r in rows:
            tid = str(r["thread_id"])
            if not _source_eligible(tid):
                continue
            body = str(r["rollout_summary"] or "").strip()
            if not body:
                continue
            stem = rollout_summary_stem(r)
            fname = stem + ".md"
            ret_state = retention_by_tid.get(tid, "active")
            if (active_dir / fname).is_file():
                rel_path = f"rollout_summaries/{fname}"
                doc_state = "active"
            elif (archive_dir / fname).is_file():
                rel_path = f"rollout_archive/{fname}"
                doc_state = "archived"
            else:
                rel_path = f"rollout_summaries/{fname}" if ret_state == "active" else f"rollout_archive/{fname}"
                doc_state = "archived" if ret_state == "archived" else "active"
            at_ms = int(r["source_updated_at"] or 0) * 1000
            title = str(r["rollout_slug"] or tid)[:160]
            chash = hashlib.sha256(f"{title}\n{body}".encode("utf-8")).hexdigest()
            doc_id, doc_rev = _alloc_stable_doc_id(conn, "rollout", tid, chash)
            meta = json.dumps(
                {
                    "thread_id": tid,
                    "cwd": str(r["sync_cwd"] or "") if "sync_cwd" in out_cols else "",
                    "usage_count": int(r["usage_count"] or 0),
                    "last_usage": r["last_usage"],
                },
                ensure_ascii=False,
            )
            pending_docs.append((
                doc_id, doc_rev, source_epoch, effective_scope, "rollout", doc_state,
                tid, rel_path, None, None, at_ms, title, body, meta,
            ))

        if _has_table(conn, "evidence_spans"):
            sp_rows = conn.execute(
                "SELECT span_id, scope_key, session_id, seq, role, ts_ms, text "
                "FROM evidence_spans WHERE state = 'active' ORDER BY ts_ms DESC, span_id DESC"
            ).fetchall()
            for sp in sp_rows:
                sp_sid = str(sp["session_id"])
                if not _source_eligible(sp_sid):
                    continue
                sp_text = str(sp["text"] or "").strip()
                if not sp_text:
                    continue
                sp_seq = int(sp["seq"]) if sp["seq"] is not None else None
                sp_scope = str(sp["scope_key"] or effective_scope)
                sp_state = "archived" if retention_by_tid.get(sp_sid) == "archived" else "active"
                sp_title = f"{sp['role']} · {sp_sid}"[:160]
                chash = hashlib.sha256(f"{sp_title}\n{sp_text}".encode("utf-8")).hexdigest()
                doc_id, doc_rev = _alloc_stable_doc_id(conn, "evidence", f"{sp_sid}:{sp['span_id']}", chash)
                sp_meta = json.dumps(
                    {
                        "span_id": int(sp["span_id"]),
                        "session_id": sp_sid,
                        "role": str(sp["role"] or ""),
                        "seq": sp_seq,
                    },
                    ensure_ascii=False,
                )
                pending_docs.append((
                    doc_id, doc_rev, source_epoch, sp_scope, "evidence", sp_state,
                    sp_sid, None, sp_seq, sp_seq, int(sp["ts_ms"] or 0), sp_title, sp_text, sp_meta,
                ))

        if _has_table(conn, "verified_facts"):
            vf_rows = conn.execute(
                "SELECT fact_id, scope_key, subject_display, attribute_norm, value_text, status, "
                "       authority, source_session_id, source_seq, source_ts_ms, quote "
                "FROM verified_facts WHERE status IN ('verified', 'conflicted') "
                "ORDER BY updated_at_ms DESC, fact_id DESC"
            ).fetchall()
            for vf in vf_rows:
                vf_sid = str(vf["source_session_id"])
                if not _source_eligible(vf_sid):
                    continue
                vf_seq = int(vf["source_seq"]) if vf["source_seq"] is not None else None
                vf_scope = str(vf["scope_key"] or effective_scope)
                vf_state = "archived" if retention_by_tid.get(vf_sid) == "archived" else "active"
                vf_title = f"{vf['subject_display']} {vf['attribute_norm']}"[:160]
                vf_body = f"{vf['subject_display']} {vf['attribute_norm']} = {vf['value_text']} | {vf['quote']}"
                chash = hashlib.sha256(f"{vf_title}\n{vf_body}\n{vf['status']}".encode("utf-8")).hexdigest()
                doc_id, doc_rev = _alloc_stable_doc_id(conn, "fact", str(vf["fact_id"]), chash)
                vf_meta = json.dumps(
                    {
                        "fact_id": int(vf["fact_id"]),
                        "subject": str(vf["subject_display"]),
                        "attribute": str(vf["attribute_norm"]),
                        "value": str(vf["value_text"]),
                        "status": str(vf["status"]),
                        "authority": str(vf["authority"]),
                        "source_session_id": vf_sid,
                        "source_seq": vf_seq,
                    },
                    ensure_ascii=False,
                )
                pending_docs.append((
                    doc_id, doc_rev, source_epoch, vf_scope, "fact", vf_state,
                    vf_sid, None, vf_seq, vf_seq, int(vf["source_ts_ms"] or 0), vf_title, vf_body, vf_meta,
                ))

    tmp_path = cfg.catalog_path.with_name(f".catalog.{uuid.uuid4().hex}.tmp")
    c_conn = sqlite3.connect(tmp_path, isolation_level=None, timeout=30.0)
    try:
        c_conn.execute("PRAGMA journal_mode=DELETE")
        c_conn.execute("PRAGMA synchronous=NORMAL")
        c_conn.executescript(
            """
            CREATE TABLE docs (
              doc_id       INTEGER PRIMARY KEY,
              doc_rev      INTEGER NOT NULL DEFAULT 1,
              source_epoch INTEGER NOT NULL DEFAULT 1,
              scope_key    TEXT NOT NULL,
              kind         TEXT NOT NULL,
              state        TEXT NOT NULL,
              source_id    TEXT NOT NULL,
              rel_path     TEXT,
              seq_start    INTEGER,
              seq_end      INTEGER,
              at_ms        INTEGER NOT NULL,
              title        TEXT NOT NULL,
              body         TEXT NOT NULL,
              meta_json    TEXT NOT NULL DEFAULT '{}'
            );
            CREATE INDEX idx_docs_filter ON docs(scope_key, state, kind, at_ms DESC);
            CREATE INDEX idx_docs_source ON docs(source_id);
            CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            """
        )
        c_conn.execute("BEGIN")
        c_conn.execute("INSERT INTO catalog_meta(key, value) VALUES('catalog_gen', ?)", (catalog_gen,))
        c_conn.execute("INSERT INTO catalog_meta(key, value) VALUES('source_epoch', ?)", (str(source_epoch),))
        c_conn.executemany(
            "INSERT INTO docs(doc_id,doc_rev,source_epoch,scope_key,kind,state,source_id,rel_path,"
            "seq_start,seq_end,at_ms,title,body,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            pending_docs,
        )
        c_conn.execute("COMMIT")
        c_conn.close()
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, cfg.catalog_path)
    except BaseException:
        try:
            c_conn.close()
        except Exception:
            pass
        try:
            tmp_path.unlink(missing_ok=True)
        except Exception:
            pass
        raise

    # Atomically refresh paired FTS5 index.sqlite; on failure unlink stale index so queries degrade safely (RV-023).
    index_ok = True
    index_error: str | None = None
    index_stats: dict[str, Any] = {}
    try:
        index_stats = search_index_mod.rebuild_index(cfg.catalog_path, cfg.index_path)
        with tx(conn):
            conn.execute("DELETE FROM rv_meta WHERE key='index_rebuild_error'")
    except Exception as exc:  # noqa: BLE001
        index_ok = False
        index_error = f"index_rebuild_failed:{type(exc).__name__}"
        try:
            cfg.index_path.unlink(missing_ok=True)
        except OSError:
            pass
        with tx(conn):
            set_rv_meta(conn, "index_rebuild_error", index_error)
    return {
        "doc_count": len(pending_docs),
        "catalog_gen": catalog_gen,
        "index_ok": index_ok,
        "index_error": index_error,
        "index_stats": index_stats,
    }


def rebuild_catalog(cfg: Config, conn: sqlite3.Connection, scope_key: str = "") -> int:
    return int(rebuild_catalog_detailed(cfg, conn, scope_key)["doc_count"])


def scrub_summary_for_threads(cfg: Config, thread_ids: list[str], *, remaining_active_count: int) -> None:
    """Reset summary to clean skeleton on delete (RV-007) and remove stale Phase-2 diffs (RV-016)."""
    baseline_mod.remove_diff_file(cfg.root)
    p = cfg.root / "memory_summary.md"
    if not p.is_file():
        return
    if remaining_active_count <= 0 or bool(thread_ids):
        atomic_write_text(p, SUMMARY_SKELETON)


def summary_has_content(cfg: Config) -> bool:
    """去掉版本行与标题后是否还有正文。仅用于告警：上游允许 no-op，不据此判失败。"""
    p = cfg.root / "memory_summary.md"
    if not p.exists():
        return False
    body = [
        ln.strip()
        for ln in p.read_text(encoding="utf-8").splitlines()
        if ln.strip() and ln.strip() != "v1" and not ln.strip().startswith("#")
    ]
    return bool(body)


def validate_artifacts(cfg: Config, target_root: Path | None = None) -> tuple[bool, str]:
    root = target_root if target_root is not None else cfg.root
    if any(p.is_symlink() for p in root.rglob("*")):
        return False, "workspace contains symlink"
    if cfg.version == "v1" and not (root / "MEMORY.md").is_file():
        return False, "MEMORY.md missing"
    summary = root / "memory_summary.md"
    if not summary.is_file():
        return False, "memory_summary.md missing"
    text = summary.read_text(encoding="utf-8")
    if not text.strip():
        return False, "memory_summary.md empty"
    if text.splitlines()[0] != "v1":
        return False, "memory_summary.md first line must be v1"
    if cfg.version == "v2":
        if len(text.encode()) >= 10_000:
            return False, "v2 summary >= 10000 bytes"
        for h in ("## User Profile", "## User preferences", "## General Tips", "## What's in Memory"):
            if not any(line.strip() == h for line in text.splitlines()):
                return False, f"v2 summary missing heading {h}"
    return True, "ok"


# ---------------------------------------------------------------- phase 1

SCHEMA_V1 = {
    "type": "object",
    "properties": {
        "rollout_summary": {"type": "string"},
        "rollout_slug": {"type": ["string", "null"]},
        "raw_memory": {"type": "string"},
    },
    "required": ["rollout_summary", "rollout_slug", "raw_memory"],
    "additionalProperties": False,
}
SCHEMA_V2 = {
    "type": "object",
    "properties": {
        "rollout_summary": {"type": "string"},
        "rollout_slug": {"type": "string"},
        "fact_claims": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "subject": {"type": "string"},
                    "attribute": {"type": "string"},
                    "value": {"type": "string"},
                    "quote": {"type": "string"},
                    "source_seq": {"type": "integer"},
                    "authority": {
                        "type": "string",
                        "enum": ["user_explicit", "assistant_confirmed", "tool_observed"],
                    },
                    "operation": {
                        "type": "string",
                        "enum": ["assert", "supersede", "retract"],
                    },
                    "confirmed_by_seq": {"type": ["integer", "null"]},
                },
                "required": [
                    "subject",
                    "attribute",
                    "value",
                    "quote",
                    "source_seq",
                    "authority",
                    "operation",
                    "confirmed_by_seq",
                ],
                "additionalProperties": False,
            },
        },
    },
    "required": ["rollout_summary", "rollout_slug", "fact_claims"],
    "additionalProperties": False,
}


def _persist_evidence_and_facts_tx(
    conn: sqlite3.Connection,
    scope_key: str,
    tid: str,
    items: list[dict],
    fact_claims: list[dict],
    *,
    now_ms: int,
    defer_activation: bool = False,
) -> dict[str, Any]:
    """Persist raw evidence_spans and apply 7-gate fact governance within caller's active tx (RV-024)."""
    empty_effects: dict[str, list[dict[str, Any]]] = {"retracted": [], "superseded": []}
    verified_spans: list[dict[str, Any]] = []
    if not _has_table(conn, "evidence_spans") and not _has_table(conn, "verified_facts"):
        return {
            "spans": 0,
            "facts_accepted": 0,
            "facts_rejected": 0,
            "effects": empty_effects,
            "verified_spans": verified_spans,
        }
    span_count = 0
    span_state = "quarantined" if defer_activation else "active"
    if _has_table(conn, "evidence_spans"):
        for it in (items or []):
            if not isinstance(it, dict):
                continue
            role = ""
            if it.get("type") == "message":
                r = str(it.get("role") or "")
                role = "user" if r in ("user", "human") else ("assistant" if r == "assistant" else "")
            elif it.get("type") in ("tool_result", "function_call_output", "tool/result"):
                role = "tool"
            if not role:
                continue
            txt = redact(_content_text(it.get("content")) if it.get("type") == "message" else str(it.get("output") or ""))
            txt = txt.strip()
            if not txt:
                continue
            seq_raw = it.get("seq")
            seq_val = int(seq_raw) if isinstance(seq_raw, int) and not isinstance(seq_raw, bool) else None
            chash = hashlib.sha256(txt.encode("utf-8")).hexdigest()
            dedupe = f"{tid}:{seq_val if seq_val is not None else 'na'}:{role}:{chash[:12]}"
            ts_val = int(it.get("ts_ms") or now_ms)
            cur = conn.execute(
                "INSERT OR IGNORE INTO evidence_spans("
                "  dedupe_key, scope_key, session_id, seq, role, ts_ms, text, content_hash, state"
                ") VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (dedupe, scope_key, tid, seq_val, role, ts_val, txt[:8000], chash, span_state),
            )
            span_count += int(cur.rowcount or 0)
            verified_spans.append({
                "dedupe_key": dedupe,
                "scope_key": scope_key,
                "session_id": tid,
                "seq": seq_val,
                "role": role,
                "content_hash": chash,
            })
    fg_res: dict[str, Any] = {"accepted": 0, "rejected": 0, "effects": empty_effects}
    if fact_claims and _has_table(conn, "verified_facts"):
        fg_res = fg_mod.apply_fact_claims(conn, scope_key, tid, fact_claims, items, now_ms=now_ms)
    return {
        "spans": span_count,
        "facts_accepted": int(fg_res["accepted"]),
        "facts_rejected": int(fg_res["rejected"]),
        "effects": fg_res.get("effects") or empty_effects,
        "verified_spans": verified_spans,
    }


def _persist_evidence_and_facts(
    conn: sqlite3.Connection,
    scope_key: str,
    tid: str,
    items: list[dict],
    fact_claims: list[dict],
    *,
    now_ms: int,
) -> dict[str, Any]:
    with tx(conn):
        return _persist_evidence_and_facts_tx(conn, scope_key, tid, items, fact_claims, now_ms=now_ms)


def _extract_ex(
    cfg: Config,
    conn,
    tid: str,
    items: list[dict],
    cwd: str,
    watermark: int,
    rollout_path: str,
    *,
    watermark_ms: int | None = None,
    event_seq: int | None = None,
    force_clean_rebuild: bool = False,
    defer_evidence_activation: bool = False,
) -> dict[str, object]:
    """抽取内核：校验配置 → claim → 连续逐窗抽取 → 调模型 → 单事务落库。"""
    validate_endpoint_config(cfg)
    wm_sec, wm_ms, ev_seq = _cursor_tuple(watermark, watermark_ms, event_seq)
    outcome, token = claim_stage1(
        conn,
        tid,
        wm_sec,
        watermark_ms=wm_ms,
        event_seq=ev_seq,
        force_clean_rebuild=force_clean_rebuild,
    )
    if outcome != "Claimed" or not token:
        cinfo = _get_stage1_cursor_info(conn, tid)
        return {
            "outcome": outcome,
            "detail": "not claimed",
            "has_more": bool(cinfo["has_more"]),
            "cursor_schema_v": int(cinfo["cursor_schema_v"]),
            "output_gen": None,
            "needs_sync": False,
            "fact_effects": {"retracted": [], "superseded": []},
            "fact_inval_marked": False,
            "verified_spans": [],
        }

    v2 = cfg.version == "v2"
    tpl_root = _templates_dir(cfg)
    system = (tpl_root / ("stage_one_system_v2.md" if v2 else "stage_one_system.md")).read_text(encoding="utf-8")
    tpl = (tpl_root / ("stage_one_input_v2.md" if v2 else "stage_one_input.md")).read_text(encoding="utf-8")

    # #7: Only use raw-seq pagination when EVERY item has a strictly increasing real sequence.
    # Mixed seq / seq=None batches must paginate strictly by normalized item index + offset.
    item_raw_seqs = [_item_raw_seq(it) for it in items]
    all_strict_raw_seq = (
        bool(item_raw_seqs)
        and all(s is not None for s in item_raw_seqs)
        and all(int(item_raw_seqs[i]) < int(item_raw_seqs[i + 1]) for i in range(len(item_raw_seqs) - 1))  # type: ignore[arg-type]
    )
    detail = _get_stage1_cursor_detail(conn, tid)
    if force_clean_rebuild:
        prev_count, prev_offset = 0, 0
        reset_cursor = True
        is_continuation = False
    elif detail["needs_replay"] or int(detail["cursor_schema_v"]) < 2:
        prev_count, prev_offset = 0, 0
        reset_cursor = True
        is_continuation = True
    elif all_strict_raw_seq and int(detail["raw_seq_mode"]) == 1 and int(detail["processed_raw_seq"]) >= 0:
        last_raw = int(detail["processed_raw_seq"])
        off = int(detail["processed_item_offset"])
        if off > 0:
            found_idx = None
            for idx_i, rs_i in enumerate(item_raw_seqs):
                if rs_i == last_raw:
                    found_idx = idx_i
                    break
            if found_idx is not None:
                prev_count, prev_offset = found_idx, off
            else:
                prev_count = next(
                    (idx_i for idx_i, rs_i in enumerate(item_raw_seqs) if int(rs_i) > last_raw),  # type: ignore[arg-type]
                    len(items),
                )
                prev_offset = 0
        else:
            prev_count = next(
                (idx_i for idx_i, rs_i in enumerate(item_raw_seqs) if int(rs_i) > last_raw),  # type: ignore[arg-type]
                len(items),
            )
            prev_offset = 0
        reset_cursor = False
        is_continuation = last_raw >= 0 or off > 0 or bool(detail["has_more"])
    else:
        prev_count = int(detail["processed_item_count"])
        prev_offset = int(detail["processed_item_offset"])
        prev_has_more = bool(detail["has_more"])
        reset_cursor = prev_count > len(items)
        if reset_cursor:
            prev_count, prev_offset = 0, 0
        is_continuation = (prev_count > 0 or prev_offset > 0 or prev_has_more) and not reset_cursor
    char_budget = max(64, int(cfg.rollout_token_limit) * 4)
    contents, next_idx, next_off, has_more, window_items = build_rollout_window_with_items(
        items,
        char_budget,
        start_index=prev_count,
        start_offset=prev_offset,
    )
    if all_strict_raw_seq:
        next_raw_seq_mode = 1
        if next_off > 0 and next_idx < len(items):
            next_raw_seq = int(item_raw_seqs[next_idx])  # type: ignore[arg-type]
        elif next_idx > 0:
            next_raw_seq = int(item_raw_seqs[next_idx - 1])  # type: ignore[arg-type]
        else:
            next_raw_seq = int(detail["processed_raw_seq"]) if (not reset_cursor and int(detail["raw_seq_mode"]) == 1) else -1
    else:
        next_raw_seq_mode = 0
        next_raw_seq = -1
    if not contents:
        if is_continuation:
            mark_stage1_window_no_new_output(
                conn,
                tid,
                token,
                watermark=wm_sec,
                watermark_ms=wm_ms,
                event_seq=ev_seq,
                processed_item_count=next_idx,
                processed_item_offset=next_off,
                processed_raw_seq=next_raw_seq,
                raw_seq_mode=next_raw_seq_mode,
                has_more=has_more,
                reset_cursor=reset_cursor,
            )
            return {
                "outcome": "Claimed",
                "detail": "no new items",
                "has_more": bool(has_more),
                "cursor_schema_v": 2,
                "output_gen": None,
                "needs_sync": False,
                "fact_effects": {"retracted": [], "superseded": []},
                "fact_inval_marked": False,
                "verified_spans": [],
            }
        mark_stage1_succeeded_no_output(
            conn,
            tid,
            token,
            watermark=wm_sec,
            watermark_ms=wm_ms,
            event_seq=ev_seq,
            processed_item_count=next_idx,
            processed_item_offset=next_off,
            processed_raw_seq=next_raw_seq,
            raw_seq_mode=next_raw_seq_mode,
            has_more=has_more,
            reset_cursor=reset_cursor,
        )
        return {
            "outcome": "Claimed",
            "detail": "no output",
            "has_more": bool(has_more),
            "cursor_schema_v": 2,
            "output_gen": None,
            "needs_sync": False,
            "fact_effects": {"retracted": [], "superseded": []},
            "fact_inval_marked": False,
            "verified_spans": [],
        }

    user = (
        tpl.replace("{{ rollout_path }}", rollout_path)
        .replace("{{ rollout_cwd }}", cwd or "")
        .replace("{{ rollout_git_branch }}", "unknown")
        .replace("{{ rollout_contents }}", contents)
    )
    try:
        raw = call_model(
            cfg,
            cfg.extract_model,
            system,
            user,
            SCHEMA_V2 if v2 else SCHEMA_V1,
            "codex_output_schema",
        )
        data = json.loads(raw)
        summary = redact(data["rollout_summary"])
        raw_memory = "" if v2 else redact(data.get("raw_memory") or "")
        slug = data.get("rollout_slug") or None
        # Tolerant parser: preserve legacy mocks that omit fact_claims.
        raw_claims = data.get("fact_claims")
        fact_claims = raw_claims if isinstance(raw_claims, list) else []
        eff_scope = get_rv_meta(conn, "scope_key", "")
        now_ms = int(time.time() * 1000)
        captured_effects: dict[str, list[dict[str, Any]]] = {"retracted": [], "superseded": []}
        captured_spans: list[dict[str, Any]] = []
        fact_inval_marked = False

        def _ev_hook(tx_conn: sqlite3.Connection) -> None:
            nonlocal captured_effects, captured_spans, fact_inval_marked
            if v2 and not is_session_denied(tx_conn, tid):
                ev_res = _persist_evidence_and_facts_tx(
                    tx_conn,
                    eff_scope,
                    tid,
                    window_items,
                    fact_claims,
                    now_ms=now_ms,
                    defer_activation=defer_evidence_activation,
                )
                captured_effects = ev_res.get("effects") or {"retracted": [], "superseded": []}
                captured_spans = ev_res.get("verified_spans") or []
                # #5: persist Phase 2 rebuild marker, lineage taint, and enqueue atomically in the SAME tx as fact mutations.
                if captured_effects.get("retracted") or captured_effects.get("superseded"):
                    has_l2_pub = False
                    if _has_table(tx_conn, "l2_publications"):
                        pub_row = tx_conn.execute("SELECT 1 FROM l2_publications LIMIT 1").fetchone()
                        has_l2_pub = pub_row is not None
                    if has_l2_pub or summary_has_content(cfg):
                        if _has_table(tx_conn, "l2_source_lineage"):
                            tx_conn.execute(
                                "INSERT INTO l2_source_lineage(thread_id, first_pub_epoch, removed_pub_epoch) "
                                "VALUES('__fact_retraction__', 1, NULL) "
                                "ON CONFLICT(thread_id) DO UPDATE SET removed_pub_epoch=NULL"
                            )
                        next_ver = _get_fact_rebuild_ver(tx_conn) + 1
                        set_rv_meta(tx_conn, "phase2_fact_rebuild_ver", str(next_ver))
                        enqueue_phase2(tx_conn, int(time.time()))
                        fact_inval_marked = True

        if (not v2 and raw_memory == "") or summary == "":
            # RV-025: persist valid claims/evidence atomically inside the same tx even when rollout_summary is empty!
            ev_cb = _ev_hook if (v2 and (window_items or fact_claims) and not is_session_denied(conn, tid)) else None
            if is_continuation:
                mark_stage1_window_no_new_output(
                    conn,
                    tid,
                    token,
                    watermark=wm_sec,
                    watermark_ms=wm_ms,
                    event_seq=ev_seq,
                    processed_item_count=next_idx,
                    processed_item_offset=next_off,
                    processed_raw_seq=next_raw_seq,
                    raw_seq_mode=next_raw_seq_mode,
                    has_more=has_more,
                    reset_cursor=reset_cursor,
                    evidence_hook=ev_cb,
                )
            else:
                mark_stage1_succeeded_no_output(
                    conn,
                    tid,
                    token,
                    watermark=wm_sec,
                    watermark_ms=wm_ms,
                    event_seq=ev_seq,
                    processed_item_count=next_idx,
                    processed_item_offset=next_off,
                    processed_raw_seq=next_raw_seq,
                    raw_seq_mode=next_raw_seq_mode,
                    has_more=has_more,
                    reset_cursor=reset_cursor,
                    evidence_hook=ev_cb,
                )
            return {
                "outcome": "Claimed",
                "detail": "no output",
                "has_more": bool(has_more),
                "cursor_schema_v": 2,
                "output_gen": None,
                "needs_sync": False,
                "fact_effects": captured_effects,
                "fact_inval_marked": fact_inval_marked,
                "verified_spans": captured_spans,
            }
        # RV-024: single transaction covers job done + stage1_outputs + cursor + evidence_spans + verified_facts.
        out_gen, out_needs_sync = mark_stage1_succeeded(
            conn,
            tid,
            token,
            wm_sec,
            raw_memory,
            summary,
            slug,
            watermark_ms=wm_ms,
            event_seq=ev_seq,
            processed_item_count=next_idx,
            processed_item_offset=next_off,
            processed_raw_seq=next_raw_seq,
            raw_seq_mode=next_raw_seq_mode,
            has_more=has_more,
            merge_existing=is_continuation and not force_clean_rebuild,
            reset_cursor=reset_cursor,
            needs_sync=True,
            sync_cwd=cwd or "",
            sync_rollout_path=rollout_path,
            evidence_hook=_ev_hook,
        )
        return {
            "outcome": "Claimed",
            "detail": f"summary={len(summary)}B raw_memory={len(raw_memory)}B slug={slug!r} has_more={has_more}",
            "has_more": bool(has_more),
            "cursor_schema_v": 2,
            "output_gen": out_gen,
            "needs_sync": out_needs_sync,
            "fact_effects": captured_effects,
            "fact_inval_marked": fact_inval_marked,
            "verified_spans": captured_spans,
        }
    except ConfigError:
        raise
    except Exception as e:  # noqa: BLE001
        mark_stage1_failed(conn, tid, token, f"stage=phase1 exc={type(e).__name__}")
        raise


def _extract(
    cfg: Config,
    conn,
    tid: str,
    items: list[dict],
    cwd: str,
    watermark: int,
    rollout_path: str,
    *,
    watermark_ms: int | None = None,
    event_seq: int | None = None,
) -> tuple[str, str]:
    res = _extract_ex(
        cfg,
        conn,
        tid,
        items,
        cwd,
        watermark,
        rollout_path,
        watermark_ms=watermark_ms,
        event_seq=event_seq,
    )
    return str(res["outcome"]), str(res["detail"])


def _sync_state_and_clear_flags(
    cfg: Config,
    conn: sqlite3.Connection,
    *,
    tid: str | None = None,
    rollout_path: str = "",
    cwd: str = "",
    expected_gen: int | None = None,
) -> None:
    """Under already-held workspace_lock, update mempipe-state.json, sync sidecars, and conditionally clear needs_sync."""
    st = {}
    if cfg.state_path.exists():
        try:
            st = json.loads(cfg.state_path.read_text(encoding="utf-8"))
            if not isinstance(st, dict):
                st = {}
        except (json.JSONDecodeError, OSError):
            st = {}

    cleared_pairs: list[tuple[str, int]] = []
    seen_tids: set[str] = set()
    if tid is not None:
        st.setdefault(tid, {}).update({"rollout_path": rollout_path, "cwd": cwd})
        seen_tids.add(tid)
        if expected_gen is not None:
            cleared_pairs.append((tid, int(expected_gen)))
        else:
            row_tid = conn.execute(
                "SELECT output_gen FROM stage1_outputs WHERE thread_id=? AND needs_sync=1",
                (tid,),
            ).fetchone()
            if row_tid is not None:
                cleared_pairs.append((tid, int(row_tid["output_gen"] or 1)))

    for row in conn.execute(
        "SELECT thread_id, sync_cwd, sync_rollout_path, output_gen FROM stage1_outputs WHERE needs_sync=1"
    ).fetchall():
        rtid = row["thread_id"]
        if rtid not in st:
            st[rtid] = {}
        if row["sync_rollout_path"] and not st[rtid].get("rollout_path"):
            st[rtid]["rollout_path"] = row["sync_rollout_path"]
        if row["sync_cwd"] and not st[rtid].get("cwd"):
            st[rtid]["cwd"] = row["sync_cwd"]
        if rtid not in seen_tids:
            seen_tids.add(rtid)
            cleared_pairs.append((rtid, int(row["output_gen"] or 1)))

    atomic_write_text(cfg.state_path, json.dumps(st, indent=2))
    sync_workspace(cfg, select_phase2_inputs(conn, cfg), conn=conn)
    if cleared_pairs:
        with tx(conn):
            conn.executemany(
                "UPDATE stage1_outputs SET needs_sync=0 WHERE thread_id=? AND output_gen=?",
                cleared_pairs,
            )


def update_state_and_sync(
    cfg: Config,
    conn: sqlite3.Connection,
    tid: str,
    rollout_path: str,
    cwd: str,
    *,
    expected_gen: int | None = None,
) -> None:
    """Under workspace file lock, atomically update mempipe-state.json, refresh sidecars, and clear needs_sync."""
    with workspace_lock(cfg.root, blocking=True):
        _sync_state_and_clear_flags(
            cfg,
            conn,
            tid=tid,
            rollout_path=rollout_path,
            cwd=cwd,
            expected_gen=expected_gen,
        )


def phase1_result(
    cfg: Config,
    rollout: Path,
    thread_id: str | None,
    cwd: str | None,
    updated_at: int | None = None,
) -> dict[str, object]:
    validate_endpoint_config(cfg)
    conn = db(cfg)
    try:
        meta, items = read_rollout(rollout)
        tid = thread_id or meta.get("id") or meta.get("session_id") or rollout.stem
        if updated_at is not None:
            watermark = int(updated_at)
        else:
            watermark = last_activity_ts(rollout) or int(
                datetime.fromisoformat(
                    (meta.get("timestamp") or datetime.now(timezone.utc).isoformat()).replace("Z", "+00:00")
                ).timestamp()
            )
        cwd = cwd or meta.get("cwd") or str(rollout.parent)

        pending = get_pending_sync(conn, tid)
        if pending is not None:
            update_state_and_sync(
                cfg,
                conn,
                tid,
                str(rollout) or pending["rollout_path"],
                cwd or pending["cwd"],
                expected_gen=pending["output_gen"],
            )

        try:
            ext = _extract_ex(cfg, conn, tid, items, cwd, watermark, str(rollout))
        except ConfigError:
            raise
        except Exception as e:  # noqa: BLE001
            print(f"[phase1] failed: stage=phase1 exc={type(e).__name__}", file=sys.stderr)
            cinfo = _get_stage1_cursor_info(conn, tid)
            return {
                "thread_id": tid,
                "outcome": "error",
                "detail": f"stage=phase1 exc={type(e).__name__}",
                "has_more": bool(cinfo["has_more"]),
                "cursor_schema_v": int(cinfo["cursor_schema_v"]),
                "exit_code": 1,
            }
        outcome = str(ext["outcome"])
        detail = str(ext["detail"])
        print(f"[phase1] {tid} claim={outcome} {detail}")
        if outcome == "Claimed":
            update_state_and_sync(cfg, conn, tid, str(rollout), cwd, expected_gen=ext["output_gen"])
        else:
            pending_after = get_pending_sync(conn, tid)
            if pending_after is not None and outcome in ("SkippedUpToDate", "SkippedRetryBackoff", "SkippedRetryExhausted"):
                update_state_and_sync(
                    cfg,
                    conn,
                    tid,
                    str(rollout) or pending_after["rollout_path"],
                    cwd or pending_after["cwd"],
                    expected_gen=pending_after["output_gen"],
                )
        return {
            "thread_id": tid,
            "outcome": outcome,
            "detail": detail,
            "has_more": bool(ext["has_more"]),
            "cursor_schema_v": int(ext["cursor_schema_v"]),
            "exit_code": 0,
        }
    finally:
        conn.close()


def phase1(cfg: Config, rollout: Path, thread_id: str | None, cwd: str | None,
           updated_at: int | None = None) -> int:
    return int(phase1_result(cfg, rollout, thread_id, cwd, updated_at=updated_at)["exit_code"])


# ---------------------------------------------------------------- phase 2

def heartbeat_phase2(conn, token: str, lease: int = 3600) -> bool:
    """续租；返回 False 表示已失去所有权。"""
    now = int(time.time())
    with tx(conn):
        cur = conn.execute(
            "UPDATE jobs SET lease_until=? WHERE kind=? AND job_key=? "
            "AND status='running' AND ownership_token=?",
            (now + lease, PHASE2, PHASE2_KEY, token),
        )
        return cur.rowcount > 0


def _acquire_workspace_lock(root: Path, *, blocking: bool = False):
    """与上游一致：锁文件是 memory_root 的同级 <name>.lock。"""
    import fcntl
    lock_path = root.with_suffix(".lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fh = open(lock_path, "a+")
    try:
        flags = fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB)
        fcntl.flock(fh.fileno(), flags)
    except BlockingIOError:
        fh.close()
        return None
    except BaseException:
        fh.close()
        raise
    return fh


@contextmanager
def workspace_lock(root: Path, *, blocking: bool = True):
    fh = _acquire_workspace_lock(root, blocking=blocking)
    if fh is None:
        raise BlockingIOError("workspace lock busy")
    try:
        yield
    finally:
        fh.close()


def _copy_to_stage(root: Path, stage_root: Path, version: str) -> None:
    stage_root.mkdir(parents=True, exist_ok=True)
    for name in ("memory_summary.md", baseline_mod.DIFF_FILENAME):
        src = root / name
        if src.is_file() and not src.is_symlink():
            atomic_write_bytes(stage_root / name, src.read_bytes())
    if version == "v1":
        for name in ("MEMORY.md", "raw_memories.md"):
            src = root / name
            if src.is_file() and not src.is_symlink():
                atomic_write_bytes(stage_root / name, src.read_bytes())
    src_rollouts = root / "rollout_summaries"
    if src_rollouts.is_dir() and not src_rollouts.is_symlink():
        dst_rollouts = stage_root / "rollout_summaries"
        dst_rollouts.mkdir(parents=True, exist_ok=True)
        for p in src_rollouts.iterdir():
            if p.name.startswith(".") or p.is_symlink() or not p.is_file():
                continue
            atomic_write_bytes(dst_rollouts / p.name, p.read_bytes())


def _publish_staged_artifacts(stage_root: Path, root: Path, version: str) -> None:
    summary_src = stage_root / "memory_summary.md"
    if summary_src.is_file() and not summary_src.is_symlink():
        atomic_write_bytes(root / "memory_summary.md", summary_src.read_bytes())
    if version == "v1":
        mem_src = stage_root / "MEMORY.md"
        if mem_src.is_file() and not mem_src.is_symlink():
            atomic_write_bytes(root / "MEMORY.md", mem_src.read_bytes())


def phase2_result(cfg: Config) -> dict[str, object]:
    """Run phase-2 consolidation and return structured `{status, reason, exit_code}`."""
    validate_endpoint_config(cfg)
    conn = db(cfg)
    try:
        root = cfg.root
        lock = _acquire_workspace_lock(root, blocking=False)
        if lock is None:
            print("[phase2] skipped (workspace busy)")
            return {"status": "skipped", "reason": "workspace_busy", "exit_code": 0}
        try:
            token, watermark, claim_reason = claim_phase2_ex(conn)
            if not token:
                print(f"[phase2] skipped ({claim_reason})")
                return {"status": "skipped", "reason": claim_reason, "exit_code": 0}

            stop = threading.Event()

            def beat():
                while not stop.wait(PHASE2_HEARTBEAT_SEC):
                    beat_conn = None
                    try:
                        beat_conn = _open_short_conn(cfg)
                        if not heartbeat_phase2(beat_conn, token):
                            stop.set()
                    except Exception:  # noqa: BLE001
                        stop.set()
                    finally:
                        if beat_conn is not None:
                            try:
                                beat_conn.close()
                            except Exception:  # noqa: BLE001
                                pass

            beat_thread = threading.Thread(target=beat, name="mempipe-phase2-heartbeat", daemon=True)
            beat_thread.start()

            try:
                baseline_mod.ensure_baseline(root)
                tombstone_tids = _get_delete_tombstone_threads(conn)
                has_delete_tombstone = bool(get_rv_meta(conn, "phase2_needs_rebuild_after_delete", ""))
                claimed_fact_ver = _get_fact_rebuild_ver(conn)
                claimed_inval_ver = _get_l2_invalidation_ver(conn)
                rows = select_phase2_inputs(conn, cfg)
                if any("needs_sync" in r.keys() and int(r["needs_sync"] or 0) == 1 for r in rows):
                    _sync_state_and_clear_flags(cfg, conn)
                    rows = select_phase2_inputs(conn, cfg)
                    ws_changed = True
                else:
                    ws_changed = sync_workspace(cfg, rows, conn=conn)
                if ws_changed:
                    # RV-035: keep catalog/index synchronized whenever retention moves or updates occur.
                    rebuild_catalog(cfg, conn, get_rv_meta(conn, "scope_key", ""))
                baseline_mod.remove_diff_file(root)
                diff = baseline_mod.diff_since_baseline(root)
                ok, why = validate_artifacts(cfg)
                print(f"[phase2] inputs={len(rows)} diff_changes={len(diff.changes)} artifacts={why}")

                if not diff.has_changes and ok and not has_delete_tombstone and claimed_fact_ver <= 0 and claimed_inval_ver <= 0:
                    completed = max([watermark] + [r["source_updated_at"] for r in rows])
                    mark_phase2_succeeded(
                        conn,
                        token,
                        completed,
                        [(r["thread_id"], r["source_updated_at"]) for r in rows],
                    )
                    print("[phase2] ok: no workspace changes (short-circuit)")
                    return {"status": "skipped", "reason": "no_changes", "exit_code": 0}

                baseline_mod.write_diff_file(root, diff)
                developer = (
                    _templates_dir(cfg) / ("consolidation_v2.md" if cfg.version == "v2" else "consolidation.md")
                ).read_text(encoding="utf-8").replace("{{ memory_root }}", str(root))
                materials = [
                    f"=== {p.name} ===\n{p.read_text(encoding='utf-8')}"
                    for p in sorted((root / "rollout_summaries").glob("*.md"))
                ]
                diff_text = (root / baseline_mod.DIFF_FILENAME).read_text(encoding="utf-8")[:20000]
                current_summary = (root / "memory_summary.md").read_text(encoding="utf-8")
                delete_notice = (
                    [
                        "## 已移除来源声明（不含已删正文）",
                        "以下来源 ID 已被用户删除或隔离；请从 memory_summary.md 中移除任何仅依赖这些来源的陈述，仅保留下方现存 rollout summaries 支撑的事实：",
                        ", ".join(tombstone_tids) if tombstone_tids else "(all removed sources)",
                        "",
                    ]
                    if has_delete_tombstone
                    else []
                )
                fact_notice: list[str] = []
                if claimed_fact_ver > 0 and _has_table(conn, "verified_facts"):
                    vf_active = conn.execute(
                        "SELECT subject_display, attribute_norm, value_text FROM verified_facts "
                        "WHERE status='verified' ORDER BY updated_at_ms DESC LIMIT 40"
                    ).fetchall()
                    # #2: NEVER select or emit value_text/quote of revoked, retracted, or superseded facts into model prompt!
                    vf_inval = conn.execute(
                        "SELECT DISTINCT subject_display, attribute_norm, status, source_session_id FROM verified_facts "
                        "WHERE status IN ('revoked', 'retracted', 'superseded') ORDER BY subject_display, attribute_norm LIMIT 40"
                    ).fetchall()
                    if vf_active or vf_inval:
                        fact_notice.append("## 已校验事实状态更新")
                        fact_notice.append("以下事实刚刚发生撤回或更正；请重新生成 memory_summary.md，保留有效事实并移除已失效属性中未由有效事实支撑的旧陈述：")
                        for vr in vf_active:
                            fact_notice.append(f"- [有效] {vr['subject_display']} {vr['attribute_norm']} = {vr['value_text']}")
                        for vr in vf_inval:
                            fact_notice.append(
                                f"- [已失效:{vr['status']}] {vr['subject_display']} {vr['attribute_norm']}"
                                f"（来源 {vr['source_session_id']}；旧值已省略，请移除摘要中该属性未由上方有效事实支撑的旧陈述）"
                            )
                        fact_notice.append("")
                goal = "\n".join([
                    f"记忆库根目录: {root}",
                    "",
                    *delete_notice,
                    *fact_notice,
                    "## 现有 memory_summary.md",
                    current_summary,
                    "## 工作区 diff",
                    diff_text,
                    "## rollout summaries",
                    "\n\n".join(materials) if materials else "(none)",
                    f"diff 文件: {root / baseline_mod.DIFF_FILENAME}",
                    "任务：读取 diff 与现有记忆文件，产出/更新 memory_summary.md"
                    + ("（v2 只需要 memory_summary.md；不要求 MEMORY.md）" if cfg.version == "v2" else " 与 MEMORY.md"),
                    "硬性要求：",
                    "1) 必须最终用 write 动作写出 memory_summary.md（v2 唯一必需产物）；",
                    "2) 首行严格是 v1；",
                    "3) 必须包含四个二级标题：## User Profile / ## User preferences / ## General Tips / ## What's in Memory；",
                    "4) 总长度 < 10,000 字节；",
                    "5) 只改记忆目录内的文件，不要创建符号链接。",
                    "全部写完且自检通过后再 action=done。",
                ])
                with tempfile.TemporaryDirectory(prefix=".phase2-stage-", dir=str(cfg.home)) as stage_tmp:
                    stage_root = Path(stage_tmp)
                    _copy_to_stage(root, stage_root, cfg.version)
                    tr = agent_mod.run_agent(cfg, stage_root, developer, goal, cfg.consolidation_model)
                    ok, why = validate_artifacts(cfg, target_root=stage_root)
                    if not ok:
                        safe_err = f"stage=phase2_validate reason={why} actions={len(tr.actions)}"
                        mark_phase2_failed(conn, token, safe_err)
                        print(f"[phase2] invalid artifacts: {safe_err}", file=sys.stderr)
                        return {"status": "failed", "reason": "invalid_artifacts", "exit_code": 1}
                    if not heartbeat_phase2(conn, token):
                        mark_phase2_failed(conn, token, "stage=phase2_ownership reason=lost_before_publish")
                        print("[phase2] ownership lost before publish", file=sys.stderr)
                        return {"status": "failed", "reason": "ownership_lost", "exit_code": 1}
                    _publish_staged_artifacts(stage_root, root, cfg.version)

                if not summary_has_content(cfg):
                    print("[phase2] WARN: 产物合规但 summary 无正文（上游允许 no-op）", file=sys.stderr)
                baseline_mod.remove_diff_file(root)
                baseline_mod.reset_baseline(root)
                summary_bytes = (root / "memory_summary.md").read_bytes()
                pub_digest = hashlib.sha256(summary_bytes).hexdigest()
                now_ms = int(time.time() * 1000)
                completed = max([watermark] + [r["source_updated_at"] for r in rows])
                mark_phase2_succeeded(
                    conn,
                    token,
                    completed,
                    [(r["thread_id"], r["source_updated_at"]) for r in rows],
                )
                with tx(conn):
                    pub_epoch: int | None = None
                    if _has_table(conn, "l2_publications"):
                        cur_pub = conn.execute(
                            "INSERT INTO l2_publications(pub_digest, created_at_ms) VALUES(?, ?)",
                            (pub_digest, now_ms),
                        )
                        pub_epoch = int(cur_pub.lastrowid or 1)
                        if _has_table(conn, "l2_source_lineage"):
                            for r in rows:
                                conn.execute(
                                    "INSERT OR IGNORE INTO l2_source_lineage(thread_id, first_pub_epoch, removed_pub_epoch) "
                                    "VALUES(?, ?, NULL)",
                                    (r["thread_id"], pub_epoch),
                                )
                            for dead_tid in tombstone_tids:
                                conn.execute(
                                    "UPDATE l2_source_lineage SET removed_pub_epoch=? "
                                    "WHERE thread_id=? AND removed_pub_epoch IS NULL",
                                    (pub_epoch, dead_tid),
                                )
                    cur_fact_ver = _get_fact_rebuild_ver(conn)
                    if claimed_fact_ver > 0 and cur_fact_ver == claimed_fact_ver:
                        conn.execute("DELETE FROM rv_meta WHERE key='phase2_fact_rebuild_ver'")
                        if pub_epoch is not None and _has_table(conn, "l2_source_lineage"):
                            conn.execute(
                                "UPDATE l2_source_lineage SET removed_pub_epoch=? "
                                "WHERE thread_id='__fact_retraction__' AND removed_pub_epoch IS NULL",
                                (pub_epoch,),
                            )
                    elif cur_fact_ver == 0 and pub_epoch is not None and _has_table(conn, "l2_source_lineage"):
                        conn.execute(
                            "UPDATE l2_source_lineage SET removed_pub_epoch=? "
                            "WHERE thread_id='__fact_retraction__' AND removed_pub_epoch IS NULL",
                            (pub_epoch,),
                        )
                    has_still_quarantined = False
                    if _has_table(conn, "stage1_outputs"):
                        s1_cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
                        if "taint_reextract_pending" in s1_cols:
                            q_row = conn.execute(
                                "SELECT 1 FROM stage1_outputs WHERE taint_reextract_pending != 0 LIMIT 1"
                            ).fetchone()
                            has_still_quarantined = q_row is not None
                    cur_inval_ver = _get_l2_invalidation_ver(conn)
                    if claimed_inval_ver > 0 and cur_inval_ver == claimed_inval_ver and not has_still_quarantined:
                        conn.execute("DELETE FROM rv_meta WHERE key='l2_invalidated_pending_publish'")
                    if has_delete_tombstone:
                        conn.execute("DELETE FROM rv_meta WHERE key='phase2_needs_rebuild_after_delete'")
                print(
                    f"[phase2] ok: actions={len(tr.actions)} "
                    f"summary={len(summary_bytes)}B"
                )
                return {"status": "completed", "reason": "ok", "exit_code": 0}
            except ConfigError:
                raise
            except OwnershipLost:
                print("[phase2] ownership lost", file=sys.stderr)
                return {"status": "failed", "reason": "ownership_lost", "exit_code": 1}
            except Exception as e:  # noqa: BLE001
                tr = getattr(e, "transcript", None)
                actions_count = len(tr.actions) if tr is not None else 0
                if isinstance(e, UpstreamError):
                    stage = "upstream"
                    reason_code = "upstream_error"
                elif isinstance(e, agent_mod.AgentRunError):
                    stage = "agent"
                    reason_code = "agent_error"
                else:
                    stage = "phase2"
                    reason_code = f"phase2_{type(e).__name__}"
                safe_err = f"stage={stage} exc={type(e).__name__} actions={actions_count}"
                mark_phase2_failed(conn, token, safe_err)
                print(f"[phase2] failed: {safe_err}", file=sys.stderr)
                return {"status": "failed", "reason": reason_code, "exit_code": 1}
            finally:
                stop.set()
                beat_thread.join(timeout=5)
        finally:
            try:
                lock.close()
            except Exception:  # noqa: BLE001
                pass
    finally:
        conn.close()


def phase2(cfg: Config) -> int:
    return int(phase2_result(cfg)["exit_code"])


# ---------------------------------------------------------------- CLI

def cmd_status(cfg: Config) -> int:
    ro_cfg = cfg if cfg.read_only else replace(cfg, read_only=True)
    conn = db(ro_cfg)
    try:
        print(f"== {ro_cfg.version} | db={ro_cfg.db_path.name} | root={ro_cfg.root.name} ==")
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "jobs" in tables:
            for r in conn.execute(
                "SELECT kind,status,retry_remaining,input_watermark,last_success_watermark,"
                "substr(last_error,1,40) le FROM jobs"
            ):
                print("  job:", dict(r))
        if "stage1_outputs" in tables:
            for r in conn.execute(
                "SELECT thread_id,length(raw_memory) rm,length(rollout_summary) rs,rollout_slug,"
                "selected_for_phase2 FROM stage1_outputs"
            ):
                print("  stage1:", dict(r))
        prog = (
            conn.execute("SELECT * FROM consolidation_progress WHERE singleton=1").fetchone()
            if "consolidation_progress" in tables
            else None
        )
        print("  progress:", dict(prog) if prog is not None else {"singleton": 1, "max_thread_count": 0})
        if ro_cfg.root.exists():
            for p in sorted(ro_cfg.root.rglob("*")):
                if p.is_file() and ".git" not in p.parts:
                    print(f"  file: {p.relative_to(ro_cfg.home)} {p.stat().st_size}B")
        return 0
    finally:
        conn.close()


def main() -> int:
    ap = argparse.ArgumentParser(prog="mempipe")
    ap.add_argument("--home", default=os.environ.get("MEMPIPE_HOME", "./mempipe-home"))
    ap.add_argument("--version", default=os.environ.get("MEMPIPE_VERSION", "v2"), choices=["v1", "v2"])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init")
    ex = sub.add_parser("extract")
    ex.add_argument("rollout")
    ex.add_argument("--thread-id")
    ex.add_argument("--cwd")
    ex.add_argument("--updated-at", type=int, help="线程最后活动时间（epoch 秒），默认取 rollout 最后活动")
    sub.add_parser("consolidate")
    sub.add_parser("status")
    md = sub.add_parser("mode")
    md.add_argument("thread_id")
    md.add_argument("mode", choices=["enabled", "disabled", "polluted"])
    args = ap.parse_args()

    raw_tpl_dir = (os.environ.get("MEMPIPE_TEMPLATES") or os.environ.get("MEMPIPE_TEMPLATE_DIR") or "").strip()
    cfg = Config(
        home=Path(args.home).expanduser(),
        version=args.version,
        base_url=os.environ.get("MEMPIPE_BASE_URL", ""),
        api_key=os.environ.get("MEMPIPE_API_KEY", ""),
        extract_model=os.environ.get("MEMPIPE_EXTRACT_MODEL", ""),
        consolidation_model=os.environ.get("MEMPIPE_CONSOLIDATION_MODEL", ""),
        read_only=(args.cmd == "status"),
        templates_dir=Path(raw_tpl_dir).expanduser() if raw_tpl_dir else None,
    )
    if args.cmd == "init":
        conn = db(cfg)
        conn.close()
        cfg.root.mkdir(parents=True, exist_ok=True)
        baseline_mod.ensure_baseline(cfg.root)
        print(f"[init] {cfg.home} version={cfg.version} db={cfg.db_path.name} root={cfg.root.name}")
        return 0
    if args.cmd == "status":
        return cmd_status(cfg)
    if args.cmd == "mode":
        conn = db(cfg)
        try:
            set_thread_mode(conn, args.thread_id, args.mode)
        finally:
            conn.close()
        print(f"[mode] {args.thread_id} -> {args.mode}")
        return 0
    if not cfg.base_url:
        print("MEMPIPE_BASE_URL 未设置", file=sys.stderr)
        return 2
    if not cfg.api_key:
        print("MEMPIPE_API_KEY 未设置", file=sys.stderr)
        return 2
    try:
        validate_endpoint_config(cfg)
    except ConfigError as e:
        print(f"配置错误: {e}", file=sys.stderr)
        return 2
    if args.cmd == "extract":
        return phase1(cfg, Path(args.rollout).expanduser(), args.thread_id, args.cwd, args.updated_at)
    return phase2(cfg)


if __name__ == "__main__":
    raise SystemExit(main())
