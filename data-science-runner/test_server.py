"""HTTP-seam tests for the data-science runner.

Runs the real server.py process on a loopback port and talks to /health and
/run over HTTP using only the Python standard library.
"""

from __future__ import annotations

import http.client
import json
import os
import socket
import subprocess
import sys
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER_PATH = os.path.join(HERE, "server.py")
TOKEN = "test-runner-token"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class RunnerHTTPTest(unittest.TestCase):
    def setUp(self) -> None:
        self.port = free_port()
        env = os.environ.copy()
        env.update(
            {
                "RUNNER_HOST": "127.0.0.1",
                "RUNNER_PORT": str(self.port),
                "DATA_SCIENCE_RUNNER_TOKEN": TOKEN,
            }
        )
        self.process = subprocess.Popen(
            [sys.executable, SERVER_PATH],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self._wait_for_health()

    def tearDown(self) -> None:
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)

    def request(
        self,
        method: str,
        path: str,
        payload: dict | None = None,
        token: str | None = None,
        timeout: float = 10.0,
    ) -> tuple[int, dict]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            headers: dict[str, str] = {}
            body: bytes | None = None
            if payload is not None:
                body = json.dumps(payload).encode("utf-8")
                headers["Content-Type"] = "application/json"
            if token is not None:
                headers["X-Runner-Token"] = token
            conn.request(method, path, body=body, headers=headers)
            response = conn.getresponse()
            raw = response.read()
            return response.status, json.loads(raw.decode("utf-8"))
        finally:
            conn.close()

    def health(self) -> dict:
        status, payload = self.request("GET", "/health")
        self.assertEqual(status, 200)
        return payload

    def run_code(self, code: str, timeout_secs: float = 30.0) -> tuple[int, dict]:
        return self.request(
            "POST",
            "/run",
            payload={"code": code, "timeout_secs": timeout_secs},
            token=TOKEN,
            timeout=timeout_secs + 10.0,
        )

    def _wait_for_health(self) -> None:
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                self.fail(f"runner exited early with code {self.process.returncode}")
            try:
                status, _ = self.request("GET", "/health", timeout=1.0)
                if status == 200:
                    return
            except OSError:
                pass
            time.sleep(0.05)
        self.fail("runner did not become healthy in time")

    def _wait_for_active_runs(self, expected: int, timeout: float = 5.0) -> dict:
        deadline = time.monotonic() + timeout
        last: dict = {}
        while time.monotonic() < deadline:
            last = self.health()
            if last.get("active_runs") == expected:
                return last
            time.sleep(0.02)
        self.fail(f"active_runs never reached {expected}; last health: {last!r}")

    def test_concurrency_bound_refuses_excess(self) -> None:
        code = "import time\nprint('started')\ntime.sleep(1.5)\nprint('done')\n"
        results: list[tuple[int, dict]] = []
        lock = threading.Lock()

        def run_slow() -> None:
            result = self.run_code(code, timeout_secs=5.0)
            with lock:
                results.append(result)

        workers = [threading.Thread(target=run_slow) for _ in range(2)]
        for worker in workers:
            worker.start()

        health = self._wait_for_active_runs(2)
        self.assertGreaterEqual(health.get("max_concurrent_runs", 0), 1)
        self.assertLessEqual(health.get("max_concurrent_runs", 0), 2)

        status, payload = self.run_code("print('excess')", timeout_secs=5.0)
        self.assertEqual(status, 429, payload)
        self.assertFalse(payload.get("ok"))
        self.assertIn("busy", payload.get("error", "").lower())

        for worker in workers:
            worker.join(timeout=10.0)
            self.assertFalse(worker.is_alive(), "slow job did not finish")
        self.assertEqual(len(results), 2)
        for status, payload in results:
            self.assertEqual(status, 200, payload)
            self.assertTrue(payload.get("ok"), payload)
            self.assertIn("done", payload.get("stdout", ""))

        self._wait_for_active_runs(0)
        self.assertEqual(self.health().get("status"), "ok")

    def test_health_reports_service_and_concurrency(self) -> None:
        health = self.health()
        self.assertEqual(health.get("status"), "ok")
        self.assertEqual(health.get("service"), "data-science-runner")
        self.assertIsInstance(health.get("health_data_dir"), bool)
        self.assertEqual(health.get("max_concurrent_runs"), 2)
        self.assertEqual(health.get("active_runs"), 0)
        self.assertEqual(
            set(health.get("packages", {})),
            {"pandas", "numpy", "scipy", "statsmodels", "scikit-learn"},
        )

    def test_unauthorized_rejected(self) -> None:
        for token in (None, "wrong-token"):
            with self.subTest(token=token):
                status, payload = self.request(
                    "POST",
                    "/run",
                    payload={"code": "print('should not run')"},
                    token=token,
                )
                self.assertEqual(status, 401, payload)
                self.assertFalse(payload.get("ok"))
                self.assertIn("unauthorized", payload.get("error", "").lower())
        self.assertEqual(self.health().get("active_runs"), 0)

    def test_oversized_code_rejected(self) -> None:
        oversized = "a" * (200 * 1024 + 1)
        status, payload = self.run_code(oversized)
        self.assertEqual(status, 413, payload)
        self.assertFalse(payload.get("ok"))
        self.assertIn("too large", payload.get("error", "").lower())

    def test_sequential_jobs_unaffected(self) -> None:
        for code, expected in (("print(6 * 7)", "42\n"), ("print('second')", "second\n")):
            with self.subTest(code=code):
                status, payload = self.run_code(code)
                self.assertEqual(status, 200, payload)
                self.assertTrue(payload.get("ok"), payload)
                self.assertEqual(payload.get("exit_code"), 0)
                self.assertFalse(payload.get("timed_out"))
                self.assertEqual(payload.get("stdout"), expected)
                self.assertEqual(self.health().get("active_runs"), 0)
        self.assertEqual(self.health().get("status"), "ok")


if __name__ == "__main__":
    unittest.main()
