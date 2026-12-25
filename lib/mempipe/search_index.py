#!/usr/bin/env python3
"""search_index —— REVERIE Next v0.4.0 dual-DB read-only FTS5 ranked retrieval.

Design invariants (plan v2.0 D11, §2.3C, §3.3):
  - Lossless Hex-Atom encoding for technical identifiers (`x<utf8_hex>`) so
    punctuation variants like `v0.2.2` vs `v0-2-2` NEVER collide.
  - CJK runs indexed as single `chars` + adjacent `pairs` + trailing sentinel `g`.
  - DELETE-mode `index.sqlite` published atomically via `.tmp -> os.replace` so
    read-only queries never emit `-wal`/`-shm` sidefiles.
  - Probes `contentless_delete=1` and falls back to native content-bearing
    `fts5(atoms, pairs, chars)` on older SQLite builds (native DELETE, zero drift).
  - Locked query plan: `FROM terms CROSS JOIN posting CROSS JOIN catalog.docs`
    with `(doc_rev, source_epoch)` guard against cross-DB torn reads.
  - Tier 1 (`AND` + `pairs`) -> Tier 2 (stopword-filtered `OR` top 80 + rerank).
  - B12 degraded fallback: `catalog.sqlite` tokenized `LIKE ... ESCAPE '\\'`.
"""
from __future__ import annotations

import json
import math
import os
import re
import sqlite3
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any

TECH_TOKEN_RE = re.compile(r"[@A-Za-z0-9_]+(?:[./:+=-][A-Za-z0-9_]+)*")
SUBWORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9]*|\d+")
CAMEL_SPLIT_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")

STOPWORDS = frozenset({
    "the", "and", "for", "that", "this", "with", "from", "have", "will", "what",
    "when", "where", "which", "how", "can", "could", "would", "should", "are",
    "was", "were", "not", "but", "you", "your", "our", "use", "used", "using",
    "我们", "你们", "这个", "那个", "什么", "怎么", "可以", "一下", "进行", "需要",
    "使用", "关于", "请问", "帮我", "当前", "已经",
})


def _hex_atom(tok: str) -> str:
    return "x" + tok.lower().encode("utf-8").hex()


def tokenize(text: str) -> dict[str, list[str]]:
    """Tokenize NFKC text into lossless hex `atoms`, CJK `pairs`, and CJK `chars`."""
    norm = unicodedata.normalize("NFKC", str(text or ""))
    atoms: list[str] = []
    seen_atoms: set[str] = set()
    pairs: list[str] = []
    seen_pairs: set[str] = set()
    chars: list[str] = []
    seen_chars: set[str] = set()

    def _add_atom(raw: str) -> None:
        low = raw.lower().strip()
        if not low:
            return
        if len(low) == 1 and not low.isalnum():
            return
        hx = _hex_atom(low)
        if hx not in seen_atoms:
            seen_atoms.add(hx)
            atoms.append(hx)

    for m in TECH_TOKEN_RE.finditer(norm):
        raw = m.group(0)
        _add_atom(raw)
        if "/" in raw:
            base = raw.rsplit("/", 1)[-1]
            if base:
                _add_atom(base)
        for sub in SUBWORD_RE.finditer(raw):
            piece = sub.group(0)
            if piece.lower() != raw.lower() and len(piece) >= 2:
                _add_atom(piece)
            parts = CAMEL_SPLIT_RE.split(piece)
            if len(parts) > 1:
                for p in parts:
                    if len(p) >= 2:
                        _add_atom(p)

    for m in CJK_RUN_RE.finditer(norm):
        run = m.group(0)
        for ch in run:
            if ch not in seen_chars:
                seen_chars.add(ch)
                chars.append(ch)
        if len(run) >= 2:
            for i in range(len(run) - 1):
                bg = run[i:i + 2]
                if bg not in seen_pairs:
                    seen_pairs.add(bg)
                    pairs.append(bg)
        if len(run) >= 1:
            sentinel = run[-1] + "g"
            if sentinel not in seen_pairs:
                seen_pairs.add(sentinel)
                pairs.append(sentinel)

    return {"atoms": atoms, "pairs": pairs, "chars": chars}


def _tokenize_query_terms(query: str) -> dict[str, Any]:
    norm = unicodedata.normalize("NFKC", str(query or "")).strip()
    exact_atoms: list[str] = []
    sub_atoms: list[str] = []
    pairs: list[str] = []
    chars: list[str] = []
    single_chars: list[str] = []
    raw_terms: list[str] = []
    seen_exact: set[str] = set()
    seen_sub: set[str] = set()
    seen_pairs: set[str] = set()
    seen_chars: set[str] = set()
    seen_single_chars: set[str] = set()
    seen_raw: set[str] = set()

    for m in TECH_TOKEN_RE.finditer(norm):
        raw = m.group(0)
        low = raw.lower()
        if low in STOPWORDS and len(raw) < 6:
            continue
        if low not in seen_raw:
            seen_raw.add(low)
            raw_terms.append(low)
        hx = _hex_atom(low)
        if hx not in seen_exact:
            seen_exact.add(hx)
            exact_atoms.append(hx)
        for sub in SUBWORD_RE.finditer(raw):
            piece = sub.group(0).lower()
            if piece != low and len(piece) >= 3 and piece not in STOPWORDS:
                shx = _hex_atom(piece)
                if shx not in seen_sub and shx not in seen_exact:
                    seen_sub.add(shx)
                    sub_atoms.append(shx)

    for m in CJK_RUN_RE.finditer(norm):
        run = m.group(0)
        if run in STOPWORDS:
            continue
        if run not in seen_raw:
            seen_raw.add(run)
            raw_terms.append(run)
        for ch in run:
            if ch not in seen_chars:
                seen_chars.add(ch)
                chars.append(ch)
        if len(run) >= 2:
            for i in range(len(run) - 1):
                bg = run[i:i + 2]
                if bg not in seen_pairs:
                    seen_pairs.add(bg)
                    pairs.append(bg)
        elif len(run) == 1:
            # RV-034: search single CJK characters via the `chars` column, never sentinel `<ch>g`.
            ch = run[0]
            if ch not in seen_single_chars:
                seen_single_chars.add(ch)
                single_chars.append(ch)

    return {
        "raw_query": norm,
        "raw_terms": raw_terms,
        "exact_atoms": exact_atoms,
        "sub_atoms": sub_atoms,
        "pairs": pairs,
        "chars": chars,
        "single_chars": single_chars,
    }


def _supports_contentless_delete(conn: sqlite3.Connection) -> bool:
    try:
        conn.execute("CREATE VIRTUAL TABLE temp._fts5_cl_probe USING fts5(a, content='', contentless_delete=1)")
        conn.execute("INSERT INTO temp._fts5_cl_probe(rowid, a) VALUES(1, 'hello')")
        conn.execute("DELETE FROM temp._fts5_cl_probe WHERE rowid=1")
        conn.execute("DROP TABLE temp._fts5_cl_probe")
        return True
    except sqlite3.Error:
        try:
            conn.execute("DROP TABLE IF EXISTS temp._fts5_cl_probe")
        except sqlite3.Error:
            pass
        return False


def _create_index_schema(conn: sqlite3.Connection) -> bool:
    use_cl = _supports_contentless_delete(conn)
    if use_cl:
        conn.execute("CREATE VIRTUAL TABLE terms USING fts5(atoms, pairs, chars, content='', contentless_delete=1)")
    else:
        conn.execute("CREATE VIRTUAL TABLE terms USING fts5(atoms, pairs, chars)")
    conn.execute(
        """
        CREATE TABLE posting (
          rowid        INTEGER PRIMARY KEY,
          doc_id       INTEGER NOT NULL UNIQUE,
          doc_rev      INTEGER NOT NULL,
          source_epoch INTEGER NOT NULL
        )
        """
    )
    conn.execute("CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    conn.execute("INSERT INTO index_meta(key, value) VALUES('contentless_delete', ?)", ("1" if use_cl else "0",))
    conn.execute("INSERT INTO index_meta(key, value) VALUES('built_at_ms', ?)", (str(int(time.time() * 1000)),))
    return use_cl


def rebuild_index(catalog_path: Path | str, index_path: Path | str) -> dict[str, Any]:
    """Atomically rebuild DELETE-mode index.sqlite from catalog.sqlite."""
    cat_p = Path(catalog_path).expanduser()
    idx_p = Path(index_path).expanduser()
    if not cat_p.is_file():
        return {"indexed_docs": 0, "contentless_delete": False, "size_bytes": 0}

    idx_p.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = idx_p.with_name(f".index.{uuid.uuid4().hex}.tmp")
    cat_uri = cat_p.resolve().as_uri() + "?mode=ro"
    cat_conn = sqlite3.connect(cat_uri, uri=True, timeout=30.0)
    cat_conn.row_factory = sqlite3.Row
    idx_conn = sqlite3.connect(tmp_path, isolation_level=None, timeout=30.0)
    count = 0
    max_epoch = 1
    use_cl = False
    try:
        idx_conn.execute("PRAGMA journal_mode=DELETE")
        idx_conn.execute("PRAGMA synchronous=NORMAL")
        use_cl = _create_index_schema(idx_conn)
        catalog_gen = ""
        has_cat_meta = (
            cat_conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_meta'").fetchone()
            is not None
        )
        if has_cat_meta:
            cm_row = cat_conn.execute("SELECT value FROM catalog_meta WHERE key='catalog_gen'").fetchone()
            if cm_row is not None:
                catalog_gen = str(cm_row[0] or "")
        idx_conn.execute("BEGIN")
        rows = cat_conn.execute(
            "SELECT doc_id, doc_rev, source_epoch, title, body FROM docs WHERE state <> 'denied' ORDER BY doc_id ASC"
        ).fetchall()
        for r in rows:
            doc_id = int(r["doc_id"])
            doc_rev = int(r["doc_rev"])
            src_epoch = int(r["source_epoch"])
            if src_epoch > max_epoch:
                max_epoch = src_epoch
            toks = tokenize(f"{r['title'] or ''}\n{r['body'] or ''}")
            idx_conn.execute(
                "INSERT INTO posting(rowid, doc_id, doc_rev, source_epoch) VALUES(?, ?, ?, ?)",
                (doc_id, doc_id, doc_rev, src_epoch),
            )
            idx_conn.execute(
                "INSERT INTO terms(rowid, atoms, pairs, chars) VALUES(?, ?, ?, ?)",
                (
                    doc_id,
                    " ".join(toks["atoms"]),
                    " ".join(toks["pairs"]),
                    " ".join(toks["chars"]),
                ),
            )
            count += 1
        idx_conn.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES('indexed_docs', ?)", (str(count),))
        idx_conn.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES('source_epoch', ?)", (str(max_epoch),))
        if catalog_gen:
            idx_conn.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES('catalog_gen', ?)", (catalog_gen,))
        idx_conn.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES('index_valid', '1')")
        idx_conn.execute("COMMIT")
        idx_conn.close()
        cat_conn.close()
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, idx_p)
        return {
            "indexed_docs": count,
            "contentless_delete": use_cl,
            "source_epoch": max_epoch,
            "catalog_gen": catalog_gen,
            "size_bytes": idx_p.stat().st_size if idx_p.is_file() else 0,
        }
    except BaseException:
        try:
            idx_conn.close()
        except Exception:
            pass
        try:
            cat_conn.close()
        except Exception:
            pass
        try:
            tmp_path.unlink(missing_ok=True)
        except Exception:
            pass
        raise


def delete_docs(index_path: Path | str, doc_ids: list[int]) -> int:
    """Remove doc_ids from FTS5 terms + posting tables cleanly (works in both modes)."""
    idx_p = Path(index_path).expanduser()
    clean_ids = [int(x) for x in doc_ids if isinstance(x, (int, str)) and str(x).isdigit()]
    if not idx_p.is_file() or not clean_ids:
        return 0
    conn = sqlite3.connect(idx_p, isolation_level=None, timeout=30.0)
    try:
        deleted = 0
        conn.execute("BEGIN")
        for did in clean_ids:
            conn.execute("DELETE FROM terms WHERE rowid = ?", (did,))
            cur = conn.execute("DELETE FROM posting WHERE doc_id = ?", (did,))
            deleted += int(cur.rowcount or 0)
        conn.execute("COMMIT")
        return deleted
    except BaseException:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        conn.close()


def _make_snippet(body: str, raw_terms: list[str], max_chars: int = 240) -> str:
    txt = str(body or "").replace("\r", " ").strip()
    if len(txt) <= max_chars:
        return txt
    low = txt.lower()
    best_idx = -1
    for t in raw_terms:
        pos = low.find(t.lower())
        if pos >= 0 and (best_idx < 0 or pos < best_idx):
            best_idx = pos
    if best_idx < 0:
        return txt[: max_chars - 1] + "…"
    start = max(0, best_idx - 60)
    end = min(len(txt), start + max_chars)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(txt) else ""
    return prefix + txt[start:end].strip() + suffix


def _build_fts_match(qinfo: dict[str, Any], tier: int) -> str:
    single_chars = qinfo.get("single_chars") or []
    if tier == 1:
        clauses: list[str] = []
        for hx in qinfo["exact_atoms"]:
            clauses.append(f'atoms:"{hx}"')
        for bg in qinfo["pairs"]:
            clauses.append(f'pairs:"{bg}"')
        for ch in single_chars:
            clauses.append(f'chars:"{ch}"')
        if not clauses:
            for ch in qinfo["chars"]:
                clauses.append(f'chars:"{ch}"')
        return " AND ".join(clauses)
    or_clauses: list[str] = []
    for hx in qinfo["exact_atoms"]:
        or_clauses.append(f'atoms:"{hx}"')
    for hx in qinfo["sub_atoms"]:
        or_clauses.append(f'atoms:"{hx}"')
    for bg in qinfo["pairs"]:
        or_clauses.append(f'pairs:"{bg}"')
    for ch in single_chars:
        or_clauses.append(f'chars:"{ch}"')
    if not or_clauses:
        for ch in qinfo["chars"]:
            or_clauses.append(f'chars:"{ch}"')
    return " OR ".join(or_clauses)


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _format_row(r: sqlite3.Row, score: float, raw_terms: list[str]) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    try:
        meta = json.loads(r["meta_json"] or "{}")
    except (TypeError, json.JSONDecodeError):
        meta = {}
    return {
        "doc_id": int(r["doc_id"]),
        "kind": str(r["kind"]),
        "state": str(r["state"]),
        "source_id": str(r["source_id"]),
        "path": str(r["rel_path"] or ""),
        "seq_start": r["seq_start"],
        "seq_end": r["seq_end"],
        "at_ms": int(r["at_ms"] or 0),
        "title": str(r["title"] or ""),
        "snippet": _make_snippet(str(r["body"] or ""), raw_terms),
        "score": round(float(score), 4),
        "provenance": "raw_event" if str(r["kind"]) == "evidence" else ("verified_fact" if str(r["kind"]) == "fact" else "rollout_summary"),
        "meta": meta,
    }


def _rerank_tier2(rows: list[sqlite3.Row], qinfo: dict[str, Any], now_ms: int) -> list[tuple[float, sqlite3.Row]]:
    raw_terms = [t.lower() for t in qinfo["raw_terms"] if t]
    denom = max(1, len(raw_terms))
    sub_words = [
        bytes.fromhex(hx[1:]).decode("utf-8", errors="ignore").lower()
        for hx in qinfo.get("sub_atoms", [])
        if hx.startswith("x")
    ]
    scored: list[tuple[float, sqlite3.Row]] = []
    for r in rows:
        base_bm25 = float(r["score"])
        hay = f"{r['title'] or ''}\n{r['body'] or ''}".lower()
        hits = sum(1 for t in raw_terms if t in hay)
        sub_hits = sum(1 for sw in sub_words if len(sw) >= 3 and sw in hay)
        # Drop pure noise rows that share no exact term and fewer than 2 meaningful sub-words
        # (prevents false positives on identifier queries like GD_DEAD_SECRET_9001 vs GD_KEEP_SURVIVOR_9002).
        if hits == 0 and (len(sub_words) >= 2 and sub_hits < 2):
            continue
        if hits == 0 and sub_hits == 0 and not qinfo.get("pairs") and not qinfo.get("single_chars"):
            continue
        coverage = (hits + (0.5 * sub_hits / max(1, len(sub_words)) if sub_words else 0.0)) / denom
        literal_bonus = 1.0 if qinfo["raw_query"].lower() in hay else 0.0
        active_bonus = 0.15 if str(r["state"]) == "active" else 0.0
        age_days = max(0.0, (now_ms - int(r["at_ms"] or 0)) / 86_400_000.0)
        recency_bonus = 0.12 * math.exp(-age_days / 30.0)
        # SQLite bm25 is lower-is-better (negative); convert to higher-is-better final score.
        final_score = (-base_bm25) + coverage * 3.0 + literal_bonus * 2.5 + active_bonus + recency_bonus
        scored.append((final_score, r))
    scored.sort(key=lambda pair: (-pair[0], -int(pair[1]["at_ms"] or 0), int(pair[1]["doc_id"])))
    return scored


def _like_fallback(
    cat_path: Path,
    qinfo: dict[str, Any],
    *,
    scope_key: str,
    states: list[str],
    kinds: list[str] | None,
    since_ms: int | None,
    until_ms: int | None,
    limit: int,
    reason: str,
) -> dict[str, Any]:
    cat_uri = cat_path.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(cat_uri, uri=True, timeout=15.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA query_only=ON")
        raw_terms = [t for t in qinfo["raw_terms"] if t][:8]
        if not raw_terms:
            return {"matches": [], "degraded": True, "degraded_reason": reason, "tier": "like_fallback", "index_stats": {}}
        state_marks = ",".join("?" for _ in states)
        where_parts = [f"state IN ({state_marks})"]
        params: list[Any] = list(states)
        if scope_key:
            where_parts.append("scope_key = ?")
            params.append(scope_key)
        if kinds:
            k_marks = ",".join("?" for _ in kinds)
            where_parts.append(f"kind IN ({k_marks})")
            params.extend(kinds)
        if since_ms is not None:
            where_parts.append("at_ms >= ?")
            params.append(int(since_ms))
        if until_ms is not None:
            where_parts.append("at_ms <= ?")
            params.append(int(until_ms))
        like_clauses = []
        for t in raw_terms:
            like_clauses.append("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')")
            pat = f"%{_escape_like(t)}%"
            params.extend([pat, pat])
        where_parts.append("(" + " OR ".join(like_clauses) + ")")
        sql = (
            "SELECT doc_id, kind, state, source_id, rel_path, seq_start, seq_end, at_ms, title, body, meta_json "
            f"FROM docs WHERE {' AND '.join(where_parts)} ORDER BY at_ms DESC, doc_id ASC LIMIT ?"
        )
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()
        matches = [_format_row(r, 1.0, qinfo["raw_terms"]) for r in rows]
        return {
            "matches": matches,
            "degraded": True,
            "degraded_reason": reason,
            "tier": "like_fallback",
            "index_stats": {"indexed_docs": 0, "degraded": True},
        }
    finally:
        conn.close()


def search_ranked(
    catalog_path: Path | str,
    index_path: Path | str,
    query: str,
    *,
    scope_key: str = "",
    include_archived: bool = False,
    kinds: list[str] | None = None,
    since_ms: int | None = None,
    until_ms: int | None = None,
    limit: int = 20,
) -> dict[str, Any]:
    """Dual-DB read-only FTS5 ranked search with CROSS JOIN plan and B12 fallback."""
    cat_p = Path(catalog_path).expanduser()
    idx_p = Path(index_path).expanduser()
    cap = max(1, min(int(limit or 20), 200))
    states = ["active", "archived"] if include_archived else ["active"]
    clean_kinds = [str(k) for k in (kinds or []) if k in ("rollout", "evidence", "fact")] or None

    if not cat_p.is_file():
        return {"matches": [], "degraded": False, "degraded_reason": None, "tier": "empty", "index_stats": {"indexed_docs": 0}}

    qinfo = _tokenize_query_terms(query)
    if not qinfo["raw_terms"]:
        return {"matches": [], "degraded": False, "degraded_reason": None, "tier": "empty", "index_stats": {}}

    if not idx_p.is_file():
        return _like_fallback(
            cat_p,
            qinfo,
            scope_key=scope_key,
            states=states,
            kinds=clean_kinds,
            since_ms=since_ms,
            until_ms=until_ms,
            limit=cap,
            reason="index_missing",
        )

    idx_uri = idx_p.resolve().as_uri() + "?mode=ro"
    cat_uri = cat_p.resolve().as_uri() + "?mode=ro"
    conn = None
    try:
        conn = sqlite3.connect(idx_uri, uri=True, timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        conn.execute("ATTACH DATABASE ? AS catalog", (cat_uri,))
        meta_rows = {
            str(r["key"]): str(r["value"])
            for r in conn.execute("SELECT key, value FROM index_meta").fetchall()
        }
        # RV-022 / RV-023: reject invalidated or generation-mismatched indexes before joining.
        idx_valid = meta_rows.get("index_valid")
        if idx_valid is not None and idx_valid != "1":
            conn.close()
            conn = None
            return _like_fallback(
                cat_p,
                qinfo,
                scope_key=scope_key,
                states=states,
                kinds=clean_kinds,
                since_ms=since_ms,
                until_ms=until_ms,
                limit=cap,
                reason="index_invalidated",
            )
        cat_meta_exists = (
            conn.execute("SELECT 1 FROM catalog.sqlite_master WHERE type='table' AND name='catalog_meta'").fetchone()
            is not None
        )
        if cat_meta_exists:
            cm_row = conn.execute("SELECT value FROM catalog.catalog_meta WHERE key='catalog_gen'").fetchone()
            cat_gen = str(cm_row[0] or "") if cm_row is not None else ""
            idx_gen = str(meta_rows.get("catalog_gen") or "")
            if cat_gen and idx_gen != cat_gen:
                conn.close()
                conn = None
                return _like_fallback(
                    cat_p,
                    qinfo,
                    scope_key=scope_key,
                    states=states,
                    kinds=clean_kinds,
                    since_ms=since_ms,
                    until_ms=until_ms,
                    limit=cap,
                    reason="index_generation_mismatch",
                )
        state_marks = ",".join("?" for _ in states)
        filters = [
            f"d.state IN ({state_marks})",
            "d.doc_rev = p.doc_rev",
            "d.source_epoch = p.source_epoch",
        ]
        filter_params: list[Any] = list(states)
        if scope_key:
            filters.append("d.scope_key = ?")
            filter_params.append(scope_key)
        if clean_kinds:
            k_marks = ",".join("?" for _ in clean_kinds)
            filters.append(f"d.kind IN ({k_marks})")
            filter_params.extend(clean_kinds)
        if since_ms is not None:
            filters.append("d.at_ms >= ?")
            filter_params.append(int(since_ms))
        if until_ms is not None:
            filters.append("d.at_ms <= ?")
            filter_params.append(int(until_ms))
        where_extra = " AND ".join(filters)

        sql = (
            "SELECT d.doc_id, d.kind, d.state, d.source_id, d.rel_path, d.seq_start, d.seq_end, "
            "       d.at_ms, d.title, d.body, d.meta_json, bm25(terms, 8.0, 2.0, 0.25) AS score "
            "FROM terms "
            "CROSS JOIN posting AS p ON p.rowid = terms.rowid "
            "CROSS JOIN catalog.docs AS d ON d.doc_id = p.doc_id "
            f"WHERE terms MATCH ? AND {where_extra} "
            "ORDER BY score ASC, d.at_ms DESC, d.doc_id ASC "
            "LIMIT ?"
        )

        # Tier 1: strict AND + pairs
        match1 = _build_fts_match(qinfo, tier=1)
        rows = conn.execute(sql, [match1, *filter_params, cap]).fetchall() if match1 else []
        if rows:
            matches = [_format_row(r, -float(r["score"]), qinfo["raw_terms"]) for r in rows]
            return {
                "matches": matches,
                "degraded": False,
                "degraded_reason": None,
                "tier": "tier1_exact",
                "index_stats": {
                    "indexed_docs": int(meta_rows.get("indexed_docs") or 0),
                    "contentless_delete": meta_rows.get("contentless_delete") == "1",
                    "source_epoch": int(meta_rows.get("source_epoch") or 1),
                },
            }

        # Tier 2: OR top 80 + coverage/boundary/recency rerank
        match2 = _build_fts_match(qinfo, tier=2)
        rows2 = conn.execute(sql, [match2, *filter_params, max(80, cap)]).fetchall() if match2 else []
        reranked = _rerank_tier2(rows2, qinfo, int(time.time() * 1000))[:cap]
        matches2 = [_format_row(r, sc, qinfo["raw_terms"]) for sc, r in reranked]
        return {
            "matches": matches2,
            "degraded": False,
            "degraded_reason": None,
            "tier": "tier2_relaxed",
            "index_stats": {
                "indexed_docs": int(meta_rows.get("indexed_docs") or 0),
                "contentless_delete": meta_rows.get("contentless_delete") == "1",
                "source_epoch": int(meta_rows.get("source_epoch") or 1),
            },
        }
    except sqlite3.DatabaseError as exc:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            conn = None
        return _like_fallback(
            cat_p,
            qinfo,
            scope_key=scope_key,
            states=states,
            kinds=clean_kinds,
            since_ms=since_ms,
            until_ms=until_ms,
            limit=cap,
            reason=f"fts5_fallback:{type(exc).__name__}",
        )
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
