#!/usr/bin/env python3
"""retrieval —— 记忆检索面（对齐上游 list / read / search 三工具语义）

上游契约要点：
- 路径必须落在 memory root 内：拒绝 `..`、绝对路径、隐藏组件、symlink 逃逸
- list: 目录排序返回，跳过隐藏与 symlink；cursor 是**数字下标**；超过 max_results 给 next_cursor
- read: `line_offset` 1-based；`max_lines` 限制行数；再按 token 预算截断；返回 start_line_number
- search: 多个 query；match_mode = any | all_on_same_line | all_within_lines{line_count}；
          结果按 (path, 行号) 升序；支持 context_lines / case_sensitive / normalized
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_LIST_MAX = 2000
DEFAULT_SEARCH_MAX = 200
DEFAULT_READ_MAX_TOKENS = 20_000
APPROX_BYTES_PER_TOKEN = 4


class RetrievalError(Exception):
    pass


def _root(root: Path | str) -> Path:
    return Path(os.path.realpath(root))


def _archive_dir(root: Path) -> Path:
    return Path(os.path.realpath(root.parent)) / "rollout_archive"


def _archive_safe(root: Path, rel: str) -> Path:
    p = Path(rel)
    if p.is_absolute():
        raise RetrievalError(f"absolute path rejected: {rel}")
    if any(part == ".." for part in p.parts):
        raise RetrievalError(f"parent traversal rejected: {rel}")
    if any(part.startswith(".") for part in p.parts):
        raise RetrievalError(f"hidden path rejected: {rel}")
    if not p.parts or p.parts[0] != "rollout_archive":
        raise RetrievalError(f"invalid archive path: {rel}")
    arch_r = _archive_dir(root)
    if len(p.parts) == 1:
        return arch_r
    if len(p.parts) != 2:
        raise RetrievalError(f"nested archive path rejected: {rel}")
    name = p.parts[1]
    if not name.endswith(".md"):
        raise RetrievalError(f"unsupported archive file type: {rel}")
    candidate = arch_r / name
    if candidate.is_symlink():
        raise RetrievalError(f"symlink rejected: {rel}")
    target = Path(os.path.realpath(candidate))
    if target.parent != arch_r:
        raise RetrievalError(f"escapes archive root: {rel}")
    return target


def _safe_or_archive(root: Path, rel: str | None) -> tuple[Path, bool]:
    if rel and rel.replace("\\", "/").split("/", 1)[0] == "rollout_archive":
        return _archive_safe(root, rel.replace("\\", "/")), True
    return _safe(root, rel), False


def _safe(root: Path, rel: str | None) -> Path:
    root_r = Path(os.path.realpath(root))
    if not rel:
        return root_r
    p = Path(rel)
    if p.is_absolute():
        raise RetrievalError(f"absolute path rejected: {rel}")
    if any(part == ".." for part in p.parts):
        raise RetrievalError(f"parent traversal rejected: {rel}")
    if any(part.startswith(".") for part in p.parts):
        raise RetrievalError(f"hidden path rejected: {rel}")
    target = Path(os.path.realpath(root_r / p))
    if target != root_r and root_r not in target.parents:
        raise RetrievalError(f"escapes memory root: {rel}")
    return target


def _parse_cursor(cursor: str | None, total: int) -> int:
    if not cursor:
        return 0
    try:
        idx = int(cursor)
    except ValueError as e:
        raise RetrievalError(f"invalid cursor: {cursor}") from e
    if idx < 0 or idx > total:
        raise RetrievalError("cursor exceeds result count")
    return idx


@dataclass
class ListResult:
    path: str | None
    entries: list[dict] = field(default_factory=list)
    next_cursor: str | None = None
    truncated: bool = False


@dataclass
class ReadResult:
    path: str
    start_line_number: int
    content: str
    truncated: bool


@dataclass
class SearchResult:
    queries: list[str]
    match_mode: str
    path: str | None
    matches: list[dict] = field(default_factory=list)
    next_cursor: str | None = None
    truncated: bool = False


def list_dir(root: Path | str, path: str | None = None, cursor: str | None = None,
             max_results: int | None = None, view: str = "active") -> ListResult:
    root = _root(root)
    if view not in ("active", "archived", "all"):
        raise RetrievalError(f"unknown view: {view}")
    limit = max(1, min(max_results or DEFAULT_LIST_MAX, DEFAULT_LIST_MAX))
    start, is_arch = _safe_or_archive(root, path)
    entries: list[dict] = []
    if is_arch:
        if not start.exists():
            _parse_cursor(cursor, 0)
            return ListResult(path=path, entries=[], next_cursor=None, truncated=False)
        if start.is_file():
            entries.append({"path": f"rollout_archive/{start.name}", "entry_type": "file", "state": "archived"})
        else:
            for child in sorted(start.iterdir(), key=lambda p: p.name):
                if child.name.startswith(".") or child.is_symlink() or not child.is_file() or not child.name.endswith(".md"):
                    continue
                entries.append({"path": f"rollout_archive/{child.name}", "entry_type": "file", "state": "archived"})
    else:
        if view in ("active", "all"):
            if not start.exists():
                if not path and view == "active":
                    _parse_cursor(cursor, 0)
                    return ListResult(path=path, entries=[], next_cursor=None, truncated=False)
                if path:
                    raise RetrievalError(f"not found: {path}")
            elif start.is_file():
                entries.append({"path": os.path.relpath(start, root), "entry_type": "file"})
            else:
                for child in sorted(start.iterdir(), key=lambda p: p.name):
                    if child.name.startswith(".") or child.is_symlink():
                        continue
                    kind = "directory" if child.is_dir() else "file" if child.is_file() else None
                    if kind:
                        entries.append({"path": os.path.relpath(child, root), "entry_type": kind})
        if view in ("archived", "all") and not path:
            arch_r = _archive_dir(root)
            if arch_r.is_dir():
                for child in sorted(arch_r.iterdir(), key=lambda p: p.name):
                    if child.name.startswith(".") or child.is_symlink() or not child.is_file() or not child.name.endswith(".md"):
                        continue
                    entries.append({"path": f"rollout_archive/{child.name}", "entry_type": "file", "state": "archived"})
    idx = _parse_cursor(cursor, len(entries))
    end = min(idx + limit, len(entries))
    next_cursor = str(end) if end < len(entries) else None
    return ListResult(path=path, entries=entries[idx:end], next_cursor=next_cursor,
                      truncated=next_cursor is not None)


def read_file(root: Path | str, path: str, line_offset: int = 1, max_lines: int | None = None,
              max_tokens: int = DEFAULT_READ_MAX_TOKENS) -> ReadResult:
    root = _root(root)
    if line_offset < 1:
        raise RetrievalError("line_offset must be >= 1")
    if max_lines is not None and max_lines < 1:
        raise RetrievalError("max_lines must be >= 1")
    if max_tokens < 1:
        raise RetrievalError("max_tokens must be >= 1")
    target, _is_arch = _safe_or_archive(root, path)
    if not target.is_file():
        raise RetrievalError(f"not a file: {path}")
    lines = target.read_text(encoding="utf-8", errors="replace").splitlines(keepends=True)
    if line_offset > len(lines):
        raise RetrievalError("line_offset exceeds file length")
    chunk = lines[line_offset - 1: (line_offset - 1 + max_lines) if max_lines else None]
    text = "".join(chunk)
    budget = max_tokens * APPROX_BYTES_PER_TOKEN
    truncated = False
    if len(text.encode()) > budget:
        text = text.encode()[:budget].decode("utf-8", "ignore")
        truncated = True
    return ReadResult(path=path, start_line_number=line_offset, content=text, truncated=truncated)


def _normalize(s: str, normalized: bool) -> str:
    return " ".join(s.split()).lower() if normalized else s


def search(root: Path | str, queries: list[str], match_mode: str = "any", path: str | None = None,
           cursor: str | None = None, context_lines: int = 0, case_sensitive: bool = False,
           normalized: bool = False, max_results: int | None = None, view: str = "active") -> SearchResult:
    root = _root(root)
    if view not in ("active", "archived", "all"):
        raise RetrievalError(f"unknown view: {view}")
    qs = [q.strip() for q in queries]
    if not qs or any(not q for q in qs):
        raise RetrievalError("queries must not be empty")
    if context_lines < 0:
        raise RetrievalError("context_lines must be >= 0")
    within_lines = None
    if match_mode.startswith("all_within_lines"):
        if ":" in match_mode:
            try:
                within_lines = int(match_mode.split(":")[-1])
            except ValueError as e:
                raise RetrievalError(f"invalid match_mode: {match_mode}") from e
        else:
            within_lines = 1
        if within_lines < 1:
            raise RetrievalError(f"invalid match_mode: {match_mode}")
    elif match_mode not in ("any", "all_on_same_line"):
        raise RetrievalError(f"unknown match_mode: {match_mode}")

    limit = max(1, min(max_results or DEFAULT_SEARCH_MAX, DEFAULT_SEARCH_MAX))
    file_items: list[tuple[Path, str]] = []
    start, is_arch = _safe_or_archive(root, path)
    if is_arch:
        if start.is_file():
            file_items.append((start, f"rollout_archive/{start.name}"))
        elif start.is_dir():
            for p in sorted(start.iterdir(), key=lambda x: x.name):
                if p.is_file() and not p.is_symlink() and not p.name.startswith(".") and p.name.endswith(".md"):
                    file_items.append((p, f"rollout_archive/{p.name}"))
    else:
        if view in ("active", "all"):
            if not start.exists():
                if not path and view == "active":
                    _parse_cursor(cursor, 0)
                    return SearchResult(queries=qs, match_mode=match_mode, path=path, matches=[],
                                        next_cursor=None, truncated=False)
                if path:
                    raise RetrievalError(f"not found: {path}")
            else:
                active_files = [start] if start.is_file() else sorted(
                    p for p in start.rglob("*") if p.is_file() and not p.is_symlink()
                    and not any(part.startswith(".") for part in p.relative_to(start).parts))
                for p in active_files:
                    file_items.append((p, os.path.relpath(p, root)))
        if view in ("archived", "all") and not path:
            arch_r = _archive_dir(root)
            if arch_r.is_dir():
                for p in sorted(arch_r.iterdir(), key=lambda x: x.name):
                    if p.is_file() and not p.is_symlink() and not p.name.startswith(".") and p.name.endswith(".md"):
                        file_items.append((p, f"rollout_archive/{p.name}"))

    matches = []
    for f, rel_label in file_items:
        try:
            lines = f.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        hay = [_normalize(l, normalized) for l in lines]
        needle = [(_normalize(q, normalized) if not case_sensitive else q) for q in qs]
        for i, line in enumerate(hay):
            probe = line if case_sensitive else line.lower()
            targets = needle if case_sensitive else [n.lower() for n in needle]
            if match_mode == "any":
                hit = any(t in probe for t in targets)
                hit_q = [q for q, t in zip(qs, targets) if t in probe]
            elif match_mode == "all_on_same_line":
                hit = all(t in probe for t in targets)
                hit_q = list(qs) if hit else []
            else:
                window = "\n".join(hay[i:i + (within_lines or 1)])
                probe_w = window if case_sensitive else window.lower()
                hit = all(t in probe_w for t in targets)
                hit_q = list(qs) if hit else []
            if hit:
                lo = max(0, i - context_lines)
                hi = min(len(lines), i + context_lines + 1)
                matches.append({"path": rel_label, "match_line_number": i + 1,
                                "content_start_line_number": lo + 1,
                                "content": "\n".join(lines[lo:hi]),
                                "matched_queries": hit_q})
    matches.sort(key=lambda m: (m["path"], m["match_line_number"]))
    idx = _parse_cursor(cursor, len(matches))
    end = min(idx + limit, len(matches))
    next_cursor = str(end) if end < len(matches) else None
    return SearchResult(queries=qs, match_mode=match_mode, path=path, matches=matches[idx:end],
                        next_cursor=next_cursor, truncated=next_cursor is not None)


def summary_for_prompt(root: Path | str, budget_tokens: int = 2_500) -> str:
    """对齐上游：summary 先按 token 预算截断，再作为注入文本返回。"""
    root = _root(root)
    p = root / "memory_summary.md"
    if not p.is_file():
        return ""
    text = p.read_text(encoding="utf-8", errors="replace")
    budget = budget_tokens * APPROX_BYTES_PER_TOKEN
    if len(text.encode()) <= budget:
        return text
    return text.encode()[:budget].decode("utf-8", "ignore")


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
) -> dict:
    """Facade over search_index.search_ranked (dual-DB RO FTS5 + B12 fallback)."""
    import search_index as search_index_mod  # type: ignore

    return search_index_mod.search_ranked(
        catalog_path,
        index_path,
        query,
        scope_key=scope_key,
        include_archived=include_archived,
        kinds=kinds,
        since_ms=since_ms,
        until_ms=until_ms,
        limit=limit,
    )


def _table_exists(conn, name: str) -> bool:
    if conn is None:
        return False
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (name,),
    ).fetchone()
    return row is not None


def _is_denied_session(conn, session_id: str) -> bool:
    if not session_id or not _table_exists(conn, "rv_deny"):
        return False
    row = conn.execute(
        "SELECT 1 FROM rv_deny WHERE kind='session' AND target_id=?",
        (str(session_id),),
    ).fetchone()
    return row is not None


def _is_ineligible_session(conn, session_id: str) -> bool:
    """Centralized source eligibility check: deny, thread_state!=enabled, or quarantined (RV-006)."""
    if not session_id:
        return True
    if _is_denied_session(conn, session_id):
        return True
    if _table_exists(conn, "thread_state"):
        ts_row = conn.execute(
            "SELECT memory_mode FROM thread_state WHERE thread_id=?",
            (str(session_id),),
        ).fetchone()
        if ts_row is not None and str(ts_row["memory_mode"]) != "enabled":
            return True
    if _table_exists(conn, "stage1_outputs"):
        cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
        if "taint_reextract_pending" in cols:
            q_row = conn.execute(
                "SELECT taint_reextract_pending FROM stage1_outputs WHERE thread_id=?",
                (str(session_id),),
            ).fetchone()
            if q_row is not None and int(q_row["taint_reextract_pending"] or 0) != 0:
                return True
    return False


def _eligible_summary_fallback(conn, session_id: str, *, scope_key: str = "") -> str:
    if not session_id or _is_ineligible_session(conn, session_id) or not _table_exists(conn, "stage1_outputs"):
        return ""
    scope_key_str = str(scope_key or "").strip()
    if scope_key_str:
        s_cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
        if "scope_key" not in s_cols:
            return ""
        row = conn.execute(
            "SELECT rollout_summary FROM stage1_outputs WHERE thread_id=? AND scope_key=?",
            (str(session_id), scope_key_str),
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT rollout_summary FROM stage1_outputs WHERE thread_id=?",
            (str(session_id),),
        ).fetchone()
    if row is None:
        return ""
    return str(row["rollout_summary"] or "").strip()


def read_evidence(
    home: Path | str,
    conn,
    *,
    doc_id: int | None = None,
    evidence_ref: str | None = None,
    scope_key: str = "",
    max_tokens: int = DEFAULT_READ_MAX_TOKENS,
) -> dict:
    """Resolve raw evidence from evidence_spans/catalog.sqlite with strict scope & deny checks."""
    import json as _json
    import sqlite3 as _sqlite3

    home_p = Path(os.path.realpath(home))
    cat_p = home_p / "catalog.sqlite"
    budget_bytes = max(1, int(max_tokens or DEFAULT_READ_MAX_TOKENS)) * APPROX_BYTES_PER_TOKEN
    scope_key_str = str(scope_key or "").strip()

    def _scope_matches(row_scope) -> bool:
        if not scope_key_str:
            return True
        return bool(str(row_scope or "").strip()) and str(row_scope).strip() == scope_key_str

    def _clip(text: str) -> tuple[str, bool]:
        raw = str(text or "")
        enc = raw.encode("utf-8")
        if len(enc) <= budget_bytes:
            return raw, False
        return enc[:budget_bytes].decode("utf-8", "ignore"), True

    # #1: Explicitly reject conflicting doc_id + evidence_ref combinations before any lookup.
    if doc_id is not None and isinstance(evidence_ref, str) and evidence_ref.strip():
        raise RetrievalError("conflicting doc_id and evidence_ref")

    # Support explicit `span:<id>` or `<session_id>:<seq>` evidence_ref formats.
    if isinstance(evidence_ref, str) and evidence_ref.strip():
        ref = evidence_ref.strip()
        if ".." in ref or ref.startswith("/") or ref.startswith("\\"):
            raise RetrievalError("invalid evidence_ref")
        if ref.startswith("span:") and ref[5:].isdigit():
            if _table_exists(conn, "evidence_spans"):
                span_id = int(ref[5:])
                row = conn.execute(
                    "SELECT span_id, scope_key, session_id, seq, role, ts_ms, text, state "
                    "FROM evidence_spans WHERE span_id=?",
                    (span_id,),
                ).fetchone()
                if row is not None:
                    sid = str(row["session_id"])
                    if str(row["state"]) != "active" or _is_ineligible_session(conn, sid):
                        raise RetrievalError("evidence denied or unavailable")
                    if not _scope_matches(row["scope_key"]):
                        raise RetrievalError("scope mismatch")
                    txt, trunc = _clip(str(row["text"] or ""))
                    return {
                        "evidence_ref": f"span:{int(row['span_id'])}",
                        "session_id": sid,
                        "seq": int(row["seq"]) if row["seq"] is not None else None,
                        "role": str(row["role"] or ""),
                        "ts_ms": int(row["ts_ms"] or 0),
                        "content": txt,
                        "truncated": trunc,
                        "provenance_level": "raw_event",
                    }
        elif ":" in ref:
            sid_part, seq_part = ref.rsplit(":", 1)
            if sid_part and seq_part.isdigit():
                if _is_ineligible_session(conn, sid_part):
                    raise RetrievalError("evidence denied or unavailable")
                seq_val = int(seq_part)
                session_in_scope = False
                if scope_key_str and _table_exists(conn, "stage1_outputs"):
                    s_cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(stage1_outputs)").fetchall()}
                    if "scope_key" in s_cols:
                        s_row = conn.execute(
                            "SELECT 1 FROM stage1_outputs WHERE thread_id=? AND scope_key=? LIMIT 1",
                            (sid_part, scope_key_str),
                        ).fetchone()
                        if s_row is not None:
                            session_in_scope = True
                if _table_exists(conn, "evidence_spans"):
                    q_row = conn.execute(
                        "SELECT 1 FROM evidence_spans WHERE session_id=? AND seq=? AND state!='active' LIMIT 1",
                        (sid_part, seq_val),
                    ).fetchone()
                    if q_row is not None:
                        raise RetrievalError("evidence quarantined or unavailable")
                    row = conn.execute(
                        "SELECT span_id, scope_key, session_id, seq, role, ts_ms, text, state "
                        "FROM evidence_spans WHERE session_id=? AND seq=? AND state='active' LIMIT 1",
                        (sid_part, seq_val),
                    ).fetchone()
                    if row is not None:
                        if not _scope_matches(row["scope_key"]):
                            raise RetrievalError("scope mismatch")
                        txt, trunc = _clip(str(row["text"] or ""))
                        return {
                            "evidence_ref": f"span:{int(row['span_id'])}",
                            "session_id": str(row["session_id"]),
                            "seq": seq_val,
                            "role": str(row["role"] or ""),
                            "ts_ms": int(row["ts_ms"] or 0),
                            "content": txt,
                            "truncated": trunc,
                            "provenance_level": "raw_event",
                        }
                    if scope_key_str and not session_in_scope:
                        act_row = conn.execute(
                            "SELECT 1 FROM evidence_spans WHERE session_id=? AND state='active' AND scope_key=? LIMIT 1",
                            (sid_part, scope_key_str),
                        ).fetchone()
                        if act_row is not None:
                            session_in_scope = True
                excl_ranges: list = []
                if _table_exists(conn, "rv_meta"):
                    ex_row = conn.execute(
                        "SELECT value FROM rv_meta WHERE key=?",
                        (f"taint_exclude_ranges:{sid_part}",),
                    ).fetchone()
                    if ex_row is not None and ex_row["value"]:
                        try:
                            parsed_ex = _json.loads(ex_row["value"])
                            if isinstance(parsed_ex, list):
                                excl_ranges = parsed_ex
                        except (TypeError, ValueError):
                            excl_ranges = []
                # Not present in evidence_spans: return summary_fallback + pointer for bounded cold lookup (RV-032/#1).
                fallback_summary, fb_trunc = _clip(
                    _eligible_summary_fallback(conn, sid_part, scope_key=scope_key_str)
                )
                return {
                    "evidence_ref": ref,
                    "session_id": sid_part,
                    "seq": seq_val,
                    "content": fallback_summary,
                    "summary_fallback": fallback_summary,
                    "truncated": fb_trunc,
                    "provenance_level": "summary_only",
                    "needs_cold_lookup": True,
                    "session_in_scope": session_in_scope,
                    "exclude_seq_ranges": excl_ranges,
                }

    if doc_id is not None and cat_p.is_file():
        cat_uri = cat_p.resolve().as_uri() + "?mode=ro"
        c_conn = _sqlite3.connect(cat_uri, uri=True, timeout=15.0)
        c_conn.row_factory = _sqlite3.Row
        try:
            c_conn.execute("PRAGMA query_only=ON")
            row = c_conn.execute("SELECT * FROM docs WHERE doc_id=?", (int(doc_id),)).fetchone()
            if row is None or str(row["state"]) == "denied":
                raise RetrievalError("document not found")
            if not _scope_matches(row["scope_key"]):
                raise RetrievalError("scope mismatch")
            sid = str(row["source_id"] or "")
            if _is_ineligible_session(conn, sid):
                raise RetrievalError("evidence denied or unavailable")
            kind = str(row["kind"] or "")
            meta = {}
            try:
                meta = _json.loads(row["meta_json"] or "{}")
            except (TypeError, ValueError):
                meta = {}
            if kind == "evidence":
                txt, trunc = _clip(str(row["body"] or ""))
                return {
                    "doc_id": int(row["doc_id"]),
                    "evidence_ref": f"span:{meta.get('span_id')}" if meta.get("span_id") else f"{sid}:{row['seq_start']}",
                    "session_id": sid,
                    "seq": row["seq_start"],
                    "role": str(meta.get("role") or ""),
                    "ts_ms": int(row["at_ms"] or 0),
                    "content": txt,
                    "truncated": trunc,
                    "provenance_level": "raw_event",
                }
            if kind == "fact":
                txt, trunc = _clip(str(row["body"] or ""))
                return {
                    "doc_id": int(row["doc_id"]),
                    "evidence_ref": f"{sid}:{row['seq_start']}" if row["seq_start"] is not None else "",
                    "session_id": sid,
                    "seq": row["seq_start"],
                    "content": txt,
                    "truncated": trunc,
                    "fact": meta,
                    "provenance_level": "verified_fact",
                }
            rel_path = str(row["rel_path"] or "")
            if rel_path:
                rr = read_file(home_p / "memories_v2", rel_path, max_tokens=max_tokens)
                return {
                    "doc_id": int(row["doc_id"]),
                    "path": rel_path,
                    "session_id": sid,
                    "content": rr.content,
                    "truncated": rr.truncated,
                    "provenance_level": "summary_only",
                }
            txt, trunc = _clip(str(row["body"] or ""))
            return {
                "doc_id": int(row["doc_id"]),
                "session_id": sid,
                "content": txt,
                "truncated": trunc,
                "provenance_level": "summary_only",
            }
        finally:
            c_conn.close()

    raise RetrievalError("evidence not found")
