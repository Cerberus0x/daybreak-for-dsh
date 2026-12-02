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
             max_results: int | None = None) -> ListResult:
    root = _root(root)
    limit = max(1, min(max_results or DEFAULT_LIST_MAX, DEFAULT_LIST_MAX))
    start = _safe(root, path)
    if not start.exists():
        if not path:
            _parse_cursor(cursor, 0)
            return ListResult(path=path, entries=[], next_cursor=None, truncated=False)
        raise RetrievalError(f"not found: {path}")
    if start.is_file():
        entries = [{"path": os.path.relpath(start, root), "entry_type": "file"}]
    else:
        entries = []
        for child in sorted(start.iterdir(), key=lambda p: p.name):
            if child.name.startswith(".") or child.is_symlink():
                continue
            kind = "directory" if child.is_dir() else "file" if child.is_file() else None
            if kind:
                entries.append({"path": os.path.relpath(child, root), "entry_type": kind})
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
    target = _safe(root, path)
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
           normalized: bool = False, max_results: int | None = None) -> SearchResult:
    root = _root(root)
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
    start = _safe(root, path)
    if not start.exists():
        if not path:
            _parse_cursor(cursor, 0)
            return SearchResult(queries=qs, match_mode=match_mode, path=path, matches=[],
                                next_cursor=None, truncated=False)
        raise RetrievalError(f"not found: {path}")
    files = [start] if start.is_file() else sorted(
        p for p in start.rglob("*") if p.is_file() and not p.is_symlink()
        and not any(part.startswith(".") for part in p.relative_to(start).parts))

    matches = []
    for f in files:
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
                matches.append({"path": os.path.relpath(f, root), "match_line_number": i + 1,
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
