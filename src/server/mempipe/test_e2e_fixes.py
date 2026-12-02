#!/usr/bin/env python3
"""e2e 暴露的三个坑的回归测试：强制写死循环 / diff 只读 / 流式解析。"""
import json
import pathlib
import tempfile
import unittest

import agent


class WriteLoopTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        (self.root / "memory_summary.md").write_text("v1\n\n## User Profile\n")
        self.cfg = type("C", (), {"version": "v2", "base_url": "http://127.0.0.1:9999/v1", "api_key": "k"})()

    def _run_with(self, actions):
        seq = iter(actions)
        orig = agent._call
        agent._call = lambda *a, **k: next(seq)
        try:
            return agent.run_agent(self.cfg, self.root, "", "", "stub", max_turns=6)
        finally:
            agent._call = orig

    def test_identical_rewrite_counts_as_done(self):
        body = "v1\n\n## User Profile\n\n## User preferences\n- x\n"
        tr = self._run_with([
            {"action": "write", "path": "memory_summary.md", "content": body, "thought": ""},
            {"action": "write", "path": "memory_summary.md", "content": body, "thought": ""},
        ])
        self.assertTrue(tr.actions[-1]["ok"])
        self.assertEqual(tr.actions[-1]["action"], "done")

    def test_write_then_done_succeeds(self):
        body = "v1\n\n## User Profile\n\n## User preferences\n- y\n"
        tr = self._run_with([
            {"action": "write", "path": "memory_summary.md", "content": body, "thought": ""},
            {"action": "done", "path": None, "content": None, "thought": ""},
        ])
        self.assertEqual(tr.actions[-1]["action"], "done")


class DiffPathTests(unittest.TestCase):
    def test_diff_readable_but_not_writable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "phase2_workspace_diff.md").write_text("# diff")
            self.assertTrue(agent._safe(root, "phase2_workspace_diff.md", write=False))
            with self.assertRaises(ValueError):
                agent._safe(root, "phase2_workspace_diff.md", write=True)


class StreamingTests(unittest.TestCase):
    def test_sse_deltas_are_concatenated_once(self):
        class FakeResp:
            headers = {"Content-Type": "text/event-stream"}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def __iter__(self):
                for ev in (
                    {"type": "response.output_text.delta", "delta": "he"},
                    {"type": "response.output_text.delta", "delta": "llo"},
                    {"type": "response.completed", "response": {"status": "completed"}},
                ):
                    yield ("data: " + json.dumps(ev) + "\n\n").encode()
                yield b"data: [DONE]\n\n"

        orig = agent.urllib.request.urlopen
        agent.urllib.request.urlopen = lambda *a, **k: FakeResp()
        try:
            out = agent._post_responses("http://x/responses", {"model": "m"}, "k", attempts=1)
        finally:
            agent.urllib.request.urlopen = orig
        self.assertEqual(out["output_text"], "hello")


if __name__ == "__main__":
    unittest.main(verbosity=2)
