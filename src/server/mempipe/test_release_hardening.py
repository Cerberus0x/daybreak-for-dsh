#!/usr/bin/env python3
"""Release-hardening test suite for integrated mempipe kernel and mempipe-worker.py.

Covers release hardening items: P0-1, P0-2, P0-5, P1-4, P1-5, P1-6, P1-10.
"""
from __future__ import annotations

import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

import adapter
import agent
import baseline
import engine
import mempipe as M
import retrieval

HERE = Path(__file__).resolve().parent
WORKER_SCRIPT = HERE.parent / "mempipe-worker.py"
VALID_SUMMARY = (
    "v1\n\n## User Profile\n- Developer\n\n## User preferences\n- Prefer rg over grep\n"
    "\n## General Tips\n- Check tests\n\n## What's in Memory\n- session-1\n"
)


class _WorkerProc:
    def __init__(self, role: str = "write"):
        self.proc = subprocess.Popen(
            [sys.executable, "-B", str(WORKER_SCRIPT), "--mempipe-dir", str(HERE), "--role", role],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        self._next_id = 1

    def call(self, method: str, params: dict | None = None) -> dict:
        assert self.proc.stdin is not None and self.proc.stdout is not None
        req_id = self._next_id
        self._next_id += 1
        self.proc.stdin.write(json.dumps({"id": req_id, "method": method, "params": params or {}}) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("worker closed stdout unexpectedly")
        return json.loads(line)

    def send_raw_line(self, raw_line: str) -> dict:
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self.proc.stdin.write(raw_line + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        return json.loads(line) if line else {}

    def close(self) -> tuple[int, str]:
        try:
            if self.proc.poll() is None:
                self.call("close", {})
        except Exception:
            pass
        rc = self.proc.wait(timeout=5)
        stderr_text = self.proc.stderr.read() if self.proc.stderr else ""
        if self.proc.stdin:
            self.proc.stdin.close()
        if self.proc.stdout:
            self.proc.stdout.close()
        if self.proc.stderr:
            self.proc.stderr.close()
        return rc, stderr_text


class P01NoHardcodedEndpointTests(unittest.TestCase):
    def test_defaults_have_no_hardcoded_endpoints_or_models(self):
        env_clean = {k: v for k, v in os.environ.items() if not k.startswith("MEMPIPE_")}
        with patch.dict(os.environ, env_clean, clear=True):
            cfg = M.Config()
            self.assertEqual(cfg.base_url, "")
            self.assertEqual(cfg.api_key, "")
            self.assertEqual(cfg.extract_model, "")
            self.assertEqual(cfg.consolidation_model, "")

    def test_empty_or_invalid_base_url_raises_config_error_with_zero_requests(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            with patch.object(agent.urllib.request, "urlopen") as mocked_open:
                cfg = M.Config(home=home, base_url="", api_key="k")
                conn = M.db(cfg)
                try:
                    with self.assertRaises(M.ConfigError):
                        M.call_model(cfg, "m", "dev", "usr")
                    with self.assertRaises(M.ConfigError):
                        M._extract(cfg, conn, "t1", [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}], "", 1000, "<t1>")
                    with self.assertRaises(M.ConfigError):
                        M.phase2(cfg)
                    with self.assertRaises(agent.ConfigError):
                        agent._call(cfg, "m", "dev", "usr")
                finally:
                    conn.close()

                empty_home = Path(tmp) / "empty-init-home"
                with self.assertRaises(M.ConfigError):
                    engine.MemoryEngine(empty_home, base_url="", api_key="k")
                self.assertFalse(empty_home.exists())

                omitted_home = Path(tmp) / "omitted-init-home"
                with self.assertRaises(M.ConfigError):
                    engine.MemoryEngine(omitted_home, api_key="k")
                self.assertFalse(omitted_home.exists())

                # Embedded credentials or invalid scheme must also fail before opening socket.
                for bad_url in ("https://user:pass@example.com/v1", "ftp://example.com/v1", "not-a-url"):
                    bad_cfg = M.Config(home=home, base_url=bad_url, api_key="k")
                    with self.assertRaises(M.ConfigError):
                        M.call_model(bad_cfg, "m", "dev", "usr")

                self.assertEqual(mocked_open.call_count, 0)

    def test_config_isolates_env_vars_and_init_rejects_bad_endpoint_before_side_effects(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "mem-home"
            env_vars = {
                "MEMPIPE_HOME": str(home),
                "MEMPIPE_VERSION": "v1",
                "MEMPIPE_BASE_URL": "https://env.example.invalid/v1",
                "MEMPIPE_API_KEY": "sk-env-secret-1234567890",
                "MEMPIPE_EXTRACT_MODEL": "env-ex",
                "MEMPIPE_CONSOLIDATION_MODEL": "env-co",
            }
            with patch.dict(os.environ, env_vars):
                cfg_env = M.Config()
                self.assertEqual(cfg_env.home, Path("./mempipe-home"))
                self.assertEqual(cfg_env.version, "v2")
                self.assertEqual(cfg_env.base_url, "")
                self.assertEqual(cfg_env.api_key, "")
                self.assertEqual(cfg_env.extract_model, "")
                self.assertEqual(cfg_env.consolidation_model, "")

                # Writable MemoryEngine without base_url ignores env vars and fails in __init__ BEFORE touching disk.
                empty_env_home = Path(tmp) / "empty-env-home"
                with self.assertRaises(M.ConfigError):
                    engine.MemoryEngine(empty_env_home)
                self.assertFalse(empty_env_home.exists())
                self.assertFalse((empty_env_home / "memories_v2_1.sqlite").exists())
                self.assertFalse((empty_env_home / "memories_v2" / ".git").exists())

            # Omitted, empty, or invalid base_url must reject in __init__ BEFORE creating SQLite DB or .git baseline.
            for idx, bad_url in enumerate((
                None,
                "",
                "   ",
                "https://user:pass@evil.example/v1",
                "ftp://bad.example/v1",
                "not-a-url",
            )):
                bad_home = Path(tmp) / f"bad-{idx}"
                with self.assertRaises(M.ConfigError):
                    engine.MemoryEngine(bad_home, base_url=bad_url, api_key="k")
                self.assertFalse((bad_home / "memories_v2_1.sqlite").exists())
                self.assertFalse((bad_home / "memories_v2" / ".git").exists())
                self.assertFalse(bad_home.exists())

            # Read-only mode succeeds without touching .git even if empty config.
            ro_home = Path(tmp) / "ro-home"
            ro_eng = engine.MemoryEngine(ro_home, read_only=True)
            try:
                self.assertTrue(ro_eng.status()["read_only"])
                self.assertFalse((ro_home / "memories_v2" / ".git").exists())
            finally:
                ro_eng.close()

            # Standalone CLI main() reads env vars when parsing CLI args.
            cli_home = Path(tmp) / "cli-home"
            with patch.dict(os.environ, {
                "MEMPIPE_HOME": str(cli_home),
                "MEMPIPE_BASE_URL": "https://user:pass@bad.example/v1",
                "MEMPIPE_API_KEY": "k",
            }), patch.object(sys, "argv", ["mempipe", "consolidate"]):
                stderr_buf = io.StringIO()
                with patch("sys.stderr", stderr_buf):
                    rc = M.main()
                self.assertEqual(rc, 2)
                self.assertFalse((cli_home / "memories_v2_1.sqlite").exists())

    def test_writable_engine_rejects_malformed_urls_before_mkdir(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad_urls = (
                "https://api.example.com:abc/v1",
                "https://api.example.com:65536/v1",
                "https://api.example.com:0/v1",
                "https://api.example.com:/v1",
                "https://api.example.com:+443/v1",
                "https://api.example.com:-1/v1",
                "https://api.example.com/v1?api_key=s",
                "https://api.example.com/v1#frag",
                "http:/host",
                "http:///host",
                "https://api.example.com\\v1",
                "https://api.example.com/v1\n",
                "https://api.example.com/v1\r\n",
                "http://[::1/v1",
                "http://[127.0.0.1]/v1",
                "https://:8080/v1",
            )
            with patch.object(Path, "mkdir", autospec=True) as spy_mkdir:
                for idx, bad_url in enumerate(bad_urls):
                    bad_home = Path(tmp) / f"malformed-{idx}"
                    with self.assertRaises(M.ConfigError, msg=f"expected ConfigError for {bad_url!r}"):
                        engine.MemoryEngine(bad_home, read_only=False, base_url=bad_url, api_key="k")
                    self.assertFalse(bad_home.exists())
                self.assertEqual(spy_mkdir.call_count, 0)

            self.assertEqual(agent.validate_base_url("  https://api.example.com/v1/  "), "https://api.example.com/v1")
            self.assertEqual(agent.validate_base_url("http://[::1]:8080/v1"), "http://[::1]:8080/v1")
            self.assertEqual(agent.validate_base_url("http://[::1]/v1"), "http://[::1]/v1")

    def test_template_dir_isolated_from_import_env_and_overridable_via_config_and_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            import shutil
            custom_tpl = Path(tmp) / "custom-templates"
            shutil.copytree(HERE / "templates", custom_tpl)
            (custom_tpl / "stage_one_input_v2.md").write_text(
                "CUSTOM_TPL_MARKER\n{{ rollout_path }}\n{{ rollout_cwd }}\n{{ rollout_git_branch }}\n{{ rollout_contents }}\n",
                encoding="utf-8",
            )
            env_with_tpl = dict(os.environ)
            env_with_tpl["MEMPIPE_TEMPLATES"] = str(custom_tpl)
            env_with_tpl["MEMPIPE_TEMPLATE_DIR"] = str(custom_tpl)
            probe = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    "-c",
                    (
                        "import json, sys; "
                        f"sys.path.insert(0, {str(HERE)!r}); "
                        "import mempipe as M; "
                        "c = M.Config(); "
                        "print(json.dumps({'repo': str(M.REPO), 'tpl': c.templates_dir, 'resolved': str(M._templates_dir(c))}))"
                    ),
                ],
                env=env_with_tpl,
                check=True,
                capture_output=True,
                text=True,
            )
            info = json.loads(probe.stdout.strip())
            self.assertEqual(Path(info["repo"]), HERE / "templates")
            self.assertIsNone(info["tpl"])
            self.assertEqual(Path(info["resolved"]), HERE / "templates")

            with patch.dict(
                os.environ,
                {"MEMPIPE_TEMPLATES": str(custom_tpl), "MEMPIPE_TEMPLATE_DIR": str(custom_tpl)},
            ):
                # Explicit Config.templates_dir works without consulting module-level env.
                prompts: list[str] = []

                def fake_post(url, body, api_key, attempts=3, *, opener=None):
                    for item in body.get("input", []):
                        if item.get("role") == "user":
                            prompts.append("".join(c.get("text", "") for c in item.get("content", [])))
                    return {"output_text": json.dumps({"rollout_summary": "- ok", "rollout_slug": "tpl"})}

                cfg_custom = M.Config(
                    home=Path(tmp) / "h1",
                    base_url="http://127.0.0.1:9999/v1",
                    api_key="k",
                    extract_model="m",
                    templates_dir=custom_tpl,
                )
                conn = M.db(cfg_custom)
                try:
                    with patch.object(agent, "_post_responses", side_effect=fake_post):
                        M._extract(
                            cfg_custom,
                            conn,
                            "t-tpl",
                            [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello"}]}],
                            "/ws",
                            1000,
                            "<t-tpl>",
                        )
                    self.assertEqual(len(prompts), 1)
                    self.assertIn("CUSTOM_TPL_MARKER", prompts[0])
                finally:
                    conn.close()

                # CLI main() parses template dir from env and passes it via Config.templates_dir.
                rollout_file = Path(tmp) / "rollout.jsonl"
                rollout_file.write_text(
                    json.dumps({"type": "session_meta", "timestamp": "2026-12-02T04:00:00Z", "payload": {"id": "t-cli-tpl"}})
                    + "\n"
                    + json.dumps({
                        "type": "response_item",
                        "timestamp": "2026-12-02T04:01:00Z",
                        "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "cli hi"}]},
                    })
                    + "\n",
                    encoding="utf-8",
                )
                cli_home = Path(tmp) / "cli-tpl-home"
                with patch.dict(
                    os.environ,
                    {
                        "MEMPIPE_HOME": str(cli_home),
                        "MEMPIPE_BASE_URL": "http://127.0.0.1:9999/v1",
                        "MEMPIPE_API_KEY": "k",
                        "MEMPIPE_EXTRACT_MODEL": "m",
                        "MEMPIPE_TEMPLATE_DIR": str(custom_tpl),
                    },
                ), patch.object(agent, "_post_responses", side_effect=fake_post), patch.object(
                    sys, "argv", ["mempipe", "extract", str(rollout_file)]
                ):
                    self.assertEqual(M.main(), 0)
                self.assertEqual(len(prompts), 2)
                self.assertIn("CUSTOM_TPL_MARKER", prompts[1])


class P02WorkerHandshakeAndReadOnlyTests(unittest.TestCase):
    def test_ping_init_protocol_version_and_read_only_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            root = home / "memories_v2"
            root.mkdir(parents=True)
            (root / "memory_summary.md").write_text(VALID_SUMMARY, encoding="utf-8")
            # Pre-seed an unrelated git repository inside memories_v2 to prove read_only skips ensure_baseline.
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            (root / ".git" / "custom-user-marker").write_text("keep", encoding="utf-8")

            worker = _WorkerProc(role="read")
            try:
                ping1 = worker.call("ping")
                self.assertTrue(ping1["ok"])
                self.assertEqual(ping1["result"]["protocol_version"], 1)
                self.assertTrue(ping1["result"]["read_only"])
                self.assertFalse(ping1["result"]["initialized"])

                init_res = worker.call("init", {"home": str(home), "version": "v2", "read_only": True})
                self.assertTrue(init_res["ok"], init_res)
                self.assertEqual(init_res["result"]["protocol_version"], 1)
                self.assertTrue(init_res["result"]["read_only"])
                self.assertTrue((root / ".git" / "custom-user-marker").exists())

                ping2 = worker.call("ping")
                self.assertTrue(ping2["ok"])
                self.assertTrue(ping2["result"]["initialized"])
                self.assertEqual(ping2["result"]["protocol_version"], 1)

                listed = worker.call("list", {})
                self.assertTrue(listed["ok"])
                self.assertTrue(any(e["path"] == "memory_summary.md" for e in listed["result"]["entries"]))

                hits = worker.call("search", {"queries": ["rg"]})
                self.assertTrue(hits["ok"])
                self.assertGreaterEqual(len(hits["result"]["matches"]), 1)

                # Write operations must be blocked in read_only mode with config_error.
                denied = worker.call("consolidate", {})
                self.assertFalse(denied["ok"])
                self.assertEqual(denied["code"], "config_error")
            finally:
                rc, stderr_text = worker.close()
            self.assertEqual(rc, 0)
            self.assertNotIn("Traceback", stderr_text)

    def test_read_only_never_creates_or_mutates_sqlite_fixtures(self):
        def table_names(conn: sqlite3.Connection) -> set[str]:
            return {
                r[0]
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }

        with tempfile.TemporaryDirectory() as tmp:
            # 1) 4-table legacy DB (NO stage1_cursors, NO stage1_output_gens)
            home4 = Path(tmp) / "legacy-4-tables"
            home4.mkdir(parents=True)
            db4 = home4 / "memories_v2_1.sqlite"
            raw4 = sqlite3.connect(db4, isolation_level=None)
            try:
                raw4.executescript(
                    """
                    CREATE TABLE stage1_outputs (
                      thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL,
                      raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT,
                      generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER,
                      selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
                      selected_for_phase2_source_updated_at INTEGER);
                    CREATE TABLE jobs (
                      kind TEXT NOT NULL, job_key TEXT NOT NULL, status TEXT NOT NULL,
                      worker_id TEXT, ownership_token TEXT,
                      started_at INTEGER, finished_at INTEGER, lease_until INTEGER, retry_at INTEGER,
                      retry_remaining INTEGER NOT NULL, last_error TEXT,
                      input_watermark INTEGER, last_success_watermark INTEGER,
                      PRIMARY KEY (kind, job_key));
                    CREATE TABLE thread_state (
                      thread_id TEXT PRIMARY KEY,
                      memory_mode TEXT NOT NULL DEFAULT 'enabled');
                    CREATE TABLE consolidation_progress (
                      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                      max_thread_count INTEGER NOT NULL DEFAULT 0);
                    INSERT INTO consolidation_progress (singleton, max_thread_count) VALUES (1, 7);
                    """
                )
                raw4.execute(
                    "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,"
                    "rollout_slug,generated_at) VALUES('t-leg4',1000,'','- leg4','leg4',1000)"
                )
            finally:
                raw4.close()

            expected4 = {"stage1_outputs", "jobs", "thread_state", "consolidation_progress"}
            ro_conn4 = M.db(M.Config(home=home4, read_only=True))
            try:
                self.assertEqual(table_names(ro_conn4), expected4)
                self.assertNotIn("stage1_cursors", table_names(ro_conn4))
                self.assertNotIn("stage1_output_gens", table_names(ro_conn4))
                with self.assertRaises(sqlite3.OperationalError):
                    ro_conn4.execute("INSERT INTO thread_state(thread_id) VALUES('blocked')")
                with self.assertRaises(sqlite3.OperationalError):
                    ro_conn4.execute("CREATE TABLE should_fail (id INTEGER)")
            finally:
                ro_conn4.close()

            ro_eng4 = engine.MemoryEngine(home4, read_only=True)
            try:
                st4 = ro_eng4.status()
                self.assertEqual(st4["read_only"], True)
                self.assertEqual(st4["stage1_rows"], 1)
                self.assertEqual(st4["max_thread_count"], 7)
                self.assertEqual(st4["jobs"], [])
                self.assertEqual(table_names(ro_eng4.conn), expected4)
            finally:
                ro_eng4.close()

            with patch("sys.stdout", io.StringIO()):
                self.assertEqual(M.cmd_status(M.Config(home=home4, read_only=True)), 0)
                # Default read_only=False Config passed to cmd_status and CLI `mempipe status` must stay read-only.
                self.assertEqual(M.cmd_status(M.Config(home=home4)), 0)
                clean_env = {k: v for k, v in os.environ.items() if not k.startswith("MEMPIPE_")}
                with patch.dict(os.environ, clean_env, clear=True), patch.object(
                    sys, "argv", ["mempipe", "--home", str(home4), "status"]
                ):
                    self.assertEqual(M.main(), 0)
            check4 = sqlite3.connect(db4.resolve().as_uri() + "?mode=ro", uri=True)
            try:
                tables4_after = table_names(check4)
                self.assertEqual(tables4_after, expected4)
                self.assertNotIn("stage1_cursors", tables4_after)
                self.assertNotIn("stage1_output_gens", tables4_after)
            finally:
                check4.close()
            self.assertFalse((home4 / "memories_v2_1.sqlite-wal").exists())
            self.assertFalse((home4 / "memories_v2").exists())

            rw_conn4 = M.db(M.Config(home=home4, base_url="http://127.0.0.1:9999/v1", api_key="k"))
            try:
                self.assertIn("stage1_cursors", table_names(rw_conn4))
                self.assertIn("stage1_output_gens", table_names(rw_conn4))
                gen4 = rw_conn4.execute(
                    "SELECT last_gen FROM stage1_output_gens WHERE thread_id='t-leg4'"
                ).fetchone()
                self.assertIsNotNone(gen4)
                self.assertEqual(gen4["last_gen"], 1)
            finally:
                rw_conn4.close()

            # 2) 5-table DB with empty consolidation_progress (0 rows) and NO stage1_output_gens
            home5 = Path(tmp) / "empty-progress-5-tables"
            home5.mkdir(parents=True)
            db5 = home5 / "memories_v2_1.sqlite"
            raw5 = sqlite3.connect(db5, isolation_level=None)
            try:
                raw5.executescript(
                    """
                    CREATE TABLE stage1_outputs (
                      thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL,
                      raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT,
                      generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER,
                      selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
                      selected_for_phase2_source_updated_at INTEGER,
                      needs_sync INTEGER NOT NULL DEFAULT 0,
                      sync_cwd TEXT NOT NULL DEFAULT '',
                      sync_rollout_path TEXT NOT NULL DEFAULT '',
                      output_gen INTEGER NOT NULL DEFAULT 1);
                    CREATE TABLE jobs (
                      kind TEXT NOT NULL, job_key TEXT NOT NULL, status TEXT NOT NULL,
                      worker_id TEXT, ownership_token TEXT,
                      started_at INTEGER, finished_at INTEGER, lease_until INTEGER, retry_at INTEGER,
                      retry_remaining INTEGER NOT NULL, last_error TEXT,
                      input_watermark INTEGER, last_success_watermark INTEGER,
                      PRIMARY KEY (kind, job_key));
                    CREATE TABLE thread_state (
                      thread_id TEXT PRIMARY KEY,
                      memory_mode TEXT NOT NULL DEFAULT 'enabled');
                    CREATE TABLE consolidation_progress (
                      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                      max_thread_count INTEGER NOT NULL DEFAULT 0);
                    CREATE TABLE stage1_cursors (
                      thread_id TEXT PRIMARY KEY,
                      input_sec INTEGER NOT NULL DEFAULT -1,
                      input_ms INTEGER NOT NULL DEFAULT -1,
                      input_seq INTEGER NOT NULL DEFAULT 0,
                      last_success_sec INTEGER NOT NULL DEFAULT 0,
                      last_success_ms INTEGER NOT NULL DEFAULT 0,
                      last_success_seq INTEGER NOT NULL DEFAULT 0,
                      processed_item_count INTEGER NOT NULL DEFAULT 0,
                      processed_item_offset INTEGER NOT NULL DEFAULT 0,
                      has_more INTEGER NOT NULL DEFAULT 0,
                      cursor_schema_v INTEGER NOT NULL DEFAULT 2);
                    """
                )
                raw5.execute(
                    "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,"
                    "rollout_slug,generated_at,output_gen) VALUES('t-leg5',1000,'','- leg5','leg5',1000,4)"
                )
            finally:
                raw5.close()

            ro_conn5 = M.db(M.Config(home=home5, read_only=True))
            try:
                self.assertEqual(ro_conn5.execute("SELECT COUNT(*) FROM consolidation_progress").fetchone()[0], 0)
                self.assertNotIn("stage1_output_gens", table_names(ro_conn5))
                with self.assertRaises(sqlite3.OperationalError):
                    ro_conn5.execute("INSERT INTO consolidation_progress (singleton) VALUES (1)")
            finally:
                ro_conn5.close()

            ro_eng5 = engine.MemoryEngine(home5, read_only=True)
            try:
                st5 = ro_eng5.status()
                self.assertEqual(st5["read_only"], True)
                self.assertEqual(st5["stage1_rows"], 1)
                self.assertEqual(st5["max_thread_count"], 0)
                self.assertEqual(st5["jobs"], [])
                self.assertEqual(ro_eng5.conn.execute("SELECT COUNT(*) FROM consolidation_progress").fetchone()[0], 0)
                self.assertNotIn("stage1_output_gens", table_names(ro_eng5.conn))
            finally:
                ro_eng5.close()

            with patch("sys.stdout", io.StringIO()):
                self.assertEqual(M.cmd_status(M.Config(home=home5, read_only=True)), 0)

            rw_conn5 = M.db(M.Config(home=home5, base_url="http://127.0.0.1:9999/v1", api_key="k"))
            try:
                prog5 = rw_conn5.execute("SELECT singleton, max_thread_count FROM consolidation_progress").fetchall()
                self.assertEqual(len(prog5), 1)
                self.assertEqual((prog5[0]["singleton"], prog5[0]["max_thread_count"]), (1, 0))
                gen5 = rw_conn5.execute(
                    "SELECT last_gen FROM stage1_output_gens WHERE thread_id='t-leg5'"
                ).fetchone()
                self.assertIsNotNone(gen5)
                self.assertEqual(gen5["last_gen"], 4)
            finally:
                rw_conn5.close()

            # 3) Empty home without DB file -> :memory: until writable engine creates DB, then lazy swap
            nonexistent_home = Path(tmp) / "uncreated-home"
            ro_mem_conn = M.db(M.Config(home=nonexistent_home, read_only=True))
            try:
                self.assertFalse(nonexistent_home.exists())
                self.assertFalse((nonexistent_home / "memories_v2_1.sqlite").exists())
                with self.assertRaises(sqlite3.OperationalError):
                    ro_mem_conn.execute("CREATE TABLE t (x INTEGER)")
            finally:
                ro_mem_conn.close()

            empty_home = Path(tmp) / "empty-home"
            ro_eng_empty = engine.MemoryEngine(empty_home, read_only=True)
            try:
                db_empty = empty_home / "memories_v2_1.sqlite"
                self.assertFalse(db_empty.exists())
                self.assertEqual(
                    ro_eng_empty.status(),
                    {
                        "version": "v2",
                        "root": str(ro_eng_empty.cfg.root),
                        "read_only": True,
                        "stage1_rows": 0,
                        "max_thread_count": 0,
                        "jobs": [],
                    },
                )
                self.assertFalse(db_empty.exists())
                with patch("sys.stdout", io.StringIO()):
                    self.assertEqual(M.cmd_status(M.Config(home=empty_home, read_only=True)), 0)
                self.assertFalse(db_empty.exists())

                rw_eng = engine.MemoryEngine(empty_home, base_url="http://127.0.0.1:9999/v1", api_key="k")
                try:
                    with M.tx(rw_eng.conn):
                        rw_eng.conn.execute(
                            "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,generated_at) "
                            "VALUES('t-after',1000,'r','- after',1000)"
                        )
                finally:
                    rw_eng.close()

                self.assertTrue(db_empty.exists())
                st_swapped = ro_eng_empty.status()
                self.assertEqual(st_swapped["stage1_rows"], 1)
                self.assertEqual(st_swapped["max_thread_count"], 0)
                self.assertEqual(st_swapped["jobs"], [])
                self.assertTrue(st_swapped["read_only"])
                with self.assertRaises(sqlite3.OperationalError):
                    ro_eng_empty.conn.execute("DELETE FROM stage1_outputs")
            finally:
                ro_eng_empty.close()

    def test_read_only_engine_zero_mkdir_on_permission_error_and_empty_retrieval(self):
        with tempfile.TemporaryDirectory() as tmp:
            denied_home = Path(tmp) / "denied-home"
            mkdir_calls = 0

            def deny_mkdir(self_path, *args, **kwargs):
                nonlocal mkdir_calls
                mkdir_calls += 1
                raise PermissionError("denied")

            clean_env = {k: v for k, v in os.environ.items() if not k.startswith("MEMPIPE_")}
            with patch.object(Path, "mkdir", deny_mkdir):
                ro_eng = engine.MemoryEngine(denied_home, read_only=True)
                try:
                    self.assertEqual(mkdir_calls, 0)
                    self.assertFalse(denied_home.exists())
                    self.assertIs(ro_eng.status()["read_only"], True)
                    listed = ro_eng.list()
                    self.assertEqual(listed.entries, [])
                    self.assertIsNone(listed.next_cursor)
                    self.assertFalse(listed.truncated)
                    searched = ro_eng.search(["x"])
                    self.assertEqual(searched.matches, [])
                    self.assertIsNone(searched.next_cursor)
                    self.assertFalse(searched.truncated)
                    self.assertEqual(ro_eng.summary(), "")
                    self.assertEqual(ro_eng.inject_block(), "")
                    with self.assertRaises(retrieval.RetrievalError):
                        ro_eng.list("missing-subdir")
                    with self.assertRaises(retrieval.RetrievalError):
                        ro_eng.search(["x"], path="missing-subdir")
                    with self.assertRaises(retrieval.RetrievalError):
                        ro_eng.list(cursor="1")
                    with self.assertRaises(retrieval.RetrievalError):
                        ro_eng.search(["x"], cursor="1")
                finally:
                    ro_eng.close()

                with patch("sys.stdout", io.StringIO()):
                    self.assertEqual(M.cmd_status(M.Config(home=denied_home)), 0)
                    with patch.dict(os.environ, clean_env, clear=True), patch.object(
                        sys, "argv", ["mempipe", "--home", str(denied_home), "status"]
                    ):
                        self.assertEqual(M.main(), 0)

                self.assertEqual(mkdir_calls, 0)
                self.assertFalse(denied_home.exists())



class P05BaselineGitProtectionTests(unittest.TestCase):
    def _init_user_repo(self, root: Path) -> str:
        root.mkdir(parents=True, exist_ok=True)
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(
            GIT_AUTHOR_NAME="User",
            GIT_AUTHOR_EMAIL="user@example.com",
            GIT_COMMITTER_NAME="User",
            GIT_COMMITTER_EMAIL="user@example.com",
        )
        subprocess.run(["git", "init", "-q"], cwd=root, env=env, check=True)
        (root / "user_notes.txt").write_text("user repo content\n", encoding="utf-8")
        subprocess.run(["git", "add", "user_notes.txt"], cwd=root, env=env, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "user commit"], cwd=root, env=env, check=True)
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, env=env, check=True, capture_output=True, text=True)
        return head.stdout.strip()

    def test_unrelated_git_is_preserved_and_raises_conflict_on_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            root = home / "memories_v2"
            head_sha = self._init_user_repo(root)
            (root / ".git" / "user-sentinel").write_text("must-survive", encoding="utf-8")

            # Read-only engine must succeed without touching .git.
            ro_eng = engine.MemoryEngine(home, read_only=True)
            try:
                self.assertTrue(ro_eng.status()["read_only"])
                self.assertEqual((root / ".git" / "user-sentinel").read_text(), "must-survive")
            finally:
                ro_eng.close()

            # Write operations on baseline / write engine must raise BaselineConflictError and preserve .git.
            for fn in (
                lambda: baseline.ensure_baseline(root),
                lambda: baseline.reset_baseline(root),
                lambda: baseline.diff_since_baseline(root),
                lambda: engine.MemoryEngine(home, read_only=False, base_url="http://127.0.0.1:9999/v1", api_key="k"),
            ):
                with self.assertRaises(baseline.BaselineConflictError):
                    fn()
                self.assertEqual((root / ".git" / "user-sentinel").read_text(), "must-survive")
                self.assertFalse((root / ".codex-baseline").exists())
                cur_sha = subprocess.run(
                    ["git", "rev-parse", "HEAD"],
                    cwd=root,
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()
                self.assertEqual(cur_sha, head_sha)

    def test_git_file_worktree_without_owner_is_also_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "memories_v2"
            root.mkdir(parents=True)
            git_file = root / ".git"
            git_file.write_text("gitdir: /some/external/repo\n", encoding="utf-8")
            with self.assertRaises(baseline.BaselineConflictError):
                baseline.ensure_baseline(root)
            self.assertTrue(git_file.is_file())
            self.assertEqual(git_file.read_text(), "gitdir: /some/external/repo\n")

    def test_owned_marker_written_and_corrupted_owned_baseline_recovers_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "memories_v2"
            self.assertTrue(baseline.ensure_baseline(root))
            self.assertTrue((root / ".git" / baseline.OWNER_MARKER).is_file())
            self.assertFalse(baseline.ensure_baseline(root))

            # Corrupt owned baseline HEAD -> must recover via staging directory.
            (root / ".git" / "HEAD").write_text("corrupted-head\n", encoding="utf-8")
            self.assertTrue(baseline.ensure_baseline(root))
            self.assertTrue((root / ".git" / baseline.OWNER_MARKER).is_file())
            self.assertFalse(any(p.name.startswith(baseline.STAGING_PREFIX) for p in root.iterdir()))

            # Legacy marker compatibility (.codex-baseline / codex-baseline-version)
            (root / ".git" / baseline.OWNER_MARKER).unlink()
            (root / ".git" / ".codex-baseline").write_text("legacy", encoding="utf-8")
            self.assertFalse(baseline.ensure_baseline(root))
            self.assertTrue((root / ".git" / baseline.OWNER_MARKER).is_file())

            # If staged validation fails, existing owned .git must remain intact.
            (root / ".git" / "survive-check").write_text("alive", encoding="utf-8")
            with patch.object(baseline, "_validate_staged_baseline", side_effect=RuntimeError("stage bad")):
                with self.assertRaises(RuntimeError):
                    baseline.reset_baseline(root)
            self.assertEqual((root / ".git" / "survive-check").read_text(), "alive")

    def test_tx_crash_recovery_between_renames_and_external_git_protection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "memories_v2"
            self.assertTrue(baseline.ensure_baseline(root))
            (root / "note.md").write_text("hello baseline\n", encoding="utf-8")

            # Simulate real abrupt process termination (os._exit) right between the two os.replace calls!
            crash_script = (
                "import os, sys\n"
                "from pathlib import Path\n"
                f"sys.path.insert(0, {str(HERE)!r})\n"
                "import baseline\n"
                "orig = os.replace\n"
                "calls = {'n': 0}\n"
                "def crash_on_second_git_swap(src, dst, *a, **k):\n"
                "    if Path(dst).name == '.git' or Path(src).name == '.git':\n"
                "        calls['n'] += 1\n"
                "        if calls['n'] == 2:\n"
                "            os._exit(42)\n"
                "    return orig(src, dst, *a, **k)\n"
                "os.replace = crash_on_second_git_swap\n"
                f"baseline.reset_baseline(Path({str(root)!r}))\n"
            )
            proc = subprocess.run([sys.executable, "-B", "-c", crash_script], capture_output=True, text=True)
            self.assertEqual(proc.returncode, 42)
            self.assertFalse((root / ".git").exists(), "live .git should be absent mid-swap")
            tx_file = root / baseline.TX_FILE
            self.assertTrue(tx_file.is_file(), "tx state file must exist mid-swap")
            tx_data = json.loads(tx_file.read_text(encoding="utf-8"))
            self.assertEqual(set(tx_data.keys()), {"stage", "staging", "backup", "owner"})
            self.assertEqual(tx_data["owner"], baseline.OWNER_VALUE)

            # Next ensure_baseline must recover valid HEAD + owner marker and clean staging/tx files!
            self.assertTrue(baseline.ensure_baseline(root))
            self.assertTrue((root / ".git" / baseline.OWNER_MARKER).is_file())
            self.assertFalse(tx_file.exists())
            self.assertFalse(any(p.name.startswith(baseline.STAGING_PREFIX) for p in root.iterdir()))
            head = subprocess.run(
                ["git", "rev-parse", "--verify", "HEAD"],
                cwd=root,
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            self.assertTrue(len(head) >= 7)

            # Also verify recovery falls back to backup if staging is corrupt/missing.
            stage_tmp = root / f"{baseline.STAGING_PREFIX}corrupt"
            stage_tmp.mkdir()
            (stage_tmp / ".git").mkdir()
            (stage_tmp / ".git" / "HEAD").write_text("broken\n", encoding="utf-8")
            backup_git = stage_tmp / "old_git"
            os.replace(root / ".git", backup_git)
            tx_file.write_text(json.dumps({
                "stage": "moving_new",
                "staging": f"{stage_tmp.name}/.git",
                "backup": f"{stage_tmp.name}/old_git",
                "owner": baseline.OWNER_VALUE,
            }), encoding="utf-8")
            self.assertTrue(baseline.ensure_baseline(root))
            self.assertTrue((root / ".git" / baseline.OWNER_MARKER).is_file())
            self.assertFalse(tx_file.exists())
            self.assertFalse(stage_tmp.exists())

        # Even if a .reverie-baseline-tx.json exists alongside an unowned external .git or worktree file,
        # ensure_baseline must NEVER touch external .git and must raise BaselineConflictError.
        with tempfile.TemporaryDirectory() as tmp2:
            ext_root = Path(tmp2) / "ext_memories"
            ext_sha = self._init_user_repo(ext_root)
            (ext_root / ".git" / "user-sentinel").write_text("keep-me", encoding="utf-8")
            (ext_root / baseline.TX_FILE).write_text(json.dumps({
                "stage": "moving_new",
                "staging": ".reverie-baseline-tmp-x/.git",
                "backup": ".reverie-baseline-tmp-x/old_git",
                "owner": baseline.OWNER_VALUE,
            }), encoding="utf-8")
            with self.assertRaises(baseline.BaselineConflictError):
                baseline.ensure_baseline(ext_root)
            self.assertEqual((ext_root / ".git" / "user-sentinel").read_text(), "keep-me")
            cur_sha = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=ext_root, check=True, capture_output=True, text=True
            ).stdout.strip()
            self.assertEqual(cur_sha, ext_sha)

    def test_reset_second_tx_write_failure_preserves_dual_recovery_candidates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "memories_v2"
            self.assertTrue(baseline.ensure_baseline(root))
            (root / "note.md").write_text("before second tx fail\n", encoding="utf-8")

            orig_write_tx = baseline._write_tx_file
            calls = {"n": 0}

            def fail_on_second_tx(tx_path, data):
                calls["n"] += 1
                if calls["n"] == 2:
                    raise OSError("simulated 2nd _write_tx_file failure")
                return orig_write_tx(tx_path, data)

            with patch.object(baseline, "_write_tx_file", side_effect=fail_on_second_tx):
                with self.assertRaises(OSError):
                    baseline.reset_baseline(root)

            # Both candidates in staging dir AND tx file must remain intact after failure!
            self.assertFalse(os.path.lexists(root / ".git"))
            tx_file = root / baseline.TX_FILE
            self.assertTrue(tx_file.is_file())
            stage_dirs = [p for p in root.iterdir() if p.name.startswith(baseline.STAGING_PREFIX)]
            self.assertEqual(len(stage_dirs), 1)
            self.assertTrue((stage_dirs[0] / ".git" / "HEAD").is_file())
            self.assertTrue((stage_dirs[0] / "old_git" / "HEAD").is_file())

            # Restart recovery restores a valid owned baseline and cleans staging/tx state.
            self.assertTrue(baseline.ensure_baseline(root))
            self.assertTrue((root / ".git" / baseline.OWNER_MARKER).is_file())
            self.assertFalse(tx_file.exists())
            self.assertFalse(any(p.name.startswith(baseline.STAGING_PREFIX) for p in root.iterdir()))
            head = subprocess.run(
                ["git", "rev-parse", "--verify", "HEAD"],
                cwd=root,
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            self.assertTrue(len(head) >= 7)

            # Repeat: if the new staging candidate is ALSO damaged after 2nd tx write failure,
            # recovery must fall back to old_git and still restore a valid HEAD.
            calls["n"] = 0
            with patch.object(baseline, "_write_tx_file", side_effect=fail_on_second_tx):
                with self.assertRaises(OSError):
                    baseline.reset_baseline(root)
            stage_dirs2 = [p for p in root.iterdir() if p.name.startswith(baseline.STAGING_PREFIX)]
            self.assertEqual(len(stage_dirs2), 1)
            (stage_dirs2[0] / ".git" / "HEAD").write_text("broken\n", encoding="utf-8")
            self.assertTrue(baseline.ensure_baseline(root))
            head2 = subprocess.run(
                ["git", "rev-parse", "--verify", "HEAD"],
                cwd=root,
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            self.assertTrue(len(head2) >= 7)


class P14ZeroSensitiveLeakTests(unittest.TestCase):
    def test_agent_read_transcript_logs_length_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            canary = "SUPER_SECRET_MEMORY_PHRASE_42"
            (root / "notes.md").write_text(canary, encoding="utf-8")
            cfg = type("C", (), {"version": "v2", "base_url": "http://127.0.0.1:9999/v1", "api_key": "k"})()
            actions = iter([
                {"action": "read", "thought": "reading notes", "path": "notes.md", "content": None},
                {"action": "write", "thought": f"summarizing {canary}", "path": "memory_summary.md", "content": VALID_SUMMARY},
                {"action": "done", "thought": f"finished {canary}", "path": None, "content": None},
            ])
            with patch.object(agent, "_call", side_effect=lambda *a, **k: next(actions)):
                tr = agent.run_agent(cfg, root, "", "", "m")
            serialized = json.dumps(tr.actions, ensure_ascii=False)
            self.assertIn(f"read {len(canary)} chars", serialized)
            self.assertNotIn(canary, serialized)

    def test_phase2_failure_logs_and_db_omit_memory_and_upstream_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            mem_canary = "PRIVATE_MEMORY_CANARY_987"
            err_canary = "SENSITIVE_UPSTREAM_BODY_654"
            cfg = M.Config(home=home, base_url="http://127.0.0.1:9999/v1", api_key="sk-secret1234567890abcdef")
            conn = M.db(cfg)
            wm = int(time.time()) - 60
            try:
                tok = M.claim_stage1(conn, "t-leak", wm)[1]
                M.mark_stage1_succeeded(conn, "t-leak", tok, wm, "", f"- {mem_canary}", "leak-slug")
            finally:
                conn.close()

            def fail_agent(c, r, dev, goal, model):
                tr = agent.Transcript()
                tr.add("read", "rollout_summaries/x.md", True, "read 25 chars")
                err = agent.AgentRunError(f"boom {err_canary} {mem_canary}")
                err.transcript = tr
                raise err

            stderr_buf = io.StringIO()
            with patch.object(agent, "run_agent", side_effect=fail_agent), patch("sys.stderr", stderr_buf):
                rc = M.phase2(cfg)
            self.assertEqual(rc, 1)
            conn = M.db(cfg)
            try:
                last_err = conn.execute("SELECT last_error FROM jobs WHERE kind=?", (M.PHASE2,)).fetchone()[0]
            finally:
                conn.close()
            self.assertIn("actions=1", last_err)
            self.assertIn("stage=agent", last_err)
            self.assertNotIn(mem_canary, last_err)
            self.assertNotIn(err_canary, last_err)
            self.assertNotIn(mem_canary, stderr_buf.getvalue())
            self.assertNotIn(err_canary, stderr_buf.getvalue())

    def test_worker_returns_stable_codes_without_tracebacks_or_memory_leaks(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            worker = _WorkerProc(role="write")
            try:
                # Write worker init with empty base_url must fail with config_error before creating disk state.
                empty_init = worker.call("init", {"home": str(home), "version": "v2", "base_url": ""})
                self.assertFalse(empty_init["ok"])
                self.assertEqual(empty_init["code"], "config_error")
                self.assertFalse((home / "memories_v2_1.sqlite").exists())

                ro_init = worker.call("init", {"home": str(home), "version": "v2", "read_only": True})
                self.assertTrue(ro_init["ok"])

                # 1. retrieval_error
                r_err = worker.call("read", {"path": "../secret"})
                self.assertFalse(r_err["ok"])
                self.assertEqual(r_err["code"], "retrieval_error")

                # 2. config_error (write operation in read_only mode)
                c_err = worker.call("consolidate", {})
                self.assertFalse(c_err["ok"])
                self.assertEqual(c_err["code"], "config_error")

                # 3. worker_error (invalid json / unknown method)
                bad_json = worker.send_raw_line("{not-json-SENSITIVE_INPUT")
                self.assertFalse(bad_json["ok"])
                self.assertEqual(bad_json["code"], "worker_error")
                self.assertNotIn("SENSITIVE_INPUT", bad_json["error"])

                unk = worker.call("nonexistent_method", {})
                self.assertFalse(unk["ok"])
                self.assertEqual(unk["code"], "worker_error")

                # 4. upstream_error against local HTTP server returning 401 with sensitive body
                from http.server import BaseHTTPRequestHandler, HTTPServer

                class _FailHandler(BaseHTTPRequestHandler):
                    def do_POST(self):
                        self.send_response(401)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(b'{"error":"UPSTREAM_SENSITIVE_KEY_LEAK_XYZ"}')

                    def log_message(self, *args):
                        return

                srv = HTTPServer(("127.0.0.1", 0), _FailHandler)
                t = threading.Thread(target=srv.serve_forever, daemon=True)
                t.start()
                try:
                    up_init = worker.call(
                        "init",
                        {"home": str(home), "version": "v2", "base_url": f"http://127.0.0.1:{srv.server_port}/v1", "api_key": "k"},
                    )
                    self.assertTrue(up_init["ok"])
                    up_err = worker.call(
                        "record_payload",
                        {
                            "payload": {
                                "thread_id": "t-up-err",
                                "updated_at": int(time.time()),
                                "items": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "MEMORY_SECRET_ABC"}]}],
                            }
                        },
                    )
                    # record_payload catches upstream error in MemoryEngine.record -> outcome='error' with safe stage/exc detail
                    self.assertTrue(up_err["ok"])
                    self.assertEqual(up_err["result"]["outcome"], "error")
                    self.assertNotIn("UPSTREAM_SENSITIVE_KEY_LEAK_XYZ", json.dumps(up_err))
                    self.assertNotIn("MEMORY_SECRET_ABC", json.dumps(up_err))
                finally:
                    srv.shutdown()
                    srv.server_close()
                    t.join(timeout=2)
            finally:
                rc, stderr_text = worker.close()
            self.assertEqual(rc, 0)
            self.assertNotIn("Traceback", stderr_text)
            self.assertNotIn("SENSITIVE_INPUT", stderr_text)
            self.assertNotIn("UPSTREAM_SENSITIVE_KEY_LEAK_XYZ", stderr_text)
            self.assertNotIn("MEMORY_SECRET_ABC", stderr_text)


class P15StrictSseAndHttpRetryTests(unittest.TestCase):
    def _make_sse_resp(self, chunks: list[bytes]):
        class Resp:
            headers = {"Content-Type": "text/event-stream; charset=utf-8"}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def __iter__(self):
                return iter(chunks)

        return Resp()

    def test_crlf_multiline_data_comments_and_terminal_event(self):
        chunks = [
            b": keepalive\r\n\r\n",
            b'data: {"type":"response.output_text.delta",\r',
            b'\n',
            b'data: "delta":"hello "}\r\n\r\n',
            b'data: {"type":"response.output_text.delta","delta":"world"}\n\n',
            b'data: {"type":"response.done","response":{"status":"completed"}}\r\n\r\n',
            b"data: [DONE]\r\n\r\n",
        ]
        with patch.object(agent.urllib.request, "urlopen", return_value=self._make_sse_resp(chunks)):
            out = M._post_responses("http://127.0.0.1:9999/v1/responses", {"model": "m"}, "k", attempts=1)
        self.assertEqual(out["output_text"], "hello world")

    def test_explicit_failure_and_truncated_eof_never_accept_partial_deltas(self):
        # 1. Explicit response.failed after deltas -> immediate failure
        failed_chunks = [
            b'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
            b'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"SECRET_UPSTREAM"}}}\n\n',
        ]
        with patch.object(agent.urllib.request, "urlopen", return_value=self._make_sse_resp(failed_chunks)) as mock_open:
            with self.assertRaises(agent.UpstreamError) as ctx:
                agent._post_responses("http://127.0.0.1:9999/v1/responses", {"model": "m"}, "k", attempts=3)
            self.assertEqual(mock_open.call_count, 1)
            self.assertNotIn("SECRET_UPSTREAM", str(ctx.exception))

        # 2. Truncated EOF after deltas (no response.completed) -> fails
        eof_chunks = [b'data: {"type":"response.output_text.delta","delta":"partial"}\n\n']
        with patch.object(agent.urllib.request, "urlopen", side_effect=lambda *a, **k: self._make_sse_resp(eof_chunks)), \
             patch.object(agent.time, "sleep"):
            with self.assertRaises(agent.UpstreamError):
                agent._post_responses("http://127.0.0.1:9999/v1/responses", {"model": "m"}, "k", attempts=2)

        # 3. [DONE] without response.completed -> fails
        done_only = [
            b'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
            b"data: [DONE]\n\n",
        ]
        with patch.object(agent.urllib.request, "urlopen", return_value=self._make_sse_resp(done_only)):
            with self.assertRaises(agent.UpstreamError):
                agent._post_responses("http://127.0.0.1:9999/v1/responses", {"model": "m"}, "k", attempts=1)

    def test_http_error_classification_permanent_4xx_vs_retryable(self):
        for code in (400, 401, 403, 404, 422):
            err = urllib.error.HTTPError("http://x", code, "Bad", {}, io.BytesIO(b"SECRET_BODY_4XX"))
            with patch.object(agent.urllib.request, "urlopen", side_effect=err) as mock_open, \
                 patch.object(agent.time, "sleep") as mock_sleep:
                with self.assertRaises(agent.UpstreamError) as ctx:
                    agent._post_responses("http://127.0.0.1:9999/v1/responses", {"model": "m"}, "k", attempts=3)
                self.assertEqual(mock_open.call_count, 1, f"HTTP {code} must not retry")
                self.assertEqual(mock_sleep.call_count, 0)
                self.assertEqual(ctx.exception.status, code)
                self.assertNotIn("SECRET_BODY_4XX", str(ctx.exception))

        for code in (408, 429, 500, 502, 503):
            calls = {"n": 0}
            ok_resp = self._make_sse_resp([
                b'data: {"type":"response.output_text.delta","delta":"recovered"}\n\n',
                b'data: {"type":"response.completed"}\n\n',
            ])

            def fake_open(*a, **k):
                calls["n"] += 1
                if calls["n"] < 3:
                    raise urllib.error.HTTPError("http://x", code, "Retryable", {}, io.BytesIO(b"temp"))
                return ok_resp

            with patch.object(agent.urllib.request, "urlopen", side_effect=fake_open), \
                 patch.object(agent.time, "sleep") as mock_sleep:
                out = agent._post_responses("http://127.0.0.1:9999/v1/responses", {"model": "m"}, "k", attempts=3)
            self.assertEqual(out["output_text"], "recovered")
            self.assertEqual(calls["n"], 3)
            self.assertEqual(mock_sleep.call_count, 2)


class P16WalHeartbeatAtomicLockTests(unittest.TestCase):
    def test_wal_mode_and_synchronous_normal(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = M.Config(home=Path(tmp))
            conn = M.db(cfg)
            try:
                jm = conn.execute("PRAGMA journal_mode").fetchone()[0].lower()
                sync = int(conn.execute("PRAGMA synchronous").fetchone()[0])
                self.assertEqual(jm, "wal")
                self.assertEqual(sync, 1)
            finally:
                conn.close()

    def test_phase2_heartbeat_uses_separate_thread_and_separate_connection(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            cfg = M.Config(home=home, base_url="http://127.0.0.1:9999/v1", api_key="k")
            conn = M.db(cfg)
            wm = int(time.time()) - 60
            try:
                tok = M.claim_stage1(conn, "t-hb", wm)[1]
                M.mark_stage1_succeeded(conn, "t-hb", tok, wm, "", "- pref", "hb")
            finally:
                conn.close()

            main_tid = threading.get_ident()
            beat_threads: list[int] = []
            beat_conns: list[int] = []
            orig_hb = M.heartbeat_phase2

            def spy_hb(hb_conn, token, lease=3600):
                tid = threading.get_ident()
                if tid != main_tid:
                    beat_threads.append(tid)
                    beat_conns.append(id(hb_conn))
                return orig_hb(hb_conn, token, lease=lease)

            def slow_agent(c, r, dev, goal, model):
                time.sleep(0.18)
                agent.atomic_write_text(r / "memory_summary.md", VALID_SUMMARY)
                return agent.Transcript([{"action": "done", "path": None, "ok": True, "detail": "accepted"}])

            created_conns: list[sqlite3.Connection] = []
            orig_db = M.db

            def spy_db(c):
                opened = orig_db(c)
                created_conns.append(opened)
                return opened

            with patch.object(M, "PHASE2_HEARTBEAT_SEC", 0.04), \
                 patch.object(M, "heartbeat_phase2", side_effect=spy_hb), \
                 patch.object(M, "db", side_effect=spy_db), \
                 patch.object(agent, "run_agent", side_effect=slow_agent):
                rc = M.phase2(cfg)
            self.assertEqual(rc, 0)
            self.assertGreaterEqual(len(beat_threads), 1)
            self.assertTrue(all(tid != main_tid for tid in beat_threads))
            self.assertEqual(len(created_conns), 1)
            self.assertTrue(all(cid != id(created_conns[0]) for cid in beat_conns))
            with self.assertRaises(sqlite3.ProgrammingError):
                created_conns[0].execute("SELECT 1")
            # All heartbeat threads must be joined before phase2 returns.
            alive_hb = [t for t in threading.enumerate() if t.name == "mempipe-phase2-heartbeat" and t.is_alive()]
            self.assertEqual(alive_hb, [])

    def test_phase2_failure_preserves_last_valid_memory_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            cfg = M.Config(home=home, base_url="http://127.0.0.1:9999/v1", api_key="k")
            cfg.root.mkdir(parents=True, exist_ok=True)
            (cfg.root / "memory_summary.md").write_text(VALID_SUMMARY, encoding="utf-8")
            conn = M.db(cfg)
            wm = int(time.time()) - 60
            try:
                tok = M.claim_stage1(conn, "t-atom", wm)[1]
                M.mark_stage1_succeeded(conn, "t-atom", tok, wm, "", "- new note", "atom")
            finally:
                conn.close()

            def corrupt_agent(c, r, dev, goal, model):
                (r / "memory_summary.md").write_text("CORRUPTED SUMMARY WITHOUT HEADINGS", encoding="utf-8")
                return agent.Transcript([{"action": "write", "path": "memory_summary.md", "ok": True, "detail": "wrote"}])

            with patch.object(agent, "run_agent", side_effect=corrupt_agent):
                rc = M.phase2(cfg)
            self.assertEqual(rc, 1)
            # Published summary must remain untouched!
            self.assertEqual((cfg.root / "memory_summary.md").read_text(encoding="utf-8"), VALID_SUMMARY)

    def test_phase1_sync_waits_on_workspace_lock_and_writes_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            cfg = M.Config(home=home, base_url="http://127.0.0.1:9999/v1", api_key="k")
            cfg.root.mkdir(parents=True, exist_ok=True)
            conn = M.db(cfg)
            wm = int(time.time()) - 60
            try:
                tok = M.claim_stage1(conn, "t-lock", wm)[1]
                M.mark_stage1_succeeded(conn, "t-lock", tok, wm, "", "- locked note", "lock")

                acquired = threading.Event()
                finished = threading.Event()
                lock_path = cfg.root.with_suffix(".lock")

                def holder():
                    with baseline.file_lock(lock_path, blocking=True):
                        acquired.set()
                        time.sleep(0.15)

                t = threading.Thread(target=holder)
                t.start()
                self.assertTrue(acquired.wait(timeout=2))

                t0 = time.monotonic()
                M.update_state_and_sync(cfg, conn, "t-lock", "<t-lock>", "/ws")
                elapsed = time.monotonic() - t0
                finished.set()
                t.join(timeout=2)

                self.assertGreaterEqual(elapsed, 0.1)
                self.assertTrue(cfg.state_path.exists())
                rollout_files = list((cfg.root / "rollout_summaries").glob("*.md"))
                self.assertEqual(len(rollout_files), 1)
                # Ensure no leftover .tmp files
                self.assertFalse(any(".tmp." in p.name for p in home.rglob("*")))
            finally:
                conn.close()


class P110LongSessionAndSameSecondTests(unittest.TestCase):
    def _mock_responses_server(self, prompts_seen: list[str], reply_fn):
        def fake_post(url, body, api_key, attempts=3, *, opener=None):
            user_txt = ""
            for item in body.get("input", []):
                if item.get("role") == "user":
                    user_txt = "".join(c.get("text", "") for c in item.get("content", []))
            prompts_seen.append(user_txt)
            return {"output_text": json.dumps(reply_fn(user_txt))}

        return patch.object(agent, "_post_responses", side_effect=fake_post)

    def test_same_second_updates_are_not_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            prompts: list[str] = []
            eng = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
            try:
                ev1 = [
                    {"type": "session", "id": "s-same-sec", "cwd": "/ws", "createdAt": 1796174700000},
                    {"type": "user/message", "time": 1796174727100, "data": {"source": {"kind": "user"}, "content": [{"type": "text", "text": "PREF_ONE_100MS"}]}},
                ]
                ev2 = ev1 + [
                    {"type": "user/message", "time": 1796174727400, "data": {"source": {"kind": "user"}, "content": [{"type": "text", "text": "PREF_TWO_400MS"}]}},
                ]
                ev3 = ev2 + [
                    {"type": "user/message", "time": 1796174727400, "data": {"source": {"kind": "user"}, "content": [{"type": "text", "text": "PREF_THREE_SAME_MS"}]}},
                ]
                with self._mock_responses_server(prompts, lambda u: {"rollout_summary": "- pref", "rollout_slug": "same-sec"}):
                    r1 = eng.record(adapter.from_dsh_v4_events(ev1))
                    r2 = eng.record(adapter.from_dsh_v4_events(ev2))
                    r2_dup = eng.record(adapter.from_dsh_v4_events(ev2))
                    r3 = eng.record(adapter.from_dsh_v4_events(ev3))

                self.assertEqual(r1["outcome"], "Claimed")
                self.assertEqual(r2["outcome"], "Claimed")
                self.assertEqual(r2_dup["outcome"], "SkippedUpToDate")
                self.assertEqual(r3["outcome"], "Claimed")
                self.assertEqual(len(prompts), 3)
                self.assertIn("PREF_TWO_400MS", prompts[1])
                self.assertIn("PREF_THREE_SAME_MS", prompts[2])
            finally:
                eng.close()

    def test_long_session_sequential_windows_no_middle_skip_and_merge_summaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            prompts: list[str] = []

            base_ms = (int(time.time()) - 3600) * 1000
            events = [{"type": "session", "id": "s-long-30", "cwd": "/ws", "createdAt": base_ms}]
            for i in range(30):
                events.append({
                    "type": "user/message",
                    "seq": i + 1,
                    "time": base_ms + 1000 + i * 100,
                    "data": {
                        "source": {"kind": "user"},
                        "content": [{"type": "text", "text": f"MARKER_{i:02d}_" + ("X" * 90)}],
                    },
                })
            payload = adapter.from_dsh_v4_events(events)

            def reply_fn(user_txt: str) -> dict:
                import re as _re
                found = sorted(set(_re.findall(r"MARKER_\d{2}", user_txt)))
                return {
                    "rollout_summary": "\n".join(f"- {m}" for m in found),
                    "rollout_slug": "long-30",
                }

            with self._mock_responses_server(prompts, reply_fn):
                eng1 = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng1.cfg.rollout_token_limit = 160  # 640 chars budget -> ~5 items per window, ~6 windows total
                try:
                    # Window 1
                    r1 = eng1.record(payload)
                    self.assertEqual(r1["outcome"], "Claimed")
                    cnt1, off1, more1 = M._get_stage1_cursor(eng1.conn, "s-long-30")
                    self.assertGreater(cnt1, 0)
                    self.assertLess(cnt1, 30)
                    self.assertEqual(off1, 0)
                    self.assertTrue(more1)
                    # Source watermark must NOT be advanced to end while has_more=True.
                    row1 = eng1.conn.execute(
                        "SELECT source_updated_at, rollout_summary FROM stage1_outputs WHERE thread_id='s-long-30'"
                    ).fetchone()
                    self.assertLess(row1["source_updated_at"], payload["updated_at"])

                    # Window 2 with identical payload must NOT return SkippedUpToDate!
                    r2 = eng1.record(payload)
                    self.assertEqual(r2["outcome"], "Claimed")
                    cnt2, _, more2 = M._get_stage1_cursor(eng1.conn, "s-long-30")
                    self.assertGreater(cnt2, cnt1)
                    self.assertTrue(more2)
                finally:
                    eng1.close()

                # Simulate process restart + transient failure on Window 3 (cursor must stay at cnt2!).
                eng_fail = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng_fail.cfg.rollout_token_limit = 160
                try:
                    with patch.object(agent, "_post_responses", side_effect=agent.UpstreamError("temp", status=503)):
                        r_fail = eng_fail.record(payload)
                    self.assertEqual(r_fail["outcome"], "error")
                    cnt_after_fail, _, more_after_fail = M._get_stage1_cursor(eng_fail.conn, "s-long-30")
                    self.assertEqual(cnt_after_fail, cnt2)
                    self.assertTrue(more_after_fail)
                    # Immediate retry hits backoff; clear retry_at to simulate backoff elapsed without changing payload.
                    self.assertEqual(eng_fail.record(payload)["outcome"], "SkippedRetryBackoff")
                    with M.tx(eng_fail.conn):
                        eng_fail.conn.execute("UPDATE jobs SET retry_at=0 WHERE job_key='s-long-30'")
                finally:
                    eng_fail.close()

                # Resume after another restart until all 30 items are completed.
                eng2 = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng2.cfg.rollout_token_limit = 160
                try:
                    for _ in range(20):
                        res = eng2.record(payload)
                        if res["outcome"] == "SkippedUpToDate":
                            break
                        self.assertEqual(res["outcome"], "Claimed")
                    else:
                        self.fail("30-item session did not finish within 20 windows")

                    # Replay after full completion returns SkippedUpToDate with zero extra LLM calls.
                    n_prompts_before = len(prompts)
                    self.assertEqual(eng2.record(payload)["outcome"], "SkippedUpToDate")
                    self.assertEqual(len(prompts), n_prompts_before)

                    cnt_final, off_final, more_final = M._get_stage1_cursor(eng2.conn, "s-long-30")
                    self.assertEqual((cnt_final, off_final, more_final), (30, 0, False))
                    final_row = eng2.conn.execute(
                        "SELECT source_updated_at, rollout_summary FROM stage1_outputs WHERE thread_id='s-long-30'"
                    ).fetchone()
                    self.assertEqual(final_row["source_updated_at"], payload["updated_at"])

                    # Verify EVERY marker 00..29 was seen by the model AND preserved in merged summary & sidecar!
                    all_prompt_text = "\n".join(prompts)
                    summary_files = list((eng2.cfg.root / "rollout_summaries").glob("*.md"))
                    self.assertEqual(len(summary_files), 1)
                    sidecar_text = summary_files[0].read_text(encoding="utf-8")
                    for i in range(30):
                        m = f"MARKER_{i:02d}"
                        self.assertIn(m, all_prompt_text, f"middle/tail marker {m} was dropped")
                        self.assertIn(m, final_row["rollout_summary"], f"merged DB summary lost {m}")
                        self.assertIn(m, sidecar_text, f"merged sidecar md lost {m}")
                finally:
                    eng2.close()

    def test_oversized_single_item_splits_by_offset_and_merges_with_empty_tail_safe(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            prompts: list[str] = []
            huge_text = (
                "OVERSIZE_PART1_" + ("A" * 180)
                + "_OVERSIZE_PART2_" + ("B" * 220)
                + "_OVERSIZE_PART3_" + ("C" * 180)
            )
            payload = {
                "thread_id": "s-oversize-1",
                "cwd": "/ws",
                "updated_at": 1796175000,
                "updated_at_ms": 1796175000000,
                "last_event_seq": 3,
                "items": [
                    {"type": "message", "role": "user", "content": [{"type": "input_text", "text": huge_text}]},
                    {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "FOLLOWUP_ITEM_MARKER"}]},
                    {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "CHITCHAT_EMPTY_SUMMARY"}]},
                ],
            }

            def reply_fn(user_txt: str) -> dict:
                if "CHITCHAT_EMPTY_SUMMARY" in user_txt and "FOLLOWUP_ITEM_MARKER" not in user_txt:
                    return {"rollout_summary": "", "rollout_slug": "oversize"}
                tags = []
                for tag in ("OVERSIZE_PART1", "OVERSIZE_PART2", "OVERSIZE_PART3", "FOLLOWUP_ITEM_MARKER"):
                    if tag in user_txt:
                        tags.append(tag)
                return {"rollout_summary": "\n".join(f"- {t}" for t in tags), "rollout_slug": "oversize"}

            with self._mock_responses_server(prompts, reply_fn):
                eng = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng.cfg.rollout_token_limit = 60  # 240 chars budget -> splits item 0 across multiple offsets
                try:
                    # First window starts at item 0, advances offset within item 0.
                    r1 = eng.record(payload)
                    self.assertEqual(r1["outcome"], "Claimed")
                    c1, o1, m1 = M._get_stage1_cursor(eng.conn, "s-oversize-1")
                    self.assertEqual(c1, 0)
                    self.assertGreater(o1, 0)
                    self.assertTrue(m1)

                    for _ in range(10):
                        r = eng.record(payload)
                        if r["outcome"] == "SkippedUpToDate":
                            break
                        self.assertEqual(r["outcome"], "Claimed")
                    else:
                        self.fail("oversized item did not finish within 10 windows")

                    self.assertEqual(M._get_stage1_cursor(eng.conn, "s-oversize-1"), (3, 0, False))
                    row = eng.conn.execute(
                        "SELECT rollout_summary FROM stage1_outputs WHERE thread_id='s-oversize-1'"
                    ).fetchone()
                    self.assertIsNotNone(row)
                    for tag in ("OVERSIZE_PART1", "OVERSIZE_PART2", "OVERSIZE_PART3", "FOLLOWUP_ITEM_MARKER"):
                        self.assertIn(tag, row["rollout_summary"])
                finally:
                    eng.close()

    def test_legacy_second_level_db_compat(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = M.Config(home=Path(tmp))
            conn = M.db(cfg)
            try:
                # Seed legacy rows without stage1_cursors entry.
                conn.execute(
                    "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,rollout_slug,generated_at) "
                    "VALUES('legacy-t',1796174727,'','old','legacy',1796174727)"
                )
                conn.execute(
                    "INSERT INTO jobs(kind,job_key,status,retry_remaining,input_watermark,last_success_watermark) "
                    "VALUES(?, 'legacy-t', 'done', 3, 1796174727, 1796174727)",
                    (M.STAGE1,),
                )
                self.assertEqual(M.claim_stage1(conn, "legacy-t", 1796174727)[0], "SkippedUpToDate")
                outcome, tok = M.claim_stage1(
                    conn,
                    "legacy-t",
                    1796174727,
                    watermark_ms=1796174727500,
                    event_seq=2,
                )
                self.assertEqual(outcome, "Claimed")
                self.assertIsNotNone(tok)
            finally:
                conn.close()

    def test_legacy_lossy_cursor_upgrades_and_replays_once_with_merge_and_has_more(self):
        for variant in ("pre_has_more", "has_more_without_schema_v"):
            with tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp)
                db_path = home / "memories_v2_1.sqlite"
                wm_sec = 1796174800
                events = [{"type": "session", "id": f"legacy-{variant}", "cwd": "/ws", "createdAt": wm_sec * 1000}]
                for i in range(30):
                    events.append({
                        "type": "user/message",
                        "seq": i + 1,
                        "time": wm_sec * 1000 + i * 100,
                        "data": {
                            "source": {"kind": "user"},
                            "content": [{"type": "text", "text": f"LEGACY_M_{i:02d}_" + ("Z" * 90)}],
                        },
                    })
                payload = adapter.from_dsh_v4_events(events)
                wm_ms = int(payload["updated_at_ms"])
                wm_s = int(payload["updated_at"])
                ev_seq = int(payload["last_event_seq"])

                # Construct an authentic legacy DB BEFORE cursor_schema_v existed.
                raw_conn = sqlite3.connect(db_path, isolation_level=None)
                try:
                    raw_conn.executescript(
                        """
                        CREATE TABLE stage1_outputs (
                          thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL,
                          raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT,
                          generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER,
                          selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
                          selected_for_phase2_source_updated_at INTEGER);
                        CREATE TABLE jobs (
                          kind TEXT NOT NULL, job_key TEXT NOT NULL, status TEXT NOT NULL,
                          worker_id TEXT, ownership_token TEXT,
                          started_at INTEGER, finished_at INTEGER, lease_until INTEGER, retry_at INTEGER,
                          retry_remaining INTEGER NOT NULL, last_error TEXT,
                          input_watermark INTEGER, last_success_watermark INTEGER,
                          PRIMARY KEY (kind, job_key));
                        CREATE TABLE thread_state (
                          thread_id TEXT PRIMARY KEY,
                          memory_mode TEXT NOT NULL DEFAULT 'enabled');
                        CREATE TABLE consolidation_progress (
                          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                          max_thread_count INTEGER NOT NULL DEFAULT 0);
                        INSERT INTO consolidation_progress (singleton) VALUES (1);
                        """
                    )
                    if variant == "pre_has_more":
                        raw_conn.executescript(
                            """
                            CREATE TABLE stage1_cursors (
                              thread_id TEXT PRIMARY KEY,
                              input_sec INTEGER NOT NULL DEFAULT -1,
                              input_ms INTEGER NOT NULL DEFAULT -1,
                              input_seq INTEGER NOT NULL DEFAULT 0,
                              last_success_sec INTEGER NOT NULL DEFAULT 0,
                              last_success_ms INTEGER NOT NULL DEFAULT 0,
                              last_success_seq INTEGER NOT NULL DEFAULT 0,
                              processed_item_count INTEGER NOT NULL DEFAULT 0);
                            """
                        )
                        raw_conn.execute(
                            "INSERT INTO stage1_cursors(thread_id,input_sec,input_ms,input_seq,"
                            "last_success_sec,last_success_ms,last_success_seq,processed_item_count) "
                            "VALUES(?,?,?,?,?,?,?,30)",
                            (payload["thread_id"], wm_s, wm_ms, ev_seq, wm_s, wm_ms, ev_seq),
                        )
                    else:
                        raw_conn.executescript(
                            """
                            CREATE TABLE stage1_cursors (
                              thread_id TEXT PRIMARY KEY,
                              input_sec INTEGER NOT NULL DEFAULT -1,
                              input_ms INTEGER NOT NULL DEFAULT -1,
                              input_seq INTEGER NOT NULL DEFAULT 0,
                              last_success_sec INTEGER NOT NULL DEFAULT 0,
                              last_success_ms INTEGER NOT NULL DEFAULT 0,
                              last_success_seq INTEGER NOT NULL DEFAULT 0,
                              processed_item_count INTEGER NOT NULL DEFAULT 0,
                              processed_item_offset INTEGER NOT NULL DEFAULT 0,
                              has_more INTEGER NOT NULL DEFAULT 0);
                            """
                        )
                        raw_conn.execute(
                            "INSERT INTO stage1_cursors(thread_id,input_sec,input_ms,input_seq,"
                            "last_success_sec,last_success_ms,last_success_seq,"
                            "processed_item_count,processed_item_offset,has_more) "
                            "VALUES(?,?,?,?,?,?,?,30,0,0)",
                            (payload["thread_id"], wm_s, wm_ms, ev_seq, wm_s, wm_ms, ev_seq),
                        )
                    raw_conn.execute(
                        "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,rollout_slug,generated_at) "
                        "VALUES(?, ?, '', '- PRIOR_HEAD_TAIL_SUMMARY', 'legacy-slug', ?)",
                        (payload["thread_id"], wm_s, wm_s),
                    )
                    raw_conn.execute(
                        "INSERT INTO jobs(kind,job_key,status,retry_remaining,input_watermark,last_success_watermark) "
                        "VALUES(?, ?, 'done', 3, ?, ?)",
                        (M.STAGE1, payload["thread_id"], wm_s, wm_s),
                    )
                finally:
                    raw_conn.close()

                prompts: list[str] = []

                def reply_fn(user_txt: str) -> dict:
                    import re as _re
                    found = sorted(set(_re.findall(r"LEGACY_M_\d{2}", user_txt)))
                    return {
                        "rollout_summary": "\n".join(f"- {m}" for m in found),
                        "rollout_slug": "legacy-slug",
                    }

                with self._mock_responses_server(prompts, reply_fn):
                    eng = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                    eng.cfg.rollout_token_limit = 160
                    try:
                        # Immediately after upgrade, cursor must be flagged for one-time replay (0, 0, has_more=True, v=2).
                        cinfo = M._get_stage1_cursor_info(eng.conn, payload["thread_id"])
                        self.assertEqual(cinfo, {
                            "processed_item_count": 0,
                            "processed_item_offset": 0,
                            "has_more": True,
                            "cursor_schema_v": 2,
                        })

                        # Replay exact same payload -> MUST NOT return SkippedUpToDate; returns Claimed + has_more=True!
                        r1 = eng.record(payload)
                        self.assertEqual(r1["outcome"], "Claimed")
                        self.assertIs(r1["has_more"], True)
                        self.assertEqual(r1["cursor_schema_v"], 2)

                        last_res = r1
                        for _ in range(15):
                            if not last_res["has_more"]:
                                break
                            last_res = eng.record(payload)
                            self.assertEqual(last_res["outcome"], "Claimed")
                        self.assertIs(last_res["has_more"], False)
                        self.assertEqual(last_res["cursor_schema_v"], 2)

                        # Now replay is done -> next identical call returns SkippedUpToDate with has_more=False.
                        r_done = eng.record(payload)
                        self.assertEqual(r_done["outcome"], "SkippedUpToDate")
                        self.assertIs(r_done["has_more"], False)
                        self.assertEqual(r_done["cursor_schema_v"], 2)

                        row = eng.conn.execute(
                            "SELECT rollout_summary FROM stage1_outputs WHERE thread_id=?",
                            (payload["thread_id"],),
                        ).fetchone()
                        self.assertIn("PRIOR_HEAD_TAIL_SUMMARY", row["rollout_summary"])
                        for i in range(30):
                            self.assertIn(f"LEGACY_M_{i:02d}", row["rollout_summary"])
                    finally:
                        eng.close()

                # Re-opening DB again must NOT trigger a second replay!
                n_prompts = len(prompts)
                with self._mock_responses_server(prompts, reply_fn):
                    eng2 = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                    try:
                        r_reopen = eng2.record(payload)
                        self.assertEqual(r_reopen["outcome"], "SkippedUpToDate")
                        self.assertIs(r_reopen["has_more"], False)
                        self.assertEqual(r_reopen["cursor_schema_v"], 2)
                        self.assertEqual(len(prompts), n_prompts)
                    finally:
                        eng2.close()

        # Also verify worker record_dsh_events & record_payload return explicit boolean has_more and cursor_schema_v.
        with tempfile.TemporaryDirectory() as tmp_w:
            home_w = Path(tmp_w)
            from http.server import BaseHTTPRequestHandler, HTTPServer

            class _ExtractHandler(BaseHTTPRequestHandler):
                def do_POST(self):
                    _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({
                        "output_text": json.dumps({"rollout_summary": "- worker ok", "rollout_slug": "w-ok"})
                    }).encode("utf-8"))

                def log_message(self, *args):
                    return

            srv = HTTPServer(("127.0.0.1", 0), _ExtractHandler)
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            worker = _WorkerProc(role="write")
            try:
                self.assertTrue(worker.call("init", {
                    "home": str(home_w),
                    "version": "v2",
                    "base_url": f"http://127.0.0.1:{srv.server_port}/v1",
                    "api_key": "k",
                    "extract_model": "m",
                })["ok"])
                empty_dsh = worker.call("record_dsh_events", {"thread_id": "t-empty", "events": []})
                self.assertTrue(empty_dsh["ok"])
                self.assertEqual(empty_dsh["result"]["outcome"], "SkippedEmpty")
                self.assertIs(empty_dsh["result"]["has_more"], False)
                self.assertEqual(empty_dsh["result"]["cursor_schema_v"], 2)

                nonempty_dsh = worker.call("record_dsh_events", {
                    "thread_id": "t-w-dsh",
                    "events": [
                        {"type": "session", "id": "t-w-dsh", "cwd": "/ws", "createdAt": 1796175100000},
                        {"type": "user/message", "seq": 1, "time": 1796175101000, "data": {"source": {"kind": "user"}, "content": [{"type": "text", "text": "hello"}]}},
                    ],
                })
                self.assertTrue(nonempty_dsh["ok"])
                self.assertEqual(nonempty_dsh["result"]["outcome"], "Claimed")
                self.assertIs(nonempty_dsh["result"]["has_more"], False)
                self.assertEqual(nonempty_dsh["result"]["cursor_schema_v"], 2)

                rec_pay = worker.call("record_payload", {
                    "payload": {
                        "thread_id": "t-w-pay",
                        "cwd": "/ws",
                        "updated_at": 1796175200,
                        "items": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}],
                    }
                })
                self.assertTrue(rec_pay["ok"])
                self.assertIs(rec_pay["result"]["has_more"], False)
                self.assertEqual(rec_pay["result"]["cursor_schema_v"], 2)
            finally:
                worker.close()
                srv.shutdown()
                srv.server_close()
                t.join(timeout=2)


class P0LicenseBundleTests(unittest.TestCase):
    def test_apache_2_0_license_and_notice_are_bundled(self):
        lic = HERE / "LICENSE-APACHE-2.0.txt"
        notice = HERE / "NOTICE.md"
        self.assertTrue(lic.is_file())
        lic_text = lic.read_text(encoding="utf-8")
        self.assertGreater(len(lic_text), 10_000)
        self.assertIn("Apache License", lic_text)
        self.assertIn("Version 2.0, January 2004", lic_text)
        self.assertIn("Copyright [yyyy] [name of copyright owner]", lic_text)
        self.assertNotIn("Yagiz Nizipli", lic_text)
        self.assertTrue(notice.is_file())
        self.assertIn("LICENSE-APACHE-2.0.txt", notice.read_text(encoding="utf-8"))


class P1NeedsSyncReplayTests(unittest.TestCase):
    def test_needs_sync_persists_and_repairs_on_replay_without_extra_llm_call(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            llm_calls = {"n": 0}

            def fake_post(url, body, api_key, attempts=3, *, opener=None):
                llm_calls["n"] += 1
                return {"output_text": json.dumps({"rollout_summary": "- sync survives failure", "rollout_slug": "sync-fix"})}

            now_s = int(time.time()) - 3600
            payload = {
                "thread_id": "t-needs-sync",
                "cwd": "/ws/sync-project",
                "updated_at": now_s,
                "updated_at_ms": now_s * 1000,
                "last_event_seq": 1,
                "items": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "remember sync"}]}],
            }

            with patch.object(agent, "_post_responses", side_effect=fake_post):
                eng1 = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                try:
                    with patch.object(M, "update_state_and_sync", side_effect=OSError("simulated sync failure")):
                        with self.assertRaises(OSError):
                            eng1.record(payload)
                    row = eng1.conn.execute(
                        "SELECT needs_sync, sync_cwd, sync_rollout_path FROM stage1_outputs WHERE thread_id='t-needs-sync'"
                    ).fetchone()
                    self.assertEqual(row["needs_sync"], 1)
                    self.assertEqual(row["sync_cwd"], "/ws/sync-project")
                    self.assertEqual(row["sync_rollout_path"], "<t-needs-sync>")
                    self.assertFalse(eng1.cfg.state_path.exists())
                    self.assertEqual(list((eng1.cfg.root / "rollout_summaries").glob("*.md")), [])
                finally:
                    eng1.close()

                self.assertEqual(llm_calls["n"], 1)

                # Restart and replay exact same payload -> repairs state & sidecar with ZERO extra LLM calls!
                eng2 = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                try:
                    res = eng2.record(payload)
                    self.assertEqual(res["outcome"], "SkippedUpToDate")
                    self.assertEqual(llm_calls["n"], 1)
                    row2 = eng2.conn.execute(
                        "SELECT needs_sync FROM stage1_outputs WHERE thread_id='t-needs-sync'"
                    ).fetchone()
                    self.assertEqual(row2["needs_sync"], 0)
                    state_data = json.loads(eng2.cfg.state_path.read_text(encoding="utf-8"))
                    self.assertEqual(state_data["t-needs-sync"]["cwd"], "/ws/sync-project")
                    sidecars = list((eng2.cfg.root / "rollout_summaries").glob("*.md"))
                    self.assertEqual(len(sidecars), 1)
                    sidecar_text = sidecars[0].read_text(encoding="utf-8")
                    self.assertIn("cwd: /ws/sync-project", sidecar_text)
                    self.assertIn("sync survives failure", sidecar_text)
                finally:
                    eng2.close()

    def test_intermediate_window_needs_sync_repairs_at_entry_and_conditional_output_gen_clear(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            items = [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": f"INT_SYNC_{i:02d}_" + ("K" * 130)}]}
                for i in range(4)
            ]
            now_s = int(time.time()) - 3600
            payload = {
                "thread_id": "t-inter-sync",
                "cwd": "/ws/inter-sync",
                "updated_at": now_s,
                "updated_at_ms": now_s * 1000,
                "last_event_seq": 4,
                "items": items,
            }

            llm_calls = {"n": 0}
            observed_repaired_before_w2_llm = {"ok": False}

            def fake_post(url, body, api_key, attempts=3, *, opener=None):
                llm_calls["n"] += 1
                if llm_calls["n"] == 2:
                    # Before Window 2's LLM response returns, Window 1's sidecar & state MUST ALREADY be synced
                    # and needs_sync cleared by entry-point repair!
                    sidecars = list((home / "memories_v2" / "rollout_summaries").glob("*.md"))
                    observed_repaired_before_w2_llm["ok"] = (
                        len(sidecars) == 1
                        and "INT_SYNC_00" in sidecars[0].read_text(encoding="utf-8")
                        and (home / "mempipe-state.json").exists()
                    )
                import re as _re
                user_txt = "".join(
                    c.get("text", "")
                    for it in body.get("input", [])
                    if it.get("role") == "user"
                    for c in it.get("content", [])
                )
                tags = sorted(set(_re.findall(r"INT_SYNC_\d{2}", user_txt)))
                return {"output_text": json.dumps({"rollout_summary": "\n".join(f"- {t}" for t in tags), "rollout_slug": "inter-sync"})}

            with patch.object(agent, "_post_responses", side_effect=fake_post):
                eng1 = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng1.cfg.rollout_token_limit = 90  # 360 chars -> 2 items per window -> 2 windows total
                try:
                    with patch.object(M, "update_state_and_sync", side_effect=OSError("simulated intermediate sync failure")):
                        with self.assertRaises(OSError):
                            eng1.record(payload)
                    row = eng1.conn.execute(
                        "SELECT needs_sync, output_gen FROM stage1_outputs WHERE thread_id='t-inter-sync'"
                    ).fetchone()
                    self.assertEqual(row["needs_sync"], 1)
                    self.assertEqual(row["output_gen"], 1)
                    self.assertTrue(M._get_stage1_cursor(eng1.conn, "t-inter-sync")[2])
                    self.assertEqual(list((eng1.cfg.root / "rollout_summaries").glob("*.md")), [])
                finally:
                    eng1.close()

                self.assertEqual(llm_calls["n"], 1)

                # Restart and replay: entry repairs Window 1 BEFORE claiming/calling LLM for Window 2!
                eng2 = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng2.cfg.rollout_token_limit = 90
                try:
                    res2 = eng2.record(payload)
                    self.assertEqual(res2["outcome"], "Claimed")
                    self.assertIs(res2["has_more"], False)
                    self.assertTrue(observed_repaired_before_w2_llm["ok"])
                    # Exactly 2 LLM calls total across 2 windows (zero redundant replay of Window 1).
                    self.assertEqual(llm_calls["n"], 2)
                    row2 = eng2.conn.execute(
                        "SELECT needs_sync, output_gen, rollout_summary FROM stage1_outputs WHERE thread_id='t-inter-sync'"
                    ).fetchone()
                    self.assertEqual(row2["needs_sync"], 0)
                    self.assertEqual(row2["output_gen"], 2)
                    for i in range(4):
                        self.assertIn(f"INT_SYNC_{i:02d}", row2["rollout_summary"])
                finally:
                    eng2.close()

        # Verify conditional output_gen clearing never wipes a newer writer's needs_sync=1.
        with tempfile.TemporaryDirectory() as tmp2:
            cfg = M.Config(home=Path(tmp2), base_url="http://127.0.0.1:9999/v1", api_key="k")
            conn = M.db(cfg)
            try:
                tok1 = M.claim_stage1(conn, "t-gen", 1000, watermark_ms=1000000, event_seq=1)[1]
                gen1, needs1 = M.mark_stage1_succeeded(
                    conn, "t-gen", tok1, 1000, "", "- gen1", "gen", watermark_ms=1000000, event_seq=1
                )
                self.assertEqual((gen1, needs1), (1, True))

                tok2 = M.claim_stage1(conn, "t-gen", 1001, watermark_ms=1001000, event_seq=2)[1]
                gen2, needs2 = M.mark_stage1_succeeded(
                    conn, "t-gen", tok2, 1001, "", "- gen2", "gen", watermark_ms=1001000, event_seq=2
                )
                self.assertEqual((gen2, needs2), (2, True))

                # Stale sync finishing for expected_gen=1 MUST NOT clear gen2's needs_sync=1!
                M._sync_state_and_clear_flags(cfg, conn, tid="t-gen", rollout_path="<t-gen>", cwd="/ws", expected_gen=gen1)
                row_stale = conn.execute(
                    "SELECT needs_sync, output_gen FROM stage1_outputs WHERE thread_id='t-gen'"
                ).fetchone()
                self.assertEqual(row_stale["output_gen"], 2)
                self.assertEqual(row_stale["needs_sync"], 1)

                # Syncing for expected_gen=2 clears needs_sync to 0.
                M._sync_state_and_clear_flags(cfg, conn, tid="t-gen", rollout_path="<t-gen>", cwd="/ws", expected_gen=gen2)
                row_ok = conn.execute(
                    "SELECT needs_sync, output_gen FROM stage1_outputs WHERE thread_id='t-gen'"
                ).fetchone()
                self.assertEqual(row_ok["output_gen"], 2)
                self.assertEqual(row_ok["needs_sync"], 0)
            finally:
                conn.close()

        # Also verify: if Window 2 fails with UpstreamError after Window 1's sync failure,
        # Window 1's file & needs_sync ARE STILL REPAIRED at entry before Window 2 fails!
        with tempfile.TemporaryDirectory() as tmp3:
            home3 = Path(tmp3)
            items3 = [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": f"FAIL_W2_{i:02d}_" + ("R" * 130)}]}
                for i in range(4)
            ]
            now_s3 = int(time.time()) - 3600
            payload3 = {
                "thread_id": "t-inter-fail-w2",
                "cwd": "/ws/inter-fail-w2",
                "updated_at": now_s3,
                "updated_at_ms": now_s3 * 1000,
                "last_event_seq": 4,
                "items": items3,
            }
            calls3 = {"n": 0}

            def fake_post_w1_ok_w2_fail(url, body, api_key, attempts=3, *, opener=None):
                calls3["n"] += 1
                if calls3["n"] == 1:
                    return {"output_text": json.dumps({"rollout_summary": "- FAIL_W2_00", "rollout_slug": "inter-w2"})}
                raise agent.UpstreamError("upstream down on w2", status=503)

            with patch.object(agent, "_post_responses", side_effect=fake_post_w1_ok_w2_fail):
                eng_a = engine.MemoryEngine(home3, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng_a.cfg.rollout_token_limit = 70
                try:
                    with patch.object(M, "update_state_and_sync", side_effect=OSError("sync err w1")):
                        with self.assertRaises(OSError):
                            eng_a.record(payload3)
                finally:
                    eng_a.close()

                eng_b = engine.MemoryEngine(home3, base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng_b.cfg.rollout_token_limit = 70
                try:
                    res_w2_err = eng_b.record(payload3)
                    self.assertEqual(res_w2_err["outcome"], "error")
                    self.assertIs(res_w2_err["has_more"], True)
                    row_b = eng_b.conn.execute(
                        "SELECT needs_sync, output_gen FROM stage1_outputs WHERE thread_id='t-inter-fail-w2'"
                    ).fetchone()
                    self.assertEqual(row_b["needs_sync"], 0)
                    sidecars_b = list((eng_b.cfg.root / "rollout_summaries").glob("*.md"))
                    self.assertEqual(len(sidecars_b), 1)
                    self.assertIn("FAIL_W2_00", sidecars_b[0].read_text(encoding="utf-8"))
                finally:
                    eng_b.close()

    def test_output_gen_survives_delete_recreate_and_clear_requires_positive_int(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = M.Config(home=Path(tmp), base_url="http://127.0.0.1:9999/v1", api_key="k")
            conn = M.db(cfg)
            tid = "t-del-recreate"
            try:
                tok1 = M.claim_stage1(conn, tid, 1000, watermark_ms=1000000, event_seq=1)[1]
                gen1, needs1 = M.mark_stage1_succeeded(
                    conn, tid, tok1, 1000, "", "- gen1", "gen", watermark_ms=1000000, event_seq=1
                )
                self.assertEqual((gen1, needs1), (1, True))

                tok_del = M.claim_stage1(conn, tid, 1001, watermark_ms=1001000, event_seq=2)[1]
                self.assertTrue(
                    M.mark_stage1_succeeded_no_output(
                        conn, tid, tok_del, watermark=1001, watermark_ms=1001000, event_seq=2
                    )
                )
                self.assertIsNone(
                    conn.execute("SELECT 1 FROM stage1_outputs WHERE thread_id=?", (tid,)).fetchone()
                )

                tok2 = M.claim_stage1(conn, tid, 1002, watermark_ms=1002000, event_seq=3)[1]
                gen2, needs2 = M.mark_stage1_succeeded(
                    conn, tid, tok2, 1002, "", "- gen2", "gen", watermark_ms=1002000, event_seq=3
                )
                self.assertEqual(gen2, 2)
                self.assertTrue(needs2)

                self.assertFalse(M.clear_stage1_needs_sync(conn, tid, 1))
                row_stale = conn.execute(
                    "SELECT needs_sync, output_gen FROM stage1_outputs WHERE thread_id=?",
                    (tid,),
                ).fetchone()
                self.assertEqual((row_stale["needs_sync"], row_stale["output_gen"]), (1, 2))

                self.assertTrue(M.clear_stage1_needs_sync(conn, tid, 2))
                row_ok = conn.execute(
                    "SELECT needs_sync, output_gen FROM stage1_outputs WHERE thread_id=?",
                    (tid,),
                ).fetchone()
                self.assertEqual((row_ok["needs_sync"], row_ok["output_gen"]), (0, 2))

                for bad_gen in (None, 0, -1, True, "1"):
                    with self.assertRaises(ValueError):
                        M.clear_stage1_needs_sync(conn, tid, bad_gen)  # type: ignore[arg-type]
            finally:
                conn.close()

        # Verify legacy 5-table DB migration creates and backfills stage1_output_gens safely without mutating read_only DBs.
        with tempfile.TemporaryDirectory() as tmp_legacy:
            home_leg = Path(tmp_legacy)
            db_path = home_leg / "memories_v2_1.sqlite"
            raw_conn = sqlite3.connect(db_path, isolation_level=None)
            try:
                raw_conn.executescript(
                    """
                    CREATE TABLE stage1_outputs (
                      thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL,
                      raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT,
                      generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER,
                      selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
                      selected_for_phase2_source_updated_at INTEGER,
                      needs_sync INTEGER NOT NULL DEFAULT 1,
                      sync_cwd TEXT NOT NULL DEFAULT '',
                      sync_rollout_path TEXT NOT NULL DEFAULT '',
                      output_gen INTEGER NOT NULL DEFAULT 1);
                    CREATE TABLE jobs (
                      kind TEXT NOT NULL, job_key TEXT NOT NULL, status TEXT NOT NULL,
                      worker_id TEXT, ownership_token TEXT,
                      started_at INTEGER, finished_at INTEGER, lease_until INTEGER, retry_at INTEGER,
                      retry_remaining INTEGER NOT NULL, last_error TEXT,
                      input_watermark INTEGER, last_success_watermark INTEGER,
                      PRIMARY KEY (kind, job_key));
                    CREATE TABLE thread_state (
                      thread_id TEXT PRIMARY KEY,
                      memory_mode TEXT NOT NULL DEFAULT 'enabled');
                    CREATE TABLE consolidation_progress (
                      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                      max_thread_count INTEGER NOT NULL DEFAULT 0);
                    INSERT INTO consolidation_progress (singleton) VALUES (1);
                    CREATE TABLE stage1_cursors (
                      thread_id TEXT PRIMARY KEY,
                      input_sec INTEGER NOT NULL DEFAULT -1,
                      input_ms INTEGER NOT NULL DEFAULT -1,
                      input_seq INTEGER NOT NULL DEFAULT 0,
                      last_success_sec INTEGER NOT NULL DEFAULT 0,
                      last_success_ms INTEGER NOT NULL DEFAULT 0,
                      last_success_seq INTEGER NOT NULL DEFAULT 0,
                      processed_item_count INTEGER NOT NULL DEFAULT 0,
                      processed_item_offset INTEGER NOT NULL DEFAULT 0,
                      has_more INTEGER NOT NULL DEFAULT 0,
                      cursor_schema_v INTEGER NOT NULL DEFAULT 2);
                    """
                )
                raw_conn.execute(
                    "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,"
                    "rollout_slug,generated_at,needs_sync,output_gen) VALUES('t-leg',1000,'','- leg','leg',1000,1,3)"
                )
            finally:
                raw_conn.close()

            ro_conn = M.db(M.Config(home=home_leg, read_only=True))
            try:
                has_gens = ro_conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='stage1_output_gens'"
                ).fetchone()
                self.assertIsNone(has_gens)
            finally:
                ro_conn.close()

            rw_conn = M.db(M.Config(home=home_leg, base_url="http://127.0.0.1:9999/v1", api_key="k"))
            try:
                backfilled = rw_conn.execute(
                    "SELECT last_gen FROM stage1_output_gens WHERE thread_id='t-leg'"
                ).fetchone()
                self.assertIsNotNone(backfilled)
                self.assertEqual(backfilled["last_gen"], 3)

                tok_d = M.claim_stage1(rw_conn, "t-leg", 1001, watermark_ms=1001000, event_seq=1)[1]
                M.mark_stage1_succeeded_no_output(rw_conn, "t-leg", tok_d, watermark=1001, watermark_ms=1001000, event_seq=1)
                tok_r = M.claim_stage1(rw_conn, "t-leg", 1002, watermark_ms=1002000, event_seq=2)[1]
                gen_r, _ = M.mark_stage1_succeeded(
                    rw_conn, "t-leg", tok_r, 1002, "", "- leg2", "leg", watermark_ms=1002000, event_seq=2
                )
                self.assertEqual(gen_r, 4)
            finally:
                rw_conn.close()


class P1Phase2DetailedStatusTests(unittest.TestCase):
    def test_phase2_result_and_worker_distinguish_busy_nothing_pending_no_changes_and_completed(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            cfg = M.Config(home=home, base_url="http://127.0.0.1:9999/v1", api_key="k", consolidation_model="m")
            conn = M.db(cfg)
            wm = int(time.time()) - 60
            try:
                tok = M.claim_stage1(conn, "t-status", wm)[1]
                M.mark_stage1_succeeded(conn, "t-status", tok, wm, "", "- status note", "status")
            finally:
                conn.close()

            # 1. Held workspace lock -> skipped / workspace_busy
            lock_path = cfg.root.with_suffix(".lock")
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            with baseline.file_lock(lock_path, blocking=True):
                busy_res = M.phase2_result(cfg)
                self.assertEqual(busy_res, {"status": "skipped", "reason": "workspace_busy", "exit_code": 0})
                # Also verify via mempipe-worker.py IPC while lock is held!
                worker = _WorkerProc(role="write")
                try:
                    self.assertTrue(worker.call("init", {
                        "home": str(home), "version": "v2", "base_url": "http://127.0.0.1:9999/v1", "api_key": "k"
                    })["ok"])
                    w_busy = worker.call("consolidate", {})
                    self.assertTrue(w_busy["ok"])
                    self.assertEqual(w_busy["result"], {"status": "skipped", "reason": "workspace_busy", "exit_code": 0})
                finally:
                    worker.close()

            # 2. Successful consolidation -> completed / ok
            def ok_agent(c, r, dev, goal, model):
                agent.atomic_write_text(r / "memory_summary.md", VALID_SUMMARY)
                return agent.Transcript([{"action": "done", "path": None, "ok": True, "detail": "accepted"}])

            with patch.object(agent, "run_agent", side_effect=ok_agent):
                ok_res = M.phase2_result(cfg)
            self.assertEqual(ok_res, {"status": "completed", "reason": "ok", "exit_code": 0})

            # 3. Immediate re-run inside cooldown -> skipped / nothing_pending
            idle_res = M.phase2_result(cfg)
            self.assertEqual(idle_res, {"status": "skipped", "reason": "nothing_pending", "exit_code": 0})

            # 4. Claimed with zero workspace diff -> skipped / no_changes
            conn = M.db(cfg)
            try:
                with M.tx(conn):
                    conn.execute("UPDATE jobs SET finished_at=0 WHERE kind=?", (M.PHASE2,))
            finally:
                conn.close()
            no_chg_res = M.phase2_result(cfg)
            self.assertEqual(no_chg_res, {"status": "skipped", "reason": "no_changes", "exit_code": 0})

            # 5. Agent failure -> failed / agent_error / exit_code 1
            conn = M.db(cfg)
            try:
                tok2 = M.claim_stage1(conn, "t-status-2", wm + 10)[1]
                M.mark_stage1_succeeded(conn, "t-status-2", tok2, wm + 10, "", "- new note", "s2")
                with M.tx(conn):
                    conn.execute("UPDATE jobs SET finished_at=0 WHERE kind=?", (M.PHASE2,))
            finally:
                conn.close()
            eng = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", consolidation_model="m")
            try:
                with patch.object(agent, "run_agent", side_effect=agent.AgentRunError("boom")):
                    fail_res = eng.consolidate_detailed()
                    self.assertEqual(fail_res, {"status": "failed", "reason": "agent_error", "exit_code": 1})
                    backoff_res = eng.consolidate_detailed()
                    self.assertEqual(backoff_res, {"status": "skipped", "reason": "retry_backoff", "exit_code": 0})
                    with M.tx(eng.conn):
                        eng.conn.execute("UPDATE jobs SET retry_at=NULL WHERE kind=?", (M.PHASE2,))
                    self.assertEqual(eng.consolidate(), 1)
            finally:
                eng.close()

    def test_v1_merges_raw_memory_and_rollout_summary_across_windows(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            prompts: list[str] = []
            items = [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": f"V1_ITEM_{i:02d}_" + ("Q" * 100)}]}
                for i in range(6)
            ]
            now_s = int(time.time()) - 3600
            payload = {
                "thread_id": "t-v1-merge",
                "cwd": "/ws/v1",
                "updated_at": now_s,
                "updated_at_ms": now_s * 1000,
                "last_event_seq": 6,
                "items": items,
            }

            def fake_post(url, body, api_key, attempts=3, *, opener=None):
                import re as _re
                user_txt = "".join(
                    c.get("text", "")
                    for it in body.get("input", [])
                    if it.get("role") == "user"
                    for c in it.get("content", [])
                )
                prompts.append(user_txt)
                tags = sorted(set(_re.findall(r"V1_ITEM_\d{2}", user_txt)))
                return {"output_text": json.dumps({
                    "raw_memory": "\n".join(f"raw:{t}" for t in tags),
                    "rollout_summary": "\n".join(f"- sum:{t}" for t in tags),
                    "rollout_slug": "v1-merge",
                })}

            with patch.object(agent, "_post_responses", side_effect=fake_post):
                eng = engine.MemoryEngine(home, version="v1", base_url="http://127.0.0.1:9999/v1", api_key="k", extract_model="m")
                eng.cfg.rollout_token_limit = 70  # 280 chars -> ~2 items per window, 3 windows
                try:
                    for _ in range(8):
                        r = eng.record(payload)
                        if r["outcome"] == "SkippedUpToDate":
                            break
                        self.assertEqual(r["outcome"], "Claimed")
                    else:
                        self.fail("v1 multi-window did not complete")
                    row = eng.conn.execute(
                        "SELECT raw_memory, rollout_summary FROM stage1_outputs WHERE thread_id='t-v1-merge'"
                    ).fetchone()
                    raw_md = (eng.cfg.root / "raw_memories.md").read_text(encoding="utf-8")
                    for i in range(6):
                        tag = f"V1_ITEM_{i:02d}"
                        self.assertIn(f"raw:{tag}", row["raw_memory"])
                        self.assertIn(f"- sum:{tag}", row["rollout_summary"])
                        self.assertIn(f"raw:{tag}", raw_md)
                finally:
                    eng.close()

    def test_cooldown_deferred_distinguishes_pending_high_watermark_from_nothing_pending(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            cfg = M.Config(home=home, base_url="http://127.0.0.1:9999/v1", api_key="k", consolidation_model="m")
            wm50 = int(time.time()) - 60
            conn = M.db(cfg)
            try:
                tok = M.claim_stage1(conn, "t-cd-1", wm50)[1]
                M.mark_stage1_succeeded(conn, "t-cd-1", tok, wm50, "", "- note 50", "cd50")
            finally:
                conn.close()

            def ok_agent(c, r, dev, goal, model):
                agent.atomic_write_text(r / "memory_summary.md", VALID_SUMMARY)
                return agent.Transcript([{"action": "done", "path": None, "ok": True, "detail": "accepted"}])

            with patch.object(agent, "run_agent", side_effect=ok_agent):
                done_res = M.phase2_result(cfg)
            self.assertEqual(done_res, {"status": "completed", "reason": "ok", "exit_code": 0})

            # No newer watermark -> inside 6h cooldown returns nothing_pending.
            self.assertEqual(M.phase2_result(cfg), {"status": "skipped", "reason": "nothing_pending", "exit_code": 0})

            # Enqueue watermark wm50+1 (> last_success_watermark wm50) during 6h cooldown -> MUST return cooldown_deferred!
            conn = M.db(cfg)
            try:
                with M.tx(conn):
                    M.enqueue_phase2(conn, wm50 + 1)
                job = conn.execute("SELECT input_watermark, last_success_watermark FROM jobs WHERE kind=?", (M.PHASE2,)).fetchone()
                self.assertEqual(job["input_watermark"], wm50 + 1)
                self.assertEqual(job["last_success_watermark"], wm50)
            finally:
                conn.close()

            deferred = M.phase2_result(cfg)
            self.assertEqual(deferred, {"status": "skipped", "reason": "cooldown_deferred", "exit_code": 0})

            # Also verify MemoryEngine and worker propagate cooldown_deferred cleanly.
            eng = engine.MemoryEngine(home, base_url="http://127.0.0.1:9999/v1", api_key="k", consolidation_model="m")
            try:
                self.assertEqual(eng.consolidate_detailed(), {"status": "skipped", "reason": "cooldown_deferred", "exit_code": 0})
            finally:
                eng.close()

            worker = _WorkerProc(role="write")
            try:
                self.assertTrue(worker.call("init", {
                    "home": str(home), "version": "v2", "base_url": "http://127.0.0.1:9999/v1", "api_key": "k"
                })["ok"])
                w_res = worker.call("consolidate", {})
                self.assertTrue(w_res["ok"])
                self.assertEqual(w_res["result"], {"status": "skipped", "reason": "cooldown_deferred", "exit_code": 0})
            finally:
                worker.close()

            # Even enqueue_phase2 with a lower watermark when last_success_watermark is higher must bump > done_wm.
            conn = M.db(cfg)
            try:
                with M.tx(conn):
                    conn.execute("UPDATE jobs SET input_watermark=30, last_success_watermark=? WHERE kind=?", (wm50, M.PHASE2))
                    M.enqueue_phase2(conn, 40)
                job2 = conn.execute("SELECT input_watermark, last_success_watermark FROM jobs WHERE kind=?", (M.PHASE2,)).fetchone()
                self.assertGreater(job2["input_watermark"], job2["last_success_watermark"])
            finally:
                conn.close()
            self.assertEqual(M.phase2_result(cfg), {"status": "skipped", "reason": "cooldown_deferred", "exit_code": 0})

            # Adaptive cooldown: with < 5 active threads, finished_at 65s ago exits early 60s cooldown and claims immediately.
            conn = M.db(cfg)
            try:
                with M.tx(conn):
                    conn.execute("UPDATE jobs SET finished_at=? WHERE kind=?", (int(time.time()) - 65, M.PHASE2))
                tok_early, _wm_early, reason_early = M.claim_phase2_ex(conn)
                self.assertIsNotNone(tok_early)
                self.assertEqual(reason_early, "claimed")
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
