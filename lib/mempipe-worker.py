#!/usr/bin/env python3
"""Single-threaded JSON-RPC line worker wrapping mempipe's MemoryEngine.

Why one engine pool per worker process:
  - MemoryEngine holds a sqlite3 connection (not thread-safe).
  - Phase-2 consolidation prints diagnostics to stdout; we permanently redirect
    sys.stdout -> sys.stderr and write protocol replies only to the saved
    original stdout stream so host logs and RPC framing never collide.
  - Per-scope engines are held in a bounded LRU pool (max 8 FDs) while omitting
    scope_key preserves direct legacy root-home access.
"""
from __future__ import annotations

import argparse
import collections
import dataclasses
import http.client
import json
import sys
import urllib.error
from pathlib import Path

PROTOCOL_VERSION = 1
CAPABILITIES = [
    "scopes_v1",
    "usage_flush_v1",
    "delete_session_v1",
    "file_ipc_v1",
    "migrator_v1",
    "l2_lineage_v1",
    "fts5_v1",
    "evidence_v1",
    "facts_v1",
]
MAX_ENGINE_POOL = 8

_PROTO_OUT = sys.stdout
sys.stdout = sys.stderr
sys.dont_write_bytecode = True


def _reply(req_id: str | int | None, ok: bool, *, result=None, error: str | None = None, code: str | None = None) -> None:
    msg: dict = {"id": req_id, "ok": ok}
    if ok:
        msg["result"] = result
    else:
        msg["error"] = error or "worker_error"
        if code:
            msg["code"] = code
    _PROTO_OUT.write(json.dumps(msg, ensure_ascii=False) + "\n")
    _PROTO_OUT.flush()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mempipe-dir", required=True)
    ap.add_argument("--role", default="write", choices=["write", "read"])
    args = ap.parse_args()

    mempipe_dir = str(Path(args.mempipe_dir).expanduser().resolve())
    if mempipe_dir not in sys.path:
        sys.path.insert(0, mempipe_dir)

    import adapter  # type: ignore
    import migrator  # type: ignore
    from agent import AgentRunError, ConfigError, UpstreamError, redact  # type: ignore
    from baseline import BaselineConflictError  # type: ignore
    from engine import MemoryEngine  # type: ignore
    from retrieval import DEFAULT_READ_MAX_TOKENS, RetrievalError  # type: ignore

    default_cfg: dict | None = None
    default_home: str | None = None
    pool: collections.OrderedDict[tuple, MemoryEngine] = collections.OrderedDict()
    current_read_only: bool = args.role == "read"

    def _close_pool() -> None:
        while pool:
            _, eng = pool.popitem(last=False)
            try:
                eng.close()
            except Exception:
                pass

    def _validate_scope_key(scope_key: str | None) -> str:
        if scope_key is None or scope_key == "":
            return ""
        skey = str(scope_key)
        if not migrator.is_valid_scope_key(skey):
            raise ConfigError("invalid scope_key")
        return skey

    def _resolve_target_home(params: dict, cfg: dict) -> tuple[str, str]:
        skey = _validate_scope_key(params.get("scope_key"))
        explicit_home = params.get("home") or cfg.get("home")
        if not explicit_home:
            raise ConfigError("worker not initialized: missing home")
        if skey and not params.get("home_is_scoped"):
            base_next = params.get("next_root") or cfg.get("next_root")
            if base_next:
                return str(Path(base_next).expanduser() / "scopes" / skey), skey
            return str(Path(explicit_home).expanduser() / "next" / "scopes" / skey), skey
        return str(Path(explicit_home).expanduser()), skey

    def ensure_engine(params: dict | None = None, *, force_reinit: bool = False) -> MemoryEngine:
        nonlocal default_cfg, default_home, current_read_only
        p = params or {}
        if force_reinit:
            if not p.get("home"):
                raise ConfigError("worker not initialized: missing home")
            _close_pool()
            default_cfg = dict(p)
            default_home = str(Path(p["home"]).expanduser())

        base = default_cfg if default_cfg is not None else p
        if not base or (not base.get("home") and not p.get("home")):
            raise ConfigError("worker not initialized: missing home")

        ro = bool(base["read_only"]) if "read_only" in base else (args.role == "read")
        if args.role == "read":
            ro = True
        home_str, skey = _resolve_target_home(p, base)
        base_url = "" if ro else (base["base_url"] if "base_url" in base and base["base_url"] is not None else None)
        api_key = "" if ro else (base["api_key"] if "api_key" in base and base["api_key"] is not None else None)
        extract_model = (
            "" if ro else (base["extract_model"] if "extract_model" in base and base["extract_model"] is not None else None)
        )
        consolidation_model = (
            ""
            if ro
            else (
                base["consolidation_model"]
                if "consolidation_model" in base and base["consolidation_model"] is not None
                else None
            )
        )
        version = base.get("version") or "v2"
        max_rollouts = int(base.get("max_rollouts_per_startup") or 2)
        max_unused = int(base.get("max_unused_days") or 30)
        pool_key = (
            home_str,
            version,
            ro,
            base_url or "",
            bool(api_key),
            extract_model or "",
            consolidation_model or "",
            skey,
        )
        if not force_reinit and pool_key in pool:
            pool.move_to_end(pool_key)
            eng = pool[pool_key]
            current_read_only = eng.read_only
            return eng

        while len(pool) >= MAX_ENGINE_POOL:
            _, evicted = pool.popitem(last=False)
            try:
                evicted.close()
            except Exception:
                pass

        eng = MemoryEngine(
            home=home_str,
            version=version,
            api_key=api_key,
            base_url=base_url,
            extract_model=extract_model,
            consolidation_model=consolidation_model,
            max_rollouts_per_startup=max_rollouts,
            max_unused_days=max_unused,
            read_only=ro,
            scope_key=skey,
        )
        pool[pool_key] = eng
        current_read_only = eng.read_only
        return eng

    def _require_writable_role(method_name: str) -> None:
        if args.role == "read":
            raise ConfigError(f"{method_name} is forbidden in read_only mode")

    def classify_error(exc: Exception) -> tuple[str, str]:
        if isinstance(exc, RetrievalError):
            msg = redact(str(exc)).replace("\r", " ").replace("\n", " ")[:200]
            return "retrieval_error", msg or "retrieval_error"
        if isinstance(exc, BaselineConflictError):
            return "config_error", "baseline_conflict: existing non-reverie git repository preserved"
        if isinstance(exc, ConfigError):
            msg = redact(str(exc)).replace("\r", " ").replace("\n", " ")[:160]
            return "config_error", f"config_error: {msg}" if msg else "config_error"
        if isinstance(exc, UpstreamError):
            suffix = f"HTTP {exc.status}" if exc.status is not None else type(exc).__name__
            return "upstream_error", f"upstream_error: {suffix}"
        if isinstance(exc, (AgentRunError, urllib.error.URLError, http.client.HTTPException)):
            return "upstream_error", f"upstream_error: {type(exc).__name__}"
        return "worker_error", f"worker_error: {type(exc).__name__}"

    def clear_error_backoffs(eng: MemoryEngine, *, kind: str | None = None) -> int:
        if eng.read_only:
            raise ConfigError("clear_retry_backoffs is forbidden in read_only mode")
        has_jobs = (
            eng.conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'"
            ).fetchone()
            is not None
        )
        if not has_jobs:
            return 0
        with eng.conn:
            if isinstance(kind, str) and kind.strip():
                cur = eng.conn.execute(
                    "UPDATE jobs SET retry_at = NULL, "
                    "retry_remaining = CASE WHEN retry_remaining < 1 THEN 1 ELSE retry_remaining END "
                    "WHERE kind = ? AND status = 'error'",
                    (kind.strip(),),
                )
            else:
                cur = eng.conn.execute(
                    "UPDATE jobs SET retry_at = NULL, "
                    "retry_remaining = CASE WHEN retry_remaining < 1 THEN 1 ELSE retry_remaining END "
                    "WHERE status = 'error'"
                )
        return int(cur.rowcount or 0)

    def _read_and_unlink_ipc_file(file_path_raw: str) -> dict:
        if not file_path_raw or not isinstance(file_path_raw, str):
            raise ConfigError("missing ipc file_path")
        fpath = Path(file_path_raw)
        if not fpath.is_absolute():
            raise ConfigError("ipc file_path must be absolute")
        if fpath.is_symlink():
            raise ConfigError("ipc symlink rejected")
        try:
            st = fpath.stat()
            if not fpath.is_file():
                raise ConfigError("ipc path is not regular file")
            # Enforce size cap (64 MiB) before parsing JSON.
            if st.st_size > 64 * 1024 * 1024:
                raise ConfigError("ipc payload too large")
            raw = fpath.read_text(encoding="utf-8")
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ConfigError("ipc payload must be JSON object")
            return data
        finally:
            try:
                fpath.unlink(missing_ok=True)
            except OSError:
                pass

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req_id = None
        method = None
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                _reply(None, False, code="worker_error", error="worker_error: invalid request frame")
                continue
            req_id = req.get("id")
            method = req.get("method")
            params = req.get("params") or {}
            if not isinstance(params, dict):
                _reply(req_id, False, code="worker_error", error="worker_error: invalid params")
                continue

            if method == "ping":
                _reply(
                    req_id,
                    True,
                    result={
                        "pong": True,
                        "protocol_version": PROTOCOL_VERSION,
                        "capabilities": CAPABILITIES,
                        "read_only": current_read_only,
                        "initialized": bool(pool),
                    },
                )
            elif method == "init":
                eng = ensure_engine(params, force_reinit=True)
                _reply(
                    req_id,
                    True,
                    result={
                        "protocol_version": PROTOCOL_VERSION,
                        "capabilities": CAPABILITIES,
                        "read_only": eng.read_only,
                        "status": eng.status(),
                    },
                )
            elif method == "close":
                _close_pool()
                _reply(req_id, True, result={"closed": True})
                break
            elif method == "record_dsh_events":
                _require_writable_role("record_dsh_events")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("record_dsh_events is forbidden in read_only mode")
                payload = adapter.from_dsh_v4_events(
                    params.get("events") or [],
                    header=params.get("header"),
                    thread_id=params.get("thread_id"),
                    cwd=params.get("cwd"),
                    exclude_seq_ranges=params.get("exclude_seq_ranges"),
                )
                if params.get("exclude_seq_ranges"):
                    payload["exclude_seq_ranges"] = params.get("exclude_seq_ranges")
                if not payload.get("items"):
                    _reply(
                        req_id,
                        True,
                        result={
                            "thread_id": payload["thread_id"],
                            "outcome": "SkippedEmpty",
                            "detail": "no items",
                            "has_more": False,
                            "cursor_schema_v": 2,
                        },
                    )
                else:
                    _reply(req_id, True, result=eng.record(payload))
            elif method == "record_dsh_events_file":
                _require_writable_role("record_dsh_events_file")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("record_dsh_events_file is forbidden in read_only mode")
                file_data = _read_and_unlink_ipc_file(str(params.get("file_path") or ""))
                eff_excl = file_data.get("exclude_seq_ranges") or params.get("exclude_seq_ranges")
                payload = adapter.from_dsh_v4_events(
                    file_data.get("events") or [],
                    header=file_data.get("header"),
                    thread_id=file_data.get("thread_id") or params.get("thread_id"),
                    cwd=file_data.get("cwd") or params.get("cwd"),
                    exclude_seq_ranges=eff_excl,
                )
                if eff_excl:
                    payload["exclude_seq_ranges"] = eff_excl
                if not payload.get("items"):
                    _reply(
                        req_id,
                        True,
                        result={
                            "thread_id": payload["thread_id"],
                            "outcome": "SkippedEmpty",
                            "detail": "no items",
                            "has_more": False,
                            "cursor_schema_v": 2,
                        },
                    )
                else:
                    _reply(req_id, True, result=eng.record(payload))
            elif method == "record_payload":
                _require_writable_role("record_payload")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("record_payload is forbidden in read_only mode")
                _reply(req_id, True, result=eng.record(params["payload"]))
            elif method == "consolidate":
                _require_writable_role("consolidate")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("consolidate is forbidden in read_only mode")
                if bool(params.get("force_retry")):
                    clear_error_backoffs(eng, kind="memory_consolidate_global")
                res = eng.consolidate_detailed()
                _reply(req_id, True, result=res)
            elif method == "clear_retry_backoffs":
                _require_writable_role("clear_retry_backoffs")
                eng = ensure_engine(params)
                cleared = clear_error_backoffs(eng, kind=params.get("kind"))
                _reply(req_id, True, result={"cleared": cleared})
            elif method == "set_thread_mode":
                _require_writable_role("set_thread_mode")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("set_thread_mode is forbidden in read_only mode")
                eng.set_thread_mode(str(params["thread_id"]), str(params["mode"]))
                _reply(req_id, True, result={"ok": True})
            elif method == "flush_usage":
                _require_writable_role("flush_usage")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("flush_usage is forbidden in read_only mode")
                _reply(req_id, True, result=eng.flush_usage(params.get("events") or []))
            elif method == "delete_session":
                _require_writable_role("delete_session")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("delete_session is forbidden in read_only mode")
                res = eng.delete_session(
                    str(params["thread_id"]),
                    is_pre_v030=bool(params.get("is_pre_v030", False)),
                    legacy_home=params.get("legacy_home"),
                    backup_db=params.get("backup_db"),
                    extra_texts=params.get("extra_texts"),
                    extra_secrets=params.get("extra_secrets"),
                )
                _reply(req_id, True, result=res)
            elif method == "get_l2_meta":
                eng = ensure_engine(params)
                _reply(req_id, True, result=eng.get_l2_meta())
            elif method == "get_l2_bundle":
                eng = ensure_engine(params)
                _reply(req_id, True, result=eng.get_l2_bundle())
            elif method == "query_affected_l2_epochs":
                eng = ensure_engine(params)
                _reply(req_id, True, result={"lineage": eng.query_affected_l2_epochs(params.get("thread_ids") or [])})
            elif method == "extract_delete_fingerprint":
                eng = ensure_engine(params)
                _reply(
                    req_id,
                    True,
                    result=eng.extract_delete_fingerprint(
                        str(params["thread_id"]),
                        extra_texts=params.get("extra_texts"),
                    ),
                )
            elif method == "find_l2_tainted_sessions":
                eng = ensure_engine(params)
                tainted = eng.find_l2_tainted_sessions(
                    str(params["thread_id"]),
                    fingerprint=params.get("fingerprint"),
                    exclude_ids=params.get("exclude_ids"),
                    candidate_session_ids=params.get("candidate_session_ids"),
                )
                _reply(req_id, True, result={"tainted_session_ids": tainted})
            elif method == "mark_taint_reextract":
                _require_writable_role("mark_taint_reextract")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("mark_taint_reextract is forbidden in read_only mode")
                _reply(
                    req_id,
                    True,
                    result=eng.mark_taint_reextract(
                        str(params["thread_id"]),
                        pending=bool(params.get("pending", True)),
                        exclude_seq_ranges=params.get("exclude_seq_ranges"),
                    ),
                )
            elif method == "seal_taint_exclude_ranges":
                _require_writable_role("seal_taint_exclude_ranges")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("seal_taint_exclude_ranges is forbidden in read_only mode")
                _reply(
                    req_id,
                    True,
                    result=eng.seal_taint_exclude_ranges(
                        str(params["thread_id"]),
                        seal_ranges=params.get("seal_ranges"),
                        seal_open_at=params.get("seal_open_at"),
                    ),
                )
            elif method == "migrate_v022":
                _require_writable_role("migrate_v022")
                if not (params.get("legacy_home") or default_home):
                    raise ConfigError("migrate_v022 requires legacy_home")
                legacy_home = str(params.get("legacy_home") or default_home)
                next_root = str(params.get("next_root") or (Path(legacy_home) / "next"))
                res = migrator.migrate_v022_to_next(
                    legacy_home,
                    next_root,
                    workspace_mappings=params.get("workspace_mappings"),
                    session_cwds=params.get("session_cwds"),
                    denied_ids=params.get("denied_ids"),
                    claimed_map=params.get("claimed_map"),
                    last_rollback_at_ms=params.get("last_rollback_at_ms"),
                    version=params.get("version") or "v2",
                )
                _reply(req_id, True, result=res)
            elif method == "list_legacy_unassigned":
                next_root = str(params.get("next_root") or (Path(default_home) / "next" if default_home else ""))
                if not next_root:
                    raise ConfigError("list_legacy_unassigned requires next_root")
                items = migrator.list_legacy_unassigned(next_root, version=params.get("version") or "v2")
                _reply(req_id, True, result={"items": items})
            elif method == "claim_legacy_threads":
                _require_writable_role("claim_legacy_threads")
                next_root = str(params.get("next_root") or (Path(default_home) / "next" if default_home else ""))
                if not next_root:
                    raise ConfigError("claim_legacy_threads requires next_root")
                res = migrator.claim_legacy_threads(
                    next_root,
                    params.get("thread_ids") or [],
                    str(params["target_scope_key"]),
                    version=params.get("version") or "v2",
                )
                _reply(req_id, True, result=res)
            elif method == "purge_legacy_root":
                _require_writable_role("purge_legacy_root")
                legacy_home = str(params.get("legacy_home") or default_home or "")
                if not legacy_home:
                    raise ConfigError("purge_legacy_root requires legacy_home")
                res = migrator.purge_legacy_root(
                    legacy_home,
                    params.get("backup_db"),
                    params.get("denied_thread_ids") or [],
                    forbidden_secrets=params.get("forbidden_secrets"),
                    version=params.get("version") or "v2",
                )
                _reply(req_id, True, result=res)
            elif method == "inject_block":
                eng = ensure_engine(params)
                budget = int(params.get("budget_tokens") or 2500)
                header = params.get("header")
                block = (
                    eng.inject_block(budget_tokens=budget, header=header)
                    if header
                    else eng.inject_block(budget_tokens=budget)
                )
                _reply(req_id, True, result={"block": block})
            elif method == "summary":
                eng = ensure_engine(params)
                budget = int(params.get("budget_tokens") or 2500)
                _reply(req_id, True, result={"summary": eng.summary(budget_tokens=budget)})
            elif method == "list":
                eng = ensure_engine(params)
                res = eng.list(
                    path=params.get("path"),
                    cursor=params.get("cursor"),
                    max_results=params.get("max_results"),
                    view=params.get("view") or "active",
                )
                out_d = dataclasses.asdict(res)
                # RV-030: attach authoritative source_refs for listed sidecars.
                import mempipe as _mp_core  # type: ignore
                stem_map: dict[str, str] = {}
                if _mp_core._has_table(eng.conn, "stage1_outputs"):
                    for rr in eng.conn.execute("SELECT * FROM stage1_outputs").fetchall():
                        stem_map[f"{_mp_core.rollout_summary_stem(rr)}.md"] = str(rr["thread_id"])
                refs = []
                for e in out_d.get("entries") or []:
                    ep = str(e.get("path") or "")
                    bn = Path(ep).name
                    if bn in stem_map:
                        refs.append({"source_id": stem_map[bn], "scope_key": eng.scope_key})
                if refs:
                    out_d["source_refs"] = refs
                _reply(req_id, True, result=out_d)
            elif method == "read":
                eng = ensure_engine(params)
                rel_p = str(params["path"])
                res = eng.read(
                    path=rel_p,
                    line_offset=int(params.get("line_offset") or 1),
                    max_lines=params.get("max_lines"),
                    max_tokens=int(params.get("max_tokens") or DEFAULT_READ_MAX_TOKENS),
                )
                out_d = dataclasses.asdict(res)
                # RV-030: resolve exact originating thread_id even when reading a range without header line.
                import mempipe as _mp_core  # type: ignore
                source_refs = []
                bn = Path(rel_p).name
                if rel_p.replace("\\", "/").endswith("memory_summary.md") and _mp_core._has_table(eng.conn, "stage1_outputs"):
                    for rr in eng.conn.execute("SELECT thread_id FROM stage1_outputs").fetchall():
                        if not _mp_core.is_session_denied(eng.conn, str(rr["thread_id"])):
                            source_refs.append({"source_id": str(rr["thread_id"]), "scope_key": eng.scope_key})
                elif _mp_core._has_table(eng.conn, "stage1_outputs"):
                    for rr in eng.conn.execute("SELECT * FROM stage1_outputs").fetchall():
                        if f"{_mp_core.rollout_summary_stem(rr)}.md" == bn:
                            source_refs.append({"source_id": str(rr["thread_id"]), "scope_key": eng.scope_key})
                            break
                if source_refs:
                    out_d["source_refs"] = source_refs
                _reply(req_id, True, result=out_d)
            elif method == "search":
                eng = ensure_engine(params)
                res = eng.search(
                    queries=params.get("queries") or [],
                    match_mode=params.get("match_mode") or "any",
                    path=params.get("path"),
                    cursor=params.get("cursor"),
                    context_lines=int(params.get("context_lines") or 0),
                    case_sensitive=bool(params.get("case_sensitive", False)),
                    normalized=bool(params.get("normalized", False)),
                    max_results=params.get("max_results"),
                    view=params.get("view") or "active",
                )
                out_d = dataclasses.asdict(res)
                import mempipe as _mp_core  # type: ignore
                stem_map = {}
                doc_id_by_tid: dict[str, int] = {}
                if _mp_core._has_table(eng.conn, "stage1_outputs"):
                    for rr in eng.conn.execute("SELECT * FROM stage1_outputs").fetchall():
                        stem_map[f"{_mp_core.rollout_summary_stem(rr)}.md"] = str(rr["thread_id"])
                if _mp_core._has_table(eng.conn, "catalog_doc_ids"):
                    for dr in eng.conn.execute("SELECT source_key, doc_id FROM catalog_doc_ids WHERE kind='rollout'").fetchall():
                        doc_id_by_tid[str(dr["source_key"])] = int(dr["doc_id"])
                seen_r = set()
                source_refs = []
                for m in out_d.get("matches") or []:
                    bn = Path(str(m.get("path") or "")).name
                    sid_m = stem_map.get(bn)
                    if sid_m:
                        m["source_id"] = sid_m
                        m["scope_key"] = eng.scope_key
                        if sid_m in doc_id_by_tid:
                            m["doc_id"] = doc_id_by_tid[sid_m]
                        if sid_m not in seen_r:
                            seen_r.add(sid_m)
                            source_refs.append({"source_id": sid_m, "scope_key": eng.scope_key})
                if source_refs:
                    out_d["source_refs"] = source_refs
                _reply(req_id, True, result=out_d)
            elif method == "search_ranked":
                eng = ensure_engine(params)
                res = eng.search_ranked(
                    query=str(params.get("query") or ""),
                    include_archived=bool(params.get("include_archived", False)),
                    kinds=params.get("kinds"),
                    since_ms=params.get("since_ms"),
                    until_ms=params.get("until_ms"),
                    limit=int(params.get("limit") or 20),
                )
                _reply(req_id, True, result=res)
            elif method == "read_evidence":
                eng = ensure_engine(params)
                raw_doc_id = params.get("doc_id")
                doc_id = int(raw_doc_id) if raw_doc_id is not None and str(raw_doc_id).isdigit() else None
                res = eng.read_evidence(
                    doc_id=doc_id,
                    evidence_ref=params.get("evidence_ref"),
                    max_tokens=int(params.get("max_tokens") or DEFAULT_READ_MAX_TOKENS),
                )
                _reply(req_id, True, result=res)
            elif method == "rebuild_index":
                _require_writable_role("rebuild_index")
                eng = ensure_engine(params)
                if eng.read_only:
                    raise ConfigError("rebuild_index is forbidden in read_only mode")
                _reply(req_id, True, result=eng.rebuild_index())
            elif method == "status":
                eng = ensure_engine(params)
                _reply(req_id, True, result=eng.status())
            else:
                _reply(req_id, False, code="worker_error", error="worker_error: unknown_method")
        except Exception as e:  # noqa: BLE001
            code, summary = classify_error(e)
            sys.stderr.write(
                f"[mempipe-worker:{args.role}] method={method or '-'} code={code} exc={type(e).__name__}\n"
            )
            sys.stderr.flush()
            _reply(req_id, False, code=code, error=summary)

    _close_pool()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
