#!/usr/bin/env python3
"""P1/P2 回归：反向扫描、UUID 时间戳、+00:00、no-output、enabled 过滤、水位取最后活动。"""
import json
import pathlib
import tempfile
import unittest

import mempipe as M

GOLDEN = "2026-12-02T04-11-12-Y8zK-repo_ripgrep_cargo_fmt_rule"
TID = "01a234f3-08b9-7cc2-8e4e-f980a1260e48"


def _rollout(path: pathlib.Path, n_items=5, pad=80):
    lines = [json.dumps({"type": "session_meta", "timestamp": "2026-12-02T04:00:00.000Z",
                         "payload": {"id": TID, "timestamp": "2026-12-02T04:00:00.000Z"}})]
    for i in range(n_items):
        lines.append(json.dumps({"timestamp": f"2026-12-02T04:0{i}:00.000Z", "type": "response_item",
                                 "payload": {"type": "message", "role": "user",
                                             "content": [{"type": "input_text", "text": f"m{i}" + "x" * pad}]}}))
    path.write_text("\n".join(lines) + "\n")


class ScanTests(unittest.TestCase):
    def test_reverse_scan_keeps_newest(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = pathlib.Path(tmp) / "r.jsonl"
            _rollout(f, n_items=5, pad=200)
            _, items = M.read_rollout(f, max_bytes=600)
            texts = [i["content"][0]["text"] for i in items]
            self.assertTrue(texts, "至少保留一条")
            self.assertIn("m4", texts[-1][:2], "最后一条必须是最新的 m4")
            self.assertNotIn("m0", "".join(texts), "最老的应被预算挤掉")

    def test_bad_header_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = pathlib.Path(tmp) / "r.jsonl"
            f.write_text(json.dumps({"type": "response_item", "payload": {}}) + "\n")
            with self.assertRaises(ValueError):
                M.read_rollout(f)

    def test_watermark_uses_last_activity(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = pathlib.Path(tmp) / "r.jsonl"
            _rollout(f, n_items=3)
            from datetime import datetime, timezone
            expect = int(datetime(2026, 12, 2, 4, 2, tzinfo=timezone.utc).timestamp())
            self.assertEqual(M.last_activity_ts(f), expect)


class NamingTests(unittest.TestCase):
    def test_stem_matches_golden(self):
        class R(dict):
            def __getitem__(self, k): return dict.__getitem__(self, k)
        row = R(thread_id=TID, source_updated_at=1796184672, rollout_slug="repo-ripgrep-cargo-fmt-rule")
        self.assertEqual(M.rollout_summary_stem(row), GOLDEN)

    def test_iso_uses_plus_zero(self):
        self.assertEqual(M._iso(1796184672), "2026-12-02T04:11:12+00:00")


class StateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = pathlib.Path(tmp.name)
        self.cfg = M.Config(home=self.home, version="v2")
        self.conn = M.db(self.cfg)

    def tearDown(self):
        self.conn.close()

    def test_no_output_deletes_and_enqueues_only_when_deleted(self):
        token, _ = M.claim_stage1(self.conn, "t1", 1000), None
        token = token[1] if isinstance(token, tuple) else token
        M.mark_stage1_succeeded(self.conn, "t1", token, 1000, "", "s", None)
        n_before = self.conn.execute("SELECT count(*) FROM stage1_outputs").fetchone()[0]
        # 第二次：claim 新水位后走 no-output
        token2 = M.claim_stage1(self.conn, "t1", 2000)[1]
        M.mark_stage1_succeeded_no_output(self.conn, "t1", token2)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM stage1_outputs").fetchone()[0], 0)
        job = self.conn.execute("SELECT status,last_success_watermark FROM jobs WHERE job_key='t1'").fetchone()
        self.assertEqual(job[0], "done")
        self.assertEqual(job[1], 2000)
        self.assertEqual(n_before, 1)

    def test_disabled_thread_excluded_from_selection(self):
        import time as _t
        wm = int(_t.time()) - 60
        tok = M.claim_stage1(self.conn, "t1", wm)[1]
        M.mark_stage1_succeeded(self.conn, "t1", tok, wm, "", "s", None)
        self.assertEqual(len(M.select_phase2_inputs(self.conn, self.cfg)), 1)
        M.set_thread_mode(self.conn, "t1", "polluted")
        self.assertEqual(len(M.select_phase2_inputs(self.conn, self.cfg)), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
