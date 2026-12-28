# Third-Party Notices & Provenance

This directory (`src/server/mempipe/`) integrates the standalone Python REVERIE / `mempipe` local long-term memory kernel into `daybreak-for-dsh` (Daybreak for DSH) in a self-contained, release-hardened form.

## Prompt Templates (`templates/*.md`)

- **Source**: OpenAI Codex (`codex-rs/memories/write/templates/memories/*.md`)
- **Copyright**: Copyright 2025 OpenAI
- **License**: Apache License, Version 2.0 — full license text bundled alongside these templates in [`LICENSE-APACHE-2.0.txt`](./LICENSE-APACHE-2.0.txt) (`http://www.apache.org/licenses/LICENSE-2.0`)
- **Included Files**:
  - `templates/stage_one_system.md`
  - `templates/stage_one_system_v2.md`
  - `templates/stage_one_input.md`
  - `templates/stage_one_input_v2.md`
  - `templates/consolidation.md`
  - `templates/consolidation_v2.md`

## Python Memory Kernel (`*.py`)

- **Origin**: Standalone Python port of the Codex local memory state machine, rollout ingestion, Git baseline diffing, phase-2 consolidation agent loop, and retrieval interface (`adapter.py`, `agent.py`, `baseline.py`, `engine.py`, `mempipe.py`, `retrieval.py`).
- **Integration & Hardening**: Adapted and hardened for `daybreak-for-dsh` (Daybreak for DSH) with zero hardcoded third-party endpoints, read-only retrieval initialization, Git baseline ownership protection, strict SSE terminal-event parsing, non-retryable 4xx fast-fail, SQLite WAL + thread-isolated heartbeat leases, atomic file publishing, redacted error reporting, and millisecond/sequence watermark cursors for long sessions.
