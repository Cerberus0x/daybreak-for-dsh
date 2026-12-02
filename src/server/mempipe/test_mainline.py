#!/usr/bin/env python3
"""主线三件套的离线测试：adapter / engine（注入+状态）/ retrieval。"""
import json
import pathlib
import tempfile
import unittest

import adapter
import engine
import retrieval


class AdapterTests(unittest.TestCase):
    def test_generic_messages(self):
        p = adapter.from_messages(
            [{"role": "user", "content": "记住：用 rg 不用 grep"},
             {"role": "assistant", "content": [{"type": "text", "text": "好的"}]},
             {"role": "assistant", "content": [{"type": "tool_use", "name": "exec", "input": {"cmd": "ls"}}]}],
            thread_id="t1", cwd="/repo")
        self.assertEqual(p["thread_id"], "t1")
        self.assertEqual([i["type"] for i in p["items"]], ["message", "message", "function_call"])
        self.assertEqual(p["items"][0]["content"][0]["text"], "记住：用 rg 不用 grep")

    def test_dsh_session_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = pathlib.Path(tmp) / "s.json"
            f.write_text(json.dumps({"id": "s1", "cwd": "/repo",
                                     "messages": [{"role": "user", "content": "hi"}]}))
            p = adapter.from_dsh_session(f)
            self.assertEqual(p["thread_id"], "s1")
            self.assertEqual(len(p["items"]), 1)


class RetrievalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        (self.root / "rollout_summaries").mkdir()
        (self.root / "memory_summary.md").write_text("v1\n\n## User preferences\n- use rg\n")
        (self.root / "rollout_summaries" / "a.md").write_text("line1\nuse rg\nline3\n")
        (self.root / ".git").mkdir()
        (self.root / ".git" / "secret").write_text("nope")

    def test_list_skips_hidden(self):
        r = retrieval.list_dir(self.root)
        names = [e["path"] for e in r.entries]
        self.assertIn("memory_summary.md", names)
        self.assertNotIn(".git", names)

    def test_read_line_offset(self):
        r = retrieval.read_file(self.root, "rollout_summaries/a.md", line_offset=2, max_lines=1)
        self.assertEqual(r.start_line_number, 2)
        self.assertEqual(r.content.strip(), "use rg")

    def test_search_any_and_context(self):
        r = retrieval.search(self.root, ["rg"], context_lines=1)
        self.assertEqual(len(r.matches), 2)
        sidecar = next(m for m in r.matches if m["path"].endswith("a.md"))
        self.assertEqual(sidecar["match_line_number"], 2)
        self.assertIn("line1", sidecar["content"])

    def test_search_all_on_same_line(self):
        self.assertEqual(len(retrieval.search(self.root, ["use", "rg"], "all_on_same_line").matches), 2)
        self.assertEqual(len(retrieval.search(self.root, ["use", "nope"], "all_on_same_line").matches), 0)

    def test_path_guard(self):
        for bad in ["../x", ".git/secret", "/etc/passwd"]:
            with self.assertRaises(retrieval.RetrievalError):
                retrieval.read_file(self.root, bad)

    def test_inject_block_budget(self):
        text = retrieval.summary_for_prompt(self.root, budget_tokens=4)
        self.assertTrue(text.startswith("v1"))


class EngineTests(unittest.TestCase):
    def test_engine_without_model_calls(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            eng = engine.MemoryEngine(home, version="v2", read_only=True)
            eng.cfg.root.mkdir(parents=True, exist_ok=True)
            (eng.cfg.root / "memory_summary.md").write_text(
                "v1\n\n## User Profile\n\n## User preferences\n- use rg\n\n## General Tips\n\n## What's in Memory\n")
            block = eng.inject_block()
            self.assertIn("## Agent memory", block)
            self.assertIn("use rg", block)
            self.assertTrue(eng.list().entries)
            self.assertEqual(eng.status()["version"], "v2")
            self.assertTrue(eng.status()["read_only"])
            eng.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
