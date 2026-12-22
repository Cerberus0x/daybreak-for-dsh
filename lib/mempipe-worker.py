#!/usr/bin/env python3
"""Single-threaded JSON-RPC line worker wrapping mempipe's MemoryEngine.

Why one engine per worker process:
  - MemoryEngine holds a single sqlite3 connection (not thread-safe).
  - Phase-2 consolidation prints diagnostics to stdout; we permanently redirect
    sys.stdout -> sys.stderr and write protocol replies only to the saved
    original stdout stream so host logs and RPC framing never collide.
"""
from __future__ import annotations

import argparse
import dataclasses
import http.client
import json
import sys
import urllib.error
from pathlib import Path

PROTOCOL_VERSION = 1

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
    from agent import AgentRunError, ConfigError, UpstreamError, redact  # type: ignore
    from baseline import BaselineConflictError  # type: ignore
    from engine import MemoryEngine  # type: ignore
    from retrieval import DEFAULT_READ_MAX_TOKENS, RetrievalError  # type: ignore

    engine: MemoryEngine | None = None
    current_read_only: bool = args.role == "read"

    def ensure_engine(params: dict | None = None, *, force_reinit: bool = False) -> MemoryEngine:
        nonlocal engine, current_read_only
        if engine is not None and not force_reinit and not params:
            return engine
        cfg = params or {}
        if not cfg.get("home"):
            raise ConfigError("worker not initialized: missing home")
        ro = bool(cfg["read_only"]) if "read_only" in cfg else (args.role == "read")
        if engine is not None:
            engine.close()
            engine = None
        base_url = "" if ro else (cfg["base_url"] if "base_url" in cfg and cfg["base_url"] is not None else None)
        api_key = "" if ro else (cfg["api_key"] if "api_key" in cfg and cfg["api_key"] is not None else None)
        extract_model = (
            "" if ro else (cfg["extract_model"] if "extract_model" in cfg and cfg["extract_model"] is not None else None)
        )
        consolidation_model = (
            ""
            if ro
            else (
                cfg["consolidation_model"]
                if "consolidation_model" in cfg and cfg["consolidation_model"] is not None
                else None
            )
        )
        engine = MemoryEngine(
            home=cfg["home"],
            version=cfg.get("version") or "v2",
            api_key=api_key,
            base_url=base_url,
            extract_model=extract_model,
            consolidation_model=consolidation_model,
            max_rollouts_per_startup=int(cfg.get("max_rollouts_per_startup") or 2),
            max_unused_days=int(cfg.get("max_unused_days") or 30),
            read_only=ro,
        )
        current_read_only = engine.read_only
        return engine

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
                        "read_only": current_read_only,
                        "initialized": engine is not None,
                    },
                )
            elif method == "init":
                eng = ensure_engine(params, force_reinit=True)
                _reply(
                    req_id,
                    True,
                    result={
                        "protocol_version": PROTOCOL_VERSION,
                        "read_only": eng.read_only,
                        "status": eng.status(),
                    },
                )
            elif method == "close":
                if engine is not None:
                    engine.close()
                    engine = None
                _reply(req_id, True, result={"closed": True})
                break
            elif method == "record_dsh_events":
                eng = ensure_engine()
                if eng.read_only:
                    raise ConfigError("record_dsh_events is forbidden in read_only mode")
                payload = adapter.from_dsh_v4_events(
                    params.get("events") or [],
                    header=params.get("header"),
                    thread_id=params.get("thread_id"),
                    cwd=params.get("cwd"),
                )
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
                eng = ensure_engine()
                if eng.read_only:
                    raise ConfigError("record_payload is forbidden in read_only mode")
                _reply(req_id, True, result=eng.record(params["payload"]))
            elif method == "consolidate":
                eng = ensure_engine()
                if eng.read_only:
                    raise ConfigError("consolidate is forbidden in read_only mode")
                if bool(params.get("force_retry")):
                    clear_error_backoffs(eng, kind="memory_consolidate_global")
                res = eng.consolidate_detailed()
                _reply(req_id, True, result=res)
            elif method == "clear_retry_backoffs":
                eng = ensure_engine()
                cleared = clear_error_backoffs(eng, kind=params.get("kind"))
                _reply(req_id, True, result={"cleared": cleared})
            elif method == "set_thread_mode":
                eng = ensure_engine()
                if eng.read_only:
                    raise ConfigError("set_thread_mode is forbidden in read_only mode")
                eng.set_thread_mode(str(params["thread_id"]), str(params["mode"]))
                _reply(req_id, True, result={"ok": True})
            elif method == "inject_block":
                eng = ensure_engine()
                budget = int(params.get("budget_tokens") or 2500)
                header = params.get("header")
                block = (
                    eng.inject_block(budget_tokens=budget, header=header)
                    if header
                    else eng.inject_block(budget_tokens=budget)
                )
                _reply(req_id, True, result={"block": block})
            elif method == "summary":
                eng = ensure_engine()
                budget = int(params.get("budget_tokens") or 2500)
                _reply(req_id, True, result={"summary": eng.summary(budget_tokens=budget)})
            elif method == "list":
                eng = ensure_engine()
                res = eng.list(
                    path=params.get("path"),
                    cursor=params.get("cursor"),
                    max_results=params.get("max_results"),
                )
                _reply(req_id, True, result=dataclasses.asdict(res))
            elif method == "read":
                eng = ensure_engine()
                res = eng.read(
                    path=params["path"],
                    line_offset=int(params.get("line_offset") or 1),
                    max_lines=params.get("max_lines"),
                    max_tokens=int(params.get("max_tokens") or DEFAULT_READ_MAX_TOKENS),
                )
                _reply(req_id, True, result=dataclasses.asdict(res))
            elif method == "search":
                eng = ensure_engine()
                res = eng.search(
                    queries=params.get("queries") or [],
                    match_mode=params.get("match_mode") or "any",
                    path=params.get("path"),
                    cursor=params.get("cursor"),
                    context_lines=int(params.get("context_lines") or 0),
                    case_sensitive=bool(params.get("case_sensitive", False)),
                    normalized=bool(params.get("normalized", False)),
                    max_results=params.get("max_results"),
                )
                _reply(req_id, True, result=dataclasses.asdict(res))
            elif method == "status":
                eng = ensure_engine()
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

    if engine is not None:
        engine.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
