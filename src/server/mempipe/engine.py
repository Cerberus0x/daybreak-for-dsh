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

import hashlib
import json
import re
import time
from pathlib import Path

import adapter as adapter_mod
import fact_governance as fg_mod
import mempipe as core
import migrator as migrator_mod
import retrieval
import search_index as search_index_mod

_FP_STOPWORDS = frozenset({
    "the", "and", "for", "that", "this", "with", "from", "have", "will", "into",
    "about", "after", "before", "when", "where", "what", "which", "user", "session",
    "thread", "summary", "memory", "rollout", "file", "files", "code", "project",
    "using", "used", "need", "needs", "should", "would", "could", "also", "then",
    "just", "only", "more", "some", "such", "true", "false", "null", "none",
    "用户", "对话", "记忆", "项目", "需要", "使用", "当前", "已经", "完成", "进行",
})
_FP_TECH_RE = re.compile(r"[@A-Za-z0-9][A-Za-z0-9_./:+=-]{4,63}")
_FP_CJK_RE = re.compile(r"[\u4e00-\u9fff]{3,16}")


def _normalize_seq_ranges(ranges) -> list[list[int | None]]:
    if not isinstance(ranges, list):
        return []
    out: list[list[int | None]] = []
    for entry in ranges:
        if not isinstance(entry, (list, tuple)) or len(entry) < 1:
            continue
        lo = entry[0]
        if not isinstance(lo, int) or isinstance(lo, bool) or lo < 0:
            continue
        hi = entry[1] if len(entry) > 1 else None
        if hi is None:
            out.append([lo, None])
        elif isinstance(hi, int) and not isinstance(hi, bool) and hi >= lo:
            out.append([lo, hi])
    return _union_seq_ranges(out, [])


def _union_seq_ranges(
    a: list[list[int | None]], b: list[list[int | None]]
) -> list[list[int | None]]:
    """Merge adjacent/overlapping closed ranges while preserving distinct open [lo, None] boundaries (#6)."""
    closed: list[list[int]] = []
    open_starts: set[int] = set()
    for entry in (a or []) + (b or []):
        if not isinstance(entry, list) or len(entry) != 2:
            continue
        lo_raw, hi_raw = entry[0], entry[1]
        if not isinstance(lo_raw, int) or isinstance(lo_raw, bool) or lo_raw < 0:
            continue
        if hi_raw is None:
            open_starts.add(int(lo_raw))
        elif isinstance(hi_raw, int) and not isinstance(hi_raw, bool) and hi_raw >= lo_raw:
            closed.append([int(lo_raw), int(hi_raw)])
    merged_closed: list[list[int | None]] = []
    if closed:
        closed.sort(key=lambda r: (r[0], r[1]))
        merged_closed.append([closed[0][0], closed[0][1]])
        for lo, hi in closed[1:]:
            cur_hi = int(merged_closed[-1][1])  # type: ignore[arg-type]
            if lo <= cur_hi + 1:
                if hi > cur_hi:
                    merged_closed[-1][1] = hi
            else:
                merged_closed.append([lo, hi])
    out: list[list[int | None]] = merged_closed + [[lo, None] for lo in sorted(open_starts)]
    out.sort(key=lambda r: (int(r[0]), 0 if r[1] is not None else 1, int(r[1]) if r[1] is not None else 0))
    return out


def _seal_seq_ranges(
    ranges: list[list[int | None]],
    seal_pairs: list | None = None,
    *,
    seal_open_at: int | None = None,
) -> list[list[int | None]]:
    if not ranges:
        return []
    norm_seals: list[tuple[int, int]] = []
    if isinstance(seal_pairs, list):
        for p in seal_pairs:
            if not isinstance(p, (list, tuple)) or len(p) < 2:
                continue
            s_lo, s_hi = p[0], p[1]
            if (
                isinstance(s_lo, int) and not isinstance(s_lo, bool)
                and isinstance(s_hi, int) and not isinstance(s_hi, bool)
                and s_hi >= s_lo
            ):
                norm_seals.append((s_lo, s_hi))
    out: list[list[int | None]] = []
    for r_lo, r_hi in ranges:
        if r_hi is not None:
            out.append([r_lo, r_hi])
            continue
        matched_hi: int | None = None
        for s_lo, s_hi in norm_seals:
            if s_lo == r_lo or (s_lo <= r_lo <= s_hi):
                if matched_hi is None or s_hi > matched_hi:
                    matched_hi = s_hi
        if matched_hi is None and seal_open_at is not None and seal_open_at >= r_lo:
            matched_hi = int(seal_open_at)
        out.append([r_lo, matched_hi])
    return _union_seq_ranges(out, [])


def _load_exclude_ranges(conn, tid: str) -> list[list[int | None]]:
    raw = core.get_rv_meta(conn, f"taint_exclude_ranges:{tid}", "")
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return _normalize_seq_ranges(parsed)
    except (ValueError, TypeError):
        return []


def _load_verified_spans(conn, tid: str) -> list[dict]:
    raw = core.get_rv_meta(conn, f"clean_rebuild_verified_spans:{tid}", "")
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else []
    except (ValueError, TypeError):
        return []


def _merge_verified_spans(prior: list[dict], incoming: list[dict]) -> list[dict]:
    by_key: dict[str, dict] = {}
    for entry in (prior or []) + (incoming or []):
        if isinstance(entry, dict) and entry.get("dedupe_key"):
            by_key[str(entry["dedupe_key"])] = entry
    return list(by_key.values())


def _is_strong_fp_token(tok: str) -> bool:
    if len(tok) >= 6 and any(ch.isdigit() or ch in "_-:+./=@" for ch in tok):
        return True
    if any(ch.isupper() for ch in tok[1:]) and any(ch.islower() for ch in tok):
        return True
    return False


def _extract_fp_terms(texts: list[str], limit: int = 64) -> list[str]:
    seen: set[str] = set()
    strong: list[str] = []
    regular: list[str] = []
    for raw in texts:
        if not raw:
            continue
        for m in _FP_TECH_RE.finditer(raw):
            tok = m.group(0).strip(".,;:()[]{}\"'`")
            low = tok.lower()
            if len(low) < 5 or low in _FP_STOPWORDS or low in seen:
                continue
            seen.add(low)
            if _is_strong_fp_token(tok):
                strong.append(low)
            else:
                regular.append(low)
        for m in _FP_CJK_RE.finditer(raw):
            tok = m.group(0)
            if tok in _FP_STOPWORDS or tok in seen:
                continue
            seen.add(tok)
            regular.append(tok)
    return (strong + regular)[:limit]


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
        scope_key: str = "",
    ):
        self.read_only = bool(read_only)
        self.scope_key = str(scope_key or "")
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
                if self.scope_key:
                    with core.tx(self.conn):
                        core.set_rv_meta(self.conn, "scope_key", self.scope_key)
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
        if core.is_session_denied(self.conn, tid):
            return {
                "thread_id": tid,
                "outcome": "SkippedDenied",
                "detail": "session denied",
                "has_more": False,
                "cursor_schema_v": 2,
            }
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

        # RV-005: explicit clean rebuild when thread is quarantined (`taint_reextract_pending=1`).
        out_cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
        is_quarantined = False
        if "taint_reextract_pending" in out_cols:
            qr = self.conn.execute(
                "SELECT taint_reextract_pending FROM stage1_outputs WHERE thread_id=?",
                (tid,),
            ).fetchone()
            is_quarantined = qr is not None and int(qr["taint_reextract_pending"] or 0) != 0
        rebuild_started_key = f"clean_rebuild_started:{tid}"
        verified_spans_key = f"clean_rebuild_verified_spans:{tid}"
        exclude_key = f"taint_exclude_ranges:{tid}"
        persisted_excl = _load_exclude_ranges(self.conn, tid)
        sealed_pairs = payload.get("sealed_exclude_ranges")
        seal_open_at = payload.get("seal_open_ranges_at")
        after_seal = _seal_seq_ranges(
            persisted_excl,
            sealed_pairs if isinstance(sealed_pairs, list) else None,
            seal_open_at=seal_open_at if isinstance(seal_open_at, int) and not isinstance(seal_open_at, bool) else None,
        )
        incoming_excl = _normalize_seq_ranges(payload.get("exclude_seq_ranges"))
        effective_excl = _union_seq_ranges(after_seal, incoming_excl)
        if effective_excl != persisted_excl:
            with core.tx(self.conn):
                if effective_excl:
                    core.set_rv_meta(self.conn, exclude_key, json.dumps(effective_excl))
                else:
                    self.conn.execute("DELETE FROM rv_meta WHERE key=?", (exclude_key,))
        if effective_excl:
            items = [
                it for it in items
                if not adapter_mod._seq_in_ranges(
                    it.get("seq") if isinstance(it.get("seq"), int) and not isinstance(it.get("seq"), bool) else None,
                    effective_excl,
                ) or (it.get("type") == "message" and it.get("role") == "user")
            ]
        force_clean_rebuild = bool(is_quarantined and not core.get_rv_meta(self.conn, rebuild_started_key, ""))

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
                force_clean_rebuild=force_clean_rebuild,
                defer_evidence_activation=is_quarantined,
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
        fact_effects = ext.get("fact_effects") or {"retracted": [], "superseded": []}
        fact_inval_marked = bool(ext.get("fact_inval_marked"))
        window_verified_spans = ext.get("verified_spans") or []

        # #5: DB invalidation/rebuild markers were already committed inside _extract_ex's tx.
        # Scrub stale summary & reset baseline BEFORE update_state_and_sync so a sync failure never leaves stale L2.
        if fact_inval_marked:
            summary_path = self.cfg.root / "memory_summary.md"
            if summary_path.parent.is_dir():
                core.atomic_write_text(summary_path, core.SUMMARY_SKELETON)
            core.baseline_mod.remove_diff_file(self.cfg.root)
            core.baseline_mod.reset_baseline(self.cfg.root)

        still_quarantined = is_quarantined
        if outcome == "Claimed":
            core.update_state_and_sync(
                self.cfg,
                self.conn,
                tid,
                f"<{tid}>",
                cwd,
                expected_gen=output_gen,
            )
            with core.tx(self.conn):
                sets = []
                vals: list[object] = []
                if "scope_key" in out_cols and self.scope_key:
                    sets.append("scope_key=?")
                    vals.append(self.scope_key)
                if is_quarantined:
                    prior_spans = _load_verified_spans(self.conn, tid)
                    merged_spans = _merge_verified_spans(prior_spans, window_verified_spans)
                    if not has_more:
                        # RV-005 / #6: activate ONLY quarantined spans verified during this rebuild on final batch.
                        if core._has_table(self.conn, "evidence_spans"):
                            for sp in merged_spans:
                                seq_v = sp.get("seq")
                                self.conn.execute(
                                    "UPDATE evidence_spans SET state='active' "
                                    "WHERE dedupe_key=? AND scope_key=? AND session_id=? "
                                    "AND ((seq IS NULL AND ? IS NULL) OR seq=?) "
                                    "AND role=? AND content_hash=? AND state='quarantined'",
                                    (
                                        str(sp["dedupe_key"]),
                                        str(sp.get("scope_key") or ""),
                                        str(sp["session_id"]),
                                        seq_v,
                                        seq_v,
                                        str(sp["role"]),
                                        str(sp["content_hash"]),
                                    ),
                                )
                        if "taint_reextract_pending" in out_cols:
                            sets.append("taint_reextract_pending=0")
                        still_quarantined = False
                        # Keep taint_exclude_ranges:{tid} permanently; clear only temporary rebuild state (#1).
                        self.conn.execute("DELETE FROM rv_meta WHERE key=?", (rebuild_started_key,))
                        self.conn.execute("DELETE FROM rv_meta WHERE key=?", (verified_spans_key,))
                    else:
                        core.set_rv_meta(self.conn, rebuild_started_key, "1")
                        core.set_rv_meta(self.conn, verified_spans_key, json.dumps(merged_spans))
                if sets:
                    vals.append(tid)
                    self.conn.execute(f"UPDATE stage1_outputs SET {', '.join(sets)} WHERE thread_id=?", vals)
            core.rebuild_catalog(self.cfg, self.conn, self.scope_key)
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
        if "taint_reextract_pending" in out_cols:
            q_after = self.conn.execute(
                "SELECT taint_reextract_pending FROM stage1_outputs WHERE thread_id=?",
                (tid,),
            ).fetchone()
            still_quarantined = q_after is not None and int(q_after["taint_reextract_pending"] or 0) != 0
        return {
            "thread_id": tid,
            "outcome": outcome,
            "detail": detail,
            "has_more": has_more,
            "cursor_schema_v": cursor_schema_v,
            "fact_effects": fact_effects,
            "taint_reextract_pending": bool(still_quarantined),
        }

    def record_rollout(self, path: str | Path) -> dict:
        self._require_writable()
        core.validate_endpoint_config(self.cfg)
        payload = adapter_mod.from_codex_rollout(Path(path).expanduser())
        payload["updated_at"] = core.last_activity_ts(Path(path).expanduser())
        return self.record(payload)

    def set_thread_mode(self, thread_id: str, mode: str) -> None:
        self._require_writable()
        core.set_thread_mode(self.conn, thread_id, mode, cfg=self.cfg)

    def flush_usage(self, events: list[dict]) -> dict:
        """Idempotently credit real memory delivery usage into stage1_outputs via usage_ack."""
        self._require_writable()
        committed: list[str] = []
        if not isinstance(events, list) or not events:
            return {"committed_ack_ids": committed}
        has_ack = core._has_table(self.conn, "usage_ack")
        has_out = core._has_table(self.conn, "stage1_outputs")
        if not has_ack or not has_out:
            return {"committed_ack_ids": committed}
        with core.tx(self.conn):
            for ev in events:
                if not isinstance(ev, dict):
                    continue
                ack_id = str(ev.get("ack_id") or "").strip()
                tid = str(ev.get("thread_id") or "").strip()
                if not ack_id or not tid:
                    continue
                try:
                    ts_sec = int(ev.get("ts_sec") or time.time())
                except (TypeError, ValueError):
                    ts_sec = int(time.time())
                already = self.conn.execute(
                    "SELECT 1 FROM usage_ack WHERE ack_id = ?",
                    (ack_id,),
                ).fetchone()
                if already is not None:
                    committed.append(ack_id)
                    continue
                if core.is_session_denied(self.conn, tid):
                    # Terminal disposition for permanently deleted sources.
                    self.conn.execute(
                        "INSERT OR IGNORE INTO usage_ack(ack_id, thread_id, ts_sec) VALUES(?, ?, ?)",
                        (ack_id, tid, ts_sec),
                    )
                    committed.append(ack_id)
                    continue
                # RV-029: commit ack ONLY when UPDATE stage1_outputs actually credited 1 row!
                upd = self.conn.execute(
                    "UPDATE stage1_outputs "
                    "SET usage_count = COALESCE(usage_count, 0) + 1, "
                    "    last_usage = MAX(COALESCE(last_usage, 0), ?) "
                    "WHERE thread_id = ?",
                    (ts_sec, tid),
                )
                if int(upd.rowcount or 0) == 1:
                    self.conn.execute(
                        "INSERT INTO usage_ack(ack_id, thread_id, ts_sec) VALUES(?, ?, ?)",
                        (ack_id, tid, ts_sec),
                    )
                    committed.append(ack_id)
        return {"committed_ack_ids": committed}

    def get_l2_bundle(self) -> dict:
        """Return consistent summary text + pub_epoch + pub_digest verified in one RPC (RV-011/#3)."""
        self._refresh_readonly_conn()
        meta = self.get_l2_meta()
        if core._get_l2_invalidation_ver(self.conn) > 0 or core._get_fact_rebuild_ver(self.conn) > 0:
            return {
                **meta,
                "summary": "",
                "actual_digest": "",
                "digest_matches": False,
                "is_skeleton": True,
                "invalidated": True,
            }
        summary_path = self.cfg.root / "memory_summary.md"
        if not summary_path.is_file():
            return {
                **meta,
                "summary": "",
                "actual_digest": "",
                "digest_matches": False,
                "is_skeleton": True,
            }
        raw_bytes = summary_path.read_bytes()
        text = raw_bytes.decode("utf-8", errors="replace")
        actual_digest = hashlib.sha256(raw_bytes).hexdigest()
        body_lines = [
            ln.strip()
            for ln in text.splitlines()
            if ln.strip() and ln.strip() != "v1" and not ln.strip().startswith("#")
        ]
        is_skeleton = len(body_lines) == 0
        expected_digest = str(meta.get("pub_digest") or "")
        digest_matches = bool(expected_digest) and actual_digest == expected_digest
        return {
            **meta,
            "summary": text,
            "actual_digest": actual_digest,
            "digest_matches": digest_matches,
            "is_skeleton": is_skeleton,
        }

    def get_l2_meta(self) -> dict:
        self._refresh_readonly_conn()
        scope_key = core.get_rv_meta(self.conn, "scope_key", self.scope_key)
        epoch_raw = core.get_rv_meta(self.conn, "source_epoch", "1")
        try:
            source_epoch = max(1, int(epoch_raw))
        except ValueError:
            source_epoch = 1
        pub_epoch = 0
        pub_digest = ""
        if core._has_table(self.conn, "l2_publications"):
            row = self.conn.execute(
                "SELECT pub_epoch, pub_digest FROM l2_publications ORDER BY pub_epoch DESC LIMIT 1"
            ).fetchone()
            if row is not None:
                pub_epoch = int(row["pub_epoch"] or 0)
                pub_digest = str(row["pub_digest"] or "")
        return {
            "scope_key": scope_key,
            "source_epoch": source_epoch,
            "pub_epoch": pub_epoch,
            "pub_digest": pub_digest,
        }

    def query_affected_l2_epochs(self, thread_ids: list[str]) -> list[dict]:
        """Return l2_source_lineage intervals so callers taint only epochs containing deleted/retracted sources (D19/RV-028)."""
        self._refresh_readonly_conn()
        clean_ids = sorted({
            "__fact_retraction__",
            *(str(t) for t in (thread_ids or []) if isinstance(t, str) and t.strip()),
        })
        if not core._has_table(self.conn, "l2_source_lineage"):
            return []
        marks = ",".join("?" for _ in clean_ids)
        rows = self.conn.execute(
            f"SELECT thread_id, first_pub_epoch, removed_pub_epoch FROM l2_source_lineage WHERE thread_id IN ({marks})",
            clean_ids,
        ).fetchall()
        return [
            {
                "thread_id": str(r["thread_id"]),
                "first_pub_epoch": int(r["first_pub_epoch"]),
                "removed_pub_epoch": int(r["removed_pub_epoch"]) if r["removed_pub_epoch"] is not None else None,
            }
            for r in rows
        ]

    def extract_delete_fingerprint(self, thread_id: str, extra_texts: list[str] | None = None) -> dict:
        """Extract high-signal terms/filenames BEFORE deleting thread_id rows (D20 Tier 2)."""
        self._refresh_readonly_conn()
        tid = str(thread_id or "").strip()
        texts: list[str] = [str(t) for t in (extra_texts or []) if isinstance(t, str) and t]
        sidecars: list[str] = []
        if core._has_table(self.conn, "stage1_outputs"):
            row = self.conn.execute("SELECT * FROM stage1_outputs WHERE thread_id=?", (tid,)).fetchone()
            if row is not None:
                texts.append(str(row["raw_memory"] or ""))
                texts.append(str(row["rollout_summary"] or ""))
                stem = core.rollout_summary_stem(row)
                if stem:
                    sidecars.append(f"{stem}.md")
        fact_values: list[dict[str, str]] = []
        if core._has_table(self.conn, "verified_facts"):
            vrows = self.conn.execute(
                "SELECT subject_display, attribute_norm, value_text, quote FROM verified_facts WHERE source_session_id=?",
                (tid,),
            ).fetchall()
            for vr in vrows:
                val_s = str(vr["value_text"] or "").strip()
                if val_s:
                    fact_values.append({
                        "subject": str(vr["subject_display"] or ""),
                        "attribute": str(vr["attribute_norm"] or ""),
                        "value": val_s,
                    })
                texts.append(val_s)
                texts.append(str(vr["quote"] or ""))
        terms = _extract_fp_terms(texts)
        strong_terms = [t for t in terms if _is_strong_fp_token(t)]
        return {
            "thread_id": tid,
            "sidecars": sidecars,
            "terms": terms,
            "strong_terms": strong_terms,
            "fact_values": fact_values,
        }

    def find_l2_tainted_sessions(
        self,
        thread_id: str,
        fingerprint: dict | None = None,
        exclude_ids: list[str] | None = None,
        candidate_session_ids: list[str] | None = None,
    ) -> list[str]:
        """Screen ONLY affected-L2 recipient candidates against discriminative A fingerprint (RV-014)."""
        self._refresh_readonly_conn()
        dead_tid = str(thread_id or "").strip()
        fp = fingerprint if isinstance(fingerprint, dict) else {}
        excluded = {dead_tid} | {str(x) for x in (exclude_ids or []) if isinstance(x, str)}
        # RV-014: strictly intersect with actual affected-L2 recipients when provided.
        candidate_set: set[str] | None = None
        if candidate_session_ids is not None:
            candidate_set = {str(x) for x in candidate_session_ids if isinstance(x, str) and x.strip()}
            if not candidate_set:
                return []
        sidecars = [str(s).lower() for s in (fp.get("sidecars") or []) if isinstance(s, str) and s]
        strong_terms = [str(t).lower() for t in (fp.get("strong_terms") or []) if isinstance(t, str) and len(t) >= 6]
        fact_values = [fv for fv in (fp.get("fact_values") or []) if isinstance(fv, dict) and fv.get("value")]
        if not core._has_table(self.conn, "stage1_outputs"):
            return []

        has_vf = core._has_table(self.conn, "verified_facts")
        tainted: list[str] = []
        rows = self.conn.execute("SELECT thread_id, raw_memory, rollout_summary FROM stage1_outputs").fetchall()
        for r in rows:
            cand = str(r["thread_id"])
            if cand in excluded or core.is_session_denied(self.conn, cand):
                continue
            if candidate_set is not None and cand not in candidate_set:
                continue
            blob = f"{r['raw_memory'] or ''}\n{r['rollout_summary'] or ''}"
            if has_vf:
                vrows = self.conn.execute(
                    "SELECT value_text, quote FROM verified_facts WHERE source_session_id=?",
                    (cand,),
                ).fetchall()
                if vrows:
                    blob += "\n" + "\n".join(f"{vr['value_text'] or ''} {vr['quote'] or ''}" for vr in vrows)
            low = blob.lower()
            hit = False
            if dead_tid and len(dead_tid) >= 4 and dead_tid.lower() in low:
                hit = True
            if not hit and any(sc in low for sc in sidecars):
                hit = True
            if not hit and any(st in low for st in strong_terms):
                hit = True
            if not hit and fact_values:
                for fv in fact_values:
                    v_str = str(fv.get("value") or "").strip().lower()
                    if not v_str:
                        continue
                    if fg_mod._contains_literal_value(low, v_str):
                        hit = True
                        break
            if hit:
                tainted.append(cand)
        return tainted

    def mark_taint_reextract(
        self,
        thread_id: str,
        pending: bool = True,
        *,
        exclude_seq_ranges: list | None = None,
    ) -> dict:
        """Atomically quarantine thread, reset cursor/job/old evidence+facts, and persist exclusions (RV-005/006)."""
        self._require_writable()
        tid = str(thread_id or "").strip()
        out_cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
        sidecar_errors: list[str] = []
        has_l2 = (self.get_l2_meta().get("pub_epoch", 0) > 0) or core.summary_has_content(self.cfg)
        pub_epoch_val = int(self.get_l2_meta().get("pub_epoch", 0) or 0)
        now_ms = int(time.time() * 1000)
        if pending:
            _rm, sidecar_errors = core._remove_thread_sidecars_checked(self.cfg, tid, conn=self.conn)
        with core.tx(self.conn):
            if "taint_reextract_pending" in out_cols:
                if pending:
                    self.conn.execute(
                        "UPDATE stage1_outputs SET taint_reextract_pending=1, raw_memory='', rollout_summary='', rollout_slug=NULL WHERE thread_id=?",
                        (tid,),
                    )
                else:
                    self.conn.execute(
                        "UPDATE stage1_outputs SET taint_reextract_pending=0 WHERE thread_id=?",
                        (tid,),
                    )
            if pending:
                # RV-005: reset cursor + Phase-1 job watermark + clean-rebuild state in one tx.
                if core._has_table(self.conn, "stage1_cursors"):
                    self.conn.execute("DELETE FROM stage1_cursors WHERE thread_id=?", (tid,))
                if core._has_table(self.conn, "jobs"):
                    self.conn.execute("DELETE FROM jobs WHERE kind=? AND job_key=?", (core.STAGE1, tid))
                self.conn.execute("DELETE FROM rv_meta WHERE key=?", (f"clean_rebuild_started:{tid}",))
                self.conn.execute("DELETE FROM rv_meta WHERE key=?", (f"clean_rebuild_verified_spans:{tid}",))
                if isinstance(exclude_seq_ranges, list) and exclude_seq_ranges:
                    merged_excl = _union_seq_ranges(_load_exclude_ranges(self.conn, tid), _normalize_seq_ranges(exclude_seq_ranges))
                    if merged_excl:
                        core.set_rv_meta(self.conn, f"taint_exclude_ranges:{tid}", json.dumps(merged_excl))
                # RV-006: immediately hide old evidence & facts during re-extraction.
                if core._has_table(self.conn, "evidence_spans"):
                    self.conn.execute(
                        "UPDATE evidence_spans SET state='quarantined' WHERE session_id=? AND state='active'",
                        (tid,),
                    )
                if core._has_table(self.conn, "verified_facts"):
                    self.conn.execute(
                        "UPDATE verified_facts SET status='quarantined' WHERE source_session_id=? AND status IN ('verified', 'conflicted')",
                        (tid,),
                    )
                # #3: durably invalidate recipient scope's published L2 until a clean Phase 2 publish completes.
                if has_l2:
                    cur_inval = core._get_l2_invalidation_ver(self.conn)
                    core.set_rv_meta(self.conn, "l2_invalidated_pending_publish", str(cur_inval + 1))
                    existing_tids = core._get_delete_tombstone_threads(self.conn)
                    merged_tids = sorted(set(existing_tids) | {tid})
                    core.set_rv_meta(
                        self.conn,
                        "phase2_needs_rebuild_after_delete",
                        json.dumps({"thread_ids": merged_tids, "ts_ms": now_ms}),
                    )
                    if pub_epoch_val > 0 and core._has_table(self.conn, "l2_source_lineage"):
                        self.conn.execute(
                            "INSERT INTO l2_source_lineage(thread_id, first_pub_epoch, removed_pub_epoch) "
                            "VALUES(?, 1, NULL) "
                            "ON CONFLICT(thread_id) DO UPDATE SET removed_pub_epoch=NULL",
                            (tid,),
                        )
                    core.enqueue_phase2(self.conn, int(time.time()))
                raw_epoch = core.get_rv_meta(self.conn, "source_epoch", "1")
                try:
                    next_epoch = int(raw_epoch) + 1
                except ValueError:
                    next_epoch = 2
                core.set_rv_meta(self.conn, "source_epoch", str(next_epoch))
        if pending:
            if has_l2:
                summary_path = self.cfg.root / "memory_summary.md"
                if summary_path.parent.is_dir():
                    core.atomic_write_text(summary_path, core.SUMMARY_SKELETON)
            core.baseline_mod.remove_diff_file(self.cfg.root)
            core.baseline_mod.reset_baseline(self.cfg.root)
        cat_info = core.rebuild_catalog_detailed(self.cfg, self.conn, self.scope_key)
        ok = (not sidecar_errors) and bool(cat_info["index_ok"])
        return {
            "ok": ok,
            "thread_id": tid,
            "pending": bool(pending),
            "sidecar_errors": sidecar_errors or None,
            "index_error": cat_info.get("index_error"),
        }

    def seal_taint_exclude_ranges(
        self,
        thread_id: str,
        seal_ranges: list | None = None,
        *,
        seal_open_at: int | None = None,
    ) -> dict:
        """Close persisted open [lo, null] exclusion ranges once confirmed removal boundary is known (#1)."""
        self._require_writable()
        tid = str(thread_id or "").strip()
        if not tid:
            return {"ok": False, "ranges": []}
        exclude_key = f"taint_exclude_ranges:{tid}"
        with core.tx(self.conn):
            existing = _load_exclude_ranges(self.conn, tid)
            sealed = _seal_seq_ranges(existing, seal_ranges, seal_open_at=seal_open_at)
            if sealed != existing:
                if sealed:
                    core.set_rv_meta(self.conn, exclude_key, json.dumps(sealed))
                else:
                    self.conn.execute("DELETE FROM rv_meta WHERE key=?", (exclude_key,))
        return {"ok": True, "thread_id": tid, "ranges": sealed, "changed": sealed != existing}

    def delete_session(
        self,
        thread_id: str,
        *,
        is_pre_v030: bool = False,
        legacy_home: str | None = None,
        backup_db: str | None = None,
        extra_texts: list[str] | None = None,
        extra_secrets: list[str] | None = None,
    ) -> dict:
        """Four-step atomic B11 purge + lineage tracking + optional v0.2.2 legacy root purge."""
        self._require_writable()
        tid = str(thread_id or "").strip()
        if not tid:
            raise core.ConfigError("delete_session requires non-empty thread_id")
        now_ms = int(time.time() * 1000)

        # Step 1: Extract fingerprint BEFORE deleting SQLite rows (D20).
        fingerprint = self.extract_delete_fingerprint(tid, extra_texts=extra_texts)
        lineage_before = self.query_affected_l2_epochs([tid])

        # Step 2: Remove sidecars strictly before deleting stage1_outputs row (RV-016).
        removed_sidecars, sidecar_errors = core._remove_thread_sidecars_checked(self.cfg, tid, conn=self.conn)

        # Step 3: Record rv_deny, purge DB tables, recompute conflict states (RV-027), bump source_epoch.
        with core.tx(self.conn):
            if core._has_table(self.conn, "rv_deny"):
                self.conn.execute(
                    "INSERT INTO rv_deny(kind, target_id, denied_at_ms, reason) "
                    "VALUES('session', ?, ?, 'user_delete') "
                    "ON CONFLICT(kind, target_id) DO UPDATE SET denied_at_ms=excluded.denied_at_ms, reason=excluded.reason",
                    (tid, now_ms),
                )
            for tbl, col in (
                ("stage1_outputs", "thread_id"),
                ("stage1_cursors", "thread_id"),
                ("stage1_output_gens", "thread_id"),
                ("thread_state", "thread_id"),
                ("evidence_spans", "session_id"),
            ):
                if core._has_table(self.conn, tbl):
                    self.conn.execute(f"DELETE FROM {tbl} WHERE {col}=?", (tid,))
            if core._has_table(self.conn, "jobs"):
                self.conn.execute("DELETE FROM jobs WHERE job_key=?", (tid,))
            self.conn.execute("DELETE FROM rv_meta WHERE key=?", (f"clean_rebuild_started:{tid}",))
            self.conn.execute("DELETE FROM rv_meta WHERE key=?", (f"clean_rebuild_verified_spans:{tid}",))
            self.conn.execute("DELETE FROM rv_meta WHERE key=?", (f"taint_exclude_ranges:{tid}",))
            if core._has_table(self.conn, "verified_facts"):
                self.conn.execute(
                    "UPDATE verified_facts SET status='revoked', updated_at_ms=? WHERE source_session_id=?",
                    (now_ms, tid),
                )
                fg_mod.recompute_conflict_states(self.conn, self.scope_key, now_ms=now_ms)
            raw_epoch = core.get_rv_meta(self.conn, "source_epoch", "1")
            try:
                next_epoch = int(raw_epoch) + 1
            except ValueError:
                next_epoch = 2
            core.set_rv_meta(self.conn, "source_epoch", str(next_epoch))
            remaining = int(self.conn.execute("SELECT COUNT(*) FROM stage1_outputs").fetchone()[0])

        # Pop from mempipe-state.json if present.
        if self.cfg.state_path.is_file():
            try:
                st = json.loads(self.cfg.state_path.read_text(encoding="utf-8"))
                if isinstance(st, dict) and tid in st:
                    st.pop(tid, None)
                    core.atomic_write_text(self.cfg.state_path, json.dumps(st, indent=2, ensure_ascii=False))
            except (OSError, json.JSONDecodeError):
                pass

        # Step 4: Reset summary to skeleton, remove stale Phase-2 diff, rebuild catalog+index, reset .git baseline (RV-007/016/023).
        core.scrub_summary_for_threads(self.cfg, [tid], remaining_active_count=remaining)
        cat_info = core.rebuild_catalog_detailed(self.cfg, self.conn, self.scope_key)
        core.baseline_mod.remove_diff_file(self.cfg.root)
        core.baseline_mod.reset_baseline(self.cfg.root)

        clean_epoch: int | None = None
        if remaining == 0:
            summary_path = self.cfg.root / "memory_summary.md"
            if summary_path.parent.is_dir():
                core.atomic_write_text(summary_path, core.SUMMARY_SKELETON)
            summary_bytes = summary_path.read_bytes() if summary_path.is_file() else core.SUMMARY_SKELETON.encode("utf-8")
            pub_digest = hashlib.sha256(summary_bytes).hexdigest()
            with core.tx(self.conn):
                if core._has_table(self.conn, "l2_publications"):
                    cur_pub = self.conn.execute(
                        "INSERT INTO l2_publications(pub_digest, created_at_ms) VALUES(?, ?)",
                        (pub_digest, now_ms),
                    )
                    clean_epoch = int(cur_pub.lastrowid or 1)
                    if core._has_table(self.conn, "l2_source_lineage"):
                        self.conn.execute(
                            "UPDATE l2_source_lineage SET removed_pub_epoch=? WHERE removed_pub_epoch IS NULL",
                            (clean_epoch,),
                        )
                self.conn.execute("DELETE FROM rv_meta WHERE key='phase2_needs_rebuild_after_delete'")
                self.conn.execute("DELETE FROM rv_meta WHERE key='l2_invalidated_pending_publish'")
                if core._has_table(self.conn, "consolidation_progress"):
                    self.conn.execute("UPDATE consolidation_progress SET max_thread_count=0 WHERE singleton=1")
                if core._has_table(self.conn, "jobs"):
                    self.conn.execute(
                        "DELETE FROM jobs WHERE kind=? AND job_key=?",
                        (core.PHASE2, core.PHASE2_KEY),
                    )
        else:
            existing_tids = core._get_delete_tombstone_threads(self.conn)
            merged_tids = sorted(set(existing_tids) | {tid})
            with core.tx(self.conn):
                core.set_rv_meta(
                    self.conn,
                    "phase2_needs_rebuild_after_delete",
                    json.dumps({"thread_ids": merged_tids, "ts_ms": now_ms}),
                )
            core.enqueue_phase2(self.conn, int(now_ms // 1000))

        legacy_purge = None
        if is_pre_v030 and legacy_home:
            forbidden = list(extra_secrets or []) + list(fingerprint.get("strong_terms") or [])
            legacy_purge = migrator_mod.purge_legacy_root(
                legacy_home,
                backup_db,
                [tid],
                forbidden_secrets=forbidden,
                version=self.cfg.version,
            )

        legacy_ok = (legacy_purge is None) or bool(legacy_purge.get("ok"))
        overall_ok = (not sidecar_errors) and bool(cat_info["index_ok"]) and legacy_ok

        return {
            "ok": overall_ok,
            "thread_id": tid,
            "removed_sidecars": removed_sidecars,
            "sidecar_errors": sidecar_errors or None,
            "index_error": cat_info.get("index_error"),
            "remaining_active": remaining,
            "fingerprint": fingerprint,
            "lineage": lineage_before,
            "clean_epoch": clean_epoch,
            "legacy_purge": legacy_purge,
        }

    # ---------------- 合并 ----------------

    def consolidate_detailed(self) -> dict:
        self._require_writable()
        res = core.phase2_result(self.cfg)
        if res.get("status") == "completed":
            res["l2_meta"] = self.get_l2_meta()
        return res

    def consolidate(self) -> int:
        return int(self.consolidate_detailed()["exit_code"])

    # ---------------- 读取 / 注入 ----------------

    def summary(self, budget_tokens: int = 2_500) -> str:
        self._refresh_readonly_conn()
        if core._get_l2_invalidation_ver(self.conn) > 0 or core._get_fact_rebuild_ver(self.conn) > 0:
            return ""
        return retrieval.summary_for_prompt(self.cfg.root, budget_tokens)

    def inject_block(self, budget_tokens: int = 2_500, header: str = "## Agent memory (long-term)") -> str:
        """宿主可直接拼进 system prompt 的文本块；无记忆时返回空串。"""
        text = self.summary(budget_tokens).strip()
        if not text:
            return ""
        return f"{header}\n\n{text}\n"

    def list(self, path: str | None = None, cursor: str | None = None, max_results: int | None = None,
             view: str = "active"):
        return retrieval.list_dir(self.cfg.root, path, cursor, max_results, view=view)

    def read(self, path: str, line_offset: int = 1, max_lines: int | None = None,
             max_tokens: int = retrieval.DEFAULT_READ_MAX_TOKENS):
        return retrieval.read_file(self.cfg.root, path, line_offset, max_lines, max_tokens)

    def search(self, queries, match_mode: str = "any", path: str | None = None,
               cursor: str | None = None, context_lines: int = 0, case_sensitive: bool = False,
               normalized: bool = False, max_results: int | None = None, view: str = "active"):
        return retrieval.search(self.cfg.root, queries, match_mode, path, cursor,
                                context_lines, case_sensitive, normalized, max_results, view=view)

    def search_ranked(
        self,
        query: str,
        *,
        include_archived: bool = False,
        kinds: list[str] | None = None,
        since_ms: int | None = None,
        until_ms: int | None = None,
        limit: int = 20,
    ) -> dict:
        self._refresh_readonly_conn()
        res = retrieval.search_ranked(
            self.cfg.catalog_path,
            self.cfg.index_path,
            str(query or ""),
            scope_key=self.scope_key,
            include_archived=bool(include_archived),
            kinds=kinds,
            since_ms=since_ms,
            until_ms=until_ms,
            limit=limit,
        )
        # Filter out any denied, disabled, or quarantined session IDs before returning (RV-006/031).
        denied = (
            {str(r["target_id"]) for r in self.conn.execute("SELECT target_id FROM rv_deny WHERE kind='session'").fetchall()}
            if core._has_table(self.conn, "rv_deny")
            else set()
        )
        disabled: set[str] = set()
        if core._has_table(self.conn, "thread_state"):
            disabled = {
                str(r["thread_id"])
                for r in self.conn.execute("SELECT thread_id FROM thread_state WHERE memory_mode <> 'enabled'").fetchall()
            }
        quarantined: set[str] = set()
        retention_map: dict[str, str] = {}
        if core._has_table(self.conn, "stage1_outputs"):
            out_cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
            sel_cols = ["thread_id"]
            if "taint_reextract_pending" in out_cols:
                sel_cols.append("taint_reextract_pending")
            if "retention_state" in out_cols:
                sel_cols.append("retention_state")
            for rr in self.conn.execute(f"SELECT {', '.join(sel_cols)} FROM stage1_outputs").fetchall():
                sid_r = str(rr["thread_id"])
                if "taint_reextract_pending" in out_cols and int(rr["taint_reextract_pending"] or 0) != 0:
                    quarantined.add(sid_r)
                if "retention_state" in out_cols:
                    retention_map[sid_r] = str(rr["retention_state"] or "active")
        ineligible = denied | disabled | quarantined
        if ineligible and isinstance(res.get("matches"), list):
            res["matches"] = [m for m in res["matches"] if str(m.get("source_id") or "") not in ineligible]

        # RV-031: enrich matching verified/conflicted facts using the SAME kind/time/archive/eligibility/query filters.
        facts: list[dict] = []
        clean_kinds = [str(k) for k in (kinds or []) if k in ("rollout", "evidence", "fact")] or None
        allow_facts = clean_kinds is None or ("fact" in clean_kinds)
        qinfo = search_index_mod._tokenize_query_terms(str(query or ""))
        q_raw_terms = [t.lower() for t in (qinfo.get("raw_terms") or []) if t]
        if allow_facts and q_raw_terms and core._has_table(self.conn, "verified_facts"):
            where_parts = ["status IN ('verified', 'conflicted')"]
            params: list[object] = []
            if self.scope_key:
                where_parts.append("scope_key = ?")
                params.append(self.scope_key)
            if since_ms is not None:
                where_parts.append("source_ts_ms >= ?")
                params.append(int(since_ms))
            if until_ms is not None:
                where_parts.append("source_ts_ms <= ?")
                params.append(int(until_ms))
            rows = self.conn.execute(
                "SELECT fact_id, scope_key, subject_display, attribute_norm, value_text, status, "
                "       authority, source_session_id, source_seq, source_ts_ms, quote "
                f"FROM verified_facts WHERE {' AND '.join(where_parts)} "
                "ORDER BY updated_at_ms DESC",
                params,
            ).fetchall()
            for r in rows:
                src_sid = str(r["source_session_id"])
                if src_sid in ineligible:
                    continue
                if not include_archived and retention_map.get(src_sid) == "archived":
                    continue
                hay = f"{r['subject_display']} {r['attribute_norm']} {r['value_text']} {r['quote']}".lower()
                if any(t in hay for t in q_raw_terms):
                    facts.append({
                        "fact_id": int(r["fact_id"]),
                        "subject": str(r["subject_display"]),
                        "attribute": str(r["attribute_norm"]),
                        "value": str(r["value_text"]),
                        "status": str(r["status"]),
                        "authority": str(r["authority"]),
                        "source_session_id": src_sid,
                        "source_seq": r["source_seq"],
                        "source_ts_ms": int(r["source_ts_ms"] or 0),
                        "quote": str(r["quote"]),
                    })
                    if len(facts) >= 20:
                        break
        res["facts"] = facts
        return res

    def read_evidence(
        self,
        *,
        doc_id: int | None = None,
        evidence_ref: str | None = None,
        max_tokens: int = retrieval.DEFAULT_READ_MAX_TOKENS,
    ) -> dict:
        self._refresh_readonly_conn()
        return retrieval.read_evidence(
            self.cfg.home,
            self.conn,
            doc_id=doc_id,
            evidence_ref=evidence_ref,
            scope_key=self.scope_key,
            max_tokens=max_tokens,
        )

    def rebuild_index(self) -> dict:
        self._require_writable()
        info = core.rebuild_catalog_detailed(self.cfg, self.conn, self.scope_key)
        return {
            "ok": bool(info["index_ok"]),
            "catalog_docs": int(info["doc_count"]),
            "catalog_gen": info["catalog_gen"],
            "index": info["index_stats"],
            "index_error": info["index_error"],
        }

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
