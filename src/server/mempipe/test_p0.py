#!/usr/bin/env python3
"""P0 修复的故障注入测试：事务原子性 / claim 互斥 / 所有权 / 路径守卫。"""
import os
import pathlib
import tempfile
import unittest

import agent
import mempipe as M


class P0Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = pathlib.Path(tmp.name)
        self.cfg = M.Config(home=self.home, version="v2")
        self.conn = M.db(self.cfg)

    def tearDown(self):
        self.conn.close()

    def _claim(self, tid="t1", wm=1000):
        outcome, token = M.claim_stage1(self.conn, tid, wm)
        self.assertEqual(outcome, "Claimed")
        return token

    # ---- P0-1 事务原子性 ----
    def test_enqueue_failure_rolls_back_everything(self):
        token = self._claim()
        orig = M.enqueue_phase2
        M.enqueue_phase2 = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom"))
        try:
            with self.assertRaises(RuntimeError):
                M.mark_stage1_succeeded(self.conn, "t1", token, 1000, "", "s", "slug")
        finally:
            M.enqueue_phase2 = orig
        job = self.conn.execute("SELECT status,last_error FROM jobs WHERE kind=? AND job_key=?",
                                (M.STAGE1, "t1")).fetchone()
        rows = self.conn.execute("SELECT count(*) FROM stage1_outputs").fetchone()[0]
        self.assertNotEqual(job["status"], "done", "job 不该被提交为 done")
        self.assertEqual(rows, 0, "输出不该被提交")
        # 失败转移仍然可用（独立事务）
        self.assertTrue(M.mark_stage1_failed(self.conn, "t1", token, "failed"))
        self.assertEqual(self.conn.execute("SELECT status FROM jobs WHERE job_key='t1'").fetchone()[0], "error")

    # ---- P0-2 claimant 互斥 ----
    def test_two_connections_cannot_both_claim(self):
        second = M.db(self.cfg)
        try:
            o1, t1 = M.claim_stage1(self.conn, "t2", 2000)
            o2, t2 = M.claim_stage1(second, "t2", 2000)
            self.assertEqual(o1, "Claimed")
            self.assertEqual(o2, "SkippedRunning", "第二个连接不该 claim 成功")
            self.assertIsNone(t2)
        finally:
            second.close()

    # ---- P0-3 所有权 ----
    def test_wrong_token_cannot_succeed(self):
        self._claim()
        with self.assertRaises(M.OwnershipLost):
            M.mark_stage1_succeeded(self.conn, "t1", "bogus-token", 1000, "", "s", None)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM stage1_outputs").fetchone()[0], 0)

    def test_phase2_snapshot_written_by_version_pair(self):
        token = self._claim()
        M.mark_stage1_succeeded(self.conn, "t1", token, 1000, "", "s", None)
        ptoken, _ = M.claim_phase2(self.conn)
        self.assertIsNotNone(ptoken)
        # 快照按 (thread_id, source_updated_at) 精确回写
        M.mark_phase2_succeeded(self.conn, ptoken, 1000, [("t1", 1000)])
        row = self.conn.execute("SELECT selected_for_phase2, selected_for_phase2_source_updated_at "
                                "FROM stage1_outputs WHERE thread_id='t1'").fetchone()
        self.assertEqual(row[0], 1)
        self.assertEqual(row[1], 1000)


class SafePathTests(unittest.TestCase):
    def test_control_and_escape_paths_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / ".git").mkdir()
            (root / "sub").mkdir()
            os.symlink("/tmp", root / "sub/link")
            bad = [".git/config", ".codex-baseline/.git/lock", "phase2_workspace_diff.md",
                   "sub/link/etc/hosts", "../escape", "/etc/passwd"]
            for p in bad:
                with self.assertRaises(ValueError, msg=p):
                    agent._safe(root, p)
            self.assertTrue(agent._safe(root, "MEMORY.md"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
