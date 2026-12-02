#!/usr/bin/env python3
"""adapter —— 把宿主 harness 的会话格式转成 mempipe 的抽取输入

mempipe 内核只认「response_item 列表」：每项形如
    {"type": "message", "role": "user"|"assistant", "content": [{"type": "input_text", "text": ...}]}
    {"type": "function_call", "name": ..., "arguments": ...}
    {"type": "function_call_output", "output": ...}

适配层负责把 DSH / 通用格式转成这个形状，内核与宿主解耦。
"""
from __future__ import annotations

import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _clip(text: str, limit: int = 2000) -> str:
    if len(text) <= limit:
        return text
    return text[: limit - 1] + "…"


def _to_epoch_ms(ts: Any) -> int | None:
    if isinstance(ts, bool):
        return None
    if isinstance(ts, (int, float)):
        if ts <= 0:
            return None
        if ts > 10_000_000_000:
            return int(ts)
        return int(round(float(ts) * 1000))
    if isinstance(ts, str) and ts.strip():
        raw = ts.strip()
        try:
            dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(round(dt.timestamp() * 1000))
        except ValueError:
            return None
    return None


def _to_epoch_sec(ts: Any) -> int | None:
    ms = _to_epoch_ms(ts)
    return (ms // 1000) if ms is not None else None


def _msg(role: str, text: str) -> dict[str, Any]:
    return {"type": "message", "role": role, "content": [{"type": "input_text", "text": text}]}


def from_messages(messages: list[dict], *, thread_id: str, cwd: str = "",
                  updated_at: int | None = None) -> dict[str, Any]:
    """通用消息列表 → 抽取输入。

    messages: [{"role": "user"|"assistant"|"system"|"tool", "content": str|list}]
    """
    items: list[dict[str, Any]] = []
    for m in messages:
        role = m.get("role", "user")
        content = m.get("content")
        if isinstance(content, list):
            parts = []
            for c in content:
                if isinstance(c, str):
                    parts.append({"type": "input_text", "text": c})
                elif isinstance(c, dict) and c.get("type") in ("text", "input_text"):
                    parts.append({"type": "input_text", "text": c.get("text", "")})
                elif isinstance(c, dict) and c.get("type") in ("image", "input_image"):
                    parts.append({"type": "input_image"})
                elif isinstance(c, dict) and c.get("type") in ("tool_use", "function_call"):
                    items.append({"type": "function_call", "name": c.get("name", "tool"),
                                  "arguments": json.dumps(c.get("input", {}), ensure_ascii=False)})
                elif isinstance(c, dict) and c.get("type") in ("tool_result", "function_call_output"):
                    items.append({"type": "function_call_output", "output": str(c.get("content", ""))})
            if parts:
                items.append({"type": "message", "role": role, "content": parts})
        else:
            text = str(content or "")
            if text.strip():
                items.append(_msg(role, text))
    ts = updated_at if updated_at is not None else int(datetime.now(timezone.utc).timestamp())
    return {"thread_id": thread_id, "cwd": cwd, "updated_at": ts, "items": items}


def from_dsh_session(path: Path, *, thread_id: str | None = None) -> dict[str, Any]:
    """DSH 会话导出（{"messages": [...]} 或裸数组）→ 抽取输入。"""
    data = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        messages = data.get("messages") or data.get("conversation") or []
        tid = thread_id or data.get("id") or data.get("session_id") or path.stem
        cwd = data.get("cwd", "")
        ts = data.get("updated_at") or data.get("timestamp")
        updated_at = int(datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()) if isinstance(ts, str) else None
    else:
        messages, tid, cwd, updated_at = data, thread_id or path.stem, "", None
    return from_messages(messages, thread_id=tid, cwd=cwd, updated_at=updated_at)


def from_codex_rollout(path: Path) -> dict[str, Any]:
    """Codex 原生 rollout.jsonl → 抽取输入（保持原样，供对照实验用）。"""
    items, meta = [], {}
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("type") == "session_meta":
            meta = obj.get("payload", {})
        elif obj.get("type") == "response_item":
            items.append(obj.get("payload", {}))
    return {"thread_id": meta.get("id") or path.stem,
            "cwd": meta.get("cwd", ""),
            "updated_at": None,
            "items": items}


def from_dsh_v4_events(
    events: list[dict[str, Any]],
    *,
    header: dict[str, Any] | None = None,
    thread_id: str | None = None,
    cwd: str | None = None,
) -> dict[str, Any]:
    """Convert DSH session v4 event log + header into mempipe's extraction payload."""
    hdr = header if isinstance(header, dict) else {}
    resolved_tid = thread_id or hdr.get("id") or ""
    resolved_cwd = cwd or hdr.get("cwd") or ""
    last_ts_ms = _to_epoch_ms(hdr.get("createdAt")) or 0
    last_event_seq = 0
    items: list[dict[str, Any]] = []

    for idx, ev in enumerate(events or []):
        if not isinstance(ev, dict):
            continue
        etype = ev.get("type")
        if etype == "session":
            if not resolved_tid and isinstance(ev.get("id"), str):
                resolved_tid = ev["id"]
            if not resolved_cwd and isinstance(ev.get("cwd"), str):
                resolved_cwd = ev["cwd"]
            created_ms = _to_epoch_ms(ev.get("createdAt"))
            if created_ms and created_ms > last_ts_ms:
                last_ts_ms = created_ms
            continue

        data = ev.get("data") if isinstance(ev.get("data"), dict) else {}
        if etype == "working-directory/change":
            if isinstance(data.get("cwd"), str) and not cwd:
                resolved_cwd = data["cwd"]
            continue

        raw_ts = ev.get("time") if ev.get("time") is not None else ev.get("timestamp")
        ev_ms = _to_epoch_ms(raw_ts)
        raw_seq = ev.get("seq") if ev.get("seq") is not None else ev.get("eventSeq")
        ev_seq = raw_seq if isinstance(raw_seq, int) and not isinstance(raw_seq, bool) and raw_seq >= 0 else (idx + 1)

        if etype == "user/message":
            msg = data.get("message") if isinstance(data.get("message"), dict) else data
            source = msg.get("source") if isinstance(msg.get("source"), dict) else {}
            kind = source.get("kind")
            if kind and kind != "user":
                continue
            raw_parts = msg.get("content")
            parts: list[dict[str, Any]] = []
            if isinstance(raw_parts, str):
                s = raw_parts.strip()
                if s and not s.startswith("<system-reminder>") and not s.startswith("Time sampled while preparing turn"):
                    parts.append({"type": "input_text", "text": s})
            elif isinstance(raw_parts, list):
                for p in raw_parts:
                    if isinstance(p, str):
                        s = p.strip()
                        if s and not s.startswith("<system-reminder>"):
                            parts.append({"type": "input_text", "text": s})
                    elif isinstance(p, dict) and p.get("type") in ("text", "input_text"):
                        s = str(p.get("text") or "").strip()
                        if not s:
                            continue
                        if (
                            s.startswith("<system-reminder>")
                            or s.startswith("<available_skills>")
                            or s.startswith("Time sampled while preparing turn")
                        ):
                            continue
                        parts.append({"type": "input_text", "text": s})
                    elif isinstance(p, dict) and p.get("type") in ("image", "input_image"):
                        parts.append({"type": "input_image"})
            if parts:
                items.append({"type": "message", "role": "user", "content": parts})
                if ev_ms and ev_ms > last_ts_ms:
                    last_ts_ms = ev_ms
                if ev_seq > last_event_seq:
                    last_event_seq = ev_seq

        elif etype == "assistant/message":
            msg = data.get("message") if isinstance(data.get("message"), dict) else data
            raw_parts = msg.get("content")
            parts = []
            if isinstance(raw_parts, str):
                if raw_parts.strip():
                    parts.append({"type": "input_text", "text": raw_parts.strip()})
            elif isinstance(raw_parts, list):
                for p in raw_parts:
                    if isinstance(p, dict) and p.get("type") == "text":
                        s = str(p.get("text") or "").strip()
                        if s:
                            parts.append({"type": "input_text", "text": s})
            if parts:
                items.append({"type": "message", "role": "assistant", "content": parts})
                if ev_ms and ev_ms > last_ts_ms:
                    last_ts_ms = ev_ms
                if ev_seq > last_event_seq:
                    last_event_seq = ev_seq

        elif etype == "tool/call":
            name = str(data.get("name") or "tool")
            raw_args = data.get("arguments")
            if name == "render_ui":
                args_str = '{"summary":"rendered interactive UI"}'
            elif isinstance(raw_args, str):
                args_str = _clip(raw_args, 2000)
            else:
                args_str = _clip(json.dumps(raw_args or {}, ensure_ascii=False), 2000)
            items.append({"type": "function_call", "name": name, "arguments": args_str})
            if ev_ms and ev_ms > last_ts_ms:
                last_ts_ms = ev_ms
            if ev_seq > last_event_seq:
                last_event_seq = ev_seq

        elif etype == "tool/result":
            msg = data.get("message") if isinstance(data.get("message"), dict) else {}
            raw_parts = msg.get("content") if isinstance(msg, dict) else []
            texts: list[str] = []
            if isinstance(raw_parts, list):
                for p in raw_parts:
                    if isinstance(p, dict) and isinstance(p.get("text"), str):
                        texts.append(p["text"])
            out = _clip("\n".join(texts).strip(), 2000)
            items.append({"type": "function_call_output", "output": out})
            if ev_ms and ev_ms > last_ts_ms:
                last_ts_ms = ev_ms
            if ev_seq > last_event_seq:
                last_event_seq = ev_seq

    if last_ts_ms <= 0:
        last_ts_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    last_ts = last_ts_ms // 1000
    if not resolved_tid:
        resolved_tid = "dsh-unknown"
    return {
        "thread_id": resolved_tid,
        "cwd": resolved_cwd,
        "updated_at": last_ts,
        "updated_at_ms": last_ts_ms,
        "last_event_seq": last_event_seq,
        "items": items,
    }


def from_dsh_v4_file(path: Path | str, *, thread_id: str | None = None) -> dict[str, Any]:
    """Read DSH session.v4.jsonl or session.v4.jsonl.zstd -> extraction payload."""
    p = Path(path).expanduser()
    if p.suffix == ".zstd" or p.name.endswith(".jsonl.zstd"):
        try:
            import zstandard  # type: ignore

            raw_text = zstandard.ZstdDecompressor().decompress(p.read_bytes()).decode("utf-8", errors="replace")
        except ImportError:
            proc = subprocess.run(["zstd", "-dc", str(p)], check=True, capture_output=True, text=True)
            raw_text = proc.stdout
    else:
        raw_text = p.read_text(encoding="utf-8", errors="replace")

    events: list[dict[str, Any]] = []
    for line in raw_text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue

    fallback_tid = thread_id or (p.parent.name if p.name.startswith("session.") else p.stem)
    payload = from_dsh_v4_events(events)
    if payload["thread_id"] == "dsh-unknown":
        payload["thread_id"] = fallback_tid
    elif thread_id:
        payload["thread_id"] = thread_id
    return payload
