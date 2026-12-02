#!/usr/bin/env python3
"""engine —— 给宿主 harness 用的库门面（无 CLI、无全局状态）

典型用法：
    from engine import MemoryEngine

    mem = MemoryEngine(home="~/.myplugin/memory", version="v2",
                       api_key=..., base_url="https://.../v1")
    mem.record(adapter.from_messages(messages, thread_id=sid, cwd=cwd))   # 后台抽取
    mem.consolidate()                                                     # 空闲时合并
    block = mem.inject_block()                                            # 拼进 system prompt
    hits  = mem.search(["cargo fmt"], max_results=10)                     # 检索
"""
from __future__ import annotations

from pathlib import Path

import adapter as adapter_mod
import mempipe as core
import retrieval


class MemoryEngine:
    def __init__(
        self,
        home: str | Path,
        *,
        version: str = "v2",
        api_key: str | None = None,
        base_url: str | None = None,
        extract_model: str | None = None,
        consolidation_model: str | None = None,
        max_rollouts_per_startup: int = 2,
        max_unused_days: int = 30,
        read_only: bool = False,
    ):
        self.read_only = bool(read_only)
        cfg = core.Config(home=Path(home).expanduser(), version=version, read_only=self.read_only)
        if self.read_only:
            cfg.api_key = ""
            cfg.base_url = ""
            cfg.extract_model = ""
            cfg.consolidation_model = ""
        else:
            if api_key is not None:
                cfg.api_key = api_key
            if base_url is not None:
                cfg.base_url = base_url
            if extract_model is not None:
                cfg.extract_model = extract_model
            if consolidation_model is not None:
                cfg.consolidation_model = consolidation_model
        cfg.max_rollouts_per_startup = max_rollouts_per_startup
        cfg.max_unused_days = max_unused_days
        self.cfg = cfg
        if not self.read_only:
            core.validate_endpoint_config(cfg)
            cfg.root.mkdir(parents=True, exist_ok=True)
        self._conn_is_memory = bool(self.read_only and not cfg.db_path.exists())
        self.conn = core.db(cfg)
        if not self.read_only:
            try:
                core.baseline_mod.ensure_baseline(cfg.root)
            except BaseException:
                self.close()
                raise

    def _require_writable(self) -> None:
        if self.read_only:
            raise core.ConfigError("write operation is forbidden on a read_only MemoryEngine")

    # ---------------- 写入 ----------------

    def record(self, payload: dict) -> dict:
        """payload 来自 adapter（from_messages / from_dsh_session / from_dsh_v4_events / from_codex_rollout）。"""
        self._require_writable()
        core.validate_endpoint_config(self.cfg)
        tid = payload["thread_id"]
        items = payload.get("items") or []
        cwd = payload.get("cwd") or ""
        raw_wm = payload.get("updated_at")
        raw_wm_ms = payload.get("updated_at_ms")
        raw_seq = payload.get("last_event_seq")
        if raw_wm_ms is not None:
            wm_ms = int(raw_wm_ms)
            wm_sec = int(raw_wm) if raw_wm is not None else wm_ms // 1000
        elif raw_wm is not None:
            wm_sec = int(raw_wm)
            wm_ms = wm_sec * 1000
        else:
            wm_ms = int(core.time.time() * 1000)
            wm_sec = wm_ms // 1000
        ev_seq = int(raw_seq) if raw_seq is not None else len(items)

        repaired_pending_sync = False
        pending = core.get_pending_sync(self.conn, tid)
        if pending is not None:
            core.update_state_and_sync(
                self.cfg,
                self.conn,
                tid,
                pending["rollout_path"] or f"<{tid}>",
                cwd or pending["cwd"],
                expected_gen=pending["output_gen"],
            )
            repaired_pending_sync = True

        try:
            ext = core._extract_ex(
                self.cfg,
                self.conn,
                tid,
                items,
                cwd,
                wm_sec,
                f"<{tid}>",
                watermark_ms=wm_ms,
                event_seq=ev_seq,
            )
        except core.ConfigError:
            raise
        except Exception as e:  # noqa: BLE001
            cursor_info = core._get_stage1_cursor_info(self.conn, tid)
            return {
                "thread_id": tid,
                "outcome": "error",
                "detail": f"stage=phase1 exc={type(e).__name__}",
                "has_more": bool(cursor_info["has_more"]),
                "cursor_schema_v": int(cursor_info["cursor_schema_v"]),
            }

        outcome = str(ext["outcome"])
        detail = str(ext["detail"])
        has_more = bool(ext["has_more"])
        cursor_schema_v = int(ext["cursor_schema_v"])
        output_gen = ext["output_gen"]

        if outcome == "Claimed":
            core.update_state_and_sync(
                self.cfg,
                self.conn,
                tid,
                f"<{tid}>",
                cwd,
                expected_gen=output_gen,
            )
        elif outcome in ("SkippedUpToDate", "SkippedRetryBackoff", "SkippedRetryExhausted"):
            pending_after = core.get_pending_sync(self.conn, tid)
            if pending_after is not None:
                core.update_state_and_sync(
                    self.cfg,
                    self.conn,
                    tid,
                    pending_after["rollout_path"] or f"<{tid}>",
                    cwd or pending_after["cwd"],
                    expected_gen=pending_after["output_gen"],
                )
                repaired_pending_sync = True
        if repaired_pending_sync and outcome != "Claimed":
            detail = f"{detail}; synced pending state"
        return {
            "thread_id": tid,
            "outcome": outcome,
            "detail": detail,
            "has_more": has_more,
            "cursor_schema_v": cursor_schema_v,
        }

    def record_rollout(self, path: str | Path) -> dict:
        self._require_writable()
        core.validate_endpoint_config(self.cfg)
        payload = adapter_mod.from_codex_rollout(Path(path).expanduser())
        payload["updated_at"] = core.last_activity_ts(Path(path).expanduser())
        return self.record(payload)

    def set_thread_mode(self, thread_id: str, mode: str) -> None:
        self._require_writable()
        core.set_thread_mode(self.conn, thread_id, mode)

    # ---------------- 合并 ----------------

    def consolidate_detailed(self) -> dict:
        self._require_writable()
        return core.phase2_result(self.cfg)

    def consolidate(self) -> int:
        return int(self.consolidate_detailed()["exit_code"])

    # ---------------- 读取 / 注入 ----------------

    def summary(self, budget_tokens: int = 2_500) -> str:
        return retrieval.summary_for_prompt(self.cfg.root, budget_tokens)

    def inject_block(self, budget_tokens: int = 2_500, header: str = "## Agent memory (long-term)") -> str:
        """宿主可直接拼进 system prompt 的文本块；无记忆时返回空串。"""
        text = self.summary(budget_tokens).strip()
        if not text:
            return ""
        return f"{header}\n\n{text}\n"

    def list(self, path: str | None = None, cursor: str | None = None, max_results: int | None = None):
        return retrieval.list_dir(self.cfg.root, path, cursor, max_results)

    def read(self, path: str, line_offset: int = 1, max_lines: int | None = None,
             max_tokens: int = retrieval.DEFAULT_READ_MAX_TOKENS):
        return retrieval.read_file(self.cfg.root, path, line_offset, max_lines, max_tokens)

    def search(self, queries, match_mode: str = "any", path: str | None = None,
               cursor: str | None = None, context_lines: int = 0, case_sensitive: bool = False,
               normalized: bool = False, max_results: int | None = None):
        return retrieval.search(self.cfg.root, queries, match_mode, path, cursor,
                                context_lines, case_sensitive, normalized, max_results)

    # ---------------- 运维 ----------------

    def _refresh_readonly_conn(self) -> None:
        if self.read_only and self._conn_is_memory and self.cfg.db_path.exists():
            new_conn = core.db(self.cfg)
            old_conn = self.conn
            self.conn = new_conn
            self._conn_is_memory = False
            try:
                old_conn.close()
            except Exception:  # noqa: BLE001
                pass

    def status(self) -> dict:
        self._refresh_readonly_conn()
        tables = {
            r[0]
            for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        max_thread_count = 0
        if "consolidation_progress" in tables:
            row = self.conn.execute("SELECT max_thread_count FROM consolidation_progress WHERE singleton=1").fetchone()
            if row is not None:
                max_thread_count = int(row["max_thread_count"] or 0)
        jobs = (
            [dict(r) for r in self.conn.execute("SELECT kind,job_key,status,retry_remaining FROM jobs")]
            if "jobs" in tables
            else []
        )
        rows = (
            self.conn.execute("SELECT count(*) FROM stage1_outputs").fetchone()[0]
            if "stage1_outputs" in tables
            else 0
        )
        return {
            "version": self.cfg.version,
            "root": str(self.cfg.root),
            "read_only": self.read_only,
            "stage1_rows": rows,
            "max_thread_count": max_thread_count,
            "jobs": jobs,
        }

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001
            pass
