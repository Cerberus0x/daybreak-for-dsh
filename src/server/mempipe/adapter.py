#!/usr/bin/env python3
"""adapter —— 把宿主 harness 的会话格式转成 mempipe 的抽取输入

mempipe 内核只认「response_item 列表」：每项形如
    {"type": "message", "role": "user"|"assistant", "content": [{"type": "input_text", "text": ...}]}
    {"type": "function_call", "name": ..., "arguments": ...}
    {"type": "function_call_output", "output": ...}

适配层负责把 DSH / 通用格式转成这个形状，内核与宿主解耦。
"""
from __future__ import annotations

import io
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MEMORY_TOOL_NAMES = frozenset({"memory_list", "memory_read", "memory_search"})
MAX_ZSTD_DECOMPRESS_BYTES = 64 * 1024 * 1024


def _is_noise_user_text(s: str) -> bool:
    return (
        s.startswith("<system-reminder>")
        or s.startswith("<available_skills>")
        or s.startswith("Time sampled while preparing turn")
    )


def _seq_in_ranges(seq: int | None, ranges: list[tuple[int, int | None]] | None) -> bool:
    if seq is None or not ranges:
        return False
    for entry in ranges:
        if not entry or len(entry) < 1:
            continue
        lo = entry[0]
        hi = entry[1] if len(entry) > 1 else None
        if not isinstance(lo, int) or isinstance(lo, bool):
            continue
        if seq < lo:
            continue
        if hi is None or (isinstance(hi, int) and not isinstance(hi, bool) and seq <= hi):
            return True
    return False


def _read_stream_capped(stream: io.BufferedIOBase | Any, limit: int = MAX_ZSTD_DECOMPRESS_BYTES) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = stream.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise ValueError(f"zstd stream exceeds {limit} byte limit")
        chunks.append(chunk)
    return b"".join(chunks)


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
    exclude_seq_ranges: list[tuple[int, int | None]] | None = None,
) -> dict[str, Any]:
    """Convert DSH session v4 event log + header into mempipe's extraction payload."""
    hdr = header if isinstance(header, dict) else {}
    resolved_tid = thread_id or hdr.get("id") or ""
    resolved_cwd = cwd or hdr.get("cwd") or ""
    explicit_ws_root_seen = False
    last_ts_ms = _to_epoch_ms(hdr.get("createdAt")) or 0
    last_event_seq = 0
    items: list[dict[str, Any]] = []
    memory_call_ids: set[str] = set()
    sealed_exclude_ranges: list[list[int]] = []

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
        if etype == "workspace-root/change":
            # RV-033: authoritative workspace-root/change overrides stale header.cwd.
            if isinstance(data.get("cwd"), str) and data["cwd"].strip():
                resolved_cwd = data["cwd"]
                explicit_ws_root_seen = True
            continue
        if etype == "working-directory/change":
            # RV-033: deprecated working-directory/change is ignored in DSH v4 resolver.
            continue

        raw_ts = ev.get("time") if ev.get("time") is not None else ev.get("timestamp")
        ev_ms = _to_epoch_ms(raw_ts)
        raw_seq = ev.get("seq") if ev.get("seq") is not None else ev.get("eventSeq")
        has_real_seq = isinstance(raw_seq, int) and not isinstance(raw_seq, bool) and raw_seq >= 0
        real_seq: int | None = raw_seq if has_real_seq else None
        ev_seq = real_seq if real_seq is not None else (idx + 1)

        if etype in ("user/message", "tool/result"):
            msg_chk = data.get("message") if isinstance(data.get("message"), dict) else data
            src_chk = data.get("source") if isinstance(data.get("source"), dict) else (
                msg_chk.get("source") if isinstance(msg_chk.get("source"), dict) else {}
            )
            if src_chk.get("removed") is True and real_seq is not None:
                src_seqs = ev.get("sourceEventSeqs")
                if not isinstance(src_seqs, list):
                    src_seqs = data.get("sourceEventSeqs") if isinstance(data.get("sourceEventSeqs"), list) else []
                for old_s in src_seqs:
                    if isinstance(old_s, int) and not isinstance(old_s, bool) and old_s <= real_seq:
                        sealed_exclude_ranges.append([old_s, real_seq])
                sop = ev.get("surfaceOp") if isinstance(ev.get("surfaceOp"), dict) else (
                    data.get("surfaceOp") if isinstance(data.get("surfaceOp"), dict) else {}
                )
                sop_start = sop.get("startSeq")
                if isinstance(sop_start, int) and not isinstance(sop_start, bool) and sop_start <= real_seq:
                    sealed_exclude_ranges.append([sop_start, real_seq])
                if ev_ms and ev_ms > last_ts_ms:
                    last_ts_ms = ev_ms
                if ev_seq > last_event_seq:
                    last_event_seq = ev_seq
                continue

        if etype == "user/message":
            msg = data.get("message") if isinstance(data.get("message"), dict) else data
            source = data.get("source") if isinstance(data.get("source"), dict) else (
                msg.get("source") if isinstance(msg.get("source"), dict) else {}
            )
            kind = source.get("kind")
            if kind and kind != "user":
                continue
            raw_parts = msg.get("content")
            parts: list[dict[str, Any]] = []
            if isinstance(raw_parts, str):
                s = raw_parts.strip()
                if s and not _is_noise_user_text(s):
                    parts.append({"type": "input_text", "text": s})
            elif isinstance(raw_parts, list):
                for p in raw_parts:
                    if isinstance(p, str):
                        s = p.strip()
                        if s and not _is_noise_user_text(s):
                            parts.append({"type": "input_text", "text": s})
                    elif isinstance(p, dict) and p.get("type") in ("text", "input_text"):
                        s = str(p.get("text") or "").strip()
                        if not s or _is_noise_user_text(s):
                            continue
                        parts.append({"type": "input_text", "text": s})
                    elif isinstance(p, dict) and p.get("type") in ("image", "input_image"):
                        parts.append({"type": "input_image"})
            if parts:
                items.append({
                    "type": "message",
                    "role": "user",
                    "content": parts,
                    "seq": real_seq,
                    "ts_ms": ev_ms,
                })
                if ev_ms and ev_ms > last_ts_ms:
                    last_ts_ms = ev_ms
                if ev_seq > last_event_seq:
                    last_event_seq = ev_seq

        elif etype == "assistant/message":
            if _seq_in_ranges(real_seq, exclude_seq_ranges):
                continue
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
                items.append({
                    "type": "message",
                    "role": "assistant",
                    "content": parts,
                    "seq": real_seq,
                    "ts_ms": ev_ms,
                })
                if ev_ms and ev_ms > last_ts_ms:
                    last_ts_ms = ev_ms
                if ev_seq > last_event_seq:
                    last_event_seq = ev_seq

        elif etype == "tool/call":
            name = str(data.get("name") or "tool")
            call_id = data.get("callId")
            if name in MEMORY_TOOL_NAMES:
                if isinstance(call_id, str) and call_id:
                    memory_call_ids.add(call_id)
                continue
            if _seq_in_ranges(real_seq, exclude_seq_ranges):
                continue
            raw_args = data.get("arguments")
            if name == "render_ui":
                args_str = '{"summary":"rendered interactive UI"}'
            elif isinstance(raw_args, str):
                args_str = _clip(raw_args, 2000)
            else:
                args_str = _clip(json.dumps(raw_args or {}, ensure_ascii=False), 2000)
            items.append({
                "type": "function_call",
                "name": name,
                "arguments": args_str,
                "seq": real_seq,
                "ts_ms": ev_ms,
            })
            if ev_ms and ev_ms > last_ts_ms:
                last_ts_ms = ev_ms
            if ev_seq > last_event_seq:
                last_event_seq = ev_seq

        elif etype == "tool/result":
            msg = data.get("message") if isinstance(data.get("message"), dict) else {}
            msg_src = msg.get("source") if isinstance(msg.get("source"), dict) else {}
            call_id = msg.get("toolCallId") or msg_src.get("callId") or data.get("callId")
            tool_name = data.get("name") or msg_src.get("name")
            if (isinstance(call_id, str) and call_id in memory_call_ids) or tool_name in MEMORY_TOOL_NAMES:
                continue
            if _seq_in_ranges(real_seq, exclude_seq_ranges):
                continue
            raw_parts = msg.get("content") if isinstance(msg, dict) else []
            texts: list[str] = []
            if isinstance(raw_parts, list):
                for p in raw_parts:
                    if isinstance(p, dict) and isinstance(p.get("text"), str):
                        texts.append(p["text"])
            out = _clip("\n".join(texts).strip(), 2000)
            items.append({
                "type": "function_call_output",
                "output": out,
                "seq": real_seq,
                "ts_ms": ev_ms,
            })
            if ev_ms and ev_ms > last_ts_ms:
                last_ts_ms = ev_ms
            if ev_seq > last_event_seq:
                last_event_seq = ev_seq

    if last_ts_ms <= 0:
        last_ts_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    last_ts = last_ts_ms // 1000
    if not resolved_tid:
        resolved_tid = "dsh-unknown"
    out_payload: dict[str, Any] = {
        "thread_id": resolved_tid,
        "cwd": resolved_cwd,
        "updated_at": last_ts,
        "updated_at_ms": last_ts_ms,
        "last_event_seq": last_event_seq,
        "items": items,
    }
    if sealed_exclude_ranges:
        out_payload["sealed_exclude_ranges"] = sealed_exclude_ranges
    return out_payload


def _decompress_zstd_bytes(p: Path) -> bytes:
    try:
        from compression import zstd as _stdlib_zstd  # type: ignore

        with _stdlib_zstd.open(p, "rb") as fh:
            return _read_stream_capped(fh)
    except ImportError:
        pass
    try:
        import zstandard  # type: ignore

        dctx = zstandard.ZstdDecompressor()
        with p.open("rb") as raw_fh:
            with dctx.stream_reader(raw_fh) as reader:
                return _read_stream_capped(reader)
    except ImportError:
        pass
    proc = subprocess.Popen(["zstd", "-dc", str(p)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdout is not None
    try:
        data = _read_stream_capped(proc.stdout)
    except Exception:
        proc.kill()
        proc.wait()
        raise
    err = proc.stderr.read() if proc.stderr is not None else b""
    rc = proc.wait()
    if rc != 0:
        raise subprocess.CalledProcessError(rc, ["zstd", "-dc", str(p)], stderr=err)
    return data


def from_dsh_v4_file(
    path: Path | str,
    *,
    thread_id: str | None = None,
    exclude_seq_ranges: list[tuple[int, int | None]] | None = None,
) -> dict[str, Any]:
    """Read DSH session.v4.jsonl or session.v4.jsonl.zstd/.zst -> extraction payload."""
    p = Path(path).expanduser()
    if p.suffix in (".zstd", ".zst") or p.name.endswith(".jsonl.zstd") or p.name.endswith(".jsonl.zst"):
        raw_text = _decompress_zstd_bytes(p).decode("utf-8", errors="replace")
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
    payload = from_dsh_v4_events(events, exclude_seq_ranges=exclude_seq_ranges)
    if payload["thread_id"] == "dsh-unknown":
        payload["thread_id"] = fallback_tid
    elif thread_id:
        payload["thread_id"] = thread_id
    return payload
