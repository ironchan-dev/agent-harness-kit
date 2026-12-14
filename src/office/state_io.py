#!/usr/bin/env python3
"""
Multi-process & multi-thread safe atomic JSON I/O utilities for Gemsoon v2.2.
Uses dedicated `.lock` files with `fcntl.flock(LOCK_EX)` + `tempfile.mkstemp` + `os.replace`.
"""
import copy
import fcntl
import json
import os
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable, Optional, Union

PathLike = Union[str, os.PathLike]

# In-process lock registry to serialize threads within the same process before flock,
# because on POSIX fcntl.flock() locks are per-open-file-description (fine across separate opens,
# but a threading lock also prevents intra-process races on temp cleanup/descriptor contention).
_THREAD_LOCKS_GUARD = threading.Lock()
_THREAD_LOCKS = {}  # type: dict


def _get_thread_lock(lock_path: Path) -> threading.Lock:
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    key = os.path.realpath(os.path.abspath(str(lock_path)))
    with _THREAD_LOCKS_GUARD:
        lk = _THREAD_LOCKS.get(key)
        if lk is None:
            lk = threading.Lock()
            _THREAD_LOCKS[key] = lk
        return lk


def _lock_path_for(target: Path) -> Path:
    return Path(f"{target}.lock")


def _atomic_write_unlocked(target: Path, data: Any, indent: int = 2) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    mode = None
    try:
        if target.exists():
            mode = target.stat().st_mode & 0o777
    except OSError:
        mode = None

    payload = json.dumps(data, ensure_ascii=False, indent=indent) + "\n"
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.",
        suffix=".tmp",
        dir=str(target.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp_name, mode if mode is not None else 0o644)
        os.replace(tmp_name, str(target))
    except Exception:
        try:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
        except OSError:
            pass
        raise


def read_json_safe(path: PathLike, default: Any = None) -> Any:
    """Safely read JSON from `path`, returning a copy of `default` if missing or invalid."""
    target = Path(path)
    if not target.exists():
        return copy.deepcopy(default)

    lock_path = _lock_path_for(target)
    tlock = _get_thread_lock(lock_path)
    with tlock:
        if not target.exists():
            return copy.deepcopy(default)
        try:
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            with open(lock_path, "a+", encoding="utf-8") as lf:
                fcntl.flock(lf.fileno(), fcntl.LOCK_SH)
                try:
                    raw = target.read_text(encoding="utf-8")
                    if not raw.strip():
                        return copy.deepcopy(default)
                    return json.loads(raw)
                finally:
                    fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
        except Exception:
            return copy.deepcopy(default)


def write_json_atomic(path: PathLike, data: Any, indent: int = 2) -> None:
    """Atomically write `data` as JSON to `path` under an exclusive `.lock` file."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    lock_path = _lock_path_for(target)
    tlock = _get_thread_lock(lock_path)
    with tlock:
        with open(lock_path, "a+", encoding="utf-8") as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
            try:
                _atomic_write_unlocked(target, data, indent=indent)
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def update_json_atomic(
    path: PathLike,
    mutator_fn: Callable[[Any], Any],
    default: Any = None,
    indent: int = 2,
) -> Any:
    """
    Atomically read -> mutate -> write JSON under a single exclusive `.lock` hold.
    `mutator_fn(current)` may mutate `current` in place (returning None) or return
    a replacement object. Returns the resulting stored object.
    """
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    lock_path = _lock_path_for(target)
    tlock = _get_thread_lock(lock_path)
    base_default = {} if default is None else default

    with tlock:
        with open(lock_path, "a+", encoding="utf-8") as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
            try:
                current = copy.deepcopy(base_default)
                if target.exists():
                    try:
                        raw = target.read_text(encoding="utf-8")
                        if raw.strip():
                            current = json.loads(raw)
                    except Exception:
                        current = copy.deepcopy(base_default)

                result = mutator_fn(current)
                updated = current if result is None else result
                _atomic_write_unlocked(target, updated, indent=indent)
                return updated
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def _worker_proc(path_str: str, iterations: int) -> None:
    for _ in range(iterations):
        def _inc(d: dict) -> dict:
            d["count"] = int(d.get("count", 0)) + 1
            return d

        update_json_atomic(path_str, _inc, default={"count": 0})


def _self_test() -> int:
    import multiprocessing as mp

    with tempfile.TemporaryDirectory(prefix="gemsoon_state_io_test_") as tmpdir:
        tmp = Path(tmpdir)
        test_file = tmp / "counter.json"
        missing_file = tmp / "nonexistent" / "missing.json"
        corrupt_file = tmp / "corrupt.json"

        # 1. Missing and corrupt fallback
        assert read_json_safe(missing_file, default={"ok": True}) == {"ok": True}
        corrupt_file.write_text("{broken json", encoding="utf-8")
        assert read_json_safe(corrupt_file, default={"fallback": 1}) == {"fallback": 1}

        # 2. Initial atomic write
        write_json_atomic(test_file, {"count": 0, "tags": ["한글", "test"]})
        loaded = read_json_safe(test_file)
        assert loaded == {"count": 0, "tags": ["한글", "test"]}

        # 3. Multi-threaded updates (8 threads x 25 = 200)
        threads = []
        n_threads = 8
        t_iters = 25

        def _t_worker() -> None:
            for _ in range(t_iters):
                def _inc_in_place(d: dict) -> None:
                    d["count"] = int(d.get("count", 0)) + 1

                update_json_atomic(test_file, _inc_in_place, default={"count": 0})

        for _ in range(n_threads):
            th = threading.Thread(target=_t_worker)
            th.start()
            threads.append(th)
        for th in threads:
            th.join()

        after_threads = read_json_safe(test_file)
        assert after_threads["count"] == n_threads * t_iters, (
            f"Thread race: expected {n_threads * t_iters}, got {after_threads}"
        )

        # 4. Multi-process updates (4 processes x 25 = 100 more -> total 300)
        ctx = mp.get_context("spawn")
        n_procs = 4
        p_iters = 25
        procs = [
            ctx.Process(target=_worker_proc, args=(str(test_file), p_iters))
            for _ in range(n_procs)
        ]
        for p in procs:
            p.start()
        for p in procs:
            p.join()
            assert p.exitcode == 0, f"Worker process failed with {p.exitcode}"

        expected_total = (n_threads * t_iters) + (n_procs * p_iters)
        final_data = read_json_safe(test_file)
        assert final_data["count"] == expected_total, (
            f"Process race: expected {expected_total}, got {final_data}"
        )

        print(
            f"PASS state_io --self-test: threads={n_threads*t_iters}, "
            f"procs={n_procs*p_iters}, final_count={final_data['count']}"
        )
    return 0


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(_self_test())
    print("state_io.py: use --self-test to run verification.", file=sys.stderr)
    sys.exit(1)
