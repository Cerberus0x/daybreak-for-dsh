"""POSIX workspace locks and the size-bounded Git baseline used by phase 2."""
from __future__ import annotations

import fcntl
import json
import os
import shutil
import stat
import subprocess
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

MAX_BASELINE_FILE_BYTES = 10 * 1024 * 1024
VERSION_FILE = "codex-baseline-version"
VERSION_BYTES = b"1\n"
OWNER_MARKER = ".reverie-baseline-owner"
OWNER_VALUE = "reverie-baseline-v1"
OWNER_BYTES = b"reverie-baseline-v1\n"
LEGACY_MARKERS = (".codex-baseline", "codex-baseline-version")
LOCK_DIR = ".codex-baseline/.git"
LOCK_FILE = "codex-baseline.lock"
STAGING_PREFIX = ".reverie-baseline-tmp-"
TX_FILE = ".reverie-baseline-tx.json"
COMMIT_MSG = "Initialize Codex git baseline\n\nCo-authored-by: Codex <noreply@openai.com>"
DIFF_FILENAME = "phase2_workspace_diff.md"
DIFF_MAX_BYTES = 4 * 1024 * 1024


class BaselineConflictError(RuntimeError):
    """Raised when memory root contains a pre-existing .git not owned by REVERIE baseline."""


@contextmanager
def file_lock(path: Path, *, blocking=True):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        yield
    finally:
        os.close(fd)


def _is_owned_gitdir(gitdir: Path) -> bool:
    if gitdir.is_symlink() or not gitdir.is_dir():
        return False
    if os.path.lexists(gitdir / "commondir"):
        return False
    if (gitdir / OWNER_MARKER).is_file():
        return True
    return any(os.path.lexists(gitdir / marker) for marker in LEGACY_MARKERS)


def _assert_gitdir_safe(root: Path) -> None:
    gitdir = root / ".git"
    if os.path.lexists(gitdir) and not _is_owned_gitdir(gitdir):
        raise BaselineConflictError(
            "memory root contains an existing .git not owned by REVERIE baseline; refusing to overwrite"
        )


@contextmanager
def _baseline_lock(root: Path):
    _assert_gitdir_safe(root)
    root.mkdir(parents=True, exist_ok=True)
    if root.is_symlink():
        raise ValueError("memory root is a symlink")
    control = root / LOCK_DIR
    for directory in (control.parent, control):
        directory.mkdir(exist_ok=True)
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError(f"invalid baseline lock directory: {directory}")
    if os.path.lexists(control / "HEAD"):
        raise ValueError("baseline control directory contains a repository")
    with file_lock(control / LOCK_FILE):
        _assert_gitdir_safe(root)
        yield


def _git_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_AUTHOR_NAME="Codex",
        GIT_AUTHOR_EMAIL="noreply@openai.com",
        GIT_COMMITTER_NAME="Codex",
        GIT_COMMITTER_EMAIL="noreply@openai.com",
    )
    return env


def _git(root: Path, *args: str, data: bytes | None = None, ok=(0,)) -> bytes:
    # Pin plumbing to this disposable repository even inside a user's checkout.
    proc = subprocess.run(
        ["git", "--git-dir=.git", "--work-tree=.", "-c", "core.hooksPath=" + os.devnull, *args],
        cwd=root,
        env=_git_env(),
        input=data,
        capture_output=True,
    )
    if proc.returncode not in ok:
        raise RuntimeError(f"git {args[0]} failed: {os.fsdecode(proc.stderr).strip()}")
    return proc.stdout


def _git_dir(work_tree: Path, git_dir: Path, *args: str, data: bytes | None = None, ok=(0,)) -> bytes:
    proc = subprocess.run(
        ["git", f"--git-dir={git_dir}", f"--work-tree={work_tree}", "-c", "core.hooksPath=" + os.devnull, *args],
        cwd=work_tree,
        env=_git_env(),
        input=data,
        capture_output=True,
    )
    if proc.returncode not in ok:
        raise RuntimeError(f"git {args[0]} failed: {os.fsdecode(proc.stderr).strip()}")
    return proc.stdout


def _contents(path: Path) -> tuple[bytes, str] | None:
    mode = path.lstat().st_mode
    if stat.S_ISLNK(mode):
        return os.fsencode(os.readlink(path)), "120000"
    if not stat.S_ISREG(mode):
        return None
    with path.open("rb") as f:
        meta = os.fstat(f.fileno())
        if meta.st_size > MAX_BASELINE_FILE_BYTES:
            return None
        data = f.read(MAX_BASELINE_FILE_BYTES + 1)
    if len(data) > MAX_BASELINE_FILE_BYTES:
        return None
    return data, "100755" if meta.st_mode & 0o111 else "100644"


def _scan(root: Path, *, store: bool, git_dir: Path | None = None):
    entries, oversized = {}, set()
    directories = [root]
    while directories:
        for path in directories.pop().iterdir():
            if path.name == ".git" or path.name.startswith(STAGING_PREFIX) or path.name.startswith(TX_FILE):
                continue
            mode = path.lstat().st_mode
            if stat.S_ISDIR(mode):
                directories.append(path)
                continue
            name = path.relative_to(root).as_posix()
            content = _contents(path)
            if content is None:
                if stat.S_ISREG(mode):
                    oversized.add(name)
                continue
            data, git_mode = content
            args = ("-w",) if store else ()
            if git_dir is not None:
                oid = _git_dir(root, git_dir, "hash-object", *args, "--stdin", data=data).strip()
            else:
                oid = _git(root, "hash-object", *args, "--stdin", data=data).strip()
            entries[name] = (git_mode, oid)
    return entries, oversized


def _head(root: Path):
    entries = {}
    for record in _git(root, "ls-tree", "-rz", "HEAD^{tree}").split(b"\0"):
        if record:
            meta, name = record.split(b"\t", 1)
            mode, _, oid = meta.split()
            entries[os.fsdecode(name)] = (mode.decode(), oid)
    return entries


def _head_git(work_tree: Path, git_dir: Path):
    entries = {}
    for record in _git_dir(work_tree, git_dir, "ls-tree", "-rz", "HEAD^{tree}").split(b"\0"):
        if record:
            meta, name = record.split(b"\t", 1)
            mode, _, oid = meta.split()
            entries[os.fsdecode(name)] = (mode.decode(), oid)
    return entries


def _validate_staged_baseline(stage_dir: Path, stage_git: Path) -> None:
    if not (stage_git / OWNER_MARKER).is_file():
        raise RuntimeError("staged baseline missing ownership marker")
    if (stage_git / VERSION_FILE).read_bytes() != VERSION_BYTES:
        raise RuntimeError("staged baseline version mismatch")
    _git_dir(stage_dir, stage_git, "rev-parse", "--verify", "HEAD")
    _git_dir(stage_dir, stage_git, "rev-parse", "--verify", "HEAD^{tree}")
    _head_git(stage_dir, stage_git)


def _write_tx_file(tx_path: Path, data: dict[str, object]) -> None:
    payload = (json.dumps(data, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(prefix=f".{tx_path.name}.tmp.", dir=str(tx_path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, tx_path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _resolve_tx_relpath(root: Path, rel: object) -> Path | None:
    if not isinstance(rel, str) or not rel or rel.startswith("/") or "\\" in rel:
        return None
    p = Path(rel)
    if p.is_absolute() or any(part in ("", ".", "..") for part in p.parts):
        return None
    if p.parts[0] in (".git", ".codex-baseline"):
        return None
    cur = root
    for part in p.parts:
        cur = cur / part
        if os.path.lexists(cur) and cur.is_symlink():
            return None
    return root / p


def _is_valid_owned_baseline(root: Path, git_dir: Path | None, *, allow_legacy: bool = False) -> bool:
    if git_dir is None or not os.path.lexists(git_dir) or git_dir.is_symlink() or not git_dir.is_dir():
        return False
    if os.path.lexists(git_dir / "commondir"):
        return False
    owner_ok = False
    owner_file = git_dir / OWNER_MARKER
    if owner_file.is_file() and not owner_file.is_symlink():
        try:
            owner_ok = owner_file.read_bytes() == OWNER_BYTES
        except OSError:
            owner_ok = False
    if not owner_ok and allow_legacy:
        owner_ok = _is_owned_gitdir(git_dir)
    if not owner_ok:
        return False
    ver_file = git_dir / VERSION_FILE
    try:
        if not ver_file.is_file() or ver_file.is_symlink() or ver_file.read_bytes() != VERSION_BYTES:
            return False
        _git_dir(root, git_dir, "rev-parse", "--verify", "HEAD")
        _git_dir(root, git_dir, "rev-parse", "--verify", "HEAD^{tree}")
        _head_git(root, git_dir)
    except (OSError, RuntimeError):
        return False
    return True


def _cleanup_staging_dirs(root: Path) -> None:
    try:
        for entry in root.iterdir():
            if entry.name.startswith(STAGING_PREFIX) and not entry.is_symlink():
                if entry.is_dir():
                    shutil.rmtree(entry, ignore_errors=True)
                else:
                    entry.unlink(missing_ok=True)
            elif entry.name.startswith(f".{TX_FILE}.tmp.") and not entry.is_symlink() and entry.is_file():
                entry.unlink(missing_ok=True)
    except OSError:
        pass


def _recover_baseline_tx(root: Path) -> bool:
    """Recover an interrupted baseline swap under _baseline_lock without touching non-owned .git."""
    _assert_gitdir_safe(root)
    tx_path = root / TX_FILE
    if not os.path.lexists(tx_path):
        _cleanup_staging_dirs(root)
        return False
    if tx_path.is_symlink():
        tx_path.unlink(missing_ok=True)
        _cleanup_staging_dirs(root)
        return False

    tx_data: dict[str, object] = {}
    try:
        parsed = json.loads(tx_path.read_text(encoding="utf-8"))
        if isinstance(parsed, dict):
            tx_data = parsed
    except (OSError, json.JSONDecodeError):
        tx_data = {}

    raw_owner = tx_data.get("owner")
    owner_ok = raw_owner is None or (isinstance(raw_owner, str) and raw_owner.strip() == OWNER_VALUE)
    staging = _resolve_tx_relpath(root, tx_data.get("staging")) if owner_ok else None
    backup = _resolve_tx_relpath(root, tx_data.get("backup")) if owner_ok else None

    gitdir = root / ".git"
    recovered = False

    if os.path.lexists(gitdir):
        # _assert_gitdir_safe already confirmed gitdir is REVERIE-owned.
        if _is_valid_owned_baseline(root, gitdir, allow_legacy=True):
            if not (gitdir / OWNER_MARKER).is_file():
                (gitdir / OWNER_MARKER).write_bytes(OWNER_BYTES)
        else:
            winner = None
            if _is_valid_owned_baseline(root, staging, allow_legacy=False):
                winner = staging
            elif _is_valid_owned_baseline(root, backup, allow_legacy=True):
                winner = backup
            if winner is not None:
                broken_dir = Path(tempfile.mkdtemp(prefix=STAGING_PREFIX, dir=str(root))) / "broken_git"
                os.replace(gitdir, broken_dir)
                os.replace(winner, gitdir)
                if not (gitdir / OWNER_MARKER).is_file():
                    (gitdir / OWNER_MARKER).write_bytes(OWNER_BYTES)
                recovered = True
    else:
        winner = None
        if _is_valid_owned_baseline(root, staging, allow_legacy=False):
            winner = staging
        elif _is_valid_owned_baseline(root, backup, allow_legacy=True):
            winner = backup
        if winner is not None:
            os.replace(winner, gitdir)
            if not (gitdir / OWNER_MARKER).is_file():
                (gitdir / OWNER_MARKER).write_bytes(OWNER_BYTES)
            recovered = True

    tx_path.unlink(missing_ok=True)
    _cleanup_staging_dirs(root)
    return recovered


def _reset(root: Path, *, current: bool):
    _assert_gitdir_safe(root)
    _recover_baseline_tx(root)
    gitdir = root / ".git"
    stage_dir = Path(tempfile.mkdtemp(prefix=STAGING_PREFIX, dir=str(root)))
    tx_path = root / TX_FILE
    handoff_to_recovery = False
    try:
        proc = subprocess.run(
            ["git", "init", "-q", "--template="],
            cwd=stage_dir,
            env=_git_env(),
            capture_output=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"git init failed: {os.fsdecode(proc.stderr).strip()}")
        stage_git = stage_dir / ".git"

        if current:
            entries, _ = _scan(root, store=True, git_dir=stage_git)
            records = b"".join(
                mode.encode() + b" " + oid + b"\t" + os.fsencode(path) + b"\0"
                for path, (mode, oid) in entries.items()
            )
            _git_dir(root, stage_git, "update-index", "-z", "--index-info", data=records)
        tree = _git_dir(stage_dir, stage_git, "write-tree").strip().decode()
        commit = _git_dir(stage_dir, stage_git, "commit-tree", tree, "-m", COMMIT_MSG).strip().decode()
        _git_dir(stage_dir, stage_git, "update-ref", "HEAD", commit)
        _git_dir(stage_dir, stage_git, "read-tree", "--reset", "HEAD")
        (stage_git / VERSION_FILE).write_bytes(VERSION_BYTES)
        (stage_git / OWNER_MARKER).write_bytes(OWNER_BYTES)

        _validate_staged_baseline(stage_dir, stage_git)

        # Re-verify ownership right before recording tx and swapping into place.
        _assert_gitdir_safe(root)
        old_backup = stage_dir / "old_git"
        had_old = os.path.lexists(gitdir)
        tx_data: dict[str, object] = {
            "stage": "moving_old" if had_old else "moving_new",
            "staging": f"{stage_dir.name}/.git",
            "backup": f"{stage_dir.name}/old_git" if had_old else "",
            "owner": OWNER_VALUE,
        }
        _write_tx_file(tx_path, tx_data)

        if had_old:
            os.replace(gitdir, old_backup)
            # Once the live .git has moved into backup, recovery owns both candidates
            # until the replacement baseline is verified live on disk.
            handoff_to_recovery = True
            tx_data["stage"] = "moving_new"
            _write_tx_file(tx_path, tx_data)
        try:
            os.replace(stage_git, gitdir)
        except BaseException:
            if had_old and os.path.lexists(old_backup) and not os.path.lexists(gitdir):
                try:
                    os.replace(old_backup, gitdir)
                except BaseException:
                    handoff_to_recovery = True
                    raise
                if _is_valid_owned_baseline(root, gitdir, allow_legacy=True):
                    tx_path.unlink(missing_ok=True)
                    handoff_to_recovery = False
            elif not os.path.lexists(gitdir):
                handoff_to_recovery = True
            raise
        if not _is_valid_owned_baseline(root, gitdir, allow_legacy=False):
            handoff_to_recovery = True
            raise RuntimeError("installed baseline failed verification")
        tx_path.unlink(missing_ok=True)
        handoff_to_recovery = False
    finally:
        if not handoff_to_recovery:
            if os.path.lexists(gitdir) and _is_owned_gitdir(gitdir):
                tx_path.unlink(missing_ok=True)
            shutil.rmtree(stage_dir, ignore_errors=True)


def _ensure(root: Path) -> bool:
    _assert_gitdir_safe(root)
    recovered = _recover_baseline_tx(root)
    gitdir = root / ".git"
    if _is_owned_gitdir(gitdir):
        try:
            with (gitdir / VERSION_FILE).open("rb") as f:
                if f.read(len(VERSION_BYTES) + 1) == VERSION_BYTES:
                    _head(root)
                    if not (gitdir / OWNER_MARKER).is_file():
                        (gitdir / OWNER_MARKER).write_bytes(OWNER_BYTES)
                    return recovered
        except (FileNotFoundError, RuntimeError):
            pass  # Confirmed owned but incomplete/damaged: rebuild in staging dir and swap.
    _reset(root, current=False)
    return True


def ensure_baseline(root: Path) -> bool:
    with _baseline_lock(root):
        return _ensure(root)


def reset_baseline(root: Path) -> None:
    with _baseline_lock(root):
        _reset(root, current=True)


def reset_baseline_empty(root: Path) -> None:
    """Reset owned baseline to an empty 0-blob tree so surviving sidecars appear as +A on next diff."""
    with _baseline_lock(root):
        _reset(root, current=False)


@dataclass
class WorkspaceDiff:
    changes: list[tuple[str, str]]
    unified: str

    @property
    def has_changes(self) -> bool:
        return bool(self.changes)


def _patch(root, path, old, new, scratch):
    lines = [f"diff --git a/{path} b/{path}\n"]
    before = after = b""
    if old:
        oid = old[1].decode()
        if int(_git(root, "cat-file", "-s", oid)) > MAX_BASELINE_FILE_BYTES:
            raise ValueError("oversized baseline blob")
        before = _git(root, "cat-file", "blob", oid)
    if new:
        content = _contents(root / path)
        if content is None:
            raise ValueError(f"file changed during diff: {path}")
        after = content[0]
    if not old:
        lines.append(f"new file mode {new[0]}\n")
    elif not new:
        lines.append(f"deleted file mode {old[0]}\n")
    elif old[0] != new[0]:
        lines.append(f"old mode {old[0]}\nnew mode {new[0]}\n")
    old_text, new_text = (data.decode("utf-8", "replace") for data in (before, after))
    if old_text != new_text:
        a, b = scratch / "old", scratch / "new"
        a.write_bytes(old_text.encode())
        b.write_bytes(new_text.encode())
        patch = _git(
            root,
            "diff",
            "--no-index",
            "--text",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "-U3",
            "--",
            str(a),
            str(b),
            ok=(0, 1),
        ).decode()
        hunks = patch.index("\n@@") + 1
        lines.extend(
            [
                f"--- {'a/' + path if old else '/dev/null'}\n",
                f"+++ {'b/' + path if new else '/dev/null'}\n",
                patch[hunks:],
            ]
        )
    return "".join(lines)


def diff_since_baseline(root: Path) -> WorkspaceDiff:
    with _baseline_lock(root):
        _ensure(root)
        head = _head(root)
        current, oversized = _scan(root, store=False)
        if oversized.intersection(head):
            _reset(root, current=False)
            head = {}
        changes, sections = [], []
        with tempfile.TemporaryDirectory() as tmp:
            for path in sorted(head.keys() | current.keys()):
                old, new = head.get(path), current.get(path)
                if old == new:
                    continue
                status = "A" if old is None else "D" if new is None else "M"
                changes.append((status, path))
                sections.append(_patch(root, path, old, new, Path(tmp)))
        return WorkspaceDiff(changes, "".join(sections))


def render_workspace_diff(diff: WorkspaceDiff) -> str:
    out = (
        "# Memory Workspace Diff\n\n"
        "Generated by Codex before Phase 2 memory consolidation. Read this file first and do not edit it.\n\n"
        "## Status\n"
    )
    if not diff.has_changes:
        return out + "- none\n"
    out += "".join(f"- {status} {path}\n" for status, path in diff.changes)
    data = diff.unified.encode()
    body = data[:DIFF_MAX_BYTES].decode("utf-8", "ignore")
    if not body.endswith("\n"):
        body += "\n"
    if len(data) > DIFF_MAX_BYTES:
        body += f"\n[workspace diff truncated at {DIFF_MAX_BYTES} bytes]\n"
    return out + "\n## Diff\n\n```diff\n" + body + "```\n"


def write_diff_file(root: Path, diff: WorkspaceDiff) -> Path:
    path = root / DIFF_FILENAME
    path.write_text(render_workspace_diff(diff), encoding="utf-8")
    return path


def remove_diff_file(root: Path) -> None:
    (root / DIFF_FILENAME).unlink(missing_ok=True)
