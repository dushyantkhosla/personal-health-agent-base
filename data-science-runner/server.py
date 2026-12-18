"""Minimal internal HTTP runner for the Data Science specialist.

Endpoints:
  GET  /health -> service/package status (no auth; used by container healthcheck)
  POST /run    -> execute one Python snippet in a fresh subprocess + temp dir

The service intentionally uses only the Python standard library for HTTP so the
image stays small. Data-science libraries are installed for the executed code.
Each request gets a clean temp directory, a sanitized environment, a wall-clock
timeout, CPU/file-size/FD limits, and bounded stdout/stderr. The only host data
visible in the Compose setup is /workspace/health-data mounted read-only.
"""

from __future__ import annotations

import hmac
import importlib.metadata
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("RUNNER_HOST", "0.0.0.0")
PORT = int(os.environ.get("RUNNER_PORT", "8000"))
TOKEN = os.environ.get("DATA_SCIENCE_RUNNER_TOKEN", "").strip()

MAX_CODE_BYTES = 200 * 1024
MAX_REQUEST_BYTES = 256 * 1024
MAX_OUTPUT_BYTES = 256 * 1024
MAX_TIMEOUT_SECS = 60.0
DEFAULT_TIMEOUT_SECS = 30.0
MAX_CONCURRENT_RUNS = 2
EXECUTOR_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "executor.py")
REQUIRED_PACKAGES = ["pandas", "numpy", "scipy", "statsmodels", "scikit-learn"]

_RUN_SLOTS = threading.BoundedSemaphore(MAX_CONCURRENT_RUNS)
_ACTIVE_RUNS_LOCK = threading.Lock()
_ACTIVE_RUNS = 0


def active_runs() -> int:
    with _ACTIVE_RUNS_LOCK:
        return _ACTIVE_RUNS


def package_versions() -> dict[str, str | None]:
    versions: dict[str, str | None] = {}
    for name in REQUIRED_PACKAGES:
        try:
            versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            versions[name] = None
    return versions


PACKAGE_VERSIONS = package_versions()


def read_bounded(path: str, limit: int) -> tuple[str, bool]:
    with open(path, "rb") as f:
        data = f.read(limit + 1)
    truncated = len(data) > limit
    if truncated:
        data = data[:limit]
    return data.decode("utf-8", errors="replace"), truncated


def json_error(handler: BaseHTTPRequestHandler, status: int, message: str) -> None:
    body = json.dumps({"ok": False, "error": message}).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def run_code(code: str, timeout_secs: float) -> dict:
    workdir = tempfile.mkdtemp(prefix="ds-run-", dir="/tmp")
    script_path = os.path.join(workdir, "analysis.py")
    stdout_path = os.path.join(workdir, "stdout.txt")
    stderr_path = os.path.join(workdir, "stderr.txt")
    started = time.monotonic()
    timed_out = False
    returncode: int | None = None

    try:
        with open(script_path, "w", encoding="utf-8") as f:
            f.write(code)

        env = {
            "PATH": "/usr/local/bin:/usr/local/sbin:/usr/bin:/bin",
            "HOME": workdir,
            "TMPDIR": workdir,
            "PYTHONUNBUFFERED": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "OPENBLAS_NUM_THREADS": "1",
            "OMP_NUM_THREADS": "1",
            "MKL_NUM_THREADS": "1",
            "NUMEXPR_NUM_THREADS": "1",
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
        }
        cmd = [sys.executable, "-I", EXECUTOR_PATH, str(int(timeout_secs)), script_path]

        with open(stdout_path, "wb") as out_f, open(stderr_path, "wb") as err_f:
            proc = subprocess.Popen(
                cmd,
                cwd=workdir,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=out_f,
                stderr=err_f,
                start_new_session=True,
            )
            try:
                returncode = proc.wait(timeout=timeout_secs)
            except subprocess.TimeoutExpired:
                timed_out = True
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                returncode = proc.wait()

        duration_ms = int((time.monotonic() - started) * 1000)
        stdout, stdout_truncated = read_bounded(stdout_path, MAX_OUTPUT_BYTES)
        stderr, stderr_truncated = read_bounded(stderr_path, MAX_OUTPUT_BYTES)

        if timed_out:
            note = f"Execution timed out after {timeout_secs:g}s and was terminated.\n"
            stderr = (stderr + ("\n" if stderr and not stderr.endswith("\n") else "") + note).strip()

        ok = returncode == 0 and not timed_out
        result = {
            "ok": ok,
            "exit_code": returncode,
            "timed_out": timed_out,
            "duration_ms": duration_ms,
            "stdout": stdout,
            "stderr": stderr,
            "truncated": {
                "stdout": stdout_truncated,
                "stderr": stderr_truncated,
            },
        }
        return result
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "DataScienceRunner/1.0"

    def log_message(self, fmt: str, *args) -> None:
        # Healthchecks run every 10s; keep logs for errors / POSTs only.
        if self.command != "GET" or not self.path.startswith("/health"):
            super().log_message(fmt, *args)

    def do_GET(self) -> None:  # noqa: N802 (BaseHTTPRequestHandler API)
        if self.path.split("?", 1)[0] != "/health":
            json_error(self, 404, "Not found")
            return
        body = json.dumps(
            {
                "status": "ok",
                "service": "data-science-runner",
                "packages": PACKAGE_VERSIONS,
                "health_data_dir": os.path.isdir("/workspace/health-data"),
                "max_concurrent_runs": MAX_CONCURRENT_RUNS,
                "active_runs": active_runs(),
            }
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:  # noqa: N802 (BaseHTTPRequestHandler API)
        if self.path.split("?", 1)[0] != "/run":
            json_error(self, 404, "Not found")
            return

        provided = self.headers.get("X-Runner-Token", "")
        if not hmac.compare_digest(provided, TOKEN):
            json_error(self, 401, "Unauthorized: invalid or missing X-Runner-Token")
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            json_error(self, 400, "Invalid Content-Length")
            return
        if length <= 0 or length > MAX_REQUEST_BYTES:
            json_error(self, 413 if length > MAX_REQUEST_BYTES else 400, "Request body missing or too large")
            return

        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            json_error(self, 400, f"Invalid JSON request: {exc}")
            return
        if not isinstance(payload, dict):
            json_error(self, 400, "Request body must be a JSON object")
            return

        code = payload.get("code")
        if not isinstance(code, str) or not code.strip():
            json_error(self, 400, "`code` must be a non-empty string")
            return
        if len(code.encode("utf-8")) > MAX_CODE_BYTES:
            json_error(self, 413, f"`code` too large (max {MAX_CODE_BYTES} bytes)")
            return

        raw_timeout = payload.get("timeout_secs", DEFAULT_TIMEOUT_SECS)
        if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, (int, float)):
            json_error(self, 400, "`timeout_secs` must be a number")
            return
        timeout_secs = float(raw_timeout)
        if not (timeout_secs == timeout_secs) or timeout_secs <= 0:  # NaN or non-positive
            json_error(self, 400, "`timeout_secs` must be positive")
            return
        timeout_secs = min(max(timeout_secs, 1.0), MAX_TIMEOUT_SECS)

        if not _RUN_SLOTS.acquire(blocking=False):
            json_error(
                self,
                429,
                f"Runner busy: max {MAX_CONCURRENT_RUNS} concurrent executions already running",
            )
            return

        global _ACTIVE_RUNS
        with _ACTIVE_RUNS_LOCK:
            _ACTIVE_RUNS += 1
        try:
            try:
                result = run_code(code, timeout_secs)
            except Exception as exc:  # Infrastructure failure, not sandboxed-code error.
                self.log_error("runner failure: %r", exc)
                json_error(self, 500, f"Runner internal error: {exc}")
                return
        finally:
            with _ACTIVE_RUNS_LOCK:
                _ACTIVE_RUNS -= 1
            _RUN_SLOTS.release()

        body = json.dumps(result).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    if not TOKEN:
        raise SystemExit("DATA_SCIENCE_RUNNER_TOKEN must be set for the data-science runner.")
    missing = [name for name, version in PACKAGE_VERSIONS.items() if version is None]
    if missing:
        print(f"[runner] warning: missing Python packages: {', '.join(missing)}", file=sys.stderr)
    print(
        f"[runner] data-science runner listening on http://{HOST}:{PORT} "
        f"(packages: {', '.join(f'{k}=={v}' for k, v in PACKAGE_VERSIONS.items())})",
        flush=True,
    )
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
