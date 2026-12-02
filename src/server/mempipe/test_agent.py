import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import agent


def action(name, path=None, content=None):
    return {"action": name, "thought": "", "path": path, "content": content}


SUMMARY = "memory_summary.md"
BODY = "v1\n\n## User Profile\n\n## User preferences\n\n## General Tips\nUse fd.\n\n## What's in Memory\n"


class AgentLoopTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cfg = SimpleNamespace(version="v2")
        stub = patch.object(agent, "_call")
        self.model = stub.start()
        self.addCleanup(stub.stop)

    def run_loop(self, turns=agent.MAX_TURNS):
        return agent.run_agent(self.cfg, self.root, "", "", "stub", max_turns=turns)

    def test_read_forever(self):
        summary = self.root / SUMMARY
        summary.write_text(BODY)

        def read_only(*_):
            return action("read", SUMMARY)

        self.model.side_effect = read_only
        with self.assertRaisesRegex(agent.AgentRunError, "read rejected, exploration budget exhausted"):
            self.run_loop()
        self.assertEqual(self.model.call_count, agent.MAX_EXPLORE_ACTIONS + 1)
        self.assertEqual(summary.read_text(), BODY)

    def test_shared_budget_still_allows_write_and_done(self):
        self.model.side_effect = [
            action("list"), action("read", "missing.md"),
            action("write", SUMMARY, BODY), action("done"),
        ]
        tr = self.run_loop(4)  # two exploration attempts, including the failed read
        self.assertEqual([a["ok"] for a in tr.actions], [True, False, True, True])
        self.assertEqual((self.root / SUMMARY).read_text(), BODY)

    def test_done_forever_on_existing_summary(self):
        (self.root / SUMMARY).write_text(BODY)
        self.model.return_value = action("done")
        with self.assertRaisesRegex(agent.AgentRunError, "no accepted done within 3 turns.*successful write"):
            self.run_loop(3)
        self.assertEqual(self.model.call_count, 3)
        self.assertIn("successful write in this run", self.model.call_args_list[1].args[-1])

    def test_only_a_live_nonblank_summary_write_counts(self):
        (self.root / SUMMARY).write_text(BODY)
        self.model.side_effect = [
            action("write", "notes.md", "other"), action("done"),
            action("write", SUMMARY, " \t\n"), action("done"),
            action("write", SUMMARY, BODY), action("delete", SUMMARY), action("done"),
            action("write", SUMMARY, BODY), action("done"),
        ]
        tr = self.run_loop()
        self.assertEqual([a["ok"] for a in tr.actions],
                         [True, False, False, False, True, True, False, True, True])
        self.assertEqual((self.root / SUMMARY).read_text(), BODY)

    def test_v1_done_can_recover_after_missing_memory(self):
        self.cfg.version = "v1"
        self.model.side_effect = [
            action("write", SUMMARY, BODY), action("done"),
            action("write", "MEMORY.md", "# Task Group\nCLI tools\n"), action("done"),
        ]
        tr = self.run_loop(4)
        self.assertEqual([a["ok"] for a in tr.actions], [True, False, True, True])
        self.assertIn("MEMORY.md must be a regular file", self.model.call_args_list[2].args[-1])

    def test_model_error_fails_even_with_old_artifact(self):
        (self.root / SUMMARY).write_text(BODY)
        self.model.side_effect = OSError("stub offline")
        with self.assertRaisesRegex(agent.AgentRunError, "model call failed.*stub offline"):
            self.run_loop()
        self.assertEqual(self.model.call_count, 1)


if __name__ == "__main__":
    unittest.main()
