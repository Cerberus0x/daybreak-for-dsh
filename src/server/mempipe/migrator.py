#!/usr/bin/env python3
"""migrator —— v0.2.2 -> REVERIE Next v0.3.0+ idempotent scope migration, claim, and legacy purge."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import subprocess
import time
from pathlib import Path
from typing import Any

import mempipe as core

SCOPE_KEY_RE = re.compile(r"^(?:ws_[0-9a-f]{16}|ses_[0-9a-f]{16}|_legacy_unassigned)$")
LEGACY_UNASSIGNED_SCOPE = "_legacy_unassigned"


def is_valid_scope_key(scope_key: str) -> bool:
    return isinstance(scope_key, str) and SCOPE_KEY_RE.fullmatch(scope_key) is not None


def scope_key_for_workspace(path: str) -> str:
    canonical = _canonical_path(path)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]
    return f"ws_{digest}"


def scope_key_for_session(session_id: str) -> str:
    digest = hashlib.sha256(str(session_id).encode("utf-8")).hexdigest()[:16]
    return f"ses_{digest}"


def _canonical_path(raw: str | None) -> str:
    if not raw or not isinstance(raw, str):
        return ""
    stripped = raw.strip()
    if not stripped:
        return ""
    try:
        return os.path.realpath(os.path.expanduser(stripped))
    except OSError:
        return os.path.abspath(os.path.expanduser(stripped))


def _normalize_workspace_mappings(workspace_mappings: dict[str, str] | None) -> list[tuple[str, str]]:
    if not isinstance(workspace_mappings, dict):
        return []
    pairs: list[tuple[str, str]] = []
    for raw_root, raw_key in workspace_mappings.items():
        canon = _canonical_path(raw_root)
        if not canon or not is_valid_scope_key(str(raw_key)):
            continue
        if raw_key == LEGACY_UNASSIGNED_SCOPE:
            continue
        pairs.append((canon, str(raw_key)))
    pairs.sort(key=lambda item: len(item[0]), reverse=True)
    return pairs


def resolve_scope_for_cwd(
    cwd: str,
    workspace_mappings: dict[str, str] | None = None,
) -> str:
    """Resolve a legacy cwd strictly to a unique registered workspace scope key or _legacy_unassigned."""
    canon = _canonical_path(cwd)
    if not canon:
        return LEGACY_UNASSIGNED_SCOPE
    pairs = _normalize_workspace_mappings(workspace_mappings)
    if not pairs:
        return LEGACY_UNASSIGNED_SCOPE
    matched: list[tuple[int, str]] = []
    for root, skey in pairs:
        if canon == root or canon.startswith(root.rstrip(os.sep) + os.sep):
            matched.append((len(root), skey))
    if not matched:
        return LEGACY_UNASSIGNED_SCOPE
    best_len = matched[0][0]
    best_keys = {k for ln, k in matched if ln == best_len}
    if len(best_keys) != 1:
        return LEGACY_UNASSIGNED_SCOPE
    return next(iter(best_keys))


def _backup_sqlite_online(src_db: Path, backup_db: Path) -> bool:
    if not src_db.is_file():
        return False
    if backup_db.is_file():
        return False
    backup_db.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(backup_db.parent, 0o700)
    tmp_backup = backup_db.with_suffix(".tmp")
    src_uri = src_db.resolve().as_uri() + "?mode=ro"
    src_conn = sqlite3.connect(src_uri, uri=True, timeout=30.0)
    dst_conn = sqlite3.connect(tmp_backup, timeout=30.0)
    try:
        src_conn.backup(dst_conn)
        dst_conn.close()
        src_conn.close()
        os.chmod(tmp_backup, 0o600)
        os.replace(tmp_backup, backup_db)
        return True
    except BaseException:
        try:
            dst_conn.close()
        except Exception:
            pass
        try:
            src_conn.close()
        except Exception:
            pass
        try:
            tmp_backup.unlink(missing_ok=True)
        except Exception:
            pass
        raise


def _load_state_json(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_state_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    core.atomic_write_text(path, json.dumps(data, indent=2, ensure_ascii=False))
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def _read_legacy_tables(db_path: Path) -> tuple[list[dict], dict[str, str], dict[str, dict], dict[str, int]]:
    ro_uri = db_path.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(ro_uri, uri=True, timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        tables = {
            r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        rows: list[dict] = []
        if "stage1_outputs" in tables:
            rows = [dict(r) for r in conn.execute("SELECT * FROM stage1_outputs ORDER BY source_updated_at ASC, thread_id ASC").fetchall()]
        modes: dict[str, str] = {}
        if "thread_state" in tables:
            for r in conn.execute("SELECT thread_id, memory_mode FROM thread_state").fetchall():
                modes[str(r["thread_id"])] = str(r["memory_mode"] or "enabled")
        cursors: dict[str, dict] = {}
        if "stage1_cursors" in tables:
            for r in conn.execute("SELECT * FROM stage1_cursors").fetchall():
                cursors[str(r["thread_id"])] = dict(r)
        gens: dict[str, int] = {}
        if "stage1_output_gens" in tables:
            for r in conn.execute("SELECT thread_id, last_gen FROM stage1_output_gens").fetchall():
                gens[str(r["thread_id"])] = int(r["last_gen"] or 0)
        return rows, modes, cursors, gens
    finally:
        conn.close()


def _cursor_watermark_tuple(cursor: dict | None, row: dict) -> tuple[int, int]:
    if isinstance(cursor, dict):
        ms = max(int(cursor.get("last_success_ms") or 0), int(cursor.get("input_ms") or 0))
        seq = max(int(cursor.get("last_success_seq") or 0), int(cursor.get("input_seq") or 0))
        if ms > 0:
            return (ms, seq)
    return (int(row.get("source_updated_at") or 0) * 1000, 0)


def _upsert_migrated_row(
    sc_conn: sqlite3.Connection,
    row: dict,
    *,
    scope_key: str,
    mode: str | None,
    cursor: dict | None,
    last_gen: int | None,
    only_if_absent: bool = True,
) -> bool:
    tid = str(row["thread_id"])
    existing = sc_conn.execute(
        "SELECT source_updated_at, output_gen FROM stage1_outputs WHERE thread_id=?",
        (tid,),
    ).fetchone()
    ex_cur = sc_conn.execute(
        "SELECT last_success_ms, last_success_seq, input_ms, input_seq FROM stage1_cursors WHERE thread_id=?",
        (tid,),
    ).fetchone()
    incoming_ts = int(row.get("source_updated_at") or 0)
    incoming_ms, incoming_seq = _cursor_watermark_tuple(cursor, row)
    incoming_gen = max(1, int(last_gen or row.get("output_gen") or 1))
    if existing is not None:
        if only_if_absent:
            return False
        ex_ms, ex_seq = _cursor_watermark_tuple(dict(ex_cur) if ex_cur else None, dict(existing))
        ex_gen = int(existing["output_gen"] or 1)
        # RV-020: compare millisecond + seq + gen watermarks so same-second updates win.
        if (incoming_ms, incoming_seq, incoming_gen) <= (ex_ms, ex_seq, ex_gen):
            return False
    with core.tx(sc_conn):
        sc_conn.execute(
            "INSERT INTO stage1_outputs("
            "  thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug,"
            "  generated_at, usage_count, last_usage, selected_for_phase2,"
            "  selected_for_phase2_source_updated_at, needs_sync, sync_cwd,"
            "  sync_rollout_path, output_gen, retention_state, scope_key, archived_at,"
            "  taint_reextract_pending"
            ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(thread_id) DO UPDATE SET "
            "  source_updated_at=excluded.source_updated_at,"
            "  raw_memory=excluded.raw_memory,"
            "  rollout_summary=excluded.rollout_summary,"
            "  rollout_slug=excluded.rollout_slug,"
            "  generated_at=excluded.generated_at,"
            "  usage_count=excluded.usage_count,"
            "  last_usage=excluded.last_usage,"
            "  needs_sync=1,"
            "  sync_cwd=excluded.sync_cwd,"
            "  sync_rollout_path=excluded.sync_rollout_path,"
            "  output_gen=MAX(stage1_outputs.output_gen, excluded.output_gen),"
            "  scope_key=excluded.scope_key",
            (
                tid,
                incoming_ts,
                str(row.get("raw_memory") or ""),
                str(row.get("rollout_summary") or ""),
                row.get("rollout_slug"),
                int(row.get("generated_at") or incoming_ts),
                row.get("usage_count"),
                row.get("last_usage"),
                0,
                None,
                1,
                str(row.get("sync_cwd") or ""),
                str(row.get("sync_rollout_path") or ""),
                max(1, int(row.get("output_gen") or 1)),
                "active",
                scope_key,
                None,
                0,
            ),
        )
        if mode is not None:
            sc_conn.execute(
                "INSERT INTO thread_state(thread_id, memory_mode) VALUES(?, ?) "
                "ON CONFLICT(thread_id) DO NOTHING",
                (tid, mode),
            )
        if cursor is not None:
            # #7: Only carry position directly when cursor already uses raw-seq mode (v3+ internal moves).
            # Legacy v0.2.2 item-count/offset cursors cannot map reliably after MEMORY_TOOL_NAMES filtering.
            c_raw_mode = 1 if int(cursor.get("raw_seq_mode") or 0) != 0 else 0
            c_schema_v = int(cursor.get("cursor_schema_v") or 0)
            c_needs_replay = 1 if int(cursor.get("needs_replay") or 0) != 0 else 0
            if c_raw_mode == 1 and c_schema_v >= 2 and c_needs_replay == 0:
                c_proc_cnt = int(cursor.get("processed_item_count") or 0)
                c_proc_off = int(cursor.get("processed_item_offset") or 0)
                c_proc_raw = int(cursor.get("processed_raw_seq")) if cursor.get("processed_raw_seq") is not None else -1
                c_has_more = int(cursor.get("has_more") or 0)
                c_out_schema = c_schema_v
                c_out_replay = 0
                c_out_raw_mode = 1
            else:
                c_proc_cnt = 0
                c_proc_off = 0
                c_proc_raw = -1
                c_has_more = 1
                c_out_schema = 1
                c_out_replay = 1
                c_out_raw_mode = 0
            sc_conn.execute(
                "INSERT INTO stage1_cursors("
                "  thread_id, input_sec, input_ms, input_seq, last_success_sec, last_success_ms,"
                "  last_success_seq, processed_item_count, processed_item_offset,"
                "  processed_raw_seq, raw_seq_mode, has_more, needs_replay, cursor_schema_v"
                ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(thread_id) DO UPDATE SET "
                "  input_sec=excluded.input_sec,"
                "  input_ms=excluded.input_ms,"
                "  input_seq=excluded.input_seq,"
                "  last_success_sec=excluded.last_success_sec,"
                "  last_success_ms=excluded.last_success_ms,"
                "  last_success_seq=excluded.last_success_seq,"
                "  processed_item_count=excluded.processed_item_count,"
                "  processed_item_offset=excluded.processed_item_offset,"
                "  processed_raw_seq=excluded.processed_raw_seq,"
                "  raw_seq_mode=excluded.raw_seq_mode,"
                "  has_more=excluded.has_more,"
                "  needs_replay=excluded.needs_replay,"
                "  cursor_schema_v=excluded.cursor_schema_v",
                (
                    tid,
                    int(cursor.get("input_sec") if cursor.get("input_sec") is not None else -1),
                    int(cursor.get("input_ms") if cursor.get("input_ms") is not None else -1),
                    int(cursor.get("input_seq") or 0),
                    int(cursor.get("last_success_sec") or 0),
                    int(cursor.get("last_success_ms") or 0),
                    int(cursor.get("last_success_seq") or 0),
                    c_proc_cnt,
                    c_proc_off,
                    c_proc_raw,
                    c_out_raw_mode,
                    c_has_more,
                    c_out_replay,
                    c_out_schema,
                ),
            )
        if last_gen is not None:
            sc_conn.execute(
                "INSERT INTO stage1_output_gens(thread_id, last_gen) VALUES(?, ?) "
                "ON CONFLICT(thread_id) DO UPDATE SET last_gen=MAX(stage1_output_gens.last_gen, excluded.last_gen)",
                (tid, int(last_gen)),
            )
    return True


def _reset_phase2_for_migration(conn: sqlite3.Connection) -> None:
    """Bump Phase 2 watermark and clear cooldown so restored memories consolidate immediately."""
    now = int(time.time())
    with core.tx(conn):
        core.enqueue_phase2(conn, now)
        conn.execute(
            "UPDATE jobs SET finished_at=NULL, retry_at=NULL, status='pending' "
            "WHERE kind=? AND job_key=? AND status <> 'running'",
            (core.PHASE2, core.PHASE2_KEY),
        )


def _reconcile_legacy_unassigned(
    nxt_root: Path,
    *,
    workspace_mappings: dict[str, str] | None = None,
    session_cwds: dict[str, str] | None = None,
    legacy_state: dict[str, Any] | None = None,
    denied_set: set[str] | None = None,
    claims: dict[str, str] | None = None,
    version: str = "v2",
) -> dict[str, int]:
    """Move any _legacy_unassigned rows that now uniquely resolve to a workspace or claim."""
    db_name = "memories_v2_1.sqlite" if version == "v2" else "memories_1.sqlite"
    src_db = nxt_root / "scopes" / LEGACY_UNASSIGNED_SCOPE / db_name
    if not src_db.is_file() or (not workspace_mappings and not claims):
        return {}
    sess_cwds = session_cwds if isinstance(session_cwds, dict) else {}
    leg_st = legacy_state if isinstance(legacy_state, dict) else {}
    denied = set(denied_set or ())
    claim_map = claims if isinstance(claims, dict) else {}

    pending_by_scope: dict[str, list[str]] = {}
    src_cfg = core.Config(home=nxt_root / "scopes" / LEGACY_UNASSIGNED_SCOPE, version=version, read_only=True)
    conn = core.db(src_cfg)
    try:
        if core._has_table(conn, "rv_deny"):
            denied.update(
                str(r["target_id"])
                for r in conn.execute("SELECT target_id FROM rv_deny WHERE kind='session'").fetchall()
            )
        modes: dict[str, str] = {}
        if core._has_table(conn, "thread_state"):
            modes = {
                str(r["thread_id"]): str(r["memory_mode"] or "enabled")
                for r in conn.execute("SELECT thread_id, memory_mode FROM thread_state").fetchall()
            }
        rows = conn.execute("SELECT thread_id, sync_cwd FROM stage1_outputs").fetchall()
        for r in rows:
            tid = str(r["thread_id"])
            if tid in denied or modes.get(tid, "enabled") != "enabled":
                continue
            manual_scope = str(claim_map.get(tid) or "").strip()
            if manual_scope and is_valid_scope_key(manual_scope) and manual_scope != LEGACY_UNASSIGNED_SCOPE:
                dst_skey = manual_scope
            else:
                row_cwd = str(
                    sess_cwds.get(tid)
                    or (leg_st.get(tid) or {}).get("cwd")
                    or r["sync_cwd"]
                    or ""
                )
                dst_skey = resolve_scope_for_cwd(row_cwd, workspace_mappings)
            if is_valid_scope_key(dst_skey) and dst_skey != LEGACY_UNASSIGNED_SCOPE:
                pending_by_scope.setdefault(dst_skey, []).append(tid)
    finally:
        conn.close()

    moved_by_scope: dict[str, int] = {}
    for dst_skey, tids in pending_by_scope.items():
        res = claim_legacy_threads(nxt_root, tids, dst_skey, version=version)
        moved = int(res.get("moved") or 0)
        if moved > 0:
            moved_by_scope[dst_skey] = moved
    return moved_by_scope


def migrate_v022_to_next(
    legacy_home: Path | str,
    next_root: Path | str,
    *,
    workspace_mappings: dict[str, str] | None = None,
    session_cwds: dict[str, str] | None = None,
    denied_ids: list[str] | None = None,
    claimed_map: dict[str, str] | None = None,
    last_rollback_at_ms: int | None = None,
    version: str = "v2",
) -> dict[str, Any]:
    """Idempotently back up v0.2.2 DB and split records into per-scope homes."""
    leg_home = Path(legacy_home).expanduser()
    nxt_root = Path(next_root).expanduser()
    nxt_root.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(nxt_root, 0o700)
    except OSError:
        pass
    db_name = "memories_v2_1.sqlite" if version == "v2" else "memories_1.sqlite"
    legacy_db = leg_home / db_name
    legacy_state = _load_state_json(leg_home / "mempipe-state.json")
    denied_set = {str(x) for x in (denied_ids or []) if isinstance(x, str)}
    sess_cwds = session_cwds if isinstance(session_cwds, dict) else {}
    claims = claimed_map if isinstance(claimed_map, dict) else {}
    if not legacy_db.is_file():
        reconciled = _reconcile_legacy_unassigned(
            nxt_root,
            workspace_mappings=workspace_mappings,
            session_cwds=sess_cwds,
            legacy_state=legacy_state,
            denied_set=denied_set,
            claims=claims,
            version=version,
        )
        moved_total = sum(reconciled.values())
        return {
            "ok": True,
            "migrated": moved_total,
            "skipped": 0,
            "unassigned": len(list_legacy_unassigned(nxt_root, version=version)),
            "pre_v030_thread_ids": [],
            "scopes": reconciled,
            "backup_created": False,
        }

    backup_db = nxt_root / "backups" / "pre-v030" / db_name
    backup_created = _backup_sqlite_online(legacy_db, backup_db)
    rows, modes, cursors, gens = _read_legacy_tables(legacy_db)

    pre_v030_ids = [str(r["thread_id"]) for r in rows]
    scopes_touched: dict[str, int] = {}
    migrated = 0
    skipped = 0
    rb_ms = int(last_rollback_at_ms) if isinstance(last_rollback_at_ms, int) and last_rollback_at_ms > 0 else None

    scope_rows: dict[str, list[dict]] = {}
    for row in rows:
        tid = str(row["thread_id"])
        if tid in denied_set:
            skipped += 1
            continue
        if modes.get(tid, "enabled") != "enabled":
            skipped += 1
            continue
        # RV-019: consult persistent manual ownership decisions before auto-resolution.
        manual_scope = str(claims.get(tid) or "").strip()
        if manual_scope and is_valid_scope_key(manual_scope) and manual_scope != LEGACY_UNASSIGNED_SCOPE:
            skey = manual_scope
        else:
            row_cwd = str(
                sess_cwds.get(tid)
                or (legacy_state.get(tid) or {}).get("cwd")
                or row.get("sync_cwd")
                or ""
            )
            skey = resolve_scope_for_cwd(row_cwd, workspace_mappings)
        if not is_valid_scope_key(skey):
            skey = LEGACY_UNASSIGNED_SCOPE
        scope_rows.setdefault(skey, []).append(row)

    scopes_root = nxt_root / "scopes"
    scopes_root.mkdir(parents=True, exist_ok=True)
    for skey, srows in scope_rows.items():
        sc_home = scopes_root / skey
        sc_home.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(sc_home, 0o700)
        except OSError:
            pass
        sc_cfg = core.Config(home=sc_home, version=version, read_only=False)
        sc_conn = core.db(sc_cfg)
        try:
            with core.tx(sc_conn):
                core.set_rv_meta(sc_conn, "scope_key", skey)
                for d_tid in denied_set:
                    sc_conn.execute(
                        "INSERT OR IGNORE INTO rv_deny(kind, target_id, denied_at_ms, reason) VALUES('session', ?, ?, 'user_delete')",
                        (d_tid, int(time.time() * 1000)),
                    )
            sc_state = _load_state_json(sc_cfg.state_path)
            inserted_here = 0
            for row in srows:
                tid = str(row["thread_id"])
                inc_ms, _inc_seq = _cursor_watermark_tuple(cursors.get(tid), row)
                is_newer_post_rollback = rb_ms is not None and inc_ms > rb_ms
                did_insert = _upsert_migrated_row(
                    sc_conn,
                    row,
                    scope_key=skey,
                    mode=modes.get(tid, "enabled"),
                    cursor=cursors.get(tid),
                    last_gen=gens.get(tid),
                    only_if_absent=not is_newer_post_rollback,
                )
                if did_insert:
                    inserted_here += 1
                    migrated += 1
                    if tid in legacy_state:
                        sc_state[tid] = dict(legacy_state[tid])
            _save_state_json(sc_cfg.state_path, sc_state)
            core.baseline_mod.ensure_baseline(sc_cfg.root)
            active_rows = core.select_phase2_inputs(sc_conn, sc_cfg)
            core.sync_workspace(sc_cfg, active_rows, conn=sc_conn)
            core.rebuild_catalog(sc_cfg, sc_conn, skey)
            if inserted_here > 0:
                scopes_touched[skey] = inserted_here
                if skey != LEGACY_UNASSIGNED_SCOPE:
                    _reset_phase2_for_migration(sc_conn)
        finally:
            sc_conn.close()

    reconciled = _reconcile_legacy_unassigned(
        nxt_root,
        workspace_mappings=workspace_mappings,
        session_cwds=sess_cwds,
        legacy_state=legacy_state,
        denied_set=denied_set,
        claims=claims,
        version=version,
    )
    for dst_skey, moved_cnt in reconciled.items():
        scopes_touched[dst_skey] = scopes_touched.get(dst_skey, 0) + moved_cnt
        migrated += moved_cnt

    return {
        "ok": True,
        "migrated": migrated,
        "skipped": skipped,
        "unassigned": len(list_legacy_unassigned(nxt_root, version=version)),
        "pre_v030_thread_ids": pre_v030_ids,
        "scopes": scopes_touched,
        "backup_created": backup_created,
    }


def list_legacy_unassigned(next_root: Path | str, *, version: str = "v2") -> list[dict[str, Any]]:
    sc_home = Path(next_root).expanduser() / "scopes" / LEGACY_UNASSIGNED_SCOPE
    sc_cfg = core.Config(home=sc_home, version=version, read_only=True)
    if not sc_cfg.db_path.is_file():
        return []
    conn = core.db(sc_cfg)
    try:
        denied = (
            {r["target_id"] for r in conn.execute("SELECT target_id FROM rv_deny WHERE kind='session'").fetchall()}
            if core._has_table(conn, "rv_deny")
            else set()
        )
        rows = conn.execute(
            "SELECT thread_id, source_updated_at, rollout_slug, rollout_summary, sync_cwd "
            "FROM stage1_outputs ORDER BY source_updated_at DESC, thread_id ASC"
        ).fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            tid = str(r["thread_id"])
            if tid in denied:
                continue
            preview = str(r["rollout_summary"] or "").strip().replace("\n", " ")
            if len(preview) > 180:
                preview = preview[:179] + "…"
            out.append({
                "thread_id": tid,
                "source_updated_at": int(r["source_updated_at"] or 0),
                "rollout_slug": str(r["rollout_slug"] or ""),
                "cwd": str(r["sync_cwd"] or ""),
                "summary_preview": preview,
            })
        return out
    finally:
        conn.close()


def claim_legacy_threads(
    next_root: Path | str,
    thread_ids: list[str],
    target_scope_key: str,
    *,
    version: str = "v2",
) -> dict[str, Any]:
    if not is_valid_scope_key(target_scope_key) or target_scope_key == LEGACY_UNASSIGNED_SCOPE:
        raise ValueError("invalid target_scope_key")
    clean_ids = [str(t) for t in (thread_ids or []) if isinstance(t, str) and t.strip()]
    if not clean_ids:
        return {"ok": True, "moved": 0, "target_scope_key": target_scope_key}

    nxt_root = Path(next_root).expanduser()
    src_cfg = core.Config(home=nxt_root / "scopes" / LEGACY_UNASSIGNED_SCOPE, version=version, read_only=False)
    if not src_cfg.db_path.is_file():
        return {"ok": True, "moved": 0, "target_scope_key": target_scope_key}

    dst_home = nxt_root / "scopes" / target_scope_key
    dst_home.mkdir(parents=True, exist_ok=True)
    dst_cfg = core.Config(home=dst_home, version=version, read_only=False)

    src_conn = core.db(src_cfg)
    dst_conn = core.db(dst_cfg)
    moved_ids: list[str] = []
    try:
        src_state = _load_state_json(src_cfg.state_path)
        dst_state = _load_state_json(dst_cfg.state_path)
        with core.tx(dst_conn):
            core.set_rv_meta(dst_conn, "scope_key", target_scope_key)
        for tid in clean_ids:
            row = src_conn.execute("SELECT * FROM stage1_outputs WHERE thread_id=?", (tid,)).fetchone()
            if row is None:
                continue
            mode_row = src_conn.execute("SELECT memory_mode FROM thread_state WHERE thread_id=?", (tid,)).fetchone()
            cur_row = src_conn.execute("SELECT * FROM stage1_cursors WHERE thread_id=?", (tid,)).fetchone()
            gen_row = src_conn.execute("SELECT last_gen FROM stage1_output_gens WHERE thread_id=?", (tid,)).fetchone()
            _upsert_migrated_row(
                dst_conn,
                dict(row),
                scope_key=target_scope_key,
                mode=str(mode_row["memory_mode"]) if mode_row else "enabled",
                cursor=dict(cur_row) if cur_row else None,
                last_gen=int(gen_row["last_gen"]) if gen_row else None,
                only_if_absent=False,
            )
            if tid in src_state:
                dst_state[tid] = src_state.pop(tid)
            core._remove_thread_sidecars(src_cfg, tid, conn=src_conn)
            with core.tx(src_conn):
                src_conn.execute("DELETE FROM stage1_outputs WHERE thread_id=?", (tid,))
                src_conn.execute("DELETE FROM stage1_cursors WHERE thread_id=?", (tid,))
                src_conn.execute("DELETE FROM stage1_output_gens WHERE thread_id=?", (tid,))
                src_conn.execute("DELETE FROM thread_state WHERE thread_id=?", (tid,))
            moved_ids.append(tid)

        if moved_ids:
            _save_state_json(src_cfg.state_path, src_state)
            _save_state_json(dst_cfg.state_path, dst_state)
            core.baseline_mod.ensure_baseline(dst_cfg.root)
            core.sync_workspace(dst_cfg, core.select_phase2_inputs(dst_conn, dst_cfg), conn=dst_conn)
            core.rebuild_catalog(dst_cfg, dst_conn, target_scope_key)
            _reset_phase2_for_migration(dst_conn)
            remaining = int(src_conn.execute("SELECT COUNT(*) FROM stage1_outputs").fetchone()[0])
            core.scrub_summary_for_threads(src_cfg, moved_ids, remaining_active_count=remaining)
            core.sync_workspace(src_cfg, core.select_phase2_inputs(src_conn, src_cfg), conn=src_conn)
            core.rebuild_catalog(src_cfg, src_conn, LEGACY_UNASSIGNED_SCOPE)
            core.baseline_mod.reset_baseline(src_cfg.root)
            if remaining > 0:
                with core.tx(src_conn):
                    core.set_rv_meta(
                        src_conn,
                        "phase2_needs_rebuild_after_delete",
                        json.dumps({"thread_ids": moved_ids, "ts_ms": int(time.time() * 1000)}),
                    )
        return {"ok": True, "moved": len(moved_ids), "moved_ids": moved_ids, "target_scope_key": target_scope_key}
    finally:
        src_conn.close()
        dst_conn.close()


def _purge_sqlite_file(db_path: Path, denied_ids: list[str]) -> tuple[int, int]:
    """Delete denied thread_ids from a legacy SQLite DB, VACUUM, and truncate WAL."""
    if not db_path.is_file():
        return (0, 0)
    conn = sqlite3.connect(db_path, isolation_level=None, timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        purged = 0
        with core.tx(conn):
            for tid in denied_ids:
                if "stage1_outputs" in tables:
                    purged += int(conn.execute("DELETE FROM stage1_outputs WHERE thread_id=?", (tid,)).rowcount or 0)
                if "stage1_cursors" in tables:
                    conn.execute("DELETE FROM stage1_cursors WHERE thread_id=?", (tid,))
                if "stage1_output_gens" in tables:
                    conn.execute("DELETE FROM stage1_output_gens WHERE thread_id=?", (tid,))
                if "thread_state" in tables:
                    conn.execute("DELETE FROM thread_state WHERE thread_id=?", (tid,))
                if "evidence_spans" in tables:
                    conn.execute("DELETE FROM evidence_spans WHERE session_id=?", (tid,))
                if "verified_facts" in tables:
                    conn.execute("DELETE FROM verified_facts WHERE source_session_id=?", (tid,))
                if "usage_ack" in tables:
                    conn.execute("DELETE FROM usage_ack WHERE thread_id=?", (tid,))
                if "jobs" in tables:
                    # RV-009: purge per-thread Phase-1 operational rows so VACUUM leaves zero live bytes.
                    conn.execute("DELETE FROM jobs WHERE job_key=?", (tid,))
            if "consolidation_progress" in tables:
                conn.execute("UPDATE consolidation_progress SET max_thread_count=0 WHERE singleton=1")
            if "jobs" in tables:
                conn.execute(
                    "DELETE FROM jobs WHERE kind=? AND job_key=?",
                    (core.PHASE2, core.PHASE2_KEY),
                )
        surviving = (
            int(conn.execute("SELECT COUNT(*) FROM stage1_outputs").fetchone()[0])
            if "stage1_outputs" in tables
            else 0
        )
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.OperationalError:
            pass
        conn.execute("VACUUM")
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.OperationalError:
            pass
        return (purged, surviving)
    finally:
        conn.close()


def _verify_no_bytes(path: Path, forbidden_tokens: list[bytes]) -> str | None:
    if not path.is_file() or not forbidden_tokens:
        return None
    raw = path.read_bytes()
    for tok in forbidden_tokens:
        if tok and tok in raw:
            return f"residual bytes found in {path.name}"
    return None


def _verify_git_clean(root: Path, forbidden_tokens: list[bytes]) -> str | None:
    gitdir = root / ".git"
    if not gitdir.is_dir() or not forbidden_tokens:
        return None
    try:
        listed = subprocess.run(
            ["git", f"--git-dir={gitdir}", "rev-list", "--objects", "--all"],
            check=True,
            capture_output=True,
            text=True,
        )
        oids = [ln.split()[0] for ln in listed.stdout.splitlines() if ln.strip()]
        if not oids:
            return None
        cat = subprocess.run(
            ["git", f"--git-dir={gitdir}", "cat-file", "--batch"],
            input=("\n".join(oids) + "\n").encode("utf-8"),
            check=True,
            capture_output=True,
        )
        for tok in forbidden_tokens:
            if tok and tok in cat.stdout:
                return "residual bytes found in git baseline"
    except Exception as exc:  # noqa: BLE001
        return f"git verification failed: {type(exc).__name__}"
    return None


def purge_legacy_root(
    legacy_home: Path | str,
    backup_db: Path | str | None,
    denied_thread_ids: list[str],
    *,
    forbidden_secrets: list[str] | None = None,
    version: str = "v2",
) -> dict[str, Any]:
    """Purge deleted pre-v030 threads from legacy v0.2.2 root + backup with empty-tree reset (D15 + D18)."""
    leg_home = Path(legacy_home).expanduser()
    clean_ids = sorted({str(t) for t in (denied_thread_ids or []) if isinstance(t, str) and t.strip()})
    cfg = core.Config(home=leg_home, version=version, read_only=False)
    tokens = [t.encode("utf-8") for t in clean_ids]
    for s in (forbidden_secrets or []):
        if isinstance(s, str) and len(s.strip()) >= 6:
            tokens.append(s.strip().encode("utf-8"))

    purged_root = 0
    surviving = 0
    try:
        sidecar_failures: list[str] = []
        if cfg.db_path.is_file():
            # Collect sidecar stems before deleting rows so exact files are removed.
            conn_pre = sqlite3.connect(cfg.db_path, timeout=30.0)
            conn_pre.row_factory = sqlite3.Row
            try:
                tables = {r[0] for r in conn_pre.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                if "stage1_outputs" in tables:
                    for tid in clean_ids:
                        _rm, errs = core._remove_thread_sidecars_checked(cfg, tid, conn=conn_pre)
                        sidecar_failures.extend(errs)
            finally:
                conn_pre.close()
            if sidecar_failures:
                return {"ok": False, "purged": 0, "surviving": surviving, "error": "sidecar_unlink_failed"}
            purged_root, surviving = _purge_sqlite_file(cfg.db_path, clean_ids)
        else:
            for tid in clean_ids:
                _rm, errs = core._remove_thread_sidecars_checked(cfg, tid, conn=None)
                sidecar_failures.extend(errs)
            if sidecar_failures:
                return {"ok": False, "purged": 0, "surviving": surviving, "error": "sidecar_unlink_failed"}

        if backup_db:
            bpath = Path(backup_db).expanduser()
            if bpath.is_file():
                _purge_sqlite_file(bpath, clean_ids)

        if cfg.state_path.is_file():
            st = _load_state_json(cfg.state_path)
            changed = False
            for tid in clean_ids:
                if tid in st:
                    st.pop(tid, None)
                    changed = True
            if changed:
                _save_state_json(cfg.state_path, st)

        # Reset legacy summary to clean skeleton and remove stale Phase-2 diff before resetting baseline (RV-016).
        if cfg.root.is_dir():
            core.baseline_mod.remove_diff_file(cfg.root)
            core.atomic_write_text(cfg.root / "memory_summary.md", core.SUMMARY_SKELETON)
            if surviving > 0:
                core.baseline_mod.reset_baseline_empty(cfg.root)
            else:
                core.baseline_mod.reset_baseline(cfg.root)

        # Hard verification pass across root DB, backup DB, summary, and .git objects.
        for check_path in (cfg.db_path, Path(backup_db).expanduser() if backup_db else None):
            if check_path is not None and check_path.is_file():
                err = _verify_no_bytes(check_path, tokens)
                if err:
                    return {"ok": False, "purged": purged_root, "surviving": surviving, "error": err}
        summary_file = cfg.root / "memory_summary.md"
        if summary_file.is_file():
            err = _verify_no_bytes(summary_file, tokens)
            if err:
                return {"ok": False, "purged": purged_root, "surviving": surviving, "error": err}
        if cfg.root.is_dir():
            git_err = _verify_git_clean(cfg.root, tokens)
            if git_err:
                return {"ok": False, "purged": purged_root, "surviving": surviving, "error": git_err}

        return {"ok": True, "purged": purged_root, "surviving": surviving, "error": None}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "purged": purged_root, "surviving": surviving, "error": f"{type(exc).__name__}"}
