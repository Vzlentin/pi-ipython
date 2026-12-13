"""Private, content-addressed snapshots of the live IPython namespace.

Pickles are executable code. Only load extension-owned, non-symlink files in a
private blob directory. This is branch recovery, not an artifact format.

The host keeps the records that name the blobs. This module writes the blobs,
loads one entry at a time, and keeps the token of the record that the namespace
holds. Module globals describe this kernel and die with it: its startup names,
its storage, its cache limits, and that token.

The time of last use of a blob is its mtime. Each snapshot and each load renews
the blobs that it names, and each snapshot then expires the cache. That time is
the only fact: there is no reference count.
"""
from __future__ import annotations

import asyncio
import contextlib
import fcntl
import hashlib
import importlib
import io
import os
import re
import socket
import stat
import sys
import time
import types
import uuid
from pathlib import Path

import cloudpickle

VALUE_LIMIT = 64 * 1024 * 1024
TOTAL_LIMIT = 256 * 1024 * 1024
EXPIRED = "expired from the cache, run its cell again"
_BLOB = re.compile(r"[0-9a-f]{64}")
RECENT_SECONDS = 60 * 60
_PARTIAL = object()
_shell = None
_baseline: set[str] = set()
_blobs: Path | None = None
_storage_error: str | None = None
_max_age: float
_max_bytes: int
_held: object = None


def initialize(shell, directory: str, max_age_seconds: float, max_bytes: int):
    """Run once per kernel, after all other startup code. Storage problems are reported by snapshot and load."""
    global _shell, _baseline, _blobs, _storage_error, _max_age, _max_bytes
    _shell = shell
    _max_age, _max_bytes = max_age_seconds, max_bytes
    _baseline = set(shell.user_ns) | set(shell.user_ns_hidden)
    try:
        fd = _directory_fd(Path(directory))
        try:
            for name in ("pi-ipython", "blobs"):
                parent, fd = fd, _subdir(fd, name, create=True)
                os.close(parent)
        finally:
            os.close(fd)
    except Exception as error:
        _storage_error = f"{type(error).__name__}: {error}"
        return
    _blobs = Path(directory) / "pi-ipython" / "blobs"


def _check(info: os.stat_result, name: str, kind):
    if not kind(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError(f"refusing unsafe, unowned or non-private checkpoint path: {name}")


def _private(fd: int, name: str, kind=stat.S_ISDIR):
    try:
        _check(os.fstat(fd), name, kind)
    except ValueError:
        os.close(fd)
        raise
    return fd


def _directory_fd(path: Path):
    # Pin every ancestor and refuse symlink traversal before opening pickle data.
    fd = os.open(path.anchor, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in path.parts[1:]:
            parent, fd = fd, os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(parent)
        return fd
    except BaseException:
        os.close(fd)
        raise


def _subdir(parent: int, name: str, create=False):
    if create:
        with contextlib.suppress(FileExistsError):
            os.mkdir(name, 0o700, dir_fd=parent)
    return _private(os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent), name)


def _open(directory: int, name: str, flags: int):
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
    return _private(fd, name, stat.S_ISREG)


@contextlib.contextmanager
def _store():
    # Every file operation is relative to the descriptor pinned here. Blobs are written by atomic
    # rename under their content digest. A flock on this descriptor keeps the expiry of one kernel
    # from deleting a blob that another kernel checks, renews, writes or reads.
    if _blobs is None:
        raise RuntimeError(f"checkpoint storage unavailable: {_storage_error or 'not initialized'}")
    fd = _private(_directory_fd(_blobs), str(_blobs))
    try:
        yield fd
    finally:
        os.close(fd)


@contextlib.contextmanager
def _locked(directory: int, operation: int):
    fcntl.flock(directory, operation)
    try:
        yield
    finally:
        fcntl.flock(directory, fcntl.LOCK_UN)


def _atomic_write(directory: int, name: str, data):
    temporary = f".tmp-{uuid.uuid4().hex}"
    try:
        with os.fdopen(_open(directory, temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL), "wb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary, dir_fd=directory)


def _read(directory: int, name: str, limit: int):
    with os.fdopen(_open(directory, name, os.O_RDONLY), "rb") as file:
        if os.fstat(file.fileno()).st_size > limit:
            raise ValueError(f"checkpoint file exceeds {limit} bytes")
        data = file.read(limit + 1)
        os.utime(file.fileno())
    if len(data) > limit:
        raise ValueError(f"checkpoint file exceeds {limit} bytes")
    return data


def _cell_function(value):
    return isinstance(value, types.FunctionType) and (
        value.__module__ == "__main__" or value.__code__.co_filename.startswith("<ipython-input-")
    )


def _make_cell_function(code, _globals, name, defaults, closure):
    # Bind at construction: this also covers functions nested in containers and __setstate__.
    return types.FunctionType(code, _shell.user_ns, name, defaults, closure)


class StatePickler(cloudpickle.CloudPickler):
    def reducer_override(self, value):
        # Nested resources must not become plausible but dead copies.
        cls = type(value)
        if isinstance(value, io.IOBase) and not isinstance(value, (io.StringIO, io.BytesIO)):
            raise TypeError("live file resource")
        if isinstance(value, (asyncio.Future, types.GeneratorType, types.AsyncGeneratorType,
                              types.CoroutineType, socket.socket)):
            raise TypeError(f"live {cls.__name__}")
        return super().reducer_override(value)

    def _function_reduce(self, function):
        if _cell_function(function):
            reduction = self._dynamic_function_reduce(function)
            state, slots = reduction[2]
            slots["__globals__"] = {}
            slots["_cloudpickle_submodules"] = []
            return (_make_cell_function, reduction[1], (state, slots), *reduction[3:])
        return super()._function_reduce(function)


class LimitedWriter:
    def __init__(self, file, limit, message):
        self.file, self.limit, self.message, self.size = file, limit, message, 0

    def write(self, data):
        buffer = memoryview(data)
        if self.size + buffer.nbytes > self.limit:
            raise ValueError(self.message)
        self.size += buffer.nbytes
        return self.file.write(buffer)


def _estimate(value):
    size = sys.getsizeof(value)
    nbytes = getattr(value, "nbytes", None)
    if isinstance(nbytes, (int, float)):
        size = max(size, nbytes)
    memory_usage = getattr(value, "memory_usage", None)
    if callable(memory_usage):
        usage = memory_usage(deep=False)
        if hasattr(usage, "sum"):
            usage = usage.sum()
        size = max(size, int(usage))
    return size


def _eligible(name: str):
    return not name.startswith("_") and name not in _baseline and name not in _shell.user_ns_hidden


def snapshot():
    """Write the blob of each new value, then return the entries that name them. Raise when storage is unavailable."""
    with _store() as blobs:
        entries, skipped, total = {}, {}, 0
        for name, value in list(_shell.user_ns.items()):
            if not _eligible(name):
                continue
            try:
                if isinstance(value, types.ModuleType):
                    entries[name] = {"kind": "module", "module": value.__name__}
                    continue
                if _estimate(value) > VALUE_LIMIT:
                    raise ValueError("value exceeds 64 MB (size estimate)")
                buffer = io.BytesIO()
                writer = LimitedWriter(buffer, VALUE_LIMIT, "value exceeds 64 MB")
                StatePickler(writer, protocol=5).dump(value)
                if total + writer.size > TOTAL_LIMIT:
                    raise ValueError("checkpoint full")
            except Exception as error:
                skipped[name] = f"{type(error).__name__}: {str(error)[:300]}"
                continue
            # A write error is a storage problem, not a problem of the value, so it fails the snapshot.
            data = buffer.getbuffer()
            digest = hashlib.sha256(data).hexdigest()
            with _locked(blobs, fcntl.LOCK_SH):
                try:
                    fd = _open(blobs, digest, os.O_RDONLY)
                except FileNotFoundError:
                    _atomic_write(blobs, digest, data)
                else:
                    try:
                        os.utime(fd)
                    finally:
                        os.close(fd)
            total += writer.size
            entries[name] = {"kind": "value", "blob": digest, "bytes": writer.size}
        with _locked(blobs, fcntl.LOCK_EX):
            _expire(blobs, {entry["blob"] for entry in entries.values() if entry["kind"] == "value"})
        return {"cell": max(0, _shell.execution_count - 1), "entries": entries, "skipped": skipped}


def _expire(blobs: int, named: set[str]):
    # One pass from the oldest blob: delete a blob not used within the age limit, and a blob not used
    # within the last hour while the cache is above the size limit.
    now = time.time()
    total, candidates = 0, []
    with os.scandir(blobs) as found:
        names = [entry.name for entry in found if _BLOB.fullmatch(entry.name)]
    for name in names:
        try:
            info = os.stat(name, dir_fd=blobs, follow_symlinks=False)
        except FileNotFoundError:
            continue
        total += info.st_size
        if name not in named:
            candidates.append((info.st_mtime, name, info))
    candidates.sort()
    for used, name, info in candidates:
        if now - used > _max_age or (total > _max_bytes and now - used >= RECENT_SECONDS):
            _unlink(blobs, name, info)
            total -= info.st_size

def _unlink(blobs: int, name: str, info: os.stat_result):
    _check(info, name, stat.S_ISREG)
    with contextlib.suppress(FileNotFoundError):
        os.unlink(name, dir_fd=blobs)


def holds(token: str | None):
    """Whether the namespace is the one that the record `token` names; `None` is the startup namespace."""
    return _held == token


def accept(token: str | None):
    """Mark the namespace as the one that the record `token` names."""
    global _held
    _held = token


def clear():
    """Remove the user names. The namespace holds no record until the next accept."""
    global _held
    _held = _PARTIAL
    for name in list(_shell.user_ns):
        if _eligible(name):
            _shell.user_ns.pop(name, None)


def load(name: str, entry: dict):
    """Bind one record entry to `name`. Return `None`, or the reason why the name is not restored."""
    if not isinstance(name, str) or not _eligible(name):
        return "not a user name"
    try:
        if entry.get("kind") == "module" and isinstance(entry.get("module"), str):
            value = importlib.import_module(entry["module"])
        elif entry.get("kind") == "value" and isinstance(entry.get("blob"), str) and _BLOB.fullmatch(entry["blob"]):
            with _store() as blobs, _locked(blobs, fcntl.LOCK_SH):
                try:
                    data = _read(blobs, entry["blob"], VALUE_LIMIT)
                except FileNotFoundError:
                    return EXPIRED
            value = cloudpickle.loads(data)
        else:
            raise ValueError("invalid checkpoint entry")
    except Exception as error:
        return f"restore failed: {type(error).__name__}: {str(error)[:300]}"
    _shell.user_ns[name] = value
    return None
