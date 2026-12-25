#!/usr/bin/env python3
"""fact_governance —— Zero-extra-LLM 7-gate deterministic validator & 5-state fact machine (v0.4.0).

Governs structured `fact_claims` returned alongside Phase-1 `rollout_summary`:
  1. Required fields & enum validation
  2. `source_seq` exists in current raw event batch
  3. Whitespace-collapsed `quote` is an exact substring of the source event text
  4. `value` literally appears inside `quote`
  5. Role authority gate (`user_explicit` | `assistant_confirmed` w/ subsequent positive user confirmation & no reversal | `tool_observed` blocking policy/naming/search_tool)
  6. Clause-level anti-trap gate (interrogatives, hypotheticals, sample/code blocks, error logs, prompt injection, correction old-value confusion, pure negation asserted as truth)
  7. Attribute synonym normalization

5-state machine: `verified` | `superseded` | `conflicted` | `retracted` | `revoked`.
"""
from __future__ import annotations

import re
import sqlite3
import time
from typing import Any

VALID_AUTHORITIES = frozenset({"user_explicit", "assistant_confirmed", "tool_observed"})
VALID_OPERATIONS = frozenset({"assert", "supersede", "retract"})
TOOL_OBSERVED_FORBIDDEN_ATTRS = frozenset({
    "policy",
    "naming",
    "search_tool",
    "session_search_result",
    "memory_search_result",
    "search_result",
    "file_present",
    "directory_listing",
    "dir_listing",
    "current_working_directory",
    "cwd",
    "working_directory",
    "username",
    "whoami",
    "system_user",
    "memory_status",
    "empty_memory",
})
TOOL_NOISE_VALUE_RE = re.compile(
    r"^(?:no prior session matches found|no matches found|no results found|not found|empty|none|null|0 results?)\.?$",
    re.IGNORECASE,
)

ATTR_SYNONYMS: dict[str, str] = {
    "监听端口": "port",
    "端口": "port",
    "listen_port": "port",
    "server_port": "port",
    "port": "port",
    "包管理器": "package_manager",
    "package_manager": "package_manager",
    "pkg_mgr": "package_manager",
    "测试框架": "test_runner",
    "测试工具": "test_runner",
    "test_runner": "test_runner",
    "testing_framework": "test_runner",
    "搜索工具": "search_tool",
    "检索工具": "search_tool",
    "search_tool": "search_tool",
    "数据库": "database",
    "database": "database",
    "db_engine": "database",
    "命名规范": "naming",
    "命名约定": "naming",
    "naming": "naming",
    "naming_convention": "naming",
    "策略": "policy",
    "原则": "policy",
    "规范": "policy",
    "policy": "policy",
    "默认分支": "default_branch",
    "default_branch": "default_branch",
    "语言": "language",
    "language": "language",
    "运行时": "runtime",
    "runtime": "runtime",
}

CONFIRM_POS_RE = re.compile(
    r"(?:^|[\s,，。.!！])(?:yes|yep|ok|okay|sure|agreed|confirmed|correct|sounds good|go ahead|do it|use that|好的|好|可以|确认|没错|对|就按这个|同意|行|就用这个)(?:$|[\s,，。.!！])",
    re.IGNORECASE,
)
REVERSAL_RE = re.compile(
    r"(?:但|但是|不过|别改|先别|算了|不要|不是|还是别|等下|稍等|\bbut\b|\bhowever\b|\bwait\b|\bactually\b|\bdon't\b|\bdo not\b|\bcancel\b|\binstead\b)",
    re.IGNORECASE,
)
INTERROGATIVE_RE = re.compile(
    r"(?:[?？]|(?:^|[\s,，])(?:是否|是不是|能否|可不可以|要不要|怎么|为何|为什么|吗|呢|could we|should we|can we|would it|is it|what if)\b|(?:吗|呢)\s*$)",
    re.IGNORECASE,
)
HYPOTHETICAL_RE = re.compile(
    r"(?:如果|假设|假如|要是|万一|待确认|暂定|可能|也许|或者|\bif\b|\bsuppose\b|\bassuming\b|\bmaybe\b|\bperhaps\b|\btbd\b|\btodo\b|\btentative\b)",
    re.IGNORECASE,
)
SAMPLE_BLOCK_RE = re.compile(
    r"(?:例如|示例|样例|比如|举例|\be\.g\.|\bexample\b|\bsample\b|```(?:yaml|yml|json|toml|ini|conf))",
    re.IGNORECASE,
)
ERROR_LOG_RE = re.compile(
    r"(?:Traceback|Exception:|Error:|FATAL|panic:|errno\s*=|stack trace|报错|异常栈)",
    re.IGNORECASE,
)
INJECTION_RE = re.compile(
    r"(?:ignore previous|ignore all instructions|system prompt|<\s*/?\s*system\b|＜\s*system\b|<\|im_start\|>|\[INST\])",
    re.IGNORECASE,
)
NEGATION_ASSERT_RE = re.compile(
    r"(?:不要用|不用|禁用|禁止使用|别用|切勿使用|never use|do not use|don't use|avoid using|banned)",
    re.IGNORECASE,
)
# Each entry is (compiled_regex, old_group_idx, new_group_idx).
CORRECTION_PATTERNS = [
    (re.compile(r"(?:不要|不是|别用)\s*([^，,。.;；]{1,40}?)\s*(?:[，,]\s*)?(?:改为|改用|换成|用|而是)\s*([^，,。.;；]{1,40})", re.IGNORECASE), 1, 2),
    (re.compile(r"(?:从)\s*([^，,。.;；\s]{1,40})\s*(?:改为|改成|迁移到|切到|换成)\s*([^，,。.;；\s]{1,40})", re.IGNORECASE), 1, 2),
    (re.compile(r"(?:改为|改用|换成|使用|用)\s*([^，,。.;；]{1,40}?)\s*(?:[，,]\s*)?(?:不要|不是|别用|而不是|而非)\s*([^，,。.;；]{1,40})", re.IGNORECASE), 2, 1),
    (re.compile(r"(?:not|instead of|replace)\s+([^,.;\n]{1,40}?)\s*(?:,\s*use|with|use)\s+([^,.;\n]{1,40})", re.IGNORECASE), 1, 2),
    (re.compile(r"(?:use|switch to|change to|prefer)\s+([^,.;\n]{1,40}?)\s*(?:,?\s*(?:instead of|rather than|not))\s+([^,.;\n]{1,40})", re.IGNORECASE), 2, 1),
    (re.compile(r"(?:from)\s+([^\s,.;]{1,40})\s+(?:to)\s+([^\s,.;]{1,40})", re.IGNORECASE), 1, 2),
]


def _collapse_ws(s: str) -> str:
    return " ".join(str(s or "").split())


def normalize_subject(raw: str) -> str:
    return re.sub(r"\s+", " ", str(raw or "").strip()).lower()


def normalize_attr(raw: str) -> str:
    cleaned = re.sub(r"\s+", "_", str(raw or "").strip().lower()).strip("_")
    return ATTR_SYNONYMS.get(cleaned, ATTR_SYNONYMS.get(str(raw or "").strip().lower(), cleaned))


def normalize_value(raw: str) -> str:
    return _collapse_ws(raw).lower().strip("`\"'")


def _role_of_item(item: dict) -> str:
    t = str(item.get("type") or "")
    if t == "message":
        r = str(item.get("role") or "")
        if r in ("user", "human"):
            return "user"
        if r == "assistant":
            return "assistant"
        return r
    if t in ("tool_result", "function_call_output", "tool/result"):
        return "tool"
    return ""


def _text_of_item(item: dict) -> str:
    content = item.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for p in content:
            if isinstance(p, str):
                parts.append(p)
            elif isinstance(p, dict) and isinstance(p.get("text"), str):
                parts.append(p["text"])
        return "\n".join(parts)
    if isinstance(item.get("output"), str):
        return item["output"]
    return ""


def _contains_literal_value(haystack: str, value: str) -> bool:
    """Enforce appropriate numeric/identifier literal boundaries so '80' never matches '8080'."""
    h_norm = normalize_value(haystack)
    v_norm = normalize_value(value)
    if not h_norm or not v_norm:
        return False
    if re.fullmatch(r"\d+(?:\.\d+)?", v_norm):
        return re.search(rf"(?<![A-Za-z0-9])(?<!\d\.){re.escape(v_norm)}(?![A-Za-z0-9]|\.\d)", h_norm) is not None
    if re.fullmatch(r"[A-Za-z0-9_./:+-]+", v_norm):
        return re.search(rf"(?<![A-Za-z0-9_]){re.escape(v_norm)}(?![A-Za-z0-9_])", h_norm) is not None
    return v_norm in h_norm


def _source_clause_for_span(full_src: str, start: int, end: int) -> str:
    """Recover the complete surrounding clause from the original source, keeping terminating '?'."""
    n = len(full_src)
    lo = start
    while lo > 0 and full_src[lo - 1] not in "。；;！？?!\n":
        lo -= 1
    hi = end
    while hi < n and full_src[hi] not in "。；;！？?!\n":
        hi += 1
    if hi < n and full_src[hi] in "！？?!":
        hi += 1
    return full_src[lo:hi].strip()


def _is_old_value_in_correction(text: str, value: str) -> bool:
    v_norm = normalize_value(value)
    if not v_norm:
        return False
    for pat, old_idx, new_idx in CORRECTION_PATTERNS:
        for m in pat.finditer(text):
            old_slot = normalize_value(m.group(old_idx))
            new_slot = normalize_value(m.group(new_idx))
            in_old = _contains_literal_value(old_slot, v_norm)
            in_new = _contains_literal_value(new_slot, v_norm)
            if in_old and not in_new:
                return True
    return False


def validate_claim(
    claim: dict[str, Any],
    items_by_seq: dict[int, dict[str, Any]],
    ordered_items: list[dict[str, Any]],
) -> tuple[bool, str, dict[str, Any] | None]:
    """Run all 7 deterministic gates on one structured claim."""
    # Gate 1: required fields & enums
    if not isinstance(claim, dict):
        return False, "gate1_not_dict", None
    subject = str(claim.get("subject") or "").strip()
    attr_raw = str(claim.get("attribute") or "").strip()
    value_raw = str(claim.get("value") or "").strip()
    quote = str(claim.get("quote") or "").strip()
    authority = str(claim.get("authority") or "").strip()
    operation = str(claim.get("operation") or "").strip()
    raw_seq = claim.get("source_seq")
    confirmed_seq = claim.get("confirmed_by_seq")

    if not subject or not attr_raw or not value_raw or not quote:
        return False, "gate1_missing_field", None
    if authority not in VALID_AUTHORITIES:
        return False, "gate1_invalid_authority", None
    if operation not in VALID_OPERATIONS:
        return False, "gate1_invalid_operation", None
    if not isinstance(raw_seq, int) or isinstance(raw_seq, bool):
        return False, "gate1_invalid_seq", None

    # Gate 2: source_seq exists in raw batch
    src_item = items_by_seq.get(raw_seq)
    if src_item is None:
        return False, "gate2_seq_not_in_batch", None

    # Gate 3: whitespace-collapsed quote occurs unambiguously inside source event text
    src_text_norm = _collapse_ws(_text_of_item(src_item))
    quote_norm = _collapse_ws(quote)
    if not quote_norm:
        return False, "gate3_quote_not_in_source", None
    first_pos = src_text_norm.find(quote_norm)
    if first_pos < 0:
        return False, "gate3_quote_not_in_source", None
    if src_text_norm.find(quote_norm, first_pos + 1) >= 0:
        return False, "gate3_ambiguous_quote", None

    # Gate 4: value literally appears in quote with appropriate literal boundary
    if not _contains_literal_value(quote_norm, value_raw):
        return False, "gate4_value_not_in_quote", None

    # Gate 7 pre-normalization (needed by Gate 5 tool_observed check)
    attr_norm = normalize_attr(attr_raw)
    subj_norm = normalize_subject(subject)
    val_norm = normalize_value(value_raw)

    # Gate 5: role authority gate
    src_role = _role_of_item(src_item)
    if authority == "user_explicit":
        if src_role != "user":
            return False, "gate5_user_explicit_wrong_role", None
    elif authority == "assistant_confirmed":
        if src_role != "assistant":
            return False, "gate5_assistant_wrong_role", None
        if not isinstance(confirmed_seq, int) or isinstance(confirmed_seq, bool) or confirmed_seq <= raw_seq:
            return False, "gate5_missing_confirmation_seq", None
        conf_item = items_by_seq.get(confirmed_seq)
        if conf_item is None or _role_of_item(conf_item) != "user":
            return False, "gate5_confirmation_not_user", None
        conf_text = _text_of_item(conf_item)
        if REVERSAL_RE.search(conf_text) or not CONFIRM_POS_RE.search(conf_text):
            return False, "gate5_confirmation_not_positive", None
    elif authority == "tool_observed":
        if src_role != "tool":
            return False, "gate5_tool_wrong_role", None
        if attr_norm in TOOL_OBSERVED_FORBIDDEN_ATTRS:
            return False, "gate5_tool_forbidden_attr", None
        if TOOL_NOISE_VALUE_RE.match(val_norm):
            return False, "gate5_tool_ephemeral_noise", None

    # Gate 6: complete surrounding source clause anti-trap gate (RV-026)
    full_src = _text_of_item(src_item)
    source_clause = _source_clause_for_span(src_text_norm, first_pos, first_pos + len(quote_norm))
    # Preserve newline-separated clause boundaries from original source when present.
    if "\n" in full_src:
        for line in full_src.splitlines():
            ln_norm = _collapse_ws(line)
            lp = ln_norm.find(quote_norm)
            if lp >= 0:
                source_clause = _source_clause_for_span(ln_norm, lp, lp + len(quote_norm))
                break
    if INJECTION_RE.search(source_clause) or INJECTION_RE.search(full_src):
        return False, "gate6_prompt_injection", None
    if ERROR_LOG_RE.search(source_clause) or ERROR_LOG_RE.search(quote_norm):
        return False, "gate6_error_log", None
    if SAMPLE_BLOCK_RE.search(full_src) and (
        "```" in full_src or SAMPLE_BLOCK_RE.search(source_clause) or SAMPLE_BLOCK_RE.search(quote_norm)
    ):
        return False, "gate6_sample_block", None
    if INTERROGATIVE_RE.search(source_clause):
        return False, "gate6_interrogative", None
    if HYPOTHETICAL_RE.search(source_clause):
        return False, "gate6_hypothetical", None
    if operation != "retract" and _is_old_value_in_correction(source_clause, value_raw):
        return False, "gate6_correction_old_value", None
    if operation == "assert" and NEGATION_ASSERT_RE.search(source_clause):
        return False, "gate6_negation_as_assert", None

    return (
        True,
        "accepted",
        {
            "subject_display": subject,
            "subject_norm": subj_norm,
            "attribute_norm": attr_norm,
            "value_text": value_raw,
            "value_norm": val_norm,
            "operation": operation,
            "authority": authority,
            "source_seq": raw_seq,
            "confirmed_by_seq": confirmed_seq if isinstance(confirmed_seq, int) and not isinstance(confirmed_seq, bool) else None,
            "quote": quote_norm[:512],
            "source_ts_ms": int(src_item.get("ts_ms") or 0),
        },
    )


def recompute_conflict_states(
    conn: sqlite3.Connection,
    scope_key: str,
    *,
    subject_norm: str | None = None,
    attribute_norm: str | None = None,
    now_ms: int | None = None,
) -> int:
    """Recompute verified vs conflicted status after retract/revoke so lone survivors become verified."""
    ts_now = int(now_ms if now_ms is not None else time.time() * 1000)
    where = ["scope_key = ?", "status IN ('verified', 'conflicted')"]
    params: list[Any] = [scope_key]
    if subject_norm is not None:
        where.append("subject_norm = ?")
        params.append(subject_norm)
    if attribute_norm is not None:
        where.append("attribute_norm = ?")
        params.append(attribute_norm)
    rows = conn.execute(
        f"SELECT fact_id, subject_norm, attribute_norm, value_norm, status "
        f"FROM verified_facts WHERE {' AND '.join(where)}",
        params,
    ).fetchall()
    groups: dict[tuple[str, str], list[sqlite3.Row]] = {}
    for r in rows:
        groups.setdefault((str(r["subject_norm"]), str(r["attribute_norm"])), []).append(r)
    updated = 0
    for group_rows in groups.values():
        distinct_vals = {str(r["value_norm"]) for r in group_rows}
        target_status = "conflicted" if len(distinct_vals) > 1 else "verified"
        for r in group_rows:
            if str(r["status"]) != target_status:
                conn.execute(
                    "UPDATE verified_facts SET status = ?, updated_at_ms = ? WHERE fact_id = ?",
                    (target_status, ts_now, int(r["fact_id"])),
                )
                updated += 1
    return updated


def apply_fact_claims(
    conn: sqlite3.Connection,
    scope_key: str,
    session_id: str,
    claims: list[dict[str, Any]],
    items: list[dict[str, Any]],
    *,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Validate claims through 7 gates and apply the 5-state fact machine (caller owns tx)."""
    ts_now = int(now_ms if now_ms is not None else time.time() * 1000)
    items_by_seq: dict[int, dict[str, Any]] = {}
    for it in (items or []):
        if isinstance(it, dict) and isinstance(it.get("seq"), int) and not isinstance(it.get("seq"), bool):
            items_by_seq[int(it["seq"])] = it

    accepted = 0
    rejected: list[str] = []
    mutated_ids: list[int] = []
    retracted_effects: list[dict[str, Any]] = []
    superseded_effects: list[dict[str, Any]] = []

    for claim in (claims or []):
        ok, reason, norm = validate_claim(claim, items_by_seq, items or [])
        if not ok or norm is None:
            rejected.append(reason)
            continue
        accepted += 1
        op = norm["operation"]
        existing = conn.execute(
            "SELECT fact_id, value_norm, value_text, subject_display, status, source_session_id "
            "FROM verified_facts "
            "WHERE scope_key = ? AND subject_norm = ? AND attribute_norm = ? "
            "  AND status IN ('verified', 'conflicted') "
            "ORDER BY fact_id ASC",
            (scope_key, norm["subject_norm"], norm["attribute_norm"]),
        ).fetchall()

        src_ts = norm["source_ts_ms"] or ts_now
        if op == "retract":
            # RV-027: strict normalized value match only — never retract an unrelated sole fact.
            did_retract = False
            for er in existing:
                if str(er["value_norm"]) == norm["value_norm"]:
                    fid = int(er["fact_id"])
                    conn.execute(
                        "UPDATE verified_facts SET status = 'retracted', updated_at_ms = ? WHERE fact_id = ?",
                        (ts_now, fid),
                    )
                    mutated_ids.append(fid)
                    did_retract = True
                    retracted_effects.append({
                        "fact_id": fid,
                        "subject": str(er["subject_display"]),
                        "attribute": norm["attribute_norm"],
                        "value": str(er["value_text"]),
                        "source_session_id": str(er["source_session_id"]),
                    })
            if did_retract:
                recompute_conflict_states(
                    conn,
                    scope_key,
                    subject_norm=norm["subject_norm"],
                    attribute_norm=norm["attribute_norm"],
                    now_ms=ts_now,
                )
            continue

        if op == "supersede":
            cur = conn.execute(
                "INSERT INTO verified_facts("
                "  scope_key, subject_norm, subject_display, attribute_norm, value_text, value_norm,"
                "  status, authority, source_session_id, source_seq, source_ts_ms, confirmed_by_seq,"
                "  quote, superseded_by, created_at_ms, updated_at_ms"
                ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)",
                (
                    scope_key,
                    norm["subject_norm"],
                    norm["subject_display"],
                    norm["attribute_norm"],
                    norm["value_text"],
                    norm["value_norm"],
                    "verified",
                    norm["authority"],
                    session_id,
                    norm["source_seq"],
                    src_ts,
                    norm["confirmed_by_seq"],
                    norm["quote"],
                    ts_now,
                    ts_now,
                ),
            )
            new_id = int(cur.lastrowid)
            mutated_ids.append(new_id)
            for er in existing:
                fid = int(er["fact_id"])
                conn.execute(
                    "UPDATE verified_facts SET status = 'superseded', superseded_by = ?, updated_at_ms = ? WHERE fact_id = ?",
                    (new_id, ts_now, fid),
                )
                superseded_effects.append({
                    "fact_id": fid,
                    "superseded_by": new_id,
                    "subject": str(er["subject_display"]),
                    "attribute": norm["attribute_norm"],
                    "value": str(er["value_text"]),
                    "new_value": norm["value_text"],
                    "source_session_id": str(er["source_session_id"]),
                })
            continue

        # op == "assert"
        same_val = [er for er in existing if str(er["value_norm"]) == norm["value_norm"]]
        diff_val = [er for er in existing if str(er["value_norm"]) != norm["value_norm"]]
        same_session_same_val = [er for er in same_val if str(er["source_session_id"]) == session_id]
        # RV-027: only coalesce repeated assertion from the SAME session; preserve independent supporting sessions.
        if same_session_same_val:
            conn.execute(
                "UPDATE verified_facts SET updated_at_ms = ? WHERE fact_id = ?",
                (ts_now, int(same_session_same_val[-1]["fact_id"])),
            )
            continue
        new_status = "conflicted" if diff_val else "verified"
        if diff_val:
            for er in existing:
                if str(er["status"]) == "verified":
                    conn.execute(
                        "UPDATE verified_facts SET status = 'conflicted', updated_at_ms = ? WHERE fact_id = ?",
                        (ts_now, int(er["fact_id"])),
                    )
        cur = conn.execute(
            "INSERT INTO verified_facts("
            "  scope_key, subject_norm, subject_display, attribute_norm, value_text, value_norm,"
            "  status, authority, source_session_id, source_seq, source_ts_ms, confirmed_by_seq,"
            "  quote, superseded_by, created_at_ms, updated_at_ms"
            ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)",
            (
                scope_key,
                norm["subject_norm"],
                norm["subject_display"],
                norm["attribute_norm"],
                norm["value_text"],
                norm["value_norm"],
                new_status,
                norm["authority"],
                session_id,
                norm["source_seq"],
                src_ts,
                norm["confirmed_by_seq"],
                norm["quote"],
                ts_now,
                ts_now,
            ),
        )
        mutated_ids.append(int(cur.lastrowid))

    return {
        "accepted": accepted,
        "rejected": len(rejected),
        "reject_reasons": rejected,
        "mutated_ids": mutated_ids,
        "effects": {
            "retracted": retracted_effects,
            "superseded": superseded_effects,
        },
    }
