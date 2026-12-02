#!/usr/bin/env python3
"""Tests for DSH v4 session adapter conversion."""
import json
import os
import tempfile
import unittest
from pathlib import Path

import adapter


class DshV4AdapterTests(unittest.TestCase):
    def test_converts_events_watermark_and_filters_noise(self):
        header = {"id": "sess-123", "cwd": "/tmp/ws", "createdAt": 1796174000000}
        events = [
            {"type": "session", "id": "sess-123", "cwd": "/tmp/ws", "createdAt": 1796174000000},
            {
                "type": "user/message",
                "time": 1796174727846,
                "data": {"source": {"kind": "user"}, "content": [{"type": "text", "text": "本仓库用 rg 不用 grep"}]},
            },
            {
                "type": "user/message",
                "time": 1796174727900,
                "data": {"source": {"kind": "user"}, "content": [{"type": "text", "text": "<system-reminder>\nignore\n</system-reminder>"}]},
            },
            {
                "type": "assistant/message",
                "time": 1796174734452,
                "data": {
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "reasoning", "text": "internal thought"},
                            {"type": "text", "text": "好的，已记住使用 rg。"},
                        ],
                    }
                },
            },
            {
                "type": "tool/call",
                "time": 1796174740000,
                "data": {"name": "render_ui", "arguments": '{"program":"root = Col([Title(\\"Huge\\")])"}'},
            },
            {
                "type": "tool/result",
                "time": 1796174741234,
                "data": {"message": {"content": [{"type": "text", "text": "UI rendered to the user."}]}},
            },
        ]

        payload = adapter.from_dsh_v4_events(events, header=header)
        self.assertEqual(
            set(payload.keys()),
            {"thread_id", "cwd", "updated_at", "updated_at_ms", "last_event_seq", "items"},
        )
        self.assertEqual(payload["thread_id"], "sess-123")
        self.assertEqual(payload["cwd"], "/tmp/ws")
        self.assertEqual(payload["updated_at"], 1796174741)
        self.assertEqual(payload["updated_at_ms"], 1796174741234)
        self.assertEqual(payload["last_event_seq"], 6)
        self.assertEqual(len(payload["items"]), 4)
        self.assertEqual(payload["items"][0]["role"], "user")
        self.assertEqual(payload["items"][1]["content"][0]["text"], "好的，已记住使用 rg。")
        self.assertEqual(payload["items"][2]["type"], "function_call")
        self.assertIn("rendered interactive UI", payload["items"][2]["arguments"])
        self.assertEqual(payload["items"][3]["type"], "function_call_output")

    def test_from_dsh_v4_file_jsonl(self):
        with tempfile.TemporaryDirectory() as tmp:
            sample = Path(tmp) / "session.v4.jsonl"
            lines = [
                json.dumps({"type": "session", "id": "sess-file-1", "cwd": "/tmp/ws2", "createdAt": 1796174000000}),
                json.dumps({
                    "type": "user/message",
                    "time": 1796174741500,
                    "data": {"source": {"kind": "user"}, "content": [{"type": "text", "text": "prefer fd"}]},
                }),
            ]
            sample.write_text("\n".join(lines) + "\n", encoding="utf-8")
            payload = adapter.from_dsh_v4_file(sample)
            self.assertEqual(payload["thread_id"], "sess-file-1")
            self.assertEqual(payload["updated_at"], 1796174741)
            self.assertEqual(payload["updated_at_ms"], 1796174741500)
            self.assertEqual(len(payload["items"]), 1)

    def test_optional_env_zstd_sample_if_present(self):
        env_path = os.environ.get("MEMPIPE_TEST_ZSTD_SAMPLE", "").strip()
        if not env_path:
            return
        sample = Path(env_path)
        if not sample.exists():
            return
        payload = adapter.from_dsh_v4_file(sample)
        self.assertGreater(payload["updated_at"], 1700000000)
        self.assertGreaterEqual(len(payload["items"]), 1)


if __name__ == "__main__":
    unittest.main()
