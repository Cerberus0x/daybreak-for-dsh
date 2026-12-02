#!/usr/bin/env python3
"""phase-2 的受限 agent 工具循环（artifact parity 版）

与上游的差异（有意为之，已记录）：
- 上游走原生 tool calling（`input` 里的 `additional_tools`）；这里用**严格的 JSON action 协议**，
  因为多数中转站不支持原生 tools，而 action 协议在任何 OpenAI 兼容端点上都能跑。
- 工具集等价：list / read / write / delete；`apply_patch` 不是产物等价的必要条件。
- 沙箱：所有路径限制在 memory_root 内，拒绝 `..`、绝对路径与 symlink。
"""
from __future__ import annotations

import codecs
import http.client
import ipaddress
import json
import os
import re
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

ACTION_SCHEMA = {
    "type": "object",
    "properties": {
        "thought": {"type": "string"},
        "action": {"type": "string", "enum": ["list", "read", "write", "delete", "done"]},
        "path": {"type": ["string", "null"]},
        "content": {"type": ["string", "null"]},
    },
    "required": ["thought", "action", "path", "content"],
    "additionalProperties": False,
}

MAX_TURNS = 10
MAX_EXPLORE_ACTIONS = 4  # list 与 read 共享额度，失败的尝试也计数。

SECRET_RE = re.compile(r"\b(sk-[A-Za-z0-9_\-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b")


def redact(text: str) -> str:
    return SECRET_RE.sub("[REDACTED_SECRET]", text)


class ConfigError(RuntimeError):
    """Raised when required model endpoint configuration is missing, invalid, or forbidden."""


class UpstreamError(RuntimeError):
    """Raised when an upstream Responses endpoint call fails."""

    def __init__(self, message: str, *, status: int | None = None, retryable: bool = False):
        super().__init__(message)
        self.status = status
        self.retryable = retryable


class AgentRunError(RuntimeError):
    """Phase 2 未完成。调用方不能仅凭工作区已有的产物判定成功。"""


CONTROL_NAMES = {".git", ".codex-baseline", ".gitignore"}
DIFF_NAME = "phase2_workspace_diff.md"


_BASE_URL_RE = re.compile(r"^(https?)://([^/?#\s\\@]+)(/[^?#\s\\]*)?$", re.IGNORECASE)
_IPV6_AUTHORITY_RE = re.compile(r"^(\[[^\]]+\])(?::(.*))?$")


def validate_base_url(raw_url: str | None) -> str:
    if not isinstance(raw_url, str):
        raise ConfigError("base_url is required")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw_url):
        raise ConfigError("invalid base_url: control characters are not allowed")
    url = raw_url.strip(" ")
    if not url:
        raise ConfigError("base_url is required (empty base_url)")
    m = _BASE_URL_RE.match(url)
    if m is None:
        raise ConfigError("invalid base_url: expected http:// or https:// URL without query, fragment, or userinfo")

    authority = m.group(2)
    if authority.startswith("["):
        m_v6 = _IPV6_AUTHORITY_RE.match(authority)
        if m_v6 is None:
            raise ConfigError("invalid base_url: malformed IPv6 host")
        host_part, port_str = m_v6.group(1), m_v6.group(2)
        try:
            ipaddress.ip_address(host_part[1:-1])
        except ValueError as exc:
            raise ConfigError("invalid base_url: invalid IPv6 host") from exc
    else:
        if "[" in authority or "]" in authority or authority.count(":") > 1:
            raise ConfigError("invalid base_url: malformed host or port")
        if ":" in authority:
            host_part, port_str = authority.split(":", 1)
        else:
            host_part, port_str = authority, None

    if not host_part:
        raise ConfigError("invalid base_url: host is required")
    if port_str is not None:
        if not re.fullmatch(r"[0-9]+", port_str):
            raise ConfigError("invalid base_url: invalid port")
        port_num = int(port_str)
        if port_num < 1 or port_num > 65535:
            raise ConfigError("invalid base_url: port out of range")

    try:
        parsed = urllib.parse.urlsplit(url)
        parsed_port = parsed.port
    except ValueError as exc:
        raise ConfigError("invalid base_url: malformed URL") from exc

    if (
        parsed.scheme not in ("http", "https")
        or not parsed.netloc
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query != ""
        or parsed.fragment != ""
    ):
        raise ConfigError("invalid base_url: expected http:// or https:// URL")
    if port_str is not None:
        if parsed_port is None or parsed_port < 1 or parsed_port > 65535 or parsed_port != int(port_str):
            raise ConfigError("invalid base_url: invalid port")
    return url.rstrip("/")


def validate_endpoint_config(cfg: Any) -> str:
    if getattr(cfg, "read_only", False):
        raise ConfigError("model endpoint operations are disabled in read_only mode")
    return validate_base_url(getattr(cfg, "base_url", None))


def atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.tmp.", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def atomic_write_text(path: Path, text: str, encoding: str = "utf-8") -> None:
    atomic_write_bytes(path, text.encode(encoding))


def _safe(root: Path, rel: str | None, *, write: bool = True) -> Path:
    """把相对路径钉在 memory_root 内：拒绝绝对路径、父目录、隐藏/控制路径、越界符号链接。"""
    root_r = Path(os.path.realpath(root))
    if not rel:
        return root_r
    p = Path(rel)
    if p.is_absolute():
        raise ValueError(f"absolute path rejected: {rel}")
    if any(part == ".." for part in p.parts):
        raise ValueError(f"parent traversal rejected: {rel}")
    if any(part.startswith(".") and part not in (".",) for part in p.parts):
        raise ValueError(f"hidden/control path rejected: {rel}")
    if p.name in CONTROL_NAMES or (write and p.name == DIFF_NAME):
        raise ValueError(f"control path rejected: {rel}")
    target = Path(os.path.realpath(root_r / p))
    if target != root_r and root_r not in target.parents:
        raise ValueError(f"escapes memory root: {rel}")
    if any(part in CONTROL_NAMES for part in target.parts):
        raise ValueError(f"control path rejected: {rel}")
    return target


@dataclass
class Transcript:
    actions: list[dict[str, Any]] = field(default_factory=list)

    def add(self, action: str, path: str | None, ok: bool, detail: str) -> None:
        self.actions.append({"action": action, "path": path, "ok": ok, "detail": redact(detail)[:300]})

    def as_prompt(self) -> str:
        if not self.actions:
            return "(no actions yet)"
        return "\n".join(
            f"{i}. {a['action']} {a['path'] or ''} -> {'ok' if a['ok'] else 'error'}: {a['detail']}"
            for i, a in enumerate(self.actions, 1)
        )


def _iter_sse_events(resp):
    """Parse SSE event blocks separated by blank lines (LF / CRLF / CR) with multi-line data: support."""
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    buf = ""
    data_lines: list[str] = []
    first_chunk = True

    def flush_event() -> str | None:
        if not data_lines:
            return None
        payload = "\n".join(data_lines)
        data_lines.clear()
        return payload

    def process_line(line: str) -> str | None:
        if line == "":
            return flush_event()
        if line.startswith(":"):
            return None
        if ":" in line:
            field_name, value = line.split(":", 1)
            if value.startswith(" "):
                value = value[1:]
        else:
            field_name, value = line, ""
        if field_name == "data":
            data_lines.append(value)
        return None

    for raw in resp:
        chunk = raw if isinstance(raw, str) else decoder.decode(raw, final=False)
        if first_chunk:
            first_chunk = False
            if chunk.startswith("\ufeff"):
                chunk = chunk[1:]
        buf += chunk
        while buf:
            rn = buf.find("\r\n")
            n = buf.find("\n")
            r_pos = buf.find("\r")
            candidates: list[tuple[int, int]] = []
            if rn != -1:
                candidates.append((rn, 2))
            if n != -1:
                candidates.append((n, 1))
            if r_pos != -1 and r_pos != rn:
                if r_pos == len(buf) - 1:
                    # Wait for next chunk to distinguish trailing CR from split CRLF.
                    pass
                else:
                    candidates.append((r_pos, 1))
            if not candidates:
                break
            pos, sep_len = min(candidates, key=lambda item: item[0])
            line = buf[:pos]
            buf = buf[pos + sep_len :]
            ev = process_line(line)
            if ev is not None:
                yield ev

    tail = decoder.decode(b"", final=True)
    if tail:
        buf += tail
    while buf:
        rn = buf.find("\r\n")
        n = buf.find("\n")
        r_pos = buf.find("\r")
        candidates = [(p, sep) for p, sep in ((rn, 2), (n, 1), (r_pos, 1)) if p != -1]
        if not candidates:
            # Unterminated partial line at EOF means truncated event stream.
            raise UpstreamError("upstream SSE truncated mid-line at EOF", retryable=True)
        pos, sep_len = min(candidates, key=lambda item: item[0])
        line = buf[:pos]
        buf = buf[pos + sep_len :]
        ev = process_line(line)
        if ev is not None:
            yield ev

    if data_lines:
        raise UpstreamError("upstream SSE truncated mid-event at EOF", retryable=True)


def _post_responses(url: str, body: dict, api_key: str, attempts: int = 3, *, opener=None):
    """Single shared strict SSE / Responses client with retry classification."""
    validate_base_url(url)
    attempts = max(1, int(attempts))
    payload_body = dict(body)
    payload_body["stream"] = True
    req_bytes = json.dumps(payload_body).encode("utf-8")
    last: Exception | None = None

    for i in range(attempts):
        req = urllib.request.Request(
            url,
            data=req_bytes,
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
        )
        do_open = opener or urllib.request.urlopen
        try:
            with do_open(req, timeout=600) as r:
                headers = getattr(r, "headers", None) or {}
                ctype = str(headers.get("Content-Type", "")).lower()
                if "event-stream" not in ctype:
                    data = json.loads(r.read())
                    if isinstance(data, dict) and data.get("error"):
                        err_obj = data["error"]
                        err_code = err_obj.get("code") or err_obj.get("type") if isinstance(err_obj, dict) else ""
                        suffix = f" code={err_code}" if err_code else ""
                        raise UpstreamError(f"upstream response error{suffix}", retryable=False)
                    return data

                deltas: list[str] = []
                finals: list[str] = []
                final: dict | None = None
                completed = False

                for payload in _iter_sse_events(r):
                    if payload == "[DONE]":
                        continue
                    ev = json.loads(payload)
                    if not isinstance(ev, dict):
                        raise UpstreamError("upstream SSE event is not a JSON object", retryable=True)
                    t = ev.get("type")
                    if t in ("response.failed", "error") or (t is None and "error" in ev):
                        resp_err = (ev.get("response") or {}).get("error") if isinstance(ev.get("response"), dict) else None
                        err_obj = ev.get("error") or resp_err
                        err_code = err_obj.get("code") or err_obj.get("type") if isinstance(err_obj, dict) else ""
                        suffix = f" code={err_code}" if err_code else ""
                        raise UpstreamError(
                            f"upstream SSE failed: event={t or 'error'}{suffix}",
                            retryable=False,
                        )
                    if t == "response.output_text.delta":
                        deltas.append(ev.get("delta") or "")
                    elif t == "response.output_item.done":
                        item = ev.get("item") or {}
                        for c in item.get("content") or []:
                            if isinstance(c, dict) and c.get("type") in ("output_text", "text"):
                                finals.append(c.get("text") or "")
                    elif t in ("response.completed", "response.done"):
                        resp_obj = ev.get("response", ev)
                        if isinstance(resp_obj, dict) and resp_obj.get("status") == "failed":
                            err_obj = resp_obj.get("error")
                            err_code = err_obj.get("code") or err_obj.get("type") if isinstance(err_obj, dict) else ""
                            suffix = f" code={err_code}" if err_code else ""
                            raise UpstreamError(f"upstream SSE completed with status=failed{suffix}", retryable=False)
                        final = resp_obj if isinstance(resp_obj, dict) else {}
                        completed = True

                if not completed:
                    raise UpstreamError(
                        "upstream SSE truncated: missing response.completed/response.done terminal event",
                        retryable=True,
                    )
                text = "".join(deltas) if deltas else "".join(finals)
                if text:
                    return {"output_text": text}
                return final or {}
        except UpstreamError as e:
            if not e.retryable:
                raise
            last = e
        except urllib.error.HTTPError as e:
            code = int(getattr(e, "code", 0) or 0)
            try:
                e.close()
            except Exception:  # noqa: BLE001
                pass
            if 400 <= code <= 499 and code not in (408, 429):
                raise UpstreamError(
                    f"upstream HTTP {code} (non-retryable)",
                    status=code,
                    retryable=False,
                ) from None
            last = UpstreamError(f"upstream HTTP {code}", status=code, retryable=True)
        except (
            urllib.error.URLError,
            http.client.HTTPException,
            TimeoutError,
            json.JSONDecodeError,
            ConnectionError,
            OSError,
        ) as e:
            last = UpstreamError(f"upstream transport error: {type(e).__name__}", retryable=True)

        if i + 1 < attempts:
            time.sleep(min(2 ** i, 8))

    raise UpstreamError(
        f"upstream failed after {attempts} attempts: {last}",
        status=getattr(last, "status", None),
        retryable=False,
    )


def _call(cfg, model: str, developer_text: str, user_text: str) -> dict:
    base_url = validate_endpoint_config(cfg)
    body = {
        "model": model,
        "input": [
            {"type": "message", "role": "developer",
             "content": [{"type": "input_text", "text": developer_text}]},
            {"type": "message", "role": "user",
             "content": [{"type": "input_text", "text": user_text}]},
        ],
        "text": {"verbosity": "low",
                 "format": {"type": "json_schema", "name": "memory_action", "strict": True,
                            "schema": ACTION_SCHEMA}},
        "reasoning": {"effort": "low", "context": "all_turns"},
        "store": False,
        "include": ["reasoning.encrypted_content"],
    }
    data = _post_responses(base_url + "/responses", body, cfg.api_key)
    text = data.get("output_text")
    if not isinstance(text, str):
        text = "".join(
            c.get("text", "")
            for item in data.get("output", [])
            for c in (item.get("content") or [])
            if c.get("type") in ("output_text", "text")
        )
    text = text.strip()
    if text.startswith("```"):
        text = text.split("```")[1] if "```" in text[3:] else text[3:]
        text = text.lstrip("json").strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        if "{" not in text:
            raise ValueError("invalid JSON action object") from None
        dec = json.JSONDecoder()
        try:
            obj, _ = dec.raw_decode(text[text.index("{") :])
        except json.JSONDecodeError:
            raise ValueError("invalid JSON action object") from None
        return obj


def run_agent(cfg, root: Path, developer_text: str, goal: str, model: str,
              max_turns: int = MAX_TURNS) -> Transcript:
    root.mkdir(parents=True, exist_ok=True)
    summary = root.resolve() / "memory_summary.md"
    required = [summary]
    if getattr(cfg, "version", "v2") == "v1":
        required.append(summary.with_name("MEMORY.md"))
    # 即使从空目录启动，也给每个必需产物和最后的 done 预留一轮。
    explore_left = min(MAX_EXPLORE_ACTIONS, max(0, max_turns - len(required) - 1))
    summary_written = False
    tr = Transcript()
    for turn in range(1, max_turns + 1):
        if summary_written:
            nudge = ("产物已成功写入。若内容已满意，**直接输出 action=done 结束**；"
                     "仅在确需修正时才继续 write。不要再重复写相同内容。")
        else:
            nudge = "尚未产出 memory_summary.md。本轮**必须** write 一份非空内容。"
        user = "\n\n".join([
            goal,
            "## 已执行的动作与结果\n" + tr.as_prompt(),
            f"## 下一步（{turn}/{max_turns}）\n输出一个动作。list/read 合计剩余 {explore_left} 次，"
            "用尽后只接受 write/delete/done。" + nudge +
            " done 前以下文件都须存在且非空：" + ", ".join(p.name for p in required),
        ])
        try:
            step = _call(cfg, model, developer_text, user)
        except ConfigError:
            raise
        except Exception as e:  # noqa: BLE001
            raise AgentRunError(f"turn {turn}/{max_turns}: model call failed: {redact(str(e))}") from e
        if not isinstance(step, dict):
            raise AgentRunError(f"turn {turn}/{max_turns}: expected a JSON action object")
        action = step.get("action")
        path = step.get("path")
        if action in ("list", "read"):
            if not explore_left:
                raise AgentRunError(f"turn {turn}/{max_turns}: {action} rejected, exploration budget exhausted")
            explore_left -= 1
        try:
            if action == "done":
                if not summary_written:
                    raise ValueError("memory_summary.md needs a successful write in this run")
                for artifact in required:
                    if artifact.is_symlink() or not artifact.is_file():
                        raise ValueError(f"{artifact.name} must be a regular file")
                    if not artifact.read_text(encoding="utf-8").strip():
                        raise ValueError(f"{artifact.name} must be a non-empty regular file")
                tr.add("done", None, True, "accepted")
                return tr
            target = _safe(root, path, write=(action in ("write", "delete")))
            if action == "list":
                entries = sorted(
                    p.name + ("/" if p.is_dir() else "")
                    for p in target.iterdir()
                ) if target.is_dir() else []
                tr.add("list", path, True, ", ".join(entries[:60]))
            elif action == "read":
                text = target.read_text(encoding="utf-8", errors="replace")
                tr.add("read", path, True, f"read {len(text)} chars")
            elif action == "write":
                content = step.get("content") or ""
                if target in required and not content.strip():
                    raise ValueError(f"{target.name} requires non-empty content")
                data = content.encode("utf-8")
                if target == summary and summary_written and target.exists() and data == target.read_bytes():
                    tr.add("done", path, True, "identical rewrite == done")
                    return tr
                atomic_write_bytes(target, data)
                if target == summary:
                    summary_written = True
                tr.add("write", path, True, f"wrote {len(data)}B")
            elif action == "delete":
                target.unlink()
                if target == summary:
                    summary_written = False
                tr.add("delete", path, True, "deleted")
            else:
                tr.add(str(action), path, False, "unknown action")
        except Exception as e:  # noqa: BLE001
            tr.add(str(action), path, False, str(e))
    reason = f"no accepted done within {max_turns} turns"
    if tr.actions and not tr.actions[-1]["ok"]:
        last = tr.actions[-1]
        reason += f"; last {last['action']} rejected: {last['detail']}"
    err = AgentRunError(reason)
    err.transcript = tr
    raise err
