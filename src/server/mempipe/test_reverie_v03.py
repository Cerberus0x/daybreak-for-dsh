#!/usr/bin/env python3
"""Stage C (v0.3.0) verification tests: adapter, archive, usage ack, D19 lineage, D20 taint, B11 purge, B13 rollback."""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import adapter  # type: ignore
import baseline  # type: ignore
import engine  # type: ignore
import mempipe  # type: ignore
import migrator  # type: ignore
import retrieval  # type: ignore


def _make_user_ev(seq: int, text: str, ts: str = "2026-12-01T00:00:00Z") -> dict:
    return {
        "type": "user/message",
        "seq": seq,
        "time": ts,
        "data": {
            "content": [{"type": "text", "text": text}],
            "source": {"kind": "user"},
        },
    }


def _make_assistant_ev(seq: int, text: str, tool_calls: list[dict] | None = None) -> dict:
    content: list[dict] = []
    if text:
        content.append({"type": "text", "text": text})
    for tc in (tool_calls or []):
        content.append(tc)
    return {
        "type": "assistant/message",
        "seq": seq,
        "time": "2026-12-01T00:00:01Z",
        "data": {"message": {"role": "assistant", "content": content}},
    }


def _make_tool_result_ev(seq: int, call_id: str, text: str, *, use_source_call_id: bool = False) -> dict:
    msg: dict = {
        "role": "tool",
        "content": [{"type": "text", "text": text}],
    }
    if use_source_call_id:
        msg["source"] = {"kind": "tool", "callId": call_id}
    else:
        msg["toolCallId"] = call_id
    return {
        "type": "tool/result",
        "seq": seq,
        "time": "2026-12-01T00:00:02Z",
        "data": {"message": msg},
    }


class ReverieV03KernelTests(unittest.TestCase):
    def test_adapter_strips_noise_memory_tools_and_taint_windows(self) -> None:
        events = [
            {"type": "working-directory/change", "seq": 0, "data": {"cwd": "/old/deprecated"}},
            {"type": "workspace-root/change", "seq": 1, "data": {"cwd": "/new/authoritative"}},
            {
                "type": "user/message",
                "seq": 2,
                "time": "2026-12-01T00:00:00Z",
                "data": {"content": "<available_skills>noise skill list</available_skills>", "source": {"kind": "user"}},
            },
            _make_user_ev(3, "Keep real human note before taint"),
            _make_assistant_ev(
                4,
                "Checking memory now",
                tool_calls=[{"type": "tool-call", "id": "call-mem-1", "name": "memory_read", "arguments": {"path": "a.md"}}],
            ),
            _make_tool_result_ev(5, "call-mem-1", "SECRET_A_LEAK_9918"),
            _make_assistant_ev(6, "Memory says SECRET_A_LEAK_9918"),
            _make_assistant_ev(
                7,
                "Echo via shell",
                tool_calls=[{"type": "tool-call", "id": "call-sh-1", "name": "bash", "arguments": {"cmd": "echo hi"}}],
            ),
            _make_tool_result_ev(8, "call-sh-1", "SHELL_ECHO_SECRET_A_9918", use_source_call_id=True),
            _make_user_ev(9, "Human note inside taint window survives"),
            _make_user_ev(10, "Final clean human note"),
        ]
        payload = adapter.from_dsh_v4_events(
            events,
            thread_id="ses-b",
            exclude_seq_ranges=[[4, 9]],
        )
        # D6: exact top-level 6 keys preserved
        self.assertEqual(
            set(payload.keys()),
            {"thread_id", "cwd", "updated_at", "updated_at_ms", "last_event_seq", "items"},
        )
        self.assertEqual(payload["cwd"], "/new/authoritative")
        self.assertEqual(payload["last_event_seq"], 10)
        rendered = json.dumps(payload["items"], ensure_ascii=False)
        self.assertNotIn("noise skill list", rendered)
        self.assertNotIn("SECRET_A_LEAK_9918", rendered)
        self.assertNotIn("SHELL_ECHO_SECRET_A_9918", rendered)
        self.assertNotIn("memory_read", rendered)
        self.assertIn("Keep real human note before taint", rendered)
        self.assertIn("Human note inside taint window survives", rendered)
        self.assertIn("Final clean human note", rendered)
        seqs = [it.get("seq") for it in payload["items"] if it.get("type") == "message"]
        self.assertEqual(seqs, [3, 9, 10])

    def test_archive_outside_memories_v2_and_retrieval_allowlist(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "scope_a"
            cfg = mempipe.Config(home=home, read_only=False)
            conn = mempipe.db(cfg)
            try:
                now = int(time.time())
                old_ts = now - 60 * 86400
                with mempipe.tx(conn):
                    conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, usage_count, last_usage, retention_state, scope_key) "
                        "VALUES(?,?,?,?,?,?,?,?,?,?)",
                        ("cold-t1", old_ts, "", "Cold archived decision alpha", "cold-alpha", old_ts, 0, None, "active", "ws_0123456789abcdef"),
                    )
                    conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, usage_count, last_usage, retention_state, scope_key) "
                        "VALUES(?,?,?,?,?,?,?,?,?,?)",
                        ("revived-t2", old_ts, "", "Old thread revived by recent usage", "revived-beta", old_ts, 3, now - 3600, "active", "ws_0123456789abcdef"),
                    )
                baseline.ensure_baseline(cfg.root)
                active_rows = mempipe.select_phase2_inputs(conn, cfg)
                active_ids = [r["thread_id"] for r in active_rows]
                # L911 fix: revived-t2 MUST be selected despite old source_updated_at
                self.assertIn("revived-t2", active_ids)
                self.assertNotIn("cold-t1", active_ids)

                mempipe.sync_workspace(cfg, active_rows, conn=conn)
                arch_files = list(cfg.archive_dir.glob("*.md"))
                self.assertEqual(len(arch_files), 1)
                self.assertEqual(cfg.archive_dir.parent, cfg.home)
                # Ensure baseline._scan() / diff_since_baseline ignores rollout_archive/
                diff = baseline.diff_since_baseline(cfg.root)
                self.assertFalse(any("cold-alpha" in str(c) for c in diff.changes))

                arch_name = f"rollout_archive/{arch_files[0].name}"
                self.assertEqual(len(retrieval.list_dir(cfg.root, view="archived").entries), 1)
                self.assertIn("Cold archived decision alpha", retrieval.read_file(cfg.root, arch_name).content)
                self.assertEqual(len(retrieval.search(cfg.root, ["alpha"], view="all").matches), 1)
                with self.assertRaises(retrieval.RetrievalError):
                    retrieval.read_file(cfg.root, "rollout_archive/../memories_v2_1.sqlite")
                with self.assertRaises(retrieval.RetrievalError):
                    retrieval.read_file(cfg.root, "rollout_archive/.hidden.md")
            finally:
                conn.close()

    def test_flush_usage_idempotent_and_readonly_refresh_d26(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "scope_u"
            ro = engine.MemoryEngine(home=home, read_only=True, scope_key="ws_aaaaaaaaaaaaaaaa")
            self.assertTrue(ro._conn_is_memory)
            wr = engine.MemoryEngine(
                home=home,
                base_url="http://127.0.0.1:1/v1",
                api_key="k",
                extract_model="m",
                consolidation_model="m",
                scope_key="ws_aaaaaaaaaaaaaaaa",
            )
            try:
                now = int(time.time())
                with mempipe.tx(wr.conn):
                    wr.conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) "
                        "VALUES(?,?,?,?,?,?)",
                        ("tid-u1", now - 1000, "", "Usage test summary", "usage-1", now - 1000),
                    )
                    cur = wr.conn.execute(
                        "INSERT INTO l2_publications(pub_digest, created_at_ms) VALUES(?, ?)",
                        ("abc", now * 1000),
                    )
                    ep = int(cur.lastrowid)
                    wr.conn.execute(
                        "INSERT INTO l2_source_lineage(thread_id, first_pub_epoch, removed_pub_epoch) VALUES(?, ?, NULL)",
                        ("tid-u1", ep),
                    )
                res1 = wr.flush_usage([{"ack_id": "ack-1", "thread_id": "tid-u1", "ts_sec": now}])
                res2 = wr.flush_usage([{"ack_id": "ack-1", "thread_id": "tid-u1", "ts_sec": now + 10}])
                self.assertEqual(res1["committed_ack_ids"], ["ack-1"])
                self.assertEqual(res2["committed_ack_ids"], ["ack-1"])
                row = wr.conn.execute("SELECT usage_count, last_usage FROM stage1_outputs WHERE thread_id='tid-u1'").fetchone()
                self.assertEqual(int(row["usage_count"]), 1)
                self.assertEqual(int(row["last_usage"]), now)

                # D26: readOnly engine created before DB existed MUST refresh cleanly
                self.assertEqual(ro.get_l2_meta()["pub_epoch"], ep)
                self.assertFalse(ro._conn_is_memory)
                self.assertEqual(len(ro.query_affected_l2_epochs(["tid-u1"])), 1)
                with self.assertRaises(mempipe.ConfigError):
                    ro.flush_usage([{"ack_id": "ack-bad", "thread_id": "tid-u1", "ts_sec": now}])
            finally:
                ro.close()
                wr.close()

    def test_d20_tier2_fingerprint_and_b11_delete_clears_git_and_bypasses_no_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "scope_del"
            eng = engine.MemoryEngine(
                home=home,
                base_url="http://127.0.0.1:1/v1",
                api_key="k",
                extract_model="m",
                consolidation_model="m",
                scope_key="ws_bbbbbbbbbbbbbbbb",
            )
            try:
                now = int(time.time())
                with mempipe.tx(eng.conn):
                    for tid, summary, slug in (
                        ("sess-A", "Secret project token FALCON_KEY_8842 must be purged", "falcon-a"),
                        ("sess-B", "Follow-up confirmed FALCON_KEY_8842 for staging", "falcon-b"),
                        ("sess-C", "Completely unrelated baking recipe notes", "baking-c"),
                    ):
                        eng.conn.execute(
                            "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) "
                            "VALUES(?,?,?,?,?,?)",
                            (tid, now, "", summary, slug, now),
                        )
                mempipe.sync_workspace(eng.cfg, mempipe.select_phase2_inputs(eng.conn, eng.cfg), conn=eng.conn)
                mempipe.atomic_write_text(
                    eng.cfg.root / "memory_summary.md",
                    mempipe.SUMMARY_SKELETON + "- Ref `sess-A`: FALCON_KEY_8842\n- Ref `sess-C`: baking recipe\n",
                )
                baseline.reset_baseline(eng.cfg.root)

                del_res = eng.delete_session("sess-A")
                self.assertTrue(del_res["ok"])
                self.assertEqual(del_res["remaining_active"], 2)
                tainted = eng.find_l2_tainted_sessions("sess-A", del_res["fingerprint"])
                self.assertEqual(tainted, ["sess-B"])
                self.assertNotIn("sess-C", tainted)
                # .git must contain zero residual bytes of deleted sess-A
                self.assertIsNone(migrator._verify_git_clean(eng.cfg.root, [b"sess-A"]))
                # After isolating Tier-2 tainted sess-B, FALCON_KEY_8842 is also 0B in .git
                eng.mark_taint_reextract("sess-B", True)
                self.assertIsNone(migrator._verify_git_clean(eng.cfg.root, [b"FALCON_KEY_8842", b"sess-A"]))
                # Summary scrubbed
                summary_text = (eng.cfg.root / "memory_summary.md").read_text("utf-8")
                self.assertNotIn("FALCON_KEY_8842", summary_text)
                # Tombstone forces phase2 to bypass no_changes short-circuit
                called = {"count": 0}

                def fake_agent(cfg, stage_root, developer, goal, model):
                    called["count"] += 1
                    self.assertIn("sess-A", goal)
                    self.assertNotIn("FALCON_KEY_8842", goal)
                    out = mempipe.SUMMARY_SKELETON + "- baking recipe notes\n"
                    (stage_root / "memory_summary.md").write_text(out, encoding="utf-8")
                    return mock.Mock(actions=["write"])

                with mock.patch.object(mempipe.agent_mod, "run_agent", side_effect=fake_agent):
                    p2 = eng.consolidate_detailed()
                self.assertEqual(p2["status"], "completed")
                self.assertEqual(called["count"], 1)
                self.assertEqual(mempipe.get_rv_meta(eng.conn, "phase2_needs_rebuild_after_delete", ""), "")
            finally:
                eng.close()

    def test_b13_migrate_claim_and_empty_tree_legacy_purge(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            legacy_home = Path(tmp) / "legacy"
            next_root = legacy_home / "next"
            ws_dir = Path(tmp) / "proj-alpha"
            ws_dir.mkdir(parents=True)
            ws_key = migrator.scope_key_for_workspace(str(ws_dir))

            leg_cfg = mempipe.Config(
                home=legacy_home,
                base_url="http://127.0.0.1:1/v1",
                api_key="k",
                extract_model="m",
                consolidation_model="m",
            )
            conn = mempipe.db(leg_cfg)
            try:
                now = int(time.time())
                with mempipe.tx(conn):
                    conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, sync_cwd) "
                        "VALUES(?,?,?,?,?,?,?)",
                        ("s1-dead", now - 10, "", "LEGACY_SECRET_S1_7741", "s1-dead", now - 10, str(ws_dir)),
                    )
                    conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, sync_cwd) "
                        "VALUES(?,?,?,?,?,?,?)",
                        ("s2-keep", now, "", "KEEP_S2_SURVIVOR", "s2-keep", now, ""),
                    )
                baseline.ensure_baseline(leg_cfg.root)
                mempipe.sync_workspace(leg_cfg, mempipe.select_phase2_inputs(conn, leg_cfg), conn=conn)
                mempipe.atomic_write_text(
                    leg_cfg.root / "memory_summary.md",
                    mempipe.SUMMARY_SKELETON + "- LEGACY_SECRET_S1_7741\n- KEEP_S2_SURVIVOR\n",
                )
                baseline.reset_baseline(leg_cfg.root)
            finally:
                conn.close()

            mig = migrator.migrate_v022_to_next(
                legacy_home,
                next_root,
                workspace_mappings={str(ws_dir): ws_key},
            )
            self.assertEqual(mig["migrated"], 2)
            self.assertEqual(mig["unassigned"], 1)
            self.assertTrue(mig["backup_created"])
            self.assertEqual(len(migrator.list_legacy_unassigned(next_root)), 1)

            claimed = migrator.claim_legacy_threads(next_root, ["s2-keep"], ws_key)
            self.assertEqual(claimed["moved"], 1)
            self.assertEqual(len(migrator.list_legacy_unassigned(next_root)), 0)

            backup_db = next_root / "backups" / "pre-v030" / "memories_v2_1.sqlite"
            purge = migrator.purge_legacy_root(
                legacy_home,
                backup_db,
                ["s1-dead"],
                forbidden_secrets=["LEGACY_SECRET_S1_7741"],
            )
            self.assertTrue(purge["ok"], msg=str(purge))
            self.assertEqual(purge["surviving"], 1)
            # Empty-tree .git reset causes v0.2.2 Phase 2 to rebuild surviving S2 with 0 bytes of S1!
            seen = {"secret": False, "calls": 0}

            def fake_v022_phase2(cfg, stage_root, developer, goal, model):
                seen["calls"] += 1
                if "LEGACY_SECRET_S1_7741" in goal:
                    seen["secret"] = True
                (stage_root / "memory_summary.md").write_text(
                    mempipe.SUMMARY_SKELETON + "- KEEP_S2_SURVIVOR\n", encoding="utf-8"
                )
                return mock.Mock(actions=["write"])

            with mock.patch.object(mempipe.agent_mod, "run_agent", side_effect=fake_v022_phase2):
                p2 = mempipe.phase2_result(leg_cfg)
            self.assertEqual(p2["status"], "completed")
            self.assertEqual(seen["calls"], 1)
            self.assertFalse(seen["secret"])
            self.assertIn("KEEP_S2_SURVIVOR", (leg_cfg.root / "memory_summary.md").read_text("utf-8"))
            self.assertNotIn("LEGACY_SECRET_S1_7741", (leg_cfg.root / "memory_summary.md").read_text("utf-8"))

    def test_rv005_rv006_rv007_clean_rebuild_quarantine_and_unannotated_summary_reset(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            eng = engine.MemoryEngine(
                home=Path(tmp) / "scope_rv",
                base_url="http://127.0.0.1:1/v1",
                api_key="k",
                extract_model="m",
                consolidation_model="m",
                scope_key="ws_1234123412341234",
            )
            try:
                now = int(time.time())
                now_ms = now * 1000
                payload_b = {
                    "thread_id": "ses-B",
                    "cwd": "/tmp/p",
                    "updated_at": now,
                    "updated_at_ms": now_ms,
                    "last_event_seq": 2,
                    "items": [
                        {"type": "message", "role": "user", "seq": 1, "ts_ms": now_ms, "content": [{"type": "input_text", "text": "Use port 7070 for svc-b"}]},
                        {"type": "message", "role": "assistant", "seq": 2, "ts_ms": now_ms + 1, "content": [{"type": "output_text", "text": "OLD_ECHO_991"}]},
                    ],
                }
                first_resp = json.dumps({
                    "rollout_summary": "svc-b OLD_ECHO_991",
                    "rollout_slug": "svc-b",
                    "fact_claims": [{"subject": "svc-b", "attribute": "port", "value": "7070", "quote": "Use port 7070 for svc-b", "source_seq": 1, "authority": "user_explicit", "operation": "assert", "confirmed_by_seq": None}],
                })
                with mock.patch.object(mempipe, "call_model", return_value=first_resp):
                    r1 = eng.record(payload_b)
                self.assertEqual(r1["outcome"], "Claimed")

                # RV-006: mark B quarantined -> rollout, evidence, fact search, facts[], read_evidence ALL return empty/error.
                eng.mark_taint_reextract("ses-B", True, exclude_seq_ranges=[[2, 2]])
                sr = eng.search_ranked("svc-b 7070 OLD_ECHO_991")
                self.assertEqual(sr["matches"], [])
                self.assertEqual(sr["facts"], [])
                with self.assertRaises(retrieval.RetrievalError):
                    eng.read_evidence(evidence_ref="ses-B:1")

                # RV-005: resubmitting SAME watermark MUST NOT return SkippedUpToDate; partial window keeps pending=1.
                clean_resp = json.dumps({"rollout_summary": "Clean svc-b rebuilt", "rollout_slug": "svc-b-clean", "fact_claims": []})
                with mock.patch.object(mempipe, "call_model", return_value=clean_resp):
                    with mock.patch.object(mempipe, "build_rollout_window_with_items", return_value=("chunk1", 1, 0, True, payload_b["items"][:1])):
                        r_part = eng.record(payload_b)
                    self.assertEqual(r_part["outcome"], "Claimed")
                    pend_mid = eng.conn.execute("SELECT taint_reextract_pending FROM stage1_outputs WHERE thread_id='ses-B'").fetchone()[0]
                    self.assertEqual(int(pend_mid), 1)
                    # Final window clears quarantine and excludes OLD_ECHO_991!
                    r_final = eng.record(payload_b)
                self.assertEqual(r_final["outcome"], "Claimed")
                pend_end = eng.conn.execute("SELECT taint_reextract_pending, rollout_summary FROM stage1_outputs WHERE thread_id='ses-B'").fetchone()
                self.assertEqual(int(pend_end[0]), 0)
                self.assertNotIn("OLD_ECHO_991", str(pend_end[1]))

                # RV-007: unannotated prose derived from deleted A must be wiped from summary & baseline.
                with mempipe.tx(eng.conn):
                    eng.conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) "
                        "VALUES('ses-A', ?, '', 'Unannotated claim ZEBRA_A_ONLY', 'a', ?)",
                        (now, now),
                    )
                mempipe.atomic_write_text(
                    eng.cfg.root / "memory_summary.md",
                    mempipe.SUMMARY_SKELETON + "- Ordinary unannotated prose mentioning ZEBRA_A_ONLY\n",
                )
                baseline.reset_baseline(eng.cfg.root)
                eng.delete_session("ses-A")
                self.assertNotIn("ZEBRA_A_ONLY", (eng.cfg.root / "memory_summary.md").read_text("utf-8"))
                self.assertIsNone(migrator._verify_git_clean(eng.cfg.root, [b"ZEBRA_A_ONLY"]))
            finally:
                eng.close()

    def test_rv009_rv016_rv019_rv020_legacy_jobs_diff_claims_and_samesecond_migration(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            legacy_home = Path(tmp) / "legacy"
            next_root = legacy_home / "next"
            ws_dir = Path(tmp) / "ws-z"
            ws_dir.mkdir(parents=True)
            ws_key = migrator.scope_key_for_workspace(str(ws_dir))

            leg_cfg = mempipe.Config(
                home=legacy_home,
                base_url="http://127.0.0.1:1/v1",
                api_key="k",
                extract_model="m",
                consolidation_model="m",
            )
            conn = mempipe.db(leg_cfg)
            try:
                # RV-009: create legacy row via real Phase-1 extraction so jobs has memory_stage1 row.
                resp = json.dumps({"rollout_summary": "Legacy thread summary", "rollout_slug": "leg-1", "fact_claims": []})
                with mock.patch.object(mempipe, "call_model", return_value=resp):
                    mempipe._extract_ex(
                        leg_cfg, conn, "example-thread-1111",
                        [{"type": "message", "role": "user", "seq": 1, "ts_ms": 100900, "content": [{"type": "input_text", "text": "hello world"}]}],
                        str(ws_dir), 100, "<leg>", watermark_ms=100900, event_seq=5,
                    )
                # Insert unassigned row with empty cwd and stale phase2 diff file (RV-016).
                with mempipe.tx(conn):
                    conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, sync_cwd) "
                        "VALUES('unassigned-1', 100, '', 'Unassigned summary', 'un-1', 100, '')"
                    )
                baseline.ensure_baseline(leg_cfg.root)
                (leg_cfg.root / baseline.DIFF_FILENAME).write_text("stale diff example-thread-1111", encoding="utf-8")
            finally:
                conn.close()

            # RV-009 + RV-016: purge removes memory_stage1 job row AND stale diff; raw SQLite bytes clean.
            purge = migrator.purge_legacy_root(legacy_home, None, ["example-thread-1111"])
            self.assertTrue(purge["ok"], msg=str(purge))
            self.assertFalse((leg_cfg.root / baseline.DIFF_FILENAME).exists())
            self.assertNotIn(b"example-thread-1111", leg_cfg.db_path.read_bytes())

            # RV-019: manual claim persists via claimed_map so re-migration never recreates _legacy_unassigned.
            migrator.migrate_v022_to_next(legacy_home, next_root, workspace_mappings={str(ws_dir): ws_key})
            migrator.claim_legacy_threads(next_root, ["unassigned-1"], ws_key)
            migrator.migrate_v022_to_next(
                legacy_home, next_root,
                workspace_mappings={str(ws_dir): ws_key},
                claimed_map={"unassigned-1": ws_key},
            )
            self.assertEqual(len(migrator.list_legacy_unassigned(next_root)), 0)

            # RV-020: same-second post-rollback update (100100ms rollback vs 100900ms legacy update) updates output & cursor.
            leg_conn2 = mempipe.db(leg_cfg)
            try:
                with mempipe.tx(leg_conn2):
                    leg_conn2.execute("UPDATE stage1_outputs SET rollout_summary='UPDATED_100900' WHERE thread_id='unassigned-1'")
                    leg_conn2.execute(
                        "INSERT OR REPLACE INTO stage1_cursors(thread_id, input_sec, input_ms, input_seq, last_success_sec, last_success_ms, last_success_seq, processed_item_count, processed_item_offset, has_more, cursor_schema_v) "
                        "VALUES('unassigned-1', 100, 100900, 9, 100, 100900, 9, 2, 0, 0, 2)"
                    )
            finally:
                leg_conn2.close()
            migrator.migrate_v022_to_next(
                legacy_home, next_root,
                workspace_mappings={str(ws_dir): ws_key},
                claimed_map={"unassigned-1": ws_key},
                last_rollback_at_ms=100100,
            )
            sc_conn = sqlite3.connect(next_root / "scopes" / ws_key / "memories_v2_1.sqlite")
            row_u = sc_conn.execute("SELECT rollout_summary FROM stage1_outputs WHERE thread_id='unassigned-1'").fetchone()
            cur_u = sc_conn.execute("SELECT last_success_ms, last_success_seq FROM stage1_cursors WHERE thread_id='unassigned-1'").fetchone()
            sc_conn.close()
            self.assertEqual(row_u[0], "UPDATED_100900")
            self.assertEqual((cur_u[0], cur_u[1]), (100900, 9))

    def test_auto_reconcile_legacy_unassigned_and_reset_phase2(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws_dir = root / "proj-reconcile"
            ws_dir.mkdir()
            ws_key = migrator.scope_key_for_workspace(str(ws_dir))
            legacy_home = root / "legacy"
            next_root = root / "next"
            leg_cfg = mempipe.Config(home=legacy_home, version="v2")
            leg_conn = mempipe.db(leg_cfg)
            try:
                tok = mempipe.claim_stage1(leg_conn, "leg-rec-1", 100)[1]
                mempipe.mark_stage1_succeeded(leg_conn, "leg-rec-1", tok, 100, "", "legacy note", "leg-rec")
                with mempipe.tx(leg_conn):
                    leg_conn.execute("UPDATE stage1_outputs SET sync_cwd=? WHERE thread_id='leg-rec-1'", (str(ws_dir),))
            finally:
                leg_conn.close()

            # Simulate premature run with empty workspace_mappings -> lands in _legacy_unassigned.
            first = migrator.migrate_v022_to_next(legacy_home, next_root, workspace_mappings={})
            self.assertEqual(first["unassigned"], 1)
            self.assertEqual(len(migrator.list_legacy_unassigned(next_root)), 1)

            # Seed a recent completed Phase 2 job in destination workspace (inside cooldown window).
            dst_cfg = mempipe.Config(home=next_root / "scopes" / ws_key, version="v2")
            dst_conn = mempipe.db(dst_cfg)
            now = int(time.time())
            try:
                with mempipe.tx(dst_conn):
                    dst_conn.execute(
                        "INSERT OR REPLACE INTO jobs(kind,job_key,status,started_at,finished_at,retry_remaining,input_watermark,last_success_watermark) "
                        "VALUES(?,?,'done',?,?,3,?,?)",
                        (mempipe.PHASE2, mempipe.PHASE2_KEY, now, now, now, now),
                    )
            finally:
                dst_conn.close()

            # Re-run with real workspace_mappings -> moves out of _legacy_unassigned and resets Phase 2 cooldown.
            second = migrator.migrate_v022_to_next(
                legacy_home, next_root, workspace_mappings={str(ws_dir): ws_key}
            )
            self.assertEqual(second["unassigned"], 0)
            self.assertEqual(len(migrator.list_legacy_unassigned(next_root)), 0)
            self.assertIn(ws_key, second["scopes"])

            dst_conn = mempipe.db(dst_cfg)
            try:
                row = dst_conn.execute("SELECT thread_id FROM stage1_outputs WHERE thread_id='leg-rec-1'").fetchone()
                self.assertIsNotNone(row)
                tok, _wm, reason = mempipe.claim_phase2_ex(dst_conn)
                self.assertIsNotNone(tok, msg=f"expected immediate claim, got reason={reason}")
                self.assertEqual(reason, "claimed")
            finally:
                dst_conn.close()

    def test_rv014_rv029_rv033_rv035_tier2_usage_retry_cwd_and_retention_rebuild(self) -> None:
        # RV-033: workspace-root/change overrides explicit header.cwd and ignores working-directory/change
        ev_res = adapter.from_dsh_v4_events(
            [
                {"type": "workspace-root/change", "seq": 0, "data": {"cwd": "/authoritative/B"}},
                {"type": "working-directory/change", "seq": 1, "data": {"cwd": "/deprecated/C"}},
                _make_user_ev(2, "hi"),
            ],
            header={"id": "s-cwd", "cwd": "/stale/A"},
            cwd="/stale/A",
        )
        self.assertEqual(ev_res["cwd"], "/authoritative/B")

        with tempfile.TemporaryDirectory() as tmp:
            eng = engine.MemoryEngine(
                home=Path(tmp) / "scope_misc",
                base_url="http://127.0.0.1:1/v1",
                api_key="k",
                extract_model="m",
                consolidation_model="m",
                scope_key="ws_5555666677778888",
            )
            try:
                now = int(time.time())
                # RV-029: early flush_usage BEFORE stage1_outputs exists MUST NOT commit ack_id!
                early = eng.flush_usage([{"ack_id": "early-1", "thread_id": "tid-late", "ts_sec": now}])
                self.assertEqual(early["committed_ack_ids"], [])
                with mempipe.tx(eng.conn):
                    eng.conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) "
                        "VALUES('tid-late', ?, '', 'Late summary with release notes', 'late', ?)",
                        (now, now),
                    )
                retry1 = eng.flush_usage([{"ack_id": "early-1", "thread_id": "tid-late", "ts_sec": now}])
                retry2 = eng.flush_usage([{"ack_id": "early-1", "thread_id": "tid-late", "ts_sec": now + 5}])
                self.assertEqual(retry1["committed_ack_ids"], ["early-1"])
                self.assertEqual(retry2["committed_ack_ids"], ["early-1"])
                cnt = eng.conn.execute("SELECT usage_count FROM stage1_outputs WHERE thread_id='tid-late'").fetchone()[0]
                self.assertEqual(int(cnt), 1)

                # RV-014: Tier 2 intersects candidates, avoids common-word FP, and catches short fact value 8080.
                with mempipe.tx(eng.conn):
                    eng.conn.execute(
                        "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) "
                        "VALUES('A', ?, '', 'release checklist staging deploy', 'a', ?),"
                        "      ('B', ?, '', 'port configured to 8080 now', 'b', ?),"
                        "      ('C', ?, '', 'release checklist staging deploy unrelated', 'c', ?)",
                        (now, now, now, now, now, now),
                    )
                    eng.conn.execute(
                        "INSERT INTO verified_facts(scope_key, subject_norm, subject_display, attribute_norm, value_text, value_norm, status, authority, source_session_id, source_seq, source_ts_ms, quote, created_at_ms, updated_at_ms) "
                        "VALUES('ws_5555666677778888', 'api', 'api', 'port', '8080', '8080', 'verified', 'user_explicit', 'A', 1, ?, 'port 8080', ?, ?)",
                        (now * 1000, now * 1000, now * 1000),
                    )
                fp = eng.extract_delete_fingerprint("A")
                tainted = eng.find_l2_tainted_sessions("A", fp, candidate_session_ids=["B", "C"])
                self.assertEqual(tainted, ["B"])

                # RV-035: aging row past cutoff and running Phase 2 short-circuit updates catalog to archived!
                mempipe.sync_workspace(eng.cfg, mempipe.select_phase2_inputs(eng.conn, eng.cfg), conn=eng.conn)
                mempipe.rebuild_catalog(eng.cfg, eng.conn, "ws_5555666677778888")
                old_ts = now - 90 * 86400
                with mempipe.tx(eng.conn):
                    eng.conn.execute("UPDATE stage1_outputs SET source_updated_at=?, last_usage=NULL WHERE thread_id='C'", (old_ts,))
                eng.consolidate_detailed()
                r_act = eng.search_ranked("unrelated", include_archived=False)
                r_arch = eng.search_ranked("unrelated", include_archived=True)
                self.assertFalse(any(m["source_id"] == "C" for m in r_act["matches"]))
                self.assertTrue(any(m["source_id"] == "C" and m["path"].startswith("rollout_archive/") for m in r_arch["matches"]))
            finally:
                eng.close()

    def test_pr2_1_deleted_exclusion_persists_after_rebuild_restart_open_seal_and_second_delete(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "scope_pr2_1"
            prompts: list[str] = []

            def fake_call_model(cfg, model, dev, user, schema=None, schema_name="mempipe"):
                prompts.append(user)
                return json.dumps({
                    "rollout_summary": f"summary_turn_{len(prompts)}",
                    "rollout_slug": "pr2-1",
                    "fact_claims": [],
                })

            with mock.patch.object(mempipe, "call_model", side_effect=fake_call_model):
                eng = engine.MemoryEngine(
                    home=home,
                    base_url="http://127.0.0.1:1/v1",
                    api_key="k",
                    extract_model="m",
                    consolidation_model="m",
                    scope_key="ws_1111000011110000",
                )
                try:
                    evs_1 = [
                        _make_user_ev(1, "KEEP_MSG_1"),
                        _make_assistant_ev(2, "OLD_REPLY_2"),
                    ]
                    r0 = eng.record(adapter.from_dsh_v4_events(evs_1, thread_id="t-pr2-1", cwd="/ws"))
                    self.assertEqual(r0["outcome"], "Claimed")
                    self.assertIn("OLD_REPLY_2", prompts[-1])

                    # Exclude seq=2 and complete clean rebuild.
                    eng.mark_taint_reextract("t-pr2-1", True, exclude_seq_ranges=[[2, 2]])
                    r1 = eng.record(adapter.from_dsh_v4_events(evs_1, thread_id="t-pr2-1", cwd="/ws"))
                    self.assertEqual(r1["outcome"], "Claimed")
                    self.assertNotIn("OLD_REPLY_2", prompts[-1])
                    self.assertIn("KEEP_MSG_1", prompts[-1])
                finally:
                    eng.close()

                # Simulate process restart, append NEW_USER & NEW_REPLY, capture TWICE.
                prompts.clear()
                eng2 = engine.MemoryEngine(
                    home=home,
                    base_url="http://127.0.0.1:1/v1",
                    api_key="k",
                    extract_model="m",
                    consolidation_model="m",
                    scope_key="ws_1111000011110000",
                )
                try:
                    evs_2 = [
                        _make_user_ev(1, "KEEP_MSG_1", ts="2026-12-01T00:00:00Z"),
                        _make_assistant_ev(2, "OLD_REPLY_2"),
                        _make_user_ev(3, "NEW_USER_3", ts="2026-12-01T00:00:03Z"),
                        _make_assistant_ev(4, "NEW_REPLY_4"),
                    ]
                    payload_2 = adapter.from_dsh_v4_events(evs_2, thread_id="t-pr2-1", cwd="/ws")
                    r2a = eng2.record(payload_2)
                    self.assertEqual(r2a["outcome"], "Claimed")
                    r2b = eng2.record(payload_2)
                    self.assertEqual(r2b["outcome"], "SkippedUpToDate")

                    joined = "\n".join(prompts)
                    self.assertNotIn("OLD_REPLY_2", joined, "excluded OLD_REPLY_2 must not re-enter extraction after restart")
                    self.assertEqual(joined.count("NEW_USER_3"), 1, "NEW_USER_3 must be processed exactly once")
                    self.assertEqual(joined.count("NEW_REPLY_4"), 1, "NEW_REPLY_4 must be processed exactly once")

                    active_texts = [
                        r[0]
                        for r in eng2.conn.execute(
                            "SELECT text FROM evidence_spans WHERE session_id='t-pr2-1' AND state='active'"
                        ).fetchall()
                    ]
                    self.assertFalse(any("OLD_REPLY_2" in t for t in active_texts))
                    self.assertTrue(any("NEW_USER_3" in t for t in active_texts))
                    self.assertTrue(any("NEW_REPLY_4" in t for t in active_texts))
                    out_row = eng2.conn.execute(
                        "SELECT rollout_summary FROM stage1_outputs WHERE thread_id='t-pr2-1'"
                    ).fetchone()
                    self.assertNotIn("OLD_REPLY_2", out_row[0])

                    # Open range [5, None]: reply seq=6 excluded, then sealed at replacement seq=7, reply seq=8 captured!
                    prompts.clear()
                    eng2.mark_taint_reextract("t-pr2-1", True, exclude_seq_ranges=[[5, None]])
                    evs_3 = evs_2 + [
                        {"type": "user/message", "seq": 5, "time": "2026-12-01T00:00:05Z", "data": {"source": {"kind": "reverie-profile"}, "content": [{"type": "text", "text": "OLD_INJECTED_5"}]}},
                        _make_assistant_ev(6, "PRE_SWEEP_OLD_6"),
                    ]
                    eng2.record(adapter.from_dsh_v4_events(evs_3, thread_id="t-pr2-1", cwd="/ws"))
                    self.assertNotIn("PRE_SWEEP_OLD_6", "\n".join(prompts))
                    self.assertNotIn("OLD_REPLY_2", "\n".join(prompts))

                    # Seal open range via confirmed removal replacement event at seq=7, append new reply seq=8.
                    prompts.clear()
                    evs_4 = evs_3 + [
                        {
                            "type": "user/message",
                            "seq": 7,
                            "time": "2026-12-01T00:00:07Z",
                            "sourceEventSeqs": [5],
                            "data": {"source": {"kind": "reverie-profile", "removed": True}, "content": [{"type": "text", "text": "[memory removed]"}]},
                        },
                        _make_assistant_ev(8, "POST_SWEEP_NEW_8"),
                    ]
                    r4 = eng2.record(adapter.from_dsh_v4_events(evs_4, thread_id="t-pr2-1", cwd="/ws"))
                    self.assertEqual(r4["outcome"], "Claimed")
                    self.assertIn("POST_SWEEP_NEW_8", "\n".join(prompts), "post-sweep reply must not be swallowed")
                    self.assertNotIn("PRE_SWEEP_OLD_6", "\n".join(prompts))

                    # Second deletion adds [4, 4]; prior ranges [2, 2] and [5, 7] must stay persisted!
                    prompts.clear()
                    eng2.mark_taint_reextract("t-pr2-1", True, exclude_seq_ranges=[[4, 4]])
                    r5 = eng2.record(adapter.from_dsh_v4_events(evs_4, thread_id="t-pr2-1", cwd="/ws"))
                    self.assertEqual(r5["outcome"], "Claimed")
                    p5 = "\n".join(prompts)
                    self.assertNotIn("OLD_REPLY_2", p5)
                    self.assertNotIn("NEW_REPLY_4", p5)
                    self.assertNotIn("PRE_SWEEP_OLD_6", p5)
                    self.assertIn("POST_SWEEP_NEW_8", p5)
                finally:
                    eng2.close()

    def test_pr2_7_legacy_cursor_migration_with_memory_tools_nonzero_offset_and_has_more(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws_dir = root / "proj-cur"
            ws_dir.mkdir()
            ws_key = migrator.scope_key_for_workspace(str(ws_dir))
            legacy_home = root / "legacy"
            next_root = root / "next"

            # Seed legacy v0.2.2 DB with cursor count=4 for [U1, memory_search call, memory_search result, A1].
            leg_cfg = mempipe.Config(home=legacy_home, version="v2")
            leg_conn = mempipe.db(leg_cfg)
            try:
                tok = mempipe.claim_stage1(leg_conn, "t-cur-1", 100)[1]
                mempipe.mark_stage1_succeeded(leg_conn, "t-cur-1", tok, 100, "", "legacy summary", "cur-1", sync_cwd=str(ws_dir))
                with mempipe.tx(leg_conn):
                    leg_conn.execute(
                        "UPDATE stage1_outputs SET sync_cwd=? WHERE thread_id='t-cur-1'",
                        (str(ws_dir),),
                    )
                    leg_conn.execute(
                        "UPDATE stage1_cursors SET processed_item_count=4, processed_item_offset=0, has_more=0, "
                        "cursor_schema_v=2 WHERE thread_id='t-cur-1'"
                    )
                tok2 = mempipe.claim_stage1(leg_conn, "t-cur-off", 100)[1]
                mempipe.mark_stage1_succeeded(leg_conn, "t-cur-off", tok2, 100, "", "legacy off", "cur-off", sync_cwd=str(ws_dir))
                with mempipe.tx(leg_conn):
                    leg_conn.execute(
                        "UPDATE stage1_outputs SET sync_cwd=? WHERE thread_id='t-cur-off'",
                        (str(ws_dir),),
                    )
                    leg_conn.execute(
                        "UPDATE stage1_cursors SET processed_item_count=0, processed_item_offset=12, has_more=1, "
                        "cursor_schema_v=2 WHERE thread_id='t-cur-off'"
                    )
            finally:
                leg_conn.close()

            migrator.migrate_v022_to_next(legacy_home, next_root, workspace_mappings={str(ws_dir): ws_key})
            sc_home = next_root / "scopes" / ws_key

            prompts: list[str] = []

            def fake_call_model(cfg, model, dev, user, schema=None, schema_name="mempipe"):
                prompts.append(user)
                return json.dumps({
                    "rollout_summary": f"migrated_summary_{len(prompts)}",
                    "rollout_slug": "migrated",
                    "fact_claims": [],
                })

            with mock.patch.object(mempipe, "call_model", side_effect=fake_call_model):
                eng = engine.MemoryEngine(
                    home=sc_home,
                    base_url="http://127.0.0.1:1/v1",
                    api_key="k",
                    extract_model="m",
                    consolidation_model="m",
                    scope_key=ws_key,
                )
                try:
                    # After appending U2, A2, filtered item count is STILL 4 ([U1, A1, U2, A2])!
                    evs = [
                        _make_user_ev(1, "U1_OLD", ts="2026-12-01T00:00:01Z"),
                        {"type": "tool/call", "seq": 2, "time": "2026-12-01T00:00:02Z", "data": {"name": "memory_search", "callId": "mc-1", "arguments": {"query": "x"}}},
                        _make_tool_result_ev(3, "mc-1", "SECRET_TOOL_RESULT_XYZ"),
                        _make_assistant_ev(4, "A1_OLD"),
                        _make_user_ev(5, "U2_NEW_MUST_SEE", ts="2026-12-01T00:00:05Z"),
                        _make_assistant_ev(6, "A2_NEW_MUST_SEE"),
                    ]
                    payload = adapter.from_dsh_v4_events(evs, thread_id="t-cur-1", cwd=str(ws_dir))
                    self.assertEqual(len(payload["items"]), 4)
                    r1 = eng.record(payload)
                    self.assertEqual(r1["outcome"], "Claimed")
                    self.assertEqual(r1["cursor_schema_v"], 2)
                    joined = "\n".join(prompts)
                    self.assertEqual(joined.count("U2_NEW_MUST_SEE"), 1, "U2 must enter extraction once")
                    self.assertEqual(joined.count("A2_NEW_MUST_SEE"), 1, "A2 must enter extraction once")
                    self.assertNotIn("SECRET_TOOL_RESULT_XYZ", joined, "memory_search tool output must not enter extraction")

                    # Non-zero legacy offset + has_more=1 must replay cleanly without dropping long message tail.
                    prompts.clear()
                    eng.cfg.rollout_token_limit = 60
                    long_msg = ("HEAD_LONG_" * 20) + "LONG_TAIL_TOKEN_99"
                    evs_off = [_make_user_ev(1, long_msg, ts="2026-12-01T00:00:10Z")]
                    p_off = adapter.from_dsh_v4_events(evs_off, thread_id="t-cur-off", cwd=str(ws_dir))
                    res_off = eng.record(p_off)
                    self.assertEqual(res_off["outcome"], "Claimed")
                    for _ in range(10):
                        if not res_off["has_more"]:
                            break
                        res_off = eng.record(p_off)
                    self.assertFalse(res_off["has_more"])
                    self.assertIn("LONG_TAIL_TOKEN_99", "\n".join(prompts))
                finally:
                    eng.close()

                # Restart and re-run -> SkippedUpToDate, zero duplicate spans.
                eng2 = engine.MemoryEngine(
                    home=sc_home,
                    base_url="http://127.0.0.1:1/v1",
                    api_key="k",
                    extract_model="m",
                    consolidation_model="m",
                    scope_key=ws_key,
                )
                try:
                    self.assertEqual(eng2.record(payload)["outcome"], "SkippedUpToDate")
                    dup_rows = eng2.conn.execute(
                        "SELECT dedupe_key, COUNT(*) AS c FROM evidence_spans WHERE session_id='t-cur-1' GROUP BY dedupe_key HAVING c > 1"
                    ).fetchall()
                    self.assertEqual(dup_rows, [])
                finally:
                    eng2.close()

    def test_adjacent_open_exclusion_range_seals_at_original_boundary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "scope_adj_open"
            prompts: list[str] = []

            def fake_call_model(cfg, model, dev, user, schema=None, schema_name="mempipe"):
                prompts.append(user)
                return json.dumps({
                    "rollout_summary": f"sum_{len(prompts)}",
                    "rollout_slug": "adj-open",
                    "fact_claims": [],
                })

            with mock.patch.object(mempipe, "call_model", side_effect=fake_call_model):
                eng = engine.MemoryEngine(
                    home=home,
                    base_url="http://127.0.0.1:1/v1",
                    api_key="k",
                    extract_model="m",
                    consolidation_model="m",
                    scope_key="ws_6666111166661111",
                )
                try:
                    # Union [1, 2] and [3, None] MUST preserve original open boundary 3!
                    merged = engine._union_seq_ranges([[1, 2]], [[3, None]])
                    self.assertIn([1, 2], merged)
                    self.assertIn([3, None], merged)

                    eng.mark_taint_reextract("t-adj", True, exclude_seq_ranges=[[1, 2]])
                    eng.mark_taint_reextract("t-adj", True, exclude_seq_ranges=[[3, None]])
                    stored = engine._load_exclude_ranges(eng.conn, "t-adj")
                    self.assertEqual(stored, [[1, 2], [3, None]])

                    # Seal open range [3, None] using confirmed boundary [3, 5].
                    seal_res = eng.seal_taint_exclude_ranges("t-adj", seal_ranges=[[3, 5]])
                    self.assertTrue(seal_res["ok"])
                    self.assertEqual(seal_res["ranges"], [[1, 5]])

                    evs = [
                        _make_assistant_ev(2, "EXCLUDED_OLD_2"),
                        _make_assistant_ev(4, "EXCLUDED_OLD_4"),
                        {
                            "type": "tool/result",
                            "seq": 6,
                            "time": "2026-12-01T00:00:06Z",
                            "data": {"message": {"role": "tool", "toolCallId": "c-6", "content": [{"type": "text", "text": "ALLOWED_TOOL_6"}]}},
                        },
                        _make_assistant_ev(7, "ALLOWED_ASSISTANT_7"),
                    ]
                    r = eng.record(adapter.from_dsh_v4_events(evs, thread_id="t-adj", cwd="/ws"))
                    self.assertEqual(r["outcome"], "Claimed")
                    joined = "\n".join(prompts)
                    self.assertNotIn("EXCLUDED_OLD_2", joined)
                    self.assertNotIn("EXCLUDED_OLD_4", joined)
                    self.assertIn("ALLOWED_TOOL_6", joined)
                    self.assertIn("ALLOWED_ASSISTANT_7", joined)
                finally:
                    eng.close()

    def test_long_seqless_item_is_not_skipped_in_mixed_raw_cursor(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "scope_mixed_cur"
            prompts: list[str] = []

            def fake_call_model(cfg, model, dev, user, schema=None, schema_name="mempipe"):
                prompts.append(user)
                return json.dumps({
                    "rollout_summary": f"mixed_{len(prompts)}",
                    "rollout_slug": "mixed",
                    "fact_claims": [],
                })

            with mock.patch.object(mempipe, "call_model", side_effect=fake_call_model):
                eng = engine.MemoryEngine(
                    home=home,
                    base_url="http://127.0.0.1:1/v1",
                    api_key="k",
                    extract_model="m",
                    consolidation_model="m",
                    scope_key="ws_7777111177771111",
                )
                try:
                    eng.cfg.rollout_token_limit = 60  # 240 char window
                    long_body = "SEQLESS_HEAD_111 " + ("M" * 420) + " SEQLESS_TAIL_999"
                    payload = {
                        "thread_id": "t-mixed-seq",
                        "cwd": "/ws",
                        "updated_at": 200,
                        "updated_at_ms": 200_000,
                        "last_event_seq": 2,
                        "items": [
                            {"type": "message", "role": "user", "seq": 1, "ts_ms": 1000, "content": [{"type": "input_text", "text": "FIRST_SEQ1_MSG"}]},
                            {"type": "message", "role": "user", "seq": None, "ts_ms": 2000, "content": [{"type": "input_text", "text": long_body}]},
                            {"type": "message", "role": "assistant", "seq": 2, "ts_ms": 3000, "content": [{"type": "output_text", "text": "LAST_SEQ2_MSG"}]},
                        ],
                    }
                    r = eng.record(payload)
                    self.assertEqual(r["outcome"], "Claimed")
                    for _ in range(20):
                        if not r.get("has_more"):
                            break
                        r = eng.record(payload)
                        self.assertEqual(r["outcome"], "Claimed")
                    self.assertFalse(r.get("has_more"))

                    joined = "\n".join(prompts)
                    self.assertEqual(joined.count("FIRST_SEQ1_MSG"), 1)
                    self.assertEqual(joined.count("SEQLESS_HEAD_111"), 1)
                    self.assertEqual(joined.count("SEQLESS_TAIL_999"), 1)
                    self.assertEqual(joined.count("LAST_SEQ2_MSG"), 1)

                    # Re-running same payload is SkippedUpToDate (idempotent).
                    r_again = eng.record(payload)
                    self.assertEqual(r_again["outcome"], "SkippedUpToDate")
                finally:
                    eng.close()



if __name__ == "__main__":
    unittest.main()
